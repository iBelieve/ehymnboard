// The boards this server knows: a record each in the HymnBoard Durable
// Object (the `boards` table, see migrations.ts), with its name, its place
// in the admin's list, its healthchecks.io check and the SHA-256 of its
// secret. Only these boards, and the deploy's EXTRA_DEVICE_IDS (the e2e
// tests' emulated board), may open a socket.
//
// A board's secret is 32 random bytes it keeps in its config sector (see
// device/src/device_config.h) and sends on its socket's upgrade as
// `Authorization: Bearer <64 hex digits>`, always over TLS with the
// certificate checked. The server keeps only the hash. A board gets one by
// setup over USB (POST /api/boards, from the admin's "Set up a board"
// page to write the secret this server makes), or by enrolling: while an
// admin lets a board without a secret enroll (for an hour from "Let it
// enroll" or "Reset secret" on the Hymn Boards page), the first secret it
// sends is taken as its own. Not before: the board ids aren't secret, and
// anyone could claim one's secret first. Outside that hour a board without
// a secret that sends one is treated as sending none. From then on a socket
// with another secret is refused, and one with none is while the board's
// socket with its secret is open (it mustn't be knocked off by one that
// can't prove anything). Once Flagship's require-board-secret flag is on for
// a board, a socket from it with no secret is refused, whether or not it
// has one yet.

/** A board's id, as the firmware sends it: the flash chip's unique id. */
export const BOARD_ID_PATTERN = /^[0-9A-F]{16}$/;

export { MAX_BOARD_NAME } from "../shared/api";

/** A board's record, as stored. */
export type BoardRecord = {
  id: string;
  name: string;
  position: number;
  healthcheck_url: string | null;
  secret_hash: string | null;
  /** When the board got its secret, and how: "setup" or "enrolled". */
  secret_set_at: string | null;
  secret_set_by: string | null;
  /** Until when it may enroll the secret it sends, if it has none. */
  enroll_until: string | null;
  /** When "Set up a board" made the record: null for the first two boards. */
  added_at: string | null;
};

/** How long "Let it enroll" lets a board without a secret enroll the one it sends. */
export const ENROLL_WINDOW_MS = 60 * 60_000;

/** A secret as a board sends it: 32 bytes in hex. */
const SECRET_PATTERN = /^[0-9a-fA-F]{64}$/;

/**
 * The secret in a socket upgrade's `Authorization: Bearer`: undefined if
 * there's no such header, null if it holds something else.
 */
export function bearerSecret(header: string | null): string | null | undefined {
  if (header === null) {
    return undefined;
  }
  const secret = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  return secret !== undefined && SECRET_PATTERN.test(secret) ? secret.toLowerCase() : null;
}

/** A new secret, in hex, as "Set up a board" writes it to a board. */
export function newSecret(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

/** What's stored of a secret: the SHA-256 of its 32 bytes, in hex. */
export async function hashSecret(secret: string): Promise<string> {
  const bytes = new Uint8Array(secret.match(/../g)?.map((byte) => Number.parseInt(byte, 16)) ?? []);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** Whether two hashes are equal, in time that doesn't depend on where they differ. */
export function sameHash(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let differences = 0;
  for (let i = 0; i < a.length; i++) {
    differences |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return differences === 0;
}

/**
 * A healthchecks.io ping URL, or why it isn't one: https, with nothing after
 * its path, which pings add /log or /fail to. A check's URL with a signal
 * already on it (/fail, /log, /start or an exit status) would turn every
 * ping into that signal, or into a URL healthchecks.io refuses.
 */
export function healthcheckUrlError(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "Not a URL";
  }
  if (parsed.protocol !== "https:") {
    return "A healthcheck URL is https://";
  }
  if (parsed.search !== "" || parsed.hash !== "" || url.includes("?") || url.includes("#")) {
    return "A healthcheck URL has no query or fragment";
  }
  if (/\/(?:fail|log|start|\d{1,3})$/.test(parsed.pathname)) {
    return "A healthcheck URL is the check's own, without /fail, /log, /start or an exit status";
  }
  return parsed.pathname.endsWith("/") ? "A healthcheck URL doesn't end in /" : undefined;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Like the Flask server: don't let a slow healthchecks.io hold a request open.
const HEALTHCHECK_TIMEOUT_MS = 10_000;

/**
 * Whether this server is the one the boards' healthchecks.io checks belong
 * to: HEALTHCHECKS=on in the production Worker (wrangler.jsonc), never in
 * previews, `pnpm dev` (vite.config.ts) or the e2e tests' server. The Worker
 * tests turn it on too, with fetch stubbed.
 */
export function healthchecksOn(env: { HEALTHCHECKS?: string }): boolean {
  return env.HEALTHCHECKS === "on";
}

/**
 * Pings a board's healthchecks.io check, `url` from its record. path is ""
 * (success), "/log" or "/fail". Failures are logged, never thrown.
 */
export async function pingHealthcheck(
  board: { id: string; healthcheck_url: string | null } | undefined,
  path: "" | "/log" | "/fail",
  data: string,
): Promise<void> {
  if (!board?.healthcheck_url) {
    console.log(`Warning: No healthcheck URL found for ${board?.id}`);
    return;
  }
  try {
    const res = await fetch(board.healthcheck_url + path, {
      method: "POST",
      body: data,
      signal: AbortSignal.timeout(HEALTHCHECK_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.log(
        `Warning: Healthcheck ping ${path || "(success)"} for ${board.id} answered ${res.status}`,
      );
    }
  } catch (error) {
    console.log(
      `Warning: Healthcheck ping ${path || "(success)"} failed for ${board.id}: ${String(error)}`,
    );
  }
}
