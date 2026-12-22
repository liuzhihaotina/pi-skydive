import {afterEach,expect,test,vi} from "vitest";
import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import sharp from "sharp";
import {ListLease,registerListLease} from "../src/list-lease.ts";
import {HumanStop} from "../src/human-stop.ts";
import {DesktopTakeover} from "../src/desktop-takeover.ts";
import {DesktopActivity} from "../src/desktop-activity.ts";
import {VisualSettings} from "../src/native-visuals.ts";
import {ComputerResources,requireComputerAddress as at} from "../src/computer-resources.ts";
import {ComputerSession,type Driver} from "../src/session.ts";
import {ScanReader} from "../src/visual-scan.ts";
import {listRequest,listShift,readVisualList,type ListPort,type ListRequest} from "../src/visual-list.ts";
import {decodeFrame} from "../src/pixel-diff.ts";
import type {ReadInk} from "../src/vision-ocr.ts";

const within={x:8,y:60,width:208,height:200},anchor={x:8,y:6,width:96,height:30};
const field={key:"label",x:4,y:3,width:80,height:30},other={...field,key:"amount",x:112};
const list={within,anchor,stride_y:40,fields:[field],limit:7,max_scrolls:1,detents:2};
const spec={observation:"computer:observation/original",language:"en-US" as const,list};
const one={...spec,list:{...list,limit:1,max_scrolls:0,detents:undefined}};
const arm="arm computer:local/w1xx 8 60 208 200 6";

test.each([{max_scrolls:-1},{max_scrolls:13},{max_scrolls:12,detents:4},{max_scrolls:0},{detents:0},{detents:6},
  {limit:0},{limit:31},{limit:1.2},{within:{...within,width:98}},{anchor:{...anchor,x:1989}},{anchor:within},
  {offset_y:40},{offset_y:-1},{stride_y:23},{stride_y:101},{fields:[]},{fields:[{...field,optional:true}]},
  {fields:[field,{...other,key:'label'}]},{fields:[field,{...field,key:'other'}]},{fields:[{...field,x:-2}]},
  {fields:[{...field,y:11}]},{fields:[{...field,x:145}]},{fields:[{...field,key:"__proto__"}]},
  {fields:[{...field,key:"constructor"}]},{fields:[{...field,language:"xx"}]},{fields:[{...field,format:"guess"}]},
  {fields:[{...field,text:"approve"}]},{direction:"up"},{click:true},{foreground:true},{point:{x:1,y:2}}])(
  "invalid geometry, excessive budget, or extra operation %j",patch=>expect(()=>listRequest({...spec,list:{...list,...patch}})).toThrow());
test.each([{regions:[within]},{preview:{}},{language:"unknown"},{timeout_ms:999},{timeout_ms:45001},{observation:""},{preflight:{}},{action:"start"}])(
  "reject mixed modes: %j",patch=>expect(()=>listRequest({...spec,...patch})).toThrow());
test("safe bounds are copied and a read-only list needs no wheel",()=>{
  const input=structuredClone(spec);const p=listRequest(input);input.list.within.width=1;expect(p.list.within).toEqual(within);
  expect(listRequest({...spec,list:{...list,detents:undefined,max_scrolls:0}}).list.max_scrolls).toBe(0);
});

