import { expect, test } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ComputerStats, registerComputerStats } from "../src/computer-stats.ts";

test("count nested computer tools, not the parent script, and measure the union of overlapping tool time",()=>{
  let t=0;const meter=new ComputerStats(()=>t);
  meter.start();meter.turn();meter.request();meter.begin("c","codemode");
  t=10;meter.begin("nested-1","computer_read");t=12;meter.begin("nested-2","computer_route");
  t=20;meter.end("nested-1",false);t=22;meter.end("nested-2",false);meter.end("c",false);
  t=24;meter.start();meter.turn();meter.request();
  t=30;meter.begin("c3","computer_flow");t=33;meter.end("c3",true);
  t=50;meter.settle(false);const output=meter.report();
  expect(output).toContain("50 ms from agent start, 2 turns, provider request events: 2");
  expect(output).toContain("3 computer tool starts (1 routed, 1 errors, 0 unfinished)");
  expect(output).toContain("15 ms overlapping");expect(output).toContain("first-to-last tool 23 ms");
  expect(output).not.toContain("nested-");
});

test("abort is not completion; no provider hook is not an inference count of zero",()=>{
  const r=new ComputerStats();r.start();r.begin("x","computer_read");r.settle(true);
  expect(r.report()).toContain("aborted");expect(r.report()).toContain("1 unfinished");expect(r.report()).toContain("not exposed");
  const prior=r.report();r.start();r.turn();r.settle(false);expect(r.report()).toBe(prior);
  r.reset();expect(r.report()).toContain("No settled computer run");
});

test("stats listens only to lifecycle metadata and never inspects or changes provider payloads or tool contents",async()=>{
  type Hook=(e:object)=>unknown;
  const callbacks=new Map<string,Hook>();let report="";
  const ctx={ui:{notify:(s:string)=>{report=s;}}};
  const pi={on:(name:string,cb:Hook)=>callbacks.set(name,cb),
    registerCommand:(name:string,c:{handler:(a:string,ctx:object)=>Promise<void>})=>{callbacks.set(name,()=>c.handler("",ctx));}};
  registerComputerStats(pi as unknown as ExtensionAPI);
  const forbidden=()=>{throw Error("private contents accessed");};
  callbacks.get("agent_start")!({});callbacks.get("turn_start")!({});
  expect(callbacks.get("before_provider_request")!({get payload(){return forbidden();}})).toBeUndefined();
  const e={toolCallId:"id",toolName:"computer_route",isError:false,get args(){return forbidden();},get result(){return forbidden();}};
  callbacks.get("tool_execution_start")!(e);callbacks.get("tool_execution_end")!(e);callbacks.get("agent_settled")!({aborted:false});
  await callbacks.get("computer-stats")!({});expect(report).toContain("1 routed");
  callbacks.get("session_shutdown")!({});await callbacks.get("computer-stats")!({});expect(report).toContain("No settled");
});
