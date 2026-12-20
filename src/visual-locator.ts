import type { PixelBox, PixelFrame } from "./pixel-diff.ts";

export interface Location { x: number; y: number; width?: number; height?: number; fill?: string; revision?: number }
/** A stationary centre alone is not a stable pose while a surface is resizing or changing colour. */
export const sameLocation = (a?: Location, b?: Location) => a?.x === b?.x && a?.y === b?.y &&
  a?.width === b?.width && a?.height === b?.height && a?.fill === b?.fill && a?.revision === b?.revision;
export interface SearchRule extends PixelBox { search_px?: number; min_shift_px?: number; tolerance?: number; percent?: number }
export type LocationResult = { kind: "found"; point: Location } | { kind: "missing" } | { kind: "ambiguous" } | { kind: "budget" };

/** An integer translation of a CSS control can land between device pixels after viewport scaling.
 * Only revisit marginal pixels on otherwise good matches. A 5x5 binomial kernel must agree too.
 * Never smooth the click centre, severe occlusion, or pixels outside the template. */
const kernel = [1, 4, 6, 4, 1];
function edgeAgrees(a: Buffer, b: Buffer, p: number, d: number, stride: number, tolerance: number) {
  let r = 0, g = 0, blue = 0;
  for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) {
    const k = kernel[y+2]*kernel[x+2], i = p + y*stride + 4*x, j = i + d;
    r += k*(a[i]-b[j]); g += k*(a[i+1]-b[j+1]); blue += k*(a[i+2]-b[j+2]);
  }
  return Math.max(Math.abs(r), Math.abs(g), Math.abs(blue)) <= 256*tolerance;
}

/** A bounded translation search, never a full-screen nearest-neighbour guess. Substantially different
 * locations passing the threshold are ambiguous even when one scores better. No rescaling or extrapolation. */
export class LocalTemplate {
  private readonly offsets: Int32Array;
  private readonly maxMiss: number;
  private readonly tolerance: number;
  private readonly radius: number;
  private readonly gate: { channel: number; cut: number; least: number; most: number };
  constructor(private readonly base: PixelFrame, private readonly box: SearchRule) {
    const { width, height, x, y, search_px, tolerance = 18, percent = 98 } = box;
    if (!search_px || search_px > 96 || width < 12 || height < 12 || width > 64 || height > 64 || percent < 95 || tolerance > 32)
      throw Error("Local search needs a 12..64 px template, radius 1..96, percent >=95 and tolerance <=32.");
    this.radius = search_px;
    this.maxMiss = Math.floor(width * height * (100 - percent) / 100);
    this.tolerance = tolerance;
    const stride = base.width * 4, pixels = base.data;
    // Probe edges first for an early rejection, then check every remaining pixel. No approximate sampling.
    const edges: number[] = [], rest: number[] = [];
    let horizontal = 0, vertical = 0;
    const contrast = (i: number, j: number) => Math.max(Math.abs(pixels[i] - pixels[j]),
      Math.abs(pixels[i+1] - pixels[j+1]), Math.abs(pixels[i+2] - pixels[j+2])) > 2 * tolerance + 8;
    for (let v = 0; v < height; v++) for (let u = 0; u < width; u++) {
      const p = (y+v)*stride + 4*(x+u);
      if (pixels[p+3] !== 255) throw Error("A visual template must be opaque.");
      const h = u > 0 && contrast(p, p-4), w = v > 0 && contrast(p, p-stride);
      if (h) horizontal++;
      if (w) vertical++;
      (h || w ? edges : rest).push(p);
    }
    if (horizontal < 4 || vertical < 4) throw Error("Choose a distinctive template with edges on both axes.");
    this.offsets = Int32Array.from([...edges, ...rest]);
    // A pixel farther than twice the tolerance from the cut cannot cross it without using a miss.
    // Pick the most discriminating channel. This is a rejection bound, never a positive match.
    this.gate = { channel:0, cut:128, least:0, most:this.offsets.length };
    for (let channel=0; channel<3; channel++) {
      const sum = new Int32Array(257);
      for (const p of this.offsets) sum[pixels[p+channel]+1]++;
      for (let k=1; k<sum.length; k++) sum[k] += sum[k-1];
      for (let cut=2*tolerance+1; cut < 256-2*tolerance; cut+=4) {
        const least = Math.max(0, sum[cut-2*tolerance] - this.maxMiss);
        const most = Math.min(this.offsets.length, sum[cut+2*tolerance] + this.maxMiss);
        if (most-least < this.gate.most-this.gate.least) this.gate = {channel,cut,least,most};
      }
    }
    const initial = this.locate(base);
    if (initial.kind !== "found" || initial.point.x !== x + Math.floor(width/2) || initial.point.y !== y + Math.floor(height/2))
      throw Error("The original template is not unique within its search radius.");
  }

