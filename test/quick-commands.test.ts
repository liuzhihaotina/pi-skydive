import {expect,test,vi} from "vitest";
import type {ExtensionAPI, ExtensionContext, InputEvent} from "@earendil-works/pi-coding-agent";
import {HumanStop} from "../src/human-stop.ts";
import {quickIntent,registerQuickCommands,type QuickBinding,type QuickPort,type QuickTiming} from "../src/quick-commands.ts";

const initial:QuickBinding={ref:"window-private",kind:"page",proof:"first"};
function fixture(mode:"tui"|"rpc"="tui") {
  let at=100,access:"safe"|"yolo"="safe";
  const events=new Map<string,(e?:unknown,ctx?:ExtensionContext)=>any>(),stop=new HumanStop();
  const notify=vi.fn(),samples:QuickTiming[]=[];
  const pi={on:(name:string,f:any)=>{events.set(name,f);},registerCommand:(name:string,options:any)=>events.set(name,options.handler)} as unknown as ExtensionAPI;
  const ctx={mode,cwd:"fixture",hasUI:true,isIdle:()=>true,hasPendingMessages:()=>false,isProjectTrusted:()=>true,ui:{notify}} as unknown as ExtensionContext;
  const bind=vi.fn<QuickPort["bindQuick"]>(async()=>initial);
  const run=vi.fn<QuickPort["runQuick"]>(async(_cwd,b)=>({status:"verified",amount:100,unit:"css-px",next:{...b,proof:b.proof+"x"}}));
  registerQuickCommands(pi,{bindQuick:bind,runQuick:run},()=>access,stop,s=>samples.push(s),()=>at);
  const cmd=(s="on")=>events.get("computer-quick")!(s,ctx);
  const input=async(s:string,extras:Partial<InputEvent>={})=>(await events.get("input")!({source:mode==="tui"?"interactive":"rpc",text:s,...extras},ctx)).action;
  return {events,ctx,notify,bind,run,stop,cmd,input,samples,wait:(n:number)=>{at+=n;},change:()=>{access="yolo";}};
}
for(const [str,intent] of [["往下滚动","down"],["再往下一点","down"],["向上滚动。","up"],["再滚动一点","more"],["切换到下一个标签页","next"],
  ["上一个标签页","previous"],["打开计算器","calculator"],["放大页面","zoom-in"],["缩小网页","zoom-out"],["还原页面缩放","reset"],
  ["Scroll Down.","down"],["SCROLL UP","up"],["a little more","more"],["Open Calculator","calculator"],["next tab","next"]])
  test(`recognize only the whole phrase '${str}'`,()=>expect(quickIntent(str)).toBe(intent));
for(const text of ["往下滚动？","不要往下滚动","这样能往下滚动吗","\"scroll down\"","scroll down and send","next tab; exit","next tab\n", "\u202escroll down", "\t往下滚动", "滚动100次", "打开计算器并输入", "open cmd", "C:\\calc.exe", "再次执行", "send", "确认支付", "!scroll down", "/skill:scroll down", "调整 zoom in", "CTRL+T", "", "a".repeat(91)])
  test(`not a direct command: ${JSON.stringify(text)}`,()=>expect(quickIntent(text)).toBeUndefined());
