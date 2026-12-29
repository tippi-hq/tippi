import { expect, it } from 'vitest';
import { z } from 'zod';
import { uniqueTools } from './catalog.js';
import { defineTool } from './tool.js';

const tool = (name: string, description: string) =>
  defineTool({
    name,
    group: 'web',
    description,
    input: z.object({}),
    label: () => name,
    run: async () => ({}),
  });

it('leaves a name to the first tool that has it', () => {
  const [own, other, shadow] = [tool('a', 'own'), tool('b', 'other'), tool('a', 'connector')];
  expect(uniqueTools([own, other, shadow])).toEqual([own, other]);
});
