import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { closeDb } from '../../../src/db/client';
import { siteAdmins, user } from '../../../src/db/schema';
import { newId, type AgentPrincipal, type HumanPrincipal } from '../../../src/domain/kernel';
import { getSiteAdminProfile } from '../../../src/domain/organizations';
import { adminUrl, openDatabase, runtimeUrl } from '../helpers';

const profiles = {
  admin: { id: newId(), name: 'Site administrator', emailVerified: true },
  otherAdmin: { id: newId(), name: 'Another administrator', emailVerified: true },
  nonAdmin: { id: newId(), name: 'Ordinary person', emailVerified: true },
  unverifiedAdmin: { id: newId(), name: 'Unverified administrator', emailVerified: false },
};

function human(userId: string): HumanPrincipal {
  return { kind: 'human', userId, orgId: null, role: null, siteAdmin: true, interface: 'web', requestId: newId() };
}

const agent: AgentPrincipal & { userId: string } = {
  kind: 'agent', orgId: newId(), tokenId: newId(), agentId: null, sessionId: null, scope: 'org',
  projectIds: 'all', canCreateProjects: false, interface: 'mcp', requestId: newId(),
  userId: profiles.admin.id,
};

beforeAll(async () => {
  const { db, pool } = openDatabase(adminUrl());
  try {
    await db.insert(user).values(Object.values(profiles).map((person) => ({
      ...person, email: `${person.id}@example.com`,
    })));
    await db.insert(siteAdmins).values([
      { userId: profiles.admin.id }, { userId: profiles.otherAdmin.id }, { userId: profiles.unverifiedAdmin.id },
    ]);
  } finally {
    await pool.end();
  }
  vi.stubEnv('DATABASE_URL', runtimeUrl());
});

afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
});

describe('getSiteAdminProfile', () => {
  test('returns the signed-in site admin’s name without an organization', async () => {
    await expect(getSiteAdminProfile(human(profiles.admin.id))).resolves.toEqual({ name: profiles.admin.name });
  });

  test.each([
    ['null principal', null],
    ['agent principal', agent],
    ['verified non-admin human with a stale admin hint', human(profiles.nonAdmin.id)],
    ['unverified site admin', human(profiles.unverifiedAdmin.id)],
  ] as const)('rejects a %s', async (_label, principal) => {
    await expect(getSiteAdminProfile(principal)).rejects.toMatchObject({ code: 'forbidden_or_not_found' });
  });

  test('ignores alternate IDs on the principal and in extra arguments', async () => {
    const principal = { ...human(profiles.admin.id), targetUserId: profiles.otherAdmin.id };
    await expect(getSiteAdminProfile(principal)).resolves.toEqual({ name: profiles.admin.name });
    // @ts-expect-error The profile API intentionally accepts no target ID.
    await expect(getSiteAdminProfile(principal, profiles.otherAdmin.id)).resolves.toEqual({ name: profiles.admin.name });
  });
});
