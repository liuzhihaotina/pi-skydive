import sharp from "sharp";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./string-enum.ts";
import { decodeFrame, type PixelBox, type PixelFrame } from "./pixel-diff.ts";
import type { InkWord, OcrLanguage, ReadInk } from "./vision-ocr.ts";
import type { FlowPlan, FlowReply, FlowTick } from "./window-flow.ts";
import { sameLocation } from "./visual-locator.ts";

interface PreviewStep { action:{action:"click"}; index:number }

const pos = Type.Integer({minimum:0,maximum:2047});
const rect = {x:pos,y:pos,width:Type.Integer({minimum:16,maximum:1024}),height:Type.Integer({minimum:12,maximum:900})};
const box = Type.Object(rect,{additionalProperties:false});
const region = Type.Object({...rect,
  count:Type.Optional(Type.Integer({minimum:2,maximum:10})),
  stride_y:Type.Optional(Type.Integer({minimum:12,maximum:2047})),
},{additionalProperties:false,description:"A visible text area, optionally repeated vertically with count and stride_y. Original image pixels."});
const preview = Type.Object({
  anchor:box, heading:box, body:box,
  verb:StringEnum(["View","Preview","Details","预览","查看","详情"] as const),
  rows:Type.Array(Type.Object({...rect,key:Type.String({minLength:2,maxLength:32})},{additionalProperties:false}),{minItems:1,maxItems:6}),
  end:Type.String({minLength:2,maxLength:48,description:"Exact last line in each completed body. Never a loading indicator."}),
},{additionalProperties:false,description:"Disposable page-image ONLY. Each row encloses one entire known non-mutating 'Preview Alpha' or '预览甲组' control. Its key alone must then appear in heading. Separate fixed anchor, heading and body. No account actions."});
export const scanParameters = Type.Object({
  observation:Type.String({minLength:1,maxLength:256,description:"Explicit Windows image observation or a disposable page-image frame:<id>. NOT viewport-relative."}),
  language:StringEnum(["zh-Hans-CN","en-US"] as const),
  regions:Type.Optional(Type.Array(region,{minItems:1,maxItems:10})),
  preview:Type.Optional(preview),
  timeout_ms:Type.Optional(Type.Integer({minimum:500,maximum:30000})),
},{additionalProperties:false});
type Preview = Static<typeof preview>;
export type ScanPlan = {observation:string;language:OcrLanguage;timeout:number} & ({regions:PixelBox[]} | {preview:Preview});
export type ScanItem = {index:number;key?:string;text:string;truncated:boolean};
const overlaps = (a:PixelBox,b:PixelBox)=>a.x<b.x+b.width && a.y<b.y+b.height && b.x<a.x+a.width && b.y<a.y+a.height;
const clean = (s:string)=>s.normalize("NFC").trim().replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu,"");
function checkBoxes(boxes:PixelBox[],width=2048,height=2048) {
  if (boxes.length>10 || boxes.reduce((s,b)=>s+b.width*b.height,0)>1_048_576 ||
      boxes.some((b,i)=>b.x+b.width>width || b.y+b.height>height || boxes.slice(0,i).some(a=>overlaps(a,b))))
    throw Error("Provide separate in-frame areas totalling at most 1 MP.");
}
export function scanRequest(raw:unknown):ScanPlan {
  if (!Value.Check(scanParameters,raw)) throw Error("Invalid scan.");
  const p=structuredClone(raw as Static<typeof scanParameters>);
  const common={observation:p.observation,language:p.language,timeout:p.timeout_ms??15000};
  if (!!p.regions===!!p.preview) throw Error("Choose text regions OR an authorized preview plan.");
  if (p.regions) {
    const regions=p.regions.flatMap(({stride_y,count,...r})=>{
      if (!!stride_y!==!!count || (stride_y && stride_y<r.height)) throw Error("Use non-overlapping rows.");
      return Array.from({length:count??1},(_,i)=>({...r,y:r.y+i*(stride_y??0)}));
    });
    checkBoxes(regions);return {...common,regions};
  }
  const v=p.preview!;
  if (!/^frame:[\w-]+$/.test(p.observation) || /\p{Script=Han}/u.test(v.verb)!==(p.language==="zh-Hans-CN")) throw Error("Use a disposable page frame and a matching preview language.");
  const keys=v.rows.map(r=>r.key);
  if (new Set(keys.map(k=>k.normalize("NFKC").toLowerCase())).size!==keys.length ||
      [...keys,v.end].some(k=>clean(k)!==k || !/^[\p{L}\p{N}]+(?:[ -][\p{L}\p{N}]+)*$/u.test(k) ||
        /^(?:loading|please wait|pending|加载中|请稍候|等待|验证码|登录|提交|发送|删除|支付|确认|收藏|apply|delete|pay|send|login|submit|confirm|save)$/iu.test(k)) ||
      v.rows.some(r=>r.width>512||r.height>128||r.width<40||r.height<22) || v.heading.height>150 || v.body.height<40)
    throw Error("Use unique, bounded, plain preview names and a completion line.");
  checkBoxes([v.anchor,v.heading,v.body,...v.rows]);
  return {...common,preview:v};
}

