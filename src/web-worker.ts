// Windows Node worker: one visible Playwright browser with a disposable profile, the agent's persistent one, or a
// running Chrome/Edge it attached to. EOF closes an owned browser (deleting a disposable profile) or detaches.
import readline from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, firefox, type Browser, type BrowserContext, type Dialog, type Download, type FrameLocator, type Locator, type Page } from "playwright-core";
import { ATTACH_APPROVAL_MS, parseBrowserCommandLine } from "./browser-command-line.ts";
import { AgentProfileInUseError, lockAgentProfile } from "./agent-profile-lock.ts";
import type { WebAction, WebDownload, WebEvaluation, WebLaunchOptions, WebLogEntry, WebSnapshotOptions, WebTab, WebTarget, WebTimelineEvent } from "./web-browser.ts";
import type { ConditionResult, UiCondition } from "./ui-conditions.ts";
import type { FlowReply, FlowTick } from "./window-flow.ts";
import type {WorkflowSurface, WorkflowGuard} from "./workflow.ts";
import type { PageOfferRequest, Offer } from "./window-route.ts";
import { pageDraft, type PageDraft, type PageDraftResult } from "./web-draft.ts";
import { QuickPages } from "./web-quick.ts";
import { duringSample, idlePulse } from "./web-pulse.ts";
import { ariaTreeFromYaml, matchesAriaTemplate } from "./aria-match.ts";
import { elementRect, framePoint, matchesViewport, pageImageSize, type CssBox, type Derive, type PageFrame, type PageGeometry } from "./web-geometry.ts";

interface Tab { id: string; page: Page; frameRevision: number; title: string; load: WebTab["load"]; opener?: string; dialog?: Dialog; onDialog: Set<() => void> }
interface DownloadRecord { info: WebDownload; download: Download; done: Promise<void> }

let context: BrowserContext | undefined;
let profile: string | undefined;
/** A running browser this worker attached to; closing only disconnects from it. */
let attached: Browser | undefined;
/** The agent-profile Chromium process launched by this worker, not an attached personal browser. */
let ownedProcess: ChildProcess | undefined;
let profileGuard: ChildProcess | undefined;
let ownedVerified = false;
let approvalDirectory: string | undefined;
let approvalUrl: string | undefined;
/**
 * Playwright's own extension relay (the Playwright Extension's connect flow). It is not part of the public API, so it
 * is reached through the bundle's tools export rather than reimplemented here.
 */
interface PlaywrightTools {
  resolveCLIConfigForMCP(cli: object, env: object): Promise<object>;
  createBrowserWithInfo(config: object, client: { clientName: string }, cli: object, bind: { title: string; workspaceDir: string }): Promise<{ browser: Browser & { unbind(): Promise<void> } }>;
}
const playwrightTools = () => (createRequire(import.meta.url)("playwright-core/lib/coreBundle") as { tools: PlaywrightTools }).tools;
let serial = 0;
let creating = false;
const tabs: Tab[] = [];
/** The tab every page operation targets. Only open, new_tab and switch_tab change it; popups never take it implicitly. */
let active: Tab | undefined;
/** Only the latest viewport capture of this browser can ground a click. */
interface FrameBinding { frame: PageFrame; tab: Tab; geometry: FrameGeometry[]; revision?: string; origin: string; capturedAt: number; spent?: boolean;
  originalPng?: Buffer; probe?: {id:string;started:number;equal:boolean}; streamViewport?:boolean;
  list?:"sample"|"sent"|"settle"; samplePulse?:boolean }
// Fingerprint only the local viewport PNG, before any display scaling. No pixels in the proof.
const pngFingerprint=(png:Buffer)=>createHash("sha256").update(png).digest();
let pageFrame: FrameBinding | undefined;
const frameTrackerKey = `pi-page-frame-${randomUUID()}`;
/** Tab and dialog events since the last snapshot, oldest first. */
let events: string[] = [];
/** Downloads of this browser. Playwright keeps their files in its temporary directory and deletes them when the browser closes. */
const downloads: DownloadRecord[] = [];
/** Console, page-error and network log of every tab, oldest first; at most LOG_LIMIT entries are retained. */
const log: WebLogEntry[] = [];
const LOG_LIMIT = 200, LOG_SHOWN = 30;
let logSeq = 0;
/** Highest seq already shown in a snapshot. */
let logShown = 0;

function record(tab: Tab, entry: Omit<WebLogEntry, "seq" | "at" | "tab">): void {
  log.push({ seq: ++logSeq, at: new Date().toISOString(), tab: tab.id, ...entry, text: short(entry.text, 1000), ...(entry.url ? { url: short(entry.url, 500) } : {}) });
  if (log.length > LOG_LIMIT) log.shift();
}
/** Console logs, info and debug stay in the history; snapshots show what usually needs attention. */
const notable = (entry: WebLogEntry) => entry.kind !== "console" || entry.level === "error" || entry.level === "warning" || entry.level === "assert";

function note(event: string): void {
  events.push(event);
  if (events.length > 50) events = ["(older events dropped)", ...events.slice(-49)];
}
const tabOf = (page: Page | null | undefined) => tabs.find(tab => tab.page === page);
const short = (text: string, max = 200) => text.length > max ? text.slice(0, max) + "…" : text;

function adopt(page: Page): Tab {
  // A fresh about:blank page has already loaded and fires no further load event.
  const tab: Tab = { id: `t${++serial}`, page, frameRevision: 0, title: "", load: page.url() === "about:blank" ? "complete" : "loading", onDialog: new Set() };
  tabs.push(tab);
  page.on("domcontentloaded", () => { tab.load = "interactive"; });
  page.on("load", () => { tab.load = "complete"; page.title().then(title => { tab.title = title; }, () => undefined); });
  const invalidateFrame = () => {
    tab.frameRevision++;
    if (pageFrame?.tab === tab) pageFrame = undefined;
  };
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) tab.load = "loading"; invalidateFrame(); });
  page.on("frameattached", invalidateFrame);
  page.on("framedetached", invalidateFrame);
  page.on("close", invalidateFrame);
  // A dialog listener stops Playwright's automatic dismissal: the dialog stays open until the agent decides.
  page.on("dialog", dialog => {
    tab.dialog = dialog;
    note(`${tab.id}: ${dialog.type()} dialog opened: "${short(dialog.message())}"`);
    for (const wake of tab.onDialog) wake();
  });
  page.on("download", download => track(tab, download));
  page.on("console", message => record(tab, { kind: "console", level: message.type(), text: message.text(), url: message.location().url || undefined }));
  page.on("pageerror", error => record(tab, { kind: "page_error", level: "error", text: error.stack ?? error.message }));
  page.on("requestfailed", request => record(tab, { kind: "request_failed", level: request.method(), text: request.failure()?.errorText ?? "failed", url: request.url() }));
  page.on("response", response => {
    if (response.status() >= 400) record(tab, { kind: "http_error", level: response.request().method(), text: `${response.status()} ${response.statusText()}`.trim(), url: response.url(), status: response.status() });
  });
  page.on("close", () => {
    tabs.splice(tabs.indexOf(tab), 1);
    if (active === tab) active = undefined;
    note(`${tab.id}: tab closed${active ? "" : "; no tab is active, switch_tab to choose one"}`);
  });
  return tab;
}

function track(tab: Tab, download: Download): void {
  const info: WebDownload = { id: `d${downloads.length + 1}`, tab: tab.id, url: download.url(), filename: download.suggestedFilename(), state: "in_progress" };
  note(`${info.id}: download of "${short(info.filename)}" started in ${tab.id}`);
  const done = download.path().then(async file => {
    info.state = "completed"; info.path = file; info.bytes = (await stat(file)).size;
    note(`${info.id}: download completed (${info.bytes} bytes)`);
  }, async () => {
    const failure = await download.failure().catch(() => null);
    info.state = failure === "canceled" ? "canceled" : "failed";
    if (failure && failure !== "canceled") info.error = short(failure);
    note(`${info.id}: download ${info.state}${info.error ? `: ${info.error}` : ""}`);
  });
  downloads.push({ info, download, done });
}
function downloadOf(id: string | undefined): DownloadRecord {
  const record = id ? downloads.find(item => item.info.id === id) : downloads.at(-1);
  if (!record) throw new Error(id ? `No download ${id}. Nothing was sent.` : "No download has started in this browser. Nothing was sent.");
  return record;
}

function listTabs(): WebTab[] {
  return tabs.map(tab => ({ id: tab.id, url: tab.page.url(), title: tab.title, load: tab.load, active: tab === active,
    ...(tab.opener ? { opener: tab.opener } : {}), ...(tab.dialog ? { dialog: tab.dialog.type() } : {}) }));
}
function current(): Tab {
  if (!active) throw new Error("No tab is active. Choose one with computer_browser switch_tab and an id from the tab list; nothing was sent.");
  return active;
}
function idle(tab: Tab): Page {
  if (tab.dialog) throw new Error(`A ${tab.dialog.type()} dialog is open in ${tab.id}; handle it with {"action":"dialog","accept":true|false} first. Nothing was sent.`);
  return tab.page;
}
function byId(id: string): Tab {
  const tab = tabs.find(item => item.id === id);
  if (!tab) throw new Error(`No open tab ${id}. Nothing was sent.`);
  return tab;
}

/** Settle with the operation, or as soon as it opens a dialog in this tab; the page cannot answer until the dialog is handled. */
function untilDialog<T>(tab: Tab, operation: Promise<T>): Promise<T | "dialog"> {
  if (tab.dialog) { operation.catch(() => undefined); return Promise.resolve("dialog"); }
  let wake!: () => void;
  const opened = new Promise<"dialog">(resolve => { wake = () => resolve("dialog"); tab.onDialog.add(wake); });
  return Promise.race([operation, opened]).then(value => {
    if (value === "dialog") operation.catch(() => undefined);
    return value;
  }).finally(() => tab.onDialog.delete(wake));
}

/**
 * Go back or forward and wait for the new document. A page restored from the back-forward cache (attached browsers
 * keep it on) fires none of the load events Playwright waits for, though its URL changes: when the URL has changed
 * and the traversal still has not settled 2 s later, the restore counts as done.
 */
async function traverse(page: Page, direction: "back" | "forward", timeout: number): Promise<{ response: Awaited<ReturnType<Page["goBack"]>>; restored: boolean }> {
  const before = page.url();
  const traversal = direction === "back" ? page.goBack({ waitUntil: "domcontentloaded", timeout }) : page.goForward({ waitUntil: "domcontentloaded", timeout });
  let settled = false;
  traversal.then(() => { settled = true; }, () => { settled = true; });
  const end = Date.now() + timeout;
  while (!settled && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (settled || page.url() === before) continue;
    const grace = Date.now() + 2_000;
    while (!settled && Date.now() < grace) await new Promise(resolve => setTimeout(resolve, 100));
    if (!settled) { traversal.catch(() => undefined); return { response: null, restored: true }; }
  }
  return { response: await traversal, restored: false };
}

