import {setTimeout as sleep} from "node:timers/promises";
import {Type,type Static} from "typebox";
import {Value} from "typebox/value";
import {StringEnum} from "./string-enum.ts";
import {decodeFrame,type PixelBox,type PixelFrame} from "./pixel-diff.ts";
import {ScanReader} from "./visual-scan.ts";
import type {ReadInk} from "./vision-ocr.ts";

const pos=Type.Integer({minimum:0,maximum:2047});
const box={x:pos,y:pos,width:Type.Integer({minimum:16,maximum:1024}),height:Type.Integer({minimum:12,maximum:1024})};
const rect=Type.Object(box,{additionalProperties:false});
export const listSpec=Type.Object({
  within:rect,anchor:rect,
  stride_y:Type.Number({minimum:24,maximum:450,description:"Vertical distance between adjacent row starts, including gaps, in supplied image pixels."}),
  offset_y:Type.Optional(Type.Number({minimum:0,maximum:450,description:"First complete row's offset below the top of within. Default 0."})),
  fields:Type.Array(Type.Object({...box,key:Type.String({pattern:"^[a-z][a-z0-9_]{0,23}$"}),
    language:Type.Optional(StringEnum(["zh-Hans-CN","en-US"] as const)),
    format:Type.Optional(Type.Literal("range",{description:"Require a visible numeric range such as 20-30K. Never infer a separator."})),
    optional:Type.Optional(Type.Boolean({description:"Allow a missing cell as null without stopping when required cells still agree."})),
  },{additionalProperties:false}),
    {minItems:1,maxItems:6,description:"Disjoint text cells relative to each row's top left. Only these pixels are sent to local OCR."}),
  limit:Type.Integer({minimum:1,maximum:30,description:"Physical rows, including exact repeats."}),
  max_scrolls:Type.Integer({minimum:0,maximum:12,description:"Maximum authorized downward wheel requests at the centre of within; zero for this screen only."}),
  detents:Type.Optional(Type.Integer({minimum:1,maximum:5,description:"Wheel notches per request, default 1. Keep at least one third overlap."})),
},{additionalProperties:false,description:"Fixed-pitch, non-sensitive visual list. Supply its viewport excluding sticky content and a separate static textured anchor. No clicks, navigation or automatic search."});
const request=Type.Object({observation:Type.String({minLength:1,maxLength:256}),language:StringEnum(["zh-Hans-CN","en-US"] as const),
  list:listSpec,timeout_ms:Type.Optional(Type.Integer({minimum:1000,maximum:45000}))},{additionalProperties:false});
