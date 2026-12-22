import {EventEmitter,getEventListeners} from "node:events";
import sharp from "sharp";
import type {Page} from "playwright-core";
import {expect,test,vi} from "vitest";
import {Value} from "typebox/value";
import {QuietCadence,senseToolParameters,waitForVisual,wakeRequest,type WakeClock,type WakePort} from "../src/visual-wake.ts";
import {senseRequest} from "../src/visual-sense.ts";
import {duringSample,idlePulse} from "../src/web-pulse.ts";
import {ComputerStats} from "../src/computer-stats.ts";

const green={x:30,y:20,width:20,height:20,color:'#00ff00'},red={...green,x:65,color:'#ff0000'};
const anchor={x:2,y:2,width:16,height:10},line={x:10,y:52,width:90,height:30,language:'en-US',signal:1};
const plan={action:'until',observation:'frame:base',signals:[green,red],anchor,interval_ms:80,timeout_ms:2000};
const fixture=async(name:string,noise=0)=>{
  const width=name==='resize'?122:120,height=96;
  const pixels=Buffer.alloc(width*height*4,255);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=(y*width+x)*4;
    if(y<14 && x<10 && name!=='lost')pixels.fill(0,i,i+3);
    if(x>=30 && x<50 && y>=20 && y<40 && ['both','green','one','text','green2','partial','low','edge','transparent'].includes(name)){
      pixels[i]=0;pixels[i+2]=0;
      if(name==='one' && x===30 && y===20)pixels[i]=1;
      if(name==='edge')pixels[i+1]-=18;
      if(name==='low')pixels[i+1]-=19;
      if(name==='partial' && x<33)pixels[i]=255;
      if(name==='transparent')pixels[i+3]=54;
    }
    if((name==='both'||name==='red') && x>=65 && x<85 && y>=20 && y<40){pixels[i+1]=pixels[i+2]=0;}
    if(x>26 && x<72 && y>60 && y<76)pixels.fill(name==='text'?40:0,i,i+3);
    if(x>=108 && y>=85)pixels.fill(noise,i,i+3);
  }
  return sharp(pixels,{raw:{width,height,channels:4}}).png().toBuffer();
};
const [base,ok,no,both,one,text,other,lost,resize,weak,edge,partial,transparent]=await Promise.all([
  fixture('base'),fixture('green'),fixture('red'),fixture('both'),fixture('one'),fixture('text'),fixture('green',122),fixture('lost'),fixture('resize'),
  fixture('low'),fixture('edge'),fixture('partial'),fixture('transparent')]);

const invalid=[{action:'start'},{action:'wait'},{id:'pending'},{after:0},{ready:green},{regions:[anchor]},{observation:''},{signals:[]},
  {signals:Array(5).fill(green)},{signals:[green,green]},{signals:[green,{...green,color:'#00ef01'}]},
  {signals:[green,{...red,x:43}]},{signals:[{...green,action:'click'}]},{signals:[{...green,color:'green'}]},
  {signals:[{...green,x:-1}]},{signals:[{...green,y:2048}]},{signals:[{...green,width:7}]},{signals:[{...green,height:257}]},
  {timeout_ms:499},{timeout_ms:30001},{interval_ms:59},{interval_ms:251},{interval_ms:80.5},
  {idle_ms:99},{idle_ms:501},{idle_ms:200,timeout_ms:400},{interval_ms:150,idle_ms:150},{interval_ms:150,idle_ms:130},
  {page_events:true},{page_events:false},{page_events:true,observation:'computer:local/o1ab',idle_ms:240},
  {readback:line,anchor:undefined},{readback:{...line,signal:3}},{readback:{...line,signal:0}},{readback:{...line,x:1,y:2}},
  {readback:{...line,y:30}},{readback:{...line,language:'en'}},{readback:{...line,height:10}},{readback:{...line,width:641}},
  {readback:{...line,count:4}},{anchor:{...anchor,x:30,y:20}},{anchor:{...anchor,x:2,height:0}},
  {submit:true},{active:true},{steps:[{}]},{preflight:{}},{click:{x:3}},{on_ready:'press'},{window:'w'},{poll:true}];