function locate(page: Page, target: WebTarget): Locator {
  if (target.ref) return page.getByRef(target.ref);
  if (target.locator) return page.locator(target.locator);
  let root: Page | FrameLocator = page;
  for (const frame of target.frames ?? []) root = root.frameLocator(frame);
  const exact = target.exact;
  const parts: Locator[] = [];
  if (target.role) parts.push(root.getByRole(target.role as Parameters<Page["getByRole"]>[0], target.name === undefined ? {} : { name: target.name, exact }));
  if (target.label !== undefined) parts.push(root.getByLabel(target.label, { exact }));
  if (target.text !== undefined) parts.push(root.getByText(target.text, { exact }));
  if (target.placeholder !== undefined) parts.push(root.getByPlaceholder(target.placeholder, { exact }));
  if (target.test_id !== undefined) parts.push(root.getByTestId(target.test_id));
  if (target.css !== undefined) parts.push(root.locator(target.css));
  return parts.reduce((all, part) => all.and(part));
}

/** Reserve a nonzero loopback port; the browser must prove it owns the endpoint after the reservation is released. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a browser debugging port.");
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

function browserExecutable(browser: "chrome" | "msedge"): string {
  const registry = (createRequire(import.meta.url)("playwright-core/lib/coreBundle") as {
    registry: { registry: { findExecutable(name: string): { executablePathOrDie(language: string): string } | undefined } }
  }).registry.registry;
  const executable = registry.findExecutable(browser)?.executablePathOrDie("javascript");
  if (!executable) throw new Error("Unsupported browser channel: " + browser);
  return executable;
}

/** Start the owned agent profile without Playwright's pipe; only the spawned process may supply the endpoint. */
async function agentChromium(browser: "chrome" | "msedge", directory: string): Promise<Browser> {
  const executable = browserExecutable(browser);
  const port = await freePort();
  const child = spawn(executable, ["--user-data-dir=" + directory, "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + port, "--no-first-run", "--no-default-browser-check",
    ...(browser === "msedge" ? ["--disable-sync"] : []), "--disable-back-forward-cache", "--window-size=1100,800", "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: false });
  ownedProcess = child;
  const endpoint = await new Promise<string>((resolve, reject) => {
    let log = "";
    const timer = setTimeout(() => finish(new Error("The owned browser did not expose its debugging endpoint.")), 30_000);
    const finish = (error?: Error, value?: string) => {
      clearTimeout(timer); child.stderr?.off("data", data); child.off("error", failed); child.off("exit", exited);
      error ? reject(error) : resolve(value!);
    };
    const data = (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-16_000);
      const match = log.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[a-zA-Z0-9-]+)/);
      if (match && Number(match[2]) === port) finish(undefined, match[1]);
    };
    const failed = (error: Error) => finish(error);
    const exited = () => finish(new Error("The browser exited before its debugging endpoint was ready; its profile may already be in use."));
    child.stderr?.on("data", data); child.once("error", failed); child.once("exit", exited);
  });
  const connected = await chromium.connectOverCDP(endpoint);
  attached = connected;
  const cdp = await connected.newBrowserCDPSession();
  try {
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    if (processInfo.find(item => item.type === "browser")?.id !== child.pid)
      throw new Error("The debugging endpoint does not belong to the browser this session launched.");
  } finally { await cdp.detach(); }
  ownedVerified = true;
  return connected;
}
/** Launch normally. The user may sign in before enabling Chrome's approved debugging bridge. */
async function approvalBrowser(browser: "chrome" | "msedge", directory: string, url?: string) {
  const child = spawn(browserExecutable(browser), ["--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check",
    // Closing this owned window must not leave background apps or a fresh Edge Startup Boost process.
    "--disable-background-mode", ...(browser === "msedge" ? ["--disable-features=msEdgeStartupBoost"] : []),
    browser === "chrome" ? "chrome://inspect/#remote-debugging" : "edge://inspect/#remote-debugging"],
    { stdio: "ignore", windowsHide: false });
  ownedProcess = child;
  child.once("exit", () => process.stdout.write(JSON.stringify({ event: "browser-closed" }) + "\n"));
  approvalDirectory = directory;
  approvalUrl = url;
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  if (!child.pid) throw new Error("The browser did not report its process id.");
  return { pid: child.pid, version: "", url: "", title: "" };
}

/** Connect only to the approval bridge owned by this session's browser process. */
async function approve() {
  const child = ownedProcess, directory = approvalDirectory;
  if (!child?.pid || !directory || child.exitCode !== null || child.signalCode !== null)
    throw new Error("The owned agent browser is no longer running.");
  const [portText, wsPath] = (await readFile(path.join(directory, "DevToolsActivePort"), "utf8").catch(() => "")).trim().split("\n");
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(wsPath ?? ""))
    throw new Error("Enable remote debugging in the agent browser's inspect page before attaching.");
  const tree = await processTree(child.pid);
  if (!tree.ports.includes(port)) throw new Error("The approval endpoint is not owned by this browser; turn remote debugging off and on again.");
  const connected = await chromium.connectOverCDP("ws://127.0.0.1:" + port + wsPath, { timeout: ATTACH_APPROVAL_MS }).catch(error => {
    const failure = new Error(`Approval outcome is unknown: ${error instanceof Error ? error.message : String(error)}`);
    failure.name = "ApprovalOutcomeUnknown";
    throw failure;
  });
  // Approval has occurred. Retain the connection immediately so cleanup can always disconnect it.
  attached = connected;
  try {
    const cdp = await connected.newBrowserCDPSession();
    try {
      const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
      if (processInfo.find(item => item.type === "browser")?.id !== child.pid)
        throw new Error("The approval endpoint does not belong to the owned browser.");
    } finally { await cdp.detach().catch(() => undefined); }
    const owned = connected.contexts()[0];
    if (!owned) throw new Error("The approved browser exposed no tabs.");
    context = owned; ownedVerified = true; approvalDirectory = undefined;
    trackTabs(owned);
    active = tabs[0] ?? adopt(await owned.newPage());
    let navigation_error: string | undefined;
    if (approvalUrl) {
      const requested = approvalUrl; approvalUrl = undefined;
      try { await active.page.goto(requested, { waitUntil: "domcontentloaded" }); }
      catch (error) { navigation_error = (error instanceof Error ? error.message : String(error)).replace(/\x1b\[[0-9;]*m/g, "").split("\nCall log:")[0].trim(); }
    }
    return { pid: child.pid, version: connected.version(), url: active.page.url(), title: await active.page.title().catch(() => ""), via: "toggle", ...(navigation_error ? { navigation_error } : {}) };
  } catch (error) {
    const failure = new Error(`Approval may have succeeded before attachment failed: ${error instanceof Error ? error.message : String(error)}`);
    failure.name = "ApprovalOutcomeUnknown";
    throw failure;
  }
}
async function open({ browser, url, profile: kind, approval, attach: target }: WebLaunchOptions) {
  if (target) return attach(target);
  if (context) throw new Error("This worker already owns a browser.");
  // The agent's persistent profile lives in its own folder per browser and is kept on close; a disposable one is deleted.
  const directory = kind === "agent"
    ? path.join(process.env.LOCALAPPDATA ?? tmpdir(), "PiComputerUse", "browser-profiles", browser ?? "chrome")
    : profile = await mkdtemp(path.join(tmpdir(), "pi-browser-"));
  if (kind === "agent") {
    await mkdir(directory, { recursive: true });
    profileGuard = await lockAgentProfile(browser ?? "chrome", directory);
  }
  if (kind === "agent" && approval && browser !== "firefox") return approvalBrowser(browser ?? "chrome", directory, url);
  // Playwright's default flags trade browser security for test determinism; keep only what an owned pipe/profile needs.
  // Firefox is Playwright's own build, which needs Playwright's own flags.
  context = kind === "agent" && browser !== "firefox"
    ? (await agentChromium(browser ?? "chrome", directory)).contexts()[0]
    : browser === "firefox"
    ? await firefox.launchPersistentContext(directory, { headless: false, viewport: null }).catch((error: Error) => {
      if (!/Executable doesn't exist/.test(error.message)) throw error;
      throw new Error("Playwright's Firefox is not installed on this machine. Ask the user to install it "
        + "with /computer-setup firefox, then open the browser again.");
    })
    : await chromium.launchPersistentContext(directory, {
      channel: browser, headless: false, chromiumSandbox: true, viewport: null, ignoreDefaultArgs: true,
      args: ["--user-data-dir=" + directory, "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
        // Playwright's default flags include this one: a page restored from the back-forward cache fires no load events.
        "--disable-sync", "--disable-back-forward-cache", "--window-size=1100,800", "about:blank"],
    });
  if (!context) throw new Error("The launched browser exposed no default context.");
  trackTabs(context);
  active = tabs[0] ?? adopt(await context.newPage());
  const owner = context.browser();
  if (!owner) throw new Error("Playwright did not expose the launched browser.");
  if (url) await active.page.goto(url, { waitUntil: "domcontentloaded" });
  return { pid: await browserPid(browser, owner, directory), version: owner.version(), url: active.page.url(), title: await active.page.title() };
}

/**
 * The launched browser's main process. Chromium reports it over CDP; Firefox has no CDP, so its main process is the
 * firefox.exe whose command line names this profile and that is neither Playwright's -wait-for-browser launcher nor a
 * content or utility child.
 */
async function browserPid(browser: string | undefined, owner: Browser, directory: string): Promise<number | undefined> {
  if (browser !== "firefox") {
    const cdp = await owner.newBrowserCDPSession();
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    await cdp.detach();
    return processInfo.find(item => item.type === "browser")?.id;
  }
  const profile = directory.replace(/'/g, "''");
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-Command",
    `(Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object { $_.CommandLine.Contains('${profile}') -and $_.CommandLine -notmatch '-contentproc|-wait-for-browser' } | Select-Object -First 1).ProcessId`],
    { windowsHide: true, timeout: 15_000 });
  return Number(stdout.trim()) || undefined;
}

/** Adopt a context's pages and every tab it opens later. */
function trackTabs(owned: BrowserContext) {
  const closed = () => process.stdout.write(JSON.stringify({ event: "browser-closed" }) + "\n");
  owned.once("close", closed);
  owned.browser()?.once("disconnected", closed);
  for (const page of owned.pages()) adopt(page);
  owned.on("page", page => {
    // new_tab adopts its own page and reports it as active.
    if (creating || tabOf(page)) return;
    const tab = adopt(page);
    page.opener().then(opener => {
      tab.opener = tabOf(opener)?.id;
      note(`${tab.id}: new tab opened${tab.opener ? ` by ${tab.opener}` : ""}; it is not active until switch_tab`);
    }, () => undefined);
  });
}

/** The window's process and every descendant, with command lines and the TCP ports they listen on. */
async function processTree(pid: number): Promise<{ processes: { pid: number; name: string; commandLine: string }[]; ports: number[] }> {
  const script = `$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine)
$ids = [Collections.Generic.HashSet[int]]::new(); [void]$ids.Add(${Math.trunc(pid)})
do { $n = $ids.Count; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId)) { [void]$ids.Add([int]$p.ProcessId) } } } while ($ids.Count -ne $n)
$tree = @($all | Where-Object { $ids.Contains([int]$_.ProcessId) } | ForEach-Object { @{ pid = [int]$_.ProcessId; name = [string]$_.Name; commandLine = [string]$_.CommandLine } })
$ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids.Contains([int]$_.OwningProcess) } | ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
ConvertTo-Json -Depth 4 -Compress @{ processes = $tree; ports = $ports }`;
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  const tree = JSON.parse(stdout) as { processes: unknown; ports: unknown };
  // PowerShell renders one-element arrays as their element.
  const list = <T>(value: unknown) => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]) as T[];
  return { processes: list(tree.processes), ports: list(tree.ports) };
}

