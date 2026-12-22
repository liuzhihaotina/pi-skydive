import {RpcClient} from "@earendil-works/pi-coding-agent";
import {createServer,type ServerResponse} from "node:http";
import {once} from "node:events";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {expect,test} from "vitest";
import type {WakeReport} from "../../src/visual-wake.ts";

const enabled=process.platform==='win32' && process.env.LIVE_MACHINE==='local' && process.env.LIVE_WAKE==='1';
const browser=process.env.LIVE_WAKE_EDGE==='1'?'msedge':'chrome',full=process.env.LIVE_WAKE_FULL==='1';
// No account, user profile, keyboard or pointer input. A persistent control
// stream sets the synthetic fixture state; Pi gets no access to its event log.
const chart=`<!doctype html><meta charset=utf-8><title>Local status chart</title>
<style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas><script>
const c=document.querySelector('canvas'),g=c.getContext('2d'),w=c.width=innerWidth,h=c.height=innerHeight;
let generation=0;
const draw=kind=>{
  g.fillStyle='#233140';g.fillRect(0,0,w,h);
  g.fillStyle='#fff';g.fillRect(.05*w,.08*h,.16*w,.12*h);g.fillStyle=kind==='anchor'?'#fff':'#000';g.fillRect(.05*w,.08*h,.08*w,.12*h);
  g.fillStyle=kind==='green'||kind==='both'||kind==='anchor'?'#00ff00':'#777';g.fillRect(.15*w,.32*h,.12*w,.16*h);
  g.fillStyle=kind==='red'||kind==='both'?'#ff0000':'#777';g.fillRect(.15*w,.58*h,.12*w,.16*h);
  g.fillStyle='#fff';g.fillRect(.32*w,.31*h,.27*w,.18*h);g.fillStyle='#111';g.textAlign='center';g.textBaseline='middle';
  g.font=Math.round(w*.026)+'px Segoe UI';g.fillText(kind==='green'?'Search':'Pending',.455*w,.4*h);
};draw('reset');
const pipe=new EventSource('/control');
const log=(i,what)=>fetch('/record/'+i+'/'+what,{method:'POST'});
pipe.onmessage=async e=>{
 const {i,kind,delay}=JSON.parse(e.data);
 if(kind==='reset'){generation=i;draw('reset');requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/ready/'+i)));return;}
 setTimeout(async()=>{
   if(i!==generation)return;
   if(kind!=='timer')await fetch('/task/'+i,{cache:'no-store'}).then(x=>x.text());
   if(i!==generation)return;
   const shown=kind==='noise'?'reset':kind==='red'||kind==='both'||kind==='anchor'?kind:'green';
   draw(shown);log(i,shown);
   if(kind==='blink')setTimeout(()=>{if(i===generation){draw('reset');log(i,'return')}},45);
 },delay);
};
window.onkeydown=window.onmousedown=window.onclick=window.onwheel=()=>log(generation,'bad');</script>`;
const setup=(url:string)=>`await tools.computer_session({action:'begin',intent:'Wait for a status on a private test chart'});
 const opened=await tools.computer_open({at:'computer:machine/local',browser:'${browser}',url:'${url}/'});
 if(opened.outcome!=='observed'||!opened.window)throw Error('Missing temporary window');
 await tools.computer_window({action:'name',window:opened.window,as:'wakechart'});text('Ready');`;
