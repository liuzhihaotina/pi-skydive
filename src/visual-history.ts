import {createHash} from "node:crypto";
import type {ImageContent,ToolResultMessage} from "@earendil-works/pi-ai";
import type {ContextWithSystemEvent,ExtensionAPI,ExtensionContext} from "@earendil-works/pi-coding-agent";
import sharp from "sharp";
import type {ComputerResources} from "./computer-resources.ts";
import type {ComputerStats} from "./computer-stats.ts";
import type {HumanStop} from "./human-stop.ts";

export type HistoryMode="off"|"exact"|"compact";
export interface HistoryCounts {passes:number;duplicates:number;crops:number;removed:number;added:number;ms:number}
type Messages=ContextWithSystemEvent["messages"];
type ReadName="computer_read"|"codemode";
interface Origin {scope:string;digest:string;length:number}
interface Proof extends Origin {name:ReadName;stamp:number;order:number}
interface Seen {at:number;proof:Proof;message:ToolResultMessage;image:ImageContent}
interface Run {id:string;name:ReadName;child?:string;origin?:Origin}
const maxRecords=96,maxEncoded=8*1024*1024,maxReview=32*1024*1024,maxPixels=2048*1536;
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const note=(text:string)=>({type:"text" as const,text:`[Skydive history: ${text}]`});
const totals=():HistoryCounts=>({passes:0,duplicates:0,crops:0,removed:0,added:0,ms:0});
const single=(m:ToolResultMessage)=>{
  if(!Array.isArray(m.content))return;
  const images=m.content.filter(c=>c.type==="image");
  return images.length===1 && images[0].mimeType==="image/png" && typeof images[0].data==="string" &&
    Object.keys(images[0]).every(k=>k==="type"||k==="data"||k==="mimeType")?images[0]:undefined;
};
const isMode=(mode:unknown):mode is HistoryMode=>mode==="off"||mode==="exact"||mode==="compact";

/** A patch always contains OLD pixels. Do not use the input/settle differencer:
 * even one changed channel in one pixel must be covered, including a cursor. */
export async function historicalCrop(old:ImageContent,base:ImageContent){
  if([old,base].some(i=>i.mimeType!=="image/png" || i.data.length>3*1024*1024 || !i.data.startsWith("iVBORw0KGgo")))return;
  try{
    const decode=async(i:ImageContent)=>{
      const bytes=Buffer.from(i.data,"base64");
      // Some decoders silently select only the first APNG frame.
      for(let pos=8;pos+12<=bytes.length;){
        const type=bytes.toString("ascii",pos+4,pos+8);
        if(type==="acTL" || type==="fcTL" || type==="fdAT")return;
        pos+=12+bytes.readUInt32BE(pos);
      }
      const s=sharp(bytes,{limitInputPixels:maxPixels,failOn:"warning"});
      const m=await s.metadata();
      if(m.format!=="png" || m.width>2048 || m.height>2048 || m.depth!=="uchar" || m.space!=="srgb" || m.hasProfile ||
         m.orientation || m.isPalette || m.pages && m.pages!==1 || m.width*m.height>maxPixels)return;
      return s.ensureAlpha().raw().toBuffer({resolveWithObject:true});
    };
    const [a,b]=await Promise.all([decode(old),decode(base)]);
    if(!a || !b || a.info.channels!==4 || b.info.channels!==4)return;
    const {width,height}=a.info;
    if(width!==b.info.width || height!==b.info.height || a.data.length!==b.data.length)return;
    let left=width,right=-1,top=height,bottom=-1;
    for(let p=0;p<a.data.length;p+=4){
      if(a.data[p+3]!==255 || b.data[p+3]!==255)return;
      if(a.data[p]===b.data[p] && a.data[p+1]===b.data[p+1] && a.data[p+2]===b.data[p+2])continue;
      const index=p/4,x=index%width,y=Math.floor(index/width);
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=y;
      if((right-left+1)*(bottom-top+1)>width*height/4)return;
    }
    if(right<0)return; // Different encodings are never declared byte-identical.
    left=Math.max(0,left-16);top=Math.max(0,top-16);
    const w=Math.min(width,right+17)-left,h=Math.min(height,bottom+17)-top;
    if(w*h>width*height/4)return;
    const pixels=Buffer.allocUnsafe(w*h*4);
    for(let row=0;row<h;row++){
      const start=((top+row)*width+left)*4;
      a.data.copy(pixels,row*w*4,start,start+w*4);
    }
    const png=await sharp(pixels,{raw:{width:w,height:h,channels:4}}).png().toBuffer();
    const data=png.toString("base64");
    if(data.length+512>=old.data.length || data.length>old.data.length/2)return;
    return {left,top,w,h,width,height,image:{type:"image" as const,mimeType:"image/png",data}};
  }catch{return;} // Ambiguous or unsupported representation: keep the original.
}

