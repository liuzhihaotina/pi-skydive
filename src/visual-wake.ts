import {setTimeout as sleep} from "node:timers/promises";
import {Type,type Static} from "typebox";
import {Value} from "typebox/value";
import {StringEnum} from "./string-enum.ts";
import {decodeFrame,type PixelBox,type PixelFrame} from "./pixel-diff.ts";
import {ScanReader} from "./visual-scan.ts";
import {senseParameters,type SenseGrab} from "./visual-sense.ts";
import type {ReadInk} from "./vision-ocr.ts";

const point=Type.Integer({minimum:0,maximum:2047}),size=Type.Integer({minimum:8,maximum:256});
const area={x:point,y:point,width:size,height:size};
const fields={
  signals:Type.Array(Type.Object({...area,color:Type.String({pattern:"^#[0-9a-fA-F]{6}$"})},{additionalProperties:false}),
    {minItems:1,maxItems:4,description:"until: 1–4 alternative new solid colors in known regions. Numbered from 1. Two fresh samples required. Simultaneous matches stop."}),
  anchor:Type.Optional(Type.Object(area,{additionalProperties:false,description:"until: fixed textured area separate from cues and text. Required for readback."})),
  idle_ms:Type.Optional(Type.Integer({minimum:100,maximum:500,description:"until: increase the pause only for persistent signals. Upper limit after quiet samples, not a capture deadline. Omit for fixed sampling."})),
  page_events:Type.Optional(Type.Literal(true,{description:"until: disposable browser only. During long idle pauses, a page request finishing can prompt an earlier pixel sample. Not pixel-only; never evidence."})),
  readback:Type.Optional(Type.Object({signal:Type.Integer({minimum:1,maximum:4}),language:StringEnum(["en-US","zh-Hans-CN"] as const),
    x:point,y:point,width:Type.Integer({minimum:32,maximum:640}),height:Type.Integer({minimum:20,maximum:200})},
    {additionalProperties:false,description:"until: read one known non-sensitive short line locally only if this 1-based signal wins. Requires anchor. OCR is untrusted."})),
};
const base=senseParameters.properties;
export const senseToolParameters=Type.Object({...base,action:StringEnum(["start","status","wait","stop","until"] as const),
  ...fields,signals:Type.Optional(fields.signals)},{additionalProperties:false});
const request=Type.Object({action:Type.Literal("until"),observation:Type.String({minLength:1,maxLength:256}),
  interval_ms:Type.Optional(Type.Integer({minimum:60,maximum:250})),timeout_ms:Type.Optional(Type.Integer({minimum:500,maximum:30000})),...fields},
  {additionalProperties:false});
export type WakePlan=Static<typeof request>;
const overlap=(a:PixelBox,b:PixelBox)=>a.x<b.x+b.width && b.x<a.x+a.width && a.y<b.y+b.height && b.y<a.y+a.height;
const equalBox=(a:PixelBox,b:PixelBox)=>a.x===b.x && a.y===b.y && a.width===b.width && a.height===b.height;
const rgb=(color:string)=>Buffer.from(color.slice(1),"hex");
export function wakeRequest(raw:unknown):WakePlan {
  if(!Value.Check(request,raw))throw Error("Invalid visual wait");
  const p=structuredClone(raw),{signals,anchor,readback}=p,fast=p.interval_ms??100;
  if((p.idle_ms!==undefined && p.idle_ms<=fast) || (p.page_events && (!p.idle_ms || !p.observation.startsWith("frame:"))) ||
     (p.idle_ms??fast)*2>=(p.timeout_ms??10000) || readback && (!anchor || readback.signal>signals.length || overlap(readback,anchor)))
    throw Error("Invalid wait budget or readback");
  for(const [i,s] of signals.entries()){
    if(anchor && overlap(s,anchor) || readback && overlap(s,readback))throw Error("Overlapping evidence");
    for(const other of signals.slice(0,i))if(overlap(s,other)){
      const a=rgb(s.color),b=rgb(other.color);
      if(!equalBox(s,other) || a.every((v,j)=>Math.abs(v-b[j])<=36))throw Error("Ambiguous color conditions");
    }
  }
  return p;
}
export type WakeOutcome="observed"|"timed_out"|"cancelled"|"refused"|"ambiguous"|"unconfirmed";
export interface WakeReport {
  outcome:WakeOutcome;effect:"not-applied";reason:string;frames:number;identical_png:number;elapsed_ms:number;
  first_ms?:number;noticed_ms?:number;confirmed_ms?:number;max_gap_ms:number;slow_pauses:number;page_waits:number;page_wakes:number;during_capture:number;
  ocr_calls:number;ocr_ms:number;signal?:number;text?:string;
}
export interface WakePort {
  grab:SenseGrab;
  live():boolean;
  pulse?(ms:number,signal:AbortSignal):Promise<"event"|"during"|"quiet"|"lost">;
  read:ReadInk;
}
export interface WakeClock {now():number;pause(ms:number,signal:AbortSignal):Promise<void>}
const clock:WakeClock={now:()=>performance.now(),pause:(ms,signal)=>sleep(ms,undefined,{signal})};

