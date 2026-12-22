import { isDeepStrictEqual } from "node:util";
import { screenRect } from "./highlight-geometry.ts";
import { shellDesktop } from "./shell-desktop.ts";
import { accessibleName, ariaRole, nativeSelector, queryNative } from "./native-locator.ts";
import { evaluateNative, type UiCondition } from "./ui-conditions.ts";
import type { UiElement, UiResource } from "./ui-resources.ts";
import type { Action, ComputerResult, WindowTarget } from "./session.ts";
import type { FlowPlan, FlowReply, FlowTick } from "./window-flow.ts";
import {fingerprint,type WorkflowSurface} from "./workflow.ts";

/** A plan is grounded in the original layout. A token, unlike this signature, belongs to one fresh walk only. */
function controlKey(e: UiElement) {
  return { role: e.role, name: accessibleName(e), id: e.automation_id, className: e.class_name, bounds: e.bounds.native_screen };
}
function safeControl(e: UiElement) {
  return !e.password && !e.in_web_content && !e.text_truncated && e.offscreen === false && !!e.bounds.native_screen;
}
function inspect(view: ComputerResult, window: WindowTarget) {
  const { ui, state, observation_id: id, captured } = view.details;
  if (view.details.status !== "observed" || !ui || !state || !id || ui.observation_id !== id || !captured?.ui ||
      state.pid !== window.pid || state.window_id !== window.window_id || typeof state.window_title !== "string")
    throw Error("Native flow requires a current ui/full observation of the same Windows window.");
  if (ui.complete !== true || ui.truncated || ui.projection_truncated || !ui.snapshot_id ||
      (ui.native_total !== null && ui.native_total !== ui.elements.length) || !Array.isArray(state.elements) ||
      state.elements.length !== ui.elements.length || new Set(ui.elements.map(e => e.element_token)).size !== ui.elements.length)
    throw Error("Incomplete or ambiguous UI Automation tree. Read the window before deciding.");
  const roots = ui.elements.filter(e => ariaRole(e) === "window");
  const bounds = screenRect(state.window_bounds), desktop = shellDesktop(state.virtual_desktop);
  if (desktop.status !== "sampled" || desktop.on_current_desktop !== true || !desktop.desktop_id)
    throw Error("Current desktop membership could not be verified.");
  if (roots.length !== 1 || roots[0].enabled !== true || roots[0].offscreen !== false || !bounds ||
      ui.elements.some(e => e.role === "Dialog" || e.password || e.in_web_content))
    throw Error("Window hidden, disabled, sensitive, embedded or interrupted by a dialog.");
  return { ui, layout: { desktop: desktop.desktop_id, title: state.window_title, bounds, root: controlKey(roots[0]) } };
}
// UIA tokens are single-use. Store a non-actionable control signature instead;
// names, capability and AutomationId must match on every live walk.
export function nativeWorkflowProof(view:ComputerResult,window:WindowTarget,t:WorkflowSurface,expected?:string){
  if(t.field)throw Error("A saved native flow is limited to Invoke buttons.");
  const {ui,layout}=inspect(view,window);
  const names=t.buttons.map(name=>{
    const matches=queryNative(ui,nativeSelector({role:"button",name,exact:true})),e=matches[0];
    if(matches.length!==1 || !safeControl(e) || e.role!=="Button" || !e.automation_id || !e.actions.includes("invoke") ||
       ui.elements.filter(v=>v.automation_id===e.automation_id).length!==1)throw Error("Missing or ambiguous workflow button");
    return [name,e.automation_id,e.class_name];
  });
  const statuses=ui.elements.filter(e=>e.automation_id===t.status),s=statuses[0];
  if(statuses.length!==1 || !safeControl(s) || s.role!=="Text" || (expected!==undefined && (s.value??s.name)!==expected))
    throw Error("Unexpected workflow status");
  return fingerprint([layout.desktop,layout.title,window,layout.root.className,names,s.automation_id,s.class_name]);
}
function measure(ui: UiResource, condition: UiCondition) {
  const found = queryNative(ui, condition.selector!);
  if (found.length > 1 || found.some(e => e.password || e.text_truncated || e.in_web_content)) return "unknown";
  const e = found[0];
  // Empty edits often report no Value. Their accessible name is not their text.
  if (e && ariaRole(e) === "textbox" && e.value === null && (condition.value !== undefined || condition.contains !== undefined))
    return "unsatisfied";
  return evaluateNative(ui, [condition])[0].verdict;
}
const stop = (reason: string): FlowReply => ({ state: "stop", reason });

/** No physical input, element hints, speculative keystrokes or fallback. Controls which will receive input
 * must already be identifiable; an expected result may appear later, and a disabled button may become ready. */
