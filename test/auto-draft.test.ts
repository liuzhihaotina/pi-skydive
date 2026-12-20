import { expect, test, vi } from "vitest";
import { nativeWriter } from "../src/auto-draft.ts";
import { draftRequest, type DraftIO } from "../src/verified-draft.ts";
import { createUiResource } from "../src/ui-resources.ts";
import { ComputerResources, requireComputerAddress } from "../src/computer-resources.ts";
import { ComputerSession, type Action, type ComputerResult, type Driver } from "../src/session.ts";
import type { WebBrowser } from "../src/web-browser.ts";
import { pageDraft, type PageDraft } from "../src/web-draft.ts";
import type { Page } from "playwright-core";

const target = { pid: 13, window_id: 26 };
const text = "A  数据 / work_01.txt  ";
const auto = { action: "auto", observation: "computer:observation/a", target: "1:b", text };
const rich = { class_name: "WindowsForms10.RichEdit20W.app.example" };
function view(i: number, value: string | null, attributes: Record<string, unknown> = {}): ComputerResult {
  const elements = [
    { role: "Window", element_index: 0, element_token: `${i}:0`, enabled: true, offscreen: false },
    { role: "Edit", element_index: 1, parent_index: 0, element_token: `${i}:1`, enabled: true, offscreen: false,
      class_name: "Edit", name: "Field", automation_id: "sample", read_only: false, focused: true, is_password: false,
      actions: ["set_value"], frame: { x: 50, y: 50, w: 250, h: 110 }, value, ...attributes },
  ];
  const state = { ...target, window_title: "Unseen app", app_name: "not-a-known-program", snapshot_id: `s${i}`,
    elements, elements_complete: true, element_count: 2, window_bounds: {x:0,y:0,width:400,height:500},
    virtual_desktop: {desktop_id:"11111111-1111-1111-1111-111111111111",desktop_id_error:null,on_current_desktop:true,on_current_desktop_error:null,sampled_at_unix_ms:12} };
  const ui = createUiResource(state,"win",String(i),i);
  return { content: [], details: { status:"observed", mode:"safe", observation_id:String(i), state, ui, captured:{ui:true,image:false} } };
}
function fixture(request:unknown=auto, props:Record<string,unknown>={}, before:string|null=null) {
  const writes:Action[]=[];
  const writer=nativeWriter(draftRequest(request),view(1,before,props),target);
  const flags={ actual:text as string|null, token:"1:2" as string|undefined, active:true, failed:false, before,
    edit:(_i:number)=>({} as Record<string,unknown>), beforeSend:()=>{} };
  let id=1;
  const io:DraftIO={allowed:()=>flags.active,signal:new AbortController().signal,
    sample:async()=>view(++id,writes.length?flags.actual:flags.before,{...props,...flags.edit(id)}),
    proof:vi.fn(async()=>flags.token),
    dispatch:async(action,confirm)=>{
      flags.beforeSend();
      if(confirm&&!await confirm())return {content:[],details:{mode:"safe",status:"refused"}};
      writes.push(action);
      const isValue=action.action==="set_value";
      return {content:[],details:{mode:"safe",status:flags.failed?"unknown":"delivered",action_attempts:[{step:0,attempt:0,
        requested_route:isValue?"native_uia":"native_input",observed_route:isValue?"native_uia":"native_input",
        requested_delivery:isValue?"not_applicable":"foreground",observed_delivery:isValue?"background":"foreground",
        code:null,operation:isValue?"semantic_action":"type_text",outcome:flags.failed?"unknown":"delivered"}]}};
    }};
  return {writes,flags,io,run:()=>writer.run(io)};
}

