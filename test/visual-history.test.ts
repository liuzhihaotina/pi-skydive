import {beforeAll,expect,test,vi} from "vitest";
import type {ContextWithSystemEvent,ExtensionAPI} from "@earendil-works/pi-coding-agent";
import type {ImageContent,ToolResultMessage} from "@earendil-works/pi-ai";
import sharp from "sharp";
import {historicalCrop,registerVisualHistory,VisualHistory} from "../src/visual-history.ts";
import {ComputerStats} from "../src/computer-stats.ts";
import type {ComputerResources} from "../src/computer-resources.ts";
import {HumanStop} from "../src/human-stop.ts";

type Messages=ContextWithSystemEvent['messages'];
const width=152,height=118;
const png=async(edits:number[]=[],w=width,h=height,transparent=false,level=3):Promise<ImageContent>=>{
  const pixels=Buffer.alloc(w*h*4,255);
  for(let p=0;p<w*h;p++){
    pixels[p*4]=(p*31)%251;pixels[p*4+1]=(p*p)%253;pixels[p*4+2]=(p%17)*7;
  }
  for(const i of edits)pixels[4*i]^=1;
  if(transparent)pixels[3]=220;
  const data=await sharp(pixels,{raw:{width:w,height:h,channels:4}}).png({compressionLevel:level}).toBuffer();
  return {type:'image',mimeType:'image/png',data:data.toString('base64')};
};
let a:ImageContent,b:ImageContent,c:ImageContent;
beforeAll(async()=>{[a,b,c]=await Promise.all([png(),png([0]),png([width*height-1])]);});
const part=(id:string,name:string)=>({role:'assistant',content:[{type:'toolCall',id,name,arguments:{}}]} as Messages[number]);
const result=(id:string,name:string,img:ImageContent,stamp=6):ToolResultMessage=>({role:'toolResult',toolCallId:id,toolName:name,
  timestamp:stamp,isError:false,content:[{type:'text',text:'Original output'},img,{type:'text',text:'Latest label'}],details:{test:true}});
