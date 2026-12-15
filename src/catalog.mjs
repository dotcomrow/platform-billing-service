import { readFileSync } from "node:fs";
import { validateFulfillmentRules } from "./fulfillment.mjs";

const keyFormat = /^[a-z][a-z0-9-]{0,62}$/;
export const validAppKey = key => typeof key === "string" && keyFormat.test(key);
const groupFormat = /^[a-z0-9][a-z0-9_.@-]{0,253}$/i;
const defaultCatalog = new URL("../catalog.example.json", import.meta.url);

export const offerFor = (plan, provider) => Object.hasOwn(plan.providerOffers ?? {}, provider)
  ? plan.providerOffers[provider]
  : provider === "stripe" ? plan.stripePrice : undefined;

function validUrl(value, localImage = false) {
  if (typeof value !== "string") return false;
  if (localImage && /^\/assets\/(billing\/)?[a-z0-9.-]+$/i.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}

function hasText(value) {
  return typeof value === "string" && Boolean(value.trim());
}

function validGroups(groups) {
  return Array.isArray(groups) && groups.every(group => typeof group === "string" && groupFormat.test(group));
}

export function readCatalog(file = defaultCatalog, { sandbox = false } = {}) {
  return parseCatalog(JSON.parse(readFileSync(file, "utf8")).apps, { sandbox });
}

export function parseCatalog(apps, { sandbox = false } = {}) {
  if (!Array.isArray(apps)) throw new Error("Invalid billing catalog.");
  const catalog = new Map();
  for (const app of apps) {
    if (!validAppKey(app.key) || catalog.has(app.key) ||
        ![app.name, app.description, app.imageAlt].every(hasText) ||
        !validUrl(app.image, true) || !validUrl(app.appUrl) || !validGroups(app.groups) ||
        !Array.isArray(app.plans) || !app.plans.length) {
      throw new Error("Invalid application in the billing catalog.");
    }
    const plans = new Map();
    for (const plan of app.plans) {
      const configured = plan.providerOffers ?? {};
      if (typeof configured !== "object" || Array.isArray(configured)) {
        throw new Error(`Invalid provider offers for ${app.key}.`);
      }
      const providerOffers = Object.fromEntries(Object.entries(configured));
      if (plan.stripePrice && !Object.hasOwn(providerOffers, "stripe")) providerOffers.stripe = plan.stripePrice;
      if (!keyFormat.test(plan.key) || plans.has(plan.key) ||
          ![plan.name, plan.description, plan.storage].every(hasText) ||
          !Number.isSafeInteger(plan.minorAmount) || plan.minorAmount < 50 ||
          (plan.trialDays !== undefined && (!Number.isSafeInteger(plan.trialDays) || plan.trialDays < 1)) ||
          plan.currency !== "usd" || !["month", "year"].includes(plan.interval) ||
          !validGroups(plan.groups) ||
          Object.entries(providerOffers).some(([provider, offer]) => !keyFormat.test(provider) || !hasText(offer)) ||
          (Object.hasOwn(providerOffers, "stripe") && !/^price_[A-Za-z0-9]+$/.test(providerOffers.stripe)) ||
          (sandbox && !Object.keys(providerOffers).length)) {
        throw new Error(`Invalid plan for ${app.key}.`);
      }
      const groups = [...new Set([...app.groups, ...plan.groups])];
      const fulfillmentRules = plan.fulfillmentRules === undefined
        ? undefined : validateFulfillmentRules(plan.fulfillmentRules, groups);
      if (!fulfillmentRules && !groups.length) throw new Error(`Invalid plan for ${app.key}.`);
      plans.set(plan.key, { ...plan, providerOffers, groups, fulfillmentRules });
    }
    catalog.set(app.key, { ...app, plans });
  }
  return catalog;
}
