import assert from "node:assert/strict";
import test from "node:test";
import { signalGroups } from "../src/google-group-grants.mjs";
import { previewNotificationWorker, signalPreviewCancellationKey, signalPreviewOnboardingKey } from "../src/preview-notifications.mjs";
import { previewWorkspaceHandlers } from "../src/preview-workspace-worker.mjs";
import { openStore } from "../src/store.mjs";

const origin = "http://platform-notification-billing-preview.directus.svc.cluster.local:8082";
const email = "preview@example.test";
const app = { key: "research", name: "Signal", appUrl: "https://research-preview.suncoast.systems/" };
const plan = {
  key: "storage-1gb",
  groups: signalGroups("preview"),
  googleGroups: "preview",
  fulfillmentRules: [
    { event: "access_started", action: "grant_plan_groups" },
    { event: "access_started", action: "run_app_handler", target: previewWorkspaceHandlers.provision },
    { event: "access_started", action: "queue_notification", target: signalPreviewOnboardingKey },
  ],
};
const command = (order, action, target) => ({ order_id: order.id, event: "access_started", action, target });
const emailStatus = (store, order) => store.commands(order.id).find(item => item.target === signalPreviewOnboardingKey).result;
const response = (status, body) => new Response(JSON.stringify(body), { status });

function orderWithAccess(store, suffix = "fixture", snapshot = plan) {
  const order = store.reserve({ account: suffix, email, principal: `google:${suffix}` }, app, snapshot);
  store.applySubscription(order.id, `sub_${suffix}`, true, false, { trialVerified: true });
  store.completeFulfillmentCommand(command(order, "run_app_handler", previewWorkspaceHandlers.provision), "ready");
  for (const group of snapshot.groups) store.completeGoogleGroupGrant(command(order, "grant_group", group));
  return order;
}

test("preview onboarding waits for confirmed checkout, workspace and both memberships and retries without duplicate acceptance", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = store.reserve({ account: "fixture", email, principal: "google:fixture" }, app, plan);
  let clock = 0;
  const submissions = [];
  const run = previewNotificationWorker({
    store, origin, readPreviewEmails: async () => new Set([email]), now: () => clock,
    request: async (url, options) => {
      assert.equal(url.href, `${origin}/v1/signal/preview/onboarding`);
      assert.equal(options.redirect, "error");
      submissions.push(JSON.parse(options.body));
      if (submissions.length === 1) return response(503, {});
      if (submissions.length === 2) return response(200, { ok: true, status: "queued" });
      return response(200, { ok: true, duplicate: true, status: "scheduled", notification_request_id: "fixture" });
    },
  });
  await run();
  store.applySubscription(order.id, "sub_fixture", true, false, { trialVerified: true });
  await run();
  store.completeFulfillmentCommand(command(order, "run_app_handler", previewWorkspaceHandlers.provision), "ready");
  store.completeGoogleGroupGrant(command(order, "grant_group", plan.groups[0]));
  await run();
  assert.deepEqual(submissions, []);
  store.completeGoogleGroupGrant(command(order, "grant_group", plan.groups[1]));
  await Promise.all([run(), run()]);
  await run();
  assert.equal(submissions.length, 1);
  assert.equal(emailStatus(store, order), undefined);
  clock += 30_000;
  await run();
  assert.equal(emailStatus(store, order), undefined);
  clock += 30_000;
  await run();
  await run();
  assert.deepEqual(submissions, Array(3).fill({ email, order_id: order.id }));
  assert.equal(emailStatus(store, order), "accepted");
});

