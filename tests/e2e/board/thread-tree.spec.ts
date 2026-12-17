import { hashPassword } from 'better-auth/crypto';
import { expect, test, type Page } from '@playwright/test';
import { createDatabase } from '../../../src/db/client';
import { account, user } from '../../../src/db/schema/auth';
import { newId, type HumanPrincipal } from '../../../src/domain/kernel';
import { consumeMemberInvite, createMemberInvite } from '../../../src/domain/members';
import { postReply } from '../../../src/domain/messages';
import { closeDb, password, postAs, seedOwner, seedProject, signIn } from './helpers';

test.beforeEach(async ({ context }, info) => {
  await context.setExtraHTTPHeaders({ 'x-forwarded-for': `198.51.${info.workerIndex % 250}.${(info.line + 40) % 250}` });
});

test.afterAll(async () => {
  await closeDb();
});

function tree(page: Page) {
  return page.getByRole('navigation', { name: 'Threads in this project' });
}

function watchConsole(page: Page) {
  const problems: string[] = [];
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error' || /hydration/i.test(text)) problems.push(text);
  });
  page.on('pageerror', (error) => problems.push(error.message));
  return problems;
}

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

test('thread tree on the board and the thread page', async ({ page, browser }) => {
  const problems = watchConsole(page);
  const owner = await seedOwner();
  const project = await seedProject(owner, 'Tree pilot');
  const note = await postAs(owner.principal(), project.id, { title: 'Note thread', body: 'A note.', category: 'note' });
  await postAs(owner.principal(), project.id, { title: 'Decision thread', body: 'A decision.', category: 'decision', pinned: true });
  await postAs(owner.principal(), project.id, { title: 'Blocker thread', body: 'Blocked.', category: 'blocker', urgent: true });
  const reply = await postReply({ ...owner.principal(), requestId: newId() }, {
    rootId: note.id, body: 'Noted back.', recipients: [], idempotencyKey: newId(),
  });

  await signIn(page, owner.email);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/projects/${project.slug}`);
  await expect(page.locator('#board-content')).toBeVisible();
  const nav = tree(page);
  await expect(nav.getByRole('link', { name: 'Tree pilot', exact: true })).toBeVisible();
  const categories = nav.getByRole('button', { name: /\(\d+\)$/ });
  await expect(categories.nth(0)).toContainText('Blocker');
  await expect(categories.nth(1)).toContainText('Decision');
  await expect(categories.nth(2)).toContainText('Note');
  await expect(nav.getByRole('link', { name: 'Blocker thread', exact: true })).toBeVisible();
  await expect(nav.getByText('Urgent')).toBeVisible();
  await expect(nav.getByText('Pinned')).toBeVisible();

  await nav.getByRole('button', { name: 'Collapse all', exact: true }).click();
  await expect(nav.getByRole('link', { name: 'Note thread', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Decision thread', exact: true })).toHaveCount(0);
  const shots = process.env.T19_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/tree-collapsed.png` });
  await nav.getByRole('button', { name: 'Expand all', exact: true }).click();
  await expect(nav.getByRole('link', { name: 'Note thread', exact: true })).toBeVisible();

  await page.getByRole('textbox', { name: 'Find a thread' }).fill('decision');
  await expect(nav.getByRole('link', { name: 'Decision thread', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Note thread', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('button', { name: /Blocker/ })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Find a thread' }).fill('zzzz-no-thread');
  await expect(nav.getByText('No threads match.')).toBeVisible();
  await page.getByRole('textbox', { name: 'Find a thread' }).fill('');

  await nav.getByRole('button', { name: /Decision/ }).click();
  await expect(nav.getByRole('link', { name: 'Decision thread', exact: true })).toHaveCount(0);
  await nav.getByRole('link', { name: 'Note thread', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/threads/${note.id}`));
  await expect(tree(page).getByRole('link', { name: 'Note thread', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(tree(page).getByRole('button', { name: /Decision/ })).toHaveAttribute('aria-expanded', 'false');
  await expect(tree(page).getByRole('link', { name: 'Blocker thread', exact: true })).toBeVisible();

  const replyLink = tree(page).getByRole('link', { name: new RegExp(`E2E owner`) });
  await replyLink.click();
  await expect(page).toHaveURL(new RegExp(`#reply-${reply.id}`));
  await expect(page.locator(`#reply-${reply.id}`)).toBeInViewport();

  await page.goto(`/projects/${project.slug}/briefing`);
  await expect(tree(page)).toHaveCount(0);
  await page.goto(`/projects/${project.slug}/settings`);
  await expect(tree(page)).toHaveCount(0);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/projects/${project.slug}`);
  const browse = page.getByText('Browse threads', { exact: true });
  await expect(browse).toBeVisible();
  await expect(page.locator('details.thread-tree')).not.toHaveAttribute('open');
  await expect(tree(page).getByRole('link', { name: 'Note thread', exact: true })).toBeHidden();
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    body: document.body.scrollWidth - document.body.clientWidth,
  }));
  expect(overflow.document).toBeLessThanOrEqual(0);
  expect(overflow.body).toBeLessThanOrEqual(0);

  const member = await seedMember(owner);
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { 'x-forwarded-for': '198.51.100.88' },
  });
  const memberProblems = watchConsole(await context.newPage());
  const memberPage = context.pages()[0]!;
  await memberPage.setViewportSize({ width: 1280, height: 900 });
  await signIn(memberPage, member.email);
  await memberPage.goto(`/projects/${project.slug}`);
  await expect(tree(memberPage).getByRole('link', { name: 'Note thread', exact: true })).toBeVisible();
  await memberPage.goto(`/projects/${project.slug}/threads/${note.id}`);
  await expect(tree(memberPage).getByRole('link', { name: 'Note thread', exact: true })).toHaveAttribute('aria-current', 'page');
  expect(problems).toEqual([]);
  expect(memberProblems).toEqual([]);
  await context.close();
});
