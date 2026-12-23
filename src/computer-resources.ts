import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { routeRequest, runRoute, type RouteReceipt } from "./window-route.ts";
import { parseComputerAddress, computerSource, displaySource, viewportSource, ADDRESS_KINDS, NAME, type ComputerAddress } from "./computer-address.ts";
import { clipViewport, pngSize, viewportImage, viewportImageSize, viewportPoint, viewportRect, windowPoint, VIEWPORT_CAP, type Viewport } from "./viewport.ts";
import { FULL_RESOLUTION } from "./cua-image-settings.ts";
import { WATCH_DEFAULTS } from "./watch.ts";
import type { PixelBox, PixelFrame } from "./pixel-diff.ts";
import { scrollMotion, type ScrollMotion, type WheelIntent } from "./scroll-motion.ts";
import type { QuickAction, QuickBinding, QuickPageRequest, QuickPageResult, QuickPoint, QuickResult } from "./quick-commands.ts";
import { isDeepStrictEqual } from "node:util";
import { shellDesktop } from "./shell-desktop.ts";
import { ShortAddresses, SHORT_REFERENCE } from "./short-addresses.ts";
import { parseComputerViews } from "./computer-views.ts";
import { WindowFlows, flowRequest, type FlowReceipt } from "./window-flow.ts";
import { popupRequest, type PopupReceipt } from "./windows-popup.ts";
import { NativeFlow, nativeWorkflowProof } from "./native-flow.ts";
import { WorkflowMemory,workflowRequest,instantiate,surface,fingerprint,verifiedRun,type Blueprint,type WorkflowMatch } from "./workflow.ts";
import { draftRequest, type DraftReceipt } from "./verified-draft.ts";
import { nativeWriter } from "./auto-draft.ts";
import { OutputWatches, outputRequest, type OutputReceipt } from "./output-watch.ts";
import { captureLayout, movesTarget, PixelMatcher, VisualFlow } from "./visual-flow.ts";
import { detectShapes, visionRequest, type VisionReport } from "./visual-shape.ts";
import { locateSemantic } from "./visual-semantic.ts";
import { SemanticPins, parseFind } from "./visual-query.ts";
import { WindowsInk } from "./vision-ocr.ts";
import { PreviewScan, ScanReader, scanRequest, type ScanItem } from "./visual-scan.ts";
import { RegionObserver } from "./visual-memory.ts";
import { waitForVisual, wakeRequest, type WakeReport } from "./visual-wake.ts";
import { senseRequest, VisualSense, type SenseGrab, type SenseReport } from "./visual-sense.ts";
import { listRequest,readVisualList,type ListReport } from "./visual-list.ts";
import { ListLease } from "./list-lease.ts";
import { PlanningStream, type Projection, type StreamPlan } from "./stream-plan.ts";
import type { PageFrame } from "./web-geometry.ts";
import { checkedName, type ProcessHealth } from "./machine-host.ts";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { basename, dirname, resolve } from "node:path";
import type { ComputerSession, ComputerResult, ComputerMode, Action, Content } from "./session.ts";
import { parseWindowManagement, type WindowManagementCommand } from "./window-management.ts";
import { validateWebAction, validateWebLaunch, type WebAction } from "./web-browser.ts";
import { compareCaptures, diffDom, diffIsEmpty, diffUi, type Capture, type StateDiff } from "./successor.ts";
import { changeCrops, changeOverview, decodeFrame, diffFrames, MOST_CHANGED, type DiffContext } from "./pixel-diff.ts";
import type { WindowFrame } from "./session.ts";
import { webContentTop, type UiCaptureOptions, type UiElement, type UiResource } from "./ui-resources.ts";
import { displayMode } from "./display-mode.ts";
import { isSemanticAction } from "./semantic-actions.ts";
import type { ActivityKind, DesktopAction, DesktopActivityStatus } from "./desktop-activity.ts";
import { inheritPreview, lastImage, previewSource } from "./desktop-activity-preview.ts";
import { accessibleName, ariaRole, checkedState, isVisible, nativeAriaSnapshot, nativeSelector, queryNative, suggestLocator, uniqueNativeLocator, type ParsedSelector } from "./native-locator.ts";

/** The machine this extension runs on, by its address name. */
export const LOCAL_MACHINE = "local";
/** How to use a machine address: the same on every machine. */
export function machineGuide(source: string): string[] {
  return [`Search ${source}/windows for its windows and ${source}/apps for its installed apps; Read ${source}/displays for its displays and ${source}/display/primary for its main display (computer_display changes its resolution).`,
    `Give ${source} to computer_open, computer_files, computer_clipboard and computer_record; Delete it to release it.`];
}
/** A rejected request whose validation completed before native dispatch. */
export class ComputerRequestError extends Error {}

function afterDispatchError(result: ComputerResult, error: unknown): ComputerResult {
  const attempts = result.details.action_attempts;
  if (!attempts?.length) throw error;
  const validation = error instanceof ComputerRequestError;
  return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true,
    details: { status: validation ? "refused" : "unknown", mode: result.details.mode, window_ref: result.details.window_ref,
      state: { code: validation ? "COMPUTER_INVALID_REQUEST" : "COMPUTER_UNKNOWN" }, action_attempts: attempts } };
}
/** Every screen zone of the machine's shared sandbox is taken; nothing of this agent stayed in the sandbox. */
export class SandboxFullError extends Error {
  constructor(readonly agents: number) {
    super(`The shared sandbox already has ${agents} agents working in it, its limit.`);
  }
}
/**
 * The images that show a diff's pixel change, recorded on the diff: when most of the window changed, the whole window
 * after the action; otherwise an overview of the window with the listed areas outlined and numbered, then a before and
 * an after crop of each of the first areas.
 */
async function cropImages(before: Buffer, after: Buffer, diff: StateDiff, source?: ComputerResult): Promise<ComputerResult["content"]> {
  const pixels = diff.pixels;
  if (!pixels?.box || pixels.size_changed) return [];
  const image = (png: Buffer) => ({ type: "image" as const, data: png.toString("base64"), mimeType: "image/png" });
  // A navigation replaces the page even when the old and new pages look alike, so it gets the whole page too.
  if (pixels.share >= MOST_CHANGED || diff.page?.url) {
    pixels.full = true;
    if (diff.page?.url) pixels.navigated = true;
    return [inheritPreview(image(after), source)];
  }
  const [overview, cropped] = await Promise.all([changeOverview(after, pixels).catch(() => undefined), changeCrops(before, after, pixels).catch(() => [])]);
  if (overview) pixels.overview = true;
  pixels.crops = cropped.map(item => ({ ...item.region, scale: item.scale }));
  return [...(overview ? [inheritPreview(image(overview), source)] : []),
    ...cropped.flatMap(item => [image(item.before), inheritPreview(image(item.after), source)])];
}
/** Detail of a rectangle of a window comes from a viewport; a display observation keeps its region view. */
const WINDOW_REGION = "A window has no region view: make a viewport of that rectangle with computer_view, which shows it at the window's own resolution. Read the viewport, add ocr for its text, and act at points of its image.";
/** Web content up to this far above its topmost element still counts as page, for the page's own margin. */
const PAGE_MARGIN = 12;
/**
 * What a pixel comparison of a window knows about the action: its input point in the input observation's pixels,
 * and in a browser window where its web page starts, so changes wholly above it count as browser chrome. A window
 * whose web content starts in its upper half is treated as a browser; an app with a web view lower down is not.
 */
function diffContext(ui: UiResource | undefined, image: { width: number; height: number } | undefined, focus: InputPoint | undefined): DiffContext {
  const top = webContentTop(ui);
  const start = top === undefined ? undefined : Math.max(0, top - PAGE_MARGIN);
  const page = image && start !== undefined && start > 0 && start < image.height / 2 ? { x: 0, y: start, width: image.width, height: image.height - start } : undefined;
  return { ...(focus ? { focus } : {}), ...(page ? { page } : {}) };
}
/**
 * Where an input command lands in its observation's pixels: the end of a drag, the last pointed event of a timeline,
 * its point, or the centre of its ref. Undefined for input without a place, such as keys to the focused element.
 */
function inputFocus(command: Record<string, unknown>, ui: UiResource | undefined, hint: string | undefined): InputPoint | undefined {
  const point = (x: unknown, y: unknown) => typeof x === "number" && typeof y === "number" ? { x, y } : undefined;
  const events = Array.isArray(command.events) ? (command.events as { x?: unknown; y?: unknown }[]).filter(event => point(event.x, event.y)) : [];
  const box = hint ? ui?.elements.find(element => element.hint === hint)?.bounds.window_image : undefined;
  return point(command.to_x, command.to_y) ?? (events.length ? point(events.at(-1)!.x, events.at(-1)!.y) : undefined) ?? point(command.x, command.y)
    ?? (box ? { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } : undefined);
}
function commandObject(value: string): Record<string, unknown> {
  try { return object(JSON.parse(value)); }
  catch { throw new ComputerRequestError("Use one valid JSON command object."); }
}

/** Native actions that take a Playwright locator or JSON target. */
const NATIVE_LOCATOR_ACTIONS = ["click", "double_click", "right_click", "hover", "type_text", "key", "hotkey", "scroll", "invoke", "select", "set_value", "check", "uncheck"];
/** A point in pixels of a window's latest image, or in CSS pixels of a browser page. */
export interface InputPoint { x: number; y: number }
/** One typed input on a window, built by a computer_* input tool; the window decides which backend runs it. */
export interface InputPlan {
  /** The tool's action for refusals, such as click. */
  label: string;
  /** A ref of the window's latest Read (a native ref such as 1:a, a page ref such as e12) or a Playwright locator. */
  target?: string;
  point?: InputPoint;
  /** drag: where it ends. */
  end?: { target?: string; point?: InputPoint };
  /** Browser windows: page (CSS pixels of the page, the default) or window (pixels of the window's latest image). */
  space?: "page" | "window";
  /** Click only: the page-image that supplies this point's coordinates. */
  frameId?: string;
  /** Private one-use comparison proof. Never accepted from a tool argument. */
  senseProof?: string;
  /** The native command without its target, or why native windows cannot run it. */
  native: Record<string, unknown> | string;
  /** The Playwright action without its target, or why browser pages cannot run it. */
  web: Record<string, unknown> | string;
  /** Internal: send input to the window, after UI Automation could not carry the action on its target. */
  real?: boolean;
  /** Native windows: take the focus for this action and hand it back afterwards; without it input goes to the window in the background. */
  foreground?: boolean;
  /** Suppress image attachments only for positively matched native wheel movement. */
  motionOnly?: boolean;
  /** Runs after this one is delivered, such as Enter after typing. */
  then?: InputPlan;
}
/** Native actions a target carries through UI Automation: a click runs the element's Invoke, Toggle, SelectionItem or ExpandCollapse pattern, a scroll its scroll pattern. */
const STRUCTURAL = ["click", "check", "uncheck", "scroll"];
/** Native actions that only a locator target runs; a ref of the latest Read becomes the locator of its element. */
const LOCATOR_ONLY = ["check", "uncheck"];
/** What a target string is: a native ref of a window Read (1:a), a page ref of a DOM Read (e12, f1e3), or a Playwright locator. */
export function refKind(target: unknown): "hint" | "page" | "locator" | undefined {
  if (typeof target !== "string") return undefined;
  return /^[0-9a-z]+:[a-z]+$/.test(target) ? "hint" : /^(?:f\d+)?e\d+$/.test(target) ? "page" : "locator";
}
/** Playwright verbs with a different native name. */
const LOCATOR_VERBS: Record<string, string> = { fill: "set_value", dblclick: "double_click" };
/**
 * What follows an action: the successor with its change list. `explicit` overrides the defaults that skip it.
 * `frame` holds the window's pixels before the action, when the input observation had them.
 */
interface FollowUp { successor: boolean; explicit: boolean; frame?: WindowFrame;
  wheel?: WheelIntent; motionOnly?: boolean; wheelRevision?:string;
  /** Where the input landed, in the input observation's pixels; the pixel change list puts areas near it first. */
  focus?: InputPoint;
  /** A Playwright screenshot of the page before a page action, in CSS pixels, for its pixel change list. */
  page?: Buffer;
  /** The window's session, resolved before the action: a failed action can make the session forget the window. */
  session?: ComputerSession;
  /** The viewport the input went to, in the window's full-resolution pixels: the pixel comparison covers only it. */
  viewport?: PixelBox }
/** How long a native successor keeps looking for a change before reporting that nothing changed. */
const SETTLE_MS = 300;
/**
 * How long a native successor waits for a changing window to show two identical captures in a row. The captures
 * follow each other without a pause: each takes about 35 ms, so an animation still differs between them.
 */
const STEADY_MS = 1_000;
/** What an observation shows: a window, or one machine's display (display references are per machine; each has a primary). */
type ObservationTarget = { window_ref: string; display?: never; machine?: never } | { display: string; machine: string; window_ref?: never };
/** How many retired observations a session remembers to name their window's current one. */
const RETIRED_LIMIT = 256;
/** Whether an observation is a page's DOM snapshot or a native capture of a window or display. */
const observationKind = (result: ComputerResult) => result.details.dom ? "dom" : "native";
const sameTarget = (a: ObservationTarget, b: ObservationTarget) => a.window_ref === b.window_ref && a.display === b.display && a.machine === b.machine;
/** Where a request runs: the session that issued its reference, with that session's machine and sandbox. */
interface Owner { session: ComputerSession; machine: string; sandbox?: string }
/** The machine and sandbox a receipt names. */
type Place = { machine: string; sandbox?: string };
interface Snapshot { target: ObservationTarget; result: ComputerResult; displayedImage?: boolean }
/** Full resolution does not imply a UI walk. Keep an image-only baseline image-only through input and settling. */
const inputGranularity = (snapshot?: Snapshot) => snapshot?.result.details.granularity === "image" ? "image" : "full";
/** A running sandbox with its own guest session. */
export interface OpenedSandbox {
  ref: string;
  session: ComputerSession;
  describe(source: string): string;
  /** Release the guest session and destroy the sandbox. */
  close(): Promise<void>;
  /** The machine whose Windows hosts this sandbox; undefined for this host. */
  machine?: string;
}
/** Start a Windows Sandbox for open_sandbox, or an isolated agent session for open_session; validation errors are reported before any host work. */
export type SandboxFactory = (cwd: string, command: Record<string, unknown>, signal?: AbortSignal, machine?: string) => Promise<OpenedSandbox>;
/** Another machine's desktop, driven over SSH by its own session. */
export interface OpenedMachine {
  /** Its configured name, which is also its address. */
  ref: string;
  session: ComputerSession;
  describe(source: string): string;
  /** Release the remote session and everything it started on that machine, reporting what was released. */
  close(): Promise<ComputerResult>;
}
/** Start a configured machine by name; unknown names refuse before any SSH work. */
export type MachineFactory = (cwd: string, name: string, signal?: AbortSignal) => Promise<OpenedMachine>;
const text = (result: ComputerResult) => result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
/** A cleanup that threw: what it released is unknown. */
const failure = (error: unknown, mode: ComputerMode): ComputerResult => ({ content: [{ type: "text", text: `Cleanup failed; what it released is unknown: ${error instanceof Error ? error.message : error}` }],
  details: { status: "unknown", mode } });
/** One result for a release of several parts, each with its own outcome; any unknown part leaves the whole release unknown. */
function report(mode: ComputerMode, parts: readonly (readonly [string | undefined, ComputerResult])[], heading?: string): ComputerResult {
  const unknown = parts.some(([, result]) => result.details.status === "unknown");
  // Keep each part's message, not the JSON projection a session appends after it: one result shows one message.
  const lines = parts.map(([source, result]) => (source ? `${source}: ` : "") + text(result).split("\n{", 1)[0]);
  return { content: [{ type: "text", text: [...(heading ? [heading] : []), ...lines].join("\n") }], details: { status: unknown ? "unknown" : "closed", mode } };
}
/**
 * The target of an open command: an installed app by name, or an executable by absolute Windows path with
 * up to 32 command-line arguments (YOLO only, checked by the session). debugging starts it with WebView2 remote
 * debugging in its environment.
 */
function openTarget(command: Record<string, unknown>, where: string): string | { path: string; args: string[]; debugging?: boolean } {
  if (command.path === undefined) {
    only(command, ["action", "app"]);
    if (typeof command.app !== "string" || !command.app.trim()) throw new ComputerRequestError(`Open needs an app name installed ${where}, or path and args.`);
    return command.app;
  }
  only(command, ["action", "path", "args", "debugging"]);
  if (command.debugging !== undefined && typeof command.debugging !== "boolean") throw new ComputerRequestError("debugging must be true or false.");
  if (typeof command.path !== "string" || !/^[A-Za-z]:\\.+\.exe$/i.test(command.path)) throw new ComputerRequestError("path must be an absolute Windows path to an .exe, for example C:\\Tools\\app.exe.");
  const args = command.args ?? [];
  if (!Array.isArray(args) || args.length > 32 || args.some(arg => typeof arg !== "string" || arg.length > 8192)) throw new ComputerRequestError("args must be up to 32 strings.");
  return { path: command.path, args: args as string[], ...(command.debugging ? { debugging: true } : {}) };
}
/** Browser operations that need no element of a snapshot: computer_browser runs them on a browser window. */
export const PAGE_ACTIONS = ["navigate", "back", "forward", "reload", "wait_load", "new_tab", "switch_tab", "close_tab", "dialog", "upload", "wait_download", "cancel_download", "evaluate"];
/** The Delete option that kills the process of a hung window the session opened instead of asking it to close. */
export const FORCE = "?force=true";
const FILE_ACTIONS = ["put", "get", "files", "clipboard_read", "clipboard_write", "record_start", "record_stop", "audio_record"];

/** Choose only a bounded category. The action's arguments are never activity metadata. */
function activityKind(action: unknown): ActivityKind {
  switch (action) {
    case "click": case "double_click": case "right_click": case "select": return "click";
    case "drag": return "drag";
    case "scroll": return "scroll";
    case "hover": return "move_pointer";
    case "type": case "type_text": case "set_value": return "type";
    case "press": case "key": case "submit": case "hotkey": return "key";
    case "wait_for": case "verify": return "wait";
    case "open": case "open_sandbox": case "open_session": case "open_browser": return "open";
    case "attach_browser": return "browser";
    case "clipboard_read": case "clipboard_write": return "clipboard";
    case "put": case "get": case "files": return "files";
    case "audio_record": case "record_start": case "record_stop": return "record";
    case "resize": case "webview2_debugging": return "manage";
    default: return "other";
  }
}

const usesPage = (plan: InputPlan, browser: boolean, viewport: boolean): boolean => browser && !viewport &&
  (plan.frameId !== undefined || (plan.space !== "window" && refKind(plan.target) !== "hint"));
/** Speech in a WAV file as text, with faster-whisper run through uv on the agent's own machine. */
async function transcribe(wav: string): Promise<{ text: string; language: string; segments: { start: number; end: number; text: string }[] }> {
  const script = fileURLToPath(new URL("../scripts/transcribe.py", import.meta.url));
  const { stdout } = await promisify(execFile)("uv", ["run", "-q", "--with", "faster-whisper", "--with", "av<16", "python", script, wav], { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })
    .catch((error: Error) => { throw new ComputerRequestError(`Transcription failed (needs uv and network on first use): ${error.message.slice(0, 400)}`); });
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}
/**
 * Move files between the workspace and the session's own folder on the controlled machine, and use its clipboard.
 * put copies a workspace file in, get copies one out, files lists the folder; closing the session removes it.
 * clipboard_read/clipboard_write are explicit YOLO-only calls on the clipboard the user also uses.
 */
async function fileCommand(session: ComputerSession, command: Record<string, unknown>, cwd: string, mode: ComputerMode): Promise<ComputerResult> {
  if (!session.host) throw new ComputerRequestError("This desktop has no owned file folder.");
  const host = session.host;
  const local = (value: unknown, field: string) => {
    if (typeof value !== "string" || !value.trim()) throw new ComputerRequestError(`${command.action} needs ${field}: a workspace file path.`);
    return resolve(cwd, value);
  };
  const done = (text: string, state: Record<string, unknown>): ComputerResult => ({ content: [{ type: "text", text }], details: { status: "delivered", mode, state } });
  // A session result's text is its summary, then its native JSON; added lines join the summary so every receipt shows them.
  const said = (result: ComputerResult, ...lines: string[]): ComputerResult => {
    const [first, ...rest] = result.content;
    if (first?.type !== "text") return { ...result, content: [...lines.map(line => ({ type: "text" as const, text: line })), ...result.content] };
    const cut = first.text.indexOf("\n{");
    const summary = cut < 0 ? first.text : first.text.slice(0, cut);
    return { ...result, content: [{ ...first, text: [summary, ...lines].join("\n") + (cut < 0 ? "" : first.text.slice(cut)) }, ...rest] };
  };
  try {
    if (command.action === "clipboard_read") {
      only(command, ["action", "image"]);
      if (command.image !== undefined && typeof command.image !== "boolean") throw new ComputerRequestError("clipboard_read image must be true or false.");
      return await session.clipboardRead(command.image === true);
    }
    if (command.action === "clipboard_write") {
      only(command, ["action", "text", "image"]);
      if ((command.text === undefined) === (command.image === undefined)) throw new ComputerRequestError("clipboard_write needs exactly one of text or image (a workspace image path).");
      if (command.text !== undefined) {
        if (typeof command.text !== "string") throw new ComputerRequestError("clipboard_write text must be a string.");
        return await session.clipboardWrite({ text: command.text });
      }
      const from = local(command.image, "image");
      return await session.clipboardWrite({ imagePath: await host.put(checkedName(`clipboard-${basename(from)}`), await readFile(from)) });
    }
    if (command.action === "record_start") {
      only(command, ["action", "seconds"]);
      if (!Number.isSafeInteger(command.seconds) || (command.seconds as number) < 1 || (command.seconds as number) > 600) throw new ComputerRequestError("record_start needs seconds: 1..600.");
      return await session.recordStart(command.seconds as number);
    }
    if (command.action === "record_stop") {
      only(command, ["action", "to"]);
      const stopped = await session.recordStop();
      if (command.to === undefined || stopped.details.status !== "delivered") return stopped;
      const to = local(command.to, "to");
      const bytes = await host.get(String(stopped.details.state!.name));
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, bytes);
      return said(stopped, `Fetched it (${bytes.length} bytes) into ${to}.`);
    }
    if (command.action === "audio_record") {
      only(command, ["action", "seconds", "to", "transcribe"]);
      if (!Number.isSafeInteger(command.seconds) || (command.seconds as number) < 1 || (command.seconds as number) > 300) throw new ComputerRequestError("audio_record needs seconds: 1..300.");
      if (command.transcribe !== undefined && typeof command.transcribe !== "boolean") throw new ComputerRequestError("transcribe must be true or false.");
      const recorded = await session.recordAudio(command.seconds as number);
      if (recorded.details.status !== "delivered") return recorded;
      const name = String(recorded.details.state!.name);
      const to = command.to === undefined ? undefined : local(command.to, "to");
      if (!to && !command.transcribe) return recorded;
      const bytes = await host.get(name);
      const wav = to ?? resolve(cwd, ".tmp", `pi-${name}`);
      await mkdir(dirname(wav), { recursive: true });
      await writeFile(wav, bytes);
      const fetched = to ? [`Fetched it (${bytes.length} bytes) into ${to}.`] : [];
      if (!command.transcribe) return said(recorded, ...fetched);
      const transcript = await transcribe(wav).finally(() => to ? undefined : rm(wav, { force: true }));
      const heard = said(recorded, ...fetched, `Transcript (faster-whisper on this machine; can be wrong): ${transcript.text || "(no speech)"}`);
      return { ...heard, details: { ...heard.details, state: { ...heard.details.state, transcript } } };
    }
    if (command.action === "files") {
      only(command, ["action"]);
      const folder = await host.files();
      const files = await host.list();
      return done(`Session folder ${folder.windows}: ${files.length ? files.map(file => `${file.name} (${file.bytes} bytes)`).join(", ") : "empty"}. Apps on that machine can open and save files there.`, { folder: folder.windows, files });
    }
    if (command.action === "put") {
      only(command, ["action", "name", "from"]);
      const from = local(command.from, "from");
      const path = await host.put(checkedName(String(command.name ?? basename(from))), await readFile(from));
      return done(`Put ${from} as ${path}.`, { path });
    }
    only(command, ["action", "name", "to"]);
    const to = local(command.to, "to");
    const bytes = await host.get(checkedName(String(command.name)));
    await mkdir(dirname(to), { recursive: true });
    await writeFile(to, bytes);
    return done(`Got ${command.name} (${bytes.length} bytes) into ${to}.`, { path: to, bytes: bytes.length });
  } catch (error) {
    if (error instanceof ComputerRequestError) throw error;
    throw new ComputerRequestError(`File ${command.action} failed: ${error instanceof Error ? error.message : error}`);
  }
}
const unresponsive = (health: ProcessHealth) => `The app ${health.name} (pid ${health.pid}) is not responding; it uses ${health.memory_mb} MB memory. Capture and input cannot recover a hung app: wait and read again, or close it.`;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ComputerRequestError("Use a JSON command object.");
  return value as Record<string, unknown>;
}
function only(value: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(value).some(key => !fields.includes(key))) throw new ComputerRequestError("Command contains unsupported fields.");
}

interface Sensing {
  ref:string; origin:string; page:boolean; session:ComputerSession; job:AbortController;
  observer:VisualSense; grab:SenseGrab; valid:()=>boolean; checking:boolean;
  lastId?:string; started?:number; since:number; staged?:boolean;
}

