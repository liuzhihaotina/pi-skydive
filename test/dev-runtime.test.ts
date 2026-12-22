import {afterEach,expect,test,vi} from "vitest";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import {devFeatures,devProfile,registerDevRuntime,type DevProfile} from "../src/dev-runtime.ts";

const root=path.resolve('demo'),profile:DevProfile={root,watch:true,workflow:true,list:true,stream:'serial'};
afterEach(()=>{vi.useRealTimers();});

test('only the matching local checkout opts in; no arbitrary profile handlers or mode changes',async()=>{
  const agent=await mkdtemp(path.join(tmpdir(),'pi-dev-settings-'));
  try{
    const file=path.join(agent,'pi-skydive-dev.json'),conf={...profile,root:agent};
    expect(await devProfile(agent)).toBeUndefined();await writeFile(file,JSON.stringify(conf));
    expect(await devProfile(agent,root)).toBeUndefined();expect(await devProfile(agent,agent)).toEqual(conf);
    for(const patch of [{mode:'yolo'},{command:'a'},{root:'../a'},{stream:'bad'},{watch:'yes'},{escape:false}]){
      await writeFile(file,JSON.stringify({...conf,...patch}));await expect(devProfile(agent,agent)).rejects.toThrow();
    }
  }finally{await rm(agent,{recursive:true,force:true});}
});
test('development settings are local, explicit process overrides still win',()=>{
  expect(devFeatures(undefined,{})).toEqual({fast:false,list:false,workflow:false,stream:'off'});
  expect(devFeatures(profile,{})).toEqual({fast:true,list:true,workflow:true,stream:'serial'});
  expect(devFeatures(undefined,{PI_COMPUTER_USE_FAST:'1'})).toEqual({fast:true,list:false,workflow:true,stream:'off'});
  expect(devFeatures(profile,{PI_COMPUTER_USE_FAST:'0'})).toEqual({fast:false,list:false,workflow:false,stream:'off'});
  expect(devFeatures(profile,{PI_COMPUTER_USE_LIST:'0',PI_COMPUTER_USE_STREAM:'1'})).toEqual({fast:true,list:false,workflow:true,stream:'overlap'});
  expect(devFeatures({...profile,workflow:false,list:false},{PI_COMPUTER_USE_FAST:'1'})).toEqual({fast:true,list:false,workflow:false,stream:'serial'});
  expect(devFeatures(undefined,{PI_COMPUTER_USE_FAST:'1',PI_COMPUTER_USE_WORKFLOW:'0'})).toEqual({fast:true,list:false,workflow:false,stream:'off'});
});

