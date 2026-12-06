import { DurableObject } from "cloudflare:workers";
import { getFont } from "../shared/font";
import { renderScreen } from "../shared/render";
import { EMPTY_LINES, isLines, linesForScreen, SCREEN_COUNT, type Lines } from "../shared/screen";
import type {
  BoardLabel,
  Device,
  DeviceStatusParams,
  DeviceWithName,
  FirmwareInfo,
} from "../shared/api";
import {
  BOARD_ID_PATTERN,
  bearerSecret,
  ENROLL_WINDOW_MS,
  hashSecret,
  healthchecksOn,
  newSecret,
  pingHealthcheck,
  sameHash,
  type BoardRecord,
} from "./boards";
import { bundleRelease } from "./firmware";
import { partialRefreshFor, requireBoardSecretFor } from "./flags";
import { migrate } from "./migrations";
import { REDRAW_HOUR, redrawDue, redrawTimeZone } from "./redraw";

// Column names are interpolated into SQL, so only these are accepted.
const DEVICE_FIELDS = new Set([
  "saved_state_writes",
  "last_seen",
  "last_updated_at",
  "booted_at",
  "firmware_version",
  "ota_status",
  "ota_version",
  "ota_at",
  "connected_at",
  "shown_etags",
]);

// The board protocol over the WebSocket (see device/src/board_messages.h):
// the server sends "state 1 <etag1> <etag2> <etag3> <firmware or -> [partial]" when the
// socket opens and whenever any of it changes; the board sends "ping" every
// 30 s (answered with "pong" by the runtime, without waking this object) and
// "shown <etag1> <etag2> <etag3>" with what its panels show, after a state
// it already shows and after each update (even one some screens failed).
// Once a night the server sends "redraw" (see redraw.ts): the board downloads
// every screen again, with its ETag and `redraw=1` (so it gets the image even
// if it's current), and redraws it with a full refresh. Boards from before
// it ignore it, as they do any message they don't know.
const STATE_VERSION = 1;
const PING = "ping";
const PONG = "pong";
const REDRAW = "redraw";
const NO_FIRMWARE = "-";
// The state's option that lets a board update its panels partially (see flags.ts)
const PARTIAL_OPTION = "partial";
/** Close code for a socket that a newer one from the same board replaced. */
export const CLOSE_REPLACED = 4000;
/** Close code for a socket that stopped pinging. */
export const CLOSE_SILENT = 4001;
/** Close code for a socket from before a deploy (see closeOutdatedSockets). */
export const CLOSE_OUTDATED = 4002;

/**
 * A board pings every 30 s, so a socket silent this long is dead (the board
 * gives up on it after 40 s without a pong). Up to here, it counts as live.
 */
export const SOCKET_SILENT_MS = 90_000;
/** How often the alarm pings healthchecks.io for each live board. */
export const HEALTH_INTERVAL_MS = 10 * 60_000;

/**
 * What each socket remembers through hibernation: `version` is the deploy
 * that accepted it (unset before 2026-11-24), `colo` the Cloudflare data
 * center the board's connection came in through (see coloOf()), `timeZone`
 * the time zone Cloudflare places the board's IP address in (see
 * timeZoneOf(); it sets the hour of the nightly redraw), `partialRefresh`
 * whether its last state message let it update its panels partially (the
 * Flagship flag, see flags.ts), and `gone` is set once the socket's close is
 * dealt with, so it's dealt with once.
 */
type SocketAttachment = {
  deviceId: string;
  connectedAt: number;
  version?: string;
  colo?: string;
  timeZone?: string;
  partialRefresh?: boolean;
  gone?: boolean;
  /** Whether it came with the board's secret. */
  authenticated?: boolean;
};

// A board that keeps downloading the same image never kept its ETag (say, a
// header it can't parse), so it redraws every poll. Flag it after this many
// identical downloads in a row; one or two can be a cut-off download or a
// reset of the board's saved state.
export const STUCK_ETAG_DOWNLOADS = 3;

type StoredScreen = { etag: string; buffer: ArrayBuffer };
type ScreenRow = StoredScreen & { id: number };
type FirmwareRow = Omit<FirmwareInfo, "signed"> & {
  image: ArrayBuffer;
  release_number: number | null;
};

export type ImageResult =
  | { status: 304; etag: string; board: BoardLabel }
  | {
      status: 200;
      etag: string;
      board: BoardLabel;
      buffer: ArrayBuffer;
      /** True only on the download that newly flags the board as stuck. */
      etagStuck: boolean;
      /** The board asked for the image it shows, to redraw it (see REDRAW). */
      redraw: boolean;
    };

/**
 * The state behind one set of hymn boards: the six lines, the three rendered
 * screens, what each device last reported, and the OTA firmware image. Both
 * physical boards share this one instance, so every update goes through a
 * single place (and later, a single WebSocket hub).
 */
