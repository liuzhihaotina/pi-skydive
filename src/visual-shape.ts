import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { PixelBox, PixelFrame } from "./pixel-diff.ts";
import type { LocationResult } from "./visual-locator.ts";
import { semanticFind, type SemanticResult } from "./visual-query.ts";

const origin = Type.Integer({ minimum: 0, maximum: 2047 });
const extent = Type.Integer({ minimum: 24, maximum: 2048 });
export const searchRegion = Type.Object({ x: origin, y: origin, width: extent, height: extent }, {
  additionalProperties: false, description: "Bounded search rectangle in the original image pixels, at most 1,048,576 pixels. Leave a margin around each target.",
});
export const visionParameters = Type.Object({
  observation: Type.String({ minLength: 1, maxLength: 256, description: "Current explicit Windows image observation, or frame:<id> from a disposable page-image." }),
  within: searchRegion,
  find: Type.Optional(semanticFind),
}, { additionalProperties: false });
export function visionRequest(value: unknown): Static<typeof visionParameters> {
  if (!Value.Check(visionParameters, value)) throw Error("Give a visual observation and one bounded search rectangle.");
  return structuredClone(value as Static<typeof visionParameters>);
}
export interface VisualCandidate extends PixelBox { fill: string; ink_percent: number; distinctive: boolean }
export interface VisionReport {
  width: number; height: number; within: PixelBox; candidates: VisualCandidate[]; elapsed_ms: number;
  semantic?: SemanticResult;
}
interface Shape {
  box: PixelBox; rgb: number; centre: number; ink: number; mask: Float32Array;
}
const grid = 24;
const colour = (data: Buffer, p: number) => (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
const hex = (c: number) => `#${c.toString(16).padStart(6, "0").toUpperCase()}`;
const delta = (a: number, b: number) => Math.max(Math.abs((a >> 16) - (b >> 16)),
  Math.abs(((a >> 8) & 255) - ((b >> 8) & 255)), Math.abs((a & 255) - (b & 255)));
const sameBox = (a: PixelBox, b: PixelBox) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

export interface FilledSurface { box: PixelBox; rgb: number }
function boundedRim(frame: PixelFrame, box: PixelBox, rgb: number) {
  const { width: w, height: h, x, y } = box;
  const pixel = (u: number, v: number) => colour(frame.data, 4 * ((v + y) * frame.width + u + x));
  // At least three of four sides must have a clear outside boundary. The search region
  // includes a two-pixel margin; no samples come from elsewhere on the desktop.
  let sides = 0;
  for (let side = 0; side < 4; side++) {
    let count = 0, rim = 0;
    for (let k = 2; k <= 8; k++) {
      const u = Math.floor(k*w/10), v = Math.floor(k*h/10);
      const outside = side < 2 ? pixel(u, side ? h+1 : -2) : pixel(side === 2 ? -2 : w+1, v);
      const inside = side < 2 ? pixel(u, side ? h-2 : 1) : pixel(side === 2 ? 1 : w-2, v);
      if (delta(outside, rgb) >= 36) count++;
      if (delta(inside, rgb) <= 20) rim++;
    }
    // A connected glyph can also occupy more than half of its own box. It is not a
    // second tile: require a surrounding band of the fill on every side.
    if (rim < 5) return;
    if (count >= 6) sides++;
  }
  return sides >= 3;
}

/** Compare the internal mark, not just the surrounding rectangle. A flat coloured patch,
 * clipped control or ambiguous centre is not a sufficient visual identity. */
function describe(frame: PixelFrame, box: PixelBox, rgb: number): Shape | undefined {
  const { width: w, height: h, x, y } = box;
  const pixel = (u: number, v: number) => colour(frame.data, 4 * ((v + y) * frame.width + u + x));
  const midX = Math.floor(w/2), midY = Math.floor(h/2), centre = pixel(midX, midY);
  for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
    if (delta(pixel(midX+u, midY+v), centre) > 22) return;
  }
  // Normalize the interior to a fixed occupancy grid. Area sampling tolerates antialiasing
  // and moderate uniform scaling; the final centre test above still uses raw pixels.
  const mask = new Float32Array(grid*grid), samples = new Uint8Array(grid*grid*16), histogram = new Uint16Array(256);
  let index = 0;
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) {
    for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) {
      const u = Math.floor(w * (.09 + .82 * (i + (a+.5)/4) / grid));
      const v = Math.floor(h * (.09 + .82 * (j + (b+.5)/4) / grid));
      const distance = delta(rgb, pixel(u,v));
      samples[index++] = distance; histogram[distance]++;
    }
  }
  // Normalize coverage by the patch's 97th percentile contrast. A resampled edge is
  // partly covered, not a fully filled pixel. Keep a hard minimum for low-contrast noise.
  let peak = 255, tail = 0;
  while (peak > 0 && (tail += histogram[peak]) < samples.length*.03) peak--;
  if (peak < 86) return;
  index = 0;
  let ink = 0, left = grid, right = -1, top = grid, bottom = -1;
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) {
    let mass = 0;
    for (let k = 0; k < 16; k++) mass += Math.min(1, Math.max(0, (samples[index++]-28)/(peak-28)));
    mass /= 16; mask[j*grid+i] = mass; ink += mass;
    if (mass > .5) { left = Math.min(left,i); right = Math.max(right,i); top = Math.min(top,j); bottom = Math.max(bottom,j); }
  }
  if (ink < 20 || ink > 280 || right-left < 5 || bottom-top < 5) return;
  return {box,rgb,centre,mask,ink};
}

