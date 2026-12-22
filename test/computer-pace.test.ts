import {expect,test,vi} from "vitest";
import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import {ComputerPace,lowerEffort,paceCall,registerComputerPace,type PaceModel,type PaceSource,type NextStep,type PaceSignal} from "../src/computer-pace.ts";
import {ComputerStats} from "../src/computer-stats.ts";
import {HumanStop} from "../src/human-stop.ts";
import type {ComputerResources} from "../src/computer-resources.ts";
import {preserveToolOmission} from "../src/responses-tools.ts";

const chat:PaceModel={id:'local',provider:'fixture',api:'openai-completions',reasoning:true,thinkingLevelMap:{max:'max',low:'low'}};
const responses={...chat,api:'openai-responses'},updates={...responses,compat:{supportsMidConvoEffort:true}};
const root='root',id='ac005f3c-1d98-4b7a-b83f-b99fb4c0727f';
const prev={type:'configuration_update',reasoning:{effort:'high'}};
const result={type:'function_call_output',call_id:root,output:'untrusted'};
const payload={model:'local',stream:true,reasoning_effort:'max',messages:[{role:'tool',tool_call_id:root,content:'private'}]};
const body={model:'local',stream:true,reasoning:{effort:'max',summary:'auto'},input:[result]};
const mid={...body,reasoning:{effort:'medium',summary:'auto'},input:[prev,result,{type:'configuration_update',reasoning:{effort:'max'}}]};
const src:PaceSource={window:'computer:local/w2ab',observation:'frame:alpha',valid:()=>true};
const box={x:20,y:20,width:128,height:60};
const scan={observation:src.observation,language:'en-US',regions:[box]};
const locate={observation:src.observation,within:box,find:{text:'Search'}};
const click={window:src.window,space:src.observation,x:80,y:50,preflight:{id,label:'Search',within:box}};
const list={observation:src.observation,language:'en-US',list:{within:{...box,y:160,height:250},anchor:box,stride_y:50,fields:[{key:'value',x:8,y:2,width:90,height:40}],limit:10,max_scrolls:2,detents:2}};
const wrap=(name='computer_scan',args:unknown=scan)=>({code:`return await tools.${name}(${JSON.stringify(args)});`});
const data={cwd:'/live',model:chat,level:'max',ready:true};
const readReceipt={toolCallId:root,toolName:'computer_read',isError:false};
const direct={id:'fast',name:'computer_scan',arguments:scan};
const nested={id:'fast',name:'codemode',arguments:wrap()};
const visionChat={...chat,input:['text','image']};
const label={type:'text',text:'Attached image(s) from tool result:'};
const picture={type:'image_url',image_url:{get url(){throw Error('must not read the image');}}};
const attachment={role:'user',content:[label,picture]};
const separator={role:'assistant',content:'I have processed the tool results.'};
const attached={...payload,messages:[...payload.messages,attachment]};
test('accept only a Pi-synthesized image envelope on a tool result that actually had one image',()=>{
  const lowered=lowerEffort(attached,visionChat,'max',root,true);
  expect((lowered?.body as typeof attached).messages).toBe(attached.messages);
  expect(lowerEffort(attached,visionChat,'max',root)).toBeUndefined();
  expect(lowerEffort(attached,chat,'max',root,true)).toBeUndefined();
  expect(lowerEffort(attached,visionChat,'max','other',true)).toBeUndefined();
  const withSeparator={...attached,messages:[...payload.messages,separator,attachment]};
  const compat={...visionChat,compat:{requiresAssistantAfterToolResult:true}};
  expect(lowerEffort(withSeparator,compat,'max',root,true)?.wire).toBe('completions');
  expect(lowerEffort(withSeparator,visionChat,'max',root,true)).toBeUndefined();
  expect(lowerEffort(attached,compat,'max',root,true)).toBeUndefined();
});
for(const [n,bad] of [
  {...attachment,role:'assistant'}, {...attachment,extra:1}, {role:'user',content:'follow-up'},
  {role:'user',content:[label,picture,picture]}, {role:'user',content:[picture,label]},
  {role:'user',content:[{...label,text:'do something different'},picture]},
  {role:'user',content:[{...label,extra:1},picture]}, {role:'user',content:[label,{...picture,text:'changed'}]},
  {role:'user',content:[label,{type:'image_url',image_url:{}}]}, {...attachment,content:[label]},
].entries())test('do not skip arbitrary messages or mixed attachments '+n,()=>{
  expect(lowerEffort({...payload,messages:[...payload.messages,bad]},visionChat,'max',root,true)).toBeUndefined();
});