for(const [i,patch] of invalid.entries())test(`reject unbounded, ambiguous or input-bearing configuration ${i}`,()=>{
  expect(()=>wakeRequest({...plan,...patch})).toThrow();
});
test('validate the public schema and clone; alternatives may share one area only with disjoint color tolerances',()=>{
  const args=structuredClone({...plan,signals:[green,{...green,color:'#ff0000'}],readback:line,idle_ms:320,page_events:true});
  expect(Value.Check(senseToolParameters,args)).toBe(true);const copy=wakeRequest(args);args.signals[0].x=95;expect(copy.signals[0].x).toBe(30);
  expect(()=>senseRequest(args)).toThrow();
  for(const action of ['status','wait','stop']){
    expect(Value.Check(senseToolParameters,{action,id:'a'})).toBe(true);
    expect(()=>senseRequest({action,id:'a',signals:[green]})).toThrow();
  }
  expect(()=>senseRequest({action:'start',observation:'frame:a',idle_ms:320})).toThrow();
});
test('quiet samples extend only the next pause, not the first confirming sample',()=>{
  const c=new QuietCadence(80,400);expect(Array.from({length:9},()=>c.next(false))).toEqual([80,160,160,320,320,400,400,400,400]);
  expect(c.next(true)).toBe(80);expect(c.next(false)).toBe(80);expect(c.next(false)).toBe(160);
  const fixed=new QuietCadence(100,100);expect(Array.from({length:10},()=>fixed.next(false))).toEqual(Array(10).fill(100));
});

function bench(frames:Buffer[],cost=10){
  const ctrl=new AbortController(),delays:number[]=[],starts:number[]=[],deadlines:number[]=[];
  const state={t:0,live:true,ocr:0,id:0,pulse:0,busy:false};
  const time:WakeClock={now:()=>state.t,pause:async ms=>{delays.push(ms);state.t+=ms;}};
  const port:WakePort={live:()=>state.live,grab:async(sink,_,budget)=>{
    if(state.busy)throw Error('overlap');state.busy=true;starts.push(state.t);deadlines.push(budget);state.t+=cost;
    const f=frames[Math.min(state.id,frames.length-1)],id='capture'+(++state.id);
    const r=f===base?await sink.identical(id):await sink.sample(f,id);state.busy=false;return r;
  },read:async()=>{state.ocr++;return [{text:'Search',x:30,y:30,width:45,height:22}];}};
  const run=(patch:object={},initial=base)=>waitForVisual(wakeRequest({...plan,...patch}),initial,'base',port,ctrl.signal,time);
  return {run,ctrl,state,delays,starts,deadlines,port,time};
}
test('fewer captures in a long idle wait, no simultaneous jobs, deadline covers sample cost',async()=>{
  const f=bench([base,base,base,base,base,base,ok,ok]);
  const r=await f.run({idle_ms:400,timeout_ms:5000});
  expect(f.delays).toEqual([80,160,160,320,320,400,80]);
  expect(r).toMatchObject({outcome:'observed',effect:'not-applied',frames:8,signal:1,identical_png:6,slow_pauses:5,max_gap_ms:410,ocr_calls:0});
  expect(r.confirmed_ms!-r.noticed_ms!).toBe(90);
  expect(f.deadlines).toEqual(f.starts.map(t=>5000-t));expect(JSON.stringify(r)).not.toContain('capture1');
});
test.each(['event','during'] as const)('a %s hint can shorten the extended pause, never confirm or sample faster than the floor',async hint=>{
  const f=bench([base]);f.port.pulse=async()=>{f.state.pulse++;f.state.t+=4;return hint;};
  const r=await f.run({idle_ms:400,page_events:true,timeout_ms:1200});
  expect(r.outcome).toBe('timed_out');expect(r.page_wakes).toBeGreaterThan(2);expect(r.signal).toBeUndefined();
  expect(r.during_capture).toBe(hint==='event'?0:r.page_wakes);
  expect(f.starts.slice(1).every((t,i)=>t-f.starts[i]>=90)).toBe(true);
});
test('quiet fallback captures a timer-only change and a lost page stops before the next sample',async()=>{
  for(const reason of ['lost','quiet'] as const){
    const f=bench([base,base,no,no]);f.port.pulse=async ms=>{f.state.t+=ms;return reason;};
    const r=await f.run({idle_ms:300,page_events:true});
    expect(r).toMatchObject(reason==='lost'?{outcome:'refused',frames:2}:{outcome:'observed',signal:2,frames:4,page_wakes:0});
  }
});
test('no data or terminal evidence on simultaneous cues; a noisy unrelated area is ignored',async()=>{
  expect(await bench([ok,both]).run({readback:line})).toMatchObject({outcome:'ambiguous',ocr_calls:0});
  expect(await bench([ok,other]).run()).toMatchObject({outcome:'observed',signal:1,frames:2});
  expect(await bench([one,ok,ok]).run()).toMatchObject({outcome:'observed',frames:3});
  expect(await bench([ok,no,no]).run({readback:line})).toMatchObject({signal:2,frames:3,ocr_calls:0});
});
test('a sampled blink or one repeated ID is not two fresh frames',async()=>{
  const f=bench([base,ok,base]);expect((await f.run()).outcome).toBe('timed_out');
  f.port.grab=sink=>sink.sample(ok,'only');expect((await f.run()).outcome).toBe('refused');
});
for(const [name,image,outcome] of [['ambiguous',both,'ambiguous'],['anchor',lost,'refused'],['resize',resize,'refused'],['transparent',transparent,'refused'],
  ['invalid',Buffer.alloc(10),'refused'],['insufficient share',partial,'timed_out'],['19 units off',weak,'timed_out'],['18 units off',edge,'observed']] as const)
  test('sample validity: '+name,async()=>{
    const r=await bench([image]).run({timeout_ms:900});expect(r.outcome).toBe(outcome);
    if(outcome!=='observed'){expect(r).not.toHaveProperty('signal');expect(r).not.toHaveProperty('text');}
  });
