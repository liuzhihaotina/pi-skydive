import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Page, JSHandle } from "playwright-core";
import type { QuickPageRequest, QuickPageResult } from "./quick-commands.ts";

interface Tab {page:Page; id:string; frameRevision:number; opener?:string; dialog?:unknown; load:string}
interface Frame {innerWidth:number;innerHeight:number;zoom:number;documentTime:number}
interface PageIO {
  active():Tab|undefined;
  tabs():Tab[];
  revision():string|undefined;
  select(tab:Tab):void;
  blocked(tab:Tab):Promise<boolean>;
  geometry(page:Page):Promise<Frame[]>;
}
const eligible=(t:Tab)=>!t.opener && !t.dialog && !t.page.isClosed() && t.load!=="loading" && /^https?:\/\//.test(t.page.url());
const failure=(sent:boolean):QuickPageResult=>({status:sent?"unknown":"refused"});
const check=(ok:unknown)=>{if(!ok)throw Error("Quick target no longer eligible");};

/** Bind the scrolling element, not just coordinates: a replacement at the same
 * position is a different target. No page-side input or text extraction. */
function scrollPane(page:Page,x:number,y:number) {
  return page.evaluateHandle(({x,y})=>{
    const hit=document.elementFromPoint(x,y);
    if(!hit || hit.closest('input,textarea,select,iframe,object,embed,canvas,[contenteditable],[role="slider"]'))return null;
    for(let el:Element|null=hit;el;el=el.parentElement){
      if(el===document.scrollingElement)return el;
      if(/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY) && el.scrollHeight>el.clientHeight)return el;
    }
    return document.scrollingElement;
  },{x,y});
}

/** The local identity peer checks the native caption; Pi receives no title or page
 * content. A grant is spent even on refusal and cannot be replayed. */
