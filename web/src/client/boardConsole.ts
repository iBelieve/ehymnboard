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
    void this.#read();
  }

  /**
   * Sends a command and answers what follows its "#ok" (or throws a
   * ConsoleError with its "#err" reason).
   */
  async command(line: string): Promise<string> {
    // Anything that came before is an answer to nothing
    this.#answers.length = 0;
    await this.#writer.write(new TextEncoder().encode(`${line}\n`));
    const answer = await this.#nextAnswer(line.split(" ")[0] ?? line);
    if (answer.startsWith("#err")) {
      throw new ConsoleError(answer.slice("#err".length).trim());
    }
    return answer.slice("#ok".length).trim();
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
    await this.#writer.close().catch(() => undefined);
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
      this.#closed ??= new Error("The board went away (unplugged, or restarting)");
    } catch (error) {
      this.#closed ??= new Error("The board went away (unplugged, or restarting)", {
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

  async #nextAnswer(command: string): Promise<string> {
    const deadline = Date.now() + this.#timeoutMs;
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
        throw new Error(`The board didn't answer \`${command}\``);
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
