import {RpcClient} from "@earendil-works/pi-coding-agent";
import {createServer,type ServerResponse} from "node:http";
import {once} from "node:events";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {expect,test} from "vitest";
import {createHash} from "node:crypto";
import {checkHistory} from "../fixtures/history-audit.ts";

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_PACE==="1";
const full=process.env.LIVE_PACE_FULL==="1",browser=process.env.LIVE_PACE_EDGE==="1"?"msedge":"chrome";
const wire=process.env.LIVE_PACE_WIRE??"completions";
const policy=process.env.LIVE_HISTORY;
const dynamic=!!policy && process.env.LIVE_HISTORY_SCENE==="1";
const images=!!policy || process.env.LIVE_PACE_IMAGES==="1";
const samples=[1,1,2,3,4,4,5,6];
const sha=(data:string)=>createHash("sha256").update(data).digest("hex");
const chart=`<!doctype html><meta charset=utf-8><title>Local pace test</title>
<style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas><script>
const c=document.querySelector('canvas'),g=c.getContext('2d'),w=c.width=innerWidth,h=c.height=innerHeight;
const log=tag=>fetch('/record/'+tag,{method:'POST'});
const draw=green=>{g.fillStyle='#213040';g.fillRect(0,0,w,h);
  g.fillStyle='white';g.fillRect(.025*w,.03*h,.12*w,.08*h);g.fillStyle='black';g.fillRect(.025*w,.03*h,.06*w,.08*h);
  g.fillStyle=green?'#32CD32':'#f4f4f4';g.fillRect(.34*w,.34*h,.21*w,.15*h);
  g.fillStyle='#182028';g.font=Math.round(w*.028)+'px Segoe UI';g.textAlign='center';g.textBaseline='middle';g.fillText('Search',w*.445,h*.415)};
draw(false);const pipe=new EventSource('/control');pipe.onmessage=e=>{
  if(/^frame[1-6]$/.test(e.data)){
    draw(false);g.fillStyle='#fff';g.fillRect(40,112,144,62);g.fillStyle='#162128';g.fillText('Row '+e.data[5],112,143);
    requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/ready/'+e.data)));
    return;
  }
  draw(true);log('green');setTimeout(()=>{draw(false);log('restored')},470)};
c.onmousedown=()=>log('down');c.onclick=e=>log(e.isTrusted && e.clientX>.34*w && e.clientX<.55*w && e.clientY>.34*h && e.clientY<.49*h?'hit':'bad');
c.onwheel=c.onkeydown=()=>log('bad');</script>`;
const close=`await tools.computer_session({action:'end'});await tools.computer_delete({path:'computer:session'});text('Closed');`;
const target='computer:pacepanel';
const cases=dynamic?samples.map(()=>'scan'):full?['ordinary','unmarked','off','scan','scan','off','off','scan','locate','list','click','wrong','budget','denied','mutate','stale','ordinary']:
  ['ordinary','scan','click','wrong','ordinary'];
