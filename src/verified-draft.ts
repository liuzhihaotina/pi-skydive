import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./string-enum.ts";
import { screenRect, type ScreenRect } from "./highlight-geometry.ts";
import { shellDesktop } from "./shell-desktop.ts";
import type { Action, ComputerResult, WindowTarget } from "./session.ts";
import type { ActionAttempt } from "./action-attempt.ts";
import type { UiElement } from "./ui-resources.ts";
import { isPageDraftRef } from "./web-draft.ts";

export const draftParameters = Type.Object({
  action: StringEnum(["auto", "check", "fill", "type"] as const),
  observation: Type.String({ minLength: 1, description: "Current local Windows ui/full or disposable page DOM observation, not a window." }),
  target: Type.String({ minLength: 1, maxLength: 64, description: "Current Edit hint (1:b) or top-level page ref (e5). Non-sensitive text only." }),
  text: Type.String({ minLength: 1, maxLength: 2000, description: "Exact final value. auto/check: up to 2000 UTF-16 units; use LF for line breaks. fill/type: one line up to 1000." }),
  before: Type.Optional(Type.String({ maxLength: 2000, description: "auto only. Exact prior text authorized for replacement, default empty. Rich markup is never flattened." })),
  repair: Type.Optional(Type.Boolean({ description: "type only: allow a single targeted whole-value correction of proven missing characters in our own plain Edit." })),
}, { additionalProperties: false });
export type DraftRequest = Static<typeof draftParameters>;
export function draftRequest(raw: unknown): DraftRequest {
  if (!Value.Check(draftParameters, raw)) throw Error("Invalid draft fields.");
  const r = raw as DraftRequest;
  const multi = r.action === "auto" || r.action === "check";
  const invalid = (s: string) => s.length > (multi ? 2000 : 1000) || /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\uD800-\uDFFF]/u.test(s) || (!multi && s.includes("\n"));
  if ((!/^[0-9a-z]+:[a-z]+$/.test(r.target) && !(multi && isPageDraftRef(r.target))) || !r.text.trim() || invalid(r.text) ||
      (r.before !== undefined && (r.action !== "auto" || invalid(r.before))) || (r.repair !== undefined && r.action !== "type"))
    throw Error("Use an Edit hint or page ref, exact text (LF only for auto/check), before only with auto and repair only with type.");
  return { ...r };
}
export interface DraftReceipt {
  route?: "native-batch" | "uia-value" | "win32-value" | "win32-rich" | "native-check" | import("./web-draft.ts").DomRoute;
  outcome: "verified" | "mismatch" | "refused" | "unknown";
  effect: "applied" | "not-applied" | "unknown";
  expected_units: number; observed_units?: number; first_difference?: number;
  samples: number; elapsed_ms: number; repaired: boolean; action_attempts: ActionAttempt[]; reason?: string;
  correction?: { original_units: number; first_difference: number };
}
export function difference(want: string, got: string) {
  let at = 0;
  while (at < want.length && at < got.length && want[at] === got[at]) at++;
  // A strict nonempty subsequence, not a changed character, insertion or wholesale replacement.
  let i = 0;
  for (const c of want) if (got.startsWith(c, i)) i += c.length;
  return { at, omitted: got.length > 0 && got.length < want.length && i === got.length && !/[\uD800-\uDFFF]/u.test(got) };
}
function key(e: UiElement) {
  return { id: e.automation_id, name: e.uia_name, role: e.role, cls: e.class_name, bounds: e.bounds.native_screen, parent: e.parent_hint === null };
}
export function inspectDraft(view: ComputerResult, target: WindowTarget) {
  const { state, ui, observation_id, captured, status, popup_hint } = view.details;
  const desk = shellDesktop(state?.virtual_desktop), bounds = screenRect(state?.window_bounds);
  if (popup_hint || status !== "observed" || !captured?.ui || !observation_id || !ui || ui.observation_id !== observation_id ||
      state?.pid !== target.pid || state.window_id !== target.window_id || typeof state.window_title !== "string" || !bounds ||
      desk.status !== "sampled" || !desk.on_current_desktop || !desk.desktop_id || ui.complete !== true || !ui.snapshot_id ||
      ui.truncated || ui.projection_truncated || ui.native_total !== null && ui.native_total !== ui.elements.length ||
      !Array.isArray(state.elements) || state.elements.length !== ui.elements.length ||
      ui.elements.some(e => e.role === "Dialog" || e.password) || new Set(ui.elements.map(e => e.element_token)).size !== ui.elements.length)
    throw Error("Incomplete, changed or sensitive window.");
  return { ui, layout: { desktop: desk.desktop_id, title: state.window_title, bounds, app: state.app_name, ref: ui.window_ref } };
}
function usable(e?: UiElement): e is UiElement {
  return !!e && e.role === "Edit" && e.enabled === true && e.password === false && e.offscreen === false && !!e.bounds.native_screen &&
    !e.text_truncated && !!e.element_token;
}
export interface DraftIO {
  sample(): Promise<ComputerResult>;
  dispatch(action: Action, confirm?: () => Promise<boolean>): Promise<ComputerResult>;
  proof(expected: string, bounds: ScreenRect, kind?: "plain" | "multiline" | "rich"): Promise<string | undefined>;
  allowed(): boolean;
  signal: AbortSignal;
}
/** The only permitted second write is an explicit, absolute SetValue after a known delivered
 * foreground type and three identical, freshly bound omission samples. No Enter or clipboard. */
