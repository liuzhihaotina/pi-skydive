import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { localRunner, powershellOf } from "./runner.ts";
import type { Driver, WindowTarget } from "./session.ts";
import { validWindowControlState } from "./window-management.ts";
import { shellDesktop } from "./shell-desktop.ts";

export type PopupRequest = { action: "inspect" } | { action: "arm"; file: string; app: "WPS Office" } | { action: "resolve"; ticket: string };
type Step = "select" | "once";
type Row = Record<string, unknown>;
export interface PopupReceipt {
  outcome: "observed" | "armed" | "verified" | "refused" | "unknown";
  effect: "not-applied" | "unknown" | "applied";
  text: string;
  ticket?: string;
  kind?: "open_with" | "docx_picker" | "dialog" | "other";
  selected?: boolean;
  attempts: Step[];
  release?: "released" | "unknown";
  elapsed_ms: number;
}
const ttl = 30_000;
const invalid = () => new Error("Use inspect, arm with WPS Office and one absolute local .docx path, or resolve with its single-use ticket.");
export function popupRequest(raw: unknown): PopupRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const { action, file, app, ticket } = raw as Row;
  const keys = Object.keys(raw).sort().join(",");
  if (action === "inspect" && keys === "action") return { action };
  if (action === "resolve" && keys === "action,ticket" && typeof ticket === "string" && /^[0-9a-f-]{36}$/.test(ticket)) return { action, ticket };
  if (action === "arm" && keys === "action,app,file" && app === "WPS Office" && typeof file === "string" && file.length <= 259 &&
      /^[a-z]:\\[^\x00-\x1f<>:"|?*]+\.docx$/i.test(file) && win32.normalize(file) === file &&
      !file.slice(3).split("\\").some(p => /[ .]$|^(?:aux|con|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(p))) return { action, file, app };
  throw invalid();
}

/** Only the packaged Windows peer can propose actions. No target, script, button or key comes from the model. */
export interface PopupPeer {
  read(): Promise<Row>;
  permit(identity: string, step: Step): void;
  close(): void;
}
type Connect = (query: Row, signal: AbortSignal) => PopupPeer;
const connect: Connect = (query, signal) => {
  if (process.platform !== "win32") throw new Error("Windows only");
  const runner = localRunner();
  const child = runner.spawn(powershellOf(runner), ["-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    fileURLToPath(new URL("../scripts/windows-popup.ps1", import.meta.url))]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stderr.resume(); // Never put host paths, command lines or UI text in a receipt.
  const kill = () => { child.kill(); };
  child.on("error", kill); child.stdin.on("error", kill);
  signal.addEventListener("abort", kill, { once: true });
  const write = (data: Row) => { signal.throwIfAborted(); child.stdin.write(JSON.stringify(data) + "\n"); };
  write(query);
  return {
    async read() {
      const row = await lines.next();
      if (row.done || row.value.length > 1024) throw new Error("No picker response");
      return JSON.parse(row.value) as Row;
    },
    permit: (identity, step) => write({ identity, step, at: Date.now() }),
    close() { signal.removeEventListener("abort", kill); child.stdin.end(); kill(); },
  };
};

/** One pending intent per session. The OS picker exposes an extension, NOT the file path.
 * Never adopt a pre-existing picker. Only WPS's foreground document can confirm the actual file afterwards. */
export class WindowsPopups {
  private pending?: { ticket: string; file: string; since: number; stamp: string; expires: number };
  private readonly controllers = new Set<AbortController>();
  constructor(private readonly open: Connect = connect) {}
  cancel() {
    this.pending = undefined;
    for (const controller of this.controllers) controller.abort();
  }

  /** Serialized with the session's other native work. Every UIA operation requires a separate driver admission. */
  async run(req: PopupRequest, driver: Driver, allowed: () => boolean, held: ReadonlySet<number>, signal?: AbortSignal): Promise<PopupReceipt> {
    const started = performance.now(), attempts: Step[] = [];
    const controller = new AbortController();
    this.controllers.add(controller);
    const stop = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000), ...(signal ? [signal] : [])]);
    let peer: PopupPeer | undefined, claimed: WindowTarget | undefined, identity: string | undefined;
    let result: PopupReceipt | undefined;
    const receipt = (outcome: PopupReceipt["outcome"], text: string, extra?: Partial<PopupReceipt>): PopupReceipt => {
      result = { outcome, text, attempts, elapsed_ms: 0,
        effect: attempts.length ? outcome === "verified" ? "applied" : "unknown" : "not-applied", ...extra };
      return result;
    };
    const halt = (text: string) => attempts.length ? receipt("unknown", `${text} An operation was authorized; inspect the app. Never replay.`)
      : receipt("refused", `${text} No picker input was sent.`);
    const intent = this.pending;
    if (req.action !== "inspect" || (intent && started >= intent.expires)) this.pending = undefined;
    const ready = () => !stop.aborted && allowed() && !driver.inputStopped && !driver.sourceDomain && driver.platform === "windows" &&
      driver.windowClaims === true && driver.windowManagement === true && driver.windowLifetime === true;
    const current = () => ready() && !!intent && performance.now() < intent.expires;
    try {
      if (!ready()) return halt("Needs local Windows desktop-wide permission and an active native driver. Respect Safe mode and human stop.");
      if (req.action === "resolve" && (!intent || req.ticket !== intent.ticket || !current())) return halt("Missing, spent or expired picker intent.");
      const query = req.action === "resolve" ? { action: req.action, file: intent!.file, since: intent!.since, stamp: intent!.stamp } : req;
      peer = this.open(query, stop);
      let row = await peer.read();
      if (!ready()) return halt("Cancelled or permission changed.");
      if (req.action === "inspect") {
        if (row.kind !== "docx_picker" && row.kind !== "open_with" && row.kind !== "dialog" && row.kind !== "other") return halt("Foreground check unavailable.");
        const text = row.kind === "docx_picker" ? `Windows Open With for .docx. WPS Office ${row.selected === true ? "selected" : "available"}; Just once identified. The picker does not show the full path.`
          : row.kind === "open_with" ? "Windows Open With; not an eligible .docx picker. Do not guess."
          : row.kind === "dialog" ? "Another dialog is in the foreground. Inspect its owner and purpose; do not auto-accept." : "No recognized system dialog in the foreground.";
        return receipt("observed", text, { kind: row.kind, ...(row.kind === "docx_picker" ? { selected: row.selected === true } : {}) });
      }
      if (req.action === "arm") {
        if (row.kind !== "armed" || typeof row.since !== "number" || !Number.isSafeInteger(row.since) || Math.abs(row.since - Date.now()) > 3000 ||
            typeof row.stamp !== "string" || !/^\d+:\d+$/.test(row.stamp)) return halt("Cannot arm: check the local document and any existing picker.");
        const ticket = randomUUID();
        this.pending = { file: req.file, ticket, since: row.since, stamp: row.stamp, expires: performance.now() + ttl };
        return receipt("armed", `Armed for 30 s. Nothing opened. After one authorized file open, resolve ticket ${ticket} in this turn. Never open twice.`, { ticket });
      }
      while (row.offer !== undefined) {
        const { offer, pid, window_id } = row;
        if (!current() || (offer !== "select" && offer !== "once") || attempts.includes("once") || attempts.includes(offer) ||
            typeof pid !== "number" || typeof window_id !== "number" || !Number.isSafeInteger(pid) || !Number.isSafeInteger(window_id) || pid <= 0 || window_id <= 0)
          return halt("Unexpected or expired picker step.");
        const target = { pid, window_id };
        if (!claimed) {
          if (held.has(window_id)) return halt("This window is already in use.");
          identity = await driver.identity(target, true);
          if (!current() || !identity || !/^PiComputerUse\.[\da-f]{32}:\d+:\d+$/i.test(identity) || identity.split(":")[1] !== String(pid))
            return halt("Cannot bind picker lifetime.");
          const claim = await driver.call("claim_window", { ...target, holder: driver.holder?.() ?? "Pi popup handler" });
          if (claim.isError || claim.structuredContent?.status !== "claimed") return halt("Picker not claimed. Leave other agents' windows alone.");
          claimed = target;
        }
        if (!current() || claimed.pid !== pid || claimed.window_id !== window_id || !identity || await driver.identity(target, false) !== identity || !current())
          return halt("Picker identity or permission changed.");
        const native = await driver.call("get_window_control_state", target);
        const meta = native.structuredContent, state = meta?.state as Row | undefined;
        const desktop = shellDesktop(state?.virtual_desktop);
        if (native.isError || !meta || !validWindowControlState(meta, target) || state?.foreground_at_target !== true ||
            state.keyboard_focus_at_target !== true || state.visible !== true || state.minimized !== false || desktop.status !== "sampled" ||
            desktop.on_current_desktop !== true || !current()) return halt("Cannot prove current foreground, focus and desktop.");
        // From this point a lost response is uncertain, even when the peer sends no final line.
        attempts.push(offer);
        peer.permit(identity, offer);
        row = await peer.read();
      }
      if (!ready()) return halt("Cancelled or permission changed.");
      if (row.kind === "verified" && (attempts.length === 0 || attempts.at(-1) === "once")) return receipt("verified", attempts.length
        ? "WPS Office / Just once. Foreground WPS document full path verified. Read its window before input."
        : "The requested document is already active in WPS. No picker input was needed.");
      return halt(row.kind === "unrelated" || row.kind === "open_with" ? "Existing, changed or unsupported foreground dialog." : "Requested WPS document not confirmed.");
    } catch { return halt("Picker check stopped or timed out."); }
    finally {
      try { peer?.close(); } catch { /* No further input grants; the peer exits on EOF or its own deadline. */ }
      if (claimed) {
        const release = await driver.call("release_window", { window_id: claimed.window_id }).catch(() => undefined);
        if (result) {
          result.release = release && !release.isError && release.structuredContent?.status === "released" ? "released" : "unknown";
          if (result.release === "unknown") result.text += " Picker claim release unconfirmed; end the session.";
        }
      }
      if (result) result.elapsed_ms = Math.round(performance.now() - started);
      this.controllers.delete(controller);
    }
  }
}
