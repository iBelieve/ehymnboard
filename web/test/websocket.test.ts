import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { BoardState } from "../src/shared/api";
import {
  CLOSE_OUTDATED,
  CLOSE_REPLACED,
  CLOSE_SILENT,
  HEALTH_INTERVAL_MS,
  SOCKET_SILENT_MS,
  coloOf,
  timeZoneOf,
} from "../src/worker/hymn-board";
import { PARTIAL_REFRESH_FLAG } from "../src/worker/flags";
import { REDRAW_HOUR, localHour } from "../src/worker/redraw";
import { type Ping, recordPings } from "./healthchecks";
import { signInAsAdmin } from "./signIn";

const LEFT = "E6614103E71F8D26";
const RIGHT = "E661A4D41787452B";
const LEFT_PING = "https://hc-ping.com/a717c5f0-8a83-45f9-92a7-c79a21a437b4";
const RIGHT_PING = "https://hc-ping.com/6c7ef2cb-71b8-492e-9e11-4ddfacf29d0c";
const BASE = "https://hymnboard.sonrise.io";
const STATE = /^state 1 ([0-9a-f]{40}) ([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)$/;
/** The session cookie of the first account, an admin. */
let AUTH: Record<string, string>;

beforeAll(async () => {
  AUTH = await signInAsAdmin();
});

/** A board's end of its WebSocket, collecting what the server sends. */
class Board {
  readonly messages: string[] = [];
  readonly closed: Promise<CloseEvent>;
  readonly #waiters: (() => void)[] = [];

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener("message", (event) => {
      this.messages.push(String(event.data));
      this.#waiters.splice(0).forEach((wake) => wake());
    });
    this.closed = new Promise((resolve) => ws.addEventListener("close", resolve));
  }

  /** Resolves with the next message after the `seen` already received. */
  async next(seen = this.messages.length): Promise<string> {
    while (this.messages.length <= seen) {
      await new Promise<void>((wake) => this.#waiters.push(wake));
    }
    return this.messages[seen]!;
  }

  /** Sends a message and waits for the server's next one. */
  async ask(message: string): Promise<string> {
    const seen = this.messages.length;
    this.ws.send(message);
    return this.next(seen);
  }
}

const sockets: Board[] = [];

/** What Cloudflare says about a request: its data center and time zone. */
type Cf = { colo?: string; timezone?: string };

function upgrade(
  query: string,
  headers: Record<string, string> = { Upgrade: "websocket" },
  cf?: Cf,
) {
  return exports.default.fetch(new Request(`${BASE}/ws?${query}`, { headers, cf }));
}

/**
 * Connects as the firmware does, with its query string (and the data center
 * Cloudflare says it came in through, if any, or what else `cf` says).
 */
async function connect(deviceId = LEFT, firmware = "v1", cf?: string | Cf): Promise<Board> {
  const res = await upgrade(
    `device_id=${deviceId}&saved_state_writes=4&watchdog_caused_reboot=0&firmware_version=${firmware}&proto=1`,
    { Upgrade: "websocket" },
    typeof cf === "string" ? { colo: cf } : cf,
  );
  expect(res.status).toBe(101);
  const board = new Board(res.webSocket!);
  sockets.push(board);
  return board;
}

async function state(): Promise<BoardState> {
  const res = await exports.default.fetch(new Request(`${BASE}/api/state`, { headers: AUTH }));
  return res.json();
}

function device(s: BoardState, id = LEFT) {
  return s.devices.find((d) => d.id === id);
}

let pings: Ping[];

beforeEach(() => {
  pings = recordPings();
});

afterEach(async () => {
  for (const board of sockets.splice(0)) {
    if (board.ws.readyState === WebSocket.OPEN) {
      board.ws.close(1000, "test over");
      await board.closed;
    }
  }
  vi.restoreAllMocks();
});

/** As if the board's socket was accepted by another deploy (or none, before versions). */
async function makeOutdated(
  deviceId: string,
  attachment: Record<string, unknown> = {
    deviceId,
    connectedAt: Date.now(),
    version: "an-earlier-deploy",
  },
) {
  await runInDurableObject(env.HYMN_BOARD.getByName("main"), (_, ctx) => {
    for (const ws of ctx.getWebSockets(deviceId)) {
      ws.serializeAttachment(attachment);
    }
  });
}

/** Lets the object's waitUntil'd work (healthcheck pings) finish. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

/** Spies on console.log, and gives what has been logged since. */
function spyOnLog(): () => string[] {
  const log = vi.spyOn(console, "log");
  return () => log.mock.calls.map((call) => String(call[0]));
}

/** The board hangs up, and the server has dealt with it. */
async function hangUp(board: Board) {
  board.ws.close(1000, "bye");
  await board.closed;
  await settle();
}

/** The next alarm pings nobody and schedules no other. */
async function expectAlarmToStop() {
  const stub = env.HYMN_BOARD.getByName("main");
  pings.length = 0;
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(pings).toEqual([]);
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())).toBeNull();
}

