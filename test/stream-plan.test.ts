import {expect,test,vi} from "vitest";
import type {AssistantMessage,AssistantMessageEvent,ToolCall} from "@earendil-works/pi-ai";
import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import {PlanningStream,registerPlanningStream,streamPlan,type Projection,type StreamPort} from "../src/stream-plan.ts";
import {ComputerStats} from "../src/computer-stats.ts";

const id="dd5e6d08-223e-4120-a50d-b18749702c9e",cwd="/demo",frame="frame:abc";
const within={x:40,y:40,width:270,height:180};
const args={window:"computer:local/w1aa",space:frame,x:181,y:117,preflight:{id,label:"Search",within}};
const scan={observation:frame,language:"en-US",regions:[{...within,count:2,stride_y:210}],preflight:{id}};
const click="computer_click",read="computer_scan";
const wrap=(name=click,value:unknown=args)=>({code:`return await tools.${name}(${JSON.stringify(value)});`});
const good={ocr_ms:12,ocr_calls:2};
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
function fixture(name=click,input:unknown=args,mode:"serial"|"overlap"="overlap"){
  const state={now:0,sensor:id,failed:false};const seen:string[]=[],lost=new AbortController(),abort=new AbortController();
  const project=vi.fn<StreamPort["project"]>(async()=>{if(state.failed)throw Error("OCR unavailable");state.now+=14;return good;});
  const abandon=vi.fn();
  const stream=new PlanningStream({watching:()=>state.sensor,loss:()=>lost.signal,project,abandon,count:k=>seen.push(k)},mode,()=>state.now);
  const call={type:"toolCall" as const,name,id:"root1",arguments:input as ToolCall["arguments"]};
  const partial={content:[call]} as unknown as AssistantMessage;
  const fire=(e:AssistantMessageEvent,dir=cwd)=>stream.update(e,dir,abort.signal);
  const start=()=>fire({type:"toolcall_start",contentIndex:0,partial});
  const delta=(delta=JSON.stringify(input),index=0,dir=cwd)=>fire({type:"toolcall_delta",contentIndex:index,delta,partial},dir);
  const end=(final=call)=>fire({type:"toolcall_end",contentIndex:0,partial,toolCall:final});
  const seal=()=>{end();stream.seal([call],"toolUse");};
  const permit=()=>stream.authorize(call.id,name,input,undefined,cwd);
  const claim=()=>stream.claim(call.id,name,input,cwd);
  stream.begin();
  return {state,seen,stream,project,abandon,lost,abort,start,delta,end,seal,claim,call,permit};
}

test("normalize only an explicit region scan or a fixed proposed point on an allowed printed label",()=>{
  expect(streamPlan(click,args)).toMatchObject({kind:"click",origin:"abc",id,x:181,label:"Search"});
  expect(streamPlan(read,scan)).toMatchObject({kind:"scan",id,regions:[within,{...within,y:250}]});
});
test.each([{space:"page"},{target:"e2"},{x:310},{x:1},{y:221},{x:170.5},{count:2},{button:"left"},{modifiers:["ctrl"]},{foreground:true},
  {window:"not-a-window"},{preflight:{id,label:"Approve",within}},{preflight:{id,label:"OK",within}},{preflight:{id,label:"发送",within}},
  {preflight:{id,label:"Search",within:{...within,width:1900,height:1800}}},{preflight:{id,label:"Search"}},{preflight:{id:"bad",within,label:"Help"}},
  {preflight:{id,label:"Search",within,then:{key:"enter"}}}])("no action expansion: %j",patch=>{
  expect(()=>streamPlan(click,{...args,...patch})).toThrow();
});
test.each([{observation:"https://example.invalid"},{preview:{}},{regions:[]},{timeout_ms:15000},{language:"any"},
  {regions:[within,within]},{regions:[{...within,count:100}]},{regions:[{...within,x:-1}]},{preflight:{id,ready:true}},{extra:"data"}])(
  "staged scan validates the entire bounded plan: %j",patch=>expect(()=>streamPlan(read,{...scan,...patch})).toThrow());