/** Four-connected, seed-colour flood fill over a bounded ROI. Each pixel enters the queue
 * at most once. Excessive complexity fails the entire scan, never a truncated uniqueness test. */
function components<T>(frame: PixelFrame, area: PixelBox, text: boolean,
  describe: (frame:PixelFrame, box:PixelBox, rgb:number)=>T|undefined): T[] {
  const {width:w,height:h,x,y} = area, n = w*h, {data,width,height} = frame;
  if (![w,h,x,y,width,height].every(Number.isSafeInteger) || w < 24 || h < 24 || x < 0 || y < 0 || x+w > width || y+h > height ||
      width > 2048 || height > 2048 || n > 1_048_576 || data.length !== width*height*4) throw Error("Invalid or excessive visual search area.");
  const pixels = new Uint32Array(n), used = new Uint8Array(n), queue = new Int32Array(n);
  for (let j=0, k=0; j<h; j++) for (let i=0, p=4*((y+j)*width+x); i<w; i++,p+=4,k++) {
    if (data[p+3] !== 255) throw Error("Visual discovery needs an opaque region.");
    pixels[k] = colour(data,p);
  }
  const shapes: T[] = [];
  let tail = 0, seed = 0, considered = 0;
  function add(k: number) {
    if (!used[k] && delta(pixels[k],seed) <= 12) { used[k] = 1; queue[tail++] = k; }
  }
  for (let start=0; start<n; start++) {
    if (used[start]) continue;
    tail=0; seed=pixels[start]; add(start);
    let minX=w, minY=h, maxX=0, maxY=0;
    for (let head=0; head<tail; head++) {
      const k=queue[head], u=k%w, v=(k/w)|0;
      minX=Math.min(minX,u);maxX=Math.max(maxX,u);minY=Math.min(minY,v);maxY=Math.max(maxY,v);
      if (u) add(k-1); if (u+1<w) add(k+1); if (v) add(k-w); if (v+1<h) add(k+w);
    }
    const bw=maxX-minX+1, bh=maxY-minY+1;
    if (minX<2 || minY<2 || maxX>w-3 || maxY>h-3 || Math.min(bw,bh)<20 || bh>256 || bw>(text?640:256) ||
        Math.max(bw,bh)>(text?16:6)*Math.min(bw,bh) || tail < .52*bw*bh || tail > (text ? .997 : .99)*bw*bh) continue;
    if (++considered>128) throw Error("Too many components; narrow the visual search.");
    // The first pixel can be a resampled border. Estimate fill from the connected interior.
    let red=0, green=0, blue=0;
    for (let i=0; i<tail; i++) {
      const c=pixels[queue[i]];red+=c>>16;green+=(c>>8)&255;blue+=c&255;
    }
    const fill=(Math.round(red/tail)<<16)|(Math.round(green/tail)<<8)|Math.round(blue/tail);
    const box={x:x+minX,y:y+minY,width:bw,height:bh};
    if (!boundedRim(frame,box,fill)) continue;
    const shape=describe(frame,box,fill);
    if (shape) shapes.push(shape);
    if (shapes.length>48) throw Error("Too many candidates; narrow the visual search.");
  }
  return shapes;
}

