import { signalGroups } from "./google-group-grants.mjs";
import { previewWorkspaceHandlers } from "./preview-workspace-worker.mjs";

const serviceOrigin = "http://platform-notification-billing-preview.directus.svc.cluster.local:8082";
export const signalPreviewOnboardingKey = "signal.preview.onboarding";
const acceptedStatuses = new Set(["scheduled", "dispatching", "queued", "processing", "sent"]);

export function previewOnboardingWorker({ store, origin, readPreviewEmails, request = fetch, now = Date.now }) {
  if (origin !== serviceOrigin) throw new Error("Configure the private Signal preview notification service.");
  const [storage, access] = signalGroups("preview");
  let busy = false;
  return async function run() {
    if (busy) return;
    busy = true;
    let command;
    try {
      command = store.pendingPreviewOnboarding(now(), signalPreviewOnboardingKey, previewWorkspaceHandlers.provision, storage, access);
      if (!command) return;
      const email = command.email.trim().toLowerCase();
      const allowedEmails = await readPreviewEmails();
      if ((command.inputs && Object.keys(JSON.parse(command.inputs)).length) ||
          !allowedEmails.has(email) || !/^google:[A-Za-z0-9_-]{1,128}$/.test(command.principal ?? "")) {
        store.completeFulfillmentCommand(command, "rejected");
        return;
      }
      if (store.get(command.order_id)?.state !== "active") return;
      const response = await request(new URL("/v1/signal/preview/onboarding", origin), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: command.order_id, email }),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 409) {
        store.completeFulfillmentCommand(command, "rejected");
        return;
      }
      if (!response.ok) throw new Error("Preview onboarding intake unavailable.");
      const receipt = await response.json();
      if (receipt.ok !== true || !receipt.notification_request_id || !acceptedStatuses.has(receipt.status)) {
        throw new Error("Preview onboarding intake did not confirm the request.");
      }
      store.completeFulfillmentCommand(command, "accepted");
    } catch {
      if (command) store.deferFulfillmentCommand(command, now() + 30_000);
      console.warn("Signal preview onboarding email handoff will be retried.");
    } finally {
      busy = false;
    }
  };
}
