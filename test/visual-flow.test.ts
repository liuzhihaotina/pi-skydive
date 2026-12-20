import { expect, test, vi } from "vitest";
import sharp from "sharp";
import { ComputerResources, requireComputerAddress as at } from "../src/computer-resources.ts";
import { ComputerSession, type Driver, type DriverResult } from "../src/session.ts";
import { PixelMatcher, visualSteps, type VisualSpec } from "../src/visual-flow.ts";
import { flowRequest } from "../src/window-flow.ts";
import type { WebBrowser } from "../src/web-browser.ts";

const cwd = "/visual-fixture", size = { width: 140, height: 96 };
const anchor = { x: 6, y: 4, width: 20, height: 16 };
const when = { x: 12, y: 40, width: 32, height: 24, match: "#30C040" };
const result = { x: 80, y: 40, width: 32, height: 24, match: "#2080FF" };
const click = { action: "click" as const, when, expect: result };
const visual = { anchor, steps: [click] };
const baseRequest = { action: "run", observation: "computer:observation/o1", visual };
const target = { pid: 203, window_id: 820 };
const desktop = { desktop_id:"11111111-2222-3333-4444-555555555555", on_current_desktop:true, sampled_at_unix_ms:123,
  desktop_id_error:null, on_current_desktop_error:null };
const ok = (structuredContent: Record<string,unknown>): DriverResult => ({ content:[], structuredContent });
const chart = (green = false, blue = false, shifted = false, covered = false, color = "#30C040") =>
  sharp({create:{...size, channels:3, background:"#101820"}}).composite([{input:Buffer.from(`<svg width="140" height="96">
    <rect x="6" y="4" width="10" height="16" fill="${shifted?"red":"white"}"/>
    <rect x="12" y="40" width="32" height="24" fill="${green?color:"grey"}"/>
    <rect x="80" y="40" width="32" height="24" fill="${blue?"#2080FF":"grey"}"/>
    ${covered?'<rect x="28" y="52" width="1" height="1" fill="black"/>':""}
    </svg>`)}]).png().toBuffer();

function match(m: PixelMatcher, spec: VisualSpec, png: Buffer, phase: "ready"|"send"|"verify", id = "new") {
  return m.sample(png, { revision:"source", step:visualSteps(spec)[0], phase, budget:1000 }, id);
}

test.each([
  {stable:1}, {steps:[{action:"wait"}]}, {visual:{steps:[]}}, {visual:{steps:[click]}},
  {visual:{anchor, steps:[{...click,when:undefined}]}}, {visual:{anchor, steps:[{...click,action:"type"}]}},
  {visual:{anchor, steps:[{...click,action:"wait"}]}}, {visual:{anchor, steps:[{...click,expect:when}]}},
  ...[{match:"changed"},{match:"#ffff"},{match:"red"},{width:0},{y:-1},{height:300},{tolerance:50},{percent:10}]
    .map(patch=>({visual:{anchor, steps:[click,{...click,when:{...when,...patch}}]}})),
  {visual:{anchor,steps:[{...click,expect:{...result,match:"changed"}}]}},
])("visual validation rejects unsafe or incomplete plans before the first action: %s", input => {
  expect(() => flowRequest({...baseRequest,...input})).toThrow();
});

test("pixel rules compare only the named area and reject weak, overlapping and off-screen anchors", async () => {
  const base = await chart();
  for (const patch of [{x:120},{y:40,x:15},{x:64}])
    await expect(PixelMatcher.prepare(base,size,{...visual,anchor:{...anchor,...patch}})).rejects.toThrow();
  await expect(PixelMatcher.prepare(base,size,{anchor,steps:[{...click,when:{...when,x:120}}]})).rejects.toThrow(/outside/);
  await expect(PixelMatcher.prepare(base,size,{anchor,steps:[{...click,when:{...when,match:"same"}}]})).rejects.toThrow(/distinctive/);
  const reference: VisualSpec = {steps:[{action:"wait", expect:{...anchor,match:"same"}}]};
  const m = await PixelMatcher.prepare(base,size,reference);
  expect(await match(m,reference,await chart(true,true),"verify")).toEqual({state:"matched"});
  const change: VisualSpec = {steps:[{action:"wait",expect:{...when,match:"changed"}}]};
  expect(await match(m,change,await chart(false,true),"verify","x")).toEqual({state:"pending"});
  expect(await match(m,change,await chart(true),"verify","y")).toEqual({state:"matched"});
});