const root='p1|item';
function record(h:VisualHistory,id:string,img=a,scope='window:one',nested=true,stamp=6){
  const name=nested?'codemode':'computer_read',child=nested?id+'/1':id;
  h.turn();h.start(id,name);if(nested)h.start(child,'computer_read',id);
  h.capture(child,scope,img);
  const m=result(id,name,img,stamp);h.finish([m]);
  return [part(id,name),m] as const;
}
function reads(h:VisualHistory,images:ImageContent[],nested=true):Messages{
  return images.flatMap((v,i)=>[...record(h,'id'+i,v,'window:one',nested,i+1)]);
}
const tool=(messages:Messages,n:number)=>messages[n*2+1] as ToolResultMessage;
const pics=(m:ToolResultMessage)=>m.content.filter(v=>v.type==='image');
const texts=(m:ToolResultMessage)=>m.content.filter(v=>v.type==='text').map(v=>v.text);
for(const nested of [false,true])test(`only replace old exact reads; preserve the latest, text, IDs, details, and raw history (${nested})`,async()=>{
  const h=new VisualHistory('exact'),m=reads(h,[a,a,b,a,b],nested),original=structuredClone(m);
  const projection=(await h.project(m))!;
  expect(m).toEqual(original);expect(projection).not.toBe(m);
  expect(projection).toHaveLength(m.length);
  for(let i=0;i<5;i++){
    expect(projection[2*i]).toBe(m[2*i]);
    const old=tool(m,i),next=tool(projection,i);
    expect({...old,content:[]}).toEqual({...next,content:[]});
    expect(texts(next).filter(x=>!x.includes('Skydive history'))).toEqual(texts(old));
    expect(pics(next)).toHaveLength(i<3?0:1);
    if(i>=3)expect(pics(next)[0]).toBe(pics(old)[0]);
  }
  expect(texts(tool(projection,0)).join('')).toContain('full H1');expect(texts(tool(projection,3)).join('')).toContain('H1: full');
  expect(texts(tool(projection,2)).join('')).toContain('full H3');expect(texts(tool(projection,4)).join('')).toContain('H3: full');
  expect(h.report()).toMatchObject({passes:1,duplicates:3,crops:0,removed:a.data.length*2+b.data.length,added:0,tracked:5});
  expect(await h.project(projection)).toBeUndefined();expect(await h.project(m)).toEqual(projection);
});
test('repeating a read does not keep rewriting the earlier group label',async()=>{
  const h=new VisualHistory('exact'),m=reads(h,[a,a]);const prev=(await h.project(m))!;
  m.push(...record(h,'third'));const after=(await h.project(m))!;
  expect(tool(prev,0)).toEqual(tool(after,0));expect(pics(tool(after,2))[0]).toBe(a);
});
test('system patches, user uploads, tool pairs, unrelated screenshots and other windows remain intact',async()=>{
  const h=new VisualHistory('exact');const first=record(h,'first');
  const foreign=[{role:'system',content:'tools',toolsAdded:[]},{role:'user',content:[a]},
    part('file','read'),result('file','read',a),part('copy','codemode'),result('copy','codemode',a),
    part('fake','computer_read'),result('fake','computer_read',a),{role:'system',content:'more tools',toolsRemoved:[]},
    ...record(h,'another',a,'window:two'),...record(h,'page',a,'page:one')] as Messages;
  const m:Messages=[...first,...foreign,...record(h,'last')];const next=(await h.project(m))!;
  expect(next[0]).toBe(m[0]);for(let i=2;i<m.length-2;i++)expect(next[i]).toBe(m[i]);
  expect(h.report().duplicates).toBe(1);
});
test('never look into user uploads or unrelated tool bodies even on a modified request',async()=>{
  const h=new VisualHistory('exact'),m=reads(h,[a,a]);
  m.unshift({role:'user',timestamp:1,get content():never{throw Error('personal');}},{role:'toolResult',toolCallId:'other',get content(){throw Error('other');}} as unknown as ToolResultMessage);
  expect((await h.project(m))?.length).toBe(m.length);
});
test.each(['empty','disabled','cancel','different','no later copy','reordered','duplicate earlier ID','duplicate later ID','wrong stamp',
  'new name','rewritten pixels','new format','error','second image','extra metadata','missing parent','mixed parent','other parent','no tool','different scope','previously disabled'])(
  'fail open to unmodified messages: %s',async reason=>{
    const h=new VisualHistory(reason==='disabled' || reason==='previously disabled'?'off':'exact');
    const m:Messages=[...record(h,root),...record(h,'two',reason==='different'?b:a,reason==='different scope'?'page:one':'window:one')];
    const old=tool(m,0),last=tool(m,1),abort=new AbortController();
    if(reason==='empty')h.clear();if(reason==='previously disabled')h.clear('exact');
    if(reason==='cancel')abort.abort();if(reason==='no later copy')m.splice(2);
    if(reason==='reordered')m.push(...m.splice(0,2));
    if(reason==='duplicate earlier ID')m.unshift(old);if(reason==='duplicate later ID')m.push(last);
    if(reason==='wrong stamp')old.timestamp++;if(reason==='new name')last.toolName='read';
    if(reason==='rewritten pixels')last.content[1]={...a,data:a.data.slice(0,-3)+'ZZZ'};
    if(reason==='new format')old.content[1]={...a,mimeType:'image/jpeg'};
    if(reason==='error')last.isError=true;if(reason==='second image')last.content.push(a);
    if(reason==='extra metadata')old.content[1]=Object.assign({...a},{tag:'extra'});
    if(reason==='missing parent')m.splice(0,1);
    if(reason==='mixed parent')m[0]={role:'assistant',content:[{type:'toolCall',id:root,name:'codemode'},{type:'toolCall',id:'extra',name:'read'}]} as unknown as Messages[number];
    if(reason==='other parent')m[0]=part(root,'read');if(reason==='no tool')m[0]=part('different','codemode');
    const before=structuredClone(m);expect(await h.project(m,abort.signal)).toBeUndefined();expect(m).toEqual(before);expect(h.report().passes).toBe(0);
  });
