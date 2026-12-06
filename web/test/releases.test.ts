// Installing a firmware release from GitHub (src/worker/releases.ts): the
// admin lists the newest releases, and "Install on boards" offers one's
// firmware once its images check out against the release key. GitHub is a
// stand-in (fetch, stubbed), serving releases signed with the test key,
// whose public half is the tests' OTA_PUBLIC_KEY.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { BoardState, Release } from "../src/shared/api";
import { fetchRelease, listReleases } from "../src/worker/releases";
import { bundle } from "./bundle";
import { BASE, jsonRequest, signInAsAdmin } from "./signIn";
import { otherKey, signedBundle, signedImage } from "./signed";

const REPO = "https://api.github.com/repos/iBelieve/ehymnboard";
const LIST = `${REPO}/releases?per_page=10`;
const VERSION = "abc1234-20261206120000";
const TAG = "releases/2026-12-06";

type Bytes = Uint8Array<ArrayBuffer>;

/** A release as GitHub lists it. */
type Listed = {
  tag_name: string;
  name: string;
  html_url: string;
  published_at: string;
  draft: boolean;
  assets: { name: string; size: number; browser_download_url: string }[];
};

let AUTH: Record<string, string>;
/** The stand-in's releases, and the bytes of each asset by its URL. */
let releases: Listed[];
let assets: Map<string, Bytes>;
let listStatus: number;
/** The URLs the Worker fetched. */
let fetched: { url: string; auth: string | null }[];

function admin(method: string, path: string, body?: unknown, auth = AUTH) {
  return jsonRequest(method, path, body, auth);
}

/** A release as GitHub lists it, with these assets. */
function publish(tag: string, files: Record<string, Bytes | string>, draft = false) {
  const listed = Object.entries(files).map(([name, data]) => {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const url = `https://github.com/iBelieve/ehymnboard/releases/download/${tag}/${name}`;
    assets.set(url, bytes);
    return { name, size: bytes.length, browser_download_url: url };
  });
  releases.push({
    tag_name: tag,
    name: `Advent 2 A+D 2026 (${tag})`,
    html_url: `https://github.com/iBelieve/ehymnboard/releases/tag/${tag}`,
    published_at: "2026-12-06T12:00:00Z",
    draft,
    assets: listed,
  });
}

async function firmwareFiles(version = VERSION, upload?: Bytes) {
  return {
    "ehymnboard_ota_bundle.bin": upload ?? (await signedBundle(version)),
    "firmware_version.txt": `${version}\n`,
    "ehymnboard.uf2": new Uint8Array(512),
  };
}

async function install(tag: string) {
  return admin("POST", "/api/releases/install", { tag });
}

async function firmware() {
  return (await (await admin("GET", "/api/state")).json<BoardState>()).firmware;
}

beforeAll(async () => {
  AUTH = await signInAsAdmin();
});

