const signalProductUrl = "https://www-preview.suncoast.systems/products/signal";
const accountConsoleUrl = "https://auth.suncoast.systems/realms/external/account/";

export function platformAppUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        url.hostname.endsWith(".suncoast.systems")) return url.href;
  } catch {
    // Missing or malformed application URLs should never become referrers.
  }
  return undefined;
}

export function accountTransactionsLocation(accountUrl, status, appUrl) {
  const url = new URL(accountUrl);
  url.hash = "suncoast-transactions";
  const referrer = platformAppUrl(appUrl);
  if (referrer) url.searchParams.set("referrer_uri", referrer);
  if (status) url.searchParams.set("billing_return", status);
  return url;
}

export function signalHandoff(productUrl, accountUrl) {
  if (productUrl !== signalProductUrl || accountUrl?.href !== accountConsoleUrl) {
    throw new Error("Configure the Signal preview product and external Account Console URLs.");
  }
  const transactions = (status, appUrl) => accountTransactionsLocation(accountUrl, status, appUrl).href;
  return { productUrl, transactions };
}
