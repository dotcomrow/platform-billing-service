# Configurable billing with Kafka and Drools

Status: proposed for review.

Billing owns subscriptions, checkout, payment-provider reconciliation, and the history of decisions and side effects. Use Kafka for service-to-service billing workflows. Use the existing GraphQL async contract as the reference for durable acceptance, routed requests, correlated results, and status subscriptions. Keep the browser and payment-provider protocols at their respective boundaries.

An application should be able to publish an offer, select a policy, and map billing events to registered operations through Internal without a Billing release. Signal is the first migration and exercises entitlements, workspace lifecycle, and communications.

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

1. Billing verifies a provider event or explicit user action, then commits the transition and evaluation request in one transaction. The outbox relay publishes the request to Kafka. A browser can use the existing GraphQL async lifecycle to observe progress without holding a connection to Billing.
2. A Rules service consumer receives an evaluation request. Use a registered policy key and permitted version to evaluate facts against the selected Drools container. The current KIE deployment exposes REST, so put the Kafka adapter inside the Rules service boundary and keep that runtime protocol internal to the service.
3. Drools returns a versioned decision with an outcome, reason codes, and a proposed set of registered commands. Billing checks that the reply matches the pending request and configuration version. It records the decision and commits the next eligible commands to the outbox.
4. Owning services consume commands through Kafka and publish correlated results. Billing records completion, schedules retries, or creates a manual-review item. Commands that depend on earlier work become eligible only when their declared conditions hold.
5. A catalog and policy configuration adapter can read Directus and publish versioned changes for Billing's local projection. This keeps Directus as the authoring source and gives Billing a durable copy of the exact configuration it used.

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

1. Add the Billing outbox, result intake, and Rules Kafka adapter with contract tests and a sandbox policy. The first review should show a single decision reaching Drools and returning to Billing through Kafka, including duplicate delivery and retry recovery.
2. Register the existing Signal provisioning, membership, cleanup, and email actions as worker operations. Compare resulting commands with the existing preview behavior before enabling Kafka side effects. Cut over a workflow with one execution owner at a time so the old and new paths cannot both grant access, remove data, or send email.
3. Add policy and workflow authoring in Internal. Verify that a second example app can select different rules and actions through configuration. Add trial eligibility as a policy example with repeat-account, reused-payment-method, concurrent signup, shared-card review, and paid-consent cases.
4. Verify signup, renewal, cancellation, queue backlog recovery, and inbox delivery in preview before considering production. Advance configuration and consumers through the established independent GitHub reviews.

The initial runtime changes will span Billing, the Rules deployment and dedicated Billing rules app, and the participating service owners. The design review establishes their contract and ownership before adding topics, persistent state, or production behavior.