const close=`await tools.computer_session({action:'end'});await tools.computer_delete({path:'computer:session'});text('Closed');`;
const cases:{kind:string;mode:string;delay:number}[]=[];
const modes=['poll','wait','fixed','adaptive','event'];
const delays=full?[1980,2460,2840]:[2170];
for(const [i,delay] of delays.entries()){
  const order=[...modes.slice(i*2),...modes.slice(0,i*2)];
  if(browser==='msedge')order.reverse();
  for(const mode of order)cases.push({kind:'ready',mode,delay});
}
for(const kind of full?['red','ocr','timer','noise','anchor','both','blink']:['ocr','noise'])cases.push({kind,mode:'event',delay:1500});
function plan(kind:string,mode:string){
  const legacy=mode==='poll'||mode==='wait',events=mode==='event';
  return `const shot=await tools.computer_read({path:'computer:wakechart',views:['page-image']});
  const note=shot.note??'',frame=/frame:[a-zA-Z0-9_-]+/.exec(note),size=/Image: (\\d+)x(\\d+)/.exec(note);
  if(!note.includes('(safe)')||!frame||!size)throw Error('No fresh Safe page');
  const x=v=>Math.round(v*size[1]),y=v=>Math.round(v*size[2]);
  const green={x:x(.18),y:y(.36),width:x(.05),height:y(.07),color:'#00ff00'};
  const red={...green,y:y(.62),color:'#ff0000'};
  const args={observation:frame[0],interval_ms:80,timeout_ms:${['noise','blink'].includes(kind)?3100:7300}};
  ${legacy?`const r=await tools.computer_sense({...args,action:'start',ready:green});
  if(!r.id)throw Error('Not armed');
  const s=${mode==='poll'?'r':`await tools.computer_sense({action:'wait',id:r.id})`};
  text('STATUS '+s.id+' '+s.state+' '+Number(s.ready_now)+' '+s.frames);`:
    `const r=await tools.computer_sense({...args,action:'until',signals:[green,red],
      ${mode!=='fixed'?'idle_ms:400,':''}${events?'page_events:true,':''}
      anchor:{x:x(.09),y:y(.11),width:x(.08),height:y(.06)},
      ${kind==='ocr'||kind==='red'?`readback:{signal:1,language:'en-US',x:x(.345),y:y(.34),width:x(.22),height:y(.12)},`:''}
    });text('WAKE '+r.outcome+' '+(r.signal??0)+' '+(r.text==='Search'?'correct':'none'));`}`;
}
function reply(res:ServerResponse,id:string,code?:string){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
  const delta=code?{tool_calls:[{index:0,id,type:'function',function:{name:'codemode',arguments:JSON.stringify({code})}}]}:{content:'Done'};
  res.end('data: '+JSON.stringify({id,object:'chat.completion.chunk',model:'local',choices:[{index:0,delta,finish_reason:code?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
}

test.skipIf(!enabled)('V23: local multi-cue waits, optional page activity hints, no autonomous input',async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'pi-wake-')),agent=path.join(cwd,'agent');
  let client:RpcClient|undefined,opened=false,stopped=false,url='',control:ServerResponse|undefined;
  let i=0,ready=0,requests=0,kind='setup',mode='',delay=0,images=0,start=0,received=0,serverAt=0;
  let last='',samples=0;
  const journal:{i:number;what:string;at:number}[]=[],pending:ServerResponse[]=[];
  const trigger=(kind:string)=>control?.write('data: '+JSON.stringify({i,kind,delay})+'\n\n');
  const server=createServer(async(req,res)=>{
    const route=req.url??'';
    if(route==='/control'){
      control=res;res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': connected\n\n');return;
    }
    if(route.startsWith('/ready/')){ready=Number(route.slice(7));res.writeHead(204).end();return;}
    if(route.startsWith('/task/')){res.writeHead(200,{'Cache-Control':'no-store'}).end('complete');return;}
    if(route.startsWith('/record/')){
      // Keep the acknowledgement open until the trial is over. In particular,
      // a timer-only update must NOT get a synthetic requestfinished hint.
      const [, ,id,what]=route.split('/');journal.push({i:+id,what,at:performance.now()});pending.push(res);return;
    }
    if(route!=='/v1/chat/completions'){
      if(route==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});res.end(chart);}else res.writeHead(204).end();return;
    }
    let data='';for await(const b of req)data+=b;
    images+=(data.match(/data:image\//g)??[]).length;
    const n=++requests,id=`c${i}r${n}`;
    if(kind==='setup'||kind==='close')return reply(res,id,n===1?(kind==='setup'?setup(url):close):undefined);
    if(n===1){serverAt=performance.now();trigger(kind);return reply(res,id,plan(kind,mode));}
    const messages=JSON.parse(data).messages as {role:string;content?:string}[];
    last=messages.findLast(m=>m.role==='tool')?.content??'';
    const status=/STATUS ([a-f0-9-]{36}) ([a-z-]+) ([01]) (\d+)/.exec(last);
    if(status){
      samples=+status[4];
      if(mode==='poll' && status[2]==='watching' && status[3]==='0' && n<32){
        // Scripted decision to check again every 200 ms, not simulated inference.
        await sleep(200);
        return reply(res,id,`const s=await tools.computer_sense({action:'status',id:'${status[1]}'});text('STATUS '+s.id+' '+s.state+' '+Number(s.ready_now)+' '+s.frames);`);
      }
    }
    received=performance.now();return reply(res,id);
  });
  try{
    await mkdir(agent);await writeFile(path.join(agent,'computer-use-settings.json'),JSON.stringify({mode:'safe',escape:true}));
    await writeFile(path.join(agent,'settings.json'),JSON.stringify({retry:{enabled:false},cacheWarming:'off'}));
    server.listen(0,'127.0.0.1');await once(server,'listening');const addr=server.address();if(!addr||typeof addr==='string')throw Error('Missing port');
    url=`http://127.0.0.1:${addr.port}`;
    const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js');
    const c=client=new RpcClient({cwd,cliPath:cli,provider:'quick-test',model:'local',env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1',
      PI_COMPUTER_USE_PACE:'1',PI_COMPUTER_USE_HISTORY:'1',PI_COMPUTER_USE_STREAM:'serial',PI_OFFLINE:'1',QUICK_LOOPBACK:url+'/v1'},
      args:['--no-session','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-approve','-e','builtin:tool-search','-e','builtin:codemode',
        '-e',path.resolve('test/fixtures/quick-provider.ts'),'-e',path.resolve('src/index.ts'),'--tools','+codemode']});
    await c.start();expect((await c.getState()).model?.provider).toBe('quick-test');
    const notes:string[]=[];c.onEvent(event=>{
      const e=event as unknown as {type:string;method?:string;message?:string};
      if(e.type==='extension_ui_request' && e.method==='notify' && e.message)notes.push(e.message);
    });
    for(const item of [{kind:'setup',mode:'setup',delay:0},...cases,{kind:'close',mode:'close',delay:0}]){
      i++;({mode,kind,delay}=item);received=requests=serverAt=images=samples=0;last='';notes.length=0;
      const trial=kind!=='setup' && kind!=='close';
      if(trial){trigger('reset');await expect.poll(()=>ready,{timeout:3000,interval:10}).toBe(i);await sleep(90);}
      if(kind==='setup')opened=true;
      start=performance.now();const run=await c.promptAndWait('Observe the temporary local status chart only. No desktop input.',undefined,26000);
      const settled=Math.round(performance.now()-start);await sleep(70);
      for(const response of pending.splice(0))response.writeHead(204).end();
      const ends=run.filter(e=>e.type==='tool_execution_end') as unknown as {toolName:string;isError:boolean;result?:{details?:any;content?:{text?:string}[]}}[];
      stopped=ends.some(e=>e.result?.content?.some(t=>t.text?.includes('human_stop:')));
      const tools=ends.filter(e=>e.toolName.startsWith('computer_')).map(e=>e.toolName);
      if(ends.some(e=>e.toolName==='computer_delete' && e.result?.details?.metadata?.semanticAction?.status==='closed'))opened=false;
      const marks=journal.filter(v=>v.i===i),paint=marks[0]?.at;
      const legacy=['poll','wait'].includes(mode),report=legacy?undefined:ends.find(e=>e.toolName==='computer_sense')?.result?.details as WakeReport|undefined;
      if(trial && !stopped)await c.prompt('/computer-stats');
      const stats=notes.findLast(v=>v.startsWith('Computer run'))?.split('Visual waits: ')[1]?.split('Intervals')[0];
      const errors=ends.filter(e=>e.isError).map(e=>e.toolName);
      console.log('WAKE-RPC',JSON.stringify({i,browser,kind,mode,delay,requests,images,tools:tools.length,settled,errors,stopped,
        frames:legacy?samples:report?.frames,signal:legacy?(/watching 1 /.test(last)?1:0):report?.signal,stats,
        marks:marks.map(v=>[v.what,Math.round(v.at-serverAt)]),latency:paint&&received?Math.round(received-paint):null,report}));
      expect(stopped).toBe(false);expect(images).toBe(0);expect(journal.some(v=>v.what==='bad')).toBe(false);
      if(!trial){expect(errors).toEqual([]);expect(requests).toBe(2);if(kind==='close')expect(opened).toBe(false);continue;}
      expect(tools[0]).toBe('computer_read');expect(tools.slice(1).every(t=>t==='computer_sense')).toBe(true);
      expect(marks.map(v=>v.what)).toEqual(kind==='blink'?['green','return']:[kind==='noise'?'reset':['red','both','anchor'].includes(kind)?kind:'green']);
      expect(received).toBeGreaterThan(paint);
      if(legacy){expect(last).toMatch(/watching 1 /);expect(errors).toEqual([]);expect(requests).toBe(mode==='poll'?tools.length:2);continue;}
      expect(requests).toBe(2);expect(tools).toHaveLength(2);expect(stats).toContain('samples');expect(report?.effect).toBe('not-applied');
      if(['noise','anchor','both','blink'].includes(kind)){
        expect(report?.outcome).toBe(kind==='both'?'ambiguous':kind==='anchor'?'refused':'timed_out');
        expect(report?.signal).toBeUndefined();expect(errors).toContain('computer_sense');expect(last.includes('correct')).toBe(false);continue;
      }
      expect(errors).toEqual([]);expect(report?.outcome).toBe('observed');expect(report?.signal).toBe(kind==='red'?2:1);
      expect(report?.ocr_calls).toBe(kind==='ocr'?2:0);expect(report?.frames).toBeGreaterThanOrEqual(2);
      if(kind==='ocr')expect(last.includes('correct')).toBe(true);
      if(mode!=='event'||kind==='timer')expect(report?.page_wakes).toBe(0);
    }
  }finally{
    for(const response of pending.splice(0))response.end();
    if(client){if(opened && !stopped){i++;kind='close';requests=0;await client.promptAndWait('Release only the temporary fixture.',undefined,18000).catch(()=>undefined);}await client.stop();}
    server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:5});
  }
},165000);
