import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as at } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { McpDriver } from "../../src/driver.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { decodeFrame } from "../../src/pixel-diff.ts";

const streaming=process.env.LIVE_STREAM_NATIVE==="1";
const sensing=process.env.LIVE_SENSE_NATIVE==="1" || streaming;
const enabled = process.platform === "win32" && process.env.LIVE_MACHINE === "local" && (process.env.LIVE_VISUAL_FLOW === "1" || sensing);
const anchor = {x:24,y:24,width:46,height:30};
const when = {x:100,y:120,width:60,height:40,match:"#32CD32"};
const result = {x:320,y:120,width:60,height:40,match:"#1E90FF"};

// The host supplies only an app catalog entry and a synthetic chart. No CUA mocks for lifetime, claims,
// image capture, input or handoff. The journal is checked after an action, never used as a decision input.
test.skipIf(!enabled)("local SAFE visual flow on a color chart with independent animation", async () => {
  const bundled = await findBundledRuntime(), mode = () => "safe" as const;
  await mkdir(".tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".tmp/visual-test-")), exe = join(cwd, "VisualWindow.exe");
  const title = `Chart ${Date.now()}`, human = new HumanStop();
  const driver = new McpDriver({command:bundled.command,bundled,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"Local color chart");
  if(sensing)driver.enableTakeover();
  const s = new ComputerSession(driver, mode);
  const r = new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const off = human.onStop(()=>{ void r.revokeInput(); });
  let child: ChildProcess | undefined, hwnd=0, claimed=false, watching=false, shots=0, walks=0, latest:unknown, blocked=false;
  const events:string[]=[], times:number[]=[], sent:string[]=[];
  const real = driver.call.bind(driver);
  driver.call = async (name,args,signal)=>{
    if(name==="list_apps")return {content:[],structuredContent:{apps:[{name:title,launch_path:"fixture:chart"}]}};
    if(name==="launch_app"){
      expect(args).toEqual({launch_path:"fixture:chart"});expect(child).toBeUndefined();
      child=spawn(exe,[title,"idle"],{stdio:["pipe","pipe","ignore"]});
      const lines=createInterface({input:child.stdout!,crlfDelay:Infinity});
      const [ready]=await once(lines,"line",{signal:AbortSignal.timeout(10000)});
      const [marker,pid,handle]=String(ready).split(" ");
      expect(marker).toBe("READY");expect(Number(pid)).toBe(child.pid);hwnd=Number(handle);expect(hwnd).toBeGreaterThan(0);
      lines.on("line",l=>{const [key,t]=l.split(" ");events.push(key);times.push(Number(t))});
      return {content:[],structuredContent:{pid:child.pid}};
    }
    if(name==="list_windows"){
      if(!child)return {content:[],structuredContent:{windows:[]}};
      const raw=await real(name,{pid:child.pid},signal);
      return {content:[],structuredContent:{windows:(raw.structuredContent?.windows as {pid:number;window_id:number}[]).filter(w=>w.pid===child!.pid&&w.window_id===hwnd)}};
    }
    const to=(args.target??args) as Record<string,unknown>;
    const input=name==="click"||name==="press_key";
    if(to.window_id!==hwnd || (name!=="release_window"&&to.pid!==child?.pid) ||
      (!input&&!["get_window_state","claim_window","release_window"].includes(name)) ||
      (input&&(!watching||!claimed||sent.length>0||human.stopped||args.delivery_mode!=="background"||
        (name==="press_key"?args.key!=="space":!args.capture_id||args.capture_id!==latest||args.x!==130||args.y!==140)))){
      blocked=true;throw Error("Unexpected input or target");
    }
    if(input)sent.push(name);
    if(watching&&name==="get_window_state"){shots++;if(args.include_accessibility_tree!==false)walks++;}
    const out=await real(name,args,signal);
    if(name==="claim_window")claimed=out.structuredContent?.status==="claimed";
    if(name==="get_window_state")latest=out.structuredContent?.capture_id;
    if(input)console.log("driver",name,out.structuredContent?.code,out.structuredContent?.effect,(out.structuredContent?.delivery as {mode?:string})?.mode);
    return out;
  };
  try{
    await promisify(execFile)(join(process.env.SystemRoot!,"Microsoft.NET","Framework64","v4.0.30319","csc.exe"),
      ["/nologo","/target:winexe",`/out:${exe}`,resolve("test/fixtures/VisualWindow.cs")],{windowsHide:true});
    await s.beginDesktopActivity("Test local pixel conditions on a disposable chart");
    const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open",app:title}));
    expect(opened.details).toMatchObject({status:"observed",mode:"safe",target:{pid:child!.pid,window_id:hwnd}});expect(claimed).toBe(true);
    const ref=opened.details.window_ref!,win=at(`computer:window/${ref}`);
    if (process.env.LIVE_MONITOR === "1" || sensing) {
      let captures = 0;
      const companion = driver.companion.bind(driver);
      driver.companion = () => {
        const peer = companion()!;
        const capture = peer.call.bind(peer);
        peer.call = async (name,args,signal) => {
          expect(name).toBe("get_window_state");
          expect(args).toMatchObject({pid:child!.pid,window_id:hwnd,include_accessibility_tree:false});
          const answer = await capture(name,args,signal);
          captures++; return answer;
        };
        return peer;
      };
      if(streaming){
        // Real Windows and OCR, injected Pi events. The browser RPC test covers
        // actual provider streaming, nested tool permission and execution order.
        const queue=r.enableStream("overlap");
        for(const kind of ["read","stale","cancel","read-again"]){
          events.length=0;child!.stdin!.write("stream\n");
          for(let i=0;i<100 && !events.length;i++)await sleep(10);
          expect(events[0]).toBe("armed");await sleep(100);
          const img=(await r.read(win,cwd,["image","sense"]))!,sensor=img.details.sense!;
          expect(sensor.state).toBe("watching");expect(sensor.stale).toBe(false);
          const args={observation:r.shorten(`computer:observation/${img.details.observation_id}`),language:"en-US",
            regions:[{x:95,y:89,width:220,height:72}],preflight:{id:sensor.id}};
          const call={type:"toolCall" as const,id:kind,name:"computer_scan",arguments:args};
          const partial={content:[call]} as unknown as import("@earendil-works/pi-ai").AssistantMessage;
          queue.begin();queue.update({type:"toolcall_start",contentIndex:0,partial},cwd);
          queue.update({type:"toolcall_delta",contentIndex:0,partial,delta:JSON.stringify(args)},cwd);
          if(kind==="stale")child!.stdin!.write("stream-flash\n");
          if(kind==="cancel")await r.revokeInput();
          await sleep(kind==="stale"?1300:700);
          queue.update({type:"toolcall_end",contentIndex:0,partial,toolCall:call},cwd);queue.seal([call],"toolUse");
          const blockedPlan=queue.authorize(kind,call.name,args,undefined,cwd);
          if(kind==="stale" || kind==="cancel"){
            expect(blockedPlan?.block).toBe(true);
            await expect(r.stagedScan(kind,args,cwd)).rejects.toThrow();
            if(kind==="stale")expect(events).toContain("returned");
            console.log("STREAM-WIN",JSON.stringify({kind,blocked:true,captures}));
          }else{
            expect(blockedPlan).toBeUndefined();const answer=await r.stagedScan(kind,args,cwd);
            console.log("STREAM-WIN",JSON.stringify({kind,ms:answer.elapsed_ms,timing:answer.preflight,frames:answer.frames,items:answer.items}));
            expect(answer.items[0].text).toBe("Search");expect(answer.preflight.overlap_ms).toBeGreaterThan(0);
            await expect(r.stagedScan(kind,args,cwd)).rejects.toThrow();
          }
          queue.end(kind);expect(blocked).toBe(false);expect(sent).toEqual([]);
        }
        return;
      }
      if(sensing) {
        const area={x:100,y:120,width:60,height:40};
        const grey=async()=>{
          // Start grey: the previous green cue turning off is itself a transition.
          events.length=times.length=0;child!.stdin!.write("timeout\n");
          for(let i=0;i<100 && !events.length;i++)await sleep(10);
          expect(events).toEqual(["armed"]);await sleep(120);
          events.length=times.length=0;
        };
        if(process.env.LIVE_SENSE_FULL==="1") {
          const point=async()=>{
            const f=await decodeFrame(s.windowFrame(ref)!.png);
            const i=(140*f.width+130)*4;return f.data.subarray(i,i+3).toString("hex");
          };
          // Same chart, same caller pause and patch. Baseline only looks before/after.
          // CPU/RSS are for this Vitest process, not the native peer or compositor.
          const order=["single","v7","v17"];
          for(let round=-1;round<4;round++)for(const kind of round<0?["v17"]:[...order.slice(round%3),...order.slice(0,round%3)]){
            await grey();const initial=(await r.read(win,cwd,["image"]))!;
            const observation=r.shorten(`computer:observation/${initial.details.observation_id}`);
            expect(await point()).toBe("696969");
            const before=performance.now();
            const setup={action:"start",observation,interval_ms:60,timeout_ms:6000};
            const v7=kind==="v7"?await r.flow({...setup,observe:{regions:[area],until:"cancel"}},cwd):undefined;
            const v17=kind==="v17"?await r.sense({...setup,regions:[area]},cwd):undefined;
            const begin=performance.now(),cpu=process.cpuUsage(),rss=process.memoryUsage.rss();let peak=rss;
            const poll=setInterval(()=>{peak=Math.max(peak,process.memoryUsage.rss());},50);
            child!.stdin!.write("blink\n");
            try{await sleep(1450);}finally{clearInterval(poll);}
            const cost=process.cpuUsage(cpu),pause=performance.now()-begin;
            const history=v7?(await r.flow({action:"status",id:v7.id},cwd)).timeline:v17?await r.sense({action:"status",id:v17.id},cwd):undefined;
            const first=v7?.timeline?.first_frame_ms??v17?.first_ms??0;
            const transitions=history?.events.filter(e=>e.kind==="changed" || e.kind==="returned").map(e=>({kind:e.kind,ms:e.ms-first}))??[];
            const stale=v17?(await r.sense({action:"status",id:v17.id},cwd)).stale:undefined;
            if(v7)await r.flow({action:"cancel",id:v7.id},cwd);
            if(v17)await r.sense({action:"stop",id:v17.id},cwd);
            await r.read(win,cwd,["image"]);const after=await point();
            console.log("SENSE-AB",JSON.stringify({round,kind,armMs:Math.round(begin-before),pauseMs:Math.round(pause),
              cpuMs:(cost.user+cost.system)/1000,rss,peak,frames:history?.frames??0,times,transitions,after,stale}));
            expect(after).toBe("696969");expect(events).toEqual(["armed","ready","returned"]);expect(sent).toEqual([]);
            expect(transitions.map(t=>t.kind)).toEqual(kind==="single"?[]:["changed","returned"]);
            if(v17)expect(stale).toBe(true);
          }
        }
        for(const kind of ["blink","load","popup"]){
          await grey();
          const start=captures,original=(await r.read(win,cwd,["image"]))!;
          const source=r.shorten(`computer:observation/${original.details.observation_id}`);
          const armed=await r.sense({action:"start",observation:source,regions:[area],interval_ms:60,timeout_ms:6000,
            ...(kind==="load"?{ready:{...area,color:"#32CD32"}}:{})},cwd);
          expect(armed.state).toBe("watching");expect(armed.frames).toBeGreaterThan(0);
          child!.stdin!.write(kind+"\n");
          if(kind==="blink")await sleep(1600);
          const report=await r.sense({action:kind==="blink"?"status":"wait",id:armed.id},cwd);
          console.log("SENSE-WIN",JSON.stringify({kind,captures:captures-start,report,events,times,sent,walks}));
          expect(report.stale).toBe(true);expect(sent).toEqual([]);expect(blocked).toBe(false);expect(human.stopped).toBe(false);
          if(kind==="blink") {
            expect(events).toEqual(["armed","ready","returned"]);
            expect(report.events.map(e=>e.kind)).toEqual(["changed","settled","returned","settled"]);
            expect((await r.sense({action:"status",id:armed.id,after:2},cwd)).events.map(e=>e.seq)).toEqual([3,4]);
          }else if(kind==="load") {
            expect(report.ready_now).toBe(true);expect(report.events.some(e=>e.kind==="cue")).toBe(true);
          }else expect(report.state).toBe("source-changed");
          const rejected=await r.input(win,cwd,{label:"scroll",native:{action:"scroll",unit:"wheel_detents",delta_y:1},web:"none",motionOnly:true});
          expect(rejected.details.status).toBe("refused");expect(rejected.details.action_attempts).toBeUndefined();
          expect(r.grantsAuthority(r.address(source))).toBe(false);expect(sent).toEqual([]);expect(blocked).toBe(false);
          const count=captures;await sleep(140);expect(captures).toBe(count);
        }
        return;
      }
      const original = (await r.read(win,cwd,["image"]))!;
      const observation = r.shorten(`computer:observation/${original.details.observation_id}`);
      const job = await r.flow({action:"start",observation,timeout_ms:12000,
        observe:{regions:[{x:100,y:120,width:60,height:40}],until:"returned"}},cwd);
      expect(job.outcome).toBe("running");
      expect(job.timeline?.first_frame_ms).toBeTypeOf("number");
      expect(captures).toBeGreaterThan(0);
      child!.stdin!.write("blink\n");
      await sleep(1450); // independent caller; the temporary color has disappeared by its next check
      const done = await r.flow({action:"wait",id:job.id},cwd);
      console.log("monitor",JSON.stringify({events,captures,receipt:done}));
      expect(done.outcome).toBe("verified");
      expect(events).toEqual(["armed","ready","returned"]);
      expect(done.timeline?.events.map(e=>e.kind)).toEqual(["changed","settled","returned","settled","verified"]);
      expect(done.timeline!.keyframes).toBeLessThan(done.timeline!.frames);
      expect((await r.flow({action:"status",id:job.id,after:2},cwd)).timeline?.events.map(e=>e.seq)).toEqual([3,4,5]);
      expect(r.grantsAuthority(r.address(observation))).toBe(false);
      expect(done.action_attempts).toEqual([]);
      expect(sent).toEqual([]);
      const after = (await r.read(win,cwd,["image"]))!;
      expect(after.details.status).toBe("observed");
      child!.stdin!.write("move\n"); await sleep(110);
      const moved = (await r.read(win,cwd,["image"]))!;
      // A 36px-wide template would include the neighbouring result after translation. Use the
      // patterned tile itself, not its changing background; keep the strict default match threshold.
      const wait = await r.flow({action:"run",observation:r.shorten(`computer:observation/${moved.details.observation_id}`),
        visual:{anchor,steps:[{action:"wait",expect:{x:220,y:105,width:30,height:36,match:"same",search_px:40,min_shift_px:15}}]}},cwd);
      console.log("moving patch",JSON.stringify(wait));
      expect(wait).toMatchObject({outcome:"verified",location:{x:263,y:123},action_attempts:[]});
      expect(blocked).toBe(false);
      if(process.env.LIVE_MONITOR_ONLY==="1")return;
    }
    const cases=process.env.LIVE_CHART_CLICK==="1"?["click"]:process.env.LIVE_CHART_QUICK==="1"?["wait","ok"]:
      ["wait",...Array(7).fill("ok"),"shift","done","timeout","cancel","noop","resize","popup"];
    for(const scenario of cases){
      expect(human.stopped).toBe(false);watching=false;events.length=sent.length=times.length=shots=walks=0;
      child!.stdin!.write(scenario+"\n");
      for(let j=0;j<100&&!events.includes("armed");j++)await sleep(10);
      expect(events[0]).toBe("armed");await sleep(80);
      const read=(await r.read(win,cwd,["image"]))!;
      expect(read.details.captured).toEqual({image:true,ui:false});
      const base=await decodeFrame(s.windowFrame(ref)!.png);
      const color=(x:number,y:number)=>base.data.subarray((base.width*y+x)*4,(base.width*y+x)*4+3).toString("hex");
      expect([color(30,40),color(60,40),color(130,140)]).toEqual(["000000","ffffff","696969"]);
      const observation=r.shorten(`computer:observation/${read.details.observation_id}`);
      const spec=scenario==="wait"?{action:"wait",expect:when}:{action:scenario==="click"?"click":"space",when,expect:result};
      const start=performance.now();watching=true;
      const job=await r.flow({action:"start",observation,visual:{anchor,steps:[spec]},timeout_ms:["timeout","noop"].includes(scenario)?1300:3500},cwd);
      const startMs=+(performance.now()-start).toFixed(1);
      expect(job.outcome).toBe("running");
      if(scenario==="cancel")await sleep(95);
      const done=await r.flow({action:scenario==="cancel"?"cancel":"wait",id:job.id},cwd);
      const elapsed=Math.round(performance.now()-start);
      if(scenario==="cancel"||scenario==="click")await sleep(550);
      watching=false;
      console.log(JSON.stringify({scenario,startMs,elapsed,outcome:done.outcome,reason:done.reason,shots,walks,sent,events,
        reaction:events.includes("space")?times[events.indexOf("space")]-times[events.indexOf("ready")]:undefined}));
      expect(done.backend).toBe("visual");expect(walks).toBe(0);expect(blocked).toBe(false);expect(events).not.toContain("unexpected");
      if(scenario==="ok"){
        expect(done.outcome).toBe("verified");expect(sent).toEqual(["press_key"]);expect(events).toEqual(["armed","ready","space"]);
      }else if(scenario==="click"){
        expect(sent).toEqual(["click"]);expect(["verified","unknown","stopped"]).toContain(done.outcome);
        if(done.outcome==="verified")expect(events).toEqual(["armed","ready","hit"]);
      }else{
        expect(done.outcome).toBe(scenario==="wait"?"verified":["noop","timeout"].includes(scenario)?"timed_out":scenario==="cancel"?"cancelled":"stopped");
        expect(sent).toEqual(scenario==="noop"?["press_key"]:[]);
      }
    }
  }finally{
    try{await r.closeAll();off();}finally{
      const proc=child as ChildProcess|undefined;
      if(proc?.pid&&proc.exitCode===null&&proc.signalCode===null){const exited=once(proc,"exit",{signal:AbortSignal.timeout(5000)});proc.kill();await exited;}
      await rm(cwd,{recursive:true,force:true,maxRetries:5});
    }
  }
});
