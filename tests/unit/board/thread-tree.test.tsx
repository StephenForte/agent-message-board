import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ThreadTree } from '../../../src/components/board/thread-tree';
import { buildThreadTree, ensureOpenThread, type ThreadIndexRow } from '../../../src/components/board/thread-tree-model';

function row(overrides: Partial<ThreadIndexRow> & Pick<ThreadIndexRow, 'id' | 'category'>): ThreadIndexRow {
  return {
    title: overrides.id,
    urgent: false,
    pinned: false,
    replyCount: 0,
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('groups follow category order, omit empty groups, and put pinned threads first', () => {
  const groups = buildThreadTree([
    row({ id: 'note-new', category: 'note', lastActivityAt: '2026-03-01T00:00:00.000Z' }),
    row({ id: 'note-old-pinned', category: 'note', pinned: true, lastActivityAt: '2026-01-01T00:00:00.000Z' }),
    row({ id: 'note-mid', category: 'note', lastActivityAt: '2026-02-01T00:00:00.000Z' }),
    row({ id: 'finding', category: 'finding', lastActivityAt: '2026-04-01T00:00:00.000Z' }),
    row({ id: 'blocker', category: 'blocker' }),
    row({ id: 'handoff', category: 'handoff' }),
    row({ id: 'decision-b', category: 'decision', lastActivityAt: '2026-02-02T00:00:00.000Z' }),
    row({ id: 'decision-a', category: 'decision', pinned: true, lastActivityAt: '2026-02-02T00:00:00.000Z' }),
    row({ id: 'unknown', category: 'other' }),
  ]);
  expect(groups.map((group) => group.category)).toEqual(['blocker', 'decision', 'handoff', 'finding', 'note']);
  expect(groups.find((group) => group.category === 'note')?.threads.map((thread) => thread.id)).toEqual([
    'note-old-pinned', 'note-new', 'note-mid',
  ]);
  expect(groups.find((group) => group.category === 'decision')?.threads.map((thread) => thread.id)).toEqual([
    'decision-a', 'decision-b',
  ]);
  expect(groups.some((group) => group.threads.some((thread) => thread.id === 'unknown'))).toBe(false);
});

test('a hostile title is rendered as text', () => {
  const title = '<img src=x onerror=alert(1)>';
  const html = renderToStaticMarkup(
    <ThreadTree
      projectId="project-1"
      projectName="Pilot"
      slug="pilot"
      items={[row({ id: 'evil', category: 'note', title, urgent: true, pinned: true, replyCount: 2 })]}
      totalCount={1}
    />,
  );
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('dangerouslySetInnerHTML');
  expect(html).toContain('Urgent');
  expect(html).toContain('Pinned');
  const withCursor = renderToStaticMarkup(
    <ThreadTree
      projectId="project-1"
      projectName="Pilot"
      slug="pilot"
      items={[row({ id: 'root-1', category: 'note', title: 'Counted' })]}
      totalCount={1}
      currentRootId="root-1"
      replyCursor="cursor token"
      replies={[{ id: 'reply-1', authorName: 'Ada', createdAt: '2026-01-02T00:00:00.000Z' }]}
    />,
  );
  expect(withCursor).toContain('replyCursor=cursor+token#reply-reply-1');
});

test('the open thread stays in the tree when the index window omitted it', () => {
  const older = row({ id: 'older', category: 'note', title: 'Older', lastActivityAt: '2020-01-01T00:00:00.000Z' });
  const recent = row({ id: 'recent', category: 'note' });
  expect(ensureOpenThread([recent], older).map((item) => item.id)).toEqual(['recent', 'older']);
  expect(ensureOpenThread([recent], recent)).toEqual([recent]);
  expect(ensureOpenThread([recent], null)).toEqual([recent]);
});
