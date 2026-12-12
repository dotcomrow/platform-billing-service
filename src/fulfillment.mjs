const keyFormat = /^[a-z][a-z0-9._-]{0,127}$/;
const events = new Set(["access_started", "subscription_canceled"]);
const targetedActions = new Set(["queue_notification", "run_app_handler"]);

export function validateFulfillmentRules(rules, groups) {
  if (!Array.isArray(rules) || !rules.length || rules.length > 24) {
    throw new Error("Configure between 1 and 24 fulfillment rules.");
  }
  const seen = new Set();
  return rules.map(rule => {
    if (!rule || !events.has(rule.event)) throw new Error("Invalid fulfillment event.");
    const { event, action, target, inputs } = rule;
    const groupAction = action === "grant_plan_groups";
    if (groupAction ? (event !== "access_started" || target !== undefined || !groups.length)
      : (!targetedActions.has(action) || typeof target !== "string" || !keyFormat.test(target))) {
      throw new Error("Invalid fulfillment action or target.");
    }
    const serializedInputs = inputs === undefined ? undefined : JSON.stringify(inputs);
    if (inputs !== undefined && (groupAction || !inputs || typeof inputs !== "object" ||
        Array.isArray(inputs) || !serializedInputs || Buffer.byteLength(serializedInputs) > 4096)) {
      throw new Error("Fulfillment inputs must be a JSON object of at most 4 KB.");
    }
    const identity = JSON.stringify([event, action, target]);
    if (seen.has(identity)) throw new Error("Duplicate fulfillment rule.");
    seen.add(identity);
    return groupAction ? { event, action } : {
      event, action, target, ...(serializedInputs === undefined ? {} : { inputs: JSON.parse(serializedInputs) }),
    };
  });
}

export function resolveFulfillmentCommands(plan, event) {
  return plan.fulfillmentRules.filter(rule => rule.event === event).flatMap(rule => {
    if (rule.action === "grant_plan_groups") {
      return plan.groups.map(target => ({ action: "grant_group", target }));
    }
    return [{ action: rule.action, target: rule.target, inputs: rule.inputs }];
  });
}