test.each([click,read,"codemode"])("one character per event: only the closing outer brace can start work for %s",async name=>{
  const input=name==="codemode"?wrap():name===read?scan:args;
  const f=fixture(name,input),json=JSON.stringify(input);f.start();
  for(const char of json.slice(0,-1))f.delta(char);
  await tick();expect(f.project).not.toHaveBeenCalled();
  f.delta("}");f.delta(" \n");await tick();expect(f.project).toHaveBeenCalledOnce();expect(f.seen).toEqual(["prepared"]);
  await expect(f.claim()).rejects.toThrow();
  f.state.now=100;f.end();f.end();f.stream.seal([f.call],"toolUse");
  await expect(f.claim()).rejects.toThrow();expect(f.permit()).toBeUndefined();
  let result;
  if(name==="codemode"){
    await expect(f.claim()).rejects.toThrow();
    expect(f.stream.authorize("root1/1",click,args,"root1",cwd)).toBeUndefined();
    result=await f.stream.claim("root1/1",click,args,cwd);
  }else result=await f.claim();
  expect(result.timing).toEqual({mode:"overlap",work_ms:14,overlap_ms:14,lead_ms:100,...good});
  expect(f.seen).toEqual(["prepared","claimed"]);expect(f.project).toHaveBeenCalledOnce();
  f.stream.end("root1");expect(result.stop.aborted).toBe(true);expect(f.permit()?.block).toBe(true);
});

test("control arm has identical gates, runs no OCR until execute, and consumes the grant once",async()=>{
  const f=fixture(click,args,"serial");f.start();f.delta();f.state.now=500;f.seal();f.permit();await tick();
  expect(f.project).not.toHaveBeenCalled();const first=f.claim();await expect(f.claim()).rejects.toThrow();
  expect((await first).timing).toMatchObject({mode:"serial",work_ms:14,lead_ms:0,overlap_ms:0});
  expect(f.project).toHaveBeenCalledOnce();f.stream.discard();
});

test("only overlap before assistant message end counts, not additional permission delay",async()=>{
  const f=fixture();let finish!:(p:Projection)=>void;f.project.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  f.start();f.delta();await tick();f.state.now=30;f.seal();f.state.now=150;f.permit();const result=f.claim();
  f.state.now=200;finish(good);expect((await result).timing).toMatchObject({lead_ms:150,work_ms:200,overlap_ms:30});
  f.stream.reset();
});

test.each(["missing-start","partial","gap","change-owner","abort","empty","duplicate-key","escaped-key","unterminated","out-of-order","bad-id","oversize","too-many","delta-json-array"])(
  "no speculative work from incomplete or ambiguous stream: %s",async kind=>{
    const f=fixture();if(kind==="abort")f.abort.abort();if(kind==="empty")f.state.sensor="";
    if(kind==="bad-id")f.call.id="";
    if(kind!=="missing-start")f.start();const s=JSON.stringify(args);
    if(kind==="partial")f.delta(s.slice(0,-1));
    else if(kind==="gap")f.delta(s.slice(0,15)+s.slice(33));
    else if(kind==="change-owner")f.delta(s,0,"/other");
    else if(kind==="duplicate-key")f.delta(s.replace('"x":181','"x":185,"x":181'));
    else if(kind==="escaped-key")f.delta(s.replace('"x"','"\\u0078"'));
    else if(kind==="unterminated")f.delta(s.slice(0,-3));
    else if(kind==="out-of-order")f.delta(s,2);
    else if(kind==="oversize")f.delta(" ".repeat(8193)+s);
    else if(kind==="too-many"){for(let i=0;i<513;i++)f.delta(" ");f.delta();}
    else if(kind==="delta-json-array")f.delta("["+s+"]");else f.delta();
    await tick();f.seal();expect(f.permit()?.block).toBe(true);await expect(f.claim()).rejects.toThrow();expect(f.project).not.toHaveBeenCalled();
  });

