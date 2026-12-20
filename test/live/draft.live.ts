import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as address } from "../../src/computer-resources.ts";
import { clickPlan, typePlan } from "../../src/computer-tools.ts";
import { McpDriver } from "../../src/driver.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { ComputerSession } from "../../src/session.ts";
import { cases } from "../fixtures/draft-cases.ts";

const enabled = process.platform === "win32" && process.env.LIVE_MACHINE === "local" && process.env.LIVE_DRAFT === "1";
const original = "用模拟数据做一页机器人抓取看板：方块成功18次共20次，圆柱成功21次共30次，球成功9次共10次。列出各组成功率、合并成功率、最弱组和一条改进建议。深色横条图。只在本次新任务目录新建一个离线文件grasp5893.html，内嵌样式，不用脚本，不联网，不读其他文件。完成后简短回复总成功率和最弱组。";
const mixed = "WPS E2E | 中文输入验证 662212";
const now = () => Math.round(performance.now() * 10) / 10;
test.skipIf(!enabled)("local SAFE Windows text integrity, one-shot correction, file and UI evidence", async () => {
  const runtime = await findBundledRuntime(), mode = () => "safe" as const, human = new HumanStop();
  await mkdir(".tmp", {recursive:true}); const cwd = await mkdtemp(resolve(".tmp/live-draft-"));
  const title = `Local draft lab ${Date.now()}`, exe = join(cwd,"DraftWindow.exe");
  const d = new McpDriver({command:runtime.command, bundled:runtime, runtime:"windows-desktop", escapeStop:true},undefined,undefined,human,()=>"Draft lab");
  const s = new ComputerSession(d, mode), r = new ComputerResources(async()=>s, ()=>s.close(),undefined,undefined,mode,true);
  const off = human.onStop(()=>{void r.cancelFlows();}), call = d.call.bind(d);
  let proc: ChildProcess | undefined, hwnd=0, held=false, actual="", walks=0, shots=0, drops=0;
  const diagnostics = process.env.LIVE_DRAFT_PROBE==="1", matrix=process.env.LIVE_AUTO_DRAFT==="1";
  let stats="";
  const guard=d.flowWindowReady.bind(d);
  if(diagnostics)d.flowWindowReady=async(t,id)=>{const b=await guard(t,id);if(!b)console.log("lab guard rejected",(await call("list_windows",{pid:t.pid})).structuredContent?.windows);return b;};
  const sent:string[]=[], events: {name:string; t:number}[]=[];
  d.call = async (name,args,signal) => {
    if (name === "list_apps") return {content:[],structuredContent:{apps:[{name:title, launch_path:"fixture:Draft"}]}};
    if (name === "launch_app") {
      expect(args).toEqual({launch_path:"fixture:Draft"});expect(proc).toBeUndefined();
      proc=spawn(exe,[title,matrix||process.env.LIVE_DRAFT_IME==="inherit"?"inherit":"plain",diagnostics?"probe":"",matrix?"matrix":""],{stdio:["ignore","pipe","ignore"]});
      const lines=createInterface({input:proc.stdout!,crlfDelay:Infinity});
      const [ready]=await once(lines,"line",{signal:AbortSignal.timeout(8000)});
      const [tag,pid,id]=String(ready).split(" ");expect(tag).toBe("READY");expect(Number(pid)).toBe(proc.pid);hwnd=Number(id);expect(hwnd).toBeGreaterThan(0);
      lines.on("line",line=>{
        if (line.startsWith("STATS ")) stats=line;
        else if (line.startsWith("TEXT ")) actual=Buffer.from(line.slice(5),"base64").toString("utf8");
        else if(line==="DROP")drops++;else events.push({name:line,t:now()});
      });
      return {content:[],structuredContent:{pid:proc.pid}};
    }
    if (name === "list_windows") {
      if (!proc) return {content:[],structuredContent:{windows:[]}};
      const rows=(await call(name,{pid:proc.pid},signal)).structuredContent!.windows as {pid:number}[];
      return {content:[],structuredContent:{windows:rows.filter(w=>w.pid===proc!.pid)}};
    }
    expect(["claim_window","release_window","get_window_state","semantic_action","get_window_control_state","manage_window","type_text","click"]).toContain(name);
    if(name==="click") {expect(held&&!human.stopped&&args.uia_only===true&&!!args.element_token).toBe(true);expect(args.delivery_mode).toBe("background");}
    const target=(args.target??args) as Record<string,unknown>;
    expect(target.window_id).toBe(hwnd);if(name!=="release_window")expect(target.pid).toBe(proc!.pid);
    if(name==="get_window_state") {walks++; if(args.include_screenshot!==false)shots++;}
    if(name==="type_text"||name==="semantic_action"||name==="manage_window") {
      expect(held&&!human.stopped).toBe(true);
      if(name==="type_text"){expect(args.delivery_mode).toBe("foreground");expect([0,2]).toContain(args.delay_ms);}
      else if(name==="manage_window")expect(args.operation).toBe("focus");
      else expect(["invoke","set_value"]).toContain(args.operation);
      sent.push(name==="type_text"?`type:${args.delay_ms}`:String(args.operation));
    }
    const x=await call(name,args,signal);
    if(name==="claim_window")held=x.structuredContent?.status==="claimed";
    if(x.isError)console.log("lab driver",name,x.structuredContent?.code);
    if(name==="type_text"&&diagnostics)console.log("lab native",x.structuredContent?.summary,x.structuredContent?.route,x.structuredContent?.effect,x.structuredContent?.delivery);
    if(name==="get_window_state"&&diagnostics&&actual)console.log("post walk",x.structuredContent?.elements_complete,x.structuredContent?.element_count,x.structuredContent?.window_title);
    return x;
  };
  try {
    await promisify(execFile)(join(process.env.SystemRoot!,"Microsoft.NET","Framework64","v4.0.30319","csc.exe"),
      ["/nologo","/target:winexe",`/out:${exe}`,resolve("test/fixtures/DraftWindow.cs")],{windowsHide:true});
    await s.beginDesktopActivity("Check text and output events in a disposable local form");
    const opened=await r.perform(address("computer:machine/local"),cwd,JSON.stringify({action:"open",app:title}));
    expect(opened.details.status).toBe("observed");expect(held).toBe(true);
    const win=address("computer:window/"+opened.details.window_ref);
    const read=async()=>{const view=(await r.read(win,cwd,["ui"]))!;expect(view.details.status).toBe("observed");
      const elements=view.details.ui!.elements,field=elements.find(e=>e.automation_id==="DraftInput")!;
      return {elements,field,observation:r.shorten("computer:observation/"+view.details.observation_id)};};
    const click=async(id:string)=>{const view=await read(), button=view.elements.find(e=>e.automation_id===id)!;
      const x=await r.input(win,cwd,clickPlan({window:win.source,target:button.hint}));
      if(x.details.status!=="delivered")console.log("Fixture click",x.content[0]);expect(x.details.status).toBe("delivered");};
    const st=(await r.read(win,cwd,["state"]))!;
    if(!(st.details.state?.state as {foreground_at_target?:boolean})?.foreground_at_target){
      const focused=await r.manageWindow(win,cwd,{action:"focus"});expect(focused.details.status).toBe("delivered");
    }
    if (matrix) {
      const failures:string[]=[];
      for(const [control,reset] of [["DraftInput","ResetDraft"],["Multi","NewMulti"],["Rich","NewRich"]]) {
        for (const [label,text] of cases) {
          await click(reset);
          const begin=now(), view=await read(), field=view.elements.find(e=>e.automation_id===control)!;
          expect(field.focused).toBe(true);
          sent.length=shots=walks=0;actual="";
          const t=now(), receipt=await r.draft({action:"auto",observation:view.observation,target:field.hint,text},cwd), end=now();
          await delay(35);
          const exact=actual.replace(/\r\n/g,"\n")===text;
          const expected=label==="lines"&&control==="DraftInput"?"refused":"verified";
          console.log("WIN-DRAFT",JSON.stringify({control,label,units:text.length,route:receipt.route,status:receipt.outcome,actual:actual.length,exact,ms:+(end-t).toFixed(1),inclRead:+(end-begin).toFixed(1),sent,shots,walks,reason:receipt.reason}));
          if(receipt.outcome!==expected||expected==="verified"&&!exact)failures.push(`${control}:${label}`);
          if(receipt.outcome==="unknown") throw Error("Unexpected uncertain input. No replay.");
          expect(sent).toHaveLength(expected==="refused"?0:1);expect(shots).toBe(0);
          if (expected==="verified" && (label==="task" || label==="lines")) {
            const after=await read(), target=after.elements.find(e=>e.automation_id===control)!.hint;
            const check=await r.draft({action:"check",observation:after.observation,target,text},cwd);
            expect(check.outcome).toBe("verified");expect(check.action_attempts).toHaveLength(0);
            const fresh=await read();
            const other=await r.draft({action:"auto",observation:fresh.observation,target:fresh.elements.find(e=>e.automation_id===control)!.hint,text:"never replace existing content"},cwd);
            expect(other.outcome).toBe("refused");expect(other.action_attempts).toHaveLength(0);expect(actual.replace(/\r\n/g,"\n")).toBe(text);
          }
        }
      }
      expect(failures).toEqual([]);expect(events).toHaveLength(0);return;
    }
    const run=async(route:string,text:string,i:number)=>{
      await click("ResetDraft"); expect(actual).toBe("");
      const {field,observation}=await read();expect(field.focused).toBe(true);expect(field.password).toBe(false);
      sent.length=walks=shots=0;
      const start=now();let outcome:string,detail:unknown;
      const legacy = route==="paced" || route==="batch" || route==="value";
      if (legacy) {
        const result=await r.input(win,cwd,typePlan(route==="value"?{window:win.source,target:field.hint,text,replace:true}:{window:win.source,foreground:true,text,delay_ms:route==="batch"?0:2}));
        expect(result.details.status).toBe("delivered");
        const after=await read();outcome=after.field.value===text?"verified":"mismatch";
      } else {
        const result=await r.draft({action:route==="fill"?"fill":"type",observation,target:field.hint,text,...(route==="repair"?{repair:true}:{})},cwd);
        outcome=result.outcome;detail=result;
      }
      const elapsed=+(now()-start).toFixed(1);
      const row={route,i,units:text.length,outcome,elapsed,walks,shots,sent:[...sent],actual:actual.length,exact:actual===text,drops};
      console.log("DRAFT",JSON.stringify(row));
      if(outcome!=="verified")console.log("diagnostics",JSON.stringify(detail));
      expect(row.exact).toBe(true);expect(outcome).toBe("verified");
      if(!legacy)expect(shots).toBe(0);
      expect(sent.length).toBe(route==="repair"?2:1);
    };
    expect(original.length).toBe(150);
    if(process.env.LIVE_DRAFT_PROBE==="1") {
      await click("ResetDraft");const view=await read();expect(view.field.focused).toBe(true);
      const probeText=process.env.LIVE_DRAFT_SHORT==="1"?mixed:original;
      const route=process.env.LIVE_DRAFT_ROUTE??"type";
      const begin=now();
      const result=route==="paced" ? {outcome:(await r.input(win,cwd,typePlan({window:win.source,foreground:true,text:probeText,delay_ms:2}))).details.status}
        :await r.draft({action:route,observation:view.observation,target:view.field.hint,text:probeText,
          ...(route==="type"?{repair:process.env.LIVE_DRAFT_REPAIR==="1"}:{})},cwd);
      const elapsed=+(now()-begin).toFixed(1);
      await delay(650);const after=await read();console.log("lab probe",JSON.stringify({ime:process.env.LIVE_DRAFT_IME,route,elapsed,result,expected:probeText.length,actual:actual.length,exact:actual===probeText,uia:after.field.value?.length,match:after.field.value===actual,focus:after.field.focused,exactPrefix:probeText.startsWith(actual),stats}));
      expect(after.field.value).toBe(actual);
      if(route!=="paced")expect(result.outcome==="verified").toBe(actual===probeText);
      if(route==="fill")expect(actual).toBe(probeText);
      return;
    }
    const routes=["paced","batch","type","value","fill"];
    const rounds=process.env.LIVE_DRAFT_PROFILE==="1"?6:1;
    for(let i=-1;i<rounds;i++)for(const route of (i%2?[...routes].reverse():routes))await run(route,original,i);
    await run("fill",mixed,0);await run("type",mixed,0);
    await click("DropOne");await run("repair",original,0);expect(drops).toBe(1);
    const before=await read(),start=now();
    const watch=await r.output({action:"start",observation:before.observation,file:"report.html",contains:["48/60 = 80%"],
      ui:{role:"Text",label:"Report ready",test_id:"JobState"},timeout_ms:7000},cwd);
    console.log("ARM",JSON.stringify(watch));expect(watch.outcome).toBe("running");
    const make=before.elements.find(e=>e.automation_id==="MakeReport")!;
    const action=await r.input(win,cwd,clickPlan({window:win.source,target:make.hint}));expect(action.details.status).toBe("delivered");
    const done=await r.output({action:"wait",id:watch.id},cwd);
    console.log("OUTPUT",JSON.stringify({done,events:events.map(e=>[e.name,Math.round(e.t-start)])}));
    expect(done.outcome).toBe("verified");expect(done.file_ready_ms!).toBeLessThan(done.ui_ready_ms!);
    expect(done.file_ready_ms!).toBeGreaterThanOrEqual(events[2].t-start-50);
    expect(await readFile(join(cwd,"report.html"),"utf8")).toBe("<html><p>48/60 = 80%</p></html>");
    expect(events.map(e=>e.name)).toEqual(["START","PART","FILE","DONE"]);
  } finally {
    try {await r.closeAll();off();}
    finally {
      const child=proc as ChildProcess|undefined;
      if(child?.pid&&child.exitCode===null&&child.signalCode===null){const exited=once(child,"exit",{signal:AbortSignal.timeout(5000)});child.kill();await exited;}
      await rm(cwd,{recursive:true,force:true,maxRetries:4});
    }
  }
},110000);
