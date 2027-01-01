import Stripe from "stripe";
import { offerFor } from "./catalog.mjs";

const provider = "stripe";

const completionEvents = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
const terminationEvents = new Set(["checkout.session.expired", "checkout.session.async_payment_failed"]);
const subscriptionEvents = new Set([
  "customer.subscription.updated", "customer.subscription.deleted", "customer.subscription.paused",
]);
const invoiceEvents = new Set(["invoice.paid", "invoice.payment_failed"]);
const liveWebhookTypes = new Set([...completionEvents, ...terminationEvents, ...subscriptionEvents, ...invoiceEvents]);
const entitledStatuses = new Set(["active", "past_due"]);
const endedStatuses = new Set(["canceled", "unpaid", "incomplete_expired", "paused"]);

function requestedTrialCancellation(event) {
  if (event.type !== "customer.subscription.updated") return null;
  const { object, previous_attributes: previous } = event.data;
  if (object.status !== "trialing" || object.cancellation_details?.reason !== "cancellation_requested" ||
      !Number.isSafeInteger(object.canceled_at)) {
    return null;
  }
  const scheduledDate = Number.isSafeInteger(object.cancel_at) && previous?.cancel_at === null;
  const scheduledPeriodEnd = object.cancel_at_period_end === true && previous?.cancel_at_period_end === false;
  return scheduledDate || scheduledPeriodEnd ? object : null;
}

export const stripePortalOrigin = "https://billing.stripe.com";

export function stripeSandbox(options, client) {
  return stripeAdapter(options, false, client);
}

export function stripeLive(options, client) {
  return stripeAdapter(options, true, client);
}