test.each(["wrong-index","changed-id","second-start","another-call","conflicting-end","trailing-delta","second-object","final-args","length","stop","aborted","error","new-attempt","cancel","stale","project-error","veto","expired","wrong-cwd","wrong-tool","mutated-params","missing-parent"])(
  "a prepared projection is not authority: %s",async kind=>{
    const f=fixture();f.state.failed=kind==="project-error";f.start();f.delta();await tick();
    expect(f.project).toHaveBeenCalledOnce();const signal=f.project.mock.calls[0][1],changed={...f.call,arguments:{...args,y:115}};
    if(kind==="wrong-index")f.delta(" ",3);
    if(kind==="changed-id")f.call.id="replacement";
    if(kind==="second-start")f.start();
    if(kind==="conflicting-end")f.end(changed);
    if(kind==="trailing-delta")f.delta(";");
    if(kind==="second-object")f.delta();
    if(kind==="new-attempt")f.stream.begin();
    if(kind==="cancel")f.abort.abort();
    if(kind==="stale")f.lost.abort();
    if(kind==="expired")f.state.sensor="another";
    f.end();f.stream.seal(kind==="another-call"?[f.call,changed]:kind==="final-args"?[changed]:[f.call],
      ["length","stop","aborted","error"].includes(kind)?kind:"toolUse");
    const blocked=f.stream.authorize(f.call.id,kind==="wrong-tool"?read:click,kind==="mutated-params"?changed.arguments:args,
      kind==="missing-parent"?"unknown":undefined,kind==="wrong-cwd"?"/changed":cwd);
    if(kind==="veto")f.stream.end(f.call.id);
    if(kind!=="project-error" && kind!=="veto")expect(blocked?.block).toBe(true);
    await expect(f.claim()).rejects.toThrow();f.stream.end(f.call.id);
    expect(signal.aborted).toBe(true);expect(f.project).toHaveBeenCalledOnce();expect(f.abandon).toHaveBeenCalledOnce();
  });

test.each(["wrapper","other-tool","two-calls","trailing-comment","double-key","computed","map","wrong-envelope","extra-options","embedded"])(
  "Codemode never interprets arbitrary JavaScript: %s",async kind=>{
    const code=wrap().code;
    const input=kind==="extra-options"?{code,timeout_ms:1000}:kind==="wrong-envelope"?{input:code}:{code:
      kind==="wrapper"?`if(true){${code}}`:kind==="other-tool"?code.replace("computer_click","computer_type"):
      kind==="two-calls"?code+code:kind==="trailing-comment"?code+"// foo":kind==="double-key"?code.replace('"x":181','"x":178,"x":181'):
      kind==="computed"?code.replace('181','180+1'):kind==="map"?code.replace('"x":181','["x"]:181'):`text(${JSON.stringify(code)})`};
    const f=fixture("codemode",input);f.start();f.delta();await tick();f.seal();f.permit();
    expect(f.stream.authorize("root1/1",click,args,"root1",cwd)?.block).toBe(true);
    expect(f.project).not.toHaveBeenCalled();f.stream.reset();
  });

test.each(["other-parent","second-child","changed","wrong-name","missing-prefix"])("nested tool must be exactly the single approved child: %s",async kind=>{
  const f=fixture("codemode",wrap());f.start();f.delta();await tick();f.seal();f.permit();
  expect(f.stream.authorize(kind==="second-child"?"root1/2":kind==="missing-prefix"?"abc":"root1/1",kind==="wrong-name"?read:click,
    kind==="changed"?{...args,x:180}:args,kind==="other-parent"?"x":"root1",cwd)?.block).toBe(true);
  await expect(f.stream.claim("root1/1",click,args,cwd)).rejects.toThrow();
});

