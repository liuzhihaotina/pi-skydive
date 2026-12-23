import { expect, test, vi } from "vitest";
import sharp from "sharp";
import { computerSource } from "../src/computer-address.ts";
import { ComputerResources, requireComputerAddress } from "../src/computer-resources.ts";
import { clickPlan, dragPlan, pressPlan, scrollPlan, timelinePlan, typePlan } from "../src/computer-tools.ts";
import { actionOutcome } from "../src/computer-renderers.ts";
import { computerAction, computerEffect, presentComputerResult } from "../src/provider.ts";
import { ComputerSession, type ComputerMode, type Content, type Driver, type DriverResult } from "../src/session.ts";
import { DesktopActivity, type ActivityConnection, type DesktopActivityMessage } from "../src/desktop-activity.ts";
import { VisualSettings } from "../src/native-visuals.ts";
import { HumanStop } from "../src/human-stop.ts";
import { DesktopTakeover } from "../src/desktop-takeover.ts";

const cwd = "/synthetic-computer-fixture";
const address = requireComputerAddress;
const inputNames = new Set(["type_text", "click", "press_key", "hotkey", "scroll", "scroll_at", "drag", "semantic_action"]);

async function fixture(platform?: Driver["platform"], initialLifetime = "native-life") {
  let mode: ComputerMode = "yolo", lifetime: string | undefined = initialLifetime, serial = 0;
  let outcome: DriverResult | ((name: string, args: Record<string, unknown>) => DriverResult) = { content: [], structuredContent: { effect: "confirmed" } };
  let afterInput: (() => void) | undefined;
  let liveBounds = { x: 80, y: 90, width: 500, height: 320 };
  const raw = await sharp({ create: { width: 500, height: 320, channels: 3, background: "#eef4ff" } }).png().toBuffer();
  const image: Content = { type: "image", mimeType: "image/png", data: raw.toString("base64") };
  const jpeg: Content = { type: "image", mimeType: "image/jpeg", data: (await sharp(raw).extract({ left: 80, top: 60, width: 40, height: 20 }).jpeg().toBuffer()).toString("base64") };
  const driver: Driver = {
    platform, identity: vi.fn(async () => lifetime), close: vi.fn(async () => {}),
    call: vi.fn<Driver["call"]>(async (name, args) => {
      if (name === "list_windows") return { content: [], structuredContent: { windows: [{ pid: 42, window_id: 91 }] } };
      if (name === "get_window_state") return { content: [image], structuredContent: {
        pid: 42, window_id: 91, snapshot_id: `snapshot-${++serial}`, capture_id: `capture-${serial}`,
        screenshot_width: 500, screenshot_height: 320, window_bounds: { x: 80, y: 90, width: 500, height: 320 },
        elements_complete: true, elements: [{ element_token: `snapshot-${serial}:0`, role: "Edit", label: "Text field", enabled: true,
          frame: { x: 160, y: 150, w: 40, h: 20 }, screenshot_frame: { x: 80, y: 60, w: 40, h: 20 } }],
      } };
      if (name === "get_desktop_state") return { content: [image], structuredContent: {
        display: "primary", platform: "windows", capture_id: "private-display-capture", screen_width: 500, screen_height: 320,
        screenshot_width: 500, screenshot_height: 320, screenshot_original_width: 500, screenshot_original_height: 320, scale_factor: 1,
      } };
      if (name === "get_window_control_state") return { content: [], structuredContent: { state: { bounds: liveBounds, minimized: false, visible: true } } };
      if (name === "zoom") return { content: [jpeg], structuredContent: { width: 40, height: 20, x_offset: 80, y_offset: 60 } };
      if (inputNames.has(name)) { afterInput?.(); return typeof outcome === "function" ? outcome(name, args) : outcome; }
      throw Error(`Unexpected native call ${name}: ${JSON.stringify(args)}`);
    }),
  };
  const session = new ComputerSession(driver, () => mode);
  const resources = new ComputerResources(async () => session, async () => session.close(), undefined, undefined, () => mode);
  const listed = await session.windows();
  const ref = (listed.details.state!.windows as { window_ref: string }[])[0].window_ref;
  const window = address(computerSource("window", ref));
  const native = () => vi.mocked(driver.call).mock.calls;
  const inputs = () => native().filter(([name]) => inputNames.has(name));
  const captures = () => native().filter(([name]) => name === "get_window_state" || name === "get_desktop_state");
  const read = async (views?: string[]) => {
    const result = await resources.read(window, cwd, views);
    expect(result?.details.status).toBe("observed");
    const id = result!.details.observation_id!;
    return { result: result!, source: computerSource("observation", id), observation: address(computerSource("observation", id)), hint: result!.details.ui?.elements[0]?.hint };
  };
  return { session, resources, driver, window, native, inputs, captures, read,
    setMode(value: ComputerMode) { mode = value; }, setLifetime(value: string | undefined) { lifetime = value; },
    setOutcome(value: typeof outcome) { outcome = value; }, afterInput(value: () => void) { afterInput = value; },
    setBounds(value: typeof liveBounds) { liveBounds = value; } };
}

