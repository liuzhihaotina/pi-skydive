import {expect,test,vi} from "vitest";
import sharp from "sharp";
import {WorkflowMemory,workflowRequest,instantiate,verifiedRun,surface,type Blueprint} from "../src/workflow.ts";
import {flowRequest,type FlowReceipt} from "../src/window-flow.ts";
import {browserAttempt} from "../src/action-attempt.ts";
import {ComputerSession,type Driver,type DriverResult} from "../src/session.ts";
import {ComputerResources,requireComputerAddress as at} from "../src/computer-resources.ts";
import {DesktopActivity} from "../src/desktop-activity.ts";
import {VisualSettings} from "../src/native-visuals.ts";
import {HumanStop} from "../src/human-stop.ts";
import {DesktopTakeover} from "../src/desktop-takeover.ts";

const state=(value:string)=>({target:{test_id:"Result"},value});
const click=(name:string,when:string,after:string)=>({action:"click",target:{role:"button",name},when:state(when),expect:state(after)});
const buttons=[click("Search","Idle","Ready"),click("Preview","Ready","Selected")];
const query="Demo lookup 34",fill={action:"fill",target:{role:"textbox",name:"Query"},text:query};
const find=click("Find","Waiting","Found "+query),preview=click("Details","Found "+query,"Details "+query);
const base={action:"run",observation:"computer:observation/first",steps:[fill,find,preview],workflow:{action:"learn"}};
const id="ffa12b31-2eb7-4070-9ba2-beef51d05adc",window="computer:local/w1ab";
const reuse={action:"run",workflow:{action:"reuse",window,id,value:"Beta"}};
const t:Blueprint={field:"Query",buttons:["Find","Details"],status:"Result",initial:"Waiting",results:["Found","Details"]};

test("learn only a typed slot, never the first literal, then build exact fresh postconditions",()=>{
  const p=workflowRequest(base);if(!("template" in p))throw Error("No template");
  expect(p.template).toEqual(t);expect(JSON.stringify(p.template)).not.toContain(query);
  const copy=surface(p.template);copy.buttons.pop();expect(p.template).toEqual(t);
  const word="新目标 19",steps=instantiate(t,word);
  expect(steps).toEqual([{...fill,text:word,when:state("Waiting")},click("Find","Waiting","Found "+word),click("Details","Found "+word,"Details "+word)]);
  expect(JSON.stringify(steps)).not.toContain(query);
  expect(flowRequest({action:"run",observation:base.observation,steps})).toHaveProperty("plan");
});
test("a verified click chain needs no edit and synthesizes the exact next guard",()=>{
  const {when,...second}=buttons[1];const p=workflowRequest({...base,steps:[buttons[0],second]});
  if(!("template" in p))throw Error("No template");expect(instantiate(p.template)).toEqual(buttons);
  expect(()=>instantiate(p.template,"must not be typed")).toThrow();expect(()=>instantiate(t)).toThrow();
});
test("explicit Chinese names and states are supported, with no translation of arbitrary instructions",()=>{
  const p=workflowRequest({...base,steps:[click("筛选","等待","已筛选"),click("预览","已筛选","完成")]});
  expect(p).toMatchObject({template:{buttons:["筛选","预览"],results:["已筛选","完成"]}});
});
test.each(["start","wait","cancel","status","replay","open"])("only synchronous calls, not %s",action=>{
  expect(()=>workflowRequest({...base,action})).toThrow();
});
test.each([{steps:[]},{steps:[buttons[0]]},{observation:""},{visual:{}},{timeout_ms:20000},{stable:1},{id},{after:1},
  {workflow:{action:"learn",value:"other"}},{workflow:{action:"learn",id}}, {workflow:{action:"reuse",id,window}},
  {workflow:{action:"match",window}}, {workflow:{action:"forget",window,id}}, {workflow:{action:"automatic"}},{unknown:true}])(
  "reject mixed commands before admitting target: %j",patch=>expect(()=>workflowRequest({...base,...patch})).toThrow());
for(const label of ["Send","Delete","Login","Submit","OK","Allow","Yes","Install","Approve","Save","Search ","search","收藏","打招呼","确认","发送","支付","允许"])
  test(`no stored action for ${label}`,()=>expect(()=>workflowRequest({...base,steps:[click(label,"Idle","Ready"),buttons[1]]})).toThrow());
test.each([""," "," leading","trailing ","two\nlines","hi\tthere","a".repeat(81),"http://example.invalid","${secret}","a\u200bb","demo;click","../file","@handle","<button>"])(
  "the query slot cannot carry a command: %j",value=>{
    expect(()=>workflowRequest({action:"run",workflow:{...reuse.workflow,value}})).toThrow();expect(()=>instantiate(t,value)).toThrow();
  });
