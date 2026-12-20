import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { StringEnum } from "./string-enum.ts";
import { decodeFrame, type PixelBox, type PixelFrame } from "./pixel-diff.ts";
import { screenRect } from "./highlight-geometry.ts";
import { shellDesktop } from "./shell-desktop.ts";
import { LocalTemplate, sameLocation } from "./visual-locator.ts";
import { searchRegion, ShapeLocator } from "./visual-shape.ts";
import type { SemanticPin } from "./visual-query.ts";
import type { Action, ComputerResult, WindowFrame, WindowTarget } from "./session.ts";
import type { FlowReply, FlowTick } from "./window-flow.ts";
import type { WebAction } from "./web-browser.ts";

const origin = Type.Integer({ minimum: 0, maximum: 2047 });
const side = Type.Integer({ minimum: 8, maximum: 256 });
const box = { x: origin, y: origin, width: side, height: side };
const rule = Type.Object({ ...box,
  match: Type.String({ pattern: "^(same|shape|semantic|changed|#[0-9a-fA-F]{6})$", description: "same = original patch; shape = distinctive computer_vision box with within; semantic = copy the complete returned when; changed = wait only; or #RRGGBB. Image pixels only." }),
  ticket: Type.Optional(Type.String({pattern:"^[a-f0-9-]{36}$",description:"Only a semantic when returned by computer_vision."})),
  within: Type.Optional(searchRegion),
  search_px: Type.Optional(Type.Integer({ minimum: 1, maximum: 96, description: "Opt-in radius around a distinctive same patch (12..64 pixels per side). Only wait or click trigger. Ambiguity stops." })),
  min_shift_px: Type.Optional(Type.Integer({ minimum: 1, maximum: 2048, description: "Minimum displacement on either axis. Requires search_px or shape with within." })),
  tolerance: Type.Optional(Type.Integer({ minimum: 0, maximum: 40, description: "Maximum per-channel deviation, default 18." })),
  percent: Type.Optional(Type.Integer({ minimum: 5, maximum: 100, description: "Minimum matching area. Defaults: color 90%, same 98%, changed 15%." })),
}, { additionalProperties: false });
export const visualSchema = Type.Object({
  active: Type.Optional(Type.Literal(true, {description:"Opt-in only: run one shape or semantic click in the already foreground, focused, session-opened Windows window. No activation or fallback."})),
  anchor: Type.Optional(Type.Object(box, {additionalProperties: false, description: "Required for input: separate, unchanging, high-contrast patch in the initial image."})),
  steps: Type.Array(Type.Object({ action: StringEnum(["wait", "click", "space"] as const), when: Type.Optional(rule), expect: rule },
    { additionalProperties: false }), {minItems: 1, maxItems: 6}),
}, { additionalProperties: false, description: "Instead of steps: image or page-image plan. wait takes expect; click the centre of when, or send one background Space (Windows only). Inputs need when and a distinct verifiable expect. No foreground fallback." });
export type VisualSpec = Static<typeof visualSchema>;
type Rule = Static<typeof rule>;
export interface VisualStep { action?: WebAction; when?: Rule; expect: Rule; active?: true }
export const movesTarget = (spec: VisualSpec) => spec.steps.some(s => s.when?.within || s.expect.within || s.when?.search_px || s.expect.search_px);

