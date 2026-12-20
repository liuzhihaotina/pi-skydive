import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./string-enum.ts";
import { shellDesktop } from "./shell-desktop.ts";
import { screenRect } from "./highlight-geometry.ts";
import type { WindowTarget } from "./session.ts";

const ui = Type.Object({
  role: StringEnum(["Text", "StatusBar", "Button"] as const),
  label: Type.String({ minLength: 1, maxLength: 128, description: "A specific new completion label, not the prompt or a busy indicator." }),
  prefix: Type.Optional(Type.Boolean({ description: "Match a fixed prefix followed by a duration, for example 已完成 33s." })),
  test_id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
export const outputParameters = Type.Object({
  action: StringEnum(["start", "status", "wait", "cancel"] as const),
  observation: Type.Optional(Type.String({ minLength: 1, description: "start: current claimed Windows ui/full observation. Arm before starting the work." })),
  file: Type.Optional(Type.String({ minLength: 1, maxLength: 240, description: "start: one new workspace-relative .html/.json/.md/.txt/.csv file in an existing directory." })),
  contains: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 4, description: "Required literal UTF-8 markers. Not proof of factual correctness." })),
  ui: Type.Optional(ui),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 120000, description: "Total time including arming. Default 60 seconds." })),
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, {additionalProperties:false});
export type OutputStart = { action:"start"; observation:string; file:string; contains:string[]; ui:Static<typeof ui>; timeout_ms:number };
export function outputRequest(raw: unknown): OutputStart | { action:"status"|"wait"|"cancel"; id:string } {
  if (!Value.Check(outputParameters, raw)) throw Error("Invalid output watch fields.");
  const p = raw as Static<typeof outputParameters>;
  if (p.action !== "start") {
    if (!p.id || Object.keys(p).some(k=>k!=="action"&&k!=="id")) throw Error("Give only action and output job id.");
    return { action:p.action, id:p.id };
  }
  if (p.id || !p.observation || !p.ui?.label.trim() || !p.contains?.every(t=>t.trim()) || !p.file ||
      !/\.(?:html|json|md|txt|csv)$/i.test(p.file) || p.file.split(/[\\/]/).some(part=> !part || /[. ]$|[\x00-\x1f:*?"<>|]|^(?:aux|con|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(part)))
    throw Error("Start needs an observation, a unique UI label, a new local relative output file and literal markers.");
  return { action:"start", observation:p.observation, file:p.file, contains:[...p.contains], ui:{...p.ui}, timeout_ms:p.timeout_ms??60000 };
}

/** A companion UI capture is never registered as an input observation. Return no labels, values or paths. */
export function outputUi(state: Record<string,unknown>, source: WindowTarget, expected: OutputStart["ui"], baseline: Record<string,unknown>) {
  const desk=shellDesktop(state.virtual_desktop), initial=shellDesktop(baseline.virtual_desktop);
  const bounds=screenRect(state.window_bounds);
  if (state.pid!==source.pid || state.window_id!==source.window_id || state.window_title!==baseline.window_title ||
      typeof state.window_title!=="string" || !bounds || !isDeepStrictEqual(bounds,screenRect(baseline.window_bounds)) ||
      desk.status!=="sampled" || initial.status!=="sampled" || !desk.on_current_desktop || !desk.desktop_id ||
      initial.desktop_id!==desk.desktop_id || !initial.on_current_desktop || state.elements_complete!==true || state.truncated===true ||
      !Array.isArray(state.elements) || !state.snapshot_id || !state.elements.length || state.elements.length>500 ||
      (state.total_element_count??state.element_count??state.elements.length)!==state.elements.length)
    throw Error("Window source changed or UI inaccessible.");
  const elements=state.elements as Record<string,unknown>[];
  const parents=new Map(elements.map(e=>[e.element_index,e]));
  if (parents.size!==elements.length || elements.some(e=>e.role==="Dialog"||e.is_password===true||e.password===true)) throw Error("Unsupported or sensitive UI.");
  let hits=0;
  for(const e of elements){
    if(e.role!==expected.role || e.offscreen!==false || typeof e.label!=="string" || (expected.test_id && e.automation_id!==expected.test_id))continue;
    if(expected.prefix ? !e.label.startsWith(expected.label) || !/^\s*\d+(?:\.\d+)?\s*(?:s|秒|min|分钟)$/iu.test(e.label.slice(expected.label.length)) : e.label!==expected.label)continue;
    let ancestor=e, editable=false;
    for(let i=0;ancestor.parent_index!=null;i++){
      const parent=parents.get(ancestor.parent_index);
      if(!parent||i>=36)throw Error("Incomplete UI parent chain.");
      if(parent.role==="Edit"){editable=true;break;}
      ancestor=parent;
    }
    if(!editable)hits++;
  }
  if(hits>1)throw Error("Ambiguous completion indicator.");
  return hits===1;
}

export interface OutputProbe {
  sample(signal: AbortSignal, initial: boolean): Promise<boolean>;
  allowed(): boolean;
  close(): Promise<void>;
}
export interface OutputReceipt {
  id:string; outcome:"running"|"verified"|"stopped"|"cancelled"|"timed_out";
  elapsed_ms:number; armed_ms?:number; file_seen_ms?:number; file_ready_ms?:number; ui_ready_ms?:number;
  file_ready:boolean; ui_ready:boolean; bytes?:number; ui_samples:number; file_samples:number; reason?:string;
}
const maxBytes=2*1024*1024;
async function statFile(path:string){
  try { return await lstat(path,{bigint:true}); }
  catch(e){ if((e as NodeJS.ErrnoException).code==="ENOENT")return; throw e; }
}
/** Only a newly created, bounded, ordinary file under the canonical workspace. No recursive scan. */
async function outputFile(cwd:string,p:OutputStart){
  if (/^(?:\\\\|\/\/)/.test(cwd))throw Error("Not local");
  const root=await realpath(cwd), parts=p.file.split(/[\\/]/), path=resolve(root,...parts);
  if (/^(?:\\\\|\/\/)/.test(root)) throw Error("Network workspace");
  const parent=dirname(path);
  const checkParent=async()=>{
    let folder=root;
    for(const part of parts.slice(0,-1)){
      folder=resolve(folder,part);const st=await lstat(folder);
      if(st.isSymbolicLink()||!st.isDirectory())throw Error("Not a directory");
    }
    if(await realpath(parent)!==parent)throw Error("Output directory changed");
  };
  await checkParent();
  if(await statFile(path))throw Error("Pre-existing file");
  // An open destination can block a writer's atomic rename on Windows. Do not keep
  // re-opening a known partial version between notifications. Never cache a success.
  let rejected: { version:string; revision:number; at:number } | undefined;
  return {path, async sample(revision:number,final=false):Promise<{ version:string; bytes:number; matches:boolean }|undefined>{
    await checkParent();const st=await statFile(path);
    if(!st){rejected=undefined;return;}
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size>BigInt(maxBytes)||await realpath(path)!==path)throw Error("Unsafe output");
    const version=`${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
    const same=(s:typeof st|undefined)=>s?.isFile()&&s.nlink===1n&&`${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}`===version;
    const partial={version,bytes:Number(st.size),matches:false};
    if(!st.size)return partial;
    if(!final && rejected?.version===version && rejected.revision===revision && performance.now()-rejected.at<1000)return partial;
    rejected=undefined;
    const bytes=Buffer.alloc(Number(st.size));
    const handle=await open(path,"r");
    try {
      if(!same(await handle.stat({bigint:true})))return partial;
      const read=await handle.read(bytes,0,bytes.length,0);
      if(read.bytesRead!==bytes.length||!same(await handle.stat({bigint:true})))return partial;
    }finally{await handle.close();}
    await checkParent();
    if(!same(await statFile(path)))return partial;
    let matches=false;
    try {
      const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
      if(extname(path).toLowerCase()===".json")JSON.parse(text);
      matches=(!/\.html$/i.test(path)||/<\/html>\s*$/i.test(text)) && p.contains.every(t=>text.includes(t));
    } catch { /* Incomplete UTF-8 or JSON is not ready. */ }
    if(!matches)rejected={version,revision,at:performance.now()};
    return {...partial,matches};
  }};
}
interface Job { ref:string; started:number; clock:number; stop:AbortController; receipt:OutputReceipt; done:Promise<void> }
/** Non-exclusive: callers may do the one intended UI action after arming. Never sends input. */
export class OutputWatches {
  private readonly jobs=new Map<string,Job>();
  pending(){return [...this.jobs.values()].filter(j=>j.receipt.outcome==="running").map(j=>({kind:"computer" as const,summary:"Checking file and application result",startedAt:j.started,state:"open" as const,wakes:false as const}));}
  async start(ref:string,cwd:string,p:OutputStart,probe:OutputProbe,signal?:AbortSignal):Promise<OutputReceipt>{
    if(signal?.aborted||!probe.allowed()||this.pending().length>=3||[...this.jobs.values()].some(j=>j.ref===ref&&j.receipt.outcome==="running")){
      await probe.close();throw Error("Cannot arm another output watch.");
    }
    for(const [id,j] of this.jobs)if(this.jobs.size>=12 && j.receipt.outcome!=="running")this.jobs.delete(id);
    const id=randomUUID(); const job:Job={ref,started:Date.now(),clock:performance.now(),stop:new AbortController(),done:Promise.resolve(),
      receipt:{id,outcome:"running",elapsed_ms:0,file_ready:false,ui_ready:false,ui_samples:0,file_samples:0}};
    this.jobs.set(id,job);
    let armed!:()=>void;const latch=new Promise<void>(done=>{armed=done;});
    job.done=this.run(job,cwd,p,probe,armed,signal);
    await latch;return this.view(job);
  }
  private async run(job:Job,cwd:string,p:OutputStart,probe:OutputProbe,armed:()=>void,caller?:AbortSignal){
    const r=job.receipt,time=()=>Math.round(performance.now()-job.clock);
    const timer=setTimeout(()=>job.stop.abort("deadline"),p.timeout_ms);
    const signal=caller?AbortSignal.any([caller,job.stop.signal]):job.stop.signal;
    const guard=()=>{if(signal.aborted||!probe.allowed()||time()>=p.timeout_ms)throw Error("Stopped");};
    let watcher:FSWatcher|undefined,loop:Promise<void>|undefined;
    try {
      guard();const file=await outputFile(cwd,p);guard();
      let dirty=true,version="",versionAt=0,revision=0,uiHits=0;
      watcher=watch(dirname(file.path),(_event,name)=>{
        if(name===null||name.toLowerCase()===basename(file.path).toLowerCase()){
          revision++;dirty=true;version="";r.file_ready=false;delete r.bytes;
        }
      });
      watcher.on("error",()=>job.stop.abort("filesystem"));
      if(await probe.sample(signal,true))throw Error("UI already matched");r.ui_samples++;
      if(await statFile(file.path)||revision)throw Error("Output raced arming");guard();
      r.armed_ms=time();armed();
      // An independent file loop observes partial writes even during an expensive accessibility walk.
      loop=(async()=>{
        let checked=-1000;
        while(!signal.aborted){
          guard();
          if(dirty||time()-checked>= (r.file_ready?500:140)){
            const seq=revision;dirty=false;checked=time();const read=await file.sample(seq);guard();r.file_samples++;
            if(seq!==revision){await delay(40,undefined,{signal});continue;}
            if(read)r.file_seen_ms??=time();
            if(!read?.matches||version!==read.version){version=read?.matches?read.version:"";versionAt=time();r.file_ready=false;delete r.bytes;}
            else if(time()-versionAt>=110){r.file_ready=true;r.file_ready_ms??=time();r.bytes=read.bytes;}
          }
          await delay(40,undefined,{signal});
        }
      })().catch(()=>{if(!signal.aborted)job.stop.abort("filesystem");});
      while(true){
        guard();const matched=await probe.sample(signal,false);guard();r.ui_samples++;
        uiHits=matched?uiHits+1:0;r.ui_ready=uiHits>=2;
        if(r.ui_ready)r.ui_ready_ms??=time();
        if(r.ui_ready&&r.file_ready){
          const seq=revision, expected=version;const last=await file.sample(seq,true);guard();r.file_samples++;
          if(r.file_ready&&seq===revision&&last?.matches&&last.version===expected){r.outcome="verified";break;}
          r.file_ready=false;dirty=true;
        }
        await delay(160,undefined,{signal});
      }
    }catch{
      r.outcome=signal.reason==="deadline"||time()>=p.timeout_ms?"timed_out":signal.aborted&&signal.reason!=="filesystem"?"cancelled":"stopped";
      r.reason=r.armed_ms===undefined?"Not armed: check file absence, UI baseline, path and permissions.":"Stopped before a joint file and UI confirmation. Do not repeat the task.";
    }finally{
      r.elapsed_ms=time();clearTimeout(timer);watcher?.close();job.stop.abort();await loop;
      try { await probe.close(); } catch { /* A closed reader has no input authority. */ }
      armed();
    }
  }
  private view(j:Job){const view={...j.receipt};if(view.outcome==="running")view.elapsed_ms=Math.round(performance.now()-j.clock);return view;}
  async control(id:string,action:"status"|"cancel"|"wait",signal?:AbortSignal){
    const job=this.jobs.get(id);if(!job)throw Error("Unknown or retired output watch.");
    if(action!=="status"){
      const cancel=()=>job.stop.abort("cancel");if(action==="cancel"||signal?.aborted)cancel();
      signal?.addEventListener("abort",cancel,{once:true});try{await job.done;}finally{signal?.removeEventListener("abort",cancel);}
    }
    return this.view(job);
  }
  async cancelAll(clear=false){const jobs=[...this.jobs.values()];for(const j of jobs)j.stop.abort("cancel");await Promise.all(jobs.map(j=>j.done));if(clear)this.jobs.clear();}
}
