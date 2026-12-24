import type { Handover, PermissionScope } from '@tippi/protocol';
import { z } from 'zod';
import type { OnStep } from '../agents/steps.js';
import type { ReleaseFn } from '../tasks/release-gate.js';
import type { StageContext } from '../tasks/stage-context.js';

export interface ToolContext {
  tenantId: string;
  agentId: string | null;
  taskId: string;
  /** This call, unique in its task and the same when the task replays it. */
  callId: string;
  projectId: string | null;
  sessionId: string | null;
  signal: AbortSignal;
  /** Shows a long tool's own steps in the chat, under its call (e.g. a coding agent's run). */
  progress?: OnStep;
  /** The release gate for tools with an external effect; without one they don't run. */
  release?: ReleaseFn;
  /** Start a child task once per key, e.g. a request to another agent. */
  spawn?: StageContext['spawnChild'];
}

/** Tools every agent has: they reach only its team. */
export const SELF_GROUP = 'self';
/** The browser, which every agent has too (TP-301). */
export const BROWSER_GROUP = 'browser';
/** Reading PDFs: every agent can read those attached in its chat (TP-308). */
export const PDF_GROUP = 'pdf';
/** Groups no agent needs granted. */
export const EVERY_AGENT: readonly string[] = [SELF_GROUP, BROWSER_GROUP, PDF_GROUP];
/** Groups every agent is hired with, whatever its role; the user can switch each off (TP-313). */
export const DEFAULT_GROUPS = ['memory', 'web', 'files', 'shell', 'coding'];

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
  /**
   * Changes something outside the sandbox, such as a web page, without asking in Manual. Each call
   * is journaled as an effect, so it runs at most once and a failed run isn't blindly retried.
   */
  actsOutside?: boolean;
  /**
   * Lets the agent flag a call `ask_first` (external tools always may), and says what the user's
   * answer covers for the rest of the chat. External tools cover just themselves. The input's type
   * comes from `input`, so a shared askFirst written for a narrower input still fits.
   */
  askFirst?: NoInfer<{
    covers(input: Input): PermissionScope[];
    /**
     * What it covers when that depends on where it acts, such as a browser tab's site, which the
     * engine knows and the model doesn't say. Used instead of `covers`.
     */
    coversIn?(input: Input, context: ToolContext): Promise<PermissionScope[]>;
    /** Asks in Manual even when the agent didn't flag it: an irreversible browser action. */
    inManual?(input: Input): boolean;
    /** Always on its card holds only for the project, with Allow once beside it (TP-301). */
    always?: 'project';
    /**
     * The call as asked about, with what the engine resolved filled in, such as the tab it acts
     * in: the approved call acts there, not wherever the agent is by then.
     */
    pin?(input: Input, context: ToolContext): Promise<Input>;
    /** The call hands a browser tab to the user, who finishes a step only they can do. */
    handover?(input: Input, context: ToolContext): Promise<Handover>;
    /** The call asks the user to type a locked PDF's password on its card. */
    unlock?(input: Input): { path: string };
    /**
     * The program this call would install first, if it is missing: then it asks, whatever the mode,
     * once per task. A tool with this asks about nothing else.
     */
    install?(): Promise<'chrome' | undefined>;
    /** More scope keys whose refusal in the chat refuses this call too. */
    refusedBy?(input: Input): string[];
    /** Every call asks, whatever the mode, and the answer holds for that call only. */
    once?: boolean;
    /** What the card asks, when the call's label can't say it without looking something up. */
    describe?(input: Input, context: ToolContext): Promise<string>;
  }>;
  run(input: Input, context: ToolContext): Promise<unknown>;
}

const ASK_FIRST = 'ask_first';
const AskFirst = z
  .boolean()
  .optional()
  .describe(
    'Set to true to ask the user before this runs: when it could break something, lose work, cost money, reach other people, or can’t be undone. Otherwise leave it out.',
  );
const Fields = z.record(z.string(), z.unknown());

/** Tools whose calls pass the release gate: external ones, and ones the agent may flag. */
export function isGated(tool: EngineTool): boolean {
  return tool.external !== undefined || tool.askFirst !== undefined;
}

/**
 * A remote tool with an `ask_first` input of its own keeps it, and isn't offered the flag; nor is
 * a tool that asks every time anyway.
 */
function takesFlag(tool: EngineTool): boolean {
  const own = Fields.safeParse(tool.inputSchema?.properties);
  const ownFlag = own.success && Object.hasOwn(own.data, ASK_FIRST);
  return isGated(tool) && !tool.askFirst?.once && !tool.askFirst?.install && !ownFlag;
}

/**
 * What the user's answer to a call covers for the rest of the chat: never nothing. Without its own
 * covers a tool is covered whole, under its label, which for connector and MCP tools names the
 * action ("Gmail: Send email"), not this one call.
 */
export function coverage(tool: EngineTool, input: unknown): PermissionScope[] {
  const covers = tool.askFirst?.covers(input) ?? [];
  return covers.length > 0 ? covers : [{ key: tool.name, label: tool.label(input) }];
}

/** The input the model sees: a gated tool's carries the `ask_first` flag. */
export function modelInput(
  tool: EngineTool,
): { zod: z.ZodType } | { json: { type: 'object'; [key: string]: unknown } } {
  const flag = takesFlag(tool);
  if (tool.inputSchema) {
    if (!flag) return { json: tool.inputSchema };
    const own = Fields.safeParse(tool.inputSchema.properties);
    const properties = { ...(own.success ? own.data : {}), [ASK_FIRST]: z.toJSONSchema(AskFirst) };
    return { json: { ...tool.inputSchema, properties } };
  }
  const zod =
    flag && tool.input instanceof z.ZodObject
      ? tool.input.extend({ [ASK_FIRST]: AskFirst })
      : tool.input;
  return { zod };
}

/**
 * The `ask_first` flag off a model-supplied input, and the input without it. Anything but a
 * missing or false flag asks: a model that sent it meant to ask.
 */
export function splitFlag(tool: EngineTool, input: unknown): { askFirst: boolean; input: unknown } {
  const fields = Fields.safeParse(input);
  if (!takesFlag(tool) || !fields.success || !(ASK_FIRST in fields.data)) {
    return { askFirst: false, input };
  }
  const { [ASK_FIRST]: flag, ...rest } = fields.data;
  return { askFirst: flag !== undefined && flag !== false, input: rest };
}

/** Erase the input type so differently-typed tools can share a list. */
export function defineTool<Input>(tool: EngineTool<Input>): EngineTool {
  return tool as EngineTool;
}
