// The "Set up a board" page's side of a board's USB serial console
// (src/client/boardConsole.ts), against a fake board. The e2e tests run it
// against the real firmware in the emulator.
import { describe, expect, test } from "vitest";
import {
  BoardConsole,
  ConsoleError,
  parseShow,
  quoted,
  typeable,
} from "../src/client/boardConsole";

/**
 * A port whose board answers each line it's sent with `answer(line)`
 * (written in pieces, after some log, as a board's output arrives), or
 * nothing for undefined.
 */
function fakeBoard(answer: (line: string) => string | undefined) {
  const toBoard = new TransformStream<Uint8Array, Uint8Array>();
  const fromBoard = new TransformStream<Uint8Array, Uint8Array>();
  const sent: string[] = [];
  const out = fromBoard.writable.getWriter();
  const write = (text: string) => out.write(new TextEncoder().encode(text));
  void (async () => {
    const reader = toBoard.readable.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      buffer += decoder.decode(value);
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        sent.push(line);
        const reply = answer(line);
        if (reply !== undefined) {
          // Log around it, a CRLF, and the answer split mid-line
          await write(`Socket ping\r\n${reply.slice(0, 2)}`);
          await write(`${reply.slice(2)}\r\nAfter`);
          await write(" it\n");
        }
      }
    }
  })();
  return {
    port: { readable: fromBoard.readable, writable: toBoard.writable },
    sent,
    unplug: () => out.close(),
    write,
  };
}

const SHOW = {
  id: "E6614103E71F8D26",
  firmware: "a0e76ad",
  server: "hymnboard.sonrise.io",
  nextServer: "hymnboard.sonrise.io",
  networks: ["Church", 'Say "hi"'],
  secret: false,
};

describe("a command", () => {
  test("answers what follows #ok, picked out of the board's log", async () => {
    const board = fakeBoard((line) => (line === "show" ? `#ok ${JSON.stringify(SHOW)}` : "#ok"));
    const console = new BoardConsole(board.port);
    expect(await console.show()).toEqual(SHOW);
    expect(await console.command(`wifi add ${quoted("Guest")} ${quoted("pass")}`)).toBe("");
    expect(board.sent).toEqual(["show", 'wifi add "Guest" "pass"']);
    await console.close();
  });

  test("throws the board's reason for #err", async () => {
    const board = fakeBoard(() => "#err never the last network");
    const console = new BoardConsole(board.port);
    const refused = console.command('wifi remove "Church"');
    await expect(refused).rejects.toThrow(ConsoleError);
    await expect(refused).rejects.toThrow("never the last network");
  });

  test("ignores an answer that came before it was sent", async () => {
    const board = fakeBoard((line) => (line === "secret" ? "#ok" : undefined));
    const console = new BoardConsole(board.port);
    await board.write("#err stale\n");
    // Let the stale answer arrive first
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await console.command("secret")).toBe("");
  });

  test("gives up on a board that doesn't answer", async () => {
    const board = fakeBoard(() => undefined);
    const console = new BoardConsole(board.port, 50);
    await expect(console.command("show")).rejects.toThrow("didn't answer `show`");
  });

  test("fails at once when the board goes away", async () => {
    const board = fakeBoard(() => undefined);
    const console = new BoardConsole(board.port);
    const pending = console.command("reboot");
    await board.unplug();
    await expect(pending).rejects.toThrow("went away");
  });
});

test("quoted() escapes what the console unescapes", () => {
  expect(quoted("plain")).toBe('"plain"');
  expect(quoted('a "b" \\ c')).toBe('"a \\"b\\" \\\\ c"');
});

test("typeable() refuses what would end the line or isn't text", () => {
  expect(typeable("Church WiFi 5G!")).toBe(true);
  expect(typeable("café")).toBe(true);
  for (const value of ["a\nb", "a\rb", "a\tb", "\u0000", "\u007f"]) {
    expect(typeable(value), JSON.stringify(value)).toBe(false);
  }
});

test("parseShow() refuses what isn't show's JSON", () => {
  expect(parseShow(JSON.stringify(SHOW))).toEqual(SHOW);
  for (const bad of [
    "[]",
    "null",
    JSON.stringify({ ...SHOW, id: 1 }),
    JSON.stringify({ ...SHOW, networks: [1] }),
    JSON.stringify({ ...SHOW, secret: "no" }),
  ]) {
    expect(() => parseShow(bad), bad).toThrow();
  }
});
