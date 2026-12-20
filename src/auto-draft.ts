import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { difference, inspectDraft, VerifiedDraft, type DraftIO, type DraftReceipt, type DraftRequest } from "./verified-draft.ts";
import type { ComputerResult, WindowTarget } from "./session.ts";
import type { UiElement } from "./ui-resources.ts";

export interface NativeWriter { run(io: DraftIO): Promise<DraftReceipt> }
type Route = "uia-value" | "win32-value" | "win32-rich" | "native-check";
const plain = /^(?:Edit$|WindowsForms10\.EDIT\.)/;
const rich = /^(?:WindowsForms10\.)?RichEdit(?:20W|50W|D2DPT)(?:\.|$)/i;
const lf = (value: string) => value.replace(/\r\n/g, "\n");

/** Control capabilities only. Never use an app title or executable name to pick a route.
 * The one key-based alternative is selected BEFORE any attempt, never as a fallback. */
export function nativeWriter(req: DraftRequest, view: ComputerResult, target: WindowTarget): NativeWriter {
  if (req.action === "fill" || req.action === "type") return new VerifiedDraft(req, view, target);
  const { ui, layout } = inspectDraft(view, target);
  const initial = ui.elements.find(e => e.hint === req.target);
  const check = req.action === "check";
  if (!initial || !["Edit", "Document"].includes(initial.role ?? "") || !initial.bounds.native_screen || initial.password !== false ||
      initial.enabled !== true || initial.offscreen !== false || (!check && (initial.in_web_content || initial.read_only !== false)))
    throw Error("No safe readable editor.");
  const cls = initial.class_name ?? "", isRich = rich.test(cls), standard = plain.test(cls);
  if (!check && !initial.actions.includes("set_value")) {
    if (standard && req.before === undefined && req.text.length <= 1000 && !req.text.includes("\n"))
      return new VerifiedDraft({ ...req, action: "type" }, view, target);
    throw Error("No admitted text provider; no input sent.");
  }
  if (!check && (initial.role !== "Edit" && !isRich || !initial.automation_id?.trim() ||
      ui.elements.filter(e => e.automation_id === initial.automation_id).length !== 1)) throw Error("Need one named, writable control.");
  if (!check && isRich && req.before) throw Error("Refusing to flatten existing rich text.");
  if (!check && req.text.includes("\n") && !standard && !isRich) throw Error("Multiline capability unproven.");
  const route: Route = check ? "native-check" : isRich ? "win32-rich" : standard ? "win32-value" : "uia-value";
  // A terminal RichEdit paragraph marker is ambiguous even on check: compare it with
  // a second source rather than trimming an arbitrary final carriage return.
  const prove = isRich || (!check && standard);
  const kind = isRich ? "rich" : req.text.includes("\n") ? "multiline" : "plain";
  const wire = req.text.replace(/\n/g, "\r\n");
  if (!check && wire.length > 2000) throw Error("Windows text exceeds the native limit after CRLF encoding.");
  const bounds = initial.bounds.native_screen;
  const key = (e: UiElement) => ({ id: e.automation_id, role: e.role, cls: e.class_name, name: e.uia_name, rect: e.bounds.native_screen });
  const binding = key(initial);
  const read = (snapshot: ComputerResult) => {
    const sample = inspectDraft(snapshot, target);
    if (!isDeepStrictEqual(sample.layout, layout) || sample.ui.window_ref !== ui.window_ref) throw Error("Layout changed.");
    const rows = sample.ui.elements.filter(e => initial.automation_id ? e.automation_id === initial.automation_id : isDeepStrictEqual(key(e), binding));
    const e = rows[0];
    if (rows.length !== 1 || !e || !isDeepStrictEqual(key(e), binding) || e.offscreen !== false || e.enabled !== true || e.password !== false ||
        (!check && (e.read_only !== false || e.in_web_content || !e.actions.includes("set_value"))) ||
        (prove && (!e.focused || sample.ui.elements.some(x => x !== e && x.focused && (x.role === "Edit" || x.role === "Document")))))
      throw Error("Target, focus or capability changed.");
    // A display projection is capped at 1024. Compare the original bound value, never a label or a clipped prefix.
    const raw = snapshot.details.state!.elements as Record<string, unknown>[];
    const actual = raw.find(row => row.element_token === e.element_token);
    if (!actual || !e.element_token || actual.value_truncated || actual.is_password === true || actual.password === true ||
        (actual.value != null && typeof actual.value !== "string")) throw Error("No exact text evidence.");
    const value = actual.value == null ? null : lf(actual.value as string);
    return { value, token: e.element_token, id: sample.ui.observation_id, snapshot: sample.ui.snapshot_id };
  };
  const original = read(view);
  return { async run(io) {
    const started = performance.now(), seen = new Set([original.snapshot]);
    let attempted = false, samples = 0, last: string | null = null;
    const attempts: DraftReceipt["action_attempts"] = [];
    const finish = (outcome: DraftReceipt["outcome"], reason?: string): DraftReceipt => ({
      route, outcome, reason, expected_units: req.text.length, samples, repaired: false, action_attempts: attempts,
      elapsed_ms: Math.round(performance.now() - started), effect: !attempted ? "not-applied" : outcome === "verified" ? "applied" : "unknown",
      ...(last === null ? {} : { observed_units: last.length, ...(last === req.text ? {} : { first_difference: difference(req.text, last).at }) }),
    });
    const guard = () => { if (io.signal.aborted || !io.allowed()) throw Error("Cancelled"); };
    const sample = async () => {
      guard();
      const next = read(await io.sample());
      guard(); samples++;
      if (seen.has(next.snapshot)) throw Error("Stale UI sample");
      seen.add(next.snapshot);
      return next;
    };
    // Some RichEdit providers expose an extra final paragraph mark. It is never discarded
    // on faith: only accept that representation if the underlying control independently agrees.
    const agrees = (value: string | null, expected: string) => value === expected ||
      (prove && expected === "" && value === null) || (isRich && prove && value === expected.replace(/\n/g, "\r") + "\r");
    try {
      const first = await sample();
      if (!check && first.value !== original.value) return finish("refused", "Draft changed since observation.");
      let bound: string | undefined;
      if (!check && !agrees(first.value, req.text)) {
        const before = req.before ?? "";
        if (!agrees(first.value, before)) return finish("refused", "Prior text did not match. Nothing replaced.");
        if (prove) {
          bound = await io.proof(before, bounds, kind); guard();
          if (!bound) return finish("refused", "Native editor, value or multiline capability not confirmed.");
        }
        let inputChanged = false;
        const confirm = prove ? async () => {
          inputChanged = !bound || bound !== await io.proof(before, bounds, kind);
          return !inputChanged;
        } : undefined;
        guard(); attempted = true;
        const answer = await io.dispatch({ action: "set_value", window_ref: ui.window_ref, observation_id: first.id,
          element_token: first.token, text: wire }, confirm);
        attempts.push(...answer.details.action_attempts ?? []);
        if (answer.details.status === "refused" && attempts.every(a => a.outcome === "refused")) {
          attempted = false;
          return finish("refused", attempts.length ? "Provider refused. No fallback." : inputChanged ?
            "Final focus, input epoch or value proof changed. Nothing sent." : "Admission stopped before dispatch. Nothing sent.");
        }
        const a = attempts[0];
        if (answer.details.status !== "delivered" || attempts.length !== 1 || a.operation !== "semantic_action" ||
            a.outcome !== "delivered" || a.observed_route !== "native_uia") return finish("unknown", "Uncertain dispatch. Never replay.");
      }
      let stable = 0;
      for (let n = 0; n < 6; n++) {
        if (n) await delay(45, undefined, { signal: io.signal });
        const { value } = await sample();
        const match = agrees(value, req.text);
        if (match && prove) {
          const current = await io.proof(req.text, bounds, kind); guard();
          if (!current || bound && current !== bound) throw Error("No independent native proof");
          bound = current;
        }
        const actual = match ? req.text : value;
        stable = actual !== null && last === actual ? stable + 1 : 1; last = actual;
        if (match && stable >= 2) return finish("verified");
        if (!match && stable >= 3) return finish("mismatch", "Stable value difference. Never submit or replay.");
      }
      return finish("unknown", "No stable readable value.");
    } catch { return finish(attempted ? "unknown" : "refused", "Source, focus, input epoch or permission changed. No fallback."); }
  } };
}
