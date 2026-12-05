// A board's USB serial console (device/src/config_console.h), as the "Set
// up a board" page talks to it over Web Serial: one command per line, each
// answered by a line starting "#ok" or "#err", in among the board's log.

/** What `show` reports: the board and its config, never a passphrase or the secret. */
export type BoardShow = {
  id: string;
  firmware: string;
  /** The server it's talking to now, and the one it will after its next boot. */
  server: string;
  nextServer: string;
  networks: string[];
  secret: boolean;
};

/** The two ends of a serial port, as Web Serial's SerialPort has them once open. */
export type SerialStreams = {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
};

/** A command the board refused: its "#err" reason. */
export class ConsoleError extends Error {}

/** The board's port closed: unplugged, or restarting. */
export class BoardGoneError extends Error {}

/** How long a command may take: a real board answers in milliseconds. */
const COMMAND_TIMEOUT_MS = 15_000;

/** A value for a command, in double quotes, with \" and \\ for a quote and a backslash. */
export function quoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Whether a value can go in a command: no control characters (a line ends at CR or LF). */
export function typeable(value: string): boolean {
  // oxlint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(value);
}

export class BoardConsole {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #timeoutMs: number;
  #partial = "";
  /** Answers ("#ok …" or "#err …") not yet taken by a command. */
  readonly #answers: string[] = [];
  #wake: (() => void) | undefined;
  #closed: Error | undefined;

  constructor(port: SerialStreams, timeoutMs = COMMAND_TIMEOUT_MS) {
    if (!port.readable || !port.writable) {
      throw new Error("The board's serial port isn't open");
    }
    this.#reader = port.readable.getReader();
    this.#writer = port.writable.getWriter();
    this.#timeoutMs = timeoutMs;
    // These reject as the port goes, which the reads and writes report
    this.#reader.closed.catch(() => undefined);
    this.#writer.closed.catch(() => undefined);
    void this.#read();
  }

  /**
   * Sends a command and answers what follows its "#ok" (or throws a
   * ConsoleError with its "#err" reason). A command the board doesn't answer
   * in time leaves the console unusable: its answer could still come, and be
   * taken for the next command's.
   */
  async command(line: string): Promise<string> {
    const answer = await this.#exchange(`${line}\n`, `\`${line.split(" ")[0] ?? line}\``);
    if (answer.startsWith("#err")) {
      throw new ConsoleError(answer.slice("#err".length).trim());
    }
    return answer.slice("#ok".length).trim();
  }

  /**
   * Ends whatever line the board holds, so the next command starts a line
   * of its own: what a write cut short, or a person at a terminal, left
   * there would otherwise be taken for its start. With a CR, as a lone LF
   * straight after a terminal's CR ends no line, so it would get no answer
   * (nor does the LF after this CR). Its answer is dropped.
   */
  async sync(): Promise<void> {
    await this.#exchange("\r\n", "a blank line");
  }

  /** Sends `text` (`what`, for errors) and answers the board's "#ok …" or "#err …". */
  async #exchange(text: string, what: string): Promise<string> {
    if (this.#closed) {
      // Not a BoardGoneError: nothing was sent, so nothing went because of it
      throw new Error(this.#closed.message, { cause: this.#closed });
    }
    // Anything that came before is an answer to nothing
    this.#answers.length = 0;
    const deadline = Date.now() + this.#timeoutMs;
    // A board that stopped reading never takes the write
    const written = this.#writer.write(new TextEncoder().encode(text));
    // Unless the deadline passes first, then it fails, with the abort
    written.catch(() => undefined);
    await this.#before(deadline, what, written);
    return this.#nextAnswer(what, deadline);
  }

  /** The board and its config. */
  async show(): Promise<BoardShow> {
    return parseShow(await this.command("show"));
  }

  /** Lets the port go. */
  async close(): Promise<void> {
    this.#closed ??= new Error("The board's serial port was closed");
    await this.#reader.cancel().catch(() => undefined);
    this.#reader.releaseLock();
    // Not awaited, nor close(): either waits for a write the board never took
    void this.#writer.abort().catch(() => undefined);
    this.#writer.releaseLock();
  }

  async #read() {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await this.#reader.read();
        if (done) {
          break;
        }
        this.#take(decoder.decode(value, { stream: true }));
      }
      this.#closed ??= new BoardGoneError("The board went away (unplugged, or restarting)");
    } catch (error) {
      this.#closed ??= new BoardGoneError("The board went away (unplugged, or restarting)", {
        cause: error,
      });
    }
    this.#wake?.();
  }

  #take(text: string) {
    const lines = (this.#partial + text).split(/\r\n|\r|\n/);
    this.#partial = lines.pop() ?? "";
    for (const line of lines) {
      if (/^#(ok|err)\b/.test(line)) {
        this.#answers.push(line);
      }
    }
    if (this.#answers.length > 0) {
      this.#wake?.();
    }
  }

  /** The console, stopped, for what the board didn't answer in time. */
  #stopped(what: string): Error {
    this.#closed ??= new Error(`The board didn't answer ${what}: connect it again, and try again`);
    return this.#closed;
  }

  /** `promise`, unless the deadline passes first. */
  async #before<T>(deadline: number, command: string, promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(this.#stopped(command)), deadline - Date.now());
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #nextAnswer(command: string, deadline: number): Promise<string> {
    for (;;) {
      const answer = this.#answers.shift();
      if (answer !== undefined) {
        return answer;
      }
      if (this.#closed) {
        throw this.#closed;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw this.#stopped(command);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        timer = setTimeout(resolve, left);
      });
      clearTimeout(timer);
      this.#wake = undefined;
    }
  }
}

