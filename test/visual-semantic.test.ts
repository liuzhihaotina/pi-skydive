import sharp from "sharp";
import { expect, test, vi } from "vitest";
import { ComputerResources, requireComputerAddress as addr } from "../src/computer-resources.ts";
import { ComputerSession, type Driver } from "../src/session.ts";
import { parseFind, related, SemanticPins, withinZone, type SemanticResult, type VisualQuery } from "../src/visual-query.ts";
import { locateSemantic, magnifier } from "../src/visual-semantic.ts";
import { visionRequest } from "../src/visual-shape.ts";
import type { ReadInk } from "../src/vision-ocr.ts";
import type { PixelFrame } from "../src/pixel-diff.ts";
import { flowRequest } from "../src/window-flow.ts";
import { PixelMatcher, visualSteps } from "../src/visual-flow.ts";

const {recognize}=vi.hoisted(()=>({recognize:vi.fn<ReadInk>()}));
vi.mock("../src/vision-ocr.ts",()=>({WindowsInk:class {read=recognize;close() {}}}));
const size={width:400,height:300};
const within={x:10,y:44,width:370,height:200};
const anchor={x:16,y:8,width:24,height:20};
const lamp={x:302,y:255,width:55,height:26,match:"#32CD32"};
const bottom={x:218,y:178,width:120,height:48};
function rect(frame:PixelFrame,x:number,y:number,w:number,h:number,c:number){
  for(let v=y;v<y+h;v++)for(let u=x;u<x+w;u++){
    const i=4*(v*frame.width+u);frame.data[i]=c>>16;frame.data[i+1]=(c>>8)&255;frame.data[i+2]=c&255;frame.data[i+3]=255;
  }
}
function baseFrame(applied=false){
  const frame={...size,data:Buffer.alloc(size.width*size.height*4)};
  rect(frame,0,0,size.width,size.height,0x203040);
  rect(frame,16,8,12,20,0xffffff);rect(frame,lamp.x,lamp.y,lamp.width,lamp.height,applied?0x32cd32:0x888888);
  for(const [x,y] of [[30,64],[30,178],[218,178]]){
    rect(frame,x,y,120,48,0xeeeeee);rect(frame,x+45,y+14,30,20,0x111111);
  }
  return frame;
}
function png(frame:PixelFrame){return sharp(frame.data,{raw:{...size,channels:4}}).png().toBuffer();}
function fakeInk(a:string[],b=a):ReadInk{
  let pass=0;
  return async(image,lang)=>{
    const height=(lang==="en-US"?[32,48]:[36,52])[pass];
    const width=Math.round(1.5*height),sheet=(await sharp(image).metadata()).width!;
    return (pass++?b:a).map((text,i)=>({text,x:lang==="en-US"?Math.floor((sheet-width)/2):24,y:18+i*(height+36),width,height}));
  };
}
const locate=(q:VisualQuery,read:ReadInk)=>locateSemantic(baseFrame(),within,q,read,new AbortController().signal);
const query=parseFind("点击弹窗底部的取消按钮");
const sample:SemanticResult={language:"zh-Hans-CN",passes:2,ocr_ms:10,verdict:"unique",target:bottom,point:{x:260,y:200},surfaces:3};
function pin(){const store=new SemanticPins();const when=store.issue("w","o1","safe",within,query,sample)!;return {store,when};}

test("a small Chinese grammar resolves relative and zone descriptions, without parsing arbitrary commands",()=>{
  expect(parseFind("搜索框右边的放大镜")).toEqual({icon:"magnifier",relative:{text:"搜索",side:"right"}});
  expect(parseFind("找到查找框下方的取消按钮")).toEqual({text:"取消",relative:{text:"查找",side:"below"}});
  expect(query).toEqual({text:"取消",zone:"bottom"});
  expect(parseFind("定位面板左侧的帮助按钮")).toEqual({zone:"left",text:"帮助"});
  expect(visionRequest({observation:"frame:a",within,find:query}).find).toEqual(query);
});

