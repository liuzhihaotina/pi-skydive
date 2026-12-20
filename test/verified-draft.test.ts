import { expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerComputerTools } from "../src/computer-tools.ts";
import { ComputerResources } from "../src/computer-resources.ts";
import { VerifiedDraft, difference, draftRequest } from "../src/verified-draft.ts";
import { createUiResource } from "../src/ui-resources.ts";
import type { Action, ComputerResult } from "../src/session.ts";
import { nativeAttempt } from "../src/action-attempt.ts";
import { actionCapability } from "../src/action-capability.ts";

const target={pid:45,window_id:9};
const input={action:"type",observation:"computer:observation/input",target:"1:b",text:"WPS E2E | 中文输入验证 662212",repair:true};
const missing="WPSE2E| 中文输入验证 662212";
function capture(id:number,value:string|null=null,props:Record<string,unknown>={}):ComputerResult {
  const bounds={x:100,y:100,width:700,height:200};
  const elements=[{element_token:`${id}:0`,element_index:0,role:"Window",enabled:true,offscreen:false},
    {element_token:`${id}:1`,element_index:1,parent_index:0,role:"Edit",enabled:true,offscreen:false,is_password:false,
      automation_id:"Field",name:"Comment",class_name:"Edit",read_only:false,actions:["set_value"],focused:true,
      frame:{x:120,y:140,w:420,h:40},value,...props}];
  const state={...target,window_title:"Fixture",app_name:"lab",window_bounds:bounds,snapshot_id:`s${id}`,elements,elements_complete:true,element_count:2,
    virtual_desktop:{desktop_id:"11111111-1111-1111-1111-111111111111",desktop_id_error:null,on_current_desktop:true,on_current_desktop_error:null,sampled_at_unix_ms:123}};
  const ui=createUiResource(state,"w",String(id),id);
  return {content:[],details:{status:"observed",mode:"safe",observation_id:String(id),state,ui,captured:{ui:true,image:false}}};
}
function lab(req:unknown=input,first=capture(1)) {
  const job=new VerifiedDraft(draftRequest(req),first,target), actions:Action[]=[];
  const c=new AbortController();let n=1;
  const config={allowed:true,proof:"123:1" as string|undefined,route:true,fail:"",values:[null,input.text,input.text] as (string|null)[],
    edit:(v:ComputerResult,_i:number)=>v, beforePermit:()=>{}};
  const run=()=>job.run({signal:c.signal,allowed:()=>config.allowed,proof:async()=>config.proof,
    async sample(){const i=n++;return config.edit(capture(i+1,config.values[Math.min(i-1,config.values.length-1)]),i);},
    async dispatch(action,confirm){
      config.beforePermit();
      if(confirm&&!await confirm())return {content:[],details:{status:"refused",mode:"safe"}};
      actions.push(action);if(config.fail==="throw")throw Error("transport");
      const type=action.action==="type_text",name=type?"type_text":"semantic_action";
      const status=config.fail==="unknown"?"unknown":config.fail==="refused"?"refused":"delivered";
      const capability=actionCapability(action.action,name,type?"foreground":"background",status,
        {delivery:{mode:type?"foreground":"background"},route:config.route?(type?"global_input":"accessibility"):"???"});
      const evidence=nativeAttempt(0,name,{delivery_mode:type?"foreground":"background"},status,capability);
      if(config.fail==="abort")c.abort();
      return {content:[],details:{mode:"safe",status,action_attempts:config.fail==="no_receipt"?[]:[evidence]}};
    },
  });
  return {run,config,c,actions};
}

test.each([true,false])("fast=%s controls both tools, without connecting",fast=>{
  const get=vi.fn(async()=>{throw Error("no driver");});const r=new ComputerResources(get,get,undefined,undefined,()=>"safe",fast);
  const names:string[]=[];registerComputerTools({registerTool:(tool:{name:string})=>names.push(tool.name)} as unknown as ExtensionAPI,r);
  for(const name of ["computer_draft","computer_result"])expect(names.filter(n=>n===name)).toHaveLength(fast?1:0);
  expect(get).not.toHaveBeenCalled();
});

test("strict text comparison preserves whitespace, punctuation, character composition and Unicode code points",()=>{
  expect(difference(input.text,missing)).toEqual({at:3,omitted:true});
  expect(difference("a  b","a b").omitted).toBe(true);
  expect(difference("a😄b","ab").omitted).toBe(true);
  for(const [a,b] of [["abc",""],["x","xz"],["abc","acb"],["é","e\u0301"],["😀","\ud83d"]])expect(difference(a,b).omitted).toBe(false);
  expect(draftRequest({...input,text:" 你好  1 😀 "}).text).toBe(" 你好  1 😀 ");
});

