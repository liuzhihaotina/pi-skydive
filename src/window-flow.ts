import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./string-enum.ts";
import { browserAttempt, nativeAttempt, type ActionAttempt } from "./action-attempt.ts";
import { validateWait, type UiCondition } from "./ui-conditions.ts";
import { validateWebAction, type WebAction } from "./web-browser.ts";
import { visualSchema, visualSteps, type VisualSpec, type VisualStep } from "./visual-flow.ts";
import { sameLocation, type Location } from "./visual-locator.ts";
import { appendEvent, newTimeline, observeSchema, type EventDetail, type ObserveSpec, type RegionEvent, type Timeline } from "./visual-memory.ts";

// A plan names controls, never coordinates, snapshot-local refs, page code or arbitrary keyboard shortcuts.
const name = Type.String({ minLength: 1, maxLength: 256 });
const target = Type.Object({ role: Type.Optional(name), name: Type.Optional(name), label: Type.Optional(name),
  placeholder: Type.Optional(name), test_id: Type.Optional(name) }, { additionalProperties: false,
  description: "One exact control by role + name, label or test_id (AutomationId on Windows); placeholder is browser only. No refs or CSS." });
const condition = Type.Object({ target, is: Type.Optional(StringEnum(["visible", "hidden", "enabled", "disabled", "checked", "unchecked", "focused", "exists", "absent"] as const)),
  value: Type.Optional(Type.String({ maxLength: 512 })), contains: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })) },
  { additionalProperties: false, description: "One check: is, exact value, or contains. Use a specific expected result, not generic page activity." });
const step = Type.Object({ action: StringEnum(["wait", "fill", "enter", "click"] as const), target: Type.Optional(target),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })), when: Type.Optional(condition), expect: Type.Optional(condition) },
  { additionalProperties: false, description: "wait needs expect. fill needs target and text; verifies the value automatically. enter/click need target and expect. Optional when gates input. Windows: wait, fill (Edit), click (Invoke button) only. No navigation or sensitive actions." });
export const flowParameters = Type.Object({
  action: StringEnum(["run", "start", "status", "wait", "cancel"] as const),
  observation: Type.Optional(Type.String({ minLength: 1, description: "run/start: latest DOM or ui/full observation for steps. For visual use a Windows image observation address or frame:<id> from a disposable browser page-image." })),
  steps: Type.Optional(Type.Array(step, { minItems: 1, maxItems: 6 })),
  visual: Type.Optional(visualSchema),
  observe: Type.Optional(observeSchema),
  after: Type.Optional(Type.Integer({minimum:0,maximum:1000000,description:"status/wait: return only timeline events newer than this sequence number."})),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 30000, description: "Total run/start budget; default 5000." })),
  interval_ms: Type.Optional(Type.Integer({ minimum: 50, maximum: 1000, description: "Local sample interval; default 60." })),
  stable: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, description: "Consecutive matching samples per check; default 1. Use 2 for transient states." })),
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "status/wait/cancel: the job id returned by start." })),
}, { additionalProperties: false });
export type FlowRequest = Static<typeof flowParameters>;
interface Scheduled { action?: WebAction; active?: true;
  /** Internal per-run binding, never accepted as a step field. */
  workflow?:import("./workflow.ts").WorkflowGuard;
  /** Internal only: a routed button must still be the exact concrete element seen at preflight. */
  routeRef?: string;
  /** The router sampled the exact target and unsatisfied result in this operation. */
  routed?: true;
  /** An adjacent snapshot already passed readiness. Dispatch always samples again. */
  readyHint?: boolean }
interface Step extends Scheduled { before: UiCondition[]; expect: UiCondition }
/** Internal only. No verb, handle, coordinates or reusable input token. */
type Readiness=Pick<Step,"before"|"expect">;
export interface FlowPlan<S = Step> { steps: S[]; timeout: number; interval: number; stable: number; ahead?:Readiness[] }
export interface FlowTick<S = Step> { revision: string; phase: "ready" | "send" | "verify"; step: S; budget: number; locked?: Location; ahead?:Readiness }
export interface FlowReply { state: "pending" | "matched" | "sent" | "stop" | "unknown"; reason?: string; attempt?: ActionAttempt; location?: Location; events?: RegionEvent[];
  /** Private matcher evidence on a confirmed preview. Not an input point or caller option. */
  nextReady?:Location;
  /** Only counted on the two successful verification samples of a bound step. */
  nextSatisfied?:boolean }