test('invalid or already positive groundings never start the capture loop',async()=>{
  for(const [initial,options] of [[ok,{}],[no,{}],[base,{anchor:{...anchor,x:85}}],[base,{signals:[{...green,y:94}]}],
    [base,{readback:{...line,x:77}}],[base,{idle_ms:300,page_events:true}],[Buffer.alloc(24),{}]] as const){
    const f=bench([ok]);const r=await f.run(options,initial);expect(r.outcome).toBe('refused');expect(f.starts).toEqual([]);
  }
});
test('OCR only after stable cue AND text pixels, then a fresh screen check',async()=>{
  const f=bench([base,ok,text,text,text]);const r=await f.run({readback:line});
  expect(r).toMatchObject({outcome:'observed',signal:1,frames:5,ocr_calls:2,text:'Search'});
  expect(r.confirmed_ms).toBeLessThan(r.elapsed_ms);expect(f.state.ocr).toBe(2);
});
for(const reason of ['single frame','lost cue','conflict','changed text','anchor changed','authority','deadline','abort','mismatch','throw','empty','too long','multi-line','control'])
  test('suppress unverified text: '+reason,async()=>{
    const third=reason==='lost cue'?base:reason==='conflict'?both:reason==='changed text'?text:reason==='anchor changed'?lost:ok;
    const f=bench([ok,reason==='single frame'?base:ok,reason==='single frame'?base:third]);
    const read=f.port.read;f.port.read=async(...args)=>{
      const words=await read(...args);
      if(reason==='authority')f.state.live=false;if(reason==='deadline')f.state.t+=3000;
      if(reason==='abort')f.ctrl.abort();if(reason==='throw')throw Error('untrusted content');
      if(reason==='empty')return [];if(reason==='too long')words[0].text='x'.repeat(161);
      if(reason==='multi-line')words.push({...words[0],y:59});if(reason==='control')words[0].text='a\u0000b';
      if(reason==='mismatch' && f.state.ocr===2)words[0].text='Other';return words;
    };
    const r=await f.run({readback:line});expect(r.outcome).not.toBe('observed');
    expect(r).not.toHaveProperty('text');expect(r).not.toHaveProperty('signal');expect(r).not.toHaveProperty('confirmed_ms');
    expect(JSON.stringify(r)).not.toMatch(/Search|untrusted content|Other/);
  });