async function fixture(mode='tui'){
  vi.useFakeTimers();const state={idle:true,pending:false,blocked:false,editor:'',ok:true,stamp:'one',origin:path.join(root,'src/index.ts')};
  const events=new Map<string,(arg:unknown,c:unknown)=>unknown>(),commands=new Map<string,(arg:string,c:unknown)=>Promise<void>>();
  const clear=vi.fn(),notify=vi.fn(),reload=vi.fn(async()=>{}),send=vi.fn();
  const ctx={hasUI:true,mode,isIdle:()=>state.idle,hasPendingMessages:()=>state.pending,ui:{notify,getEditorText:()=>state.editor},reload};
  const pi={on:(k:string,h:(arg:unknown,c:unknown)=>unknown)=>events.set(k,h),sendUserMessage:send,
    registerCommand:(name:string,c:{handler:(arg:string,c:unknown)=>Promise<void>})=>commands.set(name,c.handler),
    getCommands:()=>[{name:'skydive',source:'extension',sourceInfo:{path:state.origin}}]};
  let change!:()=>void,fail!:()=>void;
  const io={stamp:async()=>state.stamp,check:vi.fn(async(_s:AbortSignal)=>state.ok),subscribe:vi.fn((cb:()=>void,f:()=>void)=>{change=cb;fail=f;return clear;})};
  registerDevRuntime(pi as unknown as ExtensionAPI,profile,devFeatures(profile,{}),()=>state.blocked,io);
  expect(io.subscribe).not.toHaveBeenCalled();const fire=(name:string)=>events.get(name)!({reason:'startup'},ctx);
  await fire('session_start');return {fire,command:(s:string)=>commands.get('skydive')!(s,ctx),change,fail,send,clear,notify,reload,state,io};
}
const next=async(ms=1600)=>vi.advanceTimersByTimeAsync(ms);
for(const mode of ['print','json'])test(`no watchers in ${mode}`,async()=>{
  const f=await fixture(mode);expect(f.io.subscribe).not.toHaveBeenCalled();await f.fire('session_shutdown');
});
test('one validated idle transition after several writes, no arbitrary prompt and no self-loop',async()=>{
  const f=await fixture();await f.command('apply');expect(f.reload).not.toHaveBeenCalled();f.change();await next();expect(f.io.check).not.toHaveBeenCalled();
  f.state.stamp='two';f.change();await next(900);f.change();await next(900);expect(f.send).not.toHaveBeenCalled();await next();
  expect(f.io.check).toHaveBeenCalledOnce();expect(f.send).toHaveBeenCalledExactlyOnceWith('/skydive apply',{expandPromptTemplates:true});
  await f.command('apply');expect(f.reload).toHaveBeenCalledOnce();await f.fire('session_shutdown');await next(5000);expect(f.clear).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
});
test.each(['busy','queued','desktop','typing'] as const)('no automatic update during %s; resume after settlement',async kind=>{
  const f=await fixture();f.state.stamp='two';f.state.idle=kind!=='busy';f.state.pending=kind==='queued';f.state.blocked=kind==='desktop';f.state.editor=kind==='typing'?'work':'';
  f.change();await next(5000);expect(f.io.check).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
  Object.assign(f.state,{idle:true,pending:false,blocked:false,editor:''});await f.fire('agent_settled');await next();
  expect(f.send).toHaveBeenCalledOnce();f.state.blocked=true;await f.command('apply');expect(f.reload).not.toHaveBeenCalled();
  f.state.blocked=false;await next(3000);await f.command('apply');expect(f.reload).toHaveBeenCalledOnce();expect(f.io.check).toHaveBeenCalledOnce();
});
test('a failed check does not unload the good runtime, and does not retry unchanged files',async()=>{
  const f=await fixture();f.state.ok=false;f.state.stamp='broken';f.change();await next(12000);
  expect(f.io.check).toHaveBeenCalledOnce();expect(f.send).not.toHaveBeenCalled();expect(f.notify).toHaveBeenCalledWith(expect.stringContaining('typecheck failed'),'warning');
  f.state.ok=true;f.state.stamp='fixed';f.change();await next();expect(f.send).toHaveBeenCalledOnce();
});
test('stop on command collision instead of feeding the model',async()=>{
  const f=await fixture('rpc');f.state.origin=path.join(root,'somewhere.ts');f.state.stamp='next';f.change();await next();
  expect(f.notify).toHaveBeenCalledWith(expect.stringContaining('origin'),'warning');expect(f.send).not.toHaveBeenCalled();
});
test('pause, manual status and resume leave the editor and model alone',async()=>{
  const f=await fixture();await f.command('pause');f.state.stamp='two';f.change();await next();await f.command('status');
  expect(f.notify).toHaveBeenCalledWith(expect.stringContaining('paused'),'info');expect(f.send).not.toHaveBeenCalled();
  await f.command('resume');await next();expect(f.send).toHaveBeenCalledOnce();
});
test('source changes after validation drop the pending command and revalidate the new revision',async()=>{
  const f=await fixture();f.state.stamp='two';f.change();await next();f.state.stamp='three';await f.command('apply');expect(f.reload).not.toHaveBeenCalled();
  await next();expect(f.io.check).toHaveBeenCalledTimes(2);await f.command('apply');expect(f.reload).toHaveBeenCalledOnce();
});
test('cancellation while validating aborts the checker and discards late work',async()=>{
  const f=await fixture();let finish!:(v:boolean)=>void;f.io.check.mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
  f.state.stamp='two';f.change();await next();await f.fire('session_shutdown');expect(f.io.check.mock.calls[0][0].aborted).toBe(true);
  finish(true);await next();expect(f.send).not.toHaveBeenCalled();
});
test('a host refusal is not a successful update and never retries in a loop',async()=>{
  const f=await fixture();f.state.stamp='two';f.change();await next();
  f.reload.mockRejectedValueOnce(Error('compacting'));await f.command('apply');await next(20000);
  expect(f.send).toHaveBeenCalledOnce();expect(f.notify).toHaveBeenCalledWith(expect.stringContaining('declined'),'warning');
  await f.command('check');await next();expect(f.send).toHaveBeenCalledTimes(2);
});
test('watcher failure closes subscriptions, not the current extension',async()=>{
  const f=await fixture();f.state.stamp='two';f.change();f.fail();await next();expect(f.clear).toHaveBeenCalledOnce();expect(f.send).not.toHaveBeenCalled();
});
