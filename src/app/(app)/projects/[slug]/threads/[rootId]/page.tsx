import { randomUUID } from 'node:crypto';
import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { Avatar } from '../../../../../../components/board/avatar';
import { CategoryPill, FlagPill } from '../../../../../../components/board/pills';
import { TimeStamp } from '../../../../../../components/board/time';
import { Markdown } from '../../../../../../components/markdown/Markdown';
import { listAgentsInTx, listTokensInTx } from '../../../../../../domain/credentials';
import { prefixLabel } from '../../../../tokens/format';
import { DomainError, withOrgTx } from '../../../../../../domain/kernel';
import { getThreadHistoryInTx, getThreadInTx, listThreadIndexInTx } from '../../../../../../domain/messages';
import { ReplyComposer } from '../../composer';
import { authorLabel, formatFlagState, projectPath, threadPath } from '../../composer-model';
import { domainMessage } from '../../domain-message';
import { loadHumanProject } from '../../load-project';
import { ensureOpenThread } from '../../../../../../components/board/thread-tree-model';
import { ThreadTreeFrame } from '../../thread-tree-frame';
import { FlagControls } from './flags';
import type { FlagSnapshot } from './actions';

function flagSnapshot(status: 'active' | 'archived', urgent: boolean | null, pinned: boolean | null, version: number | null): FlagSnapshot | null {
  if (typeof urgent !== 'boolean' || typeof pinned !== 'boolean' || typeof version !== 'number') return null;
  return { status, urgent, pinned, version };
}

function MessageHeader({ kind, name, tokenId, prefixes, createdAt, children }: {
  kind: string;
  name: string;
  tokenId: string | null;
  prefixes: Map<string, string>;
  createdAt: string;
  children?: React.ReactNode;
}) {
  const prefix = kind === 'agent' && tokenId ? prefixes.get(tokenId) : undefined;
  return <header className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-stone-600">
    <Avatar name={name} kind={kind} compact label={authorLabel(kind, name)} />
    {prefix ? <span>Token prefix {prefixLabel(prefix)}</span> : null}
    <span className="shrink-0 text-xs">Posted <TimeStamp iso={createdAt} /></span>
    {children}
  </header>;
}

function Recipients({ recipients }: { recipients: { id: string; name: string }[] }) {
  if (recipients.length === 0) return null;
  return <div className="flex flex-wrap gap-x-2 text-sm">
    <span aria-hidden="true" className="font-medium">Recipients</span>
    <ul aria-label="Recipients" className="flex min-w-0 flex-wrap gap-x-2">
      {recipients.map((recipient) => <li key={recipient.id} className="min-w-0 break-words">{recipient.name}</li>)}
    </ul>
  </div>;
}