describe("GET /ws", () => {
  test("needs an upgrade and a known board", async () => {
    expect((await upgrade(`device_id=${LEFT}`, {})).status).toBe(426);
    expect((await upgrade("device_id=2222222222222222")).status).toBe(403);
    expect((await upgrade("device_id=")).status).toBe(403);
    expect((await upgrade("saved_state_writes=1")).status).toBe(403);
    expect((await upgrade("device_id=__proto__")).status).toBe(403);
  });

  test("sends the board its state when it connects", async () => {
    const board = await connect();
    const message = await board.next(0);
    const match = STATE.exec(message);
    expect(match).not.toBeNull();
    const etags = await Promise.all(
      [1, 2, 3].map(async (id) =>
        (await exports.default.fetch(`${BASE}/images/${id}`)).headers.get("Etag"),
      ),
    );
    expect(match!.slice(1, 4)).toEqual(etags);
    expect(match![4]).toBe("-"); // no firmware uploaded

    const s = await state();
    expect(device(s)).toMatchObject({
      live: true,
      firmware_version: "v1",
      saved_state_writes: 4,
      disconnected_at: null,
    });
    expect(device(s)?.connected_at).toBeTruthy();
    await settle();
    expect(pings).toContainEqual({ url: LEFT_PING, body: "Socket connected" });
  });

  test("answers ping with pong, and counts it as seeing the board", async () => {
    const board = await connect();
    await board.next(0);
    const before = device(await state())!.last_seen!;
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(await board.ask("ping")).toBe("pong");
    expect(Date.parse(device(await state())!.last_seen!)).toBeGreaterThan(Date.parse(before));
  });

  test("pushes new screens to every board when the lines change", async () => {
    const left = await connect(LEFT);
    const right = await connect(RIGHT);
    const [first] = await Promise.all([left.next(0), right.next(0)]);

    const res = await exports.default.fetch(
      new Request(`${BASE}/api/lines`, {
        method: "PUT",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ lines: ["123", "", "", "", "", "456"] }),
      }),
    );
    expect(res.status).toBe(200);
    const pushed = await Promise.all([left.next(1), right.next(1)]);
    expect(pushed[0]).toBe(pushed[1]);
    expect(pushed[0]).not.toBe(first);

    const etags = STATE.exec(pushed[0])!.slice(1, 4);
    const screens = (await res.json<BoardState>()).screens.map((s) => s.etag);
    expect(etags).toEqual(screens);
    // Screen 2 is blank either way, so only 1 and 3 changed
    expect(etags[1]).toBe(STATE.exec(first)![2]);
  });

  test("pushes an uploaded firmware version", async () => {
    const board = await connect();
    await board.next(0);
    const form = new FormData();
    form.set("version", "v2");
    form.set("image", new File([new Uint8Array(512)], "fw.bin"));
    const res = await exports.default.fetch(
      new Request(`${BASE}/firmware`, { method: "POST", headers: AUTH, body: form }),
    );
    expect(res.status).toBe(201);
    expect(STATE.exec(await board.next(1))![4]).toBe("v2");
  });

  test("records what the board shows", async () => {
    const board = await connect();
    const etags = STATE.exec(await board.next(0))!.slice(1, 4);
    board.ws.send(`shown ${etags.join(" ")}`);
    // A ping round trip orders it after the message
    await board.ask("ping");
    await runInDurableObject(env.HYMN_BOARD.getByName("main"), () => undefined);
    expect(JSON.parse(device(await state())!.shown_etags!)).toEqual(etags);
  });

  test("takes any etag the firmware counts as safe", async () => {
    const board = await connect();
    await board.next(0);
    board.ws.send("shown a.b c_d -");
    await board.ask("ping");
    await runInDurableObject(env.HYMN_BOARD.getByName("main"), () => undefined);
    expect(JSON.parse(device(await state())!.shown_etags!)).toEqual(["a.b", "c_d", "-"]);
  });

  test("a newer socket from the same board replaces the old one", async () => {
    const old = await connect();
    await old.next(0);
    const before = device(await state())!.disconnected_at;
    pings.length = 0;
    const replacement = await connect();
    await replacement.next(0);

    const closed = await old.closed;
    expect(closed.code).toBe(CLOSE_REPLACED);
    expect(await replacement.ask("ping")).toBe("pong");
    await settle();
    const s = await state();
    expect(device(s)!.live).toBe(true);
    // Not a disconnect: the board never went away
    expect(device(s)!.disconnected_at).toBe(before);
    expect(pings.filter((p) => p.url.endsWith("/log"))).toEqual([]);
  });

  test("logs a replaced socket's age, where it came in and its last ping", async () => {
    const logged = spyOnLog();
    // Each connection through a different data center, so the replaced
    // socket's line must show the one its own attachment kept
    const old = await connect(LEFT, "v1", "LHR");
    await old.next(0);
    await old.ask("ping");
    const replacement = await connect(LEFT, "v1", "ORD");
    await replacement.next(0);
    await old.closed;

    const lines = logged();
    expect(lines).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^Device socket replaced: .+ \\(${LEFT}\\), up \\d+ s via LHR, last ping \\d+ s ago$`,
        ),
      ),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(new RegExp(`^Device socket connected: .+ \\(${LEFT}\\) via ORD$`)),
    );
  });

  test("a replaced socket whose board never answers the close doesn't count", async () => {
    // A board that lost power: its old socket never echoes the server's
    // close, so it stays listed as closing.
    const gone = await upgrade(
      `device_id=${LEFT}&saved_state_writes=4&watchdog_caused_reboot=0&firmware_version=v1&proto=1`,
    );
    expect(gone.status).toBe(101);
    const rebooted = await connect();
    await rebooted.next(0);
    await hangUp(rebooted);

    expect(device(await state())?.live).toBe(false);
    await expectAlarmToStop();
  });

  test("a closed socket shows the board offline and logs it", async () => {
    const board = await connect();
    await board.next(0);
    await hangUp(board);

    const s = await state();
    expect(device(s)?.live).toBe(false);
    expect(device(s)?.disconnected_at).toBeTruthy();
    expect(pings).toContainEqual({
      url: `${LEFT_PING}/log`,
      body: "Socket closed (code 1000, bye)",
    });
  });

  test("logs a closed socket's data center, and that it never pinged", async () => {
    const logged = spyOnLog();
    const board = await connect(LEFT, "v1", "LHR");
    await board.next(0);
    await hangUp(board);

    // Logged once the attachment is marked gone, which must keep the colo
    expect(logged()).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^Device socket closed \\(code 1000, bye\\): .+ \\(${LEFT}\\), up \\d+ s via LHR, no ping yet$`,
        ),
      ),
    );
  });

  test("the alarm closes a silent board's socket and logs it once", async () => {
    const board = await connect();
    await board.next(0);
    const stub = env.HYMN_BOARD.getByName("main");
    // The board last pinged longer ago than the server waits
    await runInDurableObject(stub, (_, ctx) => {
      for (const ws of ctx.getWebSockets(LEFT)) {
        ws.serializeAttachment({
          deviceId: LEFT,
          connectedAt: Date.now() - SOCKET_SILENT_MS,
          version: env.CF_VERSION_METADATA.id,
        });
      }
    });

    pings.length = 0;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // Recorded at once: a board that's gone never answers the close
    const s = await state();
    expect(device(s)?.live).toBe(false);
    expect(device(s)?.disconnected_at).toBeTruthy();
    expect(pings).toEqual([{ url: `${LEFT_PING}/log`, body: "Socket closed (no ping)" }]);

    // One that's still there answers it, and that isn't logged again
    expect((await board.closed).code).toBe(CLOSE_SILENT);
    await settle();
    expect(pings).toHaveLength(1);
  });

  // A deploy stops the auto-response timestamps of the sockets from before
  // it, so the server closes them instead of judging them
  test("the admin's next look closes a socket from an earlier deploy", async () => {
    const board = await connect();
    await board.next(0);
    await makeOutdated(LEFT);

    pings.length = 0;
    const logged = spyOnLog();
    await state();
    expect((await board.closed).code).toBe(CLOSE_OUTDATED);
    await settle();
    expect(pings).toEqual([{ url: `${LEFT_PING}/log`, body: "Socket closed (server updated)" }]);
    // Its ping time stopped with the deploy, so it isn't logged
    expect(logged()).toContainEqual(
      expect.stringMatching(
        /^Device socket closed \(server updated\): .+, from an earlier deploy$/,
      ),
    );

    // The board reconnects to this deploy, and that socket stays
    const again = await connect();
    expect(STATE.test(await again.next(0))).toBe(true);
    expect(device(await state())?.live).toBe(true);
    expect(again.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("the alarm closes an earlier deploy's socket as outdated, not silent", async () => {
    const board = await connect();
    await board.next(0);
    // Accepted before sockets recorded their deploy, and long quiet
    await makeOutdated(LEFT, { deviceId: LEFT, connectedAt: Date.now() - SOCKET_SILENT_MS });

    pings.length = 0;
    expect(await runDurableObjectAlarm(env.HYMN_BOARD.getByName("main"))).toBe(true);
    expect((await board.closed).code).toBe(CLOSE_OUTDATED);
    await settle();
    expect(pings).toEqual([{ url: `${LEFT_PING}/log`, body: "Socket closed (server updated)" }]);
  });

  test("a message on an earlier deploy's socket closes it unanswered", async () => {
    const board = await connect();
    await board.next(0);
    const before = device(await state())?.shown_etags;
    await makeOutdated(LEFT);

    // The second comes once the first has closed the socket
    board.ws.send("shown a b c");
    board.ws.send("shown d e f");
    expect((await board.closed).code).toBe(CLOSE_OUTDATED);
    expect(device(await state())?.shown_etags).toBe(before);
  });

  test("a board reconnecting over its earlier deploy's socket replaces it", async () => {
    const left = await connect(LEFT);
    const right = await connect(RIGHT);
    await Promise.all([left.next(0), right.next(0)]);
    const before = device(await state())?.disconnected_at;
    await makeOutdated(LEFT);
    await makeOutdated(RIGHT);

    pings.length = 0;
    const again = await connect(LEFT);
    await again.next(0);
    expect((await left.closed).code).toBe(CLOSE_REPLACED);
    expect((await right.closed).code).toBe(CLOSE_OUTDATED);
    await settle();
    // Only the other board's socket went away
    expect(pings.filter((p) => p.url.endsWith("/log"))).toEqual([
      { url: `${RIGHT_PING}/log`, body: "Socket closed (server updated)" },
    ]);
    const s = await state();
    expect(device(s)).toMatchObject({ live: true, disconnected_at: before });
    expect(device(s, RIGHT)?.live).toBe(false);
  });

  test("the alarm pings healthchecks.io for each live board and reschedules", async () => {
    const board = await connect();
    await board.next(0);
    const stub = env.HYMN_BOARD.getByName("main");
    const scheduled = await runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm());
    expect(scheduled).toBeGreaterThan(Date.now() + HEALTH_INTERVAL_MS - 60_000);

    pings.length = 0;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pings).toEqual([{ url: LEFT_PING, body: "Socket live" }]);
    expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())).not.toBeNull();
  });

  test("the alarm stops once no board is connected", async () => {
    const board = await connect();
    await board.next(0);
    await hangUp(board);
    await expectAlarmToStop();
  });
});