test.each([null,"", "Delete", "点击所有按钮",{}, {icon:"magnifier"}, {text:"\u200b"}, {text:"Cancel\n"},
  {text:"提交",icon:"magnifier"},{text:"cancel",zone:"closest"},{text:"text",index:1},{text:"Label",relative:{text:"a",side:"left",max_gap_px:321}}])("reject unsupported query %o",request=>{
  expect(()=>parseFind(request)).toThrow();
});

test("spatial decisions use the supplied region, row/column overlap, direction and gap",()=>{
  const a={x:200,y:200,width:70,height:40};
  for(const [side,x,y] of [["right",290,204],["left",110,201],["above",200,121],["below",191,261]] as const)
    expect(related({...a,x,y},a,{text:"A",side})).toBe(true);
  expect(related({...a,x:290,y:220},a,{text:"A",side:"right"})).toBe(false);
  expect(related({...a,x:290},a,{text:"A",side:"right",max_gap_px:19})).toBe(false);
  expect(related({...a,x:250},a,{text:"A",side:"right"})).toBe(false);
  expect(withinZone(bottom,within,"bottom")).toBe(true);expect(withinZone(bottom,within,"left")).toBe(false);
});

test("use two full OCR results and select the right duplicate by zone, not by list order",async()=>{
  const read=vi.fn(fakeInk(["取 消","确认","取消"]));
  const result=await locate(query,read);
  expect(result).toMatchObject({verdict:"unique",target:bottom,passes:2,language:"zh-Hans-CN"});expect(read).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(result)).not.toMatch(/确认|取消|取 消/);
  expect((await locate({text:"取消"},fakeInk(["取 消","确认","取消"]))).verdict).toBe("ambiguous");
});

test("word relation requires an unambiguous reference and disallows partial OCR matches",async()=>{
  const q:VisualQuery={text:"Cancel",relative:{text:"Apply",side:"right"}};
  expect(await locate(q,fakeInk(["Cancel","Apply","Cancel"]))).toMatchObject({verdict:"unique",language:"en-US",target:bottom});
  expect((await locate(q,fakeInk(["Apply","Apply","Cancel"]))).verdict).toBe("ambiguous");
  expect((await locate(q,fakeInk(["Cancel","Apply","Cancel all"]))).verdict).toBe("missing");
  expect((await locate(query,fakeInk(["确认","确认","不取消"]))).verdict).toBe("missing");
  expect((await locate(query,fakeInk(["A","B","取消"],["A","B","取 氵 肖"]))).verdict).toBe("uncertain");
  expect((await locate(query,fakeInk(["A","取消","取消"],["A","确认","取消"]))).verdict).toBe("ambiguous");
  const partial=fakeInk(["A","B","取消"]);
  expect((await locate(query,async(...args)=>(await partial(...args)).map(w=>({...w,width:5})))).verdict).toBe("uncertain");
});

test("empty/transparent region, cross-row OCR, cancellation and OCR failure never yield a suggestion",async()=>{
  const f=baseFrame(),read=vi.fn(fakeInk(["A","B","取消"]));
  expect((await locateSemantic(f,{x:200,y:55,width:110,height:65},query,read,new AbortController().signal)).verdict).toBe("missing");
  f.data[4*(60*size.width+80)+3]=0;
  await expect(locateSemantic(f,within,query,read,new AbortController().signal)).rejects.toThrow();
  await expect(locateSemantic(baseFrame(),within,query,read,AbortSignal.abort())).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  await expect(locate(query,async()=>[{text:"取消",x:18,y:56,width:48,height:44}])).rejects.toThrow();
  await expect(locate(query,async()=>{throw Error("no language");})).rejects.toThrow();
});

