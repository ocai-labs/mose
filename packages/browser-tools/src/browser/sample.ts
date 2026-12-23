// A page sample rebuilt from what the needs-you detector recorded (DetectionEvidence): the elements it checked, with
// their ancestors' styles and boxes, and the phrase or path that fired. Loaded in Chrome, the sample gets the same
// verdict as the page did, so a wrong ask in the takeover log becomes a test (test/pages) without keeping the page.
import type { DetectionEvidence, ElementTrace } from '../contracts.ts';

export interface SampleExpectation {
  needsUser: 'captcha' | 'blocked' | 'login_required' | null;
  challenge?: boolean;
  password?: boolean;
  /** Known wrong today: the test expects the check to fail until the detector is fixed. */
  todo?: string;
}
export interface SampleInput {
  /** What the detector read; the rule and match are absent when it did not ask. */
  evidence: Partial<Pick<DetectionEvidence, 'rule' | 'match'>> & Pick<DetectionEvidence, 'candidates'>;
  /** The site, for the URL a host rule needs; other rules use fixture.test. */
  host?: string;
  status?: number;
  /** What a person decided the page really asked for. */
  expect: SampleExpectation;
  /** Where the sample came from, for the comment at its top. */
  note: string;
}

const TAGS = new Set(
  'div span section article aside header footer main nav form fieldset label p ul ol li a button dialog'.split(' '),
);
const html = (value: string) =>
  value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

function open(trace: ElementTrace, kind: 'challenge' | 'password', own: boolean): [string, string] {
  const { style } = trace;
  const css = [
    `visibility:${style.visibility}`,
    `display:${style.display}`,
    `opacity:${style.opacity}`,
    ...(style.contentVisibility ? [`content-visibility:${style.contentVisibility}`] : []),
    // The element's own box, where the page had it; fixed, so ancestors need not reproduce the layout.
    ...(own && trace.rect
      ? [
          `position:fixed;margin:0;border:0;padding:0;box-sizing:border-box`,
          `left:${trace.rect[0]}px;top:${trace.rect[1]}px;width:${trace.rect[2]}px;height:${trace.rect[3]}px`,
        ]
      : []),
  ].join(';');
  const flags = trace.flags ?? [];
  const attributes = [
    ...(trace.id ? [`id="${html(trace.id)}"`] : []),
    ...(trace.classes?.length ? [`class="${html(trace.classes.join(' '))}"`] : []),
    ...(flags.includes('hidden') ? ['hidden'] : []),
    ...(flags.includes('inert') ? ['inert'] : []),
    ...(flags.includes('aria-hidden') ? ['aria-hidden="true"'] : []),
    ...(flags.includes('data-size-invisible') ? ['data-size="invisible"'] : []),
    `style="${html(css)}"`,
  ];
  if (own && kind === 'password') return [`<input type="password" ${attributes.join(' ')}>`, ''];
  if (own && trace.tag === 'iframe')
    return [`<iframe title="sample" src="${html(trace.src ?? 'about:blank')}" ${attributes.join(' ')}>`, '</iframe>'];
  const tag = TAGS.has(trace.tag) ? trace.tag : 'div';
  return [`<${tag} ${attributes.join(' ')}>`, `</${tag}>`];
}

/** The sample's HTML; test/pages loads it at its <meta name="url"> and checks <meta name="expect">. */
export function sampleHtml({ evidence, host, status, expect, note }: SampleInput): string {
  const { rule, match } = evidence;
  const url =
    rule === 'host' && host
      ? `https://${host}/`
      : rule === 'path' && match
        ? `https://fixture.test/${encodeURIComponent(match)}/`
        : 'https://fixture.test/';
  const elements = evidence.candidates.map(candidate => {
    const tags = candidate.chain.map((trace, index) => open(trace, candidate.kind, index === 0));
    return `${tags
      .toReversed()
      .map(([start]) => start)
      .join('')}${tags.map(([, end]) => end).join('')}`;
  });
  const meta = [
    // Single-quoted, read back as JSON: JSON's own escapes keep a quote or markup out of the attribute.
    `<meta name="expect" content='${JSON.stringify(expect).replace(/[&'<>]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)}'>`,
    `<meta name="url" content="${html(url)}">`,
    ...(status ? [`<meta name="status" content="${status}">`] : []),
  ];
  return [
    '<!doctype html>',
    `<!-- ${note.replace(/--/g, '—')} -->`,
    `<html lang="en"><head>${meta.join('')}<title>Sample</title>`,
    '<style>body{margin:0;font:16px sans-serif}</style>',
    `</head><body>${rule === 'text' && match ? `<p>${html(match)}</p>` : ''}`,
    ...elements,
    '</body></html>',
    '',
  ].join('\n');
}
