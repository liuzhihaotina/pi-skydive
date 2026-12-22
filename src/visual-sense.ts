import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./string-enum.ts";
import { decodeFrame, type PixelBox, type PixelFrame } from "./pixel-diff.ts";
import type { FlowReply } from "./window-flow.ts";

const origin=Type.Integer({minimum:0,maximum:2047});
const side=Type.Integer({minimum:8,maximum:1024});
const rect={x:origin,y:origin,width:side,height:side};
export const senseParameters=Type.Object({
  action:StringEnum(["start","status","wait","stop"] as const),
  observation:Type.Optional(Type.String({minLength:1,maxLength:256,description:"start: current explicit Windows image observation or disposable page-image frame:<id>"})),
  regions:Type.Optional(Type.Array(Type.Object(rect,{additionalProperties:false}),{minItems:1,maxItems:4,description:"Optional event regions in original image pixels. Omit for automatic tile detection. Does not relax the whole-image input guard."})),
  ready:Type.Optional(Type.Object({...rect,color:Type.String({pattern:"^#[a-fA-F0-9]{6}$"})},{additionalProperties:false,
    description:"Optional new color cue. Require two matching fresh samples. Not proof of application success."})),
  timeout_ms:Type.Optional(Type.Integer({minimum:500,maximum:30000})),
  interval_ms:Type.Optional(Type.Integer({minimum:60,maximum:1000})),
  id:Type.Optional(Type.String({minLength:1,maxLength:64})),
  after:Type.Optional(Type.Integer({minimum:0,maximum:100000})),
},{additionalProperties:false});
type Request=Static<typeof senseParameters>;
export type SensePlan=Pick<Request,"regions"|"ready"> & {observation:string;timeout:number;interval:number};
export function senseRequest(raw:unknown):SensePlan|{action:"status"|"wait"|"stop";id:string;after:number}{
  if(!Value.Check(senseParameters,raw))throw Error("Invalid sense request");
  const p=structuredClone(raw as Request);
  if(p.action!=="start"){
    if(!p.id || Object.keys(p).some(k=>!["action","id","after"].includes(k)))throw Error("Expected watch id only");
    return {action:p.action,id:p.id,after:p.after??0};
  }
  if(!p.observation || p.after!==undefined || p.id!==undefined || (p.interval_ms??100)*2>=(p.timeout_ms??15000))throw Error("Need a baseline and sufficient time");
  return {observation:p.observation,regions:p.regions,ready:p.ready,interval:p.interval_ms??100,timeout:p.timeout_ms??15000};
}
export type SenseState="watching"|"stopped"|"expired"|"interrupted"|"source-changed"|"checked";
interface Change {kind:"changed"|"returned"|"settled"|"cue"|"cue-lost";region:number;box:PixelBox;ms:number;seq:number}
export interface SenseReport {
  id:string; state:SenseState; stale:boolean; frames:number; provider_frames:number; elapsed_ms:number;
  first_ms?:number; age_ms?:number; check_ms?:number; identical_png:number;
  latest:number; dropped:number; events:Change[];
  ready_seen:boolean; ready_now:boolean; settled:boolean;
}
export interface SenseSink {
  sample(png:Buffer,id:string,rawChanged?:boolean):Promise<FlowReply>;
  /** A new worker screenshot, byte-identical to the original before any resize. */
  identical(id:string):Promise<FlowReply>;
}
export type SenseGrab=(sink:SenseSink,stop:AbortSignal,budget:number)=>Promise<FlowReply>;
const whole=(f:PixelFrame):PixelBox=>({x:0,y:0,width:f.width,height:f.height});
const inside=(b:PixelBox,f:PixelFrame)=>b.x+b.width<=f.width && b.y+b.height<=f.height;

/** Per-tile support catches a small new panel without averaging its pixels away
 * across a full screen. Event thresholds never decide whether an input is safe. */
function changed(a:PixelFrame,b:PixelFrame,area:PixelBox):PixelBox|undefined {
  const tile=64;
  let left=Infinity,right=-1,top=Infinity,bottom=-1;
  for(let y=area.y;y<area.y+area.height;y+=tile)for(let x=area.x;x<area.x+area.width;x+=tile){
    const x2=Math.min(x+tile,area.x+area.width),y2=Math.min(y+tile,area.y+area.height);
    const threshold=Math.max(8,Math.ceil((x2-x)*(y2-y)*.015));
    let count=0,min=x2,max=-1;
    rows:for(let j=y;j<y2;j++)for(let p=(j*a.width+x)*4;p<(j*a.width+x2)*4;p+=4){
      if(Math.abs(a.data[p]-b.data[p])>24 || Math.abs(a.data[p+1]-b.data[p+1])>24 || Math.abs(a.data[p+2]-b.data[p+2])>24){
        const column=p/4-j*a.width;min=Math.min(min,column);max=Math.max(max,column);
        if(++count>=threshold && max-min>=3)break rows;
      }
    }
    // Suppress narrow caret-shaped flicker in the journal, not in the input guard.
    if(count>=threshold && max-min>=3){left=Math.min(left,x);right=Math.max(right,x2);top=Math.min(top,y);bottom=Math.max(bottom,y2);}
  }
  if(right>=0)return {x:left,y:top,width:right-left,height:bottom-top};
}
function cue(f:PixelFrame,b:NonNullable<SensePlan["ready"]>) {
  const rgb=Buffer.from(b.color.slice(1),"hex");let hits=0;
  for(let y=b.y;y<b.y+b.height;y++)for(let x=b.x;x<b.x+b.width;x++){
    const i=4*(y*f.width+x);
    if(f.data[i+3]===255 && Math.abs(f.data[i]-rgb[0])<=18 && Math.abs(f.data[i+1]-rgb[1])<=18 && Math.abs(f.data[i+2]-rgb[2])<=18) hits++;
  }
  return hits*10>=b.width*b.height*9;
}

