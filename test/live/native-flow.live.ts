import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as address } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { McpDriver } from "../../src/driver.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { nativeIntent } from "../fixtures/route-intent.ts";

// No personal windows or real app data. Only fixture registration/launch is supplied by the harness.
// Lifetime checks, claims, UIA walks, semantic actions and verification go through the shipped Windows driver.
const pipelineTrial=process.env.LIVE_PIPELINE==="1";
const workflow=process.env.LIVE_WORKFLOW_NATIVE==="1";
const routed=!workflow && process.env.LIVE_ROUTE==="1";
const enabled = process.platform === "win32" && process.env.LIVE_MACHINE === "local" && (workflow || routed || process.env.LIVE_NATIVE_FLOW === "1");
const field = { role: "textbox", name: "Query" };
const result = { test_id: "Result" };
const steps = (term: string) => [
  { action: "fill", target: field, text: term },
  { action: "click", target: { role: "button", name: "Search" }, when: { target: field, value: term }, expect: { target: result, value: `Found ${term}` } },
  { action: "click", target: { role: "button", name: "Pick result" }, expect: { target: result, value: `Selected ${term}` } },
];

test.skipIf(!enabled)("local SAFE native flow: verified actions, interruption and no physical fallback", async () => {
  const bundled = await findBundledRuntime(), mode = () => "safe" as const;
  await mkdir(".tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".tmp/native-flow-"));
  const exe = join(cwd, "FlowWindow.exe");
  try {
    await promisify(execFile)(join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      ["/nologo", "/target:winexe", `/out:${exe}`, resolve("test/fixtures/FlowWindow.cs")], { windowsHide: true });
    const probe = process.env.LIVE_FLOW_PROFILE === "1";
    for (const scenario of workflow ? ["workflow"] : routed ? ["route"] : probe ? ["ok"] : ["ok", "dialog", "duplicate", "resize", "rename", "slow", "cancel", "password"]) {
      const title = `Flow test ${Date.now()}`, human = new HumanStop();
      const driver = new McpDriver({ command: bundled.command, bundled, runtime: "windows-desktop", escapeStop: true }, undefined, undefined, human, () => "Native flow test");
      if(workflow)driver.enableTakeover();
      const s = new ComputerSession(driver, mode);
      const r = new ComputerResources(async () => s, () => s.close(), undefined, undefined, mode, true);
      if(workflow)r.enableWorkflows();
      const off = human.onStop(() => { void r.revokeInput(); });
      const backend = driver.call.bind(driver);
      const trace: [string, number][] = [];
      const real: typeof driver.call = async (...args) => {
        const before = performance.now(); const raw = await backend(...args);
        trace.push([args[0], Math.round(performance.now() - before)]); return raw;
      };
      let child: ChildProcess | undefined, hwnd = 0, claimed = false, walks = 0, screenshots = 0;
      const events: string[] = [], sent: string[] = [], times: number[] = [];
      driver.call = async (name, args, signal) => {
        if (name === "list_apps") return { content: [], structuredContent: { apps: [{ name: title, launch_path: "fixture:FlowWindow" }] } };
        if (name === "launch_app") {
          expect(args).toEqual({ launch_path: "fixture:FlowWindow" }); expect(child).toBeUndefined();
          child = spawn(exe, [title, scenario], { stdio: [workflow?"pipe":"ignore", "pipe", "ignore"] });
          const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
          const [ready] = await once(lines, "line", { signal: AbortSignal.timeout(10000) });
          const [marker, pid, handle] = String(ready).split(" ");
          expect(marker).toBe("READY"); expect(Number(pid)).toBe(child.pid); hwnd = Number(handle); expect(hwnd).toBeGreaterThan(0);
          lines.on("line", line => { const [event, ms] = line.split(" "); events.push(event); times.push(Number(ms)); });
          return { content: [], structuredContent: { pid: child.pid } };
        }
        if (name === "list_windows") {
          if (!child) return { content: [], structuredContent: { windows: [] } };
          const raw = await real(name, { pid: child.pid }, signal);
          const windows = (raw.structuredContent?.windows as { pid: number }[]).filter(w => w.pid === child!.pid);
          return { content: [], structuredContent: { windows } };
        }
        expect(["claim_window", "release_window", "get_window_state", "semantic_action",...(routed?["get_window_control_state","manage_window"]:[])]).toContain(name);
        if(name==="manage_window"){expect(claimed&&!human.stopped).toBe(true);expect(args.operation).toBe("focus");}
        expect(args.window_id).toBe(hwnd);
        if (name !== "release_window") expect(args.pid).toBe(child?.pid);
        if (name === "semantic_action") {
          expect(claimed).toBe(true); expect(human.stopped).toBe(false);
          expect(["set_value", "invoke"]).toContain(args.operation); expect(args.element_token).toBeTruthy();
          sent.push(String(args.operation));
        }
        if (name === "get_window_state") { walks++; if (args.include_screenshot !== false) screenshots++; }
        const reply = await real(name, args, signal);
        if (name === "claim_window") claimed = reply.structuredContent?.status === "claimed";
        if (name === "semantic_action" && reply.isError) console.log("Native refusal:", reply.structuredContent?.code);
        return reply;
      };
      try {
        await s.beginDesktopActivity("Check a disposable local Windows form via UI Automation");
        const openedAt=performance.now();
        const opened = await r.perform(address("computer:machine/local"), cwd, JSON.stringify({ action: "open", app: title }));
        if(routed)console.log("ROUTE-OPEN",JSON.stringify({kind:"uia",elapsed_ms:+(performance.now()-openedAt).toFixed(1)}));
        expect(opened.details).toMatchObject({ status: "observed", mode: "safe", target: { pid: child!.pid, window_id: hwnd } });
        expect(claimed).toBe(true);
        const win = address(`computer:window/${opened.details.window_ref}`);
        if(workflow){
          const status={test_id:"Result"};let id="";
          const steps=[{action:"click",target:{role:"button",name:"Search"},when:{target:status,value:"Waiting"},expect:{target:status,value:"Ready"}},
            {action:"click",target:{role:"button",name:"Preview"},expect:{target:status,value:"Selected"}}];
          // Each independent six-trial block starts with a new verified
          // learning run. The learning step itself counts toward the 12-use limit.
          const kinds=pipelineTrial?["learn","reuse","ahead","ahead","reuse","ahead","reuse",
            "relearn","ahead","reuse","reuse","ahead","reuse","ahead","rename","relearn","duplicate"]:
            ["learn","reuse","move","rename","relearn","duplicate"];
          for(const kind of kinds){
            if(human.stopped)throw Error("human_stop: no more native test work");
            const pipeline=pipelineTrial && kind!=="reuse"?{pipeline:true}:{pipeline:false};
            events.length=sent.length=times.length=walks=screenshots=0;
            if(kind!=="learn"){
              child!.stdin!.write(kind+"\n");
              for(let i=0;i<150&&!events.includes("armed");i++)await sleep(10);
              expect(events).toEqual(["armed"]);await sleep(65);events.length=times.length=0;
            }
            const began=performance.now();
            const observation=kind.endsWith("learn")?r.shorten(`computer:observation/${(await r.read(win,cwd,["full"]))!.details.observation_id}`):undefined;
            const request=observation?{action:"run",observation,steps,workflow:{action:"learn",...pipeline}}:
              {action:"run",workflow:{action:"reuse",id,window:win.source,...pipeline}};
            if(kind==="rename" || kind==="duplicate"){
              await expect(r.flow(request,cwd)).rejects.toThrow();expect(sent).toEqual([]);expect(events).toEqual([]);
              await expect(r.flow(request,cwd)).rejects.toThrow();expect(sent).toEqual([]);
              console.log("WORKFLOW-WIN",JSON.stringify({kind,blocked:true,walks,sent}));continue;
            }
            const done=await r.flow(request,cwd);const ms=Math.round(performance.now()-began);
            console.log("WORKFLOW-WIN",JSON.stringify({kind,ms,walks,screenshots,sent,events,outcome:done.outcome,state:done.workflow?.state,reason:done.reason,
              ...(pipelineTrial?{samples:done.samples,uses:done.workflow?.uses,look:done.pipeline,after:times.at(-1)!-times.at(-2)!}:{})}));
            if(pipelineTrial && kind!=="reuse")expect(done.pipeline?.probes).toBeGreaterThanOrEqual(2);
            else expect(done.pipeline).toBeUndefined();
            expect(done.outcome).toBe("verified");expect(done.workflow?.id).toBeTruthy();expect(done.workflow!.id).not.toEqual(id);
            expect(events).toEqual(["submit","ready","pick"]);expect(sent).toEqual(["invoke","invoke"]);expect(screenshots).toBe(1);
            id=done.workflow!.id!;
            const check=(await r.read(win,cwd,["ui"]))!.details.ui!;
            expect(check.elements.find(e=>e.automation_id==="Result")?.name).toBe("Selected");
            await r.finishTurn(false);
          }
          continue;
        }
        if(routed){
          const st=await r.read(win,cwd,["state"]);
          if(!(st?.details.state?.state as {foreground_at_target?:boolean})?.foreground_at_target)
            expect((await r.manageWindow(win,cwd,{action:"focus"})).details.status).toBe("delivered");
          const inspection=await r.autoRoute({window:win.source,action:"inspect",label:"Search"},cwd);
          console.log("ROUTE-META",JSON.stringify(inspection));expect(inspection.capabilities?.matches).toBe(1);
          const first=await r.autoRoute({window:win.source,action:"draft",label:"Query",text:"测试  ab 13"},cwd);
          console.log("ROUTE-DRAFT",JSON.stringify(first));expect(first.outcome).toBe("verified");expect(first.route).toBe("uia");
          expect(sent).toEqual(["set_value"]);expect(events).toEqual(["input"]);
          for(let i=0;i<(process.env.LIVE_ROUTE_QUICK==="1"?1:6);i++){
            events.length=sent.length=walks=screenshots=0;
            const began=performance.now(),receipt=await r.autoRoute(nativeIntent(win.source,i),cwd);
            const ms=+(performance.now()-began).toFixed(1);
            console.log("ROUTE-WIN",JSON.stringify({i,ms,receipt,screenshots,walks,sent,events}));
            expect(receipt.outcome).toBe("verified");expect(receipt.route).toBe("uia");expect(screenshots).toBe(0);
            expect(sent).toEqual(["invoke"]);expect(events).toEqual(["submit","ready"]);
          }
          continue;
        }
        for (let i = 0; i < (scenario === "ok" ? (probe ? 2 : 7) : 1); i++) {
          const term = `demo ${i}`;
          const initial = (await r.read(win, cwd, ["ui"]))!;
          expect(initial.details.ui?.elements.some(e => e.name === "Search")).toBe(true);
          const observation = r.shorten(`computer:observation/${initial.details.observation_id}`);
          events.length = times.length = sent.length = walks = screenshots = trace.length = 0;
          const start = { action: "start", observation, steps: steps(term), timeout_ms: scenario === "slow" ? 1500 : 5000 };
          if (scenario === "password") {
            await expect(r.flow(start, cwd)).rejects.toThrow(/sensitive|writable Edit/);
            expect(sent).toHaveLength(0); console.log("password: refused before input"); break;
          }
          const began = performance.now();
          const job = await r.flow(start, cwd);
          const startMs = +(performance.now() - began).toFixed(1);
          expect(job.outcome).toBe("running");
          if (scenario === "cancel") {
            for (let j = 0; j < 150 && !events.includes("submit"); j++) await sleep(20);
            expect(events).toContain("submit"); await sleep(35);
          }
          const done = await r.flow({ action: scenario === "cancel" ? "cancel" : "wait", id: job.id }, cwd);
          const elapsed = Math.round(performance.now() - began);
          if (scenario === "cancel") await sleep(450);
          console.log(JSON.stringify({ scenario, i, startMs, elapsed, outcome: done.outcome, reason: done.reason,
            verified: done.verified_steps, walks, screenshots, sent, events, reaction: events.includes("pick") ? times[3] - times[2] : undefined }));
          if (probe) console.log(JSON.stringify(trace));
          expect(screenshots).toBe(0);
          expect(done.backend).toBe("native");
          if (scenario === "ok") {
            expect(done.outcome).toBe("verified"); expect(done.verified_steps).toBe(3);
            expect(done.action_attempts.every(a => a.observed_route === "native_uia")).toBe(true);
            expect(sent).toEqual(["set_value", "invoke", "invoke"]);
            expect(events).toEqual(["input", "submit", "ready", "pick"]);
            const after = await r.read(win, cwd, ["ui"]);
            expect(after!.details.ui?.elements.find(e => e.automation_id === "Result")?.name).toBe(`Selected ${term}`);
          } else {
            expect(done.outcome).toBe(scenario === "cancel" ? "cancelled" : scenario === "slow" ? "timed_out" : "stopped");
            expect(sent).toEqual(["set_value", "invoke"]); expect(events).not.toContain("pick");
            if (scenario === "cancel") expect((await r.read(win, cwd, ["ui"]))!.details.status).toBe("observed");
          }
        }
      } finally {
        try { await r.closeAll(); off(); }
        finally {
          const proc = child as ChildProcess | undefined;
          if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
            const exited = once(proc, "exit", { signal: AbortSignal.timeout(5000) }); proc.kill(); await exited;
          }
        }
      }
      expect(human.stopped).toBe(false);
    }
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5 }); }
});
