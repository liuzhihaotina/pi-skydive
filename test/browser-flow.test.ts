import { describe, expect, test, vi } from "vitest";
import { HumanStop } from "../src/human-stop.ts";
import { DesktopTakeover } from "../src/desktop-takeover.ts";
import { WindowFlows, flowRequest, type FlowReply, type FlowTick, type FlowWorker } from "../src/window-flow.ts";
import { ComputerResources, requireComputerAddress as at } from "../src/computer-resources.ts";
import { ComputerSession, type Driver } from "../src/session.ts";
import { registerComputerTools } from "../src/computer-tools.ts";
import type { WebBrowser } from "../src/web-browser.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const field = { role: "searchbox", name: "Search" };
const fill = { action: "fill", target: field, text: "demo" };
const expectResult = { target: { test_id: "results" }, contains: "found" };
const enter = { action: "enter", target: field, when: { target: field, value: "demo" }, expect: expectResult };
const search = { action: "run", observation: "computer:observation/o", steps: [fill, enter] };
const cwd = "/test";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function plan(extra = {}) {
  const req = flowRequest({ ...search, ...extra });
  if (!("plan" in req)) throw Error("Expected a plan");
  return req.plan;
}
const successful: FlowWorker = async tick => ({ state: tick.phase === "send" ? "sent" : "matched" });

describe("bounded local browser flows", () => {
  test("normalize before sending: stable locators, value readback and targeted Enter", () => {
    const p = plan();
    expect(p.steps[0].expect).toEqual({ target: { ...field, exact: true }, value: "demo" });
    expect(p.steps[1].action).toEqual({ action: "press", key: "Enter", target: { ...field, exact: true } });
    expect(p.steps[1].before).toHaveLength(3);
    expect(p.steps[1].before[2]).toMatchObject({ value: "demo" });
    const implicit = plan({ steps: [fill, { action: "enter", target: { name: "Search", role: "searchbox" }, expect: expectResult }] });
    expect(implicit.steps[1].before[2]).toEqual(implicit.steps[0].expect);
  });
  test.each([
    { steps: [] }, { steps: Array(7).fill(fill) }, { timeout_ms: 30_001 }, { interval_ms: 10 }, { stable: 0 },
    { steps: [fill, { ...enter, target: { ref: "e12" } }] }, { steps: [{ ...fill, target: { css: "*" } }] },
    { steps: [{ ...fill, target: {} }] }, { steps: [{ ...fill, target: { name: "Search" } }] },
    { steps: [{ action: "click", target: field }] }, { steps: [{ action: "evaluate", text: "0" }] },
    { steps: [fill, { ...enter, target: { label: "Other" } }] }, { steps: [{ ...fill, target: { role: "textbox" } }] },
    { steps: [{ ...enter, key: "F5" }] }, { steps: [{ ...enter, expect: { ...expectResult, is: "visible" } }] },
    { steps: [{ action: "wait", target: field, expect: expectResult }] }, { action: "start", id: "x" },
    { action: "cancel", id: "x" }, { action: "wait" }, { action: "other" },
  ])("malformed or unsafe request %#: rejected up front", raw => {
    expect(() => flowRequest({ ...search, ...raw })).toThrow();
  });

  test("an asynchronous wait does not monopolize unrelated windows, and status is a copy", async () => {
    const jobs = new WindowFlows();
    const pending = deferred<FlowReply>();
    const a = jobs.start("w1", "rev", plan(), () => pending.promise);
    const running = await jobs.control(a, "status");
    expect(running.outcome).toBe("running");
    running.outcome = "verified";
    expect(() => jobs.start("w1", "rev", plan(), successful)).toThrow(/already/);
    const b = jobs.start("w2", "rev", plan(), successful);
    expect(await jobs.control(b, "wait")).toMatchObject({ outcome: "verified", verified_steps: 2 });
    expect(jobs.pending()).toHaveLength(1);
    expect((await jobs.control(a, "cancel")).outcome).toBe("cancelled");
    pending.resolve({ state: "matched" });
    expect((await jobs.control(a, "status")).action_attempts).toHaveLength(0);
    await jobs.cancelAll(true);
    await expect(jobs.control(a, "status")).rejects.toThrow("expired");
  });

  test("wait requires consecutive matches, not just a satisfied last sample at timeout", async () => {
    const jobs = new WindowFlows();
    const states = ["matched", "pending", "matched", "matched"] as const;
    let i = 0;
    const id = jobs.start("w", "rev", plan({ steps: [{ action: "wait", expect: expectResult }], stable: 2 }), async tick => {
      expect(tick.phase).toBe("verify"); return { state: states[i++] };
    });
    expect(await jobs.control(id, "wait")).toMatchObject({ outcome: "verified", samples: 4, action_attempts: [] });
    const late = jobs.start("w", "rev", plan({ timeout_ms: 100, interval_ms: 200, stable: 2 }), successful);
    expect(await jobs.control(late, "wait")).toMatchObject({ outcome: "timed_out", verified_steps: 0, action_attempts: [] });
  });

  test("a step sent once is never repeated when its effect is delayed or uncertain", async () => {
    const jobs = new WindowFlows();
    let sends = 0, probes = 0;
    const id = jobs.start("w", "rev", plan(), async tick => {
      if (tick.phase === "send") { sends++; return { state: "sent" }; }
      if (tick.phase === "verify") return ++probes < 3 ? { state: "pending" } : { state: "stop", reason: "dialog" };
      return { state: "matched" };
    });
    const receipt = await jobs.control(id, "wait");
    expect(receipt).toMatchObject({ outcome: "stopped", reason: "dialog", verified_steps: 0, action_attempts: [{ step: 0, outcome: "delivered" }] });
    expect(sends).toBe(1);
    expect(JSON.stringify(receipt)).not.toContain("demo");
  });

  test("cancelling an in-flight send is unknown, not a clean refusal", async () => {
    const jobs = new WindowFlows(), dispatched = deferred<void>();
    const id = jobs.start("w", "rev", plan(), async tick => {
      if (tick.phase === "send") { dispatched.resolve(); return new Promise<FlowReply>(() => {}); }
      return { state: "matched" };
    });
    await dispatched.promise;
    expect(await jobs.control(id, "cancel")).toMatchObject({ outcome: "unknown", action_attempts: [{ outcome: "unknown" }] });
    expect(jobs.busy("w")).toBe(false);
  });
});

