import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import { stripeLive } from "../src/checkout.mjs";
import { googleGroupGrantWorker, signalGroups } from "../src/google-group-grants.mjs";
import { acceptsProductionOffer, eligibleProductionBuyer, productionCheckoutProgress, productionFulfillment, productionWelcomeKey } from "../src/production-enrollment.mjs";
import { openStore } from "../src/store.mjs";
import { transactionsPage } from "../src/views.mjs";

const email = "fresh@example.test";
const person = { account: "test-account", email, principal: "google:fixture" };
const app = { key: "research", name: "Signal", managedAppUrl: true, appUrl: "https://signal.suncoast.systems/" };
const plan = {
  key: "storage-1gb",
  name: "Signal 1 GB",
  stripePrice: "price_fixture",
  minorAmount: 999,
  interval: "month",
  currency: "usd",
  trialDays: 30,
  googleGroups: "prod",
  groups: signalGroups("prod"),
  fulfillmentRules: [
    { event: "access_started", action: "run_app_handler", target: "signal.provision-workspace" },
    { event: "access_started", action: "grant_plan_groups" },
    { event: "access_started", action: "queue_notification", target: productionWelcomeKey },
  ],
};

test("private enrollment requires the approved Google identity and a complete managed production offer", () => {
  const privateSignup = { emails: new Set([email]) };
  assert.equal(eligibleProductionBuyer(person, privateSignup), true);
  assert.equal(eligibleProductionBuyer({ ...person, principal: "github:fixture" }, privateSignup), false);
  assert.equal(eligibleProductionBuyer(person, { emails: new Set() }), false);
  assert.equal(eligibleProductionBuyer(null, privateSignup), false);
  assert.equal(acceptsProductionOffer(app, plan), true);
  assert.equal(acceptsProductionOffer({ ...app, managedAppUrl: false }, plan), false);
  assert.equal(acceptsProductionOffer(app, { ...plan, groups: signalGroups("preview") }), false);
  assert.equal(acceptsProductionOffer(app, { ...plan, fulfillmentRules: plan.fulfillmentRules.slice(0, 2) }), false);
});

test("public production enrollment accepts a new verified Google buyer without an allowlist", () => {
  const publicSignup = { publicSignup: true };
  assert.equal(eligibleProductionBuyer(person, publicSignup), true);
  assert.equal(eligibleProductionBuyer(person), false);
  assert.equal(eligibleProductionBuyer(null, publicSignup), false);
  assert.equal(eligibleProductionBuyer({ ...person, principal: "github:fixture" }, publicSignup), false);
  assert.equal(eligibleProductionBuyer({ ...person, email: null }, publicSignup), false);
});

