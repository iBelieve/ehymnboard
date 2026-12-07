import { expect, test } from "vitest";
import { prettyDate } from "../src/client/prettyDate";

const now = new Date("2026-11-22T12:00:00Z");

test("relative times", () => {
  expect(prettyDate("2026-11-22T11:59:30Z", now)).toBe("just now");
  expect(prettyDate("2026-11-22T11:58:30Z", now)).toBe("1 minute ago");
  expect(prettyDate("2026-11-22T11:30:00Z", now)).toBe("30 minutes ago");
  expect(prettyDate("2026-11-22T09:00:00Z", now)).toBe("3 hours ago");
  expect(prettyDate("2026-11-20T12:00:00Z", now)).toBe("2 days ago");
});

test("a browser clock behind the server's still says just now", () => {
  expect(prettyDate("2026-11-22T12:00:05Z", now)).toBe("just now");
});

test("older dates are absolute, in local time", () => {
  const localNoon = new Date(2026, 10, 1, 12);
  expect(prettyDate(localNoon.toISOString(), new Date(2026, 10, 22, 12))).toBe("on 01 Nov 26");
});

test("older dates can leave out the on", () => {
  const localNoon = new Date(2026, 10, 1, 12);
  const later = new Date(2026, 10, 22, 12);
  expect(prettyDate(localNoon.toISOString(), later, { on: false })).toBe("01 Nov 26");
  expect(prettyDate("2026-11-22T09:00:00Z", now, { on: false })).toBe("3 hours ago");
});