async function fixture(fast = true, revision: string | undefined = "rev") {
  let stopped = false;
  const driver: Driver = {
    get inputStopped() { return stopped; },
    identity: vi.fn(async () => "life"), close: vi.fn(async () => {}),
    call: vi.fn(async name => {
      if (name !== "list_windows") throw Error("No native input or capture expected");
      return { content: [], structuredContent: { windows: [{ pid: 41, window_id: 77, title: "Demo - Google Chrome" }] } };
    }),
  };
  const page = vi.fn(async () => ({ title: "Demo", url: "https://example.org/", active: "t1", tabs: [], snapshot: "- searchbox [ref=e1]", events: [], flowRevision: revision }));
  const request = vi.fn(async (name: string, tick: FlowTick, signal: AbortSignal) => {
    if (name !== "flow") throw Error("No screenshots or other work expected");
    return successful(tick, signal);
  });
  const browser = { page, request, close: vi.fn(async () => {}) } as unknown as WebBrowser;
  const mode = () => "safe" as const;
  const s = new ComputerSession(driver, mode, undefined, undefined, async () => ({ browser,
    opened: { pid: 41, title: "Demo", url: "https://example.org/", version: "100" } }));
  const r = new ComputerResources(async () => s, async () => s.close(), undefined, undefined, mode, fast);
  const opened = await r.perform(at("computer:machine/local"), cwd, JSON.stringify({ action: "open_browser", browser: "chrome" }));
  const win = at("computer:window/" + opened.details.window_ref);
  const read = async () => r.shorten(`computer:observation/${(await r.read(win, cwd, ["dom"]))!.details.observation_id}`);
  const observation = await read();
  return { r, win, read, observation, request, driver, page, stop: () => { stopped = true; } };
}

