import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";

/** Independent, opt-in test witness. No prompts, arguments or screen data leave Pi. */
export default function witness(pi:ExtensionAPI){
  const url=process.env.QUICK_LOOPBACK;
  if(!url || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(url))throw Error("Expected test loopback");
  pi.on("tool_call",async e=>{
    if(!["computer_scan","computer_click"].includes(e.toolName) || !("preflight" in e.input))return;
    const grant=await fetch(url+"/preflight",{method:"POST",redirect:"error",signal:AbortSignal.timeout(2000)}).catch(()=>undefined);
    if(grant?.status!==204)return {block:true,reason:"Fixture approval withheld"};
  });
}
