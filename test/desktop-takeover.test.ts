import { PassThrough } from "node:stream";
import {expect,test,vi} from "vitest";
import { DesktopTakeover } from "../src/desktop-takeover.ts";
import { HumanStop } from "../src/human-stop.ts";
import { WindowIdentity } from "../src/window-identity.ts";
import { backgroundDisposition } from "../src/action-capability.ts";
const target={pid:8,window_id:9};
for(const [prev,next] of [[12,13],[13,12],[0xffffffff,0],[0,1]])test(`any changed input stamp ${prev} to ${next} revokes pending actions`,async()=>{
  const human=new HumanStop(),listener=vi.fn();human.onStop(listener);
  const guard=new DesktopTakeover(human,async()=>next);guard.arm(prev);guard.arm(next);
  expect(await guard.check(target,"id")).toBe(false);expect(human.stopped).toBe(true);
  expect(human.takeover).toBe(true);expect(human.message()).not.toContain("pressed Escape");
  expect(await guard.check(target,"id",true)).toBe(false);
  expect(listener).toHaveBeenCalledTimes(1);expect(human.generation).toBe(1);
  guard.close();
});
test("a clean foreground receipt can rebase immediately, but never masks the next change",async()=>{
  const human=new HumanStop();let tick=9;const guard=new DesktopTakeover(human,async()=>tick);guard.arm(8);
  expect(await guard.check(target,"id",true)).toBe(true);expect(await guard.check(target,"id")).toBe(true);
  tick++;expect(await guard.check(target,"id")).toBe(false);expect(human.takeover).toBe(true);
  guard.close();
});
test("a delayed generation never grants authority after stop and resume",async()=>{
  const human=new HumanStop();let release!:(value:number)=>void;
  const answer=new Promise<number>(resolve=>{release=resolve;});
  const guard=new DesktopTakeover(human,()=>answer);guard.arm(10);
  human.onStop(()=>guard.reset());human.onResume(()=>guard.reset());
  const late=guard.check(target,"id",true);human.stop();human.resume();guard.arm(11);
  release(10);expect(await late).toBe(false);expect(await guard.check(target,"id")).toBe(false);
});

function takeoverClock(initial = 10, idleMs = 100, pollMs = 20) {
  const human = new HumanStop();
  let tick: number | undefined = initial;
  let now = 0; let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const guard = new DesktopTakeover(human, async () => tick, { idleMs, pollMs, now: () => now,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return () => { timers.delete(id); }; } });
  guard.arm(initial - 1);
  human.onStop(() => guard.reset()); human.onResume(() => { guard.reset(); });
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = due[1].at; due[1].fn(); await flush();
    }
    now = target; await flush();
  };
  return { human, guard, advance, flush, timers, setTick: (value: number | undefined) => { tick = value; }, setNow: (value: number) => { now = value; }, getNow: () => now };
}
test("desktop activity pauses, waits for an idle window, and resumes without replaying input", async () => {
  const h = takeoverClock(11);
  expect(await h.guard.check(target, "id")).toBe(false);
  expect(h.human.takeover).toBe(true);
  await h.advance(80);
  expect(h.human.stopped).toBe(true);
  h.setTick(12);
  await h.advance(20);
  expect(h.human.takeover).toBe(true);
  await h.advance(80);
  expect(h.human.stopped).toBe(true);
  await h.advance(20);
  expect(h.human.stopped).toBe(false);
  expect(h.human.takeover).toBe(false);
  expect(h.timers.size).toBe(0);
  // A resumed session cannot reuse the old baseline or silently accept the last action.
  expect(await h.guard.check(target, "id")).toBe(true);
  h.guard.close();
});
test("loss of the last-input timestamp or identity stays paused instead of assuming idle", async () => {
  const h = takeoverClock(11);
  expect(await h.guard.check(target, "id")).toBe(false);
  h.setTick(undefined);
  await h.advance(20);
  expect(h.human.takeover).toBe(true);
  expect(h.timers.size).toBe(0);
  await h.advance(200);
  expect(h.human.stopped).toBe(true);
  h.human.resume();
  expect(h.human.stopped).toBe(false);
});
test("manual resume cancels the idle watcher; Escape upgrades the pause so it cannot auto-resume", async () => {
  const h = takeoverClock(11);
  expect(await h.guard.check(target, "id")).toBe(false);
  h.human.stop();
  expect(h.human.takeover).toBe(false);
  expect(h.human.stopped).toBe(true);
  expect(h.timers.size).toBe(0);
  await h.advance(500);
  expect(h.human.stopped).toBe(true);
  h.human.resume();
  expect(h.human.stopped).toBe(false);
  const h2 = takeoverClock(11);
  expect(await h2.guard.check(target, "id")).toBe(false);
  h2.human.resume("manual");
  expect(h2.human.stopped).toBe(false);
  expect(h2.timers.size).toBe(0);
  await h2.advance(500);
  expect(h2.human.stopped).toBe(false);
});
test("a driver human_moved report without an identity stays paused until manual resume", async () => {
  const human = new HumanStop();
  const guard = new DesktopTakeover(human, async () => 5);
  expect(await guard.check(target, "id")).toBe(true);
  guard.moved();
  expect(human.takeover).toBe(true);
  expect(await guard.check(target, "id", true)).toBe(false);
  guard.close();
});
for(const n of [undefined,-1,1.1,NaN,0x100000000])test(`bad OS clock ${n} cannot pass`,async()=>{
  const human=new HumanStop(),guard=new DesktopTakeover(human,async()=>n);
  expect(await guard.check(target,"id")).toBe(false);
});
for(const pulse of [0,56,0xffffffff,null,-2,1.2,"56",0x100000000])test(`identity protocol exports only valid clock tokens: ${pulse}`,async()=>{
  const input=new PassThrough(),output=new PassThrough();const clock=vi.fn();
  const peer=new WindowIdentity(async()=>({input,output,onExit:fn=>input.on("finish",()=>fn()),kill(){},diagnostics:()=>""}));
  input.on("data",chunk=>{
    expect(JSON.parse(String(chunk))).toEqual({...target,create:false,pulse:true});
    output.write(JSON.stringify({identity:"life",pulse})+"\n");
  });
  try{expect(await peer.identify(target,false,undefined,false,undefined,undefined,false,clock)).toBe("life");}
  finally{await peer.close();}
  expect(clock).toHaveBeenCalledTimes(typeof pulse==="number"&&Number.isInteger(pulse)&&pulse>=0&&pulse<=0xffffffff?1:0);
});
for(const code of ["background_unavailable","background_occluded"]) {
  test(`${code} can only fall back with a clean refusal`,()=>{
    expect(backgroundDisposition({code})).toBe("refused");
    expect(backgroundDisposition({code,status:"refused",effect:"refused",attempted:false,delivered:false,delivered_axes:[]})).toBe("refused");
    for(const field of [{effect:"partial"},{effect:"unverifiable"},{status:"unknown"},{delivered:true},{pointer_attempted:true},
      {pointer_delivered:true},{attempted:true},{events_sent:1},{delivered_axes:["y"]},{attempted_prefix:1},{delivery:{delivered:true}},
      {delivery:null},{delivered_prefix:3},{effect:null},{delivery:[]},{attempted:0},{status:"delivered"}])
      expect(backgroundDisposition({code,status:"refused",...field})).toBe("unknown");
  });
}
