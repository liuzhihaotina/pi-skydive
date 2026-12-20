import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ComputerResources, requireComputerAddress as addr } from "../../src/computer-resources.ts";
import { ComputerSession } from "../../src/session.ts";
import { McpDriver } from "../../src/driver.ts";
import { findBundledRuntime } from "../../src/native-runtime.ts";
import { HumanStop } from "../../src/human-stop.ts";
import { WebBrowser } from "../../src/web-browser.ts";
import { cases } from "../fixtures/draft-cases.ts";

const enabled = process.platform === "win32" && process.env.LIVE_MACHINE === "local" && process.env.LIVE_WEB_DRAFT === "1";
const html = (kind: string, id: number) => {
  const editor = ["editable", "veto", "literal"].includes(kind) ? '<div role="textbox" aria-label="Sample" contenteditable="true" id="sample"></div>'
    : kind === "decorated" ? '<div role="textbox" aria-label="Sample" contenteditable="true" id="sample"><b>original</b></div>'
    : kind === "textarea" ? '<textarea aria-label="Sample" id="sample"></textarea>'
    : `<input id="sample" aria-label="Sample" type="${kind === "password" ? "password" : "text"}" ${kind === "short" ? 'maxlength="3"' : kind === "readonly" ? 'readonly' : kind === "occupied" ? 'value="original"' : ''}>`;
  return `<!doctype html><meta charset="utf-8"><title>Local draft ${id}</title><style>
    body{font:18px system-ui;margin:36px;background:#eff4f8;color:#203958}#sample{white-space:pre-wrap;overflow-wrap:anywhere;font:18px system-ui;display:block;box-sizing:border-box;width:76vw;min-height:100px;max-height:38vh;overflow:auto;padding:10px;border:2px solid #176c80;background:white}
    </style><h1>Local ${kind} test</h1><form>${editor}</form><button id="other">Other</button><output></output><script>
    const field=document.querySelector('#sample'); const kind=${JSON.stringify(kind)};
    let seq=0;
    const record = (event,data='')=>fetch('/record/${id}/'+event+'/'+(++seq),{method:'POST',body:data});
    document.querySelector('form').onsubmit=e=>{e.preventDefault();record('submit')};
    field.onkeydown=e=>{if(e.key==='Enter')record('enter')};
    if(kind==='veto')field.addEventListener('beforeinput',e=>e.preventDefault());
    field.onfocus=()=>{
      if(kind==='focus')document.querySelector('#other').focus();
      if(kind==='swap')field.replaceWith(field.cloneNode());
      if(kind==='dialog'){const dialog=document.createElement('dialog');dialog.textContent='Pause';document.body.append(dialog);dialog.showModal()}
    };
    field.oninput=()=>{
      if(kind==='rewrite')field.value=field.value.slice(1);
      if(kind==='lost')document.querySelector('#other').focus();
      record('input',field.isContentEditable?field.innerText:field.value);
    };</script>`;
};

