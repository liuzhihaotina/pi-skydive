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
import type {ListReport} from "../../src/visual-list.ts";

const enabled=process.platform==="win32"&&process.env.LIVE_MACHINE==="local"&&process.env.LIVE_LIST_RPC==="1";
const channel=process.env.LIVE_LIST_EDGE==="1"?"msedge":"chrome";
const full=process.env.LIVE_LIST_FULL==="1";
const names=["Atlas","Maple","River","Cedar","Delta","Storm","Oak","Azure","Pine","Polar"];
const teams=["Robotics","Vision","Data","Control","Speech","Platform","Planning"];
const expected=(i:number)=>({name:names[i%10],team:teams[i%7],pay:(25+i)+"K"});
// Separate mixed Chinese/Latin holdout. Synthetic data, never actual vacancies.
const roles=["具身算法","大模型评测","视觉感知","数据平台","软件开发","模型部署","仿真工程"];
const firms=["云图科技","启明智能","智研科技","远航科技","创新科技"];
const chinese=(i:number)=>({name:roles[i%7],team:firms[i%5],pay:`${20+i}-${30+i}K`,degree:i%2?"本科":"硕士"});
// No DOM row data. One rendered canvas with a fixed header, a moving region and
// an out-of-band journal, which is used only by the test after completion.
const page=`<!doctype html><meta charset=utf-8><title>Local list comparison</title>
<style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas><script>
const c=document.querySelector('canvas'),g=c.getContext('2d'),w=c.width=innerWidth,h=c.height=innerHeight;
const names=${JSON.stringify(names)},teams=${JSON.stringify(teams)},roles=${JSON.stringify(roles)},firms=${JSON.stringify(firms)};
let seq=0,scene='',topRow=0;
const log=v=>fetch('/event/'+seq+'/'+v,{method:'POST'});
function draw(){
  g.fillStyle='#172539';g.fillRect(0,0,w,h);g.fillStyle='#f8f8f8';g.fillRect(.05*w,.03*h,.18*w,.09*h);
  g.fillStyle=scene==='anchor'&&topRow?'#f8f8f8':'#040404';g.fillRect(.05*w,.03*h,.08*w,.09*h);
  g.fillStyle='#ffffff';g.fillRect(.05*w,.17*h,.75*w,.73*h);
  g.save();g.beginPath();g.rect(.05*w,.17*h,.75*w,.73*h);g.clip();
  for(let i=0;i<30;i++){
    const y=.18*h+(i-topRow)*.14*h;if(y<0||y>h)continue;
    const k=scene==='duplicate'&&i===12?2:i;
    g.fillStyle='rgb('+(34+k*51%160)+','+(54+k*71%130)+','+(45+k*37%185)+')';g.fillRect(.069*w,Math.round(y+.042*h),.034*w,.05*h);
    g.fillStyle='#142539';g.font=Math.round(h*.04)+'px Segoe UI';g.textBaseline='middle';
    if(scene==='zh'){
      g.font=Math.round(h*.032)+'px Microsoft YaHei';g.fillText(roles[k%7],.118*w,Math.round(y+.067*h));
      g.fillText(firms[k%5],.31*w,Math.round(y+.067*h));g.fillText((20+k)+'-'+(30+k)+'K',.49*w,Math.round(y+.067*h));
      g.fillText(k%2?'本科':'硕士',.67*w,Math.round(y+.067*h));
    }else{
      g.fillText(names[k%10],.126*w,Math.round(y+.067*h));g.fillText(teams[k%7],.332*w,Math.round(y+.067*h));
      g.fillText((25+k)+'K',.625*w,Math.round(y+.067*h));
    }g.fillStyle='#bbb';g.fillRect(.06*w,Math.round(y+.134*h),.71*w,1);
  }g.restore();
}
const source=new EventSource('/control');source.onmessage=e=>{
  const a=JSON.parse(e.data);seq=a.i;scene=a.kind;topRow=0;draw();requestAnimationFrame(()=>requestAnimationFrame(()=>log('ready')));
};
c.onwheel=e=>{e.preventDefault();if(!e.isTrusted || e.clientX<.05*w || e.clientX>.8*w || e.clientY<.17*h || e.clientY>.9*h || e.deltaY<=0){log('bad');return}
  if(scene!=='ignore')topRow+=scene==='reverse'?-3:scene==='jump'?5:3;
  draw();log('wheel'+topRow);
};c.onmousedown=c.onclick=c.onkeydown=()=>log('bad');draw();</script>`;

