# Configurable billing with Kafka and Drools

Status: proposed for review.

Billing owns subscriptions, checkout, payment-provider reconciliation, and the history of decisions and side effects. Kafka is the required transport for every application-level exchange across an internal service boundary in a billing workflow. This includes requests, reads, progress, results, callbacks, and events, in both directions. The requirement applies even when no rule is evaluated. Use the existing GraphQL async contract as the reference for durable acceptance, routed requests, correlated results, and status subscriptions.

An application should be able to publish an offer, select a policy, and map billing events to registered operations through Internal without a Billing release. Signal is the first migration and exercises entitlements, workspace lifecycle, and communications.

## Internal service boundaries

| Boundary | Kafka exchange |
| --- | --- |
| GraphQL, Internal, and other Suncoast backend callers | Publish billing requests through the existing async ingress. Return acceptance and persist progress and results through the correlated response path for delivery on the shared platform GraphQL WebSocket. |
| Catalog, settings, and assets | The Directus adapter publishes versioned offer, portal-setting, policy, and asset metadata updates. Billing reads its local projection and links browsers to authorized asset URLs. Asset bytes are served at the browser-facing boundary. |
| Identity | A Keycloak-side adapter handles OIDC discovery and the authorization-code exchange within the identity boundary. It publishes a short-lived, checkout-scoped identity result so Billing can issue its session. Keep OAuth codes and tokens at the identity boundary. |
| Payment-provider adapter | Route checkout creation, portal creation, reconciliation, and verified webhook events through Kafka across separately deployed components. Expose provider-hosted URLs to the browser after the corresponding result is recorded. |
| Drools | Publish an evaluation request and consume its correlated decision with the applied policy version. |
| Entitlements | Publish availability checks, grants, and revocations. The entitlement worker returns results and ownership evidence for cancellation and retries. |
| App fulfillment | Publish workspace or other app commands and consume results. Any delegated provisioning or cleanup step across services also uses Kafka. |
| Notifications | Publish notification requests through Kafka. Use Kafka for delivery execution and status callbacks across the notification service, orchestration, and executor boundaries in the billing path. |

HTTP remains at browser-facing ingress and external provider boundaries such as Stripe, Google, and the mail provider. Each adapter owns its provider credentials and translates to Kafka at its internal boundary. Place catalog, identity, and rules adapters inside their owning service boundaries so they can use their local runtime interfaces. Platform primitives such as database persistence, secret mounts, probes, and broker connectivity use their respective infrastructure interfaces.

## Events on open pages

Use the shared platform GraphQL WebSocket for every Billing event delivered to an open page after its initial load. This includes checkout progress, eligibility decisions, portal readiness, entitlement changes, cancellation progress, and completion or failure. The async response writer persists authorized results so the page can subscribe using its existing request ID or authorized subscription scope.

Use the initial render for the starting state. After load, send Billing data requests and user commands through the shared GraphQL WebSocket and its existing action contract. Deliver command results and unsolicited changes through shared subscriptions. Shell-hosted views use the shell GraphQL and durable-operation APIs. Standalone Billing views integrate with the same shared platform transport for their origin and authorization scope. On reconnect, recover authoritative status and deduplicate events via the shared transport and persisted operation state.

## Configuration and authoring

| Owner | Responsibility |
| --- | --- |
| Internal Billing and Directus | Edit and publish channel-specific offers, policy inputs, event mappings, dependencies, retry limits, and notification template references. |
| Drools rule app in Git | Define the executable decisions in versioned KJARs. Register reviewed versions through the existing rules-app discovery and deployment process. |
| Billing | Validate active configuration, preserve the selected version and scope for each workflow, write subscription and command state together, and apply correlated outcomes. |
| Worker owners | Register stable operation keys and input/result schemas. Execute commands using scoped identities and report the outcome. |

Support multiple workflows per offer. Each rule binding selects the app, offer, release channel, lifecycle event, rules container and version, and registered operation keys it may emit. Authors can edit parameters and mappings in Internal or publish a new executable rule version in Git. A new action can be added by registering a worker operation without a change to Billing.

Offer draft validation should resolve operation keys and template references, validate inputs against published schemas, and reject circular dependencies or environment mismatches. Provide a decision preview with fixture facts, the applied rule version, the planned actions, and the resulting dependency order. Use preview and evaluation-only runs to test new bindings before making them active.

## Message flow

1. Billing verifies a provider event or explicit user action, then commits the transition and evaluation request in one transaction. The outbox relay publishes the request to Kafka. An open page receives progress and results through the existing shared GraphQL WebSocket.
2. A Rules service consumer receives an evaluation request. Use a registered policy key and permitted version to evaluate facts against the selected Drools container. The current KIE deployment exposes REST, so put the Kafka adapter inside the Rules service boundary and keep that runtime protocol internal to the service.
3. Drools returns a versioned decision with an outcome, reason codes, and a proposed set of registered commands. Billing checks that the reply matches the pending request and configuration version. It records the decision and commits the next eligible commands to the outbox.
4. Owning services consume commands through Kafka and publish correlated results. Billing records completion, schedules retries, or creates a manual-review item. Commands that depend on earlier work become eligible only when their declared conditions hold.
5. The catalog and policy configuration adapter reads Directus and publishes versioned changes for Billing's local projection. This keeps Directus as the authoring source and gives Billing a durable copy of the exact configuration it used. On missing or stale required configuration, keep the operation pending or surface an unavailable state while the projection catches up.

