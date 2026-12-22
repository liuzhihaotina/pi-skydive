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

const enabled=process.platform==="win32"&&process.env.LIVE_MACHINE==="local"&&process.env.LIVE_SENSE_RPC==="1";
const channel=process.env.LIVE_SENSE_EDGE==="1"?"msedge":"chrome";
const quick=process.env.LIVE_SENSE_QUICK==="1";
const cases=process.env.LIVE_SENSE_STRESS==="1"?Array<string>(10).fill("stable"):quick?["blink","stable"]:["plain","blink","baseline","stable","move","modal","blink","stable","baseline","overlay",
  "reload","hover","plain","blink","baseline","stable","noise","replace","tab"];
// The server changes the screen *only during the second provider HTTP request*.
// Never use the journal or fixture control channel to make an input decision.
const fixture=`<!doctype html><meta charset="utf-8"><title>Private test chart</title>
<style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas><script>
 const canvas=document.querySelector('canvas'),g=canvas.getContext('2d'),w=canvas.width=innerWidth,h=canvas.height=innerHeight;
 const log=v=>fetch('/j'+location.pathname+'/'+v,{method:'POST'});
 const draw=(x,c)=>{g.fillStyle='#192F40';g.fillRect(0,0,w,h);g.fillStyle=c;g.fillRect(w*x,h*.29,w*.21,h*.22);g.fillStyle='#fff';g.font='28px sans-serif';g.fillText('Preview',w*(x+.025),h*.41)};
 draw(.18,'#525D69');let moved=false,flashed=false;
 const pipe=new EventSource('/changes'+location.pathname);
 pipe.onmessage=e=>{
  if(e.data==='blink'|| e.data==='plain'){flashed=true;draw(.18,'#32CD32');log('green');setTimeout(()=>{draw(.18,'#525D69');log('returned')},550)}
  if(e.data==='move'){draw(.65,'#525D69');moved=true;log('moved')}
  if(e.data==='reload'){log('reload').then(()=>location.reload())}
  if(e.data==='replace'){const other=canvas.cloneNode();other.getContext('2d').drawImage(canvas,0,0);other.onclick=()=>log('bad');canvas.replaceWith(other);log('replace')}
  if(e.data==='tab'){const child=window.open('about:blank','_blank');log(child?'tab':'blocked')}
  if(e.data==='hover'){canvas.onmousemove=()=>{draw(.65,'#525D69');moved=true;log('hover')}}
  if(e.data==='noise'){g.fillStyle='#fff';g.fillRect(w-12,10,1,1);log('noise')}
  if(e.data==='modal'){const d=document.createElement('dialog');d.textContent='Synthetic question';document.body.append(d);d.showModal();log('modal')}
  if(e.data==='overlay'){const el=document.createElement('a');el.style.cssText='position:absolute;inset:0;opacity:0';el.href='#wrong';el.onclick=()=>log('bad');document.body.append(el);log('overlay')}
 };
 canvas.onclick=e=>log(e.isTrusted&&!moved&&e.clientX>=.18*w&&e.clientX<.39*w&&e.clientY>.29*h&&e.clientY<.51*h?(flashed?'after-return':'hit'):'bad');
 </script>`;

