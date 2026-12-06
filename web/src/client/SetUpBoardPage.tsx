import { useEffect, useRef, useState } from "react";
import { MAX_BOARD_NAME } from "../shared/api";
import { fetchState, setUpBoard } from "./api";
import {
  BoardConsole,
  BoardGoneError,
  type BoardShow,
  ConsoleError,
  hostError,
  type NewNetwork,
  networkSteps,
  passphraseError,
  quoted,
  ssidError,
} from "./boardConsole";
import { Section, SettingsPage } from "./Settings";

/** The Raspberry Pi Pico's USB vendor id, so the browser offers only boards. */
const PICO_VENDOR_ID = 0x2e8a;

/** A board plugged in over USB, and what the server knows of it. */
type Connected = {
  port: SerialPort;
  console: BoardConsole;
  show: BoardShow;
  /** Its name on the server, if it has a record there. */
  knownAs: string | undefined;
};

type Step = { label: string; state: "running" | "done" | "failed" };

/** How a setup ended. */
type Done = {
  name: string;
  steps: Step[];
  /** Whether it restarted (new firmware on trial can't, until it's committed). */
  restarted: boolean;
  /** The server it talks to after its restart, if that changed. */
  newServer: string | undefined;
};

/**
 * "Set up a board" (admins only): talks to a board plugged into this
 * computer over Web Serial (its USB console, device/src/config_console.h),
 * makes its record on the server, writes the secret the server made for it,
 * changes its WiFi networks and server, and restarts it.
 */
export function SetUpBoardPage() {
  const [board, setBoard] = useState<Connected>();
  const [error, setError] = useState<string>();
  const [connecting, setConnecting] = useState(false);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState<Done>();
  // Let the board go when the page does, but only once a setup under way
  // has finished: stopping between the server's new secret and the board's
  // would leave the board refused
  const current = useRef<Connected>(undefined);
  const run = useRef<Promise<unknown>>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    current.current = board;
  }, [board]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void (run.current ?? Promise.resolve()).finally(() => {
        void disconnect(current.current);
      });
    };
  }, []);

  if (!("serial" in navigator)) {
    return (
      <SettingsPage title="Set up a board">
        <Section>
          <p>
            This browser can't talk to a board over USB. Open this page in Chrome or Edge on a
            computer, or Chrome on an Android phone.
          </p>
        </Section>
      </SettingsPage>
    );
  }

  async function connect() {
    setConnecting(true);
    setError(undefined);
    setDone(undefined);
    await disconnect(board);
    setBoard(undefined);
    let port: SerialPort | undefined;
    let console: BoardConsole | undefined;
    try {
      port = await navigator.serial.requestPort({ filters: [{ usbVendorId: PICO_VENDOR_ID }] });
      await port.open({ baudRate: 115_200 });
      console = new BoardConsole(port);
      // Past anything left on the board's line from before
      await console.sync();
      const show = await console.show();
      const record = (await fetchState()).devices.find((d) => d.id === show.id && d.known);
      if (!mounted.current) {
        // Left the page meanwhile: let the board go
        throw new Error("left the page");
      }
      setBoard({ port, console, show, knownAs: record?.name });
    } catch (e) {
      await console?.close();
      void port?.close().catch(() => undefined);
      setError(connectError(e));
    } finally {
      setConnecting(false);
    }
  }

  return (
    <SettingsPage title="Set up a board">
      <Section title="Connect a board">
        <p className="mb-4 text-sm opacity-75">
          Plug the board into this computer with a USB cable, then pick it from the list the browser
          shows. Setting it up doesn't change what its panels show, unless you change its server.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className={`btn ${board ? "btn-ghost" : "btn-primary"}`}
            disabled={connecting || running}
            onClick={() => void connect()}
          >
            {board ? "Connect another board" : "Connect a board"}
          </button>
          {!running && (
            <a className="link text-sm" href="#boards">
              Hymn Boards
            </a>
          )}
        </div>
        {error && <div className="text-error mt-4 text-sm">{error}</div>}
      </Section>
      {board && !done && (
        <>
          <BoardFacts board={board} />
          <SetUpForm
            key={board.show.id}
            board={board}
            onRun={(promise) => {
              run.current = promise;
              setRunning(true);
              // Ask before the tab closes mid-setup, even after leaving the
              // page for another of the admin's, as the setup goes on
              addEventListener("beforeunload", askFirst);
              void promise.finally(() => {
                removeEventListener("beforeunload", askFirst);
                setRunning(false);
              });
            }}
            onDone={(result) => {
              setDone(result);
              void disconnect(board);
              setBoard(undefined);
            }}
          />
        </>
      )}
      {done && (
        <Section title="Done">
          <Steps steps={done.steps} />
          <p className="mt-4">
            {done.name} is set up.{" "}
            {done.restarted
              ? "It restarts to use its new settings."
              : "Its new firmware is still on trial, so it can't restart now: it uses its new settings from its next restart."}{" "}
            {done.newServer
              ? `From then on it talks to ${done.newServer}, and shows that server's lines.`
              : "Its panels keep showing what they show now."}{" "}
            It's on the{" "}
            <a className="link" href="#boards">
              Hymn Boards
            </a>{" "}
            page.
          </p>
        </Section>
      )}
    </SettingsPage>
  );
}

