/**
 * Classes for a daisyUI `table` that, below Tailwind's `sm`, hides its
 * headings and turns each row into a block, each labelled cell a line led by
 * its `data-label`, the unlabelled cell (the row's name) first.
 */
export const STACKED_ON_PHONES = [
  "max-sm:[&_thead]:hidden",
  "max-sm:[&_tr]:block max-sm:[&_tr]:py-3",
  "max-sm:[&_td]:border-0 max-sm:[&_td]:px-0 max-sm:[&_td]:py-1",
  "max-sm:[&_td[data-label]]:flex max-sm:[&_td[data-label]]:justify-between max-sm:[&_td[data-label]]:gap-4",
  "max-sm:[&_td[data-label]]:before:opacity-60 max-sm:[&_td[data-label]]:before:content-[attr(data-label)]",
].join(" ");