/**
 * A fixed-offset time zone where it's `hour` o'clock now ("Etc/GMT-5" is
 * five hours ahead of UTC).
 */
function zoneWhereItIs(hour: number): string {
  for (let offset = -12; offset <= 14; offset++) {
    const zone = offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
    if (localHour(Date.now(), zone) === hour) {
      return zone;
    }
  }
  throw new Error(`no zone where it's ${hour}`);
}

/** What the tests use of miniflare's admin API for its local Flagship store. */
type FlagshipAdmin = {
  putFlag(flag: {
    key: string;
    enabled: boolean;
    variations: Record<string, boolean>;
    default_variation: string;
    rules: {
      priority: number;
      conditions: { attribute: string; operator: string; value: string[] }[];
      serve_variation: string;
    }[];
  }): Promise<unknown>;
  deleteFlag(key: string): Promise<void>;
};

// An RPC stub: its methods are only there when asked for, not to `in`
function isFlagshipAdmin(value: unknown): value is FlagshipAdmin {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, "putFlag") === "function" &&
    typeof Reflect.get(value, "deleteFlag") === "function"
  );
}

/**
 * Wrangler's local Flagship store, which the binding evaluates from, through
 * the admin API miniflare gives the binding (Local Explorer uses it).
 */
function flagshipAdmin(): FlagshipAdmin {
  const open: unknown = Reflect.get(env.FLAGS, "FlagshipBinding::admin_api");
  if (typeof open !== "function") {
    throw new Error("miniflare's Flagship binding has no admin API");
  }
  const admin: unknown = Reflect.apply(open, env.FLAGS, []);
  if (!isFlagshipAdmin(admin)) {
    throw new Error("miniflare's Flagship admin API changed");
  }
  return admin;
}

