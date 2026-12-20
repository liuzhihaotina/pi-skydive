import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./string-enum.ts";
import type { ActionAttempt } from "./action-attempt.ts";
import type { ComputerResult, WindowTarget } from "./session.ts";
import { localRunner, powershellOf } from "./runner.ts";
import { accessibleName } from "./native-locator.ts";
import { shellDesktop } from "./shell-desktop.ts";
import { screenRect } from "./highlight-geometry.ts";
import { searchRegion, type VisionReport } from "./visual-shape.ts";
import { draftRequest, type DraftReceipt } from "./verified-draft.ts";
import { flowRequest, type FlowReceipt } from "./window-flow.ts";

const pos = Type.Integer({ minimum: 0, maximum: 2047 });
const side = Type.Integer({ minimum: 8, maximum: 256 });
const box = { x: pos, y: pos, width: side, height: side };
const visual = Type.Object({
  within: searchRegion,
  anchor: Type.Object(box, { additionalProperties:false }),
  expect: Type.Object({ ...box, match: Type.String({ pattern:"^#[0-9a-fA-F]{6}$" }) }, { additionalProperties:false }),
  active: Type.Optional(Type.Literal(true, {description:"Explicitly authorized foreground Windows test window only. Never an activation or retry."})),
}, {additionalProperties:false, description:"Optional pre-authorized painted alternative for the SAME label. Only on an unambiguous empty control surface. No fallback after any input."});
const labels = ["Help","Filter","Search","Find","Cancel","帮助","筛选","搜索","查找","取消"] as const;
export const routeParameters = Type.Object({
  window: Type.String({minLength:1,maxLength:256,description:"Claimed local window. Existing personal windows permit only the aggregate inspect action."}),
  action: StringEnum(["inspect","locate","click","draft"] as const),
  label: Type.Optional(Type.String({minLength:1,maxLength:48,description:"Exact visible low-risk button label or accessible textbox name. Not a locator or prompt."})),
  expect: Type.Optional(Type.Object({test_id:Type.String({minLength:1,maxLength:96}),value:Type.String({minLength:1,maxLength:256})},
    {additionalProperties:false,description:"Required for click. New exact result in a distinct AutomationId or data-testid."})),
  text: Type.Optional(Type.String({minLength:1,maxLength:2000,description:"draft only: fill an empty named field without submitting."})),
  visual: Type.Optional(visual),
  timeout_ms: Type.Optional(Type.Integer({minimum:500,maximum:15000,description:"Total budget including initial discovery, default 8000 ms."})),
}, { additionalProperties:false });
export type RouteRequest = Static<typeof routeParameters>;
export type Offer = {kind:"control"; ref:string} | {kind:"painted"} | {kind:"blocked";reason:string};
export type PageOfferRequest = {revision:string;label:string;role:"textbox"|"button";expect?:RouteRequest["expect"]};
export type Census = {buttons:number;invoke:number;editors:number;value:number;documents:number;navigation:number;walk_ms:number;matches?:number};
export interface RouteReceipt {
  outcome:"observed"|"located"|"verified"|"refused"|"mismatch"|"stopped"|"unknown"|"timed_out"|"cancelled";
  route:"none"|"dom"|"uia"|"vision";
  effect:"applied"|"not-applied"|"unknown";
  elapsed_ms:number; stages:{stage:string;ms:number}[];
  action_attempts:ActionAttempt[]; samples:number; detail?:string; reason?:string; capabilities?:Census;
}
export function routeRequest(raw:unknown):RouteRequest {
  if (!Value.Check(routeParameters,raw)) throw Error("Invalid route request.");
  const r=structuredClone(raw as RouteRequest);
  if (r.label !== undefined && (!r.label.trim() || r.label!==r.label.trim() || /[\p{Cc}\p{Cf}]/u.test(r.label))) throw Error("Invalid label.");
  if (r.action==="inspect") {
    if (r.visual||r.expect||r.text!==undefined || (r.label && ![...labels,"开始","文件","新建任务","编辑","File","Edit"].includes(r.label)))
      throw Error("Inspect accepts only a fixed, non-sensitive control name.");
    return r;
  }
  if (!r.label) throw Error("Need a label.");
  if (r.action==="draft") {
    if (r.visual||r.expect||!r.text) throw Error("A draft cannot submit or use pixels.");
    draftRequest({action:"auto",observation:"validation",target:"1:a",text:r.text});
    return r;
  }
  if (r.text!==undefined || (r.action==="click")!==!!r.expect) throw Error("Click requires a separate expected result.");
  if (r.action==="click" && !labels.some(name=>name===r.label)) throw Error("Unsupported button for automatic input.");
  if (r.expect && (!/^[A-Za-z0-9_.:-]+$/.test(r.expect.test_id) || r.expect.value.trim()!==r.expect.value || !r.expect.value.trim())) throw Error("Invalid expected result.");
  if (r.visual) {
    const {within:w,anchor:a,expect:b}=r.visual;
    const overlap=(u:typeof w,v:typeof w)=>u.x<v.x+v.width&&u.y<v.y+v.height&&v.x<u.x+u.width&&v.y<u.y+u.height;
    if(w.width*w.height>1_048_576 || overlap(w,a) || overlap(w,b) || overlap(a,b) || [w,a,b].some(t=>t.x+t.width>2048||t.y+t.height>2048))
      throw Error("The visual search, anchor and result must be bounded and separate.");
  }
  return r;
}

