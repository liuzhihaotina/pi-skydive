import { expect, test, vi } from "vitest";
import sharp from "sharp";
import { RegionObserver } from "../src/visual-memory.ts";
import { WindowFlows, flowRequest } from "../src/window-flow.ts";
import { ComputerResources, requireComputerAddress as at } from "../src/computer-resources.ts";
import { ComputerSession, type Driver, type DriverResult } from "../src/session.ts";
import { pressPlan } from "../src/computer-tools.ts";

const size={width:120,height:80};
const region={x:6,y:10,width:20,height:20};
const other={...region,x:56};
const observe={regions:[region]};
const chart=(color="black",outside="black",area=20)=>sharp({create:{...size,channels:3,background:"black"}})
  .composite([{input:Buffer.from(`<svg width="120" height="80"><rect x="6" y="10" width="${area}" height="20" fill="${color}"/><rect x="56" y="10" width="20" height="20" fill="${outside}"/></svg>`)}]).png().toBuffer();

const start={action:"start",observation:"computer:observation/id1",observe};
test.each([{observe:{regions:[]}},{observe:{regions:[region,region,region,region,region]}},
  {observe:{regions:[{...region,x:-1}]}},{observe:{...observe,percent:0}},{observe:{...observe,until:"forever"}},
  {steps:[]},{visual:{steps:[{action:"wait",expect:{...region,match:"same"}}]}},{after:0},{stable:1}])(
  "read-only observation rejects invalid or mixed requests %s", patch=>{
    expect(()=>flowRequest({...start,...patch})).toThrow();
  });

test("a burst which returns between model calls survives, while unrelated activity and identical frames are filtered",async()=>{
  const [a,b,c]=await Promise.all([chart(),chart("black","red"),chart("lime","red")]);
  const obs=await RegionObserver.prepare({...observe,until:"returned"},2,a,size,"original");
  const jobs=new WindowFlows();const frames=[a,a,b,b,c,c,c,b,a];let i=0;
  const id=jobs.start("test","original",{steps:[{}],timeout:2000,interval:1,stable:1},()=>obs.sample(frames[i++],String(i)),undefined,"monitor");
  const done=await jobs.control(id,"wait");
  expect(done).toMatchObject({outcome:"verified",samples:9,action_attempts:[],timeline:{frames:9,keyframes:4,latest:5,dropped:0}});
  expect(done.timeline!.events.map(e=>e.kind)).toEqual(["changed","settled","returned","settled","verified"]);
  const delta=await jobs.control(id,"status",undefined,2);
  expect(delta.timeline!.events.map(e=>e.seq)).toEqual([3,4,5]);
  delta.timeline!.events.length=0;
  expect((await jobs.control(id,"status")).timeline!.events.length).toBe(5);
  expect(JSON.stringify(done)).not.toMatch(/png|base64|Buffer|original/);
});

test("a single transient frame is not erased just because it never settled",async()=>{
  const a=await chart(), b=await chart("red");
  const watch=await RegionObserver.prepare({...observe,until:"returned"},2,a,size,"0");
  expect((await watch.sample(b,"1")).events?.[0].kind).toBe("changed");
  expect((await watch.sample(a,"2")).events?.[0].kind).toBe("returned");
  expect((await watch.sample(a,"3")).state).toBe("matched");
});

test("require all monitored areas to settle; apply area and per-channel thresholds separately",async()=>{
  const a=await chart();const w=await RegionObserver.prepare({regions:[region,other],percent:10},2,a,size,"0");
  expect((await w.sample(await chart("#181818"),"1")).events).toEqual([]);
  expect((await w.sample(await chart("red","black",1),"2")).events).toEqual([]);
  expect((await w.sample(await chart("red","black",2),"3")).events).toEqual([{region:1,kind:"changed",percent:10,mean_rgb:"#1a0000"}]);
  const b=await chart("red","lime",2);
  expect((await w.sample(b,"4")).state).toBe("pending");
  expect((await w.sample(b,"5")).state).toBe("matched");
  expect((await w.sample(b,"5")).state).toBe("stop");
  await expect(RegionObserver.prepare({regions:[{...region,x:110}]},2,a,size,"0")).rejects.toThrow(/outside/);
});

test("a noisy source has bounded numeric history with explicit evictions",async()=>{
  const [a,b]=await Promise.all([chart(),chart("lime")]);const observer=await RegionObserver.prepare({...observe,until:"cancel"},2,a,size,"original");
  const jobs=new WindowFlows();let count=0;
  const id=jobs.start("test","original",{steps:[{}],timeout:2500,interval:1,stable:1},async()=>{
    if(count===25)return {state:"stop",reason:"fixture complete"};
    return observer.sample(++count%2 ? b:a,String(count));
  },undefined,"monitor");
  const t=(await jobs.control(id,"wait")).timeline!;
  expect(t.events).toHaveLength(12);expect(t.latest).toBe(26);expect(t.dropped).toBe(14);
  expect(t.events[0].seq).toBe(15);expect((await jobs.control(id,"status",undefined,26)).timeline!.events).toEqual([]);
  expect(JSON.stringify(t).length).toBeLessThan(1600);
});

