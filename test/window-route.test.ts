import { expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ComputerResources, requireComputerAddress as addr } from "../src/computer-resources.ts";
import { registerComputerTools } from "../src/computer-tools.ts";
import { ComputerSession, type ComputerResult, type Driver } from "../src/session.ts";
import type { WebBrowser } from "../src/web-browser.ts";
import { createUiResource } from "../src/ui-resources.ts";
import { nativeOffer, routeRequest, runRoute, type Offer, type RouteIO } from "../src/window-route.ts";
import type { FlowReceipt } from "../src/window-flow.ts";
import type { ActionAttempt } from "../src/action-attempt.ts";
import { nativeIntent } from "./fixtures/route-intent.ts";

const request=nativeIntent("computer:window/test",0);
const visual={within:request.visual.within,anchor:request.visual.anchor,expect:request.visual.expect};
const target={pid:811,window_id:223};
const desktop={desktop_id:"11111111-2222-3333-4444-555555555555",desktop_id_error:null,on_current_desktop:true,on_current_desktop_error:null,sampled_at_unix_ms:1};
const button={role:"Button",name:"Search",label:"Search",element_token:"e1",enabled:true,offscreen:false,actions:["invoke"],frame:{x:24,y:80,w:105,h:50}};
function nativeView(overrides:Record<string,unknown>[]=[{}]):ComputerResult {
  const elements=[{role:"Window",enabled:true,offscreen:false,element_index:0,element_token:"root"},
    ...overrides.map((item,i)=>({...button,element_token:"e"+(i+1),element_index:i+1,parent_index:0,...item}))];
  const state={...target,window_bounds:{x:0,y:0,width:800,height:530},window_title:"Unfamiliar application",virtual_desktop:desktop,
    snapshot_id:"snap",element_count:elements.length,elements_complete:true,elements};
  return {content:[],details:{mode:"safe",status:"observed",window_ref:"test",target,state,observation_id:"o1",ui:createUiResource(state,"test","o1",1)}};
}
const attempt:ActionAttempt={step:0,attempt:0,requested_route:"native_uia",observed_route:"native_uia",requested_delivery:"not_applicable",
  observed_delivery:"background",operation:"semantic_action",outcome:"delivered",code:null};
const draft={window:request.window,action:"draft",label:"Query",text:"A  数据  23"};
function lab(browser=false){
  const views:string[]=[],flows:object[]=[],calls:string[]=[];const c=new AbortController();
  const config={live:true,bare:false,view:nativeView(),offer:{kind:"control",ref:"e6"} as Offer,rev:"revision",visit:0,changed:false,
    ocr:"unique" as "unique"|"missing"|"ambiguous"|"uncertain",noticket:false,throw:false,cancel:false,
    done:{id:"x",phase:"verify",elapsed_ms:120,outcome:"verified",samples:3,action_attempts:[{...attempt}],verified_steps:1,total:1} as Partial<FlowReceipt>};
  const io:RouteIO={browser,allowed:()=>config.live,
    inspect:async()=>{calls.push("inspect");return {buttons:3,editors:0,documents:1,invoke:3,value:0,navigation:1,walk_ms:55,matches:1};},
    bare:async()=>{calls.push("bare");return config.bare;},
    read:async kind=>{
      views.push(kind);
      if(kind==="ui")return config.view;
      if(kind==="dom")return {content:[],details:{mode:"safe",status:"observed",observation_id:"d",dom:{snapshot:"- button Search [ref=e6]",flowRevision:config.rev,
        title:"Lab",url:"https://example.test/",active:"t1",tabs:[],events:[],truncated:false}}};
      if(kind==="image")return {content:[],details:{mode:"safe",status:"observed",granularity:"image",observation_id:"v1"}};
      return {content:[],details:{mode:"safe",status:"observed",state:{visual_flow:true},page_frame:{id:"f",width:800,height:530}}};
    },
    page:async()=>{calls.push("page");return ++config.visit>1&&config.changed?{kind:"blocked",reason:"changed"}:config.offer;},
    vision:async()=>{calls.push("vision");return {width:800,height:530,within:visual.within,candidates:[],elapsed_ms:42,
      semantic:{verdict:config.ocr,language:"en-US",surfaces:1,passes:2,ocr_ms:40,when:config.noticket?undefined:{x:300,y:160,width:9,height:9,within:visual.within,match:"semantic",ticket:"a".repeat(36)}}};},
    draft:async()=>{calls.push("draft");return {route:"win32-value",outcome:"verified",effect:"applied",expected_units:10,samples:3,repaired:false,elapsed_ms:10,action_attempts:[attempt]};},
    flow:async(command,ref)=>{
      calls.push("flow");flows.push({command,ref});
      if(config.throw)throw Error("not safe to expose");if(config.cancel)c.abort();
      return {backend:config.bare||config.offer.kind==="painted"?(browser?"page-visual":"visual"):browser?"browser":"native",...config.done} as FlowReceipt;
    }};
  return {config,c,views,calls,flows,run:(raw:unknown={...request,visual:browser?visual:request.visual})=>runRoute(routeRequest(raw),io,c.signal)};
}