/** Validate the entire plan before consuming any observation. No arbitrary keys or unconstrained points. */
export function visualSteps(spec: VisualSpec): VisualStep[] {
  if (spec.active && (spec.steps.length !== 1 || spec.steps[0].action !== "click" || !["shape","semantic"].includes(spec.steps[0].when?.match ?? "")))
    throw Error("active requires exactly one anchored Windows shape or semantic click.");
  const validate = (r: Rule, readOnly: boolean) => {
    if (r.match === "semantic") {
      if (readOnly || !r.ticket || !r.within || r.width !== 9 || r.height !== 9 || r.min_shift_px !== undefined ||
          r.tolerance !== undefined || r.percent !== undefined || r.search_px !== undefined || r.within.width*r.within.height > 1_048_576)
        throw Error("Use the entire unmodified semantic when for a single click.");
      return;
    }
    if (r.ticket !== undefined) throw Error("A ticket is valid only for a semantic click.");
    if (r.match === "shape") {
      if (!r.within || r.search_px !== undefined || r.percent !== undefined || r.tolerance !== undefined || Math.min(r.width,r.height)<20 ||
          r.within.width*r.within.height>1_048_576 || (r.min_shift_px ?? 0) >= Math.max(r.within.width,r.within.height))
        throw Error("shape needs the exact computer_vision box and within, with no threshold overrides.");
      return;
    }
    if (r.within) throw Error("within is only for shape or a bound semantic target.");
    if (r.min_shift_px !== undefined && (!r.search_px || r.min_shift_px > r.search_px)) throw Error("min_shift_px needs a sufficient search_px radius.");
    if (r.search_px && (r.match !== "same" || Math.min(r.width,r.height) < 12 || Math.max(r.width,r.height) > 64 || (r.percent ?? 98) < 95 || (r.tolerance ?? 18) > 32))
      throw Error("Local search needs same, a 12..64 px template, percent >=95 and tolerance <=32.");
    if (r.match === "changed" && !readOnly) throw Error("changed is only a wait condition, never a trigger or input postcondition.");
    if (r.match !== "changed" && r.percent !== undefined && r.percent < (r.match === "same" ? 90 : 70))
      throw Error("Use at least 90% for a reference patch or 70% for a color.");
  };
  return spec.steps.map(s => {
    validate(s.expect, s.action === "wait");
    if (s.action === "wait") {
      if (s.when) throw Error("A visual wait only takes expect.");
      return { expect: s.expect };
    }
    if (!spec.anchor || !s.when) throw Error("Visual input needs a fixed anchor and a when condition.");
    if (s.expect.search_px || s.expect.within || (s.when.search_px && s.action !== "click")) throw Error("Relocation is only for a wait or click trigger. Keep the result fixed.");
    if ((s.when.match === "shape" || s.when.match === "semantic") && (s.action !== "click" || spec.steps.length !== 1 || !s.expect.match.startsWith("#") ||
        (s.expect.percent ?? 90)<90 || (s.expect.tolerance ?? 18)>24))
      throw Error("Use a single shape or semantic click with a separate fixed colour confirmation.");
    validate(s.when, false);
    if (isDeepStrictEqual(s.when, s.expect)) throw Error("An input must have a different expected state.");
    return { action: s.action === "click" ? { action: "click" } : { action: "press", key: "Space" }, when: s.when, expect: s.expect,
      ...(spec.active ? {active:true as const} : {}) };
  });
}

function layout(view: ComputerResult, target: WindowTarget, frame?: WindowFrame) {
  const { state: s, captured, granularity, observation_id: id } = view.details;
  if (!s || view.details.status !== "observed" || !id || id !== frame?.observation_id || !captured?.image || captured.ui || granularity !== "image" ||
      s.pid !== target.pid || s.window_id !== target.window_id || typeof s.window_title !== "string" || typeof s.capture_id !== "string" || !s.capture_id)
    throw Error("A current, capture-bound Windows image Read is required.");
  return captureLayout(s, target, frame.size);
}

/** Compare metadata only. Frames from an observer never become observations with input authority. */
export function captureLayout(s: Record<string, unknown>, target: WindowTarget, size: WindowFrame["size"]) {
  if (s.pid !== target.pid || s.window_id !== target.window_id || typeof s.window_title !== "string") throw Error("Visual source changed.");
  const width = s.screenshot_width, height = s.screenshot_height;
  const bounds = screenRect(s.window_bounds), desktop = shellDesktop(s.virtual_desktop);
  if (!bounds || desktop.status !== "sampled" || !desktop.desktop_id || desktop.on_current_desktop !== true ||
      typeof width !== "number" || typeof height !== "number" || ![width,height].every(n => Number.isSafeInteger(n) && n >= 8 && n <= 2048))
    throw Error("Read the current desktop window at up to 2048 pixels on its long edge.");
  return { title: s.window_title, desktop: desktop.desktop_id, bounds, width, height, originalWidth: s.screenshot_original_width,
    originalHeight: s.screenshot_original_height, scale: s.scale_factor, cap: size };
}
const overlaps = (a: PixelBox, b: PixelBox) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const inside = (b: PixelBox, f: {width:number; height:number}) => b.x + b.width <= f.width && b.y + b.height <= f.height;
const centre = (r: PixelBox) => ({ x: r.x + Math.floor(r.width / 2), y: r.y + Math.floor(r.height / 2) });

/** Constant areas of flat background must not authorize a click. Require real spatial contrast. */
function textured(base: PixelFrame, rect: PixelBox): boolean {
  const { data, width } = base;
  let sum = 0, squares = 0;
  for (let y = rect.y; y < rect.y + rect.height; y++) for (let x = rect.x; x < rect.x + rect.width; x++) {
    const p = (width * y + x) * 4;
    const luma = (data[p] * 3 + data[p + 1] * 6 + data[p + 2]) / 10;
    sum += luma; squares += luma * luma;
  }
  const n = rect.width * rect.height;
  return squares / n - (sum / n) ** 2 >= 16 ** 2;
}

