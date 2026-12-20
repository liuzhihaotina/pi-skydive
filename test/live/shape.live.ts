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
import { nativeIntent } from "../fixtures/route-intent.ts";

const semantic=process.env.LIVE_SEMANTIC==="1";
const routed=process.env.LIVE_ROUTE==="1";
const scanning=process.env.LIVE_SCAN_NATIVE==="1";
const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && (process.env.LIVE_SHAPE==="1" || semantic || routed || scanning);
const within={x:12,y:80,width:736,height:220}, anchor={x:22,y:22,width:46,height:28};
const expectLamp={x:630,y:326,width:60,height:24,match:"#32CD32"};
const now=()=>Math.round(performance.now()*10)/10;

// The scene has no child controls. Only the original left-hand plus is identified by the caller.
// The fixture journal is used for test setup and after-the-fact evidence, never for target decisions.
test.skipIf(!enabled)(scanning?"SAFE WinForms: read two painted columns, no input":"SAFE WinForms: discover a drawn control, track rescaling and verify one active click",async()=>{
  const rt=await findBundledRuntime(),human=new HumanStop(),mode=()=>"safe" as const;
  await mkdir(".tmp",{recursive:true}); const cwd=await mkdtemp(resolve(".tmp/shape-"));
  const title=`V11 local pixel test ${Date.now()}`,exe=join(cwd,"ShapeWindow.exe");
  const driver=new McpDriver({command:rt.command,bundled:rt,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"Painted target lab");
  const s=new ComputerSession(driver,mode);const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const off=human.onStop(()=>{void r.cancelFlows();});const raw=driver.call.bind(driver);
  let child:ChildProcess|undefined,hwnd=0,claimed=false,tracking=false,shots=0,walks=0,clicks=0,latest:unknown,blocked=false;
  const events:{name:string;ms:number}[]=[];
  let delayed=false;
  driver.call=async(name,args,signal)=>{
    if(name==="list_apps")return {content:[],structuredContent:{apps:[{name:title,launch_path:"fixture:shapes"}]}};
    if(name==="launch_app"){
      expect(child).toBeUndefined();expect(args).toEqual({launch_path:"fixture:shapes"});
      child=spawn(exe,[title],{stdio:["pipe","pipe","ignore"]});
      const lines=createInterface({input:child.stdout!,crlfDelay:Infinity});
      const [ready]=await once(lines,"line",{signal:AbortSignal.timeout(9000)});
      const [tag,pid,id]=String(ready).split(" ");expect(tag).toBe("READY");expect(+pid).toBe(child.pid);hwnd=+id;expect(hwnd).toBeGreaterThan(0);
      lines.on("line",l=>{const [name,t]=l.split(" ");events.push({name,ms:+t});});
      return {content:[],structuredContent:{pid:child.pid}};
    }
    if(name==="list_windows"){
      if(!child)return {content:[],structuredContent:{windows:[]}};
      const rows=(await raw(name,{pid:child.pid},signal)).structuredContent!.windows as {pid:number;window_id:number}[];
      return {content:[],structuredContent:{windows:rows.filter(w=>w.pid===child!.pid&&w.window_id===hwnd)}};
    }
    const t=(args.target??args) as Record<string,unknown>;
    if(t.window_id!==hwnd || (name!=="release_window"&&t.pid!==child?.pid) || !["claim_window","release_window","get_window_state","get_window_control_state","manage_window","click"].includes(name) ||
      (name==="manage_window"&&(!claimed||tracking||args.operation!=="focus"||human.stopped))){blocked=true;throw Error("Unexpected window or command");}
    if(name==="click"){
      if(scanning)throw Error("No input permitted in scan fixture");
      const {x,y}=args;
      if(!claimed||!tracking||clicks||human.stopped||!args.capture_id||args.capture_id!==latest||args.delivery_mode!=="foreground"||
        typeof x!=="number"||typeof y!=="number"||x<within.x||y<within.y||x>=within.x+within.width||y>=within.y+within.height){blocked=true;throw Error("Invalid or repeated lab input");}
      clicks++;
    }
    if(tracking&&name==="get_window_state"){shots++;if(args.include_accessibility_tree!==false)walks++;}
    const res=await raw(name,args,signal);
    if(name==="get_window_state"){
      if(routed && args.include_accessibility_tree!==false){
        const v=res.structuredContent;console.log("lab tree",JSON.stringify({complete:v?.elements_complete,error:res.isError,count:v?.element_count,reason:v?.truncation_reason}));
      }
      latest=res.structuredContent?.capture_id;
      if(tracking && delayed && shots>1)await sleep(310); // exceed the final 250 ms freshness budget
    }
    if(name==="claim_window")claimed=res.structuredContent?.status==="claimed";
    if(name==="click")console.log("native click",res.structuredContent?.route,res.structuredContent?.code,(res.structuredContent?.delivery as {mode?:string})?.mode);
    return res;
  };
  try{
    await promisify(execFile)(join(process.env.SystemRoot!,"Microsoft.NET","Framework64","v4.0.30319","csc.exe"),
      ["/nologo","/target:winexe",`/out:${exe}`,resolve("test/fixtures/ShapeWindow.cs")],{windowsHide:true});
    await s.beginDesktopActivity(scanning?"Read a temporary list without input":"Check a moving plus on a disposable test form");
    const openAt=now();
    const open=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open",app:title}));
    if(routed)console.log("ROUTE-OPEN",JSON.stringify({kind:"painted",elapsed_ms:+(now()-openAt).toFixed(1)}));
    expect(open.details).toMatchObject({mode:"safe",status:"observed",target:{pid:child!.pid,window_id:hwnd}});expect(claimed).toBe(true);
    const win=at("computer:window/"+open.details.window_ref);
    if(scanning){
      child!.stdin!.write("scan 0\n");
      for(let j=0;j<90&&!events.some(e=>e.name==="armed");j++)await sleep(10);
      expect(events[0]?.name).toBe("armed");await sleep(100);
      const wanted=["Atlas","Maple","River","Cedar","Delta","Stone","Cloud","Forest","Camera","Robot"];
      const grid=[20,385].map(x=>({x:x+3,y:77,width:330,height:38,stride_y:48,count:5}));
      const individual=grid.flatMap(({stride_y,count,...b})=>Array.from({length:count},(_,i)=>[{...b,y:b.y+i*stride_y}]));
      const count=process.env.LIVE_SCAN_QUICK==="1"?2:7;
      let prior="";tracking=true;
      for(let i=0;i<count;i++){
        const t=now(),view=(await r.read(win,cwd,["image",'capture:{"maxLongEdge":960,"scale":1}']))!;
        const readMs=+(now()-t).toFixed(1),observation=r.shorten("computer:observation/"+view.details.observation_id);
        expect(view.details.captured).toEqual({image:true,ui:false});
        if(prior)await expect(r.scan({observation:prior,language:"en-US",regions:grid},cwd)).rejects.toThrow();
        prior=observation;
        for(const batch of i%2?[false,true]:[true,false]){
          const start=now(),texts:string[]=[];let calls=0,ocr=0;
          for(const regions of batch?[grid]:individual){
            const result=await r.scan({observation,language:"en-US",regions},cwd);
            expect(result.outcome).toBe("observed");expect(result.action_attempts).toHaveLength(0);
            texts.push(...result.items.map(it=>it.text));calls+=result.ocr_calls;ocr+=result.ocr_ms;
          }
          console.log("SCAN-WIN",JSON.stringify({i,batch,readMs,ms:+(now()-start).toFixed(1),calls,ocr,texts,shots,walks,clicks}));
          expect(texts).toEqual(wanted);expect(shots).toBe(i+1);expect(walks+clicks).toBe(0);expect(human.stopped).toBe(false);
        }
      }
      expect(events.map(e=>e.name)).toEqual(["armed"]);expect(blocked).toBe(false);return;
    }
    const state=(await r.read(win,cwd,["state"]))!;
    // Explicit fixture setup before the baseline. The product must never focus a window to satisfy the guard.
    if(!(state.details.state?.state as {foreground_at_target?:boolean})?.foreground_at_target)
      expect((await r.manageWindow(win,cwd,{action:"focus"})).details.status).toBe("delivered");
    const quick=process.env.LIVE_SHAPE_QUICK==="1";
    const words=quick?["word-lens","word-cancel","word-duplicate-text","word-change"]:
      ["word-lens","word-cancel","word-lens","word-lens-en","word-cancel-en","word-lens","word-cancel","word-cancel-en","word-lens-en",
        "word-duplicate-text","word-duplicate-icon","word-duplicate-anchor","word-ring","word-other","word-change","word-cover","word-reference"];
    const cases=routed?Array<string>(process.env.LIVE_ROUTE_QUICK==="1"?1:6).fill("route"):semantic?words:quick?["large","duplicate","covered"]:
      ["normal","small","large","normal","large","small","normal","duplicate","covered","missing","anchor","late","noop","popup"];
    for(const [i,kind] of cases.entries()){
      expect(human.stopped).toBe(false);
      delayed=kind==="late";
      events.length=shots=walks=clicks=0;child!.stdin!.write(`${kind} ${i}\n`);
      for(let j=0;j<90&&!events.some(e=>e.name==="armed");j++)await sleep(10);
      expect(events[0]?.name).toBe("armed");await sleep(85);
      if(routed){
        const beforeRead=now();
        if(i)await r.read(win,cwd,["image"]); // independent fresh grounding after the previous visual flow
        tracking=true;const began=now();const receipt=await r.autoRoute(nativeIntent(win.source,i),cwd);
        const ms=+(now()-began).toFixed(1);tracking=false;await sleep(65);
        console.log("ROUTE-PAINT",JSON.stringify({i,ms,inclRead:+(ms+began-beforeRead).toFixed(1),receipt,shots,walks,clicks,events}));
        expect(receipt.outcome).toBe("verified");expect(receipt.route).toBe("vision");expect(clicks).toBe(1);
        expect(events.map(e=>e.name)).toEqual(["armed","hit"]);expect(walks).toBe(0);expect(blocked).toBe(false);continue;
      }
      tracking=true;const begin=now();const view=(await r.read(win,cwd,["image",'capture:{"maxLongEdge":960,"scale":1}']))!;
      expect(view.details.captured).toEqual({image:true,ui:false});
      const observation=r.shorten("computer:observation/"+view.details.observation_id);
      if(semantic){
        const lens=/^word-(lens|duplicate-icon|duplicate-anchor|ring|reference)/.test(kind);
        const find=kind.endsWith("-en") ? (lens ? {icon:"magnifier",relative:{text:"Search",side:"right"}} : {text:"Cancel",zone:"bottom"}) :
          (lens ? "搜索框右边的放大镜" : "弹窗底部的取消按钮");
        const result=await r.vision({observation,within,find},cwd);const located=result.semantic!;
        expect(shots).toBe(1);expect(walks).toBe(0);expect(located.passes).toBe(2);
        const common={kind,i,verdict:located.verdict,passes:located.passes,ocr:located.ocr_ms,resolve:result.elapsed_ms,
          surfaces:located.surfaces,target:located.target,point:located.point};
        if(kind.includes("duplicate")||kind==="word-ring"||kind==="word-other"||!located.when){
          console.log("SEM-WIN",JSON.stringify({...common,clicks,shots,walks}));
          expect(located.when).toBeUndefined();expect(clicks).toBe(0);
          expect(located.verdict).toBe(kind.includes("duplicate")?"ambiguous":"missing");
          expect(kind.includes("duplicate")||kind==="word-ring"||kind==="word-other").toBe(true);
          tracking=false;continue;
        }
        const change=["word-change","word-cover","word-reference"].includes(kind);
        if(change){child!.stdin!.write("perturb\n");for(let j=0;j<80&&!events.some(e=>e.name==="changed");j++)await sleep(10);await sleep(80);}
        const flowStart=now();
        const request={action:"run",observation,visual:{active:true,anchor,steps:[{action:"click",when:located.when,expect:expectLamp}]},timeout_ms:4500,stable:2};
        const done=await r.flow(request,cwd);const end=now();tracking=false;await sleep(65);
        console.log("SEM-WIN",JSON.stringify({...common,clicks,shots,walks,status:done.outcome,reason:done.reason,flow:+(end-flowStart).toFixed(1),
          inclRead:+(end-begin).toFixed(1),events,attempts:done.action_attempts}));
        expect(blocked).toBe(false);expect(walks).toBe(0);
        expect(done.outcome).toBe(change?"stopped":"verified");expect(clicks).toBe(change?0:1);
        expect(events.map(e=>e.name)).toEqual(change?["armed","changed"]:["armed","hit"]);
        if(change)expect(done.reason).toMatch(/changed/);
        await expect(r.flow(request,cwd)).rejects.toThrow();continue;
      }
      const report=await r.vision({observation,within},cwd);
      expect(shots).toBe(1);expect(r.grantsAuthority(r.address(observation))).toBe(true);
      expect(report.candidates,JSON.stringify(report)).toHaveLength(2);
      const initial=report.candidates.sort((a,b)=>a.x-b.x)[0];expect(initial.distinctive).toBe(true);
      const {x,y,width,height}=initial;
      const when={x,y,width,height,match:"shape",within,min_shift_px:120};
      const start=now();child!.stdin!.write("go\n");
      const done=await r.flow({action:"run",observation,visual:{active:true,anchor,steps:[{action:"click",when,expect:expectLamp}]},
        timeout_ms:["missing","covered","noop"].includes(kind)?1800:4200,interval_ms:75,stable:3},cwd);
      const end=now();tracking=false;await sleep(100);
      const elapsed=(name:string)=>events.find(e=>e.name===name)?.ms;
      const hit=elapsed("hit"),ready=elapsed("ready");
      console.log("SHAPE-WIN",JSON.stringify({kind,i,status:done.outcome,reason:done.reason,discovery:report.elapsed_ms,
        ms:+(end-start).toFixed(1),inclRead:+(end-begin).toFixed(1),reaction:hit!==undefined&&ready!==undefined?hit-ready:null,
        shots,walks,clicks,origin:{x:x+width/2,y:y+height/2},location:done.location,events,timeline:done.timeline?.events,attempts:done.action_attempts}));
      expect(blocked).toBe(false);expect(walks).toBe(0);expect(events.some(e=>e.name==="wrong")).toBe(false);
      expect(r.grantsAuthority(r.address(observation))).toBe(false);
      if(["normal","small","large","noop"].includes(kind)){
        expect(done.outcome).toBe(kind==="noop"?"timed_out":"verified");expect(clicks).toBe(1);
        expect(hit).toBeDefined();expect(ready).toBeDefined();expect(hit!).toBeGreaterThanOrEqual(ready!);
        expect(events.filter(e=>e.name==="hit")).toHaveLength(1);
        expect(done.location!.width).toBe(kind==="small"?48:kind==="large"?96:80);
        expect(done.action_attempts[0]).toMatchObject({requested_delivery:"foreground",observed_delivery:"foreground",outcome:"delivered"});
      }else{
        expect(["timed_out","stopped"]).toContain(done.outcome);expect(clicks).toBe(0);expect(hit).toBeUndefined();
        if(delayed){expect(done.phase).toBe("send");expect(done.outcome).toBe("stopped");}
      }
    }
  }finally{
    try{await r.closeAll();off();}finally{
      const owned=child as ChildProcess|undefined;
      if(owned?.pid&&owned.exitCode===null&&owned.signalCode===null){const exit=once(owned,"exit",{signal:AbortSignal.timeout(5000)});owned.kill();await exit;}
      await rm(cwd,{recursive:true,force:true,maxRetries:5});
    }
  }
},90000);
