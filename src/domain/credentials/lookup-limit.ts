/**
 * In-memory limits for bearer lookup (D-047).
 * Fixed windows aligned to the clock, same shape as the public-page limiter.
 * One process holds the counters. Staging runs one instance.
 * The domain never reads request headers; callers pass the address.
 */

import { DomainError } from '../kernel/errors';
import { createLogger } from '../../lib/log';

export const TOKEN_LOOKUP_FAILURES_PER_WINDOW = 20;
export const TOKEN_LOOKUP_WINDOW_MS = 60_000;
export const TOKEN_LOOKUP_MAX_ADDRESSES = 10_000;
export const TOKEN_LOOKUP_CONCURRENCY = 4;
export const TOKEN_LOOKUP_MAX_WAITERS = 32;
export const TOKEN_LOOKUP_WAIT_MS = 2_000;

const logLevels = ['debug', 'info', 'warn', 'error', 'silent'] as const;
type LogLevel = (typeof logLevels)[number];

function readLogLevel(value: string | undefined): LogLevel {
  for (const level of logLevels) if (level === value) return level;
  return 'info';
}

type AddressCount = { windowId: number; count: number };
type Scope = 'address' | 'concurrency';

export type LookupReservation = { refund(): void };

type Cancel = { cancel(): void };

export type TokenLookupLimiterOptions = {
  now: () => number;
  schedule: (ms: number, fn: () => void) => Cancel;
  log: (fields: Record<string, unknown>) => void;
  failuresPerWindow?: number;
  windowMs?: number;
  maxAddresses?: number;
  concurrency?: number;
  maxWaiters?: number;
  waitMs?: number;
};

type Waiter = { grant(): void };

export type TokenLookupLimiter = {
  /** Count this lookup against the address before any database work. Refund unless the lookup returns unauthenticated. */
  reserve(address: string): LookupReservation;
  /** Take one of the process-wide lookup slots. The returned function always releases it. */
  acquire(): Promise<() => void>;
};

function retryAfterSeconds(now: number, windowMs: number): number {
  const start = Math.floor(now / windowMs) * windowMs;
  const seconds = Math.ceil((start + windowMs - now) / 1000);
  if (seconds < 1) return 1;
  if (seconds > 60) return 60;
  return seconds;
}

export function createTokenLookupLimiter(options: TokenLookupLimiterOptions): TokenLookupLimiter {
  const failuresPerWindow = options.failuresPerWindow ?? TOKEN_LOOKUP_FAILURES_PER_WINDOW;
  const windowMs = options.windowMs ?? TOKEN_LOOKUP_WINDOW_MS;
  const maxAddresses = options.maxAddresses ?? TOKEN_LOOKUP_MAX_ADDRESSES;
  const concurrency = options.concurrency ?? TOKEN_LOOKUP_CONCURRENCY;
  const maxWaiters = options.maxWaiters ?? TOKEN_LOOKUP_MAX_WAITERS;
  const waitMs = options.waitMs ?? TOKEN_LOOKUP_WAIT_MS;

  const addresses = new Map<string, AddressCount>();
  const rejections: Record<Scope, number> = { address: 0, concurrency: 0 };
  const previousRejections: Record<Scope, number> = { address: 0, concurrency: 0 };
  const loggedWindow: Record<Scope, number> = { address: -1, concurrency: -1 };
  let rejectionWindowId = -1;

  let active = 0;
  const waiters: Waiter[] = [];

  function noteRejection(scope: Scope, now: number) {
    const windowId = Math.floor(now / windowMs);
    if (windowId !== rejectionWindowId) {
      if (windowId === rejectionWindowId + 1) {
        previousRejections.address = rejections.address;
        previousRejections.concurrency = rejections.concurrency;
      } else {
        previousRejections.address = 0;
        previousRejections.concurrency = 0;
      }
      rejections.address = 0;
      rejections.concurrency = 0;
      rejectionWindowId = windowId;
    }
    rejections[scope] += 1;
    if (loggedWindow[scope] === windowId) return;
    loggedWindow[scope] = windowId;
    options.log({
      operation: 'token_lookup_limit',
      scope,
      rejected_previous_window: previousRejections[scope],
    });
  }

  function refund(address: string, windowId: number) {
    const state = addresses.get(address);
    if (!state || state.windowId !== windowId || state.count <= 0) return;
    state.count -= 1;
  }

  function admitAddress(windowId: number): boolean {
    if (addresses.size < maxAddresses) return true;
    for (const [key, state] of addresses) {
      if (state.windowId < windowId) addresses.delete(key);
    }
    return addresses.size < maxAddresses;
  }

  function reserve(address: string): LookupReservation {
    const now = options.now();
    const windowId = Math.floor(now / windowMs);
    const current = addresses.get(address);
    if (current !== undefined && current.windowId !== windowId) {
      current.windowId = windowId;
      current.count = 0;
    }
    const state = current !== undefined && current.windowId === windowId ? current : undefined;
    if (state !== undefined) {
      if (state.count >= failuresPerWindow) {
        noteRejection('address', now);
        throw new DomainError('rate_limited', { retryAfterSeconds: retryAfterSeconds(now, windowMs) });
      }
      state.count += 1;
      return { refund: () => refund(address, windowId) };
    }
    if (!admitAddress(windowId)) return { refund() {} };
    addresses.set(address, { windowId, count: 1 });
    return { refund: () => refund(address, windowId) };
  }

  function releaseSlot() {
    const next = waiters.shift();
    if (next) next.grant();
    else active -= 1;
  }

  function acquire(): Promise<() => void> {
    if (active < concurrency) {
      active += 1;
      return Promise.resolve(releaseSlot);
    }
    if (waiters.length >= maxWaiters) {
      noteRejection('concurrency', options.now());
      return Promise.reject(new DomainError('unavailable', { retryAfterSeconds: 1 }));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: Cancel = { cancel() {} };
      const entry: Waiter = {
        grant() {
          if (settled) return;
          settled = true;
          timer.cancel();
          resolve(releaseSlot);
        },
      };
      timer = options.schedule(waitMs, () => {
        const index = waiters.indexOf(entry);
        if (index < 0 || settled) return;
        settled = true;
        waiters.splice(index, 1);
        noteRejection('concurrency', options.now());
        reject(new DomainError('unavailable', { retryAfterSeconds: 1 }));
      });
      waiters.push(entry);
    });
  }

  return { reserve, acquire };
}

const warn = createLogger(readLogLevel(process.env.LOG_LEVEL));

/** Process-wide limiter. Restarting the process clears it. */
export const tokenLookupLimiter = createTokenLookupLimiter({
  now: () => Date.now(),
  schedule(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return { cancel: () => clearTimeout(timer) };
  },
  log(fields) { warn('warn', fields); },
});