/** The first of these loopback ports that answers as a Chromium debugging endpoint (Chrome, Edge, Electron, CEF or WebView2). */
async function debuggingEndpoint(ports: number[]): Promise<string | undefined> {
  for (const port of ports) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (response.ok && typeof (await response.json() as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl === "string") return `http://127.0.0.1:${port}`;
    } catch { /* not a debugging endpoint */ }
  }
  return undefined;
}

/** The VS Code browser bridge endpoint of a process in this tree, if its extension published one. */
async function vscodeBridge(pids: Set<number>): Promise<string | undefined> {
  const folder = path.join(process.env.LOCALAPPDATA ?? tmpdir(), "PiComputerUse", "vscode-browser");
  for (const file of await readdir(folder).catch(() => [] as string[])) {
    const owner = Number(file.replace(/\.json$/, ""));
    if (!pids.has(owner)) continue;
    const bridge = JSON.parse(await readFile(path.join(folder, file), "utf8")) as { port: number; token: string };
    return `ws://127.0.0.1:${bridge.port}/${bridge.token}`;
  }
  return undefined;
}

/**
 * Attach to the running Chromium-based browser that owns a window: Chrome and Edge, or a browser embedded in another
 * app. A debugging endpoint anywhere in the window's process tree (Electron or CEF started with
 * --remote-debugging-port, WebView2 with debugging turned on, a browser with that flag) is used first. Otherwise Chrome
 * and Edge use remote debugging turned on in the running browser (Chrome 144+, after its Allow prompt) or the Playwright
 * Extension once its connect page is approved, and VS Code uses its integrated-browser bridge extension. The window's
 * visible tab becomes active when its title identifies one tab.
 */
async function attach({ pid, title }: { pid: number; title: string }) {
  if (context) throw new Error("This worker already owns a browser.");
  const tree = await processTree(pid);
  const root = tree.processes.find(item => item.pid === pid);
  const found = root ? parseBrowserCommandLine(root.commandLine) : undefined;
  let via: "cdp" | "toggle" | "extension" | "vscode";
  const endpoint = await debuggingEndpoint(tree.ports);
  const bridge = endpoint || found ? undefined : await vscodeBridge(new Set(tree.processes.map(item => item.pid)));
  // Without a debugging flag, a browser whose remote debugging was turned on at chrome://inspect/#remote-debugging
  // names its WebSocket endpoint in DevToolsActivePort; that server has no HTTP endpoint.
  const dataDir = found && (found.userDataDir ?? path.join(process.env.LOCALAPPDATA ?? "", ...(found.channel === "chrome" ? ["Google", "Chrome"] : ["Microsoft", "Edge"]), "User Data"));
  const [togglePort, togglePath] = dataDir && !endpoint
    ? (await readFile(path.join(dataDir, "DevToolsActivePort"), "utf8").catch(() => "")).trim().split("\n") : [];
  if (endpoint) {
    try { attached = await chromium.connectOverCDP(endpoint, { timeout: 15_000 }); }
    catch (error) { throw new Error(`Could not attach to the debugging endpoint ${endpoint}: ${error instanceof Error ? error.message.split("\n")[0] : error}. Nothing was attached.`); }
    via = "cdp";
  } else if (bridge) {
    try { attached = await chromium.connectOverCDP(bridge, { timeout: 15_000 }); }
    catch (error) { throw new Error(`VS Code's browser bridge did not accept the connection: ${error instanceof Error ? error.message.split("\n")[0] : error}. Open an integrated browser tab (Browser: Open Integrated Browser) and attach again. Nothing was attached.`); }
    via = "vscode";
  } else if (!found) {
    throw new Error(`No Chromium debugging endpoint in this window's processes (${[...new Set(tree.processes.map(item => item.name))].slice(0, 6).join(", ")}). Start an Electron or CEF app with --remote-debugging-port=0 in open's args; for a WebView2 app, set computer_open webview2_debugging on its machine and start the app again; for VS Code, install the browser bridge (docs:computer). Nothing was attached.`);
  } else if (togglePort && togglePath?.startsWith("/devtools/browser/")) {
    // Chrome asks "Allow remote debugging?" before it completes the handshake, so the connect waits for approval.
    try { attached = await chromium.connectOverCDP(`ws://127.0.0.1:${togglePort}${togglePath}`, { timeout: ATTACH_APPROVAL_MS }); }
    catch (error) {
      throw new Error(`The browser's remote debugging (chrome://inspect/#remote-debugging) did not accept the connection: ${error instanceof Error ? error.message.split("\n")[0] : error}. Approve the browser's "Allow remote debugging?" prompt within ${ATTACH_APPROVAL_MS / 1000} s, or turn the switch off and on again if it went stale. Nothing was attached.`);
    }
    via = "toggle";
  } else {
    const cli = { extension: true, browser: found.channel,
      ...(found.userDataDir ? { executablePath: found.executable, userDataDir: found.userDataDir } : {}),
      ...(found.profileDirectory ? { profileDirName: found.profileDirectory } : {}) };
    const relay = playwrightTools();
    const connecting = relay.createBrowserWithInfo(await relay.resolveCLIConfigForMCP(cli, {}), { clientName: "Pi computer use" }, cli,
      { title: "pi-computer-use", workspaceDir: tmpdir() });
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(
      `The connection was not approved within ${ATTACH_APPROVAL_MS / 1000} s. Approve it on the Playwright Extension page that opened in the browser, then attach again. Nothing was attached.`)), ATTACH_APPROVAL_MS); });
    try {
      const { browser } = await Promise.race([connecting, expired]);
      // Playwright shares the attached browser through a server of its own; this worker is the only client.
      await browser.unbind().catch(() => undefined);
      attached = browser;
    } finally { clearTimeout(timer); }
    via = "extension";
  }
  context = attached.contexts()[0];
  if (!context) { await attached.close().catch(() => undefined); attached = undefined; throw new Error("The browser exposed no tabs to Playwright. Nothing was attached."); }
  trackTabs(context);
  // Attached tabs loaded before Playwright arrived, so no load event will report their state or title.
  const loads: Record<string, Tab["load"]> = { loading: "loading", interactive: "interactive", complete: "complete" };
  await Promise.all(tabs.map(async tab => {
    tab.load = loads[await tab.page.evaluate(() => document.readyState).catch(() => "loading")] ?? "loading";
    tab.title = await tab.page.title().catch(() => "");
  }));
  const visible = tabs.filter(tab => tab.title && title.startsWith(tab.title));
  active = tabs.length === 1 ? tabs[0] : visible.length === 1 ? visible[0] : undefined;
  if (!active) note("Several tabs are open and the window title matches none or several of them; switch_tab to choose one.");
  return { pid, version: attached.version(), url: active?.page.url() ?? "", title: active ? await active.page.title() : "", via };
}

function logSince() {
  const fresh = log.filter(entry => entry.seq > logShown && notable(entry));
  logShown = logSeq;
  return fresh.length ? { log: { entries: fresh.slice(0, LOG_SHOWN), omitted: Math.max(0, fresh.length - LOG_SHOWN) } } : {};
}

/** A reload of the same URL, a popup (even one already closed) or a download breaks the binding. */
function flowRevision(): string | undefined {
  if (!profile || attached || !active || active.dialog || active.page.isClosed() || !/^https?:\/\//.test(active.page.url())) return;
  return [active.id, active.frameRevision, serial, tabs.length, downloads.length].join(":");
}

async function snapshot({ target, boxes, depth, log: wantLog }: WebSnapshotOptions, evaluation?: WebEvaluation) {
  const revision = flowRevision();
  const base = () => ({ tabs: listTabs(), ...(active ? { active: active.id } : {}), events: events.splice(0),
    ...(revision && revision === flowRevision() ? { flowRevision: revision } : {}),
    ...(downloads.length ? { downloads: downloads.map(item => ({ ...item.info })) } : {}), ...logSince(),
    ...(wantLog ? { history: { entries: [...log], first_seq: log[0]?.seq ?? logSeq + 1, dropped: Math.max(0, logSeq - log.length) } } : {}),
    ...(evaluation ? { evaluation } : {}) });
  if (!active) return { url: "", title: "", snapshot: "", ...base() };
  const tab = active, page = tab.page;
  const options = { mode: "ai" as const, boxes, depth, timeout: 10_000 };
  const text = await untilDialog(tab, target ? locate(page, target).ariaSnapshot(options) : page.ariaSnapshot(options));
  if (text !== "dialog") tab.title = await untilDialog(tab, page.title()).then(title => title === "dialog" ? tab.title : title);
  const dialog = tab.dialog && { type: tab.dialog.type(), message: short(tab.dialog.message(), 2000),
    ...(tab.dialog.type() === "prompt" ? { default_value: tab.dialog.defaultValue() } : {}) };
  return { url: page.url(), title: tab.title, snapshot: text === "dialog" ? "" : text, ...(dialog ? { dialog } : {}), ...base() };
}

/**
 * Play a page timeline with Playwright's mouse and keyboard, and a pen through CDP: each event waits for its at_ms.
 * Whatever is still held when it ends or fails is released, so no key, button or pen stays down.
 */
async function play(page: Page, events: WebTimelineEvent[], timeout: number): Promise<void> {
  const keys = new Set<string>(), buttons = new Set<"left" | "right" | "middle">();
  let cdp: Awaited<ReturnType<BrowserContext["newCDPSession"]>> | undefined, pen: { x: number; y: number } | undefined;
  const started = performance.now();
  let penDown = false;
  const penEvent = async (type: "mousePressed" | "mouseMoved" | "mouseReleased", event: WebTimelineEvent) => {
    if (!cdp) {
      try { cdp = await page.context().newCDPSession(page); }
      catch { throw new Error("Pen input needs a Chromium browser such as Chrome or Edge. Nothing more was sent."); }
    }
    pen = { x: event.x ?? pen?.x ?? 0, y: event.y ?? pen?.y ?? 0 };
    // A pen in contact presses the left button with its pressure; a hovering pen moves with no button.
    const touching = type === "mousePressed" || type === "mouseMoved" && penDown;
    await cdp.send("Input.dispatchMouseEvent", { type, ...pen, button: type === "mouseMoved" && !penDown ? "none" : "left", buttons: touching ? 1 : 0,
      clickCount: type === "mouseMoved" ? 0 : 1, pointerType: "pen", force: touching ? event.pressure ?? 0.5 : 0, tiltX: event.tilt_x ?? 0, tiltY: event.tilt_y ?? 0 });
  };
  try {
    for (const event of events) {
      const wait = started + event.at_ms - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      switch (event.type) {
        case "key_down": await page.keyboard.down(event.key!); keys.add(event.key!); break;
        case "key_up": await page.keyboard.up(event.key!); keys.delete(event.key!); break;
        case "button_down": await page.mouse.down({ button: event.button ?? "left", clickCount: event.click_count }); buttons.add(event.button ?? "left"); break;
        case "button_up": await page.mouse.up({ button: event.button ?? "left", clickCount: event.click_count }); buttons.delete(event.button ?? "left"); break;
        case "move": {
          let { x, y } = event as { x: number; y: number };
          if (event.target) {
            const element = locate(page, event.target);
            await element.scrollIntoViewIfNeeded({ timeout });
            const box = await element.boundingBox({ timeout });
            if (!box) throw new Error("The target has no place on the page. Nothing more was sent.");
            x = box.x + box.width / 2; y = box.y + box.height / 2;
          }
          await page.mouse.move(x, y, { steps: event.steps });
          break;
        }
        case "wheel": await page.mouse.wheel(event.dx ?? 0, event.dy ?? 0); break;
        case "pen_down": await penEvent("mousePressed", event); penDown = true; break;
        case "pen_move": await penEvent("mouseMoved", event); break;
        case "pen_up": await penEvent("mouseReleased", event); penDown = false; break;
      }
    }
  } finally {
    for (const button of buttons) await page.mouse.up({ button }).catch(() => {});
    for (const key of [...keys].reverse()) await page.keyboard.up(key).catch(() => {});
    if (penDown && cdp && pen) await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...pen, button: "left", buttons: 0, clickCount: 1, pointerType: "pen" }).catch(() => {});
    await cdp?.detach().catch(() => {});
  }
}

