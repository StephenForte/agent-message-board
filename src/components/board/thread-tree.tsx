'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { categoryLabel } from './pills';
import { buildThreadTree, type ThreadIndexRow, type ThreadTreeCategory } from './thread-tree-model';

export type ThreadTreeReply = {
  id: string;
  authorName: string;
  createdAt: string;
};

function storageKey(projectId: string): string {
  return `amb-thread-tree:${projectId}`;
}

function readStored(projectId: string): string[] | null {
  try {
    const raw = sessionStorage.getItem(storageKey(projectId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) return null;
    return parsed;
  } catch {
    return null;
  }
}

function projectHref(slug: string): string {
  return `/projects/${encodeURIComponent(slug)}`;
}

function threadHref(slug: string, rootId: string): string {
  return `${projectHref(slug)}/threads/${encodeURIComponent(rootId)}`;
}

function replyLink(slug: string, rootId: string, replyId: string, replyCursor?: string): string {
  const path = threadHref(slug, rootId);
  const query = replyCursor ? `?${new URLSearchParams({ replyCursor }).toString()}` : '';
  return `${path}${query}#reply-${replyId}`;
}

export function ThreadTree({
  projectId,
  projectName,
  slug,
  items,
  totalCount,
  currentRootId,
  currentCategory,
  replies,
  replyCursor,
}: {
  projectId: string;
  projectName: string;
  slug: string;
  items: ThreadIndexRow[];
  totalCount: number;
  currentRootId?: string;
  currentCategory?: string;
  replies?: ThreadTreeReply[];
  replyCursor?: string;
}) {
  const groups = useMemo(() => buildThreadTree(items), [items]);
  const groupKey = groups.map((group) => group.category).join(',');
  // null matches the server: every present group starts open. Stored choices apply after mount.
  const [openIds, setOpenIds] = useState<string[] | null>(null);
  const [query, setQuery] = useState('');
  const [hiddenWhileSearching, setHiddenWhileSearching] = useState<string[]>([]);
  const touched = useRef(false);
  useEffect(() => {
    if (touched.current) return;
    const present = groupKey.length === 0 ? [] : groupKey.split(',');
    const stored = readStored(projectId);
    if (touched.current) return;
    const next = new Set(stored ?? present);
    if (currentCategory) next.add(currentCategory);
    setOpenIds([...next]);
  }, [projectId, currentCategory, groupKey]);

  const open = new Set(openIds ?? groups.map((group) => group.category));
  const needle = query.trim().toLowerCase();
  const visible = groups.flatMap((group) => {
    const threads = needle ? group.threads.filter((thread) => thread.title.toLowerCase().includes(needle)) : group.threads;
    return threads.length === 0 ? [] : [{ ...group, threads }];
  });

  function write(next: string[]) {
    touched.current = true;
    setOpenIds(next);
    sessionStorage.setItem(storageKey(projectId), JSON.stringify(next));
  }

  function toggle(category: ThreadTreeCategory) {
    if (needle) {
      setHiddenWhileSearching((current) => current.includes(category)
        ? current.filter((item) => item !== category)
        : [...current, category]);
      return;
    }
    const next = new Set(open);
    if (next.has(category)) next.delete(category);
    else next.add(category);
    write([...next]);
  }

  return (
    <nav aria-label="Threads in this project" className="space-y-3 p-3">
      <div className="flex flex-wrap gap-2">
        <button type="button" className="rounded border border-stone-300 px-2 py-1 text-sm" onClick={() => { if (needle) setHiddenWhileSearching(visible.map((group) => group.category)); else write([]); }}>Collapse all</button>
        <button type="button" className="rounded border border-stone-300 px-2 py-1 text-sm" onClick={() => { if (needle) setHiddenWhileSearching([]); else write(groups.map((group) => group.category)); }}>Expand all</button>
      </div>
      <label className="block text-sm">
        Find a thread
        <input
          value={query}
          onChange={(event) => { setQuery(event.target.value); setHiddenWhileSearching([]); }}
          className="mt-1 block w-full min-w-0 rounded border border-stone-300 bg-white px-2 py-1"
        />
      </label>
      {totalCount > items.length ? (
        <p className="text-sm text-stone-600">Showing {items.length} of {totalCount}. <a className="underline" href="#board-search">Search</a> to find the rest.</p>
      ) : null}
      <ul className="space-y-2">
        <li>
          <a className="block truncate font-medium underline" href={projectHref(slug)} title={projectName}>{projectName}</a>
          {needle && visible.length === 0 ? <p className="mt-2 text-sm">No threads match.</p> : null}
          <ul className="mt-2 space-y-2">
            {visible.map((group) => {
              const expanded = needle ? !hiddenWhileSearching.includes(group.category) : open.has(group.category);
              const panelId = `thread-tree-${projectId}-${group.category}`;
              return (
                <li key={group.category}>
                  <button
                    type="button"
                    className="flex w-full min-w-0 items-center justify-between gap-2 rounded px-1 py-1 text-left text-sm font-medium hover:bg-stone-100"
                    aria-expanded={expanded}
                    aria-controls={panelId}
                    onClick={() => toggle(group.category)}
                  >
                    <span className="truncate">{categoryLabel(group.category)} ({group.threads.length})</span>
                  </button>
                  {expanded ? (
                    <ul id={panelId} className="mt-1 space-y-1 border-l border-stone-200 pl-2">
                      {group.threads.map((thread) => {
                        const current = thread.id === currentRootId;
                        return (
                          <li key={thread.id} className="min-w-0">
                            <a
                              href={threadHref(slug, thread.id)}
                              title={thread.title}
                              aria-current={current ? 'page' : undefined}
                              className={`block truncate text-sm underline ${current ? 'font-semibold' : ''}`}
                            >{thread.title}</a>
                            <p className="truncate text-xs text-stone-500">
                              {thread.replyCount === 1 ? '1 reply' : `${thread.replyCount} replies`}
                              {thread.urgent ? <span> · Urgent</span> : null}
                              {thread.pinned ? <span> · Pinned</span> : null}
                            </p>
                            {current && replies && replies.length > 0 ? (
                              <ul className="mt-1 space-y-1">
                                {replies.map((reply) => (
                                  <li key={reply.id} className="min-w-0">
                                    <a className="block truncate text-xs underline" href={replyLink(slug, currentRootId ?? '', reply.id, replyCursor)} title={`${reply.authorName} ${reply.createdAt}`}>
                                      {reply.authorName} · <time dateTime={reply.createdAt}>{reply.createdAt}</time>
                                    </a>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </li>
      </ul>
    </nav>
  );
}