test.each([true,false])("automatic routing gated by fast=%s",fast=>{
  const get=vi.fn(async()=>{throw Error("no desktop");});const r=new ComputerResources(get,get,undefined,undefined,()=>"safe",fast);
  const names:string[]=[];registerComputerTools({registerTool:(t:{name:string})=>names.push(t.name)} as unknown as ExtensionAPI,r);
  expect(names.filter(n=>n==="computer_route")).toHaveLength(fast?1:0);expect(get).not.toHaveBeenCalled();
});

test("strict operation and evidence validation precede any acquisition",()=>{
  for(const patch of [{action:"submit"},{label:"Send"},{label:"Delete"},{label:"Install"},{label:"Search "},{label:"x\n"},{expect:undefined},
    {action:"draft",text:"a"},{action:"inspect"},{expect:{test_id:"a['id']",value:"OK"}},{timeout_ms:30000},{force:true},{window:""},
    {visual:{...visual,within:{...visual.within,y:12}}},{visual:{...visual,expect:{...visual.expect,y:100}}},
    {visual:{...visual,expect:{...visual.expect,match:"changed"}}}])expect(()=>routeRequest({...request,...patch})).toThrow();
  for(const q of [{...draft,submit:true},{...draft,visual},{...draft,text:"X\n\u0000"},{action:"inspect",label:"private",window:request.window}])
    expect(()=>routeRequest(q)).toThrow();
});

test.each(["empty","ambiguous","disabled","no pattern","masked","no bounds","web","truncated","popup","other desktop","wrong source"])("never infer a visual path from %s UIA",async why=>{
  const f=lab();const change:Record<string,unknown>={};
  if(why==="masked")change.is_password=true;
  if(why==="disabled")change.enabled=false;
  if(why==="no pattern")change.actions=[];
  if(why==="no bounds")change.frame=undefined;
  if(why==="web")change.in_web_content=true;
  const view=nativeView(why==="empty"?[]:why==="ambiguous"?[{},{}]:[change]);
  if(why==="truncated")view.details.ui!.truncated=true;
  if(why==="popup")view.details.popup_hint="dialog";
  if(why==="wrong source")view.details.state!.pid=555;
  if(why==="other desktop")view.details.state!.virtual_desktop={...desktop,on_current_desktop:false};
  f.config.view=view;expect(nativeOffer(view,"Search",false).kind).toBe("blocked");
  expect(await f.run()).toMatchObject({outcome:"refused",effect:"not-applied",action_attempts:[]});
  expect(f.views).toEqual(["ui"]);expect(f.flows).toEqual([]);expect(f.calls).not.toContain("vision");
});

test.each([true,false])("one structured route without pixels, browser=%s",async web=>{
  const f=lab(web);const answer=await f.run();
  expect(answer).toMatchObject({outcome:"verified",effect:"applied",route:web?"dom":"uia"});
  expect(f.views).toEqual([web?"dom":"ui"]);expect(f.flows).toHaveLength(1);
  expect(f.flows[0]).toMatchObject({ref:web?"e6":undefined,command:{action:"run",stable:2,steps:[{action:"click",target:{role:"button",name:"Search"}}]}});
  expect(f.calls).not.toContain("vision");
});

test.each([true,false])("paint must be positively identified and explicitly scoped, browser=%s",async web=>{
  const f=lab(web);f.config.bare=!web;f.config.offer={kind:"painted"};
  const answer=await f.run();expect(answer).toMatchObject({outcome:"verified",route:"vision",effect:"applied"});
  expect(f.views).toEqual(web?["dom","page-image"]:["image"]);expect(f.flows).toHaveLength(1);
  expect(f.flows[0]).toMatchObject({command:{action:"run",visual:{steps:[{when:{match:"semantic"}}]}}});
  expect(JSON.stringify(answer)).not.toContain("a".repeat(36));
});

