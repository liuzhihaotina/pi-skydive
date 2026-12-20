import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./string-enum.ts";
import type { PixelBox } from "./pixel-diff.ts";

const label = Type.String({minLength:1, maxLength:48});
const side = StringEnum(["left", "right", "above", "below"] as const);
const zone = StringEnum(["left", "right", "top", "bottom"] as const);
const query = Type.Object({
  text: Type.Optional(label), icon: Type.Optional(Type.Literal("magnifier")), zone: Type.Optional(zone),
  relative: Type.Optional(Type.Object({ text:label, side, max_gap_px:Type.Optional(Type.Integer({minimum:1, maximum:320})) }, {additionalProperties:false})),
}, {additionalProperties:false});
export type VisualQuery = Static<typeof query>;
export const semanticFind = Type.Union([Type.String({minLength:2,maxLength:80}),query],{
  description:"Optional local OCR locator. Use e.g. 搜索框右边的放大镜 or 弹窗底部的取消按钮, or an exact text or icon plus zone and/or relative reference label. Zones refer to within.",
});
const sides = {左边:"left",左侧:"left",右边:"right",右侧:"right",上方:"above",下方:"below"} as const;
const zones = {底部:"bottom",顶部:"top",左侧:"left",右侧:"right"} as const;

/** This deliberately small grammar never interprets an instruction read from a screenshot. */
export function parseFind(raw: unknown): VisualQuery {
  let q: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > 80) throw Error("Use a short visual description.");
    const phrase = raw.trim().replace(/^(?:点击|定位|找到)/u, "");
    const relative = /^([^的框]{1,48})框(左边|左侧|右边|右侧|上方|下方)的(放大镜|[^的]{1,48}按钮)$/u.exec(phrase);
    const position = /^(?:弹窗|窗口|面板)?(底部|顶部|左侧|右侧)的([^的]{1,48})按钮$/u.exec(phrase);
    if (relative) {
      q = {relative:{text:relative[1],side:sides[relative[2] as keyof typeof sides]},
        ...(relative[3] === "放大镜" ? {icon:"magnifier"} : {text:relative[3].slice(0,-2)})};
    } else if (position) q = {zone:zones[position[1] as keyof typeof zones],text:position[2]};
    else throw Error("Use an exact visual query or a supported positional phrase.");
  }
  if (!Value.Check(query,q)) throw Error("Invalid visual query.");
  const value = q as VisualQuery;
  if (!!value.icon === !!value.text || (value.icon && !value.relative) ||
      [value.text,value.relative?.text].some(s => s !== undefined && (!s.trim() || s!==s.trim() || /[\p{Cc}\p{Cf}]/u.test(s))))
    throw Error("Choose one exact label or a magnifier relative to a named field.");
  return structuredClone(value);
}
export function withinZone(box: PixelBox, within: PixelBox, filter: VisualQuery["zone"]) {
  const x = (box.x+box.width/2-within.x)/within.width, y=(box.y+box.height/2-within.y)/within.height;
  return !filter || (filter==="left" ? x<=1/3 : filter==="right" ? x>=2/3 : filter==="top" ? y<=1/3 : y>=2/3);
}
export function related(b: PixelBox, a: PixelBox, relation: NonNullable<VisualQuery["relative"]>) {
  const {side, max_gap_px=160}=relation;
  const across=side==="left"||side==="right";
  const gap = side==="right" ? b.x-a.x-a.width : side==="left" ? a.x-b.x-b.width :
    side==="above" ? a.y-b.y-b.height : b.y-a.y-a.height;
  const overlap = across ? Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y) : Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x);
  const short = across ? Math.min(a.height,b.height) : Math.min(a.width,b.width);
  return gap>=0 && gap<=max_gap_px && overlap>=short*.7;
}
export type SemanticWhen = PixelBox & {match:"semantic";ticket:string;within:PixelBox};
export interface SemanticResult {
  verdict:"unique"|"missing"|"ambiguous"|"uncertain";
  language:"en-US"|"zh-Hans-CN"; passes:number; surfaces:number; ocr_ms:number;
  target?:PixelBox; reference?:PixelBox; point?:{x:number;y:number}; when?:SemanticWhen;
}
export interface SemanticPin { when: SemanticWhen; expires: number }
interface Binding { source:string; mode:string; pin:SemanticPin }

/** Evidence is advisory until a separate, authorized synchronous visual plan consumes it.
 * Retain geometry only, no image bytes or OCR text. Never auto-approve generic confirmations. */
export class SemanticPins {
  private readonly pending = new Map<string,Binding>();
  clear(window?:string){ if(window===undefined)this.pending.clear();else this.pending.delete(window); }
  issue(window:string, source:string, mode:string, area:PixelBox, q:VisualQuery, result:SemanticResult) {
    this.clear(window);
    const allowed = q.icon ? /^(?:搜索|查找|Search|Find)$/i.test(q.relative?.text ?? "") :
      /^(?:取消|搜索|查找|上一步|下一步|返回|帮助|筛选|Cancel|Search|Find|Previous|Next|Back|Help|Filter)$/i.test(q.text ?? "");
    if (!allowed || result.verdict!=="unique" || result.passes!==2 || !result.point || !result.target) return;
    const {x,y}=result.point, b=result.target;
    if(x-4<b.x || y-4<b.y || x+4>=b.x+b.width || y+4>=b.y+b.height) return;
    if(this.pending.size>=6)this.clear(this.pending.keys().next().value!);
    const when:SemanticWhen={x:x-4,y:y-4,width:9,height:9,match:"semantic",ticket:randomUUID(),within:{...area}};
    this.pending.set(window,{source,mode,pin:{when,expires:performance.now()+30_000}});
    return structuredClone(when);
  }
  take(window:string, source:string, mode:string, rule:unknown): SemanticPin {
    const bound=this.pending.get(window);this.clear(window);
    if(!bound || bound.source!==source || bound.mode!==mode || performance.now()>=bound.pin.expires || !isDeepStrictEqual(rule,bound.pin.when))
      throw Error("Missing, altered or expired semantic evidence. Read the window again.");
    return bound.pin;
  }
}
