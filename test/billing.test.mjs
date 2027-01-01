import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import Stripe from "stripe";
import { offerFor, readCatalog } from "../src/catalog.mjs";
import { stripeSandbox } from "../src/checkout.mjs";
import { directusCatalog } from "../src/directus-catalog.mjs";
import { createIdentity } from "../src/identity.mjs";
import { billingProviders } from "../src/providers.mjs";
import { openStore } from "../src/store.mjs";
import { accountTransactionsLocation, signalHandoff } from "../src/signal-handoff.mjs";

const orderOwner = { account: "reviewer", email: "researcher@example.test" };
const app = readCatalog().get("research");
const plan = { ...app.plans.get("storage-1gb"), stripePrice: "price_research" };
const settings = { key: "sk_test_fixture", secret: "whsec_fixture", origin: "http://127.0.0.1:4311" };
const signalProduct = "https://www-preview.suncoast.systems/products/signal";
const accountConsole = new URL("https://auth.suncoast.systems/realms/external/account/");

test("Signal preview handoff only accepts the configured product and account console", () => {
  const handoff = signalHandoff(signalProduct, accountConsole);
  assert.equal(handoff.productUrl, signalProduct);
  const appUrl = "https://signal-preview.suncoast.systems/";
  for (const status of ["checkout", "portal"]) {
    const destination = new URL(handoff.transactions(status, appUrl));
    assert.equal(destination.origin + destination.pathname, accountConsole.href);
    assert.equal(destination.hash, "#suncoast-transactions");
    assert.equal(destination.searchParams.get("billing_return"), status);
    assert.equal(destination.searchParams.get("referrer_uri"), appUrl);
  }
  assert.equal(new URL(handoff.transactions("checkout", "https://signal-preview.suncoast.systems.invalid/")).searchParams.has("referrer_uri"), false);
  assert.equal(new URL(handoff.transactions("portal")).searchParams.has("referrer_uri"), false);
  assert.throws(() => signalHandoff(signalProduct.replace("www-preview", "www"), accountConsole));
  assert.throws(() => signalHandoff(signalProduct, new URL("https://bad.example/")));
});

test("account transactions preserve a managed app view without changing the trusted return origin", () => {
  const appUrl = "https://signal.suncoast.systems/?view=overview&tab=storage#workspace";
  const returned = accountTransactionsLocation(accountConsole, undefined, appUrl);
  assert.equal(returned.origin + returned.pathname, accountConsole.href);
  assert.equal(returned.hash, "#suncoast-transactions");
  assert.equal(returned.searchParams.get("referrer_uri"), appUrl);
  for (const invalid of ["https://signal.suncoast.systems.example/", "https://name@signal.suncoast.systems/", "http://signal.suncoast.systems/"]) {
    assert.equal(accountTransactionsLocation(accountConsole, undefined, invalid).searchParams.has("referrer_uri"), false);
  }
});

test("an account has one pending subscription per app and both Research groups on activation", () => {
  const store = openStore(":memory:");
  assert.deepEqual([...app.plans.keys()], ["storage-1gb"]);
  const first = store.reserve(orderOwner, app, plan);
  const conflicting = store.reserve(orderOwner, app, { ...plan, key: "other-plan" });
  assert.equal(conflicting.id, first.id);
  assert.equal(store.groups(first.id).length, 0);
  store.applySubscription(first.id, "sub_test", true, false);
  assert.equal(store.get(first.id).state, "pending");
  for (const retry of [0, 1]) store.applySubscription(first.id, "sub_test", true, true);
  assert.deepEqual(store.groups(first.id).map(row => row.group_key),
    ["research_application_users", "suncoast-research-storage-1gb"]);
  assert.deepEqual(store.messages(first.id).map(row => row.kind), ["receipt", "welcome"]);
  store.applySubscription(first.id, "sub_test", false, false);
  store.applySubscription(first.id, "sub_test", true, true);
  assert.equal(store.get(first.id).state, "ended");
  assert.equal(store.groups(first.id).length, 0);
  assert.notEqual(store.reserve(orderOwner, app, plan).id, first.id);
});

