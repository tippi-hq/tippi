import { mkdir, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { type BrowsersLine, FINAL_TASK_STATES } from '@tippi/protocol';
import { ApprovalError, type Approvals } from '../chat/approvals.js';
import type { ChatStore } from '../chat/chat-store.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import { addedFolders } from '../projects/added-folders.js';
import type { ProjectFiles } from '../projects/files.js';
import type { TaskStore } from '../tasks/task-store.js';
import type { EngineTool, ToolContext } from '../tools/tool.js';
import { Browsers } from './browsers.js';
import { ChromeInstall, type ChromeSystem } from './chrome.js';
import { linuxChrome } from './chrome-linux.js';
import { macChrome } from './chrome-mac.js';
import { windowsChrome } from './chrome-windows.js';
import { launchChrome } from './launch.js';
import { browserTools, within } from './tools.js';
import { copyForUpload } from './transfers.js';

const UPDATE_CHECK_MS = 24 * 60 * 60_000;

const SYSTEM: ChromeSystem =
  process.platform === 'darwin'
    ? macChrome
    : process.platform === 'win32'
      ? windowsChrome
      : linuxChrome;

export interface BrowserSetupDeps {
  /** tippi's own folder, where Chrome copies and profiles live. */
  home: string;
  /** The browser runs on this computer, whose one tenant is the install's. */
  tenantId: string;
  db: Db;
  clock: Clock;
  events: EngineEvents;
  chat: ChatStore;
  approvals: Approvals;
  tasks: TaskStore;
  files: ProjectFiles;
}

export interface BrowserSetup {
  chrome: ChromeInstall;
  browsers: Browsers;
  tools: EngineTool[];
  /** Find Chrome, end handovers a restart cut short, and check daily for a newer download. */
  start(): Promise<void>;
  /** Tell the app's menu which projects' browsers run, now and on every change. */
  toShell(deliver: (line: BrowsersLine) => void): void;
  close(): Promise<void>;
}

/** The agents' browser on this computer (TP-301), wired to approvals, tasks and the chat. */
export function createBrowserSetup(deps: BrowserSetupDeps): BrowserSetup {
  const { tenantId, events, approvals } = deps;
  let updateCheck: NodeJS.Timeout | undefined;
  const chrome = new ChromeInstall({
    dir: join(deps.home, 'browser', 'chrome'),
    system: SYSTEM,
    clock: deps.clock,
    onChange: (setup) => {
      events.emit({ tenantId, event: { type: 'browser.setup', setup } });
      if (setup.state === 'ready') void answerInstalls();
    },
  });
  /** A question that answered itself, such as a handover the page moved past: for that call only. */
  const settle = (approvalId: string) => {
    approvals.decide(tenantId, approvalId, { decision: 'approve', once: true }).catch((error) => {
      // Answered meanwhile, by the user or because the task ended: nothing is left to end.
      if (error instanceof ApprovalError) return;
      log.error('browser.question_end_failed', error, { approvalId });
    });
  };
  /** Chrome is there, whoever got it: no chat has to ask for it any more. */
  const answerInstalls = async () => {
    try {
      for (const { id } of await approvals.pendingOf(tenantId, 'install')) settle(id);
    } catch (error) {
      log.error('browser.installs_unanswered', error);
    }
  };
  /** Copies of files being uploaded, per tab: Chrome reads them when the page sends them. */
  const uploads = join(deps.home, 'browser', 'uploads');
  const removeUploads = (tabId: string) =>
    rm(join(uploads, tabId), { recursive: true, force: true });
  const browsers = new Browsers({
    chrome,
    launch: launchChrome,
    profiles: join(deps.home, 'browser', 'profiles'),
    downloads: (projectId) => downloadsIn(deps.files.root(projectId)),
    clock: deps.clock,
    onState: (browser) => events.emit({ tenantId, event: { type: 'browser', browser } }),
    onHandoverDone: settle,
    onTabClosed: (tabId) => {
      // Not the error, whose message has the file's name.
      removeUploads(tabId).catch(() => log.warn('browser.uploads_remove_failed', { tabId }));
    },
    isWorking: (sessionId) => deps.tasks.isWorking(tenantId, sessionId),
  });

  const announced = new Set<string>();
  const announceDownload = async (context: ToolContext) => {
    const { sessionId } = context;
    if (!sessionId || announced.has(context.taskId)) return;
    announced.add(context.taskId);
    await transaction(deps.db, (tx) =>
      deps.chat.insertMessage(tx, {
        tenantId: context.tenantId,
        sessionId,
        author: 'agent',
        agentId: context.agentId,
        taskId: null,
        replyTo: null,
        content:
          SYSTEM.get.kind === 'install'
            ? 'I need a browser for this. Installing Google Chrome on this PC first, it is a one-time step.'
            : 'I need a browser for this. Downloading Chrome first, it is a one-time step.',
        attachments: [],
        status: 'complete',
        parts: [{ type: 'chrome-download' }],
      }),
    );
  };

  /** A project path, or an absolute path in a folder the project added: a copy of it. */
  const uploadable = async (where: { projectId: string; tabId: string }, path: string) => {
    const { projectId, tabId } = where;
    const roots = isAbsolute(path)
      ? (await addedFolders(deps.db, projectId)).map((folder) => folder.path)
      : [deps.files.root(projectId)];
    const full = isAbsolute(path) ? path : deps.files.resolve(projectId, path);
    for (const root of roots) {
      const real = await within(root, full);
      if (!real) continue;
      const copy = await copyForUpload(real, join(uploads, tabId));
      if (await browsers.isOpen(projectId, tabId)) return copy;
      await removeUploads(tabId);
      throw new Error('The tab was closed while the file was being read');
    }
    throw new Error(`${path} isn’t a file in this project’s folders`);
  };

  events.subscribe(({ event }) => {
    const handover = event.type === 'approval' ? event.approval.action.handover : undefined;
    if (event.type === 'approval' && handover) {
      if (event.approval.status === 'pending') browsers.handOver(handover.tabId, event.approval.id);
      else browsers.handBack(event.approval.id);
    }
    if (event.type === 'task' && FINAL_TASK_STATES.includes(event.task.state)) {
      void browsers.taskEnded(event.task);
    }
    if (event.type === 'message') browsers.touch(event.message.sessionId);
    if (event.type === 'session.deleted') {
      void browsers.closeTabs((tab) => tab.sessionId === event.sessionId);
    }
    if (event.type === 'session') {
      // Moved to another project, whose browser it uses from now on.
      const { id, projectId } = event.session;
      void browsers.closeTabs((tab, openIn) => tab.sessionId === id && openIn !== projectId);
    }
  });

  return {
    chrome,
    browsers,
    tools: browserTools({
      browsers,
      chrome,
      announceDownload,
      ...(SYSTEM.get.kind === 'install' && {
        toInstall: async () => {
          const { state, blocked } = await chrome.refresh();
          // Blocked by a policy, it isn't offered; on its way already, it was asked for.
          return state === 'ready' || state === 'downloading' || blocked ? undefined : 'chrome';
        },
      }),
      uploadable,
    }),
    start: async () => {
      // The browser didn't outlive the engine: a handover it had is over, an upload it had gone.
      for (const { id } of await approvals.pendingOf(tenantId, 'handover')) settle(id);
      await rm(uploads, { recursive: true, force: true });
      await chrome.removeLeftovers();
      const check = () =>
        chrome
          .checkForUpdate()
          .catch((error: unknown) =>
            log.warn('browser.update_check_failed', { error: String(error) }),
          );
      void check();
      updateCheck = setInterval(check, UPDATE_CHECK_MS);
      updateCheck.unref();
    },
    toShell: (deliver) => {
      let sent = '';
      const send = async () => {
        const running = browsers.running();
        const rows =
          running.length === 0
            ? []
            : await deps.db.kysely
                .selectFrom('projects')
                .select(['id', 'name'])
                .where('id', 'in', running)
                .orderBy('name')
                .execute();
        const line: BrowsersLine = {
          event: 'browsers',
          projects: rows.map((row) => ({ projectId: row.id, name: row.name })),
        };
        const text = JSON.stringify(line);
        if (text === sent) return;
        sent = text;
        deliver(line);
      };
      events.subscribe(({ event }) => {
        if (event.type !== 'browser') return;
        send().catch((error: unknown) => log.error('browser.menu_line_failed', error));
      });
    },
    close: async () => {
      clearInterval(updateCheck);
      chrome.cancel();
      await browsers.close();
    },
  };
}

/** A project's Downloads folder, made if missing, by its real path inside the project. */
export async function downloadsIn(root: string): Promise<string> {
  const folder = join(root, 'Downloads');
  await mkdir(folder, { recursive: true });
  // The engine isn't sandboxed: a link a project command put there mustn't lead out.
  const real = await within(root, folder);
  if (!real) throw new Error('The project’s Downloads folder leads outside it');
  return real;
}
