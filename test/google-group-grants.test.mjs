import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import { stripeSandbox } from "../src/checkout.mjs";
import { googleDirectory } from "../src/google-groups/directory.mjs";
import { createMembershipService } from "../src/google-groups/service.mjs";
import { googleGroupGrantWorker, matchesSignalGroupRules, signalGroups, signalMembershipClient } from "../src/google-group-grants.mjs";
import { previewWorkspaceHandlers, previewWorkspaceWorker } from "../src/preview-workspace-worker.mjs";
import { openStore } from "../src/store.mjs";

const email = "signal@example.test";
const identity = { account: "test-account", email, principal: "google:fixture" };
const app = { key: "research", name: "Signal", appUrl: "https://research-preview.suncoast.systems" };
const plan = {
  key: "storage-1gb",
  stripePrice: "price_signal",
  trialDays: 30,
  groups: signalGroups("preview"),
  googleGroups: "preview",
  fulfillmentRules: [
    { event: "access_started", action: "grant_plan_groups" },
    { event: "access_started", action: "run_app_handler", target: previewWorkspaceHandlers.provision },
    { event: "subscription_canceled", action: "run_app_handler", target: previewWorkspaceHandlers.cleanup },
  ],
};

test("the preview and production group mappings are distinct and exact", () => {
  assert.deepEqual(signalGroups("preview"), ["suncoast-research-storage-1gb", "suncoast-research-preview-testers"]);
  assert.deepEqual(signalGroups("prod"), ["suncoast-research-storage-1gb", "research_application_users"]);
  assert.equal(matchesSignalGroupRules(plan, "preview"), true);
  assert.equal(matchesSignalGroupRules(plan, "prod"), false);
  assert.equal(matchesSignalGroupRules({ ...plan, groups: signalGroups("prod") }, "preview"), false);
  assert.equal(matchesSignalGroupRules({ ...plan, fulfillmentRules: plan.fulfillmentRules.slice(0, 2) }, "preview"), false);
});

