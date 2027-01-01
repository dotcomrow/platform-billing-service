import { createServer } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { readCatalog, validAppKey } from "./catalog.mjs";
import { directusCatalog } from "./directus-catalog.mjs";
import { stripeLive, stripePortalOrigin, stripeSandbox } from "./checkout.mjs";
import { googleGroupGrantWorker, matchesSignalGroupRules, signalMembershipClient } from "./google-group-grants.mjs";
import { createIdentity } from "./identity.mjs";
import { parsePreviewEmails, previewEmailReader } from "./preview-emails.mjs";
import { acceptsProductionOffer, eligibleProductionBuyer, productionCheckoutProgress, productionFulfillment } from "./production-enrollment.mjs";
import { billingProviders } from "./providers.mjs";
import { openStore } from "./store.mjs";
import { accountTransactionsLocation, platformAppUrl, signalHandoff } from "./signal-handoff.mjs";
import { previewNotificationWorker } from "./preview-notifications.mjs";
import { previewWorkspaceHandlers, previewWorkspaceWorker } from "./preview-workspace-worker.mjs";
import { cancellationPage, catalogPage, demoCheckout, layout, profilePage, transactionsPage } from "./views.mjs";

const settings = process.env;
const readPreviewEmails = previewEmailReader(settings);
const mode = settings.BILLING_MODE ?? "demo";
if (!["demo", "sandbox", "stripe-sandbox", "production"].includes(mode)) throw new Error("Invalid billing mode.");
const live = mode === "production";
const sandbox = mode === "sandbox" || mode === "stripe-sandbox";
const stripeEnabled = sandbox || live;
const maxRequestBytes = 256 * 1024;
const port = Number(settings.PORT ?? 4311);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid preview port.");
const local = `http://127.0.0.1:${port}`;
const base = new URL(settings.BILLING_ORIGIN ?? local);
if (base.href !== `${base.origin}/` || (base.origin !== local && (!stripeEnabled || base.protocol !== "https:"))) {
  throw new Error("Use the loopback origin or an HTTPS billing origin.");
}
const origin = base.origin;
if (live && (origin !== "https://billing.suncoast.systems" || !settings.BILLING_DB)) {
  throw new Error("Production billing requires its own HTTPS origin and database.");
}
const bindHost = settings.BILLING_BIND_HOST ?? "127.0.0.1";
if (bindHost !== "127.0.0.1" && (bindHost !== "0.0.0.0" || !stripeEnabled || base.protocol !== "https:")) {
  throw new Error("An HTTPS billing origin is required to listen beyond loopback.");
}
const cms = !live && settings.BILLING_DIRECTUS_URL ? directusCatalog({
  baseUrl: settings.BILLING_DIRECTUS_URL, token: settings.BILLING_DIRECTUS_TOKEN,
  tokenFile: settings.BILLING_DIRECTUS_TOKEN_FILE, sandbox,
}) : null;
if (sandbox && ((!cms && !settings.BILLING_CATALOG) || !settings.BILLING_DB)) {
  throw new Error("Sandbox mode requires a catalog source and a separate database path.");
}
const localCatalog = live || cms ? null : readCatalog(settings.BILLING_CATALOG, { sandbox });
const store = openStore(settings.BILLING_DB ?? "billing-demo.sqlite", mode);
const workspaceOrigin = settings.BILLING_SIGNAL_PREVIEW_WORKSPACE_ORIGIN;
if (workspaceOrigin) {
  if (!sandbox || origin !== "https://billing-preview.suncoast.systems") {
    throw new Error("Signal preview workspace execution requires hosted sandbox billing.");
  }
  const runWork = previewWorkspaceWorker({ store, origin: workspaceOrigin });
  setInterval(() => void runWork(), 4000).unref();
}
const hostedPreview = sandbox && origin === "https://billing-preview.suncoast.systems";
const accountUrl = settings.BILLING_ACCOUNT_URL ? new URL(settings.BILLING_ACCOUNT_URL) : null;
if (accountUrl && (accountUrl.protocol !== "https:" || accountUrl.username || accountUrl.password ||
    !accountUrl.hostname.endsWith(".suncoast.systems") || !/\/realms\/external\/account\/?$/.test(accountUrl.pathname))) {
  throw new Error("BILLING_ACCOUNT_URL must be the Suncoast external Keycloak Account Console.");
}
const handoff = hostedPreview && settings.BILLING_SIGNAL_PRODUCT_URL
  ? signalHandoff(settings.BILLING_SIGNAL_PRODUCT_URL, accountUrl) : null;
