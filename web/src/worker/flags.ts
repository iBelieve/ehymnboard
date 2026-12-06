// Feature flags, from Cloudflare Flagship: the FLAGS binding is the app
// "hymnboard" (Compute > Flagship in the dashboard), so a flag is turned on
// for a board, some boards or all of them there, and off again, without a
// deploy or a firmware release. A flag that isn't there is off; one that
// can't be evaluated (Flagship unreachable, or slower than FLAG_TIMEOUT_MS)
// is unknown, and its caller keeps what it last had. Locally (`pnpm dev`, the
// tests, the e2e tests' server) the binding is Wrangler's own store, empty
// until a flag is made in it, so every flag is off unless a test makes it
// (the Worker tests through its admin API; the e2e tests' server makes
// partial-refresh on for every board).

/**
 * Boards update their panels with a partial refresh, which doesn't flash,
 * instead of a full one (the state message's "partial" option). The flag's
 * rules can match a board's `deviceId` (also its `targetingKey`, for
 * percentage rollouts) or `board`, its name.
 */
export const PARTIAL_REFRESH_FLAG = "partial-refresh";

/**
 * A board's socket is refused unless it sends a secret (see boards.ts): its
 * own, or, if it has none yet, one to enroll while an admin lets it. Turn it
 * on for a board only once the server has its secret (set up, or enrolled):
 * firmware that makes its own sends one from its first boot, but until it's
 * enrolled that counts as none. Off, a board may connect with no secret, as
 * firmware from before secrets does; never with a wrong one.
 */
export const REQUIRE_BOARD_SECRET_FLAG = "require-board-secret";

/** Flagship's answer for a flag that isn't in the app, which is off. */
const FLAG_NOT_FOUND = "FLAG_NOT_FOUND";

/**
 * How long a flag's evaluation may take before it counts as unknown. Every
 * state a board gets (and so the admin's Apply, and a board's connect, which
 * gives up after 30 s) waits on it, so a slow or stuck Flagship mustn't hold
 * them up.
 */
export const FLAG_TIMEOUT_MS = 2_000;

/**
 * Whether Flagship lets this board update its panels partially, or
 * `undefined` if it couldn't say: the binding answers the default, with an
 * error code, when it can't evaluate a flag, and that mustn't read as the
 * flag turning off (a board would flash its next update for nothing). Nor
 * may an answer that doesn't come within FLAG_TIMEOUT_MS.
 */
export async function partialRefreshFor(
  flags: Pick<Flagship, "getBooleanDetails">,
  deviceId: string,
  board: string,
): Promise<boolean | undefined> {
  return booleanFlagFor(flags, PARTIAL_REFRESH_FLAG, deviceId, board);
}

/**
 * Whether Flagship wants this board's socket refused without its secret, or
 * `undefined` if it couldn't say. A caller that can't tell lets it connect:
 * a board mustn't be shut out by Flagship being slow. Its rules match the
 * board's `deviceId` (or `targetingKey`) only.
 */
export async function requireBoardSecretFor(
  flags: Pick<Flagship, "getBooleanDetails">,
  deviceId: string,
): Promise<boolean | undefined> {
  return booleanFlagFor(flags, REQUIRE_BOARD_SECRET_FLAG, deviceId);
}

/**
 * A boolean flag for a board, whose rules can match its `deviceId` (also its
 * `targetingKey`, for percentage rollouts) or, if given, `board`, its name.
 * A security flag isn't given the name: an admin can change it, which would
 * take the board out of a rule on it without a word.
 */
async function booleanFlagFor(
  flags: Pick<Flagship, "getBooleanDetails">,
  flag: string,
  deviceId: string,
  board?: string,
): Promise<boolean | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const details = await Promise.race([
      flags.getBooleanDetails(
        flag,
        false,
        board === undefined
          ? { targetingKey: deviceId, deviceId }
          : { targetingKey: deviceId, deviceId, board },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`no answer within ${FLAG_TIMEOUT_MS} ms`));
        }, FLAG_TIMEOUT_MS);
      }),
    ]);
    if (details.errorCode === undefined || details.errorCode === FLAG_NOT_FOUND) {
      return details.value;
    }
    console.warn(
      `Flagship: couldn't evaluate ${flag} for ${deviceId}: ${details.errorCode} ${details.errorMessage ?? ""}`,
    );
  } catch (error) {
    console.warn(`Flagship: couldn't evaluate ${flag} for ${deviceId}:`, error);
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}
