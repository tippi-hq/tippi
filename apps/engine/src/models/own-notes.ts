import type { LanguageModelMiddleware } from 'ai';

type Notes = Record<string, Record<string, unknown>>;

/**
 * Providers leave notes in a reply for its next turn, such as the ID or signature of its reasoning,
 * which only the account and model that made them can read. The AI SDK files them by API format,
 * so those of two sources with the same format would mix, and a provider refuses another's. This
 * files a model's notes under `owner`, and gives it no others.
 */
export function ownNotes(owner: string): LanguageModelMiddleware {
  const prefix = `${owner}:`;
  const filed = <T extends object>(part: T): T => {
    if (!('providerMetadata' in part) || !part.providerMetadata) return part;
    const notes = Object.entries(part.providerMetadata as Notes);
    return {
      ...part,
      providerMetadata: Object.fromEntries(notes.map(([name, note]) => [prefix + name, note])),
    };
  };
  const given = <T extends { providerOptions?: object }>(part: T): T => ({
    ...part,
    providerOptions: Object.fromEntries(
      Object.entries(part.providerOptions ?? {}).flatMap(([name, note]) =>
        name.startsWith(prefix) ? [[name.slice(prefix.length), note]] : [],
      ),
    ),
  });
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({
      ...params,
      prompt: params.prompt.map((message) =>
        message.role === 'assistant'
          ? { ...message, content: message.content.map((part) => given(part)) }
          : message,
      ),
    }),
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate();
      return { ...result, content: result.content.map(filed) };
    },
    wrapStream: async ({ doStream }) => {
      const { stream, ...result } = await doStream();
      type Part = typeof stream extends ReadableStream<infer P> ? P : never;
      const filing = new TransformStream<Part, Part>({
        transform: (part, controller) => controller.enqueue(filed(part)),
      });
      return { ...result, stream: stream.pipeThrough(filing) };
    },
  };
}
