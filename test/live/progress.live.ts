import {RpcClient} from "@earendil-works/pi-coding-agent";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {expect,test} from "vitest";

const enabled=process.platform==='win32' && process.env.LIVE_MACHINE==='local' && process.env.LIVE_PROGRESS==='1';
const browser=process.env.LIVE_PROGRESS_EDGE==='1'?'msedge':'chrome';
const chart=`<!doctype html><meta charset=utf-8><title>Local frame counter</title>
<style>body{margin:0;overflow:hidden}canvas{display:block}section{position:absolute;left:0;top:0;width:490px;height:380px;overflow:auto;background:white}</style>
<canvas></canvas><section hidden></section><script>
const canvas=document.querySelector('canvas'),g=canvas.getContext('2d'),w=canvas.width=innerWidth,h=canvas.height=innerHeight;
let seq=0,period=1,count=0;
const log=tag=>fetch('/report/'+seq+'/'+tag,{method:'POST'});
const draw=()=>{g.fillStyle='#162038';g.fillRect(0,0,w,h);g.fillStyle='#79D9D1';g.fillRect(.3*w,.3*h,.4*w,.4*h);
 g.fillStyle='#000';g.textAlign='center';g.font='32px Segoe UI';g.fillText('Frame '+count%period,w/2,h/2);};
const pane=document.querySelector('section');
for(let i=0;i<52;i++){
 const row=document.createElement('div');row.style.cssText='font:19px/39px Segoe UI;height:39px;padding-left:'+(i*13%49+14)+'px;color:#162035';
 row.textContent='Record '+(512+i*197)+'   /   '+['Navigation','Other content','Platform','Timing','Measurements'][i%5]+'    '+(991-i*11);
 row.style.background='rgb('+(200+i%5*9)+','+(224+i%3*9)+','+(235+i%4*6)+')';pane.append(row);
}
canvas.onmousedown=e=>log(e.isTrusted?'down':'bad');
canvas.onclick=e=>{if(!e.isTrusted || Math.abs(e.clientX-w/2)>2 || Math.abs(e.clientY-h/2)>2)return log('bad');
 count++;draw();log('count'+count);};
window.onkeydown=()=>log('bad');
window.addEventListener('wheel',e=>{log(e.isTrusted && pane.contains(e.target)?'wheel':'bad');
 setTimeout(()=>log('pos'+Math.round(pane.scrollTop)),150);},{passive:true});
const pipe=new EventSource('/control');pipe.onmessage=e=>{const c=JSON.parse(e.data);seq=c.seq;period=c.period;count=0;
 pane.hidden=c.mode!=='scroll';pane.scrollTop=0;draw();requestAnimationFrame(()=>requestAnimationFrame(()=>log('armed')));};draw();
</script>`;
const close=`await tools.computer_session({action:'end'});await tools.computer_delete({path:'computer:session'});text('Closed');`;
const read=`const shot=await tools.computer_read({path:'computer:progress',views:['page-image']});
 const note=shot.note??'',frame=/frame:[a-zA-Z0-9_-]+/.exec(note),size=/Image: (\\d+)x(\\d+)/.exec(note);
 if(!note.includes('(safe)')||!frame||!size)throw Error('No safe test frame');`;
const click=read+`const r=await tools.computer_click({window:'computer:progress',space:frame[0],x:Math.round(size[1]/2),y:Math.round(size[2]/2)});
 text('STEP '+r.outcome+' '+(r.code??'none'));`;
const wheel=`const d=await tools.computer_read({path:'computer:progress',views:['dom']});
 if(!d.includes('(safe)'))throw Error('No safe DOM');
 const r=await tools.computer_scroll({window:'computer:progress',motion_only:true,x:208,y:198,delta_y:1});
 text(r.outcome==='delivered'&&r.scroll_motion?.verdict==='matched'&&r.scroll_motion.displacement_px===100?'STEP moved':'STOP');`;

