import type { Budget, Scope, Usage } from '@dotkin/protocol';

/** Share of the remaining budget passed on at each delegation, so hand-offs always shrink. */
export const HANDOFF_SHARE = 0.8;

/** Which limit the usage has reached, if any. Checked between stages (TASK-9). */
export function exceededLimit(budget: Budget, usage: Usage): keyof Budget | null {
  if (budget.tokens !== undefined && usage.inputTokens + usage.outputTokens >= budget.tokens) {
    return 'tokens';
  }
  if (budget.costMicros !== undefined && usage.costMicros >= budget.costMicros) return 'costMicros';
  if (budget.timeMs !== undefined && usage.timeMs >= budget.timeMs) return 'timeMs';
  return null;
}

/** A child's scope is the intersection with its parent's: children never widen (TASK-5). */
export function narrowScope(parent: Scope, requested: Scope): Scope {
  return {
    tools: requested.tools.filter((tool) => parent.tools.includes(tool)),
    connectors: requested.connectors.filter((connector) => parent.connectors.includes(connector)),
  };
}

/**
 * A child's budget never exceeds what its parent has left. Delegation to another agent
 * passes on only a share of that, so budgets shrink at every hand-off (MA-4).
 */
export function narrowBudget(
  parent: Budget,
  parentUsage: Usage,
  requested: Budget,
  delegated: boolean,
): Budget {
  const share = delegated ? HANDOFF_SHARE : 1;
  const limit = (parentLimit: number | undefined, used: number, wanted: number | undefined) => {
    if (parentLimit === undefined) return wanted;
    const available = Math.floor(Math.max(0, parentLimit - used) * share);
    return wanted === undefined ? available : Math.min(wanted, available);
  };
  const narrowed: Budget = {};
  const tokens = limit(
    parent.tokens,
    parentUsage.inputTokens + parentUsage.outputTokens,
    requested.tokens,
  );
  const costMicros = limit(parent.costMicros, parentUsage.costMicros, requested.costMicros);
  const timeMs = limit(parent.timeMs, parentUsage.timeMs, requested.timeMs);
  if (tokens !== undefined) narrowed.tokens = tokens;
  if (costMicros !== undefined) narrowed.costMicros = costMicros;
  if (timeMs !== undefined) narrowed.timeMs = timeMs;
  return narrowed;
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costMicros: a.costMicros + b.costMicros,
    timeMs: a.timeMs + b.timeMs,
  };
}
