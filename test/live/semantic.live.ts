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

// An independent renderer and palette, no DOM button, text node or shared WinForms geometry.
const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_SEMANTIC==="1";
test.skipIf(!enabled)("semantic queries on a disposable Chrome canvas, including ambiguity and changed context",async()=>{
  const quick=process.env.LIVE_SEMANTIC_QUICK==="1";
  const cases=quick?["lens","bottom","duplicate"]:["lens","bottom","near","left","bottom","right","duplicate","ring","stale","other"];
  const gates=new Map<string,ServerResponse>(),events:string[]=[];
  const server=createServer((req,res)=>{
    const [,route,id]=req.url!.split("/");
    if(route==="gate"){gates.set(id,res);return;}
    if(req.method==="POST"){events.push(req.url!);res.writeHead(204).end();return;}
    if(route!=="test"||!/^\d+$/.test(id)||!cases[Number(id)]){res.writeHead(404).end();return;}
    const kind=cases[Number(id)];
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});
    res.end(`<!doctype html><title>Offline vision lab</title><style>body{margin:0;overflow:hidden}canvas{width:100vw;height:100vh;display:block}</style><canvas></canvas><script>
    const id=location.pathname.split('/').pop(),kind=${JSON.stringify(kind)},canvas=document.querySelector('canvas'),g=canvas.getContext('2d');
    const w=canvas.width=innerWidth,h=canvas.height=innerHeight,k=Math.min(w/1040,h/620);
    let accepted=false,perturbed=false;
    const side=Math.round(62*k), p=Math.round(.24*w+(+id%3)*.03*w),y=Math.round(.25*h),bottom=Math.round(.59*h);
    const left=[p-side-16,y,side,side],field=[p,y,Math.round(230*k),side],right=[p+field[2]+18,y,side,side];
    const cancel=[Math.round(.58*w),bottom,Math.round(145*k),side],alt=[Math.round(.33*w),bottom,Math.round(145*k),side];
    const wanted=kind==='left'?left:kind==='bottom'||kind==='near'?cancel:right;
    function tile(rect,label){
      const [x,y,a,b]=rect,c=kind==='left'||kind==='right'?'#244660':'#F9F8F5',ink=c==='#244660'?'#ffffff':'#182430';
      g.fillStyle=c;g.fillRect(x,y,a,b);g.fillStyle=ink;g.strokeStyle=ink;
      if(label==='lens'||label==='ring'){
        g.lineWidth=Math.max(3,Math.round(b*.075));g.beginPath();g.arc(x+.42*a,y+.42*b,.225*b,0,Math.PI*2);g.stroke();
        if(label==='lens'){g.beginPath();g.moveTo(x+.58*a,y+.58*b);g.lineTo(x+.81*a,y+.81*b);g.stroke()}
      }else{g.font=Math.round(26*k)+'px Segoe UI';g.textAlign='center';g.textBaseline='middle';g.fillText(label,x+a/2,y+b/2)}
    }
    function draw(){
      g.fillStyle='#848D9C';g.fillRect(0,0,w,h);
      g.fillStyle='#151515';g.fillRect(.045*w,.04*h,.13*w,.09*h);g.fillStyle='#fafafa';g.fillRect(.045*w,.04*h,.065*w,.09*h);
      tile(field,perturbed?'Other':'Search');tile(left,'lens');tile(right,kind==='ring'?'ring':'lens');
      tile([Math.round(.78*w),y,cancel[2],side],'Cancel');
      tile(alt,kind==='duplicate'?'Cancel':'Apply');tile(cancel,kind==='other'?'Cancel all':'Cancel');
      g.fillStyle=accepted?'#16853C':'#383838';g.fillRect(.7*w,.81*h,.18*w,.12*h);
    }
    draw();fetch('/gate/'+id).then(r=>r.text()).then(command=>{if(command==='change'){perturbed=true;draw();requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/changed/'+id,{method:'POST'})))}});
    canvas.addEventListener('click',e=>{
      const [x,y,a,b]=wanted,hit=e.isTrusted&&!perturbed&&e.clientX>=x&&e.clientX<x+a&&e.clientY>=y&&e.clientY<y+b;
      fetch('/'+(hit?'hit':'wrong')+'/'+id,{method:'POST'});if(hit){accepted=true;draw()}
    });
    </script>`);
  });
  const runtime=await findBundledRuntime(), human=new HumanStop(), mode=()=>"safe" as const;
  const d=new McpDriver({command:runtime.command,bundled:runtime,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"Local semantic canvas");
  let inside=false,reads=0,sends=0,dom=0;
  const s=new ComputerSession(d,mode,undefined,undefined,async(args,sig)=>{
    const web=await WebBrowser.launch(args,sig),real=web.browser.request.bind(web.browser);
    web.browser.request=async<T>(op:string,payload:object={},signal?:AbortSignal,ms?:number)=>{
      if(inside){
        if(op==="snapshot"||op==="act"||op==="check")dom++;
        if(op==="visualFrame"&&"point" in payload){sends++;expect(sends).toBe(1);expect(payload).toHaveProperty("frameId");}
        else if(op==="visualFrame"||op==="capturePageFrame")reads++;
      }
      return real<T>(op,payload,signal,ms);
    };return web;
  });
  const cwd=process.cwd(),r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const off=human.onStop(()=>{void r.cancelFlows();});
  try{
    server.listen(0,"127.0.0.1");await once(server,"listening");const a=server.address();if(!a||typeof a==="string")throw Error("No port");
    const url=`http://127.0.0.1:${a.port}/test/`;
    await s.beginDesktopActivity("Check OCR and relative positions on an isolated canvas");
    const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open_browser",browser:"chrome",url:url+0}));
    expect(opened.details.status).toBe("observed");const win=at("computer:window/"+opened.details.window_ref);
    for(const [i,kind] of cases.entries()){
      if(i){await r.read(win,cwd,["dom"]);expect((await r.browserAction(win,cwd,{action:"navigate",url:url+i})).details.status).toBe("delivered");}
      for(let n=0;n<100&&!gates.has(String(i));n++)await sleep(15);
      const gate=gates.get(String(i));expect(gate).toBeDefined();
      reads=sends=dom=0;inside=true;
      const begin=performance.now(),image=await r.read(win,cwd,["page-image"]);
      const {width:w,height:h,id}=image!.details.page_frame!,observation="frame:"+id;
      const box=(x:number,y:number,width:number,height:number)=>({x:Math.round(w*x),y:Math.round(h*y),width:Math.round(w*width),height:Math.round(h*height)});
      const within=box(.045,.18,.91,.55),anchor=box(.06,.055,.10,.055),lamp=box(.74,.83,.08,.05);
      const find=kind==="near"?{text:"Cancel",relative:{text:"Apply",side:"right",max_gap_px:220}}:
        ["bottom","duplicate","other"].includes(kind)?{text:"Cancel",zone:"bottom"}:{icon:"magnifier",relative:{text:"Search",side:kind==="left"?"left":"right"}};
      const report=await r.vision({observation,within,find},cwd), hit=report.semantic!;
      const base={kind,i,verdict:hit.verdict,surfaces:hit.surfaces,ocr:hit.ocr_ms,resolve:report.elapsed_ms,point:hit.point};
      const changed=kind==="stale";
      gate!.end(changed?"change":"keep");gates.delete(String(i));
      expect(reads).toBe(1);expect(dom).toBe(0);
      if(["duplicate","other","ring"].includes(kind)||!hit.when){
        console.log("SEM-PAGE",JSON.stringify({...base,reads,dom,sends}));inside=false;
        expect(hit.when).toBeUndefined();
        expect(["duplicate","other","ring"]).toContain(kind);
        expect(hit.verdict).toBe(kind==="duplicate"?"ambiguous":"missing");expect(sends).toBe(0);continue;
      }
      if(changed){for(let n=0;n<80&&!events.includes(`/changed/${i}`);n++)await sleep(20);expect(events).toContain(`/changed/${i}`);}
      const flow=performance.now();
      const done=await r.flow({action:"run",observation,visual:{anchor,steps:[{action:"click",when:hit.when,expect:{...lamp,match:"#16853C"}}]},timeout_ms:4500},cwd);
      const end=performance.now();inside=false;await sleep(70);
      const journal=events.filter(e=>e===`/hit/${i}`||e===`/wrong/${i}`);
      console.log("SEM-PAGE",JSON.stringify({...base,status:done.outcome,reason:done.reason,flow:+(end-flow).toFixed(1),inclRead:+(end-begin).toFixed(1),reads,dom,sends,journal}));
      expect(dom).toBe(0);expect(human.stopped).toBe(false);expect(sends).toBe(changed?0:1);
      expect(done.outcome).toBe(changed?"stopped":"verified");expect(journal).toEqual(changed?[]:[`/hit/${i}`]);
    }
  }finally{
    off();for(const gate of gates.values())gate.end("stop");
    try{await r.closeAll();}finally{server.close();server.closeAllConnections();}
  }
},85000);
