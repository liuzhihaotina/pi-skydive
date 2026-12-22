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
});
test("a clean foreground receipt can rebase immediately, but never masks the next change",async()=>{
  const human=new HumanStop();let tick=9;const guard=new DesktopTakeover(human,async()=>tick);guard.arm(8);
  expect(await guard.check(target,"id",true)).toBe(true);expect(await guard.check(target,"id")).toBe(true);
  tick++;expect(await guard.check(target,"id")).toBe(false);expect(human.takeover).toBe(true);
});
test("a delayed generation never grants authority after stop and resume",async()=>{
  const human=new HumanStop();let release!:(value:number)=>void;
  const answer=new Promise<number>(resolve=>{release=resolve;});
  const guard=new DesktopTakeover(human,()=>answer);guard.arm(10);
  human.onStop(()=>guard.reset());human.onResume(()=>guard.reset());
  const late=guard.check(target,"id",true);human.stop();human.resume();guard.arm(11);
  release(10);expect(await late).toBe(false);expect(await guard.check(target,"id")).toBe(false);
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