test("off by default; explicit on in either UI, next normal question leaves quick mode",async()=>{
  for(const mode of ["tui","rpc"] as const){
    const f=fixture(mode);expect(await f.input("往下滚动")).toBe("continue");expect(f.run).not.toHaveBeenCalled();
    await f.cmd("on computer:sample 180 201");
    expect(f.bind).toHaveBeenCalledWith("fixture","computer:sample",{x:180,y:201},expect.any(AbortSignal));
    expect(await f.input("往下滚动")).toBe("handled");expect(f.run.mock.calls[0].slice(1,4)).toEqual([initial,"down",false]);
    expect(f.samples).toEqual([{action:"down",status:"verified",ms:0,requests:0}]);
    expect(await f.input("怎么向下滚动？")).toBe("continue");expect(await f.input("scroll down")).toBe("continue");
    expect(f.run).toHaveBeenCalledTimes(1);
  }
});
test("more inherits only a recent confirmed scroll on the same proof; no arbitrary action repetition",async()=>{
  const f=fixture();await f.cmd();expect(await f.input("再滚一点")).toBe("handled");expect(f.run).not.toHaveBeenCalled();
  await f.input("往上滚动");f.wait(14999);await f.input("再滚一点");
  expect(f.run.mock.calls[1].slice(1,4)).toEqual([{...initial,proof:"firstx"},"up",true]);
  f.wait(15000);await f.input("再滚一点");expect(f.run).toHaveBeenCalledTimes(2);
  await f.input("往下滚动");await f.input("next tab");await f.input("a little more");expect(f.run).toHaveBeenCalledTimes(4);
  await f.input("scroll down");await f.cmd();await f.input("再滚一点");expect(f.run).toHaveBeenCalledTimes(5);
});
for(const cause of ["off","session_start","session_tree","agent_start","session_shutdown","stop","expired","pending","busy","mode","cwd"])
  test(`no dispatch after ${cause}`,async()=>{
    const f=fixture();await f.cmd();
    switch(cause){
      case "off":await f.cmd("off");break;
      case "stop":f.stop.stop();f.stop.resume();break;
      case "expired":f.wait(120000);break;
      case "mode":f.change();break;
      case "pending":f.ctx.hasPendingMessages=()=>true;break;
      case "busy":f.ctx.isIdle=()=>false;break;
      case "cwd":f.ctx.cwd="other";break;
      default:f.events.get(cause)!();
    }
    await f.input("往下滚动");expect(f.run).not.toHaveBeenCalled();
  });
test("extension messages, cross-source requests, steering, follow-ups and images cannot invoke local actions",async()=>{
  for(const extras of [{source:"extension"},{source:"rpc"},{streamingBehavior:"steer"},{streamingBehavior:"followUp"},{images:[{}]}]){
    const f=fixture();await f.cmd();expect(await f.input("打开计算器",extras as Partial<InputEvent>)).toBe("continue");expect(f.run).not.toHaveBeenCalled();
  }
});
for(const cause of ["throw","unknown","refused","notify failure","takeover"])
  test(`a failed ${cause} never hands an already accepted request to the model`,async()=>{
    const f=fixture();await f.cmd();
    if(cause==="notify failure")f.notify.mockImplementation(()=>{throw Error("no UI");});
    f.run.mockImplementationOnce(async()=>{
      if(cause==="throw")throw Error("private error contents");
      if(cause==="takeover")f.stop.stop();
      return {status:cause==="unknown"?"unknown":"refused"};
    });
    expect(await f.input("往上滚动")).toBe("handled");expect(f.run).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.notify.mock.calls)).not.toContain("private error contents");
    expect(f.samples[0].status).not.toBe("verified");
    expect(await f.input("再滚一点")).toBe("continue");
  });
test("a second command is not enqueued, off invalidates an outstanding receipt and aborts its operation",async()=>{
  const f=fixture();await f.cmd();let release!:()=>void;
  f.run.mockImplementationOnce(async()=>{await new Promise<void>(done=>{release=done;});return {status:"verified",next:initial};});
  const first=f.input("往上滚动");expect(await f.input("往下滚动")).toBe("handled");expect(f.run).toHaveBeenCalledTimes(1);
  await f.cmd("off");expect(f.run.mock.calls[0][4].aborted).toBe(true);release();expect(await first).toBe("handled");
  expect(f.samples[0].status).toBe("unknown");expect(await f.input("再滚一点")).toBe("continue");
});
test("calculator is single-use and may not take a path, parameters or free-form app names",async()=>{
  const f=fixture();await f.cmd("on ../../x");expect(f.bind).not.toHaveBeenCalled();await f.cmd();
  expect(await f.input("打开计算器")).toBe("handled");expect(f.run.mock.calls[0][2]).toBe("calculator");
  expect(await f.input("打开计算器")).toBe("continue");expect(f.run).toHaveBeenCalledTimes(1);
});
