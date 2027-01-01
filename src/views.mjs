import { previewWorkspaceHandlers } from "./preview-workspace-worker.mjs";
import { signalPreviewCancellationKey, signalPreviewOnboardingKey } from "./preview-notifications.mjs";
export function escapeHtml(input) {
  return String(input).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

const e = escapeHtml;
const money = (amount, currency) => new Intl.NumberFormat("en-US", {
  style: "currency", currency, minimumFractionDigits: amount % 100 ? 2 : 0,
}).format(amount / 100);
const billingDate = timestamp => new Intl.DateTimeFormat("en-US", {
  dateStyle: "long", timeZone: "America/New_York",
}).format(timestamp * 1000);
function cancellationTiming(terms) {
  if (terms?.trial_end > Date.now() / 1000) {
    return "Canceling before the trial ends avoids the first charge. Access continues through the end of the trial.";
  }
  return "Cancellation stops renewal. Access continues through the end of the paid period.";
}

const form = (path, title, cls = "button") =>
  `<form method="post" action="${e(path)}"><button class="${cls}">${e(title)}</button></form>`;

export function layout(title, content, { sandbox, live, person, home, accountUrl }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${e(title)} · Suncoast Systems</title><link rel="stylesheet" href="/assets/billing.css"></head>
    <body><header class="site-header"><div class="wrap topbar">
      <a class="brand" href="${e(home)}"><span class="brand-mark" aria-hidden="true"></span>Suncoast Systems</a>
      ${accountUrl ? `<a class="nav-link" href="${e(accountUrl.href)}">Keycloak profile</a>`
        : person?.account ? '<a class="nav-link" href="/profile">Subscriptions</a>' : ""}
    </div></header>
    <main class="wrap"><div class="notice"><span class="dot" aria-hidden="true"></span>
      ${live ? "Production billing" : sandbox ? "Billing sandbox · Test payments" : "Billing preview · Sample pricing and simulated payments"}
    </div>${content}</main>
    <footer class="wrap footer">Suncoast Systems <span>${live ? "Subscriptions" : "Subscription preview"}</span></footer></body></html>`;
}

function checkoutNotice(progress, refreshPath) {
  if (!progress) return "";
  const app = e(progress.appName);
  const wait = `We’ll email you when your workspace is ready. Wait for that email before opening ${app}. You can close this page.`;
  const messages = {
    confirming: ["We’re confirming your trial with Stripe", wait],
    preparing: ["Your trial is confirmed", `We’re setting up your access and workspace. ${wait}`],
    review: ["Your trial is confirmed", "Your workspace setup needs attention. Please contact support for help."],
    ready: ["Your workspace is ready", `Sign in to ${app} with the Google account you used at checkout.`],
  };
  const [heading, copy] = messages[progress.status];
  const action = progress.status === "ready" && progress.appUrl
    ? `<a class="button" href="${e(progress.appUrl)}">Open ${app}</a>`
    : `<a href="${e(refreshPath)}">Refresh setup status</a>`;
  return `<section class="panel" aria-label="Trial setup"><h2>${heading}</h2><p>${copy}</p>${action}</section>`;
}

export function transactionsPage(orders, termsFor, context) {
  const appReturnField = context.appReturnUrl
    ? `<input type="hidden" name="referrer_uri" value="${e(context.appReturnUrl)}">` : "";
  const rows = orders.map(order => {
    const plan = JSON.parse(order.snapshot);
    const terms = termsFor(order.id);
    const active = order.state === "active";
    const scheduledEnd = active ? terms?.cancel_at : null;
    const trial = active && terms?.trial_end > Date.now() / 1000;
    const status = !active ? "Ended" : scheduledEnd ? `Access ends ${billingDate(scheduledEnd)}`
      : trial ? `Trial ends ${billingDate(terms.trial_end)}` : "Active";
    const cancellation = scheduledEnd ? "Cancellation scheduled. Your subscription won’t renew."
      : active ? cancellationTiming(terms) : "";
    return `<article class="panel"><h2>${e(plan.appName)} · ${e(plan.name)}</h2>
      <p>${e(status)}</p><p>${money(plan.minorAmount, plan.currency)} / ${e(plan.interval)}</p>
      ${cancellation ? `<p>${e(cancellation)}</p>` : ""}
      <form method="post" action="/transactions/portal">
        <input type="hidden" name="order" value="${e(order.id)}">
        ${appReturnField}
        <button class="button">Manage subscription and invoices</button>
      </form></article>`;
  }).join("");
  const offer = context.enrollment;
  const enrollment = offer ? `<section class="panel"><h2>${e(offer.app.name)} · ${e(offer.plan.name)}</h2>
    <p>${e(offer.plan.trialDays)} days free. Card required. Then ${money(offer.plan.minorAmount, offer.plan.currency)}
      / ${e(offer.plan.interval)} unless you cancel before your trial ends.</p>
    ${form("/transactions/enroll", offer.order ? "Resume checkout" : "Start free trial")}</section>` : "";
  return layout("Transactions", `<section class="panel"><h1>Transactions</h1>
    ${rows ? "<p>View your subscriptions and open Stripe for invoices or receipts.</p>" : context.checkoutProgress ? "" : "<p>No production subscriptions were found for this account.</p>"}
    </section>${checkoutNotice(context.checkoutProgress, context.home)}${enrollment}${rows}`, context);
}

export function catalogPage(app, context, allApps, order) {
  const cards = [...app.plans.values()].map(plan => {
    const path = `/apps/${app.key}/checkout/${plan.key}`;
    const current = order?.plan === plan.key;
    const trial = context.sandbox && plan.trialDays;
    const planPrice = `${money(plan.minorAmount, plan.currency)} / ${e(plan.interval)}`;
    const action = order?.state === "active"
      ? '<a class="button secondary" href="/profile">Review subscription</a>'
      : order && !current
        ? '<a class="button secondary" href="/profile">View pending checkout</a>'
        : !current && context.providers && !context.providers.available(plan)
          ? "<p>This plan is unavailable for checkout right now.</p>"
          : form(path, current ? "Resume checkout" : trial ? "Start free trial" : `Choose ${plan.name}`);
    return `<article class="plan"><h3>${e(plan.name)}</h3>
      <p class="price">${money(plan.minorAmount, plan.currency)}<span> / ${e(plan.interval)}</span></p>
      ${trial ? `<p><strong>${e(trial)} days free.</strong> Card required at signup. Then ${planPrice} unless you cancel before the trial ends.</p>` : ""}
      <p class="plan-description">${e(plan.description)}</p>
      <ul><li>${e(plan.storage)} of storage</li><li>Sign in with your Google account</li></ul>${action}</article>`;
  }).join("");
  const appNav = allApps.size > 1 ? `<nav class="app-nav" aria-label="Applications">${[...allApps.values()]
    .map(item => `<a href="/signup/${e(item.key)}" ${item.key === app.key ? 'aria-current="page"' : ""}>${e(item.name)}</a>`).join("")}</nav>` : "";
  return layout(app.name, `${appNav}<section class="hero"><div class="hero-copy">
      <p class="eyebrow">Suncoast applications</p>
      <h1>${e(app.name)}</h1><p>${e(app.description)}</p><a class="jump" href="#plans">${app.plans.size === 1 ? "View plan" : "Compare plans"} ↓</a>
    </div><div class="hero-art"><img src="${e(app.image)}" alt="${e(app.imageAlt)}"></div></section>
    <section class="plans" id="plans"><div class="section-heading"><h2>${app.plans.size === 1 ? "Subscription plan" : "Choose a plan"}</h2>
      <p>Access is linked to the Google account you use to sign in.</p></div><div class="plan-grid${app.plans.size === 1 ? " single-plan" : ""}">${cards}</div>
    <p class="fine-print">${context.sandbox ? "The payment provider confirms billing separately from app access." :
      "These prices are examples. Try a plan to preview checkout, activation, and billing management."}</p></section>`, context);
}

export function demoCheckout(order, context) {
  const plan = JSON.parse(order.snapshot);
  return layout("Sample checkout", `<section class="panel"><p class="eyebrow">Simulated checkout</p>
    <h1>Review your subscription</h1><p>${e(plan.appName)} · ${e(plan.name)}</p>
    <p class="price">${money(plan.minorAmount, plan.currency)}<span> / ${e(plan.interval)}</span></p>
    <p>Access email <strong>${e(order.email)}</strong></p>
    ${form(`/demo/checkout/${order.id}/pay`, "Simulate successful payment")}
    <div class="actions">${form(`/demo/checkout/${order.id}/discard`, "Cancel sample checkout", "button secondary")}</div>
    </section>`, context);
}

export function profilePage(store, context, { returned, cancel }) {
  const orders = store.list(context.person.account).filter(order => !cancel || order.state === "active");
  const states = { active: "Active", pending: "Awaiting payment confirmation", ended: "Ended", expired: "Checkout expired" };
  const notice = returned === "checkout" ? "Refresh to check your subscription status after Stripe confirms checkout."
    : returned === "portal" ? "Subscription changes may take a moment. Refresh to check your updated status." : "";
  const title = cancel ? "Cancel a subscription" : "Subscriptions";
  return layout(title, `<section class="section-heading"><h1>${title}</h1>
    <p>Signed in as <strong>${e(context.person.email)}</strong></p>
    ${notice ? `<p role="status">${notice}</p>` : ""}
    </section>${orders.map(order => {
      const plan = JSON.parse(order.snapshot);
      const groups = store.groups(order.id);
      const messages = store.messages(order.id);
      const fulfillment = store.commands(order.id);
      const grants = fulfillment.filter(command => command.action === "grant_group");
      const groupsReady = grants.length > 0 && grants.length === plan.groups.length &&
        grants.every(grant => grant.result === "verified");
      const commands = fulfillment.filter(command => command.action !== "grant_group");
      const workspace = commands.find(command => command.target === previewWorkspaceHandlers.provision &&
        command.action === "run_app_handler");
      const cleanup = commands.find(command => command.target === previewWorkspaceHandlers.cleanup &&
        command.action === "run_app_handler");
      const terms = store.terms(order.id);
      const scheduled = order.state === "active" && terms?.cancel_at;
      const trialEnd = order.state === "active" && terms?.trial_end;
      const provider = order.state === "active" ? context.providers?.forOrder(order) : null;
      return `<article class="panel billing-row">
        <p class="eyebrow">${scheduled ? "Cancellation scheduled" : trialEnd ? "Free trial" : e(states[order.state])}</p><h2>${e(plan.appName)} · ${e(plan.name)}</h2>
        <p>${money(plan.minorAmount, plan.currency)} / ${e(plan.interval)} · ${e(plan.storage)}</p>
        ${scheduled ? `<p>Access ends on <strong>${billingDate(terms.cancel_at)}</strong>.</p>`
          : trialEnd ? `<p>Your first payment is due on <strong>${billingDate(trialEnd)}</strong>.</p>`
            : order.state === "active" && terms?.period_end ? `<p>Current billing period ends <strong>${billingDate(terms.period_end)}</strong>.</p>` : ""}
        ${order.state === "active" ? `<div class="actions">
          ${scheduled ? "" : `<a class="button secondary" href="/profile/subscriptions/${e(order.id)}/cancel">Review cancellation</a>`}
          ${provider?.portal && order.customer ? form(`/profile/portal/${order.id}`, `Manage billing in ${provider.label}`)
            : !context.sandbox && scheduled ? form(`/demo/subscription/${order.id}/finish`, "Simulate end of billing period", "button secondary") : ""}
          </div>` : ""}
        ${order.state === "pending" ? `<a class="button secondary" href="/signup/${e(order.app)}">Return to plans</a>` : ""}
        ${workspace?.result === "ready" && order.state === "active" ? `<p>Your test workspace is <strong>Signal preview test · ${e(order.id.slice(0, 8))}</strong>.</p>
          ${!plan.googleGroups || groupsReady ? `<a class="button secondary" href="${e(plan.appUrl)}">Open Research preview</a>` : ""}` : ""}
        ${cleanup?.result === "cleaned" ? "<p>The Signal preview test workspace was cleared.</p>" : ""}
        ${[workspace?.result, cleanup?.result].includes("rejected") ? "<p>The test workspace action needs review.</p>" : ""}
        ${plan.googleGroups && order.state === "active" ?
          `<p role="status">${groupsReady ? "Google Groups membership verified. Sign in again to refresh your app access."
            : grants.some(grant => grant.result === "rejected") ? "Google Groups enrollment needs review."
              : "Google Groups enrollment is in progress. Refresh to check your access."}</p>` : ""}
        ${groups.length ? `<details open><summary>${plan.googleGroups ? "Google Groups for this plan" : "Simulated Google Groups access"}</summary><ul>${groups
          .map(group => `<li>${e(group.group_key)}</li>`).join("")}</ul></details>` : ""}
        ${messages.length ? `<details><summary>Email previews</summary>${messages.map(message =>
          `<h3>${message.kind === "receipt" ? "Receipt preview" : "Getting started"}</h3>
          <p>${e(message.content)}</p>`).join("")}</details>` : ""}
        ${commands.length ? `<details><summary>Fulfillment actions</summary><ul>${commands.map(command =>
          command.action === "queue_notification" && plan.googleGroups === "preview" &&
            [signalPreviewOnboardingKey, signalPreviewCancellationKey].includes(command.target)
            ? `<li>${command.target === signalPreviewOnboardingKey ? "Onboarding" : "Cancellation"} email · ${command.result === "accepted" ? "Accepted for delivery"
              : command.result === "rejected" ? "Needs review"
                : order.state === "ended" && command.target === signalPreviewOnboardingKey ? "Canceled" : "Pending"}</li>`
            : `<li>${command.action === "queue_notification" ? "Simulated notification" : "Application handler"} · ${e(command.target)}${command.result ? ` · ${e(command.result)}` : ""}</li>`
        ).join("")}</ul></details>` : ""}</article>`;
    }).join("") || (cancel ? "<p>You have no active subscriptions to cancel.</p>"
      : `<p>Choose an application plan to start a subscription.</p><a class="button" href="${e(context.home)}">Browse plans</a>`)}
    <div class="actions"><a class="button secondary" href="/profile">${cancel ? "View all subscriptions" : "Refresh status"}</a>
    ${context.accountUrl ? `<a class="button secondary" href="${e(context.accountUrl.href)}">Return to profile</a>`
      : form("/auth/logout", "End billing session", "button secondary")}</div>`, context);
}

export function cancellationPage(order, terms, context) {
  const plan = JSON.parse(order.snapshot);
  const details = context.sandbox
    ? cancellationTiming(terms)
    : `This sample subscription won’t renew. Access continues until ${billingDate(terms.period_end)}.`;
  const action = context.sandbox
    ? form(`/profile/subscriptions/${order.id}/cancel`, "Continue cancellation")
    : form(`/profile/subscriptions/${order.id}/cancel`, "Schedule sample cancellation");
  return layout("Review cancellation", `<section class="panel"><p class="eyebrow">Profile / Subscriptions</p>
    <h1>Review cancellation</h1><p><strong>${e(plan.appName)} · ${e(plan.name)}</strong></p>
    <p>${money(plan.minorAmount, plan.currency)} / ${e(plan.interval)} · ${e(plan.storage)}</p>
    <p>${details}</p><div class="actions">${action}<a class="button secondary" href="/profile">Keep subscription</a></div>
    </section>`, context);
}
