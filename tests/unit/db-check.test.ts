import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const success = 'db:check: no schema drift';
// A private TMPDIR: other db:check runs on this machine share the system temp folder.
const checkTmp = mkdtempSync(join(tmpdir(), 'amb-t34-tmp-'));
afterAll(() => rmSync(checkTmp, { recursive: true, force: true }));

// Inodes are part of the fingerprint because main's check deletes drizzle/ and
// copies it back. The bytes match again, but the inodes do not.
function fingerprint(root: string): string {
  const lines: string[] = [];
  const walk = (rel: string) => {
    const absolute = join(root, rel);
    const info = statSync(absolute);
    if (info.isDirectory()) {
      lines.push(`d ${rel} ${info.ino}`);
      for (const name of readdirSync(absolute).sort()) walk(rel ? join(rel, name) : name);
      return;
    }
    const hash = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    lines.push(`f ${rel} ${info.ino} ${hash}`);
  };
  walk('');
  return lines.join('\n');
}

function checkDirs(): string[] {
  return readdirSync(checkTmp).filter((name) => name.startsWith('amb-db-check-')).sort();
}

function runCheck(schema?: string) {
  const env = { ...process.env };
  env.TMPDIR = checkTmp;
  if (schema === undefined) delete env.AMB_DB_CHECK_SCHEMA;
  else env.AMB_DB_CHECK_SCHEMA = schema;
  return spawnSync(join(repoRoot, 'node_modules/.bin/tsx'), ['scripts/db-check.ts'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
  });
}

function withSchema(source: string, assert: (schema: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'amb-t34-schema-'));
  try {
    symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'));
    const schema = join(dir, 'schema.ts');
    writeFileSync(schema, source);
    assert(schema);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('db:check', () => {
  test('reports no drift and leaves the repo drizzle/ tree identical', () => {
    const before = fingerprint(join(repoRoot, 'drizzle'));
    const temps = checkDirs();
    const result = runCheck();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toBe(`${success}\n`);
    expect(result.stderr).toBe('');
    expect(fingerprint(join(repoRoot, 'drizzle')), 'drizzle/ inodes and bytes changed').toBe(before);
    expect(checkDirs()).toEqual(temps);
  });

  test('reports schema drift for an unmigrated table and leaves drizzle/ untouched', () => {
    withSchema(
      `export * from ${JSON.stringify(join(repoRoot, 'src/db/schema/index.ts'))};\n`
      + "import { pgTable, uuid } from 'drizzle-orm/pg-core';\n"
      + "export const t34DriftProbe = pgTable('t34_drift_probe', { id: uuid('id').primaryKey() });\n",
      (schema) => {
        const before = fingerprint(join(repoRoot, 'drizzle'));
        const temps = checkDirs();
        const result = runCheck(schema);
        const output = `${result.stdout}${result.stderr}`;
        expect(result.status, output).toBe(1);
        expect(output).toMatch(/schema drift: .*drift_check\.sql/);
        expect(output).not.toContain(success);
        expect(fingerprint(join(repoRoot, 'drizzle')), 'drizzle/ inodes and bytes changed').toBe(before);
        expect(checkDirs()).toEqual(temps);
      },
    );
  });

  test('rejects a generate that exits 0 without a schema result', () => {
    withSchema("throw new Error('t34 drift probe');\n", (schema) => {
      const before = fingerprint(join(repoRoot, 'drizzle'));
      const temps = checkDirs();
      const result = runCheck(schema);
      const output = `${result.stdout}${result.stderr}`;
      expect(result.status, output).not.toBe(0);
      expect(output).toContain('db:check: drizzle-kit did not report a schema result');
      expect(output).not.toContain(success);
      expect(fingerprint(join(repoRoot, 'drizzle')), 'drizzle/ inodes and bytes changed').toBe(before);
      expect(checkDirs()).toEqual(temps);
    });
  });
});
