import { readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          include: [
            "test/render.test.ts",
            "test/prettyDate.test.ts",
            "test/redraw.test.ts",
            "test/firmware.test.ts",
            "test/flags.test.ts",
            "test/boardConsole.test.ts",
            "test/pixel-runs.test.ts",
          ],
          environment: "node",
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                BETTER_AUTH_SECRET: "a test secret of at least 32 characters",
                SETUP_PASSWORD: "setup-secret",
                EXTRA_DEVICE_IDS: "0000000000000000, 1111111111111111",
                HEALTHCHECKS: "on",
                // The test key's public half: test/signed.ts signs with it
                OTA_PUBLIC_KEY: readFileSync("../device/certs/test/ota-signing.pub.pem", "utf8"),
              },
            },
          }),
        ],
        test: {
          name: "worker",
          // Loading Better Auth takes a few seconds
          // the first time in each file (the bundled Worker doesn't).
          testTimeout: 20_000,
          hookTimeout: 20_000,
          include: [
            "test/worker.test.ts",
            "test/migrations.test.ts",
            "test/websocket.test.ts",
            "test/boards.test.ts",
            "test/accounts.test.ts",
            "test/account-migrations.test.ts",
            "test/releases.test.ts",
          ],
        },
      },
    ],
  },
});
