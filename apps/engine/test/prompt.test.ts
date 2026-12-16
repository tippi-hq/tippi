import type { Message, Session } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { transcript } from '../src/chat/cli-reply.js';
import { type ConversationDeps, conversation, withoutImages } from '../src/chat/prompt.js';

const SESSION: Session = {
  id: '01M9X77ST2TPEE8NYBYXEC5VQW',
  workspaceId: '01M9WD39CRTSBHD1VZ6EGBJGFW',
  agentId: '01M9WD39CRTSBHD1VZ6EGBJGFX',
  title: 'Chat',
  createdAt: 1,
  updatedAt: 1,
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function userMessage(attachments: Message['attachments']): Message {
  return {
    id: '01M9X9PCBF0A3H1PKKWCM3GJA4',
    sessionId: SESSION.id,
    author: 'user',
    agentId: null,
    taskId: null,
    replyTo: null,
    content: 'What is in these files?',
    parts: [],
    attachments,
    status: 'complete',
    createdAt: 2,
    updatedAt: 2,
  };
}

const files: Record<string, Buffer> = {
  'uploads/notes.txt': Buffer.from('codename HERON'),
  'uploads/swatch.png': PNG,
};
const deps: ConversationDeps = {
  chat: { history: async () => [], getSession: async () => SESSION },
  files: {
    read: async (_workspaceId, path) => {
      const file = files[path];
      if (!file) throw new Error(`missing ${path}`);
      return file;
    },
  },
};

describe('attachments in the conversation (CHAT-3)', () => {
  const message = userMessage([
    { name: 'notes.txt', path: 'uploads/notes.txt', mediaType: 'text/plain', size: 14 },
    { name: 'swatch.png', path: 'uploads/swatch.png', mediaType: 'image/png', size: 4 },
    { name: 'report.pdf', path: 'uploads/report.pdf', mediaType: 'application/pdf', size: 9 },
  ]);

  it('inlines text, sends images as images, and names everything else', async () => {
    const [user] = await conversation(deps, 'tenant', message);
    expect(user?.role).toBe('user');
    const parts = Array.isArray(user?.content) ? user.content : [];
    expect(parts.map((part) => part.type)).toEqual(['text', 'text', 'text', 'image', 'text']);
    expect(JSON.stringify(parts[1])).toContain('codename HERON');
    expect(parts[3]).toEqual({ type: 'image', image: PNG, mediaType: 'image/png' });
    expect(JSON.stringify(parts[4])).toContain('[Attached file: uploads/report.pdf');
  });

  it('keeps an image’s name but not its bytes for text-only models', async () => {
    const [user] = withoutImages(await conversation(deps, 'tenant', message));
    const parts = Array.isArray(user?.content) ? user.content : [];
    expect(parts.some((part) => part.type === 'image')).toBe(false);
    expect(JSON.stringify(parts)).toContain('[Attached file: uploads/swatch.png');
  });

  it('hands images to CLI agents as image blocks after the transcript', async () => {
    const blocks = transcript('Be brief.', await conversation(deps, 'tenant', message));
    expect(blocks.map((block) => block.type)).toEqual(['text', 'image']);
    expect(blocks[1]).toEqual({
      type: 'image',
      data: PNG.toString('base64'),
      mimeType: 'image/png',
    });
  });
});
