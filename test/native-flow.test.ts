import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import sharp from "sharp";
import { ComputerSession, type Driver, type DriverResult } from "../src/session.ts";
import { ComputerResources, requireComputerAddress as address } from "../src/computer-resources.ts";
import { readComputer } from "../src/provider.ts";
import { WindowIdentity } from "../src/window-identity.ts";
import { HumanStop } from "../src/human-stop.ts";
import { DesktopTakeover } from "../src/desktop-takeover.ts";

const cwd = "/native-flow-test", target = { pid: 450, window_id: 991 };
const field = { role: "textbox", name: "Query" }, button = { role: "button", name: "Search" };
const fill = { action: "fill", target: field, text: "demo" };
const click = { action: "click", target: button, when: { target: field, value: "demo" }, expect: { target: { test_id: "Output" }, value: "Done" } };
const desktop = { desktop_id: "11111111-1111-1111-1111-111111111111", on_current_desktop: true, sampled_at_unix_ms: 123,
  desktop_id_error: null, on_current_desktop_error: null };
const ok = (structuredContent: Record<string, unknown>): DriverResult => ({ content: [], structuredContent });

async function fixture() {
  let launched = false, released = false, serial = 0;
  const png = await sharp({create: {width:400,height:300,channels:3,background:"white"}}).png().toBuffer();
  const input: { operation: unknown; token: unknown; capture: number }[] = [];
  const config = { guard: true, life: "initial", stopped: false, title: "Fixture", value: "", output: "Idle", duplicate: false,
    password: false, hidden: false, truncated: false, readOnly: false, enabled: true, onDesktop: true, moved: false,
    uncertain: false, refused: false, apply: true, guardCount: 0, modalAt: 0, failInvoke: false, mode: "safe" as "safe" | "yolo" };
  const driver: Driver = {
    platform: "windows", windowClaims: true, semanticActions: true,
    identity: vi.fn(async () => config.life), close: vi.fn(async () => {}),
    get inputStopped() { return config.stopped; },
    flowWindowReady: vi.fn(async () => config.guard && ++config.guardCount !== config.modalAt),
    call: vi.fn<Driver["call"]>(async (name, args) => {
      if (name === "list_apps") return ok({ apps: [{ name: "Fixture", launch_path: "fixture" }] });
      if (name === "list_windows") return ok({ windows: launched ? [target] : [] });
      if (name === "launch_app") { launched = true; return ok({ pid: target.pid }); }
      if (name === "claim_window") return ok({ status: "claimed" });
      if (name === "release_window") { released = true; return ok({ status: "released" }); }
      if (name === "get_window_state") {
        const snapshot_id = `s${++serial}`;
        const elements = [
          { role: "Window", label: config.title },
          { role: "Edit", label: "Query", automation_id: "QueryField", password: config.password, value: config.value || null, read_only: config.readOnly, actions: ["set_value"] },
          { role: "Button", label: "Search", automation_id: "Search", enabled: config.enabled, actions: config.failInvoke ? [] : ["invoke"] },
          { role: "Text", label: config.output, automation_id: "Output" },
          ...(config.duplicate ? [{ role: "Button", label: "Search", actions: ["invoke"] }] : []),
        ].map((row, i) => ({ element_token: `${snapshot_id}:${i}`, element_index: i, depth: i ? 1 : 0,
          enabled: true, offscreen: config.hidden, frame: { x: 70 + (i === 1 && config.moved ? 5 : 0), y: 42 * i, w: 80, h: 20 }, ...row }));
        const sample = ok({ ...target, snapshot_id, elements, window_title: config.title, window_bounds: {x:10,y:20,width:400,height:300},
          virtual_desktop: { ...desktop, on_current_desktop: config.onDesktop }, elements_complete: !config.truncated, truncated: config.truncated,
          screenshot_width: 400, screenshot_height: 300, capture_id: "c" + serial });
        if (args.include_screenshot !== false) sample.content.push({ type:"image", data:png.toString("base64"), mimeType:"image/png" });
        return sample;
      }
      if (name !== "semantic_action") throw Error("No fallback or other input: " + name);
      input.push({ operation: args.operation, token: args.element_token, capture: serial });
      if (config.refused) return { ...ok({ status: "refused", effect: "refused", code: "semantic_pattern_unsupported" }), isError: true };
      if (config.uncertain) return { ...ok({ status: "unknown", attempted: true, code: "semantic_provider_failed" }), isError: true };
      if (config.apply) {
        if (args.operation === "set_value") config.value = String(args.value);
        if (args.operation === "invoke") config.output = "Done";
      }
      return ok({ operation: args.operation, pattern: args.operation === "set_value" ? "value" : "invoke",
        route:"accessibility", effect:"unverifiable", delivery:{mode:"background"}, fallback:false });
    }),
  };
  const mode = () => config.mode;
  const session = new ComputerSession(driver, mode);
  const resources = new ComputerResources(async () => session, () => session.close(), undefined, undefined, mode, true);
  const open = await resources.perform(address("computer:machine/local"), cwd, JSON.stringify({ action:"open", app:"Fixture" }));
  const win = address("computer:window/" + open.details.window_ref);
  const read = async () => {
    const res = await readComputer(resources, win.source, cwd, {views:["ui"]}, false);
    return { observation: resources.shorten("computer:observation/" + res.details.computer!.observation_id), text: res.content[0] };
  };
  const initial = await read();
  vi.mocked(driver.call).mockClear();
  const run = (extra = {}) => resources.flow({ action:"run", observation:initial.observation, steps:[fill, click], ...extra }, cwd);
  return { driver, config, resources, input, win, read, initial, run, released: () => released };
}

