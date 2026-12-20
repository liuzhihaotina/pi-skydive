import {expect,test,vi} from "vitest";
import sharp from "sharp";
import {ComputerResources} from "../src/computer-resources.ts";
import {scanRequest,ScanReader,PreviewScan} from "../src/visual-scan.ts";
import {decodeFrame,type PixelFrame,type PixelBox} from "../src/pixel-diff.ts";
import type {InkWord,ReadInk} from "../src/vision-ocr.ts";
import type {ComputerSession} from "../src/session.ts";
import {WindowFlows} from "../src/window-flow.ts";

const rect={x:0,y:0,width:120,height:40};
const first={...rect,y:45,key:"Lime"},second={...rect,y:90,key:"Lake"};
const preview={anchor:rect,rows:[first,second],heading:{...rect,x:130},body:{...rect,x:130,y:48,height:84},verb:"Preview" as const,end:"Complete"};
const raw={observation:"frame:example",language:"en-US",preview};
const source={observation:"computer:local/o12ab",language:"zh-Hans-CN",regions:[rect]};
const abort=()=>new AbortController().signal;
const word=(text:string,x=30,y=30,width=44,height=14):InkWord=>({text,x,y,width,height});
const frame=()=>({width:256,height:150,data:Buffer.alloc(256*150*4,255)});
function stamp(f:PixelFrame,b:PixelBox,color=0){
  for(let y=b.y+10;y<b.y+30;y++)for(let x=b.x+20;x<b.x+100;x++)f.data.fill(color,4*(y*f.width+x),4*(y*f.width+x)+3);
}
const png=(f:PixelFrame)=>sharp(f.data,{raw:{width:f.width,height:f.height,channels:4}}).png().toBuffer();
function image(){const f=frame();for(const r of [rect,first,second])stamp(f,r);return f;}
function update(f:PixelFrame,n:number){stamp(f,preview.heading,n);stamp(f,preview.body,n);return f;}

for(const [i,c] of [null,{}, {...source,regions:[]},{...raw,regions:[rect]},{...source,preview},
  {...raw,observation:source.observation},{...raw,language:"fr"},{...raw,timeout_ms:30001},{...raw,repeat:true},
  {...source,regions:[{...rect,x:-1}]},{...source,regions:[{...rect,x:2000}]},
  {...source,regions:[{...rect,count:5}]},{...source,regions:[{...rect,stride_y:60}]},
  {...source,regions:[{...rect,count:3,stride_y:39}]},{...source,regions:[{...rect,count:10,stride_y:240}]},
  {...source,regions:[{...rect,count:6,stride_y:50},{...rect,x:140,count:6,stride_y:50}]},
  {...source,regions:[{...rect,width:1000,height:900},{...rect,y:900,width:1000,height:900}]},
  {...source,regions:[rect,rect]},{...source,regions:[{...rect,action:"click"}]}].entries())
  test(`reject malformed scan ${i}`,()=>expect(()=>scanRequest(c)).toThrow());
for(const [i,change] of [{rows:[]},{rows:[first,{...second,key:"LIME"}]},{rows:[first,{...second,key:"Delete"}]},
  {rows:[{...first,key:"Open\nFile"}]},{rows:[{...first,key:"one/second"}]},{rows:[{...first,key:"\u202eclick"}]},
  {rows:[{...first,width:35}]},{rows:[{...first,y:20}]},{rows:[{...first,repeat:5}]},{verb:"Send"},
  {verb:"预览"},{end:"Loading"},{body:preview.heading},{active:true}].entries())
  test(`no partial authorization from invalid preview ${i}`,()=>expect(()=>scanRequest({...raw,preview:{...preview,...change}})).toThrow());

test("expand two columns independently; caller changes cannot retarget a plan",()=>{
  const p=scanRequest({...source,regions:[{...rect,count:3,stride_y:55},{...rect,x:130}]});
  expect("regions" in p && p.regions.map(b=>[b.x,b.y])).toEqual([[0,0],[0,55],[0,110],[130,0]]);
  const input=structuredClone(raw),q=scanRequest(input);input.preview.rows[0].x=177;
  expect("preview" in q && q.preview.rows[0].x).toBe(0);
});