test("V10 accepts only explicitly scoped auto/check values, not ambiguous keys or legacy submit",()=>{
  for(const ref of ["1:b","e4","f2e9"])expect(draftRequest({...auto,target:ref,text:"a\n\n b 🐾 "}).target).toBe(ref);
  expect(draftRequest({...auto,text:"a".repeat(2000)}).text.length).toBe(2000);
  for(const change of [{action:"fill",before:""},{action:"type",text:"a\nb"},{action:"check",before:"a"},{action:"type",target:"e12"},
    {repair:true},{submit:true},{target:"field"},{target:"e1]"},{text:"x\ry"},{text:"x\ty"},{before:"a\u0000"},{text:"😀".repeat(1001)}])
    expect(()=>draftRequest({...auto,...change})).toThrow();
});

test("choose direct UIA before keys, compare past the 1024-unit projection and never echo input",async()=>{
  const long="a".repeat(1998)+"结束";
  const f=fixture({...auto,text:long});f.flags.actual=long;
  const answer=await f.run();expect(answer).toMatchObject({route:"win32-value",outcome:"verified",observed_units:2000});
  expect(f.writes).toEqual([{action:"set_value",text:long,element_token:"2:1",window_ref:"win",observation_id:"2"}]);
  expect(JSON.stringify(answer)).not.toContain("结束");
  const g=fixture({...auto,text:long});g.flags.actual=long.slice(0,-1)+"错";
  expect(await g.run()).toMatchObject({outcome:"mismatch",first_difference:1999});expect(g.writes.length).toBe(1);
});

test("native multiline wire encoding preserves empty lines and space runs",async()=>{
  const f=fixture({...auto,text:"\n a  b\n\n末尾  "});f.flags.actual="\r\n a  b\r\n\r\n末尾  ";
  expect(await f.run()).toMatchObject({outcome:"verified"});expect(f.writes[0]).toMatchObject({text:f.flags.actual});
  expect(f.io.proof).toHaveBeenCalledWith("",expect.anything(),"multiline");
  expect(()=>fixture({...auto,text:"a".repeat(1999)+"\n"})).toThrow(/CRLF/);
});

test("RichEdit terminal mark requires independent proof, including for read-only verification",async()=>{
  const f=fixture({...auto,text:"a\nb"},rich);f.flags.actual="a\rb\r";
  expect(await f.run()).toMatchObject({outcome:"verified",route:"win32-rich"});
  const g=fixture({...auto,action:"check",text:"a\nb"},rich,"a\rb\r");g.flags.token=undefined;
  expect((await g.run()).outcome).not.toBe("verified");expect(g.writes).toHaveLength(0);
  const h=fixture({...auto,text:"a\nb"},rich);h.flags.actual="a\rb\r\r";
  expect(await h.run()).toMatchObject({outcome:"mismatch"});expect(h.writes).toHaveLength(1);
});

test("a distinct provider cannot prove empty by omission, nor acquire a multiline or key capability by application name",async()=>{
  const provider={class_name:"ControlProvider"};const a=fixture(auto,provider);
  expect((await a.run()).outcome).toBe("refused");expect(a.writes).toHaveLength(0);
  const b=fixture(auto,provider,"");expect(await b.run()).toMatchObject({route:"uia-value",outcome:"verified"});expect(b.io.proof).not.toHaveBeenCalled();
  expect(()=>fixture({...auto,text:"a\nb"},provider,"")).toThrow();expect(()=>fixture(auto,{...provider,actions:[]})).toThrow();
});

test("if and only if no value provider exists, choose focused plain batch before any attempt",async()=>{
  const f=fixture(auto,{actions:[]});expect(await f.run()).toMatchObject({route:"native-batch",outcome:"verified"});
  expect(f.writes).toEqual([{window_ref:"win",observation_id:"2",action:"type_text",delivery_mode:"foreground",delay_ms:0,text}]);
  const bad=fixture();bad.flags.failed=true;
  expect(await bad.run()).toMatchObject({outcome:"unknown"});expect(bad.writes.map(w=>w.action)).toEqual(["set_value"]);
});

