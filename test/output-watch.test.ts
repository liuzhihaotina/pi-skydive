import { appendFile, link, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { OutputWatches, outputRequest, outputUi, type OutputProbe, type OutputStart } from "../src/output-watch.ts";

const plan: OutputStart = {action:"start",observation:"computer:observation/a",file:"report.html",contains:["48/60","80%"],
  ui:{role:"Text",label:"Completed"},timeout_ms:5000};
const target = {pid:81, window_id:57};
const label = {element_index:2,role:"Text",offscreen:false,label:"Completed",parent_index:1};
const complete = "<html><body>48/60 = 80%</body></html>";
const state = { ...target, window_title:"Task",window_bounds:{x:10,y:40,width:800,height:480},snapshot_id:"s1",elements_complete:true,
  virtual_desktop:{desktop_id:"11111111-1111-1111-1111-111111111111",desktop_id_error:null,on_current_desktop:true,on_current_desktop_error:null,sampled_at_unix_ms:123},
  elements:[{role:"Window",element_index:1},label] };
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const f of cleanup.splice(0))await f();});
async function fixture(p:OutputStart=plan){
  const cwd=await mkdtemp(join(tmpdir(),"pi-output-")),file=join(cwd,p.file),watch=new OutputWatches();
  const cfg={allowed:true,visible:false,blocked:false};
  const probe:OutputProbe={allowed:()=>cfg.allowed,close:vi.fn(async()=>{}),sample:vi.fn(async(signal,initial)=>{
    if(!initial&&cfg.blocked)await sleep(5000,undefined,{signal});return cfg.visible;
  })};
  cleanup.push(async()=>{await watch.cancelAll(true);await rm(cwd,{recursive:true,force:true,maxRetries:4});});
  return {cwd,file,watch,probe,cfg,start:()=>watch.start("w",cwd,p,probe)};
}
const until=async(check:()=>Promise<boolean>)=>{for(let n=0;n<80;n++){if(await check())return;await sleep(25);}throw Error("condition not observed");};

test("one workspace-relative file, not a wildcard or system path",()=>{
  expect(outputRequest(plan)).toEqual(plan);
  for(const file of ["../report.html","./report.txt","/report.txt","C:\\x\\report.csv","dir\\..\\report.txt","\\\\remote\\file.txt","a/file:more.txt","*.txt","a.\\test.html","LPT2.csv","AUX.md","data.exe","a/./b.json","c\0d.txt"])
    expect(()=>outputRequest({...plan,file})).toThrow();
  for(const invalid of [{...plan,id:"x"},{...plan,timeout_ms:999999},{...plan,contains:[]},{...plan,contains:[" "]},{...plan,ui:{role:"Edit",label:"Draft"}},
    {...plan,ui:{role:"Text",label:"   "}},{action:"wait",id:"w",file:"other.txt"}])expect(()=>outputRequest(invalid)).toThrow();
});

test("only a visible unique completion indicator counts; never match an echoed prompt's editable subtree",()=>{
  expect(outputUi(state,target,plan.ui,state)).toBe(true);
  expect(outputUi(state,target,{...plan.ui,test_id:"Missing"},state)).toBe(false);
  for(const patch of [{offscreen:true},{label:"Not Completed"},{role:"Button"}])expect(outputUi({...state,elements:[state.elements[0],{...label,...patch}]},target,plan.ui,state)).toBe(false);
  expect(outputUi({...state,elements:[{role:"Edit",element_index:1},label]},target,plan.ui,state)).toBe(false);
  for(const patch of [{window_title:"Other"},{window_id:111},{truncated:true},{elements_complete:false},{elements:[...state.elements,{...label,element_index:3}]},
    {elements:[...state.elements,{role:"Dialog",element_index:3}]},{elements:[...state.elements,{is_password:true,element_index:3}]},
    {virtual_desktop:{...state.virtual_desktop,on_current_desktop:false}},{elements:[{...label,parent_index:2}]}])
    expect(()=>outputUi({...state,...patch},target,plan.ui,state)).toThrow();
});

test("a duration prefix is not a substring match against arbitrary prose",()=>{
  const matches=(name:string)=>outputUi({...state,elements:[state.elements[0],{...label,label:name}]},target,{role:"Text",label:"已完成",prefix:true},state);
  expect(matches("已完成 33s")).toBe(true);expect(matches("已完成 45.2 秒")).toBe(true);
  expect(matches("已完成一半")).toBe(false);expect(matches("未完成 23s")).toBe(false);
});

