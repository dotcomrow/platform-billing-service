import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewEmailReader } from "../src/preview-emails.mjs";

test("a running allowlist reader picks up an atomic file replacement", async context => {
  const directory = await mkdtemp(join(tmpdir(), "billing-preview-allowlist-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "test-emails");
  const incoming = join(directory, "updated");
  await writeFile(file, "first@example.test");
  const read = previewEmailReader({
    BILLING_PREVIEW_TEST_EMAILS_FILE: file,
    BILLING_PREVIEW_TEST_EMAILS: "obsolete@example.test",
  });
  assert.deepEqual(await read(), new Set(["first@example.test"]));

  await writeFile(incoming, " SECOND@example.test , second@example.test \n");
  await rename(incoming, file);
  assert.deepEqual(await read(), new Set(["second@example.test"]));

  await writeFile(file, "invalid");
  await assert.rejects(read, /allowed test email/);
  await rm(file);
  await assert.rejects(read, { code: "ENOENT" });
});

test("standalone sandbox deployments can still supply the allowlist in the environment", async () => {
  const read = previewEmailReader({ BILLING_PREVIEW_TEST_EMAILS: "fixture@example.test" });
  assert.deepEqual(await read(), new Set(["fixture@example.test"]));
});