test("existing plain draft requires matching preimage; matching final value is a no-op",async()=>{
  const blocked=fixture(auto,{},"unrelated");expect((await blocked.run()).outcome).toBe("refused");expect(blocked.writes).toHaveLength(0);
  const explicit=fixture({...auto,before:"prior"},{},"prior");expect((await explicit.run()).outcome).toBe("verified");expect(explicit.writes).toHaveLength(1);
  const done=fixture(auto,{},text);expect(await done.run()).toMatchObject({outcome:"verified",effect:"not-applied"});expect(done.writes).toEqual([]);
  expect(()=>fixture({...auto,before:"prior"},rich,"prior")).toThrow();
});

test.each([{is_password:true},{is_password:undefined},{read_only:true},{enabled:false},{offscreen:true},{focused:false},
  {in_web_content:true},{automation_id:""},{role:"Pane"},{role:"Document"},{value_truncated:true}])("unsafe control before dispatch %o",props=>{
  expect(()=>fixture(auto,props)).toThrow();
});

test.each(["moved","focus","proof","permission","value","password"])("preflight stops on %s",async why=>{
  const f=fixture();
  if(why==="permission")f.flags.active=false;
  if(why==="proof")f.flags.beforeSend=()=>{f.flags.token="1:3";};
  if(why==="value")f.flags.before="other";
  if(why==="moved")f.flags.edit=()=>({frame:{x:180,y:150,w:250,h:110}});
  if(why==="focus")f.flags.edit=()=>({focused:false});
  if(why==="password")f.flags.edit=()=>({is_password:true});
  expect((await f.run()).outcome).toBe("refused");expect(f.writes).toHaveLength(0);
});

test("a field without AutomationId may verify an exact value, but has no write authority",async()=>{
  const f=fixture({...auto,action:"check"},{automation_id:null,in_web_content:true},text);
  expect(await f.run()).toMatchObject({route:"native-check",outcome:"verified",action_attempts:[]});
});

const pageReq:PageDraft={action:"auto",revision:"rev",ref:"f1e5",text,before:""};
function mockPage() {
  const sample={route:"dom-input",focused:true,decorated:false,max:-1,box:{x:2,y:2,width:120,height:25},value:""};
  const config={count:1,visible:true,changed:false,blocked:false,lost:false,fail:false,writeValue:text};
  const el={evaluate:vi.fn(async()=>config.visible?{...sample}:null),dispose:vi.fn(async()=>{}),
    focus:vi.fn(async()=>{sample.focused=true;}),fill:vi.fn(async()=>{if(config.fail)throw Error("transport");sample.value=config.writeValue;if(config.lost)sample.focused=false;})};
  const page={getByRef:()=>({elementHandles:async()=>Array(config.count).fill(el)})} as unknown as Page;
  const controller=new AbortController();
  return {sample,config,el,controller,run:(req=pageReq)=>pageDraft(page,req,controller.signal,()=>!config.changed,async()=>config.blocked)};
}
test.each(["ambiguous","hidden","cancel","early change","blocked","too short","prior mismatch","decorated","lost focus","transport","changed on focus"])("browser guard: %s",async reason=>{
  const f=mockPage();
  switch(reason){
    case "ambiguous":f.config.count=2;break;
    case "hidden":f.config.visible=false;break;
    case "cancel":f.controller.abort();break;
    case "early change":f.config.changed=true;break;
    case "blocked":f.config.blocked=true;break;
    case "too short":f.sample.max=1;break;
    case "prior mismatch":f.sample.value="other";break;
    case "decorated":f.sample.decorated=true;break;
    case "lost focus":f.config.lost=true;break;
    case "transport":f.config.fail=true;break;
    case "changed on focus":f.sample.focused=false;f.el.focus.mockImplementationOnce(async()=>{f.sample.focused=true;f.sample.value="other";});break;
  }
  const dispatched=["lost focus","transport"].includes(reason);
  expect(await f.run()).toMatchObject({outcome:dispatched?"unknown":"refused",attempted:dispatched});
  expect(f.el.fill).toHaveBeenCalledTimes(dispatched?1:0);
});