/** A private UIA census is intentionally independent of get_window_state. It never
 * obtains names or values from the app and it never issues a token or input ref. */
function openProbe(){
  const runner=localRunner();
  const child=runner.spawn(powershellOf(runner),["-NoLogo","-NoProfile","-NonInteractive","-File",
    fileURLToPath(new URL("../scripts/control-profile.ps1",import.meta.url))]);
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  child.stderr.resume();
  let closed=false;
  const close=()=>{
    if(closed)return;closed=true;child.stdin.end();
    if(child.exitCode===null&&child.signalCode===null)child.kill();
  };
  child.once("exit",close);child.once("error",close);child.stdin.once("error",close);
  return {lines,child,close,get closed(){return closed;}};
}

/** One bounded helper per session, serialized by the session queue. Reuse the process, never the evidence. */
export class ControlProbe {
  private peer?:ReturnType<typeof openProbe>;
  private idle?:NodeJS.Timeout;
  close(){clearTimeout(this.idle);this.peer?.close();this.peer=undefined;}
  private async ask(query:object,signal:AbortSignal){
    if(process.platform!=="win32"||signal.aborted)throw Error("Local Windows only");
    clearTimeout(this.idle);
    if(!this.peer||this.peer.closed)this.peer=openProbe();
    const peer=this.peer,stop=AbortSignal.any([signal,AbortSignal.timeout(15000)]);
    stop.addEventListener("abort",peer.close,{once:true});
    try{
      stop.throwIfAborted();peer.child.stdin.write(JSON.stringify(query)+"\n");
      const line=await peer.lines.next();
      if(line.done||line.value.length>1024||peer.closed||stop.aborted)throw Error("No metadata sample");
      const data=JSON.parse(line.value) as Record<string,unknown>;
      if(!data||data.error)throw Error("Unavailable metadata");
      this.idle=setTimeout(()=>this.close(),15000);this.idle.unref();return data;
    }catch{this.close();throw Error("Control probe unavailable");}
    finally{stop.removeEventListener("abort",peer.close);}
  }
  async census(target:WindowTarget,label:string|undefined,signal:AbortSignal):Promise<Census>{
    const data=await this.ask({...target,label},signal);
    const keys=["buttons","invoke","editors","value","documents","navigation","walk_ms",...(label?["matches"]:[])];
    if(Object.keys(data).length!==keys.length||keys.some(k=>!Number.isSafeInteger(data[k])||Number(data[k])<0||Number(data[k])>15000))throw Error("No bounded UI report");
    return data as Census;
  }
  async leaf(target:WindowTarget,signal:AbortSignal):Promise<boolean>{
    const data=await this.ask({...target,leaf:true},signal);
    if(typeof data.leaf!=="boolean")throw Error("No surface proof");
    return data.leaf;
  }
}

