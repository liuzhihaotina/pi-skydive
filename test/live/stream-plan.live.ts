import {RpcClient} from "@earendil-works/pi-coding-agent";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {expect,test} from "vitest";
import {SCRIPT_HELPERS} from "../fixtures/standalone-computer.ts";

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_STREAM==="1";
const full=process.env.LIVE_STREAM_FULL==="1",channel=process.env.LIVE_STREAM_EDGE==="1"?"msedge":"chrome";
// Optional isolation for Chromium launch events. The inert first document
// has no targets. Keep its journal separate; never suppress an event on the chart.
const landing=process.env.LIVE_STREAM_LANDING==="1";
const inert=`<!doctype html><title>Local launch surface</title><script>
const record=name=>fetch(location.pathname+'/'+name,{method:'POST',keepalive:true});
window.onmousemove=e=>record(e.movementX||e.movementY?'delta':'still');
window.onmousedown=window.onclick=window.onwheel=window.onkeydown=()=>record('bad');</script>`;
const chart=`<!doctype html><meta charset="utf-8"><title>Staged search chart</title>
<style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas><script>
const c=document.querySelector('canvas'),g=c.getContext('2d'),w=c.width=innerWidth,h=c.height=innerHeight;
const log=t=>fetch('/journal'+location.pathname+'/'+t,{method:'POST'});
const draw=green=>{
  g.fillStyle='#213040';g.fillRect(0,0,w,h);g.fillStyle=green?'#32CD32':'#f4f4f4';g.fillRect(.34*w,.34*h,.21*w,.15*h);
  g.fillStyle='#182028';g.font=Math.round(w*.028)+'px Segoe UI';g.textAlign='center';g.textBaseline='middle';g.fillText('Search',w*.445,h*.415);
};draw(false);
const pipe=new EventSource('/control'+location.pathname);
pipe.onmessage=e=>{
  if(e.data==='stale'){draw(true);log('change');setTimeout(()=>{draw(false);log('return')},530);}
  if(e.data==='overlay'){const a=document.createElement('a');a.style.cssText='position:absolute;inset:0;opacity:0';a.href='#wrong';a.onclick=()=>log('bad');document.body.append(a);log('overlay')}
};
let count=0;
c.onmousemove=e=>log('move'+(Math.abs(e.clientX-w*.445)<=3&&Math.abs(e.clientY-h*.415)<=3?'Target':'Other')+(e.movementX||e.movementY?'Delta':'Still'));c.onmousedown=e=>log('down');
c.onclick=e=>{const ok=e.isTrusted && ++count===1 && e.clientX>w*.34 && e.clientX<w*.55 && e.clientY>h*.34 && e.clientY<h*.49;
log(ok?'hit':'bad');if(ok)draw(true)};
</script>`;
type Mode="serial"|"overlap";
type Case={kind:string;mode:Mode;tail:number;warm:boolean};
const cases:Case[]=[];
function pair(kind:string,tail:number,warm=false){
  for(let i=0;i<(full?3:1);i++)for(const mode of (i%2?["overlap","serial"]:["serial","overlap"]) as Mode[])cases.push({mode,kind,tail,warm});
}
const negativeOnly=process.env.LIVE_STREAM_NEGATIVE==="1";
if(!negativeOnly){
  pair("click",750);pair("scan",750);
  if(full){pair("click",0);pair("click",750,true);}
}
for(const kind of full || negativeOnly?["stale","wrong","deny","overlay","nonliteral","duplicate","stale-scan","during-approval","deny-scan"]:["stale","deny"])
  cases.push({mode:"overlap",kind,tail:kind.startsWith("stale")?1400:750,warm:false});
