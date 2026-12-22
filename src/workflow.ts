import {createHash,randomUUID} from "node:crypto";
import {Type, type Static} from "typebox";
import {Value} from "typebox/value";
import {StringEnum} from "./string-enum.ts";
import {flowParameters,type FlowReceipt,type FlowRequest} from "./window-flow.ts";

const value=Type.String({minLength:1,maxLength:80,description:"A new non-sensitive search term. Not kept in the workflow."});
const pipeline=Type.Optional(Type.Boolean({description:"Lookahead is enabled by default for eligible workflows. Set false for serial verification. No early input. Per run only; not stored with the template."}));
const ref={id:Type.String({pattern:"^[a-f0-9-]{36}$"}),window:Type.String({minLength:1,maxLength:256})};
export const workflowParameters=Type.Object({...flowParameters.properties,workflow:Type.Optional(Type.Union([
  Type.Object({action:StringEnum(["once","learn"] as const),pipeline},{additionalProperties:false}),
  Type.Object({action:Type.Literal("reuse"),...ref,value:Type.Optional(value),pipeline},{additionalProperties:false}),
  Type.Object({action:Type.Literal("forget"),...ref},{additionalProperties:false}),
  Type.Object({action:Type.Literal("match"),window:ref.window},{additionalProperties:false}),
],{description:"Optional session-only guarded flow. run + learn/once needs observation and steps. run + reuse takes only id, window and a new value if parameterized; no saved input authority."}))},{additionalProperties:false});
const verbs=["Search","Find","Filter","Preview","View","Details","Next","搜索","查找","筛选","预览","查看","详情","下一步"];
const fields=["Search","Query","Find","Filter","搜索","查询","查找","筛选"];
const initial=["Idle","Waiting","Ready","Empty","待机","等待","就绪","空闲"];
const outcomes=["Ready","Results","Found","Filtered","Selected","Preview","Opened","Details","Done","Complete","就绪","结果","已找到","已筛选","已选择","预览","已打开","详情","完成"];
export type Blueprint={field?:string;buttons:string[];status:string;initial:string;results:string[]};
export type WorkflowSurface=Pick<Blueprint,"buttons"|"field"|"status"|"initial">;
export interface WorkflowGuard extends WorkflowSurface {
  proof:string;index:number;before:string;query?:string;
}
export interface WorkflowNote {state:"learned"|"reused"|"once"|"exhausted";id?:string;uses:number;buttons:string[];parameterized:boolean}
export type WorkflowInput={action:"learn"|"once";observation:string;template:Blueprint;query?:string;pipeline:boolean}|
  {action:"reuse";window:string;id:string;value?:string;pipeline:boolean}|{action:"forget";window:string;id:string}|{action:"match";window:string};
export type WorkflowMatch={state:"matched";id:string;uses:number;buttons:string[];parameterized:boolean;field?:string;states:string[]};
const fail=():never=>{throw Error("Unsupported workflow. Use a named search or preview chain, exact state changes and a fresh scope.");};
function term(input:unknown){
  if(typeof input!=="string" || input.length>80 || input.trim()!==input || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(input))return fail();
  return input;
}
function exact(target:unknown,role:string){
  if(!target || typeof target!=="object" || Object.keys(target).length!==2 || !("role" in target) || target.role!==role ||
     !("name" in target) || typeof target.name!=="string")return fail();
  return target.name;
}
type Condition=NonNullable<NonNullable<FlowRequest["steps"]>[number]["when"]>;
function state(c:Condition|undefined){
  if(!c || !c.target || Object.keys(c).length!==2 || Object.keys(c.target).length!==1 || typeof c.value!=="string" ||
     !c.target.test_id || !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(c.target.test_id) || /passw|secret|token|auth|payment|login|credential/i.test(c.target.test_id))return fail();
  return {status:c.target.test_id,text:c.value};
}
/** Validate everything before reading or touching a target. The only free-form
 * value is removed from the blueprint; no string interpolation or evaluation. */
