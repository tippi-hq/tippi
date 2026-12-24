/** 16 random bytes, as IDs on the link are. */
export const newId = () => toBase64(crypto.getRandomValues(new Uint8Array(16)), { url: true });

export function toBase64(bytes: Uint8Array, { url = false } = {}): string {
  // In pieces, because a call takes only so many arguments.
  let text = '';
  for (let at = 0; at < bytes.length; at += 8192) {
    text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  const base64 = btoa(text);
  if (!url) return base64;
  return base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
}