test.each(['no turn','no read','wrong source','wrong ordinal','other script','nested twice','foreign child','multiple reads','other root','repeated capture',
  'mixed commands','invalid child','other output','changed extension result','normalized','with error','no picture','too many pictures','jpeg','short','oversize','invalid image','missing scope','no timestamp','aborted','nested parent','blank id','long id'])(
  'no provenance is issued for %s',reason=>{
    const h=new VisualHistory('exact'),child=root+'/1';
    if(reason!=='no turn')h.turn();
    let startId=root;if(reason==='blank id')startId='';if(reason==='long id')startId='x'.repeat(513);
    h.start(startId,reason==='other script'?'read':'codemode',reason==='nested parent'?'outer':undefined);
    if(reason!=='no read')h.start(reason==='wrong ordinal'?root+'/2':child,reason==='foreign child'?'read':'computer_read',reason==='wrong source'?'other':root);
    if(reason==='nested twice')h.start('grandchild','computer_read',child);
    if(reason==='multiple reads')h.start(root+'/2','computer_read',root);
    if(reason==='other root')h.start('other','computer_read');
    const img=reason==='jpeg'?{...a,mimeType:'image/jpeg'}:reason==='short'?{...a,data:'iVBORw0KGgo'}:reason==='oversize'?{...a,data:'iVBORw0KGgo'+'a'.repeat(8388608)}:reason==='invalid image'?{...a,data:'notpng'.repeat(200)}:a;
    h.capture(reason==='invalid child'?'other':child,reason==='missing scope'?'':'one',img);
    if(reason==='repeated capture')h.capture(child,'one',a);
    if(reason==='mixed commands')h.start(root+'/2','computer_click',root);
    if(reason==='aborted')h.cancel();
    const m=result(reason==='other output'?'other':root,'codemode',reason==='changed extension result'?b:img);
    if(reason==='with error')m.isError=true;if(reason==='normalized')m.content[1]={...a,mimeType:'image/jpeg'};
    if(reason==='no picture')m.content=[];if(reason==='too many pictures')m.content.push(a);if(reason==='no timestamp')m.timestamp=NaN;
    h.finish([m]);expect(h.report().tracked).toBe(0);
  });
test('bounded proofs never become a second screenshot store; eviction leaves older images in place',async()=>{
  const h=new VisualHistory('exact'),m=reads(h,Array(100).fill(a));
  expect(h.report().tracked).toBe(96);expect(JSON.stringify(h)).not.toContain(a.data.slice(0,80));
  const copy=(await h.project(m))!;for(let i=0;i<4;i++)expect(tool(copy,i)).toBe(tool(m,i));
  expect(h.report().duplicates).toBe(95);expect(pics(tool(copy,99))[0]).toBe(a);
});
for(const changes of [[0],[1],[width-1],[width*height-1],[width*(height-1)],[width*60+75],[width*60+74,width*72+83],[12,4*width+14]]){
  test(`pixel-perfect historic reconstruction from a one-channel delta ${changes}`,async()=>{
    const old=await png(changes),crop=(await historicalCrop(old,a))!;
    expect(crop).toBeTruthy();expect(crop.w*crop.h).toBeLessThanOrEqual(width*height/4);
    const raw=(i:ImageContent)=>sharp(Buffer.from(i.data,'base64')).ensureAlpha().raw().toBuffer();
    const [expected,actual,patch]=await Promise.all([raw(old),raw(a),raw(crop.image)]);
    for(let j=0;j<crop.h;j++)patch.copy(actual,4*((crop.top+j)*width+crop.left),4*j*crop.w,4*(j+1)*crop.w);
    expect(actual.equals(expected)).toBe(true);expect(crop.image.data.length).toBeLessThan(old.data.length/2);
  });
}
test.each(['same','different compression','moved corners','too much area','width','height','transparent base','transparent old','damaged','non png','oversize','bounds','tiny','animated'])(
  'sparse patch declines %s',async reason=>{
    let old=a,base=b;
    if(reason==='same')base=a;if(reason==='different compression')base=await png([],width,height,false,9);
    if(reason==='moved corners')base=await png([0,width*height-1]);if(reason==='too much area')base=await png([0,width*height/2-1]);
    if(reason==='width')base=await png([],width+1);if(reason==='height')base=await png([],width,height-1);
    if(reason==='transparent base')base=await png([2],width,height,true);if(reason==='transparent old')old=await png([],width,height,true);
    if(reason==='damaged')base={...a,data:a.data.slice(0,500)};if(reason==='non png')base={...b,mimeType:'image/jpeg'};
    if(reason==='oversize')base={...b,data:b.data+'a'.repeat(3*1024*1024)};
    if(reason==='bounds'){old=await png([],2050,32);base=await png([0],2050,32);}
    if(reason==='tiny'){old=await png([],8,8);base=await png([0],8,8);}
    if(reason==='animated'){const bytes=Buffer.from(b.data,'base64');bytes.write('acTL',12);base={...b,data:bytes.toString('base64')};}
    expect(await historicalCrop(old,base)).toBeUndefined();
  });
