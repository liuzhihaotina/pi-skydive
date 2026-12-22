import {isDeepStrictEqual} from "node:util";
import {Type} from "typebox";
import {Value} from "typebox/value";
import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import type {AssistantMessageEvent} from "@earendil-works/pi-ai";
import {StringEnum} from "./string-enum.ts";
import {scanRequest, type ScanItem} from "./visual-scan.ts";
import {searchRegion} from "./visual-shape.ts";
import type {PixelBox} from "./pixel-diff.ts";

const id=Type.String({pattern:"^[a-f0-9-]{36}$",description:"ID of the currently watching sensor on the original image. One decision only."});
export const scanPreflight=Type.Object({id},{additionalProperties:false});
export const clickPreflight=Type.Object({id,within:searchRegion,
  label:StringEnum(["Search","Find","Filter","Help","Cancel","搜索","查找","筛选","帮助","取消"] as const)},
  {additionalProperties:false,description:"Extra veto: the proposed point must be central on this unique printed label, on the same isolated canvas."});
const coordinate=Type.Integer({minimum:0,maximum:2047});
const click=Type.Object({window:Type.String({minLength:1,maxLength:256,pattern:"^computer:[a-zA-Z0-9_/-]+$"}),
  space:Type.String({pattern:"^frame:[a-zA-Z0-9_-]{1,128}$"}),x:coordinate,y:coordinate,preflight:clickPreflight},{additionalProperties:false});
export type StreamPlan=
  | {kind:"click";id:string;window:string;origin:string;x:number;y:number;within:PixelBox;label:string}
  | {kind:"scan";id:string;observation:string;language:"en-US"|"zh-Hans-CN";regions:PixelBox[]};
export interface Projection {items?:ScanItem[];ocr_calls:number;ocr_ms:number}
export interface StreamTiming {mode:"overlap"|"serial";work_ms:number;lead_ms:number;overlap_ms:number;ocr_calls:number;ocr_ms:number}
export interface StreamPort {
  /** Only a sensor already armed by a completed, authorized read. */
  watching():string|undefined;
  loss():AbortSignal|undefined;
  count?(kind:"prepared"|"claimed"|"discarded",overlapMs:number):void;
  /** Local computation on that read only. No input API, new capture, or model calls. */
  project(plan:StreamPlan,stop:AbortSignal):Promise<Projection>;
  abandon(id:string):void;
}
export function streamPlan(name:string,raw:unknown):StreamPlan {
  if(name==="computer_click" && Value.Check(click,raw)) {
    const {window,x,y,space,preflight:{id,label,within}}=raw;
    if(within.width*within.height>1048576 || x<within.x || x>=within.x+within.width || y<within.y || y>=within.y+within.height)
      throw Error("Out of bounds");
    return {kind:"click",id,window,origin:space.slice(6),x,y,within:{...within},label};
  }
  if(name==="computer_scan" && raw && typeof raw==="object" && "preflight" in raw){
    const {preflight,...rest}=raw;
    if(!Value.Check(scanPreflight,preflight) || "preview" in rest || "timeout_ms" in rest)throw Error("Expected a passive scan");
    const p=scanRequest(rest);
    if("regions" in p && /^(?:computer:[a-zA-Z0-9_/-]+|frame:[a-zA-Z0-9_-]+)$/.test(p.observation))
      return {kind:"scan",id:preflight.id,observation:p.observation,language:p.language,regions:p.regions};
  }
  throw Error("Unsupported preflight");
}

type Call={name:string;id:string;arguments:unknown};
type Proposal={name:string;args:unknown;plan:StreamPlan};
const MAX_BYTES=8192;
// A complete JSON object, not the SDK's partial object (which can be auto-repaired).
// Round-tripping also rejects duplicate keys, escaped key aliases and non-canonical numbers.
export function literal(raw:string):unknown {
  const parsed=JSON.parse(raw);
  const compact=raw.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g,s=>s.startsWith('"')?s:"");
  if(!parsed || typeof parsed!=="object" || Array.isArray(parsed) || JSON.stringify(parsed)!==compact)throw Error("Not one JSON object");
  return parsed;
}
function proposal(name:string,raw:unknown):Proposal {
  let args=raw;
  if(name==="codemode") {
    if(!raw || typeof raw!=="object" || !("code" in raw) || typeof raw.code!=="string" || Object.keys(raw).length!==1)
      throw Error("Not a single literal call");
    // This is a small data envelope, NOT a JavaScript parser. No eval, interpolation,
    // string extraction from arbitrary scripts, or partial execution of QuickJS.
    const m=/^return await tools\.(computer_scan|computer_click)\((\{[\s\S]*\})\);?$/.exec(raw.code);
    if(!m)throw Error("Not a single literal call");
    name=m[1];args=literal(m[2]);
  }
  return {name,args,plan:streamPlan(name,args)};
}
interface Slot {
  sensor:string;cwd:string;id:string;index:number;name:string;raw:string;parts:number;
  args?:unknown;proposal?:Proposal;ended:boolean;sealed:boolean;parent:boolean;child?:string;spent:boolean;claimed?:boolean;
  controller:AbortController;detach?:()=>void;timer?:NodeJS.Timeout;
  work?:Promise<Projection|undefined>;start?:number;finish?:number;sealedAt?:number;deadline?:number;
}
const veto={block:true,reason:"Staged call no longer matches the single current plan. Read again. Never replay."};

