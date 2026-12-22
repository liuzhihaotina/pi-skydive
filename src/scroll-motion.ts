import type { PixelFrame } from "./pixel-diff.ts";

export interface WheelIntent { x:number; y:number; dx:number; dy:number }
export type ScrollMotion = {
  verdict:"matched"|"opposite"|"unconfirmed";
  /** Direction of the viewport, not the opposite motion of the content. */
  direction:"up"|"down"|"left"|"right"|"diagonal";
  space:"window"|"viewport"|"page";
  displacement_px?:number;
  reason?:"missing-frame"|"geometry"|"unstable"|"diagonal"|"unchanged"|"sparse"|"ambiguous"|"no-match";
};

/** Measure a translation near the wheel point, not arbitrary repaint activity. Pure CPU;
 * no new capture. A tentative displacement never provides an input target or a retry. */
export function scrollMotion(before:PixelFrame|undefined,after:PixelFrame|undefined,request:WheelIntent,
  space:ScrollMotion["space"],stable=true):ScrollMotion {
  const {x,y,dx,dy}=request;
  const direction=dy && dx?"diagonal":dy?(dy>0?"down":"up"):(dx>0?"right":"left");
  const unknown=(reason:ScrollMotion["reason"]):ScrollMotion=>({verdict:"unconfirmed",space,direction,reason});
  if(!before || !after)return unknown("missing-frame");
  const {width:w,height:h,data:old}=before, {data:now}=after;
  if(w!==after.width || h!==after.height || w<48 || h<48 || old.length!==now.length || old.length!==w*h*4 ||
    ![x,y,dx,dy].every(Number.isFinite) || x<0 || x>=w || y<0 || y>=h || (!dx&&!dy))return unknown("geometry");
  if(dx && dy)return unknown("diagonal");
  if(!stable)return unknown("unstable");
  if(old.equals(now))return unknown("unchanged");

  // Treat both axes alike. Each small grid cell contributes at most one changed
  // high-contrast landmark, so one flashing badge can't swamp the vote.
  const vertical=dy!==0, length=vertical?h:w, cross=vertical?w:h;
  const u=vertical?x:y, v=vertical?y:x;
  const step=vertical?w*4:4, side=vertical?4:w*4;
  const span=Math.min(144,Math.ceil(cross*.21)),radius=Math.min(380,Math.ceil(length*.44));
  const x0=Math.max(3,Math.floor(u-span)),x1=Math.min(cross-3,Math.ceil(u+span));
  const y0=Math.max(3,Math.floor(v-radius)),y1=Math.min(length-3,Math.ceil(v+radius));
  const cols=9,rows=24;
  const cells=new Int32Array(cols*rows).fill(-1), strengths=new Uint16Array(cells.length);
  const difference=(a:Buffer,i:number,b:Buffer,j:number)=>Math.abs(a[i]-b[j])+Math.abs(a[i+1]-b[j+1])+Math.abs(a[i+2]-b[j+2]);
  for(let row=y0;row<y1;row++) {
    const band=Math.floor((row-y0)*rows/(y1-y0))*cols;
    for(let col=x0;col<x1;col++) {
      const i=row*step+col*side;
      if(now[i+3]!==255||old[i+3]!==255||difference(old,i,now,i)<96)continue;
      const edge=Math.max(difference(now,i,now,i-step*2),difference(now,i,now,i+step*2));
      const cell=band+Math.floor((col-x0)*cols/(x1-x0));
      if(edge>=105 && edge>strengths[cell]){strengths[cell]=edge;cells[cell]=i;}
    }
  }
  const marks=[];
  for(const i of cells)if(i>=0)marks.push({i,along:vertical?Math.floor(i/(w*4)):(i/4)%w,across:vertical?(i/4)%w:Math.floor(i/(w*4))});
  if(marks.length<12)return unknown("sparse");
  // Vote for the signed displacement that maps existing content onto the new image.
  // Absolute support (rather than overlap alone) penalizes large accidental matches.
  const bound=Math.min(640,Math.floor(length*.65));
  const scores=new Uint16Array(bound*2+1);
  const offsets=[-2*step,2*step,-2*side,2*side,-step-side,step+side];
  let best=0,shift=0;
  for(let d=-bound;d<=bound;d++) {
    if(Math.abs(d)<2)continue;
    let overlap=0,count=0,min=length,max=0,lo=cross,hi=0,near=0;
    for(const m of marks){
      if(m.along+d<2 || m.along+d>=length-2)continue;
      overlap++;
      const j=m.i+d*step;
      if(old[j+3]!==255 || difference(now,m.i,old,j)>72)continue;
      let error=0;
      for(const o of offsets){error+=difference(now,m.i+o,old,j+o);if(error>228)break;}
      if(error>228)continue;
      count++;
      if(Math.abs(m.across-u)<=span*.45)near++;
      min=Math.min(min,m.along);max=Math.max(max,m.along);lo=Math.min(lo,m.across);hi=Math.max(hi,m.across);
    }
    scores[d+bound]=count;
    if(count>=12 && count>best && near>=3 && count>=overlap*.62 && count>=marks.length*.30 &&
       max-min>=Math.max(18,(y1-y0)*.20) && hi-lo>=Math.max(12,(x1-x0)*.19)){
      best=count;shift=d;
    }
  }
  if(!best)return unknown("no-match");
  // A repeated pattern, a different motion direction or two equally plausible
  // distances cannot establish which piece of content the wheel actually moved.
  for(let d=-bound;d<=bound;d++)if(Math.abs(d-shift)>2 && scores[d+bound]>=best*.82)return unknown("ambiguous");
  return {verdict:Math.sign(shift)===Math.sign(dy||dx)?"matched":"opposite",space,direction,displacement_px:Math.abs(shift)};
}
