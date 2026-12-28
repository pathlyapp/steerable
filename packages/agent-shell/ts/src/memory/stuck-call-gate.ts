/**
 * Stuck-Call Circuit Breaker Gate for external MemoryProvider calls (Phase 32 R6).
 *
 * Guarantees external memory stalls NEVER block or leak into the main Agent loop:
 * - Calls exceeding `stallTimeoutMs` (default 30s) return fail-open immediately.
 * - `tripThreshold` (default 4) consecutive stalls open the circuit.
 * - While open, at most 1 probe is allowed every `probeIntervalMs` (default 60s).
 * - Hard global cap of `maxInFlight` (default 16) concurrent background calls.
 */

export interface StuckCallGateOptions {
  readonly stallTimeoutMs?: number;
  readonly tripThreshold?: number;
  readonly probeIntervalMs?: number;
  readonly maxInFlight?: number;
  readonly nowMs?: () => number;
}

export type StuckCallGateState = 'closed' | 'open';

export type StuckCallOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly reason: 'circuit_open' | 'max_in_flight' | 'stalled' | 'error';
      readonly error?: unknown;
    };

export class StuckCallGate {
  readonly stallTimeoutMs: number;
  readonly tripThreshold: number;
  readonly probeIntervalMs: number;
  readonly maxInFlight: number;
  private readonly nowMs: () => number;

  private _state: StuckCallGateState = 'closed';
  private _consecutiveStalls = 0;
  private _inFlight = 0;
  private _lastProbeAt = 0;
  private _probeInFlight = false;

  constructor(options: StuckCallGateOptions = {}) {
    this.stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
    this.tripThreshold = options.tripThreshold ?? 4;
    this.probeIntervalMs = options.probeIntervalMs ?? 60_000;
    this.maxInFlight = options.maxInFlight ?? 16;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get state(): StuckCallGateState {
    return this._state;
  }

  get consecutiveStalls(): number {
    return this._consecutiveStalls;
  }

  get inFlight(): number {
    return this._inFlight;
  }

  get nextProbeInMs(): number {
    if (this._state !== 'open') return 0;
    return Math.max(0, this._lastProbeAt + this.probeIntervalMs - this.nowMs());
  }

  async run<T>(fn: () => Promise<T>): Promise<StuckCallOutcome<T>> {
    if (this._inFlight >= this.maxInFlight) {
      return { ok: false, reason: 'max_in_flight' };
    }

    const now = this.nowMs();
    let isProbe = false;
    if (this._state === 'open') {
      if (this._probeInFlight || now - this._lastProbeAt < this.probeIntervalMs) {
        return { ok: false, reason: 'circuit_open' };
      }
      isProbe = true;
      this._probeInFlight = true;
      this._lastProbeAt = now;
    }

    this._inFlight += 1;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const releaseInFlight = () => {
      this._inFlight = Math.max(0, this._inFlight - 1);
      if (isProbe) this._probeInFlight = false;
    };

    const callPromise = Promise.resolve().then(fn);
    // Attach background cleanup so a late-settling stalled promise never leaks or rejects unhandled
    callPromise.then(
      () => {
        if (settled) releaseInFlight();
      },
      () => {
        if (settled) releaseInFlight();
      },
    );

    const timeoutPromise = new Promise<'__stalled__'>((resolve) => {
      timer = setTimeout(() => resolve('__stalled__'), this.stallTimeoutMs);
    });

    try {
      const winner = await Promise.race([callPromise, timeoutPromise]);
      if (winner === '__stalled__') {
        settled = true;
        this._consecutiveStalls += 1;
        if (this._consecutiveStalls >= this.tripThreshold) {
          this._state = 'open';
          this._lastProbeAt = this.nowMs();
        }
        return { ok: false, reason: 'stalled' };
      }
      if (timer !== undefined) clearTimeout(timer);
      settled = true;
      releaseInFlight();
      this._consecutiveStalls = 0;
      this._state = 'closed';
      return { ok: true, value: winner };
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer);
      settled = true;
      releaseInFlight();
      return { ok: false, reason: 'error', error };
    }
  }
}
