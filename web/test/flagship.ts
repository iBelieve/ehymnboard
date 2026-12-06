import { env } from "cloudflare:test";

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

/** `flag` on for `boards` (or no board, though on), off for the rest. */
export function setBoardFlag(flag: string, boards: string[]) {
  return flagshipAdmin().putFlag({
    key: flag,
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
}

/** Takes `flag` out of the store, so it's off. */
export async function deleteFlag(flag: string) {
  await flagshipAdmin()
    .deleteFlag(flag)
    .catch(() => undefined);
}
