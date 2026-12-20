import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { localRunner, powershellOf } from "./runner.ts";
import type { PixelBox } from "./pixel-diff.ts";

export type OcrLanguage = "zh-Hans-CN" | "en-US";
export interface InkWord extends PixelBox { text: string }
export type ReadInk = (png: Buffer, language: OcrLanguage, signal: AbortSignal) => Promise<InkWord[]>;

/** One serialized local WinRT reader. Crop bytes only over stdin, never paths or command-line text.
 * Only a short-lived engine is reused, not the pixels or previous OCR results. */
function openReader() {
  if (process.platform !== "win32") throw Error("Semantic vision requires local Windows OCR.");
  const runner = localRunner();
  const child = runner.spawn(powershellOf(runner), ["-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    fileURLToPath(new URL("../scripts/vision-ocr.ps1", import.meta.url))]);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  child.stderr.resume(); // Never expose OCR content via diagnostic streams.
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  child.once("error", close); child.stdin.once("error", close); child.once("exit", close);
  return { child, lines, close, get closed() { return closed; } };
}

export class WindowsInk {
  private peer?: ReturnType<typeof openReader>;
  private busy = false;
  private idle?: NodeJS.Timeout;
  close() {
    clearTimeout(this.idle);
    this.peer?.close(); this.peer = undefined;
  }
  readonly read: ReadInk = async (png, language, signal) => {
    if (this.busy || png.length > 4_000_000 || signal.aborted) throw Error("Local OCR unavailable.");
    clearTimeout(this.idle);
    if (!this.peer || this.peer.closed) this.peer = openReader();
    const reader = this.peer;
    this.busy = true;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(6500)]);
    stop.addEventListener("abort", reader.close, {once:true});
    try {
      stop.throwIfAborted();
      reader.child.stdin.write(JSON.stringify({language,png:png.toString("base64")})+"\n");
      const line = await reader.lines.next();
      if (line.done || line.value.length > 131072 || reader.closed || stop.aborted) throw Error();
      const { words } = JSON.parse(line.value) as {words?: InkWord[]};
      if (!Array.isArray(words) || words.length > 512 || words.some(w => !w || typeof w.text !== "string" ||
          !w.text || w.text.length > 256 || ![w.x,w.y,w.width,w.height].every(Number.isSafeInteger) ||
          w.x < 0 || w.y < 0 || w.width < 1 || w.height < 1 || w.x+w.width > 2048 || w.y+w.height > 4096)) throw Error();
      this.idle = setTimeout(()=>this.close(),15_000); this.idle.unref();
      return words;
    } catch {
      this.close();
      throw Error("No reliable local OCR result. Check the installed recognition language.");
    } finally {
      stop.removeEventListener("abort",reader.close); this.busy = false;
    }
  };
}
