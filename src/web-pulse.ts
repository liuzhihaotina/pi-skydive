import type {Page} from "playwright-core";

/** A completion is a scheduling hint only. No URLs, headers, bodies, response
 * codes or application strings are inspected or passed to the host. */
export async function duringSample<T>(page:Page,signal:AbortSignal,run:()=>Promise<T>,hint:()=>void){
  signal.throwIfAborted();
  const clear=()=>{page.off("requestfinished",mark);page.off("requestfailed",mark);signal.removeEventListener("abort",clear);};
  const mark=()=>{clear();if(!signal.aborted)hint();};
  page.on("requestfinished",mark);page.on("requestfailed",mark);signal.addEventListener("abort",clear,{once:true});
  try{return await run();}finally{clear();}
}

/** A single short idle extension. The caller revalidates tab, document and
 * actual pixels after waking, including after errors or unrelated traffic. */
export async function idlePulse(page:Page,onDialog:Set<()=>void>,live:()=>boolean,ms:number,signal:AbortSignal){
  if(!live() || signal.aborted || !Number.isInteger(ms) || ms<1 || ms>500)return "lost" as const;
  return new Promise<"event"|"quiet"|"lost">(resolve=>{
    const done=(kind:"event"|"quiet"|"lost")=>{
      clearTimeout(timer);signal.removeEventListener("abort",lost);onDialog.delete(lost);
      page.off("requestfinished",wake);page.off("requestfailed",wake);page.off("close",lost);page.off("framenavigated",lost);
      resolve(kind);
    };
    const wake=()=>done("event"),lost=()=>done("lost"),timer=setTimeout(()=>done("quiet"),ms);
    signal.addEventListener("abort",lost,{once:true});onDialog.add(lost);
    page.on("requestfinished",wake);page.on("requestfailed",wake);page.on("close",lost);page.on("framenavigated",lost);
    if(signal.aborted || page.isClosed() || !live())lost();
  });
}
