import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { EnvironmentSpec } from '@dotkin/protocol';

const EMPTY: EnvironmentSpec = { version: 1, installs: [], services: [] };

/**
 * The workspace's environment spec, `.dotkin/environment.json`: what was installed and which
 * services run (WS-5, WS-6). It lives with the files, so a moved workspace rebuilds from it.
 */
export class Environment {
  readonly #path: string;

  constructor(workspaceRoot: string) {
    this.#path = join(workspaceRoot, '.dotkin', 'environment.json');
  }

  async read(): Promise<EnvironmentSpec> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return EMPTY;
      throw error;
    }
    return EnvironmentSpec.parse(JSON.parse(text));
  }

  async recordInstall(manager: 'apt' | 'npm' | 'pip', packages: string[]): Promise<void> {
    const spec = await this.read();
    const known = new Set(
      spec.installs.flatMap((each) => (each.manager === manager ? each.packages : [])),
    );
    const added = packages.filter((name) => !known.has(name));
    if (added.length === 0) return;
    await this.#write({ ...spec, installs: [...spec.installs, { manager, packages: added }] });
  }

  async setService(service: EnvironmentSpec['services'][number]): Promise<void> {
    const spec = await this.read();
    const services = spec.services.filter((each) => each.name !== service.name);
    await this.#write({ ...spec, services: [...services, service] });
  }

  async removeService(name: string): Promise<void> {
    const spec = await this.read();
    await this.#write({ ...spec, services: spec.services.filter((each) => each.name !== name) });
  }

  /** Write then rename, so a crash never leaves half a spec. */
  async #write(spec: EnvironmentSpec): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.tmp`;
    await writeFile(temporary, `${JSON.stringify(spec, null, 2)}\n`);
    await rename(temporary, this.#path);
  }
}
