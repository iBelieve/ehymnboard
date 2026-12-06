import { useEffect, useState } from "react";
import type { Release } from "../shared/api";
import { fetchReleases, installRelease } from "./api";
import { prettyDate } from "./prettyDate";
import { STACKED_ON_PHONES } from "./stackedTable";

type RowProps = {
  /** The tag of the release the boards are offered, if any. */
  offered: string | null;
  /**
   * Whether the boards are offered firmware from before signing (the
   * bridge, say): a board still on such firmware can't install a release.
   */
  unsigned: boolean;
  now: Date;
  onInstalled: () => Promise<void> | undefined;
  /** The release being installed: one at a time, so the last one picked is offered. */
  installing: string | undefined;
  setInstalling: (tag: string | undefined) => void;
};

/**
 * The newest firmware releases on GitHub (admins only), each with a button
 * to offer it to every board. The server checks the release's signatures
 * before it offers it; each board installs it when it next checks, keeping
 * its panels as they are.
 */
export function Releases(props: Omit<RowProps, "installing" | "setInstalling">) {
  const [releases, setReleases] = useState<Release[]>();
  const [error, setError] = useState<string>();
  const [installing, setInstalling] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    fetchReleases().then(
      (found) => !cancelled && setReleases(found),
      (e: unknown) => !cancelled && setError(String(e)),
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <div className="mt-6">
      <h2 id="releases" className="mb-2 font-semibold">
        Releases
      </h2>
      {error && <div className="text-error mb-2 text-sm">{error}</div>}
      {releases?.length === 0 && <p className="text-sm opacity-75">No releases yet.</p>}
      {releases && releases.length > 0 && (
        // On a phone each release is a block of labelled lines, as each board
        // is in the table above.
        <div className="overflow-x-auto">
          <table
            className={`table ${STACKED_ON_PHONES} ${BETWEEN_RELEASES}`}
            aria-labelledby="releases"
          >
            <thead>
              <tr>
                <th>Release</th>
                <th>Tag</th>
                <th>Published</th>
                {/* Wide enough for Install on every board and Cancel, so the columns
                    stay put when they show; only from md, as narrower the
                    other columns can't make room for it */}
                <th className="text-right md:min-w-56">Firmware</th>
              </tr>
            </thead>
            {releases.map((release) => (
              <ReleaseRow
                key={release.tag}
                release={release}
                {...props}
                installing={installing}
                setInstalling={setInstalling}
              />
            ))}
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Each release is a `tbody` of its row and, under it, any warning or error
 * across the table. daisyUI rules a line under every row of a `tbody` but its
 * last, so this moves the line from under a release's row to under its
 * `tbody` (on a phone, where the cells have no lines, under its block).
 */
const BETWEEN_RELEASES = [
  "[&_tbody>tr:not(:last-child)>td]:border-b-0",
  "sm:[&_tbody:not(:last-child)>tr:last-child>td]:border-b",
  "sm:[&_tbody:not(:last-child)>tr:last-child>td]:border-base-content/5",
  "max-sm:[&_tbody:not(:last-child)>tr:last-child]:border-b",
  "max-sm:[&_tbody:not(:last-child)>tr:last-child]:border-base-content/5",
  "max-sm:[&_tbody>tr:not(:first-child)]:pt-0",
].join(" ");

function ReleaseRow({
  release,
  offered,
  unsigned,
  now,
  onInstalled,
  installing,
  setInstalling,
}: RowProps & { release: Release }) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  const busy = installing === release.tag;
  const install = () => {
    setInstalling(release.tag);
    setError(undefined);
    installRelease(release.tag)
      .then(onInstalled, (e: unknown) => setError(String(e)))
      .finally(() => {
        setInstalling(undefined);
        setConfirming(false);
      });
  };
  const note = confirming && unsigned;
  return (
    <tbody>
      <tr>
        <td>
          <a className="link font-medium" href={release.url} target="_blank" rel="noreferrer">
            {release.name}
          </a>
        </td>
        <td data-label="Tag" className="whitespace-nowrap">
          <span className="opacity-60">{release.tag}</span>
        </td>
        <td data-label="Published" className="whitespace-nowrap">
          {release.publishedAt ? (
            <span title={new Date(release.publishedAt).toLocaleString()}>
              {prettyDate(release.publishedAt, now, { on: false })}
            </span>
          ) : (
            <span className="opacity-40">–</span>
          )}
        </td>
        <td data-label="Firmware" className="whitespace-nowrap">
          {/* Wraps Cancel under Install on a phone too narrow for both and the label */}
          <div className="flex flex-wrap items-center justify-end gap-1">
            {release.tag === offered ? (
              <span
                className="badge badge-success badge-sm"
                title="The boards are offered this release; the boards' Firmware column, above, shows which run it"
              >
                Offered to the boards
              </span>
            ) : !release.installable ? (
              <span
                className="opacity-60"
                title="release.yml attaches the firmware once it's signed"
              >
                No firmware attached
              </span>
            ) : confirming ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  disabled={installing !== undefined}
                  title="The boards install it when they next check, and their panels stay as they are"
                  onClick={install}
                >
                  {busy ? "Installing…" : "Install on every board"}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={busy}
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-xs"
                disabled={installing !== undefined}
                onClick={() => setConfirming(true)}
              >
                Install…
              </button>
            )}
          </div>
        </td>
      </tr>
      {(note || error) && (
        <tr>
          <td colSpan={4} className="pt-0">
            {/* As wide as the row, without widening any column: in a table's
                automatic layout a spanning cell's text resizes the columns it
                spans, so they'd move when the warning shows */}
            <div className="sm:w-0 sm:min-w-full">
              {note && (
                <div className="text-warning-content bg-warning/20 rounded px-2 py-1">
                  The boards are offered firmware from before signed releases now (the bridge, say).
                  A board still running firmware from before signing can't install a release, and
                  keeps downloading it: install one only once every board runs the bridge.
                </div>
              )}
              {error && <div className="text-error">{error}</div>}
            </div>
          </td>
        </tr>
      )}
    </tbody>
  );
}
