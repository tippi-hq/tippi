import type { Scope, Usage } from '@tippi/protocol';

/**
 * A child's scope is the intersection with its parent's: children never widen (TASK-5). A child
 * runs in Auto only when both do, so delegated work takes the stricter of the two modes.
 */
export function narrowScope(parent: Scope, requested: Scope): Scope {
  const scope: Scope = {
    tools: requested.tools.filter((tool) => parent.tools.includes(tool)),
    connectors: requested.connectors.filter((connector) => parent.connectors.includes(connector)),
  };
  if (!requested.mode) return scope;
  return {
    ...scope,
    mode: parent.mode === 'auto' && requested.mode === 'auto' ? 'auto' : 'manual',
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costMicros: a.costMicros + b.costMicros,
    timeMs: a.timeMs + b.timeMs,
  };
}