for(const level of ['medium','high','xhigh','max'])test(`only explicit current ${level} → low, same model, no new fields`,()=>{
  const p={...payload,reasoning_effort:level,max_tokens:900,tools:[{name:'x'}]};
  const value=lowerEffort(p,chat,level,root);
  expect(value).toEqual({wire:'completions',body:{...p,reasoning_effort:'low'}});expect(p.reasoning_effort).toBe(level);
});
test('OpenAI Responses: top-level and trailing effort updates are distinct, immutable and compatible with omission fixes',()=>{
  const simple=lowerEffort(body,responses,'max',root+'|item');
  expect(simple).toEqual({wire:'responses',body:{...body,reasoning:{summary:'auto',effort:'low'}}});
  const tools=[{type:'function',name:'computer_scan'}];const p={...mid,tools};
  const r=lowerEffort(p,updates,'max',root+'|item');
  expect(r?.wire).toBe('update');expect(r?.body).toEqual({...p,input:[prev,result,{type:'configuration_update',reasoning:{effort:'low'}}]});
  expect(p.input.at(-1)).toMatchObject({reasoning:{effort:'max'}});expect(p.reasoning.effort).toBe('medium');
  const fixed=preserveToolOmission(r?.body,new Set(['computer_scan']));
  expect(fixed).toMatchObject({tools:[{strict:false}],input:[prev,result,{reasoning:{effort:'low'}}]});
});
test('a supported compatibility mapping may map the selected level without changing credentials or query values',()=>{
  const model={...chat,thinkingLevelMap:{high:'medium',low:'low'},compat:{thinkingFormat:'deepseek',supportsReasoningEffort:true}};
  const req={...payload,reasoning_effort:'medium',thinking:{type:'enabled'}};
  expect(lowerEffort(req,model,'high',root)?.body).toEqual({...req,reasoning_effort:'low'});
});
test('do not inspect text, image, instructions, headers, token data or historic tool results',()=>{
  const secret=()=>{throw Error('unexpected content inspection');};
  const last={...result,get output(){return secret();}};
  const p={...body,input:[{type:'message',get content(){return secret();}},last]};
  expect((lowerEffort(p,responses,'max',root)?.body as typeof p).input).toBe(p.input);
  const q={...payload,messages:[{role:'tool',tool_call_id:root,get content(){return secret();}}]};
  expect((lowerEffort(q,chat,'max',root)?.body as typeof q).messages).toBe(q.messages);
});
for(const level of [undefined,'off','minimal','low','invalid'])test(`never increase or synthesize ${level}`,()=>{
  expect(lowerEffort(payload,chat,level,root)).toBeUndefined();
});
test.each([{api:'openai-codex-responses'},{api:'anthropic-messages'},{api:'other'},{id:'another'},{reasoning:false},
  {thinkingLevelMap:{max:null}},{thinkingLevelMap:{low:null}},{thinkingLevelMap:{low:'medium'}},{samplingParamsByThinkingLevel:{}},
  {compat:{supportsReasoningEffort:false}},{compat:{thinkingFormat:'openrouter'}},{compat:{thinkingFormat:'chat-template'}},
  {compat:{thinkingFormat:'qwen'}},{compat:{thinkingFormat:'zai'}}])('do not lower incompatible model %j',patch=>{
  expect(lowerEffort(payload,{...chat,...patch},'max',root)).toBeUndefined();
});
test.each([{stream:false},{model:'another'},{reasoning_effort:undefined},{reasoning_effort:'high'},{reasoning:{effort:'max'}},
  {previous_response_id:'id'},{thinking:{type:'disabled'}},{enable_thinking:false},{chat_template_kwargs:{}},{chat_template_args:{}},
  {thinking_token_budget:20},{thinking_budget:800},{thinking_budget_tokens:0},{messages:[]},{messages:[{role:'user',tool_call_id:root}]},
  {messages:[{role:'tool',tool_call_id:'different'}]},{messages:[...payload.messages,{role:'user'}]}])('do not override ambiguous chat wire %j',patch=>{
  expect(lowerEffort({...payload,...patch},chat,'max',root)).toBeUndefined();
});
test.each([{reasoning_effort:'max'},{thinking:{}},{reasoning:undefined},{reasoning:{effort:'max'}},{input:[]},
  {input:[result,prev]},{input:[prev,result]},{input:[result,{type:'message'}]},{input:[{...result,call_id:'other'},mid.input[2]]},
  {input:[result,{type:'configuration_update'}]}])('do not replace historical effort or unsupported shapes %j',patch=>{
  expect(lowerEffort({...mid,...patch},updates,'max',root)).toBeUndefined();
});
test('no configuration update without support or after a new role',()=>{
  expect(lowerEffort(mid,responses,'max',root)).toBeUndefined();
  expect(lowerEffort({...body,input:[prev,result]},responses,'max',root)).toBeUndefined();
  expect(lowerEffort({...body,input:[{...result,type:'custom_tool_call_output'}]},responses,'max',root)?.wire).toBe('responses');
});