beforeEach(() => {
  releases = [];
  assets = new Map();
  listStatus = 200;
  fetched = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const request = new Request(input, init);
    fetched.push({ url: request.url, auth: request.headers.get("Authorization") });
    if (request.url === LIST) {
      return Promise.resolve(Response.json(releases, { status: listStatus }));
    }
    const byTag = releases.find(
      (r) => request.url === `${REPO}/releases/tags/${encodeURIComponent(r.tag_name)}`,
    );
    if (byTag) {
      return Promise.resolve(Response.json(byTag));
    }
    const data = assets.get(request.url);
    return Promise.resolve(data ? new Response(data) : new Response("Not Found", { status: 404 }));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the admin's list of releases", () => {
  test("has the published ones, and which have firmware to install", async () => {
    publish(TAG, await firmwareFiles());
    publish("releases/2026-11-23", { "notes.txt": "no firmware" });
    publish("releases/2026-12-13", await firmwareFiles(), true);
    // The link is made from the tag, never taken from the answer
    for (const r of releases) {
      r.html_url = "javascript:alert(1)";
    }
    const res = await admin("GET", "/api/releases");
    expect(res.status).toBe(200);
    expect(await res.json<Release[]>()).toEqual([
      {
        tag: TAG,
        name: `Advent 2 A+D 2026 (${TAG})`,
        url: `https://github.com/iBelieve/ehymnboard/releases/tag/${TAG}`,
        publishedAt: "2026-12-06T12:00:00Z",
        installable: true,
      },
      expect.objectContaining({ tag: "releases/2026-11-23", installable: false }),
    ]);
    // No token unless the deploy has one
    expect(fetched).toEqual([{ url: LIST, auth: null }]);
  });

  test("names an untitled release by its tag, less releases/", async () => {
    publish(TAG, { "notes.txt": "no firmware" });
    publish("v1.0", { "notes.txt": "no firmware" });
    for (const r of releases) {
      r.name = "";
    }
    const res = await admin("GET", "/api/releases");
    expect((await res.json<Release[]>()).map((r) => [r.tag, r.name])).toEqual([
      [TAG, TAG.slice("releases/".length)],
      ["v1.0", "v1.0"],
    ]);
  });

  test("says so when GitHub won't answer", async () => {
    listStatus = 403;
    const res = await admin("GET", "/api/releases");
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("GitHub answered 403 for the releases\n");
  });

  test("says so when GitHub can't be reached", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(new TypeError("Network connection lost."));
    const res = await admin("GET", "/api/releases");
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("Couldn't reach GitHub\n");
    const refused = await install(TAG);
    expect(refused.status).toBe(422);
    expect(await refused.text()).toBe("Couldn't reach GitHub\n");
  });

  test("is for admins", async () => {
    expect((await admin("GET", "/api/releases", undefined, {})).status).toBe(401);
    expect(fetched).toEqual([]);
  });

  test("asks GitHub's own API when the vars are set but empty, and links each tag", async () => {
    publish("releases/2026-12-06#2", { "notes.txt": "no firmware" });
    const listed = await listReleases({ ...env, GITHUB_API: "", RELEASES_REPO: "" });
    expect(fetched.map((f) => f.url)).toEqual([LIST]);
    expect(listed).toEqual([
      expect.objectContaining({
        url: "https://github.com/iBelieve/ehymnboard/releases/tag/releases/2026-12-06%232",
      }),
    ]);
  });
});

