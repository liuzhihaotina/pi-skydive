import { expect, test, vi } from "vitest";
import sharp from "sharp";
import { scrollMotion, type WheelIntent } from "../src/scroll-motion.ts";
import { ComputerResources, requireComputerAddress as at } from "../src/computer-resources.ts";
import { ComputerSession, type Driver } from "../src/session.ts";
import { scrollPlan } from "../src/computer-tools.ts";
import { computerAction } from "../src/provider.ts";

const w=480,h=320;
const centre:WheelIntent={x:240,y:160,dx:0,dy:1};
function pixels(color:(x:number,y:number)=>number,width=w,height=h){
  const data=Buffer.alloc(width*height*4,255);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=4*(y*width+x);data.fill(color(x,y),i,i+3);
  }
  return {data,width,height};
}
function pattern(x:number,y:number){
  const X=x+800,Y=y+800;
  const n=Math.imul((X>>3)+9,3517)^Math.imul((Y>>3)+5,21977);
  return (Math.imul(n^(n>>>5),1627417)>>>20)&255;
}
const picture=(dx=0,dy=0)=>pixels((x,y)=>pattern(x+dx,y+dy));
const original=picture();
for(const delta of [-110,-49,-13,6,19,60,112])for(const axis of ["x","y"]){
  test(`match ${axis} viewport displacement ${delta} in either wheel direction`,()=>{
    const after=axis==="y"?picture(0,delta):picture(delta,0);
    const amount=Math.sign(delta),a={...centre,dy:axis==="y"?amount:0,dx:axis==="x"?amount:0};
    expect(scrollMotion(original,after,a,"viewport")).toMatchObject({verdict:"matched",displacement_px:Math.abs(delta),space:"viewport"});
    expect(scrollMotion(original,after,{...a,dx:-a.dx,dy:-a.dy},"window").verdict).toBe("opposite");
  });
}
test("an off-centre scroll pane counts only near the wheel position",()=>{
  const after=pixels((x,y)=>pattern(x,x<156?y+46:y));
  expect(scrollMotion(original,after,{...centre,x:72},"window")).toMatchObject({verdict:"matched",displacement_px:46});
  expect(scrollMotion(original,after,{...centre,x:238},"window").verdict).toBe("unconfirmed");
});
test("flat areas, a clock, blinking caret and animated noise are not scrolling",()=>{
  for(const f of [pixels(()=>128),pixels((x,y)=>x<150&&y<32?0:pattern(x,y)),pixels((x,y)=>Math.abs(x-240)<2?0:pattern(x,y)),
    pixels((x,y)=>x>214&&x<247&&y>136&&y<167?pattern(x,y+11):pattern(x,y)),pixels((x,y)=>pattern(x+13,y+23))])
    expect(scrollMotion(original,f,centre,"window").verdict).toBe("unconfirmed");
});
test("ambiguous repetitions and equally strong contradictory motion fail closed",()=>{
  const striped=(delta:number)=>pixels((_x,y)=>((y+delta)%17)<6?0:255);
  expect(scrollMotion(striped(0),striped(7),centre,"window").verdict).toBe("unconfirmed");
  const opposed=pixels((x,y)=>pattern(x,x<240?y+22:y-22));
  expect(scrollMotion(original,opposed,centre,"window").verdict).toBe("unconfirmed");
});
test("missing, invalid, diagonal, unsettled or unchanged samples are not evidence",()=>{
  const shifted=picture(0,36);
  expect(scrollMotion(undefined,shifted,centre,"window").reason).toBe("missing-frame");
  expect(scrollMotion(original,original,centre,"window").reason).toBe("unchanged");
  expect(scrollMotion(original,shifted,centre,"window",false).reason).toBe("unstable");
  expect(scrollMotion(original,shifted,{...centre,dx:1},"window").reason).toBe("diagonal");
  expect(scrollMotion(original,shifted,{...centre,x:NaN},"window").reason).toBe("geometry");
  expect(scrollMotion(original,{...shifted,width:481},centre,"window").reason).toBe("geometry");
  expect(scrollMotion(original,{...shifted,data:Buffer.alloc(40)},centre,"window").reason).toBe("geometry");
});

