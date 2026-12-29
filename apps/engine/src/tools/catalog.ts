import type { Scope } from '@tippi/protocol';
import { type EngineTool, EVERY_AGENT } from './tool.js';

/** The tools one task may use, looked up when it runs. */
export type ToolCatalog = (task: {
  tenantId: string;
  projectId: string | null;
  scope: Scope;
}) => Promise<EngineTool[]>;

/** Tools of the connector accounts switched on in the project, for the apps in `connectors`. */
export type ConnectorToolLookup = (
  tenantId: string,
  projectId: string,
  connectors: readonly string[],
) => Promise<readonly EngineTool[]>;

/**
 * Built-in tools by the task's tool groups (and the `self`, browser and PDF tools every agent has), plus the tools
 * of the connectors it may use in its project. A task outside any project gets none of those.
 */
export function toolCatalog(
  builtIn: readonly EngineTool[],
  connectorTools: ConnectorToolLookup = async () => [],
): ToolCatalog {
  return async ({ tenantId, projectId, scope }) => {
    const tools = builtIn.filter(
      (tool) => EVERY_AGENT.includes(tool.group) || scope.tools.includes(tool.group),
    );
    const fromConnectors = projectId
      ? await connectorTools(tenantId, projectId, scope.connectors)
      : [];
    return uniqueTools([...tools, ...fromConnectors]);
  };
}

/** The first tool with a name keeps it: a connector, listed last, can't shadow a built-in tool. */
export function uniqueTools(tools: readonly EngineTool[]): EngineTool[] {
  const byName = new Map<string, EngineTool>();
  for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  return [...byName.values()];
}
