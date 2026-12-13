import { readFileSync } from "node:fs";
import { JWT } from "google-auth-library";
import { previewWorkspaceHandlers } from "./preview-workspace-worker.mjs";

const domain = "suncoast.systems";
const identityApi = "https://cloudidentity.googleapis.com/v1/";
const storageGroup = "suncoast-research-storage-1gb";
const accessGroupByChannel = Object.freeze({
  preview: "suncoast-research-preview-testers",
  prod: "research_application_users",
});

export function signalGroups(channel) {
  return Object.hasOwn(accessGroupByChannel, channel) ? [storageGroup, accessGroupByChannel[channel]] : [];
}

export function matchesSignalGroupRules(plan, channel) {
  const expected = signalGroups(channel);
  return expected.length === 2 && plan.groups.length === expected.length &&
    expected.every(group => plan.groups.includes(group)) &&
    plan.fulfillmentRules?.some(rule => rule.event === "access_started" && rule.action === "grant_plan_groups") &&
    (channel !== "preview" || plan.fulfillmentRules.some(rule => rule.event === "access_started" &&
      rule.action === "run_app_handler" && rule.target === previewWorkspaceHandlers.provision &&
      !Object.keys(rule.inputs ?? {}).length));
}

export function googleGroupCredential(credentialFile) {
  const key = JSON.parse(readFileSync(credentialFile, "utf8"));
  if (key.type !== "service_account" || typeof key.client_email !== "string" ||
      !key.client_email.endsWith(".iam.gserviceaccount.com") || typeof key.private_key !== "string") {
    throw new Error("Configure a dedicated Google Groups service account.");
  }
  return new JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: ["https://www.googleapis.com/auth/cloud-identity.groups"],
  });
}

export function googleGroupClient(auth, request = fetch) {
  async function call(path, params, payload) {
    const url = new URL(`./${path}`, identityApi);
    if (params) url.search = new URLSearchParams(params);
    const { token } = await auth.getAccessToken();
    if (!token) throw new Error("Google Groups credentials are unavailable.");
    return request(url, {
      method: payload ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, ...(payload && { "Content-Type": "application/json" }) },
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  }

  return async function ensureMember(group, email) {
    const lookup = await call("groups:lookup", { "groupKey.id": `${group}@${domain}` });
    if (!lookup.ok) throw new Error("Google Groups lookup failed.");
    const { name } = await lookup.json();
    if (!/^groups\/[A-Za-z0-9_-]+$/.test(name)) throw new Error("Invalid Google group resource.");

    const memberLookup = () => call(`${name}/memberships:lookup`, { "memberKey.id": email });
    const existing = await memberLookup();
    if (existing.ok) return;
    if (existing.status !== 404) throw new Error("Google Groups membership lookup failed.");

    const inserted = await call(`${name}/memberships`, undefined, {
      preferredMemberKey: { id: email },
      roles: [{ name: "MEMBER" }],
    });
    if (!inserted.ok && inserted.status !== 409) throw new Error("Google Groups membership creation failed.");
    if (!(await memberLookup()).ok) throw new Error("Google Groups membership is awaiting confirmation.");
  };
}

export function googleGroupGrantWorker({ store, ensureMember, channel, allowedEmails, now = Date.now }) {
  const [storage, access] = signalGroups(channel);
  if (!storage || !access || !allowedEmails.size) throw new Error("Configure a scoped Google Groups worker.");
  let busy = false;
  return async function run() {
    if (busy) return;
    busy = true;
    let command;
    try {
      command = store.pendingGoogleGroupGrant(now(), channel, storage, access, previewWorkspaceHandlers.provision);
      if (!command) return;
      const email = command.email.trim().toLowerCase();
      if (!allowedEmails.has(email) || !/^google:[A-Za-z0-9_-]{1,128}$/.test(command.principal ?? "")) {
        store.completeFulfillmentCommand(command, "rejected");
        return;
      }
      await ensureMember(command.target, email);
      store.completeFulfillmentCommand(command, "verified");
    } catch {
      if (command) store.deferFulfillmentCommand(command, now() + 30_000);
      console.warn("Google Groups fulfillment will be retried.");
    } finally {
      busy = false;
    }
  };
}
