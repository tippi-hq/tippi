import externalLinks from '@comark/nuxt/plugins/external-links';
import linkify from '@comark/nuxt/plugins/linkify';
import security from '@comark/nuxt/plugins/security';

/**
 * Tags a reply may render: plain Markdown only. Replies are model output, so data, not
 * instructions: no raw HTML, no components, and no images, whose URLs could carry data out.
 */
const ALLOWED_TAGS = [
  'p',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'em',
  'del',
  's',
  'a',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
];

/** An agent's reply as Markdown, rendered as it streams. */
export default defineMarkdownComponent({
  name: 'ChatMarkdown',
  registerDefaultPlugins: false,
  plugins: [
    linkify(),
    externalLinks({ target: '_blank' }),
    security({ allowedTags: ALLOWED_TAGS }),
  ],
  class: '*:first:mt-0 *:last:mb-0',
});
