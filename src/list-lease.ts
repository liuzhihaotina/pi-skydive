import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import type {PixelBox} from "./pixel-diff.ts";
import type {HumanStop} from "./human-stop.ts";
import type {ComputerMode} from "./session.ts";

interface Grant {ref:string;cwd:string;box:PixelBox;notches:number;expires:number;epoch:number}
/** Extra, single-run veto for an existing window. Never grants access to it.
 * There is deliberately no model-facing grant operation. */
export class ListLease {
  private epoch=0;
  private grant?:Grant;
  constructor(private readonly now=()=>performance.now()){}
  clear(){this.epoch++;this.grant=undefined;}
  get armed(){return !!this.grant && this.now()<this.grant.expires;}
  arm(command:string,cwd:string,resolve:(address:string)=>string|undefined){
    this.clear();
    const m=/^arm (computer:[a-zA-Z0-9_/-]{1,160}) (\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,2})$/.exec(command);
    if(!m)return false;
    const [x,y,width,height,notches]=m.slice(2).map(Number);
    if(notches<1 || notches>24 || width<100 || width>1024 || height<96 || height>1024 || x+width>2048 || y+height>2048)return false;
    const ref=resolve(m[1]);if(!ref)return false;
    this.grant={ref,cwd,box:{x,y,width,height},notches,epoch:this.epoch,expires:this.now()+120000};return true;
  }
  spend(ref:string,cwd:string,box:PixelBox,notches:number){
    const grant=this.grant;this.grant=undefined;
    if(!grant || this.now()>=grant.expires || grant.ref!==ref || grant.cwd!==cwd || notches<1 || notches>grant.notches ||
       box.x!==grant.box.x || box.y!==grant.box.y || box.width!==grant.box.width || box.height!==grant.box.height)
      throw Error("No exact list permission");
    return ()=>grant.epoch===this.epoch && this.now()<grant.expires;
  }
}
export function registerListLease(pi:ExtensionAPI,lease:ListLease,mode:()=>ComputerMode,human:HumanStop,resolve:(address:string)=>string|undefined){
  const clear=()=>lease.clear(),off=human.onStop(clear);
  pi.on("session_tree",clear);pi.on("session_start",clear);pi.on("session_shutdown",()=>{clear();off();});
  pi.registerCommand("computer-list",{
    description:"User-only one-shot downward wheel budget for an already claimed local native window: arm computer:window x y width height notches | status | off. Never changes mode.",
    handler:async(args,ctx)=>{
      const a=args.trim();
      if(a==="off"){clear();ctx.ui.notify("List scroll: off.","info");return;}
      if(!a || a==="status"){ctx.ui.notify(lease.armed?"List scroll: armed for one matching run.":"List scroll: not armed.","info");return;}
      clear();let ok=false;
      try{ok=!!ctx.hasUI && (ctx.mode==="tui" || ctx.mode==="rpc") && ctx.isIdle() && !ctx.hasPendingMessages() &&
        !ctx.signal?.aborted && !human.stopped && mode()==="yolo" && lease.arm(a,ctx.cwd,resolve);}catch{clear();}
      if(!ok){ctx.ui.notify("List scroll not armed. Check the current permissions, claim and exact image rectangle. No input sent.","warning");return;}
      ctx.ui.notify("One bounded downward list scroll task armed for the next run (120 s maximum). No clicks, typing or foreground fallback. /computer-list off to cancel.","info");
    },
  });
}
