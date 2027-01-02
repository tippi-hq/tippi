import { expect, it } from 'vitest';
import { groupOptions, modelOption } from '../app/composables/useModelChoices.js';

const source = { id: 's1', kind: 'opencode', name: 'OpenCode' } as const;

it('names a model by itself, under the account and service it runs on', () => {
  const model = { id: 'opencode-go/glm-5.4', name: 'GLM-5.4', service: 'Go' };
  expect(modelOption(source, model)).toMatchObject({
    label: 'GLM-5.4',
    group: 'OpenCode Go',
    value: 's1|opencode-go/glm-5.4',
  });
  expect(modelOption(source, { id: 'a', name: 'A' })).toMatchObject({ group: 'OpenCode' });
});

it('warns about a model only if it trains on what it is sent', () => {
  const described = (trainsOnPrompts: boolean) =>
    modelOption(source, { id: 'a', name: 'A', trainsOnPrompts }).description;
  expect(described(true)).toContain('train');
  expect(described(false)).toBeUndefined();
});

it('puts each model under its account, and an entry like "None" under no heading', () => {
  const none = { label: 'None', value: '|' };
  const option = (value: string, group: string) => ({ label: value, value, group });
  const [a, b, c] = [option('a', 'Go'), option('b', 'Zen'), option('c', 'Go')];
  const heading = (label: string) => ({ type: 'label', label, value: label });
  expect(groupOptions([none, a, b, c])).toEqual([
    [none],
    [heading('Go'), a, c],
    [heading('Zen'), b],
  ]);
});
