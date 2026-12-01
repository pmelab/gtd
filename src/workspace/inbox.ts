import type { FeedItem } from "./feed.js"

/** An item as the Inbox shows it: the feed's fields, plus `feed`, `project` and why it waits. */
export interface InboxItem extends FeedItem {
  readonly feed: string
  readonly project: string
  /** Why the item has not started: a pause, a limit, a worktree that is not free, a failed dispatch. */
  readonly message?: string
}

/** The identity of an item, and what a worktree's claim holds. */
export const idOf = (feed: string, key: string): string => `${feed}/${key}`