test("new human activity between two UIA actions stops invocation and invalidates the old capture",async()=>{
  const f=await fixture(),human=new HumanStop();let n=0;
  const guard=new DesktopTakeover(human,async()=>++n<=2?42:43);guard.arm(42);
  Object.assign(f.driver,{takeover:guard});human.onStop(()=>{void f.resources.revokeInput();});
  const result=await f.run();
  expect(result.outcome).not.toBe("verified");expect(human.takeover).toBe(true);
  expect(f.input.map(s=>s.operation)).toEqual(["set_value"]);expect(f.config.output).toBe("Idle");
  expect(f.resources.grantsAuthority(f.resources.address(f.initial.observation))).toBe(false);
});

test("native flow spends the initial observation, uses fresh UIA tokens and checks the actual value", async () => {
  const f = await fixture();
  expect(f.initial.text).toMatchObject({ text: expect.stringContaining('test_id="Output"') });
  const r = await f.run();
  expect(r).toMatchObject({ backend: "native", outcome:"verified", verified_steps:2, action_attempts: [
    { step:0, requested_route:"native_uia", observed_route:"native_uia", outcome:"delivered" },
    { step:1, requested_route:"native_uia", observed_route:"native_uia", outcome:"delivered" }] });
  expect(f.input).toEqual([{operation:"set_value",token:"s3:1",capture:3},{operation:"invoke",token:"s5:2",capture:5}]);
  const calls = vi.mocked(f.driver.call).mock.calls;
  expect(calls.map(([name]) => name)).toEqual(["get_window_state", "semantic_action", "get_window_state", "get_window_state", "semantic_action", "get_window_state"]);
  for (const [name, args] of calls) {
    if (name === "get_window_state") expect(args.include_screenshot).toBe(false);
    else { expect(args).not.toHaveProperty("delivery_mode"); expect(args).not.toHaveProperty("x"); }
  }
  expect(JSON.stringify(r)).not.toContain("demo");
  await expect(f.run()).rejects.toThrow(/expired|current/);
  expect(f.config.output).toBe("Done");
  await f.resources.closeAll(); expect(f.released()).toBe(true);
});

