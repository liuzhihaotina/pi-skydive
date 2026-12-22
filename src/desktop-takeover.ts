import type { HumanStop } from "./human-stop.ts";
import type { WindowTarget } from "./session.ts";

/** The OS input clock is an equality token, not a wall clock. It can wrap or go
 * backwards. No key codes, text, pointer locations or event history are recorded. */
export class DesktopTakeover {
  private baseline?: number;
  private generation = 0;
  constructor(private readonly stop: HumanStop,
    private readonly sample: (target: WindowTarget, identity: string) => Promise<number | undefined>) {}

  reset() { this.generation++; this.baseline = undefined; }

  /** Arm on the first identity check of the turn. Subsequent passive observations
   * must never silently move the baseline past an intervening human action. */
  arm(tick: number) {
    if (!this.stop.stopped && this.baseline === undefined) this.baseline = tick;
  }

  /** Called on the session queue. The driver can itself change LastInput during a
   * foreground call. Rebase only immediately after that acknowledged call, never
   * after a wait, an uncertain dispatch or a background operation. */
  async check(target:WindowTarget, identity:string, ownForeground=false):Promise<boolean> {
    if (this.stop.stopped) return false;
    const generation=this.generation;
    const tick=await this.sample(target,identity).catch(()=>undefined);
    if (this.stop.stopped || this.generation!==generation) return false;
    if (tick===undefined || !Number.isSafeInteger(tick) || tick<0 || tick>0xffffffff) return false;
    if (!ownForeground && this.baseline!==undefined && this.baseline!==tick) {
      this.stop.stop("desktop-activity");
      return false;
    }
    this.baseline=tick;
    return true;
  }

  moved() { this.stop.stop("desktop-activity"); }
}