test("desktop discovery starts activity and live Read or Open supplies the window anchor", async () => {
  const f = await fixture("windows");
  const marker = "PiComputerUse.0123456789abcdef0123456789abcdef:42:1";
  f.setLifetime(marker);
  const publisher = new DesktopActivity(new VisualSettings(), () => "Scratch");
  const messages: DesktopActivityMessage[] = [];
  f.driver.desktopActivity = publisher;
  f.driver.connectDesktopActivity = async () => {
    if (!publisher.persistent) publisher.attach({ persistent: true, async send(message) { messages.push(message); return true; } });
    return true;
  };
  try {
    expect((await f.resources.read(address("computer:session"), cwd))).toBeUndefined();
    expect(messages).toEqual([]);
    const discovered = await f.resources.search(address("computer:machine/local/windows"), cwd, "");
    expect(discovered.details.status).toBe("listed");
    const [{ window_ref }] = discovered.details.state!.windows as { window_ref: string }[];
    expect(messages.map(message => message.operation)).toEqual(["configure", "begin", "status_update", "action_start", "action_end"]);
    expect(f.captures()).toHaveLength(0);

    const opened = address(computerSource("window", window_ref));
    const read = await f.resources.read(opened, cwd, ["ui"]);
    expect(read?.details.status).toBe("observed");
    const observed = messages.at(-1);
    expect(observed).toEqual({ operation: "status_update", generation: 1, sequence: 2, name: "Scratch",
      pi_pid: process.pid, window: { window_id: 91, pid: 42, identity: marker } });
    const cached = address(computerSource("observation", read!.details.observation_id!));
    expect((await f.resources.read(cached, cwd, ["ui"]))?.details.status).toBe("observed");
    expect(messages.at(-1)).toBe(observed);
    expect(f.captures()).toHaveLength(1);

    const native = vi.mocked(f.driver.call);
    const original = native.getMockImplementation()!;
    let launched = false;
    native.mockImplementation(async (name, args, signal) => {
      if (name === "launch_app") {
        launched = true;
        return { content: [], structuredContent: { pid: 42 } };
      }
      if (name === "list_windows" && launched)
        return { content: [], structuredContent: { windows: [{ pid: 42, window_id: 91 }, { pid: 42, window_id: 92 }] } };
      if (name === "get_window_status") return { content: [], structuredContent: {
        ...args, state_id: "fixture-state", minimized: false, visible: true,
        foreground_at_target: false, keyboard_focus_at_target: false,
      } };
      const result = await original(name, args, signal);
      return name === "get_window_state" && args.window_id === 92
        ? { ...result, structuredContent: { ...result.structuredContent, window_id: 92 } } : result;
    });
    const launch = await f.resources.perform(address("computer:machine/local"), cwd,
      JSON.stringify({ action: "open", path: "C:\\Fixture\\Owned.exe", args: [] }));
    expect(launch.details.status).toBe("observed");
    expect(messages.at(-1)).toEqual({ operation: "status_update", generation: 1, sequence: 3, name: "Scratch",
      pi_pid: process.pid, window: { window_id: 92, pid: 42, identity: marker } });
    expect(f.captures()).toHaveLength(2);

    f.driver.windowRestore = true;
    expect((await f.resources.read(opened, cwd, ["state"]))?.details.status).toBe("observed");
    expect(messages.at(-1)).toMatchObject({ operation: "status_update", sequence: 4, window: { window_id: 91, identity: marker } });
    expect(f.captures()).toHaveLength(2);

    const viewport = address(computerSource("window", launch.details.window_ref!) + "/detail");
    expect((await f.resources.view(viewport, cwd, { x: 10, y: 10, width: 40, height: 20 })).details.status).toBe("observed");
    expect(messages.at(-1)).toMatchObject({ operation: "status_update", sequence: 5, window: { window_id: 92, identity: marker } });
    await publisher.end("completed");
    expect((await f.resources.read(viewport, cwd))?.details.status).toBe("observed");
    expect(messages.at(-1)).toMatchObject({ operation: "status_update", generation: 2, sequence: 2, window: { window_id: 92, identity: marker } });
    expect(f.captures()).toHaveLength(4);
  } finally { publisher.dispose(); }
});

test("desktop captions use the final native Read and only cache metadata for the exact window", async () => {
  const f = await fixture("windows");
  const marker = "PiComputerUse.0123456789abcdef0123456789abcdef:42:1";
  f.setLifetime(marker);
  const settings = new VisualSettings();
  const publisher = new DesktopActivity(settings, () => "Scratch");
  const messages: DesktopActivityMessage[] = [];
  f.driver.desktopActivity = publisher;
  publisher.attach({ persistent: true, richStatus: true, async send(message) { messages.push(message); return true; } });
  f.driver.connectDesktopActivity = async () => true;
  const native = vi.mocked(f.driver.call);
  const original = native.getMockImplementation()!;
  let withTitle = true;
  native.mockImplementation(async (name, args, signal) => {
    if (name === "list_windows") return { content: [], structuredContent: { windows: [
      { pid: 42, window_id: 91, title: "Listed title", app_name: "Editor.exe" },
      { pid: 42, window_id: 92 },
    ] } };
    const result = await original(name, args, signal);
    if (name !== "get_window_state") return result;
    return { ...result, structuredContent: { ...result.structuredContent, window_id: args.window_id,
      ...(args.window_id === 91 && withTitle ? { window_title: "Live\n\u202e title" } : {}) } };
  });
  const read = (ref: string) => f.resources.read(address(computerSource("window", ref)), cwd, ["ui"]);
  try {
    const listed = await f.resources.search(address("computer:machine/local/windows"), cwd, "");
    const [first, second] = listed.details.state!.windows as { window_ref: string }[];
    expect(f.captures()).toHaveLength(0);
    await read(first.window_ref);
    expect(messages.at(-1)).toMatchObject({ operation: "status_update", last_action: { kind: "read", receipt: "observed" },
      window_caption: { target: { pid: 42, window_id: 91, identity: marker }, title: "Live title", app: "Editor.exe" } });
    await read(second.window_ref);
    const secondUpdate = messages.at(-1);
    expect(secondUpdate?.operation === "status_update" && secondUpdate.window_caption)
      .toEqual({ target: { pid: 42, window_id: 92, identity: marker } });
    settings.clear();
    withTitle = false;
    await read(first.window_ref);
    const postClear = messages.at(-1);
    expect(postClear?.operation === "status_update" && postClear.window_caption)
      .toEqual({ target: { pid: 42, window_id: 91, identity: marker } });
    expect(f.captures()).toHaveLength(3);
  } finally { publisher.dispose(); }
});

test("a native input timeline restarts desktop activity without claiming a pointer receipt", async () => {
  const f = await fixture("windows");
  const publisher = new DesktopActivity(new VisualSettings(), () => "Scratch");
  const messages: DesktopActivityMessage[] = [];
  f.driver.desktopActivity = publisher;
  const connection = { persistent: true, async send(message: DesktopActivityMessage) { messages.push(message); return true; } };
  publisher.attach(connection);
  const native = vi.mocked(f.driver.call);
  const original = native.getMockImplementation()!;
  const correlations: (number | undefined)[] = [];
  native.mockImplementation(async (name, args, signal) => {
    if (name !== "input_timeline") return original(name, args, signal);
    correlations.push(publisher.id(connection));
    return { content: [], structuredContent: { effect: "confirmed" } };
  });
  try {
    await f.read();
    expect(await publisher.begin("First desktop task")).toBe("begun");
    expect(await f.resources.endDesktopActivity("local")).toBe("ended");
    messages.length = 0;
    const plan = timelinePlan({ window: f.window.source, events: [
      { at_ms: 0, type: "key_down", key: "Up" }, { at_ms: 10, type: "key_up", key: "Up" },
    ] });
    expect((await f.resources.input(f.window, cwd, plan)).details.status).toBe("delivered");
    expect(messages).toContainEqual({ operation: "begin", generation: 2, intent: "Working on the desktop" });
    const admitted = messages.find(message => message.operation === "action_start");
    expect(admitted).toMatchObject({ kind: "other", location: "desktop" });
    expect(correlations).toEqual([admitted!.id]);
  } finally { publisher.dispose(); }
});