test("ended, production and no-longer-allowlisted orders do not send a preview welcome", async () => {
  const store = openStore(":memory:", "sandbox");
  const ended = orderWithAccess(store, "ended");
  store.applySubscription(ended.id, "sub_ended", false, false, { canceled: true });
  const production = orderWithAccess(store, "production", { ...plan, googleGroups: "prod", groups: signalGroups("prod") });
  const removed = orderWithAccess(store, "removed");
  let sent = 0;
  const run = previewNotificationWorker({
    store, origin, readPreviewEmails: async () => new Set(), request: async () => { sent += 1; },
  });
  await run();
  await run();
  assert.equal(sent, 0);
  assert.equal(emailStatus(store, ended), undefined);
  assert.equal(emailStatus(store, production), undefined);
  assert.equal(emailStatus(store, removed), "rejected");
  assert.throws(() => previewNotificationWorker({ store, origin: "https://billing.suncoast.systems" }));
});

test("a terminal delivery conflict stays visible for review and is never resubmitted", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = orderWithAccess(store);
  let sent = 0;
  const run = previewNotificationWorker({
    store, origin, readPreviewEmails: async () => new Set([email]),
    request: async () => {
      sent += 1;
      return response(409, { ok: false });
    },
  });
  await run();
  await run();
  assert.equal(sent, 1);
  assert.equal(emailStatus(store, order), "rejected");
});

const cancellationPlan = {
  ...plan,
  fulfillmentRules: [
    ...plan.fulfillmentRules.filter(rule => rule.action !== "queue_notification"),
    { event: "subscription_canceled", action: "run_app_handler", target: previewWorkspaceHandlers.cleanup },
    { event: "subscription_canceled", action: "queue_notification", target: signalPreviewCancellationKey },
  ],
};
const afterCancellation = (order, action, target) => ({
  order_id: order.id, event: "subscription_canceled", action, target,
});

test("the cancellation email waits for effective cancellation, workspace cleanup, and resolution of both grants", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = orderWithAccess(store, "fixture", cancellationPlan);
  const submissions = [];
  const run = previewNotificationWorker({
    store, origin, readPreviewEmails: async () => new Set([email]),
    request: async (url, options) => {
      submissions.push({ path: url.pathname, body: JSON.parse(options.body) });
      return response(202, { ok: true, status: "scheduled", notification_request_id: "cancellation" });
    },
  });
  const complete = (action, target, result) => store.completeFulfillmentCommand(afterCancellation(order, action, target), result);
  store.applySubscription(order.id, "sub_fixture", true, false, { periodEnd: 10, cancelAt: 10 });
  await run();
  assert.equal(store.commands(order.id).some(item => item.target === signalPreviewCancellationKey), false);
  store.applySubscription(order.id, "sub_fixture", false, false, { canceled: true });
  await run();
  complete("revoke_group", plan.groups[0], "revoked");
  complete("revoke_group", plan.groups[1], "preserved");
  await run();
  assert.deepEqual(submissions, []);
  complete("run_app_handler", previewWorkspaceHandlers.cleanup, "cleaned");
  store.applySubscription(order.id, "sub_fixture", false, false, { canceled: true });
  await run();
  await run();
  assert.deepEqual(submissions, [{ path: "/v1/signal/preview/cancellation", body: { order_id: order.id, email } }]);
  assert.equal(store.commands(order.id).find(item => item.target === signalPreviewCancellationKey).result, "accepted");
});

test("cancellation email stays pending when a membership cleanup requires review", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = orderWithAccess(store, "fixture", cancellationPlan);
  store.applySubscription(order.id, "sub_fixture", false, false, { canceled: true });
  store.completeFulfillmentCommand(afterCancellation(order, "run_app_handler", previewWorkspaceHandlers.cleanup), "cleaned");
  store.completeFulfillmentCommand(afterCancellation(order, "revoke_group", plan.groups[0]), "review_required");
  store.completeFulfillmentCommand(afterCancellation(order, "revoke_group", plan.groups[1]), "revoked");
  let submissions = 0;
  const run = previewNotificationWorker({
    store, origin, readPreviewEmails: async () => new Set([email]),
    request: async () => { submissions += 1; },
  });
  await run();
  assert.equal(submissions, 0);
  assert.equal(store.commands(order.id).find(item => item.target === signalPreviewCancellationKey).result, undefined);
});
