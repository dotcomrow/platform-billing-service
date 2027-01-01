import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { get, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import Stripe from "stripe";
import { stripeLive } from "../src/checkout.mjs";
import { openStore } from "../src/store.mjs";
import { transactionsPage } from "../src/views.mjs";

const key = "rk_live_offline_fixture";
const secret = "whsec_offline_fixture";
const host = "billing.suncoast.systems";
const origin = `https://${host}`;
const { webhooks } = new Stripe("sk_test_offline_fixture");

async function localPort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

function status(port, path, { method = "GET", body, signature, contentType = "application/json", requestOrigin, formAction } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: host, ...(requestOrigin ? { Origin: requestOrigin } : {}),
      ...(signature ? { "Stripe-Signature": signature } : {}),
      ...(body !== undefined ? { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) } : {}) };
    const accept = response => {
      response.resume();
      if (formAction) {
        const policy = response.headers["content-security-policy"];
        if (policy?.split("; ").find(directive => directive.startsWith("form-action ")) !== formAction) {
          return reject(new Error(`Unexpected form-action policy on ${path}: ${policy}`));
        }
      }
      resolve(response.statusCode);
    };
    const options = { hostname: "127.0.0.1", port, path, method, headers };
    const incoming = method === "GET" ? get(options, accept) : request(options, accept);
    incoming.on("error", reject);
    if (method !== "GET") incoming.end(body);
  });
}