export type FlowWorker<S = Step> = (tick: FlowTick<S>, signal: AbortSignal) => Promise<FlowReply>;

/** Validate and normalize every step before any window, observation or input is touched. */
export function flowRequest(raw: unknown): { id: string; action: "status" | "wait" | "cancel"; after?: number } |
  { observation: string; action: "run" | "start"; observe: ObserveSpec; stable:number; monitorPlan: FlowPlan<{}> } |
  { observation: string; action: "run" | "start"; visual: VisualSpec; pixelPlan: FlowPlan<VisualStep> } |
  { observation: string; action: "run" | "start"; plan: FlowPlan } {
  if (!Value.Check(flowParameters, raw)) throw Error("Invalid computer_flow fields or limits. Use 1..6 steps and a total timeout of 100..30000 ms.");
  const p = raw as FlowRequest;
  if (p.action !== "start" && p.action !== "run") {
    if (!p.id || Object.keys(p).some(k => k !== "action" && k !== "id" && !(k === "after" && p.action !== "cancel")))
      throw Error("Give the flow id. Only status and wait optionally take after.");
    return { id: p.id, action: p.action, ...(p.after !== undefined ? {after:p.after} : {}) };
  }
  if (!p.observation || p.id !== undefined || p.after !== undefined || [p.steps,p.visual,p.observe].filter(Boolean).length !== 1)
    throw Error("run/start need an observation and exactly one of steps, visual or observe.");
  if (p.observe) {
    if (p.stable === 1) throw Error("Background observation needs at least two consecutive frames.");
    return { action:p.action, observation:p.observation, observe:structuredClone(p.observe), stable:p.stable ?? 2,
      monitorPlan:{steps:[{}], timeout:p.timeout_ms ?? 5000, interval:p.interval_ms ?? 60, stable:1} };
  }
  if (p.visual) {
    const visual = structuredClone(p.visual);
    if (visual.steps.some(s=>s.when?.match==="semantic") && (p.action!=="run" || (p.timeout_ms??5000)>5000))
      throw Error("Use semantic evidence only in one synchronous run of at most 5000 ms.");
    if (visual.active && (p.action !== "run" || p.observation.startsWith("frame:") || (p.timeout_ms ?? 5000)>5000))
      throw Error("An active click is Windows only, synchronous run, at most 5000 ms.");
    if (p.stable === 1) throw Error("Visual checks need at least two consecutive matches.");
    return { action: p.action, observation: p.observation, visual, pixelPlan: { steps: visualSteps(visual),
      timeout: p.timeout_ms ?? 5000, interval: p.interval_ms ?? 60, stable: p.stable ?? 2 } };
  }
  const exact = (t: Static<typeof target>) => {
    if (![t.role, t.label, t.placeholder, t.test_id].some(Boolean) || (t.name && !t.role) || Object.values(t).some(s => !s?.trim()))
      throw Error("Use a named role, label, placeholder or test_id for a flow target.");
    return { ...t, exact: true };
  };
  const check = (v: Static<typeof condition>) => validateWait({ action: "verify", conditions: [{ ...v, target: exact(v.target) }] }, true).conditions[0];
  const steps = p.steps!.map((s): Step => {
    if (s.action === "wait") {
      if (!s.expect || s.when || s.target || s.text !== undefined) throw Error("A wait step takes only expect.");
      return { before: [], expect: check(s.expect) };
    }
    if (!s.target || !(s.target.name || s.target.label || s.target.placeholder || s.target.test_id))
      throw Error("Input needs a named or explicitly identified control, not a role alone.");
    if (s.action === "fill" ? !s.text || s.expect !== undefined || s.text.trim() !== s.text : !s.expect || s.text !== undefined)
      throw Error("fill needs target and unpadded text only; enter and click need target and expect. Each may add when.");
    const target = exact(s.target);
    const action = validateWebAction(s.action === "fill" ? { action: "fill", target, text: s.text } :
      s.action === "enter" ? { action: "press", target, key: "Enter" } : { action: "click", target });
    const before: UiCondition[] = [{ target, is: "visible" }, { target, is: "enabled" }];
    if (s.when) before.push(check(s.when));
    const expect = s.action === "fill" ? { target, value: s.text } : check(s.expect!);
    return { action, before, expect };
  });
  // Between a fill and Enter the field can change. Recheck the value at dispatch even if the caller
  // did not specify a when clause. Never press Enter on a different field by implicit continuation.
  for (let i = 1; i < steps.length; i++) {
    const previous = steps[i - 1], next = steps[i];
    if (previous.action?.action !== "fill" || next.action?.action !== "press") continue;
    const field = previous.action.target!;
    if (!isDeepStrictEqual(field, next.action.target)) throw Error("After fill, enter must target the same field.");
    if (!next.before.some(c => c.value === previous.expect.value && isDeepStrictEqual(c.target, field))) next.before.push(previous.expect);
  }
  return { action: p.action, observation: p.observation, plan: { steps, timeout: p.timeout_ms ?? 5000, interval: p.interval_ms ?? 60, stable: p.stable ?? 1 } };
}

