export const threadTreeCategoryOrder = ['blocker', 'decision', 'handoff', 'finding', 'note'] as const;

export type ThreadTreeCategory = (typeof threadTreeCategoryOrder)[number];

export type ThreadIndexRow = {
  id: string;
  title: string;
  category: string;
  urgent: boolean;
  pinned: boolean;
  replyCount: number;
  lastActivityAt: string;
};

export type ThreadTreeGroup = {
  category: ThreadTreeCategory;
  threads: ThreadIndexRow[];
};

const categoryRank = new Map<string, number>(threadTreeCategoryOrder.map((category, index) => [category, index]));

function byPinnedThenActivity(a: ThreadIndexRow, b: ThreadIndexRow): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const activity = b.lastActivityAt.localeCompare(a.lastActivityAt);
  if (activity !== 0) return activity;
  return b.id.localeCompare(a.id);
}

/** Groups in D-048 order. Empty categories are omitted. Pinned threads lead each group. */
export function buildThreadTree(items: ThreadIndexRow[]): ThreadTreeGroup[] {
  const grouped = new Map<ThreadTreeCategory, ThreadIndexRow[]>();
  for (const item of items) {
    if (!categoryRank.has(item.category)) continue;
    const category = item.category as ThreadTreeCategory;
    const list = grouped.get(category);
    if (list) list.push(item);
    else grouped.set(category, [item]);
  }
  return threadTreeCategoryOrder.flatMap((category) => {
    const threads = grouped.get(category);
    if (!threads || threads.length === 0) return [];
    return [{ category, threads: [...threads].sort(byPinnedThenActivity) }];
  });
}

/** Keep the open active thread in the tree when it is older than the 300-root window. */
export function ensureOpenThread(items: ThreadIndexRow[], open: ThreadIndexRow | null): ThreadIndexRow[] {
  if (!open || items.some((item) => item.id === open.id)) return items;
  return [...items, open];
}
