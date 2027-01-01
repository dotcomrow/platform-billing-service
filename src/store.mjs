import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { resolveFulfillmentCommands, validateFulfillmentRules } from "./fulfillment.mjs";

export function openStore(file, mode = "demo") {
  const db = new DatabaseSync(file);
  const environment = mode === "stripe-sandbox" ? "sandbox" : mode;
  const defaultProvider = environment === "demo" ? "demo" : "stripe";
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS environment (id INTEGER PRIMARY KEY CHECK(id = 1), mode TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, email TEXT NOT NULL, app TEXT NOT NULL,
      plan TEXT NOT NULL, snapshot TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      customer TEXT, checkout TEXT UNIQUE, subscription TEXT UNIQUE, confirmed INTEGER NOT NULL DEFAULT 0, principal TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_order ON orders(account, app)
      WHERE state IN ('pending', 'active');
    CREATE TABLE IF NOT EXISTS memberships (
      order_id TEXT NOT NULL REFERENCES orders(id), group_key TEXT NOT NULL,
      PRIMARY KEY (order_id, group_key)
    );
    CREATE TABLE IF NOT EXISTS messages (
      order_id TEXT NOT NULL REFERENCES orders(id), kind TEXT NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY (order_id, kind)
    );
    CREATE TABLE IF NOT EXISTS fulfillment_commands (
      order_id TEXT NOT NULL REFERENCES orders(id), event TEXT NOT NULL,
      action TEXT NOT NULL, target TEXT NOT NULL, inputs TEXT,
      result TEXT, retry_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (order_id, event, action, target)
    );
    CREATE TABLE IF NOT EXISTS subscription_terms (
      order_id TEXT PRIMARY KEY REFERENCES orders(id), period_end INTEGER, cancel_at INTEGER, trial_end INTEGER
    );
  `);
  const sql = (statement, mode, ...parameters) => db.prepare(statement)[mode](...parameters);
  db.exec("BEGIN IMMEDIATE");
  try {
    sql("INSERT OR IGNORE INTO environment VALUES (1, ?)", "run", environment);
    const existing = sql("SELECT mode FROM environment WHERE id = 1", "get").mode;
    if (existing !== environment && !(existing === "stripe-sandbox" && environment === "sandbox")) {
      throw new Error("The database belongs to a different billing mode.");
    }
    // Older databases contain only demo or Stripe orders, as recorded in environment.
    if (!sql("PRAGMA table_info(orders)", "all").some(column => column.name === "provider")) {
      db.exec(`ALTER TABLE orders ADD COLUMN provider TEXT NOT NULL DEFAULT '${defaultProvider}';
        ALTER TABLE orders ADD COLUMN provider_checkout TEXT;
        ALTER TABLE orders ADD COLUMN provider_subscription TEXT;
        UPDATE orders SET provider_checkout = checkout, provider_subscription = subscription;`);
    }
    if (!sql("PRAGMA table_info(subscription_terms)", "all").some(column => column.name === "trial_end")) {
      db.exec("ALTER TABLE subscription_terms ADD COLUMN trial_end INTEGER");
    }
    if (!sql("PRAGMA table_info(orders)", "all").some(column => column.name === "principal")) {
      db.exec("ALTER TABLE orders ADD COLUMN principal TEXT");
    }
    const commandColumns = new Set(sql("PRAGMA table_info(fulfillment_commands)", "all").map(column => column.name));
    if (!commandColumns.has("inputs")) db.exec("ALTER TABLE fulfillment_commands ADD COLUMN inputs TEXT");
    if (!commandColumns.has("result")) db.exec("ALTER TABLE fulfillment_commands ADD COLUMN result TEXT");
    if (!commandColumns.has("retry_at")) db.exec("ALTER TABLE fulfillment_commands ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0");
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS provider_checkout_id ON orders(provider, provider_checkout);
      CREATE UNIQUE INDEX IF NOT EXISTS provider_subscription_id ON orders(provider, provider_subscription);
      COMMIT;
    `);
  } catch (error) {
    db.exec("ROLLBACK");
    db.close();
    throw error;
  }
  if (environment === "production") {
    db.exec(`CREATE TABLE IF NOT EXISTS stripe_webhook_receipts (
      event_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stripe_webhook_receipts_received_at ON stripe_webhook_receipts(received_at);`);
  }
  const orders = `SELECT id, account, email, app, plan, snapshot, state, provider, customer,
    provider_checkout AS checkout, provider_subscription AS subscription, confirmed FROM orders`;
  const get = id => sql(`${orders} WHERE id = ?`, "get", id);
  const confirmedTransactions = `${orders} WHERE account = ? AND confirmed = 1
    AND state IN ('active', 'ended') AND customer IS NOT NULL AND provider_subscription IS NOT NULL`;
  const open = (account, app) => sql(
    `${orders} WHERE account = ? AND app = ? AND state IN ('pending', 'active')`,
    "get", account, app,
  );
  function recordCommands(order, snapshot, event) {
    for (const { action, target, inputs } of resolveFulfillmentCommands(snapshot, event)) {
      sql("INSERT OR IGNORE INTO fulfillment_commands (order_id, event, action, target, inputs) VALUES (?, ?, ?, ?, ?)",
        "run", order.id, event, action, target, inputs === undefined ? null : JSON.stringify(inputs));
      if (action === "grant_group") {
        sql("INSERT OR IGNORE INTO memberships VALUES (?, ?)", "run", order.id, target);
      }
    }
  }

  return {
    get, open,
    transactions: account => sql(`${confirmedTransactions} ORDER BY rowid DESC`, "all", account),
    transaction: (account, id) => sql(`${confirmedTransactions} AND id = ?`, "get", account, id),
    hasStripeWebhookReceipt: id => Boolean(sql(
      "SELECT 1 FROM stripe_webhook_receipts WHERE event_id = ?", "get", id,
    )),
    recordStripeWebhookReceipt(id, now = Date.now()) {
      // Stripe allows manual delivery retries for up to 30 days.
      const cutoff = now - 35 * 24 * 60 * 60 * 1000;
      sql("INSERT OR IGNORE INTO stripe_webhook_receipts VALUES (?, ?)", "run", id, now);
      sql("DELETE FROM stripe_webhook_receipts WHERE received_at < ?", "run", cutoff);
    },
    latestEndedOrder: (account, app) => sql(
      `${orders} WHERE account = ? AND app = ? AND state = 'ended' AND customer IS NOT NULL ORDER BY rowid DESC LIMIT 1`,
      "get", account, app,
    ),
    pendingGoogleGroupGrant: (now, channel, storage, access, previewWorkspaceHandler) => sql(
      `SELECT c.order_id, c.event, c.action, c.target, o.email, o.principal, c.inputs IS NOT NULL AS attempted
       FROM fulfillment_commands c JOIN orders o ON o.id = c.order_id
       WHERE o.app = 'research' AND o.plan = 'storage-1gb' AND o.confirmed = 1 AND o.state = 'active'
         AND json_extract(o.snapshot, '$.googleGroups') = ?
         AND (? <> 'preview' OR EXISTS (
           SELECT 1 FROM fulfillment_commands workspace
           WHERE workspace.order_id = c.order_id AND workspace.event = c.event
             AND workspace.action = 'run_app_handler' AND workspace.target = ? AND workspace.result = 'ready'
         ))
         AND c.event = 'access_started' AND c.action = 'grant_group'
         AND c.result IS NULL AND c.retry_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM fulfillment_commands prior JOIN orders ended ON ended.id = prior.order_id
           WHERE ended.principal = o.principal AND prior.action = 'revoke_group'
             AND prior.target = c.target AND prior.result IS NULL
         )
         AND (c.target = ? OR (c.target = ? AND EXISTS (
           SELECT 1 FROM fulfillment_commands prerequisite
           WHERE prerequisite.order_id = c.order_id AND prerequisite.event = c.event
             AND prerequisite.action = c.action AND prerequisite.target = ? AND prerequisite.result = 'verified'
         )))
       ORDER BY c.rowid LIMIT 1`, "get", channel, channel, previewWorkspaceHandler, now, storage, access, storage,
    ),
    pendingGoogleGroupRevocation: (now, channel, storage, access) => sql(
      `SELECT c.order_id, c.event, c.action, c.target, o.email, o.principal,
              grant_command.inputs AS grant_inputs, grant_command.result AS grant_result
       FROM fulfillment_commands c
       JOIN orders o ON o.id = c.order_id
       LEFT JOIN fulfillment_commands grant_command ON grant_command.order_id = o.id
         AND grant_command.event = 'access_started' AND grant_command.action = 'grant_group'
         AND grant_command.target = c.target
       WHERE o.app = 'research' AND o.plan = 'storage-1gb' AND o.confirmed = 1 AND o.state = 'ended'
         AND json_extract(o.snapshot, '$.googleGroups') = ?
         AND c.event = 'subscription_canceled' AND c.action = 'revoke_group'
         AND c.result IS NULL AND c.retry_at <= ? AND c.target IN (?, ?)
       ORDER BY CASE WHEN c.target = ? THEN 0 ELSE 1 END, c.rowid LIMIT 1`,
      "get", channel, now, storage, access, access,
    ),
    markGoogleGroupGrantStarted: command => sql(
      `UPDATE fulfillment_commands SET inputs = '{}' WHERE order_id = ? AND event = 'access_started'
         AND action = 'grant_group' AND target = ? AND result IS NULL AND inputs IS NULL`,
      "run", command.order_id, command.target,
    ),
    completeGoogleGroupGrant: (command, receipt) => sql(
      `UPDATE fulfillment_commands SET result = 'verified', inputs = ?
       WHERE order_id = ? AND event = 'access_started' AND action = 'grant_group'
         AND target = ? AND result IS NULL`,
      "run", receipt === undefined ? null : JSON.stringify({ receipt }), command.order_id, command.target,
    ),
    inUseProviders: () => sql(
      "SELECT DISTINCT provider FROM orders WHERE state IN ('pending', 'active')", "all",
    ).map(row => row.provider),
    subscription: (provider, id) => sql(`${orders} WHERE provider = ? AND provider_subscription = ?`, "get", provider, id),
    list: account => sql(`${orders} WHERE account = ? ORDER BY rowid DESC`, "all", account),
    groups: id => sql("SELECT group_key FROM memberships WHERE order_id = ? ORDER BY group_key", "all", id),
    messages: id => sql("SELECT kind, content FROM messages WHERE order_id = ? ORDER BY kind", "all", id),
    commands: id => sql(
      "SELECT event, action, target, inputs, result FROM fulfillment_commands WHERE order_id = ? ORDER BY rowid",
      "all", id,
    ).map(({ inputs, result, ...command }) => ({
      ...command, ...(inputs === null ? {} : { inputs: JSON.parse(inputs) }), ...(result ? { result } : {}),
    })),
    pendingPreviewOnboarding: (now, notificationKey, provisionHandler, storageGroup, accessGroup) => sql(
      `SELECT c.order_id, c.event, c.action, c.target, c.inputs, o.email, o.principal
       FROM fulfillment_commands c JOIN orders o ON o.id = c.order_id
       WHERE o.app = 'research' AND o.plan = 'storage-1gb' AND o.provider = 'stripe'
         AND o.confirmed = 1 AND o.state = 'active' AND json_extract(o.snapshot, '$.googleGroups') = 'preview'
         AND c.event = 'access_started' AND c.action = 'queue_notification' AND c.target = ?
         AND c.result IS NULL AND c.retry_at <= ?
         AND EXISTS (
           SELECT 1 FROM fulfillment_commands workspace
           WHERE workspace.order_id = c.order_id AND workspace.event = c.event
             AND workspace.action = 'run_app_handler' AND workspace.target = ? AND workspace.result = 'ready'
         )
         AND 2 = (
           SELECT count(*) FROM fulfillment_commands grants
           WHERE grants.order_id = c.order_id AND grants.event = c.event AND grants.action = 'grant_group'
             AND grants.target IN (?, ?) AND grants.result = 'verified'
         )
       ORDER BY c.rowid LIMIT 1`, "get", notificationKey, now, provisionHandler, storageGroup, accessGroup,
    ),
    pendingPreviewCancellationEmail: (now, notificationKey, cleanupHandler, storageGroup, accessGroup) => sql(
      `SELECT c.order_id, c.event, c.action, c.target, c.inputs, o.email, o.principal
       FROM fulfillment_commands c JOIN orders o ON o.id = c.order_id
       WHERE o.app = 'research' AND o.plan = 'storage-1gb' AND o.provider = 'stripe'
         AND o.confirmed = 1 AND o.state = 'ended' AND json_extract(o.snapshot, '$.googleGroups') = 'preview'
         AND c.event = 'subscription_canceled' AND c.action = 'queue_notification' AND c.target = ?
         AND c.result IS NULL AND c.retry_at <= ?
         AND EXISTS (
           SELECT 1 FROM fulfillment_commands workspace
           WHERE workspace.order_id = c.order_id AND workspace.event = c.event
             AND workspace.action = 'run_app_handler' AND workspace.target = ? AND workspace.result = 'cleaned'
         )
         AND 2 = (
           SELECT count(*) FROM fulfillment_commands revocations
           WHERE revocations.order_id = c.order_id AND revocations.event = c.event AND revocations.action = 'revoke_group'
             AND revocations.target IN (?, ?) AND revocations.result IN ('revoked', 'preserved')
         )
       ORDER BY c.rowid LIMIT 1`, "get", notificationKey, now, cleanupHandler, storageGroup, accessGroup,
    ),
    pendingWorkspaceCommand: (now, provisionHandler, cleanupHandler) => sql(
      `SELECT c.order_id, c.event, c.action, c.target, c.inputs, o.principal, o.state
       FROM fulfillment_commands c JOIN orders o ON o.id = c.order_id
       WHERE o.app = 'research' AND o.provider = 'stripe' AND o.confirmed = 1 AND c.action = 'run_app_handler'
         AND c.result IS NULL AND c.retry_at <= ?
         AND ((c.event = 'access_started' AND c.target = ?) OR (c.event = 'subscription_canceled' AND c.target = ?))
       ORDER BY c.rowid LIMIT 1`,
      "get", now, provisionHandler, cleanupHandler,
    ),
    completeFulfillmentCommand: (command, result) => sql(
      `UPDATE fulfillment_commands SET result = ? WHERE order_id = ? AND event = ?
       AND action = ? AND target = ? AND result IS NULL`,
      "run", result, command.order_id, command.event, command.action, command.target,
    ),
    deferFulfillmentCommand: (command, retryAt) => sql(
      `UPDATE fulfillment_commands SET retry_at = ? WHERE order_id = ? AND event = ?
       AND action = ? AND target = ? AND result IS NULL`,
      "run", retryAt, command.order_id, command.event, command.action, command.target,
    ),
    terms: id => sql("SELECT period_end, cancel_at, trial_end FROM subscription_terms WHERE order_id = ?", "get", id),
    reserve(identity, app, plan, provider = defaultProvider) {
      const id = randomUUID();
      const rules = plan.fulfillmentRules === undefined ? undefined
        : validateFulfillmentRules(plan.fulfillmentRules, plan.groups);
      const snapshot = JSON.stringify({ ...plan, fulfillmentRules: rules, appName: app.name, appUrl: app.appUrl });
      sql(`INSERT INTO orders (id, account, email, app, plan, snapshot, provider, principal) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(account, app) WHERE state IN ('pending', 'active') DO NOTHING`,
        "run", id, identity.account, identity.email, app.key, plan.key, snapshot, provider, identity.principal ?? null);
      return open(identity.account, app.key);
    },
    setCustomer(id, customer) {
      sql("UPDATE orders SET customer = ? WHERE id = ? AND customer IS NULL", "run", customer, id);
    },
    setCheckout(id, checkout) {
      sql("UPDATE orders SET provider_checkout = ? WHERE id = ? AND provider_checkout IS NULL", "run", checkout, id);
    },
    expire(id) {
      sql("UPDATE orders SET state = 'expired' WHERE id = ? AND state = 'pending'", "run", id);
    },
    applySubscription(id, subscription, active, paid, terms) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const order = get(id);
        if (!order || (order.subscription && order.subscription !== subscription)) throw new Error("Order mismatch.");
        const confirmed = order.confirmed || paid || terms?.trialVerified === true;
        const snapshot = JSON.parse(order.snapshot);
        if (snapshot.fulfillmentRules && order.confirmed && !active && terms?.canceled === true &&
            ["active", "ended"].includes(order.state)) {
          recordCommands(order, snapshot, "subscription_canceled");
          if (order.app === "research" && order.plan === "storage-1gb" && snapshot.googleGroups === "preview") {
            sql(`INSERT OR IGNORE INTO fulfillment_commands (order_id, event, action, target)
              SELECT order_id, 'subscription_canceled', 'revoke_group', target
              FROM fulfillment_commands WHERE order_id = ? AND event = 'access_started' AND action = 'grant_group'`,
              "run", order.id);
          }
        }

        if (order.state !== "ended" && order.state !== "expired" && confirmed) {
          sql("UPDATE orders SET provider_subscription = ?, state = ?, confirmed = 1 WHERE id = ?",
            "run", subscription, active ? "active" : "ended", id);
          if (terms?.periodEnd !== undefined) {
            sql(`INSERT INTO subscription_terms (order_id, period_end, cancel_at, trial_end) VALUES (?,?,?,?)
              ON CONFLICT (order_id) DO UPDATE SET period_end = excluded.period_end,
              cancel_at = excluded.cancel_at, trial_end = excluded.trial_end`,
              "run", id, terms.periodEnd ?? null, terms.cancelAt ?? null, terms.trialEnd ?? null);
          }
          if (active && snapshot.fulfillmentRules) {
            if (order.state === "pending") recordCommands(order, snapshot, "access_started");
          } else if (active) {
            for (const group of snapshot.groups) {
              sql("INSERT OR IGNORE INTO memberships VALUES (?,?)", "run", id, group);
            }
            if (paid) {
              const displayAmount = new Intl.NumberFormat("en-US", {
                style: "currency", currency: snapshot.currency,
              }).format(snapshot.minorAmount / 100);
              sql("INSERT OR IGNORE INTO messages VALUES (?,?,?)", "run", id, "receipt",
                `Payment recorded for ${snapshot.appName} · ${snapshot.name}. Plan price: ${displayAmount}/${snapshot.interval}.`);
            }
            sql("INSERT OR IGNORE INTO messages VALUES (?,?,?)", "run", id, "welcome",
              `Your ${snapshot.appName} access is ready. Open ${snapshot.appUrl} with the Google account you used at checkout.`);
          } else {
            sql("DELETE FROM memberships WHERE order_id = ?", "run", id);
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
