import { randomBytes } from "node:crypto";
import * as oidc from "openid-client";
import { previewEmailReader } from "./preview-emails.mjs";

const token = () => randomBytes(32).toString("base64url");
const lifetime = 2 * 60 * 60 * 1000;
const emailAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function createIdentity({ sandbox, authenticate = sandbox, origin, settings,
  readPreviewEmails = previewEmailReader(settings) }) {
  const cookie = origin.startsWith("https:") ? "__Host-suncoast-billing" : "suncoast-billing";
  const secure = cookie.startsWith("__Host-") ? "; Secure" : "";
  const sessions = new Map();
  const write = (response, value, maxAge) => response.setHeader("Set-Cookie",
    `${cookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
  const requiresAllowlist = sandbox && Boolean(secure);
  if (!(await readPreviewEmails()).size && requiresAllowlist) {
    throw new Error("Configure the allowed test email addresses for hosted sandbox sign-in.");
  }
  async function emailAllowed(email) {
    const emails = await readPreviewEmails();
    return (!requiresAllowlist && !emails.size) || emails.has(email.toLowerCase());
  }

  if (authenticate && (!settings.OIDC_ISSUER || !settings.OIDC_CLIENT_ID || !settings.OIDC_CLIENT_SECRET ||
      new URL(settings.OIDC_ISSUER).protocol !== "https:")) {
    throw new Error("Configure the trusted billing OIDC client.");
  }

  let discovery;
  function identityProvider() {
    discovery ??= oidc.discovery(new URL(settings.OIDC_ISSUER), settings.OIDC_CLIENT_ID,
      { client_secret: settings.OIDC_CLIENT_SECRET }, oidc.ClientSecretBasic(settings.OIDC_CLIENT_SECRET))
      .catch(error => {
        discovery = undefined;
        throw error;
      });
    return discovery;
  }
  // Live Stripe webhook processing must stay available during a sign-in outage.
  if (sandbox) await identityProvider();

  const redirectUri = `${origin}/auth/callback`;
  function save(res, value, ttl) {
    const now = Date.now();
    for (const [key, session] of sessions) {
      if (session.expires <= now) sessions.delete(key);
    }
    const key = token();
    sessions.set(key, { ...value, expires: now + ttl });
    write(res, key, ttl / 1000);
    return value;
  }
  function keyOf(req) {
    return req.headers.cookie?.split(";").map(part => part.trim())
      .find(part => part.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
  }
  function currentSession(req) {
    const entry = sessions.get(keyOf(req));
    return entry && entry.expires > Date.now() ? entry : null;
  }

  return {
    async current(req) {
      const session = currentSession(req);
      if (!sandbox || !session?.account || await emailAllowed(session.email)) return session;
      sessions.delete(keyOf(req));
      return null;
    },
    demo(req, res) {
      if (authenticate) throw new Error("Demo identity unavailable.");
      const existing = currentSession(req);
      if (existing?.account) return existing;
      return save(res, {
        account: `demo:${token()}`, email: "researcher@example.test",
      }, lifetime);
    },
    async begin(req, res, after) {
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      sessions.delete(keyOf(req));
      save(res, { verifier, state, nonce, after }, 10 * 60 * 1000);
      return oidc.buildAuthorizationUrl(await identityProvider(), {
        redirect_uri: redirectUri, response_type: "code", scope: "openid email",
        code_challenge_method: "S256", code_challenge: challenge, state, nonce,
      });
    },
    async callback(req, res, url) {
      const flow = currentSession(req);
      if (!flow?.verifier) throw new Error("Sign-in session expired.");
      sessions.delete(keyOf(req));
      const result = await oidc.authorizationCodeGrant(await identityProvider(), url, {
        pkceCodeVerifier: flow.verifier, expectedState: flow.state,
        expectedNonce: flow.nonce, idTokenExpected: true,
      });
      const claims = result.claims();
      if (!claims?.sub || claims.email_verified !== true ||
          typeof claims.email !== "string" || !emailAddress.test(claims.email)) {
        throw new Error("A verified Google email is required.");
      }
      if (sandbox && !await emailAllowed(claims.email)) {
        throw new Error("This account is not configured for sandbox checkout.");
      }
      const principal = typeof claims.suncoast_identity_id === "string" &&
        /^google:[A-Za-z0-9_-]{1,128}$/.test(claims.suncoast_identity_id) ? claims.suncoast_identity_id : null;
      const person = { account: JSON.stringify([claims.iss, claims.sub]), email: claims.email, principal };
      save(res, person, lifetime);
      return { after: flow.after, person };
    },
    logout(req, res) {
      sessions.delete(keyOf(req));
      write(res, "", 0);
    },
  };
}
