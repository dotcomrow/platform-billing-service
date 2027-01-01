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
    (channel !== "preview" || [
      ["access_started", previewWorkspaceHandlers.provision],
      ["subscription_canceled", previewWorkspaceHandlers.cleanup],
    ].every(([event, target]) => plan.fulfillmentRules.some(rule => rule.event === event &&
      rule.action === "run_app_handler" && rule.target === target && !Object.keys(rule.inputs ?? {}).length)));
}

export function signalMembershipClient(origin, request = fetch, channel = "preview") {
  const port = channel === "prod" ? 8085 : 8080;
  const path = channel === "prod" ? "production" : "preview";
  if (origin !== `http://platform-google-groups.platform-google-groups.svc.cluster.local:${port}`) {
    throw new Error("Configure the private platform Google Groups service.");
  }
  async function call(action, body, ...expected) {
    const response = await request(new URL(`/v1/signal/${path}/${action}`, origin), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    const payload = response.ok ? await response.json() : null;
    if (!expected.includes(payload?.result)) {
      throw new Error("The platform Google Groups service did not confirm the request.");
    }
    return payload;
  }
  return {
    checkBuyer: email => call("check", { email }, "ready"),
    ensureMember: async (group, email) => (await call("memberships", { group, email }, "verified")).receipt,
    removeOwnedMember: async (group, email, receipt) =>
      (await call("revoke", { group, email, receipt }, "revoked", "preserved")).result,
  };
}

export function googleGroupGrantWorker({ store, ensureMember, removeOwnedMember, channel, readPreviewEmails, now = Date.now }) {
  const [storage, access] = signalGroups(channel);
  if (!storage || !access || (channel === "preview" && typeof readPreviewEmails !== "function")) throw new Error("Configure a scoped Google Groups worker.");
  let busy = false;
  return async function run() {
    if (busy) return;
    busy = true;
    let command;
    try {
      command = store.pendingGoogleGroupRevocation(now(), channel, storage, access) ??
        store.pendingGoogleGroupGrant(now(), channel, storage, access, previewWorkspaceHandlers.provision);
      if (!command) return;
      const email = command.email.trim().toLowerCase();
      const allowed = channel === "prod" || (await readPreviewEmails()).has(email);
      if (!allowed || !/^google:[A-Za-z0-9_-]{1,128}$/.test(command.principal ?? "")) {
        store.completeFulfillmentCommand(command, "rejected");
        return;
      }
      if (command.action === "grant_group") {
        store.markGoogleGroupGrantStarted(command);
        const receipt = await ensureMember(command.target, email);
        // After an interrupted write, an existing membership might be the unrecorded result of that write.
        store.completeGoogleGroupGrant(command, receipt === null && command.attempted ? undefined : receipt);
        return;
      }
      const receipt = command.grant_inputs ? JSON.parse(command.grant_inputs).receipt : undefined;
      if (receipt === undefined && (command.grant_result === "verified" || command.grant_inputs != null)) {
        store.completeFulfillmentCommand(command, "review_required");
        console.warn("A canceled subscription has a Google Group membership with unknown ownership.");
        return;
      }
      const result = receipt ? await removeOwnedMember(command.target, email, receipt) : "preserved";
      store.completeFulfillmentCommand(command, result);
    } catch {
      if (command) store.deferFulfillmentCommand(command, now() + 30_000);
      console.warn("Google Groups fulfillment will be retried.");
    } finally {
      busy = false;
    }
  };
}
