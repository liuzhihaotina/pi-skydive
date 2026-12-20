import type { ActionCapability } from "./action-capability.ts";
import type { WebAction } from "./web-browser.ts";

export const actionRoutes = ["native_uia", "native_input", "browser_locator", "browser_command", "browser_input", "unknown"] as const;
export const actionDeliveryModes = ["background", "foreground", "not_applicable", "unknown"] as const;
export const actionOutcomes = ["delivered", "refused", "unknown"] as const;
type ActionRoute = typeof actionRoutes[number];
type ActionDelivery = typeof actionDeliveryModes[number];
type ActionOutcome = typeof actionOutcomes[number];

/** One dispatch visible to the adapter, not an app postcondition or a trace inside the backend. */
export interface ActionAttempt {
  step: number;
  attempt: number;
  operation: string;
  requested_route: ActionRoute;
  observed_route: ActionRoute;
  requested_delivery: ActionDelivery;
  observed_delivery: ActionDelivery;
  outcome: ActionOutcome;
  code: string | null;
}

export function nativeAttempt(step: number, name: string, args: Record<string, unknown>, outcome: ActionOutcome = "unknown", evidence?: ActionCapability): ActionAttempt {
  const route = evidence?.route;
  const mode = args.delivery_mode;
  return { step, attempt: 0, operation: name,
    requested_route: args.uia_only === true || name === "semantic_action" || name === "invoke_menu" ? "native_uia" : "native_input",
    observed_route: route === "accessibility" ? "native_uia" : route === "native" || route === "posted" || route === "synthetic_events" ||
      (route === "global_input" && (name === "type_text" || name === "click") && evidence?.actual_delivery === "foreground") ? "native_input" : "unknown",
    requested_delivery: mode === "foreground" || mode === "background" ? mode : "not_applicable",
    observed_delivery: evidence?.actual_delivery ?? "unknown", outcome, code: evidence?.code ?? null };
}

const browserRoutes = {
  click: "browser_locator", hover: "browser_locator", fill: "browser_locator", type: "browser_locator",
  press: "browser_locator", check: "browser_locator", uncheck: "browser_locator", select: "browser_locator",
  focus: "browser_locator", wait: "browser_locator", scroll: "browser_input", timeline: "browser_input",
  wait_load: "browser_command", navigate: "browser_command", back: "browser_command", forward: "browser_command",
  reload: "browser_command", new_tab: "browser_command", switch_tab: "browser_command", close_tab: "browser_command",
  dialog: "browser_command", upload: "browser_command", wait_download: "browser_command",
  cancel_download: "browser_command", evaluate: "browser_command",
} as const satisfies Record<WebAction["action"], ActionRoute>;

/** The worker selects the dispatch by verb and target. A failed reply cannot confirm it reached that dispatch. */
export function browserAttempt(action: WebAction, frameId: string | undefined, outcome: ActionOutcome): ActionAttempt {
  const operation = frameId === undefined ? action.action : "click";
  const route = frameId !== undefined || ((operation === "type" || operation === "press") && !action.target)
    ? "browser_input" : browserRoutes[operation];
  return { step: 0, attempt: 0, operation, requested_route: route, observed_route: outcome === "delivered" ? route : "unknown",
    requested_delivery: "not_applicable", observed_delivery: "not_applicable", outcome, code: null };
}
