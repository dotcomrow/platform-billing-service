const signalProductUrl = "https://www-preview.suncoast.systems/products/signal";
const signalPreviewUrl = "https://research-preview.suncoast.systems/";
const accountConsoleUrl = "https://auth.suncoast.systems/realms/external/account/";

export function signalHandoff(productUrl, accountUrl) {
  if (productUrl !== signalProductUrl || accountUrl?.href !== accountConsoleUrl) {
    throw new Error("Configure the Signal preview product and external Account Console URLs.");
  }
  const transactions = status => {
    const url = new URL(accountUrl);
    url.hash = "suncoast-transactions";
    url.searchParams.set("referrer_uri", signalPreviewUrl);
    if (status) url.searchParams.set("billing_return", status);
    return url.href;
  };
  return {
    productUrl,
    transactions,
    providerReturns: {
      success: transactions("checkout"),
      cancel: productUrl,
      portal: transactions("portal"),
    },
  };
}