test("the first live window Read after publisher loss starts fresh activity, but a cached Read does not", async () => {
  const marker = "PiComputerUse.0123456789abcdef0123456789abcdef:42:1";
  const f = await fixture("windows", marker);
  const publisher = new DesktopActivity(new VisualSettings(), () => "Scratch");
  const connection = (messages: DesktopActivityMessage[]): ActivityConnection => ({
    persistent: true, richStatus: true, sharedCards: true,
    async send(message) { messages.push(message); return true; },
  });
  const first: DesktopActivityMessage[] = [], replacement: DesktopActivityMessage[] = [];
  const original = connection(first), next = connection(replacement);
  f.driver.desktopActivity = publisher;
  publisher.attach(original);
  try {
    expect((await f.resources.search(address("computer:machine/local/windows"), cwd, "")).details.status).toBe("listed");
    f.driver.connectDesktopActivity = vi.fn(async () => { publisher.attach(next); return true; });
    const view = await f.read(["ui"]);
    const initialPresentation = publisher.sharedPresentation();
    expect(initialPresentation?.connection).toBe(original);
    expect(f.driver.connectDesktopActivity).not.toHaveBeenCalled();

    publisher.detach(original);
    expect((await f.resources.read(view.observation, cwd, ["ui"]))?.details.status).toBe("observed");
    expect(f.driver.connectDesktopActivity).not.toHaveBeenCalled();
    expect(replacement).toEqual([]);

    await f.read(["ui"]);
    expect(f.driver.connectDesktopActivity).toHaveBeenCalledOnce();
    expect(publisher.sharedPresentation()).toMatchObject({ connection: next, generation: 1 });
    expect(replacement.map(message => message.operation)).toEqual([
      "configure", "begin", "status_update", "action_start", "action_end", "status_update",
    ]);
    expect(replacement.at(-1)).toMatchObject({
      name: "Scratch", pi_pid: process.pid, window: { window_id: 91, pid: 42, identity: marker },
    });
    expect(f.captures()).toHaveLength(2);
  } finally { publisher.dispose(); }
});

test("Safe-mode path launch refuses before using the presentation connection", async () => {
  const f = await fixture("windows");
  const publisher = new DesktopActivity(new VisualSettings(), () => "Scratch");
  f.driver.desktopActivity = publisher;
  f.driver.connectDesktopActivity = vi.fn(async () => true);
  f.setMode("safe");
  try {
    const result = await f.resources.perform(address("computer:machine/local"), cwd,
      JSON.stringify({ action: "open", path: "C:\\Fixture\\Owned.exe", args: [] }));
    expect(result.details.status).toBe("refused");
    expect(f.driver.connectDesktopActivity).not.toHaveBeenCalled();
    expect(f.driver.call).not.toHaveBeenCalledWith("launch_app", expect.anything(), expect.anything());
  } finally { publisher.dispose(); }
});

test("display discovery starts desktop activity only when it can run", async () => {
  const f = await fixture("windows");
  const publisher = new DesktopActivity(new VisualSettings(), () => "Scratch");
  const messages: DesktopActivityMessage[] = [];
  f.driver.desktopActivity = publisher;
  f.driver.selectedDisplays = true;
  f.driver.connectDesktopActivity = vi.fn(async () => {
    publisher.attach({ persistent: true, async send(message) { messages.push(message); return true; } });
    return true;
  });
  const native = vi.mocked(f.driver.call);
  const original = native.getMockImplementation()!;
  native.mockImplementation(async (name, args, signal) => name === "list_displays" ? { content: [], structuredContent: {
    platform: "windows", topology_id: "fixture-topology", displays: [{ display_id: "fixture-display", monitor_handle: "0x10001",
      monitor_device_paths: [], bounds: { x: 0, y: 0, width: 500, height: 320 }, work_area: { x: 0, y: 0, width: 500, height: 300 },
      primary: true, scale_factor: 1, dpi: null }],
  } } : original(name, args, signal));
  try {
    const displays = address("computer:machine/local/displays");
    f.setMode("safe");
    expect((await f.resources.read(displays, cwd))?.details.status).toBe("refused");
    expect(f.driver.connectDesktopActivity).not.toHaveBeenCalled();
    f.setMode("yolo");
    expect((await f.resources.read(displays, cwd))?.details.status).toBe("listed");
    expect(messages.map(message => message.operation)).toEqual(["configure", "begin", "status_update", "action_start", "action_end"]);
    expect(messages.filter(message => "window" in message)).toEqual([]);
    expect(f.captures()).toHaveLength(0);
  } finally { publisher.dispose(); }
});

test("uncertain YOLO profile cleanup remains a Safe-mode blocker after session release", async () => {
  const f = await fixture();
  await f.read();
  const unsafe = vi.spyOn(f.session, "hasUnapprovedAgentBrowser").mockReturnValue(true);
  await f.resources.closeAll();
  unsafe.mockReturnValue(false);
  expect(f.resources.hasUnapprovedAgentBrowser()).toBe(true);
});
test("typed text is sent exactly and descriptor/UI reads do not refresh native grounding", async () => {
  const f = await fixture(), view = await f.read(["ui"]);
  const before = f.native().length;
  expect(f.resources.descriptor(view.observation)).toContain(view.source);
  expect((await f.resources.read(view.observation, cwd, ["ui"]))?.details.observation_id).toBe(view.result.details.observation_id);
  expect((await f.resources.search(view.observation, cwd, "Text field"))?.details.status).toBe("observed");
  expect(f.native()).toHaveLength(before);
  const literal = '  {"looks":"like JSON"}\n"quoted text"\n  ';
  const target = { ...view.observation, hint: view.hint! } as typeof view.observation;
  const written = await f.resources.perform(target, cwd, JSON.stringify({ action: "type_text", text: literal, delivery_mode: "foreground", delay_ms: 0 }));
  expect(written.details.status).toBe("delivered");
  // The only captures after input are the successor's UI walks; the unchanged fixture UI reads as no change.
  expect(written.details.successor?.diff?.counts).toEqual({ changed: 0, added: 0, removed: 0 });
  expect(written.details.successor?.diff?.waited_ms).toBeGreaterThanOrEqual(300);
  const captured = f.captures().length;
  expect(f.inputs()).toEqual([["type_text", {
    target: { kind: "window", pid: 42, window_id: 91 }, delivery_mode: "foreground",
    element_token: "snapshot-1:0", text: literal, delay_ms: 0,
  }, undefined]]);
  await expect(f.resources.perform(target, cwd, JSON.stringify({ action: "type_text", text: "replay" }))).rejects.toThrow(/expired|no longer current/i);
  expect(f.inputs()).toHaveLength(1); expect(f.captures()).toHaveLength(captured);
});

