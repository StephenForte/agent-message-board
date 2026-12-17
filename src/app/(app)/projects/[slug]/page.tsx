import { randomUUID } from 'node:crypto';
import { Suspense } from 'react';
import { Markdown } from '../../../../components/markdown/Markdown';
import { getProjectAnnouncementInTx } from '../../../../domain/announcements';
import { listAgentsInTx } from '../../../../domain/credentials';
import { DomainError, withOrgTx } from '../../../../domain/kernel';
import { listThreadIndexInTx, listThreadsInTx } from '../../../../domain/messages';
import {
  boardSearchParams, filtersAreDefault, parseBoardQuery, projectPath, toListInput, type BoardFilters,
} from './composer-model';
import { domainMessage } from './domain-message';
import { Filters } from './filters';
import { loadHumanProject } from './load-project';
import { RootComposer } from './composer';
import { BoardTabs } from './tabs';
import { ThreadSection } from './thread-section';
import { ThreadTreeFrame } from './thread-tree-frame';

export default function BoardPage(props: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <Suspense fallback={<p role="status">Loading the board…</p>}>
      <BoardContents {...props} />
    </Suspense>
  );
}

async function BoardContents({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const filters = parseBoardQuery(await searchParams);
  const { principal, project } = await loadHumanProject(slug);
  const showUrgent = filters.urgent === undefined;
  const showPinned = filters.pinned === undefined;
  const sectionInput = { cursor: null as string | null };
  // One transaction for every read after the project load (D-045). Statements stay
  // sequential: a transaction client cannot run them concurrently.
  const loaded = await withOrgTx(principal, async (tx, ctx) => {
    const index = await listThreadIndexInTx(tx, ctx, { projectId: project.id });
    // Agent roster is owner-only (D-039); members still post with empty recipient hints.
    const agents = principal.role === 'owner'
      ? (await listAgentsInTx(tx, ctx)).map((agent) => ({ id: agent.id, name: agent.name }))
      : [];
    const announcement = await getProjectAnnouncementInTx(tx, ctx, project.id);
    const urgent = showUrgent
      ? await listThreadsInTx(tx, ctx, toListInput(project.id, filters, principal.userId, { ...sectionInput, urgent: true }))
      : null;
    const pinned = showPinned
      ? await listThreadsInTx(tx, ctx, toListInput(project.id, filters, principal.userId, { ...sectionInput, pinned: true }))
      : null;
    let threads: Awaited<ReturnType<typeof listThreadsInTx>> | null = null;
    let listError: string | null = null;
    try {
      threads = await listThreadsInTx(tx, ctx, toListInput(project.id, filters, principal.userId));
    } catch (error) {
      // parse() throws validation_failed before SQL. decodeCursor throws invalid_cursor
      // after the access selects succeed and before the list query. Neither aborts the
      // transaction, so the sections above still commit.
      if (error instanceof DomainError && (error.code === 'invalid_cursor' || error.code === 'validation_failed')) listError = domainMessage(error);
      else throw error;
    }
    return { agents, announcement, urgent, pinned, threads, listError, index };
  });
  const { agents, announcement, urgent, pinned, threads, listError, index } = loaded;
  const cleared: BoardFilters = { ...filters, cursor: undefined };
  return (
    <ThreadTreeFrame projectId={project.id} projectName={project.name} slug={slug} items={index.items} totalCount={index.totalCount}>
    <div id="board-content" className="space-y-4">
      {announcement ? <section aria-label="Project announcement" className="space-y-2 rounded-lg border border-stone-200 bg-white p-4">
        <h2 className="text-xl font-semibold">Project announcement</h2>
        <h3 className="font-medium">{announcement.title}</h3>
        <Markdown>{announcement.body}</Markdown>
        <p className="text-sm text-stone-500">Version {announcement.version} · Human, {announcement.authorDisplayName} · <time dateTime={announcement.updatedAt.toISOString()}>{announcement.updatedAt.toLocaleString('en-US', { timeZone: 'UTC' })} UTC</time></p>
      </section> : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <a className="text-sm underline" href={`${projectPath(slug)}/briefing`}>View agent briefing</a>
        <BoardTabs slug={slug} filters={filters} />
        <details className="min-w-0 rounded-lg border border-stone-200 bg-white open:w-full" {...(filtersAreDefault(filters) ? {} : { open: true })}>
          <summary className="cursor-pointer px-3 py-1.5 text-sm font-medium">Filters</summary>
          <div className="px-4 pb-4">
            <Filters slug={slug} filters={filters} agents={agents} />
          </div>
        </details>
        {project.status === 'active' ? (
          <RootComposer slug={slug} idempotencyKey={randomUUID()} agents={agents} />
        ) : null}
      </div>
      {urgent?.items.length ? (
        <ThreadSection id="urgent-threads" title="Urgent" threads={urgent} slug={slug} filters={filters}
          more={{ label: 'More urgent threads', filters: { ...cleared, urgent: true } }} />
      ) : null}
      {pinned?.items.length ? (
        <ThreadSection id="pinned-threads" title="Pinned" threads={pinned} slug={slug} filters={filters}
          more={{ label: 'More pinned threads', filters: { ...cleared, pinned: true } }} />
      ) : null}
      {listError ? (
        <div role="alert" className="space-y-2 rounded border p-3">
          <p>{listError}</p>
          <a className="underline" href={`${projectPath(slug)}${boardSearchParams(cleared)}`}>Start again from the first page</a>
        </div>
      ) : threads ? (
        <ThreadSection id="thread-list" title="Threads" slug={slug} filters={filters} threads={threads}
          empty={filtersAreDefault(filters) ? 'No threads yet. Post the first note.' : 'No threads match these filters.'} />
      ) : null}
    </div>
    </ThreadTreeFrame>
  );
}
