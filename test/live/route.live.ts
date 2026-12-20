import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as at } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { McpDriver } from "../../src/driver.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { WebBrowser } from "../../src/web-browser.ts";

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_ROUTE==="1";
const quick=process.env.LIVE_ROUTE_QUICK==="1";
const channel=process.env.LIVE_ROUTE_EDGE==="1"?"msedge":"chrome";
const cases=quick?["button","canvas","duplicate","disabled"]:
  ["button","canvas","button","canvas","canvas","button","button","canvas","canvas","button","button","canvas",
    "duplicate","disabled","form","dialog","hidden","wrong","noop","late","blank","already","guard"];
const page=(kind:string,id:number)=>`<!doctype html><title>Route fixture ${id}</title>
<style>body{margin:0;overflow:hidden}canvas{display:block}button,input{font:18px sans-serif;margin:20px;padding:10px}</style>
${kind==="canvas"||kind==="wrong"||kind==="guard"?'<canvas></canvas>':kind==="blank"?'<p>Nothing to click</p>':`
  <input aria-label="Query"><button type="button" ${kind==="disabled"?'disabled':kind==="hidden"?'hidden':''}>Search</button>
  ${kind==="duplicate"?'<button type="button">Search</button>':''}<output data-testid="Result">Idle</output>
  ${kind==="dialog"?'<dialog open>Busy</dialog>':''}`}
<script>
const kind=${JSON.stringify(kind)}, key=${id}; const record=s=>fetch('/event/'+key+'/'+s,{method:'POST'});
const canvas=document.querySelector('canvas');
if(canvas){
 const g=canvas.getContext('2d'),w=canvas.width=innerWidth,h=canvas.height=innerHeight;
 const rect=(x,y,a,b,c)=>{g.fillStyle=c;g.fillRect(w*x,h*y,w*a,h*b)};
 rect(0,0,1,1,'#24384B');rect(.05,.05,.1,.08,'white');rect(.05,.05,.05,.08,'black');rect(.7,.79,.19,.12,'#708090');
 rect(.34,.34,.21,.15,'#F2F6FA');g.fillStyle='#182028';g.font=Math.round(w*.028)+'px Segoe UI';g.textAlign='center';g.textBaseline='middle';
 g.fillText(kind==='wrong'?'Reset':'Search',w*.445,h*.415);
 canvas.onclick=e=>{const ok=e.isTrusted&&e.clientX>=.34*w&&e.clientX<.55*w&&e.clientY>=.34*h&&e.clientY<.49*h;
  record(ok?'hit':'wrong'); if(ok)setTimeout(()=>rect(.7,.79,.19,.12,'#32CD32'),90);};
}else if(kind!=='blank'){
 const button=document.querySelector('button');
 if(kind==='already')document.querySelector('output').textContent='Ready';
 if(kind==='form'){const form=document.createElement('form');document.body.append(form);form.append(button);form.onsubmit=e=>e.preventDefault();}
 document.querySelector('input').oninput=e=>record(e.target.value==='测试  ab 13'?'input':'wrong');
 document.addEventListener('click',e=>{record(e.target===button && e.isTrusted?'hit':'wrong');
  if(kind!=='noop')setTimeout(()=>document.querySelector('output').textContent='Ready',90)});
}
</script>`;

