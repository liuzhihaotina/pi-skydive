import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assistantMessage, getToolExecution, getToolExecutions, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";
import { nestedCalls, SCRIPT_HELPERS } from "../fixtures/standalone-computer.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { expect,test } from "vitest";
import { ComputerResources, requireComputerAddress as at } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { WebBrowser } from "../../src/web-browser.ts";
import { McpDriver } from "../../src/driver.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { computerAction } from "../../src/provider.ts";
import { scrollPlan } from "../../src/computer-tools.ts";

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_SCROLL_MOTION==="1";
const channel=process.env.LIVE_MOTION_EDGE==="1"?"msedge":"chrome";
const cases=process.env.LIVE_MOTION_QUICK==="1"?["down","ignored"]:["down","up","down","up","ignored","neighbor","reverse","blocked"];
const fixture=(kind:string)=>`<!doctype html><meta charset="utf-8"><title>Local panels</title><style>
body{margin:0;overflow:hidden;background:white}section{position:absolute;top:10px;width:480px;height:380px;overflow:auto}#another{left:540px}
p{margin:0;line-height:39px;padding-left:20px;font:19px/39px 'Segoe UI';height:39px;color:#162035}
</style><section id="pane"></section><section id="another"></section><script>
const kind=${JSON.stringify(kind)},pane=document.querySelector('#pane'),another=document.querySelector('#another');
for(const s of [pane,another])for(let i=0;i<60;i++){
 const p=document.createElement('p');p.textContent='Record '+(512+i*197)+'  /  '+['Project analysis','Speech and text','Operating systems','Vision and motion','Measurements'][i%5]+'    '+(991-i*11);
 p.style.background='rgb('+(200+i%5*9)+','+(224+i%3*9)+','+(235+i%4*6)+')';p.style.paddingLeft=(i*13%49+14)+'px';s.append(p);
}
pane.scrollTop=another.scrollTop=580;
const initial=pane.scrollTop,other=another.scrollTop;
if(kind==='blocked'){const d=document.createElement('dialog');document.body.append(d);d.showModal()}
const log=msg=>fetch(location.pathname+'/'+msg,{method:'POST'});
window.addEventListener('wheel',e=>{
 log(e.isTrusted && pane.contains(e.target)?'wheel':'wrong');
 if(['neighbor','reverse','ignored'].includes(kind))e.preventDefault();
 if(kind==='neighbor')another.scrollTop+=100;
 if(kind==='reverse')pane.scrollTop-=100;
 setTimeout(()=>log('position-'+(pane.scrollTop-initial)+'-'+(another.scrollTop-other)),180);
},{passive:false});</script>`;