test.each(["refused", "unknown"] as const)("a native %s receipt consumes the provider handle without refreshing or replaying input", async status => {
  const f = await fixture(), view = await f.read(["ui"]);
  f.setOutcome({ isError: true, content: [{ type: "text", text: "Native outcome" }], structuredContent: { status } });
  const command = JSON.stringify({ action: "click", hint: view.hint });
  const result = await f.resources.perform(view.observation, cwd, command);
  expect(result.details.status).toBe(status);
  // A refusal sent nothing, so nothing is re-read; an unknown outcome gets a successor to show what may have happened.
  if (status === "refused") expect(f.captures()).toHaveLength(1);
  else expect(result.details.successor?.observation_id).toBeDefined();
  const captured = f.captures().length;
  await expect(f.resources.perform(view.observation, cwd, command)).rejects.toThrow(/expired|no longer current/i);
  expect(f.inputs()).toHaveLength(1); expect(f.captures()).toHaveLength(captured);
});

const postedDrag = "Sent, effect not verified: Posted drag to pid 42 from window-pixel (96, 171) → (386, 171), screen (176, 261) → (466, 261) in 800ms / 20 steps.";

test.each([
  { label: "Windows posted drag with an ambiguous structured route", platform: "windows", foreground: false, route: "global_input",
    mode: "unknown", message: postedDrag, warning: true, status: "delivered" },
  { label: "Windows posted drag with a structured background receipt", platform: "windows", foreground: false, route: "posted",
    mode: "background", message: "", warning: true, status: "delivered" },
  { label: "Windows explicit foreground drag", platform: "windows", foreground: true, route: "global_input",
    mode: "foreground", message: "Sent, effect not verified: Sent drag via SendInput on pid 42.", warning: false, status: "delivered" },
  { label: "Windows background request without route evidence", platform: "windows", foreground: false, route: "global_input",
    mode: "unknown", message: "", warning: false, status: "delivered" },
  { label: "non-Windows drag", platform: "macos", foreground: false, route: "global_input",
    mode: "unknown", message: postedDrag, warning: false, status: "delivered" },
  { label: "partial Windows posted drag", platform: "windows", foreground: false, route: "posted",
    mode: "background", message: postedDrag, warning: false, status: "unknown" },
] as const)("$label reports dispatch separately from the stroke and never replays input", async ({ platform, foreground, route, mode, message, warning, status }) => {
  const f = await fixture(platform);
  await f.read();
  f.setOutcome({ content: [{ type: "text", text: message }], structuredContent: {
    summary: message, effect: status === "unknown" ? "partial" : "unverifiable", route, delivery: { mode },
  } });
  const window = f.window.source;
  const plan = dragPlan({ window, from: { x: 96, y: 171 }, to: { x: 386, y: 171 }, duration_ms: 800, ...(foreground ? { foreground: true } : {}) });
  const action = await computerAction(f.resources, window, "drag", () => f.window,
    address => f.resources.input(address, cwd, plan));
  expect(action.script).toMatchObject({ outcome: status, application_effect: "unverified",
    action_attempts: [{ outcome: status, observed_route: route === "posted" ? "native_input" : "unknown",
      requested_delivery: foreground ? "foreground" : "background", observed_delivery: mode }] });
  expect(f.inputs()).toHaveLength(1);
  expect(action.summary).not.toContain("repeat the action with foreground: true");
  expect(action.script.text).toBe(action.summary);
  expect(action.script.text.includes("while the button is held")).toBe(warning);

  const view = actionOutcome({ details: { metadata: { semanticAction: action.data } } }, action.script.outcome === "unknown");
  expect(view.notes?.some(note => note.text.includes("held motion unverified")) ?? false).toBe(warning);
});

test("cached observations reject acquisition options instead of pretending to apply them", async () => {
  const f = await fixture(), view = await f.read();
  for (const views of [['capture:{"max_elements":10}'], ['capture:{"hints":false}'], ['capture:{"maxLongEdge":320}']])
    await expect(f.resources.read(view.observation, cwd, views)).rejects.toThrow(/fresh window Read/i);
  expect(f.captures()).toHaveLength(1);
  expect((await f.resources.read(view.observation, cwd, ["ui"]))?.details.status).toBe("observed");
});

test("per-Read native cap is forwarded without changing the session defaults", async () => {
  const f = await fixture();
  await f.read(['capture:{"maxLongEdge":800,"scale":0.5}']);
  expect(f.captures().at(-1)?.[1]).toMatchObject({ max_image_dimension: 400 });
  await f.read();
  expect(f.captures().at(-1)?.[1]).toMatchObject({ max_image_dimension: 1280 });
  const before = f.captures().length;
  for (const views of [['capture:{"scale":0}'], ["ui", 'capture:{"maxLongEdge":800}']])
    await expect(f.resources.read(f.window, cwd, views)).rejects.toThrow();
  expect(f.captures()).toHaveLength(before);
});

test("temporal Read retires input authority and frame selection does not recapture", async () => {
  const f = await fixture(), view = await f.read();
  await expect(f.resources.read(f.window, cwd, ['sequence:{"duration_ms":1,"max_frames":1}'])).rejects.toThrow(/computer_record/);
  const captured = await f.resources.sequence(f.window, cwd, ['sequence:{"duration_ms":1,"max_frames":1}']);
  expect(captured?.details.sequence?.frames).toHaveLength(1);
  await expect(f.resources.perform(view.observation, cwd, JSON.stringify({ action: "type_text", text: "stale" }))).rejects.toThrow(/expired|no longer current/i);
  const sequence = address(computerSource("sequence", captured!.details.sequence!.sequence_id));
  const before = f.captures().length;
  const frames = await f.resources.read(sequence, cwd, ["frames:first"]);
  expect(frames?.content.some(block => block.type === "image")).toBe(true);
  expect(frames?.details.selected_frames?.[0].index).toBe(0);
  await expect(f.resources.perform(sequence, cwd, JSON.stringify({ action: "type_text", text: "not authority" }))).rejects.toThrow(/observation address/i);
  expect(f.captures()).toHaveLength(before);
  expect(f.inputs()).toHaveLength(0);
});

test("a new overview retires the prior resource instead of rebinding its hint", async () => {
  const f = await fixture(), first = await f.read(["ui"]), latest = await f.read(["ui"]);
  expect(latest.source).not.toBe(first.source);
  // LPT-962: the refusal names the window's current observation.
  await expect(f.resources.read(first.observation, cwd, ["ui"])).rejects.toThrow(latest.source);
  await expect(f.resources.perform(first.observation, cwd, JSON.stringify({ action: "type_text", text: "stale" }))).rejects.toThrow(latest.source);
  expect(f.inputs()).toHaveLength(0);
  expect((await f.resources.perform({ ...latest.observation, hint: latest.hint! } as typeof latest.observation, cwd, JSON.stringify({ action: "type_text", text: "current" }))).details.status).toBe("delivered");
  expect(f.inputs()[0][1]).toMatchObject({ element_token: "snapshot-2:0", text: "current" });
  // Two overviews, then the input, then the successor's captures.
  const order = f.native().map(([name]) => name).filter(name => name !== "list_windows" && name !== "get_window_control_state");
  expect(order.slice(0, 3)).toEqual(["get_window_state", "get_window_state", f.inputs()[0][0]]);
  expect(order.slice(3).every(name => name === "get_window_state")).toBe(true);
});