test("no control key, hidden submit, long text or arbitrary action",()=>{
  for(const delta of [{text:"foo\n"},{text:"\r"},{text:"a\tb"},{text:"a\u0000"},{text:""},{text:"a".repeat(1001)},
    {text:"\ud83d"},{submit:true},{action:"paste"},{action:"fill",repair:true},{target:"Edit"},{clipboard:true}])
    expect(()=>draftRequest({...input,...delta})).toThrow();
});

test.each([{is_password:true},{password:true,is_password:false},{is_password:undefined},{read_only:true},{automation_id:""},
  {enabled:false},{offscreen:true},{in_web_content:true},{focused:false},{actions:[]},{value:"user draft"}])("reject unsafe initial field %o",patch=>{
  expect(()=>lab(input,capture(1,null,patch))).toThrow();
});

test("either password flag masks a value in the UI projection",()=>{
  for(const props of [{is_password:true,password:false},{password:true,is_password:false}]){
    const field=capture(1,"private",props).details.ui!.elements[1];expect(field.password).toBe(true);expect(field.value).toBeNull();
  }
});

test("a bounded foreground draft never submits; two fresh reads prove the exact field value",async()=>{
  const f=lab();const r=await f.run();expect(r).toMatchObject({outcome:"verified",effect:"applied",samples:3,repaired:false});
  expect(f.actions).toEqual([{action:"type_text",observation_id:"2",window_ref:"w",delivery_mode:"foreground",text:input.text,delay_ms:0}]);
  expect(JSON.stringify(r)).not.toContain(input.text);
});

test("one correction of a proven omission uses a fresh, targeted absolute value, never replays keys",async()=>{
  const f=lab();f.config.values=[null,missing,missing,missing,missing,input.text,input.text];const r=await f.run();
  expect(r).toMatchObject({outcome:"verified",samples:7,repaired:true});
  expect(f.actions.map(a=>a.action)).toEqual(["type_text","set_value"]);
  expect(f.actions[1]).toMatchObject({element_token:"6:1",observation_id:"6",text:input.text});
  expect(r.action_attempts.map(a=>a.step)).toEqual([0,1]);
});

test("a transient short value does not trigger a correction",async()=>{
  const f=lab();f.config.values=[null,missing,missing,input.text,input.text];expect((await f.run()).outcome).toBe("verified");expect(f.actions.length).toBe(1);
});

test.each(["wrong", "disabled", "changed", "focus", "cancel", "other input", "different control", "same snapshot", "title", "dialog", "stale"])("do not repair on %s", async why=>{
  const f=lab({...input,repair:why!=="disabled"});const value=why==="wrong"?"not ours":missing;f.config.values=[null,value,value,value,why==="changed"?"changed":value];
  f.config.edit=(v,i)=>{
    if(i===3){
      if(why==="focus")v.details.ui!.elements[1].focused=false;
      if(why==="other input")f.config.proof="123:2";
      if(why==="different control")f.config.proof="456:1";
      if(why==="cancel")f.c.abort();
      if(why==="same snapshot")v.details.ui!.snapshot_id="s3";
      if(why==="title")v.details.state!.window_title="other";
      if(why==="dialog")v.details.popup_hint="dialog";
      if(why==="stale")v.details.ui!.complete=false;
    }return v;
  };
  const r=await f.run();expect(["mismatch","unknown"]).toContain(r.outcome);expect(f.actions).toHaveLength(1);
  if(why==="disabled")expect(r.first_difference).toBe(3);
});

test.each(["refused","unknown","throw","abort","no_receipt","no route"])("no other route after %s",async failure=>{
  const f=lab();f.config.fail=failure;f.config.route=failure!=="no route";
  const r=await f.run();expect(r.outcome).toBe(failure==="refused"?"refused":"unknown");expect(f.actions.length).toBe(1);
});

test("a missing focus proof, a changed precondition or user input at final admission stops before any write",async()=>{
  for(const why of ["proof","stale","input","revoked","change"]){const f=lab();
    if(why==="proof")f.config.proof=undefined;
    if(why==="stale")f.config.edit=()=>capture(1);
    if(why==="input")f.config.beforePermit=()=>{f.config.proof="123:8";};
    if(why==="revoked")f.config.allowed=false;
    if(why==="change")f.config.values=["do not change"];
    expect((await f.run()).outcome).toBe("refused");expect(f.actions).toEqual([]);
  }
});

test("check never writes on mismatch; fill does not rewrite an already-correct field",async()=>{
  const f=lab({action:"check",observation:input.observation,target:input.target,text:input.text});f.config.values=[missing];
  expect(await f.run()).toMatchObject({outcome:"mismatch",effect:"not-applied",first_difference:3});expect(f.actions).toEqual([]);
  const good=lab({action:"fill",observation:input.observation,target:input.target,text:input.text},capture(1,input.text));good.config.values=[input.text];
  expect(await good.run()).toMatchObject({outcome:"verified",effect:"not-applied"});expect(good.actions).toEqual([]);
});
