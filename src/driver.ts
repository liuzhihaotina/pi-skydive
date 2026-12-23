import { stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Content, Driver, DriverResult, PopupHint, WindowTarget } from "./session.ts";

import type { ComputerConfig } from "./config.ts";
import { WindowIdentity, hostIdentityPeer, remoteIdentityPeer } from "./window-identity.ts";
import { SingleConnectionHttpTransport } from "./http-transport.ts";
import { SSH_OPTIONS, localRunner, remoteCommand, sshRunner } from "./runner.ts";
import { directWindowsRunner, remoteWindowsSha256, sessionSshArguments, windowsSshRunner } from "./windows-ssh.ts";
import { sha256Files, verifyBundledRuntime } from "./native-runtime.ts";
import type { NativePlatform } from "./observation-source.ts";
import { NativeVisuals, VisualSettings, nativeVisualOptions, type WindowObserver } from "./native-visuals.ts";
import { reportsHumanStop, type HumanStop } from "./human-stop.ts";
import { DesktopTakeover } from "./desktop-takeover.ts";
import { DesktopActivity, type ActivityConnection, type DesktopActivityStatus } from "./desktop-activity.ts";

/**
 * Windows variables that describe the machine and that programs need to start other programs. The MCP stdio transport
 * passes only a short list of variables; without PATHEXT, a PowerShell or cmd that the driver launches treats .exe files
 * as documents, and without WINDIR or ComSpec some programs fail to start helpers. Secrets in Pi's environment stay out.
 */
const WINDOWS_SYSTEM_VARIABLES = [
  "PATHEXT", "WINDIR", "ComSpec", "PSModulePath", "TMP", "ProgramData", "ProgramFiles(x86)", "ProgramW6432",
  "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ALLUSERSPROFILE", "PUBLIC", "COMPUTERNAME",
  "USERDOMAIN", "USERDOMAIN_ROAMINGPROFILE", "LOGONSERVER", "SESSIONNAME", "OS", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION", "DriverData",
] as const;
/** The machine-describing Windows variables of `env` that are set; Node reads Windows variable names case-insensitively. */
export function windowsSystemEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(WINDOWS_SYSTEM_VARIABLES.flatMap(name => env[name] === undefined ? [] : [[name, env[name]!]]));
}

/** The agent cursor jumps to each action point instead of gliding there. */
const CURSOR_GLIDE_MS = 1;
/** Exact Windows CI artifact qualified for held paths; selection is trusted config, never a tool argument. */
export const HELD_PATH_RUNTIME = {
  source: "bba07a9c8ccba117c1057a3a0003e95d3693b2b3", version: "0.34.0",
  sha256: "1ff0625b34fdb2116ebf253455e7eea2b9221fc81450f180ec4dc0ddc26d7224",
} as const;

