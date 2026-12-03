import { useEffect, useRef, useState } from "react";
import { MAX_BOARD_NAME } from "../shared/api";
import { fetchState, setUpBoard } from "./api";
import { BoardConsole, type BoardShow, ConsoleError, quoted, typeable } from "./boardConsole";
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

/**
 * "Set up a board" (admins only): talks to a board plugged into this
 * computer over Web Serial (its USB console, device/src/config_console.h),
 * makes its record on the server, writes the secret the server made for it,
 * changes its WiFi networks and server, and restarts it.
 */
export function SetUpBoardPage() {
  const [board, setBoard] = useState<Connected>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ name: string; steps: Step[] }>();
  // Let the board go when the page does
  const current = useRef<Connected>(undefined);
  useEffect(() => {
    current.current = board;
  }, [board]);
  useEffect(() => () => void disconnect(current.current), []);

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
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    await disconnect(board);
    setBoard(undefined);
    let port: SerialPort | undefined;
    try {
      port = await navigator.serial.requestPort({ filters: [{ usbVendorId: PICO_VENDOR_ID }] });
      await port.open({ baudRate: 115_200 });
      const console = new BoardConsole(port);
      const show = await console.show().catch(async (e: unknown) => {
        await console.close();
        throw e;
      });
      const record = (await fetchState()).devices.find((d) => d.id === show.id && d.known);
      setBoard({ port, console, show, knownAs: record?.name });
    } catch (e) {
      await port?.close().catch(() => undefined);
      // Closing the browser's port picker isn't an error
      if (!(e instanceof DOMException && e.name === "NotFoundError")) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsPage title="Set up a board">
      <Section title="Connect a board">
        <p className="mb-4 text-sm opacity-75">
          Plug the board into this computer with a USB cable, then pick it from the list the browser
          shows. Its panels keep showing what they show now.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className={`btn ${board ? "btn-ghost" : "btn-primary"}`}
            disabled={busy}
            onClick={() => void connect()}
          >
            {board ? "Connect another board" : "Connect a board"}
          </button>
          <a className="link text-sm" href="#boards">
            Hymn Boards
          </a>
        </div>
        {error && <div className="text-error mt-4 text-sm">{error}</div>}
      </Section>
      {board && !done && (
        <>
          <BoardFacts board={board} />
          <SetUpForm
            key={board.show.id}
            board={board}
            onDone={(name, steps) => {
              setDone({ name, steps });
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
            {done.name} is set up. It restarts to use its new settings, and its panels keep showing
            what they show now. It's on the{" "}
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

async function disconnect(board: Connected | undefined) {
  if (board) {
    await board.console.close();
    await board.port.close().catch(() => undefined);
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
    ["WiFi networks", show.networks.length > 0 ? show.networks.join(", ") : "None"],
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

type NewNetwork = { ssid: string; passphrase: string };

/** The board's name, its networks and server, and the steps of setting it up. */
function SetUpForm({
  board,
  onDone,
}: {
  board: Connected;
  onDone: (name: string, steps: Step[]) => void;
}) {
  const { show } = board;
  const [name, setName] = useState(board.knownAs ?? "");
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [added, setAdded] = useState<NewNetwork[]>(
    show.networks.length === 0 ? [{ ssid: "", passphrase: "" }] : [],
  );
  const [server, setServer] = useState(show.nextServer);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function setUp() {
    const trimmed = name.trim();
    const adding = added.filter((n) => n.ssid !== "");
    const kept = show.networks.filter((ssid) => !removed.has(ssid));
    const host = server.trim();
    const refusal = check(trimmed, adding, kept, host);
    if (refusal) {
      throw new Error(refusal);
    }
    const { console } = board;
    setSteps([]);
    // What's been done, for onDone (steps is what's been rendered)
    const ran: Step[] = [];
    async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
      const shown = (state: Step["state"]) => {
        ran.push({ label, state });
        setSteps((s) => [...s.filter((x) => x.label !== label), { label, state }]);
      };
      shown("running");
      try {
        const result = await run();
        shown("done");
        return result;
      } catch (e) {
        shown("failed");
        throw e;
      }
    }
    const secret = await step("Saving the board on the server", () => setUpBoard(show.id, trimmed));
    await step("Writing its secret", () => console.command(`secret ${secret}`));
    for (const network of adding) {
      await step(`Adding the network ${network.ssid}`, () =>
        console.command(`wifi add ${quoted(network.ssid)} ${quoted(network.passphrase)}`),
      );
    }
    for (const ssid of removed) {
      await step(`Removing the network ${ssid}`, () =>
        console.command(`wifi remove ${quoted(ssid)}`),
      );
    }
    if (host !== show.nextServer) {
      await step(`Changing its server to ${host}`, () => console.command(`server ${host}`));
    }
    await step("Checking what it saved", async () => {
      const saved = await console.show();
      const expected = [...kept, ...adding.map((n) => n.ssid)];
      if (
        !saved.secret ||
        saved.nextServer !== host ||
        saved.networks.length !== new Set(expected).size ||
        !expected.every((ssid) => saved.networks.includes(ssid))
      ) {
        throw new Error("The board didn't save what it was sent: set it up again");
      }
    });
    await step("Restarting it", () =>
      console.command("reboot").catch((e: unknown) => {
        // It may go before its answer gets here
        if (e instanceof ConsoleError) {
          throw e;
        }
        return "";
      }),
    );
    onDone(
      trimmed,
      ran.filter((x) => x.state === "done"),
    );
  }

  return (
    <Section title={show.secret ? "Set it up again" : "Set it up"}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          setUp()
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
        }}
      >
        {show.secret && (
          <p className="text-warning-content bg-warning/30 rounded-lg p-3 text-sm">
            This board has a secret. Setting it up again gives it a new one, and the old one stops
            working.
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
          {show.networks.map((ssid) => (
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
                autoComplete="off"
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

        <Steps steps={steps} />
        {error && <div className="text-error text-sm">{error}</div>}
        <button className="btn btn-primary" type="submit" disabled={busy}>
          {show.secret ? "Set it up again" : "Set it up"}
        </button>
      </form>
    </Section>
  );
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

/** Why the form can't be sent as it is, if it can't. */
function check(name: string, adding: NewNetwork[], kept: string[], host: string) {
  if (name === "" || name.length > MAX_BOARD_NAME) {
    return `A board's name is 1 to ${MAX_BOARD_NAME} characters`;
  }
  if (kept.length + adding.length === 0) {
    return "A board needs at least one WiFi network";
  }
  if (adding.some((n) => !typeable(n.ssid) || !typeable(n.passphrase))) {
    return "A network's name or password has a character a board can't take";
  }
  if (!/^[A-Za-z0-9.-]+$/.test(host)) {
    return "A server is a host name, like hymnboard.sonrise.io";
  }
  return undefined;
}