test("file-ready is provisional; require final marker, stable bytes, and two UI samples",async()=>{
  const f=await fixture();const j=await f.start();expect(j.outcome).toBe("running");expect(j.armed_ms).toBeDefined();
  const status=()=>f.watch.control(j.id,"status");expect(f.watch.pending()).toHaveLength(1);
  await writeFile(f.file,"<html><p>48/60 = 80%</p>");await sleep(360);
  expect((await status()).file_ready).toBe(false);
  await appendFile(f.file,"</html>");await until(async()=>(await status()).file_ready);
  expect(await status()).toMatchObject({outcome:"running",ui_ready:false});
  f.cfg.visible=true;const done=await f.watch.control(j.id,"wait");
  expect(done).toMatchObject({outcome:"verified",ui_ready:true,file_ready:true});
  expect(done.ui_ready_ms!).toBeGreaterThan(done.file_ready_ms!);expect(done.file_ready_ms!).toBeGreaterThan(done.file_seen_ms!);
  expect(JSON.stringify(done)).not.toMatch(/report.html|48\/60|Completed/);expect(f.probe.close).toHaveBeenCalledOnce();expect(f.watch.pending()).toHaveLength(0);
});

test("UI first, then invalid JSON, then a complete matching artifact",async()=>{
  const f=await fixture({...plan,file:"report.json"});const j=await f.start();f.cfg.visible=true;
  await writeFile(f.file,'{"total":"48/60 = 80%"');await until(async()=>(await f.watch.control(j.id,"status")).ui_ready);
  expect((await f.watch.control(j.id,"status")).file_ready).toBe(false);
  await appendFile(f.file,'}');const r=await f.watch.control(j.id,"wait");expect(r.outcome).toBe("verified");expect(r.ui_ready_ms!).toBeLessThan(r.file_ready_ms!);
});

test("deletion and an unrelated replacement revoke file readiness; a later atomic rename can complete",async()=>{
  const f=await fixture();const j=await f.start();const status=()=>f.watch.control(j.id,"status");
  await writeFile(f.file,complete);await until(async()=>(await status()).file_ready);
  await rm(f.file);await until(async()=>!(await status()).file_ready);
  await writeFile(f.file,"<html>wrong</html>");f.cfg.visible=true;
  await until(async()=>(await status()).ui_ready);expect((await status()).outcome).toBe("running");
  await writeFile(f.file+".part",complete);await rename(f.file+".part",f.file);
  expect((await f.watch.control(j.id,"wait")).outcome).toBe("verified");
});

test("an unchanged non-match does not suppress a same-size replacement or final verification",async()=>{
  const f=await fixture();const job=await f.start();const status=()=>f.watch.control(job.id,"status");
  const wrong=complete.replace("80%","70%");expect(wrong.length).toBe(complete.length);
  await writeFile(f.file,wrong);await until(async()=>(await status()).file_samples>=3);
  expect((await status()).file_ready).toBe(false);
  await writeFile(f.file+".part",complete);await rename(f.file+".part",f.file);
  await until(async()=>(await status()).file_ready);f.cfg.visible=true;
  expect(await f.watch.control(job.id,"wait")).toMatchObject({outcome:"verified",bytes:Buffer.byteLength(complete)});
});

test.each(["existing","old UI","folder","race","hardlink","oversized","revoked"])("stop on %s, not a false completion",async why=>{
  const f=await fixture();
  if(why==="existing")await writeFile(f.file,complete);
  if(why==="old UI")f.cfg.visible=true;
  if(why==="folder")await mkdir(f.file);
  if(why==="race")f.probe.sample=async()=>{await writeFile(f.file,complete);return false;};
  const j=await f.start();
  if(why==="hardlink"){await writeFile(f.file+".new",complete);await link(f.file+".new",f.file);}
  if(why==="oversized")await writeFile(f.file,Buffer.alloc(2097153));
  if(why==="revoked")f.cfg.allowed=false;
  f.cfg.visible=true;const done=await f.watch.control(j.id,"wait");
  expect(done.outcome).toBe("stopped");expect(f.probe.close).toHaveBeenCalledOnce();
});

test("cancel a long UI probe while file checking is already complete, then clear job history",async()=>{
  const f=await fixture();f.cfg.blocked=true;const j=await f.start();await writeFile(f.file,complete);
  await until(async()=>(await f.watch.control(j.id,"status")).file_ready);
  expect((await f.watch.control(j.id,"cancel")).outcome).toBe("cancelled");expect(f.probe.close).toHaveBeenCalledOnce();
  await f.watch.cancelAll(true);await expect(f.watch.control(j.id,"wait")).rejects.toThrow();
});

test("deadline is terminal even with one successful channel",async()=>{
  const f=await fixture({...plan,timeout_ms:1000});const j=await f.start();f.cfg.visible=true;
  expect(await f.watch.control(j.id,"wait")).toMatchObject({outcome:"timed_out",ui_ready:true,file_ready:false});
});