/** Applies `lines` as the admin does. */
async function putLines(lines: string[]) {
  const response = await exports.default.fetch(
    new Request(`${BASE}/api/lines`, {
      method: "PUT",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ lines }),
    }),
  );
  expect(response.ok).toBe(true);
}

describe("partial refresh, from Flagship", () => {
  const flags = flagshipAdmin;
  /** The flag, on for `boards` (or no board, though on). */
  const setFlag = (boards: string[]) =>
    flags().putFlag({
      key: PARTIAL_REFRESH_FLAG,
      enabled: true,
      variations: { on: true, off: false },
      default_variation: "off",
      rules:
        boards.length === 0
          ? []
          : [
              {
                priority: 1,
                conditions: [{ attribute: "deviceId", operator: "in", value: boards }],
                serve_variation: "on",
              },
            ],
    });
  afterEach(async () => {
    await flags()
      .deleteFlag(PARTIAL_REFRESH_FLAG)
      .catch(() => undefined);
  });

  test("a board the flag is on for gets the partial option, and the admin shows it", async () => {
    await setFlag([LEFT]);
    const left = await connect(LEFT);
    const right = await connect(RIGHT);
    expect(await left.next(0)).toMatch(/^state 1 (\S+ ){4}partial$/);
    expect(STATE.test(await right.next(0))).toBe(true);
    const s = await state();
    expect(device(s)?.partial_refresh).toBe(true);
    expect(device(s, RIGHT)?.partial_refresh).toBe(false);

    // A change of lines keeps each board's own option
    await putLines(["321", "", "", "", "", ""]);
    expect(await left.next(1)).toMatch(/ partial$/);
    expect(STATE.test(await right.next(1))).toBe(true);
  });

  test("a change of the flag reaches a board with its next state, not before", async () => {
    const board = await connect(LEFT);
    expect(STATE.test(await board.next(0))).toBe(true);
    const logged = spyOnLog();

    // Turned on: the alarm doesn't send anything for it
    await setFlag([LEFT]);
    expect(await runDurableObjectAlarm(env.HYMN_BOARD.getByName("main"))).toBe(true);
    expect(await board.ask("ping")).toBe("pong");
    expect(board.messages).toHaveLength(2);

    // The next state, before the board's next update, carries it
    await putLines(["111", "", "", "", "", ""]);
    expect(await board.next(2)).toMatch(/ partial$/);
    expect(logged()).toContain(`Partial refresh on for Left Hymn Board (${LEFT})`);

    await setFlag([]);
    await putLines(["222", "", "", "", "", ""]);
    expect(STATE.test(await board.next(3))).toBe(true);
    expect(logged()).toContain(`Partial refresh off for Left Hymn Board (${LEFT})`);
    expect(device(await state())?.partial_refresh).toBe(false);
  });
});