test.skipIf(!enabled)("one requested button, automatic DOM or painted route, no speculative second dispatch",async()=>{
  const events:string[]=[];const server=createServer((req,res)=>{
    if(req.method==="POST"){events.push(req.url!);res.writeHead(204).end();return;}
    const match=/^\/(\d+)$/.exec(req.url??"");if(!match||!cases[+match[1]]){res.writeHead(204).end();return;}
    const id=+match[1];res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(page(cases[id],id));
  });
  const runtime=await findBundledRuntime(), human=new HumanStop(),mode=()=>"safe" as const;
  const driver=new McpDriver({command:runtime.command,bundled:runtime,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"V13 route fixture");
  let record=false,ops:string[]=[],late=false,guard=false;const cwd=process.cwd();
  const s=new ComputerSession(driver,mode,undefined,undefined,async(args,signal)=>{
    const web=await WebBrowser.launch(args,signal),run=web.browser.request.bind(web.browser);
    web.browser.request=async<T>(op:string,payload:object={},sig?:AbortSignal,ms?:number)=>{
      if(record)ops.push(op==="visualFrame"&&"point" in payload?"visualClick":op);
      if(guard && op==="visualFrame" && !("point" in payload)){
        guard=false;
        // The page itself adds a non-visual control. There is no pixel change to warn the matcher.
        await run("act",{action:"evaluate",expression:`(()=>{const x=document.createElement('button');x.hidden=true;document.body.append(x)})()`});
      }
      const answer=await run<T>(op,payload,sig,ms);
      if(late && op==="routeProbe"){
        late=false;
        // Deliberate test-page replacement AFTER discovery, not a dispatch route.
        await run("act",{action:"evaluate",expression:`document.querySelector('button').replaceWith(document.querySelector('button').cloneNode(true))`});
      }
      return answer;
    };
    return web;
  });
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true),release=human.onStop(()=>{void r.cancelFlows();});
  try{
    server.listen(0,"127.0.0.1");await once(server,"listening");const a=server.address();if(!a||typeof a==="string")throw Error("no local port");
    const url=`http://127.0.0.1:${a.port}/`;
    await s.beginDesktopActivity("Test automatic control routes on an isolated local page");
    const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open_browser",browser:channel,url:url+0}));
    expect(opened.details.status).toBe("observed");const win=at("computer:window/"+opened.details.window_ref);
    const frame=(await r.read(win,cwd,["page-image"]))!.details.page_frame!;
    const box=(x:number,y:number,width:number,height:number)=>({x:Math.round(frame.width*x),y:Math.round(frame.height*y),width:Math.round(frame.width*width),height:Math.round(frame.height*height)});
    const visual={within:box(.10,.2,.7,.45),anchor:box(.065,.06,.07,.055),expect:{...box(.73,.81,.11,.06),match:"#32CD32"}};
    const request={action:"click",window:win.source,label:"Search",expect:{test_id:"Result",value:"Ready"},visual};
    for(const [i,kind] of cases.entries()){
      if(i){await r.read(win,cwd,["dom"]);expect((await r.browserAction(win,cwd,{action:"navigate",url:url+i})).details.status).toBe("delivered");}
      if(i===0){
        const draft=await r.autoRoute({action:"draft",window:win.source,label:"Query",text:"测试  ab 13"},cwd);
        console.log("ROUTE-DRAFT",JSON.stringify(draft));expect(draft.outcome).toBe("verified");expect(draft.route).toBe("dom");
        expect(events).toEqual(["/event/0/input"]);events.length=0;
      }
      ops=[];record=true;late=kind==="late";guard=kind==="guard";
      const start=performance.now();
      const result=await r.autoRoute({...request,...(kind==="noop"?{timeout_ms:1300}:{})},cwd);
      const ms=+(performance.now()-start).toFixed(1);record=false;
      await sleep(70);const hits=events.filter(x=>x.startsWith(`/event/${i}/`));
      const shots=ops.filter(x=>x==="visualFrame"||x==="capturePageFrame"||x==="screenshot").length;
      console.log("ROUTE-PAGE",JSON.stringify({channel,i,kind,ms,hits,shots,ops,result}));
      expect(human.stopped).toBe(false);expect(hits).not.toContain(`/event/${i}/wrong`);
      if(kind==="button"||kind==="canvas"||kind==="noop"){
        expect(result.route).toBe(kind==="canvas"?"vision":"dom");expect(hits).toEqual([`/event/${i}/hit`]);
        expect(result.outcome).toBe(kind==="noop"?"timed_out":"verified");expect(result.action_attempts.length).toBe(1);
      }else{expect(hits).toHaveLength(0);expect(["refused","stopped","unknown"]).toContain(result.outcome);}
      if(kind!=="canvas"&&kind!=="wrong"&&kind!=="guard")expect(shots).toBe(0);
      if(kind==="guard"||kind==="late")expect(result.outcome).toBe("stopped");
      if(kind==="noop"){expect(result.effect).toBe("unknown");expect(ops).not.toContain("visualClick");}
    }
  }finally{release();try{await r.closeAll();}finally{server.close();server.closeAllConnections();}}
},85000);