for(const reason of ['old id','empty id','two callbacks','no callback','driver failure','post check','expired','revoked','abort','throw'])
  test('one fresh source, no optimistic wake on '+reason,async()=>{
    const f=bench([ok]);f.port.grab=async sink=>{
      if(reason==='throw')throw Error('transport');
      if(reason==='no callback')return {state:'pending'};
      if(reason==='two callbacks')await sink.sample(ok,'extra');
      const proof=await sink.sample(ok,reason==='old id'?'base':reason==='empty id'?'':'sample'+(++f.state.id));
      if(reason==='driver failure')return {state:'unknown'};if(reason==='post check')return {state:'stop'};
      if(reason==='expired')f.state.t+=3000;if(reason==='revoked')f.state.live=false;if(reason==='abort')f.ctrl.abort();return proof;
    };
    const r=await f.run();expect(r.outcome).not.toBe('observed');expect(r.signal).toBeUndefined();expect(r.frames).toBe(0);
  });
function channel(){
  const emitter=Object.assign(new EventEmitter(),{isClosed:()=>false}),page=emitter as unknown as Page;
  const ctrl=new AbortController(),dialogs=new Set<()=>void>();
  const empty=()=>{expect(emitter.eventNames()).toHaveLength(0);expect(dialogs.size).toBe(0);expect(getEventListeners(ctrl.signal,'abort')).toHaveLength(0);};
  return {emitter,page,ctrl,dialogs,empty};
}
for(const reason of ['requestfinished','requestfailed','close','framenavigated','dialog','abort','quiet','early stop','pre-abort','too long'])
  test('cleanup all temporary listeners: '+reason,async()=>{
    const f=channel();if(reason==='pre-abort')f.ctrl.abort();
    const p=idlePulse(f.page,f.dialogs,()=>reason!=='early stop',reason==='too long'?501:10,f.ctrl.signal);
    if(reason==='dialog')for(const end of f.dialogs)end();else if(reason==='abort')f.ctrl.abort();else f.emitter.emit(reason);
    expect(await p).toBe(reason==='quiet'?'quiet':reason.startsWith('request')?'event':'lost');f.empty();
  });
test.each(['success','throw','no events','cancel'])('only latch a single anonymous bit during capture: %s',async kind=>{
  const f=channel(),bit=vi.fn();const pending=duringSample(f.page,f.ctrl.signal,async()=>{
    if(kind==='cancel')f.ctrl.abort();if(kind==='throw')throw Error('failure');
    if(kind!=='no events')for(const e of ['requestfinished','requestfailed'])f.emitter.emit(e,{get url(){throw Error('do not inspect');}});
    return 41;
  },bit);
  if(kind==='throw')await expect(pending).rejects.toThrow();else expect(await pending).toBe(41);
  expect(bit).toHaveBeenCalledTimes(kind==='success'?1:0);if(kind==='success')expect(bit.mock.calls[0]).toEqual([]);f.empty();
});
test('aggregate successful and failed local waits without storing text or inflating tool counts',()=>{
  const stats=new ComputerStats();stats.start();stats.begin('x','computer_sense');stats.wake(true,5,2,1);stats.end('x',false);
  stats.begin('y','computer_sense');stats.wake(false,8,4,0);stats.end('y',true);stats.settle(false);
  expect(stats.report()).toContain('Visual waits: 1/2 observed, 13 samples, 6 extended pauses, 1 page hints.');
});