export class VerifiedDraft {
  private readonly layout: ReturnType<typeof inspectDraft>["layout"];
  private readonly initial: UiElement;
  private readonly initialSnapshot: unknown;
  constructor(private readonly request: DraftRequest, observation: ComputerResult, private readonly window: WindowTarget) {
    if (request.action === "auto" || request.text.length > 1000 || request.text.includes("\n")) throw Error("Use the capability router for this draft.");
    const { ui, layout } = inspectDraft(observation, window);
    const field = ui.elements.find(e => e.hint === request.target);
    if (!usable(field)) throw Error("Use a visible, unambiguous non-password Edit from a complete ui/full read.");
    this.initial = field; this.layout = layout; this.initialSnapshot = ui.snapshot_id;
    if (request.action !== "check" && (field.read_only !== false || field.in_web_content || !field.automation_id ||
        ui.elements.filter(e => e.automation_id === field.automation_id).length !== 1 ||
        ((request.action === "fill" || request.repair) && !field.actions.includes("set_value"))))
      throw Error("Writing needs a unique, writable plain Edit with AutomationId and the requested capability.");
    if (request.action === "type" && (!field.focused || (field.value !== null && field.value !== "")))
      throw Error("Batch typing requires a focused, empty plain Edit. Never replace a draft implicitly.");
  }
  async run(io: DraftIO): Promise<DraftReceipt> {
    const start = performance.now(), { action, text, repair } = this.request;
    const attempts: ActionAttempt[] = [], observed = new Set([this.initialSnapshot]);
    let samples = 0, last: string | null = null, inFlight = false;
    let focus: string | undefined, stableInput: string | undefined;
    let correction: DraftReceipt["correction"];
    const proof = (value: string) => io.proof(value, this.initial.bounds.native_screen!);
    const finish = (outcome: DraftReceipt["outcome"], reason?: string): DraftReceipt => ({
      outcome, route: action === "check" ? "native-check" : action === "fill" ? "uia-value" : "native-batch", effect: inFlight || attempts.some(a => a.outcome !== "refused") ? outcome === "verified" ? "applied" : "unknown" : "not-applied",
      samples, expected_units: text.length, elapsed_ms: Math.round(performance.now() - start), repaired: attempts.length === 2 && outcome === "verified",
      ...(last !== null ? { observed_units: last.length, ...(last === text ? {} : { first_difference: difference(text, last).at }) } : {}),
      action_attempts: attempts, ...(correction ? {correction} : {}), ...(reason ? {reason} : {}),
    });
    const guard = () => { if (!io.allowed() || io.signal.aborted) throw Error("Stopped"); };
    const sample = async () => {
      guard(); const { ui, layout } = inspectDraft(await io.sample(), this.window); guard(); samples++;
      if (!isDeepStrictEqual(layout, this.layout) || observed.has(ui.snapshot_id)) throw Error("Changed or stale");
      observed.add(ui.snapshot_id);
      const found = ui.elements.filter(e => this.initial.automation_id ? e.automation_id === this.initial.automation_id : isDeepStrictEqual(key(e), key(this.initial)));
      const field = found[0];
      if (found.length !== 1 || !usable(field) || !isDeepStrictEqual(key(field), key(this.initial)) ||
          (action !== "check" && (field.in_web_content || field.read_only !== false || ((action === "fill" || repair) && !field.actions.includes("set_value")))) ||
          (action === "type" && (field.focused !== true || ui.elements.filter(e => e.focused && e.role === "Edit").length !== 1)))
        throw Error("Field changed");
      last = field.value;
      if (action === "type") {
        const current = await proof(last ?? ""); guard();
        if (!current || (focus && current.split(":")[0] !== focus) || (stableInput && current !== stableInput)) throw Error("Input changed");
        focus = current.split(":")[0]; stableInput = current;
      }
      return { window_ref: ui.window_ref, observation_id: ui.observation_id, element_token: field.element_token, value: last };
    };
    const dispatch = async (binding: Awaited<ReturnType<typeof sample>>, type: boolean) => {
      const { window_ref, observation_id, element_token } = binding;
      guard(); inFlight = true;
      const confirm = action === "type" ? async () => !!stableInput && await proof(binding.value ?? "") === stableInput : undefined;
      last = null; // Never report the precondition as evidence of the app's response.
      const result = await io.dispatch(type ? { action: "type_text", window_ref, observation_id, delivery_mode: "foreground", text, delay_ms: 0 }
        : { action: "set_value", window_ref, observation_id, element_token, text }, confirm);
      stableInput = undefined;
      const evidence = result.details.action_attempts ?? [];
      for (const item of evidence) attempts.push({ ...item, step: attempts.length });
      if (result.details.status === "refused" && evidence.every(a => a.outcome === "refused")) {
        inFlight = false; return finish(attempts.some(a => a.outcome !== "refused") ? "unknown" : "refused", "Input refused. No fallback.");
      }
      const a = evidence[0];
      if (result.details.status !== "delivered" || evidence.length !== 1 || a.outcome !== "delivered" ||
          (type ? a.operation !== "type_text" || a.observed_delivery !== "foreground" || a.observed_route !== "native_input" :
            a.operation !== "semantic_action" || a.observed_route !== "native_uia"))
        return finish("unknown", "Uncertain dispatch. Do not replay.");
      inFlight = false; guard();
    };
    try {
      const first = await sample();
      if (action !== "check" && first.value !== this.initial.value) return finish("refused", "Draft changed after the initial read.");
      if (action !== "check" && first.value !== text) {
        const stopped = await dispatch(first, action === "type"); if (stopped) return stopped;
      }
      let previous: string | null = null, same = 0, next = 0;
      for (let i = 0; i < 10; i++) {
        // Count time already spent in the UI walk towards the sampling interval. A partial
        // value still needs a full quiet gap before we consider an absolute correction.
        const wait = next - performance.now();
        if (wait > 0) await delay(Math.ceil(wait), undefined, { signal: io.signal });
        const began = performance.now(), reading = await sample(), value = reading.value;
        next = (value === text ? began : performance.now()) + 65;
        same = value !== null && value === previous ? same + 1 : 1; previous = value;
        if (value === text && same >= 2) return finish("verified");
        if (value === null || value === text || same < 3) continue;
        if (!repair || attempts.length !== 1 || !difference(text, value).omitted)
          return finish("mismatch", "Stable difference. No further input; read the field.");
        // Keep the stable partial as the precondition for the final, separate authorization sample.
        const bound = await sample();
        if (bound.value !== value) return finish("unknown", "The draft changed before correction.");
        correction = { original_units: value.length, first_difference: difference(text, value).at };
        const stopped = await dispatch(bound, false); if (stopped) return stopped;
        previous = null; same = 0;
      }
      return finish("unknown", "No stable, readable value. Never submit on this receipt.");
    } catch { return finish(inFlight || attempts.length ? "unknown" : "refused", "Cancelled, expired or changed source. Read again; never replay."); }
  }
}
