// Board records and secrets (src/worker/boards.ts): who may open a socket,
// trust on first use, "Set up a board", Reset secret and Flagship's
// require-board-secret.
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { BoardState } from "../src/shared/api";
import { REQUIRE_BOARD_SECRET_FLAG } from "../src/worker/flags";
import { deleteFlag, setBoardFlag } from "./flagship";
import { type Ping, recordPings } from "./healthchecks";
import { BASE, signInAsAdmin } from "./signIn";

const LEFT = "E6614103E71F8D26";
const RIGHT = "E661A4D41787452B";
const EXTRA = "1111111111111111";
const SECRET = "ab".repeat(32);
const OTHER_SECRET = "cd".repeat(32);

let AUTH: Record<string, string>;
let pings: Ping[];
/** Whether a test made the flag, to take it out again after. */
let flagMade = false;

function requireSecretsFor(boards: string[]) {
  flagMade = true;
  return setBoardFlag(REQUIRE_BOARD_SECRET_FLAG, boards);
}

beforeAll(async () => {
  AUTH = await signInAsAdmin();
});

beforeEach(() => {
  pings = recordPings();
});

afterEach(async () => {
  if (flagMade) {
    await deleteFlag(REQUIRE_BOARD_SECRET_FLAG);
    flagMade = false;
  }
  for (const id of [LEFT, RIGHT, EXTRA]) {
    await admin("POST", `/api/boards/${id}/reset-secret`);
  }
  vi.restoreAllMocks();
});

/**
 * Opens a board's socket as firmware with secrets does (its secret, if any,
 * in Authorization), closes it again, and answers the upgrade's status.
 */
async function connect(deviceId: string, secret?: string): Promise<number> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (secret !== undefined) {
    headers.Authorization = `Bearer ${secret}`;
  }
  const res = await exports.default.fetch(
    new Request(`${BASE}/ws?device_id=${deviceId}&firmware_version=v1&proto=2`, { headers }),
  );
  if (res.webSocket) {
    res.webSocket.accept();
    res.webSocket.close(1000, "test over");
  }
  return res.status;
}