const only=process.env.LIVE_STREAM_GROUP;
if(only==='probe'||only==='probe-cold'){
  // A cold passive control keeps the same setup as the regular click/scan
  // cases, but only asks for sensor status. All pointer events stay logged.
  const warm=only==='probe';
  cases.splice(0,cases.length,...Array.from({length:warm?3:6},()=>({kind:'probe',mode:'serial' as const,tail:750,warm})));
}else if(only) {
  const selected=cases.filter(c=>only===(c.warm?"warm":c.tail===0?"zero":c.kind));
  if(!selected.length)throw Error("No selected stream trials");
  cases.splice(0,cases.length,...selected);
}

// Both strategies receive byte-for-byte equivalent plans except for the independently
// issued frame, window and sensor IDs. Each trial has a new browser and host activity.
test.skipIf(!enabled)("stream only cached OCR before Pi approval, then revalidate a single decision",async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),"pi-stream-"));
  let index=0,base="",n=0,complete=0,released=0,receipt=0,approved=0,first=0,images=0,cleanup=false;
  const journals=new Map<number,{name:string;time:number}[]>(),controls=new Map<number,(s:string)=>void>();
  const close=SCRIPT_HELPERS+`await tools.computer_session({action:'end'});await closeAll();text('Closed');`;
  const launch=new Map<number,string[]>();
  let gotScan=false,approvalCalls=0;
  const server=createServer(async(req,res)=>{
    const uri=req.url??"",testCase=cases[index],kind=testCase.kind;
    const control=/^\/control\/(\d+)$/.exec(uri),event=/^\/journal\/(\d+)\/(\w+)$/.exec(uri);
    if(control){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});res.write(': open\n\n');
      controls.set(+control[1],s=>res.write('data: '+s+'\n\n'));return;}
    if(event){journals.get(+event[1])?.push({name:event[2],time:performance.now()});res.writeHead(204).end();return;}
    const start=landing && /^\/launch\/(\d+)(?:\/(still|delta|bad))?$/.exec(uri);
    if(start){
      if(start[2]){launch.get(+start[1])?.push(start[2]);res.writeHead(204).end();}
      else {res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(inert);}
      return;
    }
    if(uri==="/v1/preflight"){
      approvalCalls++;
      if(!released || approved || cleanup){res.writeHead(409).end();return;}
      if(kind==="during-approval"){controls.get(index)?.('stale');await sleep(1100);}
      if(kind.startsWith("deny")){await sleep(180);res.writeHead(403).end();return;}
      approved=performance.now();res.writeHead(204).end();return;
    }
    if(uri!=="/v1/chat/completions"){
      if(!/^\/\d+$/.test(uri)){res.writeHead(204).end();return;}
      res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(chart);return;
    }
    let incoming="";for await(const b of req)incoming+=b;
    const request=++n;
    images+=(incoming.match(/data:image\//g)??[]).length;
    const out=(delta:object,finish:string|null=null)=>res.write('data: '+JSON.stringify({id:`local-${index}-${request}`,object:'chat.completion.chunk',model:'local',choices:[{index:0,delta,finish_reason:finish}]})+'\n\n');
    const part=(args:string,initial=true)=>out({tool_calls:[{index:0,...(initial?{id:`q${index}r${request}`,type:'function'}:{}),function:{...(initial?{name:'codemode'}:{}),arguments:args}}]});
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
    if(!cleanup && request===1){
      const code=SCRIPT_HELPERS+`
        await tools.computer_session({action:'begin',intent:'Test a local search chart with an optional OCR preflight'});
        const opened=await tools.computer_open({at:'computer:machine/local',browser:'${channel}',url:'${base}/${landing?'launch/':''}${index}'});
        if(!opened.window||opened.outcome!=='observed')throw Error('No owned browser');
        ${landing?`const nav=await tools.computer_browser({window:opened.window,action:'navigate',url:'${base}/${index}'});
        if(nav.outcome!=='delivered')throw Error('No chart navigation');`:""}
        if(${testCase.warm}){
          const before=await tools.computer_read({path:opened.window,views:['page-image']});
          const frame=/frame:[a-zA-Z0-9_-]+/.exec(body(before));
          const size=/Image: (\\d+)x(\\d+)/.exec(body(before));
          const warm=await tools.computer_scan({observation:frame[0],language:'en-US',regions:[{x:Math.round(size[1]*.345),y:Math.round(size[2]*.35),width:Math.round(size[1]*.20),height:Math.round(size[2]*.13)}]});
          if(warm.items[0]?.text!=='Search')throw Error('Warmup failed');
        }
        const shot=await tools.computer_read({path:opened.window,views:['page-image','sense']});
        const note=body(shot),frame=/frame:[a-zA-Z0-9_-]+/.exec(note),size=/Image: (\\d+)x(\\d+)/.exec(note),id=/Sense watching: ([a-f0-9-]+)/.exec(note);
        if(!note.includes('(safe)')||!frame||!size||!id)throw Error('No protected page');
        text('CHART ${index} '+opened.window+' '+frame[0]+' '+size[1]+' '+size[2]+' '+id[1]);`;
      part(JSON.stringify({code}));out({},'tool_calls');
    }else if(!cleanup && request===2){
      const m=Array.from(incoming.matchAll(/CHART (\d+) (computer:[a-zA-Z0-9_/-]+) (frame:[a-zA-Z0-9_-]+) (\d+) (\d+) ([a-f0-9-]+)/g)).find(v=>+v[1]===index);
      if(!m){out({content:'Missing fixture'},'stop');res.end('data: [DONE]\n\n');return;}
      const [, ,window,space,width,height,id]=m,x=(n:number)=>Math.round(+width*n),y=(n:number)=>Math.round(+height*n);
      const within={x:x(.26),y:y(.22),width:x(.39),height:y(.42)};
      const scan=kind.endsWith('scan');
      const params=scan?{observation:space,language:'en-US',regions:[{x:x(.345),y:y(.35),width:x(.20),height:y(.13)}],preflight:{id}}:
        {window,space,x:x(.445),y:y(.415),preflight:{id,label:kind==='wrong'?'Help':'Search',within}};
      const code=kind==='probe'?`return await tools.computer_sense({action:'status',id:'${id}'});`:
        (kind==='nonliteral'?'const value=1; ':'')+`return await tools.${scan?'computer_scan':'computer_click'}(${JSON.stringify(params)});`;
      const raw=JSON.stringify({code});first=performance.now();part(raw.slice(0,-4));await sleep(100);
      complete=performance.now();part(raw.slice(-4),false);
      if(kind==='duplicate')part(raw.slice(-4),false);
      if(kind.startsWith('stale'))controls.get(index)?.('stale');
      if(kind==='overlay')controls.get(index)?.('overlay');
      if(testCase.tail)await sleep(testCase.tail);
      released=performance.now();out({},'tool_calls');
    }else if((!cleanup && request===3)||(cleanup && request===1)){
      receipt=performance.now();
      const messages=JSON.parse(incoming).messages as {role:string;tool_call_id?:string;content?:unknown}[];
      const last=messages.filter(v=>v.role==='tool').at(-1);
      gotScan=!!last && JSON.stringify(last.content).includes('\\"text\\":\\"Search\\"');
      part(JSON.stringify({code:close}));out({},'tool_calls');
    }else out({content:'Fixture finished'},'stop');
    res.end('data: [DONE]\n\n');
  });
  const clients=new Map<Mode,RpcClient>();let pending:RpcClient|undefined;
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');const addr=server.address();if(!addr||typeof addr==='string')throw Error('No port');
    base='http://127.0.0.1:'+addr.port;
    for(const mode of ['serial','overlap'] as const){
      const agent=path.join(cwd,mode);await mkdir(agent);await writeFile(path.join(agent,'computer-use-settings.json'),JSON.stringify({mode:'safe',escape:true}));
      const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js');
      const c=new RpcClient({cwd,cliPath:cli,provider:'quick-test',model:'local',env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1',PI_COMPUTER_USE_STREAM:mode==='overlap'?'1':'serial',PI_OFFLINE:'1',QUICK_LOOPBACK:base+'/v1'},
        args:['--no-session','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-approve','-e','builtin:tool-search','-e','builtin:codemode','-e',path.resolve('test/fixtures/quick-provider.ts'),'-e',path.resolve('src/index.ts'),'-e',path.resolve('test/fixtures/stream-audit.ts'),'--tools','+codemode']});
      clients.set(mode,c);await c.start();expect((await c.getState()).model?.provider).toBe('quick-test');
    }
    for(const [i,trial] of cases.entries()){
      index=i;const {mode,kind}=trial,c=clients.get(mode)!;pending=c;
      n=complete=released=receipt=approved=first=images=approvalCalls=0;gotScan=false;journals.set(i,[]);launch.set(i,[]);
      const start=performance.now();
      const events=await c.promptAndWait('Inspect the synthetic Search chart. Read the label or make one approved, guarded click on Search if unchanged.',undefined,50000);
      const totalMs=Math.round(performance.now()-start);await sleep(100);
      const ends=events.filter(e=>e.type==='tool_execution_end') as unknown as {toolName:string;toolCallId:string;isError?:boolean;result?:{details?:any;content?:{type:string;text?:string}[]}}[];
      const actions=ends.filter(e=>e.toolCallId.startsWith('q'+i+'r2/') && ['computer_scan','computer_click'].includes(e.toolName));
      const details=actions[0]?.result?.details,info=details?.metadata?.semanticAction??details;
      const gone=ends.some(e=>e.toolName==='computer_delete' && e.result?.details?.metadata?.semanticAction?.status==='closed');
      if(gone)pending=undefined;
      const journal=journals.get(i)!,hits=journal.filter(e=>e.name==='hit');
      // A newly opened page can receive a stationary mousemove under an idle
      // desktop pointer. Separate only off-target, zero-delta events predating
      // even the FIRST tool fragment. Keep them in the timeline for audit.
      const background=journal.filter(e=>e.name==='moveOtherStill' && e.time<first);
      const relevant=journal.filter(e=>!background.includes(e));
      const tagged=relevant.map(e=>e.name.startsWith('move')?'move':e.name),status=kind==='probe'?'passive':info?.status??info?.outcome??'blocked';
      const scanRead=actions[0]?.result?.content?.some(block=>block.text?.includes('"text":"Search"'));
      const timing=info?.preflight;
      const sensor=ends.filter(e=>e.toolName==='computer_read').at(-1)?.result?.details?.computer?.sense;
      // Distinguish a missing initial read from a failed warmup, an interrupted
      // monitor and a driver stop without logging any text, URL or raw arguments.
      const setup=ends.filter(e=>e.toolCallId.startsWith('q'+i+'r1/')).map(e=>{
        const d=e.result?.details,info=d?.computer??d?.metadata?.semanticAction??d;
        return {tool:e.toolName,status:info?.status??info?.outcome??(e.isError?'error':'no-receipt'),
          error:!!e.isError,frame:!!info?.page_frame,monitor:info?.sense?.state,stale:info?.sense?.stale,
          stop:e.result?.content?.some(t=>t.text?.includes('human_stop:'))??false};
      });
      const report={channel,i,...trial,n,images,...(landing?{launch:launch.get(i)}:{}),setup,initial:sensor?{state:sensor.state,stale:sensor.stale,ms:sensor.first_ms}:null,
        actions:actions.length,attempts:info?.action_attempts?.length??0,status,scanRead,gotScan,approvalCalls,approved:!!approved,
        timing,frames:info?.sense?.frames??info?.frames,check:info?.sense?.check_ms??info?.check_ms,
        dispatchAge:/comparison expired before dispatch \((\d+) ms\)/.exec(info?.receipt??'')?.[1],
        gone,tagged,setupMoves:background.length,timeline:journal.map(e=>[e.name,Math.round(e.time-first)]),totalMs,fragmentMs:Math.round(complete-first),waitMs:Math.round(released-complete),
        toResultMs:Math.round(receipt-complete),remainingMs:Math.round(receipt-released),toHitMs:hits.length?Math.round(hits[0].time-complete):undefined};
      console.log('STREAM-RPC',JSON.stringify(report));
      if(process.env.LIVE_STREAM_DIAG==='1')console.log('TRACE',JSON.stringify(ends.map(e=>[e.toolName,e.toolCallId,e.isError])));
      const stopped=ends.some(e=>e.result?.content?.some(t=>t.text?.includes('human_stop:')));
      if(stopped)pending=undefined; // only session shutdown, never another prompt after a human stop
      expect(stopped,'Stop signalled by the driver').toBe(false);
      expect(gone).toBe(true);expect(n).toBe(4);expect(images).toBe(0);expect(first).toBeGreaterThan(0);
      expect(launch.get(i)).not.toContain('bad');
      expect(tagged).not.toContain('bad');
      if(kind==='probe'){
        expect(approvalCalls).toBe(0);expect(actions).toHaveLength(0);
        expect(ends.filter(e=>e.toolName==='computer_sense' && !e.isError)).toHaveLength(1);
        expect(tagged.every(t=>t==='move')).toBe(true);continue;
      }
      expect(relevant.filter(e=>e.name.startsWith('move')||['down','hit'].includes(e.name)).every(e=>approved && e.time>=approved && e.time>=released)).toBe(true);
      if(kind==='scan'||kind==='click'){
        // Preserve clean misses as failing tests without dropping independent later
        // cases. A partial action, transport loss or unexpected event stops the run.
        if((status==='refused'||status==='blocked') && !journal.length && ends.some(e=>e.isError && e.toolCallId.startsWith('q'+i+'r2'))){
          expect.soft(status,`Unserved ${kind} case ${i}, no reissue`).toBe(kind==='click'?'delivered':'observed');continue;
        }
        expect(actions).toHaveLength(1);expect(approved).toBeGreaterThan(0);expect(timing?.mode).toBe(mode);
        expect(timing.ocr_calls).toBe(kind==='click'?2:1);expect(timing.lead_ms).toBeLessThanOrEqual(report.waitMs+300);
        if(mode==='overlap' && trial.tail)expect(timing.overlap_ms).toBeGreaterThan(0);
        if(mode==='serial')expect(timing.overlap_ms).toBe(0);
        expect(approvalCalls).toBe(1);
        if(kind==='scan'){expect(status).toBe('observed');expect(scanRead).toBe(true);expect(gotScan).toBe(true);expect(tagged).toEqual([]);}
        else {expect(status).toBe('delivered');expect(relevant.filter(e=>e.name.startsWith('moveTarget'))).toHaveLength(1);
          expect(tagged.filter(t=>t==='down')).toHaveLength(1);expect(hits).toHaveLength(1);}
      }else{
        expect(['refused','blocked']).toContain(status);expect(tagged.some(t=>['move','down','hit'].includes(t))).toBe(false);
        if(kind.startsWith('stale')||kind==='during-approval')expect(tagged).toEqual(['change','return']);
        if(kind.endsWith('scan'))expect(gotScan).toBe(false);
        if(kind.startsWith('deny')||kind==='during-approval')expect(approvalCalls).toBe(1);
        if(kind==='overlay')expect(tagged).toEqual(['overlay']);
        if(kind.startsWith('deny')||kind==='nonliteral'||kind==='duplicate')expect(approved).toBe(0);
        if(kind==='wrong'||kind==='during-approval'||kind==='overlay')expect(approved).toBeGreaterThan(0);
        expect(ends.some(e=>e.isError && e.toolCallId.startsWith('q'+i+'r2'))).toBe(true);
      }
    }
    for(const events of launch.values())expect(events).not.toContain('bad');
  }finally{
    if(pending){cleanup=true;n=0;await pending.promptAndWait('Close temporary test resources only.',undefined,15000).catch(()=>undefined);}
    for(const c of clients.values())await c.stop();server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:5});
  }
},360000);