Reuse the existing async envelope conventions for schema version, request ID, route, expiry, and correlated result. Include environment, app, subscription or checkout ID, policy version, and a deterministic command ID. Derive the partition key from the workflow or subscription so related events retain their order. Give each handler its own consumer group with bounded concurrency. Keep retryable failures visible, send exhausted or invalid messages to a dead-letter topic, and preserve original request and command IDs on replay.

Kafka can redeliver a message. Workers must deduplicate by command ID, use payment-provider idempotency keys where supported, and persist an outcome before acknowledging completion. Billing must verify the event version and reject stale results that would undo a newer subscription state.

## Scope and authority

Policies may decide eligibility, choose an allowed fulfillment operation, or propose a transition subject to Billing's state rules. Worker identities and approved operation schemas control side effects. Rules receive facts and return decisions without direct access to payment credentials, app databases, or network endpoints. Route authorization is explicit and stays scoped to the app, release channel, and operation. Preview and production use independent configuration, permissions, and event handling.

Persist the decision and its reason codes against the original event. Record the selected configuration version and the ownership of any resources created by a subscription so future cancellation uses the correct cleanup scope. Define a reviewed migration for active subscriptions when an existing policy or ownership model changes.

## Example policies

| Event | Example decision or workflow |
| --- | --- |
| Checkout requested | Evaluate app-specific sales eligibility or coupon rules. |
| Trial requested | Allow, decline the free trial, or send it for review using configured eligibility facts. |
| Access started | Provision the app workspace, apply entitlements, then queue the configured onboarding email after required confirmations. |
| Subscription changed | Update storage caps or other app entitlements according to the published offer. |
| Payment failed or recovered | Apply the configured grace period, notification plan, and restoration conditions. |
| Scheduled cancellation | Preserve active entitlements through the effective date and optionally send an acknowledgement. |
| Effective cancellation | Run the configured, ownership-scoped cleanup. Queue confirmation after the required results arrive. |

### Trial eligibility example

The first example can use prior redemption for the verified sign-in account and a payment-provider fingerprint when available. Make the redemption scope configurable by trial program, so two offers can intentionally share or separate their history. A provider fingerprint can help link reuse across different sign-in accounts. Shared cards and tokenized wallets warrant a configurable review path. Stripe notes that wallet payment methods can return a tokenized number as the fingerprint input. [Stripe card fingerprint reference](https://docs.stripe.com/api/cards/object#card_object-fingerprint)

Evaluate the rule before creating a trial subscription. Stripe Checkout setup mode is one way to collect a card first. Return a clear free-trial decision and require explicit consent for any paid alternative. [Stripe Checkout setup mode](https://docs.stripe.com/payments/checkout/save-and-reuse?payment-ui=stripe-hosted)

Billing keeps a minimal, retention-controlled redemption ledger separate from app workspace data. Store protected lookup keys and redemption timestamps, and send derived facts to the Rules service. Reserve redemption atomically for both the trial program and relevant identifiers so simultaneous signups cannot both claim the same trial. A retry uses the original reservation, and a confirmed abandoned checkout can release a pending reservation.

## Migration and review

1. Add the Billing outbox and result intake with contract tests. Prove a non-rule exchange, such as a catalog update or entitlement check, and a Drools round trip over the same transport conventions. Exercise duplicate delivery, consumer restarts, and retry recovery.
2. Migrate ingress, catalog, identity, provider adapters, and the Signal provisioning, membership, cleanup, and email paths. Compare the Kafka commands with existing preview behavior before enabling effects. Cut over one workflow at a time with exactly one active execution owner.
3. Add policy and workflow authoring in Internal. Verify that a second example app can select different rules and actions through configuration. Add trial eligibility as a policy example with repeat-account, reused-payment-method, concurrent signup, shared-card review, and paid-consent cases.
4. Retire each replaced internal HTTP route, client, callback, and credential used by the Billing workflows. In preview, restrict Billing and its workers to their Kafka, owned infrastructure, browser ingress, and approved provider boundaries. Run signup, renewal, cancellation, queue backlog recovery, and inbox delivery with those restrictions in place. Inspect traces and broker records for both directions of every exchange in the boundary table. Verify that an already-open page receives authorized progress and results on the shared socket and recovers current status after reconnect. Advance configuration and consumers through the established independent GitHub reviews.

The initial runtime changes will span Billing, the Rules deployment and dedicated Billing rules app, and the participating service owners. The design review establishes their contract and ownership before adding topics, persistent state, or production behavior.
