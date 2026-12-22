import type { HighlighterCore, LanguageInput, ThemedToken } from 'shiki/core';

/** Loaded one by one, as a file of the language is opened. */
const LANGUAGES: Record<string, LanguageInput> = {
  json: () => import('shiki/langs/json.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
};

let highlighter: Promise<HighlighterCore> | undefined;

/** The text's lines as coloured pieces, for light and dark; undefined for plain text. */
export async function highlight(
  text: string,
  language: string,
  dark: boolean,
): Promise<ThemedToken[][] | undefined> {
  const input = LANGUAGES[language];
  if (!input) return undefined;
  highlighter ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
    ]);
    return createHighlighterCore({
      themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
      // Forgiving: a rule the browser's own regular expressions can't take is left out.
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  })();
  const loaded = await highlighter;
  await loaded.loadLanguage(input);
  const theme = dark ? 'github-dark' : 'github-light';
  return loaded.codeToTokensBase(text, { lang: language, theme });
}
