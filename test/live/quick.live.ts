import { RpcClient } from "@earendil-works/pi-coding-agent";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir,mkdtemp,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { expect,test } from "vitest";

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_QUICK_COMMANDS==="1";
const browser=process.env.LIVE_QUICK_EDGE==="1"?"msedge":"chrome";
const full=process.env.LIVE_QUICK_FULL==="1";
const html=`<!doctype html><meta charset="utf-8"><title>Local reading test</title>
<style>body{margin:0;background:#e9f0f6}#pane{height:350px;width:460px;overflow:auto;position:absolute;top:10px;left:10px;background:white}p{height:45px;font:21px system-ui}</style>
<div id="pane"></div><script>
 let pane=document.querySelector('#pane');for(let i=0;i<80;i++){const p=document.createElement('p');p.textContent='Row '+(i+1)+' : '+['Review motion','Check display','Camera records','Read report','Delivery state'][i%5]+' '+(i*3571+321);p.style.background='rgb('+(210+i%5*8)+','+(215+i%6*6)+',247)';p.style.paddingLeft=(i*17%37+12)+'px';pane.append(p)}
 const log=s=>fetch('/event'+location.pathname+'/'+s,{method:'POST'});
 pane.scrollTop=500;let block=false;
 window.addEventListener('wheel',e=>{log(e.isTrusted && pane.contains(e.target)?'wheel':'bad');const initial=pane.scrollTop;
   if(block)e.preventDefault();setTimeout(()=>log('dy'+Math.round(pane.scrollTop-initial)),95)},{passive:false});
 document.addEventListener('visibilitychange',()=>log(document.visibilityState));
 window.addEventListener('focus',()=>log('focused'));window.addEventListener('blur',()=>log('blurred'));
 log('initial-'+document.visibilityState+'-'+document.hasFocus());
 visualViewport.addEventListener('resize',()=>log('scale'+Math.round(visualViewport.scale*100)));
 const stream=new EventSource('/control'+location.pathname);
 stream.onmessage=e=>{if(e.data==='ignore'){block=true;log('ignoring')}if(e.data==='change'){pane.scrollTop+=50;log('changed')}
 if(e.data==='replace'){const clone=pane.cloneNode(true);pane.replaceWith(clone);pane=clone;log('replaced')}
 if(e.data==='dialog'){const d=document.createElement('dialog');d.textContent='Paused';document.body.append(d);d.showModal();log('dialog')}};
</script>`;

