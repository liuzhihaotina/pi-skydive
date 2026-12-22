import { readFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { connectRelay, type RelayCredentials } from "./relay-auth.ts";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { PopupHint, WindowTarget } from "./session.ts";
import { powershellOf, type CommandRunner } from "./runner.ts";
import { identityScriptPath } from "./windows-ssh.ts";

/** A line-oriented connection to one window identity peer. Ending input makes the peer remove its markers and exit. */
export interface IdentityChannel {
  input: Writable;
  output: Readable;
  /** Called once when the peer is gone. */
  onExit(listener: () => void): void;
  /** Stop forcibly after a graceful end did not finish. */
  kill(): void;
  /** Recent diagnostic output, if any. */
  diagnostics(): string;
}
export type IdentityConnector = () => Promise<IdentityChannel>;

/** Start the identity peer as a Windows PowerShell child of the runner: this host, or another machine over SSH. */
export function hostIdentityPeer(runner: CommandRunner): IdentityConnector {
  return async () => {
    // Over SSH to a Windows machine without WSL a command line holds no script this long: it runs from the helper's folder.
    const viaFile = runner.windows && runner.ssh;
    const script = viaFile ? "" : await readFile(new URL("../scripts/window-identity.ps1", import.meta.url), "utf8");
    const child = runner.spawn(powershellOf(runner), viaFile
      ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", identityScriptPath(runner.ssh!)]
      : ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    return {
      input: child.stdin, output: child.stdout,
      onExit: listener => { child.on("error", listener); child.on("exit", listener); },
      kill: () => child.kill(),
      diagnostics: () => stderr,
    };
  };
}

/** Reach an identity peer that a sandbox guest starts for each TCP connection. */
export function remoteIdentityPeer(port: number, host = "127.0.0.1", relay?: RelayCredentials): IdentityConnector {
  return async () => {
    const socket = relay
      ? await connectRelay(port, relay, { channel: "identity", role: "client" }, host)
      : await new Promise<Socket>((resolve, reject) => {
        const socket = connect({ host, port }, () => { socket.off("error", reject); resolve(socket); });
        socket.once("error", reject);
      });
    let diagnostic = "";
    socket.on("error", error => { diagnostic = error.message; });
    return { input: socket, output: socket, onExit: listener => socket.on("close", listener),
      kill: () => socket.destroy(), diagnostics: () => diagnostic };
  };
}

/** One owned identity peer binds references to window lifetimes, not just reusable HWNDs. */
export class WindowIdentity {
  private channel?: IdentityChannel;
  private exited?: Promise<void>;
  private pending?: { flow: boolean; report?: (hint: PopupHint) => void; proof?: (proof: string) => void; active: boolean;
    pulse?: (tick:number) => void; caption:boolean; resolve(value: string | undefined): void; reject(error: Error): void };

  constructor(private readonly connect: IdentityConnector) {}

  private async start(): Promise<void> {
    if (this.channel) return;
    const channel = await this.connect();
    this.channel = channel;
    const fail = (error: Error) => { this.pending?.reject(error); this.pending = undefined; };
    this.exited = new Promise(resolve => channel.onExit(() => {
      if (this.channel === channel) this.channel = undefined;
      fail(new Error(`Window identity peer exited. ${channel.diagnostics()}`));
      resolve();
    }));
    createInterface({ input: channel.output }).on("line", (line) => {
      const pending = this.pending;
      this.pending = undefined;
      if (!pending) return;
      try {
        const state = JSON.parse(line) as { identity?: string | null; error?: string; flow_ready?: boolean; popup_hint?: unknown; draft?: unknown; active?: unknown; pulse?:unknown; caption?:boolean };
        if (state.error) pending.reject(new Error(state.error));
        else {
          if (state.identity && (state.popup_hint === "dialog" || state.popup_hint === "open_with")) pending.report?.(state.popup_hint);
          if (state.identity && typeof state.pulse==="number" && Number.isSafeInteger(state.pulse) && state.pulse>=0 && state.pulse<=0xffffffff)
            pending.pulse?.(state.pulse);
          const epoch = pending.active ? state.active : state.draft;
          if (state.identity && state.flow_ready === true && typeof epoch === "string" && /^[1-9]\d*:\d+$/.test(epoch)) pending.proof?.(epoch);
          pending.resolve((pending.flow && state.flow_ready !== true) || (pending.caption && state.caption!==true) ? undefined : state.identity ?? undefined);
        }
      } catch { pending.reject(new Error("Invalid window identity response.")); }
    });
  }

  /** Create a private lifetime marker on discovery, or check one without recreating it. Calls must be serialized. */
  async identify(target: WindowTarget, create: boolean, signal?: AbortSignal, flow = false, report?: (hint: PopupHint) => void,
    draft?: { expected: string; bounds: import("./highlight-geometry.ts").ScreenRect; kind?: "plain" | "multiline" | "rich"; accept(proof: string): void }
      | { active: true; accept(proof: string): void }, leaf = false, pulse?: (tick:number) => void, caption?:string): Promise<string | undefined> {
    if (signal?.aborted) throw new Error("Cancelled before window identity check.");
    await this.start();
    if (signal?.aborted) throw new Error("Cancelled before window identity check.");
    if (this.pending) throw new Error("Concurrent window identity requests are not supported.");
    try {
      return await new Promise<string | undefined>((resolve, reject) => {
        const finish = (error?: Error, value?: string) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          this.pending = undefined;
          if (error) reject(error); else resolve(value);
        };
        const abort = () => finish(new Error("Cancelled during window identity check."));
        const timer = setTimeout(() => finish(new Error("Window identity check timed out.")), 15_000);
        this.pending = { flow, report, pulse, caption:caption!==undefined, proof: draft?.accept, active: !!draft && "active" in draft, resolve: value => finish(undefined, value), reject: error => finish(error) };
        signal?.addEventListener("abort", abort, { once: true });
        this.channel!.input.write(JSON.stringify({ ...target, create, ...(caption && !create && flow ? {caption}:{}), ...(pulse && !create ? {pulse:true}:{}), ...(flow ? { flow: true } : {}), ...(leaf ? { leaf: true } : {}), ...(report ? { popup_hint: true } : {}),
          ...(draft ? "active" in draft ? {active:true} : { draft: draft.expected, bounds: draft.bounds, draft_kind: draft.kind ?? "plain" } : {}) }) + "\n", error => {
          if (error) finish(error);
        });
      });
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** End input so the peer removes its surviving markers and exits; never kills applications. */
  async close(): Promise<void> {
    const channel = this.channel;
    const exited = this.exited;
    this.channel = undefined;
    if (!channel) return;
    this.pending?.reject(new Error("Window identity peer closed."));
    this.pending = undefined;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { channel.kill(); resolve(); }, 5000);
      void exited?.then(() => { clearTimeout(timer); resolve(); });
      channel.input.end();
    });
  }
}
