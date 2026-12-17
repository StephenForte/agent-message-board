import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { closeDb } from '../../../src/db/client';
import * as kernel from '../../../src/domain/kernel';
import { listThreadIndex, listThreadIndexInTx, postReply, postRoot, updateRootFlags } from '../../../src/domain/messages';
import { runtimeUrl } from '../helpers';
import { admin, hiddenProject, runtime, schema, seed } from './fixtures';

beforeAll(() => { process.env.DATABASE_URL = runtimeUrl(); });
afterAll(async () => { await closeDb(); await admin.pool.end(); await runtime.pool.end(); });

const rootData = (projectId: string, extra = {}) => ({
  projectId, title: 'Root', body: 'index body should stay out of the tree', idempotencyKey: kernel.newId(), ...extra,
});

test('access matches listThreads for one project', async () => {
  const s = await seed();
  const other = await seed();
  const hidden = await hiddenProject(s);
  const visible = await postRoot(s.human, rootData(s.projectId, { title: 'Visible' }));
  await postRoot(s.human, rootData(hidden, { title: 'Hidden title' }));
  await expect(listThreadIndex(other.human, { projectId: s.projectId })).rejects.toMatchObject({ code: 'forbidden_or_not_found' });
  await expect(listThreadIndex(s.agent, { projectId: hidden })).rejects.toMatchObject({ code: 'forbidden_or_not_found' });
  await expect(listThreadIndex(s.agent, { projectId: s.projectId, limit: 0 })).rejects.toMatchObject({ code: 'validation_failed' });
  const granted = await listThreadIndex(s.agent, { projectId: s.projectId });
  expect(granted.items.map((item) => item.id)).toEqual([visible.id]);
  expect(JSON.stringify(granted)).not.toContain('Hidden title');
});

test('archived roots are absent, reply counts are exact, and rows have no body', async () => {
  const s = await seed();
  const active = await postRoot(s.human, rootData(s.projectId, { title: 'Counted', category: 'decision' }));
  const archived = await postRoot(s.human, rootData(s.projectId, { title: 'Shelved' }));
  await postReply(s.agent, { rootId: active.id, body: 'one', idempotencyKey: kernel.newId() });
  await postReply(s.agent, { rootId: active.id, body: 'two', idempotencyKey: kernel.newId() });
  await updateRootFlags(s.human, { rootId: archived.id, expectedVersion: 1, status: 'archived', idempotencyKey: kernel.newId() });
  const page = await listThreadIndex(s.human, { projectId: s.projectId });
  expect(page.totalCount).toBe(1);
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ id: active.id, title: 'Counted', category: 'decision', replyCount: 2, urgent: false, pinned: false });
  expect(Object.keys(page.items[0]!).sort()).toEqual(['category', 'id', 'lastActivityAt', 'pinned', 'replyCount', 'title', 'urgent']);
  expect(page.items[0]).not.toHaveProperty('body');
  expect(page.items[0]).not.toHaveProperty('excerpt');
  await admin.db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, s.projectId));
  expect((await listThreadIndex(s.human, { projectId: s.projectId })).items.map((item) => item.id)).toEqual([active.id]);
});

test('301 active roots return 300 and the same statement count at 3 and at 30', async () => {
  const s = await seed();
  const tieLow = '01900000-0000-7000-8000-000000000001';
  const tieHigh = '01900000-0000-7000-8000-000000000002';
  const ids = Array.from({ length: 299 }, () => kernel.newId());
  const newest = '2026-06-01T00:00:00.000Z';
  const rows = [
    ...ids.map((id, index) => message(s, id, new Date(Date.UTC(2026, 0, 1, 0, 0, index)))),
    message(s, tieLow, new Date(newest)),
    message(s, tieHigh, new Date(newest)),
    message(s, kernel.newId(), new Date('2026-07-01T00:00:00.000Z'), { status: 'archived' }),
  ];
  const replyRoot = ids[1]!;
  await kernel.withOrgTx(s.human, async (tx) => {
    await tx.insert(schema.messages).values(rows);
    await tx.insert(schema.messages).values(message(s, kernel.newId(), null, { rootId: replyRoot, body: 'reply body stays out' }));
  }, runtime.db);
  const page = await listThreadIndex(s.human, { projectId: s.projectId });
  expect(page.totalCount).toBe(301);
  expect(page.items).toHaveLength(300);
  expect(page.items[0]?.id).toBe(tieHigh);
  expect(page.items[1]?.id).toBe(tieLow);
  expect(page.items.map((item) => item.id)).not.toContain(ids[0]);
  expect(page.items.find((item) => item.id === replyRoot)?.replyCount).toBe(1);
  expect(page.items.every((item) => !('body' in item) && !('excerpt' in item))).toBe(true);
  expect(JSON.stringify(page)).not.toContain('reply body stays out');
});

test('the index uses 4 statements for 3 threads and for 30', async () => {
  const s = await seed();
  const statements: string[] = [];
  const counted = drizzle(runtime.pool, { schema, logger: { logQuery(query) { statements.push(query); } } });
  async function countAfter(extra: number) {
    const batch = Array.from({ length: extra }, () => message(s, kernel.newId(), new Date()));
    let count = 0;
    await kernel.withOrgTx(s.human, async (tx, ctx) => {
      await tx.insert(schema.messages).values(batch);
      statements.length = 0;
      await listThreadIndexInTx(tx, ctx, { projectId: s.projectId });
      count = statements.length;
    }, counted);
    return count;
  }
  const three = await countAfter(3);
  const thirty = await countAfter(27);
  expect(three).toBe(4);
  expect(thirty).toBe(4);
});

function message(s: Awaited<ReturnType<typeof seed>>, id: string, activity: Date | null, extra: {
  status?: string; rootId?: string; body?: string;
} = {}) {
  const reply = extra.rootId !== undefined;
  return {
    id,
    orgId: s.orgId,
    projectId: s.projectId,
    rootId: extra.rootId ?? null,
    title: reply ? null : `Thread ${id}`,
    body: extra.body ?? 'stored body',
    category: reply ? null : 'note',
    status: reply ? null : extra.status ?? 'active',
    urgent: reply ? null : false,
    pinned: reply ? null : false,
    version: reply ? null : 1,
    lastActivityAt: reply ? null : activity,
    authorKind: 'human',
    authorUserId: s.userId,
    authorDisplayName: 'Real Owner',
  };
}
