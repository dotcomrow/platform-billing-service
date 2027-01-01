import { signalGroups } from "../google-group-grants.mjs";
import { readFile } from "node:fs/promises";
import { JWT } from "google-auth-library";

const identityApi = "https://cloudidentity.googleapis.com/v1/";
const serviceAccount = "platform-google-groups@org-service-accounts-401323.iam.gserviceaccount.com";
const roles = new Set(["MEMBER", "MANAGER", "OWNER"]);

export function validMembershipReceipt(receipt) {
  return Boolean(receipt && Object.keys(receipt).length === 2 &&
    typeof receipt.name === "string" && /^groups\/[A-Za-z0-9_-]+\/memberships\/[A-Za-z0-9_-]+$/.test(receipt.name) &&
    typeof receipt.createTime === "string" && Number.isFinite(Date.parse(receipt.createTime)));
}

function activeMember(member) {
  return member?.roles?.some(role => roles.has(role.name) &&
    (!role.expiryDetail?.expireTime || Date.parse(role.expiryDetail.expireTime) > Date.now()));
}

export function vaultGoogleAuth(file) {
  let previous;
  let auth;
  return {
    async getAccessToken() {
      const raw = await readFile(file, "utf8");
      if (raw !== previous) {
        const key = JSON.parse(raw);
        if (key.type !== "service_account" || key.client_email !== serviceAccount ||
            typeof key.private_key !== "string" || !key.private_key) {
          throw new Error("Configure the dedicated platform Google Groups credential.");
        }
        auth = new JWT({
          email: key.client_email,
          key: key.private_key,
          scopes: ["https://www.googleapis.com/auth/cloud-identity.groups"],
        });
        previous = raw;
      }
      return auth.getAccessToken();
    },
  };
}

export function googleDirectory(auth, request = fetch) {
  async function call(path, params, payload, method = payload ? "POST" : "GET") {
    const url = new URL(`./${path}`, identityApi);
    if (params) url.search = new URLSearchParams(params);
    const { token } = await auth.getAccessToken();
    if (!token) throw new Error("Google Groups credentials are unavailable.");
    return request(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(payload && { "Content-Type": "application/json" }) },
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
  }

  async function membershipsPath(group) {
    const response = await call("groups:lookup", { "groupKey.id": `${group}@suncoast.systems` });
    if (!response.ok) throw new Error("Google group lookup failed.");
    const { name } = await response.json();
    if (!/^groups\/[A-Za-z0-9_-]+$/.test(name ?? "")) throw new Error("Invalid Google group resource.");
    return `${name}/memberships`;
  }

  async function list(path, pageSize, pageToken = "") {
    const params = { view: "FULL", pageSize, ...(pageToken && { pageToken }) };
    const response = await call(path, params);
    if (!response.ok) throw new Error("Google group membership listing failed.");
    const result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid Google membership page.");
    const memberships = Object.hasOwn(result, "memberships") ? result.memberships : [];
    if (!Array.isArray(memberships) ||
        (Object.hasOwn(result, "nextPageToken") && typeof result.nextPageToken !== "string")) {
      throw new Error("Invalid Google membership page.");
    }
    return { memberships, nextPageToken: result.nextPageToken ?? "" };
  }

  async function findMember(path, email) {
    const seen = new Set();
    let pageToken = "";
    do {
      const { memberships, nextPageToken } = await list(path, "500", pageToken);
      const member = memberships.find(entry => entry.preferredMemberKey?.id?.toLowerCase() === email);
      if (member) return member;
      pageToken = nextPageToken;
      if (pageToken && (seen.has(pageToken) || seen.size >= 64)) {
        throw new Error("Google group membership listing did not finish.");
      }
      seen.add(pageToken);
    } while (pageToken);
    return undefined;
  }

  return {
    async checkGroup(group) {
      await list(await membershipsPath(group), "1");
    },
    async ensureMember(group, email) {
      const path = await membershipsPath(group);
      if (activeMember(await findMember(path, email))) return null;
      const inserted = await call(path, undefined, {
        preferredMemberKey: { id: email },
        roles: [{ name: "MEMBER" }],
      });
      if (!inserted.ok && inserted.status !== 409) throw new Error("Google Groups membership creation failed.");
      const operation = inserted.ok ? await inserted.json() : null;
      if (operation?.error) throw new Error("Google Groups membership creation failed.");
      const member = await findMember(path, email);
      if (!activeMember(member)) throw new Error("Google Groups membership is awaiting confirmation.");
      if (!inserted.ok) return null;
      if (operation?.response?.name !== member.name || !member.name?.startsWith(path + "/")) return undefined;
      const receipt = { name: member.name, createTime: member.createTime };
      return validMembershipReceipt(receipt) ? receipt : undefined;
    },
    async removeOwnedMember(group, email, receipt) {
      const path = await membershipsPath(group);
      if (!validMembershipReceipt(receipt) || !receipt.name.startsWith(path + "/")) {
        throw new Error("Membership receipt belongs to a different group.");
      }
      const member = await findMember(path, email);
      if (!member) return "revoked";
      if (member.name !== receipt.name || member.createTime !== receipt.createTime ||
          !member.roles?.length || member.roles.some(role => role.name !== "MEMBER")) return "preserved";
      const [storage, productionAccess] = signalGroups("prod");
      const [, previewAccess] = signalGroups("preview");
      // Storage is shared. Confirm both access groups are clear before removing a billing-owned member.
      if (group === storage) {
        for (const access of [productionAccess, previewAccess]) {
          if (activeMember(await findMember(await membershipsPath(access), email))) return "preserved";
        }
      }
      const deleted = await call(receipt.name, undefined, undefined, "DELETE");
      if (!deleted.ok && deleted.status !== 404) throw new Error("Google Groups membership deletion failed.");
      if (deleted.ok && (await deleted.json()).error) throw new Error("Google Groups membership deletion failed.");
      if ((await findMember(path, email))?.name === receipt.name) {
        throw new Error("Google Groups membership deletion is awaiting confirmation.");
      }
      return "revoked";
    },
  };
}
