import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HumanStop } from "./human-stop.ts";
import type { ComputerMode } from "./session.ts";

export type QuickAction = "down"|"up"|"next"|"previous"|"zoom-in"|"zoom-out"|"reset"|"calculator";
export type QuickIntent = QuickAction|"more";
export interface QuickPoint { x:number; y:number }
export interface QuickBinding {
  ref:string;
  kind:"page"|"window"|"launcher";
  proof:string;
  point?:QuickPoint;
}
export interface QuickResult {
  status:"verified"|"refused"|"unknown";
  next?:QuickBinding;
  amount?:number;
  unit?:"px"|"css-px"|"percent"|"tab";
}
export interface QuickPort {
  clearQuick?():void;
  bindQuick(cwd:string,source:string|undefined,point:QuickPoint|undefined,signal:AbortSignal):Promise<QuickBinding>;
  runQuick(cwd:string,binding:QuickBinding,action:QuickAction,short:boolean,signal:AbortSignal):Promise<QuickResult>;
}
export interface QuickPageRequest { action:Exclude<QuickAction,"calculator">|"bind"; proof?:string; point?:QuickPoint; short?:boolean }
export interface QuickPageResult extends Omit<QuickResult,"next"> { proof?:string; caption?:string; tabs?:number }

// No substring extraction, generic key combinations, speech guessing or model-generated arguments.
const phrases:Record<QuickIntent,string[]> = {
  down:["往下滚动","向下滚动","向下滚","往下滚","往下一点","再往下一点","scroll down"],
  up:["往上滚动","向上滚动","向上滚","往上滚","往上一点","再往上一点","scroll up"],
  more:["再滚一点","再滚动一点","a little more","scroll a little more"],
  next:["下一个标签页","切换到下一个标签页","切到下一个标签页","next tab"],
  previous:["上一个标签页","切换到上一个标签页","切到上一个标签页","previous tab"],
  "zoom-in":["放大页面","放大网页","zoom in"],
  "zoom-out":["缩小页面","缩小网页","zoom out"],
  reset:["还原页面缩放","重置页面缩放","reset zoom"],
  calculator:["打开计算器","open calculator"],
};
const dictionary=new Map<string,QuickIntent>();
for(const [kind,values] of Object.entries(phrases))for(const phrase of values)dictionary.set(phrase,kind as QuickIntent);
export function quickIntent(text:string):QuickIntent|undefined {
  if(text.length>48 || !/^[a-zA-Z \u4e00-\u9fff]+[。.]?$/u.test(text))return;
  return dictionary.get(text.trim().replace(/[。.]$/u,"").toLowerCase());
}

const MORE_MS=15_000, LEASE_MS=120_000;
const info="/computer-quick on [computer:window-address [x y]] · /computer-quick off · /computer-quick status";
const cancelled="Quick: stopped. No replay. Check the target before enabling again.";
type Holder={target:QuickBinding;cwd:string;mode:ComputerMode;source:"interactive"|"rpc";until:number;
  prior?:{direction:"up"|"down";until:number}};
export interface QuickTiming {action:QuickAction;status:QuickResult["status"];ms:number;requests:number}

/** Opt-in user input lane, never a model tool. Once accepted, even a failed
 * dispatch resolves as handled; it cannot fall through to a second executor. */
