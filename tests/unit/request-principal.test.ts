import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import ProjectLayout from '../../src/app/(app)/projects/[slug]/layout';
import ProjectSettingsPage from '../../src/app/(app)/projects/[slug]/settings/page';
import { connectionOwner } from '../../src/app/(app)/connect/guard';
import { requireOwner } from '../../src/app/(app)/tokens/guard';
import { loadHumanProject, requestProjectBySlug } from '../../src/app/(app)/projects/[slug]/load-project';
import { getProjectBySlug } from '../../src/domain/projects';
import { requireAdmin, requireHuman } from '../../src/auth/web';
import { getHumanPrincipal } from '../../src/auth/principal';
import { humanLanding } from '../../src/domain/organizations';

// Vitest normally imports the client build, where cache() is a no-op. Use
// Next's paired server React and Flight renderer to exercise real render lifetimes.
vi.mock('react', async (original) => {
  vi.stubGlobal('AsyncLocalStorage', AsyncLocalStorage);
  const serverReact = createRequire(import.meta.url)('next/dist/server/route-modules/app-page/vendored/rsc/react');
  return { ...await original<typeof import('react')>(), cache: serverReact.cache };
});
const identities = new AsyncLocalStorage<string>();
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-test-user': identities.getStore()! }) }));
vi.mock('../../src/auth/principal', () => ({ getHumanPrincipal: vi.fn(async (headers: Headers) => ({
  kind: 'human', role: 'owner', orgId: 'test-org', userId: headers.get('x-test-user'),
})) }));
vi.mock('../../src/domain/organizations', () => ({ humanLanding: vi.fn(async () => '/'), listOrganizationsForAdmin: vi.fn() }));
vi.mock('../../src/domain/kernel', async (original) => ({
  ...await original<typeof import('../../src/domain/kernel')>(), withOrgTx: async () => 'owner',
}));
vi.mock('../../src/domain/projects', () => ({ getProjectBySlug: vi.fn(async () => ({ slug: 'board' })) }));

async function render(user: string, work: () => Promise<void>) {
  const renderer = createRequire(import.meta.url)('next/dist/server/route-modules/app-page/vendored/rsc/react-server-dom-webpack-server');
  let failure: unknown;
  async function Page() { await work(); return null; }
  await identities.run(user, async () => {
    const stream = renderer.renderToReadableStream(createElement(Page), {}, {
      onError(error: unknown) { failure = error; },
    });
    await new Response(stream).text();
  });
  if (failure) throw failure;
}

beforeEach(() => vi.clearAllMocks());

test('project settings and its layout resolve the human, landing and project once per render', async () => {
  await render('alice', async () => {
    const params = Promise.resolve({ slug: 'board' });
    await Promise.all([ProjectLayout({ children: null, params }), ProjectSettingsPage({ params })]);
  });
  expect(getHumanPrincipal).toHaveBeenCalledTimes(1);
  expect(humanLanding).toHaveBeenCalledTimes(1);
  expect(getProjectBySlug).toHaveBeenCalledTimes(1);
});

test('project and owner guards share the landing and one lookup per slug', async () => {
  await render('alice', async () => {
    const [owner, , loaded] = await Promise.all([connectionOwner(), requireOwner(), loadHumanProject('board')]);
    await Promise.all([requestProjectBySlug(owner, 'board'), loadHumanProject('board'), loadHumanProject('other')]);
    expect(loaded.principal).toBe(owner);
  });
  expect(getHumanPrincipal).toHaveBeenCalledTimes(1);
  expect(humanLanding).toHaveBeenCalledTimes(1);
  expect(getProjectBySlug).toHaveBeenCalledTimes(2);
});

test('interleaved renders retain their own human across admin and human guards', async () => {
  const bothStarted = Promise.withResolvers<void>();
  let started = 0;
  await Promise.all(['alice', 'bob'].map(user => render(user, async () => {
    const first = await requireHuman();
    if (++started === 2) bothStarted.resolve();
    await bothStarted.promise;
    const second = await requireAdmin();
    expect([first.userId, second.userId]).toEqual([user, user]);
  })));
  expect(getHumanPrincipal).toHaveBeenCalledTimes(2);
});