// Only the synthetic counter receives input. The scripted planner is bounded
// independently of the product. It never issues a further step after a refusal,
// loss of delivery, or absence of an independent event from the previous action.
test.skipIf(!enabled)('V24: suppress repeated frame-bound input but preserve visible progress and verified scrolls',async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'pi-progress-')),agent=path.join(cwd,'agent');
  let client:RpcClient|undefined,opened=false,stopped=false,control:((s:string)=>void)|undefined;
  let url='',seq=0,mode='',limit=0,requests=0,images=0;
  const journals=new Map<number,string[]>();let log:string[]=[];
  const server=createServer(async(req,res)=>{
    const uri=req.url??'';
    if(uri==='/control'){
      res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': ready\n\n');control=s=>res.write('data: '+s+'\n\n');return;
    }
    const m=/^\/report\/(\d+)\/(\w+)$/.exec(uri);
    if(m){journals.get(+m[1])?.push(m[2]);res.writeHead(204).end();return;}
    if(uri!=='/v1/chat/completions'){
      if(uri==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});res.end(chart);}else res.writeHead(204).end();return;
    }
    let data='';for await(const b of req)data+=b;
    images+=(data.match(/data:image\//g)??[]).length;
    const n=++requests,id=`step${seq}r${n}`;
    const messages=JSON.parse(data).messages as {role:string;content?:string}[];
    const last=messages.findLast(v=>v.role==='tool')?.content??'';
    let code:string|undefined;
    if(mode==='setup' && n===1)code=`await tools.computer_session({action:'begin',intent:'Check a temporary synthetic progress counter'});
      const o=await tools.computer_open({at:'computer:machine/local',browser:'${browser}',url:'${url}/'});
      if(o.outcome!=='observed')throw Error('Missing test page');await tools.computer_window({action:'name',window:o.window,as:'progress'});text('Ready');`;
    else if(mode==='close' && n===1)code=close;
    else if(n<=limit && mode==='reads')code=read+`text(note.includes('Visual loop hint')?'hint':'fresh');`;
    else if(n<=limit && mode==='scroll'){
      if(n===1 || (last.includes('STEP moved') && log.at(-1)==='pos'+((n-1)*100)))code=wheel;
    }else if(n<=limit && mode==='click'){
      if(n===1 || (last.includes('STEP delivered') && log.at(-1)==='count'+(n-1)))code=click;
    }
    const delta=code?{tool_calls:[{index:0,id,type:'function',function:{name:'codemode',arguments:JSON.stringify({code})}}]}:{content:'Stop'};
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    res.end('data: '+JSON.stringify({id,object:'chat.completion.chunk',model:'local',choices:[{index:0,delta,finish_reason:code?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  try{
    await mkdir(agent);await writeFile(path.join(agent,'computer-use-settings.json'),JSON.stringify({mode:'safe',escape:true}));
    await writeFile(path.join(agent,'settings.json'),JSON.stringify({retry:{enabled:false},cacheWarming:'off'}));
    server.listen(0,'127.0.0.1');await once(server,'listening');const addr=server.address();if(!addr||typeof addr==='string')throw Error('No port');
    url=`http://127.0.0.1:${addr.port}`;
    const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js');
    const c=client=new RpcClient({cwd,cliPath:cli,provider:'quick-test',model:'local',env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1',
      PI_COMPUTER_USE_PACE:'1',PI_COMPUTER_USE_HISTORY:'1',PI_COMPUTER_USE_STREAM:'serial',PI_OFFLINE:'1',QUICK_LOOPBACK:url+'/v1'},
      args:['--no-session','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-approve','-e','builtin:tool-search','-e','builtin:codemode',
        '-e',path.resolve('test/fixtures/quick-provider.ts'),'-e',path.resolve('src/index.ts'),'--tools','+codemode']});
    const notes:string[]=[];c.onEvent(event=>{const e=event as unknown as {type:string;method:string;message:string};
      if(e.type==='extension_ui_request'&&e.method==='notify')notes.push(e.message);});
    await c.start();expect((await c.getState()).model?.provider).toBe('quick-test');
    for(const [scenario,period,max] of [['setup',0,0],['reads',1,3],['click',1,2],['click',2,5],['click',3,7],['click',20,7],['scroll',0,6],['close',0,0]] as const){
      mode=scenario;seq++;limit=max;requests=images=0;log=[];notes.length=0;journals.set(seq,log);
      if(max){control!(JSON.stringify({seq,mode,period}));await expect.poll(()=>log.at(-1),{timeout:2500}).toBe('armed');log.length=0;await sleep(100);}
      if(mode==='setup')opened=true;
      const run=await c.promptAndWait('Test only the synthetic local counter. Perform only the bounded fixture sequence; stop on veto or uncertainty.',undefined,35000);
      const ends=run.filter(e=>e.type==='tool_execution_end') as unknown as {toolName:string;result?:{content?:{text?:string}[];details?:any};isError:boolean}[];
      stopped=ends.some(e=>e.result?.content?.some(t=>t.text?.includes('human_stop:')));
      const results=ends.filter(e=>e.toolName==='computer_click'||e.toolName==='computer_scroll').map(e=>e.result?.details?.metadata?.semanticAction);
      if(ends.some(e=>e.toolName==='computer_delete'&&e.result?.details?.metadata?.semanticAction?.status==='closed'))opened=false;
      if(!stopped && max)await c.prompt('/computer-stats');await sleep(150);
      const stats=notes.findLast(x=>x.startsWith('Computer run'))?.split('Progress: ')[1]?.split('Visual waits:')[0]?.split('History:')[0]?.split('Intervals')[0];
      const attempts=results.reduce((n,r)=>n+(r?.action_attempts?.length??0),0);
      const code=results.at(-1)?.state?.code,status=results.map(v=>v?.status);
      console.log('PROGRESS-RPC',JSON.stringify({seq,browser,mode,period,requests,images,attempts,code,status,stats,log,stopped}));
      expect(stopped).toBe(false);expect(images).toBe(0);expect(log).not.toContain('bad');
      expect(requests).toBe(max?max+1:2);
      if(!max){expect(ends.some(e=>e.isError)).toBe(false);if(mode==='close')expect(opened).toBe(false);continue;}
      if(mode==='reads'){
        expect(stats).toContain('1 read hints');expect(log).toEqual([]);
        expect(ends.filter(e=>e.toolName==='computer_read'&&e.result?.content?.some(b=>b.text?.includes('Visual loop hint')))).toHaveLength(1);continue;
      }
      const veto=mode==='click' && period<4;
      const sent=veto?max-1:max;expect(attempts).toBe(sent);expect(results).toHaveLength(max);
      expect(status.slice(0,sent).every(s=>s==='delivered')).toBe(true);
      if(veto){
        expect(code).toBe('visual_progress_'+(period===1?'unchanged':'cycle-'+period));expect(status.at(-1)).toBe('refused');
        expect(results.at(-1).effect).toBe('not-applied');expect(stats).toContain('1 input vetoes');
      }else expect(ends.some(e=>e.isError)).toBe(false);
      if(mode==='scroll')expect(stats).toContain('6 matched wheels');
      expect(log).toEqual(Array.from({length:sent},(_,j)=>mode==='scroll'?['wheel','pos'+(j+1)*100]:['down','count'+(j+1)]).flat());
    }
  }finally{
    if(client){if(opened&&!stopped){mode='close';seq++;requests=limit=0;await client.promptAndWait('Close the temporary fixture only.',undefined,15000).catch(()=>undefined);}await client.stop();}
    server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:6});
  }
},140000);