const malformed=[
  [fill,{...find,action:"enter"}], [fill,{...find,action:"wait"}], [fill,fill], [fill,find,{...preview,text:"b"}],
  [fill,find,click("Find","Found "+query,"Selected "+query)],[{...fill,target:{role:"textbox",name:"Password"}},find],
  [{...fill,expect:state("Idle")},find],[{...fill,when:state("Idle")},find],[{...fill,target:{test_id:"x"}},find],
  [fill,{...find,target:{role:"button",name:"Find",test_id:"x"}}],[fill,buttons[0]],[fill,click("Preview","Idle","Ready "+query)],
  [fill,click("Search","Idle","Found Other")],[fill,find,click("Preview","Idle","Selected "+query)],
  [buttons[0],click("Preview","Ready","Ready")],[click("Search","Ready","Ready"),buttons[1]],
  [buttons[0],click("Preview","Ready","secret")],[buttons[0],{...buttons[1],expect:{target:{test_id:"Other"},value:"Selected"}}],
  [buttons[0],{...buttons[1],expect:{target:{test_id:"Result"},contains:"Selected"}}],
  [{...buttons[0],when:{target:{test_id:"Result"},is:"visible"}},buttons[1]],
  [{...buttons[0],when:undefined},buttons[1]], [click("Search","Unseen","Ready"),buttons[1]],
  [buttons[0],buttons[1],click("View","Selected","Opened"),click("Next","Opened","Done")],
  [buttons[0],{...buttons[1],expect:{target:{test_id:"token"},value:"Selected"}}],
];
malformed.forEach((steps,i)=>test(`unsupported/mismatched chain ${i}`,()=>expect(()=>workflowRequest({...base,steps})).toThrow()));

test("bounded memory, immutable matches, one rotating generation and absolute expiry",()=>{
  let now=1;const db=new WorkflowMemory(()=>now);const entry={ref:"one",scope:"local",proof:"doc",template:structuredClone(t)};
  const learned=db.complete("learn",entry);expect(learned.uses).toBe(1);
  const id=learned.id!;entry.template.buttons.length=0;learned.buttons.length=0;
  const match=db.find("one","local");expect(match.entry.template).toEqual(t);match.entry.template.buttons.length=0;
  expect(()=>db.take(id,"other","local")).toThrow();expect(()=>db.take(id,"one","elsewhere")).toThrow();
  const previous=db.take(id,"one","local");expect(previous.template).toEqual(t);expect(()=>db.take(id,"one","local")).toThrow();
  now+=599999;const next=db.complete("reuse",{...entry,template:t},previous);expect(next.id).not.toBe(id);expect(next.uses).toBe(2);
  now++;expect(()=>db.take(next.id!,"one","local")).toThrow();expect(()=>db.find("one","local")).toThrow();
});
test("one slot per window, at most eight windows, 12 total uses, clear and once retain no new id",()=>{
  const db=new WorkflowMemory(),entry={scope:"local",proof:"doc",template:t,ref:"0"};
  expect(db.complete("once",entry).id).toBeUndefined();expect(()=>db.find("0","local")).toThrow();
  for(let i=0;i<9;i++)db.complete("learn",{...entry,ref:String(i)});
  expect(()=>db.find("0","local")).toThrow();db.clear("2");expect(()=>db.find("2","local")).toThrow();
  const old=db.find("3","local");db.complete("learn",{...entry,ref:"3"});expect(()=>db.take(old.id,"3","local")).toThrow();
  for(let i=2;i<=12;i++){
    const x=db.take(db.find("3","local").id,"3","local"),n=db.complete("reuse",{...entry,ref:"3"},x);
    expect(n.uses).toBe(i);expect(n.state).toBe(i===12?"exhausted":"reused");
  }
  expect(()=>db.find("3","local")).toThrow();db.clear();expect(()=>db.find("4","local")).toThrow();
});
test.each(["unknown","timed_out","cancelled","stopped","wrong route","partial","attempt","order","missing","extra","unverified"])("no learning after %s",kind=>{
  const a=browserAttempt({action:"click"},undefined,"delivered");
  const r:FlowReceipt={id:"test",backend:"browser",outcome:"verified",total:2,verified_steps:2,samples:12,elapsed_ms:1,phase:"verify",action_attempts:[a,{...a,step:1}]};
  expect(verifiedRun(r,2,"browser")).toBe(true);
  if(kind==="wrong route")a.observed_route="native_input";
  else if(kind==="partial")r.verified_steps--;
  else if(kind==="attempt")a.attempt++;
  else if(kind==="order")a.step++;
  else if(kind==="missing")r.action_attempts.pop();
  else if(kind==="extra")r.action_attempts.push(a);
  else if(kind==="unverified")a.outcome="unknown";
  else r.outcome=kind as FlowReceipt["outcome"];
  expect(verifiedRun(r,2,"browser")).toBe(false);
});

