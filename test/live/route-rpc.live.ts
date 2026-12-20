import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assistantMessage, getToolExecution, getToolExecutions, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { nestedCalls, SCRIPT_HELPERS } from "../fixtures/standalone-computer.ts";

// Scripted provider calls are measured, not converted into real LLM inference times.
const enabled=process.platform==="win32"&&process.env.LIVE_MACHINE==="local"&&process.env.LIVE_ROUTE_RPC==="1";
const message=(id:string,name:string,args:Record<string,unknown>)=>assistantMessage([toolCall({id,name,arguments:args,delayMs:0,chunks:{kind:"fixed",size:65536}})],{stopReason:"toolUse"});
test.skipIf(!enabled)("real Pi RPC: compare separate tool turns with one bounded route on the same local page",async()=>{
  const root=path.resolve(import.meta.dirname,"../.."),cwd=await mkdtemp(path.join(tmpdir(),"pi-route-"));
  const agent=path.join(cwd,"agent"),journal:string[]=[];
  const server=createServer((req,res)=>{
    if(req.method==="POST"){journal.push(req.url!);res.writeHead(204).end();return;}
    if(!/^\/\d+$/.test(req.url??"")){res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});
    res.end(`<!doctype html><title>Offline test</title><button type="button">Search</button><output data-testid="Result">Idle</output><script>
    const button=document.querySelector('button');const record=v=>fetch(location.pathname+'/'+v,{method:'POST'});
    button.onclick=e=>{record(e.isTrusted?'hit':'wrong');setTimeout(()=>{document.querySelector('output').textContent='Ready';record('ready')},90)};
    </script>`);
  });
  try{
    await mkdir(agent);await writeFile(path.join(agent,"computer-use-settings.json"),JSON.stringify({mode:"safe",escape:true}));
    server.listen(0,"127.0.0.1");await once(server,"listening");const endpoint=server.address();
    if(!endpoint||typeof endpoint==="string")throw Error("no fixture port");
    // Rotate order so each variant appears first, second and last in a block. The bundle
    // is the important control: Codemode already supports hand-written one-turn plans.
    const order=process.env.LIVE_ROUTE_PROFILE==="1"?["step","bundle","route","route","step","bundle","bundle","route","step"]:["step","bundle","route"];
    for(const [i,strategy] of order.entries()){
      const routed=strategy==="route",batched=strategy==="bundle";
      const init=`${SCRIPT_HELPERS}
        await tools.computer_session({action:'begin',intent:'Compare two local control plans'});
        const opened=await tools.computer_open({at:'computer:machine/local',browser:'chrome',url:'http://127.0.0.1:${endpoint.port}/${i}'});
        if(opened.outcome!=='observed'||!opened.window)throw Error('No test page');
        const named=await tools.computer_window({window:opened.window,action:'name',as:'routebench'});
        if(named.outcome==='refused')throw Error('No local window');text('Prepared');`;
      const window="computer:routebench";
      // All computer_* tools are deferred in Pi; invoke them through the same Codemode wrapper on each turn.
      const turn=(id:string,tool:string,params:object,check:string)=>message(id,"codemode",{code:`${SCRIPT_HELPERS}\nconst v=await tools.${tool}(${JSON.stringify(params)}); if(!(${check})) throw Error(body(v).slice(0,240));text('OK');`});
      const combined=`${SCRIPT_HELPERS}
        const window='computer:routebench';
        const v=await tools.computer_read({path:window,views:['dom']});if(!body(v).includes('Search'))throw Error('No target');
        const c=await tools.computer_click({window,target:"getByRole('button', { name: 'Search', exact: true })"});if(c.outcome!=='delivered')throw Error('Not delivered');
        const e=await tools.computer_wait({window,conditions:[{target:{test_id:'Result'},value:'Ready'}],stable:2,interval_ms:60,timeout_ms:5000});
        if(e.verification?.verdict!=='satisfied')throw Error('Not verified');text('OK');`;
      const work=batched?[message('bundle','codemode',{code:combined})]:routed ? [turn("route","computer_route",{action:"click",window,label:"Search",expect:{test_id:"Result",value:"Ready"}},"v.outcome==='verified' && v.route==='dom'")] : [
        turn("read","computer_read",{path:window,views:["dom"]},"body(v).includes('Search')"),
        turn("click","computer_click",{window,target:"getByRole('button', { name: 'Search', exact: true })"},"v.outcome==='delivered'"),
        turn("wait","computer_wait",{window,conditions:[{target:{test_id:"Result"},value:"Ready"}],stable:2,interval_ms:60,timeout_ms:5000},"v.verification?.verdict==='satisfied'")];
      const start=performance.now();
      const run=await new PiIntegrationTest({testName:`route-${i}`,artifactsDir:testArtifactsDir(import.meta.filename),cwd,transport:"rpc",timeoutMs:60000,
        piCommand:process.env.PI_COMPUTER_PI_COMMAND,environment:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:"1"},
        extensions:[path.join(root,"test/fixtures/codemode-extension.ts"),path.join(root,"src/index.ts"),"builtin:tool-search"],
        tools:["codemode","computer_session","computer_open","computer_window","computer_read","computer_click","computer_wait","computer_route","computer_delete"],
        conversation:[message("init","codemode",{code:init}),...work,
          message("cleanup","codemode",{code:`${SCRIPT_HELPERS}\n await tools.computer_session({action:'end'});await closeAll();text('Closed');`}),
          assistantMessage([text("Done.")])]
      }).run("In a temporary local browser click Search once and verify that Result becomes Ready.");
      const elapsed=+(performance.now()-start).toFixed(1);
      const trace=(type:string,id:string)=>run.traceEvents.find(e=>e.type===type&&(e.event as {toolCallId?:string})?.toolCallId===id)!;
      const a=trace("tool_execution_start",routed||batched?strategy:"read"),b=trace("tool_execution_end",routed||batched?strategy:"wait");
      const main=routed||batched?[strategy]:["read","click","wait"];
      for(const k of ["init",...main,"cleanup"])
        expect(getToolExecution(run,k).isError,getToolResultText(run,k).slice(0,300)).toBe(false);
      const hits=journal.filter(v=>v.startsWith(`/${i}/`));expect(hits).toEqual([`/${i}/hit`,`/${i}/ready`]);
      if(routed)expect(nestedCalls(getToolExecutions(run),"route")[0]?.computer).toMatchObject({outcome:"verified",route:"dom"});
      expect(nestedCalls(getToolExecutions(run),"cleanup").find(c=>c.name==="computer_delete")?.computer.status).toBe("closed");
      const delta=(from:typeof a,to:typeof b)=>+((to.monotonicMs??to.timestamp)-(from.monotonicMs??from.timestamp)).toFixed(1);
      const providerGaps=run.providerRequests.filter(e=>e.sequence>a.sequence&&e.sequence<b.sequence).length;
      const mainTools=main.flatMap(id=>nestedCalls(getToolExecutions(run),id).map(t=>t.name));
      console.log("ROUTE-RPC",JSON.stringify({i,strategy,scriptedRequests:run.providerRequests.length,providerGaps,
        mainTools,firstRequestToVerified:delta(run.providerRequests[0],b),firstToolToVerified:delta(a,b),promptToTeardownMs:elapsed,hits}));
      expect(mainTools).toEqual(routed?["computer_route"]:["computer_read","computer_click","computer_wait"]);
      expect(providerGaps).toBe(routed||batched?0:2);
    }
  }finally{server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:5});}
},240000);