/** An admin's JSON request. */
function admin(method: string, path: string, body?: unknown, auth = AUTH) {
  return exports.default.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers: { ...auth, Origin: BASE, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function state(): Promise<BoardState> {
  const res = await admin("GET", "/api/state");
  return res.json();
}

async function board(id: string) {
  return (await state()).devices.find((device) => device.id === id);
}

test("the boards devices.ts had are known, by name and in order", async () => {
  expect(await connect(LEFT)).toBe(101);
  expect(await connect(RIGHT)).toBe(101);
  const devices = (await state()).devices.filter((device) => device.known);
  expect(devices.map((device) => [device.id, device.name])).toEqual([
    [LEFT, "Left Hymn Board"],
    [RIGHT, "Right Hymn Board"],
  ]);
  // Which no account sees: anyone with it could ping the check
  expect(JSON.stringify(await state())).not.toContain("hc-ping.com");
  expect(pings).toContainEqual({
    url: "https://hc-ping.com/a717c5f0-8a83-45f9-92a7-c79a21a437b4",
    body: "Socket connected",
  });
});

test("refuses a board it has no record of, or no board id", async () => {
  expect(await connect("ABCDEF0123456789")).toBe(403);
  expect(await connect("ABCDEF0123456789", SECRET)).toBe(403);
  for (const id of ["", "%20", "e6614103e71f8d26"]) {
    expect(await connect(id, SECRET), id).toBe(403);
  }
  const res = await exports.default.fetch(
    new Request(`${BASE}/ws`, { headers: { Upgrade: "websocket" } }),
  );
  expect(res.status).toBe(403);
  // As the Worker answered before the Durable Object checked
  expect(res.headers.get("Content-Type")).toBe("text/plain; charset=UTF-8");
  expect(await res.text()).toBe("Unknown device\n");
});

test("refuses an Authorization that isn't a secret", async () => {
  for (const authorization of ["Bearer " + "ab".repeat(31), "Bearer xyz", "Basic abc"]) {
    const res = await exports.default.fetch(
      new Request(`${BASE}/ws?device_id=${LEFT}&firmware_version=v1&proto=2`, {
        headers: { Upgrade: "websocket", Authorization: authorization },
      }),
    );
    expect(res.status, authorization).toBe(403);
  }
  expect((await board(LEFT))?.secret_set_by).toBeNull();
});

test("only boards set up are listed before they're heard from", async () => {
  // A fresh server (a preview, say) has the two records, but no board has
  // checked in, so the page says so
  const devices = (await state()).devices;
  expect(
    devices.every((device) => device.last_seen !== null || device.secret_set_by === "setup"),
  ).toBe(true);
});

describe("trust on first use", () => {
  test("a known board without a secret takes the first one it sends as its own", async () => {
    expect((await board(LEFT))?.secret_set_by).toBeNull();
    expect(await connect(LEFT, SECRET)).toBe(101);
    const left = await board(LEFT);
    expect(left?.secret_set_by).toBe("enrolled");
    expect(left?.secret_set_at).not.toBeNull();
    expect(pings).toContainEqual({
      url: "https://hc-ping.com/a717c5f0-8a83-45f9-92a7-c79a21a437b4/log",
      body: "Enrolled its secret",
    });

    // From then on only that secret, or none (old firmware) while the flag is off
    expect(await connect(LEFT, SECRET)).toBe(101);
    expect(await connect(LEFT, OTHER_SECRET)).toBe(403);
    expect(await connect(LEFT)).toBe(101);
    // Nor did the wrong one replace it
    expect(await connect(LEFT, SECRET)).toBe(101);
  });

  test("Reset secret closes the socket that came with it", async () => {
    const res = await exports.default.fetch(
      new Request(`${BASE}/ws?device_id=${LEFT}&firmware_version=v1&proto=2`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${OTHER_SECRET}` },
      }),
    );
    const ws = res.webSocket!;
    ws.accept();
    const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener("close", resolve));
    expect((await admin("POST", `/api/boards/${LEFT}/reset-secret`)).status).toBe(200);
    expect((await closed).code).toBe(4000);
    expect((await board(LEFT))?.live).toBe(false);
  });

  test("Reset secret undoes a wrong enrollment", async () => {
    expect(await connect(LEFT, OTHER_SECRET)).toBe(101);
    expect(await connect(LEFT, SECRET)).toBe(403);
    const res = await admin("POST", `/api/boards/${LEFT}/reset-secret`);
    expect(res.status).toBe(200);
    const reset: BoardState = await res.json();
    expect(reset.devices.find((device) => device.id === LEFT)?.secret_set_by).toBeNull();
    expect(await connect(LEFT, SECRET)).toBe(101);
    expect(await connect(LEFT, OTHER_SECRET)).toBe(403);
  });

  test("a board from EXTRA_DEVICE_IDS gets a record when it enrolls", async () => {
    expect((await board(EXTRA))?.known ?? false).toBe(false);
    expect(await connect(EXTRA, SECRET)).toBe(101);
    expect(await board(EXTRA)).toMatchObject({
      known: true,
      name: EXTRA,
      secret_set_by: "enrolled",
    });
    expect(await connect(EXTRA, OTHER_SECRET)).toBe(403);
  });

  test("two first secrets at once: only one wins", async () => {
    const statuses = await Promise.all([connect(RIGHT, SECRET), connect(RIGHT, OTHER_SECRET)]);
    expect(statuses.toSorted((a, b) => a - b)).toEqual([101, 403]);
    const winner = statuses[0] === 101 ? SECRET : OTHER_SECRET;
    expect(await connect(RIGHT, winner)).toBe(101);
  });
});

describe("require-board-secret, from Flagship", () => {
  test("refuses a board the flag is on for unless it sends its secret", async () => {
    expect(await connect(LEFT, SECRET)).toBe(101);
    await requireSecretsFor([LEFT]);
    expect(await connect(LEFT)).toBe(403);
    expect(await connect(LEFT, OTHER_SECRET)).toBe(403);
    expect(await connect(LEFT, SECRET)).toBe(101);
    // Not the boards it's off for
    expect(await connect(RIGHT)).toBe(101);
  });

  test("a board without a secret can still enroll", async () => {
    await requireSecretsFor([LEFT]);
    expect(await connect(LEFT)).toBe(403);
    expect(await connect(LEFT, SECRET)).toBe(101);
  });
});

describe("Set up a board", () => {
  const NEW = "0123456789ABCDEF";

  test("makes a record and answers a secret the board connects with", async () => {
    expect(await connect(NEW)).toBe(403);
    const res = await admin("POST", "/api/boards", { id: NEW, name: " Chapel Board " });
    expect(res.status).toBe(201);
    const { secret } = await res.json<{ secret: string }>();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);

    const set = await board(NEW);
    expect(set).toMatchObject({ known: true, name: "Chapel Board", secret_set_by: "setup" });
    // Listed last, though never seen
    expect((await state()).devices.at(-1)?.id).toBe(NEW);
    expect(set?.last_seen).toBeNull();

    expect(await connect(NEW, secret)).toBe(101);
    expect(await connect(NEW, SECRET)).toBe(403);

    // Setting it up again gives it a new secret; the old one stops working
    const again = await admin("POST", "/api/boards", { id: NEW, name: "Chapel Board" });
    const { secret: replaced } = await again.json<{ secret: string }>();
    expect(replaced).not.toBe(secret);
    expect(await connect(NEW, secret)).toBe(403);
    expect(await connect(NEW, replaced)).toBe(101);
  });

  test("refuses a bad id or name, and anyone not signed in", async () => {
    for (const body of [
      { id: "0123456789abcdef", name: "Lower case" },
      { id: "0123", name: "Short" },
      { id: NEW, name: "" },
      { id: NEW, name: "x".repeat(61) },
      { id: NEW },
    ]) {
      expect((await admin("POST", "/api/boards", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await admin("POST", "/api/boards", { id: NEW, name: "x" }, {})).status).toBe(401);
    expect((await admin("POST", `/api/boards/${LEFT}/reset-secret`, undefined, {})).status).toBe(
      401,
    );
  });
});

describe("editing a board", () => {
  afterEach(async () => {
    await admin("PATCH", `/api/boards/${RIGHT}`, {
      name: "Right Hymn Board",
      healthcheck_url: "https://hc-ping.com/6c7ef2cb-71b8-492e-9e11-4ddfacf29d0c",
    });
  });

  test("renames it and moves its healthchecks.io check", async () => {
    const res = await admin("PATCH", `/api/boards/${RIGHT}`, {
      name: "Pulpit Board",
      healthcheck_url: "https://hc-ping.com/new-check",
    });
    expect(res.status).toBe(200);
    expect((await board(RIGHT))?.name).toBe("Pulpit Board");
    pings.length = 0;
    expect(await connect(RIGHT)).toBe(101);
    expect(pings).toContainEqual({
      url: "https://hc-ping.com/new-check",
      body: "Socket connected",
    });

    await admin("PATCH", `/api/boards/${RIGHT}`, { healthcheck_url: null });
    pings.length = 0;
    expect(await connect(RIGHT)).toBe(101);
    expect(pings.filter((ping) => ping.url.includes("hc-ping"))).toEqual([]);
  });

  test("refuses a bad change, or a board with no record", async () => {
    for (const body of [
      { name: "" },
      { healthcheck_url: "http://insecure" },
      { healthcheck_url: 1 },
    ]) {
      expect((await admin("PATCH", `/api/boards/${RIGHT}`, body)).status).toBe(400);
    }
    expect((await admin("PATCH", "/api/boards/ABCDEF0123456789", { name: "x" })).status).toBe(404);
    expect((await admin("POST", "/api/boards/ABCDEF0123456789/reset-secret")).status).toBe(404);
  });
});
