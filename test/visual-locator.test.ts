import { expect, test } from "vitest";
import sharp from "sharp";
import { LocalTemplate } from "../src/visual-locator.ts";
import { PixelMatcher, visualSteps } from "../src/visual-flow.ts";
import { flowRequest, WindowFlows } from "../src/window-flow.ts";
import type { PixelFrame } from "../src/pixel-diff.ts";

const size = { width: 240, height: 170 };
const target = { x: 80, y: 66, width: 28, height: 28, match: "same", search_px: 48 };
const anchor = { x: 2, y: 3, width: 16, height: 20 };
const result = { x: 195, y: 70, width: 20, height: 20, match: "#00FF00" };
const spec = { anchor, steps:[{action:"click" as const,when:target,expect:result}] };
const pixels = (...locations: number[][]): PixelFrame => {
  const data = Buffer.alloc(size.width * size.height * 4);
  for (let i=3;i<data.length;i+=4) data[i]=255;
  for (let y=3;y<23;y++) for (let x=2;x<10;x++) data[4*(y*size.width+x)+1]=255;
  for (const [dx,dy] of locations) for(let y=0;y<target.height;y++) for(let x=0;x<target.width;x++) {
    const i=4*((target.y+y+dy)*size.width+target.x+x+dx);
    data[i]=(x*43+y*23)%255; data[i+1]=(x*7+y*37)%255; data[i+2]=230;
  }
  return {...size,data};
};
const png = (f:PixelFrame) => sharp(f.data,{raw:{...size,channels:4}}).png().toBuffer();

test("translation in both axes, edges of the search square and absent targets",()=>{
  const loc=new LocalTemplate(pixels([0,0]),target);
  for(const [dx,dy] of [[0,0],[1,-2],[48,48],[-48,-48],[23,-19]])
    expect(loc.locate(pixels([dx,dy]))).toEqual({kind:"found",point:{x:94+dx,y:80+dy}});
  expect(loc.locate(pixels([49,0])).kind).toBe("missing");
  expect(loc.locate(pixels()).kind).toBe("missing");
});

test("ambiguous targets and flat templates never grant input",()=>{
  const duplicate=pixels([0,0],[34,-10]);
  expect(()=>new LocalTemplate(duplicate,target)).toThrow(/unique/);
  expect(()=>new LocalTemplate(pixels(),target)).toThrow(/edges/);
  expect(new LocalTemplate(pixels([0,0]),target).locate(duplicate).kind).toBe("ambiguous");
  const covered=pixels([34,-10]); covered.data[4*(70*size.width+128)+2]=0;
  expect(new LocalTemplate(pixels([0,0]),target).locate(covered).kind).toBe("missing");
});

test.each([{search_px:97},{search_px:0},{width:65},{height:10},{match:"#00FF00"},{percent:91},{tolerance:35},{min_shift_px:50}])("reject invalid search bounds %s before dispatch",patch=>{
  expect(()=>flowRequest({action:"run",observation:"source",visual:{anchor,steps:[{...spec.steps[0],when:{...target,...patch}}]}})).toThrow();
});

test("search area must exclude the anchor and postcondition; only waits and guarded clicks relocate",async()=>{
  const base=await png(pixels([0,0]));
  await expect(PixelMatcher.prepare(base,size,{...spec,anchor:{...anchor,x:35,y:26}})).rejects.toThrow(/anchor/);
  await expect(PixelMatcher.prepare(base,size,{...spec,steps:[{...spec.steps[0],expect:{...result,x:148}}]})).rejects.toThrow(/result/);
  expect(()=>visualSteps({...spec,steps:[{...spec.steps[0],action:"space"}]})).toThrow();
  expect(()=>visualSteps({...spec,steps:[{...spec.steps[0],expect:target}]})).toThrow();
});

test("stable count follows one location, not merely any matching patch; send rechecks it", async()=>{
  const frames=await Promise.all([0,10,20,20,26].map(dx=>png(pixels([dx,0]))));
  const matcher=await PixelMatcher.prepare(frames[0],size,spec);
  const jobs=new WindowFlows(); let i=0; const phases:string[]=[];
  const id=jobs.start("w","origin",{steps:visualSteps(spec),timeout:2000,stable:2,interval:50},async tick=>{
    phases.push(tick.phase);
    const reply=await matcher.sample(frames[++i],tick,String(i));
    if("point" in reply)throw Error("Unexpected dispatch");
    return reply;
  },undefined,"page-visual");
  const final=await jobs.control(id,"wait");
  expect(phases).toEqual(["ready","ready","ready","send"]);
  expect(final).toMatchObject({outcome:"stopped",reason:expect.stringMatching(/moved after readiness/),location:{x:114,y:80}});
});

test("read-only location wait ignores the original position; target movement before send cannot use old coordinates",async()=>{
  const base=await png(pixels([0,0])), moved=await png(pixels([22,-17]));
  const wait={anchor,steps:[{action:"wait" as const,expect:{...target,min_shift_px:5}}]};
  const matcher=await PixelMatcher.prepare(base,size,wait);
  const tick={phase:"verify" as const,step:visualSteps(wait)[0],budget:1000,revision:"base"};
  expect(await matcher.sample(base,tick,"one")).toEqual({state:"pending"});
  expect(await matcher.sample(moved,tick,"two")).toMatchObject({state:"matched",location:{x:116,y:63}});
  const gate=await PixelMatcher.prepare(base,size,spec);
  const send={...tick,phase:"send" as const,step:visualSteps(spec)[0],locked:{x:116,y:63}};
  expect(await gate.sample(moved,send,"fresh")).toEqual({point:send.locked});
  expect(await gate.sample(await png(pixels([22,-17],[-21,17])),send,"duplicate")).toMatchObject({state:"stop"});
  expect(await gate.sample(await png(pixels()),send,"gone")).toMatchObject({state:"stop"});
});