const cases:[NextStep,PaceSource,string,object][]=[
  [{action:'locate'},src,'computer_vision',locate],
  [{action:'scan'},src,'computer_scan',scan],
  [{action:'scan'},{...src,sensor:id},'computer_scan',{...scan,preflight:{id}}],
  [{action:'click',label:'Search'},{...src,sensor:id},'computer_click',click],
  [{action:'list',limit:10,max_scrolls:2,detents:2},src,'computer_scan',list],
];
for(const [next,source,name,raw] of cases)test(`a single scoped literal can request ${next.action} via ${name} with sensor=${!!source.sensor}`,()=>{
  expect(paceCall(next,source,name,raw)).toEqual({name,args:raw});
  expect(paceCall(next,source,'codemode',wrap(name,raw))).toEqual({name,args:raw});
  expect(()=>paceCall(next,{...source,observation:'frame:other'},name,raw)).toThrow();
});
test.each(['computer_type','computer_open','computer_browser','computer_press','computer_flow','computer_session','computer_delete','bash','read','tool_search','computer_scroll','computer_click'])(
  'a region scan cannot change tool to %s',name=>expect(()=>paceCall({action:'scan'},src,name,scan)).toThrow());
test.each([{x:350},{button:'right'},{count:2},{foreground:true},{window:'computer:other'},{space:'page'},{preflight:{...click.preflight,label:'Help'}},
  {preflight:{...click.preflight,id:'00000000-0000-0000-0000-000000000000'}},{preflight:undefined},{target:'e1'}])(
  'no widening of a guarded click %j',patch=>expect(()=>paceCall({action:'click',label:'Search'},{...src,sensor:id},'computer_click',{...click,...patch})).toThrow());
test.each([{limit:11},{max_scrolls:3},{detents:1},{foreground:true},{detents:undefined}])('only the original row and wheel budget %j',patch=>{
  expect(()=>paceCall({action:'list',limit:10,max_scrolls:2,detents:2},src,'computer_scan',{...list,list:{...list.list,...patch}})).toThrow();
});
test.each(['return await tools.computer_scan(args);',wrap().code+' text(1);','if(true){'+wrap().code+'}',wrap().code+wrap().code,
  `return await tools.computer_scan(${JSON.stringify(scan).replace('"en-US"','"en-US","language":"en-US"')});`,
  '// @options: {}\n'+wrap().code,'return await tools.computer_click({});','return '+JSON.stringify(wrap().code)])(
  'never evaluate arbitrary code or duplicate keys: %s',code=>expect(()=>paceCall({action:'scan'},src,'codemode',{code})).toThrow());