export interface FlowReceipt {
  backend: "browser" | "native" | "visual" | "page-visual" | "monitor" | "page-monitor";
  timeline?: Timeline;
  workflow?:import("./workflow.ts").WorkflowNote;
  pipeline?:{probes:number;shared:number;discarded:number};
  id: string; outcome: "running" | "verified" | "stopped" | "cancelled" | "timed_out" | "unknown";
  phase: FlowTick["phase"]; verified_steps: number; total: number; samples: number; elapsed_ms: number;
  action_attempts: ActionAttempt[]; reason?: string;
  /** Last stable centre in the original displayed image, evidence only. */
  location?: Location;
}
const backendIsPreview=(r:FlowReceipt,s:Scheduled)=>r.backend==="page-visual" && s.action?.action==="click" && "index" in s && s.index===r.verified_steps;
interface Job { window: string; abort: AbortController; receipt: FlowReceipt; started: number; done: Promise<void>;
  armed?: Promise<void>; arm?: () => void }

/** The deadline also covers time queued behind a different operation. A cancelled queue entry drains
 * without dispatch, and any input already in flight remains uncertain. */
async function boundedTick<S>(worker: FlowWorker<S>, tick: FlowTick<S>, signal: AbortSignal): Promise<FlowReply> {
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => { cancel = () => reject(signal.reason); });
  signal.addEventListener("abort", cancel, { once: true });
  try { return await Promise.race([worker(tick, signal), aborted]); }
  finally { signal.removeEventListener("abort", cancel); }
}

/** Local executor. No autonomous plan is sent to the page: each dispatch requires a fresh host decision.
 * Only short probes occupy the session queue; unrelated work can proceed between them. */
