import { basename } from "node:path";
import { registerVisualPreferences } from "./visual-preferences.ts";
import { VisualSettings } from "./native-visuals.ts";
import { CuaImageSettings } from "./cua-image-settings.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadComputerConfig } from "./config.ts";
import { McpDriver } from "./driver.ts";
import { registerComputerMode } from "./mode.ts";
import { registerComputerStats } from "./computer-stats.ts";
import { registerComputerPace } from "./computer-pace.ts";
import { registerVisualHistory } from "./visual-history.ts";
import { registerVisualProgress } from "./visual-progress.ts";
import { registerPlanningStream } from "./stream-plan.ts";
import { registerListLease } from "./list-lease.ts";
import { registerQuickCommands } from "./quick-commands.ts";
import { registerSetupCommand } from "./setup-command.ts";
import { ComputerSession, type ComputerResult } from "./session.ts";
import { registerComputerProvider } from "./provider.ts";
import { fillToolNames, IDE_TOOL_NAMES, STANDALONE_TOOL_NAMES } from "./tool-names.ts";
import { registerStandaloneTools } from "./standalone-tools.ts";
import { computerNamespace, registerComputerTools } from "./computer-tools.ts";
import { registerToolOmission } from "./responses-tools.ts";
import { WebBrowser } from "./web-browser.ts";
import { localRunner } from "./runner.ts";
import { MachineHost } from "./machine-host.ts";
import { machineFactory, sandboxFactory } from "./machine.ts";
import { HumanStop } from "./human-stop.ts";
import { registerComputerSettingsCommand } from "./computer-settings.ts";
import { PreferencesController } from "./preferences-controller.ts";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { devProfile,devFeatures,registerDevRuntime } from "./dev-runtime.ts";

/**
 * Register native computer resources with ordinary IDE tools when Pi Agent IDE accepts them, otherwise as
 * deferred computer_* tools.
 */
