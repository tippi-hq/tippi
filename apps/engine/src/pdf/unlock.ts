import { basename } from 'node:path';
import type { Approval, DecideApproval } from '@tippi/protocol';
import { ApprovalError, type Approvals } from '../chat/approvals.js';
import type { ChatStore } from '../chat/chat-store.js';
import type { Db } from '../db/database.js';
import type { ProjectFiles } from '../projects/files.js';
import { placeOf, readAt } from '../tools/files.js';
import { openPdf } from './pdf.js';
import type { PdfPasswords } from './tools.js';

export interface UnlockDeps {
  db: Db;
  files: ProjectFiles;
  approvals: Approvals;
  chat: Pick<ChatStore, 'getSession'>;
  passwords: PdfPasswords;
}

/**
 * Decide an approval. An unlock card is approved only with the password that opens its PDF, which
 * is then kept for the chat: a wrong one leaves the card waiting, and the user tries again.
 */
export async function decideApproval(
  deps: UnlockDeps,
  tenantId: string,
  id: string,
  { password, ...answer }: DecideApproval,
): Promise<Approval> {
  const approval = await deps.approvals.get(tenantId, id);
  const unlock = approval?.action.unlock;
  if (approval?.status === 'pending' && unlock && answer.decision === 'approve') {
    if (!password) throw new ApprovalError('Type the PDF’s password to unlock it', 'invalid');
    const session = await deps.chat.getSession(tenantId, approval.sessionId);
    if (!session) throw new ApprovalError('Not found', 'not-found');
    const bytes = await readAt(deps.files, await placeOf(deps.db, session.projectId, unlock.path));
    const pdf = await openPdf(bytes, [password]);
    if (!pdf) {
      throw new ApprovalError(`That password doesn’t open ${basename(unlock.path)}`, 'invalid');
    }
    await pdf.close();
    // Kept only if the card is approved: not if the user cancelled it meanwhile, or it expired.
    return deps.passwords.trying(approval.sessionId, password, () =>
      deps.approvals.decide(tenantId, id, answer),
    );
  }
  return deps.approvals.decide(tenantId, id, answer);
}
