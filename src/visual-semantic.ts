import sharp from "sharp";
import type { PixelBox, PixelFrame } from "./pixel-diff.ts";
import { filledSurfaces, type FilledSurface } from "./visual-shape.ts";
import { related, withinZone, type SemanticResult, type VisualQuery } from "./visual-query.ts";
import type { InkWord, ReadInk } from "./vision-ocr.ts";

interface Patch { box: PixelBox; ink: Buffer; w: number; h: number; contrast: number; point?: {x:number;y:number} }

/** Remove the tile rim, convert distance from the fill to monochrome ink, and trim
 * the resulting mark. No words, labels, class names or absolute positions are assumed. */
function patch(f:PixelFrame, {box,rgb}:FilledSurface):Patch|undefined {
  const {x,y,width:w,height:h}=box;
  const edge=Math.max(3,Math.round(Math.min(w,h)*.08));
  const d=Buffer.alloc(w*h);
  let left=w, right=-1, top=h, bottom=-1, count=0, contrast=0;
  for(let v=edge;v<h-edge;v++)for(let u=edge;u<w-edge;u++){
    const i=4*((y+v)*f.width+x+u);
    const a=Math.max(Math.abs(f.data[i]-(rgb>>16)),Math.abs(f.data[i+1]-((rgb>>8)&255)),Math.abs(f.data[i+2]-(rgb&255)));
    d[v*w+u]=a;
    if(a<54)continue;
    count++;contrast=Math.max(contrast,a);
    left=Math.min(left,u);right=Math.max(right,u);top=Math.min(top,v);bottom=Math.max(bottom,v);
  }
  if(contrast<86 || count<24 || right-left<4 || bottom-top<7 || count>w*h*.42) return;
  const width=right-left+1, height=bottom-top+1, ink=Buffer.alloc(width*height);
  for(let v=0;v<height;v++)d.copy(ink,v*width,(v+top)*w+left,(v+top)*w+right+1);
  // Select only a flat 3x3 interior point near the middle, never the contour itself.
  let best=Infinity,point:Patch["point"];
  for(let v=Math.ceil(h*.26);v<=Math.floor(h*.74);v++){
    candidate: for(let u=Math.ceil(w*.28);u<=Math.floor(w*.72);u++){
      const distance=(v-h/2)**2+(u-w/2)**2;
      if(distance>=best)continue;
      for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++)if(d[(v+j)*w+u+i]>16)continue candidate;
      best=distance;point={x:x+u,y:y+v};
    }
  }
  return {box,w:width,h:height,contrast,ink,point};
}

/** A magnifier is one connected stroke, a roughly circular closed hole and one
 * projecting handle at lower right. A plain ring, plus, square or broken ring is not one. */
export function magnifier({w,h,ink,contrast}:Pick<Patch,"w"|"h"|"ink"|"contrast">):boolean {
  if(Math.min(w,h)<15 || Math.max(w,h)>144 || w/h<.72 || w/h>1.38 || ink.length!==w*h) return false;
  const n=w*h, mask=Uint8Array.from(ink,v=>v>=Math.max(46,contrast*.46)?1:0);
  const seen=new Uint8Array(n),queue=new Int32Array(n);
  let strokes=0,hole:PixelBox|undefined;
  for(let start=0;start<n;start++){
    if(seen[start])continue;
    const solid=mask[start];let tail=1,l=w,r=-1,t=h,b=-1;
    queue[0]=start;seen[start]=1;
    for(let head=0;head<tail;head++){
      const k=queue[head],x=k%w,y=Math.floor(k/w);
      l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
      for(let v=-1;v<=1;v++)for(let u=-1;u<=1;u++){
        if((!solid && u && v)||x+u<0||y+v<0||x+u>=w||y+v>=h)continue;
        const j=k+v*w+u;
        if(!seen[j]&&mask[j]===solid){seen[j]=1;queue[tail++]=j;}
      }
    }
    if(tail<3)continue;
    if(solid){strokes++;continue;}
    if(!l||!t||r===w-1||b===h-1)continue;
    const width=r-l+1,height=b-t+1,ratio=tail/(width*height);
    if(hole || width<6 || height<6 || width/height<.8 || width/height>1.25 || ratio<.63 || ratio>.92)return false;
    hole={x:l,y:t,width,height};
  }
  if(!hole || strokes!==1)return false;
  const cx=hole.x+(hole.width-1)/2,cy=hole.y+(hole.height-1)/2, radius=(hole.width+hole.height)/4;
  if(cx/w<.26||cy/h<.26||cx/w>.46||cy/h>.46||radius<.13*Math.min(w,h))return false;
  const outer=(cx+cy)/2+.5;
  if(outer/radius<1.05||outer/radius>2.2)return false;
  // Require ring support around the entire circumference, independent of the handle.
  for(let i=0;i<20;i++){
    const a=i*Math.PI/10;let hit=false;
    for(let z=radius*.78;z<outer+1;z+=.5){
      const x=Math.round(cx+Math.cos(a)*z),y=Math.round(cy+Math.sin(a)*z);
      if(x>=0&&x<w&&y>=0&&y<h&&mask[y*w+x]){hit=true;break;}
    }
    if(!hit)return false;
  }
  let far=0,count=0;
  for(let k=0;k<n;k++)if(mask[k]){
    const x=k%w-cx,y=Math.floor(k/w)-cy,len=Math.hypot(x,y);
    if(len<=outer*1.15)continue;
    if(x<=0||y<=0||Math.abs(x-y)>len*.45)return false;
    count++;far=Math.max(far,len);
  }
  return count>=5 && far>=1.52*outer;
}

