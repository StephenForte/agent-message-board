import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Tests may point AMB_DB_CHECK_SCHEMA at another schema file. Unset, the check
// uses src/db/schema/index.ts (resolved from the repo root). drizzle-kit exits 0
// after some errors and writes nothing, so a clean result requires both exit 0
// and its "no schema changes" line. The repo's drizzle/ directory is only read.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const noChanges = 'No schema changes, nothing to migrate';

function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir, { recursive: true })) {
    if (typeof name !== 'string' || name.endsWith('/')) continue;
    const path = join(dir, name);
    try {
      out.set(name, readFileSync(path, 'utf8'));
    } catch {
      // directories thrown by readFileSync are skipped
    }
  }
  return out;
}

function printStreams(stdout: string, stderr: string): void {
  if (stdout) console.error(stdout);
  if (stderr) console.error(stderr);
}

function check(): number {
  const work = mkdtempSync(join(tmpdir(), 'amb-db-check-'));
  try {
    const drizzleCopy = join(work, 'drizzle');
    cpSync(join(repoRoot, 'drizzle'), drizzleCopy, { recursive: true });
    const before = snapshot(drizzleCopy);
    const override = process.env.AMB_DB_CHECK_SCHEMA;
    const schema = resolve(repoRoot, override && override.length > 0 ? override : 'src/db/schema/index.ts');
    const databaseUrl = process.env.DATABASE_URL ?? 'postgres://localhost:5432/postgres';
    writeFileSync(join(work, 'drizzle.config.mjs'), `export default ${JSON.stringify({
      dialect: 'postgresql',
      schema,
      out: './drizzle',
      strict: true,
      dbCredentials: { url: databaseUrl },
    })};\n`);
    const result = spawnSync(join(repoRoot, 'node_modules/.bin/drizzle-kit'), [
      'generate', '--config', 'drizzle.config.mjs', '--name', 'drift_check',
    ], { cwd: work, encoding: 'utf8', timeout: 60_000 });
    const after = snapshot(drizzleCopy);
    const changed: string[] = [];
    for (const name of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(name) !== after.get(name)) changed.push(name);
    }
    changed.sort();
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    const output = `${stdout}${stderr}`;
    if (changed.length > 0) {
      printStreams(stdout, stderr);
      console.error(`schema drift: ${changed.join(', ')}`);
      return 1;
    }
    const reportedClean = result.status === 0 && output.includes(noChanges);
    if (!reportedClean) {
      printStreams(stdout, stderr);
      if (result.error) console.error(result.error.message);
      console.error('db:check: drizzle-kit did not report a schema result');
      return 1;
    }
    console.log('db:check: no schema drift');
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  process.exit(check());
} catch (error) {
  console.error(error instanceof Error ? error.message : 'db:check failed');
  process.exit(1);
}