function fixture(enabled=true){
  let now=0,live=true;const events:PaceSignal[]=[];
  const p=new ComputerPace(enabled,e=>events.push(e),()=>now);
  const source={...src,valid:()=>live};p.begin();p.turn(0);p.userBoundary();p.request({},data);
  const mark=(nested=false,next:unknown={action:'scan'},turn=0)=>{
    const child=nested?'root/1':root;
    if(nested)p.start(root,'codemode');p.start(child,'computer_read',nested?root:undefined);
    const offered=p.offer(child,next,source,data);p.end(false);
    p.finish(turn,true,[{...readReceipt,toolName:nested?'codemode':'computer_read'}]);p.turn(turn+1);return offered;
  };
  const start=(viaCode=false)=>{
    expect(p.request(payload,data)).toEqual({...payload,reasoning_effort:'low'});
    return p.response('toolUse',[viaCode?nested:direct],chat.id,chat.provider);
  };
  const approve=()=>p.authorize('fast','computer_scan',scan,undefined,data);
  const use=()=>p.execute('fast','computer_scan',scan,data);
  return {p,mark,events,source,start,approve,use,advance:(ms:number)=>{now+=ms;},lose:()=>{live=false;}};
}
test('only the immediate matching continuation gets low, then the normal route resumes once',()=>{
  const f=fixture();expect(f.mark()).toBe(true);expect(f.start()).toBe('completions');expect(f.approve()).toBeUndefined();f.use();
  f.p.finish(1,true,[]);f.p.turn(2);expect(f.p.request(payload,data)).toBeUndefined();
  expect(f.events).toEqual(['offered','fast','review']);expect(f.p.routing).toBe(false);
});
test('up to four isolated hops interleaved with a normal turn, never a chain of low requests',()=>{
  const f=fixture();for(let i=0;i<4;i++){
    expect(f.mark(false,{action:'scan'},2*i)).toBe(true);f.start();f.approve();f.use();f.p.finish(2*i+1,true,[]);f.p.turn(2*i+2);
    expect(f.p.request(payload,data)).toBeUndefined();
  }
  expect(f.mark(false,{action:'scan'},8)).toBe(false);expect(f.p.request(payload,data)).toBeUndefined();
  expect(f.events.filter(e=>e==='fast')).toHaveLength(4);
});
test.each(['disabled','mixed','prior failure','steering','retry','expired','stale','cancel','no observation','mismatch','duplicate root','bad hint','wrong folder','pending','level','model','invalid wire','user boundary','off'])(
  'normal path fallback: %s',why=>{
    const f=fixture(why!=='disabled'),p=f.p,ctx={...data};
    if(why==='mixed')p.start('other','computer_press');if(why==='prior failure')p.end(true);
    if(['no observation','mismatch','duplicate root'].includes(why)){
      p.start(root,'computer_read');p.offer(root,{action:'scan'},why==='no observation'?undefined:f.source,ctx);
      p.finish(0,true,why==='duplicate root'?[readReceipt,readReceipt]:[{...readReceipt,toolCallId:why==='mismatch'?'other':root}]);p.turn(1);
    }else f.mark(false,why==='bad hint'?{action:'type'}:{action:'scan'});
    if(why==='steering')p.interrupt();if(why==='retry')p.begin();if(why==='expired')f.advance(20001);
    if(why==='stale')f.lose();if(why==='cancel')p.reset();if(why==='wrong folder')ctx.cwd='/other';
    if(why==='pending')ctx.ready=false;if(why==='level')ctx.level='medium';if(why==='model')ctx.model={...chat,provider:'other'};
    if(why==='user boundary')p.userBoundary();if(why==='off')p.select(false);
    expect(p.request(why==='invalid wire'?{}:payload,ctx)).toBeUndefined();expect(f.events).not.toContain('fast');
  });
test.each(['extra','wrong root','unsealed','wrong model','length','error','stale','later signal','retry','expired','changed cwd','mismatched','duplicate','new prompt'])(
  'one-step gate denies %s and does not replay',kind=>{
    const f=fixture();f.mark();const p=f.p;p.request(payload,data);
    if(kind!=='unsealed')p.response(kind==='length'||kind==='error'?kind:'toolUse',kind==='extra'?[direct,{...direct,id:'second'}]:[{...direct,id:kind==='wrong root'?'other':'fast'}],kind==='wrong model'?'different':chat.id,chat.provider);
    if(kind==='stale')f.lose();if(kind==='later signal')p.interrupt();if(kind==='retry')p.request(payload,data);if(kind==='expired')f.advance(21000);
    if(kind==='duplicate')f.approve();if(kind==='new prompt')p.userBoundary();
    const b=p.authorize('fast','computer_scan',kind==='mismatched'?list:scan,undefined,kind==='changed cwd'?{...data,cwd:'/other'}:data);
    expect(b?.block).toBe(true);expect(f.use).toThrow();p.finish(1,true,[]);p.turn(2);expect(p.request(payload,data)).toBeUndefined();
  });
