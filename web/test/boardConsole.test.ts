// The "Set up a board" page's side of a board's USB serial console
// (src/client/boardConsole.ts), against a fake board. The e2e tests run it
// against the real firmware in the emulator.
import { describe, expect, test } from "vitest";
import {
  BoardConsole,
  BoardGoneError,
  hostError,
  MAX_NETWORKS,
  type NetworkStep,
  networkSteps,
  passphraseError,
  ssidError,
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
  })().catch(() => undefined); // The page let the port go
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

  test("sync() ends the line the board holds with a CR, and drops its answer", async () => {
    const board = fakeBoard((line) =>
      line === "show" ? `#ok ${JSON.stringify(SHOW)}` : "#err unknown command",
    );
    const console = new BoardConsole(board.port);
    await console.sync();
    expect(await console.show()).toEqual(SHOW);
    // This fake ends lines at LF only, so it sees the CR
    expect(board.sent).toEqual(["\r", "show"]);
    await console.close();
  });

  test("ignores an answer that came before it was sent", async () => {
    const board = fakeBoard((line) => (line === "secret" ? "#ok" : undefined));
    const console = new BoardConsole(board.port);
    await board.write("#err stale\n");
    // Let the stale answer arrive first
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await console.command("secret")).toBe("");
  });

  test("gives up on a board that doesn't answer, and takes no more commands", async () => {
    // Its answer could still come, and be taken for the next command's
    let late: (() => void) | undefined;
    const board = fakeBoard((line) => {
      late = () => void board.write(`#ok ${line}\n`);
      return undefined;
    });
    const console = new BoardConsole(board.port, 50);
    await expect(console.command("show")).rejects.toThrow("didn't answer `show`");
    late?.();
    await expect(console.command("secret")).rejects.toThrow("didn't answer `show`");
    expect(board.sent).toEqual(["show"]);
  });

  test("gives up on a board that doesn't take what's written", async () => {
    const stuck = new WritableStream<Uint8Array>({ write: () => new Promise<void>(() => {}) });
    const console = new BoardConsole({ readable: new ReadableStream(), writable: stuck }, 50);
    await expect(console.command("show")).rejects.toThrow("didn't answer `show`");
    // And lets the port go all the same
    await console.close();
  });

  test("fails at once when the board goes away", async () => {
    const board = fakeBoard(() => undefined);
    const console = new BoardConsole(board.port);
    const pending = console.command("reboot");
    await board.unplug();
    await expect(pending).rejects.toThrow(BoardGoneError);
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

const n = (ssid: string) => ({ ssid, passphrase: "passphrase" });
/** Runs the steps as a board would, refusing what it refuses. */
function run(current: string[], steps: NetworkStep[]) {
  const has = [...current];
  for (const step of steps) {
    if ("remove" in step) {
      expect(has, `no such network: ${step.remove}`).toContain(step.remove);
      expect(has.length, `never the last: ${step.remove}`).toBeGreaterThan(1);
      has.splice(has.indexOf(step.remove), 1);
    } else if (!has.includes(step.add.ssid)) {
      expect(has.length, `room for ${step.add.ssid}`).toBeLessThan(MAX_NETWORKS);
      has.push(step.add.ssid);
    }
  }
  return has.toSorted();
}

describe("networkSteps()", () => {
  test("swaps a network on a full board: the remove makes room first", () => {
    const steps = networkSteps(["A", "B", "C", "D"], new Set(["D"]), [n("E")]);
    expect(steps).toEqual([{ remove: "D" }, { add: n("E") }]);
    expect(run(["A", "B", "C", "D"], steps)).toEqual(["A", "B", "C", "E"]);
  });

  test("replaces a board's only network: the new one goes in first", () => {
    const steps = networkSteps(["A"], new Set(["A"]), [n("B")]);
    expect(steps).toEqual([{ add: n("B") }, { remove: "A" }]);
    expect(run(["A"], steps)).toEqual(["B"]);
  });

  test("replaces every network of a full board", () => {
    const old = ["A", "B", "C", "D"];
    const steps = networkSteps(old, new Set(old), ["E", "F", "G", "H"].map(n));
    expect(run(old, steps)).toEqual(["E", "F", "G", "H"]);
  });

  test("a network removed and added again keeps it, with the new password", () => {
    const steps = networkSteps(["A", "B"], new Set(["A"]), [{ ssid: "A", passphrase: "new one!" }]);
    expect(steps).toEqual([{ add: { ssid: "A", passphrase: "new one!" } }]);
  });

  test("refuses to remove a network whose name show() couldn't give", () => {
    // Bytes that aren't UTF-8 came back as U+FFFD, which names no network
    expect(() => networkSteps(["Caf�", "B"], new Set(["Caf�"]), [])).toThrow("UTF-8");
    // Kept, it's left alone
    expect(networkSteps(["Caf�", "B"], new Set(["B"]), [n("C")])).toEqual([
      { remove: "B" },
      { add: n("C") },
    ]);
  });

  test("refuses to leave a board with none, or too many", () => {
    expect(() => networkSteps(["A"], new Set(["A"]), [])).toThrow("at least one");
    expect(() => networkSteps(["A", "B", "C", "D"], new Set(), [n("E")])).toThrow("at most 4");
  });

  test("never leaves a board with none or too many, whatever is asked", () => {
    const names = ["A", "B", "C", "D", "E", "F"];
    for (let seed = 0; seed < 2000; seed++) {
      // A small deterministic shuffle of which networks it has, drops and adds
      const pick = (salt: number) => names.filter((_, i) => ((seed * 7 + salt) >> i) & 1);
      const current = pick(1).slice(0, MAX_NETWORKS);
      const remove = new Set(pick(3));
      const add = pick(5).map(n);
      const after = [
        ...new Set([...current.filter((s) => !remove.has(s)), ...add.map((a) => a.ssid)]),
      ].toSorted();
      // It throws only for an end with none or too many
      if (after.length === 0 || after.length > MAX_NETWORKS) {
        expect(() => networkSteps(current, remove, add)).toThrow();
        continue;
      }
      expect(run(current, networkSteps(current, remove, add))).toEqual(after);
    }
  });
});

test("ssidError(), passphraseError() and hostError() refuse what a board refuses", () => {
  expect(ssidError("Church WiFi")).toBeUndefined();
  expect(ssidError("é".repeat(16))).toBeUndefined();
  expect(ssidError("é".repeat(17))).toMatch("32 bytes");
  expect(ssidError("")).toMatch("32 bytes");
  expect(ssidError("a\tb")).toMatch("character");

  expect(passphraseError("X", "church12")).toBeUndefined();
  expect(passphraseError("X", "a".repeat(63))).toBeUndefined();
  expect(passphraseError("X", "ab".repeat(32))).toBeUndefined();
  expect(passphraseError("X", "church1")).toMatch("8 to 63");
  expect(passphraseError("X", "g".repeat(64))).toMatch("hex key");
  expect(passphraseError("X", "")).toMatch("open networks");
  expect(passphraseError("X", "café latte")).toMatch("character");

  expect(hostError("hymnboard.sonrise.io")).toBeUndefined();
  expect(hostError("a-b.example")).toBeUndefined();
  for (const host of ["localhost", "default", "-a.example", "a-.example", "a..b", "a b.c", ""]) {
    expect(hostError(host), host).toBeDefined();
  }
});