async function fixture() {
  const initial=await chart(), changed=await chart("orange");
  const target={pid:700,window_id:803},cwd="/synthetic";
  const config={live:true,allow:true,peer:true,wrongWindow:false,capture:0,mode:"safe" as "safe"|"yolo"};
  const mode=()=>config.mode;
  const good=(structuredContent:Record<string,unknown>):DriverResult=>({content:[],structuredContent});
  let opened=false;
  const frame=(png:Buffer)=>({content:[{type:"image" as const,data:png.toString("base64"),mimeType:"image/png"}],structuredContent:{...target,window_title:"Chart",
    window_bounds:{x:10,y:15,...size},screenshot_width:120,screenshot_height:80,capture_id:`c${config.capture++}`,elements:[],elements_complete:true,
    virtual_desktop:{desktop_id:"11111111-2222-3333-4444-555555555555",on_current_desktop:true,sampled_at_unix_ms:100,on_current_desktop_error:null,desktop_id_error:null}}});
  const peer:Driver={identity:async()=>"not-authority",close:vi.fn(async()=>{}),call:vi.fn<Driver["call"]>(async()=>{
    const result=frame(changed);if(config.wrongWindow)result.structuredContent.window_id++;return result;
  })};
  const driver:Driver={identity:async()=>config.live?"marker":"different",close:vi.fn(async()=>{}),windowClaims:true,
    flowWindowReady:async()=>config.live&&config.allow,companion:()=>config.peer?peer:undefined,
    call:vi.fn<Driver["call"]>(async name=>{
      if(name==="list_apps")return good({apps:[{name:"Chart",launch_path:"fixture"}]});
      if(name==="list_windows")return good({windows:opened?[target]:[]});
      if(name==="launch_app"){opened=true;return good({pid:target.pid});}
      if(name==="claim_window")return good({status:"claimed"});
      if(name==="release_window")return good({status:"released"});
      if(name==="get_window_state")return frame(initial);
      throw Error("Unexpected input: "+name);
    })};
  const session=new ComputerSession(driver,mode),r=new ComputerResources(async()=>session,()=>session.close(),undefined,undefined,mode,true);
  const launch=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open",app:"Chart"}));
  const win=at("computer:window/"+launch.details.window_ref);
  const view=(await r.read(win,cwd,["image"]))!;
  vi.mocked(driver.call).mockClear();
  const run=()=>r.flow({...start,observation:r.shorten(`computer:observation/${view.details.observation_id}`)},cwd);
  return {driver,peer,config,r,cwd,win,run,session};
}

test("independent monitoring does not take input authority or hold the main queue, and a new Read is mandatory afterwards",async()=>{
  const f=await fixture(), call=vi.mocked(f.peer.call), original=call.getMockImplementation()!;
  let release!:()=>void;
  const pending=new Promise<void>(res=>{release=res;});
  call.mockImplementationOnce(async(...args)=>{await pending;return original(...args);});
  let armed=false;
  const starting=f.run().then(job=>{armed=true;return job;});
  await vi.waitFor(()=>expect(call).toHaveBeenCalledTimes(1));
  expect((await f.session.windows()).details.status).toBe("listed");
  expect(armed).toBe(false);
  release();
  const job=await starting;
  expect(job.timeline?.first_frame_ms).toBeTypeOf("number");
  const done=await f.r.flow({action:"wait",id:job.id},f.cwd);
  expect(done.outcome).toBe("verified");expect(done.action_attempts).toEqual([]);
  for(const [name,args] of call.mock.calls){expect(name).toBe("get_window_state");expect(args.include_accessibility_tree).toBe(false);}
  await expect(f.r.input(f.win,f.cwd,pressPlan({window:f.win.source,key:"space"}))).rejects.toThrow(/Read the window again/);
  expect(vi.mocked(f.driver.call).mock.calls.map(([name])=>name)).toEqual(["list_windows"]);
  expect((await f.r.read(f.win,f.cwd,["image"]))?.details.status).toBe("observed");
  await f.r.closeAll();expect(f.peer.close).toHaveBeenCalledTimes(1);
});

test.each(["wrongWindow","peer","allow","live"] as const)("monitor refuses %s without a main-driver fallback",async bad=>{
  const f=await fixture(); f.config[bad]=bad==="wrongWindow";
  const job=await f.run();
  expect((await f.r.flow({action:"wait",id:job.id},f.cwd)).outcome).toBe("stopped");
  expect(f.driver.call).not.toHaveBeenCalled();await f.r.closeAll();
});
