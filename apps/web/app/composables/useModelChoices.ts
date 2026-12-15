import type { AvailableModel, ModelChoice, ModelSource } from '@dotkin/protocol';

/** A choice as one select value. Source IDs never contain `|`, so the first one splits it. */
export const choiceValue = (choice: ModelChoice) => `${choice.sourceId}|${choice.modelId}`;

export function choiceFrom(value: string): ModelChoice | undefined {
  const split = value.indexOf('|');
  if (split <= 0) return undefined;
  return { sourceId: value.slice(0, split), modelId: value.slice(split + 1) };
}

/** The user's model sources and every model they offer, as choices for an agent's models. */
export function useModelChoices() {
  const dotkin = useDotkin();
  const sources = ref<ModelSource[]>([]);
  const modelsBySource = ref<Record<string, AvailableModel[]>>({});
  const options = computed(() =>
    sources.value.flatMap((source) =>
      (modelsBySource.value[source.id] ?? []).map((model) => ({
        label: `${source.name} · ${model.name}`,
        value: choiceValue({ sourceId: source.id, modelId: model.id }),
      })),
    ),
  );
  async function refresh() {
    sources.value = await dotkin.models.sources();
    // A source that can't list its models right now (a local server that is off) offers none.
    const entries = await Promise.all(
      sources.value.map(async (source) => {
        const models = await dotkin.models.available(source.id).catch(() => []);
        return [source.id, models] as const;
      }),
    );
    modelsBySource.value = Object.fromEntries(entries);
  }
  return { sources, modelsBySource, options, refresh };
}
