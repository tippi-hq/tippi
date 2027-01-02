import { expect, it } from 'vitest';
import { ComposioClient } from './composio.js';

it('names categories as the tippi Registry does', async () => {
  const names = ['Developer Tools & DevOps', 'E-commerce', 'CRM'];
  const gmail = {
    slug: 'gmail',
    name: 'Gmail',
    meta: { categories: names.map((name) => ({ name })) },
    composio_managed_auth_schemes: ['OAUTH2'],
  };
  const client = new ComposioClient({
    baseUrl: 'https://composio.test',
    apiKey: 'key',
    fetch: async (url) =>
      Response.json({ items: String(url).includes('/toolkits') ? [gmail] : [] }),
  });
  const [toolkit] = await client.toolkits(undefined);
  expect(toolkit?.categories).toEqual(['developer-tools-and-devops', 'e-commerce', 'crm']);
});