/** Addressable projections of one ComputerSession. Cached descriptors never acquire native pixels. */
export class ComputerResources {
  private readonly snapshots = new Map<string, Snapshot>();
  /** Observations that were replaced or spent, newest last, so a Read of one can name its window's current one. */
  private readonly retired = new Map<string, { target: ObservationTarget; kind: ReturnType<typeof observationKind> }>();
  /** Each window's latest observed UI, the baseline of its next `changes` Read. Outlives the observation's input authority. */
  private readonly lastUi = new Map<string, { observation_id: string; ui: UiResource }>();
  /** Installed apps by opaque reference, each with the machine that listed it. */
  private readonly apps = new Map<string, { machine: string; id: string }>();
  private readonly sandboxes = new Map<string, OpenedSandbox>();
  private readonly sandboxWork = new Map<string, { summary: string; startedAt: number }>();

  private readonly flows = new WindowFlows();
  lists?:ListLease;
  enableLists(){
    if(!this.fast || this.lists)throw Error("List trial unavailable");
    return this.lists=new ListLease();
  }
  listGrantTarget(address:string){
    const a=this.address(address);
    if(this.getMode()!=="yolo" || a.kind!=="window" || this.remoteWindow(a.ref) || this.routes.size || this.recognizing ||
       this.drafts.size || this.flows.pending().length || this.local?.listTarget(a.ref)!=="existing")return;
    return a.ref;
  }
  workflows?:WorkflowMemory;
  enableWorkflows(){
    if(!this.fast || this.workflows)throw Error("Workflows unavailable");
    this.workflows=new WorkflowMemory();
  }
  private sensing?:Sensing;
  stream?:PlanningStream;
  pace?:import("./computer-pace.ts").ComputerPace;
  history?:import("./visual-history.ts").VisualHistory;
  progress?:import("./visual-progress.ts").VisualProgress;
  pipelineStats?:(sample:NonNullable<FlowReceipt["pipeline"]>)=>void;
  private readonly streamImages=new WeakSet<AbortController>();
  private requestIndex=0;
  private providerWait?:number;
  providerWaiting(active:boolean) {
    this.providerWait=active?++this.requestIndex:undefined;
    this.sensing?.observer.providerPhase(this.providerWait);
  }
  private readonly routes = new Map<string, AbortController>();
  private readonly routeOwner = new AsyncLocalStorage<AbortController>();
  private readonly drafts = new Map<string, AbortController>();
  private readonly outputs = new OutputWatches();
  private readonly pins = new SemanticPins();
  private readonly ink = new WindowsInk();
  private recognizing?: AbortController;
  /** A monitor or relocation flow spends its grounding Read. Events never authorize coordinates or keys. */
  private readonly needsRead = new Set<string>();
  private checkFresh(ref: string) {
    if (this.needsRead.has(ref)) throw new ComputerRequestError("The earlier view was retired. Read the window again before input.");
  }
  /** A displayed page image is a frame, not a DOM observation. At most one per browser, three overall. */
  private readonly visualFrames = new Map<string, { window: string; frame: PageFrame; png: Buffer }>();
  private flowEpoch = 0;
  private inputCycle = 0;
  /** Stop, mode changes and aborts spend old input authority. A guarded desktop
   * also retires observations when the agent settles, before resetting its pulse. */
  revokeInput(keepBlueprints=false) {
    if(!keepBlueprints || this.local?.desktopStopped){this.workflows?.clear();this.history?.clear();}
    this.inputCycle++;
    for (const ref of this.local?.revokeInput() ?? []) {
      this.retireWindow(ref);
      this.needsRead.add(ref);
      this.lastUi.delete(ref);
    }
    return this.cancelFlows();
  }
  finishTurn(aborted:boolean) {
    return aborted || this.local?.guardsDesktop ? this.revokeInput(!aborted) : this.cancelFlows();
  }
  private checkCycle(cycle:number) {
    if(cycle!==this.inputCycle)throw new ComputerRequestError("Input was interrupted. Stop; obtain a fresh observation after resume.");
  }
  cancelFlows(clear = false) {
    this.flowEpoch++; // Invalidate a start still resolving the observation's owner.
    this.stream?.discard();this.lists?.clear();this.pace?.interrupt();
    this.local?.cancelPopups();
    this.recognizing?.abort(); this.pins.clear(); this.ink.close();
    for (const draft of this.drafts.values()) draft.abort();
    for (const job of this.routes.values()) job.abort();
    this.providerWaiting(false);
    const monitor=this.sensing;
    return Promise.all([this.flows.cancelAll(clear), this.outputs.cancelAll(clear),
      ...(monitor?[this.releaseSense(monitor,true)]:[])]).then(() => {});
  }

  /** A runtime reload tears down all owned sessions, not just tool registrations. */
  reloadBusy(){
    return !!(this.sensing || this.recognizing || this.routes.size || this.drafts.size || this.lists?.armed ||
      this.opening.size || this.starting.size || this.machines.size || this.closingSessions.size || this.sandboxes.size ||
      this.unconfirmedAgentCleanup || this.local?.reloadBusy() || this.pendingWork().length);
  }

  /** Current resources, not the native runtime itself, hold the agent awake. */
  pendingWork() {
    const sessions = new Set([this.local, ...[...this.machines.values()].map(item => item.session),
      ...[...this.sandboxes.values()].map(item => item.session), ...this.closingSessions]);
    const sandboxes = [...this.sandboxWork.values()].map(work => ({ kind: "computer" as const, ...work, state: "open" as const, wakes: false as const }));
    const sense=this.sensing?.observer.running?[{kind:"computer" as const, summary:"Read-only change monitor",startedAt:this.sensing.since,state:"open" as const,wakes:false as const}]:[];
    return [...sandboxes, ...sense, ...this.flows.pending(), ...this.outputs.pending(), ...[...sessions].flatMap(session => session?.pendingBrowsers() ?? [])];
  }
  /** Started remote machines by name. The local machine is the session getSession returns. */
  private readonly machines = new Map<string, OpenedMachine>();
  /** Remote machines still starting, so concurrent first uses share one start. */
  private readonly starting = new Map<string, Promise<OpenedMachine>>();
  /** Sandbox launches and machine starts still in progress; a cancelled one finishes its own cleanup before it settles. */
  private readonly opening = new Set<Promise<unknown>>();
  /** Short aliases of this run's long addresses (computer:<machine>/w3qk). */
  private readonly shorts = new ShortAddresses();
  /** Window names the agent gave, with the window's title when it was named. */
  private readonly names = new Map<string, { window_ref: string; title: string }>();
  /** Window titles from the latest window listings, for naming by title and for listing names. */
  private readonly titles = new Map<string, string>();
  /** Viewports the agent made, by their long address (computer:window/<ref>/<name>). */
  private readonly viewports = new Map<string, Viewport>();
  /** This machine's session once started; reference checks need it synchronously. */
  private local?: ComputerSession;
  /** A released session left a YOLO profile whose process/port could not be confirmed closed. */
  private unconfirmedAgentCleanup = false;
  /** Sessions being released remain visible to the Safe-mode guard until cleanup settles. */
  private readonly closingSessions = new Set<ComputerSession>();

  /** Give an installed app of one machine an opaque reference; paths themselves are not session references. */
  private appRef(machine: string, id: string): string {
    let ref = [...this.apps].find(([, app]) => app.machine === machine && app.id === id)?.[0];
    if (!ref) { ref = randomUUID(); this.apps.set(ref, { machine, id }); }
    return ref;
  }
  constructor(private readonly getSession: (cwd: string) => Promise<ComputerSession>,
    private readonly closeSession: () => Promise<ComputerResult>, private readonly openSandbox?: SandboxFactory,
    private readonly startMachine?: MachineFactory, private readonly getMode: () => ComputerMode = () => "yolo",
    readonly fast = process.env.PI_COMPUTER_USE_FAST === "1") {}

  private openHost(name: string): ComputerSession | undefined {
    return name === LOCAL_MACHINE ? this.local : this.machines.get(name)?.session;
  }

  async startDesktopActivity(machine: string, cwd: string, intent: string, signal?: AbortSignal): Promise<DesktopActivityStatus> {
    return (await this.machineSession(cwd, machine, signal)).beginDesktopActivity(intent, signal);
  }

  async endDesktopActivity(machine: string): Promise<DesktopActivityStatus> {
    if (machine === LOCAL_MACHINE) await this.cancelFlows();
    return this.openHost(machine)?.desktopActivity?.end("completed") ?? Promise.resolve("inactive");
  }

  async interruptDesktopActivities(): Promise<void> {
    const sessions = [this.local, ...[...this.machines.values()].map(machine => machine.session)];
    await Promise.all(sessions.map(session => session?.desktopActivity?.end("interrupted")));
  }

  /** Presentation uses the operation's own host, never provisions another one. */
  private async activity<T extends ComputerResult | undefined>(address: ComputerAddress, place: Place | undefined, kind: ActivityKind,
    signal: AbortSignal | undefined, run: () => Promise<T>, route: "native" | "page" | "auto" | "separate_desktop" = "native", noInput = false,
    options: { eligible?: boolean; connect?: boolean; anchor?: boolean } = {}): Promise<T> {
    const host = place && this.openHost(place.machine);
    const activity = host?.desktopActivity;
    if (!host || !activity || !place) return run();
    const ref = address.kind === "window" || address.kind === "viewport" ? address.ref
      : address.kind === "observation" ? this.snapshots.get(address.ref)?.target.window_ref : undefined;
    const location: DesktopAction["location"] = place.sandbox || route === "separate_desktop" ? "separate_desktop"
      : route === "page" || (route === "auto" && ref !== undefined && host.isBrowserWindow(ref)) ? "browser" : "desktop";
    const eligible = options.eligible ?? !["files", "clipboard", "other"].includes(kind);
    // Discovery, display Read and app launch connect before presentation on first use.
    // After losing a persistent publisher, admit the next eligible desktop operation on its replacement.
    if ((options.connect || activity.needsReconnect) && eligible && location === "desktop") await host.connectDesktopActivity(signal);
    const window = location === "desktop" && ref !== undefined ? host.desktopActivityWindow(ref) : undefined;
    const delivery = noInput ? "none" : place.sandbox || location === "browser" ? "direct" : "unknown";
    return activity.run({ kind, location, delivery, ...(window ? { window } : {}) }, signal, run,
      error => error instanceof ComputerRequestError, { eligible, observedWindow: options.anchor ? result => {
        const target = result.details.window_ref;
        return target && !result.details.dom ? host.desktopActivityWindow(target) : undefined;
      } : undefined, caption: result => {
        const target = result.details.window_ref ?? ref;
        return target && !result.details.dom ? host.desktopActivityCaption(target, result) : undefined;
      }, preview: result => {
        const image = lastImage(result);
        if (!image) return undefined;
        const source = previewSource(image);
        const target = location === "desktop" && source && !result.details.dom ? host.desktopActivityWindow(source) : undefined;
        return target && ["observed", "delivered"].includes(result.details.status) ? { image, target } : null;
      } });
  }

  /** Whether this run has an agent browser with a YOLO debugging port, including one still launching. */
  hasUnapprovedAgentBrowser(): boolean {
    return this.unconfirmedAgentCleanup || !!this.local?.hasUnapprovedAgentBrowser() ||
      [...this.closingSessions].some(session => session.hasUnapprovedAgentBrowser()) ||
      [...this.sandboxes.values(), ...this.machines.values()].some(environment => environment.session.hasUnapprovedAgentBrowser());
  }
  /**
   * The session that issued a reference, with its machine. Nothing falls back to this machine: a reference that no
   * session of this computer use holds is refused before anything is sent.
   */
  private async owner(cwd: string, holds: (session: ComputerSession) => boolean, unknown: string): Promise<Owner> {
    for (const sandbox of this.sandboxes.values())
      if (holds(sandbox.session)) return { session: sandbox.session, machine: sandbox.machine ?? LOCAL_MACHINE, sandbox: sandbox.ref };
    for (const [machine, opened] of this.machines) if (holds(opened.session)) return { session: opened.session, machine };
    const local = this.local = await this.getSession(cwd);
    if (holds(local)) return { session: local, machine: LOCAL_MACHINE };
    throw new ComputerRequestError(`${unknown} No machine or sandbox of this computer use holds it, so nothing was sent.`);
  }
  /** Whether any started session of this computer use still holds a window reference. */
  private holdsWindow(ref: string): boolean {
    return [...this.sandboxes.values(), ...this.machines.values()].some(environment => environment.session.hasWindow(ref)) || !!this.local?.hasWindow(ref);
  }
  /** Give a window a name; one name per window, and a name of a live window is not taken over. */
  private nameWindow(name: unknown, ref: string): ComputerResult {
    if (typeof name !== "string" || !NAME.test(name) || ADDRESS_KINDS.has(name) || name === LOCAL_MACHINE || this.machines.has(name))
      throw new ComputerRequestError("as is a name of 1-32 lowercase letters, digits, - or _ that starts with a letter and is not an address word (session, window, machine, ...) or a machine name.");
    const held = this.names.get(name);
    if (held && held.window_ref !== ref && this.holdsWindow(held.window_ref))
      throw new ComputerRequestError(`computer:${name} already names ${computerSource("window", held.window_ref)}${held.title ? ` (${held.title})` : ""}. Choose another name.`);
    for (const [other, entry] of this.names) if (entry.window_ref === ref) this.names.delete(other);
    const title = this.titles.get(ref) ?? "";
    this.names.set(name, { window_ref: ref, title });
    return { content: [{ type: "text", text: `computer:${name} now names ${computerSource("window", ref)}${title ? ` (${title})` : ""}. Use it wherever this window's address goes; it stops resolving when the window closes.` }],
      details: { status: "delivered", mode: this.getMode(), window_ref: ref } };
  }
  /**
   * Parse an address the agent sent: a long one, a short alias issued in this run (computer:<machine>/w3qk, with the
   * observation options of the long form), or a window name (computer:game). Stale aliases and names refuse.
   */
  address(source: string): ComputerAddress {
    if (!source.startsWith("computer:")) return requireComputerAddress(source);
    const at = source.indexOf("?");
    const base = at < 0 ? source : source.slice(0, at), query = at < 0 ? "" : source.slice(at);
    const segments = base.slice(9).split("/");
    if (segments.length === 1 && !ADDRESS_KINDS.has(segments[0]) && NAME.test(segments[0])) {
      if (query) throw new ComputerRequestError("A window name takes no options.");
      const entry = this.names.get(segments[0]);
      if (!entry) throw new ComputerRequestError(`No window is named ${segments[0]}. Name a window with computer_window name first; Read computer:session for the current names.`);
      if (!this.holdsWindow(entry.window_ref)) {
        this.names.delete(segments[0]);
        throw new ComputerRequestError(`computer:${segments[0]} named a window that has closed or was released${entry.title ? ` (${entry.title})` : ""}. Search the machine's windows again and name the new one.`);
      }
      return requireComputerAddress(computerSource("window", entry.window_ref));
    }
    // A viewport of a named window: computer:game/pano. Window names never take a machine's name.
    if (segments.length === 2 && this.names.has(segments[0])) {
      if (query) throw new ComputerRequestError("A viewport address takes no options.");
      // Resolving the name refuses a window that has closed.
      this.address(`computer:${segments[0]}`);
      if (!NAME.test(segments[1])) throw new ComputerRequestError("A viewport name is 1-32 lowercase letters, digits, - or _ and starts with a letter.");
      return requireComputerAddress(viewportSource(this.names.get(segments[0])!.window_ref, segments[1]));
    }
    // A short window address, or a viewport of one: computer:<machine>/w3qk or computer:<machine>/w3qk/pano.
    if ((segments.length === 2 || segments.length === 3) && !ADDRESS_KINDS.has(segments[0]) && SHORT_REFERENCE.test(segments[1])) {
      let long: string;
      try { long = this.shorts.resolve(segments[0], segments[1]); }
      catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
      if (segments.length === 3 && (query || !long.startsWith("computer:window/"))) throw new ComputerRequestError("Only a window address takes a viewport name after it.");
      return requireComputerAddress(long + (segments.length === 3 ? `/${segments[2]}` : query));
    }
    return requireComputerAddress(source);
  }
  /** Replace the long addresses in text shown to the agent with this run's short aliases. */
  shorten(text: string): string {
    return this.shorts.shorten(text, (kind, ref) => this.place(requireComputerAddress(computerSource(kind, ref)))?.machine);
  }
  /**
   * What a person calls the thing an address points at: its machine and, for a window, the title its last listing
   * gave. For display only: it never throws, issues no alias and starts no native work, so an address from an
   * earlier run or a window that is gone simply has no name.
   */
  describe(source: string): { machine?: string; title?: string } | undefined {
    try {
      const address = this.address(source);
      const place = this.place(address);
      const title = address.kind === "window" || address.kind === "viewport" ? this.titles.get(address.ref) : undefined;
      return place || title ? { ...(place ? { machine: place.machine } : {}), ...(title ? { title } : {}) } : undefined;
    } catch { return undefined; }
  }
  /** The owner of a window, or of one machine's display. */
  private async route(cwd: string, target: ObservationTarget, signal?: AbortSignal): Promise<Owner> {
    if (target.window_ref !== undefined) {
      const reservation = this.routes.get(target.window_ref) ?? this.routes.get("*quick*");
      if ((reservation && this.routeOwner.getStore()!==reservation) || this.flows.busy(target.window_ref) || this.drafts.has(target.window_ref))
        throw new ComputerRequestError("This window is running a window flow. Wait or cancel it before using the window.");
      return this.owner(cwd, session => session.hasWindow(target.window_ref), "Unknown or closed window reference. Search computer:machine/<name>/windows again.");
    }
    // That machine's session refuses a display reference it did not list, after its own mode check, without native work.
    return { session: await this.machineSession(cwd, target.machine, signal), machine: target.machine };
  }
  /** The owner of a window, display, observation or sequence address. */
  private async routeAddress(cwd: string, address: ComputerAddress, signal?: AbortSignal): Promise<Owner> {
    if (address.kind === "window" || address.kind === "viewport") return this.route(cwd, { window_ref: address.ref }, signal);
    if (address.kind === "display") return this.route(cwd, { display: address.ref, machine: address.machine }, signal);
    if (address.kind === "observation") return this.route(cwd, this.snapshot(address.ref).target, signal);
    if (address.kind === "sequence")
      return this.owner(cwd, session => session.hasSequence(address.ref), "Sequence is unavailable or evicted. Capture again; sequences do not survive reload or close.");
    throw new ComputerRequestError("This address names no window, display, observation or sequence.");
  }
  /** The machine and sandbox an address runs on, found without starting anything; none for the whole session. */
  private place(address: ComputerAddress): Place | undefined {
    const holder = (holds: (session: ComputerSession) => boolean): Place => {
      for (const sandbox of this.sandboxes.values()) if (holds(sandbox.session)) return { machine: sandbox.machine ?? LOCAL_MACHINE, sandbox: sandbox.ref };
      for (const [machine, opened] of this.machines) if (holds(opened.session)) return { machine };
      return { machine: LOCAL_MACHINE };
    };
    switch (address.kind) {
      case "session": return undefined;
      case "machine": return { machine: address.ref };
      case "display": return { machine: address.machine };
      case "app": { const app = this.apps.get(address.ref); return app && { machine: app.machine }; }
      case "sandbox": { const sandbox = this.sandboxes.get(address.ref); return sandbox && { machine: sandbox.machine ?? LOCAL_MACHINE, sandbox: sandbox.ref }; }
      case "sequence": return holder(session => session.hasSequence(address.ref));
      case "window": case "viewport": return holder(session => session.hasWindow(address.ref));
      case "observation": {
        const target = this.snapshots.get(address.ref)?.target;
        return !target ? undefined : target.machine !== undefined ? { machine: target.machine } : holder(session => session.hasWindow(target.window_ref!));
      }
    }
  }
  /** Name the machine (and sandbox) a request ran on in its receipt. */
  private stamp(place: Place | undefined, result: ComputerResult): ComputerResult {
    return place && result.details.machine === undefined
      ? { ...result, details: { ...result.details, machine: place.machine, ...(place.sandbox ? { sandbox: place.sandbox } : {}) } } : result;
  }
  /** The session of a window, or of one machine's display. */
  private async sessionFor(cwd: string, target: ObservationTarget, signal?: AbortSignal): Promise<ComputerSession> {
    return (await this.route(cwd, target, signal)).session;
  }
  /** A configured remote machine, started on its first use. */
  private async machine(cwd: string, name: string, signal?: AbortSignal): Promise<OpenedMachine> {
    const open = this.machines.get(name);
    if (open) return open;
    if (!this.startMachine) throw new ComputerRequestError("Other machines are not available in this runtime.");
    let start = this.starting.get(name);
    if (!start) {
      start = this.launch(this.startMachine(cwd, name, signal), signal).then(machine => { this.machines.set(name, machine); return machine; })
        .finally(() => this.starting.delete(name));
      this.starting.set(name, start);
    }
    return start;
  }
  /** The session of a machine by name: this one's, or a remote one's started on first use. */
  private async machineSession(cwd: string, name: string, signal?: AbortSignal): Promise<ComputerSession> {
    return name === LOCAL_MACHINE ? (this.local = await this.getSession(cwd)) : (await this.machine(cwd, name, signal)).session;
  }
  /** Forget a released session's observations, and the display observations of its machine. */
  private forget(session: ComputerSession, machine?: string): void {
    for (const [id, entry] of this.snapshots)
      if (entry.target.window_ref !== undefined ? session.hasWindow(entry.target.window_ref) : entry.target.machine === machine) this.retire(id);
  }
  /**
   * Release one machine: its sandboxes and sessions, then its own session with its browsers and file folder. The
   * result lists each released part and how its cleanup ended.
   */
  private async closeMachine(name: string): Promise<ComputerResult> {
    if (name === LOCAL_MACHINE) { this.workflows?.clear(); this.visualFrames.clear(); this.needsRead.clear(); await this.cancelFlows(true); }
    await this.openHost(name)?.desktopActivity?.end("interrupted");
    const sandboxes = [...this.sandboxes.values()].filter(sandbox => (sandbox.machine ?? LOCAL_MACHINE) === name);
    const parts = await Promise.all(sandboxes.map(sandbox => this.closeSandbox(sandbox).then(result => [computerSource("sandbox", sandbox.ref), result] as const,
      error => [computerSource("sandbox", sandbox.ref), failure(error, this.getMode())] as const)));
    let own: ComputerResult;
    if (name === LOCAL_MACHINE) {
      for (const [id, entry] of this.snapshots)
        if (entry.target.window_ref !== undefined ? !this.remoteWindow(entry.target.window_ref) : entry.target.machine === LOCAL_MACHINE) this.retire(id);
      own = await this.closeSession().catch(error => failure(error, this.getMode()));
      if (this.local?.hasUnapprovedAgentBrowser()) this.unconfirmedAgentCleanup = true;
    } else {
      const machine = this.machines.get(name);
      if (!machine) return report(this.getMode(), [], `${computerSource("machine", name)} was not started.`);
      this.closingSessions.add(machine.session);
      this.machines.delete(name);
      this.forget(machine.session, name);
      try { own = await machine.close().catch(error => failure(error, this.getMode())); }
      finally {
        if (machine.session.hasUnapprovedAgentBrowser()) this.unconfirmedAgentCleanup = true;
        this.closingSessions.delete(machine.session);
      }
    }
    for (const [ref, app] of this.apps) if (app.machine === name) this.apps.delete(ref);
    return report(this.getMode(), [...parts, [computerSource("machine", name), own]]);
  }
  /** Whether a remote machine or a sandbox issued this window reference. */
  private remoteWindow(ref: string): boolean {
    return [...this.sandboxes.values(), ...this.machines.values()].some(environment => environment.session.hasWindow(ref));
  }
  /** Run one launch so session close and Pi shutdown can wait for it; a launch cancelled after success is undone. */
  private async launch<T extends { close(): Promise<unknown> }>(start: Promise<T>, signal?: AbortSignal): Promise<T> {
    this.opening.add(start);
    let opened: T;
    try { opened = await start; } finally { this.opening.delete(start); }
    // Nobody will receive the address of something finished after cancellation, so undo it.
    if (signal?.aborted) { await opened.close(); throw new Error("Cancelled; nothing was kept."); }
    return opened;
  }
  private async startSandbox(cwd: string, command: Record<string, unknown>, signal?: AbortSignal, machine?: string): Promise<ComputerResult> {
    if (!this.openSandbox) throw new ComputerRequestError("Sandboxes are not available in this runtime.");
    let sandbox: OpenedSandbox;
    try { sandbox = await this.launch(this.openSandbox(cwd, command, signal, machine), signal); }
    catch (error) {
      if (!(error instanceof SandboxFullError)) throw error;
      // With every zone taken the agent works on the machine's own desktop, which starts on first use of its address.
      const desktop = computerSource("machine", machine ?? LOCAL_MACHINE);
      return { content: [{ type: "text", text: [`Sandbox full: ${error.message} Each agent there gets its own part of the sandbox screen, and smaller parts would not fit most apps.`,
        `This session works on the machine's main desktop instead: ${desktop}. Other people and agents may use that desktop too.`,
        ...(command.import !== undefined || command.export !== undefined ? ["The requested folders are not shared into anything: use them at their host paths."] : []),
        ...machineGuide(desktop)].join("\n") }],
        details: { status: "delivered", mode: this.getMode(), machine: machine ?? LOCAL_MACHINE } };
    }
    this.sandboxes.set(sandbox.ref, sandbox);
    this.sandboxWork.set(sandbox.ref, { summary: command.action === "open_session" ? "Isolated session" : "Sandbox", startedAt: Date.now() });
    const source = computerSource("sandbox", sandbox.ref);
    return { content: [{ type: "text", text: `${command.action === "open_session" ? "Isolated session" : "Sandbox"} ready: ${source}\n${sandbox.describe(source)}` }],
      details: { status: "delivered", mode: this.getMode(), sandbox_ref: sandbox.ref } };
  }
  private sandbox(ref: string): OpenedSandbox {
    const sandbox = this.sandboxes.get(ref);
    if (!sandbox) throw new ComputerRequestError("Sandbox reference expired. It was closed or this session was released.");
    return sandbox;
  }
  private async closeSandbox(sandbox: OpenedSandbox): Promise<ComputerResult> {
    this.closingSessions.add(sandbox.session);
    this.sandboxes.delete(sandbox.ref);
    this.forget(sandbox.session);
    try { await sandbox.close(); }
    catch (error) { if (sandbox.session.hasUnapprovedAgentBrowser()) this.unconfirmedAgentCleanup = true; throw error; }
    finally { this.closingSessions.delete(sandbox.session); this.sandboxWork.delete(sandbox.ref); }
    return { content: [{ type: "text", text: `Sandbox ${computerSource("sandbox", sandbox.ref)} destroyed. Its windows and observations are gone.` }],
      details: { status: "closed", mode: this.getMode(), sandbox_ref: sandbox.ref } };
  }
  /**
   * Release every machine, sandbox and isolated session this computer session started, the local machine included;
   * used by computer:session close and when Pi shuts down. The result lists each part and how its cleanup ended.
   */
  async closeAll(): Promise<ComputerResult> {
    await this.cancelFlows(true);
    await Promise.allSettled([...this.opening]);
    const names = [...new Set([...this.machines.keys(), ...[...this.sandboxes.values()].map(sandbox => sandbox.machine ?? LOCAL_MACHINE)])].filter(name => name !== LOCAL_MACHINE);
    const results = await Promise.all([...names.map(name => this.closeMachine(name)), this.closeMachine(LOCAL_MACHINE)]);
    this.snapshots.clear();
    this.retired.clear();
    this.apps.clear();
    return report(this.getMode(), results.map(result => [undefined, result]), "Computer use released. Application documents were not closed or saved.");
  }