// Real Pi serializers, hooks, nested tools, local OCR and browser. A scripted
// SSE reply exercises the wire format, not a model's planning or token speed.
function reply(res:ServerResponse,id:string,code?:string){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
  const args=JSON.stringify({code});
  const emit=(data:object)=>res.write('data: '+JSON.stringify(data)+'\n\n');
  if(wire==='completions'){
    const delta=code?{tool_calls:[{index:0,id,type:'function',function:{name:'codemode',arguments:args}}]}:{content:'Finished.'};
    emit({id,object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:code?'tool_calls':'stop'}]});
  }else{
    const response={id:'resp_'+id,model:'fixture',object:'response'};
    emit({type:'response.created',response:{...response,status:'in_progress'}});
    const item=code?{id:'fc_'+id,type:'function_call',name:'codemode',call_id:id,arguments:args,status:'completed'}:
      {id:'msg_'+id,type:'message',role:'assistant',content:[{type:'output_text',text:'Finished.',annotations:[]}],status:'completed'};
    emit({type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',...(code?{arguments:''}:{content:[]})}});
    if(code)emit({type:'response.function_call_arguments.delta',output_index:0,item_id:item.id,delta:args});
    else emit({type:'response.output_text.delta',output_index:0,content_index:0,item_id:item.id,delta:'Finished.'});
    emit({type:'response.output_item.done',output_index:0,item});
    emit({type:'response.completed',response:{...response,status:'completed',output:[item]}});
  }
  res.end('data: [DONE]\n\n');
}

test.skipIf(!enabled)("V21: one low effort visual decision, then the original effort, even on rejection",async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'pi-pace-')),agent=path.join(cwd,'agent');
  let client:RpcClient|undefined,opened=false,stop=false,control:((event?:string)=>void)|undefined,base='',kind='setup',seq=0,gates=0;
  let efforts:string[]=[],updates:string[][]=[],journal:string[]=[],seenResult=false,stepStart=0,stepEnd=0;
  // Count inline images at the loopback provider. Never log the body or the image.
  let counts:number[]=[],bytes:number[]=[],sent=0,repeats:number[]=[],patches:number[]=[],first=0,ready='',saved:any[]=[];
  const pins=new Set<string>(),latest=new Map<string,string>();
  if(policy && !["off","exact","compact"].includes(policy))throw Error("Unknown history mode");
  const server=createServer(async(req,res)=>{
    if(req.url?.startsWith('/ready/')){ready=req.url.slice(7);res.writeHead(204).end();return;}
    if(req.url==='/control'){
      res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': active\n\n');control=(event='change')=>{res.write('data: '+event+'\n\n');};return;
    }
    if(req.url?.startsWith('/record/')){journal.push(req.url.slice(8));res.writeHead(204).end();return;}
    if(req.url==='/v1/gate'){gates++;res.writeHead(kind==='denied'?403:kind==='mutate'?202:204).end();return;}
    if(req.url!=='/v1/chat/completions' && req.url!=='/v1/responses'){
      if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});res.end(chart);}else res.writeHead(204).end();return;
    }
    let data='';for await(const b of req)data+=b;
    if(!efforts.length)first=performance.now();
    repeats.push((data.match(/Skydive history: Earlier image identical/g)??[]).length);
    patches.push((data.match(/Skydive history: OLD patch only/g)??[]).length);
    counts.push((data.match(/data:image\/(?:png|jpeg);base64,/g)??[]).length);
    bytes.push(Buffer.byteLength(data));
    const body=JSON.parse(data),messages=body.messages??body.input;
    const config=messages.filter((m:{type:string})=>m.type==='configuration_update').map((m:{reasoning:{effort:string}})=>m.reasoning.effort);
    updates.push(config);efforts.push(config.at(-1)??body.reasoning_effort??body.reasoning?.effort??'missing');
    const n=efforts.length,id=`p${seq}x${n}`;
    if(kind==='setup')return reply(res,id,n===1?`await tools.computer_session({action:'begin',intent:'Check a disposable local visual decision'});
      const o=await tools.computer_open({at:'computer:machine/local',browser:'${browser}',url:'${base}/'});
      if(o.outcome!=='observed'||!o.window)throw Error('No owned page');
      await tools.computer_window({window:o.window,action:'name',as:'pacepanel'});text('Ready');`:undefined);
    if(kind==='close'){if(policy && n===2)saved=messages;return reply(res,id,n===1?close:undefined);}
    if(kind==='ordinary')return reply(res,id);
    const action=kind==='click'||kind==='stale'?'click':kind==='locate'?'locate':kind==='list'||kind==='budget'?'list':'scan';
    if(n===1){
      const pin=dynamic && seq===6;
      if(action==='click' || pin)pins.add(id);
      const request={path:target,...(pin?{keep_image:true}:{}),views:action==='click'?['page-image','sense']:['page-image'],
        ...(kind==='unmarked'?{}:{next_step:action==='click'?{action,label:'Search'}:action==='list'?{action,limit:1,max_scrolls:0}:{action}})};
      return reply(res,id,`const shot=await tools.computer_read(${JSON.stringify(request)});
        const note=shot.note??'',frame=/frame:[a-zA-Z0-9_-]+/.exec(note),size=/Image: (\\d+)x(\\d+)/.exec(note),sensor=/Sense watching: ([a-f0-9-]+)/.exec(note);
        if(!frame||!size||!note.includes('(safe)'))throw Error('No current SAFE frame');
        ${images?"image(shot);":""}
        text('PACE ${seq} '+frame[0]+' '+size[1]+' '+size[2]+' '+(sensor?.[1]??'none'));`);
    }
    const tool=messages.filter((m:{type:string;role:string})=>m.role==='tool'||m.type==='function_call_output'||m.type==='custom_tool_call_output').at(-1);
    const raw=JSON.stringify(tool?.content??tool?.output??'');
    if(n===2){
      const m=/PACE (\d+) (frame:[a-zA-Z0-9_-]+) (\d+) (\d+) ([a-z0-9-]+)/.exec(raw);
      if(!m || Number(m[1])!==seq)return reply(res,id);
      if(policy){
        const last=Array.from(data.matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)/g)).at(-1);
        if(last)latest.set('p'+seq+'x1',sha(last[1]));
      }
      stepStart=performance.now();const observation=m[2],x=(v:number)=>Math.round(+m[3]*v),y=(v:number)=>Math.round(+m[4]*v);
      const within={x:x(.26),y:y(.22),width:x(.39),height:y(.42)};
      if(kind==='stale'){control?.();await sleep(1200);}
      // Wrong branch deliberately asks for a *read-only* different tool. No side effect even on regression.
      if(kind==='wrong')return reply(res,id,`return await tools.computer_read(${JSON.stringify({path:target,views:['page-image']})});`);
      if(action==='click')return reply(res,id,`return await tools.computer_click(${JSON.stringify({window:target,space:observation,x:x(.445),y:y(.415),preflight:{id:m[5],label:'Search',within}})});`);
      if(action==='locate')return reply(res,id,`return await tools.computer_vision(${JSON.stringify({observation,within,find:{text:'Search'}})});`);
      const region={x:x(.345),y:y(.35),width:x(.20),height:y(.13)};
      const params=action==='list'?{observation,language:'en-US',list:{
        within:{x:x(.34),y:y(.34),width:x(.21),height:y(.53)},stride_y:y(.20),
        anchor:{x:x(.04),y:y(.042),width:x(.08),height:y(.05)},limit:kind==='budget'?2:1,max_scrolls:0,
        fields:[{key:'label',...region,x:region.x-x(.34),y:region.y-y(.34)}]}}:{observation,language:'en-US',regions:[region]};
      return reply(res,id,`return await tools.computer_scan(${JSON.stringify(params)});`);
    }
    stepEnd=performance.now();seenResult=raw.includes('Search');return reply(res,id);
  });
  try{
    await mkdir(agent);await writeFile(path.join(agent,'computer-use-settings.json'),JSON.stringify({mode:'safe',escape:true}));
    await writeFile(path.join(agent,'settings.json'),JSON.stringify({retry:{enabled:false},cacheWarming:'off'}));
    server.listen(0,'127.0.0.1');await once(server,'listening');const addr=server.address();if(!addr||typeof addr==='string')throw Error('No port');
    base=`http://127.0.0.1:${addr.port}`;
    const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js');
    const c=client=new RpcClient({cwd,cliPath:cli,provider:'pace-test',model:'fixture',env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1',
      PI_COMPUTER_USE_HISTORY:policy?'1':'0',PI_COMPUTER_USE_PACE:'1',PI_COMPUTER_USE_LIST:'1',PI_COMPUTER_USE_STREAM:'serial',PI_OFFLINE:'1',PACE_LOOPBACK:base+'/v1',PACE_WIRE:wire},
      args:['--no-session','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-approve','--thinking','max','-e','builtin:tool-search','-e','builtin:codemode',
        '-e',path.resolve('src/index.ts'),'-e',path.resolve('test/fixtures/pace-provider.ts'),'--tools','+codemode']});
    await c.start();const initial=await c.getState();expect(initial.model?.provider).toBe('pace-test');expect(initial.thinkingLevel).toBe('max');
    const commands=await c.getCommands();expect(commands.some(v=>v.name==='computer-pace')).toBe(true);
    const notes:string[]=[];c.onEvent(event=>{
      const e=event as unknown as {type:string;method?:string;message?:string};
      if(e.type==='extension_ui_request' && e.method==='notify' && typeof e.message==='string')notes.push(e.message);
    });
    if(policy){
      expect(commands.some(cmd=>cmd.name==='computer-history')).toBe(true);
      expect(await c.prompt('/computer-history '+policy)).toBe('handled');
    }
    let toggle=true;
    for(const task of ['setup',...cases,'close']){
      seq++;kind=task;gates=0;efforts=[];journal=[];updates=[];stepStart=stepEnd=0;seenResult=false;
      counts=[];bytes=[];patches=[];repeats=[];first=0;
      if(dynamic && task==='scan'){
        const key='frame'+samples[seq-2];ready='';control?.(key);
        await expect.poll(()=>ready,{timeout:3000}).toBe(key);
      }
      if(toggle!==(kind!=='off')){toggle=!toggle;await c.prompt('/computer-pace '+(toggle?'on':'off'));}
      if(kind==='setup')opened=true;
      notes.length=0;
      const start=performance.now();const run=await c.promptAndWait('Inspect only the local fixture chart; a single Search click is authorized only for the labelled click case.',undefined,40000);
      const elapsed=Math.round(performance.now()-start);await sleep(80);
      const ends=run.filter(e=>e.type==='tool_execution_end') as unknown as {toolName:string;isError:boolean;result?:{content?:{text?:string}[];details?:any}}[];
      stop=ends.some(e=>e.result?.content?.some(b=>b.text?.includes('human_stop:')));
      const failures=ends.filter(e=>e.isError).map(e=>e.toolName);
      const tools=ends.map(e=>e.toolName);
      const owned=ends.some(e=>e.toolName==='computer_delete'&&e.result?.details?.metadata?.semanticAction?.status==='closed');
      if(owned)opened=false;
      const check=await c.getState();expect(check.thinkingLevel).toBe('max');expect(check.model?.provider).toBe('pace-test');
      if(!stop && !['ordinary','setup','close'].includes(kind))await c.prompt('/computer-stats');
      const note=notes.filter(s=>s.startsWith('Computer run')).at(-1);
      const summary=note?.split('Pace: ')[1]?.split('Intervals')[0];
      const timing=note?.split('History: ')[1]?.split('Intervals')[0];
      console.log('PACE-RPC',JSON.stringify({seq,wire,browser,kind,efforts,images,counts,bytes,
        ...(policy?{policy,dynamic,first:Math.round(first-start),repeats,patches,timing}:{}),history:updates.at(-1)?.slice(-3),tools,failures,gates,journal,elapsed,
        middle:stepEnd&&Math.round(stepEnd-stepStart),summary,seenResult,owned}));
      expect(stop).toBe(false);
      const represented=counts.map((v,i)=>v+repeats[i]);
      expect(represented[0]).toBe(sent);
      if(images && !['setup','ordinary','close'].includes(kind))sent++;
      expect(represented.slice(1)).toEqual(efforts.slice(1).map(()=>sent));
      if(!policy || policy==='off')expect(repeats.every(v=>v===0)).toBe(true);
      if(policy!=='compact')expect(patches.every(v=>v===0)).toBe(true);
      if(kind==='setup'||kind==='close'||kind==='ordinary'){
        expect(efforts).toEqual(kind==='ordinary'?['max']:['max','max']);expect(failures).toEqual([]);if(kind==='close')expect(owned).toBe(true);continue;
      }
      const paced=kind!=='off'&&kind!=='unmarked';
      expect(efforts).toEqual(['max',paced?'low':'max','max']);
      if(paced){expect(summary).toContain('1 low requested');expect(summary).toContain('1 normal follow-ups');}
      if(wire==='update' && paced)expect(updates.at(-1)?.slice(-2)).toEqual(['low','max']);
      if(['wrong','budget','denied','mutate','stale'].includes(kind)){
        expect(failures.length).toBeGreaterThan(0);expect(journal).toEqual(kind==='stale'?['green','restored']:[]);
        expect(gates).toBe(['wrong','stale','budget'].includes(kind)?0:1);expect(seenResult).toBe(false);continue;
      }
      expect(failures).toEqual([]);expect(gates).toBe(1);
      if(kind==='click')expect(journal).toEqual(['down','hit']);
      else if(kind==='locate')expect(ends.find(e=>e.toolName==='computer_vision')?.result?.details?.semantic?.verdict).toBe('unique');
      else expect(seenResult).toBe(true);
    }
    if(policy){
      const transcript=await c.getMessages();
      for(const m of transcript)if(m.role==='toolResult')for(const block of m.content)if(block.type==='image')
        expect(sha(block.data)===latest.get(m.toolCallId.split('|')[0])).toBe(true);
      const audit=await checkHistory(transcript,saved,sent,pins);
      expect(latest.size).toBe(sent);
      expect(await c.prompt('/computer-history status')).toBe('handled');
      const report=notes.findLast(s=>s.startsWith('Skydive history:'));
      console.log('HISTORY-CHECK',JSON.stringify({wire,browser,policy,dynamic,...audit,report}));
      expect(report).toContain('history: '+policy);
      if(policy==='off')expect(audit.same).toBe(sent);
      else if(dynamic){
        expect(audit.repeats).toBe(1);expect(audit.patches).toBe(policy==='compact'?2:0);
      }else expect(audit.repeats).toBe(sent-pins.size-1);
    }
  }finally{
    if(client){if(opened && !stop){kind='close';seq++;efforts=[];await client.promptAndWait('Release the temporary fixture.',undefined,16000).catch(()=>undefined);}await client.stop();}
    server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:6});
  }
},190000);