function throwPageActionUncertain(error: unknown): never {
  const failure = new Error(error instanceof Error ? error.message : String(error));
  failure.name = "ActionOutcomeUnknown";
  throw failure;
}

function snapshotAfterAction(evaluation?: WebEvaluation) {
  // Snapshot failure cannot confirm refusal after an action has already run.
  return snapshot({}, evaluation).catch(throwPageActionUncertain);
}

async function act(action: WebAction & { frameId?: string; wheelRevision?:string; senseProof?:string }) {
  if (action.wheelRevision !== undefined) {
    pageFrame=undefined;
    const tab=current(), [move,wheel]=action.events??[];
    const valid=()=>!!action.wheelRevision && action.wheelRevision===flowRevision() && tab===active;
    if (!valid() || action.action!=="timeline" || action.events?.length!==2 || move?.type!=="move" || move.target ||
        move.x===undefined || move.y===undefined || wheel?.type!=="wheel" || !!wheel.dx===!!wheel.dy || await pageBlocked(tab) || !valid())
      throw Error("Preview or page changed; no wheel input sent.");
    try {
      await tab.page.mouse.move(move.x,move.y);
      if (!valid() || await pageBlocked(tab) || !valid()) throw Error("Interrupted after positioning the pointer.");
      await tab.page.mouse.wheel(wheel.dx??0,wheel.dy??0);
      if(!valid())throw Error("Page changed during wheel input.");
    } catch (error) { throwPageActionUncertain(error); }
    return snapshotAfterAction();
  }
  if (action.frameId !== undefined) return clickPageFrame(action);
  // Arbitrary page code and other input can change what a previous image shows.
  if (action.action !== "wait" && action.action !== "wait_load" && action.action !== "wait_download") pageFrame = undefined;
  const timeout = action.timeout_ms ?? (["navigate", "back", "forward", "reload", "new_tab", "wait_load", "wait_download", "upload", "evaluate"].includes(action.action) ? 30_000 : 5_000);
  switch (action.action) {
    case "new_tab": {
      creating = true;
      const page = await context!.newPage().catch(throwPageActionUncertain).finally(() => { creating = false; });
      active = adopt(page);
      note(`${active.id}: new tab opened and made active`);
      if (action.url) await page.goto(action.url, { waitUntil: "domcontentloaded", timeout }).catch(throwPageActionUncertain);
      return snapshotAfterAction();
    }
    case "switch_tab": {
      const tab = byId(action.tab!);
      active = tab;
      await tab.page.bringToFront().catch(throwPageActionUncertain);
      return snapshotAfterAction();
    }
    case "close_tab": {
      const tab = action.tab ? byId(action.tab) : current();
      if (tabs.length === 1) throw new Error("This is the last tab; closing it would close the browser. Close the computer session instead. Nothing was sent.");
      await tab.page.close().catch(throwPageActionUncertain);
      return snapshotAfterAction();
    }
    case "wait_download": {
      const record = downloadOf(action.download);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), timeout); });
      // Waiting has no side effect: an unfinished download is reported in the snapshot, not as an uncertain action.
      if (await Promise.race([record.done, late]) === "late") note(`${record.info.id}: still ${record.info.state} after ${timeout} ms`);
      clearTimeout(timer);
      return snapshotAfterAction();
    }
    case "cancel_download": {
      const record = downloadOf(action.download);
      if (record.info.state !== "in_progress") throw new Error(`Download ${record.info.id} is already ${record.info.state}. Nothing was sent.`);
      await record.download.cancel().catch(throwPageActionUncertain);
      await record.done.catch(throwPageActionUncertain);
      return snapshotAfterAction();
    }
    case "evaluate": {
      const tab = current(), page = idle(tab);
      // Resolve the element first: a missing or ambiguous target is a refusal, because no page code has run yet.
      const element = action.target ? await locate(page, action.target).elementHandle({ timeout: Math.min(timeout, 5_000) }).catch((error: Error) => {
        throw new Error(`The evaluate target did not resolve to one element; nothing ran. ${error.message}`);
      }) : undefined;
      // Evaluate the source in the page; if it yields a function, call it with the target element (or nothing).
      // Playwright serializes these callbacks by source text, so each must be self-contained.
      const run = element
        ? element.evaluate((el, source) => { const value = (0, eval)(source); return typeof value === "function" ? value(el) : value; }, action.expression!)
          .finally(() => element.dispose())
        : page.evaluate(source => { const value = (0, eval)(source); return typeof value === "function" ? value() : value; }, action.expression!);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`evaluate did not finish within ${timeout} ms; it may still be running in the page.`), { name: "TimeoutError" })), timeout); });
      let evaluation: WebEvaluation;
      try {
        const settled = await untilDialog(tab, Promise.race([run, late]));
        if (settled === "dialog") evaluation = { error: "The code opened a dialog; it continues after the dialog is handled." };
        else {
          const json = JSON.stringify(settled) ?? "undefined";
          evaluation = json.length > 20_000 ? { value: json.slice(0, 20_000), truncated: true } : { value: json };
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        // Playwright locator timeouts and the overall time limit stay uncertain; an exception thrown by page code is its result.
        if (failure.name === "TimeoutError") throw failure;
        // Keep the page's own error line, without Playwright's call prefix and its internal stack frames.
        evaluation = { error: short(failure.message.split("\n")[0].replace(/^\w+\.evaluate: /, ""), 2000) };
      } finally { clearTimeout(timer); }
      return snapshotAfterAction(evaluation);
    }
    case "dialog": {
      const tab = current(), dialog = tab.dialog;
      if (!dialog) throw new Error(`No dialog is open in ${tab.id}. Nothing was sent.`);
      tab.dialog = undefined;
      await (action.accept ? dialog.accept(action.text) : dialog.dismiss()).catch(throwPageActionUncertain);
      note(`${tab.id}: ${dialog.type()} dialog ${action.accept ? "accepted" : "dismissed"}`);
      return snapshotAfterAction();
    }
  }
  const tab = current(), page = idle(tab);
  const target = action.target && locate(page, action.target);
  const run = async (): Promise<unknown> => {
    switch (action.action) {
      case "click": return target!.click({ button: action.button, clickCount: action.click_count, modifiers: action.modifiers, timeout });
      case "hover": return target!.hover({ modifiers: action.modifiers, timeout });
      case "fill": return target!.fill(action.text!, { timeout });
      case "type": return target ? target.pressSequentially(action.text!, { timeout }) : page.keyboard.type(action.text!);
      case "press": return target ? target.press(action.key!, { timeout }) : page.keyboard.press(action.key!);
      case "check": return target!.check({ timeout });
      case "uncheck": return target!.uncheck({ timeout });
      case "select": return target!.selectOption(action.values!, { timeout });
      case "focus": return target!.focus({ timeout });
      case "scroll":
        if (target) await target.hover({ timeout });
        return page.mouse.wheel(action.delta_x ?? 0, action.delta_y ?? 0);
      case "wait": return target!.waitFor({ state: action.state as "visible", timeout });
      case "wait_load": return page.waitForLoadState(action.state as "load", { timeout });
      case "navigate": return page.goto(action.url!, { waitUntil: "domcontentloaded", timeout });
      case "back": case "forward": {
        const { response, restored } = await traverse(page, action.action, timeout);
        if (restored) { note(`${tab.id}: ${action.action} restored ${page.url()} from the back-forward cache`); return undefined; }
        if (response === null) note(`${tab.id}: ${action.action} made no new document request (no history entry or a same-document navigation)`);
        return response;
      }
      case "reload": return page.reload({ waitUntil: "domcontentloaded", timeout });
      case "timeline": return play(page, action.events!, timeout);
      case "upload": {
        if (!action.chooser) return target!.setInputFiles(action.files!, { timeout });
        // Intercepting the chooser keeps the native file dialog closed; the page receives the files as if picked there.
        const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout }), target!.click({ timeout })]);
        return chooser.setFiles(action.files!, { timeout });
      }
    }
  };
  const operation = untilDialog(tab, run());
  // Playwright may fail after dispatch, for example on a later timeline event or a failed check postcondition.
  const completion = await (action.action === "wait" || action.action === "wait_load" ? operation : operation.catch(throwPageActionUncertain));
  if (completion === "dialog") note(`${tab.id}: ${action.action} is waiting for the dialog; it may finish after the dialog is handled`);
  return snapshotAfterAction();
}

