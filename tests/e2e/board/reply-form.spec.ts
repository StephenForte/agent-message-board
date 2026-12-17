import { hashPassword } from 'better-auth/crypto';
import { expect, test, type Page } from '@playwright/test';
import { createDatabase } from '../../../src/db/client';
import { account, user } from '../../../src/db/schema/auth';
import { newId, type HumanPrincipal } from '../../../src/domain/kernel';
import { consumeMemberInvite, createMemberInvite } from '../../../src/domain/members';
import { archiveThread, closeDb, password, postAs, restoreThread, seedAgent, seedOwner, seedProject, signIn } from './helpers';

test.beforeEach(async ({ context }, info) => {
  await context.setExtraHTTPHeaders({ 'x-forwarded-for': `198.51.${info.workerIndex % 250}.${info.line % 250}` });
});
test.afterAll(async () => {
  await closeDb();
});

async function seedMember(owner: { principal: () => HumanPrincipal }) {
  const runtime = createDatabase(process.env.AMB_E2E_DATABASE_URL!);
  const id = newId();
  const email = `${id}@example.com`;
  try {
    await runtime.db.insert(user).values({ id, email, name: 'E2E member', emailVerified: true });
    await runtime.db.insert(account).values({
      id: newId(), userId: id, accountId: id, providerId: 'credential', password: await hashPassword(password),
    });
  } finally {
    await runtime.pool.end();
  }
  const invite = await createMemberInvite(owner.principal(), { email, canCreateProjects: false });
  await consumeMemberInvite({
    kind: 'human', userId: id, orgId: null, role: null, siteAdmin: false, interface: 'web', requestId: newId(),
  }, invite.token);
  return { email };
}

async function openThread(page: Page, options?: { agent?: string }) {
  const owner = await seedOwner();
  const project = await seedProject(owner);
  if (options?.agent) await seedAgent(owner, options.agent);
  const root = await postAs(owner.principal(), project.id, { title: 'Open thread', body: 'Root stays put.' });
  await signIn(page, owner.email);
  await page.goto(`/projects/${project.slug}/threads/${root.id}`);
  await expect(page.locator('#reply-form')).toBeVisible();
  return { owner, project, root };
}

function replyArticles(page: Page) {
  return page.locator('#thread-content').getByRole('region', { name: /^Replies/ }).getByRole('article');
}

function replyForm(page: Page) {
  return page.locator('#reply-form');
}

test('posts two different replies from one loaded thread page', async ({ page }) => {
  await openThread(page);
  const form = replyForm(page);
  await form.getByLabel('Body').fill('First reply.');
  await form.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('#reply-preview')).toContainText('First reply.');
  await form.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(replyArticles(page).nth(0)).toContainText('First reply.');
  await expect(form.getByLabel('Body')).toHaveValue('');
  await expect(page.locator('#reply-preview')).toHaveCount(0);
  await expect(form.getByRole('button', { name: 'Preview', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(form.getByRole('alert')).toHaveCount(0);

  await form.getByLabel('Body').fill('Second reply.');
  await form.getByRole('button', { name: 'Reply', exact: true }).click();
  const articles = replyArticles(page);
  await expect(articles).toHaveCount(2);
  await expect(articles.nth(0)).toContainText('First reply.');
  await expect(articles.nth(1)).toContainText('Second reply.');
  await expect(form.getByLabel('Body')).toHaveValue('');
  await expect(form.getByRole('alert')).toHaveCount(0);
});

test('a second reply does not keep the first reply recipients', async ({ page }) => {
  await openThread(page, { agent: 'reviewer' });
  const form = replyForm(page);
  await form.getByLabel('Body').fill('Addressed reply.');
  await form.getByRole('checkbox', { name: 'reviewer', exact: true }).check();
  await form.getByRole('button', { name: 'Reply', exact: true }).click();
  const articles = replyArticles(page);
  await expect(articles.filter({ hasText: 'Addressed reply.' }).getByRole('list', { name: 'Recipients' })).toContainText('reviewer');
  await expect(form.getByLabel('Body')).toHaveValue('');
  await expect(form.getByRole('checkbox', { name: 'reviewer', exact: true })).not.toBeChecked();

  await form.getByLabel('Body').fill('Plain reply.');
  await form.getByRole('button', { name: 'Reply', exact: true }).click();
  const plain = articles.filter({ hasText: 'Plain reply.' });
  await expect(plain).toHaveCount(1);
  await expect(plain.getByRole('list', { name: 'Recipients' })).toHaveCount(0);
});

test('a failed reply keeps the draft and one retry saves it once', async ({ page }) => {
  const { owner, root } = await openThread(page, { agent: 'reviewer' });
  const form = replyForm(page);
  const draft = `Kept ${newId()}`;
  await form.getByLabel('Body').fill(draft);
  await form.getByRole('checkbox', { name: 'reviewer', exact: true }).check();
  const key = await form.locator('input[name="idempotencyKey"]').inputValue();
  const archived = await archiveThread(owner, root.id);
  await form.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('Restore it first before replying.');
  await expect(form.getByLabel('Body')).toHaveValue(draft);
  await expect(form.getByRole('checkbox', { name: 'reviewer', exact: true })).toBeChecked();
  await expect(form.locator('input[name="idempotencyKey"]')).toHaveValue(key);
  await expect(replyArticles(page)).toHaveCount(0);

  if (archived.version === null) throw new Error('archived thread has no version');
  await restoreThread(owner, root.id, archived.version);
  await form.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(replyArticles(page).filter({ hasText: draft })).toHaveCount(1);
  await expect(form.getByLabel('Body')).toHaveValue('');
  await expect(form.getByRole('alert')).toHaveCount(0);
  await expect(form.locator('input[name="idempotencyKey"]')).not.toHaveValue(key);
});

test('pressing Reply twice quickly saves one reply', async ({ page }) => {
  await openThread(page);
  const form = replyForm(page);
  const body = `Twice ${newId()}`;
  await form.getByLabel('Body').fill(body);
  const releases: Array<() => void> = [];
  let seen = 0;
  let done = 0;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const payload = request.postData() ?? '';
    const replyPost = request.method() === 'POST' && Boolean(request.headers()['next-action']) && payload.includes(body);
    if (replyPost) {
      seen += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
    }
    await route.continue();
    if (replyPost) done += 1;
  });
  await form.evaluate((element: HTMLFormElement) => {
    element.requestSubmit();
    element.requestSubmit();
  });
  await expect.poll(() => seen).toBe(1);
  const first = releases[0];
  if (!first) throw new Error('the first reply request was not held');
  first();
  await expect.poll(() => seen).toBe(2);
  const second = releases[1];
  if (!second) throw new Error('the second reply request was not held');
  second();
  await expect.poll(() => done).toBe(2);
  await page.reload();
  await expect(page.locator('#thread-content').getByRole('region', { name: /^Replies/ }).getByRole('article').filter({ hasText: body })).toHaveCount(1);
});

