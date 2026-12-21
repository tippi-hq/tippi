import { mkdtempSync } from 'node:fs';
import { mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Approval, Session } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { systemClock } from '../src/clock.js';
import { transaction } from '../src/db/transaction.js';
import { PdfPasswords, pdfTools } from '../src/pdf/tools.js';
import { decideApproval } from '../src/pdf/unlock.js';
import { ProjectFiles } from '../src/projects/files.js';
import { readJournal } from '../src/tasks/journal.js';
import { releaseGate } from '../src/tasks/release-gate.js';
import { createStageContext } from '../src/tasks/stage-context.js';
import { StepGate } from '../src/tasks/step-gate.js';
import { runTool, toolContextOf } from '../src/tools/run-tool.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { LOCKED_PASSWORD, LOCKED_PDF, pdfOf } from './pdfs.js';
import { testProjects } from './projects-harness.js';
import { defaultModels } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';

describe.each(DATABASE_KINDS)('PDFs in chat (TP-308, %s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let chat: ChatStore;
  let approvals: Approvals;
  let files: ProjectFiles;
  let passwords: PdfPasswords;

  beforeEach(async () => {
    harness = await createHarness(await freshDatabase(kind), () => undefined);
    const dir = mkdtempSync(join(tmpdir(), 'tippi-pdf-'));
    chat = new ChatStore(harness.db, systemClock, harness.events);
    const projects = testProjects(harness.db, { events: harness.events, dir });
    agents = new AgentStore(
      harness.db,
      systemClock,
      chat,
      projects,
      () => loadRoles(ROLES_DIR),
      defaultModels,
    );
    approvals = new Approvals(harness.db, systemClock, harness.events, harness.tasks);
    files = new ProjectFiles(harness.db, systemClock, dir);
    passwords = new PdfPasswords();
  });

  afterEach(async () => {
    await harness.stop();
  });

  /** A chat whose agent may use `tools`, calling the PDF tools as its task would. */
  const chatWith = async (tools: string[]) => {
    const { session } = await agents.hire(TENANT, { roleId: 'chief-of-staff' });
    const task = await transaction(harness.db, (tx) =>
      harness.tasks.create(tx, {
        tenantId: TENANT,
        kind: 'chat',
        goal: 'Check the statements',
        doneWhen: 'Checked',
        trigger: { kind: 'user' },
        owner: 'user',
        scope: { tools, connectors: [], mode: 'auto' },
        budget: {},
        agentId: session.agentId,
        sessionId: session.id,
        projectId: session.projectId,
      }),
    );
    const context = createStageContext(
      { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
      task,
      'work',
      1,
      [],
      new AbortController().signal,
      { add: () => {} },
    );
    const release = releaseGate({ db: harness.db, approvals }, context, session.agentId, {
      kind: 'hold',
      onHold: async () => {},
      onWaited: async () => {},
      onDecided: async () => {},
    });
    const pdfs = pdfTools({
      db: harness.db,
      files,
      passwords,
      toolsOf: async (tenantId, taskId) =>
        (await harness.tasks.get(tenantId, taskId))?.scope.tools ?? [],
    });
    const call = (name: string, input: Record<string, unknown>) =>
      runTool(
        pdfs.find((tool) => tool.name === name),
        name,
        input,
        toolContextOf(context, `call-${name}`, undefined, release),
      );
    const attach = async (name: string, bytes: Buffer) => {
      const path = `sessions/${session.id}/uploads/${name}`;
      await files.write(TENANT, session.projectId, path, bytes);
      return path;
    };
    return { session, task, call, attach };
  };

  const pending = async (session: Session): Promise<Approval | undefined> =>
    (await approvals.ofSession(TENANT, session.id)).find((each) => each.status === 'pending');

  const decide = (id: string, password?: string) =>
    decideApproval(
      { db: harness.db, files, approvals, chat, passwords },
      TENANT,
      id,
      password
        ? { decision: 'approve', once: true, password }
        : { decision: 'approve', once: true },
    );

  it('reads a PDF attached in the chat, page by page', async () => {
    const { call, attach } = await chatWith([]);
    const path = await attach('statement.pdf', pdfOf(['Opening balance 900.00', 'Total 4,210.00']));

    expect(await call('read_pdf', { path })).toEqual({
      ok: true,
      value: {
        path,
        pages: 2,
        text: [
          { page: 1, text: 'Opening balance 900.00' },
          { page: 2, text: 'Total 4,210.00' },
        ],
      },
    });
    expect(await call('read_pdf', { path, firstPage: 2 })).toMatchObject({
      ok: true,
      value: { text: [{ page: 2, text: 'Total 4,210.00' }] },
    });
  });

  it('reads whole pages, and says which are left when they don’t all fit in one result', async () => {
    const { call, attach } = await chatWith([]);
    const page = (letter: string) => letter.repeat(60_000);
    const path = await attach('ledger.pdf', pdfOf([page('A'), page('B'), page('C')]));
    /** The pages read, with the line breaks PDF.js puts between lines taken out. */
    const read = async (input: Record<string, unknown>) => {
      const output = await call('read_pdf', input);
      if (!output.ok) throw new Error(output.error);
      const { text, more } = z
        .object({
          text: z.array(
            z.object({ page: z.number(), text: z.string(), cut: z.boolean().optional() }),
          ),
          more: z.string().optional(),
        })
        .parse(output.value);
      return {
        text: text.map((each) => ({ ...each, text: each.text.replaceAll('\n', '') })),
        more,
      };
    };

    expect(await read({ path })).toEqual({
      text: [{ page: 1, text: page('A') }],
      more: 'Pages 2 to 3 are left: read them next.',
    });
    expect(await read({ path, firstPage: 2, lastPage: 2 })).toEqual({
      text: [{ page: 2, text: page('B') }],
    });

    const huge = await attach('huge.pdf', pdfOf(['Z'.repeat(120_000)]));
    const [cut] = (await read({ path: huge })).text;
    expect(cut).toMatchObject({ page: 1, cut: true });
    expect(cut?.text).toMatch(/^Z+$/);
  });

  it('reads only PDFs attached in its own chat without the files tools', async () => {
    const { session, call } = await chatWith([]);
    const other = await chatWith([]);
    const elsewhere = await other.attach('nov.pdf', pdfOf(['Another chat']));
    await files.write(TENANT, session.projectId, 'shared/plan.pdf', pdfOf(['Plan']));
    const climbing = `sessions/${session.id}/uploads/../../${other.session.id}/uploads/nov.pdf`;

    for (const path of [elsewhere, 'shared/plan.pdf', climbing]) {
      expect(await call('read_pdf', { path })).toEqual({
        ok: false,
        error: 'Only PDFs attached in this chat can be read here.',
      });
    }
    // A link in the chat's uploads, or the uploads folder itself a link, leads nowhere else.
    const uploads = join(files.root(session.projectId), 'sessions', session.id, 'uploads');
    await mkdir(uploads, { recursive: true });
    await symlink(
      join(files.root(session.projectId), 'shared', 'plan.pdf'),
      join(uploads, 'plan.pdf'),
    );
    const linkedChat = await chatWith([]);
    const linkedUploads = join(files.root(session.projectId), 'sessions', linkedChat.session.id);
    await mkdir(linkedUploads, { recursive: true });
    await symlink(join(files.root(session.projectId), 'shared'), join(linkedUploads, 'uploads'));
    for (const [each, path] of [
      [call, `sessions/${session.id}/uploads/plan.pdf`],
      [linkedChat.call, `sessions/${linkedChat.session.id}/uploads/plan.pdf`],
    ] as const) {
      expect(await each('read_pdf', { path })).toEqual({
        ok: false,
        error: 'Only PDFs attached in this chat can be read here.',
      });
    }

    const filesAgent = await chatWith(['files']);
    expect(await filesAgent.call('read_pdf', { path: 'shared/plan.pdf' })).toMatchObject({
      ok: true,
      value: { text: [{ page: 1, text: 'Plan' }] },
    });
  });

  it('unlocks a locked PDF with the password the user types on its card, which no model sees', async () => {
    const { session, task, call, attach } = await chatWith([]);
    const path = await attach('nov.pdf', LOCKED_PDF);
    expect(await call('read_pdf', { path })).toMatchObject({
      ok: true,
      value: { path, locked: true },
    });

    const held = call('unlock_pdf', { path });
    await expect.poll(() => pending(session)).toBeDefined();
    const card = await pending(session);
    if (!card) throw new Error('no card');
    expect(card.action).toMatchObject({ label: 'Unlock nov.pdf', once: true, unlock: { path } });

    await expect(decide(card.id)).rejects.toThrow('Type the PDF’s password to unlock it');
    await expect(decide(card.id, 'wrong')).rejects.toThrow('That password doesn’t open nov.pdf');
    expect((await pending(session))?.id).toBe(card.id);
    await decide(card.id, LOCKED_PASSWORD);
    expect(await held).toEqual({ ok: true, value: { unlocked: true, pages: 1 } });

    expect(await call('read_pdf', { path })).toMatchObject({
      ok: true,
      value: { text: [{ page: 1, text: 'Statement total 4,210.00' }] },
    });
    const stored = JSON.stringify([
      await approvals.ofSession(TENANT, session.id),
      await readJournal(harness.db, TENANT, task.id),
    ]);
    expect(stored).not.toContain(LOCKED_PASSWORD);

    // Kept for this chat only: the same statement in another chat is still locked.
    const other = await chatWith([]);
    const there = await other.attach('nov.pdf', LOCKED_PDF);
    expect(await other.call('read_pdf', { path: there })).toMatchObject({
      ok: true,
      value: { locked: true },
    });
  });

  it('keeps no password for a card the user cancelled as they typed it', async () => {
    const { session, call, attach } = await chatWith([]);
    const path = await attach('nov.pdf', LOCKED_PDF);
    const held = call('unlock_pdf', { path });
    await expect.poll(() => pending(session)).toBeDefined();
    const card = await pending(session);
    if (!card) throw new Error('no card');
    // Cancelled from another window while the password was being checked.
    const decideNow = approvals.decide.bind(approvals);
    vi.spyOn(approvals, 'decide').mockImplementationOnce(async (...args) => {
      await decideNow(TENANT, card.id, { decision: 'decline', once: true });
      return decideNow(...args);
    });

    await expect(decide(card.id, LOCKED_PASSWORD)).rejects.toThrow('Already decided');
    expect(await held).toMatchObject({ ok: false });
    expect(await call('read_pdf', { path })).toMatchObject({ ok: true, value: { locked: true } });
  });

  it('keeps a password another card in the chat was unlocked with, though this card was cancelled', async () => {
    const { session, call, attach } = await chatWith([]);
    const [october, november] = [
      await attach('october.pdf', LOCKED_PDF),
      await attach('november.pdf', LOCKED_PDF),
    ];
    const first = call('unlock_pdf', { path: october });
    await expect.poll(() => pending(session)).toBeDefined();
    const second = call('unlock_pdf', { path: november });
    await expect.poll(async () => (await approvals.ofSession(TENANT, session.id)).length).toBe(2);
    const [cancelled, unlocked] = await approvals.ofSession(TENANT, session.id);
    if (!cancelled || !unlocked) throw new Error('no cards');
    const decideNow = approvals.decide.bind(approvals);
    // As the first card's password is checked, the second is unlocked with the same one and the
    // first is cancelled from another window.
    vi.spyOn(approvals, 'decide').mockImplementationOnce(async (...args) => {
      await decide(unlocked.id, LOCKED_PASSWORD);
      await decideNow(TENANT, cancelled.id, { decision: 'decline', once: true });
      return decideNow(...args);
    });

    await expect(decide(cancelled.id, LOCKED_PASSWORD)).rejects.toThrow('Already decided');
    expect(await first).toMatchObject({ ok: false });
    expect(await second).toEqual({ ok: true, value: { unlocked: true, pages: 1 } });
    expect(await call('read_pdf', { path: november })).toMatchObject({
      ok: true,
      value: { text: [{ page: 1, text: 'Statement total 4,210.00' }] },
    });
  });

  it('logs nothing of what a PDF says', async () => {
    const { call, attach } = await chatWith([]);
    // An unknown operator in the page, which PDF.js warns about, quoting it.
    const path = await attach('odd.pdf', pdfOf(['Balance) ACCOUNT_4471 (due']));
    const logged = vi.spyOn(console, 'log');
    const warned = vi.spyOn(console, 'warn');
    try {
      await call('read_pdf', { path });
      const said = JSON.stringify([...logged.mock.calls, ...warned.mock.calls]);
      expect(said).not.toContain('ACCOUNT_4471');
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it('asks for no password for a PDF that isn’t locked', async () => {
    const { session, call, attach } = await chatWith([]);
    const path = await attach('oct-nov.pdf', pdfOf(['Open']));
    expect(await call('unlock_pdf', { path })).toEqual({
      ok: false,
      error: 'This PDF isn’t locked, or is unlocked already: read it with read_pdf.',
    });
    expect(await approvals.ofSession(TENANT, session.id)).toEqual([]);
  });
});