test("the sandbox rejects live keys, unsigned events, and signed live events", () => {
  const store = openStore(":memory:");
  assert.throws(() => stripeSandbox({ ...settings, store, key: "sk_live_fixture" }));
  const payment = stripeSandbox({ ...settings, store });
  const { webhooks } = new Stripe(settings.key);
  const sign = payload => webhooks.generateTestHeaderString({ payload, secret: settings.secret });
  const testEvent = JSON.stringify({ id: "evt_fixture", livemode: false });
  const liveEvent = JSON.stringify({ id: "evt_fixture", livemode: true });
  assert.throws(() => payment.verifyWebhook(testEvent, {}));
  assert.throws(() => payment.verifyWebhook(liveEvent, { "stripe-signature": sign(liveEvent) }));
  assert.equal(payment.verifyWebhook(testEvent, { "stripe-signature": sign(testEvent) }).livemode, false);
});

test("changing the checkout provider preserves pending orders, subscription management, and webhook routing", async () => {
  const store = openStore(":memory:", "sandbox");
  const both = { ...plan, providerOffers: { stripe: "price_research", square: "plan_research" } };
  const calls = [];
  const adapter = id => ({
    id, origins: [],
    checkout: order => calls.push([id, "checkout", order.id]),
    cancel: order => calls.push([id, "cancel", order.id]),
    handleEvent: order => calls.push([id, "event", order.id]),
  });
  const stripe = adapter("stripe");
  const square = adapter("square");

  const original = billingProviders([stripe, square], "stripe", store);
  const prior = store.reserve(orderOwner, app, both, original.checkout.id);
  const switched = billingProviders([stripe, square], "square", store);
  assert.equal(switched.available(plan), false);
  assert.equal(switched.available(both), true);
  assert.equal(offerFor(both, "square"), "plan_research");
  assert.equal(store.reserve(orderOwner, app, both, switched.checkout.id).id, prior.id);
  await switched.forOrder(store.get(prior.id)).checkout(prior);
  store.setCheckout(prior.id, "shared_checkout");
  store.applySubscription(prior.id, "shared_subscription", true, true);

  const other = store.reserve({ account: "second", email: "second@example.test" }, app, both, switched.checkout.id);
  store.setCheckout(other.id, "shared_checkout");
  store.applySubscription(other.id, "shared_subscription", true, true);
  assert.equal(store.subscription("stripe", "shared_subscription").id, prior.id);
  assert.equal(store.subscription("square", "shared_subscription").id, other.id);
  await switched.forOrder(store.get(prior.id)).cancel(prior);
  await switched.webhook("stripe").handleEvent(prior);

  const back = billingProviders([stripe, square], "stripe", store);
  await back.forOrder(store.get(other.id)).cancel(other);
  assert.equal(back.checkout.id, "stripe");
  assert.throws(() => billingProviders([square], "square", store), /Stripe|stripe/);
  assert.deepEqual(calls, [
    ["stripe", "checkout", prior.id], ["stripe", "cancel", prior.id],
    ["stripe", "event", prior.id], ["square", "cancel", other.id],
  ]);
});