/** Sample conditions once in the active tab. Reads only: no input, no waiting for actionability. */
async function check({ conditions }: { conditions: UiCondition[] }): Promise<ConditionResult[]> {
  const tab = current();
  if (tab.dialog) return conditions.map((_, index) => ({ index, verdict: "unknown" as const, reason: `A ${tab.dialog!.type()} dialog is open in ${tab.id}.` }));
  const page = tab.page;
  return Promise.all(conditions.map(async (condition, index): Promise<ConditionResult> => {
    try {
      // Like toMatchAriaSnapshot, on the target or on the whole page; matched by the same port as native windows.
      if (condition.aria !== undefined) {
        const received = await (condition.target ? locate(page, condition.target as WebTarget) : page.locator("body")).ariaSnapshot({ timeout: 1000 });
        return matchesAriaTemplate(ariaTreeFromYaml(received), condition.aria) ? { index, verdict: "satisfied", observed: "matches" }
          : { index, verdict: "unsatisfied", observed: short(received, 4000) };
      }
      if (!condition.target) {
        const observed = condition.title !== undefined ? await page.title() : page.url();
        const ok = condition.title !== undefined ? observed === condition.title : observed.includes(condition.url_contains!);
        return { index, verdict: ok ? "satisfied" : "unsatisfied", observed };
      }
      const locator = locate(page, condition.target as WebTarget);
      const count = await locator.count();
      if (condition.count !== undefined) return { index, verdict: count === condition.count ? "satisfied" : "unsatisfied", observed: `${count} match(es)` };
      if (condition.is === "absent") return { index, verdict: count === 0 ? "satisfied" : "unsatisfied", observed: `${count} match(es)` };
      if (condition.is === "hidden" && count === 0) return { index, verdict: "satisfied", observed: "no match" };
      if (count === 0) return { index, verdict: "unsatisfied", observed: "no match" };
      if (count > 1) return { index, verdict: "unknown", reason: `${count} elements match; narrow the target.` };
      const flag = async (read: () => Promise<boolean>, want: boolean): Promise<ConditionResult> => {
        const value = await read();
        return { index, verdict: value === want ? "satisfied" : "unsatisfied", observed: String(value) };
      };
      switch (condition.is) {
        case "exists": return { index, verdict: "satisfied", observed: "1 match" };
        case "visible": return flag(() => locator.isVisible(), true);
        case "hidden": return flag(() => locator.isVisible(), false);
        case "enabled": return flag(() => locator.isEnabled({ timeout: 1000 }), true);
        case "disabled": return flag(() => locator.isEnabled({ timeout: 1000 }), false);
        case "checked": return flag(() => locator.isChecked({ timeout: 1000 }), true);
        case "unchecked": return flag(() => locator.isChecked({ timeout: 1000 }), false);
        case "selected": return flag(() => locator.evaluate(el => (el as HTMLOptionElement).selected === true || el.getAttribute("aria-selected") === "true"), true);
        case "focused": return flag(() => locator.evaluate(el => el === el.ownerDocument.activeElement), true);
      }
      // Form fields compare their value; other elements their visible text.
      const observed = await locator.evaluate(el => "value" in el && typeof (el as HTMLInputElement).value === "string" && el.tagName !== "BUTTON"
        ? (el as HTMLInputElement).value : (el as HTMLElement).innerText ?? el.textContent ?? "");
      const ok = condition.value !== undefined ? observed.trim() === condition.value : observed.includes(condition.contains!);
      return { index, verdict: ok ? "satisfied" : "unsatisfied", observed: short(observed, 500) };
    } catch (error) {
      return { index, verdict: "unknown", reason: short(error instanceof Error ? error.message.split("\n")[0] : String(error), 300) };
    }
  }));
}
/** A missing locator is not permission to click pixels. Only a single visible drawing surface with no
 * other controls, frames, editable fields, or modal content can offer an explicitly scoped visual route. */
async function routeProbe(args: PageOfferRequest): Promise<Offer> {
  const blocked = (reason:string):Offer => ({kind:"blocked",reason});
  const tab = current(), page=tab.page;
  const live=()=>!!args.revision && tab===active && flowRevision()===args.revision && page.frames().length===1;
  if(!live() || await pageBlocked(tab))return blocked("blocked-context");
  const locator=page.getByRole(args.role,{name:args.label,exact:true,includeHidden:true});
  const n=await locator.count();
  if(!n){
    const painted=args.role==="button" && await page.evaluate(()=>{
      const canvases=document.querySelectorAll("canvas");
      if(canvases.length!==1||document.querySelector('button,input,textarea,select,a[href],iframe,object,embed,[role],[contenteditable],[tabindex]'))return false;
      const c=canvases[0],b=c.getBoundingClientRect();
      return b.width>=24 && b.height>=24 && getComputedStyle(c).visibility==="visible" &&
        document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)===c;
    });
    return painted&&live() ? {kind:"painted"} : blocked("no-safe-control");
  }
  if(n!==1)return blocked("ambiguous");
  if(!await locator.isVisible() || !await locator.isEnabled({timeout:700}))return blocked("unavailable");
  const valid=await locator.evaluate((el,role)=>{
    if(!el.isConnected || el.closest('[inert],[hidden],[aria-disabled="true"],[aria-hidden="true"],dialog,[role="dialog"],a[href]'))return false;
    if(role==="button")return el instanceof HTMLButtonElement && !el.disabled && !el.form && !el.hasAttribute('formaction');
    return (el instanceof HTMLTextAreaElement||el instanceof HTMLInputElement&&el.type==="text") &&
      !el.readOnly && !/password|one-time-code|cc-|webauthn/i.test(el.autocomplete);
  },args.role,{timeout:700});
  if(!valid||!live())return blocked("unsupported-control");
  const snapshot=await locator.ariaSnapshot({mode:"ai",depth:1,timeout:700});
  const ref=snapshot.split("\n",1)[0]?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1];
  if(!ref||!live()||await pageBlocked(tab))return blocked("no-bound-ref");
  const concrete=await page.getByRef(ref).elementHandles();
  try {
    if(concrete.length!==1||!await locator.evaluate((el,original)=>el===original,concrete[0],{timeout:700})||!live())return blocked("target-replaced");
    if (args.expect && args.role==="button") {
      const test = await untilDialog(tab,check({conditions:[{target:{test_id:args.expect.test_id,exact:true},value:args.expect.value}]}));
      if(test==="dialog" || test[0]?.verdict!=="unsatisfied" || !live())return blocked("ambiguous-or-already-applied");
    }
    return {kind:"control",ref};
  } finally { await Promise.allSettled(concrete.map(h=>h.dispose())); }
}

// The weak node registry is only a veto. It never returns a selector, live
// handle or coordinate; every dispatch still resolves a fresh exact locator.
const workflowKey=`pi-workflow-${randomUUID()}`;
async function workflowProbe({revision,surface}:{revision:string;surface:WorkflowSurface},guard?:WorkflowGuard,
    verify=false,element?:import("playwright-core").ElementHandle){
  const tab=current(),page=tab.page;
  const live=()=>!!revision && flowRevision()===revision && active===tab && tabs.length===1 && !tab.opener && page.frames().length===1;
  if(!live() || await pageBlocked(tab) || !live())return "";
  // Check even later controls up front, including accessible-name aliases
  // (e.g. an aria-labelledby duplicate not visible in the literal text).
  if(!guard){
    const probes=surface.buttons.map(name=>page.getByRole("button",{name,exact:true,includeHidden:true}).count());
    if(surface.field)probes.push(page.getByRole("textbox",{name:surface.field,exact:true,includeHidden:true}).count());
    const counts=await untilDialog(tab,Promise.all(probes));
    if(counts==="dialog" || counts.some(n=>n!==1) || !live())return "";
  }
  const proof=await untilDialog(tab,page.evaluate(({key,nonce,s,g,checkOnly,node})=>{
    if(document.visibilityState!=="visible" || document.querySelector('iframe,object,embed,dialog[open],[aria-modal=true],input[type=password],input[type=file],input[autocomplete="one-time-code"]'))return;
    const slots=window as unknown as Record<symbol,{nonce:string;next:number;ids:WeakMap<Element,number>}|undefined>;
    const slot=Symbol.for(key),cache=slots[slot]??= {nonce,next:0,ids:new WeakMap<Element,number>()};
    const ids:number[]=[];
    // Method syntax keeps tsx's module-scoped __name helper out of the page.
    const guard={safe(el:Element){
      if(!el.isConnected || el.closest('form,label,a,[hidden],[inert],[contenteditable],[aria-hidden="true"],[role="dialog"],[role="alertdialog"]'))return false;
      const b=el.getBoundingClientRect();
      if(b.width<4 || b.height<4 || b.x<0 || b.y<0 || b.right>innerWidth || b.bottom>innerHeight || document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)!==el)return false;
      for(let v:Element|null=el;v;v=v.parentElement){const style=getComputedStyle(v);if(style.visibility!=="visible" || Number(style.opacity)!==1)return false;}
      if(!cache.ids.has(el))cache.ids.set(el,++cache.next);
      ids.push(cache.ids.get(el)!);return true;
    }};
    const results=Array.from(document.querySelectorAll('[data-testid]')).filter(e=>e.getAttribute('data-testid')===s.status);
    const result=results[0];
    if(results.length!==1 || !(result instanceof HTMLElement) || !['SPAN','P','DIV','OUTPUT'].includes(result.tagName) || result.childElementCount ||
       !guard.safe(result) || result.innerText!==result.textContent || (!checkOnly && result.innerText!==(g?.before??s.initial)))return;
    const controls:Element[]=[];
    if(s.field){
      const fs=Array.from(document.querySelectorAll('input,textarea,[role=textbox]')).filter(f=>f.getAttribute('aria-label')===s.field);
      const field=fs[0];
      if(fs.length!==1 || !(field instanceof HTMLInputElement) || field.type!=="text" || field.readOnly || field.disabled || field.form ||
        field.hasAttribute('role') || field.hasAttribute('list') || field.hasAttribute('aria-labelledby') || !['','off'].includes(field.autocomplete) || !guard.safe(field) ||
        field.value!==(!g || (!checkOnly && g.index===0)?"":g.query))return;
      controls.push(field);
    }
    const all=Array.from(document.querySelectorAll('button,[role=button],input[type=submit],input[type=button]'));
    for(const label of s.buttons){
      const matches=all.filter(el=>el.textContent?.trim()===label || el.getAttribute('aria-label')===label || el.getAttribute('value')===label);
      const b=matches[0];
      if(matches.length!==1 || !(b instanceof HTMLButtonElement) || b.type!=="button" || b.form || b.hasAttribute('formaction') || b.childElementCount ||
        (!g && label===s.buttons[0] && b.matches(':disabled,[aria-disabled=true]')) ||
        b.innerText!==label || b.hasAttribute('aria-labelledby') || b.hasAttribute('role') || b.hasAttribute('popovertarget') ||
        (b.hasAttribute('aria-label') && b.getAttribute('aria-label')!==label) || !guard.safe(b))return;
      controls.push(b);
    }
    if(node && (!g || !(node instanceof Element) || controls[g.index]!==node || node.matches(':disabled,[aria-disabled=true]')))return;
    return [cache.nonce,ids,location.href,document.title,performance.timeOrigin];
  },{key:workflowKey,nonce:randomUUID(),s:surface,g:guard,checkOnly:verify,node:element}));
  return proof && proof!=="dialog" && live()?createHash("sha256").update(JSON.stringify([revision,proof])).digest("hex"):"";
}