function image(offset=0,kind="normal"){
  const width=224,height=280,data=Buffer.alloc(width*height*4,255);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=(y*width+x)*4;
    if(y>=6 && y<36 && x<52)data.fill(kind==="anchor"?255:0,i,i+3);
    if(y<60 || y>=260 || x<8 || x>=216)continue;
    const row=y-60+offset,col=Math.floor(x/11);
    const v=kind==="pattern"?(row%21<10?30:220):Math.abs((Math.imul(Math.floor(row/9)+17,137+col*53)^(col*193+Math.floor(row/17)*71))%233);
    data[i]=data[i+1]=data[i+2]=v;
  }
  return {width,height,data};
}
const render=(offset=0,kind="normal")=>{const {data,width,height}=image(offset,kind);return sharp(data,{raw:{width,height,channels:4}}).png().toBuffer();};
const [first,second,third,changedAnchor]=await Promise.all([render(),render(80),render(160),render(80,"anchor")]);
const ink:ReadInk=async()=>{throw Error('unexpected OCR input');};
const source=()=>{
  const state={live:true,shots:0,sent:0,scrolled:false,offset:0,old:false,repeated:false,ignore:false,anchor:false};
  const port:ListPort={live:()=>state.live,sample:vi.fn<ListPort['sample']>(async()=>({
    id:state.repeated?'duplicate':String(++state.shots),png:!state.scrolled || state.ignore?first:state.anchor?changedAnchor:state.sent>1?third:second,
    started:performance.now()-(state.old?400:0)})),
    wheel:vi.fn<ListPort['wheel']>(async()=>{state.scrolled=true;state.sent++;return 'delivered';})};
  return {state,port};
};
function fakeText(rows?:string[][]){
  let i=0;
  return vi.spyOn(ScanReader.prototype,'areas').mockImplementation(async(_f,boxes)=>{
    const n=i++;
    return boxes.map((_,index)=>[rows?.[n]?.[index]??`item-${n<2?index:index+5}`]);
  });
}
const run=(port:ListPort,p:ListRequest=spec,signal=new AbortController().signal)=>readVisualList(listRequest(p),first,port,ink,signal);
afterEach(()=>vi.restoreAllMocks());

test.each([4,27,38,40,61,80,96,114,129])("register non-row-aligned downward movement %i",d=>{
  expect(listShift(image(),image(d),within)).toBe(d);
});
test.each([0,2,3,-40,-80,162])("no reverse, tiny or discontinuous shift %i",d=>{
  expect(listShift(image(),image(d),within)).toBeUndefined();
});
test("reject periodic, ambiguous, resized, flashing and neighbouring content",()=>{
  expect(listShift(image(0,"pattern"),image(6,"pattern"),within)).toBeUndefined();
  expect(listShift(image(),{...image(80),width:226},within)).toBeUndefined();
  const flash=image();for(let i=150*224*4;i<152*224*4;i+=4)flash.data.fill(0,i,i+3);
  expect(listShift(image(),flash,within)).toBeUndefined();expect(listShift(image(),image(0,"anchor"),within)).toBeUndefined();
});
test("one verified scroll; only newly revealed cells enter OCR and only text leaves the reader",async()=>{
  const calls=fakeText(),f=source(),r=await run(f.port);
  expect(r).toMatchObject({rows:7,duplicates:0,unconfirmed:0,skipped_overlap:3,outcome:"observed",effect:"scrolled",frames:4,wheels:[{outcome:"delivered",shift_px:80}]});
  expect(calls.mock.calls.map(v=>v[1].length)).toEqual([5,5,2,2]);expect(calls.mock.calls[2][1].map(b=>b.y)).toEqual([183,223]);
  expect(f.port.wheel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({id:'1'}),{x:112,y:160},2);
  expect(JSON.stringify(r)).not.toMatch(/data:image|base64|original|Buffer|capture_id/);
});
test("full-row equality merges copies but preserves all source positions, not just a shared title",async()=>{
  const sheet=['Atlas','20K','Atlas','25K','Atlas','20K'];fakeText([sheet,sheet]);const f=source();
  const result=await run(f.port,{...one,list:{...one.list,fields:[field,other],limit:3}});
  expect(result.duplicates).toBe(1);expect(result.items.map(v=>v.positions)).toEqual([[1,3],[2]]);expect(f.port.wheel).not.toHaveBeenCalled();
});
test.each([['20-30K','20-40K'],['20 · 30K','20 · 30K'],['20K','20K'],['2O-30K','2O-30K']])(
  "never guess contradictory or invalid ranges: %s vs %s",async(a,b)=>{
    fakeText([['Research',a],['Research',b]]);const f=source();
    const result=await run(f.port,{...one,list:{...one.list,fields:[field,{...other,format:'range'}]}});
    expect(result.items[0].fields.amount).toBeNull();expect(result.unconfirmed).toBe(1);expect(result.outcome).toBe('partial');
  });
