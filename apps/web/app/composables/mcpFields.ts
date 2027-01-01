/** `Name: value` or `NAME=value`, one per line. */
export function pairs(text: string, separator: ':' | '='): Record<string, string> {
  const entries = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf(separator);
      return at === -1 ? [line, ''] : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    });
  return Object.fromEntries(entries);
}

/** The headers of an MCP server the user adds, from the two fields that ask for them. */
export function mcpHeaders({ token, headers }: { token: string; headers: string }) {
  const bearer = token.trim();
  return { ...pairs(headers, ':'), ...(bearer && { Authorization: `Bearer ${bearer}` }) };
}