test('references are not patches, the newest is full, and only two older singleton patches are attempted',async()=>{
  const h=new VisualHistory('compact'),end=width*height;
  const others=await Promise.all([png([end-2]),png([end-3]),png([end-4])]);
  const m=reads(h,[a,a,b,...others,c]),before=structuredClone(m);const out=(await h.project(m))!;
  expect(m).toEqual(before);expect(h.report()).toMatchObject({duplicates:1,crops:2});
  expect(pics(tool(out,0))).toHaveLength(0);expect(pics(tool(out,1))[0]).toBe(a);expect(pics(tool(out,6))[0]).toBe(c);
  expect(pics(tool(out,2))[0]).toBe(b);
  for(const i of [4,5])expect(texts(tool(out,i)).join('')).toContain('OLD patch');
});
test('opposite-corner changes really need the old full images, not two incomplete crops',async()=>{
  const h=new VisualHistory('compact');
  const m=reads(h,[a,a,b,await png([3]),await png([4]),c]);const out=(await h.project(m))!;
  expect(h.report()).toMatchObject({duplicates:1,crops:0});
  for(const i of [2,3,4,5])expect(pics(tool(out,i))[0]).toBe(pics(tool(m,i))[0]);
});
test.each(['abort','disable','reset'])('discard a crop when the request changes during decode: %s',async kind=>{
  const h=new VisualHistory('compact'),signal=new AbortController(),m=reads(h,[a,b]);
  const pending=h.project(m,signal.signal);
  if(kind==='abort')signal.abort();else h.clear(kind==='disable'?'off':'compact');
  expect(await pending).toBeUndefined();expect(h.report().passes).toBe(0);
});
function setup(){
  type Hook=(e:object,c:unknown)=>unknown;
  const hooks=new Map<string,Hook>(),entries:object[]=[];let command!:(s:string,c:unknown)=>Promise<void>;
  const pi={on:(k:string,f:Hook)=>hooks.set(k,f),appendEntry:(customType:string,data:unknown)=>entries.push({type:'custom',customType,data}),
    registerCommand:(key:string,cmd:{handler:typeof command})=>{expect(key).toBe('computer-history');command=cmd.handler;}};
  const r={} as ComputerResources,human=new HumanStop(),stats=new ComputerStats();
  const state={idle:true,pending:false},ctx={isIdle:()=>state.idle,hasPendingMessages:()=>state.pending,model:{input:['text','image']},ui:{notify:vi.fn()},sessionManager:{getBranch:()=>entries}};
  registerVisualHistory(pi as unknown as ExtensionAPI,r,human,stats,'exact');
  const fire=(k:string,e:object={})=>hooks.get(k)!(e,ctx);fire('session_start');fire('agent_start');
  return {h:r.history!,human,state,ctx,entries,stats,cmd:(arg:string)=>command(arg,ctx),fire};
}
test.each(['session_start','session_tree','session_shutdown','session_compact','model_select','stop','abort'])('drop provenance on %s',async event=>{
  const f=setup();const messages=reads(f.h,[a,a]);
  if(event==='stop')f.human.stop();else if(event==='abort')f.fire('agent_settled',{aborted:true});else f.fire(event);
  expect(f.h.report().tracked).toBe(0);expect(await f.fire('context_with_system',{messages})).toBeUndefined();
});
test('branch switch, idle toggles and stats only; never rewrite the raw payload or create a new model run',async()=>{
  const f=setup();f.state.idle=false;await f.cmd('off');f.state.idle=true;f.state.pending=true;await f.cmd('compact');
  f.state.pending=false;await f.cmd('bad');await f.cmd('status');expect(f.entries).toEqual([]);
  await f.cmd('compact');expect(f.h.setting).toBe('compact');f.fire('session_tree');expect(f.h.setting).toBe('compact');
  f.stats.start();f.stats.begin('t','computer_read');f.stats.end('t',false);
  const messages=reads(f.h,[a,a]);expect(await f.fire('context_with_system',{messages})).toBeDefined();f.stats.settle(false);
  expect(f.stats.report()).toContain('1 repeats omitted');expect(f.stats.report()).not.toContain(a.data.slice(0,80));
  f.fire('agent_settled',{aborted:false});expect(await f.fire('context_with_system',{messages})).toBeUndefined();
  f.fire('agent_start');expect(await f.fire('context_with_system',{messages})).toBeDefined();
  f.ctx.model.input=['text'];expect(await f.fire('context_with_system',{messages})).toBeUndefined();
  await f.cmd('off');expect(f.h.active).toBe(false);expect(f.entries).toHaveLength(2);
  f.human.stop();await f.cmd('exact');expect(f.h.active).toBe(false);
});
