import type { NativePlatform } from "./observation-source.ts";

/** Evidence for one attempted action. Delivery is not an app postcondition or a promise about later actions. */
export interface ActionCapability {
  scope: "attempted_action_only";
  basis: "native_receipt";
  operation: string;
  native_tool: string;
  requested_delivery: "background" | "foreground";
  actual_delivery: "background" | "foreground" | "unknown";
  background: "delivered" | "unavailable" | "unknown";
  foreground: "delivered" | "suggested" | "unknown";
  unsupported: boolean;
  route: string | null;
  event_kind: string | null;
  /** Posted mouse messages do not update the Windows button state some apps use during motion. */
  limitation?: "posted_drag_motion_unverified";
  /** Native semantic evidence only; app effect and focus need independent readback. */
  semantic?: { pattern: string | null; app_effect: "unverified"; focus: "unverified"; physical_fallback: false };
  code: string | null;
}

/** A second route is only safe after an unambiguous pre-dispatch rejection.
 * Old drivers can return a refusal code alone. Never treat a contradictory flag,
 * a delivered prefix or malformed evidence as an assurance of no input. */
export function backgroundDisposition(state: Record<string, unknown>): "refused" | "unknown" | undefined {
  if (state.code !== "background_unavailable" && state.code !== "background_occluded") return;
  const clean = (r: Record<string, unknown>) =>
    [r.status, r.effect].every(value => value === undefined || value === "refused") &&
    [r.attempted, r.delivered, r.pointer_attempted, r.pointer_delivered, r.fallback].every(value => value === undefined || value === false) &&
    [r.attempted_prefix, r.delivered_prefix, r.events_sent, r.sent_count].every(value => value === undefined || value === 0) &&
    [r.attempted_axes, r.delivered_axes].every(value => value === undefined || (Array.isArray(value) && value.length === 0));
  const d = state.delivery;
  if (!clean(state) || (d !== undefined && (!d || typeof d !== "object" || Array.isArray(d) || !clean(d as Record<string, unknown>)))) return "unknown";
  return "refused";
}

// Old and enveloped Windows MCP receipts identify the posted drag in text, without a specific structured route.
const WINDOWS_POSTED_DRAG = /^(?:✅ |Sent, effect not verified: )Posted drag(?: \((?:right|middle) button\))? to pid \d+ from window-pixel /m;

/** Project only explicit native delivery/refusal evidence. Requested mode and toolkit labels prove nothing. */
export function actionCapability(operation: string, nativeTool: string, requested: "background" | "foreground",
  status: "delivered" | "refused" | "unknown", native: Record<string, unknown>,
  backend?: { platform?: NativePlatform; message: string }): ActionCapability {
  const delivery = native.delivery as { mode?: unknown } | undefined;
  const escalation = native.escalation as { recommended?: unknown } | undefined;
  const mode = ["move_pointer", "scroll_at"].includes(nativeTool) ? native.delivery_mode ?? delivery?.mode : delivery?.mode;
  const actual = mode === "background" || mode === "foreground" ? mode : "unknown";
  const code = typeof native.code === "string" ? native.code : null;
  const unavailable = status === "refused" && ["background_unavailable", "background_occluded", "background_uipi_blocked"].includes(code ?? "");
  const delivered = status === "delivered" && !["suspected_noop", "partial", "refused", "unknown"].includes(String(native.effect));
  const route = typeof native.route === "string" ? native.route : null;
  const postedDrag = delivered && actual !== "foreground" && nativeTool === "drag" && backend?.platform === "windows"
    && (route === "posted" || WINDOWS_POSTED_DRAG.test(backend.message));
  return { scope: "attempted_action_only", basis: "native_receipt", operation, native_tool: nativeTool,
    requested_delivery: requested, actual_delivery: actual,
    background: unavailable ? "unavailable" : delivered && actual === "background" ? "delivered" : "unknown",
    foreground: delivered && actual === "foreground" ? "delivered" : unavailable && escalation?.recommended === "foreground" ? "suggested" : "unknown",
    unsupported: status === "refused" && ["key_hold_unavailable", "held_path_unavailable", "semantic_pattern_unsupported"].includes(code ?? ""),
    route, ...(postedDrag ? { limitation: "posted_drag_motion_unverified" as const } : {}),
    event_kind: typeof native.event_kind === "string" ? native.event_kind : null, code,
    ...(nativeTool === "semantic_action" && native.route === "accessibility" && (status === "delivered" || native.fallback === false)
      ? { semantic: { pattern: typeof native.pattern === "string" ? native.pattern : null, app_effect: "unverified" as const,
        focus: "unverified" as const, physical_fallback: false as const } } : {}) };
}
