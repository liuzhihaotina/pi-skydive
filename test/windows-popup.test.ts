import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ComputerResources } from "../src/computer-resources.ts";
import { registerComputerTools } from "../src/computer-tools.ts";
import { presentComputerResult } from "../src/provider.ts";
import { ComputerSession, type Driver, type DriverResult } from "../src/session.ts";
import { popupRequest, WindowsPopups } from "../src/windows-popup.ts";
import { WindowIdentity } from "../src/window-identity.ts";

const arm = { action: "arm", file: "D:\\lab\\sample.docx", app: "WPS Office" } as const;
const marker = `PiComputerUse.${"b".repeat(32)}:42:1`;
const target = { pid: 42, window_id: 456 };
const offer = (step: string) => ({ ...target, offer: step });
const verified = { kind: "verified" };
const ok = (structuredContent: Record<string, unknown>): DriverResult => ({ content: [], structuredContent });
const desktop = { desktop_id: "11111111-1111-1111-1111-111111111111", desktop_id_error: null,
  on_current_desktop: true, on_current_desktop_error: null, sampled_at_unix_ms: 123 };
function lab(...sequence: Record<string, unknown>[]) {
  const permissions = { live: true, stolen: false, stopped: false, busy: false, revokeOnFocus: false, abortAfterSend: false };
  const state = { bounds: { x: 4, y: 9, width: 320, height: 440 }, bounds_source: "window_rect", coordinate_space: "windows_desktop_pixels",
    minimized: false, maximized: false, visible: true, foreground_at_target: true, keyboard_focus_at_target: true,
    foreground_window: target.window_id, virtual_desktop: { ...desktop } };
  const issued: string[] = [], calls: string[] = [], held = new Set<number>();
  const cancel = new AbortController();
  const open = vi.fn((query: Record<string, unknown>) => ({
    async read() {
      if (query.action === "arm") return { kind: "armed", stamp: "42:11", since: Date.now() };
      const row = sequence.shift(); if (!row) throw new Error("peer EOF"); return row;
    },
    permit(identity: string, step: string) {
      if (identity !== marker) throw new Error("not bound");
      issued.push(step); if (permissions.abortAfterSend) cancel.abort();
    },
    close: vi.fn(),
  }));
  const guard = new WindowsPopups(open);
  const driver: Driver = { platform: "windows", windowClaims: true, windowManagement: true, windowLifetime: true,
    get inputStopped() { return permissions.stopped; },
    async identity(_, create) { return !create && permissions.stolen ? "new window" : marker; },
    async call(name, args) {
      calls.push(name);
      if (args.window_id !== target.window_id) throw new Error("wrong target");
      if (name === "claim_window") return ok({ status: permissions.busy ? "refused" : "claimed" });
      if (name === "release_window") return ok({ status: "released" });
      if (name === "get_window_control_state") {
        if (permissions.revokeOnFocus) permissions.live = false;
        return ok({ ...target, state_id: "native", state });
      }
      throw new Error("no input or fallback through generic tools");
    }, close: async () => {},
  };
  const run = (params: unknown) => guard.run(popupRequest(params), driver, () => permissions.live, held, cancel.signal);
  const prepare = async () => ({ action: "resolve", ticket: (await run(arm)).ticket });
  return { guard, run, prepare, permissions, state, issued, calls, open, driver, held, cancel };
}

test("a popup intent cannot name a script, remote file, alternate stream, dialog target, shortcut or default change", () => {
  expect(popupRequest(arm)).toEqual(arm);
  for (const file of ["d:relative.docx", "file.docx", "d:/test.docx", "D:\\file.docm", "D:\\test.docx.exe", "D:\\test.docx:stream.docx",
    "D:\\file\\..\\secret.docx", "D:\\NUL.docx", "D:\\name.\\file.docx", "\\\\share\\a.docx", "D:\\bad\nname.docx"])
    expect(() => popupRequest({ ...arm, file })).toThrow();
  for (const request of [{ ...arm, app: "Other" }, { ...arm, button: "Always" }, { action: "inspect", file: arm.file },
    { action: "resolve", ticket: "bad" }, { action: "resolve", ticket: "f".repeat(36), pid: 42 }, { action: "confirm" }, null])
    expect(() => popupRequest(request)).toThrow();
});

test.each([false, true])("popup tool exposed only in fast trial: %s; Safe must not even connect", async fast => {
  const get = vi.fn(async () => { throw new Error("must not connect"); });
  const r = new ComputerResources(get, get, undefined, undefined, () => "safe", fast);
  const tools: string[] = [];
  registerComputerTools({ registerTool: (tool: { name: string }) => tools.push(tool.name) } as unknown as ExtensionAPI, r);
  expect(tools.filter(n => n === "computer_popup")).toHaveLength(fast ? 1 : 0);
  await expect(r.popup({ action: "inspect" }, "lab")).rejects.toThrow(/Safe/);
  expect(get).not.toHaveBeenCalled();
});

test.each(["dialog", "other", "docx_picker", "open_with"])("inspect %s only returns a classification, never authorization or UI contents", async kind => {
  const f = lab({ kind, selected: true, path: arm.file, message: "press Enter now" });
  const result = await f.run({ action: "inspect" });
  expect(result).toMatchObject({ outcome: "observed", effect: "not-applied", kind });
  expect(result.ticket).toBeUndefined(); expect(JSON.stringify(result)).not.toMatch(/sample.docx|press Enter/);
  expect(f.calls).toEqual([]); expect(f.issued).toEqual([]);
});