test("production exposes health and signed live Stripe events while keeping enrollment closed", { timeout: 12000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "signal-billing-production-"));
  const port = await localPort();
  const child = spawn(process.execPath, ["src/server.mjs"], {
    env: {
      BILLING_MODE: "production",
      BILLING_ORIGIN: origin,
      BILLING_DB: join(dir, "orders.sqlite"),
      PORT: String(port),
      STRIPE_SECRET_KEY: key,
      STRIPE_WEBHOOK_SECRET: secret,
      BILLING_ACCOUNT_URL: "https://auth.suncoast.systems/realms/external/account/",
      OIDC_ISSUER: "https://oidc-unavailable.example.test/realms/external",
      OIDC_CLIENT_ID: "platform-billing-production",
      OIDC_CLIENT_SECRET: "oidc_offline_fixture",
      STRIPE_PORTAL_CONFIGURATION_ID: "bpc_offlinefixture",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stderr.on("data", chunk => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Billing harness exited ${code}. ${logs}`)));
    child.stdout.on("data", chunk => {
      if (String(chunk).includes("billing production listening")) resolve();
    });
  });

  assert.equal(await status(port, "/healthz", { formAction: "form-action 'self'" }), 200);
  assert.equal(await status(port, "/transactions", {
    method: "HEAD", requestOrigin: "https://auth.suncoast.systems", formAction: "form-action 'self' https://billing.stripe.com",
  }), 204);
  assert.equal(await status(port, "/transactions", { method: "HEAD", requestOrigin: "https://unrelated.example.test" }), 404);
  assert.equal(await status(port, "/transactions/portal", { method: "POST", requestOrigin: "https://unrelated.example.test" }), 403);
  assert.equal(await status(port, "/auth/callback"), 401);
  assert.equal(await status(port, "/transactions/enroll", { method: "POST", requestOrigin: origin }), 404);
  assert.equal(await status(port, "/signup/research?start=1"), 404);
  assert.equal(await status(port, "/checkout/research/storage-1gb"), 404);
  assert.equal(await status(port, "/apps/research/checkout/storage-1gb", { method: "POST" }), 404);
  const transactions = "/transactions/manage?app_origin=https%3A%2F%2Fsignal-preview.suncoast.systems";
  assert.equal(await status(port, transactions), 404);
  assert.equal(await status(port, transactions, { method: "HEAD" }), 404);
  const fixture = { id: "evt_test_fixture", object: "event", livemode: true,
    type: "invoice.paid", data: { object: { subscription: "sub_fixture" } } };
  function post(overrides = {}, { signed = true, timestamp, signingKey = secret, contentType } = {}) {
    const body = JSON.stringify({ ...fixture, ...overrides });
    const signature = signed ? webhooks.generateTestHeaderString({ payload: body, secret: signingKey, timestamp }) : undefined;
    return status(port, "/webhooks/stripe", { method: "POST", body, signature, contentType });
  }
  assert.equal(await post({}, { signed: false }), 400);
  assert.equal(await post({ livemode: false }), 400);
  assert.equal(await post({ account: "acct_unrelated" }), 400);
  assert.equal(await post({ data: {} }), 400);
  assert.equal(await post({}, { signingKey: "whsec_different_fixture" }), 400);
  assert.equal(await post({}, { timestamp: Math.floor(Date.now() / 1000) - 360 }), 400);
  assert.equal(await post({}, { contentType: "text/plain" }), 415);
  assert.equal(await post({ extra: "x".repeat(256 * 1024) }), 413);
  assert.deepEqual(await Promise.all([post(), post()]), [204, 204]);
  assert.equal(await post({ id: "evt_unrelated", type: "customer.created" }), 204);
  const db = new DatabaseSync(join(dir, "orders.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT event_id FROM stripe_webhook_receipts").all().map(row => row.event_id), [fixture.id]);
    assert.equal(db.prepare("SELECT count(*) AS total FROM orders").get().total, 0);
  } finally {
    db.close();
  }
});

test("production transaction history only exposes confirmed orders for the signed-in subject", () => {
  const store = openStore(":memory:", "production");
  const issuer = "https://auth.example.test/realms/external";
  const first = { account: JSON.stringify([issuer, "subject-a"]), email: "shared@example.test" };
  const second = { account: JSON.stringify([issuer, "subject-b"]), email: first.email };
  const app = { key: "signal", name: "Signal", appUrl: "https://app.example.test" };
  const plan = { key: "storage", name: "Storage plan", currency: "USD", minorAmount: 999, interval: "month", groups: [] };
  const trial = store.reserve(first, app, plan);
  const other = store.reserve(second, app, { ...plan, name: "Other account plan" });
  const pending = store.reserve(first, { ...app, key: "pending" }, plan);
  store.setCustomer(trial.id, "cus_owner");
  store.setCustomer(other.id, "cus_other");
  store.setCustomer(pending.id, "cus_pending");
  const trialEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
  store.applySubscription(trial.id, "sub_owner", true, false, { trialVerified: true, periodEnd: trialEnd, trialEnd });
  store.applySubscription(other.id, "sub_other", true, true);

  assert.deepEqual(store.transactions(first.account).map(order => order.id), [trial.id]);
  assert.equal(store.transaction(first.account, other.id), undefined);
  assert.equal(store.transaction(first.account, pending.id), undefined);
  assert.equal(store.transaction(first.account, trial.id).customer, "cus_owner");
  const html = transactionsPage(store.transactions(first.account), store.terms, {
    live: true, home: "/transactions", accountUrl: new URL("https://auth.example.test/realms/external/account/#suncoast-transactions"),
    appReturnUrl: "https://signal.suncoast.systems/?view=overview&tab=storage",
  });
  assert.match(html, /name="referrer_uri" value="https:\/\/signal\.suncoast\.systems\/\?view=overview&amp;tab=storage"/);
  assert.match(html, /Signal · Storage plan/);
  assert.match(html, /Trial ends/);
  assert.match(html, /action="\/transactions\/portal"/);
  for (const privateValue of [other.id, pending.id, "cus_owner", "cus_other", "sub_owner", first.email]) {
    assert.ok(!html.includes(privateValue));
  }
});

test("live invoice events reconcile the linked subscription with both Stripe snapshot shapes", async () => {
  const order = { id: "order_fixture", confirmed: 1, customer: "cus_fixture", snapshot: '{"providerOffers":{"stripe":"price_fixture"}}' };
  const applied = [];
  const reads = [];
  const delivered = new Set();
  const store = {
    subscription: (_, id) => id === "sub_fixture" ? order : null,
    applySubscription: (...args) => applied.push(args),
    hasStripeWebhookReceipt: id => delivered.has(id),
    recordStripeWebhookReceipt: id => delivered.add(id),
  };
  const client = {
    subscriptions: {
      async retrieve(id) {
        reads.push(id);
        return { livemode: true, customer: order.customer, status: "active", items: {
          data: [{ price: { id: "price_fixture" }, quantity: 1, current_period_end: 2000000000 }],
        } };
      },
    },
  };
  assert.throws(() => stripeLive({ key: "rk_test_offline_fixture", secret, origin, store }, client));
  const adapter = stripeLive({ key, secret, origin, store }, client);
  const invoice = { customer: order.customer, subscription: "sub_fixture", status: "paid", amount_paid: 999 };
  const paid = { id: "evt_paid", type: "invoice.paid", data: { object: invoice } };
  assert.equal(await adapter.handleEvent(paid), "processed");
  assert.equal(await adapter.handleEvent(paid), "duplicate");
  const failed = { customer: order.customer, status: "open", amount_paid: 0, parent: {
    subscription_details: { subscription: "sub_fixture" },
  } };
  await adapter.handleEvent({ id: "evt_failed", type: "invoice.payment_failed", data: { object: failed } });
  await adapter.handleEvent({ id: "evt_unrelated", type: "invoice.paid", data: { object: { ...invoice, customer: "cus_unrelated" } } });
  assert.deepEqual(reads, ["sub_fixture", "sub_fixture"]);
  const retry = { ...paid, id: "evt_retry" };
  client.subscriptions.retrieve = async () => { throw new Error("Temporary Stripe unavailability."); };
  await assert.rejects(adapter.handleEvent(retry), /Temporary Stripe unavailability/);
  assert.equal(delivered.has(retry.id), false);
  assert.deepEqual(applied.map(row => row.slice(0, 4)), [
    [order.id, "sub_fixture", true, true],
    [order.id, "sub_fixture", true, false],
  ]);
});
