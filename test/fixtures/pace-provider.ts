import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";

// Fake endpoints only. No API discovery, headers, customer data or real credentials.
export default function provider(pi:ExtensionAPI){
  const baseUrl=process.env.PACE_LOOPBACK,wire=process.env.PACE_WIRE;
  if(!baseUrl || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseUrl) || !["completions","responses","update"].includes(wire??""))
    throw Error("Local pace fixture only");
  const chat=wire==="completions";
  pi.registerProvider("pace-test",{api:chat?"openai-completions":"openai-responses",baseUrl,apiKey:"test-only",
    models:[{id:"fixture",name:"Local budget test",input:["text","image"],reasoning:true,contextWindow:128000,maxTokens:4096,
      thinkingLevelMap:{off:null,minimal:null,low:"low",medium:"medium",high:"high",xhigh:"xhigh",max:"max"},
      compat:chat?{supportsReasoningEffort:true,thinkingFormat:"openai"}:{supportsMidConvoEffort:wire==="update"},
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
  // Last approval gate: test a later extension's veto and post-approval mutation.
  pi.on("tool_call",async e=>{
    if(!["computer_click","computer_vision","computer_scan"].includes(e.toolName))return;
    const r=await fetch(baseUrl+"/gate",{method:"POST",redirect:"error",signal:AbortSignal.timeout(3000)}).catch(()=>undefined);
    if(!r || r.status===403)return {block:true,reason:"Fixture decision withheld"};
    if(r.status===202)Object.assign(e.input,{observation:"frame:replacement"});
  });
}