export class NativeFlow {
  private readonly layout: ReturnType<typeof inspect>["layout"];
  private readonly targets = new Map<FlowTick["step"], ReturnType<typeof controlKey>>();
  constructor(view: ComputerResult, private readonly window: WindowTarget, private readonly plan: FlowPlan) {
    const { ui, layout } = inspect(view, window);
    this.layout = layout;
    for (const step of plan.steps) {
      const verb = step.action?.action;
      if (verb && verb !== "fill" && verb !== "click") throw Error("Native flows cannot send Enter. Use a named Invoke button or stop.");
      for (const c of [...step.before, step.expect]) {
        if (c.target?.placeholder || (c.target?.role && !/^[a-zA-Z]+$/.test(c.target.role)))
          throw Error("Use a Windows role and name, label or AutomationId, not a browser selector.");
        c.selector = nativeSelector(c.target);
        if (measure(ui, c) === "unknown") throw Error("Ambiguous or unreadable native condition.");
      }
      if (!verb) continue;
      const [e] = queryNative(ui, step.before[0].selector!);
      if (!e || !safeControl(e) || !e.element_token || !e.actions.includes(verb === "fill" ? "set_value" : "invoke") ||
          (verb === "fill" ? e.role !== "Edit" || e.read_only !== false : e.role !== "Button"))
        throw Error("Native input needs a unique visible writable Edit or Invoke button in the original observation.");
      this.targets.set(step, controlKey(e));
    }
    this.preview(ui, plan.steps[0]);
  }

  /** Reuse only a boolean from the initial Read or the preceding verification, never its token. The
   * send phase still checks every condition, layout and identity against a fresh walk in the queue. */
  private preview(ui: UiResource, step?: FlowTick["step"]) {
    if (step?.action && (this.plan.stable === 1 || step.routed))
      step.readyHint = step.before.every(c => measure(ui, c) === "satisfied") && measure(ui, step.expect) === "unsatisfied";
  }

  sample(view: ComputerResult, tick: FlowTick): FlowReply | { action: Action } {
    const { phase, step } = tick;
    const { ui, layout } = inspect(view, this.window);
    if (!isDeepStrictEqual(this.layout, layout)) return stop("Window title or layout changed.");
    if(step.workflow){
      try{
        const proof=nativeWorkflowProof(view,this.window,step.workflow,phase==="verify"?undefined:step.workflow.before);
        if(proof!==step.workflow.proof)return stop("Workflow control identity changed.");
      }catch{return stop("Workflow surface or state changed.");}
    }
    const expected = measure(ui, step.expect);
    if (expected === "unknown") return stop("Ambiguous or unreadable result.");
    if (phase === "verify") {
      if (expected !== "satisfied") return { state: "pending" };
      const next=this.plan.steps[this.plan.steps.indexOf(step)+1];
      if(tick.ahead){
        if(!step.workflow || !next?.workflow || next.workflow.index!==step.workflow.index+1 || next.action?.action!=="click" ||
          next.before!==tick.ahead.before || next.expect!==tick.ahead.expect)return stop("Unexpected workflow lookahead.");
        const target=queryNative(ui,next.before[0].selector!);
        if(target.length!==1 || !safeControl(target[0]) || !isDeepStrictEqual(controlKey(target[0]),this.targets.get(next)) ||
           !target[0].actions.includes("invoke"))return stop("Next workflow control changed.");
        const checks=next.before.map(c=>measure(ui,c)),after=measure(ui,next.expect);
        if(checks.includes("unknown") || after==="unknown")return stop("Uncertain workflow precondition.");
        return {state:"matched",nextSatisfied:after==="unsatisfied" && checks.every(c=>c==="satisfied")};
      }
      this.preview(ui, next);
      return { state: "matched" };
    }
    if (expected === "satisfied") return stop("Expected state already present; nothing sent for this step.");
    const conditions = step.before.map(c => measure(ui, c));
    if (conditions.includes("unknown")) return stop("Ambiguous or unreadable control.");
    const [e] = queryNative(ui, step.before[0].selector!);
    const fill = step.action?.action === "fill";
    if (!e || !safeControl(e) || !e.element_token || !isDeepStrictEqual(controlKey(e), this.targets.get(step)) ||
        !e.actions.includes(fill ? "set_value" : "invoke") || (fill && e.read_only !== false))
      return stop("Target disappeared, moved or changed capabilities.");
    if (conditions.includes("unsatisfied")) return phase === "send" ? stop("Precondition changed before input.") : { state: "pending" };
    if (phase === "ready") return { state: "matched" };
    const binding = { window_ref: ui.window_ref, observation_id: ui.observation_id, element_token: e.element_token };
    return { action: fill ? { ...binding, action: "set_value", text: step.action!.text! } : { ...binding, action: "invoke" } };
  }
}
