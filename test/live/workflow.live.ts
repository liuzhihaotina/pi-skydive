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

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_WORKFLOW==="1";
const ahead=process.env.LIVE_PIPELINE==="1";
const full=process.env.LIVE_WORKFLOW_FULL==="1",channel=process.env.LIVE_WORKFLOW_EDGE==="1"?"msedge":"chrome";
// A local page with a fixed hierarchy, a delayed search result and trusted
// pointer events. The test harness can set up the next case, never perform input.
const html=`<!doctype html><meta charset=utf-8><title>Local query panel</title>
<style>body{padding:28px;background:#eaf0f8;font:20px Segoe UI}input,button{font:18px Segoe UI;padding:9px;margin:8px}output{display:block;padding:12px;width:350px}</style>
<h2>Query panel</h2><main><input type=text aria-label=Query autocomplete=off><button type=button>Search</button><button type=button disabled>Preview</button><output data-testid=Result>Idle</output></main><script>
const main=document.querySelector('main'),field=document.querySelector('input'),search=document.querySelector('button'),out=document.querySelector('output');
let preview=document.querySelectorAll('button')[1],seq=0,mode='';
const log=(tag)=>fetch('/event/'+seq+'/'+tag,{method:'POST'});
const previewClick=e=>{const ok=e.isTrusted&&out.textContent==='Found '+field.value;out.textContent='Selected '+field.value;log(ok?'preview-'+field.value:'bad')};
preview.onclick=previewClick;
field.oninput=e=>log(e.isTrusted?'input-'+field.value:'bad');
search.onclick=e=>{if(!e.isTrusted||!field.value){log('bad');return}log('search-'+field.value);out.textContent='Loading';
  setTimeout(()=>{if(mode==='partial'){const replacement=preview.cloneNode(true);replacement.onclick=()=>log('bad');preview.replaceWith(replacement);preview=replacement;}
    out.textContent='Found '+field.value;preview.disabled=mode==='delayed';log('ready-'+field.value);
    if(mode==='delayed')setTimeout(()=>{preview.disabled=false;log('enabled')},350);
    if(mode==='late')setTimeout(()=>{const copy=preview.cloneNode(true);copy.onclick=()=>log('bad');preview.replaceWith(copy);preview=copy;log('replaced');},40);
  },160)};
const pipe=new EventSource('/fixture');pipe.onmessage=e=>{
  const p=JSON.parse(e.data);seq=p.seq;
  // A partial/late case installed a deliberate tripwire on the replacement.
  // Reset only between independent cases, never during an approved sequence.
  const priorTripwire=preview.onclick!==previewClick;
  if(priorTripwire && (mode==='partial'||mode==='late'))preview.onclick=previewClick;
  mode=p.kind;
  document.querySelectorAll('.extra').forEach(x=>x.remove());field.removeAttribute('form');field.type='text';field.value='';out.textContent='Idle';preview.disabled=true;
  main.style.marginLeft=mode==='move'?'45px':'0';
  if(mode==='occupied')field.value='Already present';
  if(mode==='wrong')out.textContent='Loading';
  if(mode==='duplicate'){const dup=search.cloneNode(true);dup.className='extra';main.append(dup);}
  if(mode==='alias'){preview.id='label';const dup=document.createElement('button');dup.setAttribute('aria-labelledby','label');dup.textContent='Other';dup.className='extra';main.append(dup);}
  if(mode==='form'){const f=document.createElement('form');f.id='danger';f.className='extra';main.append(f);field.setAttribute('form',f.id);}
  if(mode==='cover'){const cover=document.createElement('div');cover.className='extra';cover.style.cssText='position:fixed;inset:0;opacity:0';document.body.append(cover);}
  if(mode==='replace'){const copy=preview.cloneNode(true);copy.onclick=previewClick;preview.replaceWith(copy);preview=copy;}
  if(mode==='reload'){location.reload();return;}
  requestAnimationFrame(()=>requestAnimationFrame(()=>log(preview.onclick!==previewClick?'bad':priorTripwire?'restored':'armed')));
};
</script>`;

