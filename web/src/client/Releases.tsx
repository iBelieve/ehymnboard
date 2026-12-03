import { useEffect, useState } from "react";
import type { Release } from "../shared/api";
import { fetchReleases, installRelease } from "./api";
import { prettyDate } from "./prettyDate";

/**
 * The newest firmware releases on GitHub (admins only), each with a button
 * to offer it to every board. The server checks the release's signatures
 * before it offers it; each board installs it when it next checks, keeping
 * its panels as they are.
 */
export function Releases({
  installed,
  now,
  onInstalled,
}: {
  /** The tag of the release the boards are offered, if any. */
  installed: string | null;
  now: Date;
  onInstalled: () => Promise<void> | undefined;
}) {
  const [releases, setReleases] = useState<Release[]>();
  const [error, setError] = useState<string>();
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
      <h2 className="mb-2 font-semibold">Releases</h2>
      {error && <div className="text-error mb-2 text-sm">{error}</div>}
      {releases?.length === 0 && <p className="text-sm opacity-75">No releases yet.</p>}
      {releases && releases.length > 0 && (
        <ul className="divide-base-300 divide-y text-sm">
          {releases.map((release) => (
            <ReleaseRow
              key={release.tag}
              release={release}
              installed={release.tag === installed}
              now={now}
              onInstalled={onInstalled}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function ReleaseRow({
  release,
  installed,
  now,
  onInstalled,
}: {
  release: Release;
  installed: boolean;
  now: Date;
  onInstalled: () => Promise<void> | undefined;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const install = () => {
    setBusy(true);
    setError(undefined);
    installRelease(release.tag)
      .then(onInstalled, (e: unknown) => setError(String(e)))
      .finally(() => {
        setBusy(false);
        setConfirming(false);
      });
  };
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
      <a className="link font-medium" href={release.url} target="_blank" rel="noreferrer">
        {release.name}
      </a>
      {release.name !== release.tag && <span className="opacity-60">{release.tag}</span>}
      {release.publishedAt && (
        <span className="opacity-60" title={new Date(release.publishedAt).toLocaleString()}>
          {prettyDate(release.publishedAt, now)}
        </span>
      )}
      <span className="ml-auto flex items-center gap-1">
        {installed ? (
          <span className="badge badge-success badge-sm">Installed</span>
        ) : !release.installable ? (
          <span className="opacity-60" title="release.yml attaches the firmware once it's signed">
            No firmware attached
          </span>
        ) : confirming ? (
          <>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={busy}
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
          <button type="button" className="btn btn-xs" onClick={() => setConfirming(true)}>
            Install…
          </button>
        )}
      </span>
      {error && <div className="text-error w-full">{error}</div>}
    </li>
  );
}