test.skipIf(!enabled)("real Pi RPC: local typed commands, independent wheel, tab and zoom events, zero provider requests",async()=>{
  const cwd=await mkdtemp(path.join(tmpdir(),"pi-quick-")),agent=path.join(cwd,"agent");
  const journal:string[]=[],notifications:string[]=[],events:string[]=[];
  const controls=new Map<string,(action:string)=>void>();
  let requests=0,setup="",nextCode:string|undefined;
  const server=createServer((req,res)=>{
    const url=req.url??"";
    if(url.startsWith("/event/")){journal.push(url.slice(6));res.writeHead(204).end();return;}
    if(url.startsWith("/control/")){
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});res.write(": active\n\n");
      controls.set(url.slice(8),action=>{res.write(`data: ${action}\n\n`);});return;
    }
    if(url==="/v1/chat/completions"){
      req.resume();requests++;const code=nextCode;nextCode=undefined;
      const delta=code?{tool_calls:[{index:0,id:"fixture"+requests,type:"function",function:{name:"codemode",arguments:JSON.stringify({code})}}]}:{content:"Local provider reached"};
      res.writeHead(200,{"Content-Type":"text/event-stream"});res.write("data: "+JSON.stringify({id:"quick-"+requests,object:"chat.completion.chunk",model:"local",choices:[{index:0,delta,finish_reason:code?"tool_calls":"stop"}]})+"\n\n");res.end("data: [DONE]\n\n");return;
    }
    if(!["/first","/second"].includes(url)){res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(html.replace('Local reading test',url==='/first'?'Local first list':'Local second list'));
  });
  let client:RpcClient|undefined,prepared=false,cleanupStarted=false;
  const cleanup=`const d=await tools.computer_delete({path:'computer:session'});if(d.outcome!=='closed')throw Error('cleanup');text('closed');`;
  try{
    await mkdir(agent);await writeFile(path.join(agent,"computer-use-settings.json"),JSON.stringify({mode:"safe",escape:true}));
    server.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();if(!addr||typeof addr==="string")throw Error("No local port");
    const url=`http://127.0.0.1:${addr.port}`;
    const cli=process.env.PI_QUICK_CLI??path.join(path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),"cli.js");
    const c=client=new RpcClient({cwd,cliPath:cli,provider:"quick-test",model:"local",
      env:{PI_CODING_AGENT_DIR:agent,PI_COMPUTER_USE_FAST:"1",PI_OFFLINE:"1",QUICK_LOOPBACK:url+"/v1"},
      args:["--no-session","--no-extensions","--no-mcp","--no-skills","--no-context-files","--no-approve",
        "-e","builtin:tool-search","-e","builtin:codemode","-e",path.resolve("test/fixtures/quick-provider.ts"),"-e",path.resolve("src/index.ts"),"--tools","+codemode"]});
    c.onEvent(e=>{
      const evt=e as unknown as {type:string;message?:string;method?:string;isError?:boolean};events.push(evt.type);
      if(evt.type==="extension_ui_request" && evt.method==="notify" && typeof evt.message==="string" && /^(Quick|Local quick|Computer mode:)/.test(evt.message))notifications.push(evt.message);
      if(evt.type==="tool_execution_end" && evt.isError)events.push("fixture-error");
    });
    await c.start();expect((await c.getCommands()).some(cmd=>cmd.name==="computer-quick")).toBe(true);
    expect((await c.getState()).model?.provider).toBe("quick-test");
    expect(await c.prompt("/computer-mode")).toBe("handled");expect(notifications.at(-1)).toContain("SAFE");
    setup=`await tools.computer_session({action:'begin',intent:'Read two synthetic local pages'});
      const opened=await tools.computer_open({at:'computer:machine/local',browser:'${browser}',url:'${url}/first'});
      if(!opened.window||opened.outcome!=='observed')throw Error('No test browser');
      const named=await tools.computer_window({action:'name',window:opened.window,as:'testlist'});
      if(named.outcome==='refused')throw Error('No name');
      const tab=await tools.computer_browser({window:opened.window,action:'new_tab',url:'${url}/second'});
      if(tab.outcome!=='delivered')throw Error('No second tab');
      await tools.computer_session({action:'end'});text('ready');`;
    const normal=async(prompt:string,code?:string)=>{
      const n=requests;nextCode=code;
      const run=await c.promptAndWait(prompt,undefined,35000);
      expect(run.some(e=>e.type==="agent_start")).toBe(true);expect(requests-n).toBe(code?2:1);
    };
    prepared=true;await normal("Prepare the local test windows.",setup);expect(events).not.toContain("fixture-error");
    await sleep(170);expect(controls.has('/second')).toBe(true);console.log('QUICK-START',JSON.stringify(journal));
    const local=async(command:string,needle:string)=>{
      const before=requests,begin=events.length,ui=notifications.length,offset=journal.length,t=performance.now();
      const disposition=await c.prompt(command);
      const ms=+(performance.now()-t).toFixed(1);await sleep(145);
      const newEvents=events.slice(begin),newUI=notifications.slice(ui),hits=journal.slice(offset);
      console.log('QUICK-RPC',JSON.stringify({browser,command,disposition,ms,provider:requests-before,agents:newEvents.filter(e=>e==='agent_start').length,tools:newEvents.filter(e=>e==='tool_execution_start').length,reply:newUI,hits}));
      expect(disposition).toBe("handled");expect(requests-before).toBe(0);expect(newEvents).not.toContain("agent_start");expect(newEvents).not.toContain("tool_execution_start");
      expect(newUI.at(-1)).toContain(needle);return hits;
    };
    const bind=()=>local('/computer-quick on computer:testlist 205 187','Quick: on (page');
    await local('/computer-quick on','Quick: on (page');
    await bind();
    for(let i=0;i<(full?4:1);i++){
      for(const [cmd,dy] of [["往下滚动",200],["再滚一点",100],["scroll up",-200],["再往上一点",-100]] as const){
        const hits=await local(cmd,"verified");expect(hits).toEqual(["/second/wheel",`/second/dy${dy}`]);
      }
    }
    // Playwright can emulate focus/visibility in both tabs. Check the receiving
    // page instead of treating a visibilitychange event as proof of a switch.
    await local("上一个标签页","verified 1 tab");
    expect(await local("往下滚动","verified")).toEqual(["/first/wheel","/first/dy200"]);
    await local("切换到下一个标签页","verified 2 tab");
    expect(await local("往上滚动","verified")).toEqual(["/second/wheel","/second/dy-200"]);
    expect(await local("放大页面","verified 125 percent")).toContain("/second/scale125");
    expect(await local("缩小页面","verified 100 percent")).toContain("/second/scale100");
    await local("/computer-stats","provider request events: 0");
    if(full){
      expect(await local('zoom in','verified 125 percent')).toContain('/second/scale125');
      expect(await local('放大网页','verified 150 percent')).toContain('/second/scale150');
      expect(await local('还原页面缩放','verified 100 percent')).toContain('/second/scale100');
    }
    if(full){
      for(let i=0;i<6;i++){
        const stage=["direct","script","script","direct","direct","script"][i];
        if(stage==="direct")await bind();else await local('/computer-quick off','Quick: off');
        for(const direction of [1,-1]){
          const command=direction>0?"再往下一点":"再往上一点";
          const before=requests,old=events.length,off=journal.length;
          const start=performance.now();
          if(stage==="script"){
            await normal(command,`const page=await tools.computer_read({path:'computer:testlist',views:['dom']});
              const receipt=await tools.computer_scroll({window:'computer:testlist',x:205,y:187,delta_y:${direction},motion_only:true});
              if(receipt.outcome!=='delivered'||receipt.scroll_motion?.verdict!=='matched'||receipt.scroll_motion?.displacement_px!==100)throw Error('Expected 100 px; got '+receipt.scroll_motion?.verdict);
              text('verified');`);
          }else{
            const result=await c.prompt(command);
            expect(result).toBe('handled');expect(notifications.at(-1)).toContain('verified 100 css-px');
          }
          const elapsed=+(performance.now()-start).toFixed(1);await sleep(140);
          const count=events.slice(old).filter(x=>x==='agent_start').length;
          console.log('QUICK-PAIR',JSON.stringify({browser,i,stage,direction,elapsed,requests:requests-before,count,hits:journal.slice(off)}));
          expect(requests-before).toBe(stage==='direct'?0:2);expect(count).toBe(stage==='direct'?0:1);
          expect(events.slice(old)).not.toContain('fixture-error');expect(journal.slice(off)).toEqual(['/second/wheel',`/second/dy${direction*100}`]);
        }
      }
    }
    await normal("请解释为什么不应该重复滚动");
    await local("/computer-quick status","Quick: off");
    await bind();controls.get('/second')!('change');await sleep(160);
    expect(await local("往下滚动","refused")).toEqual([]);
    await bind();controls.get('/second')!('ignore');await sleep(90);
    expect(await local("往下滚动","unknown")).toEqual(["/second/wheel","/second/dy0"]);
    await bind();controls.get('/second')!('replace');await sleep(110);
    expect(journal.at(-1)).toBe('/second/replaced');
    expect(await local("往下滚动","refused")).toEqual([]);
    await bind();controls.get('/second')!('dialog');await sleep(90);
    expect(await local("往下滚动","refused")).toEqual([]);
    await local("/computer-quick off","Quick: off");
    cleanupStarted=true;await normal("Close the isolated browser only.",cleanup);
    expect(events).not.toContain("fixture-error");console.log('QUICK-CONTROL',JSON.stringify({browser,providerCalls:requests,ordinaryChat:1,setupAndTeardown:4,pairedControl:full?12:0}));
    expect(requests).toBe(full?17:5);
  }finally{
    if(client){
      if(prepared && !cleanupStarted){
        nextCode=cleanup;
        await client.promptAndWait("Clean up the local fixture.",undefined,20000).catch(()=>undefined);
      }
      await client.stop();
    }
    server.close();server.closeAllConnections();await rm(cwd,{recursive:true,force:true,maxRetries:6});
  }
},125000);
