import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as at } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { McpDriver } from "../../src/driver.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { WebBrowser } from "../../src/web-browser.ts";

// A separate fixture connection changes the scene *after* the first image. Never read DOM targets,
// trigger input from the journal, or change the initial frame through an evaluate action.
const live = process.env.LIVE_MACHINE === "local" && process.env.LIVE_RELOCATION === "1";
test.skipIf(!live)("visual relocation on a disposable Chrome page: fixed, shifted, duplicate and late change", async () => {
  const journal: string[] = [], gates = new Map<string,ServerResponse>();
  const server = createServer((req,res) => {
    const [,op,id] = req.url!.split("/");
    if (op === "gate" || op === "drift") { gates.set(op+id, res); return; }
    if (req.method === "POST") { journal.push(req.url!); res.writeHead(204); res.end(); return; }
    if (op !== "test") { res.writeHead(404); res.end(); return; }
    res.setHeader("Content-Type","text/html; charset=utf-8");
    res.end(`<!doctype html><title>Moving tile local fixture</title><style>
      body{margin:0;background:#172033;overflow:hidden}div{position:fixed}
      .anchor{left:4vw;top:3vh;width:8vw;height:10vh;background:linear-gradient(90deg,white 50%,black 50%)}
      .tile{left:25vw;top:36vh;width:3.125vw;height:3.125vw;background:conic-gradient(#da3546 0 25%,#77e555 25% 50%,#3777ee 50% 75%,white 75%)}
      .tile:before{content:'';position:absolute;inset:32%;background:#181920}
      .lamp{left:70vw;top:35vh;width:14vw;height:20vh;background:#708090}
      .motion{top:88vh;width:5vw;height:2vh;background:orange;animation:bounce 0.75s linear infinite alternate}
      @keyframes bounce{to{transform:translateX(90vw)}}
    </style><div class=anchor></div><div class=tile></div><div class=lamp></div><div class=motion></div>
    <script>
      const id=location.pathname.split('/').pop(), tile=document.querySelector('.tile'), lamp=document.querySelector('.lamp');
      fetch('/gate/'+id).then(r=>r.text()).then(kind=>{
        if(kind==='monitor')lamp.style.background='#1e90ff';
        else {
          if(kind==='duplicate')document.body.append(tile.cloneNode(true));
          tile.style.left=kind.endsWith('left')?'20vw':'30vw';
          if(kind==='drift')fetch('/drift/'+id).then(r=>r.text()).then(()=>{
            tile.style.left='20vw';
            requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/drifted/'+id,{method:'POST'})));
          });
        }
        requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/changed/'+id,{method:'POST'})));
      });
      addEventListener('click',async e=>{
        await fetch('/'+(e.isTrusted&&e.target===tile?'hit':'wrong')+'/'+id,{method:'POST'});
        if(e.target===tile)lamp.style.background='#1e90ff';
      });
    </script>`);
  });
  const rt=await findBundledRuntime(), human=new HumanStop(), mode=()=>"safe" as const;
  const driver=new McpDriver({command:rt.command,bundled:rt,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"Local moving tile");
  let sent=0, late=false, drift="", samples=0;
  const s=new ComputerSession(driver,mode,undefined,undefined,async (opt,sig)=>{
    const web=await WebBrowser.launch(opt,sig);
    const real=web.browser.request.bind(web.browser);
    web.browser.request=async <T>(name:string,payload:object={},signal?:AbortSignal,timeout?:number)=>{
      if(name==="visualFrame" && "point" in payload){
        sent++;
        if (late) await sleep(310); // hold the last request past its freshness limit
      }
      const reply=await real<T>(name,payload,signal,timeout);
      // After the second readiness frame has been sampled, perturb the tile before final admission.
      if(drift && name==="visualFrame" && !("point" in payload) && ++samples===2){
        const key="drift"+drift;
        if(!gates.has(key))throw Error("No drift fixture");
        gates.get(key)!.end("move"); gates.delete(key);
        for(let j=0;j<100&&!journal.includes(`/drifted/${drift}`);j++)await sleep(15);
      }
      return reply;
    };
    return web;
  });
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const release=human.onStop(()=>{void r.cancelFlows();});
  try {
    server.listen(0,"127.0.0.1"); await once(server,"listening");
    const port=server.address(); if(!port||typeof port==="string")throw Error("No loopback fixture port");
    const url=`http://127.0.0.1:${port.port}/test/`;
    await s.beginDesktopActivity("Check movement and stale clicks on local test tiles");
    const opened=await r.perform(at("computer:machine/local"),process.cwd(),JSON.stringify({action:"open_browser",browser:"chrome",url:url+0}));
    expect(opened.details).toMatchObject({status:"observed",mode:"safe"});
    const win=at(`computer:window/${opened.details.window_ref}`);
    const cases=process.env.LIVE_RELOCATION_QUICK==="1"?["right","duplicate","monitor"]:
      ["fixed-right","right","left","fixed-left","fixed-left","left","right","fixed-right","duplicate","drift","late","monitor"];
    for(const [i,kind] of cases.entries()) {
      expect(human.stopped).toBe(false); sent=0; late=kind==="late"; drift=kind==="drift"?String(i):""; samples=0;
      if(i){
        // A monitor/relocation result is not input authority. Obtain an independent fresh Read.
        expect((await r.read(win,process.cwd(),["dom"]))?.details.status).toBe("observed");
        expect((await r.browserAction(win,process.cwd(),{action:"navigate",url:url+i})).details.status).toBe("delivered");
      }
      for(let j=0;j<100&&!gates.has("gate"+i);j++)await sleep(20);
      const initial=(await r.read(win,process.cwd(),["page-image"]))!;
      expect(initial.details.status).toBe("observed");
      const {id,width:w,height:h}=initial.details.page_frame!;
      const x=(n:number)=>Math.round(w*n),y=(n:number)=>Math.round(h*n);
      const anchor={x:x(.05),y:y(.05),width:x(.06),height:y(.06)};
      const when={x:x(.25)-3,y:y(.36)-3,width:x(.03125)+6,height:x(.03125)+6,match:"same",percent:95,tolerance:32};
      const lamp={x:x(.73),y:y(.4),width:x(.07),height:y(.1)};
      const observation="frame:"+id;
      const signal=gates.get("gate"+i)!; expect(signal).toBeDefined();
      let job;
      if(kind==="monitor")job=await r.flow({action:"start",observation,observe:{regions:[lamp]},timeout_ms:6000},process.cwd());
      signal.end(kind); gates.delete("gate"+i);
      for(let j=0;j<200&&!journal.includes(`/changed/${i}`);j++)await sleep(20);
      expect(journal).toContain(`/changed/${i}`);
      const tracked=!kind.startsWith("fixed-");
      const done=job ? await r.flow({action:"wait",id:job.id},process.cwd()) : await r.flow({action:"run",observation,
        visual:{anchor,steps:[{action:"click",when:{...when,...(tracked?{search_px:90,min_shift_px:20}:{})},expect:{...lamp,match:"#1E90FF"}}]},
        timeout_ms:4000},process.cwd());
      const hits=journal.filter(e=>e===`/hit/${i}`||e===`/wrong/${i}`);
      console.log(JSON.stringify({kind,elapsed:done.elapsed_ms,status:done.outcome,reason:done.reason,location:done.location,hits,timeline:done.timeline}));
      if(kind==="right"||kind==="left"){
        expect(done.outcome).toBe("verified");expect(sent).toBe(1);expect(hits).toEqual([`/hit/${i}`]);
        expect(Math.abs(done.location!.x - x(kind==="left"?.215625:.315625))).toBeLessThanOrEqual(2);
      } else {
        expect(hits).toHaveLength(0);
        expect(done.outcome).toBe(!tracked?"timed_out":kind==="monitor"?"verified":"stopped");
        if(kind==="duplicate")expect(done.reason).toMatch(/More than one/);
        if(kind==="late")expect(done.reason).toMatch(/expired/);
        if(kind==="drift"){
          expect(journal).toContain(`/drifted/${i}`);expect(sent).toBe(0);expect(done.reason).toMatch(/moved after readiness/);
        }
        if(kind==="monitor")expect(done.timeline?.events.map(e=>e.kind)).toEqual(["changed","settled","verified"]);
      }
    }
  } finally {
    release();for(const gate of gates.values())gate.end("stop");
    try { await r.closeAll(); } finally { server.close();server.closeAllConnections(); }
  }
});
