import {expect,test} from "vitest";
import {flowRequest,WindowFlows,type FlowWorker,type FlowTick,type FlowReply} from "../src/window-flow.ts";
import {workflowRequest,instantiate,surface,type Blueprint} from "../src/workflow.ts";

const observation='computer:observation/o1',window='computer:local/w1ab',id='69e39f8a-caa7-4fc8-bae4-a469bd3df61d';
const template:Blueprint={buttons:['Search','Preview','Details'],status:'Status',initial:'Idle',results:['Found','Preview','Done']};
const base={action:'run',observation,steps:instantiate(template)};
const reuse={action:'run',workflow:{action:'reuse',window,id,pipeline:true}};
for(const action of ['learn','once'])test(`pipeline is a per-request option, not an action or part of the learned blueprint: ${action}`,()=>{
  const p=workflowRequest({...base,workflow:{action,pipeline:true}});expect(p).toMatchObject({action,pipeline:true,template});
  if(!('template' in p))throw Error();expect(p.template).not.toHaveProperty('pipeline');expect(instantiate(p.template)).toEqual(base.steps);
});
test('bounded reuse accepts the opt-in but management commands and generic plans cannot request it',()=>{
  expect(workflowRequest(reuse)).toEqual(reuse.workflow);
  for(const action of ['forget','match'])expect(()=>workflowRequest({action:'run',workflow:{action,window,pipeline:true,...(action==='forget'?{id}:{})}})).toThrow();
  for(const request of [{...base,pipeline:true},{...base,ahead:[]},{...base,steps:[{...base.steps[0],pipeline:true}]},
    {...base,steps:[{...base.steps[0],readyHint:true}]},{...base,steps:[{...base.steps[0],nextSatisfied:true}]}])expect(()=>flowRequest(request)).toThrow();
});
for(const pipeline of [1,'true',{},[],{click:true},null])test(`reject invalid pipeline option, never options or code: ${JSON.stringify(pipeline)}`,()=>{
  expect(()=>workflowRequest({...base,workflow:{action:'learn',pipeline}})).toThrow();
  expect(()=>workflowRequest({...reuse,workflow:{...reuse.workflow,pipeline}})).toThrow();
});
test('lookahead is enabled by default for eligible workflows; explicit false keeps serial',()=>{
  expect(workflowRequest({...base,workflow:{action:'learn'}})).toMatchObject({pipeline:true});
  expect(workflowRequest({...base,workflow:{action:'once',pipeline:false}})).toMatchObject({pipeline:false});
  expect(workflowRequest({...reuse,workflow:{action:'reuse',window,id}})).toMatchObject({pipeline:true,id,window});
  expect(workflowRequest({...reuse,workflow:{action:'reuse',window,id,pipeline:false}})).toMatchObject({pipeline:false,id,window});
});
for(const patch of [{action:'start'},{timeout_ms:2000},{stable:1},{steps:base.steps.slice(0,1)},
  {steps:[{...base.steps[0],action:'enter'},base.steps[1]]},{steps:[{...base.steps[0],target:{role:'button',name:'Delete'}},base.steps[1]]},
  {steps:[base.steps[0],{...base.steps[1],when:base.steps[0].when}]},{steps:[base.steps[0],base.steps[0]]}])
  test('pipeline does not expand V19 permissions: '+JSON.stringify(patch).slice(0,44),()=>{
    expect(()=>workflowRequest({...base,workflow:{action:'once',pipeline:true},...patch})).toThrow();
  });
function plan(){
  const req=flowRequest({...base,stable:2});if(!('plan' in req))throw Error();const p=req.plan;
  p.interval=3;p.timeout=2200;
  for(const [index,s] of p.steps.entries())s.workflow={...surface(template),proof:'one',index,before:s.before.at(-1)!.value!};
  p.ahead=p.steps.slice(1).map(({before,expect})=>({before,expect}));return p;
}
for(const reason of ['visual','page-visual','monitor','native unstable','wrong index','different proof','wrong length','routed','ready hint','missing action','unbound','unexpected key'])
  test('no speculative readiness for '+reason,()=>{
    const p=plan();let backend:'browser'|'visual'|'page-visual'|'monitor'='browser';
    if(reason==='visual'||reason==='page-visual'||reason==='monitor')backend=reason;
    if(reason==='native unstable')p.stable=1;if(reason==='wrong index')p.steps[1].workflow!.index=2;
    if(reason==='different proof')p.steps[1].workflow!.proof='two';if(reason==='wrong length')p.ahead!.pop();
    if(reason==='routed')p.steps[0].routed=true;if(reason==='ready hint')p.steps[0].readyHint=true;
    if(reason==='missing action')delete p.steps[1].action;if(reason==='unbound')delete p.steps[2].workflow;
    if(reason==='unexpected key')p.steps[1].action={action:'press',key:'Enter'};
    const jobs=new WindowFlows();expect(()=>jobs.start('window','revision',p,async()=>({state:'matched'}),undefined,backend)).toThrow();
    expect(jobs.pending()).toHaveLength(0);
  });