/** Only pixels inside the requested boxes enter OCR. Pad and separate the crops, never a desktop-sized canvas. */
function patch(frame:PixelFrame,b:PixelBox) {
  const bytes=Buffer.alloc(b.width*b.height*4);
  for(let y=0;y<b.height;y++) {
    const p=4*((b.y+y)*frame.width+b.x);
    frame.data.copy(bytes,y*b.width*4,p,p+b.width*4);
  }
  for(let i=3;i<bytes.length;i+=4) if(bytes[i]!==255)throw Error("Transparent scan area.");
  return bytes;
}
function same(a:PixelFrame,b:PixelFrame,r:PixelBox) {
  for(let y=r.y;y<r.y+r.height;y++) {
    const p=4*(y*a.width+r.x),e=p+4*r.width;
    if(!a.data.subarray(p,e).equals(b.data.subarray(p,e)))return false;
  }
  return true;
}
function contrast(f:PixelFrame,b:PixelBox) {
  const data=patch(f,b);let sum=0,sq=0;
  for(let i=0;i<data.length;i+=4){const v=(3*data[i]+6*data[i+1]+data[i+2])/10;sum+=v;sq+=v*v;}
  const n=b.width*b.height;return sq/n-(sum/n)**2>=16**2;
}
/** Estimate text height from horizontal ink bands. Upscaling already large glyphs can make
 * WinRT drop entire words. Preview guards additionally need one centred, unclipped line. */
