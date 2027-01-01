import { createServer } from "node:http";
import { signalGroups } from "../google-group-grants.mjs";
import { validMembershipReceipt } from "./directory.mjs";
import { parsePreviewEmails } from "../preview-emails.mjs";

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function respond(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

async function readInput(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function createMembershipService({ directory, readPreviewEmails, channel = "preview" }) {
  const groups = new Set(signalGroups(channel));
  if (groups.size !== 2 || (channel === "preview" && typeof readPreviewEmails !== "function")) {
    throw new Error("Configure the Google Groups release channel.");
  }
  const prefix = `/v1/signal/${channel === "prod" ? "production" : "preview"}`;
  const check = prefix + "/check";
  const grant = prefix + "/memberships";
  const revoke = prefix + "/revoke";
  // The Linkerd Server policy authenticates the calling workload before requests reach this port.
  // Every operation checks the group, and Preview also checks its test allowlist.
  return createServer({ requestTimeout: 25_000, headersTimeout: 5000 }, async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      return respond(response, 200, { ok: true });
    }
    if (request.method !== "POST" || ![check, grant, revoke].includes(request.url)) {
      return respond(response, 404, { error: "not_found" });
    }
    try {
      const input = await readInput(request);
      const isGrant = request.url === grant;
      const isRevoke = request.url === revoke;
      const keys = Object.keys(input ?? {}).sort().join(",");
      const expectedKeys = isRevoke ? "email,group,receipt" : isGrant ? "email,group" : "email";
      if (keys !== expectedKeys || (isRevoke && !validMembershipReceipt(input.receipt)) ||
          typeof input?.email !== "string" || input.email.length > 254 || !emailPattern.test(input.email)) {
        return respond(response, 400, { error: "invalid_membership_request" });
      }
      const email = input.email.toLowerCase();
      const allowed = channel === "prod" || parsePreviewEmails(await readPreviewEmails()).has(email);
      if (!allowed || ((isGrant || isRevoke) && !groups.has(input.group))) {
        return respond(response, 403, { error: channel === "preview" ? "preview_membership_forbidden" : "membership_forbidden" });
      }
      if (isGrant) {
        const receipt = await directory.ensureMember(input.group, email);
        return respond(response, 200, { result: "verified", receipt });
      }
      if (isRevoke) {
        const result = await directory.removeOwnedMember(input.group, email, input.receipt);
        return respond(response, 200, { result });
      }
      await Promise.all([...groups].map(group => directory.checkGroup(group)));
      return respond(response, 200, { result: "ready" });
    } catch {
      console.warn("Google Groups request could not be completed.");
      return respond(response, 503, { error: "google_groups_unavailable" });
    }
  });
}