/** A missing, incomplete, disabled or ambiguous control is not permission to use pixels. */
export function nativeOffer(view:ComputerResult, label:string, draft:boolean):Offer {
  const {status,ui,state,target,observation_id:id,popup_hint}=view.details;
  const no=(reason:string):Offer=>({kind:"blocked",reason});
  if(status!=="observed" || !target || !state || state.pid!==target.pid || state.window_id!==target.window_id || popup_hint ||
     !ui || ui.observation_id!==id || !id || !ui.snapshot_id || ui.complete!==true || ui.truncated || ui.projection_truncated ||
     (ui.native_total!==null&&ui.native_total!==ui.elements.length) || !Array.isArray(state.elements) || state.elements.length!==ui.elements.length ||
     new Set(ui.elements.map(e=>e.element_token)).size!==ui.elements.length) return no("incomplete");
  const desk=shellDesktop(state.virtual_desktop),roots=ui.elements.filter(e=>e.role==="Window");
  if(desk.status!=="sampled"||desk.on_current_desktop!==true||!desk.desktop_id||!screenRect(state.window_bounds)||
    roots.length!==1||roots[0].enabled!==true||roots[0].offscreen!==false||ui.elements.some(e=>e.password||e.in_web_content||e.role==="Dialog"))return no("blocked-context");
  const candidates=ui.elements.filter(e=>e.role===(draft?"Edit":"Button")&&accessibleName(e).trim().replace(/\s+/g," ")===label);
  if(candidates.length>1)return no("ambiguous");
  if(!candidates.length)return no("no-safe-control");
  const e=candidates[0];
  if(e.enabled!==true||e.offscreen!==false||e.text_truncated||!e.bounds.native_screen||!e.element_token||
    (draft?e.read_only!==false||e.password!==false||!e.automation_id||!e.actions.includes("set_value"):!e.actions.includes("invoke")))return no("unavailable");
  return {kind:"control",ref:e.hint};
}

export interface RouteIO {
  browser:boolean;
  allowed():boolean;
  inspect():Promise<Census>;
  bare():Promise<boolean>;
  read(kind:"dom"|"ui"|"image"|"page-image"):Promise<ComputerResult|undefined>;
  page(id:string,label:string,draft:boolean):Promise<Offer>;
  vision(observation:string):Promise<VisionReport>;
  flow(plan:object, ref?:string):Promise<FlowReceipt>;
  draft(plan:object):Promise<DraftReceipt>;
}

/** A single local decision and, at most, a single bounded action. Never try a second
 * actuator after a rejection, an uncertain outcome, a changed document or a timeout. */
