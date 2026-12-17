import { excerptText } from './excerpt';
import { Avatar } from './avatar';
import { CategoryPill, FlagPill } from './pills';
import { TimeStamp } from './time';

export type ThreadRowModel = {
  id: string;
  href: string;
  title: string;
  excerpt: string;
  replyCount: number;
  authorName: string;
  authorKind: string;
  category: string;
  urgent: boolean;
  pinned: boolean;
  lastActivityAt: string;
  projectLabel?: string;
};

export function ThreadList({ children, labelledBy }: { children: React.ReactNode; labelledBy?: string }) {
  return <ul aria-labelledby={labelledBy} className="divide-y divide-stone-200 overflow-hidden rounded-lg border border-stone-200 bg-white">{children}</ul>;
}

export function ThreadRow({ thread, headingId }: { thread: ThreadRowModel; headingId: string }) {
  const excerpt = excerptText(thread.excerpt);
  const replies = thread.replyCount === 1 ? 'Reply' : 'Replies';
  const repliesId = `${headingId}-replies`;
  return <a href={thread.href} aria-describedby={repliesId} className="flex items-start gap-2.5 px-3 py-2 hover:bg-stone-50">
    <span id={repliesId} className="flex h-11 w-11 shrink-0 flex-col items-center justify-center self-center rounded-md border border-stone-300 bg-stone-50 text-stone-800" aria-hidden="true">
      <span className="text-base font-semibold leading-none">{thread.replyCount}</span>{' '}
      <span className="text-[10px] font-medium uppercase">{replies}</span>
    </span>
    <span className="min-w-0 flex-1">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 sm:flex-nowrap" aria-hidden="true">
        <Avatar name={thread.authorName} kind={thread.authorKind} compact />
        <TimeStamp iso={thread.lastActivityAt} className="shrink-0 text-xs text-stone-500" />
        <span className="flex min-w-0 flex-wrap items-center gap-1 sm:shrink-0">
          {thread.projectLabel ? <span title={thread.projectLabel} className="max-w-36 min-w-0 truncate rounded-full bg-stone-100 px-2 py-0.5 text-xs font-medium text-stone-700">{thread.projectLabel}</span> : null}
          <CategoryPill category={thread.category} />
          {thread.urgent ? <FlagPill>Urgent</FlagPill> : null}
          {thread.pinned ? <FlagPill>Pinned</FlagPill> : null}
        </span>
      </span>
      <h3 id={headingId} className="break-words text-base font-semibold leading-5 text-stone-950">{thread.title}</h3>
      {excerpt ? <p className="truncate text-sm text-stone-600" aria-hidden="true">{excerpt}</p> : null}
    </span>
  </a>;
}
