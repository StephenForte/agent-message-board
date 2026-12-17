import pg from 'pg';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { POST, GET } from '../../../src/app/api/mcp/route';
import { PUT } from '../../../src/app/api/v1/projects/[projectSlug]/announcement/route';
import { closeDb } from '../../../src/db/client';
import { organizations } from '../../../src/db/schema/org';
import { createToken } from '../../../src/domain/credentials';
import { TOKEN_LOOKUP_WINDOW_MS } from '../../../src/domain/credentials/lookup-limit';
import { newId, type HumanPrincipal } from '../../../src/domain/kernel';
import { adminUrl, openDatabase, runtimeUrl, seedOrg } from '../helpers';

const admin = openDatabase(adminUrl(), 4);
process.env.DATABASE_URL = runtimeUrl();
process.env.CURSOR_HMAC_SECRET = 't'.repeat(48);
const lines: string[] = [];
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  for (const line of lines) {
    if (!line.includes('token_lookup_limit')) continue;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['level', 'operation', 'rejected_previous_window', 'scope', 'time']);
    expect(parsed.operation).toBe('token_lookup_limit');
    expect(parsed.scope === 'address' || parsed.scope === 'concurrency').toBe(true);
    expect(line.includes('amb_')).toBe(false);
    expect(line.includes('t36-')).toBe(false);
  }
  await closeDb();
  await admin.pool.end();
});

const BAD = `Bearer amb_${'a'.repeat(8)}_${'b'.repeat(40)}`;
let addressN = 0;
function nextAddress() {
  addressN += 1;
  return `t36-${addressN}`;
}

// Address budgets are fixed clock buckets (D-047). Recording 20 failures and
// then expecting a refusal is wrong if the bucket turns over mid-test:
// starting 8ms before the boundary returned 401, not 429. Sleep only when
// this bucket has less than 8s left. The counting sequence is under 100ms
// locally; 8s leaves room for a slow CI database, and the timeouts on those
// tests include the sleep. The extra 25ms absorbs a timer that fires a
// couple of milliseconds early. If it still wakes in the old bucket, wait again.
async function waitUnlessAddressWindowHolds(neededMs = 8_000) {
  let remaining = TOKEN_LOOKUP_WINDOW_MS - (Date.now() % TOKEN_LOOKUP_WINDOW_MS);
  while (remaining < neededMs) {
    await new Promise((resolve) => setTimeout(resolve, remaining + 25));
    remaining = TOKEN_LOOKUP_WINDOW_MS - (Date.now() % TOKEN_LOOKUP_WINDOW_MS);
  }
}

