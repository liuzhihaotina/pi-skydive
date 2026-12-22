import {setTimeout as sleep} from "node:timers/promises";
import sharp from "sharp";
import {expect,test,vi} from "vitest";
import {VisualSense,senseRequest,type SenseGrab,type SensePlan} from "../src/visual-sense.ts";
import {ComputerResources,requireComputerAddress as at} from "../src/computer-resources.ts";
import {ComputerSession,type Driver,type DriverResult} from "../src/session.ts";
import {HumanStop} from "../src/human-stop.ts";
import {DesktopTakeover} from "../src/desktop-takeover.ts";
import {DesktopActivity} from "../src/desktop-activity.ts";
import {VisualSettings} from "../src/native-visuals.ts";
import {VisualHistory} from "../src/visual-history.ts";
import {VisualProgress} from "../src/visual-progress.ts";
import {clickPlan,pressPlan,scrollPlan} from "../src/computer-tools.ts";

const start={action:"start",observation:"computer:observation/o-demo"};
const rect={x:10,y:10,width:24,height:30},green={...rect,color:"#00ff00"};
const plan:SensePlan={observation:start.observation,interval:60,timeout:3000};
const size={width:128,height:96};
const png=(color="black",r=rect)=>sharp({create:{...size,channels:3,background:"black"}}).composite([
  {input:{create:{width:r.width,height:r.height,channels:3,background:color}},left:r.x,top:r.y},
]).png().toBuffer();
const [a,b]=await Promise.all([png(),png("lime")]);
const prepare=(options:Partial<SensePlan>={})=>VisualSense.prepare({...plan,...options},a,"original");
function samples(...images:Buffer[]){
  let i=0;
  return vi.fn<SenseGrab>((sink)=>sink.sample(images[Math.min(i,images.length-1)],`fresh-${++i}`));
}

test.each([{id:"a"},{after:2},{regions:[]},{regions:Array(5).fill(rect)},{regions:[{...rect,x:-1}]},{regions:[{...rect,width:1025}]},
  {ready:{...green,color:"green"}},{ready:{...green,press:"x"}},{interval_ms:59},{interval_ms:1001},{timeout_ms:499},
  {interval_ms:300,timeout_ms:600},{timeout_ms:30001},{action:"status"},{action:"click"},{observation:""},{foreground:true},{steps:[]}])(
  "reject ambiguous, excessive or active sensor requests: %j",patch=>expect(()=>senseRequest({...start,...patch})).toThrow());
