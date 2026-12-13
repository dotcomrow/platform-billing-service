const workspaceOrigin = "http://research-billing-preview.research.svc.cluster.local:8081";
const provisionHandler = "signal.provision-workspace";
const cleanupHandler = "signal.cleanup-workspace";

export const previewWorkspaceHandlers = {
  provision: provisionHandler,
  cleanup: cleanupHandler,
};

export function previewWorkspaceWorker({ store, origin, request = fetch, now = Date.now }) {
  if (origin !== workspaceOrigin) throw new Error("Configure the private Research billing preview service.");
  let busy = false;
  return async function run() {
    if (busy) return;
    busy = true;
    let command;
    try {
      command = store.pendingWorkspaceCommand(now(), provisionHandler, cleanupHandler);
      if (!command) return;
      const provision = command.target === provisionHandler;
      if (provision && command.state !== "active") {
        store.completeFulfillmentCommand(command, "skipped");
        return;
      }
      if (!/^google:[A-Za-z0-9_-]{1,128}$/.test(command.principal ?? "") ||
          (!provision && command.state !== "ended") ||
          (command.inputs && Object.keys(JSON.parse(command.inputs)).length)) {
        store.completeFulfillmentCommand(command, "rejected");
        return;
      }
      const response = await request(new URL(`/v1/orders/${command.order_id}/workspace`, origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: provision ? "provision" : "cleanup", principal: command.principal }),
        signal: AbortSignal.timeout(provision ? 35_000 : 100_000),
        redirect: "error",
      });
      if ([400, 409].includes(response.status)) {
        store.completeFulfillmentCommand(command, !provision && response.status === 409 ? "review_required" : "rejected");
        return;
      }
      if (!response.ok) throw new Error("Preview workspace service unavailable.");
      const { result } = await response.json();
      if (provision ? !["ready", "closed"].includes(result) : result !== "cleaned") {
        throw new Error("Invalid preview workspace response.");
      }
      store.completeFulfillmentCommand(command, result);
    } catch {
      if (command) store.deferFulfillmentCommand(command, now() + 30_000);
      console.warn("Signal preview workspace action will be retried.");
    } finally {
      busy = false;
    }
  };
}
