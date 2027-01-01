# Suncoast billing preview

Open `http://127.0.0.1:4311/` and choose the 1 GB Research plan. In demo mode, **Simulate successful payment** opens the subscriptions details with the plan, billing period, the two group memberships it would grant, and receipt and getting-started email previews. Use **Review cancellation** to review and schedule the cancellation. **Simulate end of billing period** demonstrates that access ends and subscription history remains.

Run with Node.js 24 or later:

```sh
npm ci
npm test
npm start
```

The app catalog configures each application's name, description, image, URL, base groups, and plans. The bundled catalog offers only the 1 GB Research tier at an illustrative USD monthly price. Initial billing is a fixed monthly or annual subscription. Metered consumption, tier switching, and taxes are outside this preview. The bundled Research image is read from the adjacent workspace.

## Stripe sandbox

The billing service separates sandbox mode from processor selection. Set `BILLING_MODE=sandbox` and `BILLING_CHECKOUT_PROVIDER=stripe` to use Stripe-hosted Checkout and the Stripe billing portal. Existing `BILLING_MODE=stripe-sandbox` configurations still work. Configure these values on the server from approved secret storage:

- `BILLING_DIRECTUS_URL` and `BILLING_DIRECTUS_TOKEN`: the trusted Directus origin and a service credential restricted to published billing pages, preview billing settings, and images referenced by published billing pages. On Kubernetes, `BILLING_DIRECTUS_TOKEN_FILE` points to the synced secret volume and takes precedence over the environment token. Billing reads that file on each Directus request to pick up rotation. Internal preview authors preview offers and its Stripe sandbox settings. Internal production authors separate production offers and live Stripe settings. The sandbox can only read published preview offers and images. The customer signup link is `/signup/<slug>`. Draft and archived pages are excluded server-side.
- `BILLING_CATALOG`: alternative standalone sandbox catalog file. Put each plan's sandbox offer ID in its `providerOffers` object, keyed by the processor ID. For Stripe that is a `price_…` ID under `stripe`. Existing Directus plans and file catalogs can keep using `stripePrice`. The server checks currency, amount and interval against Stripe before creating a checkout. If using a file catalog, configure the portal with `STRIPE_PORTAL_CONFIGURATION_ID`; Directus mode takes the ID from the Internal app instead.
- Kubernetes can use `http://directus-service.directus.svc.cluster.local:8055` for `BILLING_DIRECTUS_URL` when both pods are meshed with Linkerd. Verify mutual TLS before configuring the scoped token. This exception applies only to the sandbox and this exact service origin.
- `BILLING_PREVIEW_TEST_EMAILS`: comma-separated verified Google test addresses. Hosted sandbox startup requires an allowlist. On Kubernetes, use the sandbox runtime secret and mount it with `BILLING_PREVIEW_TEST_EMAILS_FILE`. Billing reads the mounted file for sign-in, existing sessions, and group jobs. Changes take effect after the updated file is projected. Vault Agent refreshes the shared Google Groups service’s test address file on a one-minute interval.
- `BILLING_DB`: a sandbox-only SQLite path. Run one process with a persistent volume for a hosted sandbox.
- `BILLING_ORIGIN`: the origin used for Checkout and auth callbacks. The server listens on loopback by default. Set `BILLING_BIND_HOST=0.0.0.0` for a container behind an HTTPS sandbox ingress that preserves the configured Host.
- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`: sandbox API and endpoint signing credentials.
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`: the trusted Suncoast external client configured for Google-only sign-in. Register `/auth/callback` on the configured origin with the identity provider.
- `BILLING_ACCOUNT_URL`: the Suncoast external Keycloak Account Console URL.
- `BILLING_SIGNAL_PRODUCT_URL`: enables the hosted Signal preview handoff from the product page. `/signup/research?start=1` and `/checkout/research/storage-1gb` start external-realm sign-in and continue to Checkout. Successful checkout and Stripe Customer Portal sessions return to Keycloak Transactions. Canceling out of Checkout returns to the Signal product page. Legacy profile URLs forward to Keycloak, and existing Stripe sessions with an old cancellation URL return to the product page.