  private snapshot(id: string): Snapshot {
    const entry = this.snapshots.get(id);
    if (entry) return entry;
    const retired = this.retired.get(id);
    const current = retired && [...this.snapshots].find(([, item]) => sameTarget(item.target, retired.target) && observationKind(item.result) === retired.kind)?.[0];
    if (current) throw new ComputerRequestError(`This observation is no longer current; its window's current one is ${computerSource("observation", current)}. Use that address, or Read the window again.`);
    throw new ComputerRequestError("Observation reference expired. Read a new window/display overview.");
  }
  /** Drop an observation, remembering its window and kind so a later Read of it can name the window's current one. */
  private retire(id: string): void {
    const entry = this.snapshots.get(id);
    this.snapshots.delete(id);
    if (!entry) return;
    this.retired.delete(id);
    this.retired.set(id, { target: entry.target, kind: observationKind(entry.result) });
    if (this.retired.size > RETIRED_LIMIT) this.retired.delete(this.retired.keys().next().value!);
  }
  /** Forget a window's observations: all of them, or only its DOM snapshots or only its native captures, which a Read of the other kind keeps. */
  private retireWindow(ref: string, kind?: "dom" | "native"): void {
    this.pins.clear(ref);
    for (const [id, kept] of this.visualFrames) if (kept.window === ref) this.visualFrames.delete(id);
    for (const [id, entry] of this.snapshots) if (entry.target.window_ref === ref && (!kind || observationKind(entry.result) === kind)) this.retire(id);
  }
  private remember(target: ObservationTarget, result: ComputerResult, displayedImage = false): ComputerResult {
    const id = result.details.observation_id ?? result.details.agent_image?.image_id;
    // A delivered DOM action carries the page's next snapshot, which becomes the current observation.
    const observed = result.details.status === "observed" || result.details.status === "delivered" && result.details.dom !== undefined;
    if (!observed || typeof id !== "string") return result;
    // A window keeps one DOM snapshot and one native capture: a new one replaces only the earlier one of its kind.
    for (const [old, entry] of this.snapshots) if (sameTarget(entry.target, target) && observationKind(entry.result) === observationKind(result)) this.retire(old);
    this.snapshots.set(id, { target, result, displayedImage });
    if (target.window_ref !== undefined && result.details.ui) {
      this.lastUi.delete(target.window_ref);
      this.lastUi.set(target.window_ref, { observation_id: id, ui: result.details.ui });
      while (this.lastUi.size > 64) this.lastUi.delete(this.lastUi.keys().next().value!);
    }
    // Match the backend's small pixel-retention window; eviction never renews references.
    while (this.snapshots.size > 3) this.retire(this.snapshots.keys().next().value!);
    return result;
  }

  /** Whether an observation address is still current for input. Other addresses grant none. */
  grantsAuthority(address: ComputerAddress): boolean {
    return address.kind === "observation" && this.snapshots.has(address.ref);
  }
  /** Resolve an editor's readonly descriptor without native acquisition or target refresh. */
  descriptor(address: ComputerAddress): string {
    if (address.kind === "observation") {
      const snapshot = this.snapshot(address.ref);
      const source = snapshot.target.window_ref !== undefined ? computerSource("window", snapshot.target.window_ref)
        : displaySource(snapshot.target.machine!, snapshot.target.display!);
      return `# Computer observation\nSource: ${source}\nObservation: ${computerSource("observation", address.ref)}\n` +
        (snapshot.result.details.dom ? "Playwright DOM snapshot. Its refs are targets for the computer_* input tools on its window; Read element:crop|highlight,<ref> or image for page pixels. Search filters this snapshot."
          : snapshot.target.window_ref !== undefined ? "Its refs are targets for the computer_* input tools on its window until input spends them."
          : "Display observation is readonly and grants no input authority.");
    }
    if (address.kind === "sandbox") return this.sandbox(address.ref).describe(address.source);
    if (address.kind === "machine") {
      const remote = this.machines.get(address.ref);
      if (remote) return remote.describe(address.source);
      return [`# Machine ${address.ref}`, `Address: ${address.source}`, ...machineGuide(address.source)].join("\n");
    }
    if (address.kind === "session") {
      const machines = [LOCAL_MACHINE, ...this.machines.keys()].map(name => `- ${computerSource("machine", name)}`);
      // Names whose window closed disappear from the list and stop resolving.
      for (const [name, entry] of this.names) if (!this.holdsWindow(entry.window_ref)) this.names.delete(name);
      const names = [...this.names].map(([name, entry]) => `- computer:${name} → ${computerSource("window", entry.window_ref)}${entry.title ? ` | ${entry.title}` : ""}`);
      for (const [key, viewport] of this.viewports) if (!this.holdsWindow(viewport.window_ref)) this.viewports.delete(key);
      const viewports = [...this.viewports.values()].map(viewport => `- ${viewportSource(viewport.window_ref, viewport.name)}: ${viewport.rect.width}x${viewport.rect.height} at ${viewport.rect.x},${viewport.rect.y} in full-resolution window pixels`);
      const windows = [...this.titles].filter(([ref]) => this.holdsWindow(ref) && this.shorts.issued(computerSource("window", ref)))
        .map(([ref, title]) => `- ${computerSource("window", ref)} | ${title}`);
      const sandboxes = [...this.sandboxes.values()].map(sandbox => `- ${computerSource("sandbox", sandbox.ref)} on ${computerSource("machine", sandbox.machine ?? LOCAL_MACHINE)}`);
      return ["# Computer use", "Machines (computer:machine/local is this one; a machine configured under machines in ~/.pi/agent/computer-use.json or the project's .pi/computer-use.json starts on its first use). Every window, display, observation and sequence address belongs to the machine that issued it, and every receipt names that machine:",
        ...machines, ...(sandboxes.length ? ["Sandboxes and isolated sessions:", ...sandboxes] : []),
        ...(names.length ? ["Window names (computer_window name adds one):", ...names] : []),
        ...(viewports.length ? ["Viewports (computer_view makes, moves and resizes them; Delete removes one):", ...viewports] : []),
        ...(windows.length ? ["Windows listed so far:", ...windows] : []),
        "Delete this address to release every machine, browser, sandbox and session this computer use started; the result lists each part."].join("\n");
    }
    return `# Computer resource\nSource: ${address.source}\nUse Read to look, Search to discover, and the computer_* tools to act. No native capture occurred during descriptor resolution.`;
  }

  private isDomObservation(address: ComputerAddress): boolean {
    return address.kind === "observation" && this.snapshots.get(address.ref)?.result.details.dom !== undefined;
  }

  /** Acquire a requested native projection, or inspect one explicitly issued observation; the receipt names its machine. */
  async read(address: ComputerAddress, cwd: string, views?: readonly string[], signal?: AbortSignal): Promise<ComputerResult | undefined> {
    const cycle=this.inputCycle;
    const autoSense=views?.includes("sense");
    if(autoSense && views){
      if(this.local?.desktopStopped)throw new ComputerRequestError("human_stop: desktop input paused or stopped. Wait for resume, then read again.");
      const kind=views.includes("page-image")?"page":"window";
      if(!this.fast || address.kind!=="window" || this.remoteWindow(address.ref) || views.length!==2 ||
         (kind==="window" && !views.includes("image")) || !this.local?.quickTargets().some(t=>t.ref===address.ref && t.kind===kind) ||
         (this.sensing && this.sensing.ref!==address.ref))
        throw new ComputerRequestError("Use sense with exactly image or page-image on a local owned window.");
      views=views.filter(v=>v!=="sense");
    }
    const monitor=this.sensing;
    if(address.kind==="window" && monitor?.ref===address.ref){
      if(monitor.checking)throw new ComputerRequestError("A guarded comparison is already in progress.");
      await this.releaseSense(monitor,true);this.checkCycle(cycle);
    }
    if(autoSense && address.kind==="window"){
      // Reserve before the first asynchronous Read, not only after decoding its pixels.
      const ref=address.ref,job=this.reserveSensor(ref);
      if(this.stream && views?.includes("page-image"))this.streamImages.add(job);
      try {
        const result=await this.routeOwner.run(job,()=>this.read(address,cwd,views,signal));
        if(result?.details.status!=="observed")return result;
        if(job.signal.aborted || signal?.aborted || cycle!==this.inputCycle)throw Error("Interrupted");
        const d=result.details;
        const observation=d.page_frame?"frame:"+d.page_frame.id:computerSource("observation",d.observation_id??"");
        d.sense=await this.startSense(senseRequest({action:"start",observation}),cwd,signal,job);
        return result;
      }catch{
        this.retireWindow(ref);this.needsRead.add(ref);
        if(this.local?.desktopStopped)throw new ComputerRequestError("human_stop: desktop input paused during sensor setup. Wait for resume, then read again.");
        if(signal?.aborted || cycle!==this.inputCycle || job.signal.aborted)
          throw new ComputerRequestError("Sensor setup cancelled or permission changed. No input authorized.");
        throw new ComputerRequestError("Could not arm the requested sensor. No input authorized.");
      }finally{
        if(this.routes.get(ref)===job && this.sensing?.job!==job)this.routes.delete(ref);
      }
    }
    // On controlled browsers the default input addresses the page. In the trial, default Read matches it.
    // An explicit full/image/ui still means the native window, including the browser's own controls.
    if (this.fast && address.kind === "window" && !views?.length && (await this.routeAddress(cwd, address, signal)).session.isBrowserWindow(address.ref))
      views = ["dom"];
    const view = parseComputerViews(views);
    if (view.kind === "sequence") throw new ComputerRequestError("Read only looks; capture frames over time with computer_record action sequence.");
    const route = view.kind === "page-image" || view.kind === "dom" || this.isDomObservation(address) ||
      (address.kind === "window" && view.kind === "element" && (view.operation === "crop" || view.operation === "highlight"))
      ? "page" : "native";
    const windowRead = route === "native" && (address.kind === "window" && (view.kind === "overview" || view.kind === "state")
      || address.kind === "viewport" && view.kind === "overview");
    const displayRead = route === "native" && this.getMode() === "yolo" && !view.ocr &&
      (address.kind === "display" && view.kind === "overview" && Object.keys(view.capture).every(key => key === "maxLongEdge" || key === "scale") ||
        address.kind === "machine" && address.part === "displays" && !views?.length);
    if (displayRead && (address.kind === "display" || address.kind === "machine"))
      await this.machineSession(cwd, address.kind === "display" ? address.machine : address.ref, signal);
    return this.activity(address, this.place(address), "read", signal, async () => {
      this.checkCycle(cycle);
      const result=await this.look(address, cwd, views, view, signal);
      if(cycle!==this.inputCycle && (address.kind==="window" || address.kind==="viewport")) {
        this.retireWindow(address.ref);this.needsRead.add(address.ref);
        this.checkCycle(cycle);
      }
      return result;
    }, route, true,
      { eligible: windowRead || displayRead, connect: displayRead, anchor: windowRead });
  }
  /** Capture frames of a window or display over time for computer_record; the sequence address then takes frame Reads. */
  sequence(address: ComputerAddress, cwd: string, views: readonly string[], signal?: AbortSignal): Promise<ComputerResult | undefined> {
    const view = parseComputerViews(views);
    if (view.kind !== "sequence") throw new ComputerRequestError("computer_record sequence takes sequence options only.");
    return this.activity(address, this.place(address), "record", signal, () => this.look(address, cwd, views, view, signal), "native", true);
  }
  private async look(address: ComputerAddress, cwd: string, views: readonly string[] | undefined,
    view: ReturnType<typeof parseComputerViews>, signal?: AbortSignal): Promise<ComputerResult | undefined> {
    const place = this.place(address);
    const result = await this.readAddress(address, cwd, views, view, signal);
    if (address.kind === "window" && result?.details.status === "observed" && !this.flows.busy(address.ref) &&
        (view.kind === "dom" || view.kind === "page-image" || (view.kind === "overview" && !view.changes && result.details.captured?.image)))
      this.needsRead.delete(address.ref);
    return result && this.stamp(place, result);
  }
  private async readAddress(address: ComputerAddress, cwd: string, views: readonly string[] | undefined,
    view: ReturnType<typeof parseComputerViews>, signal?: AbortSignal): Promise<ComputerResult | undefined> {
    if (view.kind === "page-image") {
      if (address.kind !== "window") throw new ComputerRequestError("page-image needs the address of a browser window opened or attached with computer_open.");
      const { session } = await this.routeAddress(cwd, address, signal);
      const reservation=this.routeOwner.getStore();
      const result = await session.observePageFrame(address.ref, signal,!!reservation && this.streamImages.has(reservation));
      const frame = result.details.page_frame, image = result.content.find(c => c.type === "image");
      if (this.fast && session === this.local && frame && image?.type === "image" && result.details.state?.visual_flow === true) {
        for (const [id, kept] of this.visualFrames) if (kept.window === address.ref) this.visualFrames.delete(id);
        this.visualFrames.set(frame.id, {window:address.ref, frame, png:Buffer.from(image.data,"base64")});
        while (this.visualFrames.size > 3) this.visualFrames.delete(this.visualFrames.keys().next().value!);
      }
      return result;
    }
    if (address.kind === "viewport") return this.readViewport(address, cwd, views, signal);
    if (address.kind !== "window" && address.kind !== "observation") {
      if (view.ocr) throw new ComputerRequestError("ocr reads a window, one of its observations or a viewport.");
      return this.readNative(address, cwd, views, view, signal);
    }
    const snapshot = address.kind === "observation" ? this.snapshots.get(address.ref) : undefined;
    const windowRef = address.kind === "window" ? address.ref : snapshot?.target.window_ref;
    if (view.kind === "region" && windowRef !== undefined) throw new ComputerRequestError(WINDOW_REGION);
    if (view.ocr && windowRef === undefined) throw new ComputerRequestError("ocr reads window observations; display observations have no kept overview pixels.");
    if (view.changes && address.kind !== "window") throw new ComputerRequestError("changes reads a window address: it takes a fresh capture and compares it with the window's previous observation.");
    const session = (await this.routeAddress(cwd, address, signal)).session;
    const baseline = view.changes && windowRef !== undefined ? this.lastUi.get(windowRef) : undefined;
    // The pixel baseline is the window's latest capture with pixels; the fresh capture keeps its overview size.
    const frame = view.changes && windowRef !== undefined && view.kind === "overview" && view.capture.granularity !== "ui" ? session.windowFrame(windowRef) : undefined;
    if (frame && view.kind === "overview" && view.capture.maxLongEdge === undefined && view.capture.scale === undefined) Object.assign(view.capture, frame.size);
    const target = windowRef === undefined ? undefined : session.windowTarget(windowRef);
    if (view.regions && windowRef === undefined) throw new ComputerRequestError("regions reads a window or one of its observations.");
    // An observation keeps its own capture: regions parses it without another native read.
    let result = view.regions && snapshot ? snapshot.result
      : await this.readNative(address, cwd, views, view, signal);
    // A window whose pixels cannot be captured still lists its UI changes, unless pixels were asked for explicitly.
    if (view.changes && view.kind === "overview" && result && result.details.status !== "observed" && !views?.some(item => item === "full" || item === "image"))
      result = await this.readNative(address, cwd, views, { ...view, capture: { ...view.capture, granularity: "ui" } }, signal);
    if (!result) return result;
    if (view.regions && result.details.status === "observed") {
      try { result = { ...result, details: { ...result.details, visual_regions: await session.visualRegions(windowRef!, result.details.observation_id!, signal) } }; }
      catch (error) { throw new ComputerRequestError(`Visual region detection failed: ${error instanceof Error ? error.message : error}`); }
    }
    if (view.aria && result.details.status === "observed" && result.details.ui) {
      try { result = { ...result, details: { ...result.details, aria: nativeAriaSnapshot(result.details.ui) } }; }
      catch (error) { throw new ComputerRequestError(`The aria snapshot could not be rendered: ${error instanceof Error ? error.message : error}`); }
    }
    if (view.changes && result.details.status === "observed") {
      const captured = session.windowFrame(windowRef!);
      const latest = frame && captured?.observation_id === result.details.observation_id ? captured : undefined;
      const earlier = latest ? await decodeFrame(frame!.png) : undefined;
      const diff = compareCaptures({ ui: baseline?.ui, frame: earlier }, { ui: result.details.ui, frame: latest ? await decodeFrame(latest.png) : undefined },
        diffContext(result.details.ui, earlier, undefined));
      if (!diff) return session.presentObservation(windowRef!, { ...result, details: { ...result.details, changes: { reason: "No earlier observation of this window in this session to compare with, so this is the full observation." } } }, signal);
      const since = baseline?.observation_id ?? frame!.observation_id;
      if (diff.pixels && frame!.observation_id !== since) diff.pixels.since = frame!.observation_id;
      // The change list replaces the full overview: only crops of the changed area are shown.
      const crops = latest ? await cropImages(frame!.png, latest.png, diff, result) : [];
      return session.presentObservation(windowRef!, { ...result, content: [...result.content.filter(block => block.type !== "image"), ...crops], details: { ...result.details, changes: { since, diff } } }, signal);
    }
    if (view.kind === "state" && result.details.status === "observed") {
      const health = await session.processHealth(target);
      return health ? { ...result, content: [...result.content, { type: "text", text: health.responding ? `Process ${health.name} (pid ${health.pid}) responds; ${health.memory_mb} MB memory, ${health.cpu_seconds} s CPU.` : unresponsive(health) }], details: { ...result.details, process: health } } : result;
    }
    if (result.details.status === "refused" || result.details.status === "unknown") {
      const health = await session.processHealth(target);
      return health && !health.responding ? { ...result, content: [...result.content, { type: "text", text: unresponsive(health) }], details: { ...result.details, process: health } } : result;
    }
    return view.ocr && windowRef !== undefined ? this.recognize(session, result, windowRef, signal) : result;
  }

  /** Add Windows OCR lines of an observation's unannotated overview pixels. */
  private async recognize(session: ComputerSession, result: ComputerResult, windowRef: string, signal?: AbortSignal): Promise<ComputerResult> {
    const id = result.details.observation_id;
    const image = id === undefined ? undefined : session.observationImage(windowRef, id);
    if (!image) throw new ComputerRequestError("This observation's unannotated pixels are no longer kept. Read the window with ocr again.");
    let lines;
    try { lines = await session.recognizeText(image, undefined, signal); }
    catch (error) { throw new ComputerRequestError(`Text recognition failed: ${error instanceof Error ? error.message : error}`); }
    const listing = lines.length ? lines.map(line => `- "${line.text}" at ${line.x},${line.y} ${line.width}x${line.height}`).join("\n") : "(no text found)";
    const header = `Windows OCR: ${lines.length} lines; boxes are in this observation's overview pixels. Recognised text can be wrong; confirm with pixels or UI before acting on it.`;
    return { ...result, content: [...result.content, { type: "text", text: `${header}\n${listing}` }], details: { ...result.details, text_lines: lines } };
  }

  private async readNative(address: ComputerAddress, cwd: string, views: readonly string[] | undefined, view: ReturnType<typeof parseComputerViews>, signal?: AbortSignal): Promise<ComputerResult | undefined> {
    if (address.kind === "machine") {
      if (views?.length) throw new ComputerRequestError("A machine address has no image views. Read a returned window or display address.");
      if (address.part === "windows" || address.part === "apps") throw new ComputerRequestError(`Search ${address.source} with a name or regex:<pattern>.`);
      const session = await this.machineSession(cwd, address.ref, signal);
      return address.part === "displays" ? session.displays(signal) : undefined;
    }
    if (address.kind === "session" || address.kind === "app" || address.kind === "sandbox") {
      if (views?.length) throw new ComputerRequestError("This resource has no native image views.");
      if (address.kind === "sandbox") this.sandbox(address.ref);
      return undefined;
    }
    const owner = await this.routeAddress(cwd, address, signal);
    const session = owner.session;
    if (view.kind === "sequence") {
      if (address.kind !== "window" && address.kind !== "display") throw new ComputerRequestError("Capture a sequence from a window/display address, not an observation.");
      if (owner.sandbox) throw new ComputerRequestError("Temporal capture is not available for sandbox windows.");
      const target: ObservationTarget = address.kind === "display" ? { display: address.ref, machine: address.machine } : { window_ref: address.ref };
      for (const [id, entry] of this.snapshots) if (sameTarget(entry.target, target)) this.retire(id);
      return session.captureSequence(address.kind === "window" ? { window_ref: address.ref } : { display: address.ref }, view.options, signal);
    }
    if (address.kind === "sequence") {
      if (view.kind !== "frames") throw new ComputerRequestError("Select sequence images explicitly with frames:first|last|endpoints|changed|all or frames:{\"indexes\":[0]}; add \"as\":\"sheet\" for one tiled image.");
      return session.sequenceFrames(address.ref, view.selection, signal, view.rendering);
    }
    if (view.kind === "frames") throw new ComputerRequestError("Frame selection needs a sequence address.");
    if (address.kind === "window") {
      // A fresh window Read retires the earlier observation of its kind; a DOM snapshot and a native capture coexist.
      // A state Read only looks and keeps the window's observations; computer_window samples its own state for each change.
      if (view.kind === "state") return session.observeWindowState(address.ref, signal);
      // A browser page's element image comes from the live page by locator or a ref of its latest snapshot; it only looks.
      if (view.kind === "element") {
        if (!session.isBrowserWindow(address.ref) || (view.operation !== "crop" && view.operation !== "highlight"))
          throw new ComputerRequestError("A window address takes element:crop|highlight,<locator or aria ref> on a browser page. On a native window, Read an overview and use element views on its observation address.");
        return session.webImage(address.ref, undefined, view.operation, view.locator ?? { ref: view.hint }, signal);
      }
      this.retireWindow(address.ref, view.kind === "dom" ? "dom" : "native");
      if (view.kind === "dom") return this.remember({ window_ref: address.ref }, await session.observeDom(address.ref, view.options, signal));
      if (view.kind !== "overview") throw new ComputerRequestError("Read an overview of the window, then element views on its returned observation address.");
      const displayedImage = view.capture.granularity === "image" && !view.changes && !view.ocr && !view.regions;
      return this.remember({ window_ref: address.ref }, await session.observe(address.ref, signal, undefined, undefined, undefined, view.capture, view.changes,
        this.fast && session === this.local && process.platform === "win32"), displayedImage);
    }
    if (address.kind === "display") {
      if (view.kind !== "overview" || Object.keys(view.capture).some(key => key !== "maxLongEdge" && key !== "scale"))
        throw new ComputerRequestError("A display overview accepts only capture:{\"maxLongEdge\":...,\"scale\":...}; use its observation for region detail.");
      const { maxLongEdge, scale } = view.capture;
      return this.remember({ display: address.ref, machine: address.machine }, await session.observeDisplay(address.ref, signal, undefined,
        { ...(maxLongEdge !== undefined ? { maxLongEdge } : {}), ...(scale !== undefined ? { scale } : {}) }));
    }
    if (address.kind !== "observation") throw new ComputerRequestError("Use an existing supported computer resource.");
    const snapshot = this.snapshot(address.ref);
    if (snapshot.result.details.dom) {
      const ref = snapshot.target.window_ref;
      if (!ref) throw new ComputerRequestError("Readonly DOM requires a window source.");
      if (view.kind === "element") {
        if (view.operation !== "crop" && view.operation !== "highlight") throw new ComputerRequestError("A DOM observation supports element:crop|highlight,<aria ref>. Use dom:{\"target\":...} for a scoped snapshot.");
        return session.webImage(ref, address.ref, view.operation, view.locator ?? { ref: view.hint }, signal);
      }
      if (view.kind === "dom" && Object.keys(view.options).length) {
        this.retireWindow(ref, "dom");
        return this.remember({ window_ref: ref }, await session.observeDom(ref, view.options, signal));
      }
      if (view.kind === "overview" && view.capture.granularity === "image" && Object.keys(view.capture).length === 1)
        return session.webImage(ref, address.ref, "page", undefined, signal);
      if (view.kind !== "dom" && (view.kind !== "overview" || views?.length))
        throw new ComputerRequestError("A DOM observation supports dom, image (page screenshot) and element:crop|highlight. Read the window for native views.");
      const checked = await session.checkDom(ref, address.ref, signal);
      if (checked.details.status !== "observed") this.retire(address.ref);
      return checked;
    }
    if (view.kind === "dom") throw new ComputerRequestError("This observation has no DOM scope. Read its window with dom view.");
    if (view.kind === "element") {
      if (!snapshot.target.window_ref) throw new ComputerRequestError("Display observations have no collected UI.");
      if (view.locator) throw new ComputerRequestError("A Playwright locator crops a browser page; on a native observation, crop by a UI hint of its Read.");
      if (view.operation === "text") return session.elementText(snapshot.target.window_ref, address.ref, view.hint, signal);
      if (view.operation === "crop") this.retire(address.ref);
      return session.observe(snapshot.target.window_ref, signal, undefined, undefined,
        { operation: view.operation, observation_id: address.ref, hint: view.hint });
    }
    if (view.kind === "region") {
      if (snapshot.target.window_ref !== undefined) throw new ComputerRequestError(WINDOW_REGION);
      // Retire the provider handle even when detail refuses; never turn detail into an input target.
      this.retire(address.ref);
      const imageId = snapshot.result.details.agent_image?.image_id;
      if (typeof imageId !== "string") throw new ComputerRequestError("This observation has no image for detail.");
      return session.observeDisplay(snapshot.target.display!, signal, { image_id: imageId, ...view.region });
    }
    const checked = await session.checkObservation(snapshot.target, address.ref, signal);
    if (checked.details.status !== "observed") { this.retire(address.ref); return checked; }
    if (view.kind !== "overview") throw new ComputerRequestError("Unsupported observation view.");
    if (Object.keys(view.capture).some(key => key !== "granularity")) throw new ComputerRequestError("Acquisition options require a fresh window Read, not a stored observation.");
    if (view.capture.granularity === "ui" && !snapshot.result.details.ui) throw new ComputerRequestError("This observation has no collected UI. Read a new UI/full window overview.");
    if (view.capture.granularity === "image" && !snapshot.result.content.some(block => block.type === "image"))
      throw new ComputerRequestError("This observation has no pixels. Read a new image/full window overview.");
    return snapshot.target.window_ref ? session.presentObservation(snapshot.target.window_ref, snapshot.result, signal) : snapshot.result;
  }

