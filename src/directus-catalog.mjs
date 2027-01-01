import { readFile } from "node:fs/promises";
import { parseCatalog, validAppKey } from "./catalog.mjs";

const imageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);
const imagePath = id => `/assets/billing/${id}`;

const meshOrigin = "http://directus-service.directus.svc.cluster.local:8055";

export function directusCatalog({ baseUrl, token, tokenFile, sandbox, channel = sandbox ? "preview" : undefined }, request = fetch) {
  const base = new URL(baseUrl);
  const trustedTransport = base.protocol === "https:" || (base.origin === meshOrigin && (sandbox === true || channel === "prod"));
  if (!trustedTransport || base.username || base.password || base.pathname !== "/" ||
      base.hash || base.search || (!tokenFile && !token)) throw new Error("Configure a trusted Directus origin and scoped billing reader token.");

  if (!["preview", "prod"].includes(channel) || (sandbox && channel !== "preview")) {
    throw new Error("Configure a Directus billing release channel that matches the service environment.");
  }
  const publishedChannel = { "filter[status][_eq]": "published", "filter[release_channel][_eq]": channel };
  const isPublishedHere = row => row.status === "published" && row.release_channel === channel;

  async function read(path, params) {
    const activeToken = tokenFile ? (await readFile(tokenFile, "utf8")).trim() : token;
    if (!activeToken) throw new Error("The Directus billing credential is empty.");
    const url = new URL(path, base);
    if (params) url.search = new URLSearchParams(params);
    const response = await request(url, {
      headers: { Authorization: `Bearer ${activeToken}`, "Cache-Control": "no-store" },
      redirect: "error", signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error("Billing configuration could not be read.");
    return response;
  }

  async function catalog(slug) {
    const response = await read("/items/cms_billing_pages", {
      fields: "slug,name,status,description,image_id,image_alt,app_url,required_groups,plans,release_channel",
      ...publishedChannel, ...(slug ? { "filter[slug][_eq]": slug } : {}),
      sort: "name", limit: slug ? "1" : "100", _: Date.now().toString(),
    });
    const { data } = await response.json();
    const records = data.filter(row => isPublishedHere(row) && (!slug || row.slug === slug));
    const appUrls = new Map();
    const keys = records.map(row => row.slug).filter(validAppKey);
    const urlField = channel === "preview" ? "preview_url" : "production_url";
    if (keys.length) {
      const deployments = await read("/items/platform_apps", {
        fields: "app_key," + urlField, "filter[app_key][_in]": keys.join(","),
        limit: String(keys.length), _: Date.now().toString(),
      });
      const { data: apps } = await deployments.json();
      for (const app of apps) {
        if (!keys.includes(app.app_key) || !app[urlField]) continue;
        if (appUrls.has(app.app_key)) throw new Error("Multiple deployments matched a billing app key.");
        appUrls.set(app.app_key, app[urlField]);
      }
    }
    return parseCatalog(records.map(row => {
      if (!imageIdPattern.test(row.image_id)) throw new Error("The billing page needs a managed Directus image.");
      return {
        key: row.slug, name: row.name, description: row.description,
        image: imagePath(row.image_id), imageAlt: row.image_alt,
        appUrl: appUrls.get(row.slug) ?? row.app_url, managedAppUrl: appUrls.has(row.slug),
        groups: row.required_groups, plans: row.plans,
      };
    }), { sandbox });
  }

  async function portalConfiguration(expectedOrigin) {
    const response = await read(`/items/cms_billing_settings/${channel}`, {
      fields: "id,billing_origin,stripe_portal_configuration_id", _: Date.now().toString(),
    });
    const { data } = await response.json();
    if (data.id !== channel || data.billing_origin !== expectedOrigin || !/^bpc_[A-Za-z0-9]+$/.test(data.stripe_portal_configuration_id)) {
      throw new Error("The billing origin or Stripe portal configuration does not match this billing deployment.");
    }
    return data.stripe_portal_configuration_id;
  }

  async function asset(id) {
    if (!imageIdPattern.test(id)) return null;
    const reference = await read("/items/cms_billing_pages", {
      fields: "image_id,status,release_channel", limit: "1", ...publishedChannel, "filter[image_id][_eq]": id,
      _: Date.now().toString(),
    });
    const { data } = await reference.json();
    if (!data.some(row => isPublishedHere(row) && row.image_id === id)) return null;
    const response = await read(`/assets/${id}`);
    const type = response.headers.get("content-type")?.split(";")[0];
    if (!imageTypes.has(type)) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error("Billing image exceeds 8 MB.");
      chunks.push(chunk);
    }
    return { type, content: Buffer.concat(chunks) };
  }
  async function launchUrl(key) {
    if (!validAppKey(key)) return undefined;
    const app = (await catalog(key)).get(key);
    return app?.managedAppUrl ? app.appUrl : undefined;
  }

  async function appForOrigin(origin) {
    if (typeof origin !== "string") return undefined;
    try {
      const url = new URL(origin);
      if (url.protocol !== "https:" || url.origin !== origin || url.port ||
          !url.hostname.endsWith(".suncoast.systems")) return undefined;
    } catch {
      return undefined;
    }
    const matches = [...(await catalog()).values()].filter(app =>
      app.managedAppUrl && new URL(app.appUrl).origin === origin);
    return matches.length === 1 ? matches[0] : undefined;
  }

  return { catalog, portalConfiguration, asset, launchUrl, appForOrigin };
}
