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

/** `fetch`, or why GitHub couldn't be reached. */
async function get(url: string, headers: Record<string, string>): Promise<Response | string> {
  try {
    return await fetch(url, { headers });
  } catch (e) {
    console.warn(`Couldn't reach ${url}: ${String(e)}`);
    return "Couldn't reach GitHub";
  }
}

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

/** A release from GitHub's list, if it's published. */
function release(value: unknown): GitHubRelease | null {
  const tag = text(value, "tag_name");
  const assets = field(value, "assets");
  if (!tag || field(value, "draft") === true || !Array.isArray(assets)) {
    return null;
  }
  const found = assets.map(asset).filter((a): a is Asset => a !== null);
  return {
    tag,
    name: text(value, "name") || tag,
    url: text(value, "html_url"),
    publishedAt: text(value, "published_at"),
    installable: [BUNDLE_ASSET, VERSION_ASSET].every((name) => found.some((a) => a.name === name)),
    assets: found,
  };
}

/** The newest releases, from GitHub, or why they couldn't be had. */
async function githubReleases(env: Env): Promise<GitHubRelease[] | string> {
  const api = env.GITHUB_API ?? GITHUB_API;
  const repo = env.RELEASES_REPO ?? RELEASES_REPO;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "hymnboard",
  };
  if (env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }
  const res = await get(`${api}/repos/${repo}/releases?per_page=${LISTED}`, headers);
  if (typeof res === "string") {
    return res;
  }
  if (!res.ok) {
    console.warn(`GitHub answered ${res.status} for ${repo}'s releases: ${await res.text()}`);
    return `GitHub answered ${res.status} for the releases`;
  }
  const body: unknown = await res.json();
  if (!Array.isArray(body)) {
    return "GitHub's list of releases isn't a list";
  }
  return body.map(release).filter((r): r is GitHubRelease => r !== null);
}

/** The newest releases, for the admin to pick one to install. */
export async function listReleases(env: Env): Promise<Release[] | string> {
  const releases = await githubReleases(env);
  return typeof releases === "string"
    ? releases
    : releases.map(({ tag, name, url, publishedAt, installable }) => ({
        tag,
        name,
        url,
        publishedAt,
        installable,
      }));
}

/** An asset's bytes, if it's no bigger than `max`. */
async function download(found: Asset, max: number): Promise<Uint8Array<ArrayBuffer> | string> {
  if (found.size > max) {
    return `${found.name} is ${found.size} bytes, more than a release's`;
  }
  const res = await get(found.url, { "User-Agent": "hymnboard" });
  if (typeof res === "string") {
    return res;
  }
  if (!res.ok) {
    return `GitHub answered ${res.status} for ${found.name}`;
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length > max ? `${found.name} is bigger than it said` : bytes;
}

/**
 * The OTA bundle and version of the release tagged `tag`, checked against
 * the release key, or why it can't be offered to the boards.
 */
export async function fetchRelease(
  env: Env,
  tag: string,
): Promise<{ version: string; bundle: Uint8Array<ArrayBuffer> } | string> {
  if (!env.OTA_PUBLIC_KEY) {
    return "The server has no OTA_PUBLIC_KEY to check releases with";
  }
  const releases = await githubReleases(env);
  if (typeof releases === "string") {
    return releases;
  }
  const found = releases.find((r) => r.tag === tag);
  const bundleAsset = found?.assets.find((a) => a.name === BUNDLE_ASSET);
  const versionAsset = found?.assets.find((a) => a.name === VERSION_ASSET);
  if (!found || !bundleAsset || !versionAsset) {
    return `No release ${tag} with firmware among the newest ${LISTED}`;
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
  const error = await releaseError(bundle, versionText, await importOtaKey(env.OTA_PUBLIC_KEY));
  return error ? `${tag}: ${error}` : { version: versionText, bundle };
}