describe("Install on boards", () => {
  test("offers a release's firmware to the boards, as an upload would", async () => {
    const files = await firmwareFiles();
    publish(TAG, files);
    const res = await install(TAG);
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json<BoardState>()).firmware).toMatchObject({
      version: VERSION,
      release: TAG,
    });
    expect(await firmware()).toMatchObject({ version: VERSION, release: TAG });

    // A board on another version is offered it, and downloads its slot's image
    const deviceId = "E6614103E71F8D26";
    const latest = await exports.default.fetch(
      `${BASE}/firmware/latest?device_id=${deviceId}&firmware_version=old`,
    );
    expect(await latest.text()).toBe(VERSION);
    const image = await exports.default.fetch(
      `${BASE}/firmware/image?device_id=${deviceId}&target_version=${VERSION}&slot=b`,
    );
    const upload = files["ehymnboard_ota_bundle.bin"];
    const lengthA = new DataView(upload.buffer).getUint32(8, true);
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(upload.subarray(16 + lengthA));
  });

  test("refuses a release not signed with the release key, and offers nothing", async () => {
    const binary = new Uint8Array(1000).fill(1);
    const key = await otherKey();
    const forged = bundle(
      await signedImage(binary, { slot: 0, release: 1, version: VERSION }, key),
      await signedImage(binary, { slot: 1, release: 1, version: VERSION }, key),
    );
    publish(TAG, await firmwareFiles(VERSION, forged));
    const before = await firmware();
    const res = await install(TAG);
    expect(res.status).toBe(422);
    expect(await res.text()).toBe(`${TAG}: Slot A's image isn't signed with the release key\n`);
    expect(await firmware()).toEqual(before);
  });

  test("refuses a release whose version isn't its images'", async () => {
    const files = await firmwareFiles();
    publish(TAG, { ...files, "firmware_version.txt": "def5678-20261206120000\n" });
    const res = await install(TAG);
    expect(res.status).toBe(422);
    expect(await res.text()).toBe(
      `${TAG}: Slot A's image is version ${VERSION}, not def5678-20261206120000\n`,
    );
  });

  test("refuses a tag it can't find, or one with no firmware", async () => {
    publish("releases/2026-11-23", { "notes.txt": "no firmware" });
    const missing = await install("releases/2026-12-25");
    expect(missing.status).toBe(422);
    expect(await missing.text()).toBe("No release releases/2026-12-25\n");
    const bare = await install("releases/2026-11-23");
    expect(bare.status).toBe(422);
    expect(await bare.text()).toBe("releases/2026-11-23 has no firmware attached\n");
    expect((await install("")).status).toBe(400);
  });

  test("asks GitHub for the tag, wherever it is in the list", async () => {
    publish(TAG, await firmwareFiles());
    expect((await install(TAG)).status).toBe(200);
    expect(fetched.map((f) => f.url)).toContain(`${REPO}/releases/tags/releases%2F2026-12-06`);
    expect(fetched.map((f) => f.url)).not.toContain(LIST);
  });

  test("refuses a release older than the one offered, which the boards would refuse", async () => {
    const newer = "abc1234-20261213120000";
    const older = "abc1234-20261206120000";
    publish("releases/2026-12-13", await firmwareFiles(newer, await signedBundle(newer, 2e9)));
    publish("releases/2026-12-06", await firmwareFiles(older, await signedBundle(older, 2e9 - 1)));
    expect((await install("releases/2026-12-13")).status).toBe(200);
    const res = await install("releases/2026-12-06");
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(
      "releases/2026-12-06 is an older release than the firmware the boards are offered now, which they'd refuse\n",
    );
    expect(await firmware()).toMatchObject({ version: newer, release: "releases/2026-12-13" });
    // Firmware saved before its release number was stored (before schema
    // step 4, or by an older build after a rollback) is still checked
    await runInDurableObject(env.HYMN_BOARD.getByName("main"), (_instance, state) => {
      state.storage.sql.exec("UPDATE firmware SET release_number = NULL");
    });
    expect((await install("releases/2026-12-06")).status).toBe(409);
    // An unsigned upload offers no release number, so any release installs
    // after it
    const form = new FormData();
    form.set("version", "unsigned-20261201");
    const unsigned = new Uint8Array(512).fill(7);
    form.set("image", new File([bundle(unsigned, unsigned)], "fw.bin"));
    const upload = await exports.default.fetch(
      new Request(`${BASE}/firmware`, {
        method: "POST",
        headers: { ...AUTH, Origin: BASE },
        body: form,
      }),
    );
    expect(upload.status, await upload.clone().text()).toBe(201);
    expect(await firmware()).toMatchObject({ release: null });
    expect((await install("releases/2026-12-06")).status).toBe(200);
    expect(await firmware()).toMatchObject({ version: older, release: "releases/2026-12-06" });
    // Left as the other tests expect: unsigned firmware
    await exports.default.fetch(
      new Request(`${BASE}/firmware`, {
        method: "POST",
        headers: { ...AUTH, Origin: BASE },
        body: form,
      }),
    );
  });

  test("says so when GitHub's answer breaks off, or the key is broken", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response("{ not json"));
    const res = await admin("GET", "/api/releases");
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("GitHub's answer for the releases broke off\n");
    expect(
      await fetchRelease({ ...env, OTA_PUBLIC_KEY: "-----BEGIN PUBLIC KEY-----\\n" }, TAG),
    ).toBe("The server's OTA_PUBLIC_KEY isn't a P-256 public key's PEM");
    expect(await fetchRelease({ ...env, OTA_PUBLIC_KEY: undefined }, TAG)).toBe(
      "The server has no OTA_PUBLIC_KEY to check releases with",
    );
  });

  test("refuses a bundle bigger than two slots without downloading it", async () => {
    publish(TAG, await firmwareFiles());
    const asset = releases[0]?.assets.find((a) => a.name === "ehymnboard_ota_bundle.bin");
    if (asset) {
      asset.size = 3_000_000;
    }
    const res = await install(TAG);
    expect(res.status).toBe(422);
    expect(await res.text()).toMatch(/ehymnboard_ota_bundle\.bin is 3000000 bytes/);
    expect(fetched.some((f) => f.url.endsWith("ehymnboard_ota_bundle.bin"))).toBe(false);
  });

  test("is for admins", async () => {
    publish(TAG, await firmwareFiles());
    expect((await admin("POST", "/api/releases/install", { tag: TAG }, {})).status).toBe(401);
    expect(fetched).toEqual([]);
  });
});
