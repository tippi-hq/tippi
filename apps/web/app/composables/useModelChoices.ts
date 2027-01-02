import type { AvailableModel, ModelChoice, ModelSource } from '@tippi/protocol';
import { type Brand, sourceBrand } from './logos.js';

/** A choice as one select value. Source IDs never contain `|`, so the first one splits it. */
export const choiceValue = (choice: ModelChoice) => `${choice.sourceId}|${choice.modelId}`;

export function choiceFrom(value: string): ModelChoice | undefined {
  const split = value.indexOf('|');
  if (split <= 0) return undefined;
  return { sourceId: value.slice(0, split), modelId: value.slice(split + 1) };
}

/** A model in a menu. `group` is the account it runs on, which an entry like "None" lacks. */
export interface ModelOption {
  label: string;
  value: string;
  group?: string;
  brand?: Brand;
  description?: string;
}

export function modelOption(
  source: Pick<ModelSource, 'id' | 'kind' | 'name'>,
  model: AvailableModel,
): ModelOption {
  return {
    label: model.name,
    value: choiceValue({ sourceId: source.id, modelId: model.id }),
    group: model.service ? `${source.name} ${model.service}` : source.name,
    brand: sourceBrand(source.kind, source.name),
    ...(model.trainsOnPrompts ? { description: 'Its maker may train on what you send' } : {}),
  };
}

/** The options under a heading for each account. */
export function groupOptions(options: readonly ModelOption[]) {
  const groups = new Map<string | undefined, ModelOption[]>();
  // Not Map.groupBy, which iOS has only since 17.4.
  for (const option of options) {
    groups.set(option.group, [...(groups.get(option.group) ?? []), option]);
  }
  return [...groups].map(([group, own]) =>
    group ? [{ type: 'label' as const, label: group, value: group }, ...own] : own,
  );
}

/** The user's model sources and every model they offer, as choices for an agent's models. */
export function useModelChoices() {
  const tippi = useTippi();
  const sources = ref<ModelSource[]>([]);
  const modelsBySource = ref<Record<string, AvailableModel[]>>({});
  const options = computed(() =>
    sources.value.flatMap((source) =>
      (modelsBySource.value[source.id] ?? []).map((model) => modelOption(source, model)),
    ),
  );
  async function refresh() {
    sources.value = await tippi.models.sources();
    // A source that can't list its models right now (a local server that is off) offers none.
    const entries = await Promise.all(
      sources.value.map(async (source) => {
        const models = await tippi.models.available(source.id).catch(() => []);
        return [source.id, models] as const;
      }),
    );
    modelsBySource.value = Object.fromEntries(entries);
  }
  return { sources, modelsBySource, options, refresh };
}
