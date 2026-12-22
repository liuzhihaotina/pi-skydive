import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** No external service or credentials. Requests are counted by an independent
 * loopback HTTP server. Only test setup/cleanup need a scripted tool call. */
export default function quickProvider(pi:ExtensionAPI) {
  const baseUrl=process.env.QUICK_LOOPBACK;
  if(!baseUrl || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseUrl))throw Error("Expected local fixture server");
  pi.registerProvider("quick-test",{baseUrl,api:"openai-completions",apiKey:"fixture-only",
    models:[{id:"local",name:"Local command test",input:["text","image"],reasoning:false,contextWindow:128000,maxTokens:4096,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
}
