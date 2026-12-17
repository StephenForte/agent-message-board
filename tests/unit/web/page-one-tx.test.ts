import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const pages = [
  'src/app/(app)/layout.tsx',
  'src/app/(app)/projects/[slug]/page.tsx',
  'src/app/(app)/projects/[slug]/threads/[rootId]/page.tsx',
] as const;

/** Wrappers that open their own transaction. The InTx name does not match. */
const wrappers = [
  'getOwnerProfile',
  'listProjects',
  'listAgents',
  'getProjectAnnouncement',
  'listThreads',
  'listThreadIndex',
  'getThread',
  'getThreadHistory',
  'listTokens',
];

function calls(source: string, name: string): number {
  return [...source.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))].length;
}

test.each(pages)('%s performs its page reads in one transaction', (path) => {
  const source = readFileSync(resolve(process.cwd(), path), 'utf8');
  expect(calls(source, 'withOrgTx'), path).toBe(1);
  for (const name of wrappers) expect(calls(source, name), `${path} ${name}`).toBe(0);
});

test('the board reads the announcement through the access-checked function', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/app/(app)/projects/[slug]/page.tsx'), 'utf8');
  expect(calls(source, 'getProjectAnnouncementInTx')).toBe(1);
  expect(source.includes('getProjectAnnouncementsInTx')).toBe(false);
});