async function setup(dy:number, fast=true, change="", claimed=true){
  let calls=0,captures=0;const ref={pid:52,window_id:91};
  const frames=await Promise.all([original,picture(0,dy)].map(p=>sharp(p.data,{raw:{width:w,height:h,channels:4}}).png().toBuffer()));
  const driver:Driver={platform:"windows",coordinateScroll:true,windowClaims:true,flowWindowReady:async()=>true,
    identity:vi.fn(async()=>"life"),close:vi.fn(async()=>{}),call:async(name,args)=>{
      if(name==="list_windows")return {content:[],structuredContent:{windows:[ref]}};
      if(name==="claim_window")return {content:[],structuredContent:{status:"claimed"}};
      if(name==="get_window_state"){
        captures++;
        return {content:[{type:"image",mimeType:"image/png",data:frames[+!!calls].toString("base64")}],structuredContent:{...ref,
          capture_id:"frame-"+(change==="same-id"?1:captures),screenshot_width:w,screenshot_height:h,
          virtual_desktop:{desktop_id:"11111111-1111-1111-1111-111111111111",on_current_desktop:!(calls&&change==="other-desktop"),
            desktop_id_error:null,on_current_desktop_error:null,sampled_at_unix_ms:1000+captures},
          window_bounds:{x:calls&&change==="move"?1:0,y:0,width:w,height:h},window_title:"Pane",elements:[]}};
      }
      if(name!=="scroll_at")throw Error("Unexpected action "+name);
      calls++;
      if(change==="refused")return {content:[],isError:true,structuredContent:{code:"background_unavailable",effect:"refused"}};
      return {content:[],structuredContent:{attempted:true,delivered:true,attempted_axes:["y"],delivered_axes:["y"],
        pointer_attempted:false,pointer_delivered:false,pointer_changed:false,pointer_at_target:null,foreground_changed:false,foreground_at_target:null,
        delta_x:0,delta_y:args.delta_y,unit:"wheel_detents",delivery_mode:"background",route:"posted",effect:"unverifiable"}};
    }};
  const s=new ComputerSession(driver,()=>"yolo");const r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,()=>"yolo",fast);
  const refId=((await s.windows()).details.state!.windows as {window_ref:string}[])[0].window_ref;
  const win=at("computer:window/"+refId),cwd=process.cwd();
  if(claimed)await r.claim(win,cwd,true);
  const read=()=>r.read(win,cwd,["image"]);await read();
  const send=(compact=true,v=win)=>computerAction(r,v.source,"scroll",()=>v,async address=>r.input(address,cwd,scrollPlan({window:v.source,delta_y:1,motion_only:compact})));
  return {r,cwd,win,read,send,stats:()=>({calls,captures})};
}
test("motion-only drops images and old authority on confirmed movement, not the dispatch trace",async()=>{
  const f=await setup(48);const result=await f.send();
  expect(result.script).toMatchObject({outcome:"delivered",effect:"applied",application_effect:"unverified",observation:null,
    scroll_motion:{verdict:"matched",space:"window",displacement_px:48},action_attempts:[{operation:"scroll_at",outcome:"delivered"}]});
  expect(result.summary).toContain("Scroll motion: matched");expect("images" in result?result.images??[]:[]).toHaveLength(0);
  expect(f.stats()).toEqual({calls:1,captures:3});
  expect((await f.send()).script.outcome).toBe("refused");expect(f.stats().calls).toBe(1);
  expect((await f.read())?.details.status).toBe("observed");
});
test("a viewport measures its own pixels and maps the focus to that space",async()=>{
  const f=await setup(35),v=at(f.win.source+"/work");await f.r.view(v,f.cwd,{x:48,y:32,width:370,height:255});
  expect((await f.send(true,v)).script.scroll_motion).toMatchObject({verdict:"matched",displacement_px:35,space:"viewport"});
  expect(f.stats().calls).toBe(1);
});
for(const [dy,kind] of [[0,""],[-37,""],[25,"move"],[24,"same-id"],[27,"other-desktop"]] as const)test(`delivery with no safe displacement: ${kind} ${dy}`,async()=>{
  const f=await setup(dy,true,kind),r=await f.send();
  expect(r.script).toMatchObject({outcome:"delivered",effect:"unknown",application_effect:"unverified",scroll_motion:{verdict:dy<0?"opposite":"unconfirmed"}});
  expect(f.stats().calls).toBe(1);expect(r.summary).toContain("Do not replay");
  expect(r.script.observation).toBeNull();expect((await f.send()).script.outcome).toBe("refused");expect(f.stats().calls).toBe(1);
});
test("compact request never escalates after a genuine background rejection",async()=>{
  const f=await setup(36,true,"refused");expect((await f.send()).script.outcome).toBe("refused");expect(f.stats().calls).toBe(1);
});
test("ordinary mode does not enable the compact path and fast mode requires a claim",async()=>{
  expect(()=>scrollPlan({window:"x",delta_x:2,delta_y:3,motion_only:true})).toThrow();
  expect(()=>scrollPlan({window:"x",target:"1:b",delta_y:3,motion_only:true})).toThrow();
  const f=await setup(36,false);expect((await f.send()).script.outcome).toBe("refused");expect(f.stats().calls).toBe(0);
  expect((await f.send(false)).script.scroll_motion).toBeUndefined();
  const unclaimed=await setup(36,true,"",false);expect((await unclaimed.send()).script.outcome).toBe("refused");expect(unclaimed.stats().calls).toBe(0);
});