/** Has the browser ask before the tab closes. */
function askFirst(e: BeforeUnloadEvent) {
  e.preventDefault();
}

/** What to say when connecting failed, if anything. */
function connectError(e: unknown): string | undefined {
  if (e instanceof DOMException && e.name === "NotFoundError") {
    // Closing the browser's port picker isn't an error
    return undefined;
  }
  if (e instanceof DOMException && e.name === "InvalidStateError") {
    return "That board's port is still open from before: unplug the board and plug it in again, or reload this page";
  }
  return e instanceof Error ? e.message : String(e);
}

async function disconnect(board: Pick<Connected, "port" | "console"> | undefined) {
  if (board) {
    await board.console.close();
    // Not awaited: a port with a write the board never took may not close
    void board.port.close().catch(() => undefined);
  }
}

/** What the board says about itself. */
function BoardFacts({ board }: { board: Connected }) {
  const { show, knownAs } = board;
  const rows: [string, string][] = [
    ["Board", show.id],
    ["Known here as", knownAs ?? "A new board"],
    ["Firmware", show.firmware],
    [
      "Server",
      show.server === show.nextServer
        ? show.server
        : `${show.server} (${show.nextServer} after a restart)`,
    ],
    [
      "WiFi networks",
      show.networks.length > 0 ? show.networks.join(", ") : "None of its own (the build's)",
    ],
    ["Secret", show.secret ? "Has one" : "None yet"],
  ];
  return (
    <Section title="The board">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="opacity-60">{label}</dt>
            <dd className={label === "Board" ? "font-mono" : ""}>{value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

/** The board's name, its networks and server, and the steps of setting it up. */
function SetUpForm({
  board,
  onRun,
  onDone,
}: {
  board: Connected;
  onRun: (run: Promise<unknown>) => void;
  onDone: (done: Done) => void;
}) {
  const { show } = board;
  // Whether the server has its record (the first boards' have no secret): a
  // board makes a secret of its own at its first boot, so its having one
  // says nothing
  const again = board.knownAs !== undefined;
  // The board's networks, as last read: an earlier try may have changed them
  const [networks, setNetworks] = useState(show.networks);
  const [name, setName] = useState(board.knownAs ?? "");
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [added, setAdded] = useState<NewNetwork[]>(
    show.networks.length === 0 ? [{ ssid: "", passphrase: "" }] : [],
  );
  const [server, setServer] = useState(show.nextServer);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const host = server.trim();

  async function setUp() {
    const trimmed = name.trim();
    const adding = added.filter((n) => n.ssid !== "" || n.passphrase !== "");
    // Everything the board will refuse, before anything changes
    const refusal =
      (trimmed === "" || trimmed.length > MAX_BOARD_NAME
        ? `A board's name is 1 to ${MAX_BOARD_NAME} characters`
        : undefined) ??
      adding.map((n) => ssidError(n.ssid) ?? passphraseError(n.ssid, n.passphrase)).find(Boolean) ??
      hostError(host);
    if (refusal) {
      throw new Error(refusal);
    }
    const { console } = board;
    setSteps([]);
    // What's been done, for onDone (steps is what's been rendered)
    const ran: Step[] = [];
    // `doneAs` relabels a step by its result
    async function step<T>(
      label: string,
      run: () => Promise<T>,
      doneAs: (result: T) => string = () => label,
    ): Promise<T> {
      const shown = (state: Step["state"], as = label) => {
        ran.push({ label: as, state });
        setSteps((s) => [...s.filter((x) => x.label !== label), { label: as, state }]);
      };
      shown("running");
      try {
        const result = await run();
        shown("done", doneAs(result));
        return result;
      } catch (e) {
        shown("failed");
        throw e;
      }
    }

    // As it is now, not as it was: an earlier try may have changed it
    const now = await step("Reading the board", () => console.show());
    if (now.id !== show.id) {
      throw new Error("That's another board: connect it again");
    }
    setNetworks(now.networks);
    if (now.networks.join("\n") !== networks.join("\n")) {
      throw new Error(
        "The board's networks changed since it was read (an earlier try changed them): check them above, and try again",
      );
    }
    const changes = networkSteps(now.networks, removed, adding);
    const secret = await step("Saving the board on the server", () => setUpBoard(show.id, trimmed));
    await step("Writing its secret", () => console.command(`secret ${secret}`));
    for (const change of changes) {
      if ("add" in change) {
        const { ssid, passphrase } = change.add;
        await step(`Adding the network ${ssid}`, () =>
          console.command(`wifi add ${quoted(ssid)} ${quoted(passphrase)}`),
        );
      } else {
        await step(`Removing the network ${change.remove}`, () =>
          console.command(`wifi remove ${quoted(change.remove)}`),
        );
      }
    }
    if (!sameHost(host, now.nextServer)) {
      await step(`Changing its server to ${host}`, () => console.command(`server ${host}`));
    }
    await step("Checking what it saved", async () => {
      const saved = await console.show();
      const expected = expectedNetworks(now.networks, changes);
      if (
        !saved.secret ||
        !sameHost(saved.nextServer, host) ||
        saved.networks.toSorted().join("\n") !== expected.toSorted().join("\n")
      ) {
        throw new Error("The board didn't save what it was sent: set it up again");
      }
    });
    const restarted = await step(
      "Restarting it",
      () =>
        console.command("reboot").then(
          () => true,
          (e: unknown) => {
            // It may go before its answer gets here
            if (e instanceof BoardGoneError) {
              return true;
            }
            if (e instanceof ConsoleError && e.message.includes("on trial")) {
              return false;
            }
            throw e;
          },
        ),
      (done) => (done ? "Restarting it" : "Not restarted: its new firmware is on trial"),
    );
    onDone({
      name: trimmed,
      steps: ran.filter((x) => x.state === "done"),
      restarted,
      // What it talks to after the restart, against what it talks to now
      newServer: sameHost(host, now.server) ? undefined : host,
    });
  }

  return (
    <Section title={again ? "Set it up again" : "Set it up"}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          const running = setUp()
            .catch((err: unknown) =>
              setError(
                err instanceof ConsoleError
                  ? `The board refused it: ${err.message}`
                  : err instanceof Error
                    ? err.message
                    : String(err),
              ),
            )
            .finally(() => setBusy(false));
          onRun(running);
        }}
      >
        {again && (
          <p className="text-warning-content bg-warning/30 rounded-lg p-3 text-sm">
            This board is set up already. Setting it up again gives it a new secret, and any it had
            stops working.
          </p>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-sm">Name</span>
          <input
            className="input w-full"
            value={name}
            required
            maxLength={MAX_BOARD_NAME}
            placeholder="Left Hymn Board"
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm">WiFi networks</legend>
          {networks.map((ssid) => (
            <div key={ssid} className="flex items-center justify-between gap-2">
              <span className={removed.has(ssid) ? "line-through opacity-50" : ""}>{ssid}</span>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() =>
                  setRemoved((r) => {
                    const next = new Set(r);
                    if (!next.delete(ssid)) {
                      next.add(ssid);
                    }
                    return next;
                  })
                }
              >
                {removed.has(ssid) ? "Keep" : "Remove"}
              </button>
            </div>
          ))}
          {added.map((network, i) => (
            // oxlint-disable-next-line react/no-array-index-key
            <div key={i} className="flex flex-wrap gap-2">
              <input
                className="input input-sm min-w-0 flex-1"
                aria-label="Network name"
                placeholder="Network name"
                autoComplete="off"
                value={network.ssid}
                onChange={(e) =>
                  setAdded((a) => a.map((n, j) => (j === i ? { ...n, ssid: e.target.value } : n)))
                }
              />
              <input
                className="input input-sm min-w-0 flex-1"
                aria-label="Password"
                placeholder="Password"
                type="password"
                // Not the admin's sign-in: browsers ignore "off" on a
                // password, and would offer or fill that
                autoComplete="new-password"
                value={network.passphrase}
                onChange={(e) =>
                  setAdded((a) =>
                    a.map((n, j) => (j === i ? { ...n, passphrase: e.target.value } : n)),
                  )
                }
              />
            </div>
          ))}
          <button
            type="button"
            className="btn btn-ghost btn-sm self-start"
            onClick={() => setAdded((a) => [...a, { ssid: "", passphrase: "" }])}
          >
            Add a network
          </button>
        </fieldset>

        <label className="flex flex-col gap-1">
          <span className="text-sm">Server</span>
          <input
            className="input w-full font-mono"
            value={server}
            required
            onChange={(e) => setServer(e.target.value)}
          />
        </label>
        {!sameHost(host, show.server) && (
          <p className="text-warning-content bg-warning/30 rounded-lg p-3 text-sm">
            After it restarts, the board talks to {host || "that server"} and shows its lines, not
            the ones it shows now.
          </p>
        )}

        <Steps steps={steps} />
        {error && <div className="text-error text-sm">{error}</div>}
        <button className="btn btn-primary" type="submit" disabled={busy}>
          {again ? "Set it up again" : "Set it up"}
        </button>
      </form>
    </Section>
  );
}

/** Whether two host names name the same host (they're case-insensitive). */
function sameHost(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The networks a board has after `changes`, from `current`. */
function expectedNetworks(
  current: readonly string[],
  changes: ReturnType<typeof networkSteps>,
): string[] {
  const has = new Set(current);
  for (const change of changes) {
    if ("add" in change) {
      has.add(change.add.ssid);
    } else {
      has.delete(change.remove);
    }
  }
  return [...has];
}

/** The steps of setting a board up, as they go. */
function Steps({ steps }: { steps: Step[] }) {
  if (steps.length === 0) {
    return null;
  }
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {steps.map((s) => (
        <li key={s.label} className={s.state === "failed" ? "text-error" : ""}>
          {s.state === "running" ? "…" : s.state === "done" ? "✓" : "✗"} {s.label}
        </li>
      ))}
    </ul>
  );
}
