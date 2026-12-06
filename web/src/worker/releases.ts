// Firmware releases on GitHub (device/README.md, "Releases"): release.yml
// attaches each one's OTA bundle and version to the GitHub release, and the
// admin's "Install on boards" offers one to the boards. The Worker downloads
// the bundle and checks its signatures with the release key before it's
// offered (firmware.ts), so the server never offers an image the boards
// would refuse, nor one that GitHub, or someone with its account, changed.

import type { Release } from "../shared/api";
import { FIRMWARE_VERSION_PATTERN, importOtaKey, releaseError } from "./firmware";

const GITHUB_API = "https://api.github.com";
const RELEASES_REPO = "iBelieve/ehymnboard";
/** How many of the newest releases the admin lists. */
const LISTED = 10;

export const BUNDLE_ASSET = "ehymnboard_ota_bundle.bin";
export const VERSION_ASSET = "firmware_version.txt";

/** No bigger than two whole slots: firmware.ts refuses anything bigger anyway. */
const MAX_BUNDLE_SIZE = 2 * 1000 * 1024 + 16;
const MAX_VERSION_SIZE = 256;

/** A release's asset, as GitHub lists it. */
type Asset = { name: string; size: number; url: string };

type GitHubRelease = Release & { assets: Asset[] };

/** A field of a JSON object, if it is one. */
function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const entries: [string, unknown][] = Object.entries(value);
  return entries.find(([name]) => name === key)?.[1];
}

function text(value: unknown, key: string): string {
  const v = field(value, key);
  return typeof v === "string" ? v : "";
}

function asset(value: unknown): Asset | null {
  const name = text(value, "name");
  const size = field(value, "size");
  const url = text(value, "browser_download_url");
  return name && url && typeof size === "number" ? { name, size, url } : null;
}

/** A release from GitHub, if it's published. */
function release(value: unknown, repo: string): GitHubRelease | null {
  const tag = text(value, "tag_name");
  const assets = field(value, "assets");
  if (!tag || field(value, "draft") === true || !Array.isArray(assets)) {
    return null;
  }
  const found = assets.map(asset).filter((a): a is Asset => a !== null);
  return {
    tag,
    // An untitled release goes by its tag, less the releases/ that every tag has
    name: text(value, "name") || tag.replace(/^releases\//, ""),
    // Made here, not taken from the answer: it's a link on the admin page.
    // Each of the tag's parts encoded, so a '#' or '?' in one stays in it
    url: `https://github.com/${repo}/releases/tag/${tag.split("/").map(encodeURIComponent).join("/")}`,
    publishedAt: text(value, "published_at"),
    installable: [BUNDLE_ASSET, VERSION_ASSET].every((name) => found.some((a) => a.name === name)),
    assets: found,
  };
}

/** What the Worker asks GitHub for. */
type Ask<T> = {
  url: string;
  headers?: Record<string, string>;
  /** Names it in a message. */
  what: string;
  /** The message if there's no such thing. */
  notFound?: string;
  read: (res: Response) => Promise<T>;
};

/**
 * GitHub's answer, read, or why there's none: GitHub unreachable, a status
 * other than 200, or a body cut off or not what `read` reads.
 */
async function get<T>({ url, headers = {}, what, notFound, read }: Ask<T>): Promise<T | string> {
  let res;
  try {
    res = await fetch(url, { headers: { "User-Agent": "hymnboard", ...headers } });
  } catch (e) {
    console.warn(`Couldn't reach ${url}: ${String(e)}`);
    return "Couldn't reach GitHub";
  }
  if (res.status === 404 && notFound) {
    return notFound;
  }
  if (!res.ok) {
    console.warn(`GitHub answered ${res.status} for ${url}: ${await res.text().catch(String)}`);
    return `GitHub answered ${res.status} for ${what}`;
  }
  try {
    return await read(res);
  } catch (e) {
    console.warn(`GitHub's answer for ${url} broke off: ${String(e)}`);
    return `GitHub's answer for ${what} broke off`;
  }
}

/** GitHub's API, as the Worker asks it. */
function api(env: Env) {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }
  // `||`, not `??`: a var set but empty means the default too
  const repo = env.RELEASES_REPO || RELEASES_REPO;
  return {
    repo,
    get: (path: string, what: string, notFound?: string) =>
      get({
        url: `${env.GITHUB_API || GITHUB_API}/repos/${repo}${path}`,
        headers,
        what,
        notFound,
        read: (res) => res.json<unknown>(),
      }),
  };
}