test('normalize spacing only within a complete numeric range',async()=>{
  fakeText([['31-41 K'],['31-41K']]);const f=source();
  const result=await run(f.port,{...one,list:{...one.list,fields:[{...other,format:'range'}]}});
  expect(result.items[0].fields.amount).toBe('31-41K');
});
test.each(['验证码','安全验证','请求频繁','Please verify you are human','CAPTCHA'])("challenge text %s stops before a wheel and withholds text",async text=>{
  fakeText([[text],[text]]);const f=source();const r=await run(f.port);
  expect(r).toMatchObject({reason:'challenge',items:[],wheels:[]});expect(f.port.wheel).not.toHaveBeenCalled();
});
test("transient image replacement during OCR, missing texture and out-of-frame regions do not arm",async()=>{
  fakeText();const f=source();f.state.scrolled=true;expect((await run(f.port)).reason).toBe('changed-during-read');
  for(const a of [{...anchor,y:265},{...anchor,x:110}])expect((await run(f.port,{...spec,list:{...list,anchor:a}})).reason).toBe('invalid-anchor-or-list');
  expect(f.port.wheel).not.toHaveBeenCalled();
});
test.each(['old','repeated','ignore','anchor','revoked','cancel','throw','refused','unknown','pre-cancel','during-ocr','during-scroll'])(
  "fail closed without replay: %s",async kind=>{
    const f=source(),ctl=new AbortController(),ocr=fakeText();
    if(kind==='old')f.state.old=true;if(kind==='repeated')f.state.repeated=true;if(kind==='ignore')f.state.ignore=true;
    if(kind==='anchor')f.state.anchor=true;if(kind==='revoked')f.state.live=false;
    if(kind==='pre-cancel')ctl.abort();
    if(kind==='during-ocr')ocr.mockImplementationOnce(async()=>{ctl.abort();return [['private']];});
    if(kind==='throw'||kind==='refused'||kind==='unknown'||kind==='during-scroll'||kind==='cancel')vi.mocked(f.port.wheel).mockImplementationOnce(async()=>{
      if(kind==='throw')throw Error('not a public receipt');if(kind==='cancel')ctl.abort();if(kind==='during-scroll')f.state.live=false;
      return kind==='refused'?'refused':'unknown';
    });
    const r=await run(f.port,spec,ctl.signal);
    expect(r.outcome).not.toBe('observed');expect(vi.mocked(f.port.wheel).mock.calls.length).toBeLessThanOrEqual(1);
    if(['old','revoked','during-ocr','pre-cancel'].includes(kind))expect(f.port.wheel).not.toHaveBeenCalled();
    if(['repeated','revoked','cancel','pre-cancel','during-ocr','during-scroll','anchor'].includes(kind))expect(r.items).toEqual([]);
    if(['throw','unknown','ignore','anchor','repeated'].includes(kind))expect(r.effect).toBe('unknown');
    expect(JSON.stringify(r)).not.toMatch(/not a public receipt|private/);
  });
test('wheel budget exhausted reports a prefix, never an inferred end-of-list',async()=>{
  fakeText();const f=source();const result=await run(f.port,{...spec,list:{...list,limit:20}});
  expect(result).toMatchObject({rows:7,outcome:'partial',reason:'wheel-budget'});expect(f.port.wheel).toHaveBeenCalledOnce();
});
test('opacity errors are not registrations',()=>{
  const transparent=image(80);transparent.data[(100*224+100)*4+3]=0;
  expect(()=>listShift(image(),transparent,within)).toThrow(/Transparent/);
});
test('real image decode cannot replace a title or anchor with a different frame shape',async()=>{
  const a=await decodeFrame(first),b=await decodeFrame(second);expect(listShift(a,b,within)).toBe(80);
  expect(listShift(a,b,{...within,y:100})).toBeUndefined();
});

