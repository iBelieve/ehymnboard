/**
 * "just now", "5 minutes ago", "on 20 Nov 26", like the Flask admin. Without
 * `on` (in a column of dates, say), an older date is just "20 Nov 26".
 */
export function prettyDate(iso: string, now = new Date(), { on = true } = {}): string {
  const date = new Date(iso);
  // A browser clock a little behind the server's would otherwise make recent
  // times look like future dates.
  const diffMs = Math.max(0, now.getTime() - date.getTime());
  const days = Math.floor(diffMs / 86_400_000);
  const seconds = Math.floor((diffMs % 86_400_000) / 1000);

  if (days > 7) {
    const month = date.toLocaleString("en-US", { month: "short" });
    const day = String(date.getDate()).padStart(2, "0");
    const absolute = `${day} ${month} ${String(date.getFullYear()).slice(2)}`;
    return on ? `on ${absolute}` : absolute;
  }
  if (days === 1) return "1 day ago";
  if (days > 1) return `${days} days ago`;
  if (seconds < 60) return "just now";
  if (seconds < 120) return "1 minute ago";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes ago`;
  if (seconds < 7200) return "1 hour ago";
  return `${Math.floor(seconds / 3600)} hours ago`;
}