test.each(["safe", "closed", "reused"] as const)("%s targets refuse cached reads and input without another capture", async change => {
  const f = await fixture(), view = await f.read(["ui"]);
  if (change === "safe") f.setMode("safe");
  else f.setLifetime(change === "closed" ? undefined : "different-native-life");
  const checked = await f.resources.read(view.observation, cwd, ["ui"]);
  expect(checked?.details.status).toBe("refused");
  expect(checked?.content.every(block => block.type === "text")).toBe(true);
  await expect(f.resources.perform(view.observation, cwd, JSON.stringify({ action: "type_text", text: "forbidden" }))).rejects.toThrow(/expired|no longer current/i);
  expect(f.inputs()).toHaveLength(0); expect(f.captures()).toHaveLength(1);
});

test.each(["safe", "closed", "reused"] as const)("%s after reading refuses direct input against the bound observation", async change => {
  const f = await fixture(), view = await f.read(["ui"]);
  if (change === "safe") f.setMode("safe");
  else f.setLifetime(change === "closed" ? undefined : "different-native-life");
  expect((await f.resources.perform(view.observation, cwd, JSON.stringify({ action: "click", hint: view.hint }))).details.status).toBe("refused");
  expect(f.inputs()).toHaveLength(0); expect(f.captures()).toHaveLength(1);
});

test("display resources and their observations never take input", async () => {
  const f = await fixture(), display = address("computer:machine/local/display/primary");
  const result = await f.resources.read(display, cwd);
  expect(result?.details.status).toBe("observed");
  const observed = address(computerSource("observation", result!.details.agent_image!.image_id as string));
  for (const target of [display, observed]) {
    await expect(f.resources.perform(target, cwd, JSON.stringify({ action: "type_text", text: "not input" }))).rejects.toThrow(/observation|readonly|only resize/i);
    await expect(f.resources.perform(target, cwd, JSON.stringify({ action: "click", x: 10, y: 10 }))).rejects.toThrow(/observation|readonly|only resize/i);
  }
  expect(f.inputs()).toHaveLength(0); expect(f.captures()).toHaveLength(1);
  f.setMode("safe");
  const denied = await f.resources.read(observed, cwd);
  expect(denied?.details.status).toBe("refused");
  expect(denied?.content.every(block => block.type === "text")).toBe(true);
  expect(f.captures()).toHaveLength(1);
});

// LPT-931: a rectangle of a window is a viewport; the region view of a window observation refuses and keeps it current.
test("a region Read of a window observation refuses before anything is sent and points to computer_view", async () => {
  const f = await fixture(), view = await f.read();
  await expect(f.resources.read(view.observation, cwd, ["region:80,60,40,20"])).rejects.toThrow(/computer_view/);
  await expect(f.resources.read(f.window, cwd, ["region:80,60,40,20"])).rejects.toThrow(/computer_view/);
  expect(f.native().filter(([name]) => name === "zoom")).toHaveLength(0);
  expect(f.captures()).toHaveLength(1);
  // The observation is still current for input.
  expect((await f.resources.perform(view.observation, cwd, JSON.stringify({ action: "click", x: 100, y: 70 }))).details.status).toBe("delivered");
});

test("an element crop is readonly detail and consumes its overview without a new capture", async () => {
  const f = await fixture(), view = await f.read();
  const detail = await f.resources.read(view.observation, cwd, [`element:crop,${view.hint}`]);
  expect(detail?.details.status).toBe("observed");
  expect(detail?.content.some(block => block.type === "image" && block.mimeType === "image/jpeg")).toBe(true);
  expect(detail?.details).not.toHaveProperty("observation_id");
  expect(f.captures()).toHaveLength(1);
  expect(f.native().filter(([name]) => name === "zoom")).toEqual([["zoom", { pid: 42, window_id: 91, x1: 80, y1: 60, x2: 120, y2: 80 }, undefined]]);
  await expect(f.resources.perform(view.observation, cwd, JSON.stringify({ action: "click", x: 100, y: 70 }))).rejects.toThrow(/expired|no longer current/i);
  expect(f.inputs()).toHaveLength(0);
});

// LPT-941: an element crop spends the window's current observation; point input then captures the window again.
test("a point click after an element crop captures the window again, while a ref of the spent Read still refuses", async () => {
  const f = await fixture(), view = await f.read();
  await f.resources.read(view.observation, cwd, [`element:crop,${view.hint}`]);
  const calls = f.native().length;
  const clicked = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70 }));
  expect(clicked.details.status, JSON.stringify(clicked.content)).toBe("delivered");
  // The click captured the window first; it did not act on the spent observation.
  expect(f.native().slice(calls).map(([name]) => name).filter(name => name !== "list_windows").slice(0, 2)).toEqual(["get_window_state", "click"]);
  const full = await f.read();
  await f.resources.read(full.observation, cwd, [`element:crop,${full.hint}`]);
  const inputs = f.inputs().length;
  await expect(f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, target: full.hint! }))).rejects.toThrow(/is not a ref of this window's latest Read/);
  expect(f.inputs()).toHaveLength(inputs);
});

test("a point click after a window sequence captures the window again", async () => {
  const f = await fixture();
  await f.read(["image"]);
  const recorded = await f.resources.sequence(f.window, cwd, ['sequence:{"duration_ms":100,"fps":10,"max_frames":1}']);
  expect(recorded?.details.status).toBe("observed");
  const calls = f.native().length;
  const clicked = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70 }));
  expect(clicked.details.status, JSON.stringify(clicked.content)).toBe("delivered");
  expect(f.native().slice(calls).map(([name]) => name).filter(name => name !== "list_windows").slice(0, 2)).toEqual(["get_window_state", "click"]);
});

