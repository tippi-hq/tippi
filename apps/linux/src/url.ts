import GLib from 'gi://GLib?version=2.0';

/** The parts of a web address the engine's messages are checked by. GJS has no URL of its own. */
class Url {
  readonly href: string;
  readonly protocol: string;
  readonly hostname: string;

  constructor(address: string) {
    const uri = GLib.Uri.parse(address, GLib.UriFlags.ENCODED);
    this.href = address;
    this.protocol = `${uri.get_scheme()}:`;
    this.hostname = uri.get_host() ?? '';
  }
}

if (!('URL' in globalThis)) Object.assign(globalThis, { URL: Url });