test("replacement of an authorized payload at execute cannot use its earlier job",async()=>{
  const f=fixture();f.start();f.delta();f.seal();f.permit();
  await expect(f.stream.claim("root1",click,{...args,preflight:undefined},cwd)).rejects.toThrow();f.stream.end("root1");
  expect(f.abandon).toHaveBeenCalledOnce();
});
test("late OCR never releases content after cancellation, nor starts a second job on duplicate claim",async()=>{
  const f=fixture();let finish!:(v:Projection)=>void;f.project.mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
  f.start();f.delta();await tick();f.seal();f.permit();const c=new AbortController();
  const result=f.stream.claim("root1",click,args,cwd,c.signal);await expect(f.claim()).rejects.toThrow();c.abort();
  expect(f.project.mock.calls[0][1].aborted).toBe(true);finish(good);await expect(result).rejects.toThrow();f.stream.reset();
});
test("a replay cannot reuse the same request id in this run, but a new independently authorized request can repeat the text",async()=>{
  const f=fixture();f.start();f.delta();f.seal();f.permit();await f.claim();f.stream.end("root1");
  f.stream.begin();f.start();f.delta();f.seal();expect(f.permit()?.block).toBe(true);expect(f.project).toHaveBeenCalledOnce();
  f.stream.begin();f.call.id="root2";f.start();f.delta();f.seal();f.permit();await f.claim();expect(f.project).toHaveBeenCalledTimes(2);
  f.stream.reset();f.stream.begin();f.start();f.delta();f.seal();f.permit();await f.claim();expect(f.project).toHaveBeenCalledTimes(3);f.stream.reset();
});
test.each(["before-permission","before-claim","mid-work"])("a late clock is rejected even if the timer has not run: %s",async when=>{
  const f=fixture();let finish!:(v:Projection)=>void;
  f.project.mockImplementationOnce(()=>new Promise(r=>{finish=r;}));f.start();f.delta();await tick();f.seal();
  if(when==="before-permission")f.state.now=8000;
  const verdict=f.permit();if(when==="before-permission")expect(verdict?.block).toBe(true);
  if(when==="before-claim")f.state.now=8000;
  const rejected=expect(f.claim()).rejects.toThrow();f.state.now=9000;finish(good);await rejected;f.stream.reset();
  expect(f.seen).not.toContain("claimed");
});
test("reconnection after a complete proposal cancels the abandoned root, not a later unrelated cleanup",async()=>{
  const f=fixture("codemode",wrap());f.start();f.delta();await tick();f.stream.begin();f.start();f.delta();f.seal();
  expect(f.permit()?.block).toBe(true);expect(f.stream.authorize("cleanup","computer_session",{action:"end"},undefined,cwd)).toBeUndefined();
  expect(f.project).toHaveBeenCalledOnce();expect(f.project.mock.calls[0][1].aborted).toBe(true);
});
test("loss during permission approval immediately discards a completed projection",async()=>{
  const f=fixture(read,scan);f.start();f.delta();await tick();f.seal();f.permit();f.lost.abort();
  expect(f.stream.bound("root1")).toBe(false);expect(f.project.mock.calls[0][1].aborted).toBe(true);
  await expect(f.claim()).rejects.toThrow();expect(f.seen).toEqual(["prepared","discarded"]);
});
test("an eight-second lease drops cached work and never fires an action",async()=>{
  vi.useFakeTimers();try{
    const f=fixture();f.start();f.delta();await vi.advanceTimersByTimeAsync(8001);f.seal();expect(f.permit()?.block).toBe(true);
    expect(f.abandon).toHaveBeenCalledOnce();expect(f.seen).toEqual(["prepared","discarded"]);
  }finally{vi.useRealTimers();}
});
test("no request payload, text or thinking read by the streaming hooks",()=>{
  const f=fixture();const handlers=new Map<string,(event:object,ctx:object)=>unknown>();
  registerPlanningStream({on:(name:string,fn:(event:object,ctx:object)=>unknown)=>handlers.set(name,fn)} as unknown as ExtensionAPI,f.stream);
  const nope=()=>{throw Error("not metadata");};
  handlers.get("before_provider_request")!({get payload(){return nope();}},{cwd});
  for(const type of ["text_delta","thinking_delta"])handlers.get("message_update")!({assistantMessageEvent:{type,get delta(){return nope();},get partial(){return nope();}}},{cwd});
  expect(f.project).not.toHaveBeenCalled();expect(f.stream.authorize("unrelated","computer_session",{},undefined,cwd)).toBeUndefined();
});
test("statistics use numeric aggregates, not OCR results or input payloads",()=>{
  const stats=new ComputerStats();stats.start();stats.begin("private","computer_scan");
  stats.preflight("prepared",0);stats.preflight("claimed",50);stats.preflight("discarded",0);stats.end("private",false);stats.settle(false);
  expect(stats.report()).toContain("1 started, 1 claimed, 1 discarded; 50 ms");expect(stats.report()).not.toContain("private");
});
