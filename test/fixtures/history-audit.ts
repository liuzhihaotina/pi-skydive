import {expect} from "vitest";
import sharp from "sharp";
import type {ContextWithSystemEvent} from "@earendil-works/pi-coding-agent";

// Synthetic images only. Independently decode the actual HTTP representation,
// never the projection's private structures. Don't log any bytes or messages.
const pixels=(data:string)=>sharp(Buffer.from(data,"base64")).ensureAlpha().raw().toBuffer({resolveWithObject:true});
export async function checkHistory(transcript:ContextWithSystemEvent["messages"],wire:any[],n:number,pinned:Set<string>){
  const rows=new Map<string,{text:string;data?:string}>(),anchors=new Map<string,string>();
  for(const [i,m] of wire.entries()){
    const chat=m.role==="tool",id=chat?m.tool_call_id:m.call_id;
    if(!id || !/^p\d+x1$/.test(id) || (!chat && !["function_call_output","custom_tool_call_output"].includes(m.type)))continue;
    const text=JSON.stringify(chat?m.content:m.output);
    const parts=chat?wire[i+1]?.role==="user"?wire[i+1]?.content:undefined:m.output;
    const img=Array.isArray(parts)?parts.find(v=>["image_url","input_image"].includes(v.type)):undefined;
    const url=chat?img?.image_url?.url:img?.image_url;
    const data=typeof url==="string"?url.split(",")[1]:undefined;
    const ref=/Skydive history: H(\d+): full image/.exec(text)?.[1];
    if(ref){expect(!!data && !anchors.has(ref)).toBe(true);anchors.set(ref,data!);}
    rows.set(id,{text,data});
  }
  let same=0,repeats=0,patches=0,kept=0;
  for(const m of transcript){
    if(m.role!=="toolResult")continue;
    const blocks=m.content.filter(b=>b.type==="image");
    expect(m.content.some(b=>b.type==="text" && b.text.includes("[Skydive history:"))).toBe(false);
    if(!blocks.length)continue;
    expect(blocks.length).toBe(1);
    const id=m.toolCallId.split("|")[0],entry=rows.get(id);
    if(!entry)throw Error("Missing original result ID on wire");
    const original=blocks[0].data;
    if(pinned.has(id)){expect(original===entry.data).toBe(true);kept++;}
    if(original===entry.data){same++;continue;}
    const repeat=/Earlier image identical to full H(\d+)/.exec(entry.text);
    if(repeat){expect(!entry.data && anchors.get(repeat[1])===original).toBe(true);repeats++;continue;}
    const crop=/Original (\d+)x(\d+); replace \((\d+),(\d+)\) (\d+)x(\d+) on full H(\d+)/.exec(entry.text);
    if(!crop || !entry.data || !anchors.has(crop[7]))throw Error("Unknown image substitution");
    const [width,height,x,y,w,h]=crop.slice(1).map(Number);
    const [a,b,p]=await Promise.all([pixels(original),pixels(anchors.get(crop[7])!),pixels(entry.data)]);
    expect([a.info.width,a.info.height,b.info.width,b.info.height,p.info.width,p.info.height]).toEqual([width,height,width,height,w,h]);
    expect(x+w<=width && y+h<=height).toBe(true);
    for(let row=0;row<h;row++)p.data.copy(b.data,((row+y)*width+x)*4,row*w*4,(row+1)*w*4);
    expect(a.data.equals(b.data)).toBe(true);patches++;
  }
  expect(same+repeats+patches).toBe(n);expect(kept).toBe(pinned.size);
  return {same,repeats,patches,kept,verified:n};
}