test("only the typed crops reach OCR, keeping order, Han spacing and ordinary whitespace",async()=>{
  const f=frame();stamp(f,{...rect,x:130});
  const read:ReadInk=async bytes=>{
    expect((await sharp(bytes).greyscale().stats()).channels[0].min).toBe(255);
    return [word("臂",60),word("机",28),word("械",45),word("30K",30,66),word("Voice",30,170),word("tools",82,170)];
  };
  const reader=new ScanReader(read,"zh-Hans-CN",abort());
  const items=await reader.regions(f,[rect,{...rect,y:60}]);
  expect(items.map(x=>x.text)).toEqual(["机械臂\n30K","Voice tools"]);expect(reader.passes).toBe(1);
});

test("empty OCR is not a positive match; a long result is explicitly marked",async()=>{
  const r=new ScanReader(async()=>[word("a".repeat(250)),word("b".repeat(250)),word("c".repeat(250))],"en-US",abort());
  const [a,b]=await r.regions(frame(),[rect,{...rect,y:60}]);expect(a.truncated).toBe(true);expect(a.text.length).toBe(700);
  expect(b).toEqual({index:1,text:"",truncated:false});
});
for(const bad of [word("cross",30,80,44,55),word("hide\rnext"),word("\u202ereverse"),word("outside",500)])
  test(`OCR cannot cross a crop or carry controls ${bad.x}:${bad.y}:${bad.text.length}`,async()=>{
    const r=new ScanReader(async()=>[bad],"en-US",abort());await expect(r.regions(frame(),[rect])).rejects.toThrow();
  });

test("reject partial evidence, off-frame coordinates and cancellation without consuming OCR",async()=>{
  const f=frame(),read=vi.fn<ReadInk>();f.data[3]=0;
  const r=new ScanReader(read,"en-US",abort());await expect(r.regions(f,[rect])).rejects.toThrow();
  await expect(r.regions(f,[{...rect,x:245}])).rejects.toThrow();
  await expect(new ScanReader(read,"en-US",AbortSignal.abort()).regions(f,[rect])).rejects.toThrow();expect(read).not.toHaveBeenCalled();
});

// Synthetic OCR answers model the padded sheets, not the application's events.
function scripted(options:{badPass?:number;wrongIndex?:boolean;missing?:boolean;short?:boolean;stale?:boolean}={},signal=abort()) {
  let pass=0;
  return new ScanReader(async()=>{
    if(++pass<=2) {
      const scale=pass===1?1.4:1.7;
      const label=(key:string,i:number)=>word("Preview "+key,24+20*scale,24+i*(48+40*scale)+10*scale,options.short?40:80*scale,20*scale);
      const list=[label(options.badPass===pass?"Lake":"Lime",0),label("Lake",1)];
      if(pass===1 && options.stale)list.push(word("Lime",32,246));
      return list;
    }
    return [word(options.wrongIndex?"Other":pass===3?"Lime":"Lake",30,38),word("Data"+pass,33,166),word(options.missing?"Wait":"Complete",30,210)];
  },"en-US",signal);
}
for(const config of [{badPass:1},{badPass:2},{short:true},{stale:true}])test(`reject unreliable label ${JSON.stringify(config)}`,async()=>{
  await expect(PreviewScan.prepare(image(),preview,scripted(config),"initial")).rejects.toThrow();
});
test("no preview with a flat anchor or clipped panel",async()=>{
  await expect(PreviewScan.prepare(frame(),preview,scripted(),"initial")).rejects.toThrow();
  await expect(PreviewScan.prepare(image(),{...preview,body:{...preview.body,y:100}},scripted(),"initial")).rejects.toThrow();
});

for(const what of ["stale","size","anchor","pending row","old panel","bad lock","wrong order","cancelled"])test(`dispatch guard: ${what}`,async()=>{
  const controller=new AbortController();
  const f=image(),scan=await PreviewScan.prepare(f,preview,scripted({},controller.signal),"initial"),step=scan.plan(2000).steps[what==="wrong order"?1:0];
  const now=image();
  if(what==="anchor")stamp(now,rect,91);if(what==="pending row")stamp(now,second,91);if(what==="old panel")update(now,91);
  if(what==="cancelled")controller.abort();
  const reply=await scan.sample(await png(what==="size"?{width:128,height:300,data:now.data}:now),
    {step,revision:"initial",phase:"send",budget:1000,locked:{x:what==="bad lock"?51:60,y:65}},what==="stale"?"initial":"next");
  expect(reply).toMatchObject({state:"stop"});
});