/** Exact Windows CI artifact qualified for bounded keys and continuous pointer work. */
export const KEY_HOLD_RUNTIME = {
  source: "3b3305044b7b327310615aa99d3307948a63061c", version: "0.34.0",
  sha256: "9786ace009b81fb2555f14f64b605ab20c3bfc309493398424be1183532df749",
} as const;
/** Exact Windows CI artifact for selected-monitor research; temporary live use still needs owner approval. */
export const SELECTED_DISPLAY_RUNTIME = {
  source: "38f50121c9cc15938a18330f4c3334a27f898e83", version: "0.34.0",
  sha256: "1dbd499cfd43b98f31dc3fb51c7a001dc72bd116db235c304c0486b32df8a24d",
} as const;
/** Exact Windows CI artifact with capture-bound straight drag; live application qualification is separate. */
export const CAPTURE_DRAG_RUNTIME = {
  source: "1f884e285d51559a7b8e58f71b15e864f6770be1", version: "0.34.0",
  sha256: "e71483361f7c7348e43a3ee7e65f374df108b66381087c45e7091d9b5bb4218c",
} as const;
/** Exact Windows CI candidate for documented read-only shell membership; live qualification is separate. */
export const SHELL_DESKTOP_RUNTIME = {
  source: "506239da08cfdafa63dac1857f5471752fb70f5e", version: "0.34.0",
  sha256: "0e25c8b83fd48b54be479eb128452a6f6b099b5ff6ce2d20bac024eda07ead16",
} as const;
/** Exact Windows artifact with pixel-first single-PNG overviews; earlier capture/input capabilities stay unchanged. */
export const SINGLE_PNG_RUNTIME = {
  source: "c2d84f0947b6ec0170cb8bd3114fe62e42e5bdd9", version: "0.34.0",
  sha256: "f63720485d48bfcc2637f1b65dc875241b10ad1fdd6e30847fdfde9f39a2b505",
} as const;
/** Exact Windows artifact for strict UIA actions; live app and focus checks remain separate. */
export const SEMANTIC_RUNTIME = {
  source: "ab86b25cba1cb9c6f5025f25fdd7a8cb3cd21a44", version: "0.34.0",
  sha256: "17cf450b3e202b9f4b4153133dfb8f4bc3d8121c5f2d0246a6c3ec78e3f49185",
} as const;
/** Exact Windows artifact for SIMD Bilinear window and display overviews; PNG and input stay unchanged. */
export const FAST_BILINEAR_RUNTIME = {
  source: "4825375a7d7827cd5dcf0f34924aa45611533853", version: "0.34.0",
  sha256: "237cf3f4d32f3dd92a9f99041452e2d755e0d837c92ef76eba2f03e6a36df58c",
} as const;
/** Exact Windows artifact for one best-effort process-name query; capture and input stay unchanged. */
export const DIRECT_PROCESS_RUNTIME = {
  source: "33e264ffe6310151450020945d2398072c446c49", version: "0.34.0",
  sha256: "a3219d246f3b951965c07a13b0ffd0509ab2f66861f0087fd337d7e3084de674",
} as const;
/** Exact separate Windows candidate for opt-in retained capture; no default-route adoption. */
export const PERSISTENT_WGC_RUNTIME = {
  source: "841dad7e11619bf7ecba3f98e1c20319cbeb7e52", version: "0.34.0",
  sha256: "cf45f42407b06da75c20d21e45da0c68093ccc43afeeaf460a5c6a286794d20d",
} as const;
/** Exact unsigned Windows candidate for native pointer qualification; not a default runtime. */
export const NATIVE_POINTER_RUNTIME = {
  source: "ce28c95175efc97a040cebebd80fec63526aec64", version: "0.34.0",
  sha256: "ee0d2a6d8593512eaa4e5cd1466f3902cfdf85111628f2f54859c60adac67197",
} as const;
/** Exact unsigned Windows coordinate wheel candidate; selection does not adopt it as the default runtime. */
export const COORDINATE_SCROLL_RUNTIME = {
  source: "365d627c2d0611625116a532223f3813fcd2a6cc", version: "0.34.0",
  sha256: "f10c90e998dfb90f0507b106527351c73b64656941435088ab9611824d03157a",
} as const;
/** Exact isolated Windows restore candidate; qualification does not adopt it as the installed runtime. */
export const WINDOW_RESTORE_RUNTIME = {
  source: "1c119c822d92622b7fbaaa2490ee7aabca8cf827", version: "0.34.0",
  sha256: "c53dbdd3bd9a75469e14783b8e6f44573a9aa3f6c3c4998da9ee4e9a7a02d614",
} as const;
/** Window management plus every earlier native capability; `windows-desktop` selects these bytes. Browser pages use Playwright, not this runtime. */
const shippedRuntime = JSON.parse(readFileSync(new URL("./runtime-pins.json", import.meta.url), "utf8")) as { source: string; version: string; files: Record<string, string> };
export const WINDOW_MANAGEMENT_RUNTIME = {
  source: shippedRuntime.source, version: shippedRuntime.version, sha256: shippedRuntime.files["cua-driver.exe"],
};
const forkRuntimes = {
  "windows-desktop": WINDOW_MANAGEMENT_RUNTIME,
  "windows-window-management": WINDOW_MANAGEMENT_RUNTIME,
  "windows-window-restore": WINDOW_RESTORE_RUNTIME,
  "windows-coordinate-scroll": COORDINATE_SCROLL_RUNTIME,
  "windows-native-pointer": NATIVE_POINTER_RUNTIME,
  "windows-held-paths": HELD_PATH_RUNTIME,
  "windows-key-holds": KEY_HOLD_RUNTIME,
  "windows-selected-displays": SELECTED_DISPLAY_RUNTIME,
  "windows-capture-drag": CAPTURE_DRAG_RUNTIME,
  "windows-shell-desktops": SHELL_DESKTOP_RUNTIME,
  "windows-single-png": SINGLE_PNG_RUNTIME,
  "windows-semantic-actions": SEMANTIC_RUNTIME,
  "windows-fast-bilinear": FAST_BILINEAR_RUNTIME,
  "windows-direct-process": DIRECT_PROCESS_RUNTIME,
  "windows-persistent-wgc": PERSISTENT_WGC_RUNTIME,
};
/** Whether a driver version returns compact window state unless `full_output` is set (0.35.0 and later). */
export const compactWindowState = (version: string) => {
  const [major, minor] = version.split(".").map(Number);
  return major > 0 || minor >= 35;
};
/** Requested length of an input timeline: the offset of its last event. */
const timelineLength = (args: Record<string, unknown>) => {
  const events = Array.isArray(args.events) ? args.events as { at_ms?: unknown }[] : [];
  const last = events.at(-1)?.at_ms;
  return typeof last === "number" && Number.isFinite(last) ? Math.max(0, last) : 0;
};
/** Owned platform-native MCP child; Windows-host control can run through WSL interop. */
export class McpDriver implements Driver {
  private nativeVisualsAvailable = false;
  /** Window reads ask the driver to restore a minimized window invisibly for one capture (LPT-1939). */
  private peekMinimized = false;
  readonly desktopActivity?: DesktopActivity;
  private activityConnection?: ActivityConnection;
  private activityClosed = false;
  private readonly presentation: NativeVisuals;
  readonly visuals: WindowObserver;
  private client?: Client;
  private transport?: Transport;
  private stderr = "";

  private readonly windowIdentity?: WindowIdentity;
  private nativeTools?: Set<string>;
  private connectedVersion?: string;

  private get forkRuntime() { return this.config.runtime ? forkRuntimes[this.config.runtime] : undefined; }
  private get bundledWindows() { return this.config.bundled?.target === "win32-x64"; }
  /** Envelopes are the stdio EOF-aware receiver; a sandbox guest is reached over HTTP without them. */
  private get envelopes() { return !this.config.endpoint && (!!this.config.bundled || this.forkRuntime !== undefined); }

