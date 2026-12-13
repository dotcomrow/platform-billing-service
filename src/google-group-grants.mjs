import { previewWorkspaceHandlers } from "./preview-workspace-worker.mjs";

const storageGroup = "suncoast-research-storage-1gb";
const accessGroupByChannel = Object.freeze({
  preview: "suncoast-research-preview-testers",
  prod: "research_application_users",
});

export function signalGroups(channel) {
  return Object.hasOwn(accessGroupByChannel, channel) ? [storageGroup, accessGroupByChannel[channel]] : [];
}

export function matchesSignalGroupRules(plan, channel) {
  const expected = signalGroups(channel);
  return expected.length === 2 && plan.groups.length === expected.length &&
    expected.every(group => plan.groups.includes(group)) &&
    plan.fulfillmentRules?.some(rule => rule.event === "access_started" && rule.action === "grant_plan_groups") &&
    (channel !== "preview" || plan.fulfillmentRules.some(rule => rule.event === "access_started" &&
      rule.action === "run_app_handler" && rule.target === previewWorkspaceHandlers.provision &&
      !Object.keys(rule.inputs ?? {}).length));
}

export function signalMembershipClient(origin, request = fetch) {
  if (origin !== "http://platform-google-groups.platform-google-groups.svc.cluster.local:8080") {
    throw new Error("Configure the private platform Google Groups service.");
  }
  async function call(action, body, expected) {
    const response = await request(new URL(`/v1/signal/preview/${action}`, origin), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok || (await response.json()).result !== expected) {
      throw new Error("The platform Google Groups service did not confirm the request.");
    }
  }
  return {
    checkBuyer: email => call("check", { email }, "ready"),
    ensureMember: (group, email) => call("memberships", { group, email }, "verified"),
  };
}

export function googleGroupGrantWorker({ store, ensureMember, channel, allowedEmails, now = Date.now }) {
  const [storage, access] = signalGroups(channel);
  if (!storage || !access || !allowedEmails.size) throw new Error("Configure a scoped Google Groups worker.");
  let busy = false;
  return async function run() {
    if (busy) return;
    busy = true;
    let command;
    try {
      command = store.pendingGoogleGroupGrant(now(), channel, storage, access, previewWorkspaceHandlers.provision);
      if (!command) return;
      const email = command.email.trim().toLowerCase();
      if (!allowedEmails.has(email) || !/^google:[A-Za-z0-9_-]{1,128}$/.test(command.principal ?? "")) {
        store.completeFulfillmentCommand(command, "rejected");
        return;
      }
      await ensureMember(command.target, email);
      store.completeFulfillmentCommand(command, "verified");
    } catch {
      if (command) store.deferFulfillmentCommand(command, now() + 30_000);
      console.warn("Google Groups fulfillment will be retried.");
    } finally {
      busy = false;
    }
  };
}
