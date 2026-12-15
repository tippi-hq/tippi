import { PlaybookTrigger } from '@dotkin/protocol';
import { z } from 'zod';
import type { PlaybookStore } from '../playbooks/playbook-store.js';
import { defineTool, type EngineTool } from './tool.js';

/**
 * `save_playbook` (PB-1): the agent turns a request for recurring work into a playbook. It is
 * saved switched off, so nothing runs until the user has reviewed it.
 */
export function playbookTools(store: Pick<PlaybookStore, 'create'>): EngineTool[] {
  return [
    defineTool({
      name: 'save_playbook',
      group: 'playbooks',
      description: [
        'Save recurring work as a playbook the user reviews, edits and switches on in Playbooks.',
        'First ask what should happen, when (and in which time zone), and what needs their approval before it goes out.',
        'Write the document in plain English Markdown: a short intro with any context, then the steps as a numbered list ("1. …").',
        'Start a step with "Checkpoint:" where the user should look before the run goes on, for example before anything is sent.',
      ].join(' '),
      input: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe('Short name, e.g. "Weekly GitHub summary"'),
        document: z.string().trim().min(1).max(50_000).describe('The playbook, in Markdown'),
        triggers: z
          .array(PlaybookTrigger)
          .max(10)
          .describe(
            'When it runs: {"kind":"schedule","cron":"0 9 * * 1","timeZone":"Europe/London"} (five-field cron), or {"kind":"event","connector":"gmail","event":"email.received"}. Empty: only when the user runs it.',
          ),
      }),
      label: ({ title }) => `Saving the playbook "${title}"`,
      async run(input, context) {
        if (!context.agentId) throw new Error('Only an agent can save a playbook');
        const playbook = await store.create(context.tenantId, {
          ...input,
          agentId: context.agentId,
          enabled: false,
        });
        return {
          saved: true,
          playbookId: playbook.id,
          steps: playbook.steps.length,
          note: 'Saved switched off. Ask the user to review it in Playbooks and switch it on.',
        };
      },
    }),
  ];
}