describe("the nightly redraw", () => {
  // Storage outlives a test, and the board was asked in an earlier one
  beforeEach(async () => {
    await runInDurableObject(env.HYMN_BOARD.getByName("main"), (_, ctx) => {
      ctx.storage.kv.delete(`redraw_at:${LEFT}`);
    });
  });

  test("the alarm asks a board to redraw in its redraw hour, once", async () => {
    const board = await connect(LEFT, "v1", { timezone: zoneWhereItIs(REDRAW_HOUR) });
    await board.next(0);
    const logged = spyOnLog();

    expect(await runDurableObjectAlarm(env.HYMN_BOARD.getByName("main"))).toBe(true);
    expect(await board.next(1)).toBe("redraw");
    expect(logged()).toContainEqual(
      expect.stringMatching(/^Asked Left Hymn Board \(E6614103E71F8D26\) to redraw/),
    );

    // The next alarm in the same hour, even on a new socket, doesn't ask again
    const again = await connect(LEFT, "v1", { timezone: zoneWhereItIs(REDRAW_HOUR) });
    await again.next(0);
    expect(await runDurableObjectAlarm(env.HYMN_BOARD.getByName("main"))).toBe(true);
    expect(await again.ask("ping")).toBe("pong");
    expect(again.messages).toEqual([expect.stringMatching(STATE), "pong"]);
  });

  test("the alarm doesn't ask outside the redraw hour", async () => {
    // Twelve hours from the redraw hour, so never in it
    const board = await connect(LEFT, "v1", { timezone: zoneWhereItIs((REDRAW_HOUR + 12) % 24) });
    await board.next(0);
    expect(await runDurableObjectAlarm(env.HYMN_BOARD.getByName("main"))).toBe(true);
    expect(await board.ask("ping")).toBe("pong");
    expect(board.messages).toEqual([expect.stringMatching(STATE), "pong"]);
  });

  test("a redraw's download of the image the board has is sent again, not an update", async () => {
    const etag = (await exports.default.fetch(`${BASE}/images/2`)).headers.get("Etag")!;
    // Storage outlives a test, so an earlier one may have updated the board
    const updatedAt = device(await state())?.last_updated_at ?? null;
    const logged = spyOnLog();
    // More times than flag a board that doesn't keep its ETag
    for (let i = 0; i < 4; i++) {
      const res = await exports.default.fetch(
        `${BASE}/images/2?device_id=${LEFT}&etag=${etag}&redraw=1`,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Etag")).toBe(etag);
      expect((await res.arrayBuffer()).byteLength).toBe(81_600);
    }
    // Without redraw=1, it's current
    expect((await exports.default.fetch(`${BASE}/images/2?etag=${etag}`)).status).toBe(304);
    expect(device(await state())).toMatchObject({
      last_updated_at: updatedAt,
      etag_stuck_at: null,
    });
    expect(logged()).toContainEqual(`Device Left Hymn Board (${LEFT}) redrawing image 2 (${etag})`);
    await settle();
    // The object can hear of an earlier test's socket closing only now, and
    // log it: that's not about the downloads
    const aboutDownloads = pings.filter((p) => !p.body.startsWith("Socket closed"));
    expect(
      aboutDownloads.filter((p) => p.url.endsWith("/log") || p.url.endsWith("/failure")),
    ).toEqual([]);
  });

  test("a redraw's download with an outdated etag is an update", async () => {
    const stale = "0".repeat(40);
    const logged = spyOnLog();
    const res = await exports.default.fetch(
      `${BASE}/images/2?device_id=${LEFT}&etag=${stale}&redraw=1`,
    );
    expect(res.status).toBe(200);
    expect(device(await state())?.last_updated_at).toBeTruthy();
    expect(logged()).toContainEqual(expect.stringMatching(/ updating image 2 from 0{40} to /));
  });
});

test("EXTRA_DEVICE_IDS lets a test board connect", async () => {
  const board = await connect("1111111111111111");
  expect(STATE.test(await board.next(0))).toBe(true);
  expect(device(await state(), "1111111111111111")?.live).toBe(true);
});

describe("coloOf", () => {
  test("takes Cloudflare's colo", () => {
    expect(coloOf(new Request(BASE, { cf: { colo: "LHR" } }))).toBe("LHR");
  });

  test("is undefined without one", () => {
    expect(coloOf(new Request(BASE))).toBeUndefined();
    expect(coloOf(new Request(BASE, { cf: { colo: "" } }))).toBeUndefined();
  });
});

describe("timeZoneOf", () => {
  test("takes Cloudflare's time zone", () => {
    const cf = { colo: "ORD", timezone: "America/Chicago" };
    expect(timeZoneOf(new Request(BASE, { cf }))).toBe("America/Chicago");
  });

  test("is undefined without one", () => {
    expect(timeZoneOf(new Request(BASE, { cf: { colo: "ORD" } }))).toBeUndefined();
  });
});