const meshOrigin = "http://platform-google-groups.platform-google-groups.svc.cluster.local:8080";
async function testServer(t, directory) {
  const server = createMembershipService({ directory, readPreviewEmails: async () => email });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("a signed sandbox checkout creates the workspace before granting storage and preview access through the service", async t => {
  const store = openStore(":memory:", "sandbox");
  const order = store.reserve(identity, app, plan);
  store.setCheckout(order.id, "cs_test_trial");
  store.setCustomer(order.id, "cus_fixture");
  const writes = [];
  const ready = [];
  const revocations = [];
  const receipt = { name: "groups/group_fixture/memberships/billing_fixture", createTime: "2026-12-13T00:00:00Z" };
  const local = await testServer(t, {
    async checkGroup(group) { ready.push(group); },
    async ensureMember(group, member) {
      assert.equal(member, email);
      writes.push(group);
      if (writes.length === 1) throw new Error("temporary directory failure");
      return receipt;
    },
    async removeOwnedMember(group, member, receivedReceipt) {
      assert.equal(member, email);
      assert.deepEqual(receivedReceipt, receipt);
      revocations.push(group);
      if (revocations.length === 1) throw new Error("temporary directory failure during removal");
      return "revoked";
    },
  });
  const membership = signalMembershipClient(meshOrigin, (url, options) => {
    assert.equal(url.origin, meshOrigin);
    assert.equal(options.redirect, "error");
    return fetch(new URL(url.pathname, local), options);
  });
  await membership.checkBuyer(email);
  assert.deepEqual(ready.sort(), [...plan.groups].sort());
  assert.deepEqual(writes, []);

  const key = "sk_test_fixture";
  const secret = "whsec_signal_fixture";
  const { webhooks } = new Stripe(key);
  const cardSelectedSession = {
    id: "cs_test_trial", livemode: false, status: "complete", mode: "subscription", customer: "cus_fixture",
    client_reference_id: order.id, payment_method_collection: "always", amount_total: 0,
    payment_status: "no_payment_required", subscription: "sub_preview",
    line_items: { data: [{ price: { id: plan.stripePrice }, quantity: 1 }] },
  };
  let subscriptionStatus = "trialing";
  let cancelAtPeriodEnd = false;
  const payment = stripeSandbox({ key, secret, store, origin: "https://billing-preview.suncoast.systems" }, {
    webhooks,
    checkout: { sessions: { retrieve: async () => cardSelectedSession } },
    subscriptions: { retrieve: async () => ({
      livemode: false, customer: "cus_fixture", status: subscriptionStatus, cancel_at_period_end: cancelAtPeriodEnd,
      trial_end: Math.floor(Date.now() / 1000) + 2592000,
      items: { data: [{ price: { id: plan.stripePrice }, quantity: 1, current_period_end: 1_800_000_000 }] },
    }) },
  });
  const payload = JSON.stringify({
    id: "evt_preview", type: "checkout.session.completed", livemode: false,
    data: { object: { id: "cs_test_trial", metadata: { suncoast_order: order.id } } },
  });
  const signature = webhooks.generateTestHeaderString({ payload, secret });
  const approved = payment.verifyWebhook(payload, { "stripe-signature": signature });
  let now = 0;
  const run = googleGroupGrantWorker({
    store, ensureMember: membership.ensureMember, removeOwnedMember: membership.removeOwnedMember, channel: "preview",
    readPreviewEmails: async () => new Set([email]), now: () => now,
  });
  const workspaceActions = [];
  const provision = previewWorkspaceWorker({
    store, origin: "http://research-billing-preview.research.svc.cluster.local:8081",
    request: async (_url, options) => {
      const command = JSON.parse(options.body);
      workspaceActions.push(command.action);
      return Response.json({ result: command.action === "cleanup" ? "cleaned" : "ready" });
    },
  });
  await run();
  await payment.handleEvent(approved);
  await run();
  assert.deepEqual(writes, []);
  await provision();
  await run();
  await run();
  assert.deepEqual(writes, [plan.groups[0]]);
  now += 30_000;
  await run();
  await run();
  await payment.handleEvent(approved);
  await run();
  assert.deepEqual(writes, [plan.groups[0], ...plan.groups]);
  assert.deepEqual(store.commands(order.id).filter(c => c.action === "grant_group").map(c => c.result),
    ["verified", "verified"]);

  async function deliver(type) {
    const payload = JSON.stringify({ type, livemode: false, data: { object: { id: "sub_preview" } } });
    const signature = webhooks.generateTestHeaderString({ payload, secret });
    await payment.handleEvent(payment.verifyWebhook(payload, { "stripe-signature": signature }));
  }
  cancelAtPeriodEnd = true;
  await deliver("customer.subscription.updated");
  await run();
  await provision();
  assert.equal(store.get(order.id).state, "active");
  assert.deepEqual(revocations, []);
  assert.deepEqual(workspaceActions, ["provision"]);

  subscriptionStatus = "canceled";
  await deliver("customer.subscription.deleted");
  await run();
  await run();
  await provision();
  now += 30_000;
  await run();
  await deliver("customer.subscription.deleted");
  await run();
  await provision();
  assert.equal(store.get(order.id).state, "ended");
  assert.deepEqual(revocations, [plan.groups[1], plan.groups[0], plan.groups[1]]);
  assert.deepEqual(workspaceActions, ["provision", "cleanup"]);
  assert.deepEqual(store.commands(order.id).filter(c => c.action === "revoke_group").map(c => c.result), ["revoked", "revoked"]);
});

test("the private service rejects other members, production groups, and unrecognized operations", async t => {
  const local = await testServer(t, {
    checkGroup() { assert.fail("Invalid request reached Google"); },
    ensureMember() { assert.fail("Invalid request reached Google"); },
  });
  const post = (action, data) => fetch(local + "/v1/signal/preview/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  assert.equal((await post("memberships", { group: "research_application_users", email })).status, 403);
  assert.equal((await post("memberships", { group: plan.groups[0], email: "other@example.test" })).status, 403);
  assert.equal((await post("check", { email, channel: "prod" })).status, 400);
  assert.equal((await post("revoke", { group: plan.groups[0], email })).status, 400);
  const receipt = { name: "groups/group_fixture/memberships/billing_fixture", createTime: "2026-12-13T00:00:00Z" };
  assert.equal((await post("revoke", { group: "research_application_users", email, receipt })).status, 403);
  assert.equal((await post("revoke", { group: plan.groups[0], email: "other@example.test", receipt })).status, 403);
});

test("Cloud Identity records creation, removes only the matching regular member, and preserves unrelated access", async () => {
  const receipt = { name: "groups/group_fixture/memberships/billing_fixture", createTime: "2026-12-13T00:00:00Z" };
  let member;
  let productionAccess = false;
  let previewAccess = false;
  let writes = 0;
  let deletes = 0;
  const directory = googleDirectory({ getAccessToken: async () => ({ token: "fixture" }) },
    async (url, options) => {
      assert.equal(url.origin, "https://cloudidentity.googleapis.com");
      assert.equal(options.redirect, "error");
      switch (url.pathname) {
        case "/v1/groups:lookup": {
          const group = url.searchParams.get("groupKey.id");
          const names = {
            "research_application_users@suncoast.systems": "groups/prod_fixture",
            "suncoast-research-preview-testers@suncoast.systems": "groups/preview_fixture",
          };
          return Response.json({ name: names[group] ?? "groups/group_fixture" });
        }
        case "/v1/groups/preview_fixture/memberships":
          return Response.json({ memberships: previewAccess ? [member] : [] });
        case "/v1/groups/prod_fixture/memberships":
          return Response.json({ memberships: productionAccess ? [member] : [] });
        case "/v1/groups/group_fixture/memberships":
          if (options.method === "GET") {
            const next = url.searchParams.get("pageToken");
            if (!next) return Response.json({ memberships: [], nextPageToken: "page_two" });
            assert.equal(next, "page_two");
            return Response.json({ memberships: member ? [member] : [] });
          }
          assert.equal(options.method, "POST");
          assert.deepEqual(JSON.parse(options.body), { preferredMemberKey: { id: email }, roles: [{ name: "MEMBER" }] });
          member = { ...receipt, preferredMemberKey: { id: email }, roles: [{ name: "MEMBER" }] };
          writes++;
          return Response.json({ done: true, response: member });
        case "/v1/" + receipt.name:
          assert.equal(options.method, "DELETE");
          member = undefined;
          deletes++;
          return Response.json({ done: true });
        default:
          assert.fail("Unexpected Google API request");
      }
    });

  assert.deepEqual(await directory.ensureMember(plan.groups[0], email), receipt);
  assert.equal(await directory.ensureMember(plan.groups[0], email), null);
  assert.equal(writes, 1);

  productionAccess = true;
  assert.equal(await directory.removeOwnedMember(plan.groups[0], email, receipt), "preserved");
  productionAccess = false;
  previewAccess = true;
  assert.equal(await directory.removeOwnedMember(plan.groups[0], email, receipt), "preserved");
  previewAccess = false;
  assert.equal(await directory.removeOwnedMember(plan.groups[0], email, { ...receipt, createTime: "2026-12-12T00:00:00Z" }), "preserved");
  member.roles = [{ name: "MEMBER" }, { name: "MANAGER" }];
  assert.equal(await directory.removeOwnedMember(plan.groups[0], email, receipt), "preserved");
  assert.equal(deletes, 0);

  member.roles = [{ name: "MEMBER" }];
  assert.equal(await directory.removeOwnedMember(plan.groups[0], email, receipt), "revoked");
  assert.equal(await directory.removeOwnedMember(plan.groups[0], email, receipt), "revoked");
  assert.equal(deletes, 1);
});

test("legacy and interrupted grants require review instead of unproven membership removal", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = store.reserve(identity, app, plan);
  store.applySubscription(order.id, "sub_legacy", true, false, { trialVerified: true });
  const [legacy, interrupted] = store.commands(order.id).filter(command => command.action === "grant_group");
  store.completeFulfillmentCommand({ ...legacy, order_id: order.id }, "verified");
  store.markGoogleGroupGrantStarted({ ...interrupted, order_id: order.id });

  store.applySubscription(order.id, "sub_legacy", false, false, { canceled: true });
  const run = googleGroupGrantWorker({
    store, channel: "preview", readPreviewEmails: async () => new Set([email]),
    ensureMember: () => assert.fail("Canceled subscriptions cannot grant access"),
    removeOwnedMember: () => assert.fail("Membership ownership was not recorded"),
  });
  await run();
  await run();
  assert.deepEqual(store.commands(order.id).filter(command => command.action === "revoke_group").map(command => command.result),
    ["review_required", "review_required"]);
});
