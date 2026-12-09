import { beforeEach, expect, test, vi } from 'vitest';
import { lookupBearer } from '../../../src/domain/credentials';
import { DomainError } from '../../../src/domain/kernel/errors';
import { hashSecret } from '../../../src/domain/credentials/secrets';
import {
  TOKEN_LOOKUP_CONCURRENCY,
  TOKEN_LOOKUP_FAILURES_PER_WINDOW,
  TOKEN_LOOKUP_MAX_ADDRESSES,
  TOKEN_LOOKUP_MAX_WAITERS,
  TOKEN_LOOKUP_WAIT_MS,
  TOKEN_LOOKUP_WINDOW_MS,
  createTokenLookupLimiter,
} from '../../../src/domain/credentials/lookup-limit';

const lookupTx = vi.hoisted(() => vi.fn());

vi.mock('../../../src/domain/kernel', async () => {
  const actual = await vi.importActual<typeof import('../../../src/domain/kernel')>('../../../src/domain/kernel');
  return { ...actual, withTokenLookupTx: lookupTx };
});

const BAD = `Bearer amb_${'a'.repeat(8)}_${'b'.repeat(40)}`;
const SECRET = `amb_${'c'.repeat(8)}_${'d'.repeat(40)}`;
const LIVE_ROW = {
  id: '00000000-0000-7000-8000-000000000001',
  orgId: '00000000-0000-7000-8000-000000000002',
  prefix: 'c'.repeat(8),
  tokenHash: hashSecret(SECRET),
  scope: 'org' as const,
  canCreateProjects: false,
  expiresAt: null,
  revokedAt: null,
};

let addressN = 0;
function address() {
  addressN += 1;
  return `unit-${addressN}`;
}
function opts(clientAddress?: string) {
  return { requestId: 'unit', interface: 'mcp' as const, ...(clientAddress === undefined ? {} : { clientAddress }) };
}

type PendingTimer = { fn: () => void; cancelled: boolean };

function harness(partial: { failuresPerWindow?: number; maxAddresses?: number; concurrency?: number; maxWaiters?: number; waitMs?: number } = {}) {
  let now = 0;
  const pending: PendingTimer[] = [];
  const lines: Record<string, unknown>[] = [];
  const limiter = createTokenLookupLimiter({
    now: () => now,
    schedule(_ms, fn) {
      const timer: PendingTimer = { fn, cancelled: false };
      pending.push(timer);
      return { cancel() { timer.cancelled = true; } };
    },
    log(fields) { lines.push(fields); },
    ...partial,
  });
  return {
    limiter,
    lines,
    setNow(value: number) { now = value; },
    fire() {
      const due = pending.splice(0);
      for (const timer of due) if (!timer.cancelled) timer.fn();
    },
  };
}

beforeEach(() => {
  lookupTx.mockReset();
  lookupTx.mockRejectedValue(new DomainError('unauthenticated'));
});

test('exports the D-047 numbers', () => {
  expect(TOKEN_LOOKUP_FAILURES_PER_WINDOW).toBe(20);
  expect(TOKEN_LOOKUP_WINDOW_MS).toBe(60_000);
  expect(TOKEN_LOOKUP_MAX_ADDRESSES).toBe(10_000);
  expect(TOKEN_LOOKUP_CONCURRENCY).toBe(4);
  expect(TOKEN_LOOKUP_MAX_WAITERS).toBe(32);
  expect(TOKEN_LOOKUP_WAIT_MS).toBe(2_000);
});

test('reserves failures before they complete so the 21st concurrent caller is refused', () => {
  const { limiter } = harness({ failuresPerWindow: 3 });
  const held = [limiter.reserve('a'), limiter.reserve('a'), limiter.reserve('a')];
  expect(() => limiter.reserve('a')).toThrow(expect.objectContaining({ code: 'rate_limited', details: { retryAfterSeconds: 60 } }));
  held[0]!.refund();
  expect(() => limiter.reserve('a')).not.toThrow();
});

