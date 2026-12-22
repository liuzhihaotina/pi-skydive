import {createHash,randomUUID} from "node:crypto";
import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import type {ComputerResult} from "./session.ts";
import type {ComputerStats} from "./computer-stats.ts";
import type {ComputerResources} from "./computer-resources.ts";

export type ProgressEvent="warned"|"blocked"|"moved";
type Input={kind:"click";png:Buffer;x:number;y:number}|{kind:"wheel";dx:number;dy:number};
type Reason="unchanged"|"cycle-2"|"cycle-3"|"uncertain"|"busy"|"capacity";
interface Track {reads:string[];clicks:string[];busy:boolean;uncertain:boolean}
export type ProgressCheck={stop:Reason}|{finish:(r?:ComputerResult)=>void};

/** A, AB, ABC. Require two complete repeats for periods >1; never treat
 * a first return to a previous panel as a cycle. */
export function repeatedSuffix(values:readonly string[]):0|1|2|3 {
  const n=values.length;
  if(n>=3 && values.slice(-3).every(v=>v===values[n-1]))return 1;
  for(const size of [2,3] as const){
    if(n<size*2)continue;
    const tail=values.slice(-size);
    if(new Set(tail).size>1 && tail.every((v,i)=>v===values[n-2*size+i]))return size;
  }
  return 0;
}
function push(row:string[],value:string){if(row.length===6)row.shift();row.push(value);}
function progress(r:ComputerResult,input:Extract<Input,{kind:"wheel"}>){
  const {status,scroll_motion:m,action_attempts:attempts}=r.details;
  if(!!input.dx===!!input.dy || ![input.dx,input.dy].every(Number.isSafeInteger))return false;
  const direction=input.dy?(input.dy>0?"down":"up"):(input.dx>0?"right":"left");
  return status==="delivered" && !r.isError && attempts?.length===1 && attempts[0].outcome==="delivered" &&
    m?.verdict==="matched" && m.direction===direction && Number.isFinite(m.displacement_px) && m.displacement_px!>0;
}

/** Additional veto, never a capability or proof of app success. Only keyed by
 * owned window registration; no user text, raw pixels, coordinates or URLs in
 * the bounded trace. A retry does not open another run before agent_settled. */
export class VisualProgress {
  private readonly tracks=new Map<string,Track>();
  private salt?:string;
  constructor(private readonly count:(event:ProgressEvent)=>void=()=>{}){}
  get active(){return !!this.salt;}
  begin(){this.salt??=randomUUID();}
  reset(){this.salt=undefined;this.tracks.clear();}
  private track(ref:string){
    let t=this.tracks.get(ref);
    if(!t && this.tracks.size<32){t={reads:[],clicks:[],busy:false,uncertain:false};this.tracks.set(ref,t);}
    return t;
  }
  read(ref:string,data:string){
    if(!this.salt)return;
    const t=this.track(ref);if(!t || t.busy)return;
    push(t.reads,createHash("sha256").update(this.salt).update(data).digest("hex"));
    const period=repeatedSuffix(t.reads);
    if(!period)return;
    this.count("warned");
    return `Visual loop hint (period ${period}): repeated pixels, not proof of application state. Stop polling. Use a bounded wait or ask the user. Do not replay input.`;
  }
  blocked(ref:string):{stop:Reason}|undefined{
    const t=this.tracks.get(ref);
    if(!t || !t.busy && !t.uncertain)return;
    this.count("blocked");return {stop:t.busy?"busy":"uncertain"};
  }
  enter(ref:string,input:Input):ProgressCheck|undefined{
    if(!this.salt)return;
    const t=this.track(ref);
    const deny=(stop:Reason)=>{this.count("blocked");return {stop};};
    if(!t)return deny("capacity");
    const stop=this.blocked(ref);if(stop)return stop;
    let key:string|undefined;
    if(input.kind==="click"){
      key=createHash("sha256").update(this.salt).update(JSON.stringify([input.x,input.y])).update(input.png).digest("hex");
      if(t.clicks.at(-1)===key)return deny("unchanged");
      const n=repeatedSuffix(t.clicks);
      if((n===2 || n===3) && t.clicks.at(-n)===key)return deny(n===2?"cycle-2":"cycle-3");
    }
    t.busy=true;
    let closed=false;
    return {finish:(r?:ComputerResult)=>{
      if(closed || this.tracks.get(ref)!==t)return;
      closed=true;t.busy=false;
      const d=r?.details;
      if(d?.status==="refused" && (!d.action_attempts || d.action_attempts.every(a=>a.outcome==="refused")))return;
      if(!r || r.isError || d?.status!=="delivered" || d.action_attempts?.length!==1 || d.action_attempts[0].outcome!=="delivered"){
        t.uncertain=true;return;
      }
      if(input.kind==="wheel"){
        if(!progress(r,input)){t.uncertain=true;return;}
        t.clicks.length=t.reads.length=0;this.count("moved");return;
      }
      if(key)push(t.clicks,key);
    }};
  }
}
export function registerVisualProgress(pi:ExtensionAPI,resources:ComputerResources,stats:ComputerStats){
  const guard=resources.progress=new VisualProgress(kind=>stats.progress(kind));
  const reset=()=>guard.reset();
  pi.on("agent_start",()=>guard.begin());pi.on("agent_settled",reset);
  pi.on("session_start",reset);pi.on("session_tree",reset);pi.on("session_shutdown",reset);
}