/** Session-local proofs, not a screenshot archive. Only the actual registered
 * read can issue one. An arbitrary image returned by Codemode is not a read. */
export class VisualHistory {
  private proofs=new Map<string,Proof>();
  private run?:Run;
  private open=false;
  private sequence=0;
  private generation=0;
  private counts=totals();
  constructor(private mode:HistoryMode,private readonly stats?:(counts:HistoryCounts)=>void){}
  get setting(){return this.mode;}
  get active(){return this.mode!=="off";}
  report(){return {...this.counts,tracked:this.proofs.size,mode:this.mode};}
  clear(mode=this.mode){
    this.generation++;this.mode=mode;this.proofs.clear();this.counts=totals();this.sequence=0;this.cancel();
  }
  cancel(){this.run=undefined;this.open=false;}
  turn(){this.cancel();this.open=this.active;}
  start(id:string,name:string,parent?:string){
    if(!this.open)return;
    if(!id || id.length>512 || this.proofs.has(id))return this.cancel();
    if(!this.run && !parent && (name==="computer_read"||name==="codemode")){
      this.run={id,name,child:name==="computer_read"?id:undefined};return;
    }
    if(this.run?.name==="codemode" && !this.run.child && name==="computer_read" && parent===this.run.id && id===parent+"/1"){
      this.run.child=id;return;
    }
    this.cancel(); // A mixed script, multiple roots, or another tool.
  }
  capture(id:string,scope:string,image:ImageContent){
    const r=this.run;
    if(!r || r.child!==id || r.origin || !scope || image.mimeType!=="image/png" || !image.data.startsWith("iVBORw0KGgo") ||
       image.data.length<512 || image.data.length>maxEncoded)return this.cancel();
    r.origin={scope,digest:digest(image.data),length:image.data.length};
  }
  finish(results:ToolResultMessage[]){
    const r=this.run;this.cancel();
    if(!r?.origin || results.length!==1)return;
    const m=results[0];
    if(m.isError || m.toolCallId!==r.id || m.toolName!==r.name || !Number.isSafeInteger(m.timestamp))return;
    const image=single(m);
    if(!image || image.data.length!==r.origin.length || digest(image.data)!==r.origin.digest)return;
    this.proofs.set(r.id,{...r.origin,name:r.name,stamp:m.timestamp,order:++this.sequence});
    if(this.proofs.size>maxRecords)this.proofs.delete(this.proofs.keys().next().value!);
  }
  /** Do not infer provenance from tool names, message text or matching pixels
   * alone. Ambiguous IDs and rewritten results are ineligible. */
  private candidates(messages:Messages){
    const rows:Seen[]=[],ids=new Set<string>(),ambiguous=new Set<string>();
    let budget=maxReview;
    for(let at=messages.length-1;at>=0;at--){
      const m=messages[at];if(m.role!=="toolResult")continue;
      const proof=this.proofs.get(m.toolCallId);if(!proof)continue;
      if(ids.has(m.toolCallId)){ambiguous.add(m.toolCallId);continue;}
      ids.add(m.toolCallId);
      if(m.isError || m.timestamp!==proof.stamp || m.toolName!==proof.name || proof.length>budget)continue;
      const prev=messages[at-1];if(prev?.role!=="assistant")continue;
      const calls=prev.content.filter(c=>c.type==="toolCall");
      if(calls.length!==1 || calls[0].id!==m.toolCallId || calls[0].name!==proof.name)continue;
      const image=single(m);if(!image || image.data.length!==proof.length)continue;
      budget-=proof.length;
      if(digest(image.data)===proof.digest)rows.push({at,proof,message:m,image});
    }
    // Do not reinterpret a tool transcript another handler reordered.
    if(rows.some((r,i)=>i>0 && r.proof.order>=rows[i-1].proof.order))return [];
    return rows.filter(r=>!ambiguous.has(r.message.toolCallId));
  }
  async project(messages:Messages,signal?:AbortSignal):Promise<Messages|undefined>{
    if(!this.active || this.proofs.size<2 || signal?.aborted)return;
    const started=performance.now(),generation=this.generation;
    const current=()=>generation===this.generation && !signal?.aborted;
    try{
      // Newest first. Each historical reference points directly to a full
      // original in THIS projection, never to a patch or an external cache.
      const rows=this.candidates(messages);
      const newest=new Map<string,Seen>(),full=new Map<string,Seen>(),refs=new Map<Seen,number>();
      const changes=new Map<Seen,Seen>(),counts=totals();
      for(const r of rows){
        const {scope,digest:hash,order}=r.proof,key=scope+":"+hash;
        if(!newest.has(scope))newest.set(scope,r);
        const ref=full.get(key);
        if(ref && ref.proof.order>order && ref.image.data===r.image.data){
          changes.set(r,ref);refs.set(ref,order); // Stable group number as exact repeats arrive.
        }else full.set(key,r);
      }
      const result=messages.slice();
      const replace=(r:Seen,parts:ToolResultMessage["content"])=>{
        result[r.at]={...r.message,content:r.message.content.flatMap(c=>c===r.image?parts:[c])};
      };
      let attempts=0;
      for(const r of rows){
        if(!current())return;
        const match=changes.get(r);
        if(match){
          replace(r,[note(`Earlier image identical to full H${refs.get(match)} below. Historical only; not an input target.`)]);
          counts.duplicates++;counts.removed+=r.proof.length;continue;
        }
        const base=newest.get(r.proof.scope)!;
        if(this.mode!=="compact" || base.proof.order<=r.proof.order || refs.has(r) || attempts>=2)continue;
        attempts++;
        const crop=await historicalCrop(r.image,base.image);
        if(!crop || !current())continue;
        if(!refs.has(base))refs.set(base,base.proof.order);
        replace(r,[note(`OLD patch only, not an input target. Original ${crop.width}x${crop.height}; replace (${crop.left},${crop.top}) ${crop.w}x${crop.h} on full H${refs.get(base)} below to recover earlier pixels.`),crop.image]);
        counts.crops++;counts.removed+=r.proof.length;counts.added+=crop.image.data.length;
      }
      if(!current() || !refs.size)return;
      for(const [r,id] of refs)replace(r,[note(`H${id}: full image. History labels do not authorize input.`),r.image]);
      counts.ms=performance.now()-started;counts.passes=1;
      for(const k of Object.keys(counts) as (keyof HistoryCounts)[])this.counts[k]+=counts[k];
      this.stats?.(counts);return result;
    }catch{return;} // A failed projection must not break a provider request.
  }
}