export class WindowFlows {
  private readonly jobs = new Map<string, Job>();
  busy(window: string) { return [...this.jobs.values()].some(j => j.window === window && j.receipt.outcome === "running"); }
  pending() {
    return [...this.jobs.values()].filter(j => j.receipt.outcome === "running").map(j => ({ kind: "computer" as const,
      summary: `${j.receipt.backend} flow ${j.receipt.verified_steps}/${j.receipt.total}`, startedAt: j.started, state: "open" as const, wakes: false as const }));
  }
  start<S extends Scheduled>(window: string, revision: string, plan: FlowPlan<S>, worker: FlowWorker<S>, signal?: AbortSignal, backend: FlowReceipt["backend"] = "browser"): string {
    if (signal?.aborted) throw Error("Cancelled before start.");
    if (this.busy(window)) throw Error("This window already has a flow. Wait or cancel it first.");
    if (this.pending().length >= 4) throw Error("Four window flows are already active.");
    for (const [id, j] of this.jobs) if (this.jobs.size >= 16 && j.receipt.outcome !== "running") this.jobs.delete(id);
    const id = randomUUID();
    const receipt: FlowReceipt = { id, backend, outcome: "running", phase: "ready", verified_steps: 0, total: plan.steps.length,
      samples: 0, elapsed_ms: 0, action_attempts: [] };
    if(plan.ahead){
      if((backend!=="browser" && backend!=="native") || plan.stable!==2 || plan.steps.length<2 ||
          plan.ahead.length!==plan.steps.length-1 || plan.steps.some((s,i)=>!s.workflow || s.workflow.index!==i ||
            s.workflow.proof!==plan.steps[0].workflow?.proof || !s.action || (i>0 && s.action.action!=="click") || s.routed || s.readyHint))
        throw Error("Lookahead requires a bound sequential workflow.");
      receipt.pipeline={probes:0,shared:0,discarded:0};
    }
    if (backend !== "native" && backend !== "browser") receipt.timeline = newTimeline();
    const job: Job = { window, receipt, started: Date.now(), abort: new AbortController(), done: Promise.resolve() };
    // A monitor must not claim it is watching during companion startup. A failure, timeout or human
    // stop before the first sample also releases the waiter with the actual terminal receipt.
    if (backend === "monitor" || backend === "page-monitor") job.armed = new Promise(resolve => { job.arm = resolve; });
    this.jobs.set(id, job);
    job.done = this.execute(job, revision, plan, worker, signal);
    return id;
  }
  private async execute<S extends Scheduled>(job: Job, revision: string, plan: FlowPlan<S>, worker: FlowWorker<S>, caller?: AbortSignal) {
    const r = job.receipt, start = performance.now(), deadline = start + plan.timeout;
    const timer = setTimeout(() => job.abort.abort("timeout"), plan.timeout);
    const signal = caller ? AbortSignal.any([caller, job.abort.signal]) : job.abort.signal;
    const note = (event: EventDetail) => {
      if (r.timeline) appendEvent(r.timeline, { ...event, step:r.verified_steps+1, ms:Math.round(performance.now()-start) });
    };
    const stop = (outcome: "cancelled" | "timed_out" | "stopped" | "unknown", reason: string) => {
      r.outcome = outcome; r.reason = reason; note({kind:outcome});
    };
    const expired = () => {
      if (signal.aborted || performance.now() >= deadline) {
        const late = signal.reason === "timeout" || performance.now() >= deadline;
        stop(late ? "timed_out" : "cancelled", late ? "Flow deadline reached." : "Cancelled.");
        return true;
      }
      return false;
    };
    try {
      let carried:Location|undefined;
      // A single boolean credit, scoped to this job and adjacent step. It must
      // survive two confirmations, then a new host sample and the send guard.
      let creditAt:number|undefined;
      for (const step of plan.steps) {
        let candidateAt:number|undefined;
        const prepared = r.backend === "native" && plan.stable === 1 && step.readyHint;
        r.phase = !step.action ? "verify" : prepared ? "send" : "ready";
        // Count the router's independent preflight as the first readiness sample, never an
        // effect sample. Still take a fresh readiness sample and the final dispatch guard.
        let matches = step.routed && step.readyHint && r.phase==="ready" && plan.stable===2 &&
          (r.backend==="native"||r.backend==="browser") ? 1 : 0;
        // The last verified image also contained the next unchanged preview label. It
        // can replace ONE readiness sample, never the next live sample or dispatch frame.
        let locked: Location | undefined;
        if(carried && r.phase==="ready" && plan.stable===2 && backendIsPreview(r,step)) {
          matches=1;locked=carried;
        }
        carried=undefined;
        while (!expired()) {
          const sending = r.phase === "send";
          const frame = r.backend === "page-visual" ? revision : undefined;
          const attempt = !sending ? undefined : r.backend === "visual"
            ? nativeAttempt(r.verified_steps, step.action?.action === "click" ? "click" : "press_key", { delivery_mode:step.active ? "foreground" : "background" })
            : r.backend === "native" ? nativeAttempt(r.verified_steps, "semantic_action", {})
            : { ...browserAttempt(step.action!, frame, "unknown"), step: r.verified_steps };
          if (attempt) r.action_attempts.push(attempt); else r.samples++;
          const ahead=r.phase==="verify"?plan.ahead?.[r.verified_steps]:undefined;
          if(ahead && r.pipeline)r.pipeline.probes++;
          const sampledAt=performance.now();
          const reply = await boundedTick(worker, { revision, step, phase: r.phase, ...(sending && locked ? { locked } : {}),
            ...(ahead?{ahead}:{}),
            budget: Math.max(1, Math.floor(deadline - performance.now())) }, signal);
          if (r.timeline && (reply.events || !job.armed)) {
            const log = r.timeline, before = log.latest;
            log.frames++;
            if (reply.events && job.arm) {
              log.first_frame_ms = Math.round(performance.now()-start);
              job.arm(); job.arm = undefined;
            }
            for (const event of reply.events ?? []) note(event);
            if (reply.location && !sameLocation(locked, reply.location))
              note({kind:locked ? "moving" : "located", ...reply.location});
            if (reply.state === "pending" && locked) note({kind:"lost"});
            if (reply.state === "matched" && !matches && !reply.location && !reply.events) note({kind:"ready"});
            if (reply.state === "sent") note({kind:"sent"});
            if (log.latest !== before || reply.state === "stop" || reply.state === "unknown") log.keyframes++;
          }
          if (attempt && reply.attempt) Object.assign(attempt, reply.attempt, { step: r.verified_steps });
          if (reply.state === "unknown") return stop("unknown", reply.reason ?? "Uncertain application state.");
          if (reply.state === "stop") {
            if (attempt) attempt.outcome = "refused";
            return stop("stopped", reply.reason ?? "Page changed.");
          }
          if (sending) {
            // The worker can synchronously resolve and abort in the same turn.
            // Winning Promise.race is not evidence that delivery was verified.
            if(signal.aborted || performance.now()>=deadline)return stop("unknown","Interrupted during dispatch. Do not replay.");
            if (reply.state !== "sent") return stop("unknown", "Unexpected dispatch result.");
            if (r.backend === "browser" || r.backend === "page-visual") Object.assign(attempt!, browserAttempt(step.action!, frame, "delivered"), { step: r.verified_steps });
            else if (attempt?.outcome !== "delivered" || (r.backend === "visual" ? attempt.observed_delivery !== (step.active ? "foreground" : "background") : attempt.observed_route !== "native_uia"))
              return stop("unknown", "No confirmed dispatch on the requested route.");
            r.phase = "verify"; matches = 0; locked = undefined;
            continue;
          }
          if (expired()) return;
          if (reply.state !== "matched" && reply.state !== "pending") return stop("unknown", "Invalid observation.");
          if(r.pipeline && creditAt!==undefined){
            if(r.phase!=="ready")return stop("stopped","Invalid workflow handoff.");
            if(reply.state==="matched" && !reply.location && performance.now()-creditAt<500){
              matches=1;r.pipeline.shared++;
            }else r.pipeline.discarded++;
            creditAt=undefined;
          }
          if(ahead && r.pipeline){
            if(reply.state==="matched" && reply.nextSatisfied===true && !reply.location){
              if(matches===0)candidateAt=sampledAt;
              else if(matches===1 && candidateAt!==undefined)creditAt=candidateAt;
            }else{
              if(candidateAt!==undefined)r.pipeline.discarded++;
              candidateAt=undefined;
            }
          }
          // A moving candidate is not a stable target, even if the template matches every frame.
          if (!sameLocation(locked, reply.location)) matches = 0;
          locked = reply.state === "matched" ? reply.location : undefined;
          matches = reply.state === "matched" ? matches + 1 : 0;
          if (matches >= plan.stable) {
            if (locked) r.location = { ...locked };
            if (r.phase === "ready") { r.phase = "send"; continue; }
            carried=reply.nextReady;
            note({kind:"verified"}); r.verified_steps++; break;
          }
          await delay(plan.interval, undefined, { signal });
        }
        if (r.outcome !== "running") return;
      }
      r.outcome = "verified";
    } catch {
      if (r.phase === "send") stop("unknown", "Input may have reached the target.");
      else if (!expired()) stop("unknown", "Window observation failed.");
    } finally {
      clearTimeout(timer); r.elapsed_ms = Math.round(performance.now() - start);
      job.arm?.(); job.arm = undefined;
    }
  }
  async control(id: string, action: "status" | "wait" | "cancel" | "armed", signal?: AbortSignal, after = 0): Promise<FlowReceipt> {
    const job = this.jobs.get(id);
    if (!job) throw Error("Unknown or expired flow id for this session.");
    const cancel = () => job.abort.abort("cancel");
    if (action === "cancel" || (action !== "status" && signal?.aborted)) cancel();
    if (action !== "status") {
      signal?.addEventListener("abort", cancel, { once: true });
      try { await (action === "armed" ? job.armed : job.done); } finally { signal?.removeEventListener("abort", cancel); }
    }
    const receipt = structuredClone(job.receipt);
    if (receipt.timeline && after > 0) receipt.timeline.events = receipt.timeline.events.filter(e => e.seq > after);
    if (receipt.outcome === "running") receipt.elapsed_ms = Math.max(0, Date.now() - job.started);
    return receipt;
  }
  async cancelAll(clear = false) {
    const jobs = [...this.jobs.values()];
    for (const j of jobs) j.abort.abort("cancel");
    await Promise.all(jobs.map(j => j.done));
    if (clear) this.jobs.clear();
  }
}