test.skipIf(!enabled)("SAFE: local browser verifies the requested pane, not a repaint elsewhere",async()=>{
  const events:string[]=[];
  const server=createServer((req,res)=>{
    if(req.method==="POST"){events.push(req.url!);res.writeHead(204).end();return;}
    const kind=cases[Number(req.url?.slice(1))];if(!kind){res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(fixture(kind));
  });
  const human=new HumanStop(),mode=()=>"safe" as const,rt=await findBundledRuntime(),cwd=process.cwd();
  const driver=new McpDriver({command:rt.command,bundled:rt,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"Browser list test");
  driver.enableTakeover();
  const s=new ComputerSession(driver,mode,undefined,undefined,(opts,signal)=>WebBrowser.launch(opts,signal));
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const off=human.onStop(()=>{void r.revokeInput();});
  try {
    server.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();if(!addr||typeof addr==="string")throw Error("No local port");
    const url=`http://127.0.0.1:${addr.port}/`;
    await s.beginDesktopActivity("Verify wheel motion on a temporary local two-panel page");
    const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open_browser",browser:channel,url:url+0}));
    expect(opened.details.status).toBe("observed");const win=at("computer:window/"+opened.details.window_ref);
    for(const [i,kind] of cases.entries()){
      if(i){await r.read(win,cwd,["dom"]);expect((await r.browserAction(win,cwd,{action:"navigate",url:url+i})).details.status).toBe("delivered");}
      const obs=await r.read(win,cwd,["dom"]);expect(obs?.details.dom?.flowRevision).toBeTruthy();
      const start=performance.now();
      const result=await computerAction(r,win.source,"scroll",()=>win,async a=>r.input(a,cwd,scrollPlan({window:win.source,x:208,y:198,delta_y:kind==="up"?-1:1,motion_only:true})));
      const ms=+(performance.now()-start).toFixed(1);await sleep(240);
      const hits=events.filter(v=>v.startsWith('/'+i+'/'));
      const {outcome,scroll_motion:motion,effect,action_attempts:attempts}=result.script;
      console.log("MOTION-PAGE",JSON.stringify({channel,i,kind,ms,outcome,motion,effect,hits,attempts:attempts?.length,stopped:human.stopped}));
      expect(human.stopped).toBe(false);
      if(kind==="blocked"){expect(hits).toEqual([]);expect(outcome).toBe("refused");continue;}
      const offset=kind==="up"||kind==="reverse"?-100:kind==="down"?100:0;
      // Browser scrollTop can start at a fractional CSS pixel under Windows scaling.
      // Check the measured change in each pane, not its nominal starting position.
      expect(hits).toHaveLength(2);expect(hits[0]).toBe(`/${i}/wheel`);
      const position=/^\/\d+\/position-(-?[\d.]+)-(-?[\d.]+)$/.exec(hits[1]);
      expect(position).toBeTruthy();expect(Math.abs(Number(position![1])-offset)).toBeLessThan(.6);
      expect(Math.abs(Number(position![2])-(kind==="neighbor"?100:0))).toBeLessThan(.6);
      expect(attempts).toHaveLength(1);expect(outcome).toBe("delivered");
      if(kind==="up"||kind==="down"){
        expect(motion).toMatchObject({verdict:"matched",direction:kind,space:"page",displacement_px:100});
        expect(result.script.observation).toBeNull();expect(result.summary).not.toContain("Record 512");
      }else {expect(motion?.verdict).toBe(kind==="reverse"?"opposite":"unconfirmed");expect(effect).toBe("unknown");}
    }
  }finally{off();try{await r.closeAll();}finally{server.close();server.closeAllConnections();}}
},90000);

test.skipIf(!enabled || process.env.LIVE_MOTION_RPC!=="1")("Pi RPC: confirmed wheel returns a compact receipt and spends old authority",async()=>{
  const root=path.resolve(import.meta.dirname,"../.."),cwd=await mkdtemp(path.join(tmpdir(),"pi-motion-")),agent=path.join(cwd,"agent");
  const journal:string[]=[];
  const server=createServer((req,res)=>{
    if(req.method==="POST"){journal.push(req.url!);res.writeHead(204).end();return;}
    if(req.url!=="/0"){res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"});res.end(fixture("down"));
  });
  try{
    await mkdir(agent);await writeFile(path.join(agent,"computer-use-settings.json"),JSON.stringify({mode:"safe",escape:true}));
    server.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();if(!addr||typeof addr==="string")throw Error("No local port");
    const code=`${SCRIPT_HELPERS}
      await tools.computer_session({action:'begin',intent:'Check local wheel displacement'});
      try {
        const init=await tools.computer_open({at:'computer:machine/local',browser:'chrome',url:'http://127.0.0.1:${addr.port}/0'});
        if(init.outcome!=='observed'||!init.window)throw Error('No local browser');
        const page=await tools.computer_read({path:init.window,views:['dom']});
        if(!body(page).includes('Record 512'))throw Error('No list');
        const result=await tools.computer_scroll({window:init.window,x:208,y:198,delta_y:1,motion_only:true});
        if(result.outcome!=='delivered'||result.scroll_motion?.verdict!=='matched'||result.scroll_motion?.displacement_px!==100||
           result.application_effect!=='unverified'||result.action_attempts?.length!==1||result.observation!==null)throw Error('No bounded verified result: '+result.outcome);
        text(JSON.stringify(result.scroll_motion));
      } finally {await tools.computer_session({action:'end'});await closeAll();}`;
    const run=await new PiIntegrationTest({testName:'motion-rpc',artifactsDir:testArtifactsDir(import.meta.filename),cwd,transport:'rpc',timeoutMs:75000,
      piCommand:process.env.PI_COMPUTER_PI_COMMAND,environment:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:'1'},
      extensions:[path.join(root,'test/fixtures/codemode-extension.ts'),path.join(root,'src/index.ts'),'builtin:tool-search'],
      tools:['codemode','computer_session','computer_open','computer_read','computer_scroll','computer_delete'],
      conversation:[assistantMessage([toolCall({id:'motion',name:'codemode',arguments:{code},chunks:{kind:'fixed',size:65536}})],{stopReason:'toolUse'}),assistantMessage([text('Done.')])]
    }).run('Scroll down one notch in the disposable local list and verify its motion.');
    const report=getToolResultText(run,'motion');expect(getToolExecution(run,'motion').isError,report.slice(0,320)).toBe(false);
    const calls=nestedCalls(getToolExecutions(run),'motion');expect(calls.filter(t=>t.name==='computer_scroll')).toHaveLength(1);
    expect(calls.find(t=>t.name==='computer_delete')?.computer.status).toBe('closed');
    expect(journal).toHaveLength(2);expect(journal[0]).toBe('/0/wheel');expect(journal[1]).toMatch(/^\/0\/position-100(?:\.0+)?-0$/);
    console.log('MOTION-RPC',JSON.stringify({journal,receipt:calls.find(t=>t.name==='computer_scroll')?.computer.scroll_motion}));
  }finally{server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:5});}
},105000);