/** The newest releases, for the admin to pick one to install. */
export async function listReleases(env: Env): Promise<Release[] | string> {
  const github = api(env);
  const body = await github.get(`/releases?per_page=${LISTED}`, "the releases");
  if (typeof body === "string") {
    return body;
  }
  if (!Array.isArray(body)) {
    return "GitHub's list of releases isn't a list";
  }
  return body.flatMap((value) => {
    const found = release(value, github.repo);
    if (!found) {
      return [];
    }
    const { tag, name, url, publishedAt, installable } = found;
    return [{ tag, name, url, publishedAt, installable }];
  });
}

/** An asset's bytes, if it's no bigger than `max`. */
async function download(found: Asset, max: number): Promise<Uint8Array<ArrayBuffer> | string> {
  if (found.size > max) {
    return `${found.name} is ${found.size} bytes, more than a release's`;
  }
  const bytes = await get({
    url: found.url,
    what: found.name,
    read: async (res) => new Uint8Array(await res.arrayBuffer()),
  });
  return typeof bytes !== "string" && bytes.length > max
    ? `${found.name} is bigger than it said`
    : bytes;
}

/** The release key's public half, or why the server has none. */
async function releaseKey(env: Env): Promise<CryptoKey | string> {
  if (!env.OTA_PUBLIC_KEY) {
    return "The server has no OTA_PUBLIC_KEY to check releases with";
  }
  try {
    return await importOtaKey(env.OTA_PUBLIC_KEY);
  } catch (e) {
    console.warn(`OTA_PUBLIC_KEY: ${String(e)}`);
    return "The server's OTA_PUBLIC_KEY isn't a P-256 public key's PEM";
  }
}

/**
 * The OTA bundle and version of the release tagged `tag`, checked against
 * the release key, or why it can't be offered to the boards.
 */
export async function fetchRelease(
  env: Env,
  tag: string,
): Promise<{ version: string; bundle: Uint8Array<ArrayBuffer> } | string> {
  const key = await releaseKey(env);
  if (typeof key === "string") {
    return key;
  }
  const github = api(env);
  const body = await github.get(
    `/releases/tags/${encodeURIComponent(tag)}`,
    tag,
    `No release ${tag}`,
  );
  if (typeof body === "string") {
    return body;
  }
  const found = release(body, github.repo);
  const bundleAsset = found?.assets.find((a) => a.name === BUNDLE_ASSET);
  const versionAsset = found?.assets.find((a) => a.name === VERSION_ASSET);
  if (!found || !bundleAsset || !versionAsset) {
    return `${tag} has no firmware attached`;
  }
  const [version, bundle] = await Promise.all([
    download(versionAsset, MAX_VERSION_SIZE),
    download(bundleAsset, MAX_BUNDLE_SIZE),
  ]);
  if (typeof version === "string") {
    return version;
  }
  if (typeof bundle === "string") {
    return bundle;
  }
  const versionText = new TextDecoder().decode(version).trim();
  if (!FIRMWARE_VERSION_PATTERN.test(versionText) || versionText === "-") {
    return `${tag}'s ${VERSION_ASSET} isn't a version`;
  }
  const error = await releaseError(bundle, versionText, key);
  return error ? `${tag}: ${error}` : { version: versionText, bundle };
}
