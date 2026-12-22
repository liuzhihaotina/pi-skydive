import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {watch,type FSWatcher} from "node:fs";
import {readFile,readdir,realpath} from "node:fs/promises";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";
import type {ExtensionAPI,ExtensionContext} from "@earendil-works/pi-coding-agent";

/** Deliberately not a project setting. A checked-out repo must not be able to
 * enable development features, trigger reloads, or choose validation commands. */
export interface DevProfile {root:string;watch:boolean;list:boolean;workflow:boolean;stream:"off"|"serial"|"overlap"}
export const devRoot=fileURLToPath(new URL("../",import.meta.url));
export async function devProfile(agentDir:string,root=devRoot):Promise<DevProfile|undefined>{
  const file=path.join(agentDir,"pi-skydive-dev.json");
  let data;
  try{data=JSON.parse(await readFile(file,"utf8"));}
  catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return;throw Error("Cannot read pi-skydive-dev.json.");}
  if(!data || typeof data.root!=="string" || !path.isAbsolute(data.root))throw Error("Expected a fixed local Skydive root.");
  // Compare lexical paths first: never resolve a different or disconnected root.
  if(path.relative(root,data.root)!=="")return;
  if(await realpath(root)!==await realpath(data.root))return;
  if(typeof data.watch!=="boolean" || typeof data.list!=="boolean" || typeof data.workflow!=="boolean" ||
     !["off","serial","overlap"].includes(data.stream) || Object.keys(data).some(k=>!["root","watch","list","workflow","stream"].includes(k)))
    throw Error("Invalid pi-skydive-dev.json. No access mode or program overrides are supported.");
  return {root:path.resolve(root),watch:data.watch,list:data.list,workflow:data.workflow,stream:data.stream};
}
export function devFeatures(profile:DevProfile|undefined,env:NodeJS.ProcessEnv=process.env){
  const fast=(env.PI_COMPUTER_USE_FAST??(profile?"1":"0"))==="1";
  const stream=env.PI_COMPUTER_USE_STREAM??(profile?.stream==="overlap"?"1":profile?.stream);
  // Recommended, non-privileged performance features default on in fast mode.
  // Workflow is available without a development profile; list scrolling stays
  // opt-in. A named development profile may still explicitly disable either.
  return {fast,list:fast && (env.PI_COMPUTER_USE_LIST??(profile?(profile.list?"1":"0"):"0"))==="1",
    workflow:fast && (env.PI_COMPUTER_USE_WORKFLOW??(profile?(profile.workflow?"1":"0"):"1"))==="1",
    stream:fast && stream==="1"?"overlap" as const:fast && stream==="serial"?"serial" as const:"off" as const};
}

const folders=["src","scripts","skills","docs"];
const source=(dir:string,name:string)=>dir==="docs"?name==="computer-resources.md":dir==="skills"?name.endsWith("SKILL.md"):
  /\.(?:ts|js|mjs|json|ps1)$/i.test(name) && !name.startsWith("release/");
export async function sourceStamp(root:string){
  const hash=createHash("sha256");
  for(const folder of folders){
    const base=path.join(root,folder);
    const files=await readdir(base,{recursive:true,withFileTypes:true});
    for(const file of files.filter(f=>f.isFile()).map(f=>path.join(f.parentPath,f.name)).sort()){
      const name=path.relative(base,file).replaceAll("\\","/");
      if(!source(folder,name))continue;
      const b=await readFile(file);hash.update(`${folder}/${name}\0${b.length}\0`).update(b);
    }
  }
  return hash.digest("hex").slice(0,16);
}
export function validateDev(root:string,signal:AbortSignal):Promise<boolean>{
  const require=createRequire(path.join(root,"package.json"));
  let tsc:string;
  try{tsc=require.resolve("typescript/bin/tsc");}catch{return Promise.resolve(false);}
  return new Promise(resolve=>{
    // No shell, package scripts, network, or code from changed files. Never
    // forward compiler diagnostics (they can include paths or private text).
    execFile(process.execPath,[tsc,"--noEmit","--pretty","false","--project",path.join(root,"tsconfig.json")],
      {cwd:root,windowsHide:true,timeout:90000,signal,maxBuffer:1024*1024},err=>resolve(!err));
  });
}

interface DevIO {
  stamp():Promise<string>;check(signal:AbortSignal):Promise<boolean>;
  subscribe(changed:()=>void,failed:()=>void):()=>void;
}
export function devIO(root:string):DevIO {
  return {stamp:()=>sourceStamp(root),check:s=>validateDev(root,s),subscribe:(changed,failed)=>{
    const observers:FSWatcher[]=[];
    const close=()=>{for(const w of observers.splice(0))w.close();};
    try{
      for(const dir of folders){
        const watcher=watch(path.join(root,dir),{recursive:true,persistent:false},(_ev,n)=>{
          if(!n || source(dir,n.replaceAll("\\","/")))changed();
        });
        observers.push(watcher);watcher.on("error",failed);
      }
    }catch{close();throw Error("Cannot watch Skydive sources.");}
    return close;
  }};
}

/** The public reload API reloads ALL extensions. Only request it when the
 * session and desktop are both idle. A watcher never sends source text or a
 * model prompt. The only internal message is a fixed, provenance-checked command. */