test("invalid JSON and identity overrides are rejected before native input and cannot broaden the bound target", async () => {
  const f = await fixture(), view = await f.read(["ui"]);
  for (const value of ["not JSON", "[]", JSON.stringify({ action: "click", hint: view.hint, window_ref: "other-window" }),
    JSON.stringify({ action: "click", hint: view.hint, observation_id: "other-observation" })])
    await expect(f.resources.perform(view.observation, cwd, value)).rejects.toThrow();
  const hinted = { ...view.observation, hint: view.hint! } as typeof view.observation;
  await expect(f.resources.perform(hinted, cwd, JSON.stringify({ action: "click", x: 100, y: 70 }))).rejects.toThrow(/target|hint/i);
  expect(f.inputs()).toHaveLength(0); expect(f.captures()).toHaveLength(1);
  expect((await f.resources.perform(hinted, cwd, JSON.stringify({ action: "type_text", text: "valid literal" }))).details.status).toBe("delivered");
  expect(f.inputs()[0][1]).toMatchObject({ target: { kind: "window", pid: 42, window_id: 91 }, text: "valid literal" });
});

test("pre-dispatch cancellation cannot send input or leave a reusable provider handle", async () => {
  const f = await fixture(), view = await f.read(["ui"]), cancellation = new AbortController();
  cancellation.abort();
  expect((await f.resources.perform(view.observation, cwd, JSON.stringify({ action: "click", hint: view.hint }), cancellation.signal)).details.status).toBe("refused");
  await expect(f.resources.perform(view.observation, cwd, JSON.stringify({ action: "type_text", text: "retry" }))).rejects.toThrow(/expired|no longer current/i);
  expect(f.inputs()).toHaveLength(0); expect(f.captures()).toHaveLength(1);
});

test.each(["native-partial", "in-flight-cancel"] as const)("%s preserves the attempted sequence prefix and never dispatches its successor", async interruption => {
  const f = await fixture(), view = await f.read(["ui"]), cancellation = new AbortController();
  if (interruption === "native-partial") f.setOutcome({ isError: true, content: [], structuredContent: { status: "partial", delivered_prefix: 1 } });
  else f.afterInput(() => cancellation.abort());
  const command = JSON.stringify({ action: "sequence", sequence: [
    { action: "type_text", hint: view.hint, text: "first prefix", delay_ms: 0 },
    { action: "key", key: "return" },
  ] });
  const result = await f.resources.perform(view.observation, cwd, command, cancellation.signal);
  // A cancelled sequence lets its current step finish and reports it; a native partial step stays unknown.
  expect(result.details.status).toBe(interruption === "native-partial" ? "unknown" : "refused");
  expect(result.details.state).toMatchObject({ sequence: { total: 2, attempted: 1, completed: interruption === "native-partial" ? 0 : 1, steps: [{ action: "type_text" }] } });
  expect(result.details.action_attempts).toMatchObject([
    { step: 0, attempt: 0, operation: "type_text", outcome: interruption === "native-partial" ? "unknown" : "delivered" },
  ]);
  expect(f.inputs()).toHaveLength(1); expect(f.inputs()[0][1]).toMatchObject({ text: "first prefix" });
  const captured = f.captures().length;
  await expect(f.resources.perform(view.observation, cwd, command)).rejects.toThrow(/expired|no longer current/i);
  expect(f.inputs()).toHaveLength(1); expect(f.captures()).toHaveLength(captured);
});

test("computer_type replace on a ref sets the value through UI Automation, without a delivery mode", async () => {
  const f = await fixture();
  (f.driver as Driver & { semanticActions: boolean }).semanticActions = true;
  const view = await f.read();
  await f.resources.input(f.window, cwd, typePlan({ window: f.window.source, target: view.hint!, text: "13", replace: true }));
  expect(f.inputs().map(([name]) => name)).toEqual(["semantic_action"]);
  expect(f.inputs()[0][1]).toMatchObject({ operation: "set_value", value: "13" });
  expect(f.inputs()[0][1]).not.toHaveProperty("delivery_mode");
});

// LPT-942: what the agent sees structurally is pressed structurally. LPT-1847: other input goes to the window in the background.
test("a click on a ref goes through UI Automation only, and no pattern means input to the window", async () => {
  const f = await fixture();
  let view = await f.read();
  const structural = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, target: view.hint! }));
  expect(structural.details.status).toBe("delivered");
  expect(f.inputs()).toEqual([["click", { target: { kind: "window", pid: 42, window_id: 91 }, delivery_mode: "background", element_token: expect.any(String), uia_only: true }, undefined]]);
  // The driver finds no pattern: it refuses before sending anything, and the click goes again to the window.
  f.setOutcome((_name, args) => args.uia_only ? { isError: true, content: [{ type: "text", text: "no UIA pattern" }],
    structuredContent: { code: "background_unavailable", effect: "refused", escalation: { recommended: "foreground" } } } : { content: [], structuredContent: { effect: "confirmed" } });
  view = await f.read();
  const posted = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, target: view.hint! }));
  expect(posted.details.status).toBe("delivered");
  expect(posted.details.action_attempts).toEqual([
    { step: 0, attempt: 0, operation: "click", requested_route: "native_uia", observed_route: "unknown",
      requested_delivery: "background", observed_delivery: "unknown", outcome: "refused", code: "background_unavailable" },
    { step: 0, attempt: 1, operation: "click", requested_route: "native_input", observed_route: "unknown",
      requested_delivery: "background", observed_delivery: "unknown", outcome: "delivered", code: null },
  ]);
  expect(posted.content[0]).toEqual({ type: "text", text: "No UI Automation pattern of the target carried this click, so this call sent it as input to the window." });
  expect(presentComputerResult(posted)).not.toContain("got this input in the background");
  const [refused, sent] = f.inputs().slice(1);
  expect(refused[1]).toMatchObject({ uia_only: true, delivery_mode: "background" });
  expect(sent[0]).toBe("click");
  expect(sent[1]).toMatchObject({ delivery_mode: "background" });
  expect(sent[1]).not.toHaveProperty("uia_only");
});

test.each(["before", "during", "in-flight-stop", "missing"])("desktop handover %s blocks stale actions and dependent input", async kind => {
  const f=await fixture("windows"), human=new HumanStop();
  let tick:number|undefined=101;
  const guard=new DesktopTakeover(human,async()=>tick);
  Object.assign(f.driver,{takeover:guard});human.onStop(()=>{void f.resources.revokeInput();});
  const prior=await f.read(["image"]);guard.arm(tick);
  if(kind==="before")tick++;
  if(kind==="missing")tick=undefined;
  f.afterInput(()=>{
    if(kind==="during")tick=105;
    if(kind==="in-flight-stop"){human.stop();human.resume();}
  });
  const plan=typePlan({window:f.window.source,text:"sample",submit:true});
  const r=await f.resources.input(f.window,cwd,plan);
  const started=kind==="during" || kind==="in-flight-stop";
  expect(f.inputs().length).toBe(started?1:0);expect(r.details.status).toBe(started?"unknown":"refused");
  expect(computerEffect(r)).toBe(started?"unknown":"not-applied");
  expect(r.details.successor?.observation_id).toBeUndefined();expect(f.resources.grantsAuthority(prior.observation)).toBe(false);
  if(kind!=="missing"){
    expect(human.generation).toBe(1);human.resume();
    await expect(f.resources.input(f.window,cwd,plan)).rejects.toThrow(/retired/);
    expect(f.inputs().length).toBe(started?1:0);
    expect((await f.read(["image"])).result.details.status).toBe("observed");
  }
});