test.each(["password", "incomplete", "other desktop", "duplicate", "read only", "missing pattern", "unsupported enter", "stale", "claim lost", "old driver", "no guard"])("reject %s before sending any of the plan", async reason => {
  const f = await fixture(); const c = f.config;
  if (reason === "password") c.password = true;
  if (reason === "incomplete") c.truncated = true;
  if (reason === "other desktop") c.onDesktop = false;
  if (reason === "duplicate") c.duplicate = true;
  if (reason === "read only") c.readOnly = true;
  if (reason === "missing pattern") c.failInvoke = true;
  if (reason === "claim lost") await f.resources.claim(f.win, cwd, false);
  if (reason === "old driver") f.driver.semanticActions = false;
  if (reason === "no guard") f.driver.flowWindowReady = undefined;
  const { observation } = await f.read();
  const steps = [fill, reason === "unsupported enter" ? { ...click, action: "enter" } : click];
  await expect(f.run({ observation: reason === "stale" ? f.initial.observation : observation, steps })).rejects.toThrow();
  expect(f.input).toHaveLength(0);
});

test.each(["modal", "last-moment modal", "reused", "renamed", "moved", "precondition", "stopped", "already applied"])("a fresh sample guards %s even when the Read said ready", async reason => {
  const f = await fixture(); const c = f.config;
  if (reason === "modal") c.guard = false;
  if (reason === "last-moment modal") c.modalAt = 2;
  if (reason === "reused") c.life = "replacement";
  if (reason === "renamed") c.title = "New file";
  if (reason === "moved") c.moved = true;
  if (reason === "precondition") c.output = "Changed";
  if (reason === "stopped") c.stopped = true;
  if (reason === "already applied") c.value = "demo";
  const run = f.run({steps:[{ ...fill, when:{target:{test_id:"Output"},value:"Idle"} }]});
  if (reason === "stopped") await expect(run).rejects.toThrow();
  else expect((await run).outcome).toBe("stopped");
  expect(f.input).toHaveLength(0);
});

test.each(["refused", "unknown", "unverified"])("a %s native call never causes a fallback or replay", async result => {
  const f = await fixture(); f.config.uncertain = result === "unknown"; f.config.refused = result === "refused"; f.config.apply = false;
  const done = await f.run({timeout_ms:300});
  expect(done.outcome).toBe(result === "refused" ? "stopped" : result === "unknown" ? "unknown" : "timed_out");
  expect(done.verified_steps).toBe(0); expect(f.input).toHaveLength(1);
  expect(vi.mocked(f.driver.call).mock.calls.every(([n]) => ["get_window_state","semantic_action"].includes(n))).toBe(true);
});

test("a native watch does not send input and cancels cleanly while waiting", async () => {
  const f = await fixture();
  const r = await f.run({action:"start", steps:[{action:"wait", expect:click.expect}]});
  expect(r.outcome).toBe("running");
  await expect(f.read()).rejects.toThrow(/running/);
  const cancelled = await f.resources.flow({action:"cancel",id:r.id}, cwd);
  expect(cancelled.outcome).toBe("cancelled"); expect(f.input).toHaveLength(0);
  expect((await f.read()).observation).toContain("computer:");
});

test("the identity peer must explicitly confirm readiness; a guard failure never reissues a marker", async () => {
  const input = new PassThrough(), output = new PassThrough(), requests: Record<string, unknown>[] = [];
  let ready: boolean | undefined;
  input.on("data", data => { requests.push(JSON.parse(data.toString())); output.write(JSON.stringify({identity:"marker",flow_ready:ready})+"\n"); });
  const peer = new WindowIdentity(async () => ({ input, output, onExit: done => { input.on("finish", () => done()); }, kill() {}, diagnostics: () => "" }));
  try {
    expect(await peer.identify(target,false,undefined,true)).toBeUndefined();
    ready = false; expect(await peer.identify(target,false,undefined,true)).toBeUndefined();
    ready = true; expect(await peer.identify(target,false,undefined,true)).toBe("marker");
    ready = undefined; expect(await peer.identify(target,false)).toBe("marker");
    expect(requests.every(r=>r.create===false)).toBe(true);
    expect(requests.at(-1)).toEqual({...target,create:false});
  } finally { await peer.close(); }
});