function icon(kind:string){
  const w=40,h=40,ink=Buffer.alloc(w*h);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const dist=Math.hypot(x-14,y-14);
    if(dist>=10&&dist<=14)ink[y*w+x]=255;
    if(kind!=="ring"&&x>=23&&Math.abs(x-y)<=2)ink[y*w+x]=255;
    if(kind==="broken"&&x<9&&Math.abs(y-14)<2)ink[y*w+x]=0;
    if(kind==="plus"&&(x===14||y===14))ink[y*w+x]=255;
    if(kind==="extra"&&y<4&&x>34)ink[y*w+x]=255;
  }
  return {w,h,ink,contrast:255};
}
test.each(["lens","ring","broken","plus","extra"])("magnifier geometry: %s",kind=>{
  expect(magnifier(icon(kind))).toBe(kind==="lens");
});

test("a detection does not grant permission for sensitive words, weak evidence or unsafe points",()=>{
  const store=new SemanticPins();
  for(const text of ["Delete","Pay","确认","安装","同意","允许","提交","发送"])
    expect(store.issue("w","o1","safe",within,{text},sample)).toBeUndefined();
  for(const delta of [{passes:1},{verdict:"uncertain" as const},{point:{x:bottom.x,y:bottom.y}}])
    expect(store.issue("w","o1","safe",within,query,{...sample,...delta})).toBeUndefined();
});

test.each(["frame","mode","window","expiry","point","scope","token","cancel","replacement"])("semantic binding rejects %s",why=>{
  const {store,when}=pin();
  if(why==="expiry")vi.spyOn(performance,"now").mockReturnValue(performance.now()+31_000);
  try {
    if(why==="point")when.x++;if(why==="scope")when.within.width--;if(why==="token")when.ticket="0".repeat(36);
    if(why==="cancel")store.clear();if(why==="replacement")store.issue("w","o1","safe",within,query,sample);
    expect(()=>store.take(why==="window"?"w2":"w",why==="frame"?"o2":"o1",why==="mode"?"yolo":"safe",when)).toThrow();
  } finally {vi.restoreAllMocks();}
});

test("only a synchronous, one-shot, anchored click with a separate colour result is admitted",async()=>{
  const {store,when}=pin();const binding=store.take("w","o1","safe",when);
  expect(()=>store.take("w","o1","safe",when)).toThrow();
  const click={action:"click" as const,when,expect:lamp};const visual={active:true as const,anchor,steps:[click]};
  const request={action:"run",observation:"computer:observation/o1",visual};expect(flowRequest(request)).toHaveProperty("pixelPlan");
  for(const patch of [{action:"start"},{timeout_ms:5001},{visual:{...visual,steps:[click,click]}},
    {visual:{steps:[{action:"wait",expect:when}]}},{visual:{...visual,steps:[{...click,expect:{...lamp,match:"changed"}}]}},
    ...[{tolerance:1},{min_shift_px:1},{ticket:undefined},{search_px:5},{match:"same"}].map(extra=>({visual:{...visual,steps:[{...click,when:{...when,...extra}}]}}))])
    expect(()=>flowRequest({...request,...patch})).toThrow();
  const original=await png(baseFrame());
  await expect(PixelMatcher.prepare(original,size,visual)).rejects.toThrow();
  await expect(PixelMatcher.prepare(original,size,visual,{...binding,expires:0})).rejects.toThrow();
  await expect(PixelMatcher.prepare(original,size,{...visual,steps:[{...click,expect:{...lamp,y:130}}]},binding)).rejects.toThrow();
  await expect(PixelMatcher.prepare(await png(baseFrame(true)),size,visual,binding)).rejects.toThrow();
});

test("one changed pixel anywhere inside the scope invalidates OCR even if the click point is unchanged",async()=>{
  const {store,when}=pin(),binding=store.take("w","o1","safe",when);
  const visual={anchor,steps:[{action:"click" as const,when,expect:lamp}]};const step=visualSteps(visual)[0];
  const original=await png(baseFrame()),m=await PixelMatcher.prepare(original,size,visual,binding);
  const ready=await m.sample(original,{step,phase:"ready",budget:1000,revision:"r"},"a");
  expect(ready).toMatchObject({state:"matched",location:sample.point});
  const f=baseFrame();rect(f,16,60,1,1,0xff0000);
  const tick={step,phase:"send" as const,budget:1000,revision:"r",locked:sample.point};
  expect(await m.sample(await png(f),tick,"b")).toMatchObject({state:"stop"});
  expect(await m.sample(original,tick,"a")).toMatchObject({state:"stop"});
  const clean=await PixelMatcher.prepare(original,size,visual,binding);
  expect(await clean.sample(original,{...tick,locked:undefined},"c")).toMatchObject({state:"stop"});
  expect(await clean.sample(original,tick,"d")).toEqual({point:sample.point});
});