export type ListRequest=Static<typeof request>;
export type ListSpec=ListRequest["list"];
export type ListAttempt="delivered"|"refused"|"unknown";
export interface ListSample {id:string;png:Buffer;started:number}
export interface ListPort {
  sample(afterWheel:boolean):Promise<ListSample>;
  wheel(proof:ListSample,point:{x:number;y:number},detents:number):Promise<ListAttempt>;
  live():boolean;
}
export interface ListItem {index:number;positions:number[];fields:Record<string,string|null>;unconfirmed:string[]}
export interface ListReport {
  outcome:"observed"|"partial"|"refused"|"unknown"|"cancelled";
  effect:"not-applied"|"unknown"|"scrolled";reason:string;
  items:ListItem[];rows:number;duplicates:number;unconfirmed:number;skipped_overlap:number;
  frames:number;ocr_calls:number;ocr_ms:number;elapsed_ms:number;
  wheels:{outcome:ListAttempt;shift_px?:number;registration?:Registration}[];
}
const overlaps=(a:PixelBox,b:PixelBox)=>a.x<b.x+b.width && a.x+a.width>b.x && a.y<b.y+b.height && a.y+a.height>b.y;
const inside=(a:PixelBox,w:number,h:number)=>a.x+a.width<=w && a.y+a.height<=h;
export function listRequest(raw:unknown):ListRequest{
  if(!Value.Check(request,raw))throw Error("Invalid list bounds or options");
  const p=structuredClone(raw as ListRequest),s=p.list,w=s.within;
  if(w.width<100 || w.height<96 || w.height<2*s.stride_y || (s.offset_y??0)>=s.stride_y ||
    !inside(w,2048,2048) || !inside(s.anchor,2048,2048) || overlaps(w,s.anchor) || s.anchor.width>256 || s.anchor.height>180 ||
    (s.detents??1)*s.max_scrolls>36 || (!s.max_scrolls && s.detents!==undefined) ||
    s.fields.every(f=>f.optional) || new Set(s.fields.map(f=>f.key)).size!==s.fields.length || s.fields.some((f,i)=>!inside(f,w.width,Math.floor(s.stride_y)) ||
      ["constructor","prototype","tostring"].includes(f.key) || s.fields.slice(0,i).some(a=>overlaps(a,f))))throw Error("Invalid list layout or wheel budget");
  return p;
}
function same(a:PixelFrame,b:PixelFrame,r:PixelBox){
  if(a.width!==b.width || a.height!==b.height || a.data.length!==b.data.length)return false;
  for(let y=r.y;y<r.y+r.height;y++){
    const p=(y*a.width+r.x)*4,n=p+r.width*4;
    if(!a.data.subarray(p,n).equals(b.data.subarray(p,n)))return false;
  }
  return true;
}
function texture(f:PixelFrame,r:PixelBox){
  let sum=0,sq=0;
  for(let y=r.y;y<r.y+r.height;y++)for(let x=r.x;x<r.x+r.width;x++){
    const i=(y*f.width+x)*4,v=(f.data[i]*3+f.data[i+1]*6+f.data[i+2])/10;
    if(f.data[i+3]!==255)return false;sum+=v;sq+=v*v;
  }
  const n=r.width*r.height;return sq/n-(sum/n)**2>=16*16;
}
// Compare horizontal strips across the entire list, not an animation at one point.
// Average seven lines for fractional-DPI jitter. Normalise each candidate's
// residual against the *same area* without translation: repeated horizontal
// dividers must not vote for a stationary viewport or a neighbouring row.
const bands=64;
function signature(f:PixelFrame,r:PixelBox){
  const values=new Float32Array(r.height*bands),edges=new Int16Array(values.length);
  for(let y=0;y<r.height;y++)for(let c=0;c<bands;c++){
    const a=Math.floor(c*r.width/bands),b=Math.floor((c+1)*r.width/bands);
    let total=0;
    for(let x=a;x<b;x++){
      const i=((y+r.y)*f.width+r.x+x)*4;
      if(f.data[i+3]!==255)throw Error("Transparent list");
      total+=f.data[i]*3+f.data[i+1]*6+f.data[i+2];
    }
    values[y*bands+c]=total/(10*(b-a));
  }
  for(let i=3*bands;i<values.length-3*bands;i++){
    let sum=0;for(let j=-3;j<=3;j++)sum+=values[i+j*bands];
    edges[i]=Math.round(sum/7);
  }
  return edges;
}
/** Positive displacement means content moved up. Reject ties, low support,
 * a partial repaint and shifts so large that continuity cannot be established. */
