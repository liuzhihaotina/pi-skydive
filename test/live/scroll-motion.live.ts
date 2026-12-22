import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir,mkdtemp,rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join,resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import {expect,test} from "vitest";
import { ComputerResources,requireComputerAddress as at } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { McpDriver } from "../../src/driver.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { computerAction } from "../../src/provider.ts";
import { scrollPlan } from "../../src/computer-tools.ts";

const listing=process.env.LIVE_LIST_NATIVE==="1";
const waking=process.env.LIVE_WAKE_NATIVE==="1";
const sensing=process.env.LIVE_SENSE_NATIVE==="1";
const shortcuts=process.env.LIVE_QUICK_NATIVE==="1";
const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && (process.env.LIVE_SCROLL_MOTION==="1" || shortcuts || sensing || listing || waking);
const quick=process.env.LIVE_MOTION_QUICK==="1";
// The native wheel and its capture id must target only the test form. The
// application writes its own signed displacement after painting the new list.
test.skipIf(!enabled)("SAFE: real posted wheel, cropped and full evidence, one dispatch only",async()=>{
  const rt=await findBundledRuntime(),human=new HumanStop(),mode=()=>"safe" as const;
  await mkdir(".tmp",{recursive:true});const cwd=await mkdtemp(resolve(".tmp/motion-"));
  const title=`Local motion ${Date.now()}`,exe=join(cwd,"ScrollWindow.exe");
  const driver=new McpDriver({command:rt.command,bundled:rt,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"Scroll evidence");
  driver.enableTakeover();expect(driver.takeover).toBeDefined();
  const s=new ComputerSession(driver,mode),r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const off=human.onStop(()=>{void r.revokeInput();});const raw=driver.call.bind(driver);
  let child:ChildProcess|undefined,hwnd=0,claimed=false,tracking=false,shots=0,walks=0,sends=0,latest:unknown,blocked=false;
  const events:string[]=[];
  let detents=1,centreX=380,centreY=240;
  driver.call=async(name,args,signal)=>{
    if(name==="list_apps")return {content:[],structuredContent:{apps:[{name:title,launch_path:"fixture:motion"}]}};
    if(name==="launch_app"){
      expect(child).toBeUndefined();expect(args).toEqual({launch_path:"fixture:motion"});
      child=spawn(exe,[title],{stdio:["pipe","pipe","ignore"]});
      const lines=createInterface({input:child.stdout!,crlfDelay:Infinity});
      const [ready]=await once(lines,"line",{signal:AbortSignal.timeout(9000)});
      const [tag,pid,id]=String(ready).split(" ");expect(tag).toBe("READY");expect(+pid).toBe(child.pid);hwnd=+id;expect(hwnd).toBeGreaterThan(0);
      lines.on("line",l=>events.push(l));return {content:[],structuredContent:{pid:child.pid}};
    }
    if(name==="list_windows"){
      if(!child)return {content:[],structuredContent:{windows:[]}};
      const rows=(await raw(name,{pid:child.pid},signal)).structuredContent!.windows as {pid:number;window_id:number}[];
      return {content:[],structuredContent:{windows:rows.filter(w=>w.pid===child!.pid&&w.window_id===hwnd)}};
    }
    const target=(args.target??args) as Record<string,unknown>;
    if(target.window_id!==hwnd || (name!=="release_window" && target.pid!==child?.pid) ||
       !["claim_window","release_window","get_window_state","get_window_control_state","scroll_at"].includes(name)){
      console.log('Motion fixture: unexpected operation or target',name);blocked=true;throw Error("Unexpected target or operation");
    }
    if(name==="scroll_at"){
      if(waking || !claimed || !tracking || (listing?sends>=8:sends>0) || human.stopped || !args.capture_id || args.capture_id!==latest ||
        args.delivery_mode!=="background" || args.unit!=="wheel_detents" || args.delta_x!==0 || Math.abs(Number(args.delta_y))!==detents ||
        args.x!==centreX || args.y!==centreY){
          console.log('Motion fixture: wheel rejected',{claimed,tracking,sends,stopped:human.stopped,fresh:latest===args.capture_id,
            mode:args.delivery_mode,dx:args.delta_x,dy:args.delta_y,detents,x:args.x,y:args.y});
          blocked=true;throw Error("Unexpected or repeated wheel");
        }
      sends++;
    }
    const res=await raw(name,args,signal);
    if(name==="get_window_state"){
      latest=res.structuredContent?.capture_id;
      if(shortcuts && tracking){
        const width=Number(res.structuredContent?.screenshot_width),height=Number(res.structuredContent?.screenshot_height);
        if(Math.abs(width-760)>2 || Math.abs(height-480)>2)throw Error("Unexpected test window geometry");
        centreX=Math.floor(width/2);centreY=Math.floor(height/2);
      }
      if(tracking){shots++;if(args.include_accessibility_tree!==false)walks++;}
    }
    if(name==="claim_window")claimed=res.structuredContent?.status==="claimed";
    return res;
  };
  try {
    await promisify(execFile)(join(process.env.SystemRoot!,"Microsoft.NET","Framework64","v4.0.30319","csc.exe"),
      ["/nologo","/target:winexe",`/out:${exe}`,resolve("test/fixtures/ScrollWindow.cs")],{windowsHide:true});
    await s.beginDesktopActivity(waking?"Observe color changes in a temporary test form":"Test a private painted list with background wheel input");
    const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open",app:title}));
    expect(opened.details).toMatchObject({mode:"safe",status:"observed",target:{pid:child!.pid,window_id:hwnd}});expect(claimed).toBe(true);
    const win=at("computer:window/"+opened.details.window_ref),viewport=at(win.source+"/centre");
    if(listing){
      r.enableLists();centreX=374;centreY=242;detents=3;
      if(process.env.LIVE_LIST_DIAG==="1"){
        const ink=(r as unknown as {ink:{read:import("../../src/vision-ocr.ts").ReadInk}}).ink;
        const read=ink.read;
        ink.read=async(...params)=>{const words=await read(...params);console.log("FIXTURE-INK",JSON.stringify(words.map(w=>w.text)));return words;};
      }
      const names=["Atlas","Maple","River","Cedar","Delta","Storm","Oak","Azure","Pine","Polar"];
      const teams=["Robotics","Vision","Data","Control","Speech","Platform","Planning"];
      const scenes=process.env.LIVE_LIST_FULL==="1"?["normal","duplicate","fraction","ignored","reverse","resize"]:["normal","ignored"];
      for(const scene of scenes){
        events.length=shots=walks=sends=0;child!.stdin!.write('list-'+scene+'\n');
        for(let i=0;i<120 && !events.length;i++)await sleep(10);
        expect(events).toEqual(['armed list-'+scene]);await sleep(110);
        const view=await r.read(win,cwd,["image"]);
        const observation=r.shorten('computer:observation/'+view!.details.observation_id);
        const spec={observation,language:"en-US",list:{within:{x:24,y:50,width:700,height:385},anchor:{x:11,y:2,width:225,height:32},
          stride_y:72,offset_y:5,limit:20,max_scrolls:8,detents,
          fields:[{key:"name",x:50,y:7,width:143,height:50},{key:"team",x:211,y:7,width:235,height:50},{key:"pay",x:484,y:7,width:136,height:50}]}};
        tracking=true;const answer=await r.scanList(spec,cwd);tracking=false;
        const {items,...data}=answer;
        console.log('LIST-WIN',JSON.stringify({scene,shots,walks,sends,events,...data,items}));
        expect(walks).toBe(0);expect(blocked).toBe(false);expect(human.stopped).toBe(false);
        expect(answer.wheels).toHaveLength(sends);expect(r.grantsAuthority(r.address(observation))).toBe(false);
        await expect(r.scanList(spec,cwd)).rejects.toThrow();
        if(["normal","duplicate","fraction"].includes(scene)){
          expect(answer.outcome).toBe("observed");expect(answer.rows).toBe(20);
          expect(items).toHaveLength(scene==="duplicate"?19:20);
          for(let i=0;i<20;i++){
            const key=scene==="duplicate"&&i===12?2:i;
            expect(items.find(v=>v.positions.includes(i+1))?.fields).toEqual({name:names[key%10],team:teams[key%7],pay:(25+key)+'K'});
          }
          expect(events).toHaveLength(sends*detents+1);
          expect(answer.wheels.every(v=>v.shift_px===(scene==="fraction"?183:216))).toBe(true);
        }else {
          expect(sends).toBe(1);expect(answer.effect).toBe('unknown');expect(answer.rows).toBeLessThanOrEqual(5);
          if(scene==="resize")expect(items).toEqual([]);
        }
      }
      return;
    }
    if(sensing || waking){
      let samples=0;
      const companion=driver.companion.bind(driver);
      driver.companion=()=>{
        const peer=companion()!;const read=peer.call.bind(peer);
        peer.call=async(name,args,signal)=>{
          if(name!=="get_window_state" || args.pid!==child!.pid || args.window_id!==hwnd || args.include_accessibility_tree!==false){blocked=true;throw Error("Unscoped monitor");}
          samples++;return read(name,args,signal);
        };return peer;
      };
      if(waking){
        const set=async(scene:string)=>{
          child!.stdin!.write('wake-'+scene+'\n');
          await expect.poll(()=>events.at(-1),{timeout:2000,interval:8}).toBe('armed wake-'+scene);
        };
        const box={x:138,y:128,width:40,height:32};
        for(const [i,mode] of ['warm','fixed','adaptive','adaptive','fixed','fixed','adaptive','other','ocr','timeout'].entries()){
          await set('gray');await sleep(100);samples=shots=walks=sends=0;tracking=true;
          const image=(await r.read(win,cwd,['image']))!,observation='computer:observation/'+image.details.observation_id;
          expect(image.details.status).toBe('observed');
          const start=performance.now();let change=0;
          const event=mode==='timeout'?Promise.resolve():sleep(mode==='warm'?620:1630).then(async()=>{
            if(human.stopped)return;
            await set(mode==='other'?'red':'green');change=performance.now();
          });
          const res=await r.until({action:'until',observation,signals:[{...box,color:'#00ff00'},{...box,color:'#ff0000'}],
            interval_ms:80,...(mode==='fixed'?{}:{idle_ms:320}),timeout_ms:mode==='timeout'?1250:5000,
            anchor:{x:29,y:66,width:30,height:24},...(mode==='ocr'?{readback:{signal:1,language:'en-US',x:246,y:115,width:130,height:48}}:{})},cwd);
          const end=performance.now();tracking=false;await event;
          console.log('WAKE-WIN',JSON.stringify({i,mode,shots,walks,sends,samples,paint:change?Math.round(change-start):null,
            latency:change?Math.round(end-change):null,elapsed:Math.round(end-start),...res}));
          expect(human.stopped).toBe(false);expect(blocked).toBe(false);expect(sends+walks).toBe(0);
          expect(r.grantsAuthority(at(observation))).toBe(false);expect(res.effect).toBe('not-applied');
          expect(res.outcome).toBe(mode==='timeout'?'timed_out':'observed');
          expect(res.signal).toBe(mode==='timeout'?undefined:mode==='other'?2:1);
          if(mode==='ocr')expect(res.text).toBe('Search');
        }
        return;
      }
      child!.stdin!.write("normal\n");await sleep(110);
      const image=await r.read(win,cwd,["image","sense"]);const id=image!.details.sense!.id;
      expect(image!.details.sense!.state).toBe("watching");await sleep(420);
      const prior=await r.sense({action:"status",id},cwd);expect(prior.stale).toBe(false);
      tracking=true;
      const done=await r.input(win,cwd,scrollPlan({window:win.source,x:380,y:240,delta_y:1,motion_only:true}));tracking=false;
      await sleep(90);console.log("SENSE-WHEEL",JSON.stringify({samples,sends,events,prior,status:done.details.status,report:done.details.sense,motion:done.details.scroll_motion}));
      expect(done.details.status).toBe("delivered");expect(done.details.scroll_motion?.verdict).toBe("matched");
      expect(done.details.sense?.state).toBe("checked");expect(sends).toBe(1);expect(blocked).toBe(false);
      expect(events).toEqual(["armed normal","wheel 1 66 -120"]);
      await expect(r.input(win,cwd,scrollPlan({window:win.source,delta_y:1,motion_only:true}))).rejects.toThrow(/retired/);
      return;
    }
    if(shortcuts){
      await r.endDesktopActivity("local");await r.finishTurn(false);
      const start=performance.now();const bound=await r.bindQuick(cwd,undefined,undefined,AbortSignal.timeout(5000));
      expect(bound.kind).toBe("window");console.log('QUICK-BIND',Math.round(performance.now()-start));
      for(let i=0;i<(quick?3:13);i++){
        events.length=shots=walks=sends=0;
        const scene=i===0?"warmup":"normal",dir=i%2?"up":"down",short=i%4<2;
        child!.stdin!.write(scene+"\n");for(let j=0;j<90&&!events.length;j++)await sleep(10);
        expect(events).toEqual(["armed "+scene]);await sleep(70);tracking=true;detents=short?1:2;
        const t=performance.now();const result=await r.runQuick(cwd,bound,dir,short,AbortSignal.timeout(5000));
        const ms=+(performance.now()-t).toFixed(1);tracking=false;await sleep(65);
        console.log('QUICK-WIN',JSON.stringify({i,dir,short,ms,detents,shots,walks,sends,events,status:result.status,px:result.amount}));
        expect(result.status).toBe("verified");expect(result.amount).toBe(66*detents);expect(result.unit).toBe('px');
        expect(blocked).toBe(false);expect(human.stopped).toBe(false);expect(walks).toBe(0);expect(sends).toBe(1);
        // One driver request posts one wheel message per detent.
        const sign=dir==="down"?1:-1;
        expect(events).toEqual(["armed "+scene,...Array.from({length:detents},(_,n)=>`wheel ${n+1} ${sign*66*(n+1)} ${-120*sign}`)]);
      }
      return;
    }
    const n=quick?2:7;
    const trials=Array.from({length:n},(_,i)=>(i%2?[false,true]:[true,false]).map(compact=>({scene:"normal",compact,i,dy:i%2?-1:1,scoped:i%3===2}))).flat();
    for(const scene of ["reverse","ignored","repeat","flash"])trials.push({scene,compact:true,i:n,dy:1,scoped:false});
    let made=false;
    for(const trial of trials){
      const {scene,compact,dy,scoped}=trial;
      events.length=shots=walks=sends=0;child!.stdin!.write(scene+"\n");
      for(let j=0;j<90&&!events.length;j++)await sleep(10);
      expect(events).toEqual(["armed "+scene]);await sleep(95);
      const before=performance.now();
      const view=(await r.read(win,cwd,["image",'capture:{"maxLongEdge":960,"scale":1}']))!;
      expect(view.details.captured).toEqual({image:true,ui:false});
      if(scoped && !made){await r.view(viewport,cwd,{x:70,y:50,width:620,height:380});made=true;}
      const address=scoped?viewport:win;
      tracking=true;const start=performance.now();
      const act=await computerAction(r,address.source,"scroll",()=>address,async a=>r.input(a,cwd,scrollPlan({window:a.source,
        x:scoped?310:380,y:scoped?190:240,delta_y:dy,motion_only:compact})));
      const end=performance.now();tracking=false;await sleep(60);
      const images="images" in act ? act.images??[]:[];
      const record={...trial,ms:+(end-start).toFixed(1),inclRead:+(end-before).toFixed(1),shots,walks,sends,events,
        status:act.script.outcome,code:act.script.code,motion:act.script.scroll_motion,effect:act.script.effect,images:images.length,
        bytes:images.reduce((sum,x)=>sum+Buffer.byteLength(x.data,"base64"),0),summaryBytes:Buffer.byteLength(act.summary),stopped:human.stopped};
      console.log("MOTION-WIN",JSON.stringify(record));
      expect(blocked).toBe(false);expect(human.stopped).toBe(false);expect(sends).toBe(1);expect(walks).toBe(0);
      expect(record.status).toBe("delivered");expect(events).toHaveLength(2);
      const expected=scene==="normal"?66*dy:scene==="reverse"?-66:scene==="repeat"?23:0;
      expect(events[1]).toBe(`wheel 1 ${expected} ${-120*dy}`);
      expect(record.motion?.verdict).toBe(scene==="normal"?"matched":scene==="reverse"?"opposite":"unconfirmed");
      if(scene==="normal"){
        expect(record.motion?.displacement_px).toBe(66);expect(record.motion?.space).toBe(scoped?"viewport":"window");
        if(compact)expect(record.bytes).toBe(0);else expect(record.bytes).toBeGreaterThan(0);
      }else expect(record.effect).toBe("unknown");
    }
    // Force only a stale baseline, never a synthetic system key or mouse move. The
    // peer still obtains a real Windows input stamp and the driver rejects any send.
    const prior=await r.read(win,cwd,["image"]);
    const observation=at("computer:observation/"+prior!.details.observation_id);
    driver.takeover!.reset();driver.takeover!.arm(0);
    events.length=0;sends=0;
    const denied=await r.input(win,cwd,scrollPlan({window:win.source,delta_y:1,motion_only:true}));
    expect(denied.details.status).toBe("refused");expect(human.takeover).toBe(true);
    expect(r.grantsAuthority(observation)).toBe(false);expect(blocked).toBe(false);expect(sends).toBe(0);
    expect(events).toEqual([]);
    console.log("MOTION-STOP",JSON.stringify({staleBaseline:true,status:denied.details.status,sends,retired:!r.grantsAuthority(observation),stopped:human.stopped}));
  }finally{
    try{await r.closeAll();off();}finally{
      const owned=child as ChildProcess|undefined;
      if(owned?.pid&&owned.exitCode===null&&owned.signalCode===null){const exit=once(owned,"exit",{signal:AbortSignal.timeout(5000)});owned.kill();await exit;}
      await rm(cwd,{recursive:true,force:true,maxRetries:5});
    }
  }
},95000);