export class QuickPages {
  private pin?:{id:string;state:string;pane:JSHandle<Element|null>;until:number};
  private timer?:NodeJS.Timeout;
  constructor(private readonly io:PageIO){}
  private topology(){return JSON.stringify(this.io.tabs().map(t=>[t.id,t.frameRevision,t.opener]));}
  private async inspect(signal:AbortSignal) {
    const {io}=this,t=io.active(),revision=io.revision(),list=this.topology();
    if(!t || signal.aborted || !revision || !eligible(t) || t.page.frames().length!==1 || await io.blocked(t))throw Error("No visible disposable page");
    const [frame]=await io.geometry(t.page);
    const tabs=io.tabs();
    check(tabs.length<=12 && tabs.every(eligible));
    const captions=await Promise.all(tabs.map(tab=>tab.page.title()));
    const caption=captions[tabs.indexOf(t)];
    check(caption && captions.every(name=>name.trim() && name.length<=200 && !/[\p{Cc}\p{Cf}]/u.test(name)) &&
      captions.every((v,i)=>!captions.some((other,j)=>i!==j && (v===other || v.startsWith(other+" ")))));
    check(frame && !signal.aborted && t===io.active() && revision===io.revision() && list===this.topology());
    return {t,frame,caption,state:JSON.stringify([revision,list,frame,captions])};
  }
  async run(q:QuickPageRequest,signal:AbortSignal):Promise<QuickPageResult> {
    clearTimeout(this.timer);
    const old=this.pin;this.pin=undefined;
    let sent=false;
    try {
      if(q.action!=="bind" && (!old || q.proof!==old.id || performance.now()>=old.until))return failure(false);
      const {io}=this,{t,frame,state}=await this.inspect(signal),page=t.page;
      const list=this.topology(),revision=io.revision();
      const live=()=>!signal.aborted && list===this.topology() && io.active()===t && revision===io.revision() && eligible(t);
      const same=async()=>{check(live() && (await this.inspect(signal)).state===state && live());};
      const x=q.point?.x??Math.floor(frame.innerWidth/2),y=q.point?.y??Math.floor(frame.innerHeight/2);
      check(Number.isInteger(x) && Number.isInteger(y) && x>=0 && y>=0 && x<frame.innerWidth && y<frame.innerHeight);
      if(q.action!=="bind")check(old?.state===state);
      const finish=async(target:Tab,amount?:number,unit?:QuickPageResult["unit"]):Promise<QuickPageResult>=>{
        const current=await this.inspect(signal);
        check(target===current.t && list===this.topology() && (target!==t || live()));
        const pane=await scrollPane(target.page,x,y);
        if(signal.aborted || target!==io.active() || list!==this.topology() ||
            ((q.action==="down" || q.action==="up") && !await pane.evaluate((el,bound)=>!!el && el===bound,old!.pane))) {
          await pane.dispose().catch(()=>{});return failure(sent);
        }
        const pin=this.pin={id:randomUUID(),state:current.state,pane,until:performance.now()+120000};
        this.timer=setTimeout(()=>{
          if(this.pin!==pin)return;
          this.pin=undefined;void pin.pane.dispose().catch(()=>{});
        },120000);
        this.timer.unref();
        return {status:"verified",proof:pin.id,amount,unit,caption:current.caption,tabs:io.tabs().length};
      };
      if(q.action==="bind")return finish(t);
      if(q.action==="next" || q.action==="previous"){
        const tabs=io.tabs(),index=tabs.indexOf(t)+(q.action==="next"?1:-1),dest=tabs[index];
        if(!dest || !eligible(dest) || dest.page.frames().length!==1 || !await dest.page.evaluate(()=>
          !document.querySelector('dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"]')))return failure(false);
        await same();check(live() && eligible(dest));sent=true;
        await dest.page.bringToFront();check(live() && eligible(dest));io.select(dest);
        check(!await io.blocked(dest) && !signal.aborted);
        return await finish(dest,index+1,"tab");
      }
      if(q.action==="zoom-in" || q.action==="zoom-out" || q.action==="reset"){
        // Temporary Chromium viewport magnification, not a browser preference or a page style edit.
        const level=Math.round(frame.zoom*4);
        const next=q.action==="reset"?4:level+(q.action==="zoom-in"?1:-1);
        if(next<4 || next>8 || level===next || Math.abs(level/4-frame.zoom)>.005)return failure(false);
        const cdp=await page.context().newCDPSession(page);
        try{
          await same();check(live());sent=true;
          await cdp.send("Emulation.setPageScaleFactor",{pageScaleFactor:next/4});
        }finally{await cdp.detach().catch(()=>{});}
        for(let i=0;i<2;i++){
          await delay(40,undefined,{signal});
          const view=await this.inspect(signal);
          check(live() && Math.abs(view.frame.zoom-next/4)<.005 && view.frame.documentTime===frame.documentTime);
        }
        return await finish(t,next*25,"percent");
      }
      if((q.action!=="up" && q.action!=="down") || frame.zoom!==1)return failure(false);
      const sign=q.action==="down"?1:-1;
      // Retain the actual scrolling node only while verifying this one command. Do not
      // scroll an ancestor when a nested pane reaches its boundary. No page-side input.
      const pane=old!.pane;
      const sample=()=>pane.evaluate((el,{x,y})=>{
        const hit=document.elementFromPoint(x,y);
        if(!el || !el.isConnected || !hit || !el.contains(hit) || hit.closest('input,textarea,select,iframe,object,embed,canvas,[contenteditable],[role="slider"]'))return null;
        for(let a:Element|null=hit;a && a!==el;a=a.parentElement)
          if(/^(auto|scroll|overlay)$/.test(getComputedStyle(a).overflowY) && a.scrollHeight>a.clientHeight)return null;
        const rect=el.getBoundingClientRect();
        return {y:el.scrollTop,max:el.scrollHeight-el.clientHeight,width:el.clientWidth,height:el.clientHeight,
          left:el===document.scrollingElement?0:rect.left,top:el===document.scrollingElement?0:rect.top};
      },{x,y});
      const initial=await sample();
      if(!initial || initial.max<1 || (sign>0?initial.max-initial.y:initial.y)<1)return failure(false);
      await same();check(live());sent=true;
      await page.mouse.move(x,y);
      await same();check(JSON.stringify(await sample())===JSON.stringify(initial) && live());
      await page.mouse.wheel(0,sign*(q.short?100:200));
      let prior=0;
      for(let i=0;i<12;i++){
        await delay(32,undefined,{signal});
        const a=await sample();
        if(!a || a.height!==initial.height || a.width!==initial.width || a.top!==initial.top || a.left!==initial.left || !live() || await io.blocked(t))return failure(true);
        const distance=sign*(a.y-initial.y);
        if(distance<-.5)return failure(true);
        if(distance>=1 && prior===distance)return await finish(t,Math.round(distance),"css-px");
        prior=distance;
      }
      return failure(true);
    }catch{return failure(sent);}
    finally{await old?.pane.dispose().catch(()=>{});}
  }
}
