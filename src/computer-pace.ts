import {isDeepStrictEqual} from "node:util";
import {Type,type Static} from "typebox";
import {Value} from "typebox/value";
import type {ExtensionAPI,ExtensionContext} from "@earendil-works/pi-coding-agent";
import type {ComputerResources} from "./computer-resources.ts";
import type {ComputerStats} from "./computer-stats.ts";
import type {HumanStop} from "./human-stop.ts";
import {clickPreflight,literal,streamPlan} from "./stream-plan.ts";
import {scanRequest} from "./visual-scan.ts";
import {listRequest} from "./visual-list.ts";
import {visionRequest} from "./visual-shape.ts";
import {parseFind} from "./visual-query.ts";

/** A handoff names the next decision, not a new permission or an executable action. */
export const nextStep=Type.Union([
  Type.Object({action:Type.Literal("scan")},{additionalProperties:false}),
  Type.Object({action:Type.Literal("locate")},{additionalProperties:false}),
  Type.Object({action:Type.Literal("list"),limit:Type.Integer({minimum:1,maximum:20}),max_scrolls:Type.Integer({minimum:0,maximum:6}),
    detents:Type.Optional(Type.Integer({minimum:1,maximum:3}))},{additionalProperties:false}),
  Type.Object({action:Type.Literal("click"),label:clickPreflight.properties.label},{additionalProperties:false}),
],{description:"Optional: declare exactly one simple next visual step for reduced reasoning on a Safe, owned image. No new permissions. Only use when another model turn is needed. Click requires page-image + sense and a unique approved preflight label."});
export type NextStep=Static<typeof nextStep>;
export interface PaceSource {
  window:string; observation:string; sensor?:string;
  valid():boolean;
}
export interface PaceModel {
  id:string; provider:string; api:string; reasoning:boolean;
  thinkingLevelMap?:Partial<Record<"off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max",string|null>>;
  samplingParamsByThinkingLevel?:unknown;
  input?:readonly string[];
  compat?:object;
}
export type PaceWire="responses"|"update"|"completions";
export type PaceSignal="offered"|"skipped"|"blocked"|"fast"|"review";
const object=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==="object" && !Array.isArray(v);
const higher=(s:unknown):s is "medium"|"high"|"xhigh"|"max"=>s==="medium"||s==="high"||s==="xhigh"||s==="max";
function effort(model:PaceModel|undefined,level:unknown){
  if(!model?.reasoning || !higher(level) || model.samplingParamsByThinkingLevel || !["openai-completions","openai-responses"].includes(model.api))return;
  const map=model.thinkingLevelMap;
  if(map?.low!==undefined && map.low!=="low")return;
  const original=map?.[level]===undefined?level:map[level];
  return higher(original)?original:undefined;
}
// Pi Chat Completions serializes a tool image as an additional user-role
// envelope. Only accept that exact SDK wrapper for an actual single-image
// result. Never skip an arbitrary user message or inspect the image URL.
function chatResult(messages:unknown[],attached:boolean,compat?:Record<string,unknown>){
  if(!attached)return messages.at(-1);
  const tail=messages.at(-1);
  if(!object(tail) || tail.role!=="user" || Object.keys(tail).length!==2 || !Array.isArray(tail.content) || tail.content.length!==2)return;
  const [label,picture]=tail.content;
  if(!object(label) || label.type!=="text" || Object.keys(label).length!==2 || label.text!=="Attached image(s) from tool result:" ||
     !object(picture) || picture.type!=="image_url" || Object.keys(picture).length!==2 || !object(picture.image_url) ||
     Object.keys(picture.image_url).length!==1 || !("url" in picture.image_url))return;
  if(compat?.requiresAssistantAfterToolResult!==true)return messages.at(-2);
  const separator=messages.at(-2);
  if(object(separator) && separator.role==="assistant" && Object.keys(separator).length===2 &&
     separator.content==="I have processed the tool results.")return messages.at(-3);
}
/** Edit an existing effort on the immediate matching result. Do not change the
 * model, global thinking level, sampling, token limit, tools or tool choice. */