test.each(["wait","status","stop"])("%s takes only a sensor id and optional cursor",action=>{
  expect(senseRequest({action,id:"id1"})).toEqual({action,id:"id1",after:0});
  expect(()=>senseRequest({action,id:"id1",regions:[rect]})).toThrow();
  expect(()=>senseRequest({action,id:"id1",after:-1})).toThrow();
});
test("copy bounds, reject old cues and off-screen areas before arming",async()=>{
  const input={...start,regions:[{...rect}]};const copy=senseRequest(input);input.regions[0].x=55;
  expect(copy).toMatchObject({regions:[rect],timeout:15000,interval:100});
  await expect(prepare({regions:[{...rect,x:118}]})).rejects.toThrow();
  await expect(prepare({ready:{...green,color:"#000000"}})).rejects.toThrow();
  await expect(VisualSense.prepare(plan,Buffer.alloc(15),"o")).rejects.toThrow();
});
test("tile discovery catches a one-frame change; even a complete return never re-arms the plan",async()=>{
  const s=await prepare();const read=samples(b,a,a);await s.arm(read);await s.wait();
  expect(s.report().events.map(e=>e.kind)).toEqual(["changed","returned","settled"]);
  expect(s.report().events[0].box).toEqual({x:0,y:0,width:64,height:64});
  const fresh=samples(a);expect(await s.check(fresh)).toBe(false);expect(fresh).not.toHaveBeenCalled();
  expect(s.report()).toMatchObject({stale:true,state:"stopped",settled:true});
});
test.each(["out-of-region","one pixel","caret","low contrast","raw resize loss"])("%s is quiet but invalidates the whole plan",async reason=>{
  const s=await prepare({regions:reason==="out-of-region"?[rect]:undefined});
  const f=reason==="raw resize loss"?a:await png(reason==="low contrast"?"#181818":"white",
    reason==="caret"?{...rect,width:3,height:52}:reason==="one pixel"?{...rect,width:1,height:1}:reason==="out-of-region"?{...rect,x:80}:rect);
  await s.arm(sink=>sink.sample(f,"sample",reason==="raw resize loss"));
  expect(s.report()).toMatchObject({events:[],stale:true});expect(await s.check(samples(a))).toBe(false);
});
test("a color cue needs two consecutive frames and can disappear; return is not business confirmation",async()=>{
  const s=await prepare({ready:green});
  await s.arm(samples(b,a,b,b,a,a));expect(s.report().ready_now).toBe(false);
  await s.wait();expect(s.report()).toMatchObject({ready_now:true,ready_seen:true,stale:true});
  await vi.waitFor(()=>expect(s.report().events.some(e=>e.kind==="cue-lost")).toBe(true));
  await s.close();expect(s.report()).toMatchObject({ready_now:false,ready_seen:true});
  expect(s.report().events.filter(e=>e.kind==="cue")).toHaveLength(1);
});
test("bounded numeric journal: changes, loss, cursor and immutable reports without pixels or frame ids",async()=>{
  const s=await prepare();
  for(let i=0;i<20;i++)await s.sample(i%2?a:b,`internal-${i}`);
  const r=s.report();expect(r.events).toHaveLength(12);expect(r).toMatchObject({dropped:8,latest:20,frames:20});
  expect(JSON.stringify(r)).not.toMatch(/data:image|base64|internal-|original|lime|Buffer/);
  r.events.at(-1)!.box.x=512;expect(s.report(19).events[0].box.x).toBe(0);expect(s.report(20).events).toEqual([]);
  await s.close();expect((await s.sample(a,"late")).state).toBe("stop");
});
test("provider count excludes a capture straddling a request or retry boundary",async()=>{
  const s=await prepare();s.providerPhase(1);
  await s.arm(async sink=>{s.providerPhase(2);return sink.identical("first");});
  expect(s.report().provider_frames).toBe(0);
  expect(await s.check(sink=>sink.identical("final"))).toBe(true);
  expect(s.report()).toMatchObject({frames:2,provider_frames:1,identical_png:2,state:"checked",stale:false});
  expect(await s.check(samples(a))).toBe(false);
});
test.each(["invalid","new size","duplicate","baseline","source stop","missing","throw","late","changed","abort"])("%s at final comparison is never accepted",async kind=>{
  const s=await prepare();await s.arm(samples(a));const cancel=new AbortController();
  const check:SenseGrab=async sink=>{
    if(kind==="throw")throw Error("fixture");
    if(kind==="invalid")return sink.sample(Buffer.from("x"),"bad");
    if(kind==="new size")return sink.sample(await sharp(a).resize(60,50).png().toBuffer(),"size");
    if(kind==="source stop")return {state:"stop"};
    if(kind==="missing")return {state:"pending"};
    if(kind==="duplicate" || kind==="baseline")return sink.identical(kind==="duplicate"?"fresh-1":"original");
    if(kind==="late")await sleep(275);
    if(kind==="abort")cancel.abort();
    return sink.sample(kind==="changed"?b:a,"new");
  };
  expect(await s.check(check,cancel.signal)).toBe(false);expect(s.report().stale).toBe(true);
});
test("wait expires without polling, no second screenshot is queued and a late callback cannot revive the sensor",async()=>{
  const s=await prepare({timeout:500});let late!:()=>Promise<unknown>;
  const grab=vi.fn<SenseGrab>((sink,signal)=>new Promise(resolve=>{
    late=()=>sink.sample(a,"late");signal.addEventListener("abort",()=>resolve({state:"stop"}),{once:true});
  }));
  await s.arm(grab);await s.wait();await late();expect(grab).toHaveBeenCalledOnce();
  expect(s.report()).toMatchObject({state:"expired",frames:0,stale:true});
});
test("waiting is exclusive; revoking a pending request cancels sampling",async()=>{
  const s=await prepare();await s.arm(samples(a));const c=new AbortController(),wait=s.wait(c.signal);
  await expect(s.wait()).rejects.toThrow();expect(await s.check(samples(a))).toBe(false);c.abort();await wait;
  expect(s.report().state).toBe("interrupted");await s.close();
});