function mcp(authorization: string | null, address: string) {
  return POST(new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'true-client-ip': address,
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }));
}
function announce(authorization: string | null, address: string) {
  return PUT(new Request('http://localhost/api/v1/projects/alpha/announcement', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'true-client-ip': address,
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ title: 'Limit', body: 'Limit' }),
  }), { params: Promise.resolve({ projectSlug: 'alpha' }) });
}
function queryText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'text' in value && typeof value.text === 'string') return value.text;
  return '';
}
function beginCount(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.filter((args) => /^begin\b/i.test(queryText(args[0]))).length;
}
function watchQueries() {
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { lines.push(String(line)); });
  return vi.spyOn(pg.Client.prototype, 'query');
}
function installHold() {
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { lines.push(String(line)); });
  let holding = true;
  let peak = 0;
  let inflight = 0;
  const resumes: Array<() => void> = [];
  const original = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const run = () => (original as (this: pg.Client, ...queryArgs: unknown[]) => Promise<unknown>).apply(this, args);
    if (!holding || !/^begin\b/i.test(queryText(args[0]))) return run();
    inflight += 1;
    peak = Math.max(peak, inflight);
    return new Promise((resolve, reject) => {
      resumes.push(() => {
        inflight -= 1;
        Promise.resolve(run()).then(resolve, reject);
      });
    });
  });
  return {
    spy,
    peak: () => peak,
    release() {
      holding = false;
      const pending = resumes.splice(0);
      for (const resume of pending) resume();
    },
  };
}
async function waitFor(predicate: () => boolean, ms = 1_000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function issuedToken() {
  const seed = await seedOrg(admin.db, 't36');
  const owner: HumanPrincipal = {
    kind: 'human', orgId: seed.orgId, role: 'owner', userId: seed.userId, siteAdmin: false, interface: 'web', requestId: newId(),
  };
  const issued = await createToken(owner, { label: 't36', scope: 'org' });
  return { ...seed, secret: issued.secret };
}

test('twenty failures then the next well-formed bearer does no database work and is 429 on both routes', async () => {
  await waitUnlessAddressWindowHolds();
  const mcpAddress = nextAddress();
  for (let i = 0; i < 20; i++) expect((await mcp(BAD, mcpAddress)).status).toBe(401);
  const mcpQuery = watchQueries();
  const blocked = await mcp(BAD, mcpAddress);
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  expect(Number(blocked.headers.get('retry-after'))).toBeLessThanOrEqual(60);
  expect((await blocked.json()).error.data.code).toBe('rate_limited');
  expect(mcpQuery).not.toHaveBeenCalled();

  await waitUnlessAddressWindowHolds();
  const apiAddress = nextAddress();
  for (let i = 0; i < 20; i++) expect((await announce(BAD, apiAddress)).status).toBe(401);
  mcpQuery.mockClear();
  const apiBlocked = await announce(BAD, apiAddress);
  expect(apiBlocked.status).toBe(429);
  expect(Number(apiBlocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  expect(await apiBlocked.json()).toEqual({ error: { code: 'rate_limited' } });
  expect(mcpQuery).not.toHaveBeenCalled();
}, 25_000);

test('another address still looks up, and a valid token from the limited address is refused before lookup', async () => {
  const issued = await issuedToken();
  await waitUnlessAddressWindowHolds();
  const limited = nextAddress();
  for (let i = 0; i < 20; i++) expect((await mcp(BAD, limited)).status).toBe(401);
  const query = watchQueries();
  const valid = await mcp(`Bearer ${issued.secret}`, limited);
  expect(valid.status).toBe(429);
  expect(valid.headers.get('retry-after')).toBeTruthy();
  expect(query).not.toHaveBeenCalled();
  query.mockClear();
  const other = await mcp(`Bearer ${issued.secret}`, nextAddress());
  expect(other.status).toBe(200);
  expect(beginCount(query)).toBeGreaterThan(0);
  query.mockClear();
  const otherBad = await mcp(BAD, nextAddress());
  expect(otherBad.status).toBe(401);
  expect(beginCount(query)).toBeGreaterThan(0);
}, 20_000);

test('missing and malformed headers do not count and do not query', async () => {
  const address = nextAddress();
  const query = watchQueries();
  for (const authorization of [null, 'Bearer malformed', 'Bearer amb_short']) {
    for (let i = 0; i < 8; i++) expect((await mcp(authorization, address)).status).toBe(401);
    expect((await announce(authorization, address)).status).toBe(401);
  }
  expect(query).not.toHaveBeenCalled();
  const lookedUp = await mcp(BAD, address);
  expect(lookedUp.status).toBe(401);
  expect(beginCount(query)).toBeGreaterThan(0);
  const beforeGet = query.mock.calls.length;
  const get = await GET(new Request('http://localhost/api/mcp', { headers: { authorization: BAD, 'true-client-ip': address } }));
  expect(get.status).toBe(405);
  expect(query.mock.calls.length).toBe(beforeGet);
});

test('a parallel burst from one address opens at most 20 lookup transactions', async () => {
  await waitUnlessAddressWindowHolds();
  const address = nextAddress();
  const query = watchQueries();
  const responses = await Promise.all(Array.from({ length: 40 }, () => mcp(BAD, address)));
  expect(beginCount(query)).toBeLessThanOrEqual(20);
  expect(beginCount(query)).toBeGreaterThan(0);
  const limited = responses.filter((response) => response.status === 429);
  expect(limited.length).toBeGreaterThanOrEqual(20);
  expect(limited.every((response) => Number(response.headers.get('retry-after')) >= 1)).toBe(true);
  expect(responses.every((response) => response.status === 401 || response.status === 429)).toBe(true);
}, 30_000);

test('at most 4 lookup transactions are in flight, and the 33rd waiter gets unavailable with no query', async () => {
  const gate = installHold();
  try {
    const first = Array.from({ length: 4 }, () => mcp(BAD, nextAddress()));
    await waitFor(() => gate.peak() === 4);
    const waiting = Array.from({ length: 32 }, () => mcp(BAD, nextAddress()));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gate.peak()).toBe(4);
    const begins = beginCount(gate.spy);
    const mcpOverflow = await mcp(BAD, nextAddress());
    const apiOverflow = await announce(BAD, nextAddress());
    expect(mcpOverflow.status).toBe(503);
    expect(mcpOverflow.headers.get('retry-after')).toBe('1');
    expect((await mcpOverflow.json()).error.data.code).toBe('unavailable');
    expect(apiOverflow.status).toBe(503);
    expect(apiOverflow.headers.get('retry-after')).toBe('1');
    expect(await apiOverflow.json()).toEqual({ error: { code: 'unavailable' } });
    expect(beginCount(gate.spy)).toBe(begins);
    expect(gate.peak()).toBe(4);
    gate.release();
    const finished = await Promise.all([...first, ...waiting]);
    expect(finished.every((response) => response.status === 401)).toBe(true);
  } finally { gate.release(); }
}, 20_000);

test('a waiter past 2 seconds gets unavailable and never queries', async () => {
  const gate = installHold();
  try {
    const first = Array.from({ length: 4 }, () => mcp(BAD, nextAddress()));
    await waitFor(() => gate.peak() === 4);
    const begins = beginCount(gate.spy);
    const started = Date.now();
    const waiter = await mcp(BAD, nextAddress());
    const elapsed = Date.now() - started;
    expect(waiter.status).toBe(503);
    expect(waiter.headers.get('retry-after')).toBe('1');
    expect((await waiter.json()).error.data.code).toBe('unavailable');
    // A Node timer can fire a millisecond or two before Date.now() reaches the
    // delay (CI run 50147210912 saw 1999). 1_900ms still fails a limiter that
    // waits 1_000ms or does not wait.
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(4_000);
    expect(beginCount(gate.spy)).toBe(begins);
    gate.release();
    expect((await Promise.all(first)).every((response) => response.status === 401)).toBe(true);
  } finally { gate.release(); }
}, 15_000);

test('failed lookups release the slot, so four more can be in flight', async () => {
  const address = nextAddress();
  for (let i = 0; i < 4; i++) expect((await mcp(BAD, address)).status).toBe(401);
  const gate = installHold();
  try {
    const batch = Array.from({ length: 6 }, () => mcp(BAD, nextAddress()));
    await waitFor(() => gate.peak() === 4, 500);
    expect(gate.peak()).toBe(4);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(gate.peak()).toBe(4);
    gate.release();
    expect((await Promise.all(batch)).every((response) => response.status === 401)).toBe(true);
  } finally { gate.release(); }
});

test('org_suspended does not spend the address budget', async () => {
  const issued = await issuedToken();
  await admin.db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, issued.orgId));
  const address = nextAddress();
  for (let i = 0; i < 20; i++) {
    const response = await mcp(`Bearer ${issued.secret}`, address);
    expect(response.status).toBe(403);
    expect((await response.json()).error.data.code).toBe('org_suspended');
  }
  const query = watchQueries();
  const again = await mcp(`Bearer ${issued.secret}`, address);
  expect(again.status).toBe(403);
  expect(beginCount(query)).toBeGreaterThan(0);
});