export function lowerEffort(payload:unknown,model:PaceModel,level:unknown,root:string,attached=false):{body:unknown;wire:PaceWire}|undefined {
  const old=effort(model,level);
  if(!old || !root || (attached && !model.input?.includes("image")) || !object(payload) || payload.model!==model.id || payload.stream!==true || payload.previous_response_id ||
      payload.thinking_budget!==undefined || payload.thinking_token_budget!==undefined || payload.thinking_budget_tokens!==undefined ||
      payload.chat_template_kwargs!==undefined || payload.chat_template_args!==undefined || payload.enable_thinking!==undefined)return;
  if(model.api==="openai-completions"){
    const compat=object(model.compat)?model.compat:undefined;
    if(compat?.supportsReasoningEffort===false || (compat?.thinkingFormat!==undefined &&
       (typeof compat.thinkingFormat!=="string" || !["openai","deepseek","ant-ling"].includes(compat.thinkingFormat))) ||
       payload.reasoning!==undefined || payload.reasoning_effort!==old || !Array.isArray(payload.messages) ||
       (payload.thinking!==undefined && (!object(payload.thinking) || payload.thinking.type!=="enabled")))return;
    const last=chatResult(payload.messages,attached,compat);
    if(!object(last) || last.role!=="tool" || last.tool_call_id!==root)return;
    return {body:{...payload,reasoning_effort:"low"},wire:"completions"};
  }
  if(!Array.isArray(payload.input) || payload.reasoning_effort!==undefined || !object(payload.reasoning) || payload.thinking!==undefined)return;
  const tail=payload.input.at(-1),update=object(tail) && tail.type==="configuration_update";
  const result=payload.input.at(update?-2:-1);
  if(!object(result) || (result.type!=="function_call_output" && result.type!=="custom_tool_call_output") ||
     !root.split("|")[0] || result.call_id!==root.split("|")[0])return;
  if(update){
    if(!object(model.compat) || model.compat.supportsMidConvoEffort!==true || payload.reasoning.effort!=="medium" || !object(tail.reasoning) || tail.reasoning.effort!==old)return;
    const input=payload.input.slice();input[input.length-1]={...tail,reasoning:{...tail.reasoning,effort:"low"}};
    return {body:{...payload,input},wire:"update"};
  }
  if(payload.reasoning.effort!==old || payload.input.some(i=>object(i)&&i.type==="configuration_update"))return;
  return {body:{...payload,reasoning:{...payload.reasoning,effort:"low"}},wire:"responses"};
}

/** Do not evaluate a proposed script. Only a single literal return can enter
 * Codemode on a fast hop. Its actual nested call must match independently. */
export function paceCall(next:NextStep,source:PaceSource,name:string,raw:unknown){
  if(name==="codemode"){
    if(!object(raw) || Object.keys(raw).length!==1 || typeof raw.code!=="string" || raw.code.length>8192)throw Error("Not a literal handoff");
    const m=/^return await tools\.(computer_scan|computer_vision|computer_click)\((\{[\s\S]*\})\);?$/.exec(raw.code);
    if(!m)throw Error("Not a single call");
    name=m[1];raw=literal(m[2]);
  }
  if(!object(raw))throw Error("Missing arguments");
  if(next.action==="click"){
    const p=streamPlan(name,raw);
    if(p.kind!=="click" || !source.sensor || p.id!==source.sensor || p.label!==next.label || p.window!==source.window ||
       "frame:"+p.origin!==source.observation)throw Error("Wrong protected canvas");
  }else{
    if(raw.observation!==source.observation)throw Error("Wrong image");
    if(next.action==="locate" && name==="computer_vision" && !source.sensor){
      const v=visionRequest(raw);if(v.find!==undefined)parseFind(v.find);
    }else if(next.action==="scan" && name==="computer_scan"){
      if(source.sensor){if(streamPlan(name,raw).id!==source.sensor)throw Error("Wrong sensor");}
      else if(!("regions" in scanRequest(raw)))throw Error("No previews");
    }else if(next.action==="list" && name==="computer_scan" && !source.sensor){
      const {list}=listRequest(raw);
      if(list.limit!==next.limit || list.max_scrolls!==next.max_scrolls || (list.detents??1)!==(next.detents??1))throw Error("Changed budget");
    }else throw Error("Wrong tool");
  }
  return {name,args:structuredClone(raw)};
}