test("a single covered centre pixel vetoes a click even if its region still matches", async () => {
  const m = await PixelMatcher.prepare(await chart(),size,visual);
  expect(await match(m,visual,await chart(true,false,false,false,"#30C140"),"ready")).toEqual({state:"matched"});
  expect(await match(m,visual,await chart(true,false,false,true),"send","b")).toMatchObject({state:"stop"});
  expect(await match(m,visual,await chart(true),"send","c")).toEqual({point:{x:28,y:52}});
  expect(await match(m,visual,await chart(true),"send","c")).toMatchObject({state:"stop"});
  expect(await match(m,visual,await chart(true,true),"ready","d")).toMatchObject({state:"stop"});
  expect(await match(m,visual,await chart(true,false,true),"send","e")).toMatchObject({state:"stop"});
  expect(await match(m,visual,Buffer.from("not a PNG"),"send","f")).toMatchObject({state:"stop"});
});

async function fixture() {
  const base = await chart(), green = await chart(true), blue = await chart(true,true);
  let launched=false, serial=0, applied=false;
  const flags={guard:true, changedAt:0, repeat:false, title:"Chart", lost:false, refuse:false, unknown:false, miss:false, desktop:true};
  const calls: Record<string,unknown>[] = [];
  const driver: Driver={
    platform:"windows",windowClaims:true,semanticActions:false,flowWindowReady:async()=>flags.guard,
    identity:vi.fn(async()=>flags.lost?"reused":"marker"),close:vi.fn(async()=>{}),
    call:vi.fn<Driver["call"]>(async(name,args)=>{
      if(name==="list_apps")return ok({apps:[{name:"Chart",launch_path:"fixture"}]});
      if(name==="list_windows")return ok({windows:launched?[target]:[]});
      if(name==="launch_app"){launched=true;return ok({pid:target.pid});}
      if(name==="claim_window")return ok({status:"claimed"});
      if(name==="release_window")return ok({status:"released"});
      if(name==="get_window_state"){
        const n=++serial;
        const png=n<=2||n===flags.changedAt?base:applied?blue:green;
        return {content:args.include_screenshot===false?[]:[{type:"image",mimeType:"image/png",data:png.toString("base64")}],
          structuredContent:{...target,window_title:flags.title,window_bounds:{x:150,y:130,...size},screenshot_width:size.width,screenshot_height:size.height,
            virtual_desktop:{...desktop,on_current_desktop:flags.desktop},capture_id:flags.repeat?"shot2":"shot"+n,snapshot_id:"ignored",elements:[]}};
      }
      if(name!=="click")throw Error("Unexpected operation: "+name);
      calls.push(args); applied=!flags.miss;
      if(flags.refuse)return { ...ok({code:"background_unavailable",effect:"refused"}),isError:true };
      if(flags.unknown)return { ...ok({code:"background_unavailable",effect:"unverifiable"}),isError:true };
      return ok({route:"native",delivery:{mode:"background"},effect:"unverifiable"});
    }),
  };
  const mode=()=>"safe" as const, s=new ComputerSession(driver,mode);
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open",app:"Chart"}));
  const win=at("computer:window/"+opened.details.window_ref);
  const read=async (views=["image"])=>{const view=await r.read(win,cwd,views);return r.shorten("computer:observation/"+view!.details.observation_id);};
  const observation=await read(["image",'capture:{"maxLongEdge":640}']);
  vi.mocked(driver.call).mockClear();
  const run=(extra={})=>r.flow({...baseRequest,observation,...extra},cwd);
  return {r,s,driver,win,read,observation,flags,calls,run};
}

test("Windows: two consecutive matches, a fresh admission frame, one bound click and two result frames", async()=>{
  const f=await fixture();
  const receipt=await f.run();
  expect(receipt).toMatchObject({outcome:"verified",backend:"visual",samples:4,verified_steps:1,
    action_attempts:[{operation:"click",requested_delivery:"background",observed_delivery:"background"}]});
  expect(f.calls).toEqual([{target:{kind:"window",...target},delivery_mode:"background",x:28,y:52,capture_id:"shot5"}]);
  const captures=vi.mocked(f.driver.call).mock.calls.filter(([n])=>n==="get_window_state");
  expect(captures).toHaveLength(5);
  for(const [,a] of captures)expect(a).toMatchObject({include_accessibility_tree:false,max_image_dimension:640});
  expect(f.r.grantsAuthority(f.r.address(f.observation))).toBe(false);
  expect(f.s.windowFrame((f.win as {ref:string}).ref)).toBeUndefined();
  expect(JSON.stringify(receipt)).not.toContain("shot5");
  await f.r.closeAll();
});