/** Only a sleeping read-only wait may back off. No input guard or postcondition
 * uses this schedule. A possible change always gets a fast confirmation. */
export class QuietCadence {
  private quiet=0;
  constructor(readonly fast:number,readonly ceiling:number){}
  next(active:boolean){
    this.quiet=active?0:Math.min(this.quiet+1,6);
    return Math.min(this.ceiling,this.fast*2**Math.floor(this.quiet/2));
  }
}
function bytes(f:PixelFrame,b:PixelBox){
  if(b.x+b.width>f.width || b.y+b.height>f.height)throw Error("Outside image");
  const data=Buffer.alloc(b.width*b.height*4);
  for(let y=0;y<b.height;y++){
    const from=4*((b.y+y)*f.width+b.x);
    f.data.copy(data,4*y*b.width,from,from+4*b.width);
  }
  for(let p=3;p<data.length;p+=4)if(data[p]!==255)throw Error("Transparent evidence");
  return data;
}
function textured(p:Buffer){
  let sum=0,sum2=0;
  for(let i=0;i<p.length;i+=4){const l=(p[i]*3+p[i+1]*6+p[i+2])/10;sum+=l;sum2+=l*l;}
  const n=p.length/4;return sum2/n-(sum/n)**2>=256;
}
function match(p:Buffer,color:Buffer){
  let n=0;
  for(let i=0;i<p.length;i+=4)if(Math.abs(p[i]-color[0])<=18 && Math.abs(p[i+1]-color[1])<=18 && Math.abs(p[i+2]-color[2])<=18)n++;
  return n*10>=9*(p.length/4); // At least 90% of RGBA pixels.
}
const same=(a:Buffer[],b:Buffer[])=>a.length===b.length && a.every((v,i)=>v.equals(b[i]));
async function decode(png:Buffer){
  if(png.length<24 || png.length>16*1024*1024 || png.readUInt32BE(16)>2048 || png.readUInt32BE(20)>2048)throw Error("Invalid frame");
  const f=await decodeFrame(png);
  if(f.width<8 || f.height<8 || f.width>2048 || f.height>2048 || f.data.length!==f.width*f.height*4)throw Error("Invalid geometry");
  return f;
}

/** Synchronous one-shot wait, no action path. The passive source must accept
 * exactly one new frame AND its post-capture checks before a sample counts. */