/** One monochrome contact sheet per pass, not a desktop screenshot or one process per label. */
async function sheet(items:Patch[],height:number,latin:boolean) {
  const pitch=height+36;
  const widths=items.map(p=>Math.round(p.w*height/p.h));
  // On a narrow, ragged column of Latin words WinRT can infer a spurious rotation.
  // Keep those centres aligned. For Han, keep the compact grid aligned at its first glyph.
  const width=Math.max(latin?320:0,Math.max(...widths)+48);
  const offsets=widths.map(w=>latin?Math.floor((width-w)/2):24);
  if(width>2048||pitch*items.length>4096)throw Error("Narrow the text search area.");
  const rows=await Promise.all(items.map(async(p,i)=>{
    const gray=Buffer.from(p.ink);
    for(let j=0;j<gray.length;j++)gray[j]=255-Math.round(255*Math.max(0,gray[j]-18)/(p.contrast-18));
    const input=await sharp(gray,{raw:{width:p.w,height:p.h,channels:1}}).resize(widths[i],height,{fit:"fill",kernel:"lanczos3"}).png().toBuffer();
    return {input,top:i*pitch+18,left:offsets[i]};
  }));
  const png=await sharp({create:{width,height:pitch*items.length,channels:3,background:"white"}}).composite(rows).png().toBuffer();
  return {png,pitch,widths,height,offsets};
}
function clean(text:string) {
  // Chinese WinRT returns individual Han characters. Never do fuzzy, suffix or substring matching.
  return text.normalize("NFC").trim().replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, "");
}
function labels(words:InkWord[],meta:Awaited<ReturnType<typeof sheet>>) {
  const rows=meta.widths.map(()=>[] as InkWord[]);
  for(const word of words){
    const row=Math.floor((word.y+word.height/2)/meta.pitch);
    if(!rows[row] || word.y<row*meta.pitch || word.y+word.height>(row+1)*meta.pitch)throw Error("OCR crossed row boundaries.");
    rows[row].push(word);
  }
  return rows.map((row,i)=>{
    row.sort((a,b)=>a.x-b.x);
    const text=clean(row.map(w=>w.text).join(" "));
    const full=row.length>0 && row[0].x<=meta.offsets[i]+meta.widths[i]*.12 && row.at(-1)!.x+row.at(-1)!.width>=meta.offsets[i]+meta.widths[i]*.88 &&
      row.every(w=>w.height>=meta.height*.4 && Math.abs(w.y+w.height/2-i*meta.pitch-meta.pitch/2)<=meta.height*.3);
    return {text,full};
  });
}

export async function locateSemantic(frame:PixelFrame, within:PixelBox, q:VisualQuery, read:ReadInk, signal:AbortSignal):Promise<SemanticResult> {
  signal.throwIfAborted();
  const tiles=filledSurfaces(frame,within).map(t=>patch(frame,t)).filter((p):p is Patch=>!!p);
  const language=/\p{Script=Han}/u.test((q.text??"")+(q.relative?.text??""))?"zh-Hans-CN":"en-US";
  const base:SemanticResult={verdict:"missing",language,passes:0,surfaces:tiles.length,ocr_ms:0};
  if(!tiles.length)return base;
  if(tiles.length>24)throw Error("Too many surfaces for reliable text localization.");
  const start=performance.now();
  const results=[];
  // Keep two distinct scales. WinRT may segment a Han glyph into two radicals at
  // common 32/48 px sizes. Never replace a misrecognized word with a guessed label.
  const heights = language === "zh-Hans-CN" ? [36,52] : [32,48];
  for(const height of heights){
    signal.throwIfAborted();const meta=await sheet(tiles,height,language==="en-US");signal.throwIfAborted();
    const words=await read(meta.png,language,signal);signal.throwIfAborted();
    results.push(labels(words,meta));base.passes++;
  }
  base.ocr_ms=Math.round(performance.now()-start);
  const [a,b]=results;
  function named(name:string,possible:Patch[]){
    const wanted=clean(name);
    // Any alternative seen in either pass is enough to withhold a click. The sole
    // remaining surface must match in BOTH passes and cover the entire ink extent.
    const candidates = possible.filter(tile=>{
      const k=tiles.indexOf(tile);
      return a[k].text===wanted || b[k].text===wanted;
    });
    if (candidates.length!==1) return {matched:candidates,uncertain:false};
    const k=tiles.indexOf(candidates[0]);
    const uncertain=a[k].text!==wanted || b[k].text!==wanted || !a[k].full || !b[k].full;
    return {matched:candidates,uncertain};
  }
  let possible=tiles.filter(t=>withinZone(t.box,within,q.zone));
  if(q.relative){
    const ref=named(q.relative.text,tiles);
    if(ref.uncertain)return {...base,verdict:"uncertain"};
    if(ref.matched.length!==1)return {...base,verdict:ref.matched.length?"ambiguous":"missing"};
    const reference=ref.matched[0];base.reference=reference.box;
    possible=possible.filter(t=>t!==reference&&related(t.box,reference.box,q.relative!));
  }
  const answer=q.icon?{matched:possible.filter(magnifier),uncertain:false}:named(q.text!,possible);
  if(answer.uncertain)return {...base,verdict:"uncertain"};
  if(answer.matched.length!==1)return {...base,verdict:answer.matched.length?"ambiguous":"missing"};
  const chosen=answer.matched[0];
  return {...base,verdict:chosen.point?"unique":"uncertain",target:chosen.box,point:chosen.point};
}
