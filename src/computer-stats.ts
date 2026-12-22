import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Last settled computer run only. No prompts, arguments, tool results, screenshots, paths or payloads. */
export class ComputerStats {
  private run?: {
    start: number; turns: number; requests: number; calls: number; errors: number; routeCalls: number;
    active: Set<string>; busy: number; since: number; first?: number; last?: number;
    scans:number; reads:number; gaps:number; longestGap:number;
    requestAt?:number; outputs:number; outputWait:number; longestWait:number; textStarts:number;
    plans:{prepared:number;claimed:number;discarded:number;overlap:number};
    pace:Record<import("./computer-pace.ts").PaceSignal,number>;
    history:import("./visual-history.ts").HistoryCounts;
    wakes:{calls:number;observed:number;frames:number;slow:number;early:number};
    progress:Record<import("./visual-progress.ts").ProgressEvent,number>;
    pipeline:{probes:number;shared:number;discarded:number};
    lane:"normal"|"low";latency:Record<"normal"|"low",{count:number;ms:number}>;
  };
  private last?: string;
  quick(sample:import("./quick-commands.ts").QuickTiming) {
    this.last=`Local quick command ${sample.action}: ${sample.status} in ${sample.ms} ms; provider request events: ${sample.requests}. `+
      "Timed from the input hook through local verification and cleanup. No model turn requested by the shortcut.";
  }
  constructor(private readonly clock = () => performance.now()) {}
  start() {
    // Automatic continuations and retries can start another low-level run before agent_settled.
    this.run ??= { start: this.clock(), turns:0, requests:0, calls:0, errors:0, routeCalls:0, active:new Set(), busy:0, since:0, scans:0, reads:0, gaps:0, longestGap:0,
      outputs:0, outputWait:0, longestWait:0, textStarts:0,plans:{prepared:0,claimed:0,discarded:0,overlap:0},
      pace:{offered:0,skipped:0,fast:0,review:0,blocked:0},history:{passes:0,duplicates:0,crops:0,removed:0,added:0,ms:0},
      progress:{warned:0,blocked:0,moved:0},pipeline:{probes:0,shared:0,discarded:0},
      wakes:{calls:0,observed:0,frames:0,slow:0,early:0},lane:"normal",latency:{normal:{count:0,ms:0},low:{count:0,ms:0}} };
  }
  progress(event:import("./visual-progress.ts").ProgressEvent){if(this.run)this.run.progress[event]++;}
  lookahead(counts:NonNullable<import("./window-flow.ts").FlowReceipt["pipeline"]>){
    const p=this.run?.pipeline;if(!p)return;
    p.probes+=counts.probes;p.shared+=counts.shared;p.discarded+=counts.discarded;
  }
  wake(observed:boolean,frames:number,slow:number,early:number){
    const w=this.run?.wakes;if(!w)return;
    w.calls++;if(observed)w.observed++;w.frames+=frames;w.slow+=slow;w.early+=early;
  }
  history(sample:import("./visual-history.ts").HistoryCounts){
    const h=this.run?.history;if(!h)return;
    for(const key of Object.keys(h) as (keyof typeof h)[])h[key]+=sample[key];
  }
  pace(kind:import("./computer-pace.ts").PaceSignal){
    const r=this.run;if(!r)return;
    r.pace[kind]++;if(kind==="fast" && r.requestAt!==undefined)r.lane="low";
  }
  preflight(kind:"prepared"|"claimed"|"discarded",overlap:number){
    const p=this.run?.plans;if(!p)return;
    p[kind]++;if(kind==="claimed")p.overlap+=overlap;
  }
  turn() { if(this.run){this.run.turns++;this.run.requestAt=undefined;} }
  request() {
    if(this.run){this.run.requests++;this.run.requestAt=this.clock();this.run.lane="normal";}
  }
  /** Only the event type, never a delta, prompt, message or tool argument. An
   * unpaired request (e.g. automatic retry) contributes no made-up latency. */
  update(kind:string) {
    const r=this.run;
    if(!r || r.requestAt===undefined || (kind!=="text_delta" && kind!=="toolcall_start"))return;
    const elapsed=this.clock()-r.requestAt;r.requestAt=undefined;
    r.latency[r.lane].count++;r.latency[r.lane].ms+=elapsed;
    r.outputs++;r.outputWait+=elapsed;r.longestWait=Math.max(r.longestWait,elapsed);
    if(kind==="text_delta")r.textStarts++;
  }
  begin(id:string, name:string) {
    const r=this.run;
    if(!r || !name.startsWith("computer_") || r.active.has(id))return;
    const now=this.clock();
    if(!r.active.size) {
      if(r.last!==undefined){r.gaps++;r.longestGap=Math.max(r.longestGap,now-r.last);}
      r.since=now;
    }
    if(name==="computer_scan")r.scans++;
    if(name==="computer_read")r.reads++;
    r.first??=now;r.active.add(id);r.calls++;
    if(name==="computer_route")r.routeCalls++;
  }
  end(id:string, failed:boolean) {
    const r=this.run;
    if(!r?.active.delete(id))return;
    r.last=this.clock(); if(failed)r.errors++;
    if(!r.active.size)r.busy+=r.last-r.since;
  }
  settle(aborted:boolean) {
    const r=this.run;this.run=undefined;
    if(!r||r.first===undefined)return;
    const now=this.clock();
    if(r.active.size)r.busy+=now-r.since;
    const last=r.active.size?now:r.last??now;
    const mean=({count,ms}:{count:number;ms:number})=>count?`${Math.round(ms/count)} ms (n=${count})`:"n/a";
    this.last=`Computer run ${aborted?"aborted":"settled"}: ${Math.round(now-r.start)} ms from agent start, `+
      `${r.turns} turns, provider request events: ${r.requests||"not exposed"}. `+
      `${r.calls} computer tool starts (${r.routeCalls} routed, ${r.errors} errors, ${r.active.size} unfinished), `+
      `${Math.round(r.busy)} ms overlapping tool intervals counted once; first-to-last tool ${Math.round(last-r.first)} ms. `+
      `${r.reads} reads, ${r.scans} scans; ${r.gaps} between-tool gaps totalling ${Math.max(0,Math.round(last-r.first-r.busy))} ms `+
      `(longest ${Math.round(r.longestGap)} ms). Before first computer tool: ${Math.round(r.first-r.start)} ms; after last: ${Math.round(now-last)} ms. `+
      (r.outputs?`Request event to first text delta or tool start: ${r.outputs}/${r.requests} paired (${r.textStarts} text), `+
        `mean ${Math.round(r.outputWait/r.outputs)} ms, longest ${Math.round(r.longestWait)} ms. `:"First output timing unavailable. ")+
      (r.plans.prepared || r.plans.discarded?`Preflight: ${r.plans.prepared} started, ${r.plans.claimed} claimed, ${r.plans.discarded} discarded; `+
        `${r.plans.overlap} ms of claimed work before message end. Not verified effects or guaranteed savings. `:"")+
      (r.pace.offered?`Pace: ${r.pace.offered} offered, ${r.pace.fast} low requested, ${r.pace.review} normal follow-ups, `+
        `${r.pace.skipped} skipped, ${r.pace.blocked} blocked. Mean first output by requested lane: `+
        `normal ${mean(r.latency.normal)}, low ${mean(r.latency.low)}. Different tasks, not an A/B comparison. `:"")+
      (r.pipeline.probes?`Lookahead: ${r.pipeline.probes} probes, ${r.pipeline.shared} shared, ${r.pipeline.discarded} discarded. `:"")+
      (r.progress.warned || r.progress.blocked || r.progress.moved?`Progress: ${r.progress.warned} read hints, ${r.progress.blocked} input vetoes, ${r.progress.moved} matched wheels. `:"")+
      (r.wakes.calls?`Visual waits: ${r.wakes.observed}/${r.wakes.calls} observed, ${r.wakes.frames} samples, ${r.wakes.slow} extended pauses, ${r.wakes.early} page hints. `:"")+
      (r.history.passes?`History: ${r.history.passes} modified context copies, ${r.history.duplicates} repeats omitted, ${r.history.crops} old patches, `+
        `${r.history.removed-r.history.added} fewer base64 characters, ${Math.round(r.history.ms)} ms on changed projections. `:"")+
      "Intervals can overlap and include network, scheduling and other work; not pure inference time or billing.";
  }
  reset() { this.run=undefined;this.last=undefined; }
  report() {return this.last??"No settled computer run in this session.";}
}

export function registerComputerStats(pi:ExtensionAPI) {
  const stats=new ComputerStats();
  pi.on("session_start",()=>{stats.reset();});
  pi.on("session_tree",()=>{stats.reset();});
  pi.on("session_shutdown",()=>{stats.reset();});
  pi.on("agent_start",()=>{stats.start();});
  pi.on("turn_start",()=>{stats.turn();});
  // Do not read the payload and never return a replacement value to the provider hook.
  pi.on("before_provider_request",()=>{stats.request();});
  pi.on("message_update",e=>{stats.update(e.assistantMessageEvent.type);});
  pi.on("tool_execution_start",e=>{stats.begin(e.toolCallId,e.toolName);});
  pi.on("tool_execution_end",e=>{stats.end(e.toolCallId,e.isError);});
  pi.on("agent_settled",e=>{stats.settle(e.aborted);});
  pi.registerCommand("computer-stats",{description:"Show aggregate in-memory timings for this session's latest settled computer task.",
    handler:async(_args,ctx)=>{ctx.ui.notify(stats.report(),"info");}});
  return stats;
}