// Real admission, session queue, observation registry and cancellation. Only the native driver is fake.
async function fixture(guarded=true,fast=true){
  const human=new HumanStop(),cwd="/synthetic",target={pid:730,window_id:720};
  const cfg={mode:"safe" as "safe"|"yolo",active:false,fresh:0,live:true,tick:12,layout:0,pixels:a};
  const mode=()=>cfg.mode;
  const ok=(structuredContent:Record<string,unknown>):DriverResult=>({content:[],structuredContent});
  const frame=(peer=false):DriverResult=>({content:[{type:"image",mimeType:"image/png",data:(peer?cfg.pixels:a).toString("base64")}],
    structuredContent:{...target,window_title:"Chart",window_bounds:{x:peer?cfg.layout:0,y:10,...size},capture_id:"c"+(++cfg.fresh),
      screenshot_width:size.width,screenshot_height:size.height,elements:[],elements_complete:true,
      virtual_desktop:{desktop_id:"11111111-2222-3333-4444-555555555555",on_current_desktop:true,sampled_at_unix_ms:100,on_current_desktop_error:null,desktop_id_error:null}}});
  const peer:Driver={identity:async()=>"peer",close:vi.fn(async()=>{}),call:vi.fn<Driver["call"]>(async()=>frame(true))};
  const driver:Driver={platform:"windows",windowClaims:true,identity:async()=>"life",flowWindowReady:async()=>cfg.live,
    get inputStopped(){return human.stopped;},takeover:guarded?new DesktopTakeover(human,async()=>cfg.tick):undefined,
    companion:()=>peer,close:async()=>{},call:vi.fn<Driver["call"]>(async name=>{
      if(name==="list_apps")return ok({apps:[{name:"Chart",launch_path:"fixture"}]});
      if(name==="list_windows")return ok({windows:cfg.active?[target]:[]});
      if(name==="launch_app"){cfg.active=true;return ok({pid:target.pid});}
      if(name==="claim_window")return ok({status:"claimed"});
      if(name==="release_window")return ok({status:"released"});
      if(name==="get_window_state")return frame();
      throw Error("No input expected");
    })};
  const session=new ComputerSession(driver,mode),r=new ComputerResources(async()=>session,()=>session.close(),undefined,undefined,mode,fast);
  human.onStop(()=>{void r.revokeInput();});
  const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open",app:"Chart"}));
  const win=at("computer:window/"+opened.details.window_ref);
  const read=async()=>{const res=(await r.read(win,cwd,["image"]))!;return r.shorten("computer:observation/"+res.details.observation_id);};
  const observation=await read();vi.mocked(driver.call).mockClear();
  const arm=()=>r.sense({...start,observation},cwd);
  const scroll=()=>r.input(win,cwd,scrollPlan({window:win.source,motion_only:true,delta_y:1,x:20,y:20}));
  return {cfg,human,cwd,driver,peer,r,win,observation,read,arm,scroll};
}