// Exercise real registration, native plan validation, session queue, and control
// token consumption without real input. Status comes only from the fake app.
async function fixture(){
  const cwd="/project",target={pid:54,window_id:91},human=new HumanStop();
  const png=await sharp({create:{width:300,height:260,channels:3,background:"white"}}).png().toBuffer();
  const activity=new DesktopActivity(new VisualSettings(),()=>"test",human);
  activity.attach({send:async()=>true});await activity.begin("workflow");
  const cfg={open:false,life:"same",title:"Local",mode:"safe" as "safe"|"yolo",status:"Idle",trace:[] as string[],change:false,serial:0,clock:44,ambiguous:false,uncertain:false};
  const ok=(structuredContent:Record<string,unknown>):DriverResult=>({content:[],structuredContent});
  const driver:Driver={platform:"windows",identity:async()=>cfg.life,windowClaims:true,semanticActions:true,desktopActivity:activity,
    takeover:new DesktopTakeover(human,async()=>cfg.clock),flowWindowReady:async()=>true,close:async()=>{},get inputStopped(){return human.stopped;},
    call:vi.fn<Driver["call"]>(async(name,args)=>{
      if(name==="list_apps")return ok({apps:[{name:"Chart",launch_path:"fixture"}]});
      if(name==="list_windows")return ok({windows:cfg.open?[target]:[]});
      if(name==="launch_app"){cfg.open=true;return ok({pid:target.pid});}
      if(name==="claim_window")return ok({status:"claimed"});if(name==="release_window")return ok({status:"released"});
      if(name==="get_window_state"){
        const snapshot_id="w"+(++cfg.serial);
        const elements=[{role:"Window",label:cfg.title},{role:"Button",label:"Search",automation_id:"Search",actions:["invoke"]},
          {role:"Button",label:"Preview",automation_id:cfg.change?"other":"Preview",actions:["invoke"]},{role:"Text",automation_id:"Result",label:cfg.status},
          ...(cfg.ambiguous?[{role:"Button",label:"Search",automation_id:"dup",actions:["invoke"]}]:[])]
          .map((e,i)=>({...e,element_token:`${snapshot_id}:${i}`,element_index:i,depth:i?1:0,enabled:true,offscreen:false,frame:{x:50,y:35*i,w:70,h:22}}));
        const shot=ok({...target,snapshot_id,window_title:cfg.title,window_bounds:{x:20,y:20,width:300,height:260},elements,elements_complete:true,
          screenshot_width:300,screenshot_height:260,capture_id:'c'+cfg.serial,
          virtual_desktop:{desktop_id:"11111111-2222-3333-4444-555555555555",on_current_desktop:true,sampled_at_unix_ms:10,on_current_desktop_error:null,desktop_id_error:null}});
        if(args.include_screenshot!==false)shot.content.push({type:"image",mimeType:"image/png",data:png.toString("base64")});
        return shot;
      }
      if(name!=="semantic_action" || args.operation!=="invoke")throw Error("Unexpected command");
      cfg.trace.push(String(args.element_token));cfg.status=cfg.status==="Idle"?"Ready":"Selected";
      if(cfg.uncertain)return {...ok({status:"unknown",attempted:true,code:"semantic_provider_failed"}),isError:true};
      return ok({operation:"invoke",pattern:"invoke",route:"accessibility",effect:"unverifiable",delivery:{mode:"background"},fallback:false});
    })};
  const s=new ComputerSession(driver,()=>cfg.mode),r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,()=>cfg.mode,true);
  r.enableWorkflows();human.onStop(()=>{void r.revokeInput();});
  const launch=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open",app:"Chart"}));
  expect(launch.details.window_ref,JSON.stringify(launch.content.filter(b=>b.type==='text'))).toBeTruthy();
  const win=at("computer:window/"+launch.details.window_ref),observation="computer:observation/"+(await r.read(win,cwd,["ui"]))!.details.observation_id;
  const learn=()=>r.flow({...base,steps:buttons,observation},cwd);
  return {r,cfg,learn,win,driver,activity,cwd,human,observation};
}

