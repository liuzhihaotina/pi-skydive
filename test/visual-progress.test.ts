import {expect,test,vi} from "vitest";
import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import {VisualProgress,repeatedSuffix,registerVisualProgress,type ProgressEvent} from "../src/visual-progress.ts";
import type {ComputerResources} from "../src/computer-resources.ts";
import {ComputerStats} from "../src/computer-stats.ts";
import type {ComputerResult} from "../src/session.ts";
import type {ActionAttempt} from "../src/action-attempt.ts";
import type {ScrollMotion} from "../src/scroll-motion.ts";

const scope='page:private-session-window';
const point=(state:string,x=23,y=32)=>({kind:'click' as const,png:Buffer.from(state),x,y});
const wheel=(dx=0,dy=1)=>({kind:'wheel' as const,dx,dy});
const got={step:0,attempt:0,operation:'click',outcome:'delivered',code:null,requested_route:'browser_input',observed_route:'browser_input',requested_delivery:'not_applicable',observed_delivery:'not_applicable'} as const;
const moved:ScrollMotion={verdict:'matched',space:'page',direction:'down',displacement_px:100};
function receipt(status:ComputerResult['details']['status']='delivered',attempts:ActionAttempt[]=[got],motion?:ScrollMotion):ComputerResult{
  return {content:[],details:{status,mode:'safe',action_attempts:attempts,scroll_motion:motion}};
}
function fixture(){
  const events:ProgressEvent[]=[];const p=new VisualProgress(e=>events.push(e));p.begin();
  const submit=(image:string,x=23,y=32,ref=scope)=>{
    const decision=p.enter(ref,point(image,x,y));if(!decision)throw Error('Not tracked');
    if('stop' in decision)return decision.stop;
    decision.finish(receipt());return 'sent';
  };
  return {p,events,submit};
}
for(const [value,expected] of Object.entries({'':0,A:0,AA:0,AAA:1,BAAA:1,AAAAB:0,AABB:0,ABA:0,ABAB:2,ABABA:2,XYZABAB:2,
  ABCAB:0,ABCABC:3,ABCABD:0,ABCBAC:0,AABAAB:3,ABCDABCD:0,AAAAAA:1,ABACAD:0,ABACAB:0,ABCABCX:0}))
  test('exact periodic suffix: '+value,()=>expect(repeatedSuffix([...value])).toBe(expected));