test("two fresh checks for the first row, carried evidence still needs fresh ready and send, plus two stable result frames",async()=>{
  const scan=await PreviewScan.prepare(image(),preview,scripted(),"initial"),flows=new WindowFlows();
  const pictures=await Promise.all([png(image()),png(update(image(),60)),png(update(image(),100))]);
  let selected=0,k=0;const phases:string[]=[],points:number[]=[];
  const id=flows.start("window","initial",{...scan.plan(2000),interval:1},async tick=>{
    phases.push(tick.phase);
    const result=await scan.sample(pictures[selected],tick,String(++k));
    if(!("point" in result))return result;
    points.push(result.point.y);selected++;return {state:"sent"};
  },undefined,"page-visual");
  const result=await flows.control(id,"wait");
  expect(result.outcome).toBe("verified");expect(result.verified_steps).toBe(2);expect(points).toEqual([65,110]);
  expect(phases.join(" ")).toBe("ready ready send verify verify ready send verify verify");
  expect(scan.items.map(r=>r.text)).toEqual(["Data3","Data4"]);
  expect(JSON.stringify(result)).not.toContain("Data3");
});
for(const cfg of [{wrongIndex:true},{missing:true}])test(`never accept unbound panel ${JSON.stringify(cfg)}`,async()=>{
  const scan=await PreviewScan.prepare(image(),preview,scripted(cfg),"initial"),stamp=await png(update(image(),40));
  for(let i=0;i<3;i++)expect(await scan.sample(stamp,{step:scan.plan(800).steps[0],revision:"initial",phase:"verify",budget:700},String(i))).toEqual({state:"pending"});
  expect(scan.items).toHaveLength(0);expect(scan).not.toHaveProperty("window");
});
test("new body between confirmations cannot be paired with the previous one",async()=>{
  const scan=await PreviewScan.prepare(image(),preview,scripted(),"initial");
  const tick={step:scan.plan(800).steps[0],revision:"initial",phase:"verify" as const,budget:700};
  expect(await scan.sample(await png(update(image(),45)),tick,"one")).toMatchObject({state:"matched"});
  expect(await scan.sample(await png(update(image(),46)),tick,"two")).toMatchObject({state:"pending"});
  expect(scan.items).toEqual([]);
});
for(const kind of ["missing line","missing heading","other key","contradiction","unchanged","wrong footer"]){
  test(`Han evidence: ${kind} never authorizes another input by itself`,async()=>{
    const p={...preview,verb:"预览" as const,end:"全部显示",rows:[{...first,key:"木材"},{...second,key:"工具"}]};
    const r=new ScanReader(vi.fn(),"zh-Hans-CN",abort());
    const labels=[["预览木材"],["预览工具"]];
    const good=[["木材"],["板材","全部显示"]];
    const spy=vi.spyOn(r,"areas").mockResolvedValueOnce(labels).mockResolvedValueOnce(labels)
      .mockResolvedValueOnce([["目录"],kind==="unchanged"?["板材","尾行"]:["首页"]])
      .mockResolvedValueOnce([kind==="missing heading"?["木才"]:["木材"],["板材","乱码"]])
      .mockResolvedValueOnce(kind==="missing line"?[[],["全部显示"]]:kind==="missing heading"?[[],good[1]]:
        kind==="other key"?[["工具"],good[1]]:kind==="contradiction"?[good[0],["纸张",p.end]]:kind==="wrong footer"?[good[0],["板材","加载中"]]:good)
      .mockResolvedValueOnce(good);
    const scan=await PreviewScan.prepare(image(),p,r,"initial");
    const tick={step:scan.plan(500).steps[0],revision:"initial",phase:"verify" as const,budget:450};
    const data=await png(update(image(),23));
    for(const id of ["one","two"])await scan.sample(data,tick,id);
    const ok=kind.startsWith("missing");
    expect(scan.items.map(x=>x.text)).toEqual(ok?["板材"]:[]);
    expect(spy).toHaveBeenCalledTimes(ok?6:5);
  });
}
test("no regular-mode scan, implicit screenshot or personal desktop preview",async()=>{
  const get=vi.fn<()=>Promise<ComputerSession>>();
  for(const fast of [false,true]){
    const resources=new ComputerResources(get,vi.fn(),undefined,undefined,()=>"safe",fast);
    await expect(resources.scan(source,".")).rejects.toThrow();await expect(resources.scan(raw,".")).rejects.toThrow();
  }
  expect(get).not.toHaveBeenCalled();
});