export interface Registration {candidate_px?:number;loss?:number;alternative?:number}
export function listShift(a:PixelFrame,b:PixelFrame,r:PixelBox,diagnostic?:Registration):number|undefined {
  if(a.width!==b.width || a.height!==b.height || !inside(r,a.width,a.height) || same(a,b,r))return;
  const old=signature(a,r),now=signature(b,r),bound=Math.floor(r.height*.66),scores=[];
  const zero=old.map((v,i)=>Math.abs(v-now[i]));
  for(let d=-bound;d<=bound;d++){
    let error=0,energy=0,first=r.height,last=-1,min=bands,max=-1,count=0;
    const from=3+Math.max(0,-d),end=r.height-3-Math.max(0,d);
    for(let y=from;y<end;y++)for(let c=0;c<bands;c++){
      const i=y*bands+c,j=i+d*bands,delta=Math.abs(old[j]-now[i]);
      energy+=zero[i]+zero[j];error+=delta;
      if(zero[i]>15 && delta<zero[i]*.45){count++;first=Math.min(first,y);last=y;min=Math.min(min,c);max=Math.max(max,c);}
    }
    if(energy && count>=28 && last-first>=(end-from)*.32 && max-min>=10)scores.push({d,loss:2*error/energy});
  }
  scores.sort((l,r)=>l.loss-r.loss);const best=scores[0];
  const runner=best && scores.find(s=>Math.abs(s.d-best.d)>2);
  if(best && diagnostic)Object.assign(diagnostic,{candidate_px:best.d,loss:+best.loss.toFixed(4),alternative:runner && +runner.loss.toFixed(4)});
  if(!best || best.d<4 || best.loss>.43 || (runner && runner.loss<best.loss*1.25+.08))return;
  return best.d;
}
const challenge=/(?:验证码|安全验证|请完成验证|访问异常|请求频繁|登录后查看|滑动验证|captcha|verify you are human|security verification)/i;
const clean=(v:string)=>v.normalize("NFC").trim().replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu,"");
/** Suppress empty margins only on flat, opaque text cells. Include punctuation
 * and isolated ink, not just the largest connected component. Never expand a box. */