export function registerDevRuntime(pi:ExtensionAPI,profile:DevProfile,features:ReturnType<typeof devFeatures>,
    blocked:()=>boolean,io=devIO(profile.root),pace?:()=>boolean,history?:()=>import("./visual-history.ts").HistoryMode){
  const entry=path.join(profile.root,"src","index.ts");
  let ctx:ExtensionContext|undefined,unwatch:(()=>void)|undefined,checking:AbortController|undefined;
  let timer:NodeJS.Timeout|undefined,loaded="",approved="",revision=0,dirty=false,paused=!profile.watch,alive=false,sent=false;
  let state="starting";
  const idle=(c:ExtensionContext)=>alive && !paused && c.isIdle() && !c.hasPendingMessages() && !blocked() &&
    (c.mode!=="tui" || !c.ui.getEditorText().trim());
  const status=()=>`Pi Skydive dev ${loaded || "unavailable"} · ${state} · fast=${features.fast} list=${features.list} workflow=${features.workflow} stream=${features.stream}${pace?` pace=${pace()?"on":"off"}`:""}${history?` history=${history()}`:""} · ${profile.root}`;
  const notify=(text:string,warn=false)=>{if(alive && ctx?.hasUI)ctx.ui.notify(text,warn?"warning":"info");};
  function halt(){
    alive=false;revision++;clearTimeout(timer);checking?.abort();checking=undefined;unwatch?.();unwatch=undefined;
    approved="";sent=dirty=false;ctx=undefined;
  }
  function failed(){
    if(!alive)return;
    paused=true;state="watch failed";clearTimeout(timer);checking?.abort();unwatch?.();unwatch=undefined;
    notify("Skydive: watcher unavailable. Current version kept. Use /reload after checking the project.",true);
  }
  function schedule(ms=1500){
    clearTimeout(timer);
    if(!alive || paused || !dirty || sent)return;
    timer=setTimeout(()=>{void attempt().catch(failed);},ms);timer.unref();
  }
  function change(){
    revision++;dirty=true;approved="";sent=false;
    if(!paused)state="pending";
    schedule();
  }
  async function attempt(){
    if(!alive || !ctx || paused || !dirty || sent)return;
    if(checking || !idle(ctx)){state="waiting for idle / desktop release";schedule(2500);return;}
    const at=revision,c=ctx,controller=checking=new AbortController();
    const valid=()=>alive && !paused && at===revision && ctx===c && !controller.signal.aborted;
    try{
      const next=await io.stamp();if(!valid())return;
      if(next===loaded){dirty=false;state="watching";return;}
      if(approved!==next){
        state="checking";
        const ok=await io.check(controller.signal);if(!valid())return;
        if(!ok){dirty=false;state="typecheck failed";notify("Skydive: typecheck failed. Keeping the loaded version; fix the files or use /skydive check.",true);return;}
        if(next!==await io.stamp()){change();return;}
        if(!valid())return;approved=next;
      }
      if(!idle(c)){state="validated, waiting for idle / desktop release";schedule(2500);return;}
      const matches=pi.getCommands().filter(cmd=>cmd.name==="skydive");
      if(matches.length!==1 || matches[0].source!=="extension" || path.relative(entry,matches[0].sourceInfo.path)!==""){
        dirty=false;state="command collision";notify("Skydive: command origin not confirmed. Use /reload manually.",true);return;
      }
      sent=true;state="reloading";
      pi.sendUserMessage("/skydive apply",{expandPromptTemplates:true});
    }finally{if(checking===controller)checking=undefined;}
  }
  pi.registerCommand("skydive",{description:"Local Pi Skydive version and idle reload: status | check | pause | resume",
    handler:async(args,c)=>{
      const verb=args.trim();
      if(verb==="apply"){
        if(!sent || !approved || !dirty || !alive || paused)return;
        const prior=revision,stamp=approved;
        if(!idle(c)){sent=false;schedule(2500);return;}
        const latest=await io.stamp().catch(()=>undefined);
        if(!alive || paused || prior!==revision || approved!==stamp)return;
        if(latest!==stamp){change();return;}
        if(!idle(c)){sent=false;schedule(2500);return;}
        // Pi can reject a reload if compaction starts between the checks.
        // A successful reload invalidates this context. Never touch it again.
        try{await c.reload();}catch{
          if(alive){sent=false;dirty=false;state="reload declined";
            notify("Skydive: Pi declined the reload. When idle, use /skydive check.",true);}
        }
        return;
      }
      if(verb==="pause"){revision++;paused=true;sent=false;approved="";checking?.abort();clearTimeout(timer);state="paused";}
      else if(verb==="resume" || verb==="check"){
        if(!unwatch){notify("Skydive: watcher not running. Check the local profile and /reload.",true);return;}
        if(verb==="resume")paused=false;
        if(!paused){change();schedule(20);}
      }else if(verb && verb!=="status"){notify("/skydive status | check | pause | resume");return;}
      notify(status());
    }});
  pi.on("session_start",async(event,c)=>{
    halt();ctx=c;alive=true;paused=!profile.watch;
    try{
      loaded=await io.stamp();state="manual";
      if(profile.watch && (c.mode==="tui" || c.mode==="rpc")){
        unwatch=io.subscribe(change,failed);state="watching";
        if(loaded!==await io.stamp())change();
      }
      if(event.reason==="reload")notify(`Pi Skydive dev loaded: ${loaded}`);
    }catch{failed();}
  });
  pi.on("agent_settled",()=>{if(dirty && !checking)schedule(500);});
  pi.on("session_shutdown",halt);
}