  /** The native execution platform is independent of the npm host, especially in WSL. */
  get platform(): NativePlatform {
    const target = this.config.bundled?.target;
    if (target) return target.startsWith("win32") ? "windows" : target.startsWith("darwin") ? "macos" : "linux";
    return this.config.runtime || /\.exe$/i.test(this.config.command) || process.platform === "win32"
      ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  }

  /** A sandbox guest or another machine reports its own source domain. */
  get sourceDomain(): "windows-sandbox" | "windows-session" | "windows-remote" | undefined { return this.config.endpoint ? this.config.endpoint.domain ?? "windows-sandbox" : this.config.ssh ? "windows-remote" : undefined; }

  /** Linux/macOS window lifetime binding is explicitly deferred, not replaced with pid/window_id. */
  get windowLifetime(): boolean { return this.platform === "windows"; }

  /** Custom held paths remain Windows-only and require checked fork bytes or a pinned bundle. */
  get heldPaths(): boolean { return this.bundledWindows || this.forkRuntime !== undefined; }
  get heldKeys(): boolean { return this.bundledWindows || ["windows-key-holds", "windows-selected-displays", "windows-capture-drag", "windows-shell-desktops", "windows-single-png", "windows-semantic-actions", "windows-fast-bilinear", "windows-direct-process", "windows-persistent-wgc", "windows-native-pointer", "windows-coordinate-scroll", "windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }
  get selectedDisplays(): boolean { return this.bundledWindows || ["windows-selected-displays", "windows-capture-drag", "windows-shell-desktops", "windows-single-png", "windows-semantic-actions", "windows-fast-bilinear", "windows-direct-process", "windows-persistent-wgc", "windows-native-pointer", "windows-coordinate-scroll", "windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }
  get captureBoundDrag(): boolean { return this.bundledWindows || ["windows-capture-drag", "windows-shell-desktops", "windows-single-png", "windows-semantic-actions", "windows-fast-bilinear", "windows-direct-process", "windows-persistent-wgc", "windows-native-pointer", "windows-coordinate-scroll", "windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }

  /** Experimental strict UIA can change focus; only the checked Windows fork supplies this route. */
  get semanticActions(): boolean { return this.bundledWindows || ["windows-semantic-actions", "windows-fast-bilinear", "windows-direct-process", "windows-persistent-wgc", "windows-native-pointer", "windows-coordinate-scroll", "windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }
  /** Only these byte-checked candidates supply real movement; live qualification is separate. */
  get nativePointer(): boolean { return ["windows-native-pointer", "windows-coordinate-scroll", "windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }
  /** Capture-bound wheel input requires the exact selected candidate; old profiles cannot borrow it. */
  get coordinateScroll(): boolean { return ["windows-coordinate-scroll", "windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }
  /** Metadata-only state and restore require this exact byte-checked Windows candidate. */
  get windowRestore(): boolean { return ["windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }
  /** Old profiles cannot borrow state-bound management from matching version numbers. */
  get windowManagement(): boolean { return ["windows-window-management", "windows-desktop"].includes(this.config.runtime ?? ""); }
  /** Only the shipped Windows bytes, a Windows bundle or an explicit override may hold windows. */
  get windowClaims(): boolean { return this.platform === "windows" && (this.bundledWindows || this.forkRuntime === WINDOW_MANAGEMENT_RUNTIME || this.config.driverOverride === true); }
  /** The name other agents see on a window this session holds: the session's label and this Pi process. */
  holder(): string {
    const label = this.sessionLabel?.()?.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40);
    return `${label ? `${label}, ` : ""}Pi process ${process.pid}`;
  }
  /** Windows this session holds, by window id: a new driver process after a restart takes them again. */
  private readonly claims = new Map<number, Record<string, unknown>>();
  /** Display-only window reads with a crop arrived in the windows-desktop runtime 2437a85e. */
  get windowCrop(): boolean { return this.config.runtime === "windows-desktop"; }
  /** Overview metadata follows the native implementation, not an agent-chosen filter. */
  get overviewKernel(): "bilinear" | "lanczos3" { return ["windows-fast-bilinear", "windows-direct-process", "windows-persistent-wgc", "windows-native-pointer", "windows-coordinate-scroll", "windows-window-restore", "windows-window-management", "windows-desktop"].includes(this.config.runtime ?? "") ? "bilinear" : "lanczos3"; }
  /**
   * The human desktop's stop, shared by the session's drivers of human desktops. A sandbox or an isolated session,
   * reached through an endpoint, is not a human desktop and has none.
   */
  private readonly humanStop?: HumanStop;
  /** This process reported the stop and refuses all input until it exits; the next call after a resume starts a new one. */
  private stoppedNatively = false;
  /** Browser flows use this driver's identity peer but do not normally call its native input tools. */
  get inputStopped(): boolean { return this.stoppedNatively || !!this.humanStop?.stopped; }
  private stopSubscriptions: (() => void)[] = [];

  constructor(private readonly config: ComputerConfig, private readonly version: "0.33.2" = "0.33.2",
    private readonly visualSettings = new VisualSettings(), humanStop?: HumanStop, private readonly sessionLabel?: () => string | undefined,
    observeDesktop = true) {
    if (!config.endpoint) this.humanStop = humanStop;
    if (observeDesktop && !config.endpoint && this.platform === "windows")
      this.desktopActivity = new DesktopActivity(visualSettings, () => this.sessionLabel?.(), this.humanStop);
    if (this.humanStop && this.desktopActivity)
      this.stopSubscriptions.push(this.humanStop.onStop(() => { void this.desktopActivity?.end("interrupted"); }));
    this.presentation = new NativeVisuals(async (name, args) => {
      // Presentation never starts or reconnects a backend, including after close or while startup is pending.
      if (!this.client || this.connecting || this.stoppedNatively) return undefined;
      if (!this.nativeVisualsAvailable) return false;
      const result = CallToolResultSchema.parse(await this.client.callTool({ name, arguments: args }, undefined, { timeout: 2000 }));
      return !result.isError;
    }, visualSettings, () => this.desktopActivity?.sharedPresentation());
    this.visuals = this.presentation.flash;
    if (this.humanStop) this.stopSubscriptions.push(this.humanStop.onResume(() => {
      this.stoppedNatively = false;
      // Window identities stay: only the stopped driver process is replaced.
      void this.closeClient().catch(() => undefined);
    }));
    if (this.windowLifetime) this.windowIdentity = new WindowIdentity(config.endpoint ? remoteIdentityPeer(config.endpoint.identityPort, "127.0.0.1", config.endpoint.identityAuth ?? config.endpoint.relay)
      : hostIdentityPeer(config.ssh ? config.sshWindows ? windowsSshRunner(config.ssh) : sshRunner(config.ssh, config.interop) : localRunner(config.interop ?? process.env.WSL_INTEROP)));
  }

  takeover?: DesktopTakeover;
  /** Explicitly enabled by the local fast trial only. No global hooks or desktop
   * recording. A companion, remote machine or isolated session never arms this. */
  enableTakeover() {
    const peer=this.windowIdentity, stop=this.humanStop;
    if (this.takeover || !peer || !stop || !this.desktopActivity || this.sourceDomain || this.platform!=="windows" || process.platform!=="win32") return;
    const fence=this.takeover=new DesktopTakeover(stop, async (target,identity)=>{
      let tick:number|undefined;
      const current=await peer.identify(target,false,undefined,false,undefined,undefined,false,value=>{tick=value;});
      return current===identity?tick:undefined;
    });
    this.stopSubscriptions.push(stop.onStop(()=>fence.reset()),stop.onResume(()=>fence.reset()));
  }

  /** Bind a native lifetime only where supported. Unsupported platforms never start a Windows peer. */
  identity(target: WindowTarget, create: boolean, signal?: AbortSignal, report?: (hint: PopupHint) => void): Promise<string | undefined> {
    signal?.throwIfAborted();
    const fence=this.takeover;
    return this.windowIdentity?.identify(target, create, signal, false, this.sourceDomain || create ? undefined : report,
      undefined,false,!create && fence ? tick=>fence.arm(tick) : undefined) ?? Promise.resolve(undefined);
  }

  /** Read-only comparison inside the existing local lifetime peer. No text is returned. */
  async draftProof(target: WindowTarget, identity: string, expected: string, bounds: import("./highlight-geometry.ts").ScreenRect,
    kind?: "plain" | "multiline" | "rich"): Promise<string | undefined> {
    if (this.sourceDomain || this.inputStopped || !this.windowIdentity) return;
    let proof: string | undefined;
    const current = await this.windowIdentity.identify(target, false, undefined, true, undefined,
      { expected, bounds, kind, accept: value => { proof = value; } });
    return current === identity && !this.inputStopped ? proof : undefined;
  }

  /** Focus plus last input epoch: never activate a window or accept a PID alone. */
  async activeProof(target: WindowTarget, identity: string): Promise<string | undefined> {
    if (this.sourceDomain || this.inputStopped || !this.windowIdentity) return;
    let proof: string | undefined;
    const current = await this.windowIdentity.identify(target, false, undefined, true, undefined,
      { active:true, accept: value => { proof = value; } });
    return current === identity && !this.inputStopped ? proof : undefined;
  }

  /** A tab change can succeed in Playwright while the user still sees another
   * page. Also check the active native caption without exposing it in results. */
  async browserCaption(target:WindowTarget,identity:string,title:string,tabs:number):Promise<boolean> {
    if(!title || title.length>200 || !Number.isInteger(tabs) || tabs<1 || tabs>12 || !this.takeover || !this.windowIdentity || this.inputStopped || this.sourceDomain)return false;
    // Chromium can append a localized count to the current title. Never use a
    // substring or an arbitrary suffix to guess which tab we brought forward.
    const names=[title];
    if(tabs>1)names.push(`${title} 和另外 ${tabs-1} 个页面`,`${title} and ${tabs-1} more page${tabs===2?"":"s"}`);
    for(const name of names) {
      if(this.inputStopped)return false;
      if(await this.windowIdentity.identify(target,false,undefined,true,undefined,undefined,false,undefined,name)===identity)return !this.inputStopped;
    }
    return false;
  }

  /** A guarded identity check never creates a marker or falls back to a PID-only test. */
  async flowWindowReady(target: WindowTarget, identity: string): Promise<boolean> {
    return !this.sourceDomain && !this.inputStopped && !!this.windowIdentity &&
      await this.windowIdentity.identify(target, false, undefined, true) === identity;
  }

  /** A leaf is only a prefilter. A separate raw UIA root probe must also prove absence of child controls. */
  async leafWindowReady(target: WindowTarget, identity: string): Promise<boolean> {
    return !this.sourceDomain && !this.inputStopped && !!this.windowIdentity &&
      await this.windowIdentity.identify(target, false, undefined, true, undefined, undefined, true) === identity;
  }

  /** Reuse startup for an operation already taking the native driver route. */
  async connectDesktopActivity(signal?: AbortSignal): Promise<boolean> {
    if (!this.desktopActivity || this.activityClosed || this.humanStop?.stopped || signal?.aborted) return false;
    try { await this.connect(signal); } catch { return false; }
    return !this.activityClosed && !this.humanStop?.stopped && !signal?.aborted;
  }

  async beginDesktopActivity(intent: string, signal?: AbortSignal): Promise<DesktopActivityStatus> {
    if (!this.desktopActivity) return "unsupported";
    if (!await this.connectDesktopActivity(signal)) return "unavailable";
    return this.activityConnection ? this.desktopActivity.begin(intent, signal) : "unsupported";
  }

  private connecting?: Promise<Client>;
  private runtimeChecked = false;

  private async connect(signal?: AbortSignal): Promise<Client> {
    signal?.throwIfAborted();
    if (this.client && !this.connecting) return this.client;
    const pending = this.connecting ??= this.start(signal);
    try {
      const client = await pending;
      signal?.throwIfAborted();
      if (client !== this.client) throw new Error("Driver connection was replaced after computer use resumed.");
      return client;
    } finally { if (this.connecting === pending) this.connecting = undefined; }
  }

  private async start(signal?: AbortSignal): Promise<Client> {
    if (signal?.aborted) throw new Error("Cancelled before Driver startup.");
    // Every local start checks the executable it runs. A guest driver runs the copy its session took at startup and
    // only reconnects, every second until the guest answers, so its host bytes are checked once.
    if (!(this.config.endpoint && this.runtimeChecked)) {
      if (this.config.bundled) {
        if (this.config.command !== this.config.bundled.command) throw new Error("native_runtime_command_mismatch");
        await verifyBundledRuntime(this.config.bundled, signal, this.config.interop);
      } else if (this.forkRuntime && !this.config.driverOverride) {
        const hash = this.config.ssh && this.config.sshWindows ? await remoteWindowsSha256(directWindowsRunner(this.config.ssh), this.config.command, signal)
          : this.config.ssh ? (await sshRunner(this.config.ssh).run("sha256sum", [this.config.command], { signal })).split(" ")[0]
          : (await sha256Files([this.config.command], signal, this.config.interop))[0];
        if (hash !== this.forkRuntime.sha256) throw new Error("Native fork artifact hash mismatch; no Driver process was started.");
      }
      this.runtimeChecked = true;
    }
    signal?.throwIfAborted();
    const transport = this.config.endpoint
      ? new SingleConnectionHttpTransport(new URL(this.config.endpoint.url), this.config.endpoint.token, this.config.endpoint.relay)
      : await this.stdioTransport();
    this.transport = transport;
    const client = new Client({ name: "pi-agent-computer-use-poc", version: "0.0.0" });
    client.onclose = () => { if (this.client === client) this.clearConnection(); };
    // The driver says at once when the human stops input, without waiting for a call.
    client.fallbackNotificationHandler = async notification => {
      if (this.client === client && notification.method === "notifications/cua/human_stop") this.reportStop();
    };
    this.client = client;
    try {
      await client.connect(transport, { signal, timeout: 15_000 });
      const server = client.getServerVersion();
      const version = this.config.bundled?.driverVersion ?? this.forkRuntime?.version ?? this.version;
      if (server?.name !== "cua-driver" || (this.config.driverOverride ? !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(server.version ?? "") : server.version !== version))
        throw new Error(this.config.driverOverride ? "The experimental driver did not report a valid cua-driver version." : `This backend requires cua-driver ${version}. Requalify before changing the pin.`);
      this.connectedVersion = server.version;
      if (this.envelopes && (client.getServerCapabilities()?.experimental?.["ai.cua.driver.envelopes"] as { version?: unknown } | undefined)?.version !== 1)
        throw new Error("The native fork runtime did not acknowledge its EOF-aware receiver.");
      const { tools } = await client.listTools({}, { signal, timeout: 15_000 });
      this.nativeVisualsAvailable = ["present_agent_activity", "set_agent_visuals"].every(name => tools.some(tool => tool.name === name && tool.inputSchema.type === "object"));
      // A driver that does not list the argument would reject it as unknown, so older drivers keep refusing minimized reads.
      this.peekMinimized = this.config.minimizedCapture !== "refuse"
        && tools.some(tool => tool.name === "get_window_state" && "minimized_capture" in ((tool.inputSchema.properties ?? {}) as Record<string, unknown>));
      if (this.config.bundled || this.config.driverOverride || this.forkRuntime === WINDOW_MANAGEMENT_RUNTIME) {
        this.nativeTools = new Set(tools.map(tool => tool.name));
        if (this.config.bundled || this.config.runtime === "windows-desktop")
          for (const name of ["list_apps", "list_windows", "get_window_state", "get_desktop_state"])
            if (!tools.some(tool => tool.name === name && tool.inputSchema.type === "object"))
              throw new Error(`native_runtime_schema_missing: ${name}`);
      }
      if (this.nativeVisualsAvailable) {
        try {
          const configured = CallToolResultSchema.parse(await client.callTool({ name: "set_agent_visuals", arguments: nativeVisualOptions(this.visualSettings.current()) }, undefined, { signal, timeout: 2_000 }));
          this.nativeVisualsAvailable = !configured.isError;
        } catch {
          // Presentation is optional. A renderer/configuration failure must not prevent native input.
          this.nativeVisualsAvailable = false;
        }
      } else await this.jumpCursor(client, signal);
      // A claim lives as long as the driver process that took it, so a replacement process takes this session's windows again.
      for (const [window, args] of this.claims) {
        const claimed = await client.callTool({ name: "claim_window", arguments: args }, undefined, { signal, timeout: 15_000 }).then(raw => CallToolResultSchema.parse(raw), () => undefined);
        if (this.client !== client) throw new Error("Driver disconnected while restoring window claims.");
        if (!claimed || claimed.isError || (claimed.structuredContent as { status?: unknown } | undefined)?.status !== "claimed") this.claims.delete(window);
      }
      signal?.throwIfAborted();
      if (this.client !== client) throw new Error("Driver disconnected during startup.");
      const activityTool = tools.find(tool => tool.name === "agent_desktop_activity" && tool.inputSchema.type === "object");
      if (!this.activityClosed && this.desktopActivity && activityTool) {
        const properties = activityTool.inputSchema.properties ?? {};
        const operations = (properties.operation as { enum?: unknown } | undefined)?.enum;
        const persistent = Array.isArray(operations) && operations.includes("status_update");
        const richStatus = persistent && operations.includes("clear_status") && "window_caption" in properties && "last_action" in properties;
        const presentationProperties = tools.find(tool => tool.name === "present_agent_activity")?.inputSchema.properties ?? {};
        const sharedCards = persistent && "desktop_generation" in presentationProperties && "desktop_sequence" in presentationProperties;
        const cardPreviews = sharedCards && richStatus && operations.includes("preview_update") && "preview" in properties;
        const connection: ActivityConnection = { persistent, richStatus, sharedCards, cardPreviews, send: async (message, timeout) => {
          if (this.client !== client) return false;
          const result = CallToolResultSchema.parse(await client.callTool({ name: "agent_desktop_activity", arguments: { ...message } }, undefined, { timeout }));
          return !result.isError && result.structuredContent?.status !== "ignored";
        } };
        this.activityConnection = connection;
        this.desktopActivity.attach(connection);
      }
      return client;
    } catch (error) {
      await this.disconnect();
      throw new Error(`Driver startup failed: ${error instanceof Error ? error.message : error}\n${this.stderr}`);
    }
  }

  /**
   * Before each pointer action at a new point the driver waits for its agent cursor to glide there: about 600 ms
   * per 300 px at its default speed. A 1 ms glide makes the cursor jump; 0 would select that speed-based glide.
   * The setter only queues a render command, so its state is read back, yielding 5 ms between reads.
   * Before each action the driver waits only for a cursor it draws.
   */
  private async jumpCursor(client: Client, signal?: AbortSignal): Promise<void> {
    const call = async (name: string, args: Record<string, unknown>) =>
      CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 15_000 }));
    if ((await call("set_agent_cursor_motion", { glide_duration_ms: CURSOR_GLIDE_MS })).isError)
      throw new Error("The driver refused the agent cursor glide setting.");
    let state: Record<string, unknown> | undefined;
    for (let read = 0; read < 6; read++) {
      state = (await call("get_agent_cursor_state", {})).structuredContent;
      if ((state?.motion as { glide_duration_ms?: unknown } | undefined)?.glide_duration_ms === CURSOR_GLIDE_MS) return;
      await delay(5, undefined, { signal });
    }
    // A driver without an overlay (an isolated session runs with --no-overlay) drops the setting and reports the
    // cursor disabled; it draws no cursor and so never waits for one.
    if (state?.enabled === false) return;
    throw new Error(`The driver did not apply the agent cursor glide setting: ${JSON.stringify({ enabled: state?.enabled, motion: state?.motion })}`);
  }

  /**
   * Variables for the native child, passed to Windows through WSLENV: no telemetry or update checks; three physical
   * Escape presses stop the agent; supported receiver-read evidence permits foreground return; agents
   * on one desktop take turns per action; the agent cursor carries the Pi session's label; and launches with
   * remote-debugging switches, which this adapter allows only through YOLO's open by path and arguments.
   */
  private driverVariables(): Record<string, string> {
    const label = this.sessionLabel?.()?.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 28);
    // Startup verifies the shipped bundle before passing the interactive HUD opt-in to it.
    const shippedWindows = this.bundledWindows && this.config.bundled?.source === shippedRuntime.source;
    const experimentalOverride = this.config.driverOverride && process.env.CUA_DESKTOP_ACTIVITY_INTERACTIVE === "1";
    return { CUA_DRIVER_RS_TELEMETRY_ENABLED: "false", CUA_DRIVER_RS_UPDATE_CHECK: "false",
      ...(this.envelopes ? { CUA_DRIVER_MCP_ENVELOPES: "1" } : {}), DO_NOT_TRACK: "1",
      ...(this.desktopActivity ? { CUA_DESKTOP_ACTIVITY: "1", CUA_PERSISTENT_DESKTOP_CURSOR: "1" } : {}),
      ...(this.desktopActivity && (shippedWindows || experimentalOverride) ? { CUA_DESKTOP_ACTIVITY_INTERACTIVE: "1" } : {}),
      CUA_ESCAPE_STOP: this.config.escapeStop === false ? "0" : "1", CUA_FOCUS_RETURN: "1", CUA_SHARED_INPUT_LOCK: "1", ...(label ? { CUA_SESSION_LABEL: label } : {}),
      CUA_DRIVER_ALLOW_DEBUGGING_LAUNCH: "1" };
  }

  /** The driver reported the human's stop; it refuses everything from now on, so stop this session's desktop work. */
  private reportStop(): void {
    if (!this.humanStop) return;
    this.stoppedNatively = true;
    this.humanStop.stop();
  }

  /** The owned native child; Windows-host control runs through WSL interop, on another machine over SSH. */
  private async stdioTransport(): Promise<StdioClientTransport> {
    if (this.config.ssh && this.config.sshWindows) {
      // A Windows machine without WSL: the session helper starts the driver in the interactive session, where its identity peer runs too.
      const transport = new StdioClientTransport({ command: "ssh", stderr: "pipe",
        args: sessionSshArguments(this.config.ssh, { file: this.config.command, args: this.envelopes ? ["mcp", "--direct", "--embedded"] : this.config.args ?? ["mcp", "--direct", "--embedded"], env: this.driverVariables() }) });
      this.stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString()).slice(-4000); });
      return transport;
    }
    if (this.config.ssh) {
      // The driver and its identity peer must start in the same remote Windows session.
      const variables = this.driverVariables();
      const env = { WSLENV: Object.keys(variables).join(":"), ...variables, ...(this.config.interop ? { WSL_INTEROP: this.config.interop } : {}) };
      const transport = new StdioClientTransport({ command: "ssh", stderr: "pipe",
        args: [...SSH_OPTIONS, this.config.ssh, remoteCommand(this.config.command, this.envelopes ? ["mcp", "--direct", "--embedded"] : this.config.args ?? ["mcp", "--direct", "--embedded"], env)] });
      this.stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString()).slice(-4000); });
      return transport;
    }
    const interop = this.platform === "windows" ? this.config.interop ?? process.env.WSL_INTEROP : undefined;
    if (process.platform === "linux" && this.config.command.endsWith(".exe")) {
      if (!interop || !(await stat(interop).catch(() => undefined))?.isSocket())
        throw new Error("WSL interop endpoint is missing. Configure a live interop socket; do not install a Linux Driver for a Windows desktop.");
    }
    const transport = new StdioClientTransport({
      command: this.config.command,
      args: this.envelopes ? ["mcp", "--direct", "--embedded"] : this.config.args ?? ["mcp", "--direct", "--embedded"],
      stderr: "pipe",
      env: {
        ...Object.fromEntries(["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]])),
        ...(process.platform === "win32" ? windowsSystemEnvironment() : {}),
        ...(interop ? { WSL_INTEROP: interop } : {}),
        WSLENV: [process.env.WSLENV, ...Object.keys(this.driverVariables())].filter(Boolean).join(":"),
        ...this.driverVariables(),
      },
    });
    this.stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000);
    });
    return transport;
  }
  /**
   * Another driver process with this configuration, for captures alongside this one's input. A guest endpoint takes one
   * connection, so it has none.
   */
  companion(): McpDriver | undefined {
    if (this.config.endpoint) return undefined;
    const visuals = new VisualSettings(); visuals.update({ preset: "off" });
    return new McpDriver(this.config, this.version, visuals, this.humanStop, this.sessionLabel, false);
  }
  /** One cancellable native call. This method never retries input. */
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DriverResult> {
    if (["get_window_control_state", "manage_window"].includes(name) && !this.windowManagement)
      return { content: [], isError: true, structuredContent: {
        pid: args.pid, window_id: args.window_id, state_id: args.state_id, operation: args.operation, route: "native", status: "refused",
        effect: "refused", code: "window_management_unavailable", mutation_attempted: false, mutation_accepted: false,
        postcondition_confirmed: false, requested_bounds: null, before: null, observed: null,
      } };
    if (["get_window_status", "restore_window"].includes(name) && !this.windowRestore)
      return { content: [], isError: true, structuredContent: {
        pid: args.pid, window_id: args.window_id, state_id: args.state_id, route: "native", status: "refused",
        effect: "refused", code: "window_restore_unavailable", fallback: false,
        restore_attempted: false, restore_requested: false, restored: false, activation_attempted: false,
        activation_succeeded: false, visible: null, foreground_at_target: null, keyboard_focus_at_target: null, foreground_changed: null,
      } };
    if (name === "scroll_at" && !this.coordinateScroll)
      return { content: [], structuredContent: { status: "refused", code: "coordinate_scroll_unavailable", attempted: false, delivered: false,
        pointer_attempted: false, pointer_delivered: false, attempted_axes: [], delivered_axes: [], fallback: false }, isError: true };
    if (name === "move_pointer" && !this.nativePointer)
      return { content: [], structuredContent: { status: "refused", code: "native_pointer_unavailable", attempted: false, delivered: false, fallback: false }, isError: true };
    if (name === "semantic_action" && !this.semanticActions)
      return { content: [], structuredContent: { status: "refused", code: "semantic_action_unavailable", attempted: false, route: "accessibility", fallback: false }, isError: true };
    if (name === "drag" && args.capture_id !== undefined && !this.captureBoundDrag)
      return { content: [], structuredContent: { effect: "refused", code: "capture_bound_drag_unavailable" }, isError: true };
    if (["list_displays", "get_display_state"].includes(name) && !this.selectedDisplays)
      return { content: [], structuredContent: { effect: "refused", code: "selected_display_unavailable" }, isError: true };
    if (name === "drag" && args.via !== undefined && !this.heldPaths)
      return { content: [], structuredContent: { effect: "refused", code: "held_path_unavailable" }, isError: true };
    if (name === "hold_keys" && !this.heldKeys)
      return { content: [], structuredContent: { effect: "refused", code: "key_hold_unavailable" }, isError: true };
    if (this.humanStop?.stopped)
      return { content: [{ type: "text", text: this.humanStop.message() }], structuredContent: { status: "refused", effect: "refused", code: "human_stop", attempted: false }, isError: true };
    const generation=this.humanStop?.generation;
    const client = await this.connect(signal);
    if (generation!==this.humanStop?.generation) return { content:[], structuredContent:{status:"refused",effect:"refused",code:"input_generation_expired",attempted:false},isError:true };
    if (this.humanStop?.stopped)
      return { content: [{ type: "text", text: this.humanStop.message() }], structuredContent: { status: "refused", effect: "refused", code: "human_stop", attempted: false }, isError: true };
    if (this.nativeTools && !this.nativeTools.has(name))
      return { content: [], structuredContent: { status: "refused", code: "unsupported_native_capability", platform: this.platform, tool: name, attempted: false, fallback: false }, isError: true };
    // Since 0.35 the driver shapes window state for models; the adapter needs the full payload with `elements`.
    if (name === "get_window_state" && compactWindowState(this.connectedVersion ?? this.config.bundled?.driverVersion ?? this.forkRuntime?.version ?? this.version)) args = { ...args, full_output: true };
    // A minimized window has no fresh pixels; the driver restores it invisibly for the capture and minimizes it again.
    if (name === "get_window_state" && this.peekMinimized && args.minimized_capture === undefined && args.include_screenshot !== false) args = { ...args, minimized_capture: "peek" };
    // A timeline runs for its own length and a large app (GIMP, Blender) can take over 15 s to show its first window;
    // every other native call answers well within 15 s.
    const timeout = name === "input_timeline" ? 15_000 + timelineLength(args) : name === "launch_app" ? 90_000 : 15_000;
    const id = this.desktopActivity?.id(this.activityConnection);
    const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: id === undefined ? args : { ...args, activity_id: id } }, undefined, { signal, timeout }));
    if (this.client === client && reportsHumanStop(result as Parameters<typeof reportsHumanStop>[0])) this.reportStop();
    if (name === "claim_window" && !result.isError && (result.structuredContent as { status?: unknown } | undefined)?.status === "claimed" && typeof args.window_id === "number")
      this.claims.set(args.window_id, args);
    if (name === "release_window" && typeof args.window_id === "number") this.claims.delete(args.window_id);
    const content: Content[] = [];
    for (const block of result.content) {
      if (block.type === "text") content.push({ type: "text", text: block.text });
      if (block.type === "image") content.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
    return { content, structuredContent: result.structuredContent, isError: result.isError };
  }

