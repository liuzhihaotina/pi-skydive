import sharp from "sharp";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PixelFrame, PixelBox } from "../src/pixel-diff.ts";
import { ComputerSession, type Driver } from "../src/session.ts";
import { ComputerResources, requireComputerAddress as address } from "../src/computer-resources.ts";
import { registerComputerTools } from "../src/computer-tools.ts";
import { detectShapes, ShapeLocator, visionRequest } from "../src/visual-shape.ts";
import { sameLocation } from "../src/visual-locator.ts";
import { PixelMatcher, visualSteps } from "../src/visual-flow.ts";
import { flowRequest } from "../src/window-flow.ts";

const size={width:420,height:240};
const within={x:8,y:52,width:398,height:146};
const seed={x:36,y:88,width:64,height:64};
const anchor={x:10,y:10,width:32,height:24};
const lamp={x:350,y:205,width:40,height:22,match:"#32CD32"};
const when={...seed,match:"shape",within,min_shift_px:110};
const step={action:"click" as const,when,expect:lamp};
const visual={active:true as const,anchor,steps:[step]};
const base={action:"run",observation:"computer:observation/abc",visual};
function rect(f:PixelFrame,x:number,y:number,width:number,height:number,c:number){
  for(let row=y;row<y+height;row++)for(let col=x;col<x+width;col++){
    const p=(row*f.width+col)*4;
    f.data[p]=c>>16;f.data[p+1]=(c>>8)&255;f.data[p+2]=c&255;f.data[p+3]=255;
  }
}
function draw(f:PixelFrame,x:number,y:number,w:number,c=0x2365c8,mark="plus"){
  rect(f,x,y,w,w,c);
  if(mark==="flat")return;
  rect(f,x+w/8,y+3*w/8,3*w/4,w/4,0xffffff);
  if(mark==="plus")rect(f,x+3*w/8,y+w/8,w/4,3*w/4,0xffffff);
  if(mark==="H")for(const dx of [w/8,3*w/4])rect(f,x+dx,y+w/8,w/8,3*w/4,0xffffff);
}
function scene(w=0,done=false){
  const f={...size,data:Buffer.alloc(size.width*size.height*4)};rect(f,0,0,size.width,size.height,0x101820);
  rect(f,anchor.x,anchor.y,16,24,0xffffff);rect(f,lamp.x,lamp.y,lamp.width,lamp.height,done?0x32cd32:0x444444);
  draw(f,seed.x,seed.y,64,0x2365c8,w?"H":"plus");
  if(w)draw(f,300-w/2,122-w/2,w,0x3576da);
  return f;
}
const png=(f:PixelFrame)=>sharp(f.data,{raw:{width:f.width,height:f.height,channels:4}}).png().toBuffer();

test.each([true,false])("only register read-only discovery in fast mode=%s",fast=>{
  const get=vi.fn(async()=>{throw Error("no driver");});const r=new ComputerResources(get,get,undefined,undefined,()=>"safe",fast);
  const tools:{name:string;annotations?:{readOnlyHint:boolean}}[]=[];
  registerComputerTools({registerTool:(t:typeof tools[number])=>tools.push(t)} as unknown as ExtensionAPI,r);
  const tool=tools.filter(t=>t.name==="computer_vision");expect(tool).toHaveLength(fast?1:0);
  if(fast)expect(tool[0].annotations?.readOnlyHint).toBe(true);expect(get).not.toHaveBeenCalled();
});

test("surface detection excludes a large uniform tile, glyph interior, noise and clipped controls",()=>{
  const f=scene();draw(f,166,80,64,0x886644,"flat");draw(f,342,70,64,0x2365c8,"plus");
  const regions=detectShapes(f,within);expect(regions).toHaveLength(1);
  expect(regions[0]).toMatchObject({...seed,fill:"#2365C8",distinctive:true});
  expect(detectShapes(f,{...within,x:56,width:200})).toEqual([]);
  expect(()=>new ShapeLocator(f,{...seed,x:37},within)).toThrow(/distinctive/);
});

test.each([48,56,64,80,96])("a same-colour decoy cannot win over the glyph after rescaling to %i",w=>{
  const finder=new ShapeLocator(scene(),seed,within), next=scene(w);
  expect(finder.locate(next)).toMatchObject({kind:"found",point:{x:300,y:122,width:w,height:w,fill:"#3576DA"}});
});

test("a repeated glyph with different tint is ambiguous even when one exact copy exists",()=>{
  const f=scene(80);draw(f,36,88,64);
  expect(detectShapes(f,within).map(hit=>hit.distinctive)).toEqual([false,false]);
  expect(()=>new ShapeLocator(f,seed,within)).toThrow(/distinctive/);
  expect(new ShapeLocator(scene(),seed,within).locate(f)).toEqual({kind:"ambiguous"});
});

