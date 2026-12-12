import { offerFor } from "./catalog.mjs";

export function billingProviders(adapters, checkoutProvider, store) {
  const configured = new Map(adapters.map(adapter => [adapter.id, adapter]));
  if (configured.size !== adapters.length) throw new Error("Duplicate payment provider.");

  function requireProvider(id) {
    const adapter = configured.get(id);
    if (!adapter) throw new Error(`Payment provider ${id} is not configured.`);
    return adapter;
  }

  const checkout = requireProvider(checkoutProvider);
  for (const id of store.inUseProviders()) requireProvider(id);

  return {
    checkout,
    available: plan => Boolean(offerFor(plan, checkout.id)),
    forOrder: order => requireProvider(order.provider),
    webhook: id => configured.get(id),
    origins: [...new Set(adapters.flatMap(adapter => adapter.origins))],
  };
}