// Synthetic existing-window policy tests. This never selects a mode on a real driver.
async function fixture(claimed=true){
  const human=new HumanStop(),activity=new DesktopActivity(new VisualSettings(),()=>"test",human);
  activity.attach({send:async()=>true});await activity.begin('list');
  const state={captures:0,pulse:12,identity:"life",mode:"yolo" as "safe"|"yolo",ready:true,refuse:false};
  const wheels:Record<string,unknown>[]=[],target={pid:12,window_id:15};
  const driver:Driver={platform:"windows",windowClaims:true,coordinateScroll:true,desktopActivity:activity,
    get inputStopped(){return human.stopped;},takeover:new DesktopTakeover(human,async()=>state.pulse),
    identity:async(_target,create)=>{if(!create)driver.takeover?.arm(state.pulse);return state.identity;},
    flowWindowReady:async()=>state.ready,close:async()=>{},call:async(name,args)=>{
      if(name==='list_windows')return {content:[],structuredContent:{windows:[target]}};
      if(name==='claim_window'||name==='release_window')return {content:[],structuredContent:{status:name==='claim_window'?'claimed':'released'}};
      if(name==='get_window_state'){
        if(args.include_accessibility_tree!==false)throw Error('not image only');
        return {content:[{type:'image',mimeType:'image/png',data:(wheels.length?second:first).toString('base64')}],structuredContent:{...target,
          capture_id:'cap-'+(++state.captures),screenshot_width:224,screenshot_height:280,window_title:'Fixture',elements:[],
          window_bounds:{x:50,y:50,width:224,height:280},virtual_desktop:{desktop_id:'11111111-2222-3333-4444-555555555555',
            on_current_desktop:true,sampled_at_unix_ms:123,desktop_id_error:null,on_current_desktop_error:null}}};
      }
      if(name!=='scroll_at')throw Error('unexpected input');wheels.push(args);
      if(state.refuse)return {content:[],isError:true,structuredContent:{code:'background_unavailable',effect:'refused'}};
      return {content:[],structuredContent:{attempted:true,delivered:true,attempted_axes:['y'],delivered_axes:['y'],pointer_attempted:false,
        pointer_delivered:false,pointer_changed:false,pointer_at_target:null,foreground_changed:false,foreground_at_target:null,
        delta_x:0,delta_y:args.delta_y,unit:'wheel_detents',delivery_mode:'background',route:'posted',effect:'unverifiable'}};
    }};
  const mode=()=>state.mode,s=new ComputerSession(driver,mode),r=new ComputerResources(async()=>s,()=>s.close(),undefined,undefined,mode,true);
  const lease=r.enableLists();human.onStop(()=>{void r.revokeInput();});
  const ref=((await s.windows()).details.state!.windows as {window_ref:string}[])[0].window_ref,win=at('computer:window/'+ref),cwd='/test';
  if(claimed)await r.claim(win,cwd,true);
  const fresh=async()=>({...spec,observation:'computer:observation/'+(await r.read(win,cwd,['image']))!.details.observation_id});
  const request=await fresh();const enable=()=>lease.arm(`arm ${win.source} 8 60 208 200 2`,cwd,a=>r.listGrantTarget(a));
  return {human,lease,enable,r,win,state,wheels,cwd,fresh,request};
}

test.each(['no-claim','no-arm','spent','scope','mode','popup','identity','stop','clock','release','expired','settled','shape'])(
  'existing window never receives an unapproved wheel: %s',async kind=>{
    const f=await fixture(kind!=='no-claim');fakeText();
    if(kind!=='no-arm')expect(f.enable()).toBe(kind!=='no-claim');
    if(kind==='mode')f.state.mode='safe';if(kind==='clock'){f.state.pulse++;}
    if(kind==='stop')f.human.stop();if(kind==='popup')f.state.ready=false;
    if(kind==='identity')f.state.identity='new';if(kind==='expired')f.lease.clear();
    if(kind==='spent')f.lease.spend((f.win as {ref:string}).ref,f.cwd,within,2);
    if(kind==='settled')await f.r.finishTurn(false);
    if(kind==='release')await f.r.claim(f.win,f.cwd,false);
    const req=kind==='shape'?{...f.request,list:{...list,within:{...within,x:9}}}:f.request;
    const output=await f.r.scanList(req,kind==='scope'?'/other':f.cwd).catch(()=>undefined);
    expect(output?.rows??0).toBe(0);expect(f.wheels).toHaveLength(0);
    if(kind==='clock'){expect(f.human.stopped).toBe(true);expect(output?.reason).toContain('human_stop:');}
    await f.r.closeAll();
  });