Point a Stripe sandbox webhook at `POST /webhooks/stripe` with Checkout completed, asynchronous success/failure, expiration, and subscription updated/deleted/paused events. Set the sandbox Customer Portal to allow end-of-period cancellation, payment methods and invoice history. Keep plan switching disabled. Keycloak Transactions opens Stripe for subscription review, invoices, and cancellation confirmation. Billing records changes after verified Stripe webhooks. A redirect back from Checkout cannot activate the plan. Fulfillment requires a signed Stripe event, and the server re-reads the Checkout Session and checks the linked subscription, customer and price. Application access follows the verified sign-in email stored at checkout.

Keycloak Transactions uses `/transactions/manage` and `/transactions/cancel` on
the existing hosted Preview Billing origin. Billing matches `app_origin` to a
published Preview offer's managed app URL in Directus. The Account Console can
probe the navigation with a credential-free `HEAD` from the configured
`BILLING_ACCOUNT_URL` origin. Navigating to it requires a fresh sign-in and
resolves orders for that account and the matched app key.

Plans can set `trialDays` to the duration of a free trial. Stripe Checkout collects a card at signup. A verified zero-charge Checkout Session for a subscription in `trialing` state starts app access without recording a paid receipt. The Profile page shows when the first scheduled charge is due. The portal uses the end-of-period setting for subscriptions. If a customer confirms cancellation while Stripe still reports a free trial, Billing ends the trial when it processes the signed cancellation request. Paid access continues through the paid period. Effective trial cancellation uses the same cleanup and confirmation email as other effective cancellations.

Demo uses a local membership ledger and a simulated email outbox. The hosted Signal sandbox verifies its configured Google Group grants and can send a Directus-backed onboarding email. Stripe owns payment receipts and invoice history. Before enabling customer access, verify external test-user group membership and access after sign-in, cancellation without removing pre-existing or separately granted memberships, and receipt and onboarding delivery in a controlled test. This preview rejects live Stripe keys.

### Sandbox container

Build with `docker build -t suncoast-billing-preview .`. Use the HTTPS sandbox origin and Directus catalog settings above. The image runs as the unprivileged `node` user on port `4311`. Mount a persistent volume writable by UID and GID `1000` at `/var/lib/billing`. Use one replica and stop the old instance before starting a replacement, since the database and OIDC flow state are managed by a single process.

For HTTP probes, use `/healthz` with the configured hostname in the `Host` header. A successful probe confirms the process started with its configured database and OIDC discovery. Verify Stripe webhook delivery and Directus page loading separately before exposing signup.

## Changing the checkout provider

Stripe is the first implemented adapter. To add a provider, register its adapter with its own checkout, cancellation, and verified webhook methods, along with any hosted billing page it offers. Give it a dedicated webhook endpoint at `/webhooks/<provider>` and add its offer IDs to the plans. Keep the plan's app URL and access groups in the existing catalog.

After verifying the new adapter in its sandbox, change `BILLING_CHECKOUT_PROVIDER` and restart the billing service. That setting applies to new orders. Existing orders and subscriptions keep their original processor and offer, including if you switch back. Retain the original credentials and webhook registrations while that provider has pending or active orders. Startup rejects a configuration that would leave those orders without a processor. Older preview databases preserve their original references when opened by the updated service.

### Kubernetes rollout

Argo CD registers the Kustomize base at `manifests/preview`. The billing sandbox pulls `latest` each time its container starts. Publish from the reviewed `prod` revision. The publish job also records the immutable `preview-sha-*` tag for traceability.

Create each entry in the platform's Google Secret Manager project with the exact ID below. Set its payload to the raw value. The existing sync copies it to Vault at `secret/data/<ID>` and stores the payload under `value`. External Secrets reads those Vault entries through `vault-store`.