test.each(["trigger","reused","guard","title","desktop","capture","stale","wrong kind","cancel"])("%s prevents visual dispatch",async reason=>{
  const f=await fixture();
  if(reason==="trigger")f.flags.changedAt=5;
  if(reason==="reused")f.flags.lost=true;
  if(reason==="guard")f.flags.guard=false;
  if(reason==="title")f.flags.title="Unexpected";
  if(reason==="desktop")f.flags.desktop=false;
  if(reason==="capture")f.flags.repeat=true;
  if(reason==="wrong kind")await expect(f.run({observation:await f.read(["full"])})).rejects.toThrow(/image/);
  else if(reason==="stale"){await f.read();await expect(f.run()).rejects.toThrow(/current|expired/);}
  else if(reason==="cancel"){
    const started=await f.run({action:"start"});
    expect((await f.r.flow({action:"cancel",id:started.id},cwd)).outcome).toBe("cancelled");
    expect(await f.read()).toContain("computer:");
  }else expect((await f.run()).outcome).toBe("stopped");
  expect(f.calls).toHaveLength(0);
});

test.each(["refuse","unknown","miss"] as const)("%s never retries or escalates a visual input",async condition=>{
  const f=await fixture(); f.flags[condition]=true;
  const done=await f.run({timeout_ms:600});
  expect(done.outcome).toBe(condition==="refuse"?"stopped":condition==="unknown"?"unknown":"timed_out");
  expect(done.verified_steps).toBe(0);expect(f.calls).toHaveLength(1);
  expect(f.calls[0].delivery_mode).toBe("background");
});

test("a page visual plan consumes the latest frame once, forwards fresh frame pixels and does not read a DOM", async()=>{
  const frames=[await chart(),await chart(true),await chart(true,true)];let serial=0,clicked=false;
  const request=vi.fn(async(name:string,params:Record<string,unknown>)=>{
    if(name==="visualFrame"&&params.point){clicked=true;return {state:"sent"};}
    return {visual:true,frame:{...size,id:"f"+(++serial)},png:frames[name==="capturePageFrame"?0:clicked?2:1].toString("base64")};
  });
  const browser={request,close:async()=>{}} as unknown as WebBrowser;
  const driver:Driver={identity:async()=>"life",close:async()=>{},call:async name=>{
    if(name!=="list_windows")throw Error("unexpected native input");return ok({windows:[{...target,title:"Chart - Google Chrome"}]});
  }};
  const mode=()=>"safe" as const;
  const s=new ComputerSession(driver,mode,undefined,undefined,async()=>({browser,opened:{pid:target.pid,title:"Chart",url:"https://example.test",version:"1"}}));
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open_browser",browser:"chrome"}));
  const win=at("computer:window/"+opened.details.window_ref);
  await r.read(win,cwd,["page-image"]); await r.read(win,cwd,["page-image"]);
  const run=(observation:string)=>r.flow({...baseRequest,observation},cwd);
  await expect(run("frame:f1")).rejects.toThrow(/fresh/);
  expect(await run("frame:f2")).toMatchObject({outcome:"verified",backend:"page-visual",action_attempts:[{observed_route:"browser_input"}]});
  expect(request.mock.calls.filter(([,args])=>args.point).map(([op,args])=>[op,args])).toEqual([["visualFrame",{origin:"f2",frameId:"f5",point:{x:28,y:52}}]]);
  expect(request.mock.calls.every(([op])=>op==="capturePageFrame"||op==="visualFrame")).toBe(true);
  await expect(run("frame:f2")).rejects.toThrow(/fresh/);
  const latest = await r.read(win,cwd,["page-image"]);
  await expect(r.flow({ ...baseRequest, observation:"frame:" + latest!.details.page_frame!.id,
    visual:{anchor,steps:[{...click,action:"space"}]} },cwd)).rejects.toThrow(/wait and click only/);
  await r.closeAll();
});
