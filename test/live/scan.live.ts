import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as at } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { McpDriver } from "../../src/driver.ts";
import { WebBrowser } from "../../src/web-browser.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { scanPage, records, scanLayout, previewCopy, previewKeys, prices, chineseRows, cnKeys, cnCopy } from "../fixtures/scan-page.ts";

const enabled=process.platform==="win32" && process.env.LIVE_MACHINE==="local" && process.env.LIVE_SCAN==="1";
const channel=process.env.LIVE_SCAN_EDGE==="1"?"msedge":"chrome";
const quick=process.env.LIVE_SCAN_QUICK==="1";
const cases=process.env.LIVE_SCAN_HTML==="1"?["html"]:quick?["normal","reorder","zh","html"]:["normal","six","html","duplicate","selected","blank","dialog","overlay","anchor","reorder","modal","noop","partial","incomplete","wrong","cancel","zh"];

test.skipIf(!enabled)("same-page visual index: batch text, trusted previews, fail closed with a partial prefix",async()=>{
  const events:string[]=[];
  const server=createServer((req,res)=>{
    if(req.method==="POST"){events.push(req.url!);res.writeHead(204).end();return;}
    const i=Number(req.url?.slice(1));if(!cases[i]){res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(scanPage(cases[i]));
  });
  const human=new HumanStop(),mode=()=>"safe" as const,runtime=await findBundledRuntime(),cwd=process.cwd();
  const driver=new McpDriver({command:runtime.command,bundled:runtime,runtime:"windows-desktop",escapeStop:true},undefined,undefined,human,()=>"Local record preview");
  let ops:string[]=[];
  const s=new ComputerSession(driver,mode,undefined,undefined,async(args,signal)=>{
    const web=await WebBrowser.launch(args,signal),run=web.browser.request.bind(web.browser);
    web.browser.request=async<T>(op:string,payload:object={},sig?:AbortSignal,ms?:number)=>{
      ops.push(op==="visualFrame" && "point" in payload?"click":op);
      return run<T>(op,payload,sig,ms);
    };
    return web;
  });
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true),release=human.onStop(()=>{void r.cancelFlows();});
  try {
    server.listen(0,"127.0.0.1");await once(server,"listening");const a=server.address();if(!a||typeof a==="string")throw Error("No local port");
    const url=`http://127.0.0.1:${a.port}/`;
    await s.beginDesktopActivity("Read printed records in a temporary browser on loopback");
    const opened=await r.perform(at("computer:machine/local"),cwd,JSON.stringify({action:"open_browser",browser:channel,url:url+0}));
    expect(opened.details.status).toBe("observed");const win=at("computer:window/"+opened.details.window_ref);
    for(const [i,kind] of cases.entries()) {
      if(i){await r.read(win,cwd,["dom"]);expect((await r.browserAction(win,cwd,{action:"navigate",url:url+i})).details.status).toBe("delivered");}
      ops=[];const t=performance.now();
      const shot=(await r.read(win,cwd,["page-image"]))!,frame=shot.details.page_frame!;
      const observation="frame:"+frame.id,language=kind==="zh"||kind==="html"?"zh-Hans-CN":"en-US";
      const preview=records(frame.width,frame.height,kind==="six"?6:3);
      if(kind==="html"){
        preview.verb="预览";preview.end="显示完毕";preview.rows.forEach((row,j)=>row.key=cnKeys[j]);
      }
      const req={observation,language,preview,timeout_ms:["noop","partial","incomplete","wrong"].includes(kind)?3500:18000};
      if(kind==="normal"||kind==="zh") {
        const {region}=scanLayout(frame.width,frame.height);
        const sheet=await r.scan({observation,language,regions:[region]},cwd);
        console.log("SCAN-SHEET",JSON.stringify({channel,kind,w:frame.width,h:frame.height,sheet,ops}));
        expect(sheet.outcome).toBe("observed");expect(ops).toEqual(["capturePageFrame"]);
        expect(sheet.action_attempts).toEqual([]);expect(sheet.items.map(x=>x.text)).toEqual(kind==="zh"?chineseRows:previewKeys.map(k=>`Preview ${k}`));
        if(kind==="zh")continue;
      }
      const task=r.scan(req,cwd);
      if(kind==="cancel") {
        for(let n=0;n<100 && !events.includes(`/${i}/hit0`);n++)await sleep(25);
        await r.cancelFlows();
      }
      const receipt=await task;
      const ms=+(performance.now()-t).toFixed(1);await sleep(180);
      const journal=events.filter(e=>e.startsWith(`/${i}/`)).map(s=>s.split("/").at(-1)!);
      const hits=journal.filter(s=>s.startsWith("hit"));
      console.log("SCAN-PAGE",JSON.stringify({channel,kind,ms,receipt,journal,ops}));
      expect(human.stopped).toBe(false);
      expect(ops.every(s=>s==="capturePageFrame"||s==="visualFrame"||s==="click")).toBe(true);
      expect(journal).not.toContain("wrong");
      if(kind==="normal"||kind==="six"||kind==="html") {
        expect(receipt.outcome).toBe("verified");expect(receipt.effect).toBe("applied");
        expect(receipt.items.map(x=>x.text)).toEqual(kind==="html"?cnCopy:preview.rows.map((_,j)=>previewCopy[j]+"\n"+prices[j]));
        expect(journal).toEqual(preview.rows.flatMap((_,j)=>["hit"+j,"ready"+j]));
        expect(receipt.action_attempts).toHaveLength(preview.rows.length);
        await expect(r.scan(req,cwd)).rejects.toThrow();
      }else {
        expect(receipt.outcome).not.toBe("verified");
        expect(receipt.items.length).toBe(kind==="partial"?1:0);
        if(["duplicate","selected","blank","dialog","overlay"].includes(kind)) {
          expect(hits).toEqual([]);expect(receipt.effect).toBe("not-applied");
        } else {
          expect(hits).toEqual(kind==="partial"?["hit0","hit1"]:["hit0"]);expect(receipt.effect).toBe("unknown");
        }
      }
    }
  } finally {release();try{await r.closeAll();}finally{server.close();server.closeAllConnections();}}
},110000);
