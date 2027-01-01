import { resolveFulfillmentCommands } from "./fulfillment.mjs";
import { matchesSignalGroupRules, signalGroups } from "./google-group-grants.mjs";
import { previewWorkspaceHandlers } from "./preview-workspace-worker.mjs";
import { platformAppUrl } from "./signal-handoff.mjs";

const provision = previewWorkspaceHandlers.provision;
export const productionWelcomeKey = "signal.production.onboarding";
const googlePrincipal = /^google:[A-Za-z0-9_-]{1,128}$/;
const workspaceOrigin = "http://research-billing-production.research.svc.cluster.local:8083";
const notificationOrigin = "http://platform-notification-billing-production.directus.svc.cluster.local:8084";

export function eligibleProductionBuyer(person, { publicSignup = false, emails } = {}) {
  return Boolean(person?.account && googlePrincipal.test(person.principal ?? "") && person.email &&
    (publicSignup || emails?.has(person.email.toLowerCase())));
}

export function acceptsProductionOffer(app, plan) {
  return app?.managedAppUrl === true && Boolean(platformAppUrl(app.appUrl)) && plan?.trialDays > 0 &&
    matchesSignalGroupRules(plan, "prod") &&
    plan.fulfillmentRules.some(rule => rule.event === "access_started" && rule.action === "run_app_handler" &&
      rule.target === provision && !Object.keys(rule.inputs ?? {}).length) &&
    plan.fulfillmentRules.some(rule => rule.event === "access_started" && rule.action === "queue_notification" &&
      rule.target === productionWelcomeKey && !Object.keys(rule.inputs ?? {}).length);
}

const setupResults = Object.freeze({ grant_group: "verified", run_app_handler: "ready" });

export function productionCheckoutProgress(order, commandsFor) {
  if (!order?.checkout || !["pending", "active"].includes(order.state)) return null;
  const plan = JSON.parse(order.snapshot);
  if (plan.googleGroups !== "prod" || !Array.isArray(plan.fulfillmentRules)) return null;
  const appName = plan.appName;
  if (!order.confirmed) return { status: "confirming", appName };

  const commands = commandsFor(order.id).filter(command => command.event === "access_started");
  const required = resolveFulfillmentCommands(plan, "access_started")
    .filter(command => Object.hasOwn(setupResults, command.action));
  const results = required.map(expected => commands.find(command =>
    command.action === expected.action && command.target === expected.target)?.result);
  if (results.some(result => ["review_required", "rejected"].includes(result))) return { status: "review", appName };
  if (required.length && required.every(({ action }, index) => results[index] === setupResults[action])) {
    return { status: "ready", appName, appUrl: platformAppUrl(plan.appUrl) };
  }
  return { status: "preparing", appName };
}

export function productionFulfillment({ store, getApp, request = fetch, now = Date.now }) {
  const [storage, access] = signalGroups("prod");
  let busy = false;

  function post(origin, path, data, timeout) {
    return request(new URL(path, origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
  }

  return async function run() {
    if (busy) return;
    busy = true;
    let command;
    try {
      command = store.pendingWorkspaceCommand(now(), provision, null, "prod") ??
        store.pendingOnboarding(now(), productionWelcomeKey, provision, storage, access, "prod");
      if (!command) return;
      if (!googlePrincipal.test(command.principal ?? "") ||
          (command.inputs && Object.keys(JSON.parse(command.inputs)).length)) {
        store.completeFulfillmentCommand(command, "rejected");
        return;
      }
      if (store.get(command.order_id)?.state !== "active") {
        store.completeFulfillmentCommand(command, "skipped");
        return;
      }
      if (command.action === "run_app_handler") {
        const response = await post(workspaceOrigin, `/v1/orders/${command.order_id}/workspace`,
          { principal: command.principal }, 35_000);
        if ([400, 409].includes(response.status)) {
          store.completeFulfillmentCommand(command, "review_required");
          return;
        }
        if (!response.ok || (await response.json()).result !== "ready") throw new Error("Workspace not ready.");
        store.completeFulfillmentCommand(command, "ready");
        return;
      }

      const app = await getApp(command.app);
      const appUrl = app?.managedAppUrl && platformAppUrl(app.appUrl);
      if (!appUrl) throw new Error("Application URL unavailable.");
      if (store.get(command.order_id)?.state !== "active") return;
      const response = await post(notificationOrigin, "/v1/signal/production/onboarding",
        { order_id: command.order_id, email: command.email.toLowerCase(), app_url: appUrl }, 20_000);
      if (response.status === 409) {
        store.completeFulfillmentCommand(command, "review_required");
        return;
      }
      if (!response.ok) throw new Error("Welcome email intake unavailable.");
      const receipt = await response.json();
      if (receipt.ok !== true || !receipt.notification_request_id ||
          !["scheduled", "dispatching", "queued", "processing", "sent"].includes(receipt.status)) {
        throw new Error("Welcome email intake did not confirm the request.");
      }
      store.completeFulfillmentCommand(command, "accepted");
    } catch {
      if (command) store.deferFulfillmentCommand(command, now() + 30_000);
      console.warn("Signal production fulfillment will be retried.");
    } finally {
      busy = false;
    }
  };
}