/** One read-only probe or one guarded dispatch. No plan, polling loop or automatic retry lives in this worker. */
async function flow(tick: FlowTick, signal: AbortSignal): Promise<FlowReply> {
  const { revision, phase, step } = tick;
  const deadline = performance.now() + tick.budget;
  const stop = (reason: string): FlowReply => ({ state: "stop", reason });
  const changed = () => signal.aborted || performance.now() >= deadline || !revision || revision !== flowRevision();
  if (changed()) return stop("Tab, document or permission changed.");
  const tab = current(), page = tab.page;
  const blocked = async () => changed() || await pageBlocked(tab) || changed();
  let attempted = false;
  try {
    const binding=step.workflow;
    if (!binding && await blocked()) return stop("Page hidden, changed or blocked by a dialog.");
    if(binding && (await workflowProbe({revision,surface:binding},binding,phase==="verify")!==binding.proof || changed()))
      return stop("Workflow controls, status or document changed.");
    const ahead=tick.ahead;
    if(ahead && (phase!=="verify" || !binding))return stop("Unexpected lookahead.");
    const conditions = phase === "verify" ? [step.expect] : [...step.before, step.expect];
    // check() runs read-only locator predicates concurrently. No next action
    // enters this request. Re-check the workflow identity on every later tick.
    const sampled=await untilDialog(tab,check({conditions:ahead?[...conditions,...ahead.before,ahead.expect]:conditions}));
    if (sampled === "dialog" || changed()) return stop("Tab, document or dialog changed.");
    if (sampled.some(c => c.verdict === "unknown")) return stop("Ambiguous target or unreadable condition.");
    const sample=ahead?sampled.slice(0,conditions.length):sampled;
    const satisfied = sample.at(-1)?.verdict === "satisfied";
    if(binding && satisfied && sample.at(-1)?.observed!==step.expect.value)return stop("Not an exact workflow result.");
    if (phase === "verify") {
      if(!satisfied)return {state:"pending"};
      if(!ahead)return {state:"matched"};
      const next=sampled.slice(conditions.length);
      const nextSatisfied=next.length===ahead.before.length+1 && next.at(-1)?.verdict==="unsatisfied" &&
        ahead.before.every((c,i)=>next[i].verdict==="satisfied" && (c.value===undefined || next[i].observed===c.value));
      return {state:"matched",nextSatisfied};
    }
    if (satisfied) return stop("Expected state already present before dispatch; no input sent for this step.");
    if (sample.slice(0, -1).some(c => c.verdict !== "satisfied"))
      return phase === "send" ? stop("Precondition changed before dispatch.") : { state: "pending" };
    if (phase === "ready") return { state: "matched" };
    const action = step.action;
    if (phase !== "send" || !action?.target || !["fill", "click", "press"].includes(action.action) ||
        (action.action === "press" && action.key !== "Enter")) return stop("Unsupported input.");
    // Bind one concrete element, not a locator which could resolve anew on a replacement document.
    const elements = await untilDialog(tab, locate(page, action.target).elementHandles());
    if (elements === "dialog") return stop("Dialog before dispatch.");
    try {
      if (elements.length !== 1) return stop("Target lost or ambiguous before dispatch.");
      const element = elements[0];
      if (step.routeRef) {
        const bound=await untilDialog(tab,page.getByRef(step.routeRef).elementHandles());
        if(bound==="dialog")return stop("Dialog before routed dispatch.");
        try {
          if (action.action!=="click" || bound.length!==1 || page.frames().length!==1 ||
              await untilDialog(tab,element.evaluate((el,original)=>el===original && el instanceof HTMLButtonElement && el.isConnected &&
                !el.disabled && !el.form && !el.hasAttribute('formaction') && !el.closest('[inert],[hidden],[aria-disabled="true"],a[href]'),bound[0]))!==true)
            return stop("Routed control identity or capability changed.");
        }finally{await Promise.allSettled(bound.map(h=>h.dispose()));}
      }
      const sensitive = await untilDialog(tab, element.evaluate(el => !(el instanceof Element) || !el.isConnected ||
        !!el.closest('input[type="password" i],input[type="file" i],[autocomplete="one-time-code" i],[autocomplete^="cc-" i]')));
      if (sensitive !== false || await blocked()) return stop("Sensitive control, dialog or changed page.");
      if(binding && (await workflowProbe({revision,surface:binding},binding,false,element)!==binding.proof || changed()))
        return stop("Workflow target changed at dispatch.");
      const timeout = Math.min(1000, Math.floor(deadline - performance.now()));
      if (changed() || timeout < 1) return stop("Stopped before dispatch.");
      pageFrame = undefined;
      attempted = true;
      const result = await untilDialog(tab, action.action === "fill" ? element.fill(action.text!, { timeout }) :
        action.action === "press" ? element.press("Enter", { timeout }) : element.click({ timeout }));
      if (result === "dialog" || changed()) return { state: "unknown", reason: "Page changed during input; inspect it before deciding." };
      return { state: "sent" };
    } finally { await Promise.allSettled(elements.map(element => element.dispose())); }
  } catch {
    return attempted ? { state: "unknown", reason: "Input may have reached the target." } : stop("Target could not be checked.");
  }
}

/** The page's viewport size in device pixels and the scroll, DPR and zoom behind it, measured in the main frame. */
async function measure(page: Page): Promise<PageGeometry & { zoom: number }> {
  return page.evaluate(() => ({ dpr: devicePixelRatio, scrollX, scrollY, innerWidth, innerHeight, zoom: visualViewport?.scale ?? 1 }));
}
/**
 * Headful Chrome shrinks the visible window while it takes a screenshot with a clip or a scale of its own (an element,
 * or `scale: "css"`), so the human sees a flash. A plain viewport screenshot does not; this takes one and describes
 * how the host derives the wanted image from it (see web-capture.ts). It returns undefined when that would not be
 * exact or the element cannot be resolved quickly (pinch-zoomed or scrolling page, element not wholly in view, no
 * such element): the caller then takes the ordinary screenshot, which also reports the real error.
 */
async function plainShot(page: Page, element?: Locator): Promise<{ png: Buffer; derive: Derive } | undefined> {
  try {
    let box: CssBox | undefined;
    if (element) {
      await element.scrollIntoViewIfNeeded({ timeout: 2_000 });
      box = await element.boundingBox({ timeout: 2_000 }) ?? undefined;
      if (!box) return undefined;
    }
    const before = await measure(page);
    const png = await page.screenshot({ timeout: 10_000 });
    const after = await measure(page);
    const geometry: PageGeometry = { dpr: before.dpr, scrollX: before.scrollX, scrollY: before.scrollY, innerWidth: before.innerWidth, innerHeight: before.innerHeight };
    const settled = before.zoom === 1 && JSON.stringify(before) === JSON.stringify(after);
    const image = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    if (!settled || !matchesViewport(image, geometry) || (box && !elementRect(box, geometry, image))) return undefined;
    return { png, derive: { geometry, ...(box ? { box } : {}) } };
  } catch { return undefined; }
}

interface FrameGeometry extends PageGeometry { zoom: number; visualX: number; visualY: number; revision: number; documentTime: number }

/** A scroll/resize revision also catches nested scroll areas and a change that returns to its original geometry. */
function readFrameGeometry(page: Page, bindSurface=false): Promise<FrameGeometry[]> {
  return Promise.all(page.frames().map(frame => frame.evaluate(({key,bind}) => {
    const slot = Symbol.for(key);
    const slots = window as unknown as Record<symbol, { revision: number; surface?:WeakSet<Element> } | undefined>;
    const visual = visualViewport;
    let tracker = slots[slot];
    if (!tracker) {
      // Playwright serializes this callback; a separately named arrow can pick up tsx's outer __name helper.
      const state = {
        revision: 0,
        changed(event: Event) { if (event.isTrusted) state.revision++; },
      };
      window.addEventListener("scroll", state.changed, true);
      window.addEventListener("resize", state.changed);
      document.addEventListener("visibilitychange", state.changed);
      visual?.addEventListener("scroll", state.changed);
      visual?.addEventListener("resize", state.changed);
      tracker = slots[slot] = state;
    }
    // A pixel-identical replacement canvas is still a different input target.
    // Keep only a weak identity, never a DOM reference outside the document.
    if(bind){
      const surfaces=document.querySelectorAll("canvas");
      tracker.surface=new WeakSet(surfaces.length===1?[surfaces[0]]:[]);
    }
    return { dpr: devicePixelRatio, scrollX, scrollY, innerWidth, innerHeight, zoom: visual?.scale ?? 1,
      visualX: visual?.offsetLeft ?? 0, visualY: visual?.offsetTop ?? 0, revision: tracker.revision, documentTime: performance.timeOrigin };
  }, {key:frameTrackerKey,bind:bindSurface && frame===page.mainFrame()})));
}

// Safety metadata only. Neither selectors nor DOM text decide a visual action.
async function pageBlocked(tab: Tab) {
  return await untilDialog(tab, tab.page.evaluate(() =>
    document.visibilityState !== "visible" || Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]'))
      .some(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"))) !== false;
}

async function verifiedPageDraft(args: PageDraft, signal: AbortSignal): Promise<PageDraftResult> {
  const tab = current();
  const live = () => !!args.revision && args.revision === flowRevision() && tab === active;
  pageFrame = undefined;
  // A JS dialog can win the race while a Playwright evaluation is still pending. Retire its
  // continuation even if someone dismisses the dialog immediately after this call returns.
  const interrupted = new AbortController();
  const result = await untilDialog(tab, pageDraft(tab.page, args, AbortSignal.any([signal, interrupted.signal]), live, () => pageBlocked(tab)));
  if (result !== "dialog") return result;
  interrupted.abort();
  return { outcome: "unknown", attempted: args.action === "auto", delivered: false, samples: 0,
    reason: "A dialog interrupted the page operation. Never replay." };
}

// For an explicitly monitored, unscrolled disposable Chromium page only. Use
// the existing Playwright connection, not a browser port, profile or new tab.
// Browser sessions detach automatically when their page closes. Do not mix PNG
// encoders within a frame chain; a failed acquisition invalidates the plan.
const viewportPeers=new WeakMap<Page,Awaited<ReturnType<BrowserContext["newCDPSession"]>>>();
async function guardedViewport(tab:Tab,view:FrameGeometry,timeout:number):Promise<Buffer>{
  const page=tab.page;
  if(!profile || attached || !context || context!==page.context() || !flowRevision() || tab!==active ||
     view.scrollX || view.scrollY || view.zoom!==1 || view.visualX || view.visualY)throw Error("No eligible viewport");
  const stop=performance.now()+timeout;
  const current=()=>tab===active && !tab.dialog && !page.isClosed() && performance.now()<stop;
  const acquire=async()=>{
    let peer=viewportPeers.get(page);
    if(!peer){peer=await page.context().newCDPSession(page);viewportPeers.set(page,peer);}
    if(!current())throw Error("Viewport expired");
    const {visualViewport:v}=await peer.send("Page.getLayoutMetrics");
    if(!current() || v.pageX!==0 || v.pageY!==0 || v.scale!==1)throw Error("Viewport shifted");
    // As for Playwright viewport screenshots, clip to the CSS viewport. At a
    // fractional DPR the compositor surface alone may be one device pixel wider.
    const clip={x:0,y:0,width:view.innerWidth,height:view.innerHeight,scale:1};
    const {data}=await peer.send("Page.captureScreenshot",{format:"png",clip,captureBeyondViewport:false,optimizeForSpeed:true});
    if(!current() || data.length>Math.ceil(16*1024*1024/3)*4)throw Error("Invalid viewport image");
    const png=Buffer.from(data,"base64");
    if(png.length<24 || !png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw Error("Not a PNG");
    return png;
  };
  let timer:NodeJS.Timeout|undefined;
  try{return await Promise.race([acquire(),new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(Error("Viewport capture timed out")),timeout);timer.unref();
  })]);}finally{clearTimeout(timer);}
}