export function workflowRequest(raw:unknown):WorkflowInput {
  if(!Value.Check(workflowParameters,raw))return fail();
  const p=structuredClone(raw as Static<typeof workflowParameters>),w=p.workflow;
  if(p.action!=="run" || !w || Object.keys(p).some(k=>!["action","workflow","steps","observation"].includes(k)))return fail();
  if(w.action==="forget" || w.action==="reuse" || w.action==="match"){
    if(p.steps!==undefined || p.observation!==undefined)return fail();
    if("value" in w)term(w.value);
    return w.action==="reuse"?{...w,pipeline:w.pipeline!==false}:w;
  }
  if(!p.steps || p.steps.length<2 || p.steps.length>4 || !p.observation)return fail();
  const steps=p.steps.slice();
  let field:string|undefined,query:string|undefined;
  if(steps[0].action==="fill"){
    const fill=steps.shift()!;field=exact(fill.target,"textbox");query=term(fill.text);
    if(!fields.includes(field) || fill.when || fill.expect)return fail();
  }
  if(!steps.length || steps.length>3)return fail();
  const start=state(steps[0].when),buttons:string[]=[],results:string[]=[];
  if(!initial.includes(start.text))return fail();
  let previous=start.text;
  for(const step of steps){
    const label=exact(step.target,"button"),after=state(step.expect);
    if(step.action!=="click" || step.text!==undefined || !verbs.includes(label) || buttons.includes(label) || after.status!==start.status)return fail();
    if(step.when){const before=state(step.when);if(before.status!==start.status || before.text!==previous)return fail();}
    if(query && !buttons.length && !["Search","Find","Filter","搜索","查找","筛选"].includes(label))return fail();
    const suffix=query?" "+query:"";
    if(!after.text.endsWith(suffix))return fail();
    const result=after.text.slice(0,after.text.length-suffix.length);
    if(!outcomes.includes(result) || after.text===start.text || results.includes(result))return fail();
    previous=after.text;buttons.push(label);results.push(result);
  }
  return {action:w.action,observation:p.observation,query,pipeline:w.pipeline!==false,template:{field,buttons,status:start.status,initial:start.text,results}};
}
export function instantiate(t:Blueprint,query?:string){
  if(!!t.field!==(query!==undefined))return fail();
  const q=query===undefined?undefined:term(query),status={test_id:t.status};
  const steps:NonNullable<FlowRequest["steps"]>=[];
  if(t.field)steps.push({action:"fill",target:{role:"textbox",name:t.field},text:q,when:{target:status,value:t.initial}});
  let before=t.initial;
  for(const [i,name] of t.buttons.entries()){
    const next=t.results[i]+(q?" "+q:"");
    steps.push({action:"click",target:{role:"button",name},when:{target:status,value:before},expect:{target:status,value:next}});before=next;
  }
  return steps;
}
export function surface(t:Blueprint):WorkflowSurface {
  return {field:t.field,buttons:t.buttons.slice(),status:t.status,initial:t.initial};
}
export function verifiedRun(r:FlowReceipt,n:number,backend:"browser"|"native"){
  return r.backend===backend && r.outcome==="verified" && r.verified_steps===n && r.total===n && r.action_attempts.length===n &&
    r.action_attempts.every((a,i)=>a.step===i && a.attempt===0 && a.outcome==="delivered" && a.requested_route===a.observed_route &&
      a.observed_route===(backend==="browser"?"browser_locator":"native_uia"));
}
export const fingerprint=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
interface Entry {ref:string;scope:string;proof:string;template:Blueprint;uses:number;until:number}
/** One rotating id per window. A failed attempt cannot put an old id back. */
export class WorkflowMemory {
  private readonly rows=new Map<string,Entry>();
  constructor(private readonly now=()=>performance.now()){}
  clear(ref?:string){for(const [k,v] of this.rows)if(!ref || v.ref===ref)this.rows.delete(k);}
  private prune(){for(const [k,v] of this.rows)if(this.now()>=v.until)this.rows.delete(k);}
  find(ref:string,scope:string){
    this.prune();
    for(const [id,entry] of this.rows)if(entry.ref===ref && entry.scope===scope)return {id,entry:structuredClone(entry)};
    throw Error("No workflow for this live window and scope.");
  }
  take(id:string,ref:string,scope:string){
    this.prune();const row=this.rows.get(id);
    if(!row || row.ref!==ref || row.scope!==scope)throw Error("Missing, expired or mismatched workflow. Do not replay.");
    this.rows.delete(id);return row;
  }
  complete(action:"once"|"learn"|"reuse",entry:Omit<Entry,"until"|"uses">,prior?:Entry):WorkflowNote {
    this.prune();const uses=(prior?.uses??0)+1;
    const note={uses,buttons:entry.template.buttons.slice(),parameterized:!!entry.template.field};
    if(action==="once")return {...note,state:"once"};
    const until=prior?.until??this.now()+600000;
    this.clear(entry.ref);
    if(uses>=12 || this.now()>=until)return {...note,state:"exhausted"};
    if(this.rows.size>=8)this.rows.delete(this.rows.keys().next().value!);
    const id=randomUUID();this.rows.set(id,{...structuredClone(entry),uses,until});
    return {...note,state:action==="learn"?"learned":"reused",id};
  }
}