test("a signed production trial provisions one workspace, grants both groups and queues one welcome", async () => {
  const store = openStore(":memory:", "production");
  const order = store.reserve(person, app, plan);
  store.setCustomer(order.id, "cus_fixture");
  store.setCheckout(order.id, "cs_live_fixture");
  const progress = () => productionCheckoutProgress(store.get(order.id), store.commands);
  const view = () => transactionsPage(store.transactions(person.account), store.terms, {
    home: `/transactions?return=checkout&order=${order.id}`, live: true, checkoutProgress: progress(),
  });
  assert.equal(progress().status, "confirming");
  assert.match(view(), /We’re confirming your trial with Stripe/);
  assert.doesNotMatch(view(), /No production subscriptions|Open Signal/);
  const calls = [];
  let firstWorkspaceAttempt = true;
  let now = Date.now();
  const run = productionFulfillment({
    store, getApp: async () => app, now: () => now,
    request: async (url, options) => {
      assert.equal(options.redirect, "error");
      const input = JSON.parse(options.body);
      if (url.port === "8083") {
        assert.equal(url.pathname, `/v1/orders/${order.id}/workspace`);
        assert.deepEqual(input, { principal: person.principal });
        if (firstWorkspaceAttempt) {
          firstWorkspaceAttempt = false;
          return new Response(null, { status: 503 });
        }
        calls.push("workspace");
        return Response.json({ result: "ready" });
      }
      assert.equal(url.port, "8084");
      assert.equal(url.pathname, "/v1/signal/production/onboarding");
      assert.deepEqual(input, { order_id: order.id, email, app_url: app.appUrl });
      calls.push("welcome");
      return Response.json({ ok: true, status: "scheduled", notification_request_id: "fixture" });
    },
  });
  const runGroups = googleGroupGrantWorker({
    store, channel: "prod", now: () => now,
    ensureMember: async (group, to) => {
      assert.equal(to, email);
      calls.push(group);
      return null;
    },
    removeOwnedMember: async () => assert.fail("Existing memberships must be preserved."),
  });
  await run();
  await runGroups();
  assert.deepEqual(calls, []);

  const checkout = { id: "cs_live_fixture", customer: "cus_fixture", client_reference_id: order.id,
    livemode: true, mode: "subscription", status: "complete", payment_method_collection: "always",
    amount_total: 0, payment_status: "no_payment_required", subscription: "sub_fixture",
    line_items: { data: [{ price: { id: plan.stripePrice }, quantity: 1 }] } };
  const trialEnd = Math.floor(Date.now() / 1000) + 3600;
  const subscription = { customer: "cus_fixture", livemode: true, status: "trialing", trial_end: trialEnd,
    items: { data: [{ price: { id: plan.stripePrice }, quantity: 1, current_period_end: trialEnd }] } };
  const secret = "whsec_offline_fixture";
  const provider = stripeLive({ key: "rk_live_offline_fixture", secret, origin: "https://billing.suncoast.systems", store }, {
    webhooks: new Stripe("sk_test_offline_fixture").webhooks,
    checkout: { sessions: { retrieve: async () => checkout } },
    subscriptions: { retrieve: async () => subscription },
  });
  const event = { id: "evt_fixture", object: "event", livemode: true, type: "checkout.session.completed",
    data: { object: { id: checkout.id, metadata: { suncoast_order: order.id } } } };
  const payload = JSON.stringify(event);
  const signature = new Stripe("sk_test_offline_fixture").webhooks.generateTestHeaderString({ payload, secret });
  const verified = provider.verifyWebhook(Buffer.from(payload), { "stripe-signature": signature });
  await provider.handleEvent(verified);
  await provider.handleEvent(verified);
  assert.equal(progress().status, "preparing");
  assert.match(view(), /Wait for that email before opening Signal/);
  assert.doesNotMatch(view(), />Open Signal</);

  await runGroups();
  await run();
  await runGroups();
  assert.deepEqual(calls, []);
  now += 31_000;
  await run();
  await runGroups();
  await run();
  assert.deepEqual(calls, ["workspace", plan.groups[0]]);
  assert.equal(progress().status, "preparing");
  await runGroups();
  assert.equal(progress().status, "ready");
  assert.match(view(), /href="https:\/\/signal\.suncoast\.systems\/">Open Signal</);
  await run();
  await run();
  assert.deepEqual(calls, ["workspace", ...plan.groups, "welcome"]);

  assert.match(view(), /Access continues through the end of the trial/);
  subscription.cancel_at = subscription.trial_end;
  subscription.cancellation_details = { reason: "cancellation_requested" };
  subscription.canceled_at = Math.floor(now / 1000);
  await provider.handleEvent({ id: "evt_trial_scheduled", livemode: true, type: "customer.subscription.updated", data: {
    object: { ...subscription, id: checkout.subscription }, previous_attributes: { cancel_at: null },
  } });
  assert.equal(store.get(order.id).state, "active");
  assert.equal(store.terms(order.id).cancel_at, subscription.trial_end);
  assert.equal(progress().status, "ready");
  assert.match(view(), /Access ends .*Cancellation scheduled/s);
  assert.doesNotMatch(view(), /Access continues through the end of the trial/);
  assert.ok(!store.commands(order.id).some(command => command.action === "revoke_group"));

  subscription.status = "canceled";
  await provider.handleEvent({ id: "evt_trial_ended", livemode: true, type: "customer.subscription.deleted", data: {
    object: { id: checkout.subscription },
  } });
  await runGroups();
  await runGroups();
  await run();
  assert.deepEqual(calls, ["workspace", ...plan.groups, "welcome"]);
  assert.equal(progress(), null);
  const commands = store.commands(order.id);
  assert.equal(commands.length, 6);
  assert.deepEqual(commands.filter(command => command.action === "revoke_group").map(command => command.result),
    ["preserved", "preserved"]);
});
