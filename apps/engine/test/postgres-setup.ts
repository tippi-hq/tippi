import { execFileSync } from 'node:child_process';
import pg from 'pg';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
}

const IMAGE = 'pgvector/pgvector:pg18';

/**
 * Contract tests run on both databases. Uses TIPPI_TEST_POSTGRES_URL when set (CI),
 * otherwise starts a throwaway Postgres container. Missing Docker fails loudly.
 */
export default async function setup(project: TestProject) {
  // Windows runs only the SQLite half: see DATABASE_KINDS.
  if (process.platform === 'win32') return;
  const external = process.env.TIPPI_TEST_POSTGRES_URL;
  if (external) {
    project.provide('postgresUrl', external);
    return;
  }
  const container = execFileSync('docker', [
    'run',
    '-d',
    '--rm',
    '-e',
    'POSTGRES_PASSWORD=tippi',
    '-p',
    '127.0.0.1::5432',
    IMAGE,
  ])
    .toString()
    .trim();
  const port = execFileSync('docker', ['port', container, '5432/tcp'])
    .toString()
    .trim()
    .split(':')
    .pop();
  const url = `postgres://postgres:tippi@127.0.0.1:${port}/postgres`;
  await waitForPostgres(url);
  project.provide('postgresUrl', url);
  return () => {
    // -v: the image declares a data volume, which `rm -f` would otherwise leave behind.
    execFileSync('docker', ['rm', '-f', '-v', container]);
  };
}

async function waitForPostgres(url: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query('select 1');
      return;
    } catch (error) {
      if (Date.now() > deadline) throw new Error('Postgres did not start', { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 250));
    } finally {
      await client.end().catch(() => {});
    }
  }
}
