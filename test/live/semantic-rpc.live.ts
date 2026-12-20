import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assistantMessage, getToolExecution, getToolExecutions, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { nestedCalls, SCRIPT_HELPERS } from "../fixtures/standalone-computer.ts";

// Scripted provider, real Pi RPC, real WinRT OCR, real disposable Chrome. No web account or network beyond loopback.
const enabled=process.platform==="win32"&&process.env.LIVE_MACHINE==="local"&&process.env.LIVE_SEMANTIC_RPC==="1";
test.skipIf(!enabled)("Pi: resolve one of two printed Cancel labels, pass the constrained when directly and verify a trusted click",async()=>{
  const root=path.resolve(import.meta.dirname,"../.."),cwd=await mkdtemp(path.join(tmpdir(),"pi-v12-rpc-"));
  const agent=path.join(cwd,"agent"),journal:string[]=[];
  const server=createServer((req,res)=>{
    if(req.url!=="/"){if(req.method==="POST")journal.push(req.url!);res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});
    res.end(`<!doctype html><title>Offline two labels</title><style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas>
    <script>
    const canvas=document.querySelector('canvas'),g=canvas.getContext('2d'),w=canvas.width=innerWidth,h=canvas.height=innerHeight;
    const rect=(x,y,a,b,fill)=>{g.fillStyle=fill;g.fillRect(x*w,y*h,a*w,b*h)};
    rect(0,0,1,1,'#213040');rect(.04,.04,.12,.09,'#F4F4F4');rect(.04,.04,.06,.09,'#090909');rect(.75,.8,.16,.1,'#708090');
    function label(x,y){rect(x,y,.18,.10,'#f4f4f4');g.fillStyle='#10203A';g.font=Math.round(w*.026)+'px Segoe UI';g.textAlign='center';g.textBaseline='middle';g.fillText('Cancel',(x+.09)*w,(y+.05)*h)}
    label(.15,.24);label(.48,.59);
    canvas.onclick=e=>{const ok=e.isTrusted&&e.clientX>w*.48&&e.clientX<w*.66&&e.clientY>h*.59&&e.clientY<h*.69;
      fetch(ok?'/hit':'/bad',{method:'POST'});if(ok)rect(.75,.8,.16,.1,'#32cd32')};
    </script>`);
  });
  try{
    await mkdir(agent);await writeFile(path.join(agent,"computer-use-settings.json"),JSON.stringify({mode:"safe",escape:true}));
    server.listen(0,"127.0.0.1");await once(server,"listening");const bound=server.address();if(!bound||typeof bound==="string")throw Error("No local port");
    const code=`${SCRIPT_HELPERS}
      await tools.computer_session({action:'begin',intent:'Locate a printed label in a local canvas'});
      try {
        const opened=await tools.computer_open({at:'computer:machine/local',browser:'chrome',url:'http://127.0.0.1:${bound.port}/'});
        if(opened.outcome!=='observed'||!opened.window)throw Error('No test page');
        const read=await tools.computer_read({path:opened.window,views:['page-image']});
        const note=body(read), size=/Image: (\\d+)x(\\d+)/.exec(note), source=/frame:[a-zA-Z0-9_-]+/.exec(note);
        if(!size||!source||!note.includes('(safe)'))throw Error('No SAFE frame');
        const box=(x,y,width,height)=>({x:Math.round(x*size[1]),y:Math.round(y*size[2]),width:Math.round(width*size[1]),height:Math.round(height*size[2])});
        const observation=source[0],within=box(.06,.19,.72,.55);
        const found=await tools.computer_vision({observation,within,find:{text:'Cancel',zone:'bottom'}});
        if(found.outcome!=='observed'||found.semantic?.verdict!=='unique'||!found.semantic.when)throw Error('No unique target: '+found.text);
        const done=await tools.computer_flow({action:'run',observation,visual:{anchor:box(.055,.055,.09,.05),steps:[{
          action:'click',when:found.semantic.when,expect:{...box(.77,.82,.1,.05),match:'#32CD32'}}]}});
        if(done.outcome!=='verified'||done.action_attempts?.length!==1)throw Error('Not verified: '+done.text);
        text('Visual lookup '+found.elapsed_ms+' ms; click and verify '+done.elapsed_ms+' ms.');
      } finally {await tools.computer_session({action:'end'});await closeAll();}`;
    const run=await new PiIntegrationTest({testName:"semantic-rpc",artifactsDir:testArtifactsDir(import.meta.filename),cwd,transport:"rpc",timeoutMs:90000,
      piCommand:process.env.PI_COMPUTER_PI_COMMAND,environment:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:"1"},
      extensions:[path.join(root,"test/fixtures/codemode-extension.ts"),path.join(root,"src/index.ts"),"builtin:tool-search"],
      tools:["codemode","computer_session","computer_open","computer_read","computer_vision","computer_flow","computer_delete"],
      conversation:[assistantMessage([toolCall({id:"semantic",name:"codemode",arguments:{code},chunks:{kind:"fixed",size:65536}})],{stopReason:"toolUse"}),assistantMessage([text("Done.")])]
    }).run("Verify the bottom Cancel label on a local synthetic canvas.");
    const report=getToolResultText(run,"semantic");expect(getToolExecution(run,"semantic").isError,report.slice(0,550)).toBe(false);
    const calls=nestedCalls(getToolExecutions(run),"semantic");
    expect(calls.filter(c=>c.name==="computer_vision")).toHaveLength(1);
    expect(calls.find(c=>c.name==="computer_flow")?.computer.outcome).toBe("verified");
    expect(calls.find(c=>c.name==="computer_delete")?.computer.status).toBe("closed");
    expect(journal).toEqual(["/hit"]);
    console.log("SEM-RPC",JSON.stringify({lookup:calls.find(c=>c.name==="computer_vision")?.computer.elapsed_ms,
      run:calls.find(c=>c.name==="computer_flow")?.computer.elapsed_ms,hits:journal.length}));
  }finally{server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true});}
},110000);