test.each(["transparent","outside","too large","overloaded","extra field"])("%s region cannot generate an actionable partial index",why=>{
  const f=scene();
  if(why==="extra field"){expect(()=>visionRequest({observation:"abc",within,action:"click"})).toThrow();return;}
  if(why==="transparent")f.data[(60*f.width+17)*4+3]=0;
  if(why==="too large"){f.width=f.height=1200;f.data=Buffer.alloc(1200*1200*4,255);}
  if(why==="overloaded"){
    f.width=f.height=540;f.data=Buffer.alloc(f.width*f.height*4);rect(f,0,0,f.width,f.height,0x111111);
    for(let j=0;j<7;j++)for(let i=0;i<8;i++)draw(f,8+i*64,8+j*64,48);
  }
  const area=why==="outside"?{...within,width:420}:{x:0,y:0,width:f.width,height:f.height};
  expect(()=>detectShapes(f,area)).toThrow();
});

test.each(["small","large","colour","occluded","pixel","absent"])("reject %s instead of clicking a near match",why=>{
  const f=scene(why==="small"?40:why==="large"?112:64),finder=new ShapeLocator(scene(),seed,within);
  if(why==="colour")draw(f,268,90,64,0xaabbee);
  if(why==="absent")rect(f,268,90,64,64,0x101820);
  if(why==="pixel")rect(f,300,122,1,1,0xff0000);
  if(why==="occluded")rect(f,297,119,7,7,0xff0000);
  expect(finder.locate(f).kind).not.toBe("found");
});

test("validate the whole request before accepting any active operation",()=>{
  expect(flowRequest(base)).toHaveProperty("pixelPlan.steps.0.active",true);
  const wrong=[{action:"start"},{timeout_ms:5001},{observation:"frame:page"},{stable:1},
    {visual:{...visual,steps:[step,step]}},{visual:{...visual,steps:[{...step,action:"space"}]}},
    ...[{percent:80},{tolerance:25},{match:"changed"},{match:"same"}].map(extra=>({visual:{...visual,steps:[{...step,expect:{...lamp,...extra}}]}})),
    ...[{match:"same"},{search_px:10},{percent:98},{within:undefined},{width:19},{tolerance:20},{min_shift_px:400}]
      .map(extra=>({visual:{...visual,steps:[{...step,when:{...when,...extra}}]}}))];
  for(const item of wrong)expect(()=>flowRequest({...base,...item})).toThrow();
});

test("search must exclude its anchor and result and cannot start from a fulfilled result",async()=>{
  const first=await png(scene());
  await expect(PixelMatcher.prepare(first,size,{...visual,anchor:seed})).rejects.toThrow();
  await expect(PixelMatcher.prepare(first,size,{...visual,steps:[{...step,expect:{...lamp,y:88}}]})).rejects.toThrow(/outside/);
  await expect(PixelMatcher.prepare(await png(scene(0,true)),size,visual)).rejects.toThrow(/already/);
});

test.each(["same","resized","tint","interior","duplicate","old capture"])("final fresh frame guards a %s target after lock",async kind=>{
  const m=await PixelMatcher.prepare(await png(scene()),size,visual),s=visualSteps(visual)[0];
  const frame=scene(80),first=await m.sample(await png(frame),{phase:"ready",budget:1000,revision:"v",step:s},"one");
  if(!("location" in first)||!first.location)throw Error("Expected a lock");
  const changed=kind==="resized"?scene(64):frame;
  if(kind==="tint")draw(changed,260,82,80,0x3376da);
  if(kind==="duplicate")draw(changed,36,88,64);
  if(kind==="interior")rect(changed,282,114,1,1,0xeeeeee);
  const out=await m.sample(await png(changed),{phase:"send",budget:1000,revision:"v",step:s,locked:first.location},kind==="old capture"?"one":"two");
  if(kind==="same")expect(out).toEqual({point:{x:300,y:122}});else expect(out).toMatchObject({state:"stop"});
  expect(sameLocation(first.location,{...first.location,width:63})).toBe(false);
});