test.each([false,true])('only a matched lease can post one exact background wheel even on refusal %s',async refuse=>{
  const f=await fixture();fakeText();f.state.refuse=refuse;expect(f.enable()).toBe(true);
  const r=await f.r.scanList(f.request,f.cwd);
  expect(r.reason).toBe(refuse?'wheel-refused':'limit');expect(f.wheels).toHaveLength(1);
  expect(f.wheels[0]).toMatchObject({delivery_mode:'background',capture_id:'cap-2',delta_x:0,delta_y:2,x:112,y:160});
  await expect(f.r.scanList(f.request,f.cwd)).rejects.toThrow();await expect(f.r.scanList(await f.fresh(),f.cwd)).rejects.toThrow();
  expect(f.wheels).toHaveLength(1);await f.r.closeAll();
});
test('a claimed window can read one screen without scroll permission',async()=>{
  const f=await fixture();fakeText();const r=await f.r.scanList({...f.request,list:{...one.list,limit:5}},f.cwd);
  expect(r.rows).toBe(5);expect(f.wheels).toHaveLength(0);await f.r.closeAll();
});

test.each(['off','arm computer:local/w1xx 8 60 208 200 0','arm computer:local/w1xx 8 60 208 200 25',
  'arm computer:local/w1xx 8 60 0 200 6','arm computer:local/w1xx 2000 60 208 200 6',arm+' click',arm+'\nrm','arm all'])('no implicit user scope: %s',cmd=>{
  expect(new ListLease().arm(cmd,'/a',()=>"ref")).toBe(false);
});
test.each(['wrong ref','wrong cwd','rectangle','budget','expiry','clear','second use'])("one-shot list grant: %s",kind=>{
  let now=0;const l=new ListLease(()=>now);expect(l.arm(arm,'/a',()=>"ref")).toBe(true);
  if(kind==='expiry')now=120000;if(kind==='clear')l.clear();
  if(kind==='second use'){const valid=l.spend('ref','/a',within,6);expect(valid()).toBe(true);l.clear();expect(valid()).toBe(false);}
  expect(()=>l.spend(kind==='wrong ref'?'other':'ref',kind==='wrong cwd'?'/b':'/a',kind==='rectangle'?{...within,x:18}:within,kind==='budget'?7:6)).toThrow();
  expect(l.armed).toBe(false);expect(()=>l.spend('ref','/a',within,1)).toThrow();
});
test.each(['safe','busy','pending','cancel','stop','missing','idle','hidden','end','branch'])("user command does not change modes or claim windows: %s",async kind=>{
  const hooks=new Map<string,()=>void>();let handle!:(s:string,c:object)=>Promise<void>;
  const pi={on:(s:string,f:()=>void)=>hooks.set(s,f),registerCommand:(_n:string,x:{handler:typeof handle})=>{handle=x.handler;}};
  const l=new ListLease(),h=new HumanStop(),resolve=vi.fn(()=>kind==='missing'?undefined:'ref');
  registerListLease(pi as unknown as ExtensionAPI,l,()=>kind==='safe'?'safe':'yolo',h,resolve);
  const ctx={mode:'tui',hasUI:kind!=='hidden',ui:{notify:vi.fn()},isIdle:()=>kind!=='busy',hasPendingMessages:()=>kind==='pending',signal:kind==='cancel'?AbortSignal.abort():undefined};
  if(kind==='stop')h.stop();await handle(arm,ctx);
  if(kind==='end')hooks.get('session_shutdown')!();if(kind==='branch')hooks.get('session_tree')!();
  expect(l.armed).toBe(kind==='idle');if(kind==='idle'){h.stop();expect(l.armed).toBe(false);}
  if(['safe','hidden','busy','pending','cancel','stop'].includes(kind))expect(resolve).not.toHaveBeenCalled();
});