test.each(["compact","ordinary","click"])("a fresh read after unresolved wheel motion cannot replay through %s",async kind=>{
  const f=await fixture(),activity=new DesktopActivity(new VisualSettings(),()=>"chart",f.human);
  activity.attach({send:async()=>true});await activity.begin("Check a static fixture");
  f.driver.desktopActivity=activity;
  Object.assign(f.driver,{coordinateScroll:true});
  const original=f.driver.call;let wheels=0,other=0;
  f.driver.call=async(name,args,signal)=>{
    if(name==="scroll_at"){
      wheels++;
      return {content:[],structuredContent:{attempted:true,delivered:true,attempted_axes:["y"],delivered_axes:["y"],
        pointer_attempted:false,pointer_delivered:false,pointer_changed:false,pointer_at_target:null,foreground_changed:false,foreground_at_target:null,
        delta_x:0,delta_y:args.delta_y,unit:"wheel_detents",delivery_mode:"background",route:"posted",effect:"unverifiable"}};
    }
    if(!["get_window_state","release_window"].includes(name))other++;
    return original(name,args,signal);
  };
  f.r.progress=new VisualProgress();f.r.progress.begin();
  try{
    const first=await f.scroll();expect(first.details.status).toBe("delivered");expect(first.details.scroll_motion?.verdict).toBe("unconfirmed");
    expect(wheels).toBe(1);const id=await f.read();f.r.progress.begin();
    const result=kind==="compact"?await f.scroll():await f.r.input(f.win,f.cwd,kind==="click"?
      clickPlan({window:f.win.source,x:25,y:25}):scrollPlan({window:f.win.source,delta_y:1}));
    expect(result.details).toMatchObject({status:"refused",state:{code:"visual_progress_uncertain"},action_attempts:[]});
    expect(f.r.grantsAuthority(f.r.address(id))).toBe(false);expect(wheels).toBe(1);expect(other).toBe(0);
  }finally{await f.r.closeAll();}
});
test.each(["ok","cancel","mode","activity","revoke","human","clock","geometry","permission","retired","guard","deadline"])("one-shot until spends the view and cannot be used for later input: %s",async kind=>{
  const f=await fixture(),activity=new DesktopActivity(new VisualSettings(),()=>"chart",f.human);
  activity.attach({send:async()=>true});await activity.begin("Check a private color");
  f.driver.desktopActivity=activity;
  const ctrl=new AbortController(),args={action:"until",observation:f.observation,signals:[green],interval_ms:60,timeout_ms:kind==="deadline"?520:2400};
  try{
    if(kind==="retired"){await f.read();await expect(f.r.until(args,f.cwd)).rejects.toThrow();return;}
    if(kind==="guard"){await f.arm();await expect(f.r.until(args,f.cwd)).rejects.toThrow();return;}
    if(kind==="clock")f.driver.takeover?.arm(f.cfg.tick);
    const pending=f.r.until(args,f.cwd,ctrl.signal);
    await vi.waitFor(()=>expect(f.peer.call).toHaveBeenCalled());
    await expect(f.r.until(args,f.cwd)).rejects.toThrow();
    await expect(f.scroll()).rejects.toThrow();await expect(f.arm()).rejects.toThrow();
    if(kind==="cancel")ctrl.abort();
    if(kind==="mode")f.cfg.mode="yolo";
    if(kind==="revoke")await f.r.revokeInput();
    if(kind==="activity")await activity.end("completed");
    if(kind==="human")f.human.stop();
    if(kind==="clock")f.cfg.tick++;
    if(kind==="geometry")f.cfg.layout++;
    if(kind==="permission")f.cfg.live=false;
    if(kind!=="deadline")f.cfg.pixels=b;
    const report=await pending;
    expect(report.effect).toBe("not-applied");
    if(kind==="ok")expect(report).toMatchObject({outcome:"observed",signal:1});
    else {expect(report.outcome).not.toBe("observed");expect(report.signal).toBeUndefined();}
    if(kind==="deadline")expect(report.outcome).toBe("timed_out");
    if(kind==="clock" || kind==="human"){expect(f.human.stopped).toBe(true);expect(report.reason).toMatch(/human_stop/);}
    expect(f.r.grantsAuthority(f.r.address(f.observation))).toBe(false);
    await expect(f.scroll()).rejects.toThrow(/retired/);
    expect(f.driver.call).not.toHaveBeenCalled();
    if(kind==="ok")expect(await f.read()).not.toBe(f.observation);
  }finally{ctrl.abort();await f.r.closeAll();}
});
test.each(["unguarded","fast off","no activity","previous stop","yolo","mixed view","full","cancelled","page hints","remote"])("no unscoped visual wait: %s",async kind=>{
  const f=await fixture(kind!=="unguarded",kind!=="fast off"),activity=new DesktopActivity(new VisualSettings(),()=>"chart",f.human);
  activity.attach({send:async()=>true});if(kind!=="no activity")await activity.begin("Observe a chart");
  f.driver.desktopActivity=activity;
  try{
    if(kind==="yolo")f.cfg.mode="yolo";if(kind==="previous stop")f.human.stop();
    let observation=f.observation;
    if(kind==="full")observation="computer:observation/"+(await f.r.read(f.win,f.cwd,["full"]))!.details.observation_id;
    if(kind==="remote")observation="computer:machine/lab/display/primary";
    await expect(f.r.until({action:"until",observation,signals:[green],timeout_ms:900,
      ...(kind==="page hints"?{page_events:true,idle_ms:200}:kind==="mixed view"?{after:0}:{})},f.cwd,
      kind==="cancelled"?AbortSignal.abort():undefined)).rejects.toThrow();
    expect(f.peer.call).not.toHaveBeenCalled();
  }finally{await f.r.closeAll();}
});
test.each(["ordinary","off","unguarded","not active","new view","release","stopped","mode","full","stale alias","viewport","popup","sense"])("history provenance is limited to current local SAFE image reads: %s",async kind=>{
  const f=await fixture(kind!=="unguarded"),activity=new DesktopActivity(new VisualSettings(),()=>"chart",f.human);
  try{
    activity.attach({send:async()=>true});
    if(kind!=="not active")await activity.begin("Read local chart");
    f.driver.desktopActivity=activity;
    f.r.history=new VisualHistory(kind==="off"?"off":"exact");
    const v=(await f.r.read(f.win,f.cwd,kind==="full"?["full"]:kind==="sense"?["image","sense"]:["image"]))!.details;
    if(kind==="new view")await f.read();
    if(kind==="release")await f.r.claim(f.win,f.cwd,false);
    if(kind==="mode")f.cfg.mode="yolo";
    if(kind==="stopped")f.human.stop();
    if(kind==="viewport")v.viewport={} as NonNullable<typeof v.viewport>;
    if(kind==="popup")v.popup_hint={} as NonNullable<typeof v.popup_hint>;
    const value=f.r.historyScope(kind==="stale alias"?"computer:retired":f.win.source,v);
    expect(value).toBe(kind==="ordinary"?"window:"+v.window_ref:undefined);
  }finally{await f.r.closeAll();}
});
test.each(["stop","new view","release","mode","activity","settle","changed","revoke"])("pace handoff binds the original SAFE image: %s",async kind=>{
  const f=await fixture(),activity=new DesktopActivity(new VisualSettings(),()=>"synthetic",f.human);
  activity.attach({send:async()=>true});await activity.begin("Check a local chart");
  f.driver.desktopActivity=activity;
  if(kind==="changed")f.r.enableStream("serial");
  const v=await f.r.read(f.win,f.cwd,kind==="changed"?["image","sense"]:["image"]);
  const view=v!.details;
  expect(f.r.paceSource(f.win.source,view,{action:"click",label:"Search"})).toBeUndefined();
  expect(f.r.paceSource(f.win.source,view,{action:"list",max_scrolls:1,limit:6})).toBeUndefined();
  const source=f.r.paceSource(f.win.source,view,{action:"scan"});
  expect(source?.valid()).toBe(true);
  if(kind==="stop")f.human.stop();
  if(kind==="new view")await f.read();
  if(kind==="release")await f.r.claim(f.win,f.cwd,false);
  if(kind==="mode")f.cfg.mode="yolo";
  if(kind==="activity")await activity.end("completed");
  if(kind==="settle")await f.r.finishTurn(false);
  if(kind==="changed"){f.cfg.pixels=b;await vi.waitFor(()=>expect(source!.valid()).toBe(false));}
  if(kind==="revoke")await f.r.revokeInput();
  expect(source!.valid()).toBe(false);
  expect(vi.mocked(f.driver.call).mock.calls.every(([k])=>["get_window_state","release_window"].includes(k))).toBe(true);
  await f.r.closeAll();
});
test.each(["unguarded","not fast","no explicit pixels","missing","mixed","remote","desktop"])("no implicit monitoring: %s",async kind=>{
  const f=await fixture(kind!=="unguarded",kind!=="not fast");
  if(kind==="no explicit pixels"){
    const full=(await f.r.read(f.win,f.cwd,["full"]))!;
    await expect(f.r.sense({...start,observation:"computer:observation/"+full.details.observation_id},f.cwd)).rejects.toThrow();
  }else if(kind==="missing")await expect(f.r.sense({...start,observation:"frame:unknown"},f.cwd)).rejects.toThrow();
  else if(kind==="mixed")await expect(f.r.read(f.win,f.cwd,["sense","full"])).rejects.toThrow();
  else if(kind==="remote"||kind==="desktop")await expect(f.r.read(at(kind==="remote"?"computer:machine/lab":"computer:machine/local/display/primary"),f.cwd,["sense","image"])).rejects.toThrow();
  else {await expect(f.arm()).rejects.toThrow();await expect(f.r.read(f.win,f.cwd,["sense","image"])).rejects.toThrow();}
  expect(f.peer.call).not.toHaveBeenCalled();await f.r.closeAll();
});
test.each(["stop","read","settled","mode","escape","revoke","release","cancel"])("%s retires the old authority without leaving an active sensor",async why=>{
  const f=await fixture(),armed=await f.arm(),{id}=armed;
  expect(armed).toMatchObject({frames:1,state:"watching",stale:false});
  expect(f.r.pendingWork().some(p=>p.summary==="Read-only change monitor")).toBe(true);
  if(why==="stop")expect(await f.r.sense({action:"stop",id},f.cwd)).toMatchObject({state:"stopped",stale:true});
  if(why==="read")expect(await f.read()).not.toEqual(f.observation);
  if(why==="settled")await f.r.finishTurn(false);
  if(why==="mode"){f.cfg.mode="yolo";await f.r.revokeInput();}
  if(why==="escape"){f.human.stop();await vi.waitFor(()=>expect(f.r.grantsAuthority(f.r.address(f.observation))).toBe(false));}
  if(why==="revoke")await f.r.revokeInput();
  if(why==="release")await f.r.claim(f.win,f.cwd,false);
  if(why==="cancel")await f.r.cancelFlows();
  expect(f.r.grantsAuthority(f.r.address(f.observation))).toBe(false);
  await expect(f.r.sense({action:"status",id},f.cwd)).rejects.toThrow();
  if(why!=="read")await expect(f.scroll()).rejects.toThrow();
  expect(f.r.pendingWork().some(p=>p.summary==="Read-only change monitor")).toBe(false);
  expect(vi.mocked(f.driver.call).mock.calls.map(([k])=>k)).not.toContain("scroll_at");await f.r.closeAll();
});
test.each(["press","click","foreground","not compact","pixels","layout","window","takeover"])("no dispatch or replay when %s",async kind=>{
  const f=await fixture(),window=f.win.source;
  const view=await f.r.read(f.win,f.cwd,["image","sense"]);expect(view?.details.sense?.state).toBe("watching");
  vi.mocked(f.driver.call).mockClear();
  if(kind==="pixels")f.cfg.pixels=b;
  if(kind==="layout")f.cfg.layout++;
  if(kind==="window")f.cfg.live=false;
  if(kind==="takeover")f.cfg.tick++;
  const result=kind==="press"?await f.r.input(f.win,f.cwd,pressPlan({window,key:"space"})):
    kind==="click"?await f.r.input(f.win,f.cwd,clickPlan({window,x:10,y:10})):
    kind==="foreground" || kind==="not compact"?await f.r.input(f.win,f.cwd,scrollPlan({window,delta_y:1,motion_only:kind!=="not compact",foreground:kind==="foreground"})):await f.scroll();
  expect(result.details.status).toBe("refused");expect(result.details.action_attempts).toBeUndefined();
  expect(result.details.sense?.stale).toBe(true);expect(f.human.stopped).toBe(kind==="takeover");
  await expect(f.scroll()).rejects.toThrow();expect(f.driver.call).not.toHaveBeenCalled();await f.r.closeAll();
});
test("the guarded route excludes alternate input and competing starts; stop interrupts a pending wait",async()=>{
  const f=await fixture();const {id}=await f.arm();await expect(f.arm()).rejects.toThrow();
  await expect(f.r.sense({action:"status",id:"unknown"},f.cwd)).rejects.toThrow();
  await expect(f.r.perform(f.r.address(f.observation),f.cwd,JSON.stringify({action:"press_key",key:"space"}))).rejects.toThrow();
  await expect(f.r.flow({action:"start",observation:f.observation,observe:{regions:[rect]}},f.cwd)).rejects.toThrow();
  const waiting=expect(f.r.sense({action:"wait",id},f.cwd)).rejects.toThrow();
  await f.r.revokeInput();await waiting;expect(f.driver.call).not.toHaveBeenCalled();await f.r.closeAll();
});
test.each(["combined","separate"])("%s setup reserves the target before its first async operation",async kind=>{
  const f=await fixture();
  const pending=kind==="combined"?f.r.read(f.win,f.cwd,["image","sense"]):f.arm();
  await expect(f.scroll()).rejects.toThrow(/flow/);
  await pending;expect(vi.mocked(f.driver.call).mock.calls.map(([op])=>op)).not.toContain("scroll_at");
  await f.r.closeAll();
});
test.each(["before","during"])("a human stop %s sensor setup must not look like a generic setup failure",async when=>{
  const f=await fixture();
  if(when==="before")f.human.stop();
  else {
    const read=vi.mocked(f.peer.call),old=read.getMockImplementation()!;
    read.mockImplementationOnce(async(...args)=>{f.human.stop("desktop-activity");return old(...args);});
  }
  await expect(f.r.read(f.win,f.cwd,["image","sense"])).rejects.toThrow(/human_stop/);
  expect(vi.mocked(f.driver.call).mock.calls.every(([op])=>op==="get_window_state")).toBe(true);
  await f.r.closeAll();
});

test("sensed wheel does not clamp an off-image point onto an edge control",async()=>{
  const f=await fixture();await f.arm();
  const reply=await f.r.input(f.win,f.cwd,scrollPlan({window:f.win.source,x:size.width,y:1,delta_y:1,motion_only:true}));
  expect(reply.details.status).toBe("refused");expect(f.driver.call).not.toHaveBeenCalled();await f.r.closeAll();
});
test("no queued second wheel or replacement observation during final comparison",async()=>{
  const f=await fixture();await f.arm();const call=vi.mocked(f.peer.call),original=call.getMockImplementation()!;
  let resolve!:()=>void;const gate=new Promise<void>(done=>{resolve=done;});
  call.mockImplementationOnce(async(...args)=>{await gate;return original(...args);});
  const pending=f.scroll();await vi.waitFor(()=>expect(call).toHaveBeenCalledTimes(2));
  await expect(f.scroll()).rejects.toThrow(/busy/);await expect(f.read()).rejects.toThrow(/progress/);
  const cancelled=f.r.revokeInput();resolve();await cancelled;expect((await pending).details.status).toBe("refused");
  expect(f.driver.call).not.toHaveBeenCalled();await f.r.closeAll();
});
