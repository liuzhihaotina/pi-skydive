import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assistantMessage, getToolExecution, getToolExecutions, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { SCRIPT_HELPERS, nestedCalls } from "../fixtures/standalone-computer.ts";

// Opt in explicitly: a real, disposable Chrome browser. The scripted provider makes no model calls.
test.skipIf(process.env.LIVE_MACHINE !== "local" || process.env.LIVE_BROWSER_FLOW !== "1")("real Pi verifies a delayed same-page search in Chrome", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-local-flow-"));
  const agent = path.join(cwd, "agent");
  const journal: string[] = [];
  const server = createServer((req, res) => {
    if (req.url !== "/") {
      if (req.method === "POST" && ["/submit", "/pick"].includes(req.url!)) journal.push(req.url!);
      res.writeHead(204); res.end(); return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Local flow test</title><h1>Local browser flow test</h1>
      <form><input type="search" aria-label="Search"><button>Submit</button></form>
      <p data-testid="result">Waiting</p><button disabled id="pick">Pick result</button><p data-testid="output">Idle</p>
      <script>
        const button = document.querySelector('#pick');
        document.querySelector('form').onsubmit = async event => {
          event.preventDefault(); const value = document.querySelector('input').value;
          await fetch('/submit', {method:'POST'});
          setTimeout(() => {document.querySelector('[data-testid=result]').textContent = 'Result: ' + value; button.disabled = false}, 340);
        };
        button.onclick = async () => {await fetch('/pick',{method:'POST'});document.querySelector('[data-testid=output]').textContent = 'Selected demo'};
      </script>`);
  });
  try {
    await mkdir(agent);
    await writeFile(path.join(agent, "computer-use-settings.json"), JSON.stringify({mode:"safe", escape:true}));
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const bound = server.address();
    if (!bound || typeof bound === "string") throw Error("No fixture port");
    const code = `${SCRIPT_HELPERS}
      const start = await tools.computer_session({action:"begin", intent:"Test a same-page search on a local fixture"});
      try {
        const opened = await tools.computer_open({at:"computer:machine/local",browser:"chrome",url:"http://127.0.0.1:${bound.port}/"});
        if (!opened.window || opened.outcome !== "observed") throw Error("Browser did not open: " + opened.text);
        const read = await tools.computer_read({path:opened.window});
        if (!body(read).includes("(safe)") || !body(read).includes("Local browser flow test")) throw Error("Not the expected Safe fixture");
        const field = {role:"searchbox",name:"Search"};
        const run = await tools.computer_flow({action:"start",observation:observation(read),steps:[
          {action:"fill",target:field,text:"demo"},
          {action:"enter",target:field,when:{target:field,value:"demo"},expect:{target:{test_id:"result"},value:"Result: demo"}},
          {action:"click",target:{role:"button",name:"Pick result"},expect:{target:{test_id:"output"},value:"Selected demo"}}
        ]});
        if (run.outcome!=="running") throw Error("Start refused: "+run.text);
        const done = await tools.computer_flow({action:"wait",id:run.id});
        if (done.outcome!=="verified" || done.verified_steps!==3 || done.action_attempts.length!==3) throw Error("Unexpected receipt: "+done.text);
        const result = await tools.computer_search({path:opened.window,query:"Selected demo"});
        if (!body(result).includes("Selected demo")) throw Error("Independent readback failed");
        text("Verified 3 steps in " + done.elapsed_ms + " ms, " + done.samples + " local samples.");
      } finally {await tools.computer_session({action:"end"}); await closeAll();}`;
    const result = await new PiIntegrationTest({
      testName: "local-browser-flow", artifactsDir: testArtifactsDir(import.meta.filename), cwd, transport: "rpc", timeoutMs: 90000,
      piCommand: process.env.PI_COMPUTER_PI_COMMAND,
      environment: { PI_CODING_AGENT_DIR: agent, PI_COMPUTER_USE_FAST: "1" },
      extensions: [path.join(root,"test/fixtures/codemode-extension.ts"), path.join(root,"src/index.ts"), "builtin:tool-search"],
      tools: ["codemode", "computer_session", "computer_open", "computer_read", "computer_search", "computer_flow", "computer_delete"],
      conversation: [assistantMessage([toolCall({ id: "testFlow", name: "codemode", arguments: { code }, chunks: {kind:"fixed", size: 65536} })], {stopReason:"toolUse"}), assistantMessage([text("Done.")])],
    }).run("Only use the loopback test fixture in a temporary Chrome browser.");
    const report = getToolResultText(result, "testFlow");
    expect(getToolExecution(result, "testFlow").isError, report.slice(0, 500)).toBe(false);
    const calls = nestedCalls(getToolExecutions(result), "testFlow");
    expect(calls.filter(c => c.name === "computer_flow").map(c => c.computer.outcome)).toEqual(["running", "verified"]);
    expect(calls.find(c => c.name === "computer_read")?.computer.mode).toBe("safe");
    expect(calls.find(c => c.name === "computer_delete")?.computer.status).toBe("closed");
    expect(journal).toEqual(["/submit", "/pick"]);
    console.log(report.split("\n")[0]);
  } finally {
    server.close(); server.closeAllConnections(); await rm(cwd, {recursive:true, force:true});
  }
});
