/**
 * Sign-in throttling, in memory (one server process):
 * - per client address: after `maxFailures` failures within `windowMs`, refused for `lockMs`;
 * - per account: after `freeFailures` consecutive failures, each attempt must wait a delay that doubles up to
 *   `maxDelayMs` (stops attacks spread over many addresses without locking the owner out for long).
 */
export interface RateLimitOptions {
  maxFailures: number;
  windowMs: number;
  lockMs: number;
  freeFailures: number;
  maxDelayMs: number;
}

export const LOGIN_LIMITS: RateLimitOptions = { maxFailures: 10, windowMs: 15 * 60_000, lockMs: 15 * 60_000, freeFailures: 5, maxDelayMs: 60_000 };
export const ONE_TIME_PASSWORD_LIMITS: RateLimitOptions = { maxFailures: 5, windowMs: 15 * 60_000, lockMs: 15 * 60_000, freeFailures: 5, maxDelayMs: 60_000 };

export class RateLimiter {
  private readonly byAddress = new Map<string, { failures: number[]; lockedUntil: number }>();
  private readonly byAccount = new Map<string, { consecutive: number; nextAllowed: number }>();

  constructor(private readonly options: RateLimitOptions, private readonly now: () => number = Date.now) {}

  /** Milliseconds to wait before this attempt may be checked (0: go ahead). */
  retryAfter(address: string, account?: string): number {
    const time = this.now();
    const client = this.byAddress.get(address);
    const accountState = account ? this.byAccount.get(account.toLowerCase()) : undefined;
    return Math.max(0, (client?.lockedUntil || 0) - time, (accountState?.nextAllowed || 0) - time);
  }

  fail(address: string, account?: string): void {
    const time = this.now();
    const client = this.byAddress.get(address) || { failures: [], lockedUntil: 0 };
    client.failures = [...client.failures.filter((at) => at > time - this.options.windowMs), time];
    if (client.failures.length >= this.options.maxFailures) {
      client.lockedUntil = time + this.options.lockMs;
      client.failures = [];
    }
    this.byAddress.set(address, client);
    if (account) {
      const key = account.toLowerCase();
      const state = this.byAccount.get(key) || { consecutive: 0, nextAllowed: 0 };
      state.consecutive++;
      const over = state.consecutive - this.options.freeFailures;
      if (over >= 0) state.nextAllowed = time + Math.min(this.options.maxDelayMs, 1000 * 2 ** over);
      this.byAccount.set(key, state);
    }
    this.prune(time);
  }

  succeed(address: string, account?: string): void {
    this.byAddress.delete(address);
    if (account) this.byAccount.delete(account.toLowerCase());
  }

  private prune(time: number): void {
    if (this.byAddress.size < 5000) return;
    for (const [key, value] of this.byAddress) {
      if (value.lockedUntil < time && value.failures.every((at) => at < time - this.options.windowMs)) this.byAddress.delete(key);
    }
  }
}