/** Compare only the named patch against unannotated pixels. No OCR, UI tree, file or model access. */
function matches(base: PixelFrame, now: PixelFrame, rule: Rule): boolean {
  const { x, y, width, height, match, tolerance = 18 } = rule;
  const color = match.startsWith("#") ? Buffer.from(match.slice(1), "hex") : undefined;
  const required = rule.percent ?? (color ? 90 : match === "same" ? 98 : 15);
  const a = color ?? base.data, b = now.data;
  let count = 0;
  for (let row = y; row < y + height; row++) for (let col = x; col < x + width; col++) {
    const p = (row * now.width + col) * 4, q = color ? 0 : p;
    if (b[p+3] !== 255 || (!color && a[q+3] !== 255)) throw Error("Transparent pixels cannot decide a visual flow.");
    const close = Math.abs(b[p]-a[q]) <= tolerance && Math.abs(b[p+1]-a[q+1]) <= tolerance && Math.abs(b[p+2]-a[q+2]) <= tolerance;
    if (match === "changed" ? !close : close) count++;
  }
  return count * 100 >= required * width * height;
}

/** A fixed-coordinate, same-layout visual loop. The initial raw frame is a reference, not input authority. */
export class VisualFlow {
  private constructor(private readonly target: WindowTarget, private readonly geometry: ReturnType<typeof layout>, private readonly matcher: PixelMatcher) {}
  get size() { return this.geometry.cap; }
  private epoch?: string;
  /** Kept only during a single explicitly active click. Never returned to the model. */
  acceptsActive(proof: string | undefined, verifying: boolean) {
    if (!proof) return false;
    if (verifying) return !!this.epoch && proof.split(":")[0] === this.epoch.split(":")[0];
    this.epoch ??= proof;
    return this.epoch === proof;
  }
  static async prepare(view: ComputerResult, target: WindowTarget, frame: WindowFrame | undefined, spec: VisualSpec, pin?: SemanticPin) {
    if (!frame) throw Error("The original image is unavailable; read the window with image again.");
    const geometry = layout(view, target, frame);
    const flow = new VisualFlow(target, geometry, await PixelMatcher.prepare(frame.png, geometry, spec, pin));
    flow.matcher.remember(view.details.state!.capture_id as string);
    return flow;
  }
  async sample(view: ComputerResult, frame: WindowFrame | undefined, tick: FlowTick<VisualStep>): Promise<FlowReply | { action: Action }> {
    try {
      if (!frame || !isDeepStrictEqual(layout(view, this.target, frame), this.geometry)) return stop("Window, desktop or image geometry changed.");
      const capture = view.details.state!.capture_id as string;
      const decision = await this.matcher.sample(frame.png, tick, capture);
      if (!("point" in decision)) return decision;
      const binding = { window_ref: view.details.window_ref!, observation_id: frame.observation_id, delivery_mode: "background" as const };
      if (tick.step.action?.action === "click") return {action: { ...binding, action:"click", ...decision.point,
        ...(tick.step.active ? {delivery_mode:"foreground" as const} : {}) }};
      if (tick.step.action?.action === "press" && tick.step.action.key === "Space") return {action: { ...binding, action:"key", key:"space" }};
      return stop("Unsupported visual input.");
    } catch { return stop("Missing or invalid visual evidence."); }
  }
}

const stop = (reason: string): FlowReply => ({state:"stop", reason});
async function decode(png: Buffer, geometry: {width:number; height:number}) {
  const pixels = await decodeFrame(png);
  if (pixels.width !== geometry.width || pixels.height !== geometry.height || pixels.data.length !== pixels.width * pixels.height * 4)
    throw Error("Image geometry changed.");
  return pixels;
}