function scan(frame:PixelFrame, area:PixelBox) { return components(frame,area,false,describe); }
/** Text labels and ring glyphs need not have a flat centre. This does NOT relax shape matching. */
export function filledSurfaces(frame:PixelFrame, area:PixelBox): FilledSurface[] {
  return components(frame,area,true,(_frame,box,rgb)=>({box,rgb}));
}

function overlap(a: Shape, b: Shape): number {
  const sx=b.box.width/a.box.width, sy=b.box.height/a.box.height;
  if (Math.min(sx,sy)<.7 || Math.max(sx,sy)>1.5 || Math.abs(sx/sy-1)>.06) return 0;
  let intersection=0;
  for (let i=0;i<a.mask.length;i++) intersection+=Math.min(a.mask[i],b.mask[i]);
  return intersection/(a.ink+b.ink-intersection);
}
function find(original: Shape, shapes: Shape[]): LocationResult {
  let match: Shape | undefined;
  for (const shape of shapes) {
    const score=overlap(original,shape);
    if (score < .70) continue;
    // Reject near-ties and duplicate glyphs, even if a different colour would have won.
    if (match || score < .84) return {kind:"ambiguous"};
    match=shape;
  }
  if (!match || delta(match.rgb,original.rgb)>32 || delta(match.centre,original.centre)>32) return {kind:"missing"};
  const {x,y,width,height}=match.box;
  return {kind:"found",point:{x:x+Math.floor(width/2),y:y+Math.floor(height/2),width,height,fill:hex(match.rgb)}};
}
export function detectShapes(frame: PixelFrame, within: PixelBox): VisualCandidate[] {
  const shapes=scan(frame,within);
  return shapes.map(item=>({...item.box,fill:hex(item.rgb),ink_percent:Math.round(100*item.ink/(grid*grid)),
    distinctive:find(item,shapes).kind==="found"}));
}
/** The reference must be an exact member of the original region, not an arbitrary click coordinate. */
export class ShapeLocator {
  private readonly original: Shape;
  private previous?: Buffer;
  private revision = 0;
  constructor(frame: PixelFrame, box: PixelBox, private readonly within: PixelBox) {
    const shapes=scan(frame,within), origin=shapes.find(item=>sameBox(item.box,box));
    if (!origin || find(origin,shapes).kind!=="found") throw Error("Use one distinctive computer_vision box from this exact image and region.");
    this.original=origin;
  }
  locate(frame: PixelFrame): LocationResult {
    const hit = find(this.original, scan(frame, this.within));
    if (hit.kind !== "found") { this.previous = undefined; return hit; }
    // Similarity only proposes a target. Readiness and final admission require an identical
    // raw target patch, including changes that are too small to affect the normalized grid.
    const { x, y } = hit.point, w = hit.point.width!, h = hit.point.height!;
    const left = x - Math.floor(w/2), top = y - Math.floor(h/2);
    const patch = Buffer.allocUnsafe(w*h*4);
    for (let row=0; row<h; row++) {
      const start = ((top+row)*frame.width+left)*4;
      frame.data.copy(patch,row*w*4,start,start+w*4);
    }
    if (!this.previous?.equals(patch)) this.revision++;
    this.previous = patch;
    return {kind:"found",point:{...hit.point,revision:this.revision}};
  }
}