test.skipIf(!enabled)("local disposable browser: one bound exact input, no keys or submit", async () => {
  const channel = process.env.LIVE_DRAFT_EDGE === "1" ? "msedge" : "chrome";
  let active = 0, kind = "input", shots = 0;
  const journal: { id: number; event: string; seq: number; value: string }[] = [];
  const server = createServer((req,res)=>{
    const record=/^\/record\/(\d+)\/(input|submit|enter)\/(\d+)$/.exec(req.url ?? "");
    if (record && req.method === "POST") {
      let data="";req.setEncoding("utf8");req.on("data",chunk=>{data+=chunk;});
      req.on("end",()=>{journal.push({id:+record[1],event:record[2],seq:+record[3],value:data});res.writeHead(204).end();});return;
    }
    if(req.url !== `/${active}`){res.writeHead(204).end();return;}
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}).end(html(kind,active));
  });
  const bundled=await findBundledRuntime(),stop=new HumanStop(),mode=()=>"safe" as const;
  const d=new McpDriver({command:bundled.command,bundled,runtime:"windows-desktop",escapeStop:true},undefined,undefined,stop,()=>"Offline draft test");
  const s=new ComputerSession(d,mode,undefined,undefined,async(args,signal)=>{
    const launched=await WebBrowser.launch(args,signal), raw=launched.browser.request.bind(launched.browser);
    launched.browser.request=<T>(op:string,arg?:object,sig?:AbortSignal,ms?:number)=>{
      if(op==="screenshot")shots++;return raw<T>(op,arg,sig,ms);
    };
    return launched;
  });
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true),cwd=process.cwd();
  const off=stop.onStop(()=>{void r.cancelFlows();});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  try {
    const port=server.address();if(!port||typeof port==="string")throw Error("no local port");
    const url=`http://127.0.0.1:${port.port}/`;
    await s.beginDesktopActivity("Compare local text controls on a disposable browser page without submitting");
    const opened=await r.perform(addr("computer:machine/local"),cwd,JSON.stringify({action:"open_browser",browser:channel,url:url+active}));
    expect(opened.details.status).toBe("observed");const window=addr("computer:window/"+opened.details.window_ref);
    const failures: string[]=[];
    async function sample(surface:string, label:string, text:string, want:"verified"|"refused"|"mismatch"|"unknown") {
      kind=surface; active++;
      const load=await r.browserAction(window,cwd,{action:"navigate",url:url+active});
      expect(load.details.dom?.url).toBe(url+active);
      const begin=performance.now();
      const view=(await r.read(window,cwd,["dom"]))!,snapshot=view.details.dom!.snapshot;
      const ref=snapshot.split("\n").find(line=>line.includes('"Sample"'))?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1];
      expect(ref,snapshot.slice(0,260)).toBeTruthy();
      const observation=r.shorten("computer:observation/"+view.details.observation_id);
      const start=performance.now();
      const v=await r.draft({action:"auto",observation,target:ref,text,...(kind==="decorated"?{before:"original"}:{})},cwd);
      const end=performance.now();await sleep(35);
      // A single Playwright fill can fire multiple native input events for line breaks. Verify
      // the actual final value in page order (HTTP arrival order is not guaranteed), and no keyboard submit.
      const events=journal.filter(j=>j.id===active).sort((a,b)=>a.seq-b.seq);const exact=events.at(-1)?.value===text;
      if(!exact&&events.length) console.log('test output',JSON.stringify(events.at(-1)?.value.slice(0,85)));
      console.log("WEB-DRAFT",JSON.stringify({channel,kind,label,units:text.length,route:v.route,status:v.outcome,ms:+(end-start).toFixed(1),inclRead:+(end-begin).toFixed(1),attempts:v.action_attempts.length,events:events.length,exact,offset:v.first_difference,reason:v.reason}));
      expect(events.every(e=>e.event==="input")).toBe(true);expect(v.action_attempts.length).toBeLessThanOrEqual(1);
      if (want==="verified") {
        expect(v.action_attempts).toHaveLength(1);
        if (!text.includes("\n")) expect(events.length).toBe(1);
        else expect(events.length).toBeGreaterThan(0);
      }
      if(want==="refused" || kind==="veto")expect(events.length).toBe(0);
      if(v.outcome!==want||want==="verified"&&!exact)failures.push(`${kind}:${label}`);
      if(v.outcome==="unknown"&&want!=="unknown")throw Error("Unexpected ambiguous action; no replay");
      if (want==="verified"&&label==="task"&&v.outcome==="verified"){
        const verify=await r.read(window,cwd,["dom"]);const original=verify!.details.dom!.snapshot.split("\n").find(line=>line.includes('"Sample"'))!.match(/\[ref=((?:f\d+)?e\d+)\]/)![1];
        const read=await r.draft({action:"check",observation:r.shorten("computer:observation/"+verify!.details.observation_id),target:original,text},cwd);
        expect(read.outcome).toBe("verified");expect(read.action_attempts).toHaveLength(0);
      }
    }
    for(const surface of ["input","textarea","editable"])for(const [name,text] of cases)
      await sample(surface,name,text,surface==="input"&&name==="lines"?"refused":"verified");
    for(const surface of ["readonly","password","short","occupied","decorated","focus","swap","dialog"])
      await sample(surface,"negative","demo", "refused");
    await sample("literal","extra","  <em>纯文本</em> & &#35;\n\n🧪  结束","verified");
    await sample("veto","negative","a\n\nb","unknown");
    await sample("rewrite","negative","demo","mismatch");
    await sample("lost","negative","demo","unknown");
    expect(failures).toEqual([]);expect(shots).toBe(0);expect(stop.stopped).toBe(false);
  } finally {
    try { const cleanup=await r.closeAll();console.log("cleanup",cleanup.details.status,"shots",shots); }
    finally {off();server.close();server.closeAllConnections();}
  }
},90000);
