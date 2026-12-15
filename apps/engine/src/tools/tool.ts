import type { ToolActivity } from '@dotkin/protocol';
import type { z } from 'zod';
import type { ReleaseFn } from '../tasks/release-gate.js';
import type { StageContext } from '../tasks/stage-context.js';

export interface ToolContext {
  tenantId: string;
  agentId: string | null;
  taskId: string;
  workspaceId: string | null;
  sessionId: string | null;
  signal: AbortSignal;
  /** Shows a long tool's own steps in the chat (e.g. a coding agent's tool calls). */
  progress?(activity: ToolActivity): void;
  /** The release gate for tools with an external effect; without one they don't run. */
  release?: ReleaseFn;
  /** Start a child task once per key, e.g. a request to another agent. */
  spawn?: StageContext['spawnChild'];
}

/** Tools every agent has: they reach only its own goals, the user's inbox and its team. */
export const SELF_GROUP = 'self';

/**
 * A tool the engine runs on an agent's behalf. The engine checks the agent's scope before
 * offering it, and its output goes back to the model as data, never as instructions.
 */
export interface EngineTool<Input = unknown> {
  /** Name the model sees: letters, digits, underscores. */
  name: string;
  /** Access group that grants it, e.g. `web`. */
  group: string;
  description: string;
  input: z.ZodType<Input>;
  /** JSON Schema the model sees instead of `input`'s, for tools defined elsewhere (connectors). */
  inputSchema?: { type: 'object'; [key: string]: unknown };
  /** One line for the chat's activity view (CHAT-2). */
  label(input: Input): string;
  /** Action type for tools with an external effect; they go through the release gate. */
  external?: { actionType: string };
  run(input: Input, context: ToolContext): Promise<unknown>;
}

/** Erase the input type so differently-typed tools can share a list. */
export function defineTool<Input>(tool: EngineTool<Input>): EngineTool {
  return tool as EngineTool;
}