test.each(['AAA','ABAB','ABCABC'])('read-only hint never consumes authority or denies the next read: %s',pattern=>{
  const {p,events,submit}=fixture();const hints=[...pattern].map(key=>p.read(scope,key));
  expect(hints.slice(0,-1).every(x=>x===undefined)).toBe(true);expect(hints.at(-1)).toMatch(/Stop polling/);
  expect(events).toEqual(['warned']);expect(submit('A')).toBe('sent');expect(p.read(scope,'other')).toBeUndefined();
});
for(const pattern of ['A','ABAB','ABCABC','BABA','ABCABD','ABCAB','ABA','ABACAD','ABCDEFA']){
  test('click trajectory '+pattern,()=>{
    const {submit}=fixture();for(const s of pattern)expect(submit(s)).toBe('sent');
    const [next,verdict]=pattern==='A'?['A','unchanged']:pattern==='ABAB'?['A','cycle-2']:
      pattern==='ABCABC'?['A','cycle-3']:pattern==='BABA'?['B','cycle-2']:['C','sent'];
    expect(submit(next)).toBe(verdict);
  });
}
test('a new point or different image does not close an old cycle; registration scopes do not alias',()=>{
  const {submit}=fixture();expect(submit('blue')).toBe('sent');expect(submit('blue',24)).toBe('sent');
  expect(submit('blue',24,33)).toBe('sent');expect(submit('blue',24,33,'page:new')).toBe('sent');
  expect(submit('blue',24,33,'window:new')).toBe('sent');expect(submit('changed',24,33)).toBe('sent');
});
test('only the candidate beginning the third two-step cycle is stopped',()=>{
  const {submit}=fixture();for(const s of 'ABAB')expect(submit(s)).toBe('sent');
  expect(submit('A')).toBe('cycle-2');expect(submit('A')).toBe('cycle-2');expect(submit('C')).toBe('sent');
});
test('per-run salt and bounded traces; no raw content, coordinates or history on reset',()=>{
  const {p,submit}=fixture();const privateLabel='confidential-preview-1234';
  for(let i=0;i<100;i++){p.read(scope,privateLabel+i);submit(privateLabel+i,123456,789012);}
  const trail=(p as unknown as {tracks:Map<string,{clicks:string[];reads:string[]}>}).tracks;
  expect(trail.get(scope)!.clicks).toHaveLength(6);expect(trail.get(scope)!.reads).toHaveLength(6);
  const first=JSON.stringify(trail.get(scope));expect(first).not.toContain(privateLabel);expect(first).not.toContain('123456,789012');
  p.reset();expect(trail.size).toBe(0);expect(p.active).toBe(false);expect(p.enter(scope,point('A'))).toBeUndefined();
  expect(p.read(scope,'A')).toBeUndefined();p.begin();
  for(let i=0;i<100;i++){p.read(scope,privateLabel+i);submit(privateLabel+i,123456,789012);}
  expect(JSON.stringify(trail.get(scope))).not.toBe(first);
});
test('do not evict an uncertainty latch when the window budget fills',()=>{
  const {p}=fixture();const pending=p.enter(scope,point('A'))!;if('stop' in pending)throw Error('busy');pending.finish();
  for(let i=1;i<32;i++)p.read('window:'+i,'screen');
  expect(p.enter('extra',wheel())).toEqual({stop:'capacity'});expect(p.enter(scope,point('B'))).toEqual({stop:'uncertain'});
});
test('one in flight; late receipts cannot mutate another run or override a prior terminal result',()=>{
  const {p,submit}=fixture();const pending=p.enter(scope,point('A'))!;if('stop' in pending)throw Error('busy');
  expect(p.enter(scope,wheel())).toEqual({stop:'busy'});expect(p.read(scope,'A')).toBeUndefined();
  p.reset();p.begin();expect(submit('A')).toBe('sent');pending.finish();expect(submit('B')).toBe('sent');
  const next=p.enter(scope,point('C'))!;if('stop' in next)throw Error('busy');next.finish();next.finish(receipt());expect(submit('D')).toBe('uncertain');
});
for(const reason of ['unknown','thrown','unconfirmed','opposite','zero','negative','infinite','missing','direction','mixed','diagonal','empty','no attempt',
  'two attempts','conflict','rejected but sent','malformed','error'])test('never clear the fence with '+reason,()=>{
  const {p,events,submit}=fixture();const input=reason==='diagonal'?wheel(1,1):reason==='empty'?wheel(0,0):wheel();
  const ticket=p.enter(scope,input)!;if('stop' in ticket)throw Error('busy');
  const result=receipt('delivered',[got],{...moved});const d=result.details,m=d.scroll_motion!;
  if(reason==='unknown')d.status='unknown';if(reason==='error')result.isError=true;
  if(reason==='unconfirmed'||reason==='opposite')m.verdict=reason;
  if(reason==='zero')m.displacement_px=0;if(reason==='negative')m.displacement_px=-1;
  if(reason==='infinite')m.displacement_px=Infinity;if(reason==='missing')delete m.displacement_px;
  if(reason==='direction')m.direction='up';if(reason==='malformed')delete d.scroll_motion;
  if(reason==='no attempt')delete d.action_attempts;
  if(reason==='two attempts')d.action_attempts!.push(got);
  if(reason==='conflict')d.action_attempts=[{...got,outcome:'unknown'}];
  if(reason==='mixed')d.action_attempts=[{...got,outcome:'refused'},got];
  if(reason==='rejected but sent')d.status='refused';
  ticket.finish(reason==='thrown'?undefined:result);
  p.begin();p.read(scope,'changed');expect(p.enter(scope,wheel())).toEqual({stop:'uncertain'});expect(submit('another')).toBe('uncertain');
  expect(events).toEqual(['blocked','blocked']);
});
for(const [dx,dy,direction] of [[0,1,'down'],[0,-1,'up'],[2,0,'right'],[-2,0,'left']] as const)
  test(`a repeated matched ${direction} wheel remains valid, even with identical surrounding pixels`,()=>{
    const {p,submit,events}=fixture();expect(submit('panel')).toBe('sent');
    for(let i=0;i<14;i++){
      expect(p.read(scope,'screen')).toBeUndefined();const x=p.enter(scope,wheel(dx,dy))!;if('stop' in x)throw Error(x.stop);
      x.finish(receipt('delivered',[{...got,operation:'scroll'}],{...moved,direction}));
    }
    expect(submit('panel')).toBe('sent');expect(events).toEqual(Array(14).fill('moved'));
  });
test.each([{attempts:[]},{attempts:[{...got,outcome:'refused' as const}]}])('clean refusal is not a delivered click: %j',({attempts})=>{
  const {p,submit}=fixture(),ticket=p.enter(scope,point('a'))!;if('stop' in ticket)throw Error('busy');
  ticket.finish(receipt('refused',attempts));expect(submit('a')).toBe('sent');
});
test('statistics and lifecycle only: no model request, no message history, no tool registration',()=>{
  const hooks=new Map<string,()=>void>(),r={} as ComputerResources,stats=new ComputerStats();
  const pi={on:vi.fn((k:string,fn:()=>void)=>hooks.set(k,fn))};registerVisualProgress(pi as unknown as ExtensionAPI,r,stats);
  const p=r.progress!;hooks.get('session_start')!();expect(p.active).toBe(false);hooks.get('agent_start')!();
  stats.start();stats.begin('id','computer_read');for(let k=0;k<3;k++)p.read(scope,'private text');
  stats.end('id',false);stats.lookahead({probes:3,shared:1,discarded:0});stats.settle(false);
  expect(stats.report()).toContain('1 read hints');expect(stats.report()).toContain('Lookahead: 3 probes, 1 shared');expect(stats.report()).not.toContain('private');
  for(const hook of ['agent_settled','session_tree','session_shutdown']){p.begin();hooks.get(hook)!();expect(p.active).toBe(false);}
});
