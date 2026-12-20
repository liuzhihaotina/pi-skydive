import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assistantMessage, getToolExecution, getToolExecutions, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { nestedCalls, SCRIPT_HELPERS } from "../fixtures/standalone-computer.ts";

// Opt in only. Synthetic color chart in a disposable browser. Coordinates come from the page-image, not the DOM.
test.skipIf(process.env.LIVE_MACHINE !== "local" || process.env.LIVE_VISUAL_FLOW !== "1")("Pi: frame-bound visual click, effect and no replay", async () => {
  const root = path.resolve(import.meta.dirname, "../.."), cwd = await mkdtemp(path.join(tmpdir(), "pi-chart-"));
  const agent = path.join(cwd, "agent"), journal: string[] = [];
  const server = createServer((req, res) => {
    if (req.url !== "/") {
      if (req.method === "POST") journal.push(req.url!);
      res.writeHead(204); res.end(); return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Disposable visual chart</title><style>
      body {margin:0; background:#182031; overflow:hidden} div {position:fixed}
      .mark {left:4vw;top:5vh;width:8vw;height:8vh;background:linear-gradient(90deg,white 50%,black 50%)}
      .pad,.result {left:20vw;top:35vh;width:20vw;height:20vh;background:#696969}
      .result {left:60vw;background:#708090}
      .motion {top:85vh;width:8vw;height:1vh;background:orange;animation:move 1s linear infinite alternate}
      @keyframes move {to{transform:translateX(90vw)}}
      </style><div class=mark></div><div class=pad></div><div class=result></div><div class=motion></div>
      <script>let ready=false; const pad=document.querySelector('.pad');
      setTimeout(()=>{pad.style.background='#32cd32';ready=true},850);
      addEventListener('click',async e=>{
        const valid=e.isTrusted && e.target===pad && ready;
        await fetch(valid?'/hit':'/unexpected',{method:'POST'});
        if(valid) document.querySelector('.result').style.background='#1e90ff';
      });</script>`);
  });
  try {
    await mkdir(agent); await writeFile(path.join(agent, "computer-use-settings.json"),JSON.stringify({mode:"safe",escape:true}));
    server.listen(0,"127.0.0.1"); await once(server,"listening");
    const bound = server.address(); if (!bound || typeof bound === "string") throw Error("No fixture port");
    const code = `${SCRIPT_HELPERS}
      await tools.computer_session({action:'begin',intent:'Local browser visual flow test'});
      try {
        const opened=await tools.computer_open({at:'computer:machine/local',browser:'chrome',url:'http://127.0.0.1:${bound.port}/'});
        if(opened.outcome!=='observed'||!opened.window)throw Error('No test browser');
        const read=await tools.computer_read({path:opened.window,views:['page-image']});
        const note=body(read), size=/Image: (\\d+)x(\\d+)/.exec(note), frame=/frame:[a-zA-Z0-9_-]+/.exec(note);
        if(!size||!frame||!note.includes('(safe)'))throw Error('No SAFE page frame: '+note.slice(0,360));
        const x=p=>Math.round(+size[1]*p), y=p=>Math.round(+size[2]*p);
        const anchor={x:x(.05),y:y(.06),width:x(.06),height:y(.06)};
        const when={x:x(.25),y:y(.4),width:x(.10),height:y(.10),match:'#32CD32'};
        const expect={x:x(.65),y:y(.4),width:x(.10),height:y(.10),match:'#1E90FF'};
        const start=await tools.computer_flow({action:'start',observation:frame[0],visual:{anchor,steps:[{action:'click',when,expect}]},timeout_ms:10000});
        if(start.outcome!=='running')throw Error('Start: '+start.text);
        const done=await tools.computer_flow({action:'wait',id:start.id});
        if(done.outcome!=='verified'||done.backend!=='page-visual'||done.action_attempts.length!==1)throw Error('Result: '+done.text);
        text('Visual click verified in '+done.elapsed_ms+' ms / '+done.samples+' samples.');
        if (${process.env.LIVE_MONITOR === "1"}) {
          const again=await tools.computer_read({path:opened.window,views:['page-image']});
          const obs=/frame:[a-zA-Z0-9_-]+/.exec(body(again));
          if(!obs)throw Error('No second frame');
          const observer=await tools.computer_flow({action:'start',observation:obs[0],observe:{regions:[{x:x(.65),y:y(.4),width:40,height:30}],until:'cancel'}});
          if(observer.outcome!=='running'||observer.timeline?.first_frame_ms===undefined)throw Error('Monitor not armed: '+observer.text);
          const final=await tools.computer_flow({action:'cancel',id:observer.id});
          if(final.outcome!=='cancelled'||final.action_attempts.length!==0)throw Error('Monitor did not cancel');
          text('Read-only monitor armed and cancelled.');
        }
      }finally{await tools.computer_session({action:'end'});await closeAll();}`;
    const run=await new PiIntegrationTest({testName:"page-visual",artifactsDir:testArtifactsDir(import.meta.filename),cwd,transport:"rpc",timeoutMs:90000,
      piCommand:process.env.PI_COMPUTER_PI_COMMAND,environment:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:"1"},
      extensions:[path.join(root,"test/fixtures/codemode-extension.ts"),path.join(root,"src/index.ts"),"builtin:tool-search"],
      tools:["codemode","computer_session","computer_open","computer_read","computer_flow","computer_delete"],
      conversation:[assistantMessage([toolCall({id:"chart",name:"codemode",arguments:{code},chunks:{kind:"fixed",size:65536}})],{stopReason:"toolUse"}),assistantMessage([text("Done.")])],
    }).run("Test only the color chart on the local server.");
    const report=getToolResultText(run,"chart");
    expect(getToolExecution(run,"chart").isError, report.slice(0,550)).toBe(false);
    const calls=nestedCalls(getToolExecutions(run),"chart");
    expect(calls.filter(c=>c.name==="computer_flow").map(c=>c.computer.outcome)).toEqual(process.env.LIVE_MONITOR === "1"
      ? ["running","verified","running","cancelled"] : ["running","verified"]);
    expect(journal).toEqual(["/hit"]);
    expect(calls.find(c=>c.name==="computer_delete")?.computer.status).toBe("closed");
    console.log(report.split("\n")[0]);
  } finally { server.close(); server.closeAllConnections(); await rm(cwd,{recursive:true,force:true}); }
});
