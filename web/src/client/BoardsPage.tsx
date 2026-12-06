import { useEffect, useRef, useState } from "react";
import type { BoardState, DeviceWithName, Viewer } from "../shared/api";
import { fetchState, resetSecret } from "./api";
import { prettyDate } from "./prettyDate";
import { Releases } from "./Releases";
import { Section, SettingsPage } from "./Settings";

const REFRESH_MS = 10_000;

/** Every board's status in a table, refreshed every 10 s. */
export function BoardsPage({ viewer }: { viewer: Viewer }) {
  const [state, setState] = useState<BoardState>();
  const [error, setError] = useState<string>();
  // Kept apart, so the next refresh doesn't clear it
  const [resetError, setResetError] = useState<string>();
  // Loads the state now, in turn with the refreshes (set by the effect)
  const reload = useRef<() => Promise<void>>(undefined);
  // The times are relative to this: reset with each refresh, so new times
  // aren't measured from an older clock.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let cancelled = false;
    // A slow answer can arrive after a later one: only the newest is shown.
    let sent = 0;
    let shown = 0;
    const load = () => {
      const request = ++sent;
      return fetchState().then(
        (next) => {
          if (cancelled || request < shown) return;
          shown = request;
          setState(next);
          setNow(new Date());
          setError(undefined);
        },
        (e: unknown) => {
          if (!cancelled && request > shown) {
            setError(String(e));
          }
        },
      );
    };
    reload.current = load;
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  // Re-render every 30 s so "just now" ages even between refreshes.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <SettingsPage title="Hymn Boards" wide>
      <Section>
        {error && <div className="text-error mb-4 text-sm">{error}</div>}
        {resetError && <div className="text-error mb-4 text-sm">{resetError}</div>}
        {state && state.devices.length === 0 && (
          <p className="opacity-75">No boards have checked in yet.</p>
        )}
        {state && state.devices.length > 0 && (
          <BoardTable
            devices={state.devices}
            now={now}
            // Admins can reset a board's secret
            onReset={
              viewer.role === "admin"
                ? (id) =>
                    resetSecret(id).then(
                      // Shown through a load of its own, so an older
                      // refresh can't put the secret back on the page
                      () => {
                        setResetError(undefined);
                        return reload.current?.();
                      },
                      (e: unknown) => setResetError(String(e)),
                    )
                : undefined
            }
          />
        )}
        {viewer.role === "admin" && (
          <a className="btn btn-sm btn-primary mt-4" href="#setup">
            Set up a board
          </a>
        )}
        {state?.firmware && (
          <p className="mt-4 text-sm opacity-75">
            Latest firmware {state.firmware.version} (uploaded{" "}
            {prettyDate(state.firmware.uploaded_at, now)}
            {state.firmware.release && <>, release {state.firmware.release}</>})
          </p>
        )}
        {viewer.role === "admin" && state && (
          <Releases
            offered={state.firmware?.release ?? null}
            unsigned={state.firmware?.signed === false}
            now={now}
            onInstalled={() => reload.current?.()}
          />
        )}
      </Section>
    </SettingsPage>
  );
}

/**
 * Below Tailwind's `sm`, hides the headings and turns each row into a block,
 * each labelled cell a line led by its `data-label`, the board's name first.
 */
const STACKED_ON_PHONES = [
  "max-sm:[&_thead]:hidden",
  "max-sm:[&_tr]:block max-sm:[&_tr]:py-3",
  "max-sm:[&_td]:border-0 max-sm:[&_td]:px-0 max-sm:[&_td]:py-1",
  "max-sm:[&_td[data-label]]:flex max-sm:[&_td[data-label]]:justify-between max-sm:[&_td[data-label]]:gap-4",
  "max-sm:[&_td[data-label]]:before:opacity-60 max-sm:[&_td[data-label]]:before:content-[attr(data-label)]",
].join(" ");