test("desktop activity pause auto-resumes after idle, drops all old authority, and does not replay the refused action", async () => {
  const f = await fixture("windows"), human = new HumanStop();
  let tick = 101, now = 0, seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const guard = new DesktopTakeover(human, async () => tick, { idleMs: 100, pollMs: 20, now: () => now,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return () => { timers.delete(id); }; } });
  Object.assign(f.driver, { takeover: guard });
  Object.defineProperty(f.driver, "inputStopped", { get: () => human.stopped, configurable: true });
  human.onStop(() => { void f.resources.revokeInput(); });
  human.onResume(() => { guard.reset(); });
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = due[1].at; due[1].fn();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    now = target; for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const prior = await f.read(["image"]);
  guard.arm(100);
  tick = 102;
  const plan = pressPlan({ window: f.window.source, key: "space" });
  const refused = await f.resources.input(f.window, cwd, plan);
  expect(refused.details.status).toBe("refused");
  expect(f.inputs()).toHaveLength(0);
  expect(human.takeover).toBe(true);
  expect(f.resources.grantsAuthority(prior.observation)).toBe(false);
  await expect(f.resources.input(f.window, cwd, plan)).rejects.toThrow(/retired|human_stop|interrupted/);
  expect(f.inputs()).toHaveLength(0);
  await advance(80);
  expect(human.stopped).toBe(true);
  tick = 103;
  await advance(20);
  expect(human.stopped).toBe(true);
  await advance(120);
  expect(human.stopped).toBe(false);
  expect(f.inputs()).toHaveLength(0);
  await expect(f.resources.input(f.window, cwd, plan)).rejects.toThrow(/retired/);
  expect(f.inputs()).toHaveLength(0);
  await f.read(["image"]);
  const delivered = await f.resources.input(f.window, cwd, plan);
  expect(delivered.details.status).toBe("delivered");
  expect(f.inputs()).toHaveLength(1);
});
test("a guarded agent run ending spends its old image before a new request can use it",async()=>{
  const f=await fixture("windows"),human=new HumanStop();
  Object.assign(f.driver,{takeover:new DesktopTakeover(human,async()=>42)});
  const prior=await f.read(["image"]);await f.resources.finishTurn(false);
  expect(f.resources.grantsAuthority(prior.observation)).toBe(false);
  await expect(f.resources.input(f.window,cwd,pressPlan({window:f.window.source,key:"space"}))).rejects.toThrow(/retired/);
  expect(f.inputs()).toEqual([]);
});

test("a stop and resume while the typed tool waits for its owner never consumes a newer read",async()=>{
  const f=await fixture("windows");await f.read(["image"]);
  const old=f.resources.input(f.window,cwd,pressPlan({window:f.window.source,key:"space"}));
  void f.resources.revokeInput();await expect(old).rejects.toThrow(/interrupted|retired/);
  expect(f.inputs()).toEqual([]);await f.read();
  expect((await f.resources.input(f.window,cwd,pressPlan({window:f.window.source,key:"space"}))).details.status).toBe("delivered");
  expect(f.inputs()).toHaveLength(1);
});

test("a busy UIA pixel click with an unverified effect is not retried in the foreground", async () => {
  const f = await fixture("windows");
  const view = await f.read(["image"]);
  f.setOutcome({ isError: true, content: [{ type: "text", text: "UIA pixel click busy. The click effect is unknown." }],
    structuredContent: { code: "background_unavailable", effect: "unverifiable", escalation: { recommended: "foreground" } } });
  const result = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70 }));
  expect(f.inputs()).toHaveLength(1);
  expect(result.details.status).toBe("unknown");
  expect(result.details.action_attempts).toMatchObject([{ requested_delivery: "background", outcome: "unknown", code: "background_unavailable" }]);
  expect(computerEffect(result)).toBe("unknown");
  expect(f.resources.grantsAuthority(view.observation)).toBe(false);
  expect(result.details.successor?.observation_id).toBeDefined();
});

// A refusal in one field cannot override evidence that the user might already see the effect.
test.each([
  { status: "refused", effect: "unverifiable" }, { status: "partial", effect: "refused" },
  { status: "refused", delivered: true }, { status: "refused", attempted: true, effect: "unknown" },
  { status: "refused", effect: "confirmed" }, { status: "delivered", effect: "refused" },
  { effect: "refused", delivered_prefix: 1 }, { status: "refused", attempted_axes: ["x"] },
  { status: "refused", delivery: { mode: "background", attempted: true } }, { delivered: "false" },
])("conflicting background receipt %j stops after one dispatch", async fields => {
  const f = await fixture("windows"), view = await f.read(["image"]);
  f.setOutcome((_name, args) => args.delivery_mode === "background" ? { isError: true, content: [],
    structuredContent: { code: "background_unavailable", ...fields, escalation: { recommended: "foreground" } } }
    : { content: [], structuredContent: { effect: "confirmed" } });
  const result = await f.resources.input(f.window, cwd, clickPlan({window: f.window.source, x:100, y:70}));
  expect(f.inputs()).toHaveLength(1);
  expect(result.details.status).toBe("unknown");
  expect(result.details.action_attempts).toMatchObject([{outcome:"unknown", requested_delivery:"background"}]);
  expect(computerEffect(result)).toBe("unknown");
  expect(f.resources.grantsAuthority(view.observation)).toBe(false);
  expect(result.details.action_capability?.foreground).not.toBe("suggested");
});

test("an occluded partial type cannot dispatch either a retry or its dependent Enter", async () => {
  const f=await fixture("windows"); await f.read();
  f.setOutcome({content:[],structuredContent:{code:"background_occluded",status:"refused",delivered_prefix:2}});
  const result=await f.resources.input(f.window,cwd,typePlan({window:f.window.source,text:"abc",submit:true}));
  expect(f.inputs().map(([name])=>name)).toEqual(["type_text"]);
  expect(result.details.status).toBe("unknown");
});