async function capturePageFrame({senseCapable=false,streamViewport=false}:{senseCapable?:boolean;streamViewport?:boolean}={}) {
  pageFrame = undefined;
  const flow = flowRevision();
  const tab = current(), page = idle(tab);
  const revision = tab.frameRevision;
  const before = await readFrameGeometry(page,!!flow && senseCapable);
  // A plain device-pixel screenshot avoids the visible flash from Playwright's CSS-scale or clipped captures.
  const direct=streamViewport && senseCapable && !!flow && before.length===1 && !before[0].scrollX && !before[0].scrollY &&
    page.context().browser()?.browserType().name()==="chromium";
  const png = direct ? await guardedViewport(tab,before[0],3000) : await page.screenshot({ timeout: 10_000 });
  const capturedAt = performance.now();
  const after = await readFrameGeometry(page);
  const raw = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  const viewport = before[0];
  if (active !== tab || tab.frameRevision !== revision || !viewport || viewport.zoom !== 1 || viewport.visualX !== 0 || viewport.visualY !== 0 ||
      !matchesViewport(raw, viewport) || JSON.stringify(before) !== JSON.stringify(after))
    throw Error("Could not establish a stable browser viewport. Read the window with page-image again.");
  const frame = { id: randomUUID(), ...pageImageSize(raw) };
  const revisionForFlow = flow && flow === flowRevision() ? flow : undefined;
  pageFrame = { frame, tab, geometry: before, origin:frame.id, revision:revisionForFlow, capturedAt,streamViewport:direct,
    ...(senseCapable && revisionForFlow && png.length<=16*1024*1024?{originalPng:pngFingerprint(png)}:{}) };
  return { frame, png: png.toString("base64"), url: page.url(), title: tab.title, visual: !!revisionForFlow };
}

async function bareCanvas(tab:Tab,point:{x:number;y:number},original=false) {
  return await untilDialog(tab,tab.page.evaluate(({x,y,key})=>{
    const targets=document.querySelectorAll("canvas");
    const slots=window as unknown as Record<symbol,{surface?:WeakSet<Element>}|undefined>;
    return targets.length===1 && document.elementFromPoint(x,y)===targets[0] &&
      (!key || (slots[Symbol.for(key)]?.surface?.has(targets[0])===true && !targets[0].closest('form,label,a,[inert],[aria-disabled="true"]'))) &&
      !document.querySelector('button,input,textarea,select,a[href],iframe,object,embed,[role],[contenteditable],[tabindex]');
  },{...point,key:original?frameTrackerKey:""}))===true;
}

/** Check the exact capture immediately before any mouse or keyboard input, on the browser worker. */
async function clickPageFrame(action: WebAction & { frameId?: string; senseProof?:string }, visual?: AbortSignal, relocated = false, routed = false, preview = false, senseSignal?:AbortSignal) {
  const frame = pageFrame, tab = active;
  const stale = () => Error('This page-image frame is no longer current for this browser tab. Read the window with page-image again. Nothing was sent.');
  if (!frame || frame.spent || frame.frame.id !== action.frameId || !tab || frame.tab !== tab) throw stale();
  const move = action.events?.find(event => event.type === "move");
  if (action.action !== "timeline" || !move || move.target || move.x === undefined || move.y === undefined)
    throw Error("A page-image click needs an image point. Nothing was sent.");
  const point = framePoint({ x: move.x, y: move.y }, frame.frame, frame.geometry[0]);
  if (!point) throw Error(`Point is outside the ${frame.frame.width}x${frame.frame.height} page-image. Nothing was sent.`);
  const page = idle(tab);
  const geometry = await readFrameGeometry(page).catch(() => undefined);
  if (pageFrame !== frame || active !== tab || tab.dialog || JSON.stringify(geometry) !== JSON.stringify(frame.geometry)) {
    if (pageFrame === frame) pageFrame = undefined;
    throw stale();
  }
  if (frame.probe || action.senseProof || senseSignal) {
    // A background capture never replaces the original grant. Only the matching
    // final comparison can narrow it, once, to a plain click on an isolated canvas.
    const live=()=>!!senseSignal && !senseSignal.aborted && active===tab && pageFrame===frame && !tab.dialog &&
      !!frame.revision && frame.revision===flowRevision() && page.frames().length===1;
    if (!live() || !frame.originalPng || !frame.probe?.equal || frame.probe.id!==action.senseProof || visual || action.events?.length!==3 ||
        action.events[0]!==move || move.steps!==undefined || action.events[1].type!=="button_down" || action.events[2].type!=="button_up" ||
        action.events.some(e=>e.at_ms!==0 || (e.button && e.button!=="left") || (e.click_count && e.click_count!==1)) ||
        await pageBlocked(tab) || !await bareCanvas(tab,point,true) || !live())throw stale();
    const age=performance.now()-frame.probe.started;
    if(age>=250)throw Error(`The final comparison expired before dispatch (${Math.floor(age)} ms). Nothing was sent.`);
    frame.spent=true;
    try {
      // Moving can expose a menu or repaint the canvas. Recheck *after* hover,
      // before pressing. A failed check now is an uncertain partial dispatch.
      if(await untilDialog(tab,page.mouse.move(point.x,point.y))==="dialog" || !live())throw stale();
      const started=performance.now();
      const png=await untilDialog(tab,frame.streamViewport?guardedViewport(tab,frame.geometry[0],1000):page.screenshot({timeout:1000}));
      if(png==="dialog" || !live() || !frame.originalPng.equals(pngFingerprint(png)) ||
         JSON.stringify(await readFrameGeometry(page))!==JSON.stringify(frame.geometry) ||
         await pageBlocked(tab) || !await bareCanvas(tab,point,true) || !live() || performance.now()-started>=250)throw stale();
      pageFrame=undefined;
      if(await untilDialog(tab,play(page,action.events.slice(1),5000))==="dialog")throw stale();
      return await snapshot({});
    } catch {throwPageActionUncertain(Error("Guarded pointer input started, then interrupted or changed. Do not replay."));}
    finally{if(pageFrame===frame)pageFrame=undefined;}
  }
  if (visual) {
    if (routed && !await bareCanvas(tab,point)) return {state:"stop",reason:"Routed canvas is no longer alone or unobscured."};
    // A matching image is not sufficient: an invisible link or form could intercept the click.
    // Safety veto only. No page text, selector-derived coordinates or scripted input.
    if (preview && (!relocated || page.frames().length!==1 || await pageBlocked(tab) || await untilDialog(tab,page.evaluate(({x,y})=>{
      const hit=document.elementFromPoint(x,y);
      if(!hit || hit.closest('form,a,area,label,[contenteditable],[inert],[aria-disabled="true"],[aria-haspopup]'))return false;
      const target=hit.closest('button,canvas');
      if(!target || (target instanceof HTMLButtonElement && (target.type!=="button" || target.form || target.matches(':disabled'))))return false;
      if(target.tagName!=="CANVAS" && !(target instanceof HTMLButtonElement))return false;
      for(let e:Element|null=target;e;e=e.parentElement){
        const s=getComputedStyle(e);if(s.visibility!=="visible" || Number(s.opacity)!==1 || s.pointerEvents==="none")return false;
      }
      return true;
    },point))!==true))return {state:"stop",reason:"Preview no longer on an eligible surface."};
    if (visual.aborted || !frame.revision || flowRevision() !== frame.revision) throw stale();
    if (relocated && performance.now() - frame.capturedAt > 250)
      return { state:"stop", reason:"Relocated target expired before dispatch." };
    frame.spent = true; // Geometry may continue to anchor a visual flow, input authority may not.
  } else pageFrame = undefined;
  try {
    const events = action.events!.map(event => event === move ? { ...event, ...point } : event);
    if (await untilDialog(tab, play(page, events, 5000)) === "dialog")
      note(`${tab.id}: click is waiting for the dialog; it may finish after the dialog is handled`);
    if (visual) return visual.aborted || !frame.revision || flowRevision() !== frame.revision
      ? { state:"unknown", reason:"Tab or dialog changed during click." } : { state:"sent" };
    return await snapshot({});
  } catch (error) {
    throwPageActionUncertain(error);
  }
}

/** Each visual tick inherits the original page frame's tab, document and exact scroll/zoom geometry.
 * Only the most recent fresh frame may be clicked, once. No locator, page history or snapshot read. */
async function visualFrame(args: { origin:string; frameId?:string; point?:{ x:number; y:number }; relocated?:boolean; routed?:boolean; preview?:boolean; passive?:boolean;
    list?:"sample"|"wheel"|"settle";detents?:number;pulse_ms?:number;watch_pulse?:boolean }, signal: AbortSignal) {
  const prior = pageFrame;
  if(args.watch_pulse){
    if(!prior?.originalPng || !args.passive || prior.origin!==args.origin || prior.tab!==active || attached ||
       prior.spent || prior.list || args.list || args.point || args.frameId || args.pulse_ms!==undefined ||
       tabs.length!==1 || prior.tab.opener || prior.revision!==flowRevision())return {state:"stop" as const};
    prior.samplePulse=false;
    // An event during capture may arrive after the compositor took the shot.
    // Latch one bit for the next idle decision, not an unbounded event queue.
    return duringSample(prior.tab.page,signal,()=>sampleVisualFrame(args,signal),()=>{prior.samplePulse=true;});
  }
  return sampleVisualFrame(args,signal);
}