function stripeAdapter({ key, secret, origin, store, getPortalConfiguration, signalProductUrl, getPortalReturnUrl }, live, client) {
  const expectedKey = live ? /^(sk|rk)_live_/ : /^(sk|rk)_test_/;
  if (!expectedKey.test(key ?? "") || !/^whsec_/.test(secret ?? "")) {
    throw new Error("Configure Stripe credentials for this billing mode.");
  }
  const stripe = client ?? new Stripe(key, { timeout: 12000, maxNetworkRetries: 1 });

  async function validatePrice(plan) {
    const offer = offerFor(plan, provider);
    if (!offer) throw new Error("The plan has no Stripe price.");
    const price = await stripe.prices.retrieve(offer);
    if (!price.active || price.livemode !== live || price.unit_amount !== plan.minorAmount ||
        price.currency !== plan.currency || price.recurring?.interval !== plan.interval ||
        price.recurring.interval_count !== 1 || price.recurring.usage_type !== "licensed" ||
        price.billing_scheme !== "per_unit") {
      throw new Error("The configured offer does not match its Stripe Price for this billing mode.");
    }
  }

  async function checkout(order) {
    assertProvider(order);
    const returnPath = live ? "/transactions" : "/profile";
    if (order.checkout) {
      const existing = await stripe.checkout.sessions.retrieve(order.checkout);
      return existing.status === "open" && existing.url ? existing.url : `${origin}${returnPath}`;
    }
    await validPortalConfiguration();
    const plan = JSON.parse(order.snapshot);
    await validatePrice(plan);
    let customer = order.customer;
    if (!customer) {
      const created = await stripe.customers.create(
        { email: order.email },
        { idempotencyKey: `suncoast-billing-customer-${order.id}` },
      );
      customer = created.id;
      store.setCustomer(order.id, customer);
    }
    const productUrl = order.app === "research" ? signalProductUrl : undefined;
    const successUrl = new URL(`${returnPath}?return=checkout`, origin);
    if (live) successUrl.searchParams.set("order", order.id);
    const session = await stripe.checkout.sessions.create({
      customer,
      mode: "subscription",
      allowed_payment_method_types: ["card"],
      ...(plan.trialDays ? {
        payment_method_collection: "always",
        subscription_data: { trial_period_days: plan.trialDays },
      } : {}),
      line_items: [{ price: offerFor(plan, provider), quantity: 1 }],
      client_reference_id: order.id,
      metadata: { suncoast_order: order.id },
      success_url: successUrl.href,
      cancel_url: live ? `${origin}${returnPath}?enroll=1` : productUrl ?? `${origin}/signup/${order.app}`,
    }, { idempotencyKey: `suncoast-billing-checkout-${order.id}` });
    if (session.livemode !== live || !session.url) throw new Error("Stripe Checkout returned an invalid session for this billing mode.");
    store.setCheckout(order.id, session.id);
    return session.url;
  }

  async function validPortalConfiguration() {
    const configuration = await getPortalConfiguration?.();
    if (configuration) {
      const config = await stripe.billingPortal.configurations.retrieve(configuration);
      if (config.livemode !== live || !config.active || config.login_page.enabled ||
          config.features.customer_update.allowed_updates.includes("email") ||
          !config.features.subscription_cancel.enabled ||
          config.features.subscription_cancel.mode !== "at_period_end" ||
          config.features.subscription_update.enabled || !config.features.invoice_history.enabled) {
        throw new Error("The Stripe portal configuration does not match the billing policy.");
      }
    }
    return configuration;
  }

  async function portal(order, cancel = false, appReturnUrl) {
    assertProvider(order);
    const returnPage = new URL("/profile?return=portal", origin);
    if (signalProductUrl) returnPage.searchParams.set("app", order.app);
    const returnUrl = getPortalReturnUrl?.(order, appReturnUrl) ?? returnPage.href;
    const configuration = await validPortalConfiguration();
    const session = await stripe.billingPortal.sessions.create({
      customer: order.customer, return_url: returnUrl,
      ...(configuration ? { configuration } : {}),
      ...(cancel ? { flow_data: {
        type: "subscription_cancel",
        subscription_cancel: { subscription: order.subscription },
        after_completion: { type: "redirect", redirect: { return_url: returnUrl } },
      } } : {}),
    });
    if (session.livemode !== live || !session.url) throw new Error("Stripe returned an invalid portal session for this billing mode.");
    return session.url;
  }

  async function syncSubscription(order, id, { paid = false, trialCheckout = false, cancellationRequest = null } = {}) {
    const subscription = await stripe.subscriptions.retrieve(id);
    if (subscription.livemode !== live || subscription.customer !== order.customer) throw new Error("Subscription mismatch.");
    const plan = JSON.parse(order.snapshot);
    const expected = offerFor(plan, provider);
    const [item] = subscription.items.data;
    if (subscription.items.has_more || subscription.items.data.length !== 1 ||
        item.price.id !== expected || item.quantity !== 1) {
      throw new Error("Subscription price changed outside the supported cancellation-only portal.");
    }
    const trialEnd = subscription.status === "trialing" && plan.trialDays &&
      Number.isSafeInteger(subscription.trial_end) ? subscription.trial_end : null;
    const trialActive = trialEnd !== null && trialEnd > Date.now() / 1000;
    if (trialCheckout && !trialActive) return;

    // Stripe uses either a cancellation date or the period-end flag in the portal.
    // Check the current state so a delayed event cannot end paid or resumed access.
    if (cancellationRequest && order.confirmed && order.state === "active" && trialActive &&
        subscription.cancellation_details?.reason === "cancellation_requested" &&
        subscription.canceled_at === cancellationRequest.canceled_at &&
        subscription.cancel_at === cancellationRequest.cancel_at &&
        subscription.cancel_at_period_end === cancellationRequest.cancel_at_period_end) {
      await stripe.subscriptions.cancel(id, { invoice_now: false, prorate: false });
      return syncSubscription(order, id);
    }

    const active = trialActive || entitledStatuses.has(subscription.status);
    if (active || endedStatuses.has(subscription.status)) {
      const periodEnd = item.current_period_end;
      const cancelAt = subscription.cancel_at ?? (subscription.cancel_at_period_end ? periodEnd : null);
      store.applySubscription(order.id, id, active, paid,
        { periodEnd, cancelAt, trialEnd, trialVerified: trialCheckout, canceled: subscription.status === "canceled" });
    }
  }

  function verifyEvent(raw, signature) {
    const event = stripe.webhooks.constructEvent(raw, signature, secret);
    if (event.livemode !== live) throw new Error("Stripe event does not match this billing mode.");
    if (live && (event.object !== "event" || typeof event.id !== "string" ||
        !/^evt_[A-Za-z0-9_]{1,128}$/.test(event.id) || typeof event.type !== "string" ||
        event.account != null || event.context != null || !event.data?.object ||
        typeof event.data.object !== "object" || Array.isArray(event.data.object))) {
      throw new Error("Invalid Stripe event envelope.");
    }
    return event;
  }

  function assertProvider(order) {
    if (order.provider !== provider) throw new Error("Order belongs to a different payment provider.");
  }

  async function handleEvent(event) {
    const object = event.data.object;
    if (completionEvents.has(event.type) || terminationEvents.has(event.type)) {
      const id = object.metadata?.suncoast_order;
      if (typeof id !== "string") return;
      const order = store.get(id);
      if (!order || order.provider !== provider) return;
      if (!order.checkout) throw new Error("Checkout registration has not finished.");
      if (order.checkout !== object.id) throw new Error("Checkout mismatch.");
      const session = await stripe.checkout.sessions.retrieve(order.checkout, { expand: ["line_items"] });
      if (session.livemode !== live || session.mode !== "subscription" || session.customer !== order.customer ||
          session.client_reference_id !== order.id) throw new Error("Checkout ownership mismatch.");
      if (session.status === "expired" || (event.type === "checkout.session.async_payment_failed" &&
          session.payment_status !== "paid")) {
        store.expire(order.id);
        return;
      }
      if (session.status !== "complete") return;
      const plan = JSON.parse(order.snapshot);
      const paid = !plan.trialDays && session.payment_status === "paid";
      const trialCheckout = Boolean(plan.trialDays) && session.payment_method_collection === "always" &&
        session.amount_total === 0 && ["no_payment_required", "paid"].includes(session.payment_status);
      if (!paid && !trialCheckout) return;
      const expected = offerFor(plan, provider);
      const [line] = session.line_items?.data ?? [];
      if (session.line_items?.has_more || session.line_items?.data.length !== 1 ||
          line?.price?.id !== expected || line.quantity !== 1 || typeof session.subscription !== "string") {
        throw new Error("Checkout price or subscription mismatch.");
      }
      await syncSubscription(order, session.subscription, { paid, trialCheckout });
    } else if (subscriptionEvents.has(event.type)) {
      const order = store.subscription(provider, object.id);
      if (order) await syncSubscription(order, object.id, {
        cancellationRequest: requestedTrialCancellation(event),
      });
    } else if (live && invoiceEvents.has(event.type)) {
      // Snapshot events can use the legacy Invoice subscription field or the
      // current parent.subscription_details shape. Only reconcile linked orders.
      const subscription = object.parent?.subscription_details?.subscription ?? object.subscription;
      if (typeof subscription !== "string") return;
      const order = store.subscription(provider, subscription);
      if (!order?.confirmed || order.customer !== object.customer) return;
      const paid = event.type === "invoice.paid" && object.status === "paid" && object.amount_paid > 0;
      await syncSubscription(order, subscription, { paid });
    }
  }

  // Serialize delivery for this process so a concurrently fetched
  // older Stripe snapshot cannot overwrite a newer entitlement transition.
  let queue = Promise.resolve();
  let pending = 0;
  async function processLiveEvent(event) {
    if (store.hasStripeWebhookReceipt(event.id)) return "duplicate";
    await handleEvent(event);
    store.recordStripeWebhookReceipt(event.id);
    return "processed";
  }
  return {
    id: provider,
    label: "Stripe",
    origins: ["https://checkout.stripe.com", stripePortalOrigin],
    checkout,
    portal,
    cancel: order => portal(order, true),
    verifyWebhook: (raw, headers) => verifyEvent(raw, headers["stripe-signature"]),
    async handleEvent(event) {
      if (live && !liveWebhookTypes.has(event.type)) return "ignored";
      if (live && pending >= 32) throw new Error("Stripe delivery queue is full.");
      if (live) pending++;
      const work = queue.then(() => live ? processLiveEvent(event) : handleEvent(event));
      queue = work.catch(() => {});
      try {
        return await work;
      } finally {
        if (live) pending--;
      }
    },
  };
}