interface Candidate {next:NextStep;source:PaceSource;cwd:string;readId:string;root:string;modelKey:string;expires:number}
interface RootCall {id:string;name:string;arguments:unknown}
interface Fast extends Candidate {
  wire:PaceWire;proposal?:{id:string;code?:string;call:ReturnType<typeof paceCall>};
  parent?:string;child?:string;used:boolean;denied:boolean;replaced?:boolean;
}
interface Context {cwd:string;model?:PaceModel;level?:string;ready:boolean}
const modelKey=(c:Context)=>JSON.stringify([c.model?.provider,c.model?.api,c.model?.id,c.level]);
const stop={block:true,reason:"Fast step refused: only the declared target and one literal call are allowed. Stop, inspect and re-plan at the normal effort. Never replay uncertain input."};
const cap=4;
/** Per-run state machine. A normal plan can request exactly one scoped lower-effort
 * continuation. The next request is a normal review even on errors. */
export class ComputerPace {
  private running=false;
  private suspended=false;
  private count=0;
  private index=-1;
  private read?:{id:string;root:string};
  private mixed=false;
  private offered?:Candidate;
  private pending?:Candidate & {attached:boolean};
  private fast?:Fast;
  private review=false;
  private requestSeen=false;
  constructor(private enabled:boolean,private readonly note:(event:PaceSignal)=>void,private readonly now=()=>performance.now()){}
  get on(){return this.enabled;}
  get routing(){return !!this.fast;}
  get armed(){return !!this.pending;}
  select(on:boolean){this.enabled=on;this.interrupt();}
  begin(){if(this.running)this.interrupt();this.running=true;this.index=-1;this.mixed=false;this.requestSeen=false;}
  userBoundary(){if(this.index>0 || this.pending || this.fast)this.interrupt();}
  turn(index:number){
    if(!this.running)return;
    if(index!==this.index+1 || this.fast)this.interrupt();
    this.index=index;this.read=this.offered=undefined;this.mixed=false;this.requestSeen=false;
  }
  interrupt(){
    if(!this.running)return;
    if(this.offered || this.pending)this.note("skipped");
    this.suspended=true;this.offered=this.pending=this.read=undefined;
    if(this.fast)this.fast.denied=true;
  }
  reset(){this.running=this.suspended=this.mixed=this.review=this.requestSeen=false;this.index=-1;this.count=0;
    this.fast=this.offered=this.pending=this.read=undefined;}
  start(id:string,name:string,parent?:string){
    if(!this.running || !this.enabled || this.suspended || this.fast)return;
    if(this.pending){this.interrupt();return;}
    if(name==="computer_read" && !this.read)this.read={id,root:parent??id};
    else if(this.read || !["codemode","computer_session","computer_open"].includes(name))this.mixed=true;
  }
  end(failed:boolean){if(this.running && failed)this.interrupt();}
  offer(id:string,next:unknown,source:PaceSource|undefined,c:Context){
    if(!this.enabled || !this.running || this.suspended || this.mixed || this.fast || this.offered || this.count>=cap || !this.requestSeen ||
       !this.read || this.read.id!==id || !source || !source.valid() || !c.ready || !effort(c.model,c.level) || !Value.Check(nextStep,next))return false;
    this.offered={root:this.read.root,readId:id,next:structuredClone(next),source,cwd:c.cwd,modelKey:modelKey(c),expires:this.now()+20000};
    this.note("offered");return true;
  }
  finish(index:number,ok:boolean,results:{toolCallId:string;toolName:string;isError:boolean;content?:{type:string}[]}[]){
    const o=this.offered;
    if(this.fast){this.review=true;this.fast=undefined;}
    this.pending=undefined;this.offered=undefined;
    if(!o)return;
    const r=results[0],pictures=r?.content?.filter(b=>b.type==="image").length??0;
    if(ok && !this.suspended && !this.mixed && index===this.index && results.length===1 && !r.isError && r.toolCallId===o.root &&
       pictures<=1 && r.toolName===(o.root===o.readId?"computer_read":"codemode"))this.pending={...o,attached:pictures===1};
    else this.note("skipped");
  }
  private valid(o:Candidate,c:Context){
    return this.running && this.enabled && !this.suspended && this.now()<o.expires && c.ready && c.cwd===o.cwd &&
      modelKey(c)===o.modelKey && o.source.valid();
  }
  request(payload:unknown,c:Context){
    if(!this.running || !this.enabled)return;
    const o=this.pending;this.pending=undefined;
    if(this.review){this.note("review");this.review=false;}
    // A transport retry is a new, unmodified payload. Do not record a
    // replacement response as low or accept its tools on the discarded plan.
    if(this.fast){this.fast.replaced=true;this.interrupt();return;}
    if(this.requestSeen){this.interrupt();return;}
    this.requestSeen=true;
    if(!o)return;
    const changed=c.model && this.valid(o,c)?lowerEffort(payload,c.model,c.level,o.root,o.attached):undefined;
    if(!changed){this.note("skipped");return;}
    this.fast={...o,wire:changed.wire,used:false,denied:false};this.count++;this.note("fast");return changed.body;
  }
  /** Keep SDK reconstruction of an existing per-message configuration_update
   * consistent. Never modify user thinking settings or generated content. */
  response(reason:string,calls:RootCall[],model:string,provider:string){
    const f=this.fast;if(!f || f.replaced)return;
    const [p,,m]=JSON.parse(f.modelKey);
    if(p!==provider || m!==model){this.interrupt();return;}
    const first=calls[0];
    if(reason==="toolUse" && calls.length===1 && first.id && !f.denied && !f.proposal && first.id!==f.root){
      try{
        const call=paceCall(f.next,f.source,first.name,first.arguments);
        const code=first.name==="codemode"?(first.arguments as {code:string}).code:undefined;
        f.proposal={id:first.id,code,call};
      }catch{this.deny(f);}
    }else this.deny(f);
    return f.wire;
  }
  private deny(f:Fast){if(!f.denied)this.note("blocked");f.denied=true;this.suspended=true;return stop;}
  authorize(id:string,name:string,args:unknown,parent:string|undefined,c:Context){
    const f=this.fast;if(!f)return;
    try{
      const plan=f.proposal;
      if(!plan || f.denied || f.used || !this.valid(f,c))return this.deny(f);
      const matches=plan.call.name===name && isDeepStrictEqual(plan.call.args,args);
      if(!parent && !f.parent && !f.child && plan.id===id){
        if(plan.code!==undefined && name==="codemode" && isDeepStrictEqual(args,{code:plan.code}))f.parent=id;
        else if(plan.code===undefined && matches)f.child=id;
        else return this.deny(f);
        return;
      }
      if(f.parent && parent===f.parent && id===parent+"/1" && !f.child && matches){
        f.child=id;return;
      }
    }catch{/* never expose arguments */}
    return this.deny(f);
  }
  execute(id:string,name:string,args:unknown,c:Context){
    const f=this.fast;if(!f)return;
    if(f.denied || f.used || f.child!==id || f.proposal?.call.name!==name || !isDeepStrictEqual(args,f.proposal.call.args) || !this.valid(f,c)){
      this.deny(f);throw Error("No current fast-step binding. Do not replay.");
    }
    f.used=true;
  }
}
export function paceContext(ctx:ExtensionContext):Context {
  return {model:ctx.model,level:ctx.thinkingLevel,cwd:ctx.cwd,ready:!ctx.signal?.aborted && !ctx.hasPendingMessages()};
}
export function registerComputerPace(pi:ExtensionAPI,r:ComputerResources,human:HumanStop,stats:ComputerStats,enabled:boolean){
  const pace=r.pace=new ComputerPace(enabled,kind=>stats.pace(kind));
  const interrupt=()=>pace.interrupt(),reset=()=>pace.reset();
  const off=human.onStop(interrupt);
  const restore=(ctx:ExtensionContext)=>{
    const previous=ctx.sessionManager.getBranch().findLast(e=>e.type==="custom" && e.customType==="skydive-pace");
    const value=previous?.type==="custom"?(previous.data as {enabled?:unknown}|undefined)?.enabled:undefined;
    pace.select(typeof value==="boolean"?value:enabled);
  };
  pi.on("session_start",(_e,c)=>{reset();restore(c);});pi.on("session_shutdown",()=>{off();reset();});
  pi.on("session_tree",(_e,c)=>{interrupt();restore(c);});pi.on("session_compact",interrupt);pi.on("model_select",interrupt);pi.on("thinking_level_select",interrupt);
  pi.on("agent_start",()=>pace.begin());pi.on("agent_settled",reset);
  pi.on("turn_start",e=>pace.turn(e.turnIndex));
  pi.on("message_start",e=>{if(e.message.role==="user" || e.message.role==="custom")pace.userBoundary();});
  pi.on("input",e=>{if(e.streamingBehavior || e.source==="extension")interrupt();});
  pi.on("tool_execution_start",e=>pace.start(e.toolCallId,e.toolName,e.parentToolCallId));
  pi.on("tool_execution_end",e=>pace.end(e.isError));
  pi.on("turn_end",e=>{pace.finish(e.turnIndex,e.outcome==="completed" && !e.entries.length && !e.continue,e.toolResults);});
  pi.on("before_provider_request",(e,ctx)=>{
    if(human.stopped)interrupt();
    // Even unarmed turns count the request boundary; never inspect their payload.
    return pace.request(pace.armed?e.payload:undefined,paceContext(ctx));
  });
  pi.on("after_provider_response",e=>{if(e.status>=400)interrupt();});
  pi.on("message_end",({message:m})=>{
    if(!pace.routing || m.role!=="assistant")return;
    const wire=pace.response(m.stopReason,m.content.filter(b=>b.type==="toolCall"),m.model,m.provider);
    if(wire==="update" && m.providerThinkingLevel!==undefined)return {message:{...m,providerThinkingLevel:"low"}};
  });
  pi.on("tool_call",(e,ctx)=>{if(pace.routing)return pace.authorize(e.toolCallId,e.toolName,e.input,e.parentToolCallId,paceContext(ctx));});
  pi.registerCommand("computer-pace",{description:"Show or toggle bounded one-request low effort for an explicitly marked image read: status | on | off.",
    handler:async(args,ctx)=>{
      const verb=args.trim();
      if(verb==="on" || verb==="off"){
        if(!ctx.isIdle() || ctx.hasPendingMessages() || human.stopped){ctx.ui.notify("Wait until idle. No pace change.","warning");return;}
        pi.appendEntry("skydive-pace",{enabled:verb==="on"});
        pace.select(verb==="on");pace.reset();
      }else if(verb && verb!=="status"){ctx.ui.notify("/computer-pace status | on | off","info");return;}
      ctx.ui.notify(`Skydive pace: ${pace.on?"on":"off"}; ${ctx.thinkingLevel??"default"} → ${pace.on && effort(ctx.model,ctx.thinkingLevel)?"low eligible":"unchanged"}. `+
        "Only one declared visual continuation at a time, Safe mode only. No change to your model or /thinking.","info");
    }});
}
