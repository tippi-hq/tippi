import type { Scope } from '@dotkin/protocol';
import { type EngineTool, SELF_GROUP } from './tool.js';

/** The tools one task may use, looked up when it runs. */
export type ToolCatalog = (task: { tenantId: string; scope: Scope }) => Promise<EngineTool[]>;

export type ConnectorToolLookup = (
  tenantId: string,
  connectors: readonly string[],
) => Promise<readonly EngineTool[]>;

/**
 * Built-in tools by the task's tool groups (and every agent's own `self` tools), plus the tools
 * of the connectors it may use.
 */
export function toolCatalog(
  builtIn: readonly EngineTool[],
  connectorTools: ConnectorToolLookup = async () => [],
): ToolCatalog {
  return async ({ tenantId, scope }) => {
    const tools = builtIn.filter(
      (tool) => tool.group === SELF_GROUP || scope.tools.includes(tool.group),
    );
    const names = new Set(tools.map((tool) => tool.name));
    for (const tool of await connectorTools(tenantId, scope.connectors)) {
      // The first tool with a name keeps it: a connector can't shadow a built-in tool.
      if (names.has(tool.name)) continue;
      names.add(tool.name);
      tools.push(tool);
    }
    return tools;
  };
}