test('a different address and a new window are separate budgets', () => {
  const clock = harness({ failuresPerWindow: 1 });
  clock.limiter.reserve('a');
  expect(() => clock.limiter.reserve('a')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
  expect(() => clock.limiter.reserve('b')).not.toThrow();
  clock.setNow(30_000);
  expect(() => clock.limiter.reserve('a')).toThrow(expect.objectContaining({
    code: 'rate_limited', details: { retryAfterSeconds: 30 },
  }));
  clock.setNow(59_001);
  expect(() => clock.limiter.reserve('a')).toThrow(expect.objectContaining({ details: { retryAfterSeconds: 1 } }));
  clock.setNow(60_000);
  expect(() => clock.limiter.reserve('a')).not.toThrow();
});

test('address cap evicts past windows and does not store an address that still does not fit', () => {
  const { limiter } = harness({ failuresPerWindow: 1, maxAddresses: 2 });
  limiter.reserve('a');
  limiter.reserve('b');
  const untracked = limiter.reserve('c');
  untracked.refund();
  expect(() => limiter.reserve('c')).not.toThrow();
  expect(() => limiter.reserve('a')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
});

test('a full map drops the previous minute before accepting a new address', () => {
  const clock = harness({ failuresPerWindow: 1, maxAddresses: 1 });
  clock.limiter.reserve('old');
  clock.setNow(60_000);
  expect(() => clock.limiter.reserve('new')).not.toThrow();
  expect(() => clock.limiter.reserve('new')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
});

test('concurrency admits 4, queues 32, and rejects the next without waiting', async () => {
  const { limiter } = harness({ concurrency: 4, maxWaiters: 32 });
  const held: Array<() => void> = [];
  for (let i = 0; i < 4; i++) held.push(await limiter.acquire());
  const queued: Array<Promise<() => void>> = [];
  for (let i = 0; i < 32; i++) queued.push(limiter.acquire());
  await expect(limiter.acquire()).rejects.toMatchObject({ code: 'unavailable', details: { retryAfterSeconds: 1 } });
  held[0]!();
  const slots = [await queued[0]!, ...held.slice(1)];
  for (const next of queued.slice(1)) {
    slots.pop()!();
    slots.unshift(await next);
  }
  for (const release of slots) release();
});

test('a waiter still waiting when the timer fires gets unavailable and does not take a slot', async () => {
  const clock = harness({ concurrency: 1, maxWaiters: 2, waitMs: 2_000 });
  const release = await clock.limiter.acquire();
  const waiter = clock.limiter.acquire();
  let settled = false;
  void waiter.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  clock.fire();
  await expect(waiter).rejects.toMatchObject({ code: 'unavailable', details: { retryAfterSeconds: 1 } });
  release();
  const again = await clock.limiter.acquire();
  again();
});

test('logs one warning per minute per limit, counts only', async () => {
  const clock = harness({ failuresPerWindow: 1, concurrency: 1, maxWaiters: 0 });
  clock.limiter.reserve('203.0.113.9');
  expect(() => clock.limiter.reserve('203.0.113.9')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
  expect(() => clock.limiter.reserve('203.0.113.9')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
  expect(clock.lines).toEqual([{ operation: 'token_lookup_limit', scope: 'address', rejected_previous_window: 0 }]);
  const release = await clock.limiter.acquire();
  await expect(clock.limiter.acquire()).rejects.toMatchObject({ code: 'unavailable' });
  await expect(clock.limiter.acquire()).rejects.toMatchObject({ code: 'unavailable' });
  release();
  expect(clock.lines).toHaveLength(2);
  expect(clock.lines[1]).toEqual({ operation: 'token_lookup_limit', scope: 'concurrency', rejected_previous_window: 0 });
  expect(JSON.stringify(clock.lines)).not.toContain('203.0.113.9');
  expect(JSON.stringify(clock.lines)).not.toContain('amb_');
  clock.setNow(60_000);
  clock.limiter.reserve('203.0.113.9');
  expect(() => clock.limiter.reserve('203.0.113.9')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
  expect(clock.lines).toHaveLength(3);
  expect(clock.lines[2]).toMatchObject({ scope: 'address', rejected_previous_window: 2 });
});

test('malformed bearers do not count and do not look up', async () => {
  const clientAddress = address();
  for (const header of [undefined, '', 'Bearer', 'Bearer malformed', 'Basic amb_aaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']) {
    await expect(lookupBearer(header, opts(clientAddress))).rejects.toMatchObject({ code: 'unauthenticated', details: {} });
  }
  for (let i = 0; i < 30; i++) {
    await expect(lookupBearer('Bearer nope', opts(clientAddress))).rejects.toMatchObject({ code: 'unauthenticated' });
  }
  expect(lookupTx).not.toHaveBeenCalled();
  await expect(lookupBearer(BAD, opts(clientAddress))).rejects.toMatchObject({ code: 'unauthenticated' });
  expect(lookupTx).toHaveBeenCalledTimes(1);
});

test('the 21st unauthenticated lookup does not call the database, and another address still does', async () => {
  const clientAddress = address();
  for (let i = 0; i < 20; i++) {
    await expect(lookupBearer(BAD, opts(clientAddress))).rejects.toMatchObject({ code: 'unauthenticated' });
  }
  expect(lookupTx).toHaveBeenCalledTimes(20);
  await expect(lookupBearer(BAD, opts(clientAddress))).rejects.toMatchObject({
    code: 'rate_limited', details: { retryAfterSeconds: expect.any(Number) },
  });
  await expect(lookupBearer(`Bearer ${SECRET}`, opts(clientAddress))).rejects.toMatchObject({ code: 'rate_limited' });
  expect(lookupTx).toHaveBeenCalledTimes(20);
  await expect(lookupBearer(BAD, opts(address()))).rejects.toMatchObject({ code: 'unauthenticated' });
  expect(lookupTx).toHaveBeenCalledTimes(21);
});

test('accepted tokens and org_suspended do not spend the address budget', async () => {
  const clientAddress = address();
  lookupTx.mockResolvedValue(LIVE_ROW);
  for (let i = 0; i < 25; i++) {
    await expect(lookupBearer(`Bearer ${SECRET}`, opts(clientAddress))).resolves.toMatchObject({ tokenId: LIVE_ROW.id });
  }
  expect(lookupTx).toHaveBeenCalledTimes(25);
  lookupTx.mockRejectedValue(new DomainError('org_suspended'));
  for (let i = 0; i < 25; i++) {
    await expect(lookupBearer(BAD, opts(clientAddress))).rejects.toMatchObject({ code: 'org_suspended' });
  }
  expect(lookupTx).toHaveBeenCalledTimes(50);
});

test('callers that omit the address are not charged to a shared bucket', async () => {
  lookupTx.mockRejectedValue(new DomainError('unauthenticated'));
  for (let i = 0; i < 25; i++) {
    await expect(lookupBearer(BAD, opts())).rejects.toMatchObject({ code: 'unauthenticated' });
  }
  expect(lookupTx).toHaveBeenCalledTimes(25);
});

test('a thrown lookup releases its slot and is not stored as an address failure', async () => {
  const clientAddress = address();
  lookupTx.mockRejectedValue(new Error('db down'));
  for (let i = 0; i < 8; i++) await expect(lookupBearer(BAD, opts(clientAddress))).rejects.toThrow('db down');
  expect(lookupTx).toHaveBeenCalledTimes(8);

  let active = 0;
  let peak = 0;
  const held: Array<() => void> = [];
  lookupTx.mockImplementation(() => new Promise((_resolve, reject) => {
    active += 1;
    peak = Math.max(peak, active);
    held.push(() => { active -= 1; reject(new Error('db down')); });
  }));
  const batch = Array.from({ length: 4 }, () => lookupBearer(BAD, opts(address())));
  await waitFor(() => peak === 4, 500);
  expect(peak).toBe(4);
  expect(active).toBe(4);
  for (const release of held) release();
  await Promise.allSettled(batch);
  expect(active).toBe(0);
});

async function waitFor(predicate: () => boolean, ms: number) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