export function registerQuickCommands(pi:ExtensionAPI,resources:QuickPort,mode:()=>ComputerMode,human:HumanStop,
  record:(sample:QuickTiming)=>void,now:()=>number=()=>performance.now()) {
  let holder:Holder|undefined,busy:AbortController|undefined,requests=0;
  const notify=(ctx:ExtensionContext,text:string,warn=false)=>{
    // A UI transport failure after dispatch is not permission to replay the prompt.
    try {ctx.ui.notify(text,warn?"warning":"info");}catch{ /* no second input */ }
  };
  const clear=()=>{holder=undefined;busy?.abort();resources.clearQuick?.();};
  const detach=human.onStop(clear);
  const idle=(c:ExtensionContext)=>c.hasUI && (c.mode==="tui" || c.mode==="rpc") && c.isIdle() && !c.hasPendingMessages() && !c.signal?.aborted;
  pi.on("session_start",clear);
  pi.on("session_tree",clear);
  pi.on("session_shutdown",()=>{clear();detach();});
  pi.on("agent_start",clear);
  pi.on("before_provider_request",()=>{requests++;});
  pi.registerCommand("computer-quick",{
    description:"Opt in to exact, local navigation commands. on [computer:address [x y]], off, status. Session-opened windows only; no account actions.",
    handler:async(args,ctx)=>{
      const command=args.trim();
      if(command==="off"){clear();notify(ctx,"Quick: off.");return;}
      if(!command || command==="status"){
        if(holder && now()>=holder.until)clear();
        notify(ctx,holder?`Quick: on (${holder.target.kind}). ${info}`:`Quick: off or expired. ${info}`);return;
      }
      const match=/^on(?: (computer:[a-zA-Z0-9_/-]{1,180})(?: (\d{1,4}) (\d{1,4}))?)?$/.exec(command);
      if(!match || !idle(ctx) || human.stopped || busy){clear();notify(ctx,`Quick: not enabled. Wait until idle and check /computer-mode. ${info}`,true);return;}
      clear();const job=busy=new AbortController(),startMode=mode();
      const signal=AbortSignal.any([job.signal,AbortSignal.timeout(8000),...(ctx.signal?[ctx.signal]:[])]);
      try {
        const point=match[2]!==undefined?{x:Number(match[2]),y:Number(match[3])}:undefined;
        const target=await resources.bindQuick(ctx.cwd,match[1],point,signal);
        if(signal.aborted || human.stopped || mode()!==startMode || !idle(ctx))throw Error("Interrupted");
        holder={target,cwd:ctx.cwd,mode:startMode,source:ctx.mode==="rpc"?"rpc":"interactive",until:now()+LEASE_MS};
        const scope=target.kind==="launcher"?"no eligible window; only Open Calculator":
          `${target.kind} ${target.ref}${point?` at ${point.x},${point.y}`:" at centre"}`;
        notify(ctx,`Quick: on (${scope}). Exact navigation commands only; idle expiry 120 s. /computer-quick off`);
      }catch(error){
        holder=undefined;
        const allowed=["Desktop busy or unguarded.","Desktop changed.","No unique owned window","No bound view","No current window","Interrupted","Quick commands unavailable.","Point outside image","No local takeover guard.","Activity in progress."];
        const why=error instanceof Error && allowed.includes(error.message)?error.message:"Check the window address and permissions.";
        notify(ctx,`Quick: off. ${why} Use a claimed session-opened window or a disposable HTTP(S) page. Nothing sent.`,true);
      }
      finally{busy=undefined;}
    },
  });
  pi.on("input",async(event,ctx)=>{
    const live=holder;
    if(!live)return {action:"continue"};
    if(event.source!==live.source || event.images?.length || event.streamingBehavior!==undefined){clear();return {action:"continue"};}
    const intent=quickIntent(event.text);
    if(!intent){clear();return {action:"continue"};}
    if(busy){notify(ctx,"Quick: busy. No action queued.",true);return {action:"handled"};}
    const started=now(),sentBefore=requests,prior=live.prior;
    live.prior=undefined;
    if(started>=live.until || ctx.cwd!==live.cwd || human.stopped || mode()!==live.mode || !idle(ctx)){
      clear();notify(ctx,cancelled,true);return {action:"handled"};
    }
    const action=intent==="more"?(prior && started<prior.until?prior.direction:undefined):intent;
    if(!action){notify(ctx,"Quick: no verified scroll on this target in the last 15 s. Nothing sent.",true);return {action:"handled"};}
    const job=busy=new AbortController();
    const signal=AbortSignal.any([job.signal,AbortSignal.timeout(action==="calculator"?15_000:6000),...(ctx.signal?[ctx.signal]:[])]);
    let status:QuickResult["status"]="unknown",suffix="";
    try {
      const r=await resources.runQuick(ctx.cwd,live.target,action,intent==="more" || event.text.includes("一点"),signal);
      if(signal.aborted || holder!==live || mode()!==live.mode || human.stopped || !idle(ctx))throw Error("Interrupted");
      status=r.status;
      if(status==="verified" && r.next && action!=="calculator" && r.next.ref===live.target.ref && r.next.kind===live.target.kind){
        live.target=r.next;live.until=now()+LEASE_MS;
        if(action==="up"||action==="down")live.prior={direction:action,until:now()+MORE_MS};
      } else clear();
      if(status==="verified" && r.unit && Number.isFinite(r.amount))suffix=` ${r.amount} ${r.unit}`;
    }catch{clear();}
    finally{busy=undefined;}
    const ms=Math.round(now()-started),count=requests-sentBefore;
    try { record({action,status,ms,requests:count}); }catch{ /* optional timing only */ }
    notify(ctx,`Quick ${action}: ${status}${suffix} in ${ms} ms. Provider events: ${count}.`+
      (status!=="verified"?` ${cancelled}`:!holder?" Quick: off.":""),status!=="verified");
    return {action:"handled"};
  });
  return Object.assign(clear,{active:()=>!!busy || (!!holder && now()<holder.until)});
}
