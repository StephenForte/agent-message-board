import { expect, test } from '@playwright/test';
import { closeDb, postAs, seedOwner, seedProject, signIn } from '../board/helpers';

test.beforeEach(async ({ context }, info) => {
  await context.setExtraHTTPHeaders({ 'x-forwarded-for': `198.19.${info.workerIndex % 250}.${info.line % 250}` });
});

test.afterAll(closeDb);

test('density at desktop and narrow widths', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await seedOwner();
  const project = await seedProject(owner, 'Density pilot');
  const longTitle = 'W'.repeat(200);
  for (let i = 1; i <= 10; i++) {
    await postAs(owner.principal(), project.id, {
      title: i === 1 ? longTitle : `Field note ${i}`,
      body: 'One line of context.',
    });
  }
  await signIn(page, owner.email);
  const board = `/projects/${project.slug}`;
  const rows = page.locator('#thread-list > ul > li > a');
  const shortRow = rows.filter({ has: page.getByRole('heading', { name: 'Field note 10', exact: true }) });
  const shots = process.env.T38_SCREENSHOTS;
  await page.goto(board);
  await expect(rows).toHaveCount(10);
  await expect(shortRow).toBeVisible();
  await expect(page.locator('#urgent-threads')).toHaveCount(0);
  await expect(page.locator('#pinned-threads')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  const completeRows = await rows.evaluateAll((links) => links.filter((link) => {
    const box = link.getBoundingClientRect();
    const { clientHeight, clientWidth } = document.documentElement;
    return box.height > 0 && box.top >= 0 && box.bottom <= clientHeight && box.left >= 0 && box.right <= clientWidth;
  }).length);
  const rowHeight = (await shortRow.boundingBox())!.height;
  if (shots) await page.screenshot({ path: `${shots}/project-1440.png` });
  const threadPath = (await shortRow.getAttribute('href'))!;
  const titleLink = page.locator('#thread-list').getByRole('link', { name: 'Field note 10', exact: true });
  await expect.soft(titleLink, 'link whose accessible name is only the thread title').toHaveCount(1);
  await expect.soft(shortRow).toHaveAccessibleDescription(/^0 replies$/i);
  await page.goto(threadPath);
  const reply = page.locator('#thread-content').getByRole('heading', { name: 'Reply', exact: true });
  await expect(reply).toBeVisible();
  const root = page.locator('#thread-content > article');
  await expect(root.getByRole('list', { name: 'Recipients' })).toHaveCount(0);
  await expect(root.getByText(/Category:|Urgent: no|No recipients/)).toHaveCount(0);
  await expect(page.locator('#change-history')).toContainText('Version 1 · Updated');
  await page.evaluate(() => document.fonts.ready);
  const replyY = (await reply.boundingBox())!.y;
  if (shots) await page.screenshot({ path: `${shots}/thread-1440.png` });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(board);
  await expect(rows.getByRole('heading', { name: longTitle, exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (shots) {
    await page.screenshot({ path: `${shots}/project-375.png` });
    await page.goto(threadPath);
    await expect(reply).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${shots}/thread-375.png` });
  }
  console.log({ completeRows, rowHeight, replyY, overflow });
  expect.soft(completeRows, 'complete thread rows in the 1440×900 viewport').toBeGreaterThanOrEqual(6);
  expect.soft(rowHeight, 'height of a row with a one-line title').toBeLessThanOrEqual(96);
  expect.soft(replyY, 'top of the Reply heading in the 1440×900 viewport').toBeLessThanOrEqual(700);
  expect(overflow, 'horizontal page overflow at 375px').toBe(0);
});
