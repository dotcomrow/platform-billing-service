import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { get, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Stripe from "stripe";
import { stripeLive } from "../src/checkout.mjs";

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

function status(port, path, { method = "GET", body, signature } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: host, ...(signature ? { "Stripe-Signature": signature } : {}) };
    const accept = response => {
      response.resume();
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

  assert.equal(await status(port, "/healthz"), 200);
  assert.equal(await status(port, "/signup/research?start=1"), 404);
  assert.equal(await status(port, "/checkout/research/storage-1gb"), 404);
  assert.equal(await status(port, "/apps/research/checkout/storage-1gb", { method: "POST" }), 404);
  const fixture = { id: "evt_test_fixture", type: "invoice.paid", data: { object: { subscription: "sub_fixture" } } };
  function post(livemode, signed = true) {
    const body = JSON.stringify({ ...fixture, livemode });
    const signature = signed ? webhooks.generateTestHeaderString({ payload: body, secret }) : undefined;
    return status(port, "/webhooks/stripe", { method: "POST", body, signature });
  }
  assert.equal(await post(true, false), 400);
  assert.equal(await post(false), 400);
  assert.equal(await post(true), 204);
});

test("live invoice events reconcile the linked subscription with both Stripe snapshot shapes", async () => {
  const order = { id: "order_fixture", confirmed: 1, customer: "cus_fixture", snapshot: '{"providerOffers":{"stripe":"price_fixture"}}' };
  const applied = [];
  const reads = [];
  const store = {
    subscription: (_, id) => id === "sub_fixture" ? order : null,
    applySubscription: (...args) => applied.push(args),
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
  await adapter.handleEvent({ type: "invoice.paid", data: { object: invoice } });
  const failed = { customer: order.customer, status: "open", amount_paid: 0, parent: {
    subscription_details: { subscription: "sub_fixture" },
  } };
  await adapter.handleEvent({ type: "invoice.payment_failed", data: { object: failed } });
  await adapter.handleEvent({ type: "invoice.paid", data: { object: { ...invoice, customer: "cus_unrelated" } } });
  assert.deepEqual(reads, ["sub_fixture", "sub_fixture"]);
  assert.deepEqual(applied.map(row => row.slice(0, 4)), [
    [order.id, "sub_fixture", true, true],
    [order.id, "sub_fixture", true, false],
  ]);
});
