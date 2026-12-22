import { mkdtempSync } from 'node:fs';
import { mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Approval, Session } from '@tippi/protocol';
import { decode } from 'jpeg-js';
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
import { LOCKED_PASSWORD, LOCKED_PDF, type Picture, pdfOf, scannedPdf } from './pdfs.js';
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
    files = new ProjectFiles(dir);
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
      await files.write(session.projectId, path, bytes);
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

  /** What read_pdf returned: each page's text and note, and which corner of its picture is red. */
  const readScan = async (
    { call, attach }: Awaited<ReturnType<typeof chatWith>>,
    bytes: Buffer,
    input: Record<string, unknown> = {},
  ) => {
    const output = await call('read_pdf', { path: await attach('scan.pdf', bytes), ...input });
    if (!output.ok) throw new Error(output.error);
    const { text, more, pageImages } = z
      .object({
        text: z.array(
          z.object({ page: z.number(), text: z.string(), note: z.string().optional() }),
        ),
        more: z.string().optional(),
        pageImages: z.array(z.object({ page: z.number(), data: z.string() })).default([]),
      })
      .parse(output.value);
    const images = pageImages.map(({ page, data }) => {
      const { width, height, data: pixels } = decode(Buffer.from(data, 'base64'));
      const isRed = (x: number, y: number) =>
        (pixels[(Math.floor(y * height) * width + Math.floor(x * width)) * 4 + 1] ?? 255) < 128;
      const corners = { topLeft: [0.2, 0.2], topRight: [0.8, 0.2], bottomLeft: [0.2, 0.8] };
      const red = Object.entries(corners)
        .filter(([, [x = 0, y = 0]]) => isRed(x, y))
        .map(([corner]) => corner);
      return { page, wide: width > height, red };
    });
    return { text, more, images };
  };

  /** Fills its page, red in its top left quarter. */
  const SCAN: Picture = {
    matrix: '200 0 0 100 0 0',
    rows: [
      ...Array<string>(20).fill('r'.repeat(40) + 'w'.repeat(40)),
      ...Array<string>(20).fill('w'.repeat(80)),
    ],
  };

  it('reads text pages as text and scanned pages as images (TP-311)', async () => {
    const { text, images } = await readScan(
      await chatWith([]),
      scannedPdf([
        { pictures: [], text: 'Opening balance' },
        { pictures: [SCAN] },
        { pictures: [SCAN], text: 'Page 3' },
        { pictures: [SCAN], text: 'i'.repeat(250) },
      ]),
    );
    expect(text).toEqual([
      { page: 1, text: 'Opening balance' },
      { page: 2, text: '', note: expect.stringContaining('sent as an image') },
      // A stamp or a footer isn't the page's text: the picture is shown too.
      { page: 3, text: 'Page 3', note: expect.stringContaining('sent as an image') },
      { page: 4, text: 'i'.repeat(250) },
    ]);
    expect(images).toEqual([
      { page: 2, wide: true, red: ['topLeft'] },
      { page: 3, wide: true, red: ['topLeft'] },
    ]);
  });

  it('shows a scanned page upright and whole, however its pictures are placed (TP-311)', async () => {
    const turned = { ...SCAN, matrix: '0 100 -200 0 200 0' };
    const strip = (rows: string[], matrix: string): Picture => ({ rows, matrix });
    const { images } = await readScan(
      await chatWith([]),
      scannedPdf([
        { pictures: [SCAN], rotate: 90 },
        { pictures: [turned] },
        {
          pictures: [
            strip(SCAN.rows.slice(0, 20), '200 0 0 50 0 50'),
            strip(SCAN.rows.slice(0, 20), '200 0 0 50 0 0'),
          ],
        },
      ]),
    );
    expect(images).toEqual([
      { page: 1, wide: false, red: ['topRight'] },
      { page: 2, wide: true, red: ['bottomLeft'] },
      { page: 3, wide: true, red: ['topLeft', 'bottomLeft'] },
    ]);
  });

  it('draws stencils in their color, as scanners that split off a page’s text make (TP-311)', async () => {
    const stencil = { rows: [], matrix: '100 0 0 50 0 50' };
    const { images } = await readScan(
      await chatWith([]),
      scannedPdf([
        { pictures: [SCAN, { ...stencil, stencil: '1 1 1' }] },
        {
          pictures: [
            { ...SCAN, rows: ['w'] },
            { ...stencil, stencil: '1 0 0' },
          ],
        },
      ]),
    );
    expect(images.map(({ red }) => red)).toEqual([[], ['topLeft']]);
  });

  it('shows a picture beside a caption, and says what it may leave out (TP-311)', async () => {
    const { text, images } = await readScan(
      await chatWith([]),
      scannedPdf([{ pictures: [{ ...SCAN, matrix: '80 0 0 80 100 10' }], text: 'Receipt 1' }]),
    );
    expect(images).toHaveLength(1);
    expect(text).toEqual([
      { page: 1, text: 'Receipt 1', note: expect.stringContaining('drawn as shapes') },
    ]);
  });

  // Drawing this much takes a few seconds, and many more on a busy machine: the next test too.
  it('draws every layer of a sharp scan split into several (TP-311)', async () => {
    const layer = { matrix: SCAN.matrix, rows: [], stencil: '1 1 1', side: 2400 };
    const top = { ...layer, matrix: '100 0 0 50 0 50', stencil: '1 0 0' };
    const { text, images } = await readScan(
      await chatWith([]),
      scannedPdf([{ pictures: [layer, layer, layer, layer, top] }]),
    );
    expect(images.map(({ red }) => red)).toEqual([['topLeft']]);
    expect(text[0]?.note).not.toContain('couldn’t be read');
  }, 60_000);

  it('stops drawing a page that paints too much, and says so (TP-311)', async () => {
    const dense = { matrix: SCAN.matrix, rows: [], stencil: '0 0 0', side: 6000 };
    const { text, images } = await readScan(
      await chatWith([]),
      scannedPdf([{ pictures: [dense], repeat: 500 }]),
    );
    expect(images).toHaveLength(1);
    expect(text[0]?.note).toContain('Part of this page couldn’t be read');
  }, 60_000);

  it('won’t draw a page whose pictures would fill the memory (TP-311)', async () => {
    // Each decodes to 36 million pixels.
    const huge = { matrix: SCAN.matrix, rows: [], stencil: '0 0 0', side: 6000 };
    const { text, images } = await readScan(
      await chatWith([]),
      scannedPdf([{ pictures: [huge, huge, huge] }, { pictures: [SCAN] }]),
    );
    expect(text[0]?.note).toContain('image couldn’t be read');
    expect(images.map(({ page }) => page)).toEqual([2]);
  });

  it('says which pages it couldn’t read, and reads the rest (TP-311)', async () => {
    const damaged = { ...SCAN, damaged: true };
    const { text, images } = await readScan(
      await chatWith([]),
      scannedPdf([
        { pictures: [damaged] },
        { pictures: [] },
        { pictures: [SCAN, { ...damaged, matrix: '100 0 0 50 100 0' }] },
      ]),
    );
    expect(text).toEqual([
      { page: 1, text: '', note: expect.stringContaining('image couldn’t be read') },
      { page: 2, text: '', note: expect.stringContaining('No text or image') },
      { page: 3, text: '', note: expect.stringContaining('Part of this page couldn’t be read') },
    ]);
    expect(images.map(({ page }) => page)).toEqual([3]);
  });

  it('sends a few scanned pages at a time, and says which are left (TP-311)', async () => {
    const pdf = scannedPdf(Array(10).fill({ pictures: [SCAN] }));
    const first = await readScan(await chatWith([]), pdf);
    expect(first.images).toHaveLength(8);
    expect(first.more).toBe('Pages 9 to 10 are left: read them next.');
    const rest = await readScan(await chatWith([]), pdf, { firstPage: 9 });
    expect(rest.images.map(({ page }) => page)).toEqual([9, 10]);
    expect(rest.more).toBeUndefined();
  });

  it('reads only PDFs attached in its own chat without the files tools', async () => {
    const { session, call } = await chatWith([]);
    const other = await chatWith([]);
    const elsewhere = await other.attach('nov.pdf', pdfOf(['Another chat']));
    await files.write(session.projectId, 'shared/plan.pdf', pdfOf(['Plan']));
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