test.each([0,1])("a desktop takeover after %i browser input(s) stops the next dispatch", async count=>{
  const f=await fixture(),human=new HumanStop();let tick=13;
  const guard=new DesktopTakeover(human,async()=>tick);guard.arm(tick);
  Object.assign(f.driver,{takeover:guard});human.onStop(()=>{void f.r.revokeInput();});
  f.request.mockImplementation(async(_op,step,signal)=>{
    if((step.phase==="ready" && count===0) || (step.phase==="verify" && count===1))tick++;
    return successful(step,signal);
  });
  const res=await f.r.flow({...search,observation:f.observation},cwd);
  expect(human.takeover).toBe(true);expect(res.outcome).not.toBe("verified");
  expect(f.request.mock.calls.filter(([,t])=>t.phase==="send")).toHaveLength(count);
  expect(f.r.grantsAuthority(f.r.address(f.observation))).toBe(false);
  human.resume();await expect(f.r.browserAction(f.win,cwd,{action:"reload"})).rejects.toThrow(/retired/);
  await f.r.closeAll();
});

test("a current observation runs one authorized plan with one receipt and no extra snapshot", async () => {
  const f = await fixture();
  const done = await f.r.flow({ ...search, observation: f.observation }, cwd);
  expect(done).toMatchObject({ outcome: "verified", verified_steps: 2, action_attempts: [
    { step: 0, operation: "fill", outcome: "delivered" }, { step: 1, operation: "press", outcome: "delivered" }] });
  expect(f.request.mock.calls.map(([, tick]) => tick.phase)).toEqual(["ready", "send", "verify", "ready", "send", "verify"]);
  expect(f.page).toHaveBeenCalledTimes(1);
  await expect(f.r.flow({ ...search, observation: f.observation }, cwd)).rejects.toThrow(/expired|no longer current/);
  await f.r.closeAll();
});

test("fast mode gates the tool and old or unbound observations cannot authorize a plan", async () => {
  for (const fast of [true, false]) {
    const f = await fixture(fast, "");
    const tools: string[] = [];
    registerComputerTools({ registerTool: (tool: { name: string }) => tools.push(tool.name) } as unknown as ExtensionAPI, f.r);
    expect(tools.includes("computer_flow")).toBe(fast);
    await expect(f.r.flow({ ...search, observation: f.observation }, cwd)).rejects.toThrow(/disposable|fast trial/);
    expect(f.request).not.toHaveBeenCalled();
    await f.r.closeAll();
  }
  const f = await fixture(); await f.read();
  await expect(f.r.flow({ ...search, observation: f.observation }, cwd)).rejects.toThrow(/expired|no longer current/);
  expect(f.request).not.toHaveBeenCalled();
});

test("a stop racing with start cannot leave a late job on the desktop", async () => {
  const f = await fixture();
  const starting = f.r.flow({ ...search, action: "start", observation: f.observation }, cwd);
  await f.r.cancelFlows();
  await expect(starting).rejects.toThrow("Cancelled before starting");
  expect(f.request).not.toHaveBeenCalled();
  await f.r.closeAll();
});

test("a stop or a window identity change between ready and send prevents dispatch", async () => {
  for (const stop of [true, false]) {
    const f = await fixture();
    f.request.mockImplementationOnce(async () => {
      if (stop) f.stop(); else vi.mocked(f.driver.identity).mockResolvedValue("different-life");
      return { state: "matched" };
    });
    const result = await f.r.flow({ ...search, observation: f.observation }, cwd);
    expect(result.outcome).toBe("stopped");
    expect(f.request.mock.calls.map(([, tick]) => tick.phase)).toEqual(["ready"]);
    await f.r.closeAll();
  }
});

test("cancelling during identity admission drains the identity check, not the window", async () => {
  const f = await fixture(), check = deferred<string>(), entered = deferred<AbortSignal | undefined>();
  vi.mocked(f.driver.identity).mockImplementationOnce(async (_w, _create, signal) => { entered.resolve(signal); return check.promise; });
  const started = await f.r.flow({ ...search, action: "start", observation: f.observation }, cwd);
  expect(await entered.promise).toBeUndefined();
  await expect(f.read()).rejects.toThrow(/running a window flow/);
  await f.r.endDesktopActivity("local");
  expect((await f.r.flow({ action: "status", id: started.id }, cwd)).outcome).toBe("cancelled");
  check.resolve("life");
  expect(await f.read()).toContain("computer:");
  expect(f.request).not.toHaveBeenCalled();
  await f.r.closeAll();
});