  locate(now: PixelFrame): LocationResult {
    const { x, y, width, height } = this.box, a = this.base.data, b = now.data;
    if (now.width !== this.base.width || now.height !== this.base.height) return { kind: "missing" };
    const cx = x + Math.floor(width/2), cy = y + Math.floor(height/2), mid = (cy * now.width + cx) * 4;
    const { tolerance, maxMiss, radius, offsets } = this;
    const marginal = new Int32Array(Math.floor(width*height*0.15));
    const left = Math.max(x-radius,0), top = Math.max(y-radius,0);
    const right = Math.min(x+width+radius,now.width), bottom = Math.min(y+height+radius,now.height);
    const pitch = right-left+1, sums = new Int32Array(pitch*(bottom-top+1));
    const { channel, cut, least, most } = this.gate;
    // Integral counts only inside the permitted search area. Reject uniform background in O(1) per origin.
    for (let j=top; j<bottom; j++) {
      let line = 0, k = (j-top+1)*pitch+1;
      for (let i=left; i<right; i++, k++) {
        if (b[(j*now.width+i)*4+channel] < cut) line++;
        sums[k] = sums[k-pitch]+line;
      }
    }
    let best = Infinity, dx = 0, dy = 0, tied = false, budget = 9_000_000;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let v = Math.max(-radius, -y); v <= Math.min(radius, now.height - height - y); v++) {
      candidate: for (let u = Math.max(-radius, -x); u <= Math.min(radius, now.width - width - x); u++) {
        const k = (v+y-top)*pitch + u+x-left, last = k+height*pitch;
        const below = sums[last+width]-sums[last]-sums[k+width]+sums[k];
        if (below < least || below > most) continue;
        const d = 4 * (v * now.width + u);
        let miss = 0, uncertain = 0, error = 0;
        for (let i = 0; i < offsets.length; i++) {
          if (--budget < 0) return { kind: "budget" };
          const p = offsets[i], q = p + d;
          if (b[q+3] !== 255) continue candidate;
          const delta = Math.max(Math.abs(a[p]-b[q]), Math.abs(a[p+1]-b[q+1]), Math.abs(a[p+2]-b[q+2]));
          error += delta;
          if (delta <= tolerance) continue;
          if (p === mid || miss+uncertain >= marginal.length) continue candidate;
          const col = (p/4) % now.width - x, row = Math.floor(p/4/now.width) - y;
          if (delta <= tolerance*2 && col >= 2 && col < width-2 && row >= 2 && row < height-2) marginal[uncertain++] = p;
          else if (++miss > maxMiss) continue candidate;
        }
        for (let i = 0; i < uncertain; i++) {
          if ((budget -= 25) < 0) return {kind:"budget"};
          if (!edgeAgrees(a,b,marginal[i],d,now.width*4,tolerance) && ++miss > maxMiss) continue candidate;
        }
        minX = Math.min(minX,u); maxX = Math.max(maxX,u); minY = Math.min(minY,v); maxY = Math.max(maxY,v);
        if (maxX-minX > 2 || maxY-minY > 2) return { kind: "ambiguous" };
        if (error === best) tied = true;
        if (error < best) { best = error; dx = u; dy = v; tied = false; }
      }
    }
    if (tied) return { kind: "ambiguous" };
    return best === Infinity ? {kind:"missing"} : {kind:"found", point:{x:cx+dx,y:cy+dy}};
  }
}