function trimCell(f:PixelFrame,b:PixelBox,pad=10):PixelBox {
  const origin=4*(b.y*f.width+b.x);let left=b.width,top=b.height,right=-1,bottom=-1;
  for(let y=0;y<b.height;y++)for(let x=0;x<b.width;x++){
    const i=origin+4*(y*f.width+x);
    if(f.data[i+3]!==255)throw Error("Transparent list");
    if(Math.max(Math.abs(f.data[i]-f.data[origin]),Math.abs(f.data[i+1]-f.data[origin+1]),Math.abs(f.data[i+2]-f.data[origin+2]))<42)continue;
    left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
  }
  if(right<left || Math.min(left,top,b.width-1-right,b.height-1-bottom)<pad)return b;
  return {x:b.x+left-pad,y:b.y+top-pad,width:right-left+1+pad*2,height:bottom-top+1+pad*2};
}
/** Process cells in small sheets. A disagreement is a missing value, never a guessed salary. */
async function readCells(reader:ScanReader,f:PixelFrame,boxes:PixelBox[],han:boolean,formats:ListSpec["fields"]){
  const normalize=(v:string,i:number)=>{
    const text=clean(v);
    // Discard spacing inside a *complete* numeric range only. Do not
    // convert an ambiguous dot, currency glyph, or missing separator.
    return formats[i%formats.length].format==="range" && numberRange.test(text)?text.replace(/\s+/gu,""):text;
  };
  const values:(string|null)[]=[];
  const sheet=async(batch:PixelBox[],options:Parameters<ScanReader["areas"]>[2]={},depth=0):Promise<string[][]>=>{
    try{return await reader.areas(f,batch,options);}
    catch(error){
      if(!(error instanceof Error) || error.message!=="OCR word crossed a crop boundary." || batch.length<2 || depth>=3)throw error;
      // Never assign a crossing word to the closest cell. Discard that whole
      // pass and rerender smaller independent sheets from the same pixels.
      const mid=Math.floor(batch.length/2);
      return [...await sheet(batch.slice(0,mid),options,depth+1),...await sheet(batch.slice(mid),options,depth+1)];
    }
  };
  for(let i=0;i<boxes.length;i+=10){
    const batch=boxes.slice(i,i+10),primary=han?batch.map(v=>trimCell(f,v,3)):batch;
    const a=await sheet(primary,han?{listThreshold:180}:{}),b=await sheet(primary,han?{alternate:true,listThreshold:140}:{alternate:true});
    const pairs=batch.map((_,j)=>[normalize(a[j].join("\n"),i+j),normalize(b[j].join("\n"),i+j)]);
    if(pairs.some(pair=>pair.some(v=>challenge.test(v))))throw Error("challenge");
    // Recheck disputed crops on compact sheets. Never correct characters with
    // a dictionary, and never vote away contradictory numeric information.
    const retry:number[]=[];
    pairs.forEach(([x,y],j)=>{
      if((!x && !y && texture(f,batch[j])) || (x!==y && (!x || !y || !/\p{N}/u.test(x+y))))retry.push(j);
    });
    if(han && retry.length){
      // Binarization helps short Han labels but can remove a fine stroke.
      // When the first two disagree, compare three unthresholded renderings.
      for(const options of [{listCheck:"mid" as const},{},{alternate:true}]){
        const extra=await sheet(batch,options);
        retry.forEach(j=>pairs[j].push(normalize(extra[j].join("\n"),i+j)));
      }
      // WinRT can merge adjacent Han glyphs. Conflicting lengths require
      // two more renderings, not a simple majority that may drop a glyph.
      const variable=retry.filter(j=>new Set(pairs[j].filter(v=>/^\p{Script=Han}+$/u.test(v)).map(v=>[...v].length)).size>1);
      if(variable.length){
        for(const options of [{prose:18 as const},{listCheck:"small" as const}]){
          const extra=await sheet(batch,options);
          variable.forEach(j=>pairs[j].push(normalize(extra[j].join("\n"),i+j)));
        }
        for(const j of variable){
          const crop=trimCell(f,batch[j],2),ratio=(crop.width-4)/(crop.height-4);
          if(crop===batch[j] || !Number.isFinite(ratio))continue;
          pairs[j]=pairs[j].map(v=>/^\p{Script=Han}+$/u.test(v) && Math.abs(ratio-[...v].length)>.7?"":v);
        }
      }
    }else if(retry.length){
      // Keep a short label at its original padding if one full-scale reading
      // already exists. For omitted labels, keep neighbours as OCR context.
      const mixed=retry.some(j=>!pairs[j][0]);
      const third=await sheet(mixed?batch.map(b=>trimCell(f,b)):retry.map(j=>batch[j]),{listCheck:"small"});
      retry.forEach((j,k)=>pairs[j].push(normalize(third[mixed?j:k].join("\n"),i+j)));
      const missed=retry.filter(j=>!pairs[j].some(v=>v && pairs[j].filter(w=>w===v).length>=2));
      if(missed.length){
        const compact=missed.map(j=>trimCell(f,batch[j],6));
        const fourth=await sheet(compact,missed.every(j=>!pairs[j][1])?{alternate:true}:{listCheck:"mid"});
        missed.forEach((j,k)=>pairs[j].push(normalize(fourth[k].join("\n"),i+j)));
        // If both original passes were blank, one isolated scale still cannot
        // endorse a value on its own. Give that crop a final independent check.
        const blank=missed.filter(j=>!pairs[j][0] && !pairs[j][1] && (!pairs[j][2] || pairs[j][2]!==pairs[j][3]));
        if(blank.length){
          for(const options of [{listCheck:"small" as const},{}]){
            const alone=await sheet(blank.map(j=>batch[j]),options);
            blank.forEach((j,k)=>pairs[j].push(normalize(alone[k].join("\n"),i+j)));
          }
        }
      }
    }
    for(const pair of pairs){
      if(pair.some(v=>challenge.test(v)))throw Error("challenge");
      const quorum=han && pair.length>2?3:2;
      const agreed=new Set(pair.filter(v=>!!v && v.length<=160 && pair.filter(w=>w===v).length>=quorum));
      const answer=agreed.size===1?[...agreed][0]:undefined;
      values.push(answer && !pair.some(v=>v && v!==answer && /\p{N}/u.test(v+answer))?answer:null);
    }
  }
  return values;
}
const numberRange=/^\d{1,6}(?:\.\d{1,2})?\s*[Kk]?\s*[-–—~至]\s*\d{1,6}(?:\.\d{1,2})?\s*[Kk]?(?:\s*·\s*\d{1,2}薪)?$/u;
async function readRows(readers:Record<ListRequest["language"],ScanReader>,f:PixelFrame,req:ListRequest,ys:number[]){
  const p=req.list,rows=ys.map(()=>({fields:{} as Record<string,string|null>,unconfirmed:[] as string[]}));
  const groups=new Map<string,ListSpec["fields"]>();
  for(const field of p.fields){
    const language=field.language??req.language;
    const group=language==="zh-Hans-CN" && field.width<field.height*2?"short-han":language;
    if(!groups.has(group))groups.set(group,[]);groups.get(group)!.push(field);
  }
  for(const group of groups.values()){
    const boxes=ys.flatMap(y=>group.map(b=>({x:p.within.x+b.x,y:p.within.y+y+b.y,width:b.width,height:b.height})));
    const language=group[0].language??req.language;
    const cells=await readCells(readers[language],f,boxes,language==="zh-Hans-CN",group);
    rows.forEach((row,i)=>group.forEach((field,j)=>{
      const v=cells[i*group.length+j];
      const text=v && ((field.format==="range" && !numberRange.test(v)) || /\d\s+[·•⋅]\s+\d/u.test(v))?null:v;
      row.fields[field.key]=text;if(text===null)row.unconfirmed.push(field.key);
    }));
  }
  return rows;
}
export async function readVisualList(p:ListRequest,png:Buffer,port:ListPort,read:ReadInk,signal:AbortSignal):Promise<ListReport>{
  const begin=performance.now(),s=p.list,r=s.within,anchor=s.anchor;
  const readers={"zh-Hans-CN":new ScanReader(read,"zh-Hans-CN",signal),"en-US":new ScanReader(read,"en-US",signal)};
  const ids=new Set<string>(),seen=new Map<string,ListItem>();
  const out:ListReport={outcome:"refused",effect:"not-applied",reason:"not-started",items:[],rows:0,duplicates:0,unconfirmed:0,
    skipped_overlap:0,frames:0,ocr_calls:0,ocr_ms:0,elapsed_ms:0,wheels:[]};
  const active=()=>!signal.aborted && port.live() && performance.now()-begin<(p.timeout_ms??20000);
  const finish=(reason:string,uncertain=false,withhold=false):ListReport=>{
    const revoked=!port.live() || (signal.aborted && signal.reason?.name!=="TimeoutError");
    if(revoked || withhold){out.items=[];out.rows=out.duplicates=out.unconfirmed=0;}
    out.reason=revoked?"interrupted":reason;
    out.outcome=revoked?"cancelled":uncertain?"unknown":reason==="limit" && !out.unconfirmed?"observed":out.rows?"partial":"refused";
    out.effect=uncertain || out.wheels.some(w=>w.outcome==="unknown" || (w.outcome==="delivered" && !w.shift_px))?"unknown":
      out.wheels.some(w=>w.shift_px)?"scrolled":"not-applied";
    out.elapsed_ms=Math.round(performance.now()-begin);
    out.ocr_calls=readers["en-US"].passes+readers["zh-Hans-CN"].passes;
    out.ocr_ms=Math.round(readers["en-US"].ocr_ms+readers["zh-Hans-CN"].ocr_ms);
    return out;
  };
  let pending=false;
  try{
    const base=await decodeFrame(png);
    if(!active() || base.width>2048 || base.height>2048 || base.data.length!==base.width*base.height*4 ||
      !inside(r,base.width,base.height) || !inside(anchor,base.width,base.height) || !texture(base,anchor))return finish("invalid-anchor-or-list");
    // Never try to scroll a transparent, ungrounded or blank surface.
    if(!texture(base,r))return finish("insufficient-texture");
    const take=async(after:boolean)=>{
      if(!active())throw Error("expired");
      const sample=await port.sample(after).catch(()=>{throw Error(signal.aborted?"expired":"source-changed");});
      if(!active() || !sample.id || ids.has(sample.id) || !Number.isFinite(sample.started) || sample.started>performance.now() ||
         sample.png.length>16*1024*1024)throw Error("source-changed");
      ids.add(sample.id);out.frames++;
      const image=await decodeFrame(sample.png);
      if(!active() || !same(base,image,anchor))throw Error("source-changed");
      return {sample,image};
    };
    let current=base,offset=s.offset_y??0,chars=0;
    const point={x:r.x+Math.floor(r.width/2),y:r.y+Math.floor(r.height/2)};
    while(active()){
      const ys:number[]=[];
      for(let n=0;n+out.rows<s.limit && Math.round(offset+(n+1)*s.stride_y)<=r.height;n++){
        const y=Math.round(offset+n*s.stride_y);
        if(y<0)return finish("gap",pending);ys.push(y);
      }
      if(!ys.length)return finish("no-complete-new-row",pending);
      const batch=await readRows(readers,current,p,ys);
      const {image,sample}=await take(false);
      if(!same(current,image,r))return finish("changed-during-read");
      for(const row of batch){
        if(row.unconfirmed.length===s.fields.length)return finish("unreadable-row");
        const key=JSON.stringify(Object.values(row.fields));
        const earlier=!row.unconfirmed.length?seen.get(key):undefined;
        if(earlier){earlier.positions.push(++out.rows);out.duplicates++;continue;}
        chars+=key.length;if(chars>16000)return finish("text-budget");
        const item={...row,index:out.rows+1,positions:[++out.rows]};
        out.items.push(item);out.unconfirmed+=row.unconfirmed.length;
        if(!row.unconfirmed.length)seen.set(key,item);
      }
      if(out.rows===s.limit)return finish("limit");
      if(out.wheels.length>=s.max_scrolls)return finish("wheel-budget");
      if(batch.some(row=>s.fields.some(field=>!field.optional && row.fields[field.key]===null)))return finish("uncertain-field");
      if(!active() || performance.now()-sample.started>=250)return finish("expired-frame");
      pending=true;
      const wheel:ListReport["wheels"][number]={outcome:"unknown"};out.wheels.push(wheel);
      wheel.outcome=await port.wheel(sample,point,s.detents??1);
      if(wheel.outcome!=="delivered")return finish("wheel-"+wheel.outcome,wheel.outcome!=="refused");
      let previous:PixelFrame|undefined,stable:PixelFrame|undefined;
      for(let i=0;i<6 && active();i++){
        await sleep(i?55:90,undefined,{signal});const fresh=(await take(true)).image;
        if(same(current,fresh,r)){previous=undefined;continue;}
        if(previous && same(previous,fresh,r)){stable=fresh;break;}
        previous=fresh;
      }
      if(!stable)return finish("no-stable-movement",true);
      const shift=listShift(current,stable,r,wheel.registration={});
      if(!shift)return finish("ambiguous-or-reversed",true);
      const next=offset+ys.length*s.stride_y-shift;
      if(Math.round(next)<0 || Math.round(next+s.stride_y)>r.height)return finish("gap-or-no-progress",true);
      wheel.shift_px=shift;pending=false;
      out.skipped_overlap+=Math.max(0,Math.floor((next+.5)/s.stride_y));
      current=stable;offset=next;
    }
    return finish("expired",pending);
  }catch(error){
    const reason=error instanceof Error?error.message:"";
    const problem=["challenge","expired","source-changed"].includes(reason)?reason:signal.aborted?"expired":"capture-or-ocr-failed";
    return finish(problem,pending,problem==="challenge" || problem==="source-changed");
  }
}