| Google Secret Manager ID | Payload |
| --- | --- |
| `platform-billing-preview-stripe-secret-key` | Signal Sandbox API secret key |
| `platform-billing-preview-stripe-webhook-secret` | Signing secret for the sandbox billing webhook endpoint |
| `keycloak-client-secret-platform-billing-preview` | External Keycloak client secret |
| `platform-billing-preview-test-emails` | Comma-separated Google test addresses |
| `platform-billing-preview-ghcr-username` | Approved GitHub image-pull identity |
| `platform-billing-preview-ghcr-token` | Token with pull access to the private billing image |

Directus generates its billing reader token and writes it directly to the Vault entry `platform-billing-preview-directus-token` under `value`.

The external Keycloak client is `platform-billing-preview` and its exact redirect is `https://billing-preview.suncoast.systems/auth/callback`. Seed `keycloak-client-secret-platform-billing-preview` in Google Secret Manager before syncing Keycloak. The install configurator and billing workload both consume its synced Vault value. Verify the injected Linkerd proxy and its Directus connection before testing managed plan reads.

The sandbox currently records app grants and onboarding email locally. Keeping the Directus offer in draft leaves signup unavailable while the webhook endpoint and health probe are verified. Wire and test actual access provisioning and email delivery before exposing the offer.

### Configure plan fulfillment

In Internal, open **Billing pages**, select an offer, and edit the plan’s
**Fulfillment rules**. Preview the resolved results before saving. Multiple rules can run for each event. Notification and application handler rules
accept an optional JSON input object. The rules and inputs are stored with the
plan in Directus and snapshotted on each new checkout. Older
orders and plans that use default fulfillment keep their existing behavior.

- **Access starts** runs after checkout confirms a paid subscription or a
  verified trial. It can grant the combined group bindings from the plan and
  application, queue a notification by template key, or record an application
  handler request.
- **Cancellation takes effect** runs after the payment adapter confirms
  cancellation for a previously confirmed subscription. Scheduling a
  cancellation or pausing a subscription does not trigger this event. The
  billing service releases its simulated group grants as access ends.

Preview stores each configured command with the subscription transition in
SQLite. Retries deduplicate by order, event, action and target. The billing
profile shows simulated notification and application handler requests.
The hosted Signal sandbox runs the workspace and Google Group fulfillment
described below. Notification requests are simulated.

An application handler key identifies reviewed code in an eventual consumer.
Consumers should resolve keys against an app-scoped registry, validate the
configured inputs against the handler schema, and use the billing account and
environment from the order. The command composite key is the idempotency key. A data cleanup handler also needs to verify
current entitlement and record ownership before acting. Configuration does
not provide executable code, a destination URL, or database credentials.

### Execute Signal preview workspace actions

Set the plan's **Access starts** application handler to
`signal.provision-workspace`, and **Cancellation takes effect** to
`signal.cleanup-workspace`. These two handlers accept no optional inputs, since
the verified account and sandbox order determine the workspace. The worker
uses the private mesh endpoint and retries temporary failures. The subscription
screen identifies the disposable workspace and reports when database cleanup
completes.

Deploy the Research handler and its Linkerd policy before enabling the billing
worker. The billing deployment must use the dedicated preview service account
and the private Research service origin specified in its preview manifests.
Verify the authorized billing workload can reach the route and that unrelated
workloads are denied before publishing the Signal signup offer.

### Signal Google Group enrollment

In the preview Directus offer, set the base group to
`suncoast-research-preview-testers` and the 1 GB plan group to
`suncoast-research-storage-1gb`. Enable **Grant plan groups** and
`signal.provision-workspace` when access starts. The production mapping uses
`research_application_users` and `suncoast-research-storage-1gb`. Only hosted
sandbox billing runs this enrollment worker today.

The `platform-google-groups` service runs separately in its own namespace.
Vault Agent supplies the platform Groups credential and the approved preview
tester list to that service. Billing authenticates through Linkerd and calls
the private preview API. The service permits only the two Signal preview
groups and recipients on the approved tester list. Additional callers and
group mappings need their own reviewed workload policy.