export class HymnBoard extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  /**
   * Orders the states sent while Flagship is asked: each send takes a ticket
   * before its wait, and a socket never gets a state with an older ticket
   * than one it already got (see sendState). In memory: a wait keeps the
   * object awake.
   */
  private lastStateTicket = 0;
  private readonly sentStateTickets = new WeakMap<WebSocket, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Answered by the runtime, so a board's pings never wake this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    // Each instance migrates itself before it handles its first request.
    void ctx.blockConcurrencyWhile(() => {
      try {
        migrate(ctx.storage);
        return Promise.resolve();
      } catch (error) {
        // Otherwise only the reset of the object shows up, not the SQL error.
        console.error("Schema migration failed:", error);
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  getLines(): Lines {
    const row = this.sql
      .exec<{ value: string }>("SELECT value FROM settings WHERE key = 'lines'")
      .toArray()[0];
    const lines: unknown = row ? JSON.parse(row.value) : undefined;
    return isLines(lines) ? lines : [...EMPTY_LINES];
  }

  /**
   * Renders all three screens, then stores them and the lines in one
   * transaction, so a board never sees a mix of old and new screens.
   */
  async setLines(lines: Lines): Promise<void> {
    const font = getFont();
    const screens = await Promise.all(
      Array.from({ length: SCREEN_COUNT }, (_, i) =>
        hashScreen(renderScreen(font, ...linesForScreen(lines, i + 1))),
      ),
    );
    this.ctx.storage.transactionSync(() => {
      screens.forEach((screen, i) => this.writeScreen(i + 1, screen));
      this.sql.exec(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('lines', ?)",
        JSON.stringify(lines),
      );
    });
    await this.broadcastState();
  }

  async getScreen(id: number): Promise<StoredScreen> {
    const row = this.sql
      .exec<ScreenRow>("SELECT id, etag, buffer FROM screens WHERE id = ?", id)
      .toArray()[0];
    if (row) {
      return row;
    }
    // Never rendered (a fresh install): render it from the saved lines.
    const [line1, line2] = linesForScreen(this.getLines(), id);
    const screen = await hashScreen(renderScreen(getFont(), line1, line2));
    this.writeScreen(id, screen);
    return screen;
  }

  getScreenEtags(): { id: number; etag: string }[] {
    return this.sql
      .exec<{ id: number; etag: string }>("SELECT id, etag FROM screens ORDER BY id")
      .toArray();
  }

  /**
   * A device polling for a screen. Answers 304 when its etag is current,
   * unless it's redrawing the screen (`redraw`), and records that the device
   * was seen either way.
   */
  async fetchImage(
    id: number,
    etag: string | undefined,
    status: DeviceStatusParams,
    redraw = false,
  ): Promise<ImageResult> {
    const screen = await this.getScreen(id);
    const now = new Date().toISOString();
    const updated = etag !== screen.etag;
    // The image the board has, sent again to redraw: nothing new, and it
    // kept its ETag
    const redrawn = redraw && !updated;

    let etagStuck = false;
    // Only for a board it knows: no counts for one removed, or made up
    if (status.device_id && this.boardRecord(status.device_id)) {
      this.saveDevice(status.device_id, {
        saved_state_writes: status.saved_state_writes,
        last_seen: now,
        last_updated_at: updated ? now : undefined,
      });
      etagStuck = this.trackDownload(status.device_id, id, updated ? screen.etag : undefined, now);
    }

    const board = this.labelOf(status.device_id);
    return updated || redrawn
      ? { status: 200, etag: screen.etag, buffer: screen.buffer, etagStuck, redraw: redrawn, board }
      : { status: 304, etag: screen.etag, board };
  }

  /**
   * Counts identical downloads of a screen by a board (servedEtag is undefined
   * for a 304). Returns true when this download newly flags the board as not
   * keeping its ETag. A stuck screen stays stuck through new images until the
   * board answers it with a 304, and the flag clears once none of its screens
   * are stuck.
   */
  private trackDownload(
    deviceId: string,
    screenId: number,
    servedEtag: string | undefined,
    now: string,
  ): boolean {
    if (servedEtag === undefined) {
      this.sql.exec(
        "DELETE FROM served_screens WHERE device_id = ? AND screen_id = ?",
        deviceId,
        screenId,
      );
      const stillStuck = this.sql
        .exec(
          "SELECT 1 FROM served_screens WHERE device_id = ? AND downloads >= ?",
          deviceId,
          STUCK_ETAG_DOWNLOADS,
        )
        .toArray();
      if (stillStuck.length === 0) {
        this.sql.exec("UPDATE devices SET etag_stuck_at = NULL WHERE id = ?", deviceId);
      }
      return false;
    }

    const previous = this.sql
      .exec<{ etag: string; downloads: number }>(
        "SELECT etag, downloads FROM served_screens WHERE device_id = ? AND screen_id = ?",
        deviceId,
        screenId,
      )
      .toArray()[0];
    let downloads = 1;
    if (previous?.etag === servedEtag) {
      downloads = previous.downloads + 1;
    } else if (previous && previous.downloads >= STUCK_ETAG_DOWNLOADS) {
      downloads = STUCK_ETAG_DOWNLOADS;
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO served_screens (device_id, screen_id, etag, downloads) VALUES (?, ?, ?, ?)",
      deviceId,
      screenId,
      servedEtag,
      downloads,
    );
    if (downloads < STUCK_ETAG_DOWNLOADS) {
      return false;
    }
    const update = this.sql.exec(
      "UPDATE devices SET etag_stuck_at = ? WHERE id = ? AND etag_stuck_at IS NULL",
      now,
      deviceId,
    );
    update.toArray();
    return update.rowsWritten > 0;
  }

  /** Updates what a board reported; returns how it's known, for the logs. */
  updateDevice(id: string, fields: Partial<Omit<Device, "id">>): BoardLabel {
    this.saveDevice(id, fields);
    return this.labelOf(id);
  }

  /** Updates what a board reported (updateDevice, for callers that don't log it). */
  private saveDevice(id: string, fields: Partial<Omit<Device, "id">>): void {
    // A board the server doesn't know (one removed, say) isn't recorded, so
    // it doesn't come back on the Hymn Boards page by asking for images or
    // firmware
    if (!this.boardRecord(id)) {
      return;
    }
    // Only overwrite the fields that were given, like the Flask server did.
    const entries = Object.entries(fields).filter(
      (entry): entry is [string, string | number] =>
        DEVICE_FIELDS.has(entry[0]) &&
        (typeof entry[1] === "string" || typeof entry[1] === "number"),
    );
    this.sql.exec("INSERT OR IGNORE INTO devices (id) VALUES (?)", id);
    if (entries.length > 0) {
      this.sql.exec(
        `UPDATE devices SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value),
        id,
      );
    }
  }

  /**
   * A board's record; for one of the deploy's EXTRA_DEVICE_IDS without one, a
   * stand-in named by its id; undefined for any other board.
   */
  private boardRecord(id: string): BoardRecord | undefined {
    const row = this.sql.exec<BoardRecord>("SELECT * FROM boards WHERE id = ?", id).toArray()[0];
    if (row) {
      return row;
    }
    const extra = (this.env.EXTRA_DEVICE_IDS ?? "")
      .split(",")
      .map((extraId) => extraId.trim())
      .filter((extraId) => extraId !== "");
    return extra.includes(id)
      ? {
          id,
          name: id,
          position: Number.MAX_SAFE_INTEGER,
          healthcheck_url: null,
          secret_hash: null,
          secret_set_at: null,
          secret_set_by: null,
          enroll_until: null,
          added_at: null,
        }
      : undefined;
  }

  /** How the logs and healthchecks know a board (by its id if it has no record). */
  labelOf(given: string | undefined): BoardLabel {
    const id = given || undefined;
    const record = id === undefined ? undefined : this.boardRecord(id);
    return {
      id: id ?? "unknown",
      name: record?.name ?? id ?? "unknown",
      healthcheck_url: record?.healthcheck_url ?? null,
    };
  }

  private nameOf(id: string): string {
    return this.labelOf(id).name;
  }

  /**
   * Sets a board up (the admin's "Set up a board"): makes its record, or
   * renames it, and gives it a new secret, which is returned for the page to
   * write to the board. The board's old secret, if any, stops working at
   * once, and its socket is closed: if the write doesn't happen, set it up
   * again, or reset its secret so it enrolls the one it has.
   */
  async setUpBoard(id: string, name: string): Promise<string> {
    const secret = newSecret();
    const hash = await hashSecret(secret);
    const now = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO boards
         (id, name, position, secret_hash, secret_set_at, secret_set_by, added_at)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM boards), ?, ?, 'setup', ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, secret_hash = excluded.secret_hash,
         secret_set_at = excluded.secret_set_at, secret_set_by = excluded.secret_set_by,
         enroll_until = NULL`,
      id,
      name,
      hash,
      now,
      now,
    );
    console.log(`Board set up: ${name} (${id})`);
    this.closeSocketsOf(id, "set up again");
    return secret;
  }

  /**
   * Forgets a board: its record and what the server knows of it, so it's
   * refused from now on (unless it's one of EXTRA_DEVICE_IDS) and leaves the
   * Hymn Boards page. Closes its socket. Whether the server knew it: by its
   * record, or by what it reported without one.
   */
  deleteBoard(id: string): boolean {
    // Or a board with no record that the server recorded before records
    // kept it from doing so
    if (
      !this.sql.exec("SELECT 1 FROM boards WHERE id = ?", id).toArray()[0] &&
      !this.sql.exec("SELECT 1 FROM devices WHERE id = ?", id).toArray()[0]
    ) {
      return false;
    }
    // While its check is still known, for the ping
    this.closeSocketsOf(id, "board removed");
    console.log(`Board removed: ${this.nameOf(id)} (${id})`);
    this.sql.exec("DELETE FROM boards WHERE id = ?", id);
    this.sql.exec("DELETE FROM devices WHERE id = ?", id);
    this.sql.exec("DELETE FROM served_screens WHERE device_id = ?", id);
    return true;
  }

  /** Changes a board's name or healthchecks.io URL. Whether it has a record. */
  updateBoard(id: string, changes: { name?: string; healthcheck_url?: string | null }): boolean {
    if (!this.sql.exec("SELECT 1 FROM boards WHERE id = ?", id).toArray()[0]) {
      return false;
    }
    if (changes.name !== undefined) {
      this.sql.exec("UPDATE boards SET name = ? WHERE id = ?", changes.name, id);
    }
    if (changes.healthcheck_url !== undefined) {
      this.sql.exec(
        "UPDATE boards SET healthcheck_url = ? WHERE id = ?",
        changes.healthcheck_url,
        id,
      );
    }
    return true;
  }

  /**
   * Forgets a board's secret, if it has one, and lets it enroll the next one
   * it sends for the next hour (ENROLL_WINDOW_MS): the admin's "Let it
   * enroll", or "Reset secret" to undo a wrong enrollment. Whether it has a
   * record.
   */
  resetSecret(id: string): boolean {
    const until = new Date(Date.now() + ENROLL_WINDOW_MS).toISOString();
    const update = this.sql.exec(
      `UPDATE boards SET secret_hash = NULL, secret_set_at = NULL, secret_set_by = NULL,
         enroll_until = ?
       WHERE id = ?`,
      until,
      id,
    );
    update.toArray();
    if (update.rowsWritten === 0) {
      return false;
    }
    console.log(`Secret reset, may enroll until ${until}: ${this.nameOf(id)} (${id})`);
    // A socket that came with an old secret mustn't outlive it, and one
    // without lets the board enroll when it reconnects, in seconds. Its
    // panels stay as they are: a board only redraws for new lines
    this.closeSocketsOf(id, "secret reset");
    return true;
  }

  /** Closes a board's sockets, as a newer one would replace them. */
  private closeSocketsOf(id: string, why: string): void {
    for (const ws of this.openSockets(id)) {
      closeQuietly(ws, CLOSE_REPLACED, why);
      this.socketGone(ws, why);
    }
  }

  /**
   * Whether a board's socket may connect with the secret it sent (none, or
   * one from its upgrade's Authorization): `refusal` says why not, and
   * `authenticated` whether it proved it's the board. See boards.ts.
   */
  private async checkSecret(
    given: BoardRecord,
    secret: string | null | undefined,
  ): Promise<{ refusal?: string; authenticated: boolean; provedHash?: string }> {
    if (secret === null) {
      return { refusal: "its Authorization isn't a secret", authenticated: false };
    }
    if (secret !== undefined) {
      const hash = await hashSecret(secret);
      // Read again after the wait: a Set up or Reset may have changed it since
      const record = this.boardRecord(given.id) ?? given;
      if (record.secret_hash !== null) {
        return sameHash(hash, record.secret_hash)
          ? { authenticated: true, provedHash: hash }
          : { refusal: "its secret is wrong", authenticated: false };
      }
      if (enrolling(record)) {
        return this.enroll(record, hash)
          ? { authenticated: true, provedHash: hash }
          : { refusal: "another secret was enrolled first", authenticated: false };
      }
      // Until an admin lets it enroll, as if it had sent none
      console.log(`${record.name} (${record.id}) sent a secret, but may not enroll it now`);
    }
    const knockingOff = {
      refusal: "it sent no secret, and its socket with one is open",
      authenticated: false,
    };
    if (this.hasLiveSocketWithSecret(given.id)) {
      return knockingOff;
    }
    const required = await requireBoardSecretFor(this.env.FLAGS, given.id);
    if (required === true) {
      return {
        refusal: "it sent no secret, and require-board-secret is on for it",
        authenticated: false,
      };
    }
    // Again after the wait: the board may have connected with its secret
    // meanwhile, and accepting this one would replace that socket
    return this.hasLiveSocketWithSecret(given.id) ? knockingOff : { authenticated: false };
  }

  /** Whether one of the board's sockets came with its secret and is still heard from. */
  private hasLiveSocketWithSecret(id: string): boolean {
    return this.openSockets(id).some((ws) => this.liveWithSecret(ws));
  }

  /** Whether a socket came with its board's secret and is still heard from. */
  private liveWithSecret(ws: WebSocket): boolean {
    const at = this.lastHeardFrom(ws);
    return (
      attachmentOf(ws)?.authenticated === true &&
      at !== undefined &&
      Date.now() - at < SOCKET_SILENT_MS
    );
  }

  /**
   * Takes the secret (`hash`) a board without one sent as its own, while it
   * may enroll. Whether it's the board's secret now (another socket's may
   * have got there first).
   */
  private enroll(record: BoardRecord, hash: string): boolean {
    this.sql.exec(
      `UPDATE boards SET secret_hash = ?, secret_set_at = ?, secret_set_by = 'enrolled',
         enroll_until = NULL
       WHERE id = ? AND secret_hash IS NULL AND enroll_until > ?`,
      hash,
      new Date().toISOString(),
      record.id,
      new Date().toISOString(),
    );
    const stored = this.boardRecord(record.id)?.secret_hash;
    if (stored !== hash) {
      return false;
    }
    console.log(`Board enrolled its secret: ${record.name} (${record.id})`);
    this.ctx.waitUntil(this.ping(record.id, "/log", "Enrolled its secret"));
    return true;
  }

  /**
   * Every board the server has heard from, with whether its socket is live.
   * A live board's last ping counts as seeing it.
   */
  getDevices(): DeviceWithName[] {
    // While the admin is open it asks every 10 seconds, so after a deploy the
    // old sockets go soon; with nobody there, the alarm closes them
    this.closeOutdatedSockets();
    const seen = new Map<string, number>();
    const partial = new Set<string>();
    for (const ws of this.openSockets()) {
      const attachment = attachmentOf(ws);
      const at = this.lastHeardFrom(ws);
      if (attachment && at !== undefined && Date.now() - at < SOCKET_SILENT_MS) {
        seen.set(attachment.deviceId, Math.max(at, seen.get(attachment.deviceId) ?? 0));
        if (attachment.partialRefresh) {
          partial.add(attachment.deviceId);
        }
      }
    }
    const records = new Map(
      this.sql
        .exec<BoardRecord>("SELECT * FROM boards")
        .toArray()
        .map((record) => [record.id, record]),
    );
    const devices = this.sql.exec<Device>("SELECT * FROM devices").toArray();
    // A board set up that hasn't been heard from yet
    for (const record of records.values()) {
      if (record.added_at !== null && !devices.some((device) => device.id === record.id)) {
        devices.push(neverSeen(record.id));
      }
    }
    return devices
      .map((device) => {
        const pinged = seen.get(device.id);
        const stored = device.last_seen ? Date.parse(device.last_seen) : 0;
        const lastSeen =
          pinged !== undefined && pinged > stored
            ? new Date(pinged).toISOString()
            : device.last_seen;
        const record = records.get(device.id);
        return {
          ...device,
          last_seen: lastSeen,
          live: pinged !== undefined,
          partial_refresh: partial.has(device.id),
          name: record?.name ?? device.id,
          known: record !== undefined,
          secret_set_at: record?.secret_hash ? record.secret_set_at : null,
          secret_set_by: record?.secret_hash ? secretSetBy(record.secret_set_by) : null,
          enroll_until:
            record && record.secret_hash === null && enrolling(record) ? record.enroll_until : null,
        };
      })
      .toSorted((a, b) => positionOf(records.get(a.id)) - positionOf(records.get(b.id)));
  }

  getFirmwareInfo(): FirmwareInfo | null {
    const row = this.sql
      .exec<Omit<FirmwareRow, "image">>(
        "SELECT version, size, sha256, uploaded_at, release, release_number FROM firmware WHERE id = 1",
      )
      .toArray()[0];
    if (!row) {
      return null;
    }
    const { release_number: releaseNumber, ...info } = row;
    return { ...info, signed: releaseNumber !== null };
  }

  /** The firmware image, and how the board asking for it is known. */
  getFirmwareImage(deviceId?: string): { firmware: FirmwareRow | null; board: BoardLabel } {
    return { firmware: this.firmwareRow(), board: this.labelOf(deviceId) };
  }

  private firmwareRow(): FirmwareRow | null {
    return this.sql.exec<FirmwareRow>("SELECT * FROM firmware WHERE id = 1").toArray()[0] ?? null;
  }

  /** Offers uploaded firmware to the boards. */
  async saveFirmware(version: string, image: ArrayBuffer): Promise<FirmwareInfo> {
    const sha256 = toHex(await crypto.subtle.digest("SHA-256", image));
    return this.#offer(version, image, sha256, null);
  }

  /**
   * Offers the firmware of the GitHub release tagged `tag`, whose images
   * releases.ts checked, unless it's an older release than the firmware
   * offered now: a board never installs an older release than its own, so
   * it would refuse it. Answers why not, if it isn't offered.
   */
  async installRelease(
    version: string,
    image: ArrayBuffer,
    tag: string,
  ): Promise<FirmwareInfo | string> {
    const sha256 = toHex(await crypto.subtle.digest("SHA-256", image));
    // Checked after the await, so no other upload comes between it and the offer
    const offered = this.#offeredRelease();
    const release = bundleRelease(new Uint8Array(image));
    if (offered !== null && (release === null || release < offered)) {
      return `${tag} is an older release than the firmware the boards are offered now, which they'd refuse`;
    }
    return this.#offer(version, image, sha256, tag);
  }

  /**
   * The release number of the firmware offered now, if it's signed. Firmware
   * saved before release numbers were stored (schema step 4), or by an older
   * build after a rollback, has none stored, so it's read from the image.
   */
  #offeredRelease(): number | null {
    const row = this.sql
      .exec<{
        release_number: number | null;
      }>("SELECT release_number FROM firmware WHERE id = 1")
      .toArray()[0];
    if (!row || row.release_number !== null) {
      return row?.release_number ?? null;
    }
    const stored = this.sql
      .exec<{ image: ArrayBuffer }>("SELECT image FROM firmware WHERE id = 1")
      .toArray()[0];
    return stored ? bundleRelease(new Uint8Array(stored.image)) : null;
  }

  async #offer(
    version: string,
    image: ArrayBuffer,
    sha256: string,
    release: string | null,
  ): Promise<FirmwareInfo> {
    const releaseNumber = bundleRelease(new Uint8Array(image));
    const info: FirmwareInfo = {
      version,
      size: image.byteLength,
      sha256,
      uploaded_at: new Date().toISOString(),
      release,
      signed: releaseNumber !== null,
    };
    this.sql.exec(
      `INSERT OR REPLACE INTO firmware
         (id, version, size, sha256, uploaded_at, image, release, release_number)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
      info.version,
      info.size,
      info.sha256,
      info.uploaded_at,
      image,
      info.release,
      releaseNumber,
    );
    await this.broadcastState();
    return info;
  }

  // -------------------------------------------------------------------------
  // Board WebSockets (the Hibernation API: the object can be evicted between
  // messages while the sockets stay open)
  // -------------------------------------------------------------------------

  /**
   * A board's upgrade request, whose Upgrade header the Worker checked.
   * Refuses a board without a record, or with the wrong secret (see
   * boards.ts); otherwise accepts the socket, closes any older one from the
   * same board, and sends the board its state.
   */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const deviceId = url.searchParams.get("device_id") ?? "";
    const firmwareVersion = url.searchParams.get("firmware_version") ?? undefined;
    const writes = url.searchParams.get("saved_state_writes");
    const now = Date.now();
    const colo = coloOf(request);
    const record = BOARD_ID_PATTERN.test(deviceId) ? this.boardRecord(deviceId) : undefined;
    if (!record) {
      console.log(`Refusing a socket from unknown device ${deviceId}`);
      return refused("Unknown device\n");
    }
    const { name } = record;
    const { refusal, authenticated, provedHash } = await this.checkSecret(
      record,
      bearerSecret(request.headers.get("Authorization")),
    );
    if (refusal !== undefined) {
      console.log(`Refusing a socket from ${name} (${deviceId}): ${refusal}`);
      return refused("Refused\n");
    }
    // Removed, or set up again, while its secret was checked (it may have
    // enrolled the one it sent meanwhile)
    const still = this.boardRecord(deviceId)?.secret_hash;
    if (still === undefined || (still !== record.secret_hash && still !== provedHash)) {
      console.log(`Refusing a socket from ${name} (${deviceId}): its record changed meanwhile`);
      return refused("Refused\n");
    }

    for (const old of this.openSockets(deviceId)) {
      // Still open here means the board's old connection died without the
      // server hearing of it: say how long ago it opened (up to now, so that
      // includes the board noticing and reconnecting), where it came in, and
      // when its last ping got here
      console.log(`Device socket replaced: ${name} (${deviceId}), ${this.describe(old, now)}`);
      closeQuietly(old, CLOSE_REPLACED, "replaced by a newer socket");
    }
    // After the board's own, which is replaced, not a disconnect, whatever its deploy
    this.closeOutdatedSockets();

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [deviceId]);
    server.serializeAttachment({
      deviceId,
      connectedAt: now,
      version: this.env.CF_VERSION_METADATA.id,
      colo,
      timeZone: timeZoneOf(request),
      authenticated,
    } satisfies SocketAttachment);

    const at = new Date(now).toISOString();
    this.saveDevice(deviceId, {
      last_seen: at,
      connected_at: at,
      firmware_version: firmwareVersion,
      saved_state_writes: writes !== null && /^\d+$/.test(writes) ? Number(writes) : undefined,
    });
    console.log(`Device socket connected: ${name} (${deviceId}) via ${colo ?? "?"}`);
    this.ctx.waitUntil(this.ping(deviceId, "", "Socket connected"));

    // The flag first: the state is built after the wait (see sendState)
    // Off if Flagship can't say: the board's next update is then a full one,
    // which is always safe (its old socket, which would say, is usually gone)
    const ticket = ++this.lastStateTicket;
    const partial = (await partialRefreshFor(this.env.FLAGS, deviceId, name)) ?? false;
    this.sendState(server, await this.stateMessage(), partial, ticket);
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(now + HEALTH_INTERVAL_MS);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * The state message every board gets: its screens and the firmware to run.
   * sendState() adds each board's own options.
   */
  async stateMessage(): Promise<string> {
    const screens = await Promise.all(
      Array.from({ length: SCREEN_COUNT }, (_, i) => this.getScreen(i + 1)),
    );
    const firmware = this.getFirmwareInfo()?.version ?? NO_FIRMWARE;
    return ["state", STATE_VERSION, ...screens.map((screen) => screen.etag), firmware].join(" ");
  }

  /** Sends the current state to every board's socket. */
  async broadcastState(): Promise<void> {
    const sockets = this.openSockets();
    if (sockets.length === 0) {
      return;
    }
    // The flags first: the state is built after the wait (see sendState)
    const ticket = ++this.lastStateTicket;
    const partial = await Promise.all(sockets.map((ws) => this.partialRefreshOf(ws)));
    const message = await this.stateMessage();
    for (const [i, ws] of sockets.entries()) {
      this.sendState(ws, message, partial[i] ?? false, ticket);
    }
  }

  /**
   * Flagship's partial refresh flag for the board on a socket (none without
   * one), or what the board was last told if Flagship can't say. Evaluated
   * with every state, and only then: a board's panels only change after a
   * state, so a flag turned on or off reaches it before its next update.
   */
  private async partialRefreshOf(ws: WebSocket): Promise<boolean | undefined> {
    const attachment = attachmentOf(ws);
    if (!attachment) {
      return undefined;
    }
    const partial = await partialRefreshFor(
      this.env.FLAGS,
      attachment.deviceId,
      this.nameOf(attachment.deviceId),
    );
    // Read again after the wait: a broadcast may have told it since
    return partial ?? attachmentOf(ws)?.partialRefresh;
  }

  /**
   * Sends a board the state, with "partial" if Flagship lets it update its
   * panels partially (`partial`, the flag just evaluated for its board), and
   * notes on its socket which it was told. Synchronous, so called once the
   * flag is in hand: a state built before a wait on Flagship could reach the
   * board after a newer one, and the note could be of what it wasn't told.
   * `ticket` is when the flag was asked for: a state whose Flagship answer
   * came after a later-asked one's isn't sent, as that one has the newer
   * flag and a state no older (every change sends a state of its own after).
   */
  private sendState(ws: WebSocket, message: string, partial: boolean, ticket: number): void {
    if ((this.sentStateTickets.get(ws) ?? 0) > ticket) {
      return;
    }
    try {
      ws.send(partial ? `${message} ${PARTIAL_OPTION}` : message);
    } catch {
      // Closing; the board gets the state when it reconnects
      return;
    }
    this.sentStateTickets.set(ws, ticket);
    const attachment = attachmentOf(ws);
    if (attachment && partial !== attachment.partialRefresh) {
      ws.serializeAttachment({ ...attachment, partialRefresh: partial } satisfies SocketAttachment);
      const { deviceId } = attachment;
      console.log(
        `Partial refresh ${partial ? "on" : "off"} for ${this.nameOf(deviceId)} (${deviceId})`,
      );
    }
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.closeOutdatedSockets();
    // One the server closed (outdated, replaced or silent) gets no answer, and
    // a reply would throw: its board is reconnecting
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const attachment = attachmentOf(ws);
    if (!attachment || typeof message !== "string") {
      return;
    }
    const at = new Date().toISOString();
    // Normally answered by the auto-response; here only if it raced the setup
    if (message === PING) {
      ws.send(PONG);
      this.saveDevice(attachment.deviceId, { last_seen: at });
      return;
    }
    const shown = /^shown ([0-9A-Za-z._-]+) ([0-9A-Za-z._-]+) ([0-9A-Za-z._-]+)$/.exec(message);
    if (shown) {
      this.saveDevice(attachment.deviceId, {
        last_seen: at,
        shown_etags: JSON.stringify(shown.slice(1, 4)),
      });
      return;
    }
    console.log(`Ignoring message from ${attachment.deviceId}: ${message.slice(0, 80)}`);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    // Complete the closing handshake (a no-op if the runtime already did)
    closeQuietly(ws, code, reason);
    this.socketGone(ws, `code ${code}${reason ? `, ${reason}` : ""}`);
  }

  override webSocketError(ws: WebSocket, error: unknown): void {
    this.socketGone(ws, `error ${String(error)}`);
  }

  /**
   * Every 10 minutes while any board is connected: pings healthchecks.io for
   * each live board (the board itself no longer does), closes sockets that
   * stopped pinging, and asks each board due its nightly redraw for it.
   */
  override async alarm(): Promise<void> {
    // First, as these sockets' ping times would fool the check below
    this.closeOutdatedSockets();
    const live = new Set<string>();
    for (const ws of this.openSockets()) {
      const attachment = attachmentOf(ws);
      const at = this.lastHeardFrom(ws);
      if (!attachment || at === undefined || Date.now() - at >= SOCKET_SILENT_MS) {
        closeQuietly(ws, CLOSE_SILENT, "no ping");
        // A board that's gone never answers the close, so don't wait for it
        this.socketGone(ws, "no ping");
        continue;
      }
      live.add(attachment.deviceId);
      this.redrawIfDue(ws, attachment);
    }
    const at = new Date().toISOString();
    for (const deviceId of live) {
      this.saveDevice(deviceId, { last_seen: at });
    }
    await Promise.all([...live].map((id) => this.ping(id, "", "Socket live")));
    if (this.openSockets().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + HEALTH_INTERVAL_MS);
    }
  }

  /**
   * Asks the board on a live socket to redraw its panels, if it's the redraw
   * window where it is and it hasn't been asked in this one already. When it
   * was last asked is kept per board, as a board can reconnect meanwhile.
   */
  private redrawIfDue(ws: WebSocket, { deviceId, timeZone }: SocketAttachment): void {
    const key = `redraw_at:${deviceId}`;
    const last = this.ctx.storage.kv.get<number>(key);
    const now = Date.now();
    if (!redrawDue(now, timeZone, last)) {
      return;
    }
    try {
      ws.send(REDRAW);
    } catch {
      // Closing; the next alarm in the redraw window asks again
      return;
    }
    this.ctx.storage.kv.put(key, now);
    // The time zone it was due in: Chicago if its own is missing or unknown here
    const zone = redrawTimeZone(timeZone);
    const unknown = zone === timeZone ? "" : `, as ${timeZone ?? "its own"} isn't known`;
    console.log(
      `Asked ${this.nameOf(deviceId)} (${deviceId}) to redraw its panels (after ${REDRAW_HOUR} AM ${zone}${unknown})`,
    );
  }

  /**
   * Closes the boards' sockets that an earlier deploy accepted, so they
   * reconnect to this one. Sockets stay open across a deploy,
   * but the runtime stops updating their auto-response timestamps (pings
   * are still answered): seen 2026-11-24, when the alarm took both boards'
   * live sockets for silent. Called from each event that could read those
   * timestamps, so a deploy's old sockets go at the first one after it:
   * the admin's next look, a board connecting or sending `shown`, or at the
   * latest the alarm, within 10 minutes (board pings don't wake the object,
   * as the auto-response answers them). Until then the old sockets still
   * get the state. A board reconnects within seconds.
   */
  private closeOutdatedSockets(): void {
    const version = this.env.CF_VERSION_METADATA.id;
    const outdated = this.openSockets().filter((ws) => attachmentOf(ws)?.version !== version);
    for (const ws of outdated) {
      closeQuietly(ws, CLOSE_OUTDATED, "server updated");
      this.socketGone(ws, "server updated");
    }
  }

  /** Pings the board's healthchecks.io check, when HEALTHCHECKS=on. */
  private async ping(
    deviceId: string,
    path: "" | "/log" | "/failure",
    data: string,
  ): Promise<void> {
    if (healthchecksOn(this.env)) {
      await pingHealthcheck(this.labelOf(deviceId), path, data);
    }
  }

  /**
   * The sockets still open. One the server closed (replaced, silent or outdated)
   * stays listed until its board answers the close, which a board that's
   * gone never does, so it doesn't count.
   */
  private openSockets(tag?: string): WebSocket[] {
    return this.ctx.getWebSockets(tag).filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  /** When the board on this socket was last heard from (ms since the epoch). */
  private lastHeardFrom(ws: WebSocket): number | undefined {
    const attachment = attachmentOf(ws);
    if (!attachment) {
      return undefined;
    }
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return Math.max(pinged, attachment.connectedAt);
  }

  /**
   * How long the socket has been up, the data center it came in through, and
   * how long ago its last ping got here (as the runtime recorded it), for the
   * logs: "up 634 s via LHR, last ping 32 s ago". A socket from an earlier
   * deploy has no trustworthy ping time (see closeOutdatedSockets()).
   */
  private describe(ws: WebSocket, now: number): string {
    const attachment = attachmentOf(ws);
    if (!attachment) {
      return "unknown socket";
    }
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
    const ping =
      attachment.version !== this.env.CF_VERSION_METADATA.id
        ? "from an earlier deploy"
        : pinged === undefined
          ? "no ping yet"
          : `last ping ${seconds(now - pinged)} s ago`;
    return `up ${seconds(now - attachment.connectedAt)} s via ${attachment.colo ?? "?"}, ${ping}`;
  }

  private socketGone(ws: WebSocket, why: string): void {
    const attachment = attachmentOf(ws);
    if (!attachment || attachment.gone) {
      return;
    }
    try {
      ws.serializeAttachment({ ...attachment, gone: true } satisfies SocketAttachment);
    } catch {
      // Already closed: no other event can come for it
    }
    const { deviceId } = attachment;
    const name = this.nameOf(deviceId);
    console.log(
      `Device socket closed (${why}): ${name} (${deviceId}), ${this.describe(ws, Date.now())}`,
    );
    if (this.openSockets(deviceId).some((other) => other !== ws)) {
      // A newer socket replaced it: the board never went away
      return;
    }
    const at = new Date().toISOString();
    this.sql.exec("UPDATE devices SET disconnected_at = ? WHERE id = ?", at, deviceId);
    this.ctx.waitUntil(this.ping(deviceId, "/log", `Socket closed (${why})`));
  }

  private writeScreen(id: number, { etag, buffer }: StoredScreen): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO screens (id, etag, buffer) VALUES (?, ?, ?)",
      id,
      etag,
      buffer,
    );
  }
}

/** A 403 for a socket, with the headers the Worker's used to have. */
function refused(text: string): Response {
  return new Response(text, {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=UTF-8" },
  });
}

/** Whether a board without a secret may enroll the one it sends now. */
function enrolling(record: BoardRecord): boolean {
  return record.enroll_until !== null && Date.parse(record.enroll_until) > Date.now();
}

function secretSetBy(by: string | null): "setup" | "enrolled" | null {
  return by === "setup" || by === "enrolled" ? by : null;
}

/** A board's place in the admin's list: those without a record first, as before. */
function positionOf(record: BoardRecord | undefined): number {
  return record?.position ?? -1;
}

/** A board with a record that hasn't been heard from. */
function neverSeen(id: string): Device {
  return {
    id,
    saved_state_writes: null,
    last_seen: null,
    last_updated_at: null,
    booted_at: null,
    firmware_version: null,
    ota_status: null,
    ota_version: null,
    ota_at: null,
    etag_stuck_at: null,
    connected_at: null,
    disconnected_at: null,
    shown_etags: null,
  };
}

function attachmentOf(ws: WebSocket): SocketAttachment | undefined {
  const attachment: unknown = ws.deserializeAttachment();
  if (
    typeof attachment === "object" &&
    attachment !== null &&
    "deviceId" in attachment &&
    "connectedAt" in attachment &&
    typeof attachment.deviceId === "string" &&
    typeof attachment.connectedAt === "number"
  ) {
    return {
      deviceId: attachment.deviceId,
      connectedAt: attachment.connectedAt,
      version:
        "version" in attachment && typeof attachment.version === "string"
          ? attachment.version
          : undefined,
      colo:
        "colo" in attachment && typeof attachment.colo === "string" ? attachment.colo : undefined,
      timeZone:
        "timeZone" in attachment && typeof attachment.timeZone === "string"
          ? attachment.timeZone
          : undefined,
      partialRefresh: "partialRefresh" in attachment && attachment.partialRefresh === true,
      gone: "gone" in attachment && attachment.gone === true,
      authenticated: "authenticated" in attachment && attachment.authenticated === true,
    };
  }
  return undefined;
}

/** Milliseconds as whole seconds, for the logs. */
function seconds(ms: number): number {
  return Math.round(ms / 1000);
}

/** The Cloudflare data center a request came in through, from `request.cf`. */
export function coloOf(request: Request): string | undefined {
  return cfString(request, "colo");
}

/**
 * The time zone Cloudflare places a request's IP address in, from
 * `request.cf` (an IANA name such as "America/Chicago").
 */
export function timeZoneOf(request: Request): string | undefined {
  return cfString(request, "timezone");
}

function cfString(request: Request, key: "colo" | "timezone"): string | undefined {
  const cf: unknown = request.cf;
  if (typeof cf !== "object" || cf === null) {
    return undefined;
  }
  const value: unknown = Object.entries(cf).find(([name]) => name === key)?.[1];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Closes a socket, ignoring one that's already closed or a code it can't send. */
function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  const sendable = code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code);
  try {
    if (sendable) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  } catch {
    // Already closed
  }
}

async function hashScreen(bytes: Uint8Array): Promise<StoredScreen> {
  const buffer = bytes.slice().buffer;
  // SHA-1 because the device stores a 40-character etag.
  return { etag: toHex(await crypto.subtle.digest("SHA-1", buffer)), buffer };
}

function toHex(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