export async function waitForVisual(p:WakePlan,png:Buffer,origin:string,port:WakePort,signal:AbortSignal,
  time:WakeClock=clock,start=time.now()):Promise<WakeReport>{
  const deadline=start+(p.timeout_ms??10000),interval=p.interval_ms??100;
  const schedule=new QuietCadence(interval,p.idle_ms??interval),colors=p.signals.map(s=>rgb(s.color));
  const left=()=>Math.floor(deadline-time.now()),ms=()=>Math.round(time.now()-start);
  const expired=()=>left()<=0 || (signal.aborted && signal.reason?.name==="TimeoutError");
  const live=()=>!signal.aborted && port.live() && left()>0;
  const log={frames:0,identical_png:0,max_gap_ms:0,slow_pauses:0,page_waits:0,page_wakes:0,during_capture:0,first_ms:undefined as number|undefined};
  const ids=new Set([origin]);let reader:ScanReader|undefined;
  const finish=(outcome:WakeOutcome,reason:string,success?:Pick<WakeReport,"signal"|"noticed_ms"|"confirmed_ms"|"text">):WakeReport=>{
    if(!port.live() || signal.aborted && !expired()){outcome="cancelled";reason="interrupted";}
    else if(expired()){outcome="timed_out";reason="deadline";}
    return {...log,outcome,reason,effect:"not-applied",elapsed_ms:ms(),ocr_calls:reader?.passes??0,ocr_ms:Math.round(reader?.ocr_ms??0),
      ...(outcome==="observed"?success:{})};
  };
  try{
    if(!origin || !live() || p.page_events && !port.pulse)return finish("refused","unavailable");
    const base=await decode(png),anchor=p.anchor && bytes(base,p.anchor),read=p.readback;
    if(anchor && !textured(anchor))return finish("refused","weak anchor");
    if(read)bytes(base,read);
    const patches=(f:PixelFrame)=>p.signals.map(s=>bytes(f,s));
    let previous=patches(base),priorStart:number|undefined,candidate=0,noticed=0,priorText:Buffer|undefined;
    if(previous.some((v,i)=>match(v,colors[i])))return finish("refused","signal already visible");
    let final:{index:number;confirmed:number;text:string}|undefined;
    while(live()){
      const at=time.now();let sample:PixelFrame|undefined,seen=0,equal=false;
      const accept=async(id:string,buf?:Buffer)=>{
        if(++seen!==1 || !id || ids.has(id) || !live())return {state:"stop" as const};
        ids.add(id);equal=!buf;sample=buf?await decode(buf):base;
        return {state:"pending" as const};
      };
      const proof=await port.grab({sample:(b,id)=>accept(id,b),identical:id=>accept(id)},signal,left());
      if(!live() || proof.state!=="pending" || seen!==1 || !sample || sample.width!==base.width || sample.height!==base.height)
        return finish("refused","source changed");
      if(anchor && !bytes(sample,p.anchor!).equals(anchor))return finish("refused","anchor changed");
      if(priorStart!==undefined)log.max_gap_ms=Math.max(log.max_gap_ms,Math.round(at-priorStart));
      priorStart=at;log.first_ms??=ms();log.frames++;if(equal)log.identical_png++;
      const pixels=patches(sample),changed=!same(pixels,previous);
      const hits=pixels.map((v,i)=>match(v,colors[i])?i+1:0).filter(Boolean);
      if(hits.length>1)return finish("ambiguous","multiple signals");
      const index=hits[0]??0,textPixels=read && read.signal===index?bytes(sample,read):undefined;
      const stable=index!==0 && candidate===index && !changed && (!textPixels || !!priorText && priorText.equals(textPixels));
      if(final){
        if(!stable || index!==final.index)return finish("unconfirmed","changed during recognition");
        return finish("observed","signal and readback",{signal:index,noticed_ms:noticed,confirmed_ms:final.confirmed,text:final.text});
      }
      if(stable){
        const confirmed=ms();
        if(!read || read.signal!==index)return finish("observed","signal",{signal:index,noticed_ms:noticed,confirmed_ms:confirmed});
        reader=new ScanReader(port.read,read.language,signal);
        const [a]=await reader.areas(sample,[read]);
        if(!live() || a.length!==1 || !a[0] || a[0].length>160)return finish("unconfirmed","unclear readback");
        const [b]=await reader.areas(sample,[read],{alternate:true});
        if(!live() || b.length!==1 || a[0]!==b[0])return finish("unconfirmed","conflicting readback");
        final={index,confirmed,text:a[0]};continue; // One new sample after OCR; never expose a stale guess.
      }
      if(index)noticed=ms();
      previous=pixels;candidate=index;priorText=textPixels;
      const gap=schedule.next(!!index || changed),remaining=left();
      // Leave room for the measured capture cost near the deadline. Never
      // speed-loop merely to spend the last few milliseconds.
      const pause=Math.min(gap,Math.max(interval,remaining-Math.ceil(time.now()-at)-interval));
      if(!live())break;
      if(pause>interval)log.slow_pauses++;
      if(p.page_events && pause>interval && pause<remaining){
        const before=time.now();log.page_waits++;
        const reason=await port.pulse!(pause,signal);
        if(!live() || reason==="lost")return finish("refused","page changed");
        if(reason==="event" || reason==="during")log.page_wakes++;
        if(reason==="during")log.during_capture++;
        const nap=Math.ceil(interval-(time.now()-before));
        if(nap>0)await time.pause(nap,signal);
      }else await time.pause(Math.min(remaining,pause),signal);
    }
    return finish("cancelled","interrupted");
  }catch{return finish(reader?"unconfirmed":"refused",reader?"readback unavailable":"source unavailable");}
}