export default async function computerUse(pi: ExtensionAPI): Promise<void> {
  const profile=await devProfile(getAgentDir());
  const features=devFeatures(profile);
  let overviewKernel: "lanczos3" | "bilinear" = "lanczos3";
  const images = new CuaImageSettings(() => overviewKernel);
  const visuals = new VisualSettings();
  registerVisualPreferences(pi, visuals);
  let canEnterSafe = () => true;
  const humanStop = new HumanStop();
  let session: ComputerSession | undefined;
  let cancelWork: (() => Promise<void>) | undefined;
  const getMode = registerComputerMode(pi, async () => { visuals.clear(); await cancelWork?.(); }, () => canEnterSafe(), humanStop);
  const preferences = new PreferencesController(images, visuals, getMode);
  let currentContext: ExtensionContext | undefined;
  const restorePreferences = async (ctx: ExtensionContext) => {
    currentContext = ctx;
    if (!ctx.cwd || !ctx.isProjectTrusted) return;
    preferences.captureBaseline(ctx);
    await preferences.apply(ctx, true, true);
  };
  pi.on("session_start", (_event, ctx) => restorePreferences(ctx));
  pi.on("session_tree", (_event, ctx) => restorePreferences(ctx));
  const scopedEscapeStop = async () => currentContext?.cwd
    ? (await preferences.read(currentContext)).effective.escape ?? true : undefined;
  registerComputerSettingsCommand(pi, { mode: getMode, images, visuals, stop: humanStop, preferences });
  let cwdLabel: string | undefined;
  // The agent cursor names this session, or its project folder until the session has a name.
  const sessionLabel = () => pi.getSessionName()?.trim() || cwdLabel;
  registerSetupCommand(pi);
  let loading: Promise<ComputerSession> | undefined;
  async function getSession(cwd: string): Promise<ComputerSession> {
    if (session) return session;
    if (!loading) loading = loadComputerConfig(cwd).then(async config => {
      cwdLabel = basename(cwd);
      const escapeStop = await scopedEscapeStop();
      if (escapeStop !== undefined) config.escapeStop = escapeStop;
      const driver = new McpDriver(config, undefined, visuals, humanStop, sessionLabel);
      if (features.fast) driver.enableTakeover();
      overviewKernel = driver.overviewKernel ?? "lanczos3";
      session = new ComputerSession(driver, getMode, () => images.settings(), undefined,
        driver.platform === "windows" ? (options, signal) => WebBrowser.launch({ ...options, interop: config.interop }, signal) : undefined,
        driver.platform === "windows" ? new MachineHost(localRunner(config.interop)) : undefined);
      return session;
    });
    try { return await loading; }
    finally { loading = undefined; }
  }
  const openSandbox = sandboxFactory({ settings: () => images.settings(), visuals });
  const connectMachine = machineFactory({ getMode, settings: () => images.settings(), visuals, humanStop, sessionLabel, escapeStop: scopedEscapeStop });
  const provider = await registerComputerProvider(pi, getSession, async () => {
    const result: ComputerResult = session ? await session.close() : {
      content: [{ type: "text", text: "Not started." }],
      details: { status: "closed", mode: getMode() },
    };
    session = undefined;
    return result;
  }, openSandbox, connectMachine, getMode,features.fast);
  let clearQuick:ReturnType<typeof registerQuickCommands>|undefined;
  if (provider.resources.fast) {
    const stats=registerComputerStats(pi);
    provider.resources.wakeStats=stats.wake.bind(stats);
    registerVisualProgress(pi,provider.resources,stats);
    provider.resources.pipelineStats=stats.lookahead.bind(stats);
    const history=process.env.PI_COMPUTER_USE_HISTORY;
    if(history===undefined || history==="1" || history==="compact")
      registerVisualHistory(pi,provider.resources,humanStop,stats,history==="compact"?"compact":"exact");
    const pace=process.env.PI_COMPUTER_USE_PACE;
    // Fast mode's simple, explicitly marked visual decisions use the lower
    // effort by default. PI_COMPUTER_USE_PACE=0 removes the feature entirely;
    // /computer-pace off is the session-level opt-out.
    if(pace===undefined || pace==="1")registerComputerPace(pi,provider.resources,humanStop,stats,true);
    if(features.list)
      registerListLease(pi,provider.resources.enableLists(),getMode,humanStop,t=>provider.resources.listGrantTarget(t));
    if(features.workflow){
      provider.resources.enableWorkflows();
      pi.on("session_start",()=>{provider.resources.workflows?.clear();});
      pi.on("session_tree",()=>provider.resources.revokeInput());
      pi.on("session_shutdown",()=>{provider.resources.workflows?.clear();});
    }
    if(features.stream!=="off")
      registerPlanningStream(pi,provider.resources.enableStream(features.stream,(kind,ms)=>stats.preflight(kind,ms)));
    // Count samples wholly inside a provider interval without looking at the request or response.
    pi.on("before_provider_request",()=>{provider.resources.providerWaiting(true);});
    pi.on("message_end",()=>{provider.resources.providerWaiting(false);});
    pi.on("tool_execution_start",()=>{provider.resources.providerWaiting(false);});
    pi.on("turn_end",()=>{provider.resources.providerWaiting(false);});
    clearQuick=registerQuickCommands(pi,provider.resources,getMode,humanStop,sample=>stats.quick(sample));
  }
  if(profile)registerDevRuntime(pi,profile,features,()=>!!loading || humanStop.stopped || !!clearQuick?.active() ||
    !!session?.reloadBusy() || provider.resources.reloadBusy(),undefined,()=>!!provider.resources.pace?.on,()=>provider.resources.history?.setting??"off");
  cancelWork = () => {clearQuick?.();return provider.resources.revokeInput();};
  canEnterSafe = () => !provider.resources.hasUnapprovedAgentBrowser();
  // Every extension has loaded by session_start, so an IDE that accepts the provider has done so by now.
  let registered = false;
  pi.on("session_start", () => {
    if (registered) return;
    registered = true;
    registerComputerTools(pi, provider.resources, provider.attached() ? IDE_TOOL_NAMES : STANDALONE_TOOL_NAMES);
    if (!provider.attached()) registerStandaloneTools(pi, provider.resources, fillToolNames(provider.guide, STANDALONE_TOOL_NAMES));
    const namespace = computerNamespace();
    provider.registerCapabilities(pi.getAllTools().filter(tool => tool.namespace?.name === namespace.name).map(tool => tool.name), namespace);
    // Deferred tools are reachable only through tool_search, which Pi registers inactive.
    const active = pi.getActiveTools();
    if (!active.includes("tool_search") && pi.getAllTools().some(tool => tool.name === "tool_search"))
      pi.setActiveTools([...active, "tool_search"]);
  });
  // A flow may outlive its starting tool call, never a human stop or the agent turn that started it.
  const releaseStop = humanStop.onStop(() => { void provider.resources.revokeInput(); });
  pi.on("agent_settled", async event => {
    await provider.resources.finishTurn(event.aborted);
    if (event.aborted) await provider.resources.interruptDesktopActivities();
  });
  // Copilot's Responses route makes every optional field of a tool with unsaid strictness required (LPT-975).
  registerToolOmission(pi, computerNamespace().name);
  pi.on("session_shutdown", async () => {
    releaseStop();
    await provider.resources.cancelFlows();
    if (loading) await loading.catch(() => undefined);
    visuals.clear();
    await session?.close();
    session = undefined;
  });
}