  /** Search permitted discovery metadata or the current collected UI without another native walk; the receipt names its machine. */
  async search(address: ComputerAddress, cwd: string, query: string, limit?: number, signal?: AbortSignal): Promise<ComputerResult> {
    const discovery = address.kind === "machine" && (address.part === "windows" || address.part === "apps");
    if (discovery) await this.machineSession(cwd, address.ref, signal);
    // A single fresh page search, retaining the complete snapshot for follow-up searches and refs.
    if (this.fast && address.kind === "window") {
      const { session } = await this.routeAddress(cwd, address, signal);
      if (!session.isBrowserWindow(address.ref)) throw new ComputerRequestError("Search a native window's observation, not the window.");
      const fresh = await this.read(address, cwd, ["dom"], signal);
      if (!fresh) throw new ComputerRequestError("No current page snapshot. Read the browser window again.");
      if (!fresh.details.observation_id || !fresh.details.dom) return fresh;
      return this.stamp(this.place(address), await session.searchDom(address.ref, fresh.details.observation_id, query, limit ?? 12, signal));
    }
    const result = await this.activity(address, this.place(address), "read", signal,
      () => this.searchAt(address, cwd, query, limit, signal), this.isDomObservation(address) ? "page" : "native", true,
      { eligible: discovery, connect: discovery });
    const windows = result.details.state?.windows;
    if (Array.isArray(windows)) {
      const listed = new Set<string>();
      for (const row of windows as { window_ref?: unknown; title?: unknown; name?: unknown }[])
        if (typeof row.window_ref === "string") { listed.add(row.window_ref); this.titles.set(row.window_ref, String(row.title ?? row.name ?? "")); }
      // A full listing shows every open window of that machine or sandbox: windows missing from it have closed,
      // and their names and titles go. The native session keeps such references until a capture finds them gone.
      const where = this.place(address);
      const same = (ref: string) => { const other = this.place(requireComputerAddress(computerSource("window", ref))); return other?.machine === where?.machine && other?.sandbox === where?.sandbox; };
      if (!query && result.details.status === "listed" && where) {
        for (const ref of this.titles.keys()) if (!listed.has(ref) && same(ref)) this.titles.delete(ref);
        for (const [name, entry] of this.names) if (!listed.has(entry.window_ref) && same(entry.window_ref)) this.names.delete(name);
      }
    }
    while (this.titles.size > 512) this.titles.delete(this.titles.keys().next().value!);
    return result;
  }
  private async searchAt(address: ComputerAddress, cwd: string, query: string, limit?: number, signal?: AbortSignal): Promise<ComputerResult> {
    const place = this.place(address);
    return this.stamp(place, await this.searchAddress(address, cwd, query, limit, signal));
  }
  private async searchAddress(address: ComputerAddress, cwd: string, query: string, limit?: number, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind === "sandbox") return this.sandbox(address.ref).session.windows(signal, query);
    if (address.kind === "machine") {
      if (address.part !== "windows" && address.part !== "apps")
        throw new ComputerRequestError(`Search ${computerSource("machine", address.ref, "windows")} or ${computerSource("machine", address.ref, "apps")}; Read ${computerSource("machine", address.ref, "displays")} for displays.`);
      const machine = await this.machineSession(cwd, address.ref, signal);
      if (address.part === "windows") return machine.windows(signal, query);
      const listed = await machine.apps(signal, query);
      const apps = listed.details.state?.apps;
      // Each app gets an address that opens it on the machine that listed it.
      return Array.isArray(apps) ? { ...listed, details: { ...listed.details, state: { ...listed.details.state,
        apps: apps.map(app => ({ ...app, app_ref: this.appRef(address.ref, String((app as { app_id: unknown }).app_id)) })) } } } : listed;
    }
    if (address.kind !== "observation") throw new ComputerRequestError("Search computer:machine/<name>/windows, computer:machine/<name>/apps, a sandbox address or a returned observation address.");
    const session = (await this.routeAddress(cwd, address, signal)).session;
    const snapshot = this.snapshot(address.ref);
    if (!snapshot.target.window_ref) throw new ComputerRequestError("Display images have no native UI search scope.");
    if (snapshot.result.details.dom) return session.searchDom(snapshot.target.window_ref, address.ref, query, limit, signal);
    return session.observe(snapshot.target.window_ref, signal, undefined, undefined,
      { operation: "search", observation_id: address.ref, query, ...(limit !== undefined ? { limit } : {}) });
  }

  /**
   * Close what an address names: a window (like its close button; `?force=true` kills the hung process of a window
   * this session opened), a sandbox or isolated session, a machine, or computer:session. The receipt names its machine.
   */
  async delete(source: string, cwd: string, signal?: AbortSignal): Promise<ComputerResult> {
    const force = source.endsWith(FORCE);
    const address = this.address(force ? source.slice(0, -FORCE.length) : source);
    if (force && address.kind !== "window") throw new ComputerRequestError("?force=true applies to window addresses only.");
    const place = this.place(address);
    const run = () => this.deleteAt(address, cwd, force, signal);
    return this.stamp(place, await (address.kind === "window" || address.kind === "sandbox"
      ? this.activity(address, place, "manage", signal, run) : run()));
  }
  private async deleteAt(address: ComputerAddress, cwd: string, force: boolean, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind === "window") {
      this.workflows?.clear(address.ref);this.lists?.clear();
      if(this.sensing?.ref===address.ref)await this.releaseSense(this.sensing,true);
      const session = await this.sessionFor(cwd, { window_ref: address.ref }, signal);
      this.retireWindow(address.ref);
      return force ? session.killOwned(address.ref, signal) : session.closeWindow(address.ref, signal);
    }
    if (address.kind === "sandbox") return this.closeSandbox(this.sandbox(address.ref));
    if (address.kind === "machine" && !address.part) return this.closeMachine(address.ref);
    if (address.kind === "session") return this.closeAll();
    if (address.kind === "viewport") {
      const viewport = this.viewport(address);
      this.viewports.delete(viewportSource(viewport.window_ref, viewport.name));
      return { content: [{ type: "text", text: `Removed ${viewportSource(viewport.window_ref, viewport.name)}; its window stays open.` }], details: { status: "closed", mode: this.getMode(), window_ref: viewport.window_ref } };
    }
    throw new ComputerRequestError("Delete closes a window, a sandbox or isolated session, a machine or computer:session, or removes a viewport. Observations, sequences, apps and displays need no closing.");
  }
  /** Name a window by its address, so computer:<name> resolves to it until it closes. The receipt names its machine. */
  async name(address: ComputerAddress, cwd: string, name: unknown, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "window") throw new ComputerRequestError("computer_window needs a window address from Search, Read or a name.");
    const place = this.place(address);
    await this.route(cwd, { window_ref: address.ref }, signal);
    return this.stamp(place, this.nameWindow(name, address.ref));
  }
  /** Take a window for this agent, or release it, so other agents' input into it is refused or allowed again. The receipt names its machine. */
  async claim(address: ComputerAddress, cwd: string, take: boolean, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "window") throw new ComputerRequestError("computer_window needs a window address from Search, Read or a name.");
    if(!take){this.workflows?.clear(address.ref);this.lists?.clear();}
    if(!take && this.sensing?.ref===address.ref)await this.releaseSense(this.sensing,true);
    const place = this.place(address);
    const session = await this.sessionFor(cwd, { window_ref: address.ref }, signal);
    return this.stamp(place, await this.activity(address, place, "manage", signal,
      () => take ? session.claimWindow(address.ref, signal) : session.releaseWindow(address.ref, signal), "native", true));
  }
  /** A viewport the agent made; refused when it was never made or its window has closed. */
  private viewport(address: Extract<ComputerAddress, { kind: "viewport" }>): Viewport {
    const source = viewportSource(address.ref, address.name);
    if (!this.holdsWindow(address.ref)) {
      for (const [key, viewport] of this.viewports) if (viewport.window_ref === address.ref) this.viewports.delete(key);
      throw new ComputerRequestError(`The window of ${source} has closed or was released. Search its machine's windows again.`);
    }
    const viewport = this.viewports.get(source);
    if (!viewport) throw new ComputerRequestError(`${source} is no viewport yet. Make it with computer_view and x, y, width and height in pixels of the window's latest image.`);
    return viewport;
  }
  /** Full-resolution pixels per pixel of the window's latest image the agent saw, on each axis; 1 before any image. */
  private imageScale(session: ComputerSession, window: string, full: { width: number; height: number }) {
    const seen = session.inputView(window).seen;
    return seen ? { x: full.width / seen.width, y: full.height / seen.height } : { x: 1, y: 1 };
  }
  /** The PNG of a full-resolution window capture. */
  private static pixels(captured: ComputerResult): Buffer | undefined {
    const image = captured.details.status === "observed" ? captured.content.find(block => block.type === "image") : undefined;
    return image?.type === "image" ? Buffer.from(image.data, "base64") : undefined;
  }
  /** The details that name a viewport in a receipt: its address, its window, its rectangle and the size of its image. */
  private static viewportDetails(viewport: Viewport, clipped: PixelBox): NonNullable<ComputerResult["details"]["viewport"]> {
    return { source: viewportSource(viewport.window_ref, viewport.name), name: viewport.name, window_ref: viewport.window_ref, rect: clipped, image: viewportImageSize(clipped) };
  }
  /** A viewport's image cut from a full-resolution window capture, with where it lies in the window's latest image. */
  private async showViewport(viewport: Viewport, clipped: PixelBox, png: Buffer, captured: ComputerResult, scale: { x: number; y: number }, session: ComputerSession, signal?: AbortSignal, note = ""): Promise<ComputerResult> {
    const image = await viewportImage(png, clipped), details = ComputerResources.viewportDetails(viewport, clipped), size = details.image;
    const shown = { x: Math.round(clipped.x / scale.x), y: Math.round(clipped.y / scale.y), width: Math.round(clipped.width / scale.x), height: Math.round(clipped.height / scale.y) };
    const text = `${details.source} is ${shown.width}x${shown.height} at ${shown.x},${shown.y} of the window's latest image. Its image is ${size.width}x${size.height}` +
      (size.width === clipped.width ? ", the window's own resolution." : `: ${clipped.width}x${clipped.height} window pixels scaled down to fit ${VIEWPORT_CAP} px.`) +
      ` Points of the computer_* input tools on ${details.source} are pixels of this image.${note}`;
    const output: Extract<Content, { type: "image" }> = { type: "image", data: image.toString("base64"), mimeType: "image/png" };
    const presented = await session.presentViewport(viewport.window_ref, output, captured, clipped, signal);
    if (presented.details.status !== "observed") return presented;
    return { content: [{ type: "text", text }, inheritPreview(output, captured)],
      details: { ...captured.details, ...presented.details, status: "observed", viewport: details } };
  }
  /**
   * Make, move or resize a viewport of a window and show it. The rectangle is in pixels of the window's latest image,
   * like points of the input tools; fields left out keep the viewport's current ones. The receipt names its machine.
   */
  async view(address: ComputerAddress, cwd: string, given: Partial<PixelBox>, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "viewport")
      throw new ComputerRequestError("computer_view needs a viewport address: computer:<window name>/<viewport name> such as computer:game/pano, or a window address with the viewport name after it such as computer:<machine>/w3qk/pano.");
    const existing = this.viewports.get(viewportSource(address.ref, address.name));
    if (existing) this.viewport(address);
    const place = this.place(address);
    return this.activity(address, place, "read", signal, () => this.viewAt(address, cwd, given, existing, place, signal), "native", true, { anchor: true });
  }

  private async viewAt(address: Extract<ComputerAddress, { kind: "viewport" }>, cwd: string, given: Partial<PixelBox>,
    existing: Viewport | undefined, place: Place | undefined, signal?: AbortSignal): Promise<ComputerResult> {
    const session = await this.sessionFor(cwd, { window_ref: address.ref }, signal);
    const captured = await session.windowPixels(address.ref, signal);
    const png = ComputerResources.pixels(captured);
    if (!png) return this.stamp(place, captured);
    const full = await pngSize(png), scale = this.imageScale(session, address.ref, full);
    let rect: PixelBox;
    try { rect = viewportRect(given, scale, existing?.rect); }
    catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
    const clipped = clipViewport(rect, full);
    if (!clipped) throw new ComputerRequestError(`That rectangle lies outside the window: its latest image is ${Math.round(full.width / scale.x)}x${Math.round(full.height / scale.y)}.`);
    const viewport: Viewport = { window_ref: address.ref, name: address.name, rect: clipped };
    this.viewports.set(viewportSource(address.ref, address.name), viewport);
    const unseen = session.inputView(address.ref).seen ? "" : " The window had no Read with an image yet, so the rectangle was taken in its full-resolution pixels.";
    return this.stamp(place, await this.showViewport(viewport, clipped, png, captured, scale, session, signal, unseen));
  }
  /** Read a viewport: its image at full resolution up to VIEWPORT_CAP, and with ocr the text in it. Only looks. */
  private async readViewport(address: Extract<ComputerAddress, { kind: "viewport" }>, cwd: string, views: readonly string[] | undefined, signal?: AbortSignal): Promise<ComputerResult> {
    const view = parseComputerViews(views);
    if (view.kind !== "overview" || view.changes || view.regions || view.aria || view.capture.granularity === "ui" || Object.keys(view.capture).some(key => key !== "granularity"))
      throw new ComputerRequestError("A viewport Read shows its image; add ocr for the text in it. Read its window's address for other views.");
    const viewport = this.viewport(address);
    const session = (await this.routeAddress(cwd, address, signal)).session;
    const captured = await session.windowPixels(viewport.window_ref, signal);
    const png = ComputerResources.pixels(captured);
    if (!png) return captured;
    const full = await pngSize(png), clipped = clipViewport(viewport.rect, full);
    if (!clipped) throw new ComputerRequestError(`${viewportSource(viewport.window_ref, viewport.name)} lies outside its window now. Move it with computer_view.`);
    const result = await this.showViewport(viewport, clipped, png, captured, this.imageScale(session, viewport.window_ref, full), session, signal);
    if (!view.ocr || result.details.status !== "observed") return result;
    const image = result.content.find(block => block.type === "image")!;
    let lines;
    // The whole image as a region: Windows OCR then reads it enlarged, so small text of a small viewport reads too.
    try { lines = await session.recognizeText(image, { x: 0, y: 0, ...result.details.viewport!.image }, signal); }
    catch (error) { throw new ComputerRequestError(`Text recognition failed: ${error instanceof Error ? error.message : error}`); }
    return { ...result, details: { ...result.details, text_lines: lines } };
  }
  /**
   * Move, resize, minimize, maximize, focus or restore a window by its address: a fresh native state sample bounds the
   * one command, so no window-state address is handed out.
   */
  async manageWindow(address: ComputerAddress, cwd: string, command: Record<string, unknown>, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "window") throw new ComputerRequestError("computer_window needs a window address from Search, Read or a name.");
    let management: WindowManagementCommand | undefined;
    if (command.action !== "restore") {
      try { management = parseWindowManagement(command); }
      catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
    }
    const place = this.place(address);
    const cycle=this.inputCycle;
    return this.activity(address, place, "manage", signal, () => {
      this.checkCycle(cycle);
      return this.manageAt(address.ref, cwd, management, command.action, place, signal);
    });
  }

  private async manageAt(window: string, cwd: string,
    management: WindowManagementCommand | undefined, action: unknown, place: Place | undefined, signal?: AbortSignal): Promise<ComputerResult> {
    const cycle=this.inputCycle;
    const session = await this.sessionFor(cwd, { window_ref: window }, signal);
    this.checkCycle(cycle);
    this.retireWindow(window);
    const state = await session.observeWindowState(window, signal);
    this.checkCycle(cycle);
    const id = state.details.window_state_id;
    if (state.details.status !== "observed" || !id) return this.stamp(place, state);
    if (management && state.details.window_state_kind !== "management")
      return this.stamp(place, { ...state, content: [{ type: "text", text: "This native runtime can only restore and activate windows, not move, resize, minimize, maximize or focus them." }],
        details: { ...state.details, status: "refused" } });
    const started = performance.now();
    const result = management ? await session.manageWindow(window, id, management, signal) : await session.restoreWindow(window, id, signal);
    return this.stamp(place, ComputerResources.watched(result, session.markWatches(window, String(action), started, performance.now())));
  }
  /** Observe only a new output and a separate, stable completion label. Does not send or repeat the task. */
  async output(raw: unknown, cwd: string, signal?: AbortSignal): Promise<OutputReceipt> {
    if (!this.fast) throw new ComputerRequestError("Output monitoring needs the fast trial.");
    const p = outputRequest(raw);
    if (p.action !== "start") return this.outputs.control(p.id, p.action, signal);
    const address = this.address(p.observation), epoch = this.flowEpoch, mode = this.getMode();
    if (address.kind !== "observation" || address.hint) throw new ComputerRequestError("Give a current ui/full observation.");
    const snapshot = this.snapshot(address.ref), window = snapshot.target.window_ref;
    if (!window || !snapshot.result.details.ui || this.remoteWindow(window)) throw new ComputerRequestError("Read a local Windows window first.");
    this.checkFresh(window);
    const { session } = await this.route(cwd, snapshot.target, signal);
    if (session !== this.local || epoch !== this.flowEpoch || mode !== this.getMode() || !this.grantsAuthority(address) || signal?.aborted)
      throw new ComputerRequestError("Observation or permission expired.");
    return this.outputs.start(window, cwd, p, session.outputProbe(window, address.ref, mode, p.ui, snapshot.result), signal);
  }

  /** Commit only a draft, never a message or form. Its private verification samples cannot ground later actions. */
  async draft(raw: unknown, cwd: string, signal?: AbortSignal): Promise<DraftReceipt> {
    if (!this.fast) throw new ComputerRequestError("Verified drafts need the fast trial.");
    const p = draftRequest(raw), address = this.address(p.observation), epoch = this.flowEpoch, mode = this.getMode();
    if (address.kind !== "observation" || address.hint) throw new ComputerRequestError("Give the observation address and a separate field ref.");
    const snapshot = this.snapshot(address.ref), window = snapshot.target.window_ref;
    const dom = snapshot.result.details.dom;
    if (!window || this.remoteWindow(window) || (!dom && !snapshot.result.details.ui)) throw new ComputerRequestError("Read a local window or a disposable page first.");
    if (dom && (!dom.flowRevision || refKind(p.target) !== "page" || !dom.snapshot.includes(`[ref=${p.target}]`)))
      throw new ComputerRequestError("Use a current page ref on a local disposable browser.");
    this.checkFresh(window);
    const { session } = await this.route(cwd, snapshot.target, signal);
    const readOnly = p.action === "check";
    if (session !== this.local || signal?.aborted || epoch !== this.flowEpoch || mode !== this.getMode() || this.flows.busy(window) ||
        this.drafts.has(window) || !this.grantsAuthority(address) || (dom ? !session.isBrowserWindow(window) :
          !(readOnly ? session.canReadReceipt(window) : session.canFlowNative(window))))
      throw new ComputerRequestError("Need a fresh claimed window. Writing requires a session-opened Windows app or disposable page.");
    const draft = dom ? undefined : nativeWriter(p, snapshot.result, session.windowTarget(window)!);
    const controller = new AbortController();
    this.drafts.set(window, controller); this.retireWindow(window);
    const stop = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    try { return await (draft ? session.verifiedDraft(window, address.ref, mode, draft, readOnly, stop) : session.pageDraft(window, address.ref, mode, p, stop)); }
    finally { this.drafts.delete(window); }
  }

  /** The system picker is not a child of the application, and often has no entry in list_windows. */
  async popup(raw: unknown, cwd: string, signal?: AbortSignal): Promise<PopupReceipt> {
    if (!this.fast || this.getMode() !== "yolo") throw new ComputerRequestError("External popups need desktop-wide permission in the fast trial. Respect Safe mode.");
    const request = popupRequest(raw), epoch = this.flowEpoch;
    const session = await this.machineSession(cwd, LOCAL_MACHINE, signal);
    if (epoch !== this.flowEpoch || signal?.aborted || this.getMode() !== "yolo" || session !== this.local)
      throw new ComputerRequestError("Popup request cancelled before admission.");
    const result = await session.popup(request, signal);
    // WPS may reuse the same HWND and change tabs. A successful open (even one needing no
    // picker input), or a possible partial dispatch, cannot leave the old document's refs live.
    if (request.action === "resolve" && (result.outcome === "verified" || result.outcome === "unknown")) {
      for (const { target, result: saved } of [...this.snapshots.values()]) {
        const ref = target.window_ref;
        if (ref && session.hasWindow(ref) && /^(?:wps(?:\.exe)?|wps office)$/i.test(String(saved.details.state?.app_name))) {
          this.retireWindow(ref); this.needsRead.add(ref);
        }
      }
    }
    return result;
  }

  /** Only direct, session-owned views. A native window reference is a unique
   * registration UUID, not a reusable OS handle, title, user alias or URL. */
  historyScope(path:string,view:ComputerResult["details"]){
    if((!this.history?.active && !this.progress?.active) || view.mode!=="safe" || view.sense || view.viewport || view.highlight || view.sequence || view.watch ||
       view.selected_frames || view.rendered_frames || view.action_attempts || view.popup_hint || view.sandbox)return;
    try{
      const target=this.address(path);
      if(target.kind!=="window" || target.ref!==view.window_ref)return;
      if(this.paceSource(path,view,{action:"scan"})?.valid())return (view.page_frame?"page:":"window:")+target.ref;
    }catch{return;} // A retired alias must not fail a successful read.
  }

  /** Bind a possible low-effort follow-up only to a live, explicitly shown
   * image. The closure keeps identifiers, never pixels or window text. */
  paceSource(window:string,view:ComputerResult["details"],next:import("./computer-pace.ts").NextStep){
    const s=this.local,ref=view.window_ref,epoch=this.flowEpoch;
    if(!s || !ref || this.getMode()!=="safe" || !s.desktopActivity?.active || view.status!=="observed" ||
       view.popup_hint || this.remoteWindow(ref) || this.needsRead.has(ref))return;
    const page=!!view.page_frame,id=page?view.page_frame!.id:view.observation_id,sensor=view.sense?.id;
    if(!id || (!page && (view.granularity!=="image" || view.captured?.ui || !view.captured?.image)))return;
    if(next.action==="click" && (!page || !sensor || !this.stream))return;
    if(next.action==="list" && (!this.lists || (next.max_scrolls===0 && next.detents!==undefined)))return;
    if(sensor && (next.action==="locate" || next.action==="list" || !this.stream || view.sense?.stale || view.sense?.state!=="watching"))return;
    const observation=page?"frame:"+id:this.shorten(computerSource("observation",id));
    const valid=()=>{
      if(this.local!==s || epoch!==this.flowEpoch || this.getMode()!=="safe" || !s.desktopActivity?.active || s.desktopStopped ||
         this.needsRead.has(ref) || !s.quickTargets().some(t=>t.ref===ref && t.kind===(page?"page":"window")))return false;
      if(sensor){
        const w=this.sensing;
        if(!w || w.origin!==id || w.ref!==ref || w.observer.id!==sensor || !w.observer.baseline || w.job.signal.aborted || w.checking || !w.valid())return false;
      }else if(this.routes.has(ref) || this.flows.busy(ref) || this.drafts.has(ref))return false;
      return page?this.visualFrames.get(id)?.window===ref:this.snapshots.get(id)?.displayedImage===true && s.holdsObservation(ref,id);
    };
    return {window,observation,sensor,valid};
  }

  /** Resolve explicit image evidence, never a desktop, cached UI tree or an unclaimed window. */
  private visualSource(observation:string, local:ComputerSession) {
    let png: Buffer, window: string, source: string, valid: () => boolean;
    if (observation.startsWith("frame:")) {
      const id = observation.slice(6), kept = this.visualFrames.get(id);
      if (!kept) throw new ComputerRequestError("Read the disposable page with page-image first.");
      window = kept.window; png = kept.png; source = observation;
      valid = () => this.visualFrames.get(id) === kept && local.canReadPageFrame(window);
    } else {
      const address = this.address(observation);
      if (address.kind !== "observation" || address.hint) throw new ComputerRequestError("Use the observation from an image Read.");
      const view = this.snapshot(address.ref);
      if (!view.target.window_ref || !view.displayedImage) throw new ComputerRequestError("Explicit image only; no full/UI or display views.");
      window = view.target.window_ref;
      const frame = local.windowFrame(window);
      if (!frame || frame.observation_id !== address.ref) throw new ComputerRequestError("No current window image.");
      png = frame.png; source = address.ref;
      valid = () => this.grantsAuthority(address) && local.windowFrame(window) === frame && local.holdsObservation(window,address.ref) && local.canReadReceipt(window);
    }
    return {window,png,source,valid};
  }

  /** A visual list spends its grounding observation. No capture made by this
   * run is entered in the public registry, and no OCR text becomes an action. */
  async scanList(raw:unknown,cwd:string,signal?:AbortSignal):Promise<ListReport>{
    const p=listRequest(raw),local=this.local,lease=this.lists,mode=this.getMode(),epoch=this.flowEpoch;
    if(!this.fast || !lease || !local || !local.desktopActivity?.active || signal?.aborted)throw new ComputerRequestError("List scan unavailable.");
    const source=this.visualSource(p.observation,local),ref=source.window,page=source.source.startsWith("frame:");
    const origin=page?source.source.slice(6):source.source,kind=local.listTarget(ref);
    if(!kind || page!==(kind==="page") || !source.valid() || this.remoteWindow(ref) || this.recognizing || this.sensing ||
       this.routes.has(ref) || this.routes.has("*quick*") || this.flows.busy(ref) || this.drafts.has(ref))
      throw new ComputerRequestError("A current claimed list window is required.");
    this.checkFresh(ref);
    const box=p.list.within,detents=p.list.detents??1;
    const personal=kind==="existing" && p.list.max_scrolls>0;
    const permission=personal?lease.spend(ref,cwd,box,detents*p.list.max_scrolls):()=>true;
    const state=page?undefined:this.snapshot(origin).result.details;
    if(state && (state.granularity!=="image" || state.captured?.ui || state.popup_hint))throw new ComputerRequestError("Explicit image only.");
    const layout=state?captureLayout(state.state!,local.windowTarget(ref)!,local.windowFrame(ref)!.size):undefined;
    const job=this.recognizing=new AbortController();this.routes.set(ref,job);
    const timeout=AbortSignal.timeout(p.timeout_ms??20000),cancel=AbortSignal.any([timeout,job.signal,...(signal?[signal]:[])]);
    const live=()=>this.local===local && epoch===this.flowEpoch && mode===this.getMode() && permission() &&
      this.routes.get(ref)===job && !signal?.aborted && !job.signal.aborted && !!local.desktopActivity?.active && local.listTarget(ref)===kind;
    try {
      return await this.routeOwner.run(job,async()=>{
        const owner=await this.route(cwd,{window_ref:ref},cancel);
        if(owner.session!==local || !live() || !source.valid() || cancel.aborted)throw new ComputerRequestError("Stale list");
        const port=local.listPort(ref,origin,layout,cancel,live,{x:box.x+Math.floor(box.width/2),y:box.y+Math.floor(box.height/2),
          detents,count:p.list.max_scrolls});
        this.retireWindow(ref);this.needsRead.add(ref);
        const result=await readVisualList(p,source.png,port,this.ink.read,cancel);
        if(!live() || !port.live())return {...result,items:[],rows:0,duplicates:0,unconfirmed:0,outcome:"cancelled" as const,
          reason:local.desktopStopped?"human_stop: wait for resume, then read again":"interrupted"};
        return result;
      });
    }finally{
      this.retireWindow(ref);this.needsRead.add(ref);
      if(this.routes.get(ref)===job)this.routes.delete(ref);
      if(this.recognizing===job)this.recognizing=undefined;
    }
  }

  /** One observation for a sheet of regions, or one synchronous, fixed list of disposable page previews.
   * Only the latter spends the frame. Results do not enter the persistent flow registry. */
  async scan(raw:unknown,cwd:string,signal?:AbortSignal) {
    const start=performance.now(),epoch=this.flowEpoch,mode=this.getMode(),local=this.local;
    if(!this.fast || !local || signal?.aborted || this.recognizing)throw new ComputerRequestError("No local scan available.");
    const p=scanRequest(raw), {window,png,valid}=this.visualSource(p.observation,local);
    const {session}=await this.route(cwd,{window_ref:window},signal);
    const job=new AbortController();
    const deadline=AbortSignal.timeout(p.timeout);
    const cancel=AbortSignal.any([job.signal,deadline,...(signal?[signal]:[])]);
    const reader=new ScanReader(this.ink.read,p.language,cancel);
    const admitted=()=>local===this.local && session===local && epoch===this.flowEpoch && mode===this.getMode() &&
      !cancel.aborted && performance.now()-start<p.timeout && !this.flows.busy(window) && !this.drafts.has(window) && valid();
    this.checkFresh(window);
    if(!admitted() || this.routes.has(window) || this.recognizing) throw new ComputerRequestError("Stale scan or busy window.");
    this.recognizing=job;this.routes.set(window,job);
    let started=false;
    const metrics=()=>({elapsed_ms:Math.round(performance.now()-start),ocr_ms:Math.round(reader.ocr_ms),ocr_calls:reader.passes});
    try {
      const base=await decodeFrame(png);
      if(!admitted() || base.width>2048 || base.height>2048 || base.data.length!==4*base.width*base.height)throw Error("Invalid scan frame.");
      if("regions" in p){
        const items=await reader.regions(base,p.regions);
        if(!await local.visualSourceCurrent(window) || !admitted())throw Error("Scan source changed.");
        return {...metrics(),outcome:"observed",effect:"not-applied",items,action_attempts:[],frames:0};
      }
      if(!session.canReadPageFrame(window) || !session.isBrowserWindow(window))throw Error("Disposable page only.");
      const origin=p.observation.slice(6);
      const matcher=await PreviewScan.prepare(base,p.preview,reader,origin);
      if(!admitted() || !await local.visualSourceCurrent(window) || !admitted())throw Error("Preview permission changed.");
      const budget=Math.floor(p.timeout-(performance.now()-start));
      if(budget<100)throw Error("No preview budget.");
      const id=this.flows.start(window,origin,matcher.plan(budget),(tick,stop)=>
        session.visualPageTick(window,mode,stop,{matcher,tick,preview:true}),cancel,"page-visual");
      started=true;
      this.retireWindow(window);this.needsRead.add(window);
      const done=await this.flows.control(id,"wait",cancel);
      const attempts=done.action_attempts;
      // An internal deadline is not a revocation. Return the separately confirmed prefix,
      // never an in-flight candidate, and suppress all text on a caller, mode or human stop.
      const current=local===this.local && mode===this.getMode() && epoch===this.flowEpoch && session.canReadPageFrame(window) &&
        !signal?.aborted && !job.signal.aborted;
      const items=current?matcher.items.slice(0,done.verified_steps):[];
      const ok=current && !cancel.aborted && done.outcome==="verified" && items.length===p.preview.rows.length && attempts.length===items.length && attempts.every(a=>a.outcome==="delivered");
      const uncertain=attempts.some(a=>a.outcome==="unknown") || attempts.filter(a=>a.outcome==="delivered").length!==items.length;
      return {...metrics(),outcome:ok?"verified":done.outcome==="verified"?"unknown":current && deadline.aborted && done.outcome==="cancelled"?"timed_out":done.outcome,
        effect:uncertain?"unknown":items.length?ok?"applied":"partial":"not-applied",items,
        action_attempts:attempts,frames:done.timeline?.frames??0};
    } catch {
      return {...metrics(),outcome:started?"unknown":cancel.aborted?cancel.reason?.name==="TimeoutError"?"timed_out":"cancelled":"refused",
        effect:started?"unknown":"not-applied",items:[] as ScanItem[],action_attempts:[],frames:0};
    } finally {
      this.routes.delete(window);this.recognizing=undefined;
    }
  }

  /** Only cached raw pixels. A semantic match may supply a single-use constraint, never input authority. */
  async vision(raw: unknown, cwd: string, signal?: AbortSignal): Promise<VisionReport> {
    if (!this.fast) throw new ComputerRequestError("Visual discovery needs the fast trial.");
    const started = performance.now(), epoch = this.flowEpoch, mode = this.getMode();
    const { observation, within, find } = visionRequest(raw);
    const query = find === undefined ? undefined : parseFind(find);
    const local = this.local;
    if (!local || signal?.aborted) throw new ComputerRequestError("Read a local window first.");
    const {window,source,png,valid}=this.visualSource(observation,local);
    const { session } = await this.route(cwd, {window_ref:window}, signal);
    const check = () => {
      if (epoch !== this.flowEpoch || mode !== this.getMode() || local !== this.local || session !== local || !valid() || signal?.aborted || this.flows.busy(window))
        throw new ComputerRequestError("Image, claim or permission changed during visual discovery.");
      this.checkFresh(window);
    };
    check();
    const frame = await decodeFrame(png);
    check();
    const candidates = query ? [] : detectShapes(frame, within);
    const result = { width:frame.width, height:frame.height, within, candidates };
    if (query) {
      if (this.recognizing) throw new ComputerRequestError("An OCR lookup is already active.");
      this.pins.clear(window);
      const controller = this.recognizing = new AbortController();
      const stop = AbortSignal.any([controller.signal, AbortSignal.timeout(8000), ...(signal ? [signal] : [])]);
      try {
        const semantic = await locateSemantic(frame, within, query, this.ink.read, stop);
        if (!await local.visualSourceCurrent(window)) throw new ComputerRequestError("Window lifetime changed during OCR.");
        stop.throwIfAborted(); check();
        if (local.canFlowNative(window, true) || local.canReadPageFrame(window))
          semantic.when = this.pins.issue(window, source, mode, within, query, semantic);
        return { ...result, semantic, elapsed_ms:Math.round(performance.now()-started) };
      } finally { this.recognizing = undefined; }
    }
    if (!await local.visualSourceCurrent(window)) throw new ComputerRequestError("Window lifetime changed during discovery.");
    check();
    return { ...result, elapsed_ms:Math.round(performance.now()-started) };
  }

  /** Streaming is user opt-in even in fast mode. Only cached, explicitly shown
   * sensor pixels can be processed before the registered tool actually runs. */
  enableStream(mode:"overlap"|"serial",count?:import("./stream-plan.ts").StreamPort["count"]) {
    if(!this.fast || this.stream)throw Error("Stream preflight unavailable");
    return this.stream=new PlanningStream({
      count,loss:()=>this.sensing?.observer.lost,
      watching:()=>{
        const w=this.sensing;
        return w && !w.checking && !w.job.signal.aborted && w.observer.baseline && w.valid()?w.observer.id:undefined;
      },
      project:(p,signal)=>this.projectStream(p,signal),
      abandon:id=>{
        const w=this.sensing;
        if(w?.observer.id===id){w.job.abort();void w.observer.close("interrupted");}
      },
    },mode);
  }

  private async projectStream(p:StreamPlan,signal:AbortSignal):Promise<Projection> {
    const w=this.sensing;
    if(!w || w.observer.id!==p.id || !this.stream || w.checking || w.staged || this.recognizing || !w.valid() ||
       this.routes.get(w.ref)!==w.job || this.needsRead.has(w.ref))throw Error("Invalid projection source");
    const frame=w.observer.baseline;
    if(!frame)throw Error("Expired");
    if(p.kind==="click"){
      const a=this.address(p.window);
      if(a.kind!=="window" || a.ref!==w.ref || !w.page || w.origin!==p.origin)throw Error("Wrong canvas");
    }else {
      const s=this.visualSource(p.observation,w.session);
      if(!s.valid() || s.window!==w.ref || s.source!==(w.page?"frame:"+w.origin:w.origin))throw Error("Wrong scan source");
    }
    const job=this.recognizing=new AbortController();w.staged=true;
    const stop=AbortSignal.any([signal,w.observer.lost,w.job.signal,job.signal]);
    const check=()=>{
      if(stop.aborted || this.sensing!==w || w.checking || !w.valid() || w.observer.baseline!==frame)throw Error("Source changed");
    };
    try {
      check();
      if(p.kind==="scan"){
        const reader=new ScanReader(this.ink.read,p.language,stop);
        const items=await reader.regions(frame,p.regions);check();
        return {items,ocr_calls:reader.passes,ocr_ms:Math.round(reader.ocr_ms)};
      }
      const result=await locateSemantic(frame,p.within,{text:p.label},this.ink.read,stop);check();
      const b=result.target;
      // The proposed coordinate is never generated, corrected or replaced by OCR.
      if(result.verdict!=="unique" || result.passes!==2 || !b || !result.point ||
         Math.abs(p.x-b.x-b.width/2)>Math.min(8,b.width*.2) || Math.abs(p.y-b.y-b.height/2)>Math.min(8,b.height*.2))
        throw Error("Expected a single centred label");
      return {ocr_calls:result.passes,ocr_ms:Math.round(result.ocr_ms)};
    }finally{if(this.recognizing===job)this.recognizing=undefined;}
  }

  /** The only commit paths. They run inside Pi's real execute callback, never
   * from a delta, a message end event, a timer, or a speculative worker. */
  async stagedScan(id:string,raw:unknown,cwd:string,signal?:AbortSignal){
    const start=performance.now(),w=this.sensing;
    if(!this.stream || !w)throw new ComputerRequestError("Missing monitor");
    const {plan,value,timing,stop}=await this.stream.claim(id,"computer_scan",raw,cwd,signal);
    if(plan.kind!=="scan" || !value.items || this.sensing!==w || !w.staged || w.checking || w.observer.id!==plan.id)
      throw new ComputerRequestError("Invalid scan plan");
    w.checking=true;
    const cancel=AbortSignal.any([stop,w.job.signal,...(signal?[signal]:[])]);
    try {
      const confirmed=w.valid() && await w.observer.check(w.grab,cancel) && this.sensing===w && w.valid() && !cancel.aborted;
      const {frames,check_ms}=w.observer.report();
      return {outcome:confirmed?"observed" as const:"refused" as const,effect:"not-applied",items:confirmed?value.items:[],frames,check_ms,
        elapsed_ms:Math.round(performance.now()-start),ocr_calls:timing.ocr_calls,ocr_ms:timing.ocr_ms,action_attempts:[],preflight:timing};
    }finally{await this.releaseSense(w,false);}
  }

  async stagedClick(id:string,raw:unknown,address:ComputerAddress,click:InputPlan,cwd:string,signal?:AbortSignal){
    const w=this.sensing;
    if(!this.stream || !w || address.kind!=="window" || address.ref!==w.ref || !w.page)
      throw new ComputerRequestError("No staged canvas. Stop and read again.");
    const staged=await this.stream.claim(id,"computer_click",raw,cwd,signal).catch(()=>undefined);
    if(!staged || staged.plan.kind!=="click" || this.sensing!==w || !w.staged || w.observer.id!==staged.plan.id ||
       click.point?.x!==staged.plan.x || click.point.y!==staged.plan.y || click.frameId!==staged.plan.origin)
      throw new ComputerRequestError("Projection rejected, stale or unconfirmed. No input sent. Stop and read again.");
    const cancel=signal?AbortSignal.any([signal,staged.stop]):staged.stop;
    const result=await this.guardedInput(w,address,click,cwd,cancel);
    return {...result,details:{...result.details,preflight:staged.timing}};
  }

  get localStopped(){return !!this.local?.desktopStopped;}
  wakeStats?:(observed:boolean,frames:number,slow:number,early:number)=>void;
  /** A one-shot wait has no public sensor id and no path to guarded input.
   * It spends its source on every terminal outcome, including timeout. */
  async until(raw:unknown,cwd:string,signal?:AbortSignal):Promise<WakeReport>{
    const p=wakeRequest(raw),start=performance.now(),session=this.local,epoch=this.flowEpoch;
    if(!this.fast || !session || this.getMode()!=="safe" || !session.desktopActivity?.active || signal?.aborted ||
       this.recognizing || this.sensing || this.routes.size)throw new ComputerRequestError("No idle local wait source.");
    const source=this.visualSource(p.observation,session),ref=source.window,page=source.source.startsWith("frame:");
    const origin=page?source.source.slice(6):source.source;
    const eligible=()=>session===this.local && epoch===this.flowEpoch && this.getMode()==="safe" &&
      !!session.desktopActivity?.active && !session.desktopStopped && !signal?.aborted && source.valid() &&
      session.quickTargets().some(t=>t.ref===ref && t.kind===(page?"page":"window"));
    this.checkFresh(ref);
    if(!eligible() || this.remoteWindow(ref) || !!p.page_events && !page)throw new ComputerRequestError("No eligible wake source.");
    const state=page?undefined:this.snapshot(origin).result.details;
    if(state && (state.popup_hint || state.granularity!=="image" || state.captured?.ui))throw new ComputerRequestError("Explicit image only.");
    const layout=state?captureLayout(state.state!,session.windowTarget(ref)!,session.windowFrame(ref)!.size):undefined;
    const job=this.reserveSensor(ref);this.recognizing=job;
    const timeout=AbortSignal.timeout(p.timeout_ms??10000);
    const cancel=AbortSignal.any([job.signal,timeout,...(signal?[signal]:[])]);
    const live=()=>eligible() && !job.signal.aborted && this.routes.get(ref)===job && this.recognizing===job;
    try{
      const owner=await this.routeOwner.run(job,()=>this.route(cwd,{window_ref:ref},cancel));
      if(owner.session!==session || !live() || cancel.aborted)throw new ComputerRequestError("Wait source changed.");
      const grab:SenseGrab=async(observer,stop,budget)=>{
        if(!live() || stop.aborted || budget<=0)return {state:"stop"};
        const reply=page?await session.visualPageTick(ref,"safe",stop,{observer,passive:true,watchPulse:p.page_events,tick:{revision:origin,step:{},phase:"verify",budget}}):
          await session.monitorTick(ref,origin,"safe",observer,layout!,stop,true);
        return live() && !stop.aborted?reply:{state:"stop"};
      };
      const result=await waitForVisual(p,source.png,origin,{grab,live,read:this.ink.read,
        pulse:p.page_events?(ms,stop)=>session.waitPagePulse(ref,origin,ms,stop):undefined},cancel,undefined,start);
      this.wakeStats?.(live() && !cancel.aborted && result.outcome==="observed",result.frames,result.slow_pauses,result.page_wakes);
      if(!live() || cancel.aborted && result.outcome==="observed"){
        const {text,signal:hit,noticed_ms,confirmed_ms,...counts}=result;
        return {...counts,outcome:"cancelled",reason:session.desktopStopped?"human_stop: wait for resume, then read again":"interrupted"};
      }
      return result;
    }finally{
      this.retireWindow(ref);this.needsRead.add(ref);
      if(this.routes.get(ref)===job)this.routes.delete(ref);
      if(this.recognizing===job)this.recognizing=undefined;
    }
  }

  /** One sensor for one explicitly authorized view. Its frames never enter the
   * observation registry. The only output is a bounded numeric event journal. */
  async sense(raw:unknown,cwd:string,signal?:AbortSignal):Promise<SenseReport> {
    const session=this.local,epoch=this.flowEpoch,mode=this.getMode();
    if(!this.fast || !session || signal?.aborted)throw new ComputerRequestError("No fast local observation.");
    const p=senseRequest(raw);
    if("id" in p){
      const w=this.sensing;
      if(!w || w.observer.id!==p.id || w.checking)throw new ComputerRequestError("No current sensor with this id.");
      if(p.action==="stop")await this.releaseSense(w,false);
      else if(p.action==="wait")await w.observer.wait(signal);
      if(signal?.aborted || epoch!==this.flowEpoch || mode!==this.getMode() || session!==this.local || (p.action!=="stop" && this.sensing!==w))
        throw new ComputerRequestError("Sensor interrupted.");
      return w.observer.report(p.after);
    }
    return this.startSense(p,cwd,signal);
  }

  private reserveSensor(ref:string) {
    if(this.sensing || this.routes.has(ref) || this.routes.has("*quick*") || this.flows.busy(ref) || this.drafts.has(ref))
      throw new ComputerRequestError("Stop the previous sensor or wait for the window to become idle.");
    const job=new AbortController();
    this.routes.set(ref,job);
    return job;
  }

  private async startSense(p:ReturnType<typeof senseRequest>,cwd:string,signal?:AbortSignal,reservation?:AbortController) {
    const session=this.local,epoch=this.flowEpoch,mode=this.getMode();
    if("id" in p || !session || !this.fast || signal?.aborted)throw new ComputerRequestError("No current local image.");
    const source=this.visualSource(p.observation,session),ref=source.window,page=source.source.startsWith("frame:");
    const origin=page?source.source.slice(6):source.source;
    this.checkFresh(ref);
    const valid=()=>session===this.local && epoch===this.flowEpoch && mode===this.getMode() &&
      source.valid() && session.quickTargets().some(t=>t.ref===ref && t.kind===(page?"page":"window"));
    if(!valid() || this.remoteWindow(ref))throw new ComputerRequestError("The sensor requires a session-opened local window or disposable page.");
    const state=page?undefined:this.snapshot(origin).result.details;
    if(state?.popup_hint || state?.granularity && state.granularity!=="image")throw new ComputerRequestError("No authorized window frame.");
    const layout=page?undefined:captureLayout(state!.state!,session.windowTarget(ref)!,session.windowFrame(ref)!.size);
    const job=reservation??this.reserveSensor(ref);
    let observer:VisualSense;
    try {
      if(this.routes.get(ref)!==job || job.signal.aborted)throw new ComputerRequestError("Lost window reservation.");
      const owner=await this.routeOwner.run(job,()=>this.route(cwd,{window_ref:ref},signal));
      if(owner.session!==session || !valid() || job.signal.aborted)throw new ComputerRequestError("The local owner changed.");
      observer=await VisualSense.prepare(p,source.png,origin);
      if(!valid() || this.sensing || this.routes.get(ref)!==job || this.flows.busy(ref) || job.signal.aborted || signal?.aborted)
        throw new ComputerRequestError("Window changed during sensor setup.");
    } catch(error) {
      if(this.routes.get(ref)===job)this.routes.delete(ref);
      this.retireWindow(ref);this.needsRead.add(ref);throw error;
    }
    const grab:SenseGrab=async(sink,stop,budget)=>{
      if(!valid() || job.signal.aborted || stop.aborted)return {state:"stop"};
      const start=performance.now();
      const accept=(id:string)=>{
        if(!valid() || stop.aborted || job.signal.aborted)return false;
        w.lastId=id;w.started=start;return true;
      };
      const observer={
        sample:async(png:Buffer,id:string,rawChanged?:boolean)=>accept(id)?sink.sample(png,id,rawChanged):{state:"stop" as const},
        identical:async(id:string)=>page && accept(id)?sink.identical(id):{state:"stop" as const},
      };
      const result=page?await session.visualPageTick(ref,mode,stop,{observer,passive:true,tick:{revision:origin,step:{},phase:"verify",budget}}):
        await session.monitorTick(ref,origin,mode,observer,layout!,stop,true);
      return valid() && !job.signal.aborted?result:{state:"stop"};
    };
    const w:Sensing={ref,origin,page,session,job,observer,grab,valid,checking:true,since:Date.now()};
    this.sensing=w;observer.providerPhase(this.providerWait);
    try{
      await observer.arm(grab,signal);
      if(this.sensing!==w || !valid() || signal?.aborted)throw Error("Sensor interrupted while arming");
      return observer.report();
    }catch(error){await this.releaseSense(w,true);throw error;}
    finally{w.checking=false;}
  }

  private async releaseSense(w:Sensing,interrupted:boolean) {
    if(this.sensing!==w)return;
    w.checking=true;
    if(interrupted)w.job.abort();
    await w.observer.close(interrupted?"interrupted":"stopped");
    if(this.sensing!==w)return;
    this.sensing=undefined;
    if(this.routes.get(w.ref)===w.job)this.routes.delete(w.ref);
    this.retireWindow(w.ref);this.needsRead.add(w.ref);
  }

  clearQuick(){this.local?.clearQuick();}

  /** The input event does not start an agent run. Give each direct request a
   * separate desktop activity and spend its observations even on early exits. */
  private async quickScope<T>(cwd:string,signal:AbortSignal,work:(s:ComputerSession,cancel:AbortSignal)=>Promise<T>):Promise<T> {
    const cycle=this.inputCycle,mode=this.getMode();
    if(!this.fast || signal.aborted)throw new ComputerRequestError("Quick commands unavailable.");
    // Do not resolve a machine name from a shortcut, even during setup.
    const s=this.local=await this.getSession(cwd);
    const free=()=>s===this.local && s.guardsDesktop && !signal.aborted && cycle===this.inputCycle && mode===this.getMode() &&
      !this.routes.size && !this.drafts.size && !this.flows.pending().length && !this.outputs.pending().length && !this.recognizing;
    if(!s.guardsDesktop)throw new ComputerRequestError("No local takeover guard.");
    if(s.desktopActivity?.active)throw new ComputerRequestError("Activity in progress.");
    if(!free())throw new ComputerRequestError("Desktop busy or unguarded.");
    const activity=await s.beginDesktopActivity("One local desktop shortcut",signal);
    try {
      if(activity==="active" || !free())throw new ComputerRequestError("Desktop changed.");
      const job=new AbortController(),cancel=AbortSignal.any([signal,job.signal]);
      const key="*quick*";this.routes.set(key,job);
      try {
        const result=await this.routeOwner.run(job,()=>work(s,cancel));
        if(cancel.aborted || s!==this.local || cycle!==this.inputCycle || mode!==this.getMode())throw Error("Interrupted");
        return result;
      }finally{this.routes.delete(key);}
    }finally{
      if(activity==="begun")await s.desktopActivity?.end("completed");
      if(activity!=="active" && s===this.local && cycle===this.inputCycle)await this.finishTurn(false);
    }
  }

  private async quickWindow(s:ComputerSession,ref:string,point:QuickPoint|undefined,cwd:string,signal:AbortSignal) {
    const address=this.address(computerSource("window",ref));
    const view=await this.read(address,cwd,["image",'capture:{"maxLongEdge":1280,"scale":1}'],signal);
    const frame=s.windowFrame(ref),state=view?.details.state,target=s.windowTarget(ref);
    if(!frame || !state || !target || view?.details.status!=="observed" || view.details.popup_hint ||
       view.details.observation_id!==frame.observation_id || !state.capture_id || !await s.quickNativeReady(ref,signal))throw Error("No current window");
    const layout=captureLayout(state,target,frame.size);
    if(point && (point.x<0||point.y<0||point.x>=layout.width||point.y>=layout.height))throw Error("Point outside image");
    // Changes to the title, window geometry or virtual desktop retire the target.
    // Keep only an in-memory digest, never the title or pixels in the binding.
    return {address,proof:createHash("sha256").update(JSON.stringify(layout)).digest("hex")};
  }

  private async quickBrowser(s:ComputerSession,ref:string,request:QuickPageRequest,signal:AbortSignal):Promise<QuickPageResult> {
    const address=this.address(computerSource("window",ref));
    this.retireWindow(ref);this.needsRead.add(ref);
    let receipt:QuickPageResult={status:"refused"};
    await this.activity(address,this.place(address),request.action==="bind"?"read":"browser",signal,async()=>{
      receipt=await s.quickPage(ref,request,signal);
      const status=receipt.status==="verified"?request.action==="bind"?"observed":"delivered":receipt.status;
      return {content:[],details:{window_ref:ref,status,mode:this.getMode()}} as ComputerResult;
    },"page",request.action==="bind");
    return receipt;
  }

  bindQuick(cwd:string,source:string|undefined,point:QuickPoint|undefined,signal:AbortSignal):Promise<QuickBinding> {
    return this.quickScope(cwd,signal,async(s,stop)=>{
      const address=source?this.address(source):undefined;
      if(address && address.kind!=="window")throw Error("Use a window, not an observation or viewport");
      const targets=s.quickTargets().filter(t=>!address || address.ref===t.ref);
      if(!source && !point && !targets.length)return {kind:"launcher",ref:"",proof:""};
      if(targets.length!==1)throw Error("No unique owned window");
      const {ref,kind}=targets[0];
      const proof=kind==="window" ? (await this.quickWindow(s,ref,point,cwd,stop)).proof :
        (await this.quickBrowser(s,ref,{action:"bind",point},stop)).proof;
      if(!proof)throw Error("No bound view");
      return {ref,kind,proof,point};
    });
  }

  runQuick(cwd:string,target:QuickBinding,action:QuickAction,short:boolean,signal:AbortSignal):Promise<QuickResult> {
    return this.quickScope(cwd,signal,async(s,stop)=>{
      const {ref,kind,point}=target;
      if(action==="calculator") {
        const address=this.address("computer:machine/local");
        const r=await this.activity(address,this.place(address),"open",stop,()=>s.quickCalculator(stop),"native");
        return {status:r.details.status==="observed"?"verified":r.details.status==="refused"?"refused":"unknown"};
      }
      if(!s.quickTargets().some(t=>t.ref===ref && t.kind===kind))return {status:"refused"};
      if(kind==="page") {
        const r=await this.quickBrowser(s,ref,{action,point,proof:target.proof,short},stop);
        if(r.status!=="verified" || !r.proof)return {status:r.status==="refused"?"refused":"unknown"};
        return {status:"verified",amount:r.amount,unit:r.unit,next:{...target,proof:r.proof}};
      }
      if(kind!=="window" || (action!=="up" && action!=="down"))return {status:"refused"};
      const live=await this.quickWindow(s,ref,point,cwd,stop);
      if(live.proof!==target.proof || stop.aborted)return {status:"refused"};
      const delta_y=(short?1:2)*(action==="down"?1:-1);
      const r=await this.input(live.address,cwd,{label:"scroll",motionOnly:true,point,
        native:{action:"scroll",delta_y,unit:"wheel_detents"},web:"Native wheel only"},stop);
      const m=r.details.scroll_motion;
      if(r.details.status==="delivered" && m?.verdict==="matched" && m.direction===action && m.displacement_px &&
         r.details.action_attempts?.length===1 && r.details.action_attempts[0].outcome==="delivered")
        return {status:"verified",amount:m.displacement_px,unit:"px",next:target};
      return {status:r.details.status==="refused"?"refused":"unknown"};
    });
  }

  /** Reserve a local window from initial discovery through verification. Nested calls use the
   * same public read/draft/flow admission paths. A second caller cannot consume their observations. */
  async autoRoute(raw: unknown, cwd: string, signal?: AbortSignal): Promise<RouteReceipt> {
    if (!this.fast) throw new ComputerRequestError("Automatic routing needs the fast trial.");
    const p=routeRequest(raw), address=this.address(p.window), mode=this.getMode(), epoch=this.flowEpoch;
    if (address.kind!=="window" || this.remoteWindow(address.ref)) throw new ComputerRequestError("A local window is required.");
    const ref=address.ref, inspection=p.action==="inspect";
    if (!inspection) this.checkFresh(ref);
    const {session}=await this.routeAddress(cwd,address,signal);
    const browser=session.isBrowserWindow(ref);
    const allowed=()=>session===this.local && mode===this.getMode() && epoch===this.flowEpoch &&
      (inspection ? session.canReadReceipt(ref) : browser ? session.canReadPageFrame(ref) : session.canFlowNative(ref));
    if (!allowed() || signal?.aborted || this.routes.has(ref) || this.flows.busy(ref) || this.drafts.has(ref))
      throw new ComputerRequestError("Not an eligible claimed local window, or another operation is active.");
    const job=new AbortController();this.routes.set(ref,job);
    const cancel=AbortSignal.any([job.signal,AbortSignal.timeout(p.timeout_ms??8000),...(signal?[signal]:[])]);
    try {
      return await this.routeOwner.run(job,()=>runRoute(p,{
        browser, allowed,
        inspect:()=>session.inspectControls(ref,p.label,mode,cancel),
        bare:()=>session.routeLeaf(ref,mode,cancel),
        read:kind=>this.read(address,cwd,kind==="ui"?["ui",'capture:{"max_elements":200,"max_depth":15}']:[kind],cancel),
        page:(id,label,draft)=>session.routePage(ref,id,label,draft,mode,cancel,p.expect),
        vision:observation=>this.vision({observation,within:p.visual!.within,find:{text:p.label!}},cwd,cancel),
        draft:command=>this.draft(command,cwd,cancel),
        flow:(command,guardRef)=>this.boundFlow(command,cwd,cancel,guardRef,true),
      },cancel));
    } finally {
      if (!inspection) this.retireWindow(ref);
      this.routes.delete(ref);
    }
  }

  /** A recipe is data, never authority. Spend the old generation synchronously,
   * before reading the live window. No fallback on mismatch, expiry or partial input. */
  private async workflow(raw:unknown,cwd:string,signal?:AbortSignal,matchOnly=false):Promise<FlowReceipt|WorkflowMatch>{
    const memory=this.workflows,s=this.local,cycle=this.inputCycle,epoch=this.flowEpoch;
    if(!memory || !s || !this.fast || this.getMode()!=="safe" || signal?.aborted)throw new ComputerRequestError("Workflows require the local Safe trial.");
    const p=workflowRequest(raw);
    if(p.action==="forget" || (p.action==="match")!==matchOnly)throw new ComputerRequestError("Use the workflow management path.");
    const address=this.address("observation" in p?p.observation:p.window);
    const ref=address.kind==="observation" && !address.hint && "observation" in p?this.snapshot(address.ref).target.window_ref:
      address.kind==="window" && (p.action==="reuse" || p.action==="match")?address.ref:undefined;
    if(!ref || this.remoteWindow(ref) || !s.desktopActivity?.active)throw new ComputerRequestError("Begin activity on the local workflow window first.");
    const browser=s.isBrowserWindow(ref),backend=browser?"browser":"native";
    const scope=fingerprint([cwd,backend,ref]);
    const allowed=()=>this.local===s && cycle===this.inputCycle && epoch===this.flowEpoch && !signal?.aborted &&
      this.getMode()==="safe" && s.desktopActivity?.active && s.quickTargets().some(t=>t.ref===ref && t.kind===(browser?"page":"window")) &&
      (browser || s.canFlowNative(ref));
    if(!allowed() || this.routes.has(ref) || this.routes.has("*quick*") || this.flows.busy(ref) || this.drafts.has(ref) || this.recognizing)
      throw new ComputerRequestError("Unowned, interrupted or busy workflow target.");
    const match=p.action==="match"?memory.find(ref,scope):undefined;
    const prior=p.action==="reuse"?memory.take(p.id,ref,scope):match?.entry;
    const template="template" in p?p.template:prior!.template,query="template" in p?p.query:"value" in p?p.value:undefined;
    const steps=match?undefined:instantiate(template,query);
    if(!browser && template.field)throw new ComputerRequestError("Only browser workflows support a search parameter.");
    if(p.action==="learn")memory.clear(ref);
    const job=new AbortController(),started=performance.now();this.routes.set(ref,job);
    const limit=Math.min(10000,prior?Math.max(1,Math.floor(prior.until-started)):10000);
    const cancel=AbortSignal.any([job.signal,AbortSignal.timeout(limit),...(signal?[signal]:[])]);
    const live=()=>allowed() && !cancel.aborted && this.routes.get(ref)===job && performance.now()-started<limit;
    try {
      return await this.routeOwner.run(job,async()=>{
        const target=this.address(computerSource("window",ref));
        let id:string;
        if(p.action==="reuse" || p.action==="match"){
          // A UI-only projection cannot clear the retired-image fence. Take
          // one full native grounding read, then use UIA only for the flow.
          const read=await this.read(target,cwd,[browser?"dom":"full"],cancel);
          if(!live() || read?.details.status!=="observed" || !read.details.observation_id)throw new ComputerRequestError("Cannot refresh the workflow window.");
          id=read.details.observation_id;
        }else if(address.kind==="observation")id=address.ref;
        else throw new ComputerRequestError("No workflow observation.");
        this.checkFresh(ref);
        const view=this.snapshot(id);
        if(!live() || view.target.window_ref!==ref || view.result.details.popup_hint)throw new ComputerRequestError("Invalid workflow source.");
        const controls=surface(template);
        const proof=browser?await s.workflowPage(ref,id,controls,cancel):nativeWorkflowProof(view.result,s.windowTarget(ref)!,controls,template.initial);
        if(!live() || !proof || (prior && prior.proof!==proof))throw new ComputerRequestError("Workflow state, controls or document changed. No input sent.");
        if(match && memory.find(ref,scope).id===match.id)return {state:"matched" as const,id:match.id,uses:match.entry.uses,
          buttons:template.buttons.slice(),parameterized:!!template.field,field:template.field,states:[template.initial,...template.results]};
        if(!steps)throw new ComputerRequestError("Workflow expired during matching.");
        const budget=Math.floor(limit-(performance.now()-started));
        if(budget<500)throw new ComputerRequestError("Insufficient workflow budget.");
        const result=await this.boundFlow({action:"run",observation:computerSource("observation",id),steps,stable:2,timeout_ms:budget},cwd,cancel,
          undefined,false,{template,proof,query,pipeline:!("pipeline" in p) || p.pipeline!==false});
        result.elapsed_ms=Math.ceil(performance.now()-started);
        if(result.pipeline)this.pipelineStats?.(result.pipeline);
        if(!live() || !verifiedRun(result,steps.length,backend)){
          if(result.outcome==="verified")return {...result,outcome:"unknown" as const,reason:"Workflow interrupted. Do not replay."};
          return result;
        }
        result.workflow=memory.complete(p.action==="reuse"?"reuse":p.action==="once"?"once":"learn",{ref,scope,proof,template},prior);
        return result;
      });
    }catch(error){
      if(match)memory.clear(ref);
      throw error;
    }finally{
      this.retireWindow(ref);this.needsRead.add(ref);
      if(this.routes.get(ref)===job)this.routes.delete(ref);
    }
  }

  async matchWorkflow(raw:unknown,cwd:string,signal?:AbortSignal){
    const note=await this.workflow(raw,cwd,signal,true);
    if(!("state" in note))throw new ComputerRequestError("No matching workflow");
    return note;
  }

  forgetWorkflow(raw:unknown,cwd:string){
    const p=workflowRequest(raw),memory=this.workflows;
    if(!memory || p.action!=="forget" || !this.local)throw new ComputerRequestError("Unknown workflow");
    const a=this.address(p.window);
    if(a.kind!=="window" || this.routes.has(a.ref))throw new ComputerRequestError("Unknown or busy window");
    memory.take(p.id,a.ref,fingerprint([cwd,this.local.isBrowserWindow(a.ref)?"browser":"native",a.ref]));
  }

  /** Only a current local observation authorizes its own kind of flow. No backend fallback. */
  async flow(raw: unknown, cwd: string, signal?: AbortSignal): Promise<FlowReceipt> {
    if(raw && typeof raw==="object" && "workflow" in raw){
      const r=await this.workflow(raw,cwd,signal);
      if("state" in r)throw new ComputerRequestError("Read-only match is not a flow.");
      return r;
    }
    return this.boundFlow(raw,cwd,signal);
  }
  private async boundFlow(raw: unknown, cwd: string, signal?: AbortSignal, guardRef?:string, routed=false,
    workflow?:{template:Blueprint;proof:string;query?:string;pipeline:boolean}): Promise<FlowReceipt> {
    if (!this.fast) throw new ComputerRequestError("Window flows need the fast trial.");
    const request = flowRequest(raw);
    if ("id" in request) return this.flows.control(request.id, request.action, signal, request.after);
    if (("visual" in request || "observe" in request) && request.observation.startsWith("frame:")) {
      const origin = request.observation.slice(6), kept = this.visualFrames.get(origin);
      if (!kept) throw new ComputerRequestError("Use frame:<id> from a fresh local disposable browser page-image.");
      const window = kept.window, epoch = this.flowEpoch, mode = this.getMode();
      const { session } = await this.route(cwd, { window_ref:window }, signal);
      const check = () => {
        if (session !== this.local || !session.isBrowserWindow(window) || epoch !== this.flowEpoch || mode !== this.getMode() || this.visualFrames.get(origin) !== kept)
          throw new ComputerRequestError("Page frame or permission expired.");
      };
      let id: string;
      if ("observe" in request) {
        const observer = await RegionObserver.prepare(request.observe, request.stable, kept.png, kept.frame, origin);
        check();
        id = this.flows.start(window, origin, request.monitorPlan, (tick, stop) => session.visualPageTick(window, mode, stop, { observer, tick }), signal, "page-monitor");
        this.needsRead.add(window);
      } else {
        if (request.visual.steps.some(s => s.action === "space")) throw new ComputerRequestError("Page visual flows take wait and click only.");
        const rule = request.visual.steps[0].when;
        const pin = rule?.match === "semantic" ? this.pins.take(window, request.observation, mode, rule) : undefined;
        const matcher = await PixelMatcher.prepare(kept.png, kept.frame, request.visual, pin);
        matcher.remember(origin);
        check(); this.checkFresh(window);
        id = this.flows.start(window, origin, request.pixelPlan, (tick, stop) => session.visualPageTick(window, mode, stop, { matcher, tick, routed }), signal, "page-visual");
        if (movesTarget(request.visual)) this.needsRead.add(window);
      }
      this.retireWindow(window);
      return this.flows.control(id, request.action === "run" ? "wait" : "observe" in request ? "armed" : "status", signal);
    }
    const address = this.address(request.observation);
    if (address.kind !== "observation" || address.hint) throw new ComputerRequestError("Give a current observation, not a window or ref.");
    const snapshot = this.snapshot(address.ref), window = snapshot.target.window_ref;
    if (!window || this.remoteWindow(window)) throw new ComputerRequestError("Flows require a local session-opened window.");
    const epoch = this.flowEpoch;
    const { session } = await this.route(cwd, snapshot.target, signal);
    if (epoch !== this.flowEpoch) throw new ComputerRequestError("Cancelled before starting the flow.");
    if (session !== this.local || !this.grantsAuthority(address)) throw new ComputerRequestError("Stale observation. Read again.");
    this.checkFresh(window);
    const browser = session.isBrowserWindow(window), mode = this.getMode();
    let initial: string | undefined = address.ref;
    const consume = () => { const first = initial; initial = undefined; return first; };
    let id: string;
    if ("observe" in request) {
      const frame = session.windowFrame(window), state = snapshot.result.details.state;
      if (browser || !snapshot.displayedImage || frame?.observation_id !== address.ref || !state || !session.canFlowNative(window, true))
        throw new ComputerRequestError("Monitoring needs a current image Read of a claimed local app, or a disposable page-image.");
      const geometry = captureLayout(state, session.windowTarget(window)!, frame.size);
      const observer = await RegionObserver.prepare(request.observe, request.stable, frame.png, geometry, frame.observation_id);
      if (epoch !== this.flowEpoch || mode !== this.getMode() || !this.grantsAuthority(address) || !session.canFlowNative(window, true))
        throw new ComputerRequestError("Monitor observation or permission expired.");
      id = this.flows.start(window, address.ref, request.monitorPlan, (_tick, stop) =>
        session.monitorTick(window, consume(), mode, observer, geometry, stop), signal, "monitor");
      this.needsRead.add(window);
    } else if ("visual" in request) {
      if (browser || !snapshot.displayedImage || !session.canFlowNative(window, true))
        throw new ComputerRequestError("Visual flows need an explicit image Read of a session-opened local Windows app.");
      const rule = request.visual.steps[0].when;
      const pin = rule?.match === "semantic" ? this.pins.take(window, address.ref, mode, rule) : undefined;
      const visual = await VisualFlow.prepare(snapshot.result, session.windowTarget(window)!, session.windowFrame(window), request.visual, pin);
      // The original frame may have been spent while decoding it.
      if (epoch !== this.flowEpoch || mode !== this.getMode() || !this.grantsAuthority(address) || !session.canFlowNative(window, true))
        throw new ComputerRequestError("Visual observation or permission expired. Read again.");
      id = this.flows.start(window, address.ref, request.pixelPlan, (tick, stop) =>
        session.nativeFlowTick(window, consume(), mode, stop, { visual, tick, routed }), signal, "visual");
      if (movesTarget(request.visual)) this.needsRead.add(window);
    } else {
      const revision = browser ? snapshot.result.details.dom?.flowRevision : address.ref;
      if (!revision) throw new ComputerRequestError("Read the current page of a local disposable browser first.");
      if (!browser && !session.canFlowNative(window)) throw new ComputerRequestError("Native flows require a session-opened, claimed Windows application with UI Automation.");
      if (routed) {
        const step=request.plan.steps[0];
        if ((browser && !guardRef) || request.plan.steps.length!==1 || step.action?.action!=="click") throw new ComputerRequestError("Bad route binding.");
        step.routed=true;
        if(browser){step.routeRef=guardRef;step.readyHint=true;}
      }
      if(workflow){
        const {template:t,query,proof}=workflow;
        if(!this.workflows || mode!=="safe" || signal?.aborted || !session.guardsDesktop || request.plan.steps.length!==t.buttons.length+Number(!!t.field))
          throw new ComputerRequestError("Workflow binding expired.");
        for(const [index,step] of request.plan.steps.entries()){
          const before=step.before.at(-1)?.value;
          if(!before)throw new ComputerRequestError("Missing workflow precondition.");
          step.workflow={...surface(t),proof,index,before,query};
        }
        if(workflow.pipeline)request.plan.ahead=request.plan.steps.slice(1).map(({before,expect})=>({before,expect}));
      }
      const ui = browser ? undefined : new NativeFlow(snapshot.result, session.windowTarget(window)!, request.plan);
      id = this.flows.start(window, revision, request.plan, (tick, stop) => {
        if (mode !== this.getMode()) return Promise.resolve({ state: "stop", reason: "Computer mode changed." });
        if(workflow && (stop.aborted || this.local!==session || epoch!==this.flowEpoch || !session.desktopActivity?.active ||
          !session.quickTargets().some(t=>t.ref===window && t.kind===(browser?"page":"window"))))
          return Promise.resolve({state:"stop",reason:"Workflow authorization ended."});
        return ui ? session.nativeFlowTick(window, consume(), mode, stop, { ui, tick }) : session.flowTick(window, consume(), tick, stop);
      }, signal, browser ? "browser" : "native");
    }
    this.retireWindow(window);
    return this.flows.control(id, request.action === "run" ? "wait" : "observe" in request ? "armed" : "status", signal);
  }

  /**
   * Run one page operation (navigation, tabs, dialogs, files, page code) in a browser window by its address. The
   * window's earlier observations retire, and the page's next snapshot becomes its current observation.
   */
  async browserAction(address: ComputerAddress, cwd: string, command: Record<string, unknown>, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "window") throw new ComputerRequestError("computer_browser needs the window address of a browser opened with computer_open or attached to it.");
    this.checkFresh(address.ref);
    if (!PAGE_ACTIONS.includes(String(command.action))) throw new ComputerRequestError(`computer_browser runs ${PAGE_ACTIONS.join(", ")}.`);
    let action;
    try { action = validateWebAction(command); }
    catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
    const place = this.place(address);
    const cycle=this.inputCycle;
    const session = await this.sessionFor(cwd, { window_ref: address.ref }, signal);
    this.checkCycle(cycle);
    this.retireWindow(address.ref);
    const result = await this.activity(address, place, "browser", signal, () => {
      this.checkCycle(cycle);return session.actPage(address.ref, action, signal);
    }, "page");
    if(cycle!==this.inputCycle)return this.interrupted(address.ref,result);
    return this.stamp(place, result.details.dom ? this.remember({ window_ref: address.ref }, result) : result);
  }
  /**
   * One typed input on a window by its address. The window picks the backend: Playwright for page refs, locators
   * and CSS points of a browser page, the native driver and UI Automation otherwise. Native points are pixels of the
   * window's latest image; without a current one the window is captured first. The receipt names its machine.
   */
  async input(address: ComputerAddress, cwd: string, plan: InputPlan, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "window" && address.kind !== "viewport")
      throw new ComputerRequestError("Give the window address from Search, Read or a name, such as computer:<machine>/w3qk or computer:game, or a viewport address such as computer:game/pano.");
    const w=this.sensing;
    if(w?.ref===address.ref && w.staged)throw new ComputerRequestError("A preflight already reserved this view. Do not replay.");
    if(w?.ref===address.ref)return this.guardedInput(w,address,structuredClone(plan),cwd,signal);
    return this.ordinaryInput(address,cwd,plan,signal);
  }

  private async guardedInput(w:Sensing,address:ComputerAddress & {ref:string},plan:InputPlan,cwd:string,signal?:AbortSignal):Promise<ComputerResult>{
    if(w.checking)throw new ComputerRequestError("The sensor is busy; do not queue input.");
    w.checking=true;
    const refused=():ComputerResult=>({content:[{type:"text",text:"Sense guard: stale or unsupported plan. No input sent. Inspect a fresh window and decide again."}],
      isError:true,details:{status:"refused",mode:this.getMode(),window_ref:w.ref,state:{code:"sense_recheck_required"},sense:w.observer.report()}});
    try {
      const allowed=address.kind==="window" && !plan.then && !plan.foreground && !plan.target && !plan.space &&
        (w.page ? plan.frameId===w.origin && plan.label==="click" && !!plan.point && typeof plan.native!=="string" &&
          plan.native.action==="click" && !plan.native.button && !plan.native.modifiers && !plan.native.count
          : plan.label==="scroll" && plan.motionOnly && !plan.frameId && typeof plan.native!=="string" &&
            plan.native.action==="scroll" && plan.native.unit==="wheel_detents" && !!plan.native.delta_x!==!!plan.native.delta_y);
      if(!allowed || !w.valid() || !await w.observer.check(w.grab,signal) || !w.valid() || w.job.signal.aborted || w.started===undefined || !w.lastId ||
          this.sensing!==w || signal?.aborted){
        await w.observer.close();return refused();
      }
      if(!w.page && !w.session.restrictSensedWheel(w.ref,w.origin,w.started+250,plan.point))return refused();
      const cancel=signal?AbortSignal.any([signal,w.job.signal]):w.job.signal;
      const guarded=w.page?{...plan,senseProof:w.lastId}:plan;
      const result=await this.routeOwner.run(w.job,()=>this.ordinaryInput(address,cwd,guarded,cancel));
      return {...result,details:{...result.details,observation_id:undefined,dom:undefined,successor:{reason:"Guard consumed. Read again before further input."},sense:w.observer.report()}};
    }finally{await this.releaseSense(w,false);}
  }

  /** Only veto an already scoped point or a motion-only request. This path
   * never collects a frame or promotes a cached screenshot to input authority. */
  private progressCheck(ref:string,s:ComputerSession,p:InputPlan){
    const guard=this.progress;
    if(!guard?.active || this.getMode()!=="safe" || this.local!==s || !s.desktopActivity?.active ||
       (p.label!=="click" && p.label!=="scroll"))return;
    const page=s.isBrowserWindow(ref);
    if(!s.quickTargets().some(t=>t.ref===ref && t.kind===(page?"page":"window")))return;
    const scope=(page?"page:":"window:")+ref;
    const blocked=guard.blocked(scope);if(blocked)return blocked;
    if(p.then || p.target)return;
    if(p.motionOnly && typeof p.native!=="string" && p.label==="scroll" && (!page || p.space!=="window"))
      return guard.enter(scope,{kind:"wheel",dx:Number(p.native.delta_x??0),dy:Number(p.native.delta_y??0)});
    if(!p.point || p.label!=="click" || typeof p.native==="string" || p.native.action!=="click" ||
       p.native.count || p.native.button || p.native.modifiers)return;
    const frame=page?undefined:s.windowFrame(ref);
    const kept=page && p.frameId?this.visualFrames.get(p.frameId):undefined;
    const png=kept?.window===ref?kept.png:frame && s.holdsObservation(ref,frame.observation_id) &&
      this.snapshots.get(frame.observation_id)?.displayedImage?frame.png:undefined;
    if(png)return guard.enter(scope,{kind:"click",png,x:p.point.x,y:p.point.y});
  }

  private async ordinaryInput(address:ComputerAddress & {ref:string},cwd:string,plan:InputPlan,signal?:AbortSignal):Promise<ComputerResult>{
    this.checkFresh(address.ref);
    // In a viewport, points are pixels of the viewport's image and its pixels show what the action changed.
    const viewport = address.kind === "viewport" ? this.viewport(address) : undefined;
    if (viewport && plan.space !== undefined) throw new ComputerRequestError("space does not apply in a viewport: its points are pixels of the viewport's image.");
    const place = this.place(address);
    const cycle=this.inputCycle;
    const session = await this.sessionFor(cwd, { window_ref: address.ref }, signal);
    this.checkCycle(cycle);
    if (plan.motionOnly) {
      const page=usesPage(plan,session.isBrowserWindow(address.ref),!!viewport);
      if(!this.fast || plan.label!=="scroll" || plan.target!==undefined || session!==this.local ||
        (page ? !plan.point || !session.canReadPageFrame(address.ref) : !session.canReadReceipt(address.ref)))
        throw new ComputerRequestError("Motion-only feedback requires a claimed Windows wheel target or a point on a disposable page.");
    }
    const check=viewport?undefined:this.progressCheck(address.ref,session,plan);
    if(check && "stop" in check){
      if(check.stop!=="busy"){this.retireWindow(address.ref);this.needsRead.add(address.ref);}
      return {isError:true,content:[{type:"text",text:`Visual progress guard: ${check.stop}. This request sent nothing. Stop and inspect; do not replay or switch routes.`}],
        details:{window_ref:address.ref,mode:this.getMode(),status:"refused",action_attempts:[],state:{code:"visual_progress_"+check.stop}}};
    }
    let done:ComputerResult|undefined;
    try{
      const result=await this.inputAt(address, session, plan, cwd, place, signal, viewport);
      done=cycle===this.inputCycle?result:this.interrupted(address.ref,result);
      return done;
    }finally{check?.finish(done);}
  }

  private interrupted(ref:string,result:ComputerResult):ComputerResult {
    this.retireWindow(ref);this.needsRead.add(ref);
    const attempts=result.details.action_attempts, uncertain=result.details.status!=="refused" || attempts?.some(a=>a.outcome!=="refused");
    return {content:[{type:"text",text:"Desktop input changed or stopped. Stop; no replay. Wait for resume, then read the current window again."}],isError:true,
      details:{status:uncertain?"unknown":"refused",mode:this.getMode(),window_ref:ref,action_attempts:attempts,state:{code:"input_generation_expired"}}};
  }

  private async inputAt(address: ComputerAddress & { ref: string }, session: ComputerSession,
    plan: InputPlan, cwd: string, place: Place | undefined, signal?: AbortSignal, viewport?: Viewport): Promise<ComputerResult> {
    const window = address.ref;
    const cycle=this.inputCycle;
    const runStep = (step: InputPlan) => this.activity(address, place, activityKind(step.label), signal,
      () => {this.checkCycle(cycle);return this.inputStep(window, session, step, cwd, signal, viewport);},
      usesPage(step, session.isBrowserWindow(window), !!viewport) ? "page" : "native", false, { eligible: true });
    const started = performance.now();
    // The first step spends native hints. Bind a unique continuation before changing the first target.
    let follow = plan.then;
    if (follow && refKind(follow.target) === "hint") {
      const view = session.inputView(window);
      const element = this.hinted(view, follow.target as string);
      const target = uniqueNativeLocator(view.native!.ui!, element);
      if (!target) return this.stamp(place, { content: [{ type: "text",
        text: "The native continuation cannot be identified uniquely from this UI tree. Nothing was sent; give an explicit locator or refresh the full window." }],
        details: { status: "refused", mode: this.getMode(), window_ref: window }, isError: true });
      follow = { ...follow, target, ...(session.isBrowserWindow(window) && !viewport ? { space: "window" as const } : {}) };
    }
    let result = await runStep(plan);
    // A follow-up such as Enter after typing runs only after the first part was delivered.
    if (follow && cycle===this.inputCycle && !signal?.aborted && result.details.status === "delivered") {
      // Keys that follow input which needed the focus need it too.
      if (result.details.action_capability?.requested_delivery === "foreground") follow = { ...follow, foreground: true };
      const prior = result.details.action_attempts ?? [];
      try {
        const next = await runStep(follow);
        const offset = (prior.at(-1)?.step ?? 0) + 1;
        const attempts = [...prior, ...(next.details.action_attempts ?? []).map(row => ({ ...row, step: row.step + offset }))];
        result = { ...next, content: [...result.content, ...next.content],
          details: { ...next.details, ...(attempts.length ? { action_attempts: attempts } : {}) } };
      } catch (error) { result = afterDispatchError(result, error); }
    }
    return this.stamp(place, ComputerResources.watched(result, session.markWatches(window, plan.label, started, performance.now())));
  }
  /** An action's receipt with its spans in the running watches of its window. */
  private static watched(result: ComputerResult, spans: NonNullable<ComputerResult["details"]["watch_spans"]>): ComputerResult {
    return spans.length ? { ...result, details: { ...result.details, watch_spans: spans } } : result;
  }
  /**
   * Start a watch for computer_record: frames of a window, or of a viewport at its own pixels, captured in the
   * background while the agent acts. The receipt names the sequence address that grows until watch_stop.
   */
  async watch(address: ComputerAddress, cwd: string, options: { fps?: number; timeout_ms?: number; maxLongEdge?: number }, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "window" && address.kind !== "viewport")
      throw new ComputerRequestError("watch takes a window address, or a viewport address from computer_view such as computer:game/pano to watch part of a window.");
    const viewport = address.kind === "viewport" ? this.viewport(address) : undefined;
    const place = this.place(address);
    const session = await this.sessionFor(cwd, { window_ref: address.ref }, signal);
    const watching = viewport ? viewportSource(viewport.window_ref, viewport.name) : computerSource("window", address.ref);
    return this.stamp(place, await this.activity(address, place, "record", signal, () => session.startWatch(address.ref, watching, {
      fps: options.fps ?? WATCH_DEFAULTS.fps, timeout_ms: options.timeout_ms ?? WATCH_DEFAULTS.timeout_ms,
      maxLongEdge: options.maxLongEdge ?? WATCH_DEFAULTS.maxLongEdge, ...(viewport ? { crop: viewport.rect } : {}),
    }, signal), "native", true));
  }
  /** Stop a watch: its contact sheet with actions marked, change statistics and files, in `to` (a workspace folder) when given. */
  async stopWatch(address: ComputerAddress, cwd: string, options: { to?: string; video?: boolean }, signal?: AbortSignal): Promise<ComputerResult> {
    if (address.kind !== "sequence") throw new ComputerRequestError("watch_stop takes the sequence address its watch returned.");
    const place = this.place(address);
    const { session } = await this.routeAddress(cwd, address, signal);
    return this.stamp(place, await this.activity(address, place, "record", signal, () => session.stopWatch(address.ref, {
      ...(options.to !== undefined ? { dir: resolve(cwd, options.to) } : {}), animation: options.video === true,
    }), "native", true));
  }
  private async inputStep(window: string, session: ComputerSession, plan: InputPlan, cwd: string, signal?: AbortSignal, viewport?: Viewport): Promise<ComputerResult> {
    const ref = refKind(plan.target);
    const browser = session.isBrowserWindow(window);
    if (plan.frameId !== undefined) {
      if (!browser || viewport || plan.label !== "click" || !plan.point || plan.target !== undefined || plan.space !== undefined)
        throw new ComputerRequestError("A page-image frame click needs x and y on the browser window that returned the frame.");
      return this.pageInput(window, session, plan, cwd, signal);
    }
    // A viewport of a browser window is pixels of the window, like space "window".
    if (usesPage(plan, browser, !!viewport)) return this.pageInput(window, session, plan, cwd, signal);
    if (plan.space !== undefined && !browser) throw new ComputerRequestError("space applies to browser windows only; points on other windows are pixels of the window's latest image.");
    if (ref === "page") throw new ComputerRequestError(`${plan.target} is a page ref from a DOM Read; ${browser ? "omit space: \"window\" to act on the page" : "this window is not a browser page, so use a ref from its latest Read or a Playwright locator"}.`);
    return this.nativeStep(window, session, plan, cwd, signal, viewport);
  }

  /** Typed input on the active page of a browser window through Playwright; a current DOM observation gives the change list. */
  private async pageInput(window: string, session: ComputerSession, plan: InputPlan, cwd: string, signal?: AbortSignal): Promise<ComputerResult> {
    if (typeof plan.web === "string") throw new ComputerRequestError(plan.web);
    if (plan.foreground) throw new ComputerRequestError("foreground applies to native windows and to space: \"window\"; page input goes through Playwright and needs no focus.");
    // A page timeline carries its own points and targets; other page actions take the element target.
    const target = plan.web.action !== "timeline" && typeof plan.target === "string" ? refKind(plan.target) === "page" ? { ref: plan.target } : plan.target : undefined;
    const command = { ...plan.web, ...(target !== undefined ? { target } : {}) };
    let action: WebAction;
    try { action = validateWebAction(command); }
    catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
    const dom = session.inputView(window).dom;
    if (plan.frameId === undefined && dom && this.snapshots.has(dom)) return this.performAt({ kind: "observation", ref: dom, source: computerSource("observation", dom) }, cwd, JSON.stringify(command), signal,undefined,plan.motionOnly);
    if (plan.motionOnly)throw new ComputerRequestError("Motion-only page input requires a current DOM read.");
    this.retireWindow(window);
    const result = await session.actPage(window, action, signal, plan.frameId,plan.senseProof);
    return result.details.dom ? this.remember({ window_ref: window }, result) : result;
  }

  /**
   * Typed input on a native window: a locator resolves in fresh UI walks, a ref of the latest Read and points use the
   * window's current observation, captured first when there is none with the pixels a point needs. A click or scroll
   * on a target goes through UI Automation; when no pattern carries it, which sends nothing, it goes again as real input.
   */
  private async nativeStep(window: string, session: ComputerSession, plan: InputPlan, cwd: string, signal?: AbortSignal, viewport?: Viewport): Promise<ComputerResult> {
    const cycle=this.inputCycle;
    if (typeof plan.native === "string") throw new ComputerRequestError(plan.native);
    const command: Record<string, unknown> = structuredClone(plan.native);
    const action = String(command.action);
    // What the agent sees structurally is pressed structurally: a click or scroll on a target goes through UI Automation
    // alone, and the driver refuses before sending anything when no pattern carries it. Points, keys, drags and timelines
    // go to the window in the background unless the agent asks for the foreground; semantic actions and menus are UI
    // Automation calls of their own. No pattern carries a multi-click.
    const input = !isSemanticAction(action) && action !== "menu";
    const foreground = plan.foreground === true && input;
    const structural = !plan.real && !foreground && plan.target !== undefined && plan.point === undefined && STRUCTURAL.includes(action) && command.unit === undefined && command.modifiers === undefined && command.count === undefined;
    if (structural) command.uia_only = true;
    // A hover moves the real pointer: hover states and tooltips follow the cursor, not window messages.
    else if (action === "hover") command.delivery_mode = "foreground";
    // A key hold is a held key-state change that Windows gives only to the foreground; the driver refuses it in the background.
    else if (action === "hold") command.delivery_mode = "foreground";
    else if (input) command.delivery_mode = foreground ? "foreground" : "background";
    let target = plan.target;
    let view = session.inputView(window);
    // The registry decides whether an observation still grounds input: a detail Read, a sequence or the registry's
    // size limit can spend it while the session still names it as the window's current one.
    const current = view.native && this.snapshots.get(view.native.id);
    // Never replace a sensed observation with an automatic quiet capture, even on registry eviction.
    if(this.sensing?.ref===window && (!current || this.sensing.origin!==view.native?.id || !view.native.width))
      throw new ComputerRequestError("The sensed image expired. Read the window again.");
    if (view.native && !current) view = { ...view, native: undefined };
    // Actions that only exist on locators take a ref of the latest Read as the locator that names its element.
    if (refKind(target) === "hint" && (LOCATOR_ONLY.includes(action) || command.option !== undefined)) target = suggestLocator(this.hinted(view, target as string));
    if (command.option !== undefined) {
      if (refKind(target) !== "locator") throw new ComputerRequestError(`${plan.label} with values needs the list as target.`);
      target = `${target}.getByRole("option", { name: ${JSON.stringify(command.option)}, exact: true })`;
      delete command.option;
    }
    let result: ComputerResult;
    // The viewport's part of the window's full-resolution capture, when the action is in a viewport.
    let box: PixelBox | undefined;
    // What the real-input retry sends: the input observation is spent by then, so its refs become locators or points.
    let retry = (): InputPlan => plan;
    if (refKind(target) === "locator") {
      if (plan.end) throw new ComputerRequestError(`${plan.label} takes refs of the window's latest Read or points, not locators.`);
      result = await this.performAt({ kind: "window", ref: window, source: computerSource("window", window) }, cwd, JSON.stringify({ ...command, target }), signal);
    } else {
      const hint = refKind(target) === "hint" ? target as string : undefined;
      // Only a locator waits for its element; refs and points act on the current observation at once.
      delete command.timeout_ms;
      const pixels = plan.point !== undefined || plan.end !== undefined || command.unit === "wheel_detents" || action === "timeline";
      if (hint) this.hinted(view, hint);
      else if (!view.native || pixels && view.native.width === undefined || viewport && !view.native.full) {
        // A quiet capture: the image the agent saw stays the space of its points. A viewport maps its points into a
        // full-resolution capture; other points go to a capture the size of the agent's latest image.
        const seen = view.seen ? Math.max(64, view.seen.width, view.seen.height) : undefined;
        this.retireWindow(window, "native");
        const captured = this.remember({ window_ref: window }, await (viewport ? session.observeFull(window, signal, inputGranularity(current))
          : session.observeQuiet(window, signal, { granularity: "image", ...(seen && seen <= FULL_RESOLUTION ? { maxLongEdge: seen, scale: 1 } : {}) })));
        this.checkCycle(cycle);
        if (captured.details.status !== "observed") return captured;
        view = session.inputView(window);
      }
      const native = view.native!;
      if (pixels && native.width === undefined) throw new ComputerRequestError(`${plan.label} at a point needs the window's pixels: Read the window with an image, or give a locator.`);
      // Points are in the latest image the agent saw; the current observation can be a capture of another size.
      const sx = native.width && view.seen ? native.width / view.seen.width : 1, sy = native.height && view.seen ? native.height / view.seen.height : 1;
      // In a viewport they are pixels of its image instead, mapped into the full-resolution capture.
      box = viewport && native.full ? clipViewport(viewport.rect, { width: native.width!, height: native.height! }) : undefined;
      if (viewport && !hint && !box) throw new ComputerRequestError(`${viewportSource(viewport.window_ref, viewport.name)} lies outside its window now. Move it with computer_view.`);
      const at = (point: InputPoint) => {
        if (!box) return { x: Math.min(native.width! - 1, Math.round(point.x * sx)), y: Math.min(native.height! - 1, Math.round(point.y * sy)) };
        const inside = windowPoint(box, point), image = viewportImageSize(box);
        if (!inside) throw new ComputerRequestError(`${point.x},${point.y} lies outside ${viewportSource(viewport!.window_ref, viewport!.name)}: its image is ${image.width}x${image.height}.`);
        return inside;
      };
      const seen = (point: InputPoint) => box ? viewportPoint(box, point) : { x: point.x / sx, y: point.y / sy };
      const centre = (ref: string) => {
        const box = this.hinted(view, ref).bounds.window_image;
        if (!box || native.width === undefined) throw new ComputerRequestError(`${ref} has no place in the window's image; give a point or a locator.`);
        return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
      };
      if (action === "drag") {
        const from = hint ? centre(hint) : plan.point ? at(plan.point) : undefined;
        const end = plan.end?.target !== undefined ? refKind(plan.end.target) === "hint" ? centre(plan.end.target as string) : undefined : plan.end?.point ? at(plan.end.point) : undefined;
        if (!from || !end) throw new ComputerRequestError("drag on a native window goes from and to refs of the window's latest Read or points.");
        Object.assign(command, { from_x: from.x, from_y: from.y, to_x: end.x, to_y: end.y });
        if (Array.isArray(command.via)) command.via = (command.via as InputPoint[]).map(at);
        retry = () => ({ ...plan, target: undefined, point: seen(from), end: { point: seen(end) } });
      } else if (action === "timeline") {
        command.events = (command.events as Record<string, unknown>[]).map(event => typeof event.x === "number" && typeof event.y === "number" ? { ...event, ...at(event as unknown as InputPoint) } : event);
      } else if (plan.point) Object.assign(command, at(plan.point));
      else if (command.unit === "wheel_detents") Object.assign(command, box ? { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) } : { x: Math.floor(native.width! / 2), y: Math.floor(native.height! / 2) });
      if (hint && action !== "drag") retry = () => NATIVE_LOCATOR_ACTIONS.includes(LOCATOR_VERBS[action] ?? action) ? { ...plan, target: suggestLocator(this.hinted(view, hint)) }
        : { ...plan, target: undefined, point: seen(centre(hint)) };
      const observation = { kind: "observation" as const, ref: native.id, source: computerSource("observation", native.id), ...(hint && action !== "drag" ? { hint } : {}) };
      result = await this.performAt(observation, cwd, JSON.stringify(command), signal, box, plan.motionOnly);
    }
    if (viewport) result = { ...result, details: { ...result.details, viewport: ComputerResources.viewportDetails(viewport, box ?? viewport.rect) } };
    const capability = result.details.action_capability;
    // The driver refuses, before sending anything, a route it knows the target cannot take. Taking the focus does not pass
    // Windows' integrity barrier, so a refusal for an elevated window stays the answer.
    const background = command.delivery_mode === "background";
    if (!structural && !background || result.details.status !== "refused" || capability?.background !== "unavailable" ||
        capability.code === "background_uipi_blocked" || result.details.action_attempts?.some(a => a.outcome !== "refused") ||
        cycle!==this.inputCycle || signal?.aborted || plan.motionOnly) return result;
    // A ref acted on a capture without the viewport's pixels; its retry point is in the window's latest image.
    // The structural retry goes to the window in the background and can take the foreground from there.
    let again: ComputerResult;
    try {
      again = await this.nativeStep(window, session, structural ? { ...retry(), real: true } : { ...retry(), foreground: true }, cwd, signal, box ? viewport : undefined);
    } catch (error) { return afterDispatchError(result, error); }
    const prior = result.details.action_attempts ?? [];
    const offset = (prior.at(-1)?.attempt ?? 0) + 1;
    const attempts = [...prior, ...(again.details.action_attempts ?? []).map(row => ({ ...row, attempt: row.attempt + offset }))];
    const delivered = again.details.status === "delivered";
    const deliveredForeground = delivered && again.details.action_capability?.actual_delivery === "foreground";
    const note = structural ? `No UI Automation pattern of the target carried this ${plan.label}, so this call ${delivered ? "sent" : "attempted"} it as input to the window.`
      : `This window does not take this ${plan.label} in the background${capability.code === "background_occluded" ? " while another window covers the point" : ""}, so this call ${deliveredForeground ? "took the focus for it" : "requested a foreground retry"}.`;
    return { ...again, content: [{ type: "text", text: note }, ...again.content],
      details: { ...again.details, ...(attempts.length ? { action_attempts: attempts } : {}),
        ...(viewport ? { viewport: again.details.viewport ?? result.details.viewport } : {}) } };
  }

  /** The element of a ref in the window's current observation. */
  private hinted(view: ReturnType<ComputerSession["inputView"]>, hint: string): UiElement {
    const element = view.native?.ui?.elements.find(item => item.hint === hint);
    if (!element) throw new ComputerRequestError(`${hint} is not a ref of this window's latest Read, or input since then spent it: Read the window again, or give a Playwright locator.`);
    return element;
  }
  /** Dispatch exactly one JSON command of a computer_* tool against its address-bound target; the receipt names its machine. */
  async perform(address: ComputerAddress, cwd: string, value: string, signal?: AbortSignal): Promise<ComputerResult> {
    const place = this.place(address);
    const cycle=this.inputCycle;
    const run = () => {this.checkCycle(cycle);return this.performAt(address, cwd, value, signal);};
    if (!place) return this.stamp(place, await run());
    const command = commandObject(value);
    const action = command.action;
    const nativeOpen = !place.sandbox && action === "open" && (address.kind === "app" || (address.kind === "machine" && !address.part));
    if (nativeOpen) {
      // Validate the actual launch before starting its host or publication.
      if (address.kind === "machine") {
        const target = openTarget(command, "on that machine");
        if (typeof target !== "string" && this.getMode() === "safe") return this.stamp(place, await run());
      } else only(command, ["action"]);
      await this.machineSession(cwd, place.machine, signal);
    }
    const kind = activityKind(action);
    // Launching a guest can still touch the host (opening or refocusing a sandbox window), so only established
    // guests are reported as direct. A native attach can also ask the user for approval in a desktop window.
    const route = action === "open_sandbox" || action === "open_session" ? "separate_desktop"
      : this.isDomObservation(address) || action === "open_browser" || action === "attach_browser" ? "page" : kind === "wait" ? "auto" : "native";
    return this.stamp(place, await this.activity(address, place, kind, signal, run, route,
      ["wait", "files", "clipboard", "record"].includes(kind),
      { eligible: !["files", "clipboard", "other"].includes(kind) && action !== "webview2_debugging",
        connect: nativeOpen, anchor: nativeOpen }));
  }
  private async performAt(address: ComputerAddress, cwd: string, value: string, signal?: AbortSignal, viewport?: PixelBox, motionOnly=false): Promise<ComputerResult> {
    const cycle=this.inputCycle;
    if (address.kind === "sandbox") {
      const sandbox = this.sandbox(address.ref);
      const command = commandObject(value);
      if (command.action !== "open") throw new ComputerRequestError("A sandbox address opens apps.");
      const result = await sandbox.session.open(openTarget(command, "in the sandbox"), signal);
      return result.details.window_ref ? this.remember({ window_ref: result.details.window_ref }, result) : result;
    }
    if (address.kind === "machine") {
      if (address.part) throw new ComputerRequestError(`Give ${computerSource("machine", address.ref)} itself, not its windows, apps or displays.`);
      const command = commandObject(value);
      const remote = address.ref === LOCAL_MACHINE ? undefined : address.ref;
      if (command.action === "open_sandbox" || command.action === "open_session") {
        // A remote machine starts before its sandbox, so an unknown name refuses first.
        if (remote) await this.machine(cwd, remote, signal);
        return this.startSandbox(cwd, command, signal, remote);
      }
      const session = await this.machineSession(cwd, address.ref, signal);
      if (FILE_ACTIONS.includes(command.action as string)) return fileCommand(session, command, cwd, this.getMode());
      if (command.action === "webview2_debugging") {
        only(command, ["action", "app", "enabled"]);
        if (typeof command.app !== "string" || !/^[^\\/:*?"<>|]{1,200}\.exe$/i.test(command.app)) throw new ComputerRequestError("webview2_debugging needs app: the app's executable file name, for example \"ms-teams.exe\".");
        if (typeof command.enabled !== "boolean") throw new ComputerRequestError("webview2_debugging needs enabled: true or false.");
        return session.webview2Debugging(command.app, command.enabled);
      }
      if (command.action === "open_browser") {
        let options;
        try { options = validateWebLaunch(command); }
        catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
        const result = await session.openBrowser(options, signal);
        return result.details.window_ref ? this.remember({ window_ref: result.details.window_ref }, result) : result;
      }
      if (command.action !== "open")
        throw new ComputerRequestError(`A machine address accepts open, open_browser, open_sandbox, open_session, webview2_debugging or ${FILE_ACTIONS.join(", ")}.`);
      const result = await session.open(openTarget(command, "on that machine"), signal, this.fast && session===this.local);
      return result.details.window_ref ? this.remember({ window_ref: result.details.window_ref }, result) : result;
    }
    if (address.kind === "app") {
      only(commandObject(value), ["action"]);
      const app = this.apps.get(address.ref);
      if (!app) throw new ComputerRequestError("App reference expired. Search computer:machine/<name>/apps again.");
      const session = await this.machineSession(cwd, app.machine, signal);
      const result = await session.open(app.id, signal, this.fast && session===this.local);
      return result.details.window_ref ? this.remember({ window_ref: result.details.window_ref }, result) : result;
    }
    if (address.kind === "display") {
      const command = commandObject(value);
      if (command.action !== "resize") throw new ComputerRequestError("A display address accepts only resize. Read it for pixels.");
      only(command, ["action", "width", "height"]);
      let mode;
      try { mode = displayMode(command); }
      catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
      const session = await this.sessionFor(cwd, { display: address.ref, machine: address.machine }, signal);
      // Window and display coordinates from before the change no longer hold. Collect them now:
      // a successful change also retires the window references used to recognize them.
      const stale = [...this.snapshots].filter(([, entry]) => entry.target.window_ref !== undefined ? session.hasWindow(entry.target.window_ref) : entry.target.machine === address.machine).map(([id]) => id);
      const result = await session.resizeDisplay(address.ref, mode, signal);
      if (result.details.status !== "refused") { for (const id of stale) this.retire(id); this.forget(session, address.machine); }
      return result;
    }
    if (address.kind === "window") {
      const command = commandObject(value);
      this.checkFresh(address.ref);
      const session = await this.sessionFor(cwd, { window_ref: address.ref });
      this.checkCycle(cycle);
      if (command.action === "attach_browser") {
        only(command, ["action"]);
        return session.attachBrowser(address.ref, signal);
      }
      if (command.target !== undefined && command.action !== "wait_for" && command.action !== "verify") {
        if (session.isBrowserWindow(address.ref)) throw new ComputerRequestError("A browser window's locators resolve in its page through Playwright.");
        return this.locatorAction(address.ref, session, command, cwd, signal, { successor: true, explicit: false });
      }
      if (command.action !== "wait_for" && command.action !== "verify")
        throw new ComputerRequestError("A window address accepts an action with a target (a Playwright locator such as getByRole(\"button\", { name: \"Save\" })), wait_for, verify or attach_browser.");
      let spec;
      try { spec = session.waitSpec(address.ref, command); }
      catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
      // A verification sample replaces the window's observations, like any fresh window Read.
      this.retireWindow(address.ref);
      return this.remember({ window_ref: address.ref }, await session.waitFor(address.ref, spec, signal));
    }
    if (address.kind !== "observation") throw new ComputerRequestError("Input needs the observation address returned by a fresh window Read.");
    const snapshot = this.snapshot(address.ref);
    const window = snapshot.target.window_ref;
    if (window) this.checkFresh(window);
    const command = commandObject(value);
    if (window && command.target !== undefined && !snapshot.result.details.dom) {
      if (address.hint !== undefined) throw new ComputerRequestError("Choose the ref or a locator target, not both.");
      this.retire(address.ref);
      const session=await this.sessionFor(cwd, {window_ref:window});
      this.checkCycle(cycle);
      return this.locatorAction(window, session, command, cwd, signal, { successor: true, explicit: false });
    }
    const focus = inputFocus(command, snapshot.result.details.ui, address.hint);
    let follow = window ? await this.withFrame({ successor: true, explicit: false, ...(focus ? { focus } : {}), ...(viewport ? { viewport } : {}) }, window, address.ref, cwd) : undefined;
    if (this.fast && follow && focus && !snapshot.result.details.dom && command.action === "scroll" && command.unit === "wheel_detents") {
      follow.wheel = { ...focus, dx:Number(command.delta_x ?? 0), dy:Number(command.delta_y ?? 0) };
      follow.motionOnly = motionOnly;
    }
    // A targeted page control can report a DOM diff without two viewport screenshots. Keep visual feedback
    // for points, canvas gestures, scrolling and untargeted keys. The worker still returns fresh refs.
    const domOnly = this.fast && command.target !== undefined && ["click", "fill", "type", "press", "check", "uncheck", "select"].includes(String(command.action));
    if (follow && window && snapshot.result.details.dom && !domOnly) {
      if(motionOnly) {
        const wheel=Array.isArray(command.events)?command.events[1]:undefined;
        const revision=snapshot.result.details.dom.flowRevision;
        if(!revision || !focus || wheel?.type!=="wheel" || !!wheel.dx===!!wheel.dy || snapshot.result.details.dom.dialog)
          throw new ComputerRequestError("Use one explicit point and one wheel axis on a disposable page.");
        follow={...follow,wheelRevision:revision,motionOnly:true,wheel:{...focus,dx:wheel.dx??0,dy:wheel.dy??0}};
      }
      const page = await this.pageShot(follow.session!, window, address.ref, signal,follow.wheelRevision);
      if(motionOnly) {
        if(!page || !this.grantsAuthority(address) || !focus)throw new ComputerRequestError("No current page baseline. Nothing sent.");
        const size=await pngSize(page);
        if(focus.x<0 || focus.x>=size.width || focus.y<0 || focus.y>=size.height || !this.grantsAuthority(address))
          throw new ComputerRequestError("The wheel point is outside the current page.");
      }
      if (page) follow = { ...follow, page };
    }
    this.checkCycle(cycle);
    if(window)this.checkFresh(window);
    const result = await this.act(address, snapshot, value, cwd, signal,follow?.wheelRevision);
    if(window && cycle!==this.inputCycle)return this.interrupted(window,result);
    if (!follow || !window) return result;
    const finished=await this.followUp(window, snapshot, result, follow, cwd, signal).catch(error => afterDispatchError(result, error));
    return cycle===this.inputCycle?finished:this.interrupted(window,finished);
  }

  /** Dispatch one action against its observation: Playwright for DOM observations, CUA otherwise. */
  private async act(address: Extract<ComputerAddress, { kind: "observation" }>, snapshot: Snapshot, value: string, cwd: string, signal?: AbortSignal,wheelRevision?:string): Promise<ComputerResult> {
    if (snapshot.result.details.dom) {
      if (address.hint !== undefined || !snapshot.target.window_ref)
        throw new ComputerRequestError("A page action takes its target in the command, not a native ref.");
      let command;
      try { command = validateWebAction(commandObject(value)); }
      catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
      this.retire(address.ref);
      const result = await (await this.sessionFor(cwd, snapshot.target)).actDom(snapshot.target.window_ref, address.ref, command, signal,wheelRevision);
      return result.details.dom ? this.remember({ window_ref: snapshot.target.window_ref }, result) : result;
    }
    if (!snapshot.target.window_ref) throw new ComputerRequestError("Display observations are readonly; choose a window overview for input.");
    const command = commandObject(value);
    if ("window_ref" in command || "observation_id" in command) throw new ComputerRequestError("The window and observation come from the address; omit identity fields.");
    if (address.hint !== undefined) {
      if ("hint" in command || "element_token" in command || "x" in command || "y" in command)
        throw new ComputerRequestError("Choose the address hint or a JSON target, not both.");
      command.hint = address.hint;
    }
    const action = { ...command, window_ref: snapshot.target.window_ref, observation_id: address.ref } as Action;
    const session = await this.sessionFor(cwd, snapshot.target);
    let result = await session.act(action, signal);
    // Delivered pixel-only input keeps the observation usable until a successor replaces it; anything else, including a refusal, spends it.
    if (result.details.status !== "delivered" || !session.holdsObservation(snapshot.target.window_ref!, address.ref)) this.retire(address.ref);
    // Windows refused to activate the target: say who holds the foreground, so a blocked desktop is not mistaken for a bad target.
    if (/foreground_unavailable/.test(JSON.stringify(result.details.state ?? {})) && session.host) {
      const owner = await session.host.foregroundOwner().catch(() => undefined);
      if (owner) result = { ...result, content: [...result.content, { type: "text", text:
        `Windows kept the foreground on ${owner.name} (pid ${owner.pid}). If that is not a window this task opened (for example a system service after a UAC prompt), Windows also blocks injected input there until a person clicks or presses a key on that machine: ask the user to do that, then Read again.` }] };
    }
    return result;
  }

  /** A Playwright screenshot of a browser window's page in CSS pixels, or undefined when it cannot be taken. */
  private async pageShot(session: ComputerSession, window: string, observation: string, signal?: AbortSignal,wheelRevision?:string): Promise<Buffer | undefined> {
    const shot = await session.webImage(window, observation, "page", undefined, signal, true,wheelRevision).catch(() => undefined);
    const image = shot?.details.status === "observed" ? shot.content.find(block => block.type === "image") : undefined;
    return image?.type === "image" ? Buffer.from(image.data, "base64") : undefined;
  }

  /** Keep the input observation's own pixels as the baseline of the pixel comparison; they must be taken before the action. */
  private async withFrame(follow: FollowUp, window: string, observation: string | undefined, cwd: string): Promise<FollowUp> {
    if (!follow.successor) return follow;
    const session = await this.sessionFor(cwd, { window_ref: window });
    const frame = session.windowFrame(window);
    return { ...follow, session, ...(frame && frame.observation_id === observation ? { frame } : {}) };
  }

  /** After an action, attach the successor observation with a compact diff from the action's input observation. */
  private async followUp(window: string, before: Snapshot, result: ComputerResult, follow: FollowUp, cwd: string, signal?: AbortSignal): Promise<ComputerResult> {
    const status = result.details.status;
    if (!follow.successor) return result;
    // A default successor stays quiet when there is nothing to compare: a refusal sent nothing, and a browser
    // action that returned no page snapshot would otherwise be compared with a native walk of the browser window.
    if (!follow.explicit && (status === "refused" || (before.result.details.dom && !result.details.dom))) return result;
    // A cancelled call returns its receipt without capturing again.
    if (signal?.aborted) return result;
    const session = follow.session ?? await this.sessionFor(cwd, { window_ref: window });
    let successor: ComputerResult | undefined, settled: StateDiff | undefined, crops: ComputerResult["content"] = [], motion: ScrollMotion | undefined;
    if (status !== "refused") {
      if (result.details.dom) successor = result;
      else ({ successor, diff: settled, crops, motion } = await this.settle(window, session, before, follow, signal, status === "delivered"));
    }
    if(follow.wheel && follow.wheelRevision && follow.page) {
      const revision=follow.wheelRevision,id=successor?.details.observation_id;
      const check=async()=>id && successor?.details.dom?.flowRevision===revision && session.canReadPageFrame(window) && !signal?.aborted
        ? this.pageShot(session,window,id,signal,revision):undefined;
      // Page receipts can precede the first paint. Require two consecutive matching
      // displacements; a ticker elsewhere need not stop, and no wheel is retried.
      const base=await decodeFrame(follow.page);
      let previous:ScrollMotion|undefined;
      for(let n=0;n<3;n++){
        const sample=await check();
        const now=scrollMotion(base,sample?await decodeFrame(sample):undefined,follow.wheel,"page");
        if(!sample || (previous?.displacement_px!==undefined && previous.verdict===now.verdict && previous.displacement_px===now.displacement_px)) {
          motion=now;break;
        }
        previous=now;
      }
      motion??=previous?.verdict==="unconfirmed"?previous:{verdict:"unconfirmed",direction:previous!.direction,reason:"unstable",space:"page"};
    }
    if (motion) {
      result = { ...result, details:{...result.details,scroll_motion:motion} };
      if (follow.motionOnly) {
        // No authority against an unseen frame. A negative also requires inspection,
        // not an implicit retry. Preserve diagnostic crops if the comparison failed.
        this.retireWindow(window); this.needsRead.add(window);
        const text:Content[] = motion.space==="page"?[{type:"text",text:"Wheel request finished. Read again before input."}]:result.content;
        return { ...result, content:[...text,...crops],
          details:{ ...result.details, dom:undefined, observation_id:undefined, successor:{reason:"Motion-only receipt. Read again before input."} } };
      }
    }
    const after = successor?.details;
    const diff = before.result.details.dom && after?.dom ? diffDom(before.result.details.dom, after.dom)
      : settled ?? (before.result.details.ui && after?.ui ? diffUi(before.result.details.ui, after.ui) : undefined);
    if (diff?.kind === "dom" && this.fast && !follow.page)
      diff.note = [diff.note, "DOM only; pixels not compared. Read page-image for visual state."].filter(Boolean).join(" ");
    if (diff && follow.page && !follow.wheelRevision && after?.dom && after.observation_id) {
      const shot = await this.pageShot(session, window, after.observation_id, signal);
      if (shot) {
        const [a, b] = await Promise.all([decodeFrame(follow.page), decodeFrame(shot)]);
        diff.pixels = { ...diffFrames(a, b, follow.focus ? { focus: follow.focus } : {}), space: "page" };
        crops = await cropImages(follow.page, shot, diff);
      }
    }
    // A window that could not be read again may have closed, as a dialog does after OK: say so and name the app's window
    // in front. The receipt already names it when the driver saw the click close its window.
    const target = before.result.details.target ?? result.details.target;
    const closed = after?.observation_id || status === "refused" || !target ? undefined
      : (result.details.state as { foreground_after?: unknown } | undefined)?.foreground_after ? "This window closed or is hidden."
      : await session.closedWindowNote(target, signal).catch(() => undefined);
    // The successor replaces the action's own observation as the current one; a wait retired the earlier snapshot.
    const details = { ...result.details, ...(after?.observation_id ? { observation_id: after.observation_id, ...(after.dom ? { dom: after.dom } : {}) } : {}),
      successor: after?.observation_id ? { observation_id: after.observation_id, ...(diff ? { diff } : { reason: "The input observation had no comparable UI or DOM." }) }
        : { reason: status === "refused" ? "The action was refused; the input observation is unchanged but consumed." : closed ?? "No successor observation could be taken." } };
    return { ...result, content: [...result.content, ...crops], details };
  }

  /**
   * Capture the window after native input until its state is known: when nothing changed yet, look again for up to
   * SETTLE_MS before saying so; once something changed, capture until two captures in a row are identical, for up
   * to STEADY_MS, so the change list shows the settled window rather than a frame in the middle of a repaint.
   * Captures keep the input observation's overview size so their pixels compare with it.
   */
  private async settle(window: string, session: ComputerSession, before: Snapshot, follow: FollowUp, signal: AbortSignal | undefined, delivered:boolean):
    Promise<{ successor: ComputerResult; diff?: StateDiff; crops: ComputerResult["content"]; motion?:ScrollMotion }> {
    const started = performance.now();
    const {frame,viewport,focus,wheel}=follow;
    let lastFrame:PixelFrame|undefined, stable=false, comparable=true;
    const initial=before.result.details.state;
    const captures=new Set([initial?.capture_id]);
    // Full-resolution captures continue at full resolution without changing the size of the image the agent saw.
    const full = !!frame && frame.size.maxLongEdge >= FULL_RESOLUTION;
    // A viewport compares only its own pixels, cut from full-resolution captures of the window.
    const scope = full ? viewport : undefined;
    const cut = async (png: Buffer) => scope ? viewportImage(png, scope).catch(() => undefined) : png;
    let options: UiCaptureOptions = { granularity: inputGranularity(before), ...frame?.size };
    const first = frame ? await cut(frame.png) : undefined;
    const baseline: Capture = { ui: before.result.details.ui, frame: first ? await decodeFrame(first) : undefined };
    const context = scope ? focus ? { focus: viewportPoint(scope, focus) } : {} : diffContext(before.result.details.ui, baseline.frame, focus);
    let successor: ComputerResult, diff: StateDiff | undefined, previous: Capture | undefined, latest: Buffer | undefined;
    for (let attempt = 0; ; attempt++) {
      this.retireWindow(window);
      successor = this.remember({ window_ref: window }, await (full && options.granularity !== "ui"
        ? session.observeFull(window, signal, options.granularity) : session.observeQuiet(window, signal, options)));
      const waited = Math.round(performance.now() - started);
      // If the input had UI, a failed screenshot can still leave a UI comparison.
      if (successor.details.status !== "observed" && options.granularity === "full" && !signal?.aborted) {
        options = { granularity: "ui" }; baseline.frame = undefined; attempt--; continue;
      }
      if (successor.details.status !== "observed" || signal?.aborted) break;
      const captured = session.windowFrame(window);
      latest = captured && captured.observation_id === successor.details.observation_id ? await cut(captured.png) : undefined;
      const current: Capture = { ui: successor.details.ui, frame: latest ? await decodeFrame(latest) : undefined };
      if (wheel) {
        const b=successor.details.state;
        const earlier=shellDesktop(initial?.virtual_desktop),later=shellDesktop(b?.virtual_desktop);
        const desktop=earlier.status==="sampled" && later.status==="sampled" && earlier.on_current_desktop===true &&
          later.on_current_desktop===true && !!earlier.desktop_id && earlier.desktop_id===later.desktop_id;
        comparable &&= !!initial?.capture_id && !!b?.capture_id && !captures.has(b.capture_id) && desktop &&
          !!initial.window_bounds && isDeepStrictEqual(initial.window_bounds,b.window_bounds) && initial.scale_factor===b.scale_factor &&
          initial.pid===b.pid && initial.window_id===b.window_id && initial.window_title===b.window_title;
        captures.add(b?.capture_id);
      }
      lastFrame=current.frame;
      diff = compareCaptures(baseline, current, context);
      if (!diff) break;
      diff.waited_ms = waited;
      if (diffIsEmpty(diff)) {
        if (waited >= SETTLE_MS) break;
        previous = undefined;
        await new Promise(resolve => setTimeout(resolve, Math.min([30, 60, 100][attempt] ?? 150, SETTLE_MS - waited)));
        continue;
      }
      const steady = previous && compareCaptures(previous, current);
      if (steady && diffIsEmpty(steady)) { stable=true; break; }
      // Don't chase a carousel or video for a second. Two different changed frames are not proof of
      // stability: flag the result, keep the latest capture, and leave the no-change grace period intact.
      if (waited >= STEADY_MS || (this.fast && options.granularity === "image" && previous && steady)) {
        diff.unsettled = true; break;
      }
      previous = current;
    }
    if (scope && diff?.pixels) diff.pixels.space = "viewport";
    let motion:ScrollMotion|undefined;
    if (wheel) {
      comparable &&= delivered && !signal?.aborted && successor.details.status==="observed";
      const point=scope?viewportPoint(scope,wheel):wheel;
      motion=scrollMotion(baseline.frame,comparable?lastFrame:undefined,{...wheel,...point},scope?"viewport":"window",
        stable || (!!diff && diffIsEmpty(diff)));
    }
    const compact=follow.motionOnly && motion?.verdict==="matched";
    return { successor, diff, motion, crops: !compact && diff && first && latest ? await cropImages(first, latest, diff, successor) : [] };
  }

  /**
   * Resolve a Playwright locator the way Playwright's actions do: take fresh UI walks until exactly one element
   * matches and is ready (enabled for input; for pointer input also on screen and at the same place in two walks), or
   * until the timeout. Several matches refuse at once with each match's locator, like Playwright's strict mode.
   */
  private async resolveNative(window: string, session: ComputerSession, selector: ParsedSelector, options: { timeout_ms: number; enabled: boolean; stable: boolean; visible?: boolean; describe: string; pixels?: boolean }, signal?: AbortSignal):
    Promise<{ element: UiElement; observation: ComputerResult } | { refused: string; observation?: ComputerResult }> {
    const deadline = performance.now() + options.timeout_ms;
    let previous: UiElement | undefined, reason = "";
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return { refused: "Cancelled while waiting for the target; nothing was sent." };
      this.retireWindow(window);
      const fresh = this.remember({ window_ref: window }, await session.observeQuiet(window, signal, options.pixels ? { granularity: "full" } : undefined));
      if (fresh.details.status !== "observed" || !fresh.details.ui) return { refused: `No current UI sample of the window: ${computerResultText(fresh).split("\n")[0]}`, observation: fresh };
      const ui = fresh.details.ui;
      let found: UiElement[];
      try { found = queryNative(ui, selector); }
      catch (error) { return { refused: error instanceof Error ? error.message : String(error), observation: fresh }; }
      if (found.length > 1) {
        const listed = found.slice(0, 8).map(item => `  ${item.hint} ${ariaRole(item)} ${JSON.stringify(accessibleName(item))} → ${suggestLocator(item)}`).join("\n");
        return { refused: `Strict mode: ${options.describe} matches ${found.length} elements; nothing was sent. Narrow it, for example with exact, filter or nth:\n${listed}${found.length > 8 ? `\n  …and ${found.length - 8} more` : ""}`, observation: fresh };
      }
      const element = found[0];
      if (!element) reason = ui.complete === true && !ui.truncated ? "no element matches it" : "no element matches it in the walked part of the window (the UI walk was incomplete)";
      else if (options.visible && !isVisible(element)) reason = "the element is not visible (offscreen); invoke, select and other semantic actions do not need it on screen";
      else if (options.enabled && element.enabled === false) reason = "the element is disabled";
      else if (options.stable && previous && JSON.stringify(previous.bounds.native_screen) !== JSON.stringify(element.bounds.native_screen)) reason = "the element is still moving";
      else if (!options.stable || previous || !element.bounds.native_screen) return { element, observation: fresh };
      else reason = "the element is still moving";
      previous = element && accessibleName(element) === accessibleName(previous ?? element) ? element : undefined;
      const left = deadline - performance.now();
      if (left <= 0) return { refused: `Timed out after ${options.timeout_ms} ms waiting for ${options.describe}: ${reason}. Nothing was sent.`, observation: fresh };
      await new Promise(resolve => setTimeout(resolve, Math.min(left, [0, 20, 50, 100, 100, 250][attempt] ?? 500)));
    }
  }

  /**
   * One native action addressed by a Playwright locator or JSON target, without a prior Read: resolve it in a fresh
   * walk with auto-waiting, then act on that element. `check`/`uncheck` act only when the state differs and confirm it.
   */
  private async locatorAction(window: string, session: ComputerSession, command: Record<string, unknown>, cwd: string, signal?: AbortSignal, follow?: FollowUp): Promise<ComputerResult> {
    const cycle=this.inputCycle;
    const { target, timeout_ms: timeout, ...rest } = command;
    let selector: ParsedSelector;
    try { selector = nativeSelector(target); }
    catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout as number) < 0 || (timeout as number) > 60_000)) throw new ComputerRequestError("timeout_ms must be an integer 0..60000.");
    if (["hint", "element_token", "x", "y", "window_ref", "observation_id"].some(key => key in rest)) throw new ComputerRequestError("Choose target or a hint, token or pixels, not both.");
    const verb = String(rest.action);
    const action = LOCATOR_VERBS[verb] ?? verb;
    if (!NATIVE_LOCATOR_ACTIONS.includes(action)) throw new ComputerRequestError(`A target takes one of ${[...NATIVE_LOCATOR_ACTIONS, ...Object.keys(LOCATOR_VERBS)].join(", ")}.`);
    const describe = typeof target === "string" ? target : JSON.stringify(target);
    const pointer = ["click", "double_click", "right_click", "hover", "check", "uncheck"].includes(action);
    // With a successor, the resolving walks also capture pixels: the last one is the pixel baseline of the action.
    const resolved = await this.resolveNative(window, session, selector, { timeout_ms: (timeout as number | undefined) ?? 5_000, enabled: action !== "hover", stable: pointer, visible: pointer, describe, pixels: follow?.successor }, signal);
    this.checkCycle(cycle);
    const mode = this.getMode();
    if ("refused" in resolved) return { content: [{ type: "text", text: resolved.refused }], details: { status: "refused", mode, window_ref: window }, isError: true };
    const { element, observation } = resolved;
    const named = `${ariaRole(element)} ${JSON.stringify(accessibleName(element))} (${suggestLocator(element)})`;
    const done = (status: "delivered" | "unknown", text: string): ComputerResult => ({ content: [{ type: "text", text }], details: { status, mode, window_ref: window }, ...(status === "delivered" ? {} : { isError: true }) });
    if (action === "check" || action === "uncheck") {
      const want = action === "check", state = checkedState(element);
      if (state === null) return { content: [{ type: "text", text: `${named} reports no checked state; ${action} needs a checkbox, radio or toggle. Nothing was sent.` }], details: { status: "refused", mode, window_ref: window }, isError: true };
      if (state === want) return done("delivered", `${named} is already ${want ? "checked" : "unchecked"}; nothing was sent.`);
    }
    const nativeCommand = { ...rest, action: action === "check" || action === "uncheck" ? "click" : action, element_token: element.element_token,
      window_ref: window, observation_id: observation.details.observation_id };
    // The walk that resolved the target is the state before the action: the change list compares with it.
    const before: Snapshot = { target: { window_ref: window }, result: observation };
    const box = element.bounds.window_image;
    if (follow) follow = await this.withFrame({ ...follow, ...(box ? { focus: { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } } : {}) },
      window, observation.details.observation_id, cwd);
    const finish = (result: ComputerResult) => follow
      ? this.followUp(window, before, result, follow, cwd, signal).catch(error => afterDispatchError(result, error)) : Promise.resolve(result);
    this.checkCycle(cycle);
    this.retire(observation.details.observation_id!);
    const result = await session.act(nativeCommand as Action, signal);
    if(cycle!==this.inputCycle)return this.interrupted(window,result);
    const prefix = { type: "text" as const, text: `Target ${describe} resolved to ${named}.` };
    if ((action !== "check" && action !== "uncheck") || result.details.status !== "delivered") return finish({ ...result, content: [prefix, ...result.content] });
    // Like Playwright's check(): confirm the new state, and say so when the app did not change it.
    const after = await this.resolveNative(window, session, selector, { timeout_ms: 2_000, enabled: false, stable: false, describe }, signal)
      .catch(() => undefined);
    const state = after && "element" in after ? checkedState(after.element) : null;
    if (state === (action === "check")) return finish({ ...result, content: [prefix, ...result.content, { type: "text", text: `It is now ${action}ed.` }] });
    const unknown = done("unknown", `${prefix.text} The click was delivered, but the element is ${state === null ? "no longer readable" : state === "mixed" ? "mixed" : state ? "checked" : "unchecked"} afterwards. Read the window before deciding; do not replay blindly.`);
    return finish({ ...unknown, details: { ...unknown.details, action_attempts: result.details.action_attempts } });
  }

}

/** Parse a tool-owned path without allowing an unknown computer URI to fall through to files. */
export function requireComputerAddress(source: string): ComputerAddress {
  let address;
  // A malformed address is a refused request: nothing was sent anywhere.
  try { address = parseComputerAddress(source); }
  catch (error) { throw new ComputerRequestError(error instanceof Error ? error.message : String(error)); }
  if (!address) throw new ComputerRequestError("Not a computer resource.");
  return address;
}

/** The actual native result text, useful for refusal and uncertainty receipts. */
export function computerResultText(result: ComputerResult): string { return text(result); }