function BoardTable({
  devices,
  now,
  onReset,
}: {
  devices: DeviceWithName[];
  now: Date;
  onReset?: (id: string) => Promise<void>;
}) {
  return (
    // On a phone each board is a block of labelled lines instead, since six
    // columns don't fit across one.
    <div className="overflow-x-auto">
      <table className={`table ${STACKED_ON_PHONES}`}>
        <thead>
          <tr>
            <th>Board</th>
            <th>Status</th>
            <th>Last seen</th>
            <th>Last updated</th>
            <th>Booted</th>
            <th>Firmware</th>
          </tr>
        </thead>
        <tbody>
          {devices.map((device) => (
            <tr key={device.id}>
              <td>
                <div className="font-medium">{device.name}</div>
                {device.name !== device.id && (
                  <div className="font-mono text-xs opacity-60">{device.id}</div>
                )}
                {device.known && <Secret device={device} now={now} onReset={onReset} />}
              </td>
              <td data-label="Status">
                <Status device={device} now={now} />
              </td>
              <td data-label="Last seen">
                {/* Always shown, like the old admin's line (whose template
                    failed outright on a board that had never been seen). */}
                {device.last_seen ? <When iso={device.last_seen} now={now} /> : "never"}
              </td>
              <td data-label="Last updated">
                <When iso={device.last_updated_at} now={now} />
              </td>
              <td data-label="Booted">
                <When iso={device.booted_at} now={now} />
              </td>
              <td data-label="Firmware">
                <div className="max-sm:text-right">
                  {device.firmware_version || <Blank />}
                  {device.ota_status === "rolled_back" && device.ota_at && (
                    <div>
                      <span className="badge badge-warning badge-sm h-auto py-0.5">
                        Rolled back {device.ota_version} {prettyDate(device.ota_at, now)}
                      </span>
                    </div>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Live or Offline on its socket. A board that has never opened one (firmware
 * from before the sockets) gets neither, and a dash if there's nothing else.
 */
function Status({ device, now }: { device: DeviceWithName; now: Date }) {
  if (!device.live && !device.connected_at && !device.etag_stuck_at) {
    return <Blank />;
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {device.live ? (
        <span className="badge badge-success" title="Connected: gets new lines at once">
          Live
        </span>
      ) : (
        device.connected_at && (
          <span
            className="badge badge-ghost"
            title={
              device.disconnected_at
                ? `Disconnected ${prettyDate(device.disconnected_at, now)}`
                : "Not connected"
            }
          >
            Offline
          </span>
        )
      )}
      {device.partial_refresh && (
        <span
          className="badge badge-info"
          title="The board was told it may change its panels without flashing (Flagship's partial-refresh flag), with its last state. A change of the flag shows here once lines or firmware next change, or the board reconnects. Firmware from before partial refresh ignores it."
        >
          Partial refresh
        </span>
      )}
      {device.etag_stuck_at && (
        <span className="badge badge-warning h-auto">
          Re-downloading every poll since {prettyDate(device.etag_stuck_at, now)}
        </span>
      )}
    </div>
  );
}

/**
 * Whether the board has its secret (see web/src/worker/boards.ts), and for
 * admins, a button to forget it, or to let a board without one enroll the
 * one it sends, which asks again before it does.
 */
function Secret({
  device,
  now,
  onReset,
}: {
  device: DeviceWithName;
  now: Date;
  onReset?: (id: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const setAt = device.secret_set_at;
  const has = setAt !== null;
  const status = has ? (
    <span title={new Date(setAt).toLocaleString()}>
      {device.secret_set_by === "setup" ? "Secret set up" : "Enrolled its secret"}{" "}
      {prettyDate(setAt, now)}
    </span>
  ) : (
    <span>
      No secret yet
      {device.enroll_until && (
        <>
          {" "}
          · may enroll until{" "}
          {new Date(device.enroll_until).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          })}
        </>
      )}
    </span>
  );
  return (
    <div
      className={`flex flex-wrap items-center gap-x-2 text-xs ${has ? "opacity-75" : "opacity-60"}`}
    >
      {status}
      {onReset &&
        (confirming ? (
          <span className="flex gap-1">
            <button
              type="button"
              className={`btn btn-xs ${has ? "btn-error" : "btn-primary"}`}
              disabled={busy}
              title="For the next hour, the first secret the board sends becomes its own"
              onClick={() => {
                setBusy(true);
                void onReset(device.id).finally(() => {
                  setBusy(false);
                  setConfirming(false);
                });
              }}
            >
              {has ? "Reset secret" : "Let it enroll for an hour"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="link" onClick={() => setConfirming(true)}>
            {has ? "Reset…" : "Let it enroll…"}
          </button>
        ))}
    </div>
  );
}

/** How long ago, with the exact time on hover. */
function When({ iso, now }: { iso: string | null; now: Date }) {
  if (!iso) return <Blank />;
  return <span title={new Date(iso).toLocaleString()}>{prettyDate(iso, now)}</span>;
}

function Blank() {
  return <span className="opacity-40">–</span>;
}