export function registerVisualHistory(pi:ExtensionAPI,r:ComputerResources,human:HumanStop,stats:ComputerStats,initial:HistoryMode){
  const history=r.history=new VisualHistory(initial,s=>stats.history(s));
  const reset=()=>history.clear(),cancel=()=>history.cancel(),detach=human.onStop(reset);
  const restore=(ctx:ExtensionContext)=>{
    const entry=ctx.sessionManager.getBranch().findLast(e=>e.type==="custom" && e.customType==="skydive-history");
    const saved=entry?.type==="custom"?(entry.data as {mode?:unknown}|undefined)?.mode:undefined;
    history.clear(isMode(saved)?saved:initial);
  };
  pi.on("session_start",(_e,c)=>restore(c));pi.on("session_tree",(_e,c)=>restore(c));
  pi.on("session_compact",reset);pi.on("model_select",reset);pi.on("session_shutdown",()=>{detach();reset();});
  let running=false;
  pi.on("agent_start",()=>{running=true;});
  pi.on("turn_start",()=>history.turn());pi.on("tool_execution_start",e=>history.start(e.toolCallId,e.toolName,e.parentToolCallId));
  pi.on("tool_execution_end",e=>{if(e.isError)cancel();});
  pi.on("turn_end",e=>{
    if(e.outcome!=="completed" || e.entries.length || e.continue || human.stopped)cancel();
    else history.finish(e.toolResults);
  });
  pi.on("agent_settled",e=>{running=false;if(e.aborted)reset();else cancel();});
  // Unlike context, this hook preserves Pi's interleaved prompt/tool patches.
  // Never persist the projection, edit a message in place or touch a provider payload.
  pi.on("context_with_system",async(e,c)=>{
    if(!running || !history.active || human.stopped || !c.model?.input.includes("image"))return;
    const messages=await history.project(e.messages,c.signal);
    if(messages && running && !human.stopped && !c.signal?.aborted)return {messages};
  });
  pi.registerCommand("computer-history",{description:"Model-only screenshot history: status | exact | compact | off. Does not edit the session.",
    handler:async(args,c)=>{
      const mode=args.trim();
      if(isMode(mode)){
        if(!c.isIdle() || c.hasPendingMessages() || human.stopped){c.ui.notify("Wait until idle. No image history change.","warning");return;}
        pi.appendEntry("skydive-history",{mode});history.clear(mode);
      }else if(mode && mode!=="status"){c.ui.notify("/computer-history status | exact | compact | off","info");return;}
      const s=history.report();
      c.ui.notify(`Skydive history: ${s.mode}; ${s.tracked} read proofs. ${s.passes} modified context copies, ${s.duplicates} repeats omitted, `+
        `${s.crops} old patches, ${s.removed-s.added} fewer base64 characters. Not billed usage. Original messages unchanged.`,"info");
    }});
}
