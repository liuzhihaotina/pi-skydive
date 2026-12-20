import { Type, type Static } from "typebox";
import { StringEnum } from "./string-enum.ts";
import { decodeFrame, type PixelBox, type PixelFrame } from "./pixel-diff.ts";
import type { FlowReply } from "./window-flow.ts";

const origin = Type.Integer({minimum:0,maximum:2047});
const side = Type.Integer({minimum:8,maximum:256});
export const observeSchema = Type.Object({
  regions: Type.Array(Type.Object({x:origin, y:origin, width:side, height:side}, {additionalProperties:false}),
    {minItems:1,maxItems:4,description:"Screen patches in the original image, numbered 1..4. Only these areas affect the timeline."}),
  percent: Type.Optional(Type.Integer({minimum:1, maximum:100, description:"Changed area required per region, default 5%."})),
  until: Type.Optional(StringEnum(["settled", "returned", "cancel"] as const, {description:"After a change: settle (default), return to original pixels, or keep watching until cancelled or timed out."})),
}, {additionalProperties:false,description:"Read-only background monitoring instead of steps or visual. Returns bounded event metadata, not images. No actions. Read the window again afterwards."});
export type ObserveSpec = Static<typeof observeSchema>;
export type RegionEvent = { region:number; kind:"changed"|"returned"|"settled"; percent:number; mean_rgb:string };
export type EventDetail = RegionEvent | {kind:"located"|"moving"; x:number; y:number} |
  {kind:"ready"|"lost"|"sent"|"verified"|"cancelled"|"stopped"|"unknown"|"timed_out"};
export type VisualEvent = EventDetail & {seq:number; ms:number; step:number};
export interface Timeline { frames:number; keyframes:number; dropped:number; latest:number; events:VisualEvent[]; first_frame_ms?:number }
export function newTimeline(): Timeline { return {frames:0,keyframes:0,dropped:0,latest:0,events:[]}; }
export function appendEvent(log: Timeline, data: EventDetail & {ms:number; step:number}) {
  if (log.events.length === 12) { log.events.shift(); log.dropped++; }
  log.events.push({ ...data, seq:++log.latest });
}

function crop(frame: PixelFrame, rect: PixelBox) {
  if (rect.x + rect.width > frame.width || rect.y + rect.height > frame.height) throw Error("Monitor region outside the original image.");
  const patch = Buffer.allocUnsafe(rect.width * rect.height * 4);
  for (let row = 0; row < rect.height; row++) {
    const start = ((rect.y+row) * frame.width + rect.x) * 4;
    frame.data.copy(patch, row*rect.width*4, start, start+rect.width*4);
  }
  for (let i=3; i<patch.length; i+=4) if (patch[i] !== 255) throw Error("Transparent monitor region.");
  return patch;
}

/** Color summary of a region, not a screenshot or the name of a UI control. */
function meanColor(data:Buffer) {
  const rgb = [0,0,0];
  for (let i=0;i<data.length;i+=4) { rgb[0]+=data[i]; rgb[1]+=data[i+1]; rgb[2]+=data[i+2]; }
  return "#" + rgb.map(sum=>Math.round(4*sum/data.length).toString(16).padStart(2,"0")).join("");
}

/** A local color difference, not OCR or a claim about the meaning of the change. */
function difference(a: Buffer, b: Buffer): number {
  if (a.equals(b)) return 0;
  let changed = 0;
  for (let i=0; i<a.length; i+=4)
    if (Math.max(Math.abs(a[i]-b[i]),Math.abs(a[i+1]-b[i+1]),Math.abs(a[i+2]-b[i+2])) > 24) changed++;
  return changed * 400 / a.length;
}

interface Region { rect:PixelBox; original:Buffer; key:Buffer; away:boolean; moving:boolean; quiet:number }
/** Memory is bounded by the initial and last significant patch per region. Full frames and text are
 * never put into the event log. Ignore repeated frames but count them as fresh stability evidence. */
export class RegionObserver {
  private readonly regions: Region[];
  private changed = false;
  private readonly ids = new Set<string>();
  private constructor(private readonly spec: ObserveSpec, private readonly stable: number, private readonly width: number,
    private readonly height: number, initial: PixelFrame, id: string) {
    this.ids.add(id);
    this.regions = spec.regions.map(rect => {
      const original = crop(initial, rect);
      return {rect, original, key:original, away:false, moving:false, quiet:0};
    });
  }
  static async prepare(spec: ObserveSpec, stable: number, png: Buffer, size:{width:number;height:number}, id: string) {
    if (!id || ![size.width,size.height].every(v=>Number.isSafeInteger(v)&&v>=8&&v<=2048)) throw Error("Invalid monitor source.");
    const frame = await decodeFrame(png);
    if (frame.width !== size.width || frame.height !== size.height || frame.data.length !== frame.width*frame.height*4)
      throw Error("Invalid monitor image.");
    return new RegionObserver(spec, stable, frame.width, frame.height, frame, id);
  }
  async sample(png: Buffer, id: string): Promise<FlowReply> {
    if (!id || this.ids.has(id)) return {state:"stop",reason:"Repeated monitor frame."};
    this.ids.add(id);
    const frame = await decodeFrame(png);
    if (frame.width !== this.width || frame.height !== this.height || frame.data.length !== this.width*this.height*4)
      return {state:"stop",reason:"Monitor geometry changed."};
    const events: RegionEvent[] = [], threshold = this.spec.percent ?? 5;
    for (const [i, region] of this.regions.entries()) {
      const current = crop(frame, region.rect);
      const share = difference(current, region.original), away = share >= threshold;
      if (region.away !== away || difference(current, region.key) >= threshold) {
        const kind = region.away && !away ? "returned" : "changed";
        // One event per transition. Continuous motion updates the comparison patch, not the log.
        if (!region.moving || region.away !== away) events.push({kind,region:i+1,percent:Math.round(share),mean_rgb:meanColor(current)});
        this.changed = true;
        region.key = current; region.away = away; region.moving = true; region.quiet = 1;
      } else if (region.moving && ++region.quiet >= this.stable) {
        region.moving = false;
        events.push({kind:"settled",region:i+1,percent:Math.round(share),mean_rgb:meanColor(current)});
      }
    }
    const done = this.spec.until !== "cancel" && this.changed && this.regions.every(r => !r.moving && (this.spec.until !== "returned" || !r.away));
    return { state: done ? "matched" : "pending", events };
  }
}
