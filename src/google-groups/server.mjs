import { readFile } from "node:fs/promises";
import { googleDirectory, vaultGoogleAuth } from "./directory.mjs";
import { createMembershipService } from "./service.mjs";

const directory = googleDirectory(vaultGoogleAuth("/vault/secrets/google-groups.json"));
const server = createMembershipService({
  directory,
  readPreviewEmails: () => readFile("/vault/secrets/preview-emails", "utf8"),
});
server.listen(8080, "0.0.0.0");
const productionServer = createMembershipService({ directory, channel: "prod" });
productionServer.listen(8085, "0.0.0.0");
process.on("SIGTERM", () => {
  server.close();
  productionServer.close();
});
