import { randomBytes } from "node:crypto";
import * as oidc from "openid-client";

const token = () => randomBytes(32).toString("base64url");
const lifetime = 2 * 60 * 60 * 1000;
const emailAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function createIdentity({ sandbox, origin, settings }) {
  const cookie = origin.startsWith("https:") ? "__Host-suncoast-billing" : "suncoast-billing";
  const secure = cookie.startsWith("__Host-") ? "; Secure" : "";
  const sessions = new Map();
  const write = (response, value, maxAge) => response.setHeader("Set-Cookie",
    `${cookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
  const allowedEmails = new Set((settings.BILLING_PREVIEW_TEST_EMAILS ?? "").split(",")
    .map(email => email.trim().toLowerCase()).filter(Boolean));
  if ([...allowedEmails].some(email => !emailAddress.test(email)) ||
      (sandbox && secure && !allowedEmails.size)) {
    throw new Error("Configure the allowed test email addresses for hosted sandbox sign-in.");
  }
  let provider;
  if (sandbox) {
    if (!settings.OIDC_ISSUER || !settings.OIDC_CLIENT_ID || !settings.OIDC_CLIENT_SECRET ||
        new URL(settings.OIDC_ISSUER).protocol !== "https:") {
      throw new Error("Configure the trusted Google-only Suncoast OIDC client for sandbox mode.");
    }
    provider = await oidc.discovery(new URL(settings.OIDC_ISSUER), settings.OIDC_CLIENT_ID,
      { client_secret: settings.OIDC_CLIENT_SECRET }, oidc.ClientSecretBasic(settings.OIDC_CLIENT_SECRET));
  }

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
  function current(req) {
    const entry = sessions.get(keyOf(req));
    return entry && entry.expires > Date.now() ? entry : null;
  }

  return {
    current,
    demo(req, res) {
      if (sandbox) throw new Error("Demo identity unavailable.");
      const existing = current(req);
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
      return oidc.buildAuthorizationUrl(provider, {
        redirect_uri: redirectUri, response_type: "code", scope: "openid email",
        code_challenge_method: "S256", code_challenge: challenge, state, nonce,
      });
    },
    async callback(req, res, url) {
      const flow = current(req);
      if (!flow?.verifier) throw new Error("Sign-in session expired.");
      sessions.delete(keyOf(req));
      const result = await oidc.authorizationCodeGrant(provider, url, {
        pkceCodeVerifier: flow.verifier, expectedState: flow.state,
        expectedNonce: flow.nonce, idTokenExpected: true,
      });
      const claims = result.claims();
      if (!claims?.sub || claims.email_verified !== true ||
          typeof claims.email !== "string" || !emailAddress.test(claims.email)) {
        throw new Error("A verified Google email is required.");
      }
      if (allowedEmails.size && !allowedEmails.has(claims.email.toLowerCase())) {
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