test('closing preview while a reply is saving still clears that reply', async ({ page }) => {
  await openThread(page);
  const form = replyForm(page);
  const body = `Once ${newId()}`;
  await form.getByLabel('Body').fill(body);
  await form.getByRole('button', { name: 'Preview', exact: true }).click();
  let release: (() => void) | undefined;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const payload = request.postData() ?? '';
    const replyPost = request.method() === 'POST' && Boolean(request.headers()['next-action']) && payload.includes(body);
    if (replyPost) await new Promise<void>((resolve) => { release = resolve; });
    await route.continue();
  });
  await form.getByRole('button', { name: 'Reply', exact: true }).click({ noWaitAfter: true });
  await expect.poll(() => release !== undefined).toBe(true);
  await form.getByRole('button', { name: 'Preview', exact: true }).click();
  release?.();
  await expect(replyArticles(page).filter({ hasText: body })).toHaveCount(1);
  await expect(form.getByLabel('Body')).toHaveValue('');
  await expect(page.locator('#reply-preview')).toHaveCount(0);
});

test('a reply draft survives Mark urgent', async ({ page }) => {
  await openThread(page, { agent: 'reviewer' });
  const form = replyForm(page);
  await form.getByLabel('Body').fill('Still typing');
  await form.getByRole('checkbox', { name: 'reviewer', exact: true }).check();
  const key = await form.locator('input[name="idempotencyKey"]').inputValue();
  await page.getByRole('button', { name: 'Mark urgent', exact: true }).click();
  await expect(page.locator('#thread-content > article > header').getByText('Urgent', { exact: true })).toBeVisible();
  await expect(form.getByLabel('Body')).toHaveValue('Still typing');
  await expect(form.getByRole('checkbox', { name: 'reviewer', exact: true })).toBeChecked();
  await expect(form.locator('input[name="idempotencyKey"]')).toHaveValue(key);
});

test('a reply draft stays with its author when another member signs in', async ({ page }) => {
  const { owner, project, root } = await openThread(page, { agent: 'reviewer' });
  const member = await seedMember(owner);
  const form = replyForm(page);
  const body = form.getByLabel('Body');
  const key = form.locator('input[name="idempotencyKey"]');
  const recipient = form.getByRole('checkbox', { name: 'reviewer', exact: true });
  await body.fill('Unsent reply draft.');
  await recipient.check();
  await expect(recipient).toBeChecked();
  const ownerKey = await key.inputValue();

  await page.evaluate(() => { Object.assign(window, { replyDraftTestMarker: true }); });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL('/sign-in');
  await page.getByLabel('Email', { exact: true }).fill(member.email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('banner').getByText('E2E member', { exact: true })).toBeVisible();

  // A document navigation would discard the in-memory draft before this check.
  const threadUrl = `/projects/${project.slug}/threads/${root.id}`;
  await page.evaluate((url) => {
    (window as unknown as { next: { router: { push: (url: string) => void } } }).next.router.push(url);
  }, threadUrl);
  await expect(page).toHaveURL(threadUrl);
  await expect(form).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, 'replyDraftTestMarker'))).toBe(true);
  await expect(body).toHaveValue('');
  await expect(form.locator('input[name="recipient"]:checked')).toHaveCount(0);
  await expect(key).toHaveValue(/.+/);
  await expect(key).not.toHaveValue(ownerKey);
});
