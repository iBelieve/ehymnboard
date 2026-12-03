// Secrets (`wrangler secret put`, or `.dev.vars` locally), so
// `wrangler types` can't see them.
interface Env {
  // Signs Better Auth's session cookies: at least 32 random characters
  // (`openssl rand -base64 32`). The admin refuses to sign anyone in without it.
  BETTER_AUTH_SECRET?: string;
  // Lets whoever knows it create the first account, an admin, while there's
  // none. Unset, nobody can.
  SETUP_PASSWORD?: string;
  // Comma-separated board IDs allowed on /ws besides the known boards: the
  // e2e tests' emulated board. Unset in production.
  EXTRA_DEVICE_IDS?: string;
  // The release key's public half (device/certs/ota-signing.pub.pem), PEM,
  // which "Install on boards" checks a GitHub release's images with (see
  // releases.ts). Unset, no release can be installed from GitHub.
  OTA_PUBLIC_KEY?: string;
  // Where releases come from: GitHub's API (https://api.github.com, or the
  // e2e tests' stand-in) and the repository (iBelieve/ehymnboard)
  GITHUB_API?: string;
  RELEASES_REPO?: string;
  // A GitHub token, optional, for more than GitHub's 60 unauthenticated
  // requests an hour (shared with whatever else uses the Worker's address)
  GITHUB_TOKEN?: string;
}