  /** EOF owns shutdown; the SDK escalates only for this child if it does not exit. */
  async close(): Promise<void> {
    this.takeover?.close();
    this.presentation.close();
    this.activityClosed = true;
    await this.desktopActivity?.end("interrupted");
    this.desktopActivity?.dispose();
    for (const unsubscribe of this.stopSubscriptions.splice(0)) unsubscribe();
    await this.disconnect();
  }

  /** Startup cleanup is retryable; only final close disposes presentation and its subscriptions. */
  private async disconnect(): Promise<void> {
    try { await this.closeClient(); }
    finally { await this.windowIdentity?.close(); }
  }

  private detachDesktopActivity(): void {
    if (this.activityConnection) this.desktopActivity?.detach(this.activityConnection);
    this.activityConnection = undefined;
  }

  private clearConnection(): { client: Client | undefined; transport: Transport | undefined } {
    this.detachDesktopActivity();
    this.nativeVisualsAvailable = false;
    this.peekMinimized = false;
    const client = this.client;
    const transport = this.transport;
    this.client = undefined;
    this.transport = undefined;
    this.nativeTools = undefined;
    this.connectedVersion = undefined;
    return { client, transport };
  }

  /** End the driver process; the next call starts a new one. */
  private async closeClient(): Promise<void> {
    const { client, transport } = this.clearConnection();
    try { await client?.close(); }
    finally { await transport?.close(); }
  }
}
