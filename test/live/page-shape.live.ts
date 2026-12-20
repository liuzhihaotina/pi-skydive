import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as at } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { McpDriver } from "../../src/driver.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { WebBrowser } from "../../src/web-browser.ts";

// Independently rendered T versus L glyphs. The browser sees a single canvas, not DOM buttons.
const enabled=process.platform==="win32"&&process.env.LIVE_MACHINE==="local"&&process.env.LIVE_PAGE_SHAPE==="1";
test.skipIf(!enabled)("disposable Canvas: one trusted click after movement, scaling and colour change",async()=>{
  const gates=new Map<string,ServerResponse>(),journal:string[]=[];
  const server=createServer((req,res)=>{
    const [,route,id]=req.url!.split("/");
    if(route==="gate"){gates.set(id,res);return;}
    if(req.method==="POST"){journal.push(req.url!);res.writeHead(204).end();return;}
    if(route!=="scene"){res.writeHead(404).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});
    res.end(`<!doctype html><title>V11 canvas</title><style>body{margin:0;overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style><canvas></canvas>
    <script>
    const id=location.pathname.split('/').pop(),canvas=document.querySelector('canvas'),g=canvas.getContext('2d');
    const w=canvas.width=innerWidth,h=canvas.height=innerHeight;
    const s=8*Math.max(5,Math.round(Math.min(w*.07,h*.14)/8));
    const first={x:Math.round(.12*w),y:Math.round(.35*h),s};let active=first,kind='',selected=false;
    const paint=(x,y,u,v,c)=>{g.fillStyle=c;g.fillRect(Math.round(x),Math.round(y),Math.round(u),Math.round(v))};
    function tile({x,y,s},letter,tint){
      paint(x,y,s,s,tint?'#B94A32':'#AE3E24');
      if(letter==='T'){
        paint(x+s/8,y+s/8,3*s/4,s/4,'#FFFFFF');
        paint(x+s*3/8,y+s/4,s/4,5*s/8,'#FFFFFF');
      }else{
        paint(x+s/8,y+s/8,s/4,3*s/4,'#FFFFFF');
        paint(x+s/8,y+5*s/8,3*s/4,s/4,'#FFFFFF');
      }
    }
    function draw(){
      paint(0,0,w,h,'#F6F0E5');paint(.04*w,.04*h,.12*w,.09*h,'#172033');paint(.04*w,.04*h,.06*w,.09*h,'#009688');
      paint(.71*w,.8*h,.2*w,.1*h,selected?'#16853C':'#708090');
      tile(active,'T',!!kind);
      tile(kind?first:{x:w*.43,y:h*.34,s},kind==='duplicate'?'T':'L',false);
      if(kind==='cover')paint(active.x+active.s/2-5,active.y+active.s/2-5,10,10,'#000000');
      g.fillStyle='#172033';g.font='20px sans-serif';g.fillText('Canvas test / T',.24*w,.10*h);
    }
    draw();fetch('/gate/'+id).then(r=>r.text()).then(mode=>{
      kind=mode;active={x:Math.round(.59*w),y:Math.round(.31*h),s:Math.round(s*(kind==='small'?.8:1.25))};draw();
      requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/ready/'+id,{method:'POST'})));
    });
    canvas.addEventListener('click',e=>{
      const hit=e.isTrusted&&kind&&Math.abs(e.clientX-active.x-active.s/2)<active.s*.4&&Math.abs(e.clientY-active.y-active.s/2)<active.s*.4;
      fetch('/'+(hit?'hit':'wrong')+'/'+id,{method:'POST'});if(hit){selected=true;draw();}
    });
    </script>`);
  });
  const runtime=await findBundledRuntime(),human=new HumanStop(),mode=()=>"safe" as const;
  const d=new McpDriver({command:runtime.command,bundled:runtime,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"V11 temporary Canvas");
  let inside=false,reads=0,sends=0,snapshots=0;
  const s=new ComputerSession(d,mode,undefined,undefined,async (args,signal)=>{
    const web=await WebBrowser.launch(args,signal),real=web.browser.request.bind(web.browser);
    web.browser.request=async<T>(op:string,payload:object={},sig?:AbortSignal,ms?:number)=>{
      if(inside){
        if(op==="snapshot"||op==="act"||op==="check")snapshots++;
        if(op==="visualFrame"&&"point" in payload){sends++;expect(sends).toBe(1);expect(payload).toHaveProperty("frameId");}
        else if(op==="visualFrame"||op==="capturePageFrame")reads++;
      }
      return real<T>(op,payload,sig,ms);
    };return web;
  });
  const cwd=process.cwd(),r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const release=human.onStop(()=>{void r.cancelFlows();});
  try{
    server.listen(0,"127.0.0.1");await once(server,"listening");const a=server.address();if(!a||typeof a==="string")throw Error("No local port");
    const url=`http://127.0.0.1:${a.port}/scene/`;
    await s.beginDesktopActivity("Verify a moving glyph on a disposable loopback canvas");
    const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open_browser",browser:"chrome",url:url+0}));
    expect(opened.details.status).toBe("observed");const win=at("computer:window/"+opened.details.window_ref);
    const cases=process.env.LIVE_SHAPE_QUICK==="1"?["large","duplicate"]:["large","small","large","small","duplicate","cover"];
    for(const [i,kind] of cases.entries()){
      if(i){await r.read(win,cwd,["dom"]);expect((await r.browserAction(win,cwd,{action:"navigate",url:url+i})).details.status).toBe("delivered");}
      for(let j=0;j<150&&!gates.has(String(i));j++)await sleep(15);
      const gate=gates.get(String(i));expect(gate).toBeDefined();
      reads=sends=snapshots=0;inside=true;
      const begin=performance.now(),image=await r.read(win,cwd,["page-image"]);
      const {width:w,height:h,id}=image!.details.page_frame!,observation="frame:"+id;
      const region=(x:number,y:number,width:number,height:number)=>({x:Math.round(x*w),y:Math.round(y*h),width:Math.round(width*w),height:Math.round(height*h)});
      const within=region(.04,.22,.84,.46),anchor=region(.055,.06,.09,.05),lamp=region(.74,.82,.1,.05);
      const report=await r.vision({observation,within},cwd);
      expect(report.candidates,JSON.stringify(report)).toHaveLength(2);
      const initial=report.candidates.sort((a,b)=>a.x-b.x)[0];expect(initial.distinctive).toBe(true);
      const {x,y,width,height}=initial;const start=performance.now();
      gate!.end(kind);gates.delete(String(i));
      const done=await r.flow({action:"run",observation,visual:{anchor,steps:[{action:"click",when:{x,y,width,height,within,match:"shape",min_shift_px:130},
        expect:{...lamp,match:"#16853C"}}]},timeout_ms:kind==="cover"?2200:5000},cwd);
      const end=performance.now();inside=false;await sleep(75);
      const hits=journal.filter(v=>v===`/hit/${i}`||v===`/wrong/${i}`);
      console.log("SHAPE-CANVAS",JSON.stringify({kind,i,status:done.outcome,reason:done.reason,discovery:report.elapsed_ms,ms:+(end-start).toFixed(1),
        inclRead:+(end-begin).toFixed(1),reads,snapshots,sends,initial,location:done.location,hits,timeline:done.timeline?.events}));
      expect(snapshots).toBe(0);expect(journal).toContain(`/ready/${i}`);expect(human.stopped).toBe(false);
      if(kind==="small"||kind==="large"){
        expect(done.outcome).toBe("verified");expect(sends).toBe(1);expect(hits).toEqual([`/hit/${i}`]);
      }else{expect(["stopped","timed_out"]).toContain(done.outcome);expect(sends).toBe(0);expect(hits).toHaveLength(0);}
    }
  }finally{
    release();for(const gate of gates.values())gate.end("stop");
    try{await r.closeAll();}finally{server.close();server.closeAllConnections();}
  }
},75000);