const getCatalog = slug => cms ? cms.catalog(slug) : localCatalog;
const liveTransactions = live && Boolean(accountUrl);
const accountTransactionsUrl = liveTransactions ? accountTransactionsLocation(accountUrl) : null;
const home = liveTransactions ? "/transactions" : handoff?.productUrl ?? (localCatalog?.size ? `/signup/${localCatalog.keys().next().value}` : "/");
const groupOrigin = settings.BILLING_GOOGLE_GROUPS_ORIGIN;
const membership = hostedPreview && groupOrigin ? signalMembershipClient(groupOrigin) : null;
if (membership) {
  const runGroupGrants = googleGroupGrantWorker({
    store, ensureMember: membership.ensureMember, removeOwnedMember: membership.removeOwnedMember,
    channel: "preview", readPreviewEmails,
  });
  setInterval(() => void runGroupGrants(), 4000).unref();
}
const notificationOrigin = settings.BILLING_SIGNAL_PREVIEW_ONBOARDING_ORIGIN;
if (notificationOrigin) {
  if (!hostedPreview) throw new Error("Signal notifications require hosted sandbox billing.");
  const runNotifications = previewNotificationWorker({ store, origin: notificationOrigin, readPreviewEmails });
  setInterval(() => void runNotifications(), 4000).unref();
}
const portalConfiguration = settings.STRIPE_PORTAL_CONFIGURATION_ID;
if ((liveTransactions || portalConfiguration) && !/^bpc_[A-Za-z0-9]+$/.test(portalConfiguration ?? "")) {
  throw new Error("Use a Stripe Customer Portal configuration ID.");
}
const productionAppKey = settings.BILLING_PRODUCTION_TEST_APP;
const productionPlanKey = settings.BILLING_PRODUCTION_TEST_PLAN;
const productionCms = live && settings.BILLING_DIRECTUS_URL && settings.BILLING_DIRECTUS_TOKEN_FILE
  ? directusCatalog({ baseUrl: settings.BILLING_DIRECTUS_URL, tokenFile: settings.BILLING_DIRECTUS_TOKEN_FILE,
    sandbox: false, channel: "prod" })
  : null;
const productionMembership = live && settings.BILLING_PRODUCTION_GOOGLE_GROUPS_ORIGIN
  ? signalMembershipClient(settings.BILLING_PRODUCTION_GOOGLE_GROUPS_ORIGIN, fetch, "prod")
  : null;
const productionEnrollment = liveTransactions && productionCms && productionMembership &&
  validAppKey(productionAppKey) && validAppKey(productionPlanKey);
const publicProductionSignup = settings.BILLING_PRODUCTION_PUBLIC_SIGNUP === "true";
const getProductionApp = async key => (await productionCms.catalog(key)).get(key);
if (productionCms && productionMembership) {
  const runFulfillment = productionFulfillment({ store, getApp: getProductionApp });
  const runGrants = googleGroupGrantWorker({
    store, channel: "prod", ensureMember: productionMembership.ensureMember,
    removeOwnedMember: productionMembership.removeOwnedMember,
  });
  setInterval(() => void runFulfillment(), 4000).unref();
  setInterval(() => void runGrants(), 4000).unref();
}
const checkoutProvider = settings.BILLING_CHECKOUT_PROVIDER ?? "stripe";
const adapters = [];
if (stripeEnabled && (checkoutProvider === "stripe" || settings.STRIPE_SECRET_KEY || settings.STRIPE_WEBHOOK_SECRET)) {
  const adapter = live ? stripeLive : stripeSandbox;
  adapters.push(adapter({
    key: settings.STRIPE_SECRET_KEY, secret: settings.STRIPE_WEBHOOK_SECRET, origin, store,
    getPortalConfiguration: cms ? () => cms.portalConfiguration(origin) : () => portalConfiguration,
    signalProductUrl: handoff?.productUrl,
    getPortalReturnUrl: liveTransactions ? (order, appReturnUrl) => accountTransactionsLocation(
      accountUrl, undefined, appReturnUrl ?? JSON.parse(order.snapshot).appUrl,
    ).href : undefined,
  }));
}
const providers = stripeEnabled ? billingProviders(adapters, checkoutProvider, store) : null;
const identity = await createIdentity({ sandbox, authenticate: sandbox || liveTransactions, origin, settings, readPreviewEmails });
const formDestinations = sandbox
  ? `'self' ${new URL(settings.OIDC_ISSUER).origin} https://accounts.google.com ${providers.origins.join(" ")}`
  : "'self'";
