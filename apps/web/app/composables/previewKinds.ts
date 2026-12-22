export type PreviewKind =
  | 'pdf'
  | 'image'
  | 'markdown'
  | 'code'
  | 'table'
  | 'word'
  | 'audio'
  | 'video'
  | 'html'
  | 'quick-look'
  | 'none';

const KINDS: Partial<Record<PreviewKind, string[]>> = {
  pdf: ['pdf'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'],
  markdown: ['md'],
  table: ['csv', 'tsv', 'xlsx', 'xls'],
  word: ['docx'],
  audio: ['mp3', 'm4a', 'wav'],
  video: ['mp4', 'mov'],
  html: ['html', 'htm'],
  // Types web viewers show badly or not at all.
  'quick-look': ['pptx', 'ppt', 'pages', 'numbers', 'key', 'heic', 'doc'],
};

/** Text files, with the language that colours each. */
const LANGUAGES: Record<string, string> = {
  txt: 'text',
  log: 'text',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  css: 'css',
  js: 'javascript',
  mjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  vue: 'vue',
  py: 'python',
  rb: 'ruby',
  go: 'go',
  rs: 'rust',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  swift: 'swift',
  php: 'php',
  sh: 'shellscript',
  sql: 'sql',
};

const extension = (name: string) => /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';

/** How a file previews, by its name (TP-310). */
export function previewKind(name: string): PreviewKind {
  const type = extension(name);
  for (const [kind, types] of Object.entries(KINDS)) {
    if (types.includes(type)) return kind as PreviewKind;
  }
  return Object.hasOwn(LANGUAGES, type) ? 'code' : 'none';
}

export function languageOf(name: string): string {
  const type = extension(name);
  return (Object.hasOwn(LANGUAGES, type) && LANGUAGES[type]) || 'text';
}
