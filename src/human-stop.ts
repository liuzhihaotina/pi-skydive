/**
 * The human's input stop on a desktop. Three Escape presses require an explicit
 * /computer-mode resume. A desktop-activity stop is a temporary pause: the
 * caller may resume it with source "idle" after the person stops using the
 * desktop, but old observations and in-flight actions are still invalidated.
 * Sandboxes and isolated sessions are not human desktops and keep running.
 */
export type HumanResumeSource = "manual" | "idle";
export class HumanStop {
  private reason?: string;
  private revision = 0;
  get generation() { return this.revision; }
  get takeover() { return this.reason === "desktop-activity"; }
  private readonly stopListeners = new Set<(reason: string) => void>();
  private readonly resumeListeners = new Set<(source: HumanResumeSource) => void>();

  get stopped(): boolean { return this.reason !== undefined; }

  /** The refusal every call gets while stopped. */
  message(): string {
    return (this.takeover
      ? "human_stop: desktop input changed while an action was pending. Automation paused. Do not retry or work around it; after desktop input is idle it resumes automatically and requires a fresh read. "
      : "human_stop: the human pressed Escape three times and stopped computer use on their desktop. Nothing was sent. Do not retry or work around it; tell the human and wait until they turn it on again with /computer-mode. ") +
      "Never replay an interrupted or uncertain action.";
  }

  /** An Escape stop is stronger than an activity pause: it upgrades the
   * temporary reason so an idle watcher can never resume automatically. */
  stop(reason = "Escape pressed three times"): void {
    if (this.reason !== undefined) {
      if (this.reason !== "desktop-activity" || reason === "desktop-activity") return;
      this.reason = reason;
      this.revision++;
      for (const listener of this.stopListeners) listener(reason);
      return;
    }
    this.revision++;
    this.reason = reason;
    for (const listener of this.stopListeners) listener(reason);
  }

  resume(source: HumanResumeSource = "manual"): void {
    if (this.reason === undefined) return;
    this.reason = undefined;
    for (const listener of this.resumeListeners) listener(source);
  }

  onStop(listener: (reason: string) => void): () => void { this.stopListeners.add(listener); return () => { this.stopListeners.delete(listener); }; }
  onResume(listener: (source: HumanResumeSource) => void): () => void { this.resumeListeners.add(listener); return () => { this.resumeListeners.delete(listener); }; }
}

/** A native result that reports the stop: the driver refused, or stopped running input part way. */
export function reportsHumanStop(result: { structuredContent?: Record<string, unknown>; content: { type: string; text?: string }[] }): boolean {
  const state = result.structuredContent;
  return state?.code === "human_stop" || (state?.refusal as { code?: unknown } | undefined)?.code === "human_stop" ||
    result.content.some(block => block.type === "text" && typeof block.text === "string" && /\bhuman_stop:/.test(block.text));
}
