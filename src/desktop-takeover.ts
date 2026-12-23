import type { HumanStop } from "./human-stop.ts";
import type { WindowTarget } from "./session.ts";

/** 2 s without a new OS input timestamp resumes an activity pause. Only the
 * last-input timestamp is sampled; no key codes, text or pointer positions. */
export interface DesktopTakeoverOptions {
  idleMs?: number;
  pollMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => () => void;
}
const DEFAULT_IDLE_MS = 2000;
const DEFAULT_POLL_MS = 200;
const defaultTimer = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms); timer.unref?.(); return () => clearTimeout(timer);
};
/** The OS input clock is an equality token, not a wall clock. It can wrap or go
 * backwards. A baseline rebase is only allowed immediately after a clean
 * foreground receipt, never after an idle wait or an uncertain dispatch. */
export class DesktopTakeover {
  private baseline?: number;
  private generation = 0;
  private waiting?: { cancel: () => void };
  private waitToken = 0;
  private readonly idleMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  constructor(private readonly stop: HumanStop,
    private readonly sample: (target: WindowTarget, identity: string) => Promise<number | undefined>,
    options: DesktopTakeoverOptions = {}) {
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? defaultTimer;
    if (!Number.isFinite(this.idleMs) || this.idleMs <= 0 || !Number.isFinite(this.pollMs) || this.pollMs <= 0)
      throw Error("Invalid desktop takeover timing.");
  }

  reset() { this.generation++; this.baseline = undefined; this.cancelWait(); }
  close() { this.cancelWait(); this.generation++; this.baseline = undefined; }
  private cancelWait() { this.waitToken++; this.waiting?.cancel(); this.waiting = undefined; }

  /** Arm on the first identity check of the turn. Subsequent passive observations
   * must never silently move the baseline past an intervening human action. */
  arm(tick: number) {
    if (!this.stop.stopped && this.baseline === undefined) this.baseline = tick;
  }

  /** Poll only while an activity pause is active. A changing stamp restarts the
   * quiet period. Loss of the identity or timestamp stays paused; it never
   * assumes the desktop is idle. A quiet period resumes at the HumanStop level,
   * invalidating old captures, but does not dispatch any queued action. */
  private watchIdle(target: WindowTarget, identity: string, lastTick?: number) {
    if (!this.stop.takeover || !this.stop.stopped) return;
    this.cancelWait();
    const token = this.waitToken;
    let previous = lastTick;
    let quietSince = this.now();
    const poll = async () => {
      if (token !== this.waitToken || !this.stop.takeover) return;
      let current: number | undefined;
      try { current = await this.sample(target, identity); } catch { current = undefined; }
      if (token !== this.waitToken || !this.stop.takeover) return;
      if (current === undefined || !Number.isSafeInteger(current) || current < 0 || current > 0xffffffff) {
        this.waiting = undefined; return;
      }
      if (previous === undefined || current !== previous) {
        previous = current; quietSince = this.now();
      } else if (this.now() - quietSince >= this.idleMs) {
        this.waiting = undefined; this.waitToken++;
        this.stop.resume("idle");
        return;
      }
      this.waiting = { cancel: this.setTimer(() => { void poll(); }, this.pollMs) };
    };
    this.waiting = { cancel: this.setTimer(() => { void poll(); }, this.pollMs) };
  }

  /** Called on the session queue. The driver can itself change LastInput during a
   * foreground call. Rebase only immediately after that acknowledged call, never
   * after a wait, an uncertain dispatch or a background operation. */
  async check(target: WindowTarget, identity: string, ownForeground = false): Promise<boolean> {
    if (this.stop.stopped) return false;
    const generation = this.generation;
    const tick = await this.sample(target, identity).catch(() => undefined);
    if (this.stop.stopped || this.generation !== generation) return false;
    if (tick === undefined || !Number.isSafeInteger(tick) || tick < 0 || tick > 0xffffffff) return false;
    if (!ownForeground && this.baseline !== undefined && this.baseline !== tick) {
      this.stop.stop("desktop-activity");
      if (this.stop.takeover) this.watchIdle(target, identity, tick);
      return false;
    }
    this.baseline = tick;
    return true;
  }

  /** Explicit driver report that a person changed input during foreground work.
   * With a target identity, wait for idle and re-read; otherwise stay stopped. */
  moved(target?: WindowTarget, identity?: string) {
    this.stop.stop("desktop-activity");
    if (target && identity && this.stop.takeover) this.watchIdle(target, identity);
  }
}