function measure(f:PixelFrame,b:PixelBox) {
  const luma=(p:number)=>(3*f.data[p]+6*f.data[p+1]+f.data[p+2])/10;
  const left=4*(b.y*f.width+b.x),last=left+4*f.width*(b.height-1),stride=4*(b.width-1);
  const background=[left,last,left+stride,last+stride].map(luma).sort((a,b)=>a-b)[1];
  let x0=b.width,x1=-1,top=-1;
  const bands:{y:number;height:number}[]=[];
  for(let y=0;y<=b.height;y++) {
    let n=0;
    if(y<b.height)for(let x=0;x<b.width;x++)if(Math.abs(luma(left+4*(y*f.width+x))-background)>64){
      x0=Math.min(x0,x);x1=Math.max(x1,x);n++;
    }
    if(n && top<0)top=y;
    if(!n && top>=0){if(y-top>=5)bands.push({y:top,height:y-top});top=-1;}
  }
  const heights=bands.map(v=>v.height).sort((a,b)=>a-b);
  return {x0,x1,bands,height:heights[Math.floor(heights.length/2)]??18};
}
function lines(words:InkWord[]) {
  // Cluster by line centres, then read each line from left to right. No keyword inference or digit repair.
  const rows:InkWord[][]=[];
  const cy=(w:InkWord)=>w.y+w.height/2;
  for (const w of words.sort((a,b)=>cy(a)-cy(b))) {
    if (/[\p{Cc}\p{Cf}]/u.test(w.text)) throw Error("Unexpected control character in OCR.");
    const row=rows.at(-1);
    if (row && cy(w)-cy(row[0])<=Math.max(row[0].height,w.height)*.52)row.push(w);
    else rows.push([w]);
  }
  return rows.map(r=>clean(r.sort((a,b)=>a.x-b.x).map(w=>w.text).join(" "))).filter(Boolean);
}
function item(index:number,rows:string[],key?:string):ScanItem {
  const text=rows.join("\n"), limit=key?1200:700;
  const end=limit-(text.charCodeAt(limit-1)>=0xd800 && text.charCodeAt(limit-1)<=0xdbff?1:0);
  return {index,...(key?{key}:{}),text:text.slice(0,end),truncated:text.length>end};
}
export class ScanReader {
  passes=0;
  ocr_ms=0;
  constructor(private readonly read:ReadInk,private readonly language:OcrLanguage,readonly signal:AbortSignal) {}
  async areas(f:PixelFrame,boxes:PixelBox[],options:{alternate?:boolean;labels?:number;prose?:18|22;listCheck?:"small"|"mid";listThreshold?:140|180}={}) {
    const {alternate=false,labels=0,prose}=options;
    this.signal.throwIfAborted();
    checkBoxes(boxes,f.width,f.height);
    const measurement=boxes.map(b=>measure(f,b));
    const chinese=this.language==="zh-Hans-CN";
    const target=options.listCheck==="small"?(chinese?30:22):options.listCheck==="mid"?(chinese?40:26):
      chinese?(alternate?48:labels?28:36):(alternate?34:28);
    const result:string[][]=[];
    // A single wide or tall region must not silently lower the resolution of all the others.
    for(let from=0;from<boxes.length;) {
      const layout:PixelBox[]=[];let width=0,height=0,area=0;
      for (const b of boxes.slice(from)) {
        const m=measurement[from+layout.length];
        // The Han engine may split large multiline text into radicals. Keep prose at a
        // smaller reading size; the two independent control-label scales stay unchanged.
        const glyphHeight=prose && this.language==="zh-Hans-CN" ? (m.bands.length>1?prose:20) : target;
        const zoom=Math.min(Math.max(.5,glyphHeight/m.height),alternate?4:3,(2048-48)/b.width,1500/b.height);
        const w=Math.round(b.width*zoom),h=Math.round(b.height*zoom),next=Math.max(width,w+48);
        if (layout.length && (height+h+48>4096 || next*(height+h+48)>4_000_000 || area+w*h>2_500_000))break;
        layout.push({x:24,y:height+24,width:w,height:h});width=next;height+=h+48;area+=w*h;
      }
      // Mixed line lengths can tilt the WinRT estimate and shift word boxes by a glyph.
      // Align Han label centres rather than relaxing the ink coverage test.
      if(labels && this.language==="zh-Hans-CN")for(const r of layout)r.x=Math.floor((width-r.width)/2);
      const inputs=await Promise.all(layout.map(async(r,i)=>{
        const b=boxes[from+i],data=patch(f,b);
        const crop=sharp(data,{raw:{width:b.width,height:b.height,channels:4}}).resize(r.width,r.height,{fit:"fill"}).greyscale();
        if(options.listThreshold)crop.threshold(options.listThreshold);
        const input=await crop.png().toBuffer();
        return {input,left:r.x,top:r.y};
      }));
      const png=await sharp({create:{width,height,channels:3,background:"white"}}).composite(inputs).greyscale().png().toBuffer();
      this.signal.throwIfAborted();const start=performance.now();this.passes++;
      const words=await this.read(png,this.language,this.signal).finally(()=>{this.ocr_ms+=performance.now()-start;});
      this.signal.throwIfAborted();
      const batches=layout.map(()=>[] as InkWord[]);
      for (const word of words) {
        const i=layout.findIndex(b=>word.y>=b.y-10 && word.y+word.height<=b.y+b.height+10 && word.x>=b.x-10 && word.x+word.width<=b.x+b.width+10);
        if(i<0)throw Error("OCR word crossed a crop boundary.");
        batches[i].push(word);
      }
      for(let i=0;i<batches.length && from+i<labels;i++) {
        const {x0,x1,bands}=measurement[from+i],b=boxes[from+i],r=layout[i],ws=batches[i];
        const scale=r.width/b.width,mid=bands[0];
        if(!ws.length || bands.length!==1 || x0<2 || x1>=b.width-2 || mid.y<2 || mid.y+mid.height>b.height-2 ||
          x0>b.width*.46 || x1<b.width*.54 || Math.abs(mid.y+mid.height/2-b.height/2)>mid.height*.55 ||
          Math.abs(Math.min(...ws.map(w=>w.x))-r.x-x0*scale)>target*.42 ||
          Math.abs(Math.max(...ws.map(w=>w.x+w.width))-r.x-(x1+1)*scale)>target*.42)
          throw Error("Preview label is not fully covered by OCR.");
      }
      result.push(...batches.map(lines));from+=layout.length;
    }
    return result;
  }
  async regions(frame:PixelFrame,boxes:PixelBox[]) {
    return (await this.areas(frame,boxes)).map((rows,i)=>item(i,rows));
  }
}