/** One short-lived sensor. It never holds or sends an action, and deliberately
 * exposes no screenshot, text, control name or click point in its event history. */
export class VisualSense implements SenseSink {
  readonly id=randomUUID();
  private readonly start=performance.now();
  private readonly ctl=new AbortController();
  private readonly invalidated=new AbortController();
  private readonly ids=new Set<string>();
  private readonly history:Change[]=[];
  private readonly areas:{rect:PixelBox;away:boolean;moving:boolean}[];
  private state:SenseState="watching";
  private frames=0; private overlap=0; private seq=0; private dirty=false;
  private lastAt?:number; private firstAt?:number; private stable=false;
  private checkMs?:number; private identicalCount=0;
  private streak=0; private readySeen=false;
  private provider?:number; private sampling?:number; private samplingAt=0;
  private base?:PixelFrame; private latest?:PixelFrame;
  private task?:Promise<void>; private timer?:NodeJS.Timeout;
  private wake?:()=>void; private waiter?:()=>void; private finishing=false;
  private constructor(private readonly plan:SensePlan,base:PixelFrame,origin:string){
    this.base=this.latest=base;this.ids.add(origin);
    this.areas=(plan.regions??[whole(base)]).map(box=>({rect:box,away:false,moving:false}));
    if(this.areas.some(a=>!inside(a.rect,base)) || plan.ready && (!inside(plan.ready,base)||cue(base,plan.ready)))
      throw Error("Use in-frame regions and a cue not already present");
  }
  static async prepare(plan:SensePlan,png:Buffer,origin:string){
    if(!origin || png.length>16*1024*1024 || png.length<24 || png.readUInt32BE(16)>2048 || png.readUInt32BE(20)>2048)
      throw Error("Invalid sense source");
    const f=await decodeFrame(png);
    if(f.width>2048 || f.height>2048 || f.width<8 || f.height<8 || f.data.length!==4*f.width*f.height)throw Error("Invalid image size");
    return new VisualSense(plan,f,origin);
  }
  get running(){return this.state==="watching";}
  /** Internal only. Never install this image as an observation or grant. */
  get baseline(){return this.running && this.frames>0 && !this.dirty?this.base:undefined;}
  get lost(){return this.invalidated.signal;}
  providerPhase(id?:number){this.provider=id;}
  private record(kind:Change["kind"],region:number,box:PixelBox){
    if(this.history.length===12)this.history.shift();
    const {x,y,width,height}=box;
    this.history.push({seq:++this.seq,kind,region,box:{x,y,width,height},ms:Math.round(performance.now()-this.start)});
  }
  async sample(png:Buffer,id:string,rawChanged=false):Promise<FlowReply>{
    if(!this.running || !id || this.ids.has(id) || png.length>16*1024*1024 || png.length<24 ||
        png.readUInt32BE(16)!==this.base?.width || png.readUInt32BE(20)!==this.base.height)return {state:"stop"};
    return this.accept(await decodeFrame(png),id,rawChanged);
  }
  async identical(id:string):Promise<FlowReply>{
    if(!this.base)return {state:"stop"};
    return this.accept(this.base,id,false);
  }
  private accept(f:PixelFrame,id:string,rawChanged:boolean):FlowReply {
    const base=this.base,prev=this.latest;
    if(!this.running || !id || this.ids.has(id) || !base || !prev || performance.now()>=this.start+this.plan.timeout ||
       f.width!==base.width || f.height!==base.height || f.data.length!==base.data.length)return {state:"stop"};
    if(f===base)this.identicalCount++;
    this.ids.add(id);
    this.frames++;this.lastAt=this.samplingAt;this.firstAt??=performance.now();
    if(this.sampling!==undefined && this.provider===this.sampling)this.overlap++;
    // Latch every pixel change, including changes outside the event regions and
    // transient ones that disappear before the model answers. Never auto-rearm.
    const original=f===base || f.data.equals(base.data);
    if(rawChanged || !original)this.dirty=true;
    const same=prev===base?original:f.data.equals(prev.data);
    for(const [i,a] of this.areas.entries()){
      const delta=same?undefined:changed(prev,f,a.rect);
      const away=!original && (same?a.away:prev===base?!!delta:!!changed(base,f,a.rect));
      if(delta || away!==a.away){
        if(!a.moving || a.away!==away)this.record(a.away && !away?"returned":"changed",i+1,delta??a.rect);
        a.moving=true;a.away=away;
      }else if(a.moving){this.record("settled",i+1,a.rect);a.moving=false;}
    }
    this.stable=this.seq>0 && this.areas.every(r=>!r.moving);
    if(this.plan.ready){
      const hit=!original && cue(f,this.plan.ready);
      if(!hit && this.streak>=2)this.record("cue-lost",0,this.plan.ready);
      this.streak=hit?this.streak+1:0;
      if(this.streak===2){this.readySeen=true;this.record("cue",0,this.plan.ready);}
    }
    this.latest=original?base:f;
    if(this.dirty)this.invalidated.abort();
    if(this.plan.ready?this.streak>=2:this.stable)this.waiter?.();
    return {state:"pending"};
  }
  report(after=0):SenseReport {
    const now=performance.now();
    return {id:this.id,state:this.state,frames:this.frames,provider_frames:this.overlap,elapsed_ms:Math.round(now-this.start),
      stale:this.dirty || !this.frames || (!this.running && this.state!=="checked"),
      ...(this.firstAt===undefined?{}:{first_ms:Math.round(this.firstAt-this.start)}),
      ...(this.lastAt===undefined?{}:{age_ms:Math.ceil(now-this.lastAt)}),
      ...(this.checkMs===undefined?{}:{check_ms:this.checkMs}),identical_png:this.identicalCount,
      latest:this.seq,dropped:this.seq-this.history.length,events:structuredClone(this.history.filter(e=>e.seq>after)),
      ready_seen:this.readySeen,ready_now:this.running && this.streak>=2,settled:this.stable};
  }
  private async tick(grab:SenseGrab){
    const n=this.frames;this.sampling=this.provider;this.samplingAt=performance.now();
    const budget=Math.floor(this.start+this.plan.timeout-this.samplingAt);
    if(!this.running || budget<=0){this.end("expired");return;}
    try{
      const result=await grab(this,this.ctl.signal,budget);
      if(performance.now()>=this.start+this.plan.timeout)this.end("expired");
      else if(result.state!=="pending" || this.frames!==n+1)this.end("source-changed");
    }catch{this.end("source-changed");}
  }
  async arm(grab:SenseGrab,caller?:AbortSignal){
    if(this.task || !this.running)throw Error("Sensor cannot restart");
    const abort=()=>this.end("interrupted");
    if(caller?.aborted)abort();
    if(!this.running)return;
    caller?.addEventListener("abort",abort,{once:true});
    this.timer=setTimeout(()=>this.end("expired"),this.plan.timeout);
    this.timer.unref();
    let armed!:()=>void;
    const first=new Promise<void>(resolve=>{armed=resolve;});
    this.task=(async()=>{
      try {
        while(this.running && !this.finishing){
          await this.tick(grab);armed();
          if(!this.running || this.finishing)break;
          // Never queue a second screenshot while one is outstanding.
          await new Promise<void>(resolve=>{
            const t=setTimeout(resolve,this.plan.interval);
            this.wake=()=>{clearTimeout(t);resolve();};
          });
          this.wake=undefined;
        }
      }finally{armed();}
    })();
    try{await first;}finally{caller?.removeEventListener("abort",abort);}
  }
  async wait(signal?:AbortSignal) {
    if(!this.running || (this.plan.ready?this.streak>=2:this.stable))return;
    if(this.waiter || this.finishing)throw Error("Already waiting or finishing");
    const abort=()=>this.end("interrupted");
    if(signal?.aborted){abort();return;}
    signal?.addEventListener("abort",abort,{once:true});
    try{await new Promise<void>(resolve=>{this.waiter=resolve;});}
    finally{this.waiter=undefined;signal?.removeEventListener("abort",abort);}
  }
  private end(state:SenseState){
    if(!this.running)return;
    this.state=state;clearTimeout(this.timer);this.ctl.abort();this.wake?.();this.waiter?.();
    if(state!=="checked")this.invalidated.abort();
    this.base=this.latest=undefined;this.ids.clear();
  }
  async close(state:"interrupted"|"stopped"="stopped"){this.end(state);await this.task;}
  /** Stop background sampling and make one *new* comparison. No background
   * image ever becomes a target, even when the measured surface is unchanged. */
  async check(grab:SenseGrab,signal?:AbortSignal):Promise<boolean>{
    if(!this.running || this.finishing || !this.task || this.waiter || signal?.aborted)return false;
    this.finishing=true;this.wake?.();
    const abort=()=>this.end("interrupted");signal?.addEventListener("abort",abort,{once:true});
    try {
      await this.task;
      if(this.running && !this.dirty && this.frames)await this.tick(grab);
      const now=performance.now();
      if(this.running && !this.dirty && this.lastAt!==undefined)this.checkMs=Math.ceil(now-this.lastAt);
      const ok=this.running && !this.dirty && this.frames>=2 && this.lastAt!==undefined && now-this.lastAt<250 && now<this.start+this.plan.timeout && !signal?.aborted;
      this.end(ok?"checked":"stopped");return ok;
    }finally{signal?.removeEventListener("abort",abort);}
  }
}
