// Types shared by the Worker's JSON API and the React admin.

import type { Lines } from "./screen";

/** What the server knows about a board, from its last few requests. */
export type Device = {
  id: string;
  saved_state_writes: number | null;
  last_seen: string | null;
  last_updated_at: string | null;
  booted_at: string | null;
  firmware_version: string | null;
  ota_status: string | null;
  ota_version: string | null;
  ota_at: string | null;
  /** When the board was flagged for re-downloading a screen it already has. */
  etag_stuck_at: string | null;
  /** When the board's WebSocket last opened, and last closed. */
  connected_at: string | null;
  disconnected_at: string | null;
  /** What the board said its panels show: a JSON array of three etags. */
  shown_etags: string | null;
};

/**
 * What the admin shows for a board: its row, whether its socket is up now,
 * and whether the server last told that socket it may update its panels
 * partially (Flagship's partial-refresh flag).
 */
export type DeviceWithName = Device & {
  name: string;
  live: boolean;
  partial_refresh: boolean;
  /** Whether it has a board record (see web/src/worker/boards.ts). */
  known: boolean;
  /** When the board got its secret, and how; null while it has none. */
  secret_set_at: string | null;
  secret_set_by: "setup" | "enrolled" | null;
  /** Until when it may enroll the secret it sends, while an admin lets it. */
  enroll_until: string | null;
};

/** Longest board name the admin takes. */
export const MAX_BOARD_NAME = 60;

/** A board as the Worker's logs and healthchecks know it. */
export type BoardLabel = { id: string; name: string; healthcheck_url: string | null };

/** Query parameters every device request carries. */
export type DeviceStatusParams = {
  device_id?: string;
  saved_state_writes?: number;
};

export type FirmwareInfo = {
  version: string;
  size: number;
  sha256: string;
  uploaded_at: string;
  /** The GitHub release's tag, if it was installed from one. */
  release: string | null;
  /**
   * Whether its images are signed: false for firmware from before signing,
   * the bridge's included, which boards from before signing need.
   */
  signed: boolean;
};

/** A firmware release on GitHub, as the admin lists it to install. */
export type Release = {
  tag: string;
  name: string;
  /** Its page on GitHub. */
  url: string;
  publishedAt: string;
  /** Whether it has the firmware attached (release.yml does it). */
  installable: boolean;
};

export type BoardState = {
  lines: Lines;
  screens: { id: number; etag: string }[];
  devices: DeviceWithName[];
  firmware: FirmwareInfo | null;
};

/**
 * Who's signed in to the admin. Admins also manage accounts and upload
 * firmware; everyone can change the lines.
 */
export type Viewer = {
  id: string;
  name: string;
  email: string;
  role: "admin" | "user";
};