function one(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

export default function ThreadPage(props: {
  params: Promise<{ slug: string; rootId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <Suspense fallback={<p role="status">Loading the thread…</p>}>
      <ThreadContents {...props} />
    </Suspense>
  );
}

async function ThreadContents({ params, searchParams }: {
  params: Promise<{ slug: string; rootId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug, rootId } = await params;
  const replyCursor = one((await searchParams).replyCursor);
  const { principal, project } = await loadHumanProject(slug);
  // One transaction for every read after the project load (D-045).
  const loaded = await withOrgTx(principal, async (tx, ctx) => {
    const index = await listThreadIndexInTx(tx, ctx, { projectId: project.id });
    let thread: Awaited<ReturnType<typeof getThreadInTx>>;
    try {
      thread = await getThreadInTx(tx, ctx, { rootId, replyLimit: 20, ...(replyCursor ? { replyCursor } : {}) });
    } catch (error) {
      // validation_failed is parse(), or a reply row after a successful select.
      // forbidden_or_not_found is a select that returned no row, or an access select
      // that returned no row. invalid_cursor is decodeCursor after those selects
      // succeed. None of them is a failed statement, so returning here can commit.
      if (error instanceof DomainError && (error.code === 'forbidden_or_not_found' || error.code === 'validation_failed')) {
        return { status: 'not_found' as const };
      }
      if (error instanceof DomainError && error.code === 'invalid_cursor') {
        return { status: 'invalid_cursor' as const, error, index };
      }
      throw error;
    }
    if (thread.project.slug !== project.slug) return { status: 'not_found' as const };
    const history = await getThreadHistoryInTx(tx, ctx, rootId);
    const tokenRows = await listTokensInTx(tx, ctx);
    // Agent roster is owner-only (D-039); members still reply without recipient agent hints.
    const agents = principal.role === 'owner'
      ? (await listAgentsInTx(tx, ctx)).map((agent) => ({ id: agent.id, name: agent.name }))
      : [];
    return { status: 'ok' as const, thread, history, tokenRows, agents, index };
  });
  if (loaded.status === 'not_found') notFound();
  if (loaded.status === 'invalid_cursor') {
    return (
      <ThreadTreeFrame projectId={project.id} projectName={project.name} slug={slug} items={loaded.index.items} totalCount={loaded.index.totalCount}>
      <div role="alert" className="space-y-2">
        <p>{domainMessage(loaded.error)}</p>
        <a className="underline" href={threadPath(slug, rootId)}>Start again from the first replies</a>
      </div>
      </ThreadTreeFrame>
    );
  }
  const { thread, history, tokenRows, agents } = loaded;
  const prefixes = new Map(tokenRows.map((token) => [token.id, token.prefix]));
  const root = thread.root;
  const snapshot = root.status === 'active' || root.status === 'archived' ? flagSnapshot(root.status, root.urgent, root.pinned, root.version) : null;
  const projectReadOnly = project.status === 'archived';
  return (
    <ThreadTreeFrame
      projectId={project.id}
      projectName={project.name}
      slug={slug}
      items={ensureOpenThread(loaded.index.items, root.status === 'active' ? {
        id: root.id,
        title: root.title ?? '',
        category: root.category ?? 'note',
        urgent: root.urgent === true,
        pinned: root.pinned === true,
        replyCount: thread.replyCount,
        lastActivityAt: root.lastActivityAt ?? root.createdAt,
      } : null)}
      totalCount={loaded.index.totalCount}
      currentRootId={root.id}
      currentCategory={root.category ?? 'note'}
      replyCursor={replyCursor}
      replies={thread.replies.map((reply) => ({ id: reply.id, authorName: reply.authorDisplayName, createdAt: reply.createdAt }))}
    >
    <div id="thread-content" className="space-y-4">
      <p><a className="underline" href={projectPath(slug)}>Back to the board</a></p>
      <article className="space-y-2 rounded-lg border border-stone-200 bg-white p-3">
        <h2 className="break-words text-2xl font-semibold">{root.title}</h2>
        <MessageHeader kind={root.authorKind} name={root.authorDisplayName} tokenId={root.authorTokenId} prefixes={prefixes} createdAt={root.createdAt}>
          <CategoryPill category={root.category ?? 'note'} />
          {root.urgent ? <FlagPill>Urgent</FlagPill> : null}
          {root.pinned ? <FlagPill>Pinned</FlagPill> : null}
          {root.status === 'archived' ? <FlagPill>Archived</FlagPill> : null}
        </MessageHeader>
        <Recipients recipients={root.recipients} />
        <div className="break-words"><Markdown>{root.body}</Markdown></div>
      </article>
      {snapshot && !projectReadOnly ? (
        <FlagControls slug={slug} rootId={root.id} snapshot={snapshot} keys={{ urgent: randomUUID(), pinned: randomUUID(), status: randomUUID() }} />
      ) : null}
      <section className="space-y-2" aria-labelledby="replies-heading">
        <h2 id="replies-heading" className="text-xl font-semibold">Replies ({thread.replyCount})</h2>
        {thread.replies.length === 0 ? <p>No replies yet.</p> : thread.replies.map((reply) => (
          <article id={`reply-${reply.id}`} key={reply.id} className="scroll-mt-24 space-y-2 rounded-lg border border-stone-200 bg-white p-3">
            <MessageHeader kind={reply.authorKind} name={reply.authorDisplayName} tokenId={reply.authorTokenId} prefixes={prefixes} createdAt={reply.createdAt} />
            <Recipients recipients={reply.recipients} />
            <div className="break-words"><Markdown>{reply.body}</Markdown></div>
          </article>
        ))}
        {thread.nextReplyCursor ? (
          <p><a className="underline" href={`${threadPath(slug, rootId)}?${new URLSearchParams({ replyCursor: thread.nextReplyCursor })}`}>More replies</a></p>
        ) : null}
      </section>
      {projectReadOnly ? null : (
        <ReplyComposer slug={slug} rootId={root.id} draftOwner={principal.userId} idempotencyKey={randomUUID()} agents={agents} disabled={root.status === 'archived'} />
      )}
      <section id="change-history" aria-labelledby="history-heading" className="space-y-3">
        <h2 id="history-heading" className="text-xl font-semibold">Change history</h2>
        <p className="text-sm text-stone-600">Version {root.version} · Updated <TimeStamp iso={root.updatedAt} /></p>
        {history.length === 0 ? <p>No flag or lifecycle changes yet.</p> : (
          <ol className="space-y-2">
            {history.map((row) => (
              <li key={row.id}>
                <TimeStamp iso={row.createdAt} />
                {' '}{row.actorKind === 'human' ? 'Human' : row.actorKind === 'agent' ? 'Agent' : 'System'}
                {' via '}{row.interfaceKind}
                {' '}{formatFlagState(row.before)} → {formatFlagState(row.after)}
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
    </ThreadTreeFrame>
  );
}
