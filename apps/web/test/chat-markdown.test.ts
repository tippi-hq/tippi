import { parseMarkdown } from '@comark/nuxt/parse';
import { beforeAll, describe, expect, it, vi } from 'vitest';

type Node = string | [string, Record<string, unknown>, ...Node[]];

/** The renderer's own settings: `defineMarkdownComponent` is a Nuxt auto-import, so stand it in. */
async function chatMarkdownOptions() {
  vi.stubGlobal('defineMarkdownComponent', (config: object) => config);
  return (await import('../app/components/ChatMarkdown.js')).default as unknown as Parameters<
    typeof parseMarkdown
  >[1];
}

function tags(nodes: readonly Node[]): string[] {
  return nodes.flatMap((node) =>
    typeof node === 'string' ? [] : [node[0], ...tags(node.slice(2) as Node[])],
  );
}

function text(nodes: readonly Node[]): string {
  return nodes
    .map((node) => (typeof node === 'string' ? node : text(node.slice(2) as Node[])))
    .join('');
}

describe('chat markdown', () => {
  let options: Parameters<typeof parseMarkdown>[1];
  beforeAll(async () => {
    options = await chatMarkdownOptions();
  });

  const render = async (markdown: string) =>
    (await parseMarkdown(markdown, options)).nodes as unknown as Node[];

  it('renders headings, emphasis, lists, code, tables and links', async () => {
    const nodes = await render(
      '# Plan\n\n**Bold** and `code`\n\n- one\n\n| a |\n|---|\n| 1 |\n\nSee https://example.com',
    );
    expect(tags(nodes)).toEqual(
      expect.arrayContaining(['h1', 'strong', 'code', 'ul', 'li', 'table', 'td', 'a']),
    );
  });

  it('shows raw HTML as text instead of running it', async () => {
    const nodes = await render('Hi <script>alert(1)</script> <img src=x onerror=alert(1)>');
    expect(tags(nodes)).not.toContain('script');
    expect(tags(nodes)).not.toContain('img');
    expect(text(nodes)).toContain('<script>alert(1)</script>');
  });

  it('drops images, whose URLs could carry data out', async () => {
    const nodes = await render('![chart](https://example.com/pixel.png?q=secret)');
    expect(tags(nodes)).not.toContain('img');
    expect(JSON.stringify(nodes)).not.toContain('secret');
  });

  it('never turns component syntax or script links into UI', async () => {
    const nodes = await render('::u-button{to="/setup"}\nClick\n::\n\n[x](javascript:alert(1))');
    expect(tags(nodes)).not.toContain('u-button');
    expect(tags(nodes)).not.toContain('a');
  });
});
