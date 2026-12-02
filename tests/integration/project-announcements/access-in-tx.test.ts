import { afterAll, beforeAll, expect, test } from 'vitest';
import * as schema from '../../../src/db/schema';
import {
  getProjectAnnouncement, getProjectAnnouncementInTx, getProjectAnnouncementsInTx, setProjectAnnouncement,
} from '../../../src/domain/announcements';
import { newId, withOrgTx, type HumanPrincipal } from '../../../src/domain/kernel';
import { agentPrincipal, seedOrg } from '../helpers';
import { createProjectAnnouncementDatabase } from './fixture';

let fixture: Awaited<ReturnType<typeof createProjectAnnouncementDatabase>>;
let admin: typeof fixture.admin;
let runtime: typeof fixture.runtime;
const previousDatabase = process.env.DATABASE_URL;

beforeAll(async () => {
  fixture = await createProjectAnnouncementDatabase();
  ({ admin, runtime } = fixture);
  process.env.DATABASE_URL = runtime.pool.options.connectionString;
});
afterAll(async () => {
  await fixture?.cleanup();
  if (previousDatabase === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabase;
});

function owner(seed: { orgId: string; userId: string }): HumanPrincipal {
  return { kind: 'human', orgId: seed.orgId, userId: seed.userId, role: 'owner', siteAdmin: false, interface: 'web', requestId: newId() };
}

test('getProjectAnnouncementInTx refuses a project the token cannot read', async () => {
  const seed = await seedOrg(admin.db, 't31-guard');
  const hidden = newId();
  await admin.db.insert(schema.projects).values({
    id: hidden, orgId: seed.orgId, slug: 'hidden', name: 'Hidden', status: 'active',
    createdByKind: 'human', createdByUserId: seed.userId,
  });
  const human = owner(seed);
  await setProjectAnnouncement(human, {
    projectId: hidden, title: 'Hidden title', body: 'HIDDEN BODY', expectedVersion: 0,
  }, runtime.db);
  const principal = agentPrincipal(seed);
  // The unguarded reader filters the id out and returns nothing. The guard must throw.
  expect(await withOrgTx(principal, (tx, ctx) => getProjectAnnouncementsInTx(tx, ctx, [hidden]), runtime.db)).toEqual([]);
  await expect(withOrgTx(principal, (tx, ctx) => getProjectAnnouncementInTx(tx, ctx, hidden), runtime.db))
    .rejects.toMatchObject({ code: 'forbidden_or_not_found' });
  expect((await getProjectAnnouncement(human, hidden, runtime.db))?.title).toBe('Hidden title');
});
