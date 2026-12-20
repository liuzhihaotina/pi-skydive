import { setTimeout as delay } from "node:timers/promises";
import type { ElementHandle, Page } from "playwright-core";

export type DomRoute = "dom-input" | "dom-textarea" | "dom-editable" | "dom-linebreaks";
// Playwright may prefix refs after navigation, even for the top frame. The frame itself is checked separately.
export const isPageDraftRef = (s: string) => /^(?:f\d+)?e\d+$/.test(s);
export interface PageDraft {
  revision: string; ref: string; action: "check" | "auto"; text: string; before: string;
}
export interface PageDraftResult {
  route?: DomRoute; outcome: "verified" | "refused" | "unknown" | "mismatch";
  attempted: boolean; delivered: boolean; samples: number; observed_units?: number; first_difference?: number; reason?: string;
}

/** Inspect the actual backing element, not an ARIA role or application name. A ref may point
 * to a nested span, a styled password box or a custom editor with no editable surface. */
async function inspectElement(handle: ElementHandle, write: boolean) {
  return handle.evaluate((node, writing) => {
    if (!(node instanceof HTMLElement) || !node.isConnected || node.ownerDocument !== document || window !== top ||
        node.getRootNode() !== document || node.closest('[inert],[hidden],[aria-hidden="true"],[aria-disabled="true"],[aria-readonly="true"],dialog,[role="dialog"],[aria-modal="true"]') ||
        node.matches(':disabled,[readonly]')) return null;
    const purpose = (node.getAttribute("autocomplete") ?? "").toLowerCase();
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    const mask = style.getPropertyValue("-webkit-text-security");
    if ((mask && mask !== "none") || /password|one-time-code|cc-|webauthn/.test(purpose)) return null;
    if (document.visibilityState !== "visible" || style.visibility !== "visible" || Number(style.opacity) === 0 || !rect.width || !rect.height) return null;
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight || !node.contains(document.elementFromPoint(cx, cy))) return null;
    const focused = document.activeElement === node;
    if (writing && !focused && document.activeElement !== document.body && document.activeElement !== document.documentElement) return null;
    const box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      if (node instanceof HTMLInputElement && node.type !== "text" && node.type !== "search") return null;
      return { route: node instanceof HTMLInputElement ? "dom-input" as const : "dom-textarea" as const,
        value: node.value, max: node.maxLength, focused, box, decorated: false };
    }
    if (!node.isContentEditable || !node.hasAttribute("contenteditable") || node.parentElement?.isContentEditable ||
        node.closest('button,a,form[autocomplete="off"]') ||
        node.querySelector('[contenteditable="false"],input,textarea,select,button,img,video,svg,iframe')) return null;
    // Do not flatten existing rich markup. A lone <br> is an empty editing host's caret placeholder.
    const blank = node.childNodes.length === 1 && node.firstChild instanceof HTMLBRElement;
    return { route: "dom-editable" as const, value: blank ? "" : node.innerText, max: -1, focused, box,
      literal: /^(pre|pre-wrap|break-spaces)$/.test(style.whiteSpace) && document.queryCommandSupported("insertHTML"),
      decorated: !blank && node.childElementCount > 0 };
  }, write);
}

/** A Chromium fill expands a blank line into an extra paragraph in some editing hosts.
 * For a fresh preformatted host use ONE native editing transaction with only decimal
 * character references. No user markup, direct value assignment, clipboard or Enter. */