/** A single-slot queue. The streaming callback can only start a read-only
 * projection. Only the actual registered tool may claim it, after Pi preflight. */
export class PlanningStream {
  private slot?:Slot;
  private active=false;
  private readonly spent=new Set<string>();
  constructor(private readonly port:StreamPort,readonly mode:"overlap"|"serial",private readonly clock=()=>performance.now()){}
  begin(){this.discard();this.active=!!this.port.watching();}
  reset(){this.discard();this.spent.clear();}
  discard(){
    const s=this.slot;this.active=false;this.slot=undefined;
    if(!s)return;
    clearTimeout(s.timer);s.detach?.();s.controller.abort();
    if(s.proposal){
      this.spent.add(s.id);
      if(!s.claimed)this.port.count?.("discarded",0);
      this.port.abandon(s.sensor);
    }
  }
  private prepare(s:Slot){
    if(s.work || !s.proposal || s.controller.signal.aborted)return;
    s.start=this.clock();this.port.count?.("prepared",0);
    const plan=s.proposal.plan;
    // Never await OCR on Pi's event-drain path. Swallow failures here and deny at claim.
    s.work=Promise.resolve().then(()=>{
      s.controller.signal.throwIfAborted();
      if(this.slot!==s || this.port.watching()!==s.sensor)throw Error("Expired");
      return this.port.project(plan,s.controller.signal);
    }).catch(()=>undefined).finally(()=>{s.finish=this.clock();});
  }
  update(e:AssistantMessageEvent,cwd:string,signal?:AbortSignal){
    if(!this.active || (e.type!=="toolcall_start" && e.type!=="toolcall_delta" && e.type!=="toolcall_end"))return;
    const call=e.type==="toolcall_end"?e.toolCall:e.partial.content[e.contentIndex];
    if(!call || call.type!=="toolCall" || !call.id || call.id.length>256 || !["computer_scan","computer_click","codemode"].includes(call.name))return this.discard();
    let s=this.slot;
    if(e.type==="toolcall_start") {
      const sensor=this.port.watching();
      if(!sensor || signal?.aborted || s || this.spent.has(call.id) || this.spent.size>=64)return this.discard();
      s=this.slot={sensor,cwd,id:call.id,index:e.contentIndex,name:call.name,raw:"",parts:0,ended:false,sealed:false,parent:false,spent:false,controller:new AbortController()};
      const abort=()=>{if(this.slot===s)this.discard();};
      signal?.addEventListener("abort",abort,{once:true});s.detach=()=>signal?.removeEventListener("abort",abort);
      return;
    }
    if(!s || s.index!==e.contentIndex || call.name!==s.name || call.id!==s.id || s.cwd!==cwd || s.sealed || signal?.aborted)return this.discard();
    if(e.type==="toolcall_end") {
      if(!s.proposal || !isDeepStrictEqual(call.arguments,s.args))return this.discard();
      s.ended=true;return;
    }
    if(s.ended || ++s.parts>512 || s.raw.length+e.delta.length>MAX_BYTES || (s.proposal && /\S/.test(e.delta)))return this.discard();
    if(s.proposal)return;
    s.raw+=e.delta;
    if(s.name==="codemode"){
      // Drop all general scripts as soon as they diverge. Never log a fragment.
      const prefix='{"code":"return await tools.computer_';
      const lead=s.raw.trimStart().replace(/^\{\s*"code"\s*:\s*/, '{"code":');
      if(!lead.startsWith(prefix) && !prefix.startsWith(lead) && !/^\{\s*(?:"code"\s*:?)?\s*$/.test(lead))return this.discard();
    }
    if(!e.delta.trimEnd().endsWith("}"))return;
    if(Buffer.byteLength(s.raw)>MAX_BYTES)return this.discard();
    let args:unknown;
    try{args=literal(s.raw);}catch{return;} // e.g. a nested box closed, but the outer object is incomplete
    try{
      const p=proposal(s.name,args);
      if(p.plan.id!==s.sensor || this.port.watching()!==s.sensor)return this.discard();
      s.args=args;s.proposal=p;s.raw="";
      const current=s,lost=this.port.loss(),detach=s.detach;
      if(!lost || lost.aborted)return this.discard();
      const invalidate=()=>{if(this.slot===current)this.discard();};
      lost.addEventListener("abort",invalidate,{once:true});
      s.detach=()=>{detach?.();lost.removeEventListener("abort",invalidate);};
      s.deadline=this.clock()+8000;s.timer=setTimeout(invalidate,8000);s.timer.unref();
      if(this.mode==="overlap")this.prepare(s);
    }catch{this.discard();}
  }
  seal(calls:Call[],reason:string){
    const s=this.slot;
    if(!s || s.sealed || !s.ended || !s.proposal || reason!=="toolUse" || calls.length!==1 || calls[0].id!==s.id ||
      calls[0].name!==s.name || !isDeepStrictEqual(calls[0].arguments,s.args))return this.discard();
    s.sealed=true;s.sealedAt=this.clock();
  }
  authorize(id:string,name:string,raw:unknown,parent:string|undefined,cwd:string){
    const s=this.slot;
    const staged=(name==="computer_scan" || name==="computer_click") && !!raw && typeof raw==="object" && "preflight" in raw;
    if(!s?.proposal)return staged || this.spent.has(parent??id)?veto:undefined;
    const refuse=()=>{this.discard();return veto;};
    // Do not intercept unrelated tools, e.g. a cleanup during cancellation.
    if(s.id!==id && s.id!==parent && !staged){this.discard();return;}
    if(s.spent || !s.sealed || s.deadline===undefined || this.clock()>=s.deadline || cwd!==s.cwd || this.port.watching()!==s.sensor || s.controller.signal.aborted)return refuse();
    if(!parent && !s.parent && name===s.name && id===s.id && isDeepStrictEqual(raw,s.args)){
      s.parent=true;if(s.name!=="codemode")s.child=id;return;
    }
    if(s.name==="codemode" && parent===s.id && s.parent && !s.child && name===s.proposal.name && id===parent+"/1" &&
       isDeepStrictEqual(raw,s.proposal.args)){s.child=id;return;}
    return refuse();
  }
  async claim(id:string,name:string,raw:unknown,cwd:string,signal?:AbortSignal){
    const s=this.slot;
    if(!s?.proposal || !s.parent || s.child!==id || s.spent || s.deadline===undefined || this.clock()>=s.deadline ||
        s.cwd!==cwd || s.proposal.name!==name || !isDeepStrictEqual(raw,s.proposal.args) ||
        this.port.watching()!==s.sensor || signal?.aborted || s.controller.signal.aborted)throw Error("No matching authorized plan");
    s.spent=true;this.spent.add(s.id);
    const executeAt=this.clock();
    const abort=()=>s.controller.abort();signal?.addEventListener("abort",abort,{once:true});
    try{
      if(this.mode==="serial")this.prepare(s);
      const value=await s.work;
      if(!value || this.slot!==s || this.port.watching()!==s.sensor || s.controller.signal.aborted || signal?.aborted ||
         s.start===undefined || s.finish===undefined || s.sealedAt===undefined || this.clock()>=s.deadline)throw Error("Projection expired");
      const timing:StreamTiming={mode:this.mode,work_ms:Math.round(s.finish-s.start),lead_ms:Math.max(0,Math.round(executeAt-s.start)),
        overlap_ms:Math.max(0,Math.round(Math.min(s.finish,s.sealedAt)-s.start)),ocr_calls:value.ocr_calls,ocr_ms:value.ocr_ms};
      s.claimed=true;this.port.count?.("claimed",timing.overlap_ms);
      return {value,timing,plan:s.proposal.plan,stop:s.controller.signal};
    }finally{signal?.removeEventListener("abort",abort);}
  }
  get waitingForSeal(){return !!this.slot?.proposal && !this.slot.sealed;}
  bound(id:string){return this.slot?.child===id;}
  end(id:string){if(this.slot && (this.slot.child===id || this.slot.id===id))this.discard();}
}

export function registerPlanningStream(pi:ExtensionAPI,stream:PlanningStream) {
  pi.on("before_provider_request",()=>{stream.begin();});
  pi.on("message_update",(event,ctx)=>{stream.update(event.assistantMessageEvent,ctx.cwd,ctx.signal);});
  pi.on("message_end",({message})=>{
    if(stream.waitingForSeal && message.role==="assistant")stream.seal(message.content.filter(c=>c.type==="toolCall"),message.stopReason);
  });
  pi.on("tool_call",(e,ctx)=>stream.authorize(e.toolCallId,e.toolName,e.input,e.parentToolCallId,ctx.cwd));
  pi.on("tool_execution_end",e=>{stream.end(e.toolCallId);});
  pi.on("turn_end",()=>{stream.discard();});
  pi.on("agent_settled",()=>{stream.reset();});
  pi.on("session_tree",()=>{stream.reset();});
  pi.on("session_shutdown",()=>{stream.reset();});
}