/** Shared pixel-only decision. The owner of the image, not this matcher, authorizes and maps the input. */
export class PixelMatcher {
  private readonly seen = new Set<string>();
  private readonly searches = new Map<Rule, LocalTemplate | ShapeLocator>();
  private constructor(private readonly baseline: PixelFrame, private readonly anchor?: PixelBox, private readonly pin?: SemanticPin) {}
  remember(id: string) { this.seen.add(id); }
  static async prepare(png: Buffer, size: {width:number; height:number}, spec: VisualSpec, pin?: SemanticPin) {
    if (![size.width, size.height].every(n => Number.isSafeInteger(n) && n >= 8 && n <= 2048)) throw Error("Unsupported frame size.");
    const base = await decode(png, size);
    const matcher = new PixelMatcher(base, spec.anchor, pin);
    if (spec.anchor && (!inside(spec.anchor, base) || !textured(base, spec.anchor))) throw Error("Choose a visible, high-contrast anchor inside the image.");
    for (const step of spec.steps) for (const rule of [step.when, step.expect]) {
      if (!rule) continue;
      if (!inside(rule, base)) throw Error("Visual rectangle outside the image.");
      const r = rule.search_px ?? 0;
      const area = rule.within ?? { x:rule.x-r, y:rule.y-r, width:rule.width+2*r, height:rule.height+2*r };
      if (spec.anchor && overlaps(area, spec.anchor)) throw Error("Keep the anchor separate from monitored regions, including search margins.");
      if (rule === step.when && rule.match === "same" && !textured(base, rule)) throw Error("A template trigger needs a distinctive pattern.");
      if (r || rule.within) {
        if (rule === step.when && overlaps(area, step.expect)) throw Error("Keep the result outside the search area.");
        if (rule.within && rule === step.when && matches(base, base, step.expect)) throw Error("Result already present before visual tracking.");
        if (rule.match === "semantic") {
          if (!pin || performance.now()>=pin.expires || !isDeepStrictEqual(pin.when,rule) || !inside(area,base) ||
              rule.x<area.x || rule.y<area.y || rule.x+rule.width>area.x+area.width || rule.y+rule.height>area.y+area.height)
            throw Error("No bound semantic observation.");
        } else matcher.searches.set(rule, rule.within ? new ShapeLocator(base, rule, rule.within) : new LocalTemplate(base, rule));
      }
    }
    return matcher;
  }
  async sample(png: Buffer, tick: FlowTick<VisualStep>, id: string): Promise<FlowReply | { point: { x:number; y:number } }> {
    if (!id || this.seen.has(id)) return stop("No new capture id.");
    this.remember(id);
    try {
      const base = this.baseline, now = await decode(png, base);
      if (this.anchor && !matches(base, now, { ...this.anchor, match:"same", tolerance:12, percent:99 })) return stop("Visual anchor changed.");
      const { step, phase } = tick;
      if (phase !== "verify" && matches(base, now, step.expect)) return stop("Expected pixels already present. No input sent.");
      const rule = phase === "verify" ? step.expect : step.when;
      if (rule?.match === "semantic") {
        // Reserve the entire final capture/dispatch budget inside the ticket lifetime.
        if (!this.pin || performance.now()+250>=this.pin.expires || !isDeepStrictEqual(this.pin.when,rule) || !this.anchor ||
            step.action?.action!=="click" || !rule.within) return stop("Semantic ticket expired or changed.");
        // OCR can be expensive. Check EVERY pixel of the original scope, including the reference,
        // competitors and whitespace. Never let a cached recognition authorize a changed frame.
        const {x,y,width,height}=rule.within;
        for (let row=y;row<y+height;row++) {
          const start=(row*now.width+x)*4, end=start+width*4;
          if (!base.data.subarray(start,end).equals(now.data.subarray(start,end))) return stop("Semantic search area changed. Nothing sent.");
        }
        const point=centre(rule);
        if (phase==="ready")return {state:"matched",location:point};
        if (phase!=="send" || !sameLocation(tick.locked,point)) return stop("Semantic target not locked.");
        return {point};
      }
      if (rule?.search_px || rule?.within) {
        const hit = this.searches.get(rule)?.locate(now);
        if (!hit || hit.kind === "budget") return stop("Local search exceeded its budget.");
        if (hit.kind === "ambiguous") return stop("More than one visual target; inspect the window.");
        if (hit.kind === "missing") return phase === "send" ? stop("Visual target lost before dispatch.") : {state:"pending"};
        const c = centre(rule), { point } = hit;
        if (Math.max(Math.abs(c.x-point.x), Math.abs(c.y-point.y)) < (rule.min_shift_px ?? 0))
          return phase === "send" ? stop("Visual displacement changed before dispatch.") : {state:"pending"};
        if (phase !== "send") return { state:"matched", location:point };
        if (!this.anchor || step.action?.action !== "click" || !tick.locked || !sameLocation(tick.locked, point))
          return stop("Target moved after readiness. No click sent.");
        return { point: {x:point.x, y:point.y} };
      }
      if (phase === "verify") return { state: matches(base, now, step.expect) ? "matched" : "pending" };
      if (!this.anchor || !step.when) return stop("Missing visual guard.");
      const point = centre(step.when);
      // A high aggregate match must not authorize a click on a covered or changed centre pixel.
      const centreOK = step.action?.action !== "click" || matches(base, now, { ...step.when, ...point, width:1, height:1, percent:100 });
      if (!centreOK || !matches(base, now, step.when)) return phase === "send" ? stop("Trigger changed before dispatch.") : {state:"pending"};
      if (phase === "ready") return {state:"matched"};
      return { point };
    } catch { return stop("Missing or invalid visual evidence."); }
  }
}
