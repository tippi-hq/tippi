import { describe, expect, it } from 'vitest';
import { classifyComposio, classifyMcp } from './classify.js';

describe('connector tool classification', () => {
  it('lets Composio tools read freely only with a read hint or verb and no write sign', () => {
    expect(classifyComposio('gmail', 'GMAIL_FETCH_EMAILS', [])).toEqual({
      changes: false,
      actionType: null,
    });
    expect(classifyComposio('notion', 'NOTION_QUERY_DATABASE', ['readOnlyHint'])).toEqual({
      changes: false,
      actionType: null,
    });
    expect(classifyComposio('gmail', 'GMAIL_SEND_EMAIL', ['important'])).toEqual({
      changes: true,
      actionType: 'email.send',
    });
    expect(classifyComposio('gmail', 'GMAIL_CREATE_EMAIL_DRAFT', [])).toEqual({
      changes: true,
      actionType: 'email.draft',
    });
    expect(classifyComposio('googlecalendar', 'GOOGLECALENDAR_CREATE_EVENT', [])).toEqual({
      changes: true,
      actionType: 'calendar.create',
    });
    expect(classifyComposio('github', 'GITHUB_GET_AND_DELETE_BRANCH', [])).toMatchObject({
      changes: true,
    });
    expect(classifyComposio('notion', 'NOTION_LIST_USERS', ['destructiveHint'])).toMatchObject({
      changes: true,
    });
  });

  it('treats unknown tools as external', () => {
    expect(classifyComposio('slack', 'SLACK_CONVERSATIONS_HISTORY', [])).toEqual({
      changes: true,
      actionType: 'message.conversations',
    });
  });

  it('trusts only readOnlyHint for MCP tools', () => {
    expect(classifyMcp('tracker', 'listIssues', undefined)).toEqual({
      changes: true,
      actionType: 'tracker.list',
    });
    expect(classifyMcp('tracker', 'list_issues', { readOnlyHint: true })).toEqual({
      changes: false,
      actionType: null,
    });
    expect(classifyMcp('tracker', 'delete-issue', { readOnlyHint: true })).toMatchObject({
      changes: true,
    });
  });
});
