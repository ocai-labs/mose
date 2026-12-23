// A reply's pictures, recordings, videos and files as messages of their own in its group: in place, 4px
// apart, the corners where two touch 6px.
import { describe, expect, it } from 'vitest';
import { groupCorners } from '@/components/chat-view/reply-media.tsx';
import { splitReplyMedia } from '@/lib/chat/reply-media.ts';
import { agent, renderMessages, user } from './helpers.tsx';

describe('splitReplyMedia', () => {
  it('keeps a reply without media as it is', () => {
    expect(splitReplyMedia('Hello\n\nworld', true)).toEqual([{ kind: 'text', text: 'Hello\n\nworld' }]);
    expect(splitReplyMedia('', true)).toEqual([]);
  });

  it('cuts the text at a line of pictures, in place, pictures on lines next to each other one row', () => {
    expect(
      splitReplyMedia('Here:\n![red](/work/a.png) ![blue](/work/b.png)\n\n![green](https://x.co/c.jpg)\nDone.', true),
    ).toEqual([
      { kind: 'text', text: 'Here:' },
      {
        kind: 'images',
        images: [
          { src: '/work/a.png', alt: 'red' },
          { src: '/work/b.png', alt: 'blue' },
          { src: 'https://x.co/c.jpg', alt: 'green' },
        ],
      },
      { kind: 'text', text: 'Done.' },
    ]);
  });

  it('makes a recording, a video and a workspace file messages of their own', () => {
    expect(
      splitReplyMedia(
        '![beep](/work/a.mp3)\n[clip](/work/b.mp4)\n[Report](/work/out/report.pdf)\n[x](/work/c.png)',
        true,
      ),
    ).toEqual([
      { kind: 'audio', media: { src: '/work/a.mp3', alt: 'beep' } },
      { kind: 'video', media: { src: '/work/b.mp4', alt: 'clip' } },
      { kind: 'file', path: '/work/out/report.pdf', label: 'Report' },
      { kind: 'images', images: [{ src: '/work/c.png', alt: 'x' }] },
    ]);
  });

  it('leaves pictures and links inside sentences, web links, other paths and code where they are', () => {
    for (const text of [
      'See ![a](/work/a.png) here',
      '[site](https://example.com)',
      '[secret](/etc/passwd)',
      '```\n![a](/work/a.png)\n```',
    ])
      expect(splitReplyMedia(text, true)).toEqual([{ kind: 'text', text }]);
  });

  it('hides a last line still arriving that may become a picture or a file', () => {
    expect(splitReplyMedia('Here:\n![red](/work/a.p', false)).toEqual([{ kind: 'text', text: 'Here:' }]);
    expect(splitReplyMedia('Here:\n![red](/work/a.png)\nMore', false)).toEqual([
      { kind: 'text', text: 'Here:' },
      { kind: 'images', images: [{ src: '/work/a.png', alt: 'red' }] },
      { kind: 'text', text: 'More' },
    ]);
  });
});

describe('a reply group', () => {
  it('gives the first, middle and last messages of a group their own corners, and one alone its full ones', () => {
    expect(groupCorners(0, 1)).toBe('rounded-[22px]');
    expect(groupCorners(0, 3)).toBe('rounded-[22px] rounded-bl-[6px]');
    expect(groupCorners(1, 3)).toBe('rounded-[22px] rounded-tl-[6px] rounded-bl-[6px]');
    expect(groupCorners(2, 3)).toBe('rounded-[22px] rounded-tl-[6px]');
  });

  it('draws the words, the pictures and the file as messages 4px apart, the link card among them', () => {
    const html = renderMessages(undefined, [
      user('u1', 'make two'),
      agent(
        'a1',
        'Pictures:\n![red](https://x.co/a.png) ![blue](/work/b.png)\n[Notes](/work/notes.txt)\nhttps://example.com',
        {
          phase: 'final_answer',
          done: true,
        },
      ),
    ]);
    expect(html).toContain('flex flex-col gap-1');
    expect(html).toContain('data-slot="reply-images"');
    // A web picture waits for a click: loading it would tell its site what its address says.
    expect(html).not.toMatch(/<img[^>]*x\.co/);
    expect(html).toMatch(/<img[^>]*src="\/api\/work\/file\?path=%2Fwork%2Fb\.png"/);
    expect(html).toContain('title="https://x.co/a.png"');
    expect(html).toContain('size-[171px]');
    expect(html).toContain('data-slot="reply-file"');
    expect(html).toContain('>Notes<');
    expect(html).toContain('data-slot="link-message"');
    // The words first (bottom left tucked), the link card last (top left tucked).
    expect(html).toMatch(/rounded-\[22px\] rounded-bl-\[6px\][^"]*"><div[^>]*markdown-message/);
    expect(html).toMatch(/data-slot="link-message" class="[^"]*rounded-tl-\[6px\]/);
  });
});
