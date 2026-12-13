import assert from "node:assert/strict";
import test from "node:test";
import { googleGroupClient, googleGroupGrantWorker, matchesSignalGroupRules, signalGroups } from "../src/google-group-grants.mjs";
import { previewWorkspaceHandlers, previewWorkspaceWorker } from "../src/preview-workspace-worker.mjs";
import { openStore } from "../src/store.mjs";

const email = "signal@example.test";
const identity = { account: "test-account", email, principal: "google:fixture" };
const app = { key: "research", name: "Signal", appUrl: "https://research-preview.suncoast.systems" };
const plan = {
  key: "storage-1gb",
  groups: signalGroups("preview"),
  googleGroups: "preview",
  fulfillmentRules: [
    { event: "access_started", action: "grant_plan_groups" },
    { event: "access_started", action: "run_app_handler", target: previewWorkspaceHandlers.provision },
  ],
};

test("the preview and production group mappings are distinct and exact", () => {
  assert.deepEqual(signalGroups("preview"), ["suncoast-research-storage-1gb", "suncoast-research-preview-testers"]);
  assert.deepEqual(signalGroups("prod"), ["suncoast-research-storage-1gb", "research_application_users"]);
  assert.equal(matchesSignalGroupRules(plan, "preview"), true);
  assert.equal(matchesSignalGroupRules(plan, "prod"), false);
  assert.equal(matchesSignalGroupRules({ ...plan, groups: signalGroups("prod") }, "preview"), false);
  assert.equal(matchesSignalGroupRules({ ...plan, fulfillmentRules: [plan.fulfillmentRules[0]] }, "preview"), false);
});

test("a verified preview trial provisions the workspace, then grants storage before site access", async () => {
  const store = openStore(":memory:", "sandbox");
  const order = store.reserve(identity, app, plan);
  const writes = [];
  let now = 0;
  const run = googleGroupGrantWorker({
    store, channel: "preview", allowedEmails: new Set([email]), now: () => now,
    async ensureMember(group, member) {
      assert.equal(member, email);
      writes.push(group);
      if (writes.length === 1) throw new Error("temporary directory failure");
    },
  });
  const provision = previewWorkspaceWorker({
    store, origin: "http://research-billing-preview.research.svc.cluster.local:8081",
    request: async () => Response.json({ result: "ready" }),
  });
  await run();
  store.applySubscription(order.id, "sub_preview", true, false, { trialVerified: true });
  await run();
  assert.deepEqual(writes, []);
  await provision();
  await run();
  await run();
  assert.deepEqual(writes, [plan.groups[0]]);
  now += 30_000;
  await run();
  await run();
  await run();
  assert.deepEqual(writes, [plan.groups[0], ...plan.groups]);
  assert.deepEqual(store.commands(order.id).filter(c => c.action === "grant_group").map(c => c.result),
    ["verified", "verified"]);
});

test("Cloud Identity adds a regular member and skips a membership that already exists", async () => {
  const requests = [];
  let member = false;
  const ensureMember = googleGroupClient({ getAccessToken: async () => ({ token: "fixture" }) },
    async (url, options) => {
      requests.push({ url, ...options });
      assert.equal(url.origin, "https://cloudidentity.googleapis.com");
      assert.equal(options.redirect, "error");
      switch (url.pathname) {
        case "/v1/groups:lookup":
          assert.equal(url.searchParams.get("groupKey.id"), "suncoast-research-preview-testers@suncoast.systems");
          return Response.json({ name: "groups/group_fixture" });
        case "/v1/groups/group_fixture/memberships:lookup":
          assert.equal(url.searchParams.get("memberKey.id"), email);
          return member ? Response.json({ name: "groups/group_fixture/memberships/member_fixture" })
            : new Response(null, { status: 404 });
        case "/v1/groups/group_fixture/memberships":
          assert.equal(options.method, "POST");
          assert.deepEqual(JSON.parse(options.body), { preferredMemberKey: { id: email }, roles: [{ name: "MEMBER" }] });
          member = true;
          return Response.json({ done: true });
        default:
          assert.fail("Unexpected Google API request");
      }
    });
  await ensureMember(plan.groups[1], email);
  await ensureMember(plan.groups[1], email);
  assert.equal(requests.filter(request => request.method === "POST").length, 1);
});
