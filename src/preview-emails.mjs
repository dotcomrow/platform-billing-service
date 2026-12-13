import { readFile } from "node:fs/promises";

export function parsePreviewEmails(value) {
  const emails = new Set(value.split(",").map(email => email.trim().toLowerCase()).filter(Boolean));
  if ([...emails].some(email => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error("Configure the allowed test email addresses for hosted sandbox sign-in.");
  }
  return emails;
}

export function previewEmailReader(settings) {
  return async () => parsePreviewEmails(settings.BILLING_PREVIEW_TEST_EMAILS_FILE
    ? await readFile(settings.BILLING_PREVIEW_TEST_EMAILS_FILE, "utf8")
    : settings.BILLING_PREVIEW_TEST_EMAILS ?? "");
}