async function fixture(){
  const initial=await png(baseFrame()),after=await png(baseFrame(true));let serial=0,launched=false;
  const inputs:Record<string,unknown>[]=[];const t={pid:831,window_id:927};
  const driver:Driver={platform:"windows",windowClaims:true,flowWindowReady:async()=>true,activeProof:async()=>"42:1",
    identity:async()=>"life",close:async()=>{},call:async(name,args)=>{
      const ok=(data:Record<string,unknown>)=>({content:[],structuredContent:data});
      if(name==="list_apps")return ok({apps:[{name:"Lab",launch_path:"fixture"}]});
      if(name==="list_windows")return ok({windows:launched?[t]:[]});
      if(name==="launch_app"){launched=true;return ok({pid:t.pid});}
      if(name==="claim_window")return ok({status:"claimed"});
      if(name==="release_window")return ok({status:"released"});
      if(name==="get_window_state")return {content:[{type:"image",mimeType:"image/png",data:(inputs.length?after:initial).toString("base64")}],
        structuredContent:{...t,window_title:"test",window_bounds:{x:0,y:0,...size},capture_id:"s"+(++serial),screenshot_width:size.width,screenshot_height:size.height,
          virtual_desktop:{desktop_id:"11111111-1111-1111-1111-111111111111",on_current_desktop:true,sampled_at_unix_ms:1,desktop_id_error:null,on_current_desktop_error:null},elements:[]}};
      if(name!=="click")throw Error("unexpected input");inputs.push(args);
      return ok({route:"global_input",delivery:{mode:"foreground"},effect:"unverifiable"});
    }};
  const mode=()=>"safe" as const,s=new ComputerSession(driver,mode),r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const opened=await r.perform(addr("computer:machine/local"),".",JSON.stringify({action:"open",app:"Lab"}));
  const win=addr("computer:window/"+opened.details.window_ref);
  const read=async()=>r.shorten("computer:observation/"+(await r.read(win,".",["image"]))!.details.observation_id);
  const observation=await read();recognize.mockReset().mockImplementation(fakeInk(["取消","确认","取消"]));
  const report=await r.vision({observation,within,find:"弹窗底部的取消按钮"},".");
  const when=report.semantic!.when!;
  const plan={action:"run",observation,visual:{active:true,anchor,steps:[{action:"click",when,expect:lamp}]}};
  return {r,read,inputs,report,plan,when};
}
test.each(["ok","stale","tamper","cancel"])("OCR through ComputerResources: %s",async scenario=>{
  const f=await fixture();
  try{
    expect(f.when.ticket.length).toBe(36);expect(f.inputs).toHaveLength(0);expect(recognize).toHaveBeenCalledTimes(2);
    if(scenario==="stale")await f.read();
    if(scenario==="tamper")f.when.x++;
    if(scenario==="cancel")await f.r.cancelFlows();
    if(scenario==="ok"){
      expect(await f.r.flow(f.plan,".")).toMatchObject({outcome:"verified",verified_steps:1});
      expect(f.inputs).toHaveLength(1);expect(f.inputs[0]).toMatchObject({...f.report.semantic!.point,delivery_mode:"foreground",capture_id:"s5"});
    }else{await expect(f.r.flow(f.plan,".")).rejects.toThrow();expect(f.inputs).toHaveLength(0);}
    await expect(f.r.flow(f.plan,".")).rejects.toThrow();expect(recognize).toHaveBeenCalledTimes(2);
  }finally{await f.r.closeAll();}
});
