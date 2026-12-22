import {expect,test,vi} from "vitest";
import {ComputerSession,type Driver} from "../src/session.ts";
import {ComputerResources} from "../src/computer-resources.ts";
import {HumanStop} from "../src/human-stop.ts";
import {DesktopTakeover} from "../src/desktop-takeover.ts";
import {QuickPages} from "../src/web-quick.ts";
import type {Page} from "playwright-core";

const cwd="/synthetic",signal=()=>new AbortController().signal;
const aumid="Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",path="shell:AppsFolder\\"+aumid;
function fixture(kind="ok") {
  const h=new HumanStop(),calls:string[]=[],launches:object[]=[];
  const driver:Driver={platform:"windows",windowClaims:true,flowWindowReady:async()=>true,
    takeover:kind==="unguarded"?undefined:new DesktopTakeover(h,async()=>42),
    identity:async()=>"life",close:async()=>{},get inputStopped(){return h.stopped;},
    call:async(name,args)=>{
      calls.push(name);
      const ok=(state:object)=>({content:[],structuredContent:{...state}});
      if(name==="list_apps"){
        const calc={name:"Calculator",launch_path:path};
        return ok({apps:kind==="duplicate"?[calc,calc]:kind==="fake"?[{name:"Calculator",launch_path:"C:\\Test\\fake.exe"}]:kind==="missing"?[]:[calc]});
      }
      if(name==="list_windows"){
        const windows=kind==="existing"||launches.length?[{pid:51,window_id:77,title:"Calculator",app_name:"CalculatorApp.exe"}]:[];
        return ok({windows});
      }
      if(name==="launch_app"){launches.push(args);if(kind==="lost")throw Error("missing result");return ok({pid:51});}
      if(name==="claim_window")return ok({status:"claimed"});
      if(name==="get_window_state")return ok({screenshot_error:"not drawn",snapshot_id:"s2",elements:[],window_title:"Calculator"});
      if(name==="release_window")return ok({status:"released"});
      throw Error("Unexpected operation "+name);
    }};
  const s=new ComputerSession(driver,()=>"safe");const remote=vi.fn();
  const r=new ComputerResources(async()=>s,()=>s.close(),undefined,remote,()=>"safe",kind!=="regular");
  return {s,r,h,calls,launches,remote};
}
for(const kind of ["fake","missing","duplicate","existing","lost","ok"])test(`installed calculator route: ${kind}`,async()=>{
  const f=fixture(kind),binding=await f.r.bindQuick(cwd,undefined,undefined,signal());
  expect(binding.kind).toBe("launcher");
  const res=await f.r.runQuick(cwd,binding,"calculator",false,signal());
  expect(f.remote).not.toHaveBeenCalled();expect(f.launches).toEqual(kind==="lost"||kind==="ok"?[{aumid}]:[]);
  expect(res.status).toBe(kind==="lost"?"unknown":kind==="ok"?"verified":"refused");
  expect(f.calls.filter(c=>c==="launch_app").length).toBeLessThanOrEqual(1);
  expect(f.calls).not.toContain("get_window_state");
});
for(const kind of ["regular","unguarded"])test(`no shortcuts in ${kind} mode`,async()=>{
  const f=fixture(kind);await expect(f.r.bindQuick(cwd,undefined,undefined,signal())).rejects.toThrow();expect(f.calls).toEqual([]);
});
test("unknown, remote, viewport and observation addresses cannot start or claim anything",async()=>{
  const f=fixture();
  for(const src of ["computer:machine/lab","computer:window/w-expired","computer:window/w-expired/panel","computer:observation/o-expired","computer:local/w1zz"])
    await expect(f.r.bindQuick(cwd,src,undefined,signal())).rejects.toThrow();
  expect(f.remote).not.toHaveBeenCalled();expect(f.calls).toEqual([]);
  const b=await f.r.bindQuick(cwd,undefined,undefined,signal());
  expect((await f.r.runQuick(cwd,b,"down",false,signal())).status).toBe("refused");
  f.h.stop();expect((await f.r.runQuick(cwd,b,"calculator",false,signal())).status).toBe("refused");
  expect(f.launches).toEqual([]);
});

function browser() {
  const config={revision:"v1",blocked:false,frame:0,documentTime:3,headline:"First",disposed:0};
  const wheel=vi.fn(),move=vi.fn();
  const page={title:async()=>config.headline,url:()=>"http://127.0.0.1/example",isClosed:()=>false,frames:()=>[{}],mouse:{wheel,move},
    evaluateHandle:async()=>({dispose:async()=>{config.disposed++;},evaluate:async()=>null})} as unknown as Page;
  const tab={id:"t1",page,load:"complete",frameRevision:0};const tabs=[tab];
  const driver=new QuickPages({active:()=>tab,tabs:()=>tabs,revision:()=>config.revision,select:()=>{},blocked:async()=>config.blocked,
    geometry:async()=>[{innerWidth:700,innerHeight:420,zoom:1,documentTime:config.documentTime,revision:config.frame}]});
  return {config,driver,tab,tabs,move,wheel};
}
for(const kind of ["document","geometry","revision","dialog","swap","title","unknown","bounds","cancel","no-pane","end","missing"])
  test(`browser quick input: ${kind} rejects before any wheel and spends the grant`,async()=>{
    const {driver:d,tab,tabs,config:c,wheel,move}=browser();
    const bound=await d.run({action:"bind"},signal());expect(bound.status).toBe("verified");
    if(kind==="document")c.documentTime++;
    if(kind==="geometry")c.frame++;
    if(kind==="revision")c.revision="v2";
    if(kind==="dialog")c.blocked=true;
    if(kind==="swap")tab.frameRevision++;
    if(kind==="title")c.headline="Replacement";
    if(kind==="unknown")tabs.push({...tab,id:"t2"});
    const req={action:kind==="end"?"next" as const:"down" as const,proof:kind==="missing"?undefined:bound.proof,point:kind==="bounds"?{x:700,y:5}:undefined};
    const result=await d.run(req,kind==="cancel"?AbortSignal.abort():signal());expect(result.status).toBe("refused");
    expect((await d.run({action:"down",proof:bound.proof},signal())).status).toBe("refused");
    expect(move).not.toHaveBeenCalled();expect(wheel).not.toHaveBeenCalled();expect(c.disposed).toBe(1);
  });
