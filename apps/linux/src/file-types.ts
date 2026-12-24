/**
 * Office documents that can't hold macros, matched exactly: a macro-enabled or legacy file is one
 * "Enable" click from running.
 */
const DOCUMENTS = new Set([
  'application/pdf',
  'application/json',
  'application/rtf',
  'text/rtf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

/** Whether the app for a type only shows the file. A browser would run the script in an SVG. */
export function opensInViewer(type: string): boolean {
  if (type.startsWith('image/')) return !type.startsWith('image/svg');
  return type.startsWith('audio/') || type.startsWith('video/') || DOCUMENTS.has(type);
}