test.each(["unavailable","missing","ambiguous","uncertain","noticket","no revision","changed","no scope","foreground"])("no painted attempt on %s",async reason=>{
  const f=lab(true);f.config.offer={kind:"painted"};
  if(reason==="unavailable")f.config.offer={kind:"blocked",reason};
  if(reason==="no revision")f.config.rev="";
  if(reason==="changed")f.config.changed=true;
  if(reason==="noticket")f.config.noticket=true;
  if(reason==="missing"||reason==="ambiguous"||reason==="uncertain")f.config.ocr=reason;
  const answer=await f.run({...request,visual:reason==="no scope"?undefined:reason==="foreground"?request.visual:visual});
  expect(answer.outcome).toBe("refused");expect(f.flows.length).toBe(0);
});

test.each(["unknown","throw","cancel","unverified","wrong backend","double","timeout"])("no retry or escalation after %s",async why=>{
  const f=lab();
  if(why==="throw")f.config.throw=true;
  if(why==="unknown")f.config.done.outcome="unknown";
  if(why==="cancel")f.config.cancel=true;
  if(why==="unverified")f.config.done.verified_steps=0;
  if(why==="wrong backend")f.config.done.backend="browser";
  if(why==="double")f.config.done.action_attempts=[attempt,attempt];
  if(why==="timeout")f.config.done.outcome="timed_out";
  const answer=await f.run();expect(answer.effect).toBe("unknown");expect(answer.outcome).not.toBe("verified");
  expect(f.flows).toHaveLength(1);expect(f.calls).not.toContain("vision");expect(JSON.stringify(answer)).not.toContain("not safe to expose");
  if(why==="cancel")expect(answer.action_attempts).toHaveLength(1);
});

test("a named draft is never submitted or sent by pixel",async()=>{
  const f=lab();f.config.view=nativeView([{role:"Edit",name:"Query",is_password:false,automation_id:"query",read_only:false,actions:["set_value"]}]);
  const out=await f.run(draft);expect(out).toMatchObject({outcome:"verified",route:"uia"});expect(JSON.stringify(out)).not.toContain(draft.text);
  expect(f.calls).toEqual(["draft"]);expect(f.flows).toEqual([]);
});
test("profile and location are never input authority; cancelled work never reads a window",async()=>{
  const f=lab();expect(await f.run({window:request.window,action:"inspect"})).toMatchObject({outcome:"observed",effect:"not-applied",detail:"metadata-only"});
  expect(f.views.length).toBe(0);expect(await f.run({window:request.window,action:"locate",label:"Search"})).toMatchObject({outcome:"located",effect:"not-applied"});
  f.config.live=false;expect((await f.run()).outcome).toBe("refused");expect(f.views).toEqual(["ui"]);expect(f.flows).toEqual([]);
});

test("an overlapping input cannot consume a reserved observation; cancellation releases it",async()=>{
  let unblock!:()=>void,started!:()=>void;
  const gate=new Promise<void>(ok=>{unblock=ok;}),began=new Promise<void>(ok=>{started=ok;});
  const driver:Driver={identity:async()=>"life",close:async()=>{},call:async name=>{
    if(name!=="list_windows")throw Error("No physical operation");
    return {content:[],structuredContent:{windows:[{...target,title:"Test - Google Chrome"}]}};
  }};
  const page=vi.fn(async()=>({title:"Test",url:"http://localhost/",active:"t1",tabs:[],snapshot:'- button "Search" [ref=e2]',events:[],flowRevision:"rev"}));
  const call=vi.fn(async(op:string)=>{if(op!=="routeProbe")throw Error("unexpected input");started();await gate;return {kind:"control",ref:"e2"};});
  const web={page,request:call,close:async()=>{}} as unknown as WebBrowser;
  const mode=()=>"safe" as const,s=new ComputerSession(driver,mode,undefined,undefined,async()=>({browser:web,opened:{pid:target.pid,title:"Test",url:"http://localhost/",version:"1"}}));
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  try{
    const opened=await r.perform(addr("computer:machine/local"),".",JSON.stringify({action:"open_browser",browser:"chrome"}));
    const window="computer:window/"+opened.details.window_ref;
    const job=r.autoRoute({...request,window,visual},".");await began;
    await expect(r.read(addr(window),".",["dom"])).rejects.toThrow(/window flow/);
    await expect(r.autoRoute({...request,window,visual},".")).rejects.toThrow();
    await r.cancelFlows();unblock();expect((await job).outcome).toBe("cancelled");expect(call).toHaveBeenCalledOnce();
    expect((await r.read(addr(window),".",["dom"]))?.details.status).toBe("observed");
  }finally{unblock();await r.closeAll();}
});