The hosted preview offer checks both groups through the membership service
before opening Stripe Checkout. On a verified trial, billing provisions the
workspace, confirms the 1 GB membership, then confirms the preview access group.
Use **Subscriptions → Refresh status**, then sign in to Research preview again
once both grants are confirmed.

For real onboarding delivery, add an **Access started → Queue notification**
rule with the target `signal.preview.onboarding` and empty inputs to the preview
1 GB offer in Directus. Publish the matching transactional email template in
Communications Studio. The hosted worker waits for the workspace and both
verified memberships before sending the order ID and approved sign-in address
to the existing notification service. An accepted request can be traced by
order ID in the notification delivery history. The rule is saved at checkout,
so use a new checkout when testing a rule change.

Add a **Subscription canceled → Queue notification** rule with the target
`signal.preview.cancellation` and empty inputs to send a completion email.
The worker waits for effective cancellation, confirmed workspace cleanup, and
resolution of both group revocations. Independently held memberships can be
preserved. A cancellation scheduled for the end of a billing period still
has active access until that date.

Deploy the dedicated Vault role first. Publish the reviewed billing image from
`prod`, then reconcile the shared service's Argo application. If billing already
started with the previous image, roll it forward using the newly published
image. Verify that the billing workload can reach the membership check and
that an unrelated workload is denied before a live checkout test.

This worker adds memberships. Effective cancellation still cleans up the
sandbox workspace. The shared 1 GB group requires cross-environment grant
ownership before billing can remove a membership safely.

## License

Original work in this repository is licensed under the
[GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`).
Third-party materials and files with separate license notices retain their own terms.

## Production webhook verification

Publish the `production` workflow target from the reviewed `prod` revision and
reconcile `manifests/production` through Argo CD. It uses its own namespace,
persistent order database, and image tags. The two Production Stripe entries in
Vault are mounted under the existing runtime environment keys. This deployment
serves health and verified live Stripe webhooks. Production enrollment uses
Transactions and is controlled by the signup configuration below.

Production Transactions can be enabled with `BILLING_ACCOUNT_URL`, the existing
production `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`, and the
verified live `STRIPE_PORTAL_CONFIGURATION_ID` from production billing settings.
The production restricted Stripe key needs Customer Portal Write. The Account
Console links to `/transactions`, where Billing verifies the Keycloak sign-in and
reads only confirmed orders for that issuer and subject. The customer's
subscription and invoices open through Stripe's hosted portal.

Check `GET /healthz` and confirm unsigned webhook requests are rejected. At the
existing Stripe Workbench destination for `https://billing.suncoast.systems/webhooks/stripe`,
verify successful delivery of a signed event before inviting the first tester.
The live destination uses the Checkout and subscription events listed above,
plus `invoice.paid` and `invoice.payment_failed` to reconcile existing orders.
### Production enrollment

Set `BILLING_PRODUCTION_PUBLIC_SIGNUP=true` in the production manifest to allow
verified Google accounts to start the published offer from `/transactions?enroll=1`.
Use that URL for the public product CTA. Checkout still uses the same-origin POST
in Transactions. The production catalog reader loads the configured app, plan,
and current app URL from Directus. With the public flag disabled, verified Google
accounts listed in the `platform-billing-production-test-emails` secret can still
start a private checkout. Existing orders continue through fulfillment.

Deploy the production workspace and notification listeners and the scoped
Vault policy first. After merging this repository, publish both Billing
workflow targets from `prod`: `preview` updates the shared Google Groups
image and `production` updates the live Billing image. Verify all four services
and the two projected secrets before publishing the production offer in Directus.
Enable the public product CTA after verifying the production enrollment page.
The offer must request workspace creation, the exact Signal plan groups, and the
production welcome email on access start.

A verified Stripe event starts fulfillment. The order first gets a workspace
and its storage and app access grants, then uses the shared notification
scheduler to send `signal.production.onboarding` once. Inspect the specific
test order, both Google memberships, Signal's workspace list, and the email
delivery record after the tester completes Checkout. Cancellation preserves
production workspace data and only removes memberships Billing can prove it
owns and that another environment does not need.