test('nested parent and child both need approval, and the final tool rechecks arguments after other hooks',()=>{
  const f=fixture();f.mark(true);f.start(true);const p=f.p;
  expect(p.authorize('fast','codemode',wrap(),undefined,data)).toBeUndefined();
  expect(p.authorize('fast/1','computer_scan',scan,'fast',data)).toBeUndefined();
  expect(()=>p.execute('fast/1','computer_scan',{...scan,observation:'other'},data)).toThrow();
  expect(()=>p.execute('fast/1','computer_scan',scan,data)).toThrow();
});
test.each([0,1,2])('attachment must match one actual tool image: n=%i',n=>{
  const f=fixture(),ctx={...data,model:visionChat};
  f.p.start(root,'computer_read');expect(f.p.offer(root,{action:'scan'},f.source,ctx)).toBe(true);
  f.p.finish(0,true,[{...readReceipt,content:Array.from({length:n},()=>({type:'image'}))}]);f.p.turn(1);
  expect(!!f.p.request(attached,ctx)).toBe(n===1);
});
test.each([true,false])('bind arguments at message end, not only after other approval hooks: nested=%s',viaCode=>{
  const f=fixture();f.mark(viaCode);f.start(viaCode);
  const other={...scan,regions:[{...box,x:21}]};
  const changed=viaCode?wrap('computer_scan',other):other;
  expect(f.p.authorize('fast',viaCode?'codemode':'computer_scan',changed,undefined,data)?.block).toBe(true);
  expect(f.events.filter(e=>e==='blocked')).toHaveLength(1);
});
test('a replacement request is not tagged as low in history; stale tool stays blocked',()=>{
  const f=fixture();f.mark();f.p.request(payload,data);
  expect(f.p.request(payload,data)).toBeUndefined();
  expect(f.p.response('toolUse',[direct],chat.id,chat.provider)).toBeUndefined();
  expect(f.approve()?.block).toBe(true);
});
test('a text stop does not force another request or permit unplanned work',()=>{
  const f=fixture();f.mark();f.p.request(payload,data);f.p.response('stop',[],chat.id,chat.provider);
  expect(f.approve()?.block).toBe(true);f.p.finish(1,true,[]);
  expect(f.events).toEqual(['offered','fast','blocked']);f.p.reset();expect(f.p.routing).toBe(false);
});
test('a provider request outside an eligible turn never reads payload contents',()=>{
  const p=new ComputerPace(true,vi.fn());const hidden=new Proxy({},{get(){throw Error('private');}});
  p.request(hidden,data);p.begin();p.turn(0);p.request(hidden,data);p.finish(0,true,[]);p.turn(1);p.request(hidden,data);
});
test('statistics split the first observed output latency without reading text or inventing samples',()=>{
  let t=0;const stats=new ComputerStats(()=>t);stats.start();stats.turn();stats.request();t=30;stats.update('toolcall_start');
  stats.begin('id','computer_read');stats.pace('offered');stats.end('id',false);
  stats.turn();stats.request();stats.pace('fast');t=36;stats.update('thinking_delta');t=40;stats.update('toolcall_start');
  stats.turn();stats.request();stats.pace('review');t=90;stats.update('text_delta');stats.settle(false);
  expect(stats.report()).toContain('normal 40 ms (n=2), low 10 ms (n=1)');
});
test('on/off is an idle user command and survives an extension reload without changing global thinking',async()=>{
  const hooks=new Map<string,(e:object,c:unknown)=>unknown>(),entries:object[]=[];let command!:(arg:string,ctx:unknown)=>Promise<void>;
  const pi={on:(key:string,h:(e:object,c:unknown)=>unknown)=>hooks.set(key,h),registerCommand:(_name:string,c:{handler:typeof command})=>{command=c.handler;},
    appendEntry:(customType:string,data:unknown)=>entries.push({type:'custom',customType,data})};
  const resources={} as ComputerResources;const human=new HumanStop();let busy=true;
  const ctx={sessionManager:{getBranch:()=>entries},ui:{notify:vi.fn()},isIdle:()=>!busy,hasPendingMessages:()=>false,model:chat,thinkingLevel:'max'};
  registerComputerPace(pi as unknown as ExtensionAPI,resources,human,new ComputerStats(),true);
  hooks.get('session_start')!({},ctx);await command('off',ctx);expect(resources.pace?.on).toBe(true);
  busy=false;await command('off',ctx);expect(resources.pace?.on).toBe(false);expect(entries).toHaveLength(1);
  hooks.get('session_shutdown')!({},ctx);registerComputerPace(pi as unknown as ExtensionAPI,resources,human,new ComputerStats(),true);
  hooks.get('session_start')!({},ctx);expect(resources.pace?.on).toBe(false);expect(ctx.thinkingLevel).toBe('max');
});
