import assert from "node:assert/strict";
import test from "node:test";
import { openStore } from "../src/store.mjs";
import { previewWorkspaceHandlers, previewWorkspaceWorker } from "../src/preview-workspace-worker.mjs";

const origin = "http://research-billing-preview.research.svc.cluster.local:8081";
const identity = { account: "test-account", email: "signal@example.test", principal: "google:fixture" };
const app = { key: "research", name: "Signal", appUrl: "https://research-preview.suncoast.systems" };
const plan = { key: "fixture", groups: [], fulfillmentRules: [
  { event: "access_started", action: "run_app_handler", target: previewWorkspaceHandlers.provision },
  { event: "subscription_canceled", action: "run_app_handler", target: previewWorkspaceHandlers.cleanup },
] };

test("only confirmed sandbox Stripe lifecycle events run Signal handlers and transient failures retry", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = store.reserve(identity, app, plan, "stripe");
  let now = 0;
  let unavailable = true;
  const requests = [];
  const run = previewWorkspaceWorker({ store, origin, now: () => now, async request(url, options) {
    const body = JSON.parse(options.body);
    requests.push(body);
    assert.equal(url.href, origin + `/v1/orders/${order.id}/workspace`);
    assert.equal(options.redirect, "error");
    if (unavailable) return new Response(null, { status: 503 });
    return Response.json({ result: body.action === "provision" ? "ready" : "cleaned" });
  } });
  await run();
  assert.deepEqual(requests, []);
  store.applySubscription(order.id, "sub_fixture", true, false, { trialVerified: true });
  await run();
  unavailable = false;
  await run();
  assert.equal(requests.length, 1);
  now = 30_000;
  await run();
  assert.deepEqual(store.commands(order.id).map(command => command.result), ["ready"]);
  store.applySubscription(order.id, "sub_fixture", true, false, { periodEnd: 150, cancelAt: 150 });
  await run();
  assert.equal(requests.length, 2);
  store.applySubscription(order.id, "sub_fixture", false, false, { canceled: true });
  store.applySubscription(order.id, "sub_fixture", false, false, { canceled: true });
  await run();
  await run();
  assert.deepEqual(requests, [
    { action: "provision", principal: identity.principal },
    { action: "provision", principal: identity.principal },
    { action: "cleanup", principal: identity.principal },
  ]);
  assert.deepEqual(store.commands(order.id).map(command => command.result), ["ready", "cleaned"]);
});

test("an ended order skips unused activation and malformed or unrelated commands cannot reach Research", async () => {
  const store = openStore(":memory:", "sandbox");
  const noOwner = store.reserve({ ...identity, principal: null }, app, plan, "stripe");
  store.applySubscription(noOwner.id, "sub_invalid", true, true);
  store.applySubscription(noOwner.id, "sub_invalid", false, false, { canceled: true });
  const other = store.reserve(identity, { ...app, key: "other" }, plan, "stripe");
  store.applySubscription(other.id, "sub_other", true, true);
  const demo = store.reserve({ ...identity, account: "demo" }, app, plan, "demo");
  store.applySubscription(demo.id, "demo:fixture", true, true);

  let requests = 0;
  const run = previewWorkspaceWorker({ store, origin, request: async () => { requests++; } });
  await run();
  await run();
  await run();
  assert.equal(requests, 0);
  assert.deepEqual(store.commands(noOwner.id).map(command => command.result), ["skipped", "rejected"]);
  assert.deepEqual(store.commands(other.id).map(command => command.result), [undefined]);
  assert.deepEqual(store.commands(demo.id).map(command => command.result), [undefined]);
  assert.throws(() => previewWorkspaceWorker({ store, origin: "https://unexpected.test" }));
});