export async function runRoute(p:RouteRequest,io:RouteIO,signal:AbortSignal):Promise<RouteReceipt>{
  const start=performance.now(),limit=p.timeout_ms??8000;
  const r:RouteReceipt={outcome:"refused",route:"none",effect:"not-applied",elapsed_ms:0,stages:[],samples:0,action_attempts:[]};
  const guard=()=>{if(signal.aborted||!io.allowed()||performance.now()-start>=limit)throw Error("Interrupted");};
  const stage=async<T>(name:string,fn:()=>Promise<T>)=>{
    guard();const t=performance.now();
    // Preserve the backend's attempt records on a cancellation racing a real dispatch.
    try {const result=await fn();if(!committing)guard();return result;}
    finally {r.stages.push({stage:name,ms:Math.round(performance.now()-t)});}
  };
  function stop(reason:string){r.reason=reason;return r;}
  let committing=false;
  try {
    guard();
    if(p.action==="inspect") {
      if(io.browser)return stop("inspect-is-native-only");
      const stats=await stage("metadata",io.inspect);
      r.capabilities=stats;r.route=stats.matches===0?"none":stats.invoke||stats.value||stats.navigation||stats.matches?"uia":"none";
      r.outcome="observed";r.detail="metadata-only";return r;
    }
    const draft=p.action==="draft",label=p.label!,lane=io.browser?"dom":"ui";
    if(io.browser&&p.visual?.active)return stop("no-foreground-on-page");
    // A raw, positively identified leaf is selected up front. A failing UI tree walk
    // can never be reinterpreted as a reason to send pixel input.
    const leaf=!io.browser && !!p.visual && await stage("surface",io.bare);
    const view=leaf?undefined:await stage(lane,()=>io.read(lane));
    const id=view?.details.observation_id;
    if(!leaf&&(!view||!id||view.details.status!=="observed"||view.details.popup_hint))return stop("no-fresh-observation");
    const dom=view?.details.dom;
    if(io.browser&&(!dom?.flowRevision||dom.dialog||dom.truncated))return stop("no-disposable-page");
    const offer:Offer=leaf?{kind:"painted"}:io.browser?await stage("resolve",()=>io.page(id!,label,draft)):nativeOffer(view!,label,draft);
    if(offer.kind==="blocked")return stop(offer.reason);
    let observation="computer:observation/"+id, plan:object|undefined,guardRef:string|undefined;
    if(offer.kind==="control") {
      r.route=io.browser?"dom":"uia";
      if(p.action==="locate"){r.outcome="located";return r;}
      if(draft){
        const command={action:"auto",observation,target:offer.ref,text:p.text};
        draftRequest(command);
        const done=await stage("draft",async()=>{committing=true;return io.draft(command);});
        r.action_attempts=done.action_attempts;r.samples=done.samples;r.outcome=done.outcome;r.effect=done.effect;r.detail=done.route;
        guard();
        if(done.outcome!=="verified")r.reason="draft-not-verified";
        return r;
      }
      const expected=p.expect!;
      plan={observation,steps:[{action:"click",target:{role:"button",name:label},expect:{target:{test_id:expected.test_id},value:expected.value}}]};
      if(io.browser)guardRef=offer.ref;
    }else{
      if(!p.visual||draft)return stop("painted-surface-needs-explicit-scope");
      const image=await stage("image",()=>io.read(io.browser?"page-image":"image"));
      if(!image||image.details.status!=="observed"||image.details.popup_hint)return stop("no-eligible-image");
      if(io.browser){
        if(!image.details.page_frame?.id||image.details.state?.visual_flow!==true)return stop("unbound-frame");
        observation="frame:"+image.details.page_frame.id;
      }else{
        if(!leaf||!image.details.observation_id||image.details.granularity!=="image")return stop("window-changed");
        observation="computer:observation/"+image.details.observation_id;
      }
      const result=await stage("ocr",()=>io.vision(observation));
      if(result.semantic?.verdict!=="unique")return stop("vision-"+(result.semantic?.verdict??"unavailable"));
      r.route="vision";r.detail="semantic";
      if(p.action==="locate"){r.outcome="located";return r;}
      if(!result.semantic.when)return stop("no-visual-admission");
      if(io.browser && (await stage("recheck",()=>io.page(id!,label,false))).kind!=="painted")return stop("page-changed");
      plan={observation,visual:{anchor:p.visual.anchor,...(p.visual.active?{active:true}:{}),steps:[{action:"click",when:result.semantic.when,expect:p.visual.expect}]}};
    }
    // Give the inner scheduler a short allowance to return its terminal receipt before
    // the outer deadline, preserving evidence of a delivered input whose effect timed out.
    const timeout_ms=Math.min(5000,Math.floor(limit-(performance.now()-start))-100);
    if(timeout_ms<100)return stop("insufficient-budget");
    const command={...plan,action:"run",timeout_ms,stable:2};flowRequest(command);
    const done=await stage("execute",async()=>{committing=true;return io.flow(command,guardRef);});
    r.action_attempts=done.action_attempts;r.samples=done.samples;
    guard();
    const backend=r.route==="vision"?(io.browser?"page-visual":"visual"):io.browser?"browser":"native";
    const ok=done.outcome==="verified" && done.backend===backend && done.verified_steps===1 && done.action_attempts.length===1 && done.action_attempts[0].outcome==="delivered";
    r.outcome=ok?"verified":done.outcome==="running"||done.outcome==="verified"?"unknown":done.outcome;
    r.effect=ok?"applied":r.outcome==="unknown"||done.action_attempts.some(a=>a.outcome!=="refused")?"unknown":"not-applied";
    if(!ok)r.reason="flow-not-verified";
    return r;
  } catch {
    if(committing){r.outcome="unknown";r.effect="unknown";return stop("execution-interrupted-never-replay");}
    if(signal.aborted)r.outcome=signal.reason?.name==="TimeoutError"?"timed_out":"cancelled";
    return stop("preflight-unavailable");
  } finally { r.elapsed_ms=Math.round(performance.now()-start); }
}