/** `show`'s JSON, checked. */
export function parseShow(json: string): BoardShow {
  const value: unknown = JSON.parse(json);
  if (typeof value !== "object" || value === null) {
    throw new Error("The board's `show` isn't an object");
  }
  const field = (key: string): unknown => Object.entries(value).find(([k]) => k === key)?.[1];
  const text = (key: string): string => {
    const v = field(key);
    if (typeof v !== "string") {
      throw new Error(`The board's \`show\` has no ${key}`);
    }
    return v;
  };
  const networks = field("networks");
  const secret = field("secret");
  if (!Array.isArray(networks) || !networks.every((n) => typeof n === "string")) {
    throw new Error("The board's `show` has no networks");
  }
  if (typeof secret !== "boolean") {
    throw new Error("The board's `show` has no secret");
  }
  return {
    id: text("id"),
    firmware: text("firmware"),
    server: text("server"),
    nextServer: text("nextServer"),
    networks: networks.map(String),
    secret,
  };
}

/** The most networks a board keeps (device_config.h's MAX_NETWORKS). */
export const MAX_NETWORKS = 4;

/** A network to add, or whose passphrase to change. */
export type NewNetwork = { ssid: string; passphrase: string };

/** A change to a board's networks, as one console command. */
export type NetworkStep = { add: NewNetwork } | { remove: string };

// The rules device_config.cpp checks, so the page can refuse before it
// changes anything

/** Why a board won't take this SSID, if it won't: 1 to 32 bytes of text. */
export function ssidError(ssid: string): string | undefined {
  const bytes = new TextEncoder().encode(ssid).length;
  if (bytes < 1 || bytes > 32) {
    return `A network name is 1 to 32 bytes: ${JSON.stringify(ssid)} isn't`;
  }
  return typeable(ssid) ? undefined : `${JSON.stringify(ssid)} has a character a board can't take`;
}

/**
 * Why a board won't take this passphrase, if it won't: 8 to 63 printable
 * ASCII characters, or a 64-digit hex key. Boards don't join open networks.
 */
export function passphraseError(ssid: string, passphrase: string): string | undefined {
  if (passphrase === "") {
    return `${ssid} needs its password: boards don't join open networks`;
  }
  if (passphrase.length === 64) {
    return /^[0-9a-fA-F]{64}$/.test(passphrase)
      ? undefined
      : `${ssid}'s password is too long: 63 characters at most, or a 64-digit hex key`;
  }
  if (passphrase.length < 8 || passphrase.length > 63) {
    return `${ssid}'s password is 8 to 63 characters`;
  }
  return /^[\x20-\x7e]+$/.test(passphrase)
    ? undefined
    : `${ssid}'s password has a character a board can't take (letters, digits, spaces and ASCII punctuation only)`;
}

/** Why a board won't take this server, if it won't: a host name with a dot. */
export function hostError(host: string): string | undefined {
  const labels = host.split(".");
  const fine =
    host.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
  return fine ? undefined : "A server is a host name, like hymnboard.sonrise.io";
}

/**
 * The networks a board ends up with: those it has (`current`), less those
 * to remove, with those to add. Adding one it has changes its passphrase.
 */
export function networksAfter(
  current: readonly string[],
  remove: ReadonlySet<string>,
  add: readonly NewNetwork[],
): string[] {
  const added = add.map((n) => n.ssid);
  return [...new Set([...current.filter((ssid) => !remove.has(ssid)), ...added])];
}

/**
 * The commands that take a board from its networks (`current`) to
 * networksAfter()'s, in an order it takes: removes first, to make room,
 * but never its last network before another is in. A network both removed
 * and added is only added (a new passphrase). Throws if it would end with
 * none, or more than it keeps, or remove one whose name `show` couldn't give.
 */
export function networkSteps(
  current: readonly string[],
  remove: ReadonlySet<string>,
  add: readonly NewNetwork[],
): NetworkStep[] {
  const after = networksAfter(current, remove, add);
  if (after.length === 0) {
    throw new Error("A board needs at least one WiFi network");
  }
  if (after.length > MAX_NETWORKS) {
    throw new Error(`A board keeps at most ${MAX_NETWORKS} WiFi networks: remove one`);
  }
  // The last passphrase given for each
  const adds = [...new Map(add.map((n) => [n.ssid, n])).values()];
  const removes = current.filter((ssid) => !after.includes(ssid));
  // What `show` gave in place of bytes that aren't UTF-8 (a name typed at a
  // terminal in another encoding): sent back, it names no network the board has
  const unreadable = removes.find((ssid) => ssid.includes("�"));
  if (unreadable !== undefined) {
    throw new Error(
      `${unreadable} can't be removed from here: its name isn't UTF-8 text. Keep it, or remove it at a serial terminal`,
    );
  }
  const has = [...current];
  const steps: NetworkStep[] = [];
  while (removes.length > 0 || adds.length > 0) {
    const ssid = removes[0];
    if (ssid !== undefined && (has.length > 1 || adds.length === 0)) {
      removes.shift();
      steps.push({ remove: ssid });
      has.splice(has.indexOf(ssid), 1);
      continue;
    }
    const network = adds.shift();
    if (network) {
      steps.push({ add: network });
      if (!has.includes(network.ssid)) {
        has.push(network.ssid);
      }
    }
  }
  return steps;
}
