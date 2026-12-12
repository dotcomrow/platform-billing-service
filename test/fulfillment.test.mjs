import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parseCatalog } from "../src/catalog.mjs";
import { stripeSandbox } from "../src/checkout.mjs";
import { openStore } from "../src/store.mjs";

const product = {
  key: "fixture",
  name: "Example app",
  description: "Example offer",
  imageAlt: "Example image",
  image: "/assets/example.svg",
  appUrl: "https://example.com/app",
  groups: ["example_app_users"],
};
const offer = {
  key: "starter",
  name: "Starter",
  description: "Example plan",
  storage: "1 GB",
  minorAmount: 999,
  currency: "usd",
  interval: "month",
  stripePrice: "price_example",
  groups: ["example_storage_1gb"],
};
const grant = { event: "access_started", action: "grant_plan_groups" };
const welcome = { event: "access_started", action: "queue_notification", target: "example.welcome" };
const cleanup = {
  event: "subscription_canceled", action: "run_app_handler", target: "example.cleanup",
  inputs: { retentionDays: 30, scope: "owned" },
};
const owner = { account: "account-fixture", email: "owner@example.test" };

function configuredPlan(rules, groups = product.groups, planGroups = offer.groups) {
  return parseCatalog([{ ...product, groups, plans: [{ ...offer, groups: planGroups, fulfillmentRules: rules }] }])
    .get(product.key).plans.get(offer.key);
}

test("catalog validates rule actions, events and targets and supports group-free applications", () => {
  assert.throws(() => configuredPlan([grant], [], []), /Invalid fulfillment action/);
  assert.throws(() => configuredPlan([{ ...grant, event: "subscription_canceled" }]), /Invalid fulfillment action/);
  assert.throws(() => configuredPlan([{ ...welcome, target: "https://example.com" }]), /Invalid fulfillment action/);
  assert.throws(() => configuredPlan([welcome, { ...welcome, inputs: { locale: "es" } }]), /Duplicate fulfillment rule/);
  assert.throws(() => configuredPlan([{ ...grant, inputs: {} }]), /Fulfillment inputs/);
  assert.throws(() => configuredPlan([{ ...cleanup, inputs: [] }]), /Fulfillment inputs/);
  assert.throws(() => configuredPlan([{ ...cleanup, inputs: { large: "a".repeat(4096) } }]), /Fulfillment inputs/);
  assert.throws(() => configuredPlan([{ ...cleanup, event: "checkout_returned" }]), /Invalid fulfillment event/);
  assert.deepEqual(configuredPlan([welcome], [], []).groups, []);
  assert.throws(() => configuredPlan(undefined, [], []), /Invalid plan/);
});

test("verified checkout records the saved plan once and releases only its simulated groups", () => {
  const store = openStore(":memory:", "sandbox");
  const plan = configuredPlan([grant, welcome, cleanup]);
  const order = store.reserve(owner, product, plan);
  plan.fulfillmentRules[2].target = "example.different-handler";
  plan.fulfillmentRules[2].inputs.retentionDays = 10;
  store.applySubscription(order.id, "sub_fixture", true, false);
  assert.deepEqual(store.commands(order.id), []);

  const trial = { trialVerified: true, periodEnd: 150, trialEnd: 150 };
  store.applySubscription(order.id, "sub_fixture", true, false, trial);
  store.applySubscription(order.id, "sub_fixture", true, false, trial);
  assert.deepEqual(store.groups(order.id).map(row => row.group_key), product.groups.concat(offer.groups));
  assert.deepEqual(store.commands(order.id).map(command => ({ ...command })), [
    ...product.groups.concat(offer.groups).map(target => ({ event: "access_started", action: "grant_group", target })),
    welcome,
  ]);

  const other = store.reserve(owner, { ...product, key: "another-app" }, configuredPlan([grant]));
  store.applySubscription(other.id, "sub_other", true, true);
  store.applySubscription(order.id, "sub_fixture", true, false, { periodEnd: 150, cancelAt: 150 });
  assert.equal(store.commands(order.id).length, 3);
  assert.equal(store.groups(order.id).length, 2);

  store.applySubscription(order.id, "sub_fixture", false, false, { canceled: true });
  store.applySubscription(order.id, "sub_fixture", false, false, { canceled: true });
  assert.deepEqual({ ...store.commands(order.id)[3] }, cleanup);
  assert.equal(store.commands(order.id).length, 4);
  assert.deepEqual(store.groups(order.id), []);
  assert.equal(store.groups(other.id).length, 2);
});

test("a confirmed Stripe cancellation can queue a handler after a pause", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = store.reserve(owner, product, configuredPlan([grant, cleanup]));
  store.setCustomer(order.id, "cus_fixture");
  store.applySubscription(order.id, "sub_fixture", true, true);
  const subscription = {
    status: "active", livemode: false, customer: "cus_fixture", cancel_at_period_end: true,
    items: { data: [{ price: { id: offer.stripePrice }, quantity: 1, current_period_end: 150 }] },
  };
  const payment = stripeSandbox({
    key: "sk_test_fixture", secret: "whsec_fixture", origin: "https://example.com", store,
  }, { subscriptions: { retrieve: async () => subscription } });
  const send = type => payment.handleEvent({ type, data: { object: { id: "sub_fixture" } } });

  await send("customer.subscription.updated");
  assert.equal(store.terms(order.id).cancel_at, 150);
  assert.equal(store.commands(order.id).length, 2);

  subscription.status = "paused";
  await send("customer.subscription.paused");
  assert.equal(store.commands(order.id).length, 2);

  subscription.status = "canceled";
  await send("customer.subscription.deleted");
  await send("customer.subscription.deleted");
  assert.deepEqual({ ...store.commands(order.id)[2] }, cleanup);
  assert.equal(store.commands(order.id).length, 3);
});

test("existing sandbox commands survive the inputs column migration", t => {
  const directory = mkdtempSync(join(tmpdir(), "billing-command-layout-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "billing.sqlite");
  const store = openStore(path, "sandbox");
  const order = store.reserve(owner, product, configuredPlan([welcome]));
  store.applySubscription(order.id, "sub_fixture", true, true);

  const database = new DatabaseSync(path);
  database.exec("ALTER TABLE fulfillment_commands DROP COLUMN inputs");
  database.close();

  const upgraded = openStore(path, "sandbox");
  assert.deepEqual(upgraded.commands(order.id), [welcome]);
  assert.deepEqual(openStore(path, "sandbox").commands(order.id), [welcome]);
});