const termSteps=(value:string)=>{
  const status={test_id:"Result"};
  return [{action:"fill",target:{role:"textbox",name:"Query"},text:value},
    {action:"click",target:{role:"button",name:"Search"},when:{target:status,value:"Idle"},expect:{target:status,value:"Found "+value}},
    {action:"click",target:{role:"button",name:"Preview"},when:{target:status,value:"Found "+value},expect:{target:status,value:"Selected "+value}}];
};
const windowName="computer:querypanel";
const closing=SCRIPT_HELPERS+`await tools.computer_session({action:'end'});await closeAll();text('Closed');`;

test.skipIf(!enabled)("SAFE Pi RPC: learn once, replay on a new search term, stop on changed state",async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),"pi-workflow-")),agent=path.join(cwd,"agent");
  const times=new Map<number,number[]>();
  const journal=new Map<number,string[]>();let control:((i:number,kind:string)=>void)|undefined;
  let scripts:string[]=[],seq=0,requests=0,allBytes=0,received=0,start=0,final="",first=0,images=0,delay=0;
  const server=createServer(async(req,res)=>{
    const uri=req.url??"",m=/^\/event\/(\d+)\/([\w-]+)$/.exec(uri);
    if(m){journal.get(+m[1])?.push(m[2]);times.get(+m[1])?.push(performance.now());res.writeHead(204).end();return;}
    if(uri==="/fixture"){
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});res.write(': ready\n\n');
      control=(seq,kind)=>res.write('data: '+JSON.stringify({seq,kind})+'\n\n');return;
    }
    if(uri!=="/v1/chat/completions"){
      if(uri!=="/"){res.writeHead(204).end();return;}
      res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(html);return;
    }
    let body='';for await(const b of req)body+=b;
    images+=(body.match(/data:image\//g)??[]).length;
    const messages=JSON.parse(body).messages as {role:string;content?:unknown}[];
    const index=requests++,code=scripts[index];
    if(!index)first=performance.now();
    if(!code){received=performance.now();final=JSON.stringify(messages.filter(m=>m.role==='tool').at(-1)?.content??'');}
    if(code)allBytes+=Buffer.byteLength(code);
    if(delay)await sleep(delay);
    const delta=code?{tool_calls:[{index:0,id:`flow${seq}x${index}`,type:'function',function:{name:'codemode',arguments:JSON.stringify({code})}}]}:{content:"End of local case"};
    res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: '+JSON.stringify({id:'local'+index,object:'chat.completion.chunk',model:'local',choices:[{index:0,delta,finish_reason:code?'tool_calls':'stop'}]})+'\n\n');res.end('data: [DONE]\n\n');
  });
  let client:RpcClient|undefined,open=false,stopped=false;
  try{
    await mkdir(agent);await writeFile(path.join(agent,'computer-use-settings.json'),JSON.stringify({mode:'safe',escape:true}));
    server.listen(0,'127.0.0.1');await once(server,'listening');const a=server.address();if(!a||typeof a==='string')throw Error('No port');
    const base=`http://127.0.0.1:${a.port}`;
    const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js');
    const pi=client=new RpcClient({cwd,cliPath:cli,provider:'quick-test',model:'local',env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1',PI_COMPUTER_USE_WORKFLOW:'1',PI_COMPUTER_USE_STREAM:'0',PI_OFFLINE:'1',QUICK_LOOPBACK:base+'/v1'},
      args:['--no-session','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-approve','-e','builtin:tool-search','-e','builtin:codemode','-e',path.resolve('test/fixtures/quick-provider.ts'),'-e',path.resolve('src/index.ts'),'--tools','+codemode']});
    await pi.start();expect((await pi.getState()).model?.provider).toBe('quick-test');
    async function run(code:string[],pause:number){
      scripts=code;delay=pause;requests=allBytes=received=first=images=0;final='';start=performance.now();
      const events=await pi.promptAndWait('One explicitly approved local test sequence on the synthetic query window. No other targets.',undefined,30000);
      const total=Math.round(performance.now()-start);
      const ends=events.filter(e=>e.type==='tool_execution_end') as unknown as {toolName:string;isError:boolean;result?:{details?:any;content?:{text?:string}[]}}[];
      stopped=ends.some(e=>e.result?.content?.some(t=>t.text?.includes('human_stop:')));
      if(stopped)throw Error('human_stop: desktop testing stopped');
      const flows=ends.filter(e=>e.toolName==='computer_flow'),tools=ends.filter(e=>e.toolName.startsWith('computer_'));
      return {total,tools,flows,errors:ends.filter(e=>e.isError).map(e=>[e.toolName,e.result?.content?.[0]?.text?.slice(0,170)])};
    }
    open=true;
    const setup=await run([`await tools.computer_session({action:'begin',intent:'Check synthetic query workflows'});
      const o=await tools.computer_open({at:'computer:machine/local',browser:'${channel}',url:'${base}/'});
      if(o.outcome!=='observed')throw Error('Open refused');await tools.computer_window({window:o.window,action:'name',as:'querypanel'});text('Ready');`],0);
    expect(setup.errors).toEqual([]);expect(control).toBeDefined();
    let saved='',old='',needRestore=false;
    async function exercise(kind:string,scene='normal',pause=0,pipeline=false){
      const i=++seq,word=`term${i}`,log:string[]=[];journal.set(i,log);
      const current=control;current!(i,scene);
      if(scene==='reload'){
        for(let j=0;j<200 && current===control;j++)await sleep(10);
        expect(control).not.toBe(current);control!(i,'normal');
      }
      for(let j=0;j<200 && !log.length;j++)await sleep(10);
      expect(log).toEqual([needRestore?'restored':'armed']);
      if(needRestore)console.log('WORKFLOW-RESET',JSON.stringify({i,channel,reset:true}));
      needRestore=scene==='partial'||scene==='late';log.length=0;
      const marks:number[]=[];times.set(i,marks);
      const steps=termSteps(word),isReuse=kind==='reuse'||kind==='old';
      const prefix=`const r=await tools.computer_read({path:'${windowName}',views:['dom']});const id=/Observation: (computer:[a-zA-Z0-9_/-]+)/.exec(r)?.[1];if(!id||!r.includes('(safe)'))throw Error('No fresh SAFE DOM');`;
      const complete=(command:string)=>`const result=await tools.computer_flow(${command});text({outcome:result.outcome,verified:result.verified_steps,workflow:result.workflow});`;
      const code=kind==='match'||kind==='forget'?[complete(JSON.stringify({action:'run',workflow:{action:kind,window:windowName,...(kind==='forget'?{id:saved}:{})}}))]:
        isReuse?[complete(JSON.stringify({action:'run',workflow:{action:'reuse',window:windowName,id:kind==='old'?old:saved,value:word,...(pipeline?{pipeline:true}:{})}}))]:
        kind==='step'?steps.map(step=>prefix+complete(`{action:'run',observation:id,stable:2,steps:${JSON.stringify([step])}}`)):
        [prefix+complete(`{action:'run',observation:id,workflow:{action:'${kind}'${pipeline?',pipeline:true':''}},steps:${JSON.stringify(steps)}}`)];
      const {total,tools,flows,errors}=await run(code,pause);await sleep(60);
      const details=flows.map(e=>e.result?.details),last=details.at(-1),attempts=details.reduce((n,f)=>n+(f?.action_attempts?.length??0),0);
      const tags=log.map(e=>e.replace('-'+word,''));
      const record={i,channel,kind,scene,pause,requests,images,tools:tools.length,bytes:allBytes,total,main:Math.round(received-first),
        ...(ahead?{pipeline,samples:last?.samples,look:last?.pipeline,
          ...(tags.includes('preview')?{after:Math.round(marks[tags.indexOf('preview')]-marks[tags.indexOf('ready')])}:{})}:{}),
        flows:flows.length,attempts,tags,verified:details.reduce((v,f)=>v+(f?.verified_steps??0),0),state:last?.workflow?.state,uses:last?.workflow?.uses,
        outcome:last?.outcome??(errors.length?'refused':kind==='forget'?'forgotten':last?.workflow?.state),local:details.reduce((v,f)=>v+(f?.elapsed_ms??0),0)};
      console.log('WORKFLOW-RPC',JSON.stringify(record));
      if(process.env.LIVE_WORKFLOW_DIAG==='1')console.log('WORKFLOW-DIAG',JSON.stringify(errors));
      expect(requests).toBe(code.length+1);expect(images).toBe(0);expect(tags).not.toContain('bad');
      if(kind==='match'||kind==='forget'){
        expect(errors).toEqual([]);expect(attempts).toBe(0);expect(log).toEqual([]);
        if(kind==='match'){
          expect(last.workflow).toMatchObject({id:saved,state:'matched',buttons:['Search','Preview'],parameterized:true});
          expect(final).toContain(saved);
        }else expect(final).toContain('forgotten');
        return;
      }
      if(kind==='old'||!['normal','move','delayed'].includes(scene)){
        expect(errors.length).toBeGreaterThan(0);expect(last?.workflow).toBeUndefined();
        if(scene==='partial'||scene==='late'){
          expect(log).toEqual(['input-'+word,'search-'+word,'ready-'+word,...(scene==='late'?['replaced']:[])]);
          expect(attempts).toBe(2);expect(last.outcome).toBe('stopped');
        }else{expect(log).toEqual([]);expect(attempts).toBe(0);}
        return;
      }
      expect(errors).toEqual([]);expect(record.verified).toBe(3);expect(attempts).toBe(3);
      if(pipeline){expect(last.pipeline.probes).toBeGreaterThanOrEqual(4);expect(last.pipeline.shared).toBeLessThanOrEqual(2);}
      else expect(last?.pipeline).toBeUndefined();
      expect(log).toEqual(['input-'+word,'search-'+word,'ready-'+word,...(scene==='delayed'?['enabled']:[]),'preview-'+word]);
      expect(record.tools).toBe(kind==='step'?6:isReuse?1:2);
      if(kind==='learn'||isReuse){
        expect(last.workflow.state).toBe(isReuse?'reused':'learned');expect(last.workflow.id).toBeTruthy();expect(final).toContain(last.workflow.id);
        expect(JSON.stringify(last.workflow)).not.toContain(word);expect(last.workflow.id).not.toBe(saved);old=saved;saved=last.workflow.id;
      }else expect(last.workflow?.id).toBeUndefined();
    }
    if(ahead){
      await exercise('learn','normal',0,true);await exercise('match');
      for(const kind of ['once','reuse']){
        const order=full?[false,true,true,false,true,false]:[false,true];
        if(channel==='msedge')order.reverse();
        for(const pipeline of order)await exercise(kind,'normal',0,pipeline);
      }
      await exercise('old','normal',0,true);await exercise('reuse','move',0,true);
      await exercise('reuse','delayed',0,true);
      for(const scene of full?['wrong','duplicate','form','cover','replace','reload','partial','late']:['partial','late']){
        await exercise('learn','normal',0,true);await exercise('reuse',scene,0,true);
      }
      seq++;const done=await run([closing],0);open=false;
      expect(done.tools.some(e=>e.toolName==='computer_delete' && e.result?.details?.metadata?.semanticAction?.status==='closed')).toBe(true);
      return;
    }
    await exercise('learn');await exercise('match');
    const orders=[['step','once','reuse'],['reuse','step','once'],['once','reuse','step']];
    for(const pause of full?[0,250]:[0])for(const order of orders.slice(0,full?3:1))for(const kind of order)await exercise(kind,'normal',pause);
    await exercise('old');await exercise('reuse','move');await exercise('reuse','occupied');
    if(full){await exercise('learn');await exercise('forget');old=saved;await exercise('old');}
    for(const scene of full?['wrong','duplicate','alias','form','cover','replace','reload','partial']:['replace','partial']){
      await exercise('learn');await exercise('reuse',scene);
    }
    seq++;const done=await run([closing],0);open=false;
    expect(done.tools.some(e=>e.toolName==='computer_delete' && e.result?.details?.metadata?.semanticAction?.status==='closed')).toBe(true);
  }finally{
    if(client){
      if(open&&!stopped){scripts=[closing];delay=requests=0;seq++;await client.promptAndWait('Close test resources only.',undefined,15000).catch(()=>undefined);}
      await client.stop();
    }
    server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:6});
  }
},220000);