test("a window that refuses background input gets the action with the focus taken, and says so", async () => {
  const f = await fixture();
  let view = await f.read();
  // Neither a UIA pattern nor posted input carries the click: the third try takes the foreground.
  f.setOutcome((_name, args) => args.delivery_mode === "background" ? { isError: true, content: [{ type: "text", text: "WPF drops posted clicks" }],
    structuredContent: { code: "background_unavailable", effect: "refused", escalation: { recommended: "foreground" } } } : { content: [], structuredContent: { effect: "confirmed" } });
  const clicked = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, target: view.hint! }));
  expect(clicked.details.status).toBe("delivered");
  expect(clicked.content.slice(0, 2)).toEqual([
    { type: "text", text: "No UI Automation pattern of the target carried this click, so this call sent it as input to the window." },
    { type: "text", text: "This window does not take this click in the background, so this call requested a foreground retry." }]);
  expect(f.inputs().map(([, args]) => [(args as { delivery_mode?: string }).delivery_mode, "uia_only" in (args as object)])).toEqual([
    ["background", true], ["background", false], ["foreground", false]]);
  // Keys too; the Enter after typed text follows the focus the text needed.
  view = await f.read();
  const before = f.inputs().length;
  const typed = await f.resources.input(f.window, cwd, typePlan({ window: f.window.source, text: "hi", submit: true }));
  expect(typed.details.status).toBe("delivered");
  expect(typed.details.action_attempts?.map(item => [item.step, item.attempt, item.operation, item.requested_delivery, item.outcome])).toEqual([
    [0, 0, "type_text", "background", "refused"], [0, 1, "type_text", "foreground", "delivered"], [1, 0, "press_key", "foreground", "delivered"],
  ]);
  expect(f.inputs().slice(before).map(([name, args]) => [name, (args as { delivery_mode?: string }).delivery_mode])).toEqual([
    ["type_text", "background"], ["type_text", "foreground"], ["press_key", "foreground"]]);
});

test("a refused submit does not erase the delivered text or claim that nothing was applied", async () => {
  const f = await fixture();
  f.setOutcome(name => name === "press_key" ? { isError: true, content: [], structuredContent: { effect: "refused", code: "background_uipi_blocked" } }
    : { content: [], structuredContent: { route: "posted", delivery: { mode: "background" }, effect: "unverifiable" } });
  await f.read();
  const result = await f.resources.input(f.window, cwd, typePlan({ window: f.window.source, text: "hi", submit: true }));
  expect(result.details.status).toBe("refused");
  expect(result.details.action_attempts).toMatchObject([
    { step: 0, attempt: 0, operation: "type_text", observed_route: "native_input", observed_delivery: "background", outcome: "delivered" },
    { step: 1, attempt: 0, operation: "press_key", observed_route: "unknown", observed_delivery: "unknown", outcome: "refused" },
  ]);
  expect(computerEffect(result)).toBe("unknown");
  expect(f.inputs().map(([name]) => name)).toEqual(["type_text", "press_key"]);
});

test("a refusal for an elevated window is the answer: taking the focus does not pass Windows' integrity barrier", async () => {
  const f = await fixture();
  await f.read();
  f.setOutcome(() => ({ isError: true, content: [{ type: "text", text: "higher-integrity target" }],
    structuredContent: { code: "background_uipi_blocked", effect: "refused" } }));
  const clicked = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70 }));
  expect(clicked.details.status).toBe("refused");
  expect(f.inputs().map(([, args]) => (args as { delivery_mode?: string }).delivery_mode)).toEqual(["background"]);
});

// LPT-948: a triple click selects a field's value; no UI Automation pattern carries a multi-click, so it is input to the window.
test("triple clicks and right or middle double clicks reach a native window as clicks", async () => {
  const f = await fixture();
  let view = await f.read();
  const triple = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, target: view.hint!, count: 3 }));
  expect(triple.details.status).toBe("delivered");
  view = await f.read();
  await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70, button: "right", count: 2 }));
  await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70, button: "middle", count: 2 }));
  expect(f.inputs()).toEqual([
    ["click", { target: { kind: "window", pid: 42, window_id: 91 }, delivery_mode: "background", element_token: expect.any(String), count: 3 }, undefined],
    ["click", expect.objectContaining({ delivery_mode: "background", x: expect.any(Number), y: expect.any(Number), button: "right", count: 2 }), undefined],
    ["click", expect.objectContaining({ delivery_mode: "background", button: "middle", count: 2 }), undefined]]);
  expect(f.inputs().some(([, args]) => "uia_only" in (args as object))).toBe(false);
});

test("points and keys go to the window in the background; foreground: true takes the focus for that action", async () => {
  const f = await fixture();
  (f.driver as Driver & { coordinateScroll: boolean }).coordinateScroll = true;
  f.setOutcome((name, args) => ({ content: [], structuredContent: { effect: "confirmed",
    ...(name === "click" ? { route: "posted", delivery: { mode: args.delivery_mode } } : {}) } }));
  await f.read();
  const clicked = await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70 }));
  expect(presentComputerResult(clicked)).toContain("got this input in the background");
  expect(presentComputerResult(clicked)).not.toContain("repeat the action with foreground: true");
  await f.resources.input(f.window, cwd, pressPlan({ window: f.window.source, key: "ctrl+s" }));
  await f.resources.input(f.window, cwd, typePlan({ window: f.window.source, text: "hi" }));
  await f.resources.input(f.window, cwd, scrollPlan({ window: f.window.source, delta_y: 2 }));
  await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, x: 100, y: 70, foreground: true }));
  await f.resources.input(f.window, cwd, pressPlan({ window: f.window.source, key: "ctrl+s", foreground: true }));
  expect(f.inputs().map(([name, args]) => [name, (args as { delivery_mode?: string }).delivery_mode, "uia_only" in (args as object)])).toEqual([
    ["click", "background", false], ["hotkey", "background", false], ["type_text", "background", false], ["scroll_at", "background", false],
    ["click", "foreground", false], ["hotkey", "foreground", false]]);
});

test("foreground: true on a ref click skips UI Automation and takes the focus", async () => {
  const f = await fixture();
  const view = await f.read();
  await f.resources.input(f.window, cwd, clickPlan({ window: f.window.source, target: view.hint!, foreground: true }));
  expect(f.inputs()).toEqual([["click", { target: { kind: "window", pid: 42, window_id: 91 }, delivery_mode: "foreground", element_token: expect.any(String) }, undefined]]);
});

test("a display overview accepts a size for that Read only", async () => {
  const f = await fixture(), display = address("computer:machine/local/display/primary");
  await f.resources.read(display, cwd, ['capture:{"maxLongEdge":320}']);
  expect(f.captures().at(-1)).toEqual(["get_desktop_state", { max_image_dimension: 320 }, undefined]);
  await f.resources.read(display, cwd);
  expect(f.captures().at(-1)).toEqual(["get_desktop_state", { max_image_dimension: 1280 }, undefined]);
  await expect(f.resources.read(display, cwd, ['capture:{"max_elements":5}'])).rejects.toThrow(/accepts only capture/);
});