test("browser check is strictly read-only and reports differences without values",async()=>{
  const f=mockPage();f.sample.value="A 数据 private";
  const r=await f.run({...pageReq,action:"check"});expect(r).toMatchObject({outcome:"mismatch",first_difference:2,attempted:false});
  expect(JSON.stringify(r)).not.toContain("private");expect(f.el.focus).not.toHaveBeenCalled();expect(f.el.fill).not.toHaveBeenCalled();
});

test("page replacement requires an exact authorized prior value",async()=>{
  const f=mockPage();f.sample.value="prior";
  expect(await f.run({...pageReq,before:"prior"})).toMatchObject({outcome:"verified",attempted:true});
  expect(await f.run()).toMatchObject({outcome:"verified",attempted:false});expect(f.el.fill).toHaveBeenCalledOnce();
});

async function fixturePage(revision="rev") {
  const driver:Driver={identity:vi.fn(async()=>"life"),close:async()=>{},call:vi.fn(async name=>{
    if(name!=="list_windows")throw Error("No desktop input");
    return {content:[],structuredContent:{windows:[{pid:41,window_id:77,title:"Demo - Google Chrome"}]}};
  })};
  const request=vi.fn(async (_op:string,_args:PageDraft,_signal:AbortSignal)=>({route:"dom-input",outcome:"verified",attempted:true,delivered:true,samples:4,observed_units:text.length}));
  const browser={page:async()=>({title:"Demo",url:"http://localhost/",active:"t1",tabs:[],snapshot:'- textbox "Field" [ref=f1e5]',events:[],flowRevision:revision}),request,close:async()=>{}} as unknown as WebBrowser;
  const mode=()=>"safe" as const;
  const session=new ComputerSession(driver,mode,undefined,undefined,async()=>({browser,opened:{pid:41,title:"Demo",url:"http://localhost/",version:"1"}}));
  const resources=new ComputerResources(async()=>session,()=>session.close(),undefined,undefined,mode,true);
  const opened=await resources.perform(requireComputerAddress("computer:machine/local"),".",JSON.stringify({action:"open_browser",browser:"chrome"}));
  const win=requireComputerAddress("computer:window/"+opened.details.window_ref);
  const read=async()=>resources.shorten("computer:observation/"+(await resources.read(win,".",["dom"]))!.details.observation_id);
  const p={...auto,observation:await read(),target:"f1e5"};
  return {driver,request,resources,p,read};
}
test("host consumes an exact page observation at most once, never treats an absent ref as a locator",async()=>{
  const f=await fixturePage();
  try {
    await expect(f.resources.draft({...f.p,target:"e40"},".")).rejects.toThrow();expect(f.request).not.toHaveBeenCalled();
    expect(await f.resources.draft(f.p,".")).toMatchObject({outcome:"verified",route:"dom-input",action_attempts:[{operation:"fill",observed_route:"browser_locator"}]});
    await expect(f.resources.draft(f.p,".")).rejects.toThrow();expect(f.request).toHaveBeenCalledOnce();
  } finally {await f.resources.closeAll();}
});
test.each(["no revision","stale","stopped","unconfirmed","cancellation"])("browser host fails closed on %s",async why=>{
  const f=await fixturePage(why==="no revision"?"":"rev");
  try {
    if(why==="stale")await f.read();
    if(why==="stopped")Object.defineProperty(f.driver,"inputStopped",{value:true});
    if(why==="unconfirmed"||why==="cancellation"){
      f.request.mockImplementationOnce(async (_op,_args,signal)=>{
        if(why==="cancellation"){await f.resources.cancelFlows();expect(signal.aborted).toBe(true);}
        return {route:"dom-input",outcome:"verified",attempted:true,delivered:true,samples:why==="unconfirmed"?1:4,observed_units:text.length};
      });
      expect(await f.resources.draft(f.p,".")).toMatchObject({outcome:"unknown",effect:"unknown"});expect(f.request).toHaveBeenCalledOnce();
    }else{await expect(f.resources.draft(f.p,".")).rejects.toThrow();expect(f.request).not.toHaveBeenCalled();}
  }finally{await f.resources.closeAll();}
});