async function sampleVisualFrame(args:Parameters<typeof visualFrame>[0],signal:AbortSignal){
  const prior=pageFrame;
  const stop = () => ({ state:"stop", reason:"The page, viewport or visual frame changed." });
  if (!prior?.revision || prior.origin !== args.origin || prior.tab !== active || signal.aborted ||
      prior.revision !== flowRevision() || await pageBlocked(prior.tab) || signal.aborted) return stop();
  if(args.pulse_ms!==undefined){
    const ms=args.pulse_ms,tab=prior.tab,page=tab.page;
    if(!args.passive || !Number.isInteger(ms) || ms<1 || ms>500 || args.list || args.frameId || args.point ||
       attached || prior.list || prior.spent || prior.frame.id!==args.origin || !prior.originalPng || tabs.length!==1 || tab.opener)return stop();
    const live=()=>!tab.dialog && pageFrame===prior && prior.revision===flowRevision();
    const pulse=prior.samplePulse?"during":await idlePulse(page,tab.onDialog,live,ms,signal);
    prior.samplePulse=false;
    if(pulse==="lost" || signal.aborted || !live())return stop();
    return {pulse};
  }
  if(args.list){
    // Page geometry and hit testing are vetoes only. List content, registration
    // and stopping decisions come from screenshots, never DOM text or scrollTop.
    const tab=prior.tab,page=tab.page,view=prior.geometry[0];
    const valid=()=>!signal.aborted && tab===active && !tab.dialog && prior.revision===flowRevision() && tabs.length===1 && !tab.opener && page.frames().length===1;
    if(!valid() || prior.probe || prior.frame.id!==args.frameId || (prior.spent && !prior.list) || args.passive ||
      prior.geometry.length!==1 || args.preview || args.relocated || args.routed)return stop();
    if(args.list==="wheel"){
      if(prior.list!=="sample" || !args.point || !Number.isInteger(args.detents) || args.detents!<1 || args.detents!>5)return stop();
      const point=framePoint(args.point,prior.frame,view);
      if(!point)return stop();
      const safe=async()=>valid() && pageFrame===prior && !await pageBlocked(tab) &&
        JSON.stringify(await readFrameGeometry(page))===JSON.stringify(prior.geometry) &&
        await untilDialog(tab,page.evaluate(({x,y})=>{
          const hit=document.elementFromPoint(x,y);
          return !!hit && !hit.closest('input,textarea,select,option,iframe,object,video,audio,[contenteditable],[role=slider],[role=spinbutton],[inert],dialog');
        },point))===true && valid() && pageFrame===prior && performance.now()-prior.capturedAt<250;
      if(!await safe())return stop();
      prior.list="sent";
      try {
        if(await untilDialog(tab,page.mouse.move(point.x,point.y))==="dialog" || !await safe())return {state:"unknown"};
        if(await untilDialog(tab,page.mouse.wheel(0,args.detents!*100))==="dialog" || !valid())return {state:"unknown"};
        return {state:"sent"};
      }catch{return {state:"unknown"};}
    }
    if(args.point || args.detents!==undefined || (args.list==="settle" && prior.list!=="sent" && prior.list!=="settle"))return stop();
    const started=performance.now(),shot=await capturePageFrame(),next=pageFrame;
    if(!next || next.tab!==tab || !valid() || next.revision!==prior.revision || next.frame.width!==prior.frame.width ||
        next.frame.height!==prior.frame.height || next.geometry.length!==1 || await pageBlocked(tab) || !valid()) {pageFrame=undefined;return stop();}
    const geometry=next.geometry[0];
    const expected=args.list==="settle"?{...view,scrollY:geometry.scrollY,revision:geometry.revision}:view;
    if(JSON.stringify(expected)!==JSON.stringify(geometry)){pageFrame=undefined;return stop();}
    next.origin=args.origin;next.spent=true;next.list=args.list;next.capturedAt=started;
    return {frame:shot.frame,png:shot.png};
  }
  if(prior.list)return stop();
  if(args.passive){
    if(args.point || args.frameId || prior.spent || prior.frame.id!==args.origin || !prior.originalPng)return stop();
    const tab=prior.tab,view=JSON.stringify(prior.geometry);
    const live=()=>pageFrame===prior && !signal.aborted && active===tab && prior.revision===flowRevision();
    const same=async()=>{
      if(!live())return false;
      const [geometry,blocked]=await Promise.all([readFrameGeometry(tab.page),pageBlocked(tab)]);
      return live() && !blocked && JSON.stringify(geometry)===view;
    };
    if(!await same())return stop();
    // Date freshness from the start of screenshot acquisition, never from PNG
    // arrival. The host also enforces 250 ms on its full final sample round trip.
    const started=performance.now();
    const png=prior.streamViewport?await guardedViewport(tab,prior.geometry[0],3000):await tab.page.screenshot({timeout:3000});
    const size={width:png.readUInt32BE(16),height:png.readUInt32BE(20)};
    if(png.length>16*1024*1024 || !matchesViewport(size,prior.geometry[0]) || !await same() || pageFrame!==prior || signal.aborted ||
       prior.revision!==flowRevision() || active!==tab)return stop();
    const id=randomUUID(),equal=prior.originalPng.equals(pngFingerprint(png));
    prior.probe={id,started,equal};
    return {frame:{id,...pageImageSize(size)},...(equal?{identicalTo:prior.frame.id}:{png:png.toString("base64")})};
  }
  if(prior.probe)return stop();
  if (args.point) {
    if (!args.frameId || prior.frame.id !== args.frameId || prior.spent || args.frameId === args.origin) return stop();
    return clickPageFrame({ action:"timeline", frameId:args.frameId, events:[
      { type:"move", at_ms:0, x:args.point.x, y:args.point.y },
      { type:"button_down", at_ms:0, button:"left" }, { type:"button_up", at_ms:0, button:"left" },
    ] }, signal, args.relocated, args.routed, args.preview);
  }
  const shot = await capturePageFrame();
  const fresh = pageFrame;
  if (!fresh || signal.aborted || fresh.tab !== prior.tab || fresh.revision !== prior.revision ||
      JSON.stringify(fresh.geometry) !== JSON.stringify(prior.geometry) || await pageBlocked(prior.tab) ||
      prior.revision !== flowRevision() || pageFrame !== fresh) { pageFrame = undefined; return stop(); }
  fresh.origin = args.origin;
  return { frame:shot.frame, png:shot.png };
}

async function screenshot({ target, highlight, css, wheelRevision }: { target?: WebTarget; highlight?: boolean; css?: boolean; wheelRevision?:string }) {
  const tab = current(), page = idle(tab);
  const bound=async()=>{
    if(wheelRevision!==undefined && (!wheelRevision || !css || target || await pageBlocked(tab) || tab!==active || flowRevision()!==wheelRevision))
      throw Error("The wheel observation belongs to a changed page.");
  };
  if(wheelRevision!==undefined)await bound();
  let box;
  let png: Buffer;
  let derive: Derive | undefined;
  if (target && !highlight) {
    const plain = await plainShot(page, locate(page, target));
    if (plain) ({ png, derive } = plain);
    else png = await locate(page, target).screenshot({ timeout: 10_000 });
  } else if (target) {
    // Playwright's mask overlays the element in the screenshot only; the page itself is not modified.
    const element = locate(page, target);
    box = await element.boundingBox({ timeout: 10_000 });
    if (!box) throw new Error("The element is not visible, so it cannot be highlighted.");
    png = await page.screenshot({ timeout: 10_000, mask: [element], maskColor: "rgba(255, 0, 96, 0.35)" });
  // In CSS pixels a page point of an action is a pixel of the screenshot, so a pixel change list can find it.
  } else if (css) {
    const plain = await plainShot(page);
    if (plain) { png = plain.png; derive = { ...plain.derive, css: true }; }
    else png = await page.screenshot({ timeout: 10_000, scale: "css" });
  } else png = await page.screenshot({ timeout: 10_000 });
  if(wheelRevision!==undefined)await bound();
  return { url: page.url(), title: tab.title, png: png.toString("base64"), ...(box ? { box } : {}), ...(derive ? { derive } : {}) };
}

async function close() {
  const owned = context, directory = profile, connected = attached, child = ownedProcess, verified = ownedVerified, pendingApproval = approvalDirectory;
  const cleanupFailures: unknown[] = [];
  pageFrame = undefined;
  context = undefined; attached = undefined; ownedProcess = undefined; ownedVerified = false; approvalDirectory = undefined; approvalUrl = undefined; active = undefined; profile = undefined; tabs.length = 0; downloads.length = 0; log.length = 0;
  if (child) {
    // Only a browser whose CDP identity matches our child may receive Browser.close.
    if (connected && verified) {
      const cdp = await connected.newBrowserCDPSession().catch(() => undefined);
      // Flush page-owned storage before Chromium shuts down, and still tear down if a page is already lost.
      for (const page of owned?.pages() ?? []) {
        try { await page.close(); } catch (error) { cleanupFailures.push(error); }
      }
      await cdp?.send("Browser.close").catch(() => undefined);
    }
    // Safe has no CDP connection. Ask its owned window to close before considering forced cleanup.
    if (pendingApproval && child.pid && child.exitCode === null && child.signalCode === null) {
      const escaped = pendingApproval.replace(/'/g, "''");
      const script = `$ErrorActionPreference='Stop'
$p=[Diagnostics.Process]::GetProcessById(${child.pid})
$handle=$p.Handle
$command=(Get-CimInstance Win32_Process -Filter "ProcessId=${child.pid}").CommandLine
if (-not $command -or $command.IndexOf('--user-data-dir=${escaped}', [StringComparison]::OrdinalIgnoreCase) -lt 0) { throw 'The browser profile owner changed' }
if (-not $p.CloseMainWindow()) { throw 'The owned browser window could not be asked to close' }
if (-not $p.WaitForExit(5000)) { throw 'The owned browser did not close normally' }
if ($p.ExitCode -ne 0) { throw 'The owned browser exited abnormally' }`;
      try {
        await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 10_000 });
      } catch (error) { cleanupFailures.push(error); }
    }
    await connected?.close().catch(() => undefined);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      if ((connected && verified) || pendingApproval) await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 5_000))]);
      if (child.exitCode === null && child.signalCode === null) {
        cleanupFailures.push(new Error("The owned browser required forced termination; profile writes may be incomplete."));
        if (!child.kill()) throw new Error("The owned browser could not be closed.");
        await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("The owned browser did not exit.")), 5_000))]);
      }
    }
  // Closing an attached browser only disconnects: the browser and its tabs stay open.
  } else if (connected) await connected.close();
  else await owned?.close();
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  if (profileGuard) {
    const guard = profileGuard;
    profileGuard = undefined;
    if (guard.exitCode === null && guard.signalCode === null) {
      const exited = new Promise<void>(resolve => guard.once("exit", () => resolve()));
      guard.stdin?.end("\n");
      await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("The agent profile lock did not release.")), 5_000))]);
    }
  }
  if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "The owned browser could not be closed cleanly.");
  return {};
}

const quickPages=new QuickPages({active:()=>active,tabs:()=>tabs,revision:flowRevision,blocked:pageBlocked,
  geometry:readFrameGeometry,select:tab=>{active=byId(tab.id);}});
const operations: Record<string, (args: never) => Promise<unknown>> = { open, approve, snapshot, act, check, screenshot, capturePageFrame, routeProbe, workflowProbe, close };
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
// A cancelled request may still be running. Never let close overtake an unfinished open or approval.
let operationsTail: Promise<void> = Promise.resolve();
const flowStops = new Map<number, AbortController>();
input.on("line", line => {
  // Cancellation must not wait behind the very operation it is stopping.
  let request: { id: number; op: string; args: never; cancelFlow?: number };
  try { request = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ error: { message: "Invalid worker request." } }) + "\n"); return; }
  if (request?.cancelFlow !== undefined) { flowStops.get(request.cancelFlow)?.abort(); return; }
  const controller = request?.op === "flow" || request?.op === "visualFrame" || request?.op === "draft" || request?.op === "quick" || request?.op === "senseClick" ? new AbortController() : undefined;
  if (controller) flowStops.set(request.id, controller);
  operationsTail = operationsTail.then(async () => {
    let id: number | undefined;
    try {
      id = request.id;
      const operation = controller ? (args: never) => request.op === "quick" ? (pageFrame=undefined,quickPages.run(args,controller.signal))
        : request.op === "senseClick" ? clickPageFrame(args,undefined,false,false,false,controller.signal)
        : request.op === "draft" ? verifiedPageDraft(args, controller.signal)
        : request.op === "visualFrame" ? visualFrame(args, controller.signal) : flow(args, controller.signal)
        : Object.hasOwn(operations, request.op) ? operations[request.op] : undefined;
      if (!operation) throw new Error(`Unknown browser operation: ${request.op}`);
      process.stdout.write(JSON.stringify({ id, value: await operation(request.args) }) + "\n");
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      process.stdout.write(JSON.stringify({ id, error: { name: failure.name, message: failure.message,
        ...(failure instanceof AgentProfileInUseError ? { code: failure.code } : {}) } }) + "\n");
    } finally { if (controller) flowStops.delete(request.id); }
  });
});
input.on("close", () => {
  for (const controller of flowStops.values()) controller.abort();
  operationsTail.then(() => close()).catch(error => {
    process.stderr.write(`Owned browser cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  // An unfinished extension attach keeps Playwright's relay listening; the worker ends with its input either way.
  }).finally(() => process.exit());
});
