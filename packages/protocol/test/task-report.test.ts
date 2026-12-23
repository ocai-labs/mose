import { describe, expect, it } from 'vitest';
import { type TaskReport, WireChatItemSchema } from '../src/index.ts';

const card = (report?: unknown) => ({
  id: 't1',
  kind: 'tool',
  tool: 'browser_task',
  done: true,
  success: true,
  presentation: { title: 'Browse the web', status: 'done', ...(report ? { report } : {}) },
});

const report: TaskReport = {
  taskId: 'task-1',
  kind: 'browser',
  status: 'done',
  findings: [{ id: 'f1', fact: 'Opens at 9:00', url: 'https://a.test/hours' }],
  finalUrl: 'https://a.test/hours',
};

describe('task reports', () => {
  it('rides on a step card, and a card without one stays valid', () => {
    expect(WireChatItemSchema.safeParse(card(report)).success).toBe(true);
    expect(WireChatItemSchema.safeParse(card()).success).toBe(true);
  });

  it('needs its fixed fields and a known status', () => {
    expect(WireChatItemSchema.safeParse(card({ ...report, findings: undefined })).success).toBe(false);
    expect(WireChatItemSchema.safeParse(card({ ...report, status: 'later' })).success).toBe(false);
    expect(WireChatItemSchema.safeParse(card({ ...report, findings: [{ id: 'f1', fact: 'x' }] })).success).toBe(false);
  });
});
