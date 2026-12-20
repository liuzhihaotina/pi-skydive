import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assistantMessage, getToolExecution, getToolExecutions, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { nestedCalls, SCRIPT_HELPERS } from "../fixtures/standalone-computer.ts";
import { scanPage, previewKeys, prices, previewCopy } from "../fixtures/scan-page.ts";

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_SCAN_RPC==="1";
const message=(id:string,code:string)=>assistantMessage([toolCall({id,name:"codemode",arguments:{code:SCRIPT_HELPERS+code},delayMs:0,chunks:{kind:"fixed",size:65536}})],{stopReason:"toolUse"});
// All strategies see the same three records. Each includes its own grounding reads and OCR cold start.
// The provider is scripted. No estimate of a user's inference latency, token usage or cost.
test.skipIf(!enabled)("real Pi and disposable Chrome: separate turns, one script, one batch",async()=>{
  const root=path.resolve(import.meta.dirname,"../.."),cwd=await mkdtemp(path.join(tmpdir(),"pi-scan-")),agent=path.join(cwd,"agent");
  const journal:string[]=[];
  const server=createServer((req,res)=>{
    if(req.method==="POST"){journal.push(req.url!);res.writeHead(204).end();return;}
    if(!/^\/\d+$/.test(req.url??"")){res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(scanPage());
  });
  try {
    await mkdir(agent);await writeFile(path.join(agent,"computer-use-settings.json"),JSON.stringify({mode:"safe",escape:true}));
    server.listen(0,"127.0.0.1");await once(server,"listening");const a=server.address();if(!a||typeof a==="string")throw Error("No local port");
    const common=`
      const keys=${JSON.stringify(previewKeys.slice(0,3))};
      const collect=async indices=>{
        const shot=await tools.computer_read({path:'computer:localview',views:['page-image']});
        const note=body(shot),size=/Image: (\\d+)x(\\d+)/.exec(note),frame=/frame:[a-zA-Z0-9_-]+/.exec(note);
        if(!size||!frame||!note.includes('(safe)'))throw Error('Missing SAFE frame');
        const box=(x,y,width,height)=>({x:Math.round(x*size[1]),y:Math.round(y*size[2]),width:Math.round(width*size[1]),height:Math.round(height*size[2])});
        const first=box(.065,.105,.295,.103);
        const rows=indices.map(i=>({...first,key:keys[i],y:first.y+i*Math.round(.135*size[2])}));
        const result=await tools.computer_scan({observation:frame[0],language:'en-US',preview:{rows,anchor:box(.45,.055,.12,.065),heading:box(.45,.23,.4,.12),body:box(.44,.39,.47,.48),verb:'Preview',end:'Complete'}});
        if(result.outcome!=='verified'||result.items?.length!==rows.length)throw Error('No verified preview: '+result.outcome);
        return result.items.map(item=>[item.key,item.text]);
      };`;
    const order=process.env.LIVE_SCAN_FULL==="1"?["step","bundle","batch","batch","step","bundle","bundle","batch","step"]:["step","bundle","batch"];
    for(const [i,strategy] of order.entries()) {
      const init=`
        await tools.computer_session({action:'begin',intent:'Review local records'});
        const opened=await tools.computer_open({at:'computer:machine/local',browser:'chrome',url:'http://127.0.0.1:${a.port}/${i}'});
        if(opened.outcome!=='observed'||!opened.window)throw Error('No window');
        const named=await tools.computer_window({window:opened.window,action:'name',as:'localview'});
        if(named.outcome==='refused')throw Error('Cannot name temporary browser');text('Ready');`;
      const main=strategy==="step"?["first","second","third"]:[strategy];
      const work=main.map((id,j)=>message(id,common+(strategy==="bundle"?
        `const values=[];for(let i=0;i<3;i++)values.push(...await collect([i]));text(JSON.stringify(values));`:
        `text(JSON.stringify(await collect([${strategy==="step"?j:"0,1,2"}])));`)));
      const start=performance.now();
      const run=await new PiIntegrationTest({testName:`scan-${i}`,artifactsDir:testArtifactsDir(import.meta.filename),cwd,transport:"rpc",timeoutMs:75000,
        piCommand:process.env.PI_COMPUTER_PI_COMMAND,environment:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:"1"},
        extensions:[path.join(root,"test/fixtures/codemode-extension.ts"),path.join(root,"src/index.ts"),"builtin:tool-search"],
        tools:["codemode","computer_session","computer_open","computer_window","computer_read","computer_scan","computer_delete"],
        conversation:[message("init",init),...work,message("close",`await tools.computer_session({action:'end'});await closeAll();text('Closed');`),assistantMessage([text("Done.")])]
      }).run("Review the three approved preview panels in the local temporary test window and return their printed lines.");
      const processMs=+(performance.now()-start).toFixed(1);
      for(const id of ["init",...main,"close"])expect(getToolExecution(run,id).isError,getToolResultText(run,id).slice(0,360)).toBe(false);
      const trace=(type:string,id:string)=>run.traceEvents.find(t=>t.type===type && (t.event as {toolCallId?:string})?.toolCallId===id)!;
      const x=trace("tool_execution_start",main[0]),y=trace("tool_execution_end",main.at(-1)!);
      const delta=(from:typeof x,to:typeof x)=>+((to.monotonicMs??to.timestamp)-(from.monotonicMs??from.timestamp)).toFixed(1);
      const result=main.map(id=>getToolResultText(run,id)).join("\n");
      for(const j of [0,1,2])for(const label of [previewKeys[j],previewCopy[j],prices[j]])expect(result).toContain(label);
      const calls=main.flatMap(id=>nestedCalls(getToolExecutions(run),id));
      const receipts=calls.filter(c=>c.name==="computer_scan").map(c=>c.computer);
      const hits=journal.filter(e=>e.startsWith(`/${i}/`));
      const providerGaps=run.providerRequests.filter(e=>e.sequence>x.sequence&&e.sequence<y.sequence).length;
      const n=strategy==="batch"?1:3;
      expect(hits).toEqual([0,1,2].flatMap(j=>[`/${i}/hit${j}`,`/${i}/ready${j}`]));
      expect(calls.length).toBe(2*n);expect(receipts).toHaveLength(n);expect(receipts.every(c=>c.outcome==="verified")).toBe(true);
      expect(nestedCalls(getToolExecutions(run),"close").find(c=>c.name==="computer_delete")?.computer.status).toBe("closed");
      expect(providerGaps).toBe(strategy==="step"?2:0);
      const sum=(k:string)=>receipts.reduce((a,v)=>a+Number(v[k]),0);
      console.log("SCAN-RPC",JSON.stringify({i,strategy,providerGaps,allRequests:run.providerRequests.length,tools:calls.length,scans:n,hits,
        frames:sum("frames")+n,ocrCalls:sum("ocr_calls"),ocrMs:sum("ocr_ms"),scanMs:sum("elapsed_ms"),bytes:Buffer.byteLength(result),
        mainMs:delta(x,y),fromRequestMs:delta(run.providerRequests[0],y),processMs}));
    }
  }finally{server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:5});}
},300000);
