/*
 * eHymnBoard full-stack end-to-end tests
 * Copyright (C) 2026  Michael Spencer <sonrisesoftware@gmail.com>

 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.

 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.

 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

// A stand-in for GitHub's releases API, which the tests' own server asks
// (GITHUB_API in playwright.config.ts) for the releases to install, and from
// which it downloads their assets.
import http from "node:http";

/** Where the tests' own server looks for GitHub (playwright.config.ts). */
export const GITHUB_PORT = 8791;
const BASE = `http://127.0.0.1:${GITHUB_PORT}`;
const REPO = "iBelieve/ehymnboard";

export type Release = {
  tag: string;
  name: string;
  publishedAt: string;
  /** Its assets' contents, by name. */
  assets: Record<string, Uint8Array | string>;
};

export class FakeGitHub {
  readonly #server: http.Server;
  /** The paths asked for, in order. */
  readonly requests: string[] = [];
  releases: Release[] = [];

  private constructor(server: http.Server) {
    this.#server = server;
  }

  static async start(): Promise<FakeGitHub> {
    const server = http.createServer();
    const github = new FakeGitHub(server);
    server.on("request", (req, res) => github.#answer(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(GITHUB_PORT, "127.0.0.1", resolve);
    });
    return github;
  }

  #answer(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", BASE);
    this.requests.push(url.pathname);
    if (url.pathname === `/repos/${REPO}/releases`) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(this.releases.map((release) => this.#listed(release))));
      return;
    }
    const tagged = url.pathname.startsWith(`/repos/${REPO}/releases/tags/`)
      ? this.releases.find(
          (r) =>
            decodeURIComponent(url.pathname.slice(`/repos/${REPO}/releases/tags/`.length)) ===
            r.tag,
        )
      : undefined;
    if (tagged) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(this.#listed(tagged)));
      return;
    }
    const [, tag, name] = /^\/download\/(.+)\/([^/]+)$/.exec(url.pathname) ?? [];
    const data = this.releases.find((r) => r.tag === tag)?.assets[name ?? ""];
    if (data === undefined) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }
    res.setHeader("Content-Type", "application/octet-stream");
    res.end(data);
  }

  /** A release as GitHub lists it. */
  #listed({ tag, name, publishedAt, assets }: Release) {
    return {
      tag_name: tag,
      name,
      html_url: `https://github.com/${REPO}/releases/tag/${tag}`,
      published_at: publishedAt,
      draft: false,
      assets: Object.entries(assets).map(([file, data]) => ({
        name: file,
        size: typeof data === "string" ? Buffer.byteLength(data) : data.length,
        browser_download_url: `${BASE}/download/${tag}/${file}`,
      })),
    };
  }

  async stop() {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}