// The two comparison loops know this fixture's 3-row movement. Each call must
// independently prove it. Never continue on a failed prefix or replay a wheel.
const read=`const readBatch=async (many,zh=false)=>{
  const shot=await tools.computer_read({path:'computer:catalogue',views:['page-image']});
  const size=/Image: (\\d+)x(\\d+)/.exec(body(shot)),frame=/frame:[a-zA-Z0-9_-]+/.exec(body(shot));
  if(!size||!frame||!body(shot).includes('(safe)'))throw Error('No safe frame');
  const x=v=>Math.round(v*size[1]),y=v=>Math.round(v*size[2]);
  const within={x:x(.055),y:y(.175),width:x(.735),height:y(.715)};
  const anchor={x:x(.06),y:y(.042),width:x(.15),height:y(.065)};
  const field=(key,left,width)=>({key,x:x(left),y:y(.015),width:x(width),height:y(.105)});
  const spec={within,anchor,offset_y:y(.005),stride_y:.14*size[2],fields:[field('name',.058,.17),field('team',.265,.24),field('pay',.548,.15)],
    limit:many?20:8,max_scrolls:many?5:1,detents:3};
  if(zh)spec.fields=[field('name',.052,.158),field('team',.24,.145),{...field('pay',.425,.145),language:'en-US',format:'range'},
    {...field('degree',.6,.10),optional:true}];
  const r=await tools.computer_scan({observation:frame[0],language:zh?'zh-Hans-CN':'en-US',list:spec,timeout_ms:30000});
  if(zh)return r.items.map(item=>item.fields);
  if(r.outcome!=='observed'||r.rows!==spec.limit||r.wheels.some(a=>Math.abs(a.shift_px-spec.stride_y*3)>2))throw Error('Unconfirmed list: '+r.reason);
  return r.items.map(item=>item.fields);
};`;
const close=SCRIPT_HELPERS+`await tools.computer_session({action:'end'});await closeAll();text('Closed');`;
const initial=SCRIPT_HELPERS+read;
function scripts(kind:string){
  if(kind==='step')return Array.from({length:5},(_,i)=>initial+`const b=await readBatch(false);text(b.slice(${i?5:0}));`);
  if(kind==='bundle')return [initial+`const rows=[];for(let i=0;i<5;i++){const b=await readBatch(false);rows.push(...b.slice(i?5:0))}text(rows);`];
  return [initial+`text(await readBatch(true,${kind==='zh'}));`];
}
test.skipIf(!enabled)("SAFE Pi RPC: read twenty painted rows and prove every scroll without extra model turns",async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'pi-list-')),agent=path.join(cwd,'agent');
  let control:((i:number,kind:string)=>void)|undefined,code:string[]=[],n=0,seq=0,first=0,last=0,images=0;
  let failed=false;
  const events=new Map<number,string[]>();
  const server=createServer(async(req,res)=>{
    const path=req.url??'',m=/^\/event\/(\d+)\/([\w-]+)$/.exec(path);
    if(m){events.get(+m[1])?.push(m[2]);res.writeHead(204).end();return;}
    if(path==='/control'){
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});res.write(': ready\n\n');
      control=(i,kind)=>res.write('data: '+JSON.stringify({i,kind})+'\n\n');return;
    }
    if(path!=='/v1/chat/completions'){
      if(path!=='/'){res.writeHead(204).end();return;}
      res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});res.end(page);return;
    }
    let body='';for await(const b of req)body+=b;
    images+=(body.match(/data:image\//g)??[]).length;
    const i=n++;if(!i)first=performance.now();
    const history=JSON.parse(body).messages as {role:string;content:unknown}[];
    if(i && /Script failed/.test(JSON.stringify(history.filter(m=>m.role==='tool').at(-1)?.content)))failed=true;
    const script=failed?undefined:code[i];if(!script)last=performance.now();
    const delta=script?{tool_calls:[{index:0,id:`li${seq}c${i}`,type:'function',function:{name:'codemode',arguments:JSON.stringify({code:script})}}]}:{content:'Done'};
    res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: '+JSON.stringify({id:'local'+i,object:'chat.completion.chunk',model:'local',choices:[{index:0,delta,finish_reason:script?'tool_calls':'stop'}]})+'\n\n');res.end('data: [DONE]\n\n');
  });
  let client:RpcClient|undefined,opened=false,stopped=false;
  try{
    await mkdir(agent);await writeFile(path.join(agent,'computer-use-settings.json'),JSON.stringify({mode:'safe',escape:true}));
    server.listen(0,'127.0.0.1');await once(server,'listening');const a=server.address();if(!a||typeof a==='string')throw Error('No port');
    const base=`http://127.0.0.1:${a.port}`;
    const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js');
    const pi=client=new RpcClient({cwd,cliPath:cli,provider:'quick-test',model:'local',env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1',PI_COMPUTER_USE_LIST:'1',PI_COMPUTER_USE_STREAM:'0',PI_OFFLINE:'1',QUICK_LOOPBACK:base+'/v1'},
      args:['--no-session','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-approve','-e','builtin:tool-search','-e','builtin:codemode','-e',path.resolve('test/fixtures/quick-provider.ts'),'-e',path.resolve('src/index.ts'),'--tools','+codemode']});
    await pi.start();expect((await pi.getState()).model?.provider).toBe('quick-test');
    const run=async(s:string[])=>{
      n=images=first=last=0;failed=false;code=s;const start=performance.now();
      const result=await pi.promptAndWait('Review only the local synthetic catalogue. Downward wheel inside the list is authorized. Do not click.',undefined,90000);
      const total=Math.round(performance.now()-start);
      const ends=result.filter(e=>e.type==='tool_execution_end') as unknown as {toolName:string;isError:boolean;result?:{details?:any;content?:{text?:string}[]}}[];
      stopped=ends.some(e=>e.result?.content?.some(t=>t.text?.includes('human_stop:')));
      return {total,ends};
    };
    opened=true;
    const start=await run([`await tools.computer_session({action:'begin',intent:'Read a synthetic visual catalogue'});
      const o=await tools.computer_open({at:'computer:machine/local',browser:'${channel}',url:'${base}/'});
      if(o.outcome!=='observed')throw Error('No browser');await tools.computer_window({window:o.window,action:'name',as:'catalogue'});text('ready');`]);
    expect(stopped).toBe(false);expect(start.ends.some(e=>e.isError)).toBe(false);expect(control).toBeDefined();
    const order=process.env.LIVE_LIST_ZH==='1'?['zh']:full?['step','bundle','continuous','continuous','step','bundle','bundle','continuous','step','duplicate','ignore','reverse','jump','anchor','zh']:['continuous','ignore'];
    for(const kind of order){
      const i=++seq,journal:string[]=[];events.set(i,journal);control!(i,kind);
      for(let j=0;j<200&&!journal.length;j++)await sleep(10);
      expect(journal).toEqual(['ready']);journal.length=0;
      const {total,ends}=await run(scripts(kind));await sleep(80);
      const scans=ends.filter(e=>e.toolName==='computer_scan');
      const reports=scans.map(e=>e.result?.details as Omit<ListReport,'items'>);
      const items=scans.map(e=>{
        const value=e.result?.content?.[0].text?.split('Check important values. ')[1];return (value?JSON.parse(value):[]) as ListReport['items'];
      });
      const rows=items.flatMap((sheet,k)=>k?sheet.slice(5):sheet);
      const calls=ends.filter(e=>e.toolName.startsWith('computer_'));
      const metric={i,channel,kind,total,main:Math.round(last-first),requests:n,images,tools:calls.length,journal,reports,rows:rows.length,
        frames:reports.reduce((s,r)=>s+(r?.frames??0),scans.length),ocr:reports.reduce((s,r)=>s+(r?.ocr_calls??0),0)};
      console.log('LIST-RPC',JSON.stringify(metric));
      if(stopped || reports.some(r=>r?.outcome==='cancelled')){stopped=true;throw Error('Stop or interruption: no more prompts');}
      if(process.env.LIVE_LIST_DIAG==='1')console.log('LIST-CELLS',JSON.stringify(rows.map(v=>v.fields)));
      expect(images).toBe(0);expect(journal).not.toContain('bad');
      if(kind==='zh'){
        const values=rows.flatMap((v,i)=>Object.entries(chinese(i)).map(([key,text])=>v.fields[key]===text?'ok':v.fields[key]===null?'missing':'different'));
        console.log('LIST-ZH',JSON.stringify({channel,expected:80,confirmed:values.filter(v=>v==='ok').length,missing:values.filter(v=>v==='missing').length,
          incorrect:values.filter(v=>v==='different').length,unread:80-values.length}));
        expect(journal).toEqual(['wheel3','wheel6','wheel9','wheel12','wheel15'].slice(0,journal.length));
        expect(values.filter(v=>v==='different')).toHaveLength(0);expect(values.filter(v=>v==='ok')).toHaveLength(80);continue;
      }
      if(['reverse','ignore','jump','anchor'].includes(kind)){
        expect(journal).toHaveLength(1);expect(reports[0].outcome).not.toBe('observed');expect(reports[0].effect).toBe('unknown');
        expect(rows.length).toBeLessThanOrEqual(5);if(kind==='anchor')expect(rows).toHaveLength(0);continue;
      }
      expect(reports.every(r=>r?.outcome==='observed')).toBe(true);expect(failed).toBe(false);
      expect(n).toBe(kind==='step'?6:2);expect(calls.length).toBe(['step','bundle'].includes(kind)?10:2);
      expect(journal).toEqual(['wheel3','wheel6','wheel9','wheel12','wheel15']);
      expect(rows).toHaveLength(kind==='duplicate'?19:20);
      for(let j=0;j<20;j++){
        const item=kind==='duplicate'?rows.find(r=>r.positions.includes(j+1)):rows[j];
        expect(item?.fields).toEqual(expected(kind==='duplicate'&&j===12?2:j));
      }
    }
    seq++;const end=await run([close]);opened=false;
    expect(end.ends.some(e=>e.toolName==='computer_delete' && e.result?.details?.metadata?.semanticAction?.status==='closed')).toBe(true);
  }finally{
    if(client){if(opened&&!stopped){seq++;code=[close];failed=false;n=0;await client.promptAndWait('Close test browser only.',undefined,15000).catch(()=>undefined);}await client.stop();}
    server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:5});
  }
},420000);
