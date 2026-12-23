// Fixed functions that run inside the page (Playwright serializes each one): they read what the checks need and
// nothing else. They must stay self-contained, with no imports at run time.
import type { CandidateTrace, ElementTrace } from '../contracts.ts';
import type { PageEvidence } from './detection.ts';

/** Fixed read-only evidence helper (element inspection uses pageElementsHelper).
 * It reads rendered text (capped before CDP transfer), title, two boolean signals, and the elements behind them.
 * No caller JS/selectors, form values, cookies, storage, fetch, or DOM writes.
 * innerText may internally materialize text before slicing; CDP output is bounded.
 */
export function pageEvidenceHelper(): Omit<PageEvidence, 'url' | 'status'> {
  const body = document.body;
  const raw = body?.innerText ?? '';
  // Only a password field the user can see makes a sign-in page: sites keep a closed sign-in dialog's form in the
  // document after signing in, and a hidden one must not hold every tool back.
  const passwords = [...document.querySelectorAll('input[type="password"]')].map(el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      el,
      counted:
        rect.width > 1 &&
        rect.height > 1 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        !el.closest('[hidden],[inert],[aria-hidden="true"]'),
    };
  });
  // Only a challenge the user can see counts. Sites load reCAPTCHA Enterprise on every page as an invisible badge
  // frame (size=invisible, visibility: hidden) that only scores the visitor: counting it
  // asked the user to solve a CAPTCHA nobody could see, again after every handback. A real challenge is a visible
  // checkbox or picture frame; the invisible kind shows one only when it asks.
  const challenges = [
    ...document.querySelectorAll(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [id="captcha"], .g-recaptcha, .h-captcha',
    ),
  ].map(el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const source = el.tagName === 'IFRAME' ? (el as HTMLIFrameElement).src : '';
    return {
      el,
      counted:
        // An ancestor's opacity: 0 or content-visibility hides it too.
        (typeof el.checkVisibility !== 'function' ||
          el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) &&
        rect.width >= 30 &&
        rect.height >= 30 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        style.visibility === 'visible' &&
        style.display !== 'none' &&
        Number(style.opacity) > 0 &&
        !/[?&#]size=invisible(?:&|$)/.test(source) &&
        el.getAttribute('data-size') !== 'invisible' &&
        !el.closest('.grecaptcha-badge,[hidden],[inert],[aria-hidden="true"]'),
    };
  });
  // What the checks read, for the takeover log: tag, id and class names, the attributes and styles above, and an
  // iframe's address without query values. Never text, form values or attributes beyond those.
  const name = (value: string) => /^[\w-]{1,64}$/.test(value);
  const element = (el: Element, own: boolean): ElementTrace => {
    const style = getComputedStyle(el);
    const flags = [
      ...(['hidden', 'inert'] as const).filter(flag => el.hasAttribute(flag)),
      ...(el.getAttribute('aria-hidden') === 'true' ? ['aria-hidden'] : []),
      ...(el.getAttribute('data-size') === 'invisible' ? ['data-size-invisible'] : []),
    ];
    const classes = [...el.classList].filter(name).slice(0, 8);
    let src: string | undefined;
    if (el.tagName === 'IFRAME')
      try {
        const url = new URL((el as HTMLIFrameElement).src);
        const keys = [...new Set(url.searchParams.keys())].filter(name).slice(0, 16);
        const size = url.searchParams.get('size');
        src = `${url.origin}${/^[\w/.-]{0,128}$/.test(url.pathname) ? url.pathname : '/'}${keys.length ? '?' : ''}${keys
          .map(key => (key === 'size' && size && name(size) ? `size=${size}` : key))
          .join('&')}`;
      } catch {
        /* no address */
      }
    const rect = own ? el.getBoundingClientRect() : undefined;
    return {
      tag: el.tagName.toLowerCase().slice(0, 32),
      ...(name(el.id) ? { id: el.id } : {}),
      ...(classes.length ? { classes } : {}),
      ...(src ? { src } : {}),
      ...(flags.length ? { flags } : {}),
      style: {
        visibility: style.visibility,
        display: style.display.slice(0, 32),
        opacity: style.opacity,
        ...(style.contentVisibility && style.contentVisibility !== 'visible'
          ? { contentVisibility: style.contentVisibility }
          : {}),
      },
      ...(rect
        ? { rect: [rect.left, rect.top, rect.width, rect.height].map(Math.round) as [number, number, number, number] }
        : {}),
    };
  };
  const candidates = (kind: CandidateTrace['kind'], found: { el: Element; counted: boolean }[]): CandidateTrace[] =>
    // The counted ones first: they are why the check fired.
    [...found.filter(item => item.counted), ...found.filter(item => !item.counted)].slice(0, 8).map(item => {
      const chain = [element(item.el, true)];
      for (let up = item.el.parentElement; up && up !== body && chain.length < 16; up = up.parentElement)
        chain.push(element(up, false));
      return { kind, counted: item.counted, chain };
    });
  return {
    title: document.title.slice(0, 1024),
    text: raw.slice(0, 65_536),
    password: passwords.some(item => item.counted),
    challenge: challenges.some(item => item.counted),
    candidates: [...candidates('challenge', challenges), ...candidates('password', passwords)],
  };
}

/** Fixed helper for browser.login: the visible, enabled sign-in fields of the document as [username, password]
 * (either may be null). The username is the text/email/tel field before the password field in its form, preferring
 * one that looks like a username or email; without a password field, the first such field that looks like one.
 * Reads no values. */
export function loginFieldsHelper(): [HTMLInputElement | null, HTMLInputElement | null] {
  const usable = (el: HTMLInputElement) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return (
      rect.width > 1 &&
      rect.height > 1 &&
      style.visibility !== 'hidden' &&
      style.display !== 'none' &&
      !el.disabled &&
      !el.readOnly &&
      !el.closest('[hidden],[inert],[aria-hidden="true"]')
    );
  };
  const inputs = [...document.querySelectorAll('input')].filter(usable);
  const passwords = inputs.filter(el => el.type === 'password');
  const password = passwords.find(el => !/new-password/i.test(el.autocomplete)) ?? passwords[0] ?? null;
  const textual = (el: HTMLInputElement) => ['text', 'email', 'tel', ''].includes(el.type);
  const userish = (el: HTMLInputElement) =>
    /username|email/i.test(el.autocomplete) ||
    el.type === 'email' ||
    /user|e-?mail|login|account|identifier|phone/i.test(
      `${el.name} ${el.id} ${el.getAttribute('aria-label') ?? ''} ${el.placeholder}`,
    );
  if (password) {
    const before = inputs.filter(
      el =>
        textual(el) &&
        (!password.form || el.form === password.form) &&
        el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    return [before.findLast(userish) ?? before.at(-1) ?? null, password];
  }
  return [inputs.find(el => textual(el) && userish(el)) ?? null, null];
}
/** Fixed helper: focus a sign-in field and select its text so typing replaces it. 'unselected': it has text that
 * could not be selected; 'unfocused': it did not take focus. Returns no value. */
export function focusFieldHelper(el: HTMLInputElement): 'empty' | 'selected' | 'unselected' | 'unfocused' {
  el.focus();
  if (document.activeElement !== el) return 'unfocused';
  if (!el.value) return 'empty';
  try {
    el.select();
    return 'selected';
  } catch {
    return 'unselected';
  }
}