test("lookahead defaults on for a workflow and can replace one readiness walk; explicit false keeps serial and it is never stored",async()=>{
  const f=await fixture();
  try{
    const start=f.cfg.serial;
    const learned=await f.r.flow({...base,steps:buttons,observation:f.observation,workflow:{action:"learn"}},f.cwd);
    expect(learned.outcome).toBe("verified");expect(learned.pipeline).toEqual({probes:2,shared:1,discarded:0});
    expect(learned.samples).toBe(7);expect(f.cfg.trace).toEqual([`w${start+3}:1`,`w${start+7}:2`]);
    const prior=f.cfg.serial;f.cfg.status="Idle";await f.r.finishTurn(false);
    const again=await f.r.flow({action:"run",workflow:{action:"reuse",window:f.win.source,id:learned.workflow!.id,pipeline:false}},f.cwd);
    expect(again.pipeline).toBeUndefined();expect(again.samples).toBe(8);expect(f.cfg.serial-prior).toBe(11);
  }finally{await f.r.closeAll();}
});

test("real resource binding: settlement spends observations but retains only a verified template; a concurrent second run is refused",async()=>{
  const f=await fixture();const learned=await f.learn();expect(learned.workflow?.state).toBe("learned");
  const id=learned.workflow!.id!,window=f.win.source;
  const request={action:"run",workflow:{action:"reuse",id,window}};
  f.cfg.status="Idle";await f.r.finishTurn(false);
  const note=await f.r.matchWorkflow({action:"run",workflow:{action:"match",window}},f.cwd);
  expect(note.id).toBe(id);expect(f.cfg.trace).toHaveLength(2);
  const run=f.r.flow(request,f.cwd);await expect(f.r.flow(request,f.cwd)).rejects.toThrow();const reused=await run;
  expect(reused.workflow).toMatchObject({state:"reused",uses:2});expect(reused.workflow!.id).not.toBe(id);expect(f.cfg.trace).toHaveLength(4);
  expect(new Set(f.cfg.trace).size).toBe(4);await expect(f.r.flow(request,f.cwd)).rejects.toThrow();
  f.r.forgetWorkflow({action:"run",workflow:{action:"forget",id:reused.workflow!.id,window}},f.cwd);
  await expect(f.r.matchWorkflow({action:"run",workflow:{action:"match",window}},f.cwd)).rejects.toThrow();await f.r.closeAll();
});

test.each(["revoke","abort","release","title","control","scope","wrong state","unverified"])("reuse veto: %s",async kind=>{
  const f=await fixture();const learned=await f.learn();const id=learned.workflow!.id!,window=f.win.source;
  const request={action:"run",workflow:{action:"reuse",id,window}};
  f.cfg.status="Idle";f.cfg.trace.length=0;
  if(kind==="revoke")await f.r.revokeInput();
  if(kind==="abort")await f.r.finishTurn(true);
  if(kind==="release")await f.r.claim(f.win,f.cwd,false);
  if(kind==="title")f.cfg.title="Changed";
  if(kind==="control")f.cfg.change=true;
  if(kind==="wrong state")f.cfg.status="Found";
  if(kind==="unverified")f.cfg.uncertain=true;
  const result=await f.r.flow(request,kind==="scope"?"/other":f.cwd).catch(()=>undefined);
  expect(result?.workflow).toBeUndefined();expect(f.cfg.trace.length).toBe(kind==="unverified"?1:0);
  if(kind!=="scope")await expect(f.r.flow(request,f.cwd)).rejects.toThrow();
  await f.r.closeAll();
});

test.each(["ambiguous","wrong status","mode","prior stop","inactive","no guard","unverified","bad reference"])("no native recipe from %s",async reason=>{
  const f=await fixture();
  if(reason==="ambiguous")f.cfg.ambiguous=true;
  if(reason==="wrong status")f.cfg.status="Changed";
  if(reason==="mode")f.cfg.mode="yolo";
  if(reason==="prior stop")f.human.stop();
  if(reason==="inactive")await f.activity.end("completed");
  if(reason==="no guard")Object.assign(f.driver,{takeover:undefined});
  if(reason==="unverified")f.cfg.uncertain=true;
  if(reason==="bad reference")f.cfg.life="different";
  const result=await f.learn().catch(()=>undefined);
  expect(result?.workflow).toBeUndefined();expect(f.cfg.trace).toHaveLength(reason==="unverified"?1:0);
  expect(result?.outcome).not.toBe("verified");await f.r.closeAll();
});