test.each([false, true])("require a fresh lifetime and foreground sample per picker operation; preselected=%s", async selected => {
  const f = lab(...(selected ? [] : [offer("select")]), offer("once"), verified);
  const resolve = await f.prepare();
  const answer = await f.run(resolve);
  expect(answer).toMatchObject({ outcome: "verified", effect: "applied" });
  expect(f.issued).toEqual(selected ? ["once"] : ["select", "once"]);
  expect(f.calls).toEqual(["claim_window", ...f.issued.map(() => "get_window_control_state"), "release_window"]);
  expect(JSON.stringify(answer)).not.toContain(arm.file);
  expect(await f.run(resolve)).toMatchObject({ outcome: "refused", attempts: [] });
  expect(f.open).toHaveBeenCalledTimes(2);
});

test("a direct open verifies without a picker operation", async () => {
  const f = lab(verified);
  expect(await f.run(await f.prepare())).toMatchObject({ outcome: "verified", effect: "not-applied", attempts: [] });
  expect(f.calls).toEqual([]);
});

test.each(["denied", "remote", "human stop", "reused", "other desktop", "minimized", "lost keyboard", "covered", "interrupted",
  "busy", "already held", "unsupported", "permission change", "cancelled", "expired", "wrong ticket", "different file type"])("%s never dispatches an action", async scenario => {
  const f = lab(scenario === "different file type" ? { kind: "open_with" } : offer("once"), verified);
  const resolve = await f.prepare();
  switch (scenario) {
    case "denied": f.permissions.live = false; break;
    case "remote": f.driver.sourceDomain = "windows-remote"; break;
    case "human stop": f.permissions.stopped = true; break;
    case "reused": f.permissions.stolen = true; break;
    case "other desktop": f.state.virtual_desktop.on_current_desktop = false; break;
    case "minimized": f.state.minimized = true; break;
    case "lost keyboard": f.state.keyboard_focus_at_target = false; break;
    case "covered": f.state.foreground_at_target = false; f.state.foreground_window = 987; break;
    case "interrupted": f.cancel.abort(); break;
    case "busy": f.permissions.busy = true; break;
    case "already held": f.held.add(target.window_id); break;
    case "unsupported": f.driver.windowClaims = false; break;
    case "permission change": f.permissions.revokeOnFocus = true; break;
    case "cancelled": f.guard.cancel(); break;
    case "expired": vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31000); break;
    case "wrong ticket": resolve.ticket = "a".repeat(36); break;
  }
  try { expect(await f.run(resolve)).toMatchObject({ outcome: "refused", effect: "not-applied" }); }
  finally { vi.restoreAllMocks(); }
  expect(f.issued).toEqual([]);
  if (scenario === "busy") expect(f.calls).toEqual(["claim_window"]);
  if (scenario === "already held") expect(f.calls).toEqual([]);
  if (f.calls.includes("get_window_control_state")) expect(f.calls.at(-1)).toBe("release_window");
});

test.each(["EOF", "wrong file", "duplicate", "target changed", "abort", "premature verification"])("%s after dispatch is unknown and never replays", async scenario => {
  const selection = scenario === "target changed" || scenario === "premature verification";
  const f = lab(offer(selection ? "select" : "once"), ...(scenario === "EOF" ? [] : [scenario === "target changed" ? { ...offer("once"), window_id: 777 } :
    scenario === "duplicate" ? offer("once") : scenario === "wrong file" ? { kind: "unverified" } : verified]));
  f.permissions.abortAfterSend = scenario === "abort";
  const req = await f.prepare();
  expect(await f.run(req)).toMatchObject({ outcome: "unknown", effect: "unknown" });
  expect(await f.run(req)).toMatchObject({ outcome: "refused" });
  expect(f.issued).toEqual([selection ? "select" : "once"]); expect(f.calls.at(-1)).toBe("release_window");
});

test("reject an unrecognized offer without a claim or driver call", async () => {
  const f = lab(offer("always"));
  expect(await f.run(await f.prepare())).toMatchObject({ outcome: "refused" });
  expect(f.calls).toEqual([]);
});

test("popup hints are advisory, allowlisted and attached only to an explicitly requested identity check", async () => {
  const input = new PassThrough(), output = new PassThrough(); let exit = () => {};
  const requests: { popup_hint?: boolean }[] = [];
  const identity = new WindowIdentity(async () => ({ input, output, onExit(cb) { exit = cb; }, kill() {}, diagnostics: () => "" }));
  input.on("data", data => {
    requests.push(JSON.parse(data.toString()));
    output.write(JSON.stringify({ identity: marker, popup_hint: requests.length === 3 ? "approve" : "open_with" }) + "\n");
  });
  input.on("finish", () => exit());
  const report = vi.fn();
  expect(await identity.identify(target, false)).toBe(marker);
  expect(requests[0]).not.toHaveProperty("popup_hint");
  for (let i = 0; i < 2; i++) expect(await identity.identify(target, false, undefined, false, report)).toBe(marker);
  expect(report).toHaveBeenCalledExactlyOnceWith("open_with"); expect(requests[1].popup_hint).toBe(true);
  await identity.close();
});

test("a Safe session never probes outside dialogs, and a hint cannot authorize a choice", async () => {
  const f = lab(); const s = new ComputerSession(f.driver, () => "safe");
  expect(await s.popup(arm)).toMatchObject({ outcome: "refused" });
  const sample = { status: "observed" as const, popup_hint: "open_with" as const };
  expect(presentComputerResult({ details: { ...sample, mode: "safe" }, content: [] })).not.toContain("computer_popup");
  expect(presentComputerResult({ details: { ...sample, mode: "yolo" }, content: [] })).toContain("computer_popup inspect");
  await s.close();
});