async function insertLines(element: ElementHandle, text: string) {
  const encoded = Array.from(text, c => `&#${c.codePointAt(0)};`).join("");
  return element.evaluate((el, payload) => {
    if (!(el instanceof HTMLElement) || !/^(?:&#\d{1,7};)+$/.test(payload.encoded)) return false;
    const allowed = el.dispatchEvent(new InputEvent("beforeinput", { bubbles:true, cancelable:true, composed:true, inputType:"insertText", data:payload.text }));
    const sel = document.getSelection();
    if (!allowed || !el.isConnected || !el.isContentEditable || el !== document.activeElement || !sel?.isCollapsed ||
        !sel.anchorNode || !el.contains(sel.anchorNode) || !/^(pre|pre-wrap|break-spaces)$/.test(getComputedStyle(el).whiteSpace) ||
        (el.childNodes.length !== 0 && !(el.childNodes.length === 1 && el.firstChild instanceof HTMLBRElement)) ||
        el.closest('[aria-readonly="true"],[aria-disabled="true"],[hidden],[inert]') || document.visibilityState !== "visible" ||
        document.querySelector('dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"]')) return false;
    return document.execCommand("insertHTML", false, payload.encoded);
  }, { text, encoded });
}

/** One specific element handle for preflight, focus, one edit and two reads. Never re-resolve
 * a locator on a replacement node. No alternate input after an attempt or a refusal. */
export async function pageDraft(page: Page, request: PageDraft, signal: AbortSignal,
  current: () => boolean, blocked: () => Promise<boolean>): Promise<PageDraftResult> {
  const r: PageDraftResult = { outcome: "refused", samples: 0, attempted: false, delivered: false };
  const stop = (reason: string): PageDraftResult => ({ ...r, outcome: r.attempted ? "unknown" : "refused", reason });
  const alive = () => !signal.aborted && current();
  const guard = async () => alive() && !await blocked() && alive();
  let handles: ElementHandle[] = [];
  try {
    if (!isPageDraftRef(request.ref) || !request.revision || !["auto", "check"].includes(request.action) ||
        !request.text.trim() || request.text.length > 2000 || request.before.length > 2000 ||
        /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\uD800-\uDFFF]/u.test(request.text) || !await guard()) return stop("Invalid or stale draft request.");
    handles = await page.getByRef(request.ref).elementHandles();
    if (handles.length !== 1) return stop("Missing or ambiguous page ref.");
    const el = handles[0];
    const sample = async (writing: boolean) => {
      if (!await guard()) return null;
      const view = await inspectElement(el, writing); r.samples++;
      return alive() ? view : null;
    };
    const write = request.action === "auto";
    const first = await sample(write);
    if (!first) return stop("Unsupported, obscured, sensitive or inactive field.");
    r.route = first.route;
    if ((first.route === "dom-input" && request.text.includes("\n")) || (first.max >= 0 && request.text.length > first.max))
      return stop("The control cannot accept this length or line break.");
    if (write && first.value !== request.text) {
      if (first.value !== request.before || first.decorated || (first.route === "dom-editable" && first.value !== ""))
        return stop("Initial text differs or rich markup would be replaced.");
      const literal = first.route === "dom-editable" && request.text.includes("\n");
      if (literal && !first.literal) return stop("No exact multiline capability in this editing host.");
      if (!first.focused) await el.focus();
      const next = await sample(true);
      if (!next || !next.focused || next.value !== request.before || next.route !== first.route || next.decorated || next.max !== first.max ||
          JSON.stringify(first.box) !== JSON.stringify(next.box) || !await guard()) return stop("Target, value or focus changed before fill.");
      if (literal && !next.literal) return stop("Multiline capability changed.");
      r.attempted = true;
      if (literal) {
        r.route = "dom-linebreaks";
        if (!await insertLines(el, request.text)) return stop("Multiline operation not confirmed. Do not retry.");
      } else await el.fill(request.text, { timeout: 1200 });
      r.delivered = true;
    }
    let last: string | undefined, same = 0;
    for (let i = 0; i < 6; i++) {
      if (i) await delay(65, undefined, {signal});
      const after = await sample(false);
      if (!after || after.route !== first.route || (r.attempted && !after.focused)) return stop("Lost the bound control or focus.");
      same = last === after.value ? same + 1 : 1; last = after.value;
      if (last === request.text && same >= 2 && await guard()) return { ...r, outcome: "verified", observed_units: last.length };
      if (last !== request.text && same >= 3) {
        let diff = 0;
        while (diff < last.length && diff < request.text.length && last[diff] === request.text[diff]) diff++;
        return { ...r, outcome: "mismatch", observed_units: last.length, first_difference: diff, reason: "Stable value difference; do not submit." };
      }
    }
    return stop("No stable value.");
  } catch { return stop("Page changed or operation interrupted. Never replay uncertain input."); }
  finally { await Promise.allSettled(handles.map(h => h.dispose())); }
}