const standard=(t:FlowTick):FlowReply=>t.phase==='send'?{state:'sent'}:{state:'matched',...(t.ahead?{nextSatisfied:true}:{})};
async function drive(adjust?:(t:FlowTick,seq:number,controller:AbortController)=>FlowReply|Promise<FlowReply>,serial=false){
  const p=plan(),jobs=new WindowFlows(),trace:string[]=[],controller=new AbortController(),counts=new Map<string,number>();
  if(serial)delete p.ahead;
  const worker:FlowWorker=async t=>{
    const n=t.step.workflow!.index,key=n+'-'+t.phase,seq=(counts.get(key)??0)+1;counts.set(key,seq);trace.push(key);
    if(t.ahead){
      expect(t.phase).toBe('verify');expect(n).toBeLessThan(2);
      expect(Object.keys(t.ahead).sort()).toEqual(['before','expect']);expect(t.ahead.before).toBe(p.steps[n+1].before);
      expect(t.ahead.expect).toBe(p.steps[n+1].expect);
    }
    return adjust?adjust(t,seq,controller):standard(t);
  };
  const id=jobs.start('window','revision',p,worker,controller.signal);
  const r=await jobs.control(id,'wait');expect(jobs.pending()).toHaveLength(0);return {r,trace,counts};
}
test('only the adjacent first readiness overlaps; every send still gets a new sample and both independent effect checks',async()=>{
  const {r,trace}=await drive(),serial=await drive(undefined,true);
  expect(serial.r.pipeline).toBeUndefined();expect(serial.r.samples).toBe(12);expect(r.samples).toBe(10);
  expect(r.pipeline).toEqual({probes:4,shared:2,discarded:0});expect(r.outcome).toBe('verified');expect(r.action_attempts).toEqual(serial.r.action_attempts);
  expect(trace).toEqual(['0-ready','0-ready','0-send','0-verify','0-verify','1-ready','1-send','1-verify','1-verify','2-ready','2-send','2-verify','2-verify']);
});
for(const which of [1,2,3])test(`no credit if only one or neither warm sample matches: ${which}`,async()=>{
  const {r,counts}=await drive((t,n)=>t.ahead && t.step.workflow?.index===0?{state:'matched',nextSatisfied:which!==3 && which!==n}:standard(t));
  expect(r.outcome).toBe('verified');expect(r.pipeline?.shared).toBe(1);expect(counts.get('1-ready')).toBe(2);
});
test('a pending result breaks the pair, not a license to send',async()=>{
  const {r,counts}=await drive((t,n)=>t.ahead && t.step.workflow?.index===0 && n===2?{state:'pending',nextSatisfied:true}:standard(t));
  expect(r.outcome).toBe('verified');expect(counts.get('0-verify')).toBe(4);expect(r.pipeline).toMatchObject({probes:6,discarded:1});
});
test('expired evidence from a slow first result is ignored, never a substitute for the live ready phase',async()=>{
  const {r,counts}=await drive(async(t,n)=>{
    if(t.ahead && t.step.workflow?.index===0 && n===1)await new Promise(ok=>setTimeout(ok,520));return standard(t);
  });
  expect(r.outcome).toBe('verified');expect(r.pipeline).toMatchObject({shared:1,discarded:1});expect(counts.get('1-ready')).toBe(2);
});
test('new live precondition pending discards credit and needs a fresh complete pair',async()=>{
  const {r,counts}=await drive((t,n)=>t.phase==='ready' && t.step.workflow?.index===1 && n===1?{state:'pending'}:standard(t));
  expect(counts.get('1-ready')).toBe(3);expect(r.pipeline).toMatchObject({shared:1,discarded:1});expect(r.outcome).toBe('verified');
});
for(const phase of ['verify1','verify2','ready','send'])for(const kind of ['unknown','stop','abort','failure'])
  test(`do not continue or repeat after ${kind} at ${phase}`,async()=>{
    const {r,trace}=await drive((t,n,c)=>{
      const index=t.step.workflow?.index;
      if(index===0 && t.phase==='verify' && phase==='verify'+n || index===1 && t.phase===phase){
        if(kind==='abort'){c.abort();return standard(t);}
        if(kind==='failure')throw Error('test');
        return {state:kind==='unknown'?'unknown':'stop'};
      }
      return standard(t);
    });
    expect(r.outcome).not.toBe('verified');expect(trace.filter(s=>s==='0-send')).toHaveLength(1);
    expect(trace.filter(s=>s==='1-send')).toHaveLength(phase==='send'?1:0);expect(trace).not.toContain('2-ready');
    expect(r.verified_steps).toBe(phase.startsWith('verify')?0:1);
    if(phase==='send' && kind!=='stop')expect(r.outcome).toBe('unknown');
  });