const contentSecurityPolicy = destinations =>
  `default-src 'none'; style-src 'self'; img-src 'self' https:; form-action ${destinations}; base-uri 'none'; frame-ancestors 'none'`;
const files = new Map([
  ["/assets/billing.css", [new URL("../assets/billing.css", import.meta.url), "text/css; charset=utf-8"]],
  ["/assets/research.jpg", [new URL("../../research-evidence-verified.jpg", import.meta.url), "image/jpeg"]],
]);

function productionTransactionsPath(appReturnUrl, enroll = false, checkoutOrder = null) {
  const url = new URL("/transactions", origin);
  if (enroll) url.searchParams.set("enroll", "1");
  if (checkoutOrder !== null) {
    url.searchParams.set("return", "checkout");
    if (checkoutOrder) url.searchParams.set("order", checkoutOrder);
  }
  if (appReturnUrl) url.searchParams.set("referrer_uri", appReturnUrl);
  return url.pathname + url.search;
}

function redirect(response, destination) {
  response.writeHead(303, { Location: String(destination) }).end();
}

function redirectForProvider(response, provider, destination) {
  const target = new URL(destination, origin);
  if (target.username || target.password || (target.origin !== origin && !provider.origins.includes(target.origin))) {
    throw new Error("Unexpected payment redirect.");
  }
  redirect(response, target);
}

function html(response, page, status = 200) {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(page);
}

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxRequestBytes) throw new Error("Request body exceeds the limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function nextDemoPeriod(interval) {
  const date = new Date();
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + (interval === "year" ? 12 : 1));
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return Math.floor(date.getTime() / 1000);
}

