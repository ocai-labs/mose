import { describe, expect, it } from 'vitest';
import { ClientMessageSchema, MAX_FILES, parseServerMessage, WireChatItemSchema } from '../src/index.ts';

describe('wire parsing', () => {
  it('passes an unknown message kind as unknown, not invalid', () => {
    expect(parseServerMessage({ t: 'future.thing', x: 1 })).toEqual({ ok: false, unknown: true });
  });
  it('rejects a known kind with a wrong shape', () => {
    const result = parseServerMessage({ t: 'chat.delta', id: 1 });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.unknown).toBe(false);
  });
  it('accepts a chat item of an unknown kind with only id and kind', () => {
    expect(WireChatItemSchema.safeParse({ id: 'a', kind: 'later' }).success).toBe(true);
    expect(WireChatItemSchema.safeParse({ id: 'a', kind: 'agent' }).success).toBe(false);
  });
});

describe('link previews', () => {
  it('asks with a requestId and a URL', () => {
    expect(ClientMessageSchema.safeParse({ t: 'link.preview', requestId: 'r1', url: 'https://a.com' }).success).toBe(
      true,
    );
    expect(ClientMessageSchema.safeParse({ t: 'link.preview', url: 'https://a.com' }).success).toBe(false);
  });
  it('answers with the card or an error, echoing the requestId', () => {
    const preview = {
      url: 'https://a.com/post',
      title: 'A post',
      description: 'About it',
      image: 'https://a.com/card.png',
      imagePath: `/api/link/image/${'a'.repeat(32)}`,
      imageAlt: 'A blue card',
      site: 'A',
    };
    expect(parseServerMessage({ t: 'link.result', requestId: 'r1', preview })).toEqual({
      ok: true,
      message: { t: 'link.result', requestId: 'r1', preview },
    });
    expect(
      parseServerMessage({ t: 'link.result', requestId: 'r2', error: { code: 'busy', message: 'Try again' } }).ok,
    ).toBe(true);
    // A card needs its URL and title.
    expect(parseServerMessage({ t: 'link.result', requestId: 'r3', preview: { url: 'https://a.com' } }).ok).toBe(false);
  });
});

describe('files on a message', () => {
  const file = { path: '/work/uploads/2026-12-07/1-plan.pdf', name: 'plan.pdf', kind: 'pdf', size: 10 };
  const folder = { path: '/work/uploads/2026-12-07/2-letter', name: 'letter', kind: 'folder', files: 3 };
  it('carries uploads by reference on chat.send and topic.create, with or without words', () => {
    for (const message of [
      { t: 'chat.send', text: 'Here it is', files: [file, folder], requestId: 's1' },
      { t: 'chat.send', text: '', files: [file] },
      { t: 'topic.create', text: '', files: [folder], requestId: 'c1' },
    ])
      expect(ClientMessageSchema.safeParse(message).success, JSON.stringify(message)).toBe(true);
  });
  it('takes at most MAX_FILES, each with a path, a name and a kind', () => {
    const send = (files: unknown[]) => ClientMessageSchema.safeParse({ t: 'chat.send', text: 'x', files }).success;
    expect(send(Array(MAX_FILES).fill(file))).toBe(true);
    expect(send(Array(MAX_FILES + 1).fill(file))).toBe(false);
    expect(send([{ name: 'plan.pdf', kind: 'pdf' }])).toBe(false);
  });
  it('keeps them on the user message', () => {
    const item = { id: 'u1', kind: 'user', text: '', at: '2026-12-07T10:00:00Z', files: [file, folder] };
    expect(WireChatItemSchema.safeParse(item).success).toBe(true);
    expect(WireChatItemSchema.safeParse({ ...item, files: [{ name: 'plan.pdf' }] }).success).toBe(false);
  });
});