const target={pid:73,window_id:98};
async function mockWindow(){
  const images=await Promise.all([scene(),scene(80),scene(80,true)].map(png));
  let serial=0,open=false,proofs=0,applied=false;
  const flags={reuse:false,proofLostAt:0,late:false,refuse:false,unknown:false,wrongMode:false,stopped:false,guard:true};
  const inputs:Record<string,unknown>[]=[];
  const driver:Driver={
    platform:"windows",windowClaims:true,windowManagement:true,identity:async()=>flags.reuse?"other":"life",close:async()=>{},
    flowWindowReady:async()=>flags.guard,get inputStopped(){return flags.stopped;},
    activeProof:async()=>{
      if(++proofs===5&&flags.late)await sleep(290);
      return flags.proofLostAt&&proofs>=flags.proofLostAt?"45:999":"45:123";
    },
    call:vi.fn<Driver["call"]>(async(name,args)=>{
      const ok=(data:Record<string,unknown>)=>({content:[],structuredContent:data});
      if(name==="list_apps")return ok({apps:[{name:"Fixture",launch_path:"fixture"}]});
      if(name==="list_windows")return ok({windows:open?[target]:[]});
      if(name==="launch_app"){open=true;return ok({pid:target.pid});}
      if(name==="claim_window")return ok({status:"claimed"});
      if(name==="release_window")return ok({status:"released"});
      if(name==="get_window_state"){
        const n=++serial;
        return { content:[{type:"image",mimeType:"image/png",data:images[n<=2?0:applied?2:1].toString("base64")}],
          structuredContent:{...target,window_title:"Fixture",window_bounds:{x:0,y:0,...size},capture_id:"snap"+n,
            screenshot_width:size.width,screenshot_height:size.height,elements:[],snapshot_id:"mock",
            virtual_desktop:{desktop_id:"11111111-1111-1111-1111-111111111111",desktop_id_error:null,on_current_desktop:true,on_current_desktop_error:null,sampled_at_unix_ms:123}}};
      }
      if(name!=="click")throw Error("No other input allowed");
      inputs.push(args);applied=true;
      if(flags.refuse)return {...ok({effect:"refused",code:"background_unavailable"}),isError:true};
      if(flags.unknown)return {...ok({effect:"unverifiable"}),isError:true};
      return ok({route:"global_input",delivery:{mode:flags.wrongMode?"background":"foreground"},effect:"unverifiable"});
    }),
  };
  const mode=()=>"safe" as const,s=new ComputerSession(driver,mode),r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const app=await r.perform(address("computer:machine/local"),".",JSON.stringify({action:"open",app:"Fixture"}));
  const win=address("computer:window/"+app.details.window_ref);
  const read=async()=>r.shorten("computer:observation/"+(await r.read(win,".",["image"]))!.details.observation_id);
  const observation=await read();vi.mocked(driver.call).mockClear();
  return {r,driver,flags,inputs,win,read,observation,run:()=>r.flow({...base,observation},".")};
}

test("vision uses the cached frame once, no UIA or capture during discovery; final click spends a fresh capture",async()=>{
  const f=await mockWindow();
  try{
    const v=await f.r.vision({observation:f.observation,within},".");expect(v.candidates).toHaveLength(1);expect(f.driver.call).not.toHaveBeenCalled();
    const done=await f.run();expect(done).toMatchObject({outcome:"verified",location:{x:300,y:122,width:80},
      action_attempts:[{requested_delivery:"foreground",observed_delivery:"foreground",observed_route:"native_input"}]});
    expect(f.inputs).toEqual([{target:{kind:"window",...target},x:300,y:122,capture_id:"snap5",delivery_mode:"foreground"}]);
    await expect(f.r.vision({observation:f.observation,within},".")).rejects.toThrow();
    for(const [op,args] of vi.mocked(f.driver.call).mock.calls)if(op==="get_window_state")expect(args.include_accessibility_tree).toBe(false);
  }finally{await f.r.closeAll();}
});

test.each(["expired","missing proof","focus","last moment","guard","human","unknown","refuse","wrongMode"])("active admission %s never activates or replays",async cause=>{
  const f=await mockWindow();
  try{
    if(cause==="missing proof")delete f.driver.activeProof;
    if(cause==="expired")f.flags.late=true;
    if(cause==="focus")f.flags.proofLostAt=2;
    if(cause==="last moment")f.flags.proofLostAt=5;
    if(cause==="guard")f.flags.guard=false;
    if(cause==="human")f.flags.stopped=true;
    if(cause==="unknown"||cause==="refuse"||cause==="wrongMode")f.flags[cause]=true;
    if(cause==="human")await expect(f.run()).rejects.toThrow();
    else {const done=await f.run();expect(done.outcome).toBe(cause==="wrongMode"||cause==="unknown"?"unknown":"stopped");}
    expect(f.inputs).toHaveLength(["unknown","refuse","wrongMode"].includes(cause)?1:0);
  }finally{await f.r.closeAll();}
});

test.each(["stale","lifetime","release","stop","cancel"])("no discovery after %s",async cause=>{
  const f=await mockWindow();
  try{
    if(cause==="stale")await f.read();
    if(cause==="lifetime")f.flags.reuse=true;
    if(cause==="release")await f.r.claim(f.win,".",false);
    if(cause==="stop")f.flags.stopped=true;
    await expect(f.r.vision({observation:f.observation,within},".",cause==="cancel"?AbortSignal.abort():undefined)).rejects.toThrow();
    expect(f.inputs.length).toBe(0);
  }finally{await f.r.closeAll();}
});