test("older Stripe sandbox data keeps its provider and identifiers after migration", t => {
  const dir = mkdtempSync(join(tmpdir(), "billing-store-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "legacy.sqlite");
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE environment (id INTEGER PRIMARY KEY, mode TEXT NOT NULL);
    INSERT INTO environment VALUES (1, 'stripe-sandbox');
    CREATE TABLE orders (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, email TEXT NOT NULL, app TEXT NOT NULL,
      plan TEXT NOT NULL, snapshot TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      customer TEXT, checkout TEXT UNIQUE, subscription TEXT UNIQUE, confirmed INTEGER NOT NULL DEFAULT 0
    );
  `);
  old.prepare("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
    "legacy", orderOwner.account, orderOwner.email, app.key, plan.key, JSON.stringify(plan),
    "active", "old_customer", "old_checkout", "old_subscription", 1,
  );
  old.close();
  const store = openStore(file, "sandbox");
  const migrated = store.subscription("stripe", "old_subscription");
  assert.equal(migrated.id, "legacy");
  assert.equal(migrated.checkout, "old_checkout");
  assert.equal(migrated.customer, "old_customer");
  assert.equal(offerFor(JSON.parse(migrated.snapshot), "stripe"), "price_research");
  assert.equal(openStore(file, "sandbox").get("legacy").subscription, "old_subscription");
  assert.throws(() => openStore(file, "demo"), /different billing mode/);
});

test("Directus only serves published signup data and images for the selected release channel", async () => {
  const id = "00000000-0000-0000-0000-000000000110";
  const productionImage = "00000000-0000-0000-0000-000000000111";
  const records = [
    { slug: "research", status: "published", release_channel: "preview", name: app.name, description: app.description, image_id: id,
      image_alt: app.imageAlt, app_url: app.appUrl, required_groups: app.groups,
      plans: [{ ...plan, providerOffers: { square: "plan_research" } }] },
    { slug: "draft-research", status: "draft", release_channel: "preview", image_id: id },
    { slug: "research", status: "published", release_channel: "prod", image_id: productionImage },
  ];
  const paths = [];
  let registeredPreviewUrl = "https://signal-preview.suncoast.systems/";
  let offerFallback = app.appUrl;
  const cms = directusCatalog({ baseUrl: "https://cms.example.test", token: "fixture", sandbox: true }, async url => {
    paths.push(url.pathname);
    if (url.pathname === "/items/platform_apps") {
      assert.equal(url.searchParams.get("fields"), "app_key,preview_url");
      assert.equal(url.searchParams.get("filter[app_key][_in]"), "research");
      return Response.json({ data: [{ app_key: "research", preview_url: registeredPreviewUrl }] });
    }
    if (url.pathname === "/items/cms_billing_settings/preview") {
      return Response.json({ data: { id: "preview", billing_origin: "https://billing-preview.suncoast.systems", stripe_portal_configuration_id: "bpc_fixture" } });
    }
    if (url.pathname.startsWith("/assets/")) return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } });
    assert.equal(url.searchParams.get("filter[status][_eq]"), "published");
    assert.equal(url.searchParams.get("filter[release_channel][_eq]"), "preview");
    return Response.json({ data: [{ ...records[0], app_url: offerFallback }, ...records.slice(1)] });
  });
  const published = await cms.catalog();
  assert.deepEqual([...published.keys()], ["research"]);
  assert.equal(published.get("research").appUrl, "https://signal-preview.suncoast.systems/");
  assert.equal(published.get("research").managedAppUrl, true);
  assert.equal(await cms.launchUrl("research"), "https://signal-preview.suncoast.systems/");
  assert.equal(await cms.launchUrl("draft-research"), undefined);
  assert.equal(await cms.launchUrl("https://other.test"), undefined);
  assert.equal((await cms.appForOrigin("https://signal-preview.suncoast.systems")).key, "research");
  assert.equal(await cms.appForOrigin("https://signal.suncoast.systems"), undefined);
  assert.equal(await cms.appForOrigin("https://signal-preview.suncoast.systems.invalid"), undefined);
  assert.equal(await cms.appForOrigin("https://signal-preview.suncoast.systems/path"), undefined);
  offerFallback = registeredPreviewUrl;
  registeredPreviewUrl = "https://new-live-config-preview.suncoast.systems/app";
  assert.equal(await cms.appForOrigin("https://signal-preview.suncoast.systems"), undefined);
  assert.equal((await cms.appForOrigin("https://new-live-config-preview.suncoast.systems")).key, "research");
  registeredPreviewUrl = null;
  assert.equal(await cms.appForOrigin("https://signal-preview.suncoast.systems"), undefined);
  const publishedPlan = published.get("research").plans.get(plan.key);
  assert.equal(offerFor(publishedPlan, "stripe"), plan.stripePrice);
  assert.equal(offerFor(publishedPlan, "square"), "plan_research");
  assert.equal((await cms.catalog("draft-research")).size, 0);
  assert.equal((await cms.asset(id)).type, "image/png");
  assert.equal(await cms.asset(productionImage), null);
  assert.equal(paths.filter(path => path.startsWith("/assets/")).length, 1);
  assert.equal(await cms.portalConfiguration("https://billing-preview.suncoast.systems"), "bpc_fixture");
  await assert.rejects(cms.portalConfiguration("https://other.suncoast.systems"));
});

test("a production catalog reads only the production application URL", async () => {
  const production = directusCatalog({
    baseUrl: "https://cms.example.test", token: "fixture", channel: "prod",
  }, async url => {
    if (url.pathname === "/items/platform_apps") {
      assert.equal(url.searchParams.get("fields"), "app_key,production_url");
      return Response.json({ data: [{ app_key: "research", production_url: "https://signal.suncoast.systems/" }] });
    }
    assert.equal(url.searchParams.get("filter[release_channel][_eq]"), "prod");
    return Response.json({ data: [{
      slug: "research", status: "published", release_channel: "prod", name: app.name, description: app.description,
      image_id: "00000000-0000-0000-0000-000000000110", image_alt: app.imageAlt,
      app_url: app.appUrl, required_groups: app.groups, plans: [plan],
    }] });
  });
  assert.equal((await production.catalog("research")).get("research").appUrl, "https://signal.suncoast.systems/");
});

test("production settings have an independent record and sandbox cannot use it", async () => {
  const options = { baseUrl: "https://cms.example.test", token: "fixture" };
  assert.throws(() => directusCatalog({ ...options, sandbox: true, channel: "prod" }), /release channel/);
  assert.throws(() => directusCatalog({ ...options, sandbox: false }), /release channel/);
  const production = directusCatalog({ ...options, sandbox: false, channel: "prod" }, async url => {
    assert.equal(url.pathname, "/items/cms_billing_settings/prod");
    return Response.json({
      data: { id: "prod", billing_origin: "https://billing.suncoast.systems", stripe_portal_configuration_id: "bpc_liveConfiguration" },
    });
  });
  assert.equal(await production.portalConfiguration("https://billing.suncoast.systems"), "bpc_liveConfiguration");
});

test("Directus readers accept only the expected service for meshed HTTP", async () => {
  const baseUrl = "http://directus-service.directus.svc.cluster.local:8055";
  const token = "test-token";
  const auth = async (url, options) => {
    assert.equal(url.origin, baseUrl);
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.equal(options.redirect, "error");
    return Response.json({ data: [] });
  };
  const cms = directusCatalog({ baseUrl, token, sandbox: true }, auth);
  assert.equal((await cms.catalog()).size, 0);
  const production = directusCatalog({ baseUrl, token, sandbox: false, channel: "prod" }, auth);
  assert.equal((await production.catalog()).size, 0);
  assert.throws(() => directusCatalog({ baseUrl, token, sandbox: false }), /trusted Directus origin/);
  assert.throws(() => directusCatalog({ baseUrl: "http://cms.invalid", token, sandbox: true }),
    /trusted Directus origin/);
  assert.throws(() => directusCatalog({ baseUrl: baseUrl + "/other", token, sandbox: true }),
    /trusted Directus origin/);
});

test("Directus requests pick up a rotated projected token without restarting", async t => {
  const directory = mkdtempSync(join(tmpdir(), "billing-directus-token-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, "token");
  writeFileSync(tokenFile, "first-token");
  const authorization = [];
  const cms = directusCatalog({
    baseUrl: "https://cms.example.test", token: "old-environment-token", tokenFile, sandbox: true,
  }, async (_url, options) => {
    authorization.push(options.headers.Authorization);
    return Response.json({ data: [] });
  });

  await cms.catalog();
  const updated = join(directory, "token.updated");
  writeFileSync(updated, "second-token\n");
  renameSync(updated, tokenFile);
  await cms.catalog();
  rmSync(tokenFile);
  await assert.rejects(cms.catalog(), { code: "ENOENT" });
  assert.deepEqual(authorization, ["Bearer first-token", "Bearer second-token"]);
});

test("hosted sandbox refuses to start without a valid test-account allowlist", async () => {
  const origin = "https://billing-preview.suncoast.systems";
  await assert.rejects(createIdentity({ origin, sandbox: true, settings: {} }), /allowed test email/);
  await assert.rejects(createIdentity({ origin, sandbox: true,
    settings: { BILLING_PREVIEW_TEST_EMAILS: "tester@example.test,broken" } }), /allowed test email/);
});

test("sandbox fulfillment checks the authoritative checkout and closes access after cancellation", async () => {
  const store = openStore(":memory:", "stripe-sandbox");
  const order = store.reserve(orderOwner, app, plan);
  let checkoutInput;
  let portalInput;
  const portalConfig = {
    active: true, livemode: false, login_page: { enabled: false },
    features: {
      customer_update: { allowed_updates: [] },
      subscription_cancel: { enabled: true, mode: "at_period_end" },
      subscription_update: { enabled: false }, invoice_history: { enabled: true },
    },
  };
  const checkout = {
    id: "cs_test_fixture", livemode: false, url: "https://checkout.stripe.com/c/pay/fixture",
    status: "open", mode: "subscription", payment_status: "unpaid", subscription: "sub_fixture",
    customer: "cus_fixture", client_reference_id: order.id,
    line_items: { data: [{ price: { id: plan.stripePrice }, quantity: 1 }] },
  };
  const subscription = {
    status: "active", livemode: false, customer: "cus_fixture",
    items: { data: [{ price: { id: plan.stripePrice }, quantity: 1, current_period_end: 1800000000 }] },
  };
  const client = {
    prices: { retrieve: async () => ({
      active: true, livemode: false, unit_amount: plan.minorAmount, currency: plan.currency,
      recurring: { interval: plan.interval, interval_count: 1, usage_type: "licensed" }, billing_scheme: "per_unit",
    }) },
    customers: { create: async ({ email }) => { assert.equal(email, orderOwner.email); return { id: "cus_fixture" }; } },
    checkout: { sessions: {
      create: async input => { checkoutInput = input; return checkout; },
      retrieve: async () => checkout,
    } },
    subscriptions: { retrieve: async () => subscription },
    billingPortal: {
      configurations: { retrieve: async () => portalConfig },
      sessions: { create: async input => {
        portalInput = input;
        return { url: "https://billing.stripe.com/p/session/fixture", livemode: false };
      } },
    },
  };
  const payment = stripeSandbox({
    ...settings, store, getPortalConfiguration: () => "bpc_fixture", signalProductUrl: signalProduct,
  }, client);
  await assert.rejects(payment.checkout({ ...order, provider: "square" }), /different payment provider/);
  assert.equal(await payment.checkout(order), checkout.url);
  assert.deepEqual(checkoutInput.line_items, [{ price: plan.stripePrice, quantity: 1 }]);
  assert.equal(checkoutInput.customer, checkout.customer);
  assert.equal(checkoutInput.success_url, settings.origin + "/profile?return=checkout");
  assert.equal(checkoutInput.cancel_url, signalProduct);
  const event = { type: "checkout.session.completed", data: {
    object: { id: checkout.id, metadata: { suncoast_order: order.id } },
  } };
  await payment.handleEvent(event);
  assert.equal(store.get(order.id).state, "pending");
  checkout.status = "complete";
  checkout.payment_status = "paid";
  checkout.line_items.data[0].quantity = 2;
  await assert.rejects(payment.handleEvent(event), /price or subscription mismatch/);
  assert.equal(store.get(order.id).state, "pending");
  checkout.line_items.data[0].quantity = 1;
  await Promise.all([payment.handleEvent(event), payment.handleEvent(event)]);
  assert.equal(store.get(order.id).state, "active");
  assert.equal(store.messages(order.id).length, 2);
  assert.equal(store.terms(order.id).period_end, 1800000000);
  await payment.cancel(store.get(order.id));
  assert.equal(portalInput.flow_data.subscription_cancel.subscription, checkout.subscription);
  assert.equal(portalInput.customer, checkout.customer);
  assert.equal(portalInput.configuration, "bpc_fixture");
  const portalReturn = new URL(portalInput.return_url);
  assert.equal(portalReturn.origin + portalReturn.pathname, settings.origin + "/profile");
  assert.equal(portalReturn.searchParams.get("return"), "portal");
  assert.equal(portalReturn.searchParams.get("app"), order.app);
  assert.equal(portalInput.flow_data.after_completion.redirect.return_url, portalInput.return_url);
  portalConfig.features.subscription_cancel.mode = "immediately";
  await assert.rejects(payment.portal(store.get(order.id), true), /does not match the billing policy/);
  subscription.cancel_at_period_end = true;
  await payment.handleEvent({ type: "customer.subscription.updated", data: { object: { id: checkout.subscription } } });
  assert.equal(store.terms(order.id).cancel_at, 1800000000);
  assert.equal(store.groups(order.id).length, 2);
  subscription.status = "canceled";
  await payment.handleEvent({ type: "customer.subscription.deleted", data: { object: { id: checkout.subscription } } });
  assert.equal(store.get(order.id).state, "ended");
  assert.equal(store.latestEndedOrder(orderOwner.account, app.key).id, order.id);
  assert.equal(store.latestEndedOrder("another-account", app.key), undefined);
  assert.equal(store.groups(order.id).length, 0);
});

test("Signal's 30-day card-required trial grants access after confirmed checkout without a paid receipt", async () => {
  const store = openStore(":memory:", "sandbox");
  const trialPlan = { ...plan, trialDays: 30, minorAmount: 999 };
  const order = store.reserve(orderOwner, app, trialPlan);
  const requestedAt = Math.floor(Date.now() / 1000);
  const end = requestedAt + 30 * 86400;
  let checkoutInput;
  let immediateAttempts = 0;
  const session = {
    id: "cs_test_trial", livemode: false, url: "https://checkout.stripe.com/c/pay/trial",
    mode: "subscription", status: "complete", customer: "cus_trial", client_reference_id: order.id,
    payment_status: "no_payment_required", amount_total: 0, payment_method_collection: "if_required",
    subscription: "sub_trial", line_items: { data: [{ price: { id: trialPlan.stripePrice }, quantity: 1 }] },
  };
  const subscription = {
    id: session.subscription, status: "active", livemode: false, customer: session.customer, trial_end: end,
    items: { data: [{ price: { id: trialPlan.stripePrice }, quantity: 1, current_period_end: end }] },
  };
  const client = {
    prices: { retrieve: async () => ({
      active: true, livemode: false, unit_amount: 999, currency: "usd",
      recurring: { interval: "month", interval_count: 1, usage_type: "licensed" }, billing_scheme: "per_unit",
    }) },
    customers: { create: async () => ({ id: session.customer }) },
    checkout: { sessions: {
      create: async input => { checkoutInput = input; return session; },
      retrieve: async () => session,
    } },
    subscriptions: {
      retrieve: async () => subscription,
      cancel: async (id, options) => {
        assert.equal(id, session.subscription);
        assert.deepEqual(options, { invoice_now: false, prorate: false });
        immediateAttempts += 1;
        if (immediateAttempts === 1) throw new Error("Stripe retry fixture");
        subscription.status = "canceled";
        return subscription;
      },
    },
  };
  const payment = stripeSandbox({ ...settings, store }, client);
  await payment.checkout(order);
  assert.equal(checkoutInput.payment_method_collection, "always");
  assert.deepEqual(checkoutInput.allowed_payment_method_types, ["card"]);
  assert.equal(checkoutInput.payment_method_types, undefined);
  assert.equal(checkoutInput.subscription_data.trial_period_days, 30);

  const complete = { type: "checkout.session.completed", data: {
    object: { id: session.id, metadata: { suncoast_order: order.id } },
  } };
  await payment.handleEvent(complete);
  assert.equal(store.get(order.id).state, "pending");
  session.payment_method_collection = "always";
  await payment.handleEvent(complete);
  assert.equal(store.get(order.id).state, "pending");

  subscription.status = "trialing";
  await Promise.all([payment.handleEvent(complete), payment.handleEvent(complete)]);
  assert.equal(store.get(order.id).state, "active");
  assert.equal(store.terms(order.id).trial_end, end);
  assert.deepEqual(store.groups(order.id).map(row => row.group_key),
    ["research_application_users", "suncoast-research-storage-1gb"]);
  assert.deepEqual(store.messages(order.id).map(row => row.kind), ["welcome"]);

  const updated = {
    type: "customer.subscription.updated",
    data: {
      object: {
        id: subscription.id, status: "trialing", cancel_at: end, cancel_at_period_end: false,
        canceled_at: requestedAt, cancellation_details: { reason: "cancellation_requested" },
      },
      previous_attributes: { cancel_at: null, canceled_at: null },
    },
  };

  // A delayed request must not end a trial after the customer withdrew it.
  await payment.handleEvent(updated);
  assert.equal(immediateAttempts, 0);
  assert.equal(store.get(order.id).state, "active");

  Object.assign(subscription, updated.data.object, { status: "active" });
  await payment.handleEvent(updated);
  assert.equal(immediateAttempts, 0);
  assert.equal(store.terms(order.id).cancel_at, end);
  assert.equal(store.groups(order.id).length, 2);

  Object.assign(subscription, updated.data.object, { canceled_at: requestedAt + 1 });
  await payment.handleEvent(updated);
  assert.equal(immediateAttempts, 0);

  Object.assign(subscription, updated.data.object);
  await payment.handleEvent({ ...updated, data: {
    ...updated.data, previous_attributes: { cancellation_details: { feedback: null } },
  } });
  assert.equal(immediateAttempts, 0);

  await assert.rejects(payment.handleEvent(updated), /Stripe retry fixture/);
  assert.equal(store.get(order.id).state, "active");
  await Promise.all([payment.handleEvent(updated), payment.handleEvent(updated)]);
  assert.equal(immediateAttempts, 2);
  assert.equal(store.get(order.id).state, "ended");
  assert.equal(store.groups(order.id).length, 0);

  // Stripe later delivers the same effective end through its normal webhook.
  await payment.handleEvent({ type: "customer.subscription.deleted", data: { object: { id: subscription.id } } });
  assert.equal(immediateAttempts, 2);
  assert.equal(store.get(order.id).state, "ended");
});