// Test pages contain no accounts or user data. Only the mock server and temporary browser are used.
test.skipIf(!enabled)("Pi RPC: see a transient change during an outstanding provider call; no stale click",async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),"pi-sense-")),agent=path.join(cwd,"agent");
  const journal:{tag:string;ms:number}[]=[];
  const controls=new Map<string,(kind:string)=>void>();
  let index=0,url="",request=0,delayStart=0,delayEnd=0,cleanup=false,images=0;
  const close=`await tools.computer_session({action:'end'});await closeAll();text('Closed');`;
  const server=createServer(async(req,res)=>{
    const route=req.url??"";
    if(route.startsWith('/changes/')){
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});res.write(': ready\n\n');
      controls.set(route.split('/').at(-1)!,kind=>res.write('data: '+kind+'\n\n'));return;
    }
    if(route.startsWith('/j/')){journal.push({tag:route.slice(3),ms:performance.now()});res.writeHead(204).end();return;}
    if(route==='/v1/chat/completions'){
      let incoming='';for await(const chunk of req)incoming+=chunk;
      images+=(incoming.match(/data:image\//g)??[]).length;
      const n=++request,kind=cases[index],guarded=kind!=='plain'&&kind!=='baseline';
      let code:string|undefined;
      if(cleanup && n===1)code=close;
      else if(!cleanup && n===1)code=`
        await tools.computer_session({action:'begin',intent:'Observe one temporary test surface during a pause'});
        const start=await tools.computer_open({at:'computer:machine/local',browser:'${channel}',url:'${url}/${index}'});
        if(!start.window||start.outcome!=='observed')throw Error('Missing owned browser');
        const shot=await tools.computer_read({path:start.window,views:${guarded?"['page-image','sense']":"['page-image']"}});
        const note=body(shot),frame=/frame:[a-zA-Z0-9_-]+/.exec(note),size=/Image: (\\d+)x(\\d+)/.exec(note);
        if(!frame||!size||!note.includes('(safe)'))throw Error('Missing original frame');
        if(${guarded}&&!note.includes('Sense watching'))throw Error('Sensor not armed');
        const id=/Sense watching: ([a-f0-9-]+)/.exec(note)?.[1]??'none';
        text('PLAN ${index} '+start.window+' '+frame[0]+' '+Math.round(.28*size[1])+' '+Math.round(.39*size[2])+' '+id);`;
      else if(!cleanup && n===2){
        delayStart=performance.now();
        const m=Array.from(incoming.matchAll(/PLAN (\d+) (computer:[a-zA-Z0-9_/-]+) (frame:[a-zA-Z0-9_-]+) (\d+) (\d+) ([a-z0-9-]+)/g)).find(v=>Number(v[1])===index);
        if(m){
          controls.get(String(index))?.(kind);
          await sleep(1650);delayEnd=performance.now();
          const params={window:m[2],space:m[3],x:Number(m[4]),y:Number(m[5])};
          // A deliberately stale, previously generated plan tests enforcement, not a recommended recovery strategy.
          const check=kind==='move'?`const info=await tools.computer_sense({action:'status',id:'${m[6]}'});if(!info.stale||!info.frames)throw Error('Expected event history');`:'';
          code=check+`const r=await tools.computer_click(${JSON.stringify(params)});
            text('RECEIPT '+r.outcome+' '+(r.sense?.frames??0));`;
        }
      }else if(!cleanup && n===3)code=close;
      const delta=code?{tool_calls:[{index:0,id:'case'+index+'x'+n,type:'function',function:{name:'codemode',arguments:JSON.stringify({code:SCRIPT_HELPERS+code})}}]}:{content:'Fixture completed'};
      res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: '+JSON.stringify({id:'local'+n,object:'chat.completion.chunk',model:'local',choices:[{index:0,delta,finish_reason:code?'tool_calls':'stop'}]})+'\n\n');res.end('data: [DONE]\n\n');return;
    }
    if(!/^\/\d+$/.test(route)){res.writeHead(204).end();return;}
    res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});res.end(fixture);
  });
  let client:RpcClient|undefined,needsClose=false;
  try{
    await mkdir(agent);await writeFile(path.join(agent,'computer-use-settings.json'),JSON.stringify({mode:'safe',escape:true}));
    server.listen(0,'127.0.0.1');await once(server,'listening');const addr=server.address();if(!addr||typeof addr==='string')throw Error('No local port');
    url=`http://127.0.0.1:${addr.port}`;
    const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js');
    const c=client=new RpcClient({cwd,cliPath:cli,provider:'quick-test',model:'local',env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1',PI_OFFLINE:'1',QUICK_LOOPBACK:url+'/v1'},
      args:['--no-session','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-approve','-e','builtin:tool-search','-e','builtin:codemode','-e',path.resolve('test/fixtures/quick-provider.ts'),'-e',path.resolve('src/index.ts'),'--tools','+codemode']});
    await c.start();expect((await c.getState()).model?.provider).toBe('quick-test');
    for(const [i,kind] of cases.entries()){
      index=i;request=images=0;delayStart=delayEnd=0;needsClose=true;
      const launched=performance.now();
      const run=await c.promptAndWait('Check the synthetic chart only. One local preview click is authorized if still current.',undefined,55000);
      const settledMs=Math.round(performance.now()-launched);
      await sleep(80);
      const ended=run.filter(e=>e.type==='tool_execution_end') as unknown as {toolName:string;result?:{details?:{metadata?:{semanticAction?:any}};content?:{type:string;text?:string}[]};isError:boolean}[];
      const entry=(name:string)=>ended.find(e=>e.toolName===name)?.result?.details?.metadata?.semanticAction;
      const action=entry('computer_click');const gone=entry('computer_delete')?.status==='closed';
      if(gone)needsClose=false;
      const hits=journal.filter(v=>v.tag.startsWith(i+'/')).map(v=>({tag:v.tag.split('/')[1],afterRequestMs:Math.round(v.ms-delayStart)}));
      const hit=journal.find(v=>v.tag===i+'/hit');
      const responseToHitMs=hit?Math.round(hit.ms-delayEnd):undefined;
      console.log('SENSE-RPC',JSON.stringify({channel,i,kind,request,images,providerWait:Math.round(delayEnd-delayStart),responseToHitMs,settledMs,
        hits,tools:ended.map(e=>e.toolName),status:action?.status,sense:action?.sense,attempts:action?.action_attempts?.length??0,gone,
        expiredBeforeDispatchMs:/comparison expired before dispatch \((\d+) ms\)/.exec(action?.receipt??'')?.[1]}));
      expect(images).toBe(0);expect(request).toBe(4);expect(gone).toBe(true);
      expect(ended.filter(e=>e.toolName==='computer_click')).toHaveLength(1);
      const tags=hits.map(v=>v.tag);
      expect(tags).not.toContain('bad');
      if(kind==='plain'||kind==='blink'){
        expect(tags.slice(0,2)).toEqual(['green','returned']);expect(hits[1].afterRequestMs).toBeLessThan(delayEnd-delayStart);
      }
      if(kind==='plain'||kind==='baseline'){
        expect(tags).toEqual(kind==='plain'?['green','returned','after-return']:['hit']);
        expect(action?.status).toBe('delivered');expect(action?.sense).toBeUndefined();continue;
      }
      expect(action?.sense).toBeDefined();
      if(kind==='stable'){
        expect(tags).toEqual(['hit']);expect(action?.status).toBe('delivered');expect(action?.sense?.state).toBe('checked');
        expect(action?.sense?.provider_frames).toBeGreaterThan(0);expect(action.sense.identical_png).toBe(action.sense.frames);
        expect(action.sense.check_ms).toBeLessThanOrEqual(250);
      }else{
        expect(action?.status).toBe(kind==='hover'?'unknown':'refused');expect(tags).not.toContain('hit');expect(tags).not.toContain('after-return');
        if(!['overlay','hover','replace'].includes(kind))expect(action?.sense?.stale).toBe(true);
        if(kind==='noise')expect(action.sense.events).toHaveLength(0);
        if(kind==='move')expect(ended.filter(e=>e.toolName==='computer_sense')).toHaveLength(1);
        if(kind==='blink'){
          expect(action.sense.provider_frames).toBeGreaterThan(1);
          // A one-sample flash need not settle before returning.
          expect(action.sense.events.map((v:{kind:string})=>v.kind).filter((k:string)=>k!=='settled')).toEqual(['changed','returned']);
        }else expect(tags).toContain(kind==='move'?'moved':kind);
      }
    }
  }finally{
    if(client){
      if(needsClose){cleanup=true;request=0;await client.promptAndWait('Clean up local fixture.',undefined,16000).catch(()=>undefined);}
      await client.stop();
    }
    server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:6});
  }
},180000);