createServer({ requestTimeout: 25000, headersTimeout: 10000 }, async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  response.setHeader("Content-Security-Policy", contentSecurityPolicy(formDestinations));

  const method = request.method;
  const context = { sandbox, live, person: null, home, accountUrl: accountTransactionsUrl ?? accountUrl, providers };
  const problem = (heading, explanation, status) => html(response,
    layout(heading, `<section class="panel"><h1>${heading}</h1><p>${explanation}</p>
    <a href="${home}">${live ? "Return to Transactions" : "Return to plans"}</a></section>`, context), status);

  async function accountTransactions(appKey, status) {
    let appUrl;
    try {
      const app = (await getCatalog(appKey)).get(appKey);
      appUrl = app?.appUrl;
    } catch (error) {
      // Keep Transactions reachable during a catalog outage.
      console.error("Could not load the current billing app return URL.", error.message);
    }
    return handoff.transactions(status, appUrl);
  }

  async function startCheckout(buyer, app, plan, planKey) {
    const signalSignup = hostedPreview && app.key === "research";
    if (signalSignup && (!membership || !workspaceOrigin || !buyer.principal || !plan ||
        plan.key !== "storage-1gb" || !matchesSignalGroupRules(plan, "preview"))) {
      return problem("Preview enrollment unavailable", "The Signal preview plan is waiting for Google Groups enrollment to be configured.", 503);
    }
    let order = store.open(buyer.account, app.key);
    if (!order) {
      if (!plan) return problem("Plan unavailable", "Choose an available subscription plan.", 404);
      const requiresWorkspace = sandbox && app.key === "research" && plan.fulfillmentRules?.some(rule =>
        rule.action === "run_app_handler" && Object.values(previewWorkspaceHandlers).includes(rule.target));
      if (requiresWorkspace && (!workspaceOrigin || !buyer.principal ||
          !app.managedAppUrl || !platformAppUrl(app.appUrl))) {
        return problem("Test workspace unavailable", "Sign in again or try after the preview workspace service is enabled.", 503);
      }
      if (providers && !providers.available(plan)) {
        return problem("Plan unavailable", "This plan is unavailable for checkout right now.", 409);
      }
      const checkoutPlan = signalSignup ? { ...plan, googleGroups: "preview" } : plan;
      order = store.reserve(buyer, app, checkoutPlan, providers?.checkout.id);
    }
    if (order.state !== "pending" || order.plan !== planKey) {
      return redirect(response, handoff ? await accountTransactions(app.key) : "/profile");
    }
    if (signalSignup && JSON.parse(order.snapshot).googleGroups !== "preview") {
      return problem("Previous checkout pending", "The earlier sandbox checkout must expire before starting this enrollment test.", 409);
    }
    if (!providers) return redirect(response, `/demo/checkout/${order.id}`);
    if (signalSignup) {
      try {
        await membership.checkBuyer(buyer.email);
      } catch {
        return problem("Preview enrollment unavailable", "Google Groups enrollment is temporarily unavailable.", 503);
      }
    }
    const provider = providers.forOrder(order);
    return redirectForProvider(response, provider, await provider.checkout(order));
  }

  async function approvedProductionBuyer(person, enroll) {
    if (!productionEnrollment || !person?.account) return false;
    if (publicProductionSignup) return enroll && eligibleProductionBuyer(person, { publicSignup: true });
    const allowlistFile = settings.BILLING_PRODUCTION_TEST_EMAILS_FILE;
    if (!allowlistFile) return false;
    try {
      const emails = parsePreviewEmails(await readFile(allowlistFile, "utf8"));
      return eligibleProductionBuyer(person, { emails });
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("Could not read the private production enrollment allowlist.");
      return false;
    }
  }

  async function openProductionEnrollment(person) {
    const app = await getProductionApp(productionAppKey);
    const plan = app?.plans.get(productionPlanKey);
    if (!acceptsProductionOffer(app, plan) || !providers.available(plan)) return null;
    const order = store.open(person.account, productionAppKey);
    if (order && (order.state !== "pending" || order.plan !== productionPlanKey ||
        JSON.parse(order.snapshot).googleGroups !== "prod")) return null;
    return { app, plan, order };
  }

  async function openTransactions(buyer, action, appKey) {
    const cancel = action === "cancel";
    const active = store.open(buyer.account, appKey);
    const order = active?.state === "active" ? active
      : cancel ? null : store.latestEndedOrder(buyer.account, appKey);
    if (!order?.customer || (cancel && !order.subscription)) {
      return redirect(response, await accountTransactions(appKey, "no-subscription"));
    }
    if (cancel && store.terms(order.id)?.cancel_at) {
      return redirect(response, await accountTransactions(appKey, "cancellation-pending"));
    }
    const provider = providers.forOrder(order);
    const destination = cancel ? await provider.cancel(order) : await provider.portal(order);
    return redirectForProvider(response, provider, destination);
  }

  try {
    if (request.headers.host !== base.host) return response.writeHead(421).end();
    const url = new URL(request.url, origin);
    if (url.origin !== origin) return response.writeHead(400).end();
    const path = url.pathname;
    if ((method === "GET" || method === "HEAD") && path === "/healthz") {
      return response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("ok\n");
    }
    const webhook = method === "POST" && /^\/webhooks\/([a-z][a-z0-9-]{0,62})$/.exec(path);
    if (webhook) {
      const provider = providers?.webhook(webhook[1]);
      if (!provider) return response.writeHead(404).end();
      if (live) {
        if (Number(request.headers["content-length"]) > maxRequestBytes) return response.writeHead(413).end();
        if (typeof request.headers["stripe-signature"] !== "string") return response.writeHead(400).end();
        const mediaType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
        if (mediaType !== "application/json") return response.writeHead(415).end();
      }
      let event;
      try { event = await provider.verifyWebhook(await body(request), request.headers); }
      catch { return response.writeHead(400).end(); }
      const started = performance.now();
      const logDelivery = outcome => console.info(JSON.stringify({
        component: "stripe-webhook", eventId: event.id, eventType: event.type,
        outcome, durationMs: Math.round(performance.now() - started),
      }));
      try {
        const outcome = await provider.handleEvent(event);
        if (live && outcome !== "ignored") logDelivery(outcome);
      } catch (error) {
        if (live) logDelivery("failed");
        throw error;
      }
      return response.writeHead(204).end();
    }
    if (live) {
      if (!liveTransactions) return response.writeHead(404).end();
      if (path === "/transactions" && (method === "GET" || method === "HEAD")) {
        // Some browsers apply form-action to the Stripe redirect after the portal POST.
        response.setHeader("Content-Security-Policy", contentSecurityPolicy(`'self' ${stripePortalOrigin}`));
        if (method === "HEAD") {
          response.setHeader("Vary", "Origin");
          if (request.headers.origin !== accountUrl.origin) return response.writeHead(404).end();
          response.setHeader("Access-Control-Allow-Origin", accountUrl.origin);
          return response.writeHead(204).end();
        }
        const appReturnUrl = platformAppUrl(url.searchParams.get("referrer_uri"));
        const enroll = url.searchParams.get("enroll") === "1";
        const checkoutOrder = url.searchParams.get("return") === "checkout" ? url.searchParams.get("order") ?? "" : null;
        const transactionsPath = productionTransactionsPath(appReturnUrl, enroll, checkoutOrder);
        const person = await identity.current(request);
        if (!person?.account) return redirect(response, await identity.begin(request, response, transactionsPath));
        let checkoutProgress;
        if (checkoutOrder !== null) {
          const order = checkoutOrder ? store.get(checkoutOrder) : store.open(person.account, productionAppKey);
          if (order?.account === person.account) checkoutProgress = productionCheckoutProgress(order, store.commands);
        }
        let enrollment;
        if (await approvedProductionBuyer(person, enroll)) {
          try { enrollment = await openProductionEnrollment(person); }
          catch { console.warn("Could not read the production enrollment offer."); }
        }
        if (enrollment) response.setHeader("Content-Security-Policy",
          contentSecurityPolicy(`'self' ${stripePortalOrigin} https://checkout.stripe.com`));
        return html(response, transactionsPage(store.transactions(person.account), store.terms, {
          ...context, home: transactionsPath, appReturnUrl, enrollment, checkoutProgress,
          accountUrl: accountTransactionsLocation(accountUrl, undefined, appReturnUrl),
        }));
      }
      if (method === "GET" && path === "/assets/billing.css") {
        const [file, type] = files.get(path);
        if (!existsSync(file)) return response.writeHead(404).end();
        response.writeHead(200, { "Content-Type": type });
        return createReadStream(file).on("error", () => response.destroy()).pipe(response);
      }
      if (method === "GET" && path === "/auth/callback") {
        try {
          const { after } = await identity.callback(request, response, url);
          return redirect(response, after);
        } catch {
          return problem("Sign-in could not be completed", "Open Transactions and sign in to your Suncoast account again.", 401);
        }
      }
      if (method === "POST" && path === "/transactions/enroll") {
        if (!productionEnrollment) return response.writeHead(404).end();
        if (request.headers.origin !== origin) return response.writeHead(403).end();
        const person = await identity.current(request);
        if (!await approvedProductionBuyer(person, true)) return response.writeHead(404).end();
        const available = await openProductionEnrollment(person);
        if (!available) return redirect(response, "/transactions");
        const { app, plan } = available;
        await productionMembership.checkBuyer(person.email);
        const order = available.order ?? store.reserve(person, app, { ...plan, googleGroups: "prod" }, providers.checkout.id);
        if (order.state !== "pending" || order.plan !== plan.key ||
            JSON.parse(order.snapshot).googleGroups !== "prod") return redirect(response, "/transactions");
        const provider = providers.forOrder(order);
        return redirectForProvider(response, provider, await provider.checkout(order));
      }
      if (method === "POST" && path === "/transactions/portal") {
        if (request.headers.origin !== origin) return response.writeHead(403).end();
        const mediaType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
        if (mediaType !== "application/x-www-form-urlencoded") return response.writeHead(415).end();
        const form = new URLSearchParams((await body(request)).toString());
        const appReturnUrl = platformAppUrl(form.get("referrer_uri"));
        const person = await identity.current(request);
        if (!person?.account) return redirect(response, productionTransactionsPath(appReturnUrl));
        const orderId = form.get("order");
        const order = orderId && store.transaction(person.account, orderId);
        if (!order) return problem("Subscription unavailable", "This subscription could not be found for your account.", 404);
        const provider = providers.forOrder(order);
        return redirectForProvider(response, provider, await provider.portal(order, false, appReturnUrl));
      }
      return response.writeHead(404).end();
    }
    if (method === "POST" && request.headers.origin !== origin) return response.writeHead(403).end();
    if (method === "GET" && files.has(path)) {
      const [file, type] = files.get(path);
      if (!existsSync(file)) return response.writeHead(404).end();
      response.writeHead(200, { "Content-Type": type });
      return createReadStream(file).on("error", () => response.destroy()).pipe(response);
    }
    if (method === "GET" && cms && path.startsWith("/assets/billing/")) {
      const asset = await cms.asset(path.split("/").at(-1));
      if (!asset) return response.writeHead(404).end();
      return response.writeHead(200, { "Content-Type": asset.type }).end(asset.content);
    }
    const launchKey = method === "GET" && path.match(/^\/launch\/([^/]+)$/)?.[1];
    if (validAppKey(launchKey)) {
      const launchUrl = await cms?.launchUrl(launchKey);
      if (launchUrl) return redirect(response, launchUrl);
      return problem("Application unavailable", "Return to the product page and try again.", 404);
    }
    const transactionAction = /^\/transactions\/(manage|cancel)$/.exec(path)?.[1];
    if (handoff && cms && transactionAction && (method === "HEAD" || method === "GET")) {
      if (method === "HEAD") {
        response.setHeader("Vary", "Origin");
        if (request.headers.origin !== accountUrl.origin) return response.writeHead(404).end();
        response.setHeader("Access-Control-Allow-Origin", accountUrl.origin);
      }
      const app = await cms.appForOrigin(url.searchParams.get("app_origin"));
      if (!app) return response.writeHead(404).end();
      if (method === "HEAD") return response.writeHead(204).end();
      return redirect(response, await identity.begin(request, response, { action: transactionAction, appKey: app.key }));
    }
    const person = await identity.current(request);
    context.person = person;
    const owned = id => {
      if (!person?.account) return null;
      const order = store.get(id);
      return order?.account === person.account ? order : null;
    };

    if (method === "GET" && path === "/") {
      if (home !== "/") return redirect(response, home);
      return html(response, layout("Application billing", `<section class="panel"><h1>Application billing</h1>
        <p>Open the signup link on the product page to choose a plan.</p><a href="/profile">Review subscriptions</a>
        </section>`, context));
    }
    if (method === "GET" && path === "/auth/callback" && sandbox) {
      let signIn;
      try { signIn = await identity.callback(request, response, url); }
      catch { return problem("Sign-in could not be completed", "Return to your plan and try again with an approved Google test account.", 401); }
      const { after, person: buyer } = signIn;
      if (typeof after === "string") return redirect(response, after);
      if (!handoff) return redirect(response, home);
      if (after.action === "checkout") {
        const catalog = await getCatalog("research");
        const app = catalog.get("research");
        if (!app) return redirect(response, handoff.productUrl);
        return await startCheckout(buyer, app, app.plans.get("storage-1gb"), "storage-1gb");
      }
      if (after.action === "manage" || after.action === "cancel") {
        // Existing authorization flows and legacy transaction URLs predate appKey.
        return await openTransactions(buyer, after.action, after.appKey ?? "research");
      }
      return redirect(response, home);
    }
    if (handoff && method === "GET") {
      if (path === "/checkout/research/storage-1gb" ||
          (path === "/signup/research" && url.searchParams.get("start") === "1")) {
        return redirect(response, await identity.begin(request, response, { action: "checkout" }));
      }
      if (path === "/transactions/research/manage" || path === "/transactions/research/cancel") {
        const action = path.endsWith("/cancel") ? "cancel" : "manage";
        return redirect(response, await identity.begin(request, response, { action }));
      }
      if (path === "/profile" || /^\/profile\/subscriptions\/[^/]+\/cancel$/.test(path)) {
        const returned = url.searchParams.get("return");
        const requestedApp = url.searchParams.get("app");
        const appKey = returned === "portal" && validAppKey(requestedApp) ? requestedApp : "research";
        return redirect(response, await accountTransactions(appKey, ["checkout", "portal"].includes(returned) ? returned : undefined));
      }
      if (path === "/signup/research" || path === "/apps/research") return redirect(response, handoff.productUrl);
    }
    if (method === "POST" && path === "/auth/logout") {
      identity.logout(request, response);
      return redirect(response, home);
    }
    if (handoff && method === "POST" && path.startsWith("/profile/")) {
      return redirect(response, await accountTransactions("research"));
    }
    if (method === "GET" && path === "/profile") {
      const cancel = url.searchParams.get("view") === "cancel";
      if (!person?.account) {
        if (!sandbox) return redirect(response, home);
        const after = cancel ? "/profile?view=cancel" : "/profile";
        return redirect(response, await identity.begin(request, response, after));
      }
      return html(response, profilePage(store, context, { returned: url.searchParams.get("return"), cancel }));
    }

    const parts = path.split("/");
    if ((parts[1] === "apps" || parts[1] === "signup") && /^[a-z][a-z0-9-]{0,62}$/.test(parts[2] ?? "")) {
      const catalog = await getCatalog(parts[2]);
      const app = catalog.get(parts[2]);
      if (app && method === "GET" && parts.length === 3) {
        const order = person?.account ? store.open(person.account, app.key) : null;
        return html(response, catalogPage(app, context, catalog, order));
      }
      const plan = app?.plans.get(parts[4]);
      if (app && method === "POST" && parts[1] === "apps" && parts[3] === "checkout" && parts.length === 5) {
        if (!person?.account && sandbox) {
          const after = handoff && app.key === "research" && parts[4] === "storage-1gb"
            ? { action: "checkout" } : `/signup/${app.key}`;
          return redirect(response, await identity.begin(request, response, after));
        }
        const buyer = person?.account ? person : identity.demo(request, response);
        return await startCheckout(buyer, app, plan, parts[4]);
      }
    }

    if (parts.length === 5 && parts[1] === "profile" && parts[2] === "subscriptions" && parts[4] === "cancel") {
      if (method === "GET" && !person?.account && sandbox) return redirect(response, "/profile?view=cancel");
      const order = owned(parts[3]);
      if (order?.state === "active") {
        const terms = store.terms(order.id);
        if (terms?.cancel_at) return redirect(response, "/profile");
        if (method === "GET") return html(response, cancellationPage(order, terms, context));
        if (method === "POST") {
          if (providers) {
            const provider = providers.forOrder(order);
            const destination = await provider.cancel(order);
            return redirectForProvider(response, provider, destination ?? "/profile?return=portal");
          }
          store.applySubscription(order.id, order.subscription, true, false,
            { periodEnd: terms.period_end, cancelAt: terms.period_end });
          return redirect(response, "/profile");
        }
      }
    }
    if (providers && method === "POST" && parts.length === 4 && parts[1] === "profile" && parts[2] === "portal") {
      const order = owned(parts[3]);
      if (order?.state === "active" && order.customer) {
        const provider = providers.forOrder(order);
        if (provider.portal) return redirectForProvider(response, provider, await provider.portal(order));
      }
    }
    if (!sandbox && parts[1] === "demo") {
      const order = owned(parts[3]);
      if (order?.state === "pending" && parts[2] === "checkout") {
        if (method === "GET" && parts.length === 4) return html(response, demoCheckout(order, context));
        if (method === "POST" && parts.length === 5) {
          if (parts[4] === "pay") {
            const periodEnd = nextDemoPeriod(JSON.parse(order.snapshot).interval);
            store.applySubscription(order.id, `demo:${order.id}`, true, true, { periodEnd });
            return redirect(response, "/profile");
          }
          if (parts[4] === "discard") {
            store.expire(order.id);
            return redirect(response, `/signup/${order.app}`);
          }
        }
      }
      if (order?.state === "active" && parts[2] === "subscription" &&
          method === "POST" && parts.length === 5 && parts[4] === "finish" && store.terms(order.id)?.cancel_at) {
        store.applySubscription(order.id, order.subscription, false, false, { canceled: true });
        return redirect(response, "/profile");
      }
    }
    return problem("Page unavailable", "Open billing from the application plan page.", 404);
  } catch (error) {
    console.error("Billing request failed", error.name);
    if (!response.headersSent) return problem("Billing is temporarily unavailable", "Try again in a moment.", 503);
    response.end();
  }
}).listen(port, bindHost, () => console.log(`Suncoast billing ${mode} listening on ${bindHost}:${port}`));