const stop=(reason:string):FlowReply=>({state:"stop",reason});
const centre=(r:PixelBox)=>({x:r.x+Math.floor(r.width/2),y:r.y+Math.floor(r.height/2)});
/** Receipts contain the verified prefix only. App text never constructs a step, key or coordinate. */
export class PreviewScan {
  readonly items:ScanItem[]=[];
  private readonly seen=new Set<string>();
  private last:PixelFrame;
  private candidate?:{frame:PixelFrame;rows?:string[]};
  private baseline:string;
  private constructor(private readonly original:PixelFrame,private readonly p:Preview,private readonly reader:ScanReader,initial:string) {
    this.last=original;this.baseline=initial;
  }
  static async prepare(base:PixelFrame,p:Preview,reader:ScanReader,origin:string) {
    checkBoxes([p.anchor,p.heading,p.body,...p.rows],base.width,base.height);
    if(!contrast(base,p.anchor)||p.rows.some(b=>!contrast(base,b))) throw Error("No distinctive anchor or label.");
    // Keep large detail boxes off the Han label sheet: their empty margins can skew
    // the line angle WinRT infers even when every word was recognized correctly.
    const han=/\p{Script=Han}/u.test(p.verb);
    const first=await reader.areas(base,han?p.rows:[...p.rows,p.heading,p.body],{labels:p.rows.length});
    const second=await reader.areas(base,p.rows,{alternate:true,labels:p.rows.length});
    const [current,initial]=han?await reader.areas(base,[p.heading,p.body]):first.slice(p.rows.length);
    for (const [i,r] of p.rows.entries()) {
      const wanted=clean(`${p.verb} ${r.key}`);
      if(first[i].length!==1||first[i][0]!==wanted||second[i].length!==1||second[i][0]!==wanted||current.includes(r.key))
        throw Error("Unconfirmed, already selected or changed preview label.");
    }
    const content=initial.length>1?initial.slice(0,-1):initial;
    const scan=new PreviewScan(base,p,reader,content.join("\n"));scan.seen.add(origin);return scan;
  }
  plan(timeout:number):FlowPlan<PreviewStep> {
    return {timeout,interval:55,stable:2,steps:this.p.rows.map((_,index)=>({action:{action:"click"},index}))};
  }
  async sample(png:Buffer,tick:FlowTick<PreviewStep>,id:string):Promise<FlowReply|{point:{x:number;y:number}}> {
    const p=this.p,n=this.items.length,row=p.rows[n];
    if(!row || tick.step.index!==n || this.reader.signal.aborted || !id || this.seen.has(id))return stop("No fresh preview frame.");
    this.seen.add(id);
    const now=await decodeFrame(png);
    if (now.width!==this.original.width || now.height!==this.original.height || now.data.length!==now.width*now.height*4 ||
        !same(this.original,now,p.anchor) || p.rows.slice(n).some(b=>!same(this.original,now,b)))return stop("Anchor, list or geometry changed.");
    const unchanged=(f:PixelFrame)=>same(f,now,p.heading)&&same(f,now,p.body);
    if(tick.phase!=="verify") {
      const point=centre(row);
      if(!unchanged(this.last) || tick.step.action?.action!=="click")
        return stop("Preview panel changed before dispatch.");
      if(tick.phase==="ready")return {state:"matched",location:point};
      if(!sameLocation(tick.locked,point)||this.reader.signal.aborted)return stop("No fresh locked preview.");
      return {point};
    }
    if(same(this.last,now,p.heading)||same(this.last,now,p.body)) { this.candidate=undefined;return {state:"pending"}; }
    if (this.candidate && unchanged(this.candidate.frame)) {
      const rows=this.candidate.rows;
      if(!rows)return {state:"pending"};
      this.items.push(item(n,rows.slice(0,-1),row.key));
      this.last=now;this.baseline=rows.slice(0,-1).join("\n");this.candidate=undefined;
      return {state:"matched",...(p.rows[n+1]?{nextReady:centre(p.rows[n+1])}:{})};
    }
    // Changes between two plausible results must reset WindowFlows' consecutive-match counter.
    const reset=!!this.candidate?.rows;
    this.candidate=undefined;
    if(reset)return {state:"pending"};
    const [title,initial]=await this.reader.areas(now,[p.heading,p.body]);
    let named=title.length===1 && title[0]===row.key;
    let body=initial;
    // Re-read the SAME Han pixels, never re-dispatch. A small scale may lose a line;
    // allow one intermediate size for omissions, never resolve contradictory prose by guessing.
    if(/\p{Script=Han}/u.test(p.verb) && initial.length>=2) {
      const readings=[title];
      let [otherTitle,other]=await this.reader.areas(now,[p.heading,p.body],{prose:18});
      readings.push(otherTitle);
      const missingHeading=!named && !otherTitle.length && other.slice(0,-1).join("\n")===initial.slice(0,-1).join("\n");
      const missingLine=other.length<initial.length && other.every(line=>initial.includes(line)||line===p.end);
      if(missingLine || missingHeading) {
        [otherTitle,other]=await this.reader.areas(now,[p.heading,p.body],{prose:22});
        readings.push(otherTitle);
      }
      const conflict=p.rows.some(r=>r.key!==row.key && readings.some(lines=>lines.includes(r.key)));
      named=!conflict && readings.some(lines=>lines.length===1 && lines[0]===row.key) &&
        other.slice(0,-1).join("\n")===initial.slice(0,-1).join("\n");
      if(initial.at(-1)!==p.end)body=other;
    }
    const ok=named && body.length>=2 && body.at(-1)===p.end && body.slice(0,-1).join("\n")!==this.baseline;
    this.candidate={frame:now,...(ok?{rows:body}:{})};
    return {state:ok?"matched":"pending"};
  }
}
