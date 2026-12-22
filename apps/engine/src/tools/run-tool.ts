import { z } from 'zod';
import type { OnStep } from '../agents/steps.js';
import type { ReleaseFn } from '../tasks/release-gate.js';
import { ApprovalWait, EscalationError, type StageContext } from '../tasks/stage-context.js';
import { type EngineTool, isGated, splitFlag, type ToolContext } from './tool.js';

export const ToolOutput = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type ToolOutput = z.infer<typeof ToolOutput>;

/** A result the model looks at rather than reads: a browser screenshot (TP-301). */
export const Screenshot = z.object({
  screenshot: z.object({ mediaType: z.string(), data: z.string() }),
});

const PageImage = z.object({ page: z.number(), mediaType: z.string(), data: z.string() });
export type PageImage = z.infer<typeof PageImage>;

/** A PDF's result with pages the model looks at, beside the text it reads (TP-311). */
const PagesResult = z.looseObject({ path: z.string(), pageImages: z.array(PageImage) });

/** Takes the page pictures out of a PDF's result: they reach a model as images, never as text. */
export function splitPageImages(
  value: unknown,
): { path: string; rest: Record<string, unknown>; pageImages: PageImage[] } | undefined {
  const parsed = PagesResult.safeParse(value);
  if (!parsed.success) return undefined;
  const { pageImages, ...rest } = parsed.data;
  return { path: rest.path, rest, pageImages };
}

/** Tools that return a screenshot, left out for models that read text only. */
export const SEES_IMAGES = new Set(['browser_screenshot']);

/**
 * Validate a model-supplied input and run the tool, through the release gate if it has one. Failures
 * become data for the model, except an abort, a wait for approval and an escalation: those are
 * for the task and the user.
 */
export async function runTool(
  tool: EngineTool | undefined,
  name: string,
  modelInput: unknown,
  context: ToolContext,
): Promise<ToolOutput> {
  if (!tool) return { ok: false, error: `Unknown tool ${name}` };
  const { askFirst, input } = splitFlag(tool, modelInput);
  const parsed = tool.input.safeParse(input);
  if (!parsed.success) return { ok: false, error: `Invalid input: ${parsed.error.message}` };
  try {
    if (isGated(tool)) {
      if (!context.release) return { ok: false, error: 'This tool needs a release gate' };
      const input = z.record(z.string(), z.unknown()).parse(parsed.data);
      return await context.release(tool, input, tool.label(parsed.data), context, askFirst);
    }
    const value = await tool.run(parsed.data, context);
    return { ok: true, value: value ?? null };
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof ApprovalWait || error instanceof EscalationError) throw error;
    return { ok: false, error: error instanceof Error ? error.message : 'Tool failed' };
  }
}

/** What a tool may know about the task running it. */
export function toolContextOf(
  context: StageContext,
  callId: string,
  progress?: OnStep,
  release?: ReleaseFn,
): ToolContext {
  const { task } = context;
  return {
    progress,
    release,
    spawn: (key, spec) => context.spawnChild(key, spec),
    tenantId: task.tenantId,
    agentId: task.agentId,
    taskId: task.id,
    callId,
    projectId: task.projectId,
    sessionId: task.sessionId,
    signal: context.signal,
  };
}

/** The one-line activity label for a call, falling back to the tool name. */
export function toolLabel(tool: EngineTool | undefined, name: string, input: unknown): string {
  const parsed = tool?.input.safeParse(input);
  return tool && parsed?.success ? tool.label(parsed.data) : `Using ${name}`;
}
