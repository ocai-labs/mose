import type { WorkspaceAsset } from '@mose/protocol';
import DOMPurify from 'dompurify';
import { type DefaultTreeAdapterMap, defaultTreeAdapter, parse, serialize, html as spec } from 'parse5';
import { t } from '@/lib/i18n.ts';
import { folderOf, WORKSPACE_ROOT, workspaceReference } from '@/lib/markdown/resource.ts';

/** A workspace file read through the host (asset.get), and one written back (asset.save). */
export type RequestArtifactAsset = (path: string) => Promise<WorkspaceAsset>;
export type SaveArtifactAsset = (path: string, content: string, version: string) => Promise<WorkspaceAsset>;
export interface ArtifactPage {
  title: string;
  html: string;
  texts: string[];
}
/** An HTML file from the workspace, shown as one scrollable document. Presentations use decks (deck.ts) instead. */
export interface ParsedArtifact {
  source: string;
  page: ArtifactPage;
  title: string;
}

/** Elements whose text is not page text to edit (code, styles, controls, pictures, raw text). */
const skipText = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'textarea',
  'select',
  'option',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'plaintext',
]);
/** MathML elements whose text is HTML content, where a <span> around it stays a <span>. */
const mathText = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);
const textMarker = 'data-artifact-text';
const preservedAttributes = 'data-pa-inert-attributes';
const stylesheetMarker = 'data-pa-inert-stylesheet';
type HtmlNode = DefaultTreeAdapterMap['node'];
type HtmlParent = DefaultTreeAdapterMap['parentNode'];
type HtmlChild = DefaultTreeAdapterMap['childNode'];
type HtmlElement = DefaultTreeAdapterMap['element'];
type HtmlTemplate = DefaultTreeAdapterMap['template'];
type HtmlText = DefaultTreeAdapterMap['textNode'];
type HtmlDocument = DefaultTreeAdapterMap['document'];

const isElement = (node: HtmlNode): node is HtmlElement => 'tagName' in node;
/** An HTML <template>, whose children live in its content fragment (a <template> inside SVG has none). */
const templateContent = (node: HtmlElement) =>
  node.tagName === 'template' && node.namespaceURI === spec.NS.HTML ? (node as HtmlTemplate).content : undefined;

/** `children` moved under `parent`, which they now name as theirs (the serializer reads it to escape text). */
function adopt(parent: HtmlParent, children: HtmlChild[]) {
  parent.childNodes = children;
  for (const child of children) child.parentNode = parent;
}

// Parse before touching the DOM: even an inert DOMParser inherits the main
// page's CSP and reports style/event violations while constructing its tree.
// Park CSS and event attributes as inert data until serialization. DOMPurify
// still owns sanitization; this transport is only for parsing/editing markup.

/** Brings the parked attributes back and turns parked stylesheets into <style> again. */
function restoreElement(node: HtmlElement) {
  const saved = node.attrs.find(attr => attr.name === preservedAttributes);
  if (saved) {
    node.attrs = node.attrs.filter(attr => attr.name !== preservedAttributes);
    node.attrs.push(...(JSON.parse(saved.value) as HtmlElement['attrs']));
  }
  if (!node.attrs.some(attr => attr.name === stylesheetMarker)) return;
  const content = templateContent(node);
  if (content) adopt(node, content.childNodes);
  else if (!(node.namespaceURI === spec.NS.SVG && node.tagName === 'desc')) return;
  node.tagName = 'style';
  node.nodeName = 'style';
  node.attrs = node.attrs.filter(attr => attr.name !== stylesheetMarker);
}

/**
 * Parks style and event attributes as inert data, an HTML <style> as an inert <template> (its CSS in the content) and
 * an SVG <style> as an inert SVG <desc> (a <template> inside SVG would have no content and lose the CSS).
 */
function parkElement(node: HtmlElement) {
  node.attrs = node.attrs.filter(attr => attr.name !== preservedAttributes && attr.name !== stylesheetMarker);
  const saved = node.attrs.filter(attr => attr.name === 'style' || /^on/i.test(attr.name));
  node.attrs = node.attrs.filter(attr => attr.name !== 'style' && !/^on/i.test(attr.name));
  if (saved.length) node.attrs.push({ name: preservedAttributes, value: JSON.stringify(saved) });
  if (node.tagName !== 'style') return;
  if (node.namespaceURI === spec.NS.HTML) {
    const content = defaultTreeAdapter.createDocumentFragment();
    adopt(content, node.childNodes);
    node.childNodes = [];
    (node as HtmlTemplate).content = content;
    node.tagName = 'template';
    node.nodeName = 'template';
  } else if (node.namespaceURI === spec.NS.SVG) {
    node.tagName = 'desc';
    node.nodeName = 'desc';
  } else return;
  node.attrs.push({ name: stylesheetMarker, value: '' });
}

/** Every node under `node` (template contents included), each before its children. */
function walkTree(node: HtmlNode, visit: (node: HtmlNode) => void) {
  visit(node);
  if ('childNodes' in node) for (const child of [...node.childNodes]) walkTree(child, visit);
  const content = isElement(node) ? templateContent(node) : undefined;
  if (content) for (const child of [...content.childNodes]) walkTree(child, visit);
}

/**
 * `html` with styles and event attributes parked as inert markup (restore false) or brought back (restore true).
 * Exported for tests.
 */
export function transformMarkup(html: string, restore: boolean): string {
  const tree = parse(html);
  walkTree(tree, node => {
    if (isElement(node)) (restore ? restoreElement : parkElement)(node);
  });
  return serialize(tree);
}
const baseStyle =
  'html,body{margin:0;min-height:100%;box-sizing:border-box}body{font-family:system-ui,"Microsoft YaHei",sans-serif;color:#1f2328;background:white}*,*:before,*:after{box-sizing:inherit}img{max-width:100%;height:auto}body[data-artifact-editable] [data-artifact-text]{cursor:text;white-space:pre-wrap;outline:1px dashed #0ea5e999;outline-offset:2px;min-width:1ch}body[data-artifact-editable] [data-artifact-text]:focus{outline:2px solid #0ea5e9;background:#0ea5e914}';

export function decodeArtifact(asset: Pick<WorkspaceAsset, 'data'>): string {
  const binary = atob(asset.data);
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
}

function documentFrom(html: string): Document {
  return new DOMParser().parseFromString(transformMarkup(html, false), 'text/html');
}
function documentHtml(doc: Document): string {
  return transformMarkup(doc.documentElement.outerHTML, true);
}

/** The document's <body>, or undefined when the parser made none (it always does for a document). */
function bodyOf(tree: HtmlDocument): HtmlElement | undefined {
  const root = tree.childNodes.find(isElement);
  return root?.childNodes.find((node): node is HtmlElement => isElement(node) && node.tagName === 'body');
}

/** May the text inside `parent` be wrapped in a <span> that stays where it is when the page is parsed again? */
function wrappable(parent: HtmlElement): boolean {
  return (
    parent.namespaceURI === spec.NS.HTML || (parent.namespaceURI === spec.NS.MATHML && mathText.has(parent.tagName))
  );
}

/** The page's text that can be edited, in document order: visible, not blank, outside code, styles and controls. */
function printableText(tree: HtmlDocument): HtmlText[] {
  const result: HtmlText[] = [];
  const visit = (node: HtmlNode) => {
    if (!isElement(node) || skipText.has(node.tagName)) return;
    for (const child of node.childNodes) {
      if (child.nodeName === '#text') {
        const text = child as HtmlText;
        if (text.value.trim() && wrappable(node)) result.push(text);
      } else visit(child);
    }
  };
  const body = bodyOf(tree);
  if (body) visit(body);
  return result;
}

/** The text of the document's first <title>, its white space collapsed, as `document.title` reads it. */
function documentTitle(tree: HtmlDocument): string {
  let title = '';
  let found = false;
  walkTree(tree, node => {
    if (found || !isElement(node) || node.tagName !== 'title' || node.namespaceURI !== spec.NS.HTML) return;
    found = true;
    title = node.childNodes.map(child => (child.nodeName === '#text' ? (child as HtmlText).value : '')).join('');
  });
  return title.replace(/[\t\n\f\r ]+/g, ' ').trim();
}

/** The page with each editable text in a `<span data-artifact-text="index">`; markers written in the file are dropped. */
function markupPage(tree: HtmlDocument, title: string): ArtifactPage {
  walkTree(tree, node => {
    if (isElement(node)) node.attrs = node.attrs.filter(attr => attr.name !== textMarker);
  });
  const texts = printableText(tree);
  for (const [index, text] of texts.entries()) {
    const parent = text.parentNode!;
    const span = defaultTreeAdapter.createElement('span', spec.NS.HTML, [{ name: textMarker, value: String(index) }]);
    parent.childNodes[parent.childNodes.indexOf(text)] = span;
    span.parentNode = parent;
    adopt(span, [text]);
  }
  return { title, html: serialize(tree), texts: texts.map(text => text.value) };
}

export function parseArtifact(source: string, name: string): ParsedArtifact {
  const tree = parse(source);
  const title = documentTitle(tree) || name.replace(/\.[^.]+$/, '');
  return { source, page: markupPage(tree, title), title };
}

const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The original file with the edited texts written in: each edit replaces only the characters of its text in the
 * source, so the doctype, comments, formatting and everything else stay byte for byte. When a text's place in the
 * source is not a plain run of characters (the parser moved or merged it), the whole document is written out again
 * instead, doctype included.
 */
export function editArtifactText(artifact: ParsedArtifact, edits: Record<number, string>): string {
  const { source } = artifact;
  const tree = parse(source, { sourceCodeLocationInfo: true });
  const changes: { start: number; end: number; text: string }[] = [];
  let whole = false;
  for (const [index, node] of printableText(tree).entries()) {
    if (!Object.hasOwn(edits, index)) continue;
    const text = edits[index]!;
    const where = node.sourceCodeLocation;
    if (!where || source.slice(where.startOffset, where.endOffset).includes('<')) whole = true;
    else changes.push({ start: where.startOffset, end: where.endOffset, text });
    node.value = text;
  }
  if (whole) return serialize(tree);
  let result = source;
  for (const { start, end, text } of changes.sort((a, b) => b.start - a.start))
    result = result.slice(0, start) + escapeText(text) + result.slice(end);
  return result;
}

/**
 * The folder a page's own files must lie in: the page's folder, when that is inside the workspace. A page reads its
 * stylesheets, scripts, pictures and fonts from there and below, never other workspace files (memory, uploads).
 */
export function artifactFloor(sourcePath: string): string {
  const folder = folderOf(sourcePath);
  return folder.startsWith(WORKSPACE_ROOT) ? folder : WORKSPACE_ROOT;
}

/**
 * Where a page's dependency is read from: an https URL (credential-free) through the host's asset service, or a
 * workspace file inside `floor`, resolved against `basePath` (the page or the stylesheet naming it); null for
 * anything else (data:, blob:, anchors, other schemes, files outside the floor).
 */
export function artifactResource(
  value: string,
  basePath: string,
  floor: string = artifactFloor(basePath),
): string | null {
  if (/^(?:data:|blob:|#)/i.test(value)) return null;
  if (value.startsWith('//')) value = `https:${value}`;
  if (/^https:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return url.username || url.password ? null : url.href;
    } catch {
      return null;
    }
  }
  if (/^https:\/\//i.test(basePath)) {
    try {
      const url = new URL(value, basePath);
      return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }
  return workspaceReference(value, basePath, floor) ?? null;
}

const MEDIA_MIME =
  /^(?:image\/(?:png|jpeg|webp|gif|avif|svg\+xml)|audio\/[a-z\d.+-]+|video\/[a-z\d.+-]+|font\/[a-z\d.+-]+)(?:;|$)/i;
const MEDIA_DATA_URL =
  /^data:(?:image\/(?:png|jpeg|webp|gif|avif|svg\+xml)|audio\/[a-z\d.+-]+|video\/[a-z\d.+-]+|font\/[a-z\d.+-]+);base64,[a-z\d+/=\s]+$/i;

const CSS_MIME = /^text\/css(?:;|$)/i;
const SCRIPT_MIME = /^(?:text|application)\/(?:x-)?(?:javascript|ecmascript)(?:;|$)/i;

/** What a page's dependencies may be: whether web ones are fetched (only once the user opens the page). */
export interface ArtifactPageOptions {
  /** Run the page's scripts (in the opaque interactive frame). */
  interactive?: boolean;
  /** Fetch https stylesheets, pictures and fonts through the host; off for the card's thumbnail. */
  remote?: boolean;
}

/** A page's dependencies, asked for one at a time and at most once each, within the count and size limits. Exported for tests. */
export class ArtifactResources {
  readonly #cache = new Map<string, Promise<WorkspaceAsset>>();
  #queued: Promise<unknown> = Promise.resolve();
  #totalBytes = 0;
  readonly #requestAsset: RequestArtifactAsset;
  readonly #remote: boolean;
  readonly sourcePath: string;
  /** The folder the page's own files must lie in (artifactFloor). */
  readonly floor: string;

  constructor(sourcePath: string, requestAsset: RequestArtifactAsset, remote: boolean) {
    this.sourcePath = sourcePath;
    this.floor = artifactFloor(sourcePath);
    this.#requestAsset = requestAsset;
    this.#remote = remote;
  }

  /** Where `value`, written in the page or in the stylesheet at `basePath`, is read from; null when it may not be. */
  resource(value: string, basePath = this.sourcePath): string | null {
    return artifactResource(value, basePath, this.floor);
  }

  load(resource: string): Promise<WorkspaceAsset> {
    if (!this.#remote && /^https:/i.test(resource)) return Promise.reject(new Error('remote resources are off'));
    let promise = this.#cache.get(resource);
    if (promise) return promise;
    if (this.#cache.size >= 64) return Promise.reject(new Error(t('The preview needs too many resources')));
    promise = this.#queued
      .then(() => this.#requestAsset(resource))
      .then(asset => {
        this.#totalBytes += asset.size;
        if (this.#totalBytes > 48 * 1024 * 1024) throw new Error(t('The preview resources exceed 48 MB'));
        return asset;
      });
    this.#queued = promise.catch(() => {});
    this.#cache.set(resource, promise);
    return promise;
  }

  /** A stylesheet's or script's text; refused unless the file is of that type (`mime`), so no other file is read as one. */
  async text(resource: string, mime: RegExp): Promise<string> {
    const asset = await this.load(resource);
    if (!mime.test(asset.mime)) throw new Error(`not ${mime.source}`);
    return decodeArtifact(asset);
  }

  /** A picture, recording, video or font as a data URL; '' for anything else or what cannot be read. */
  async dataUrl(value: string, basePath = this.sourcePath): Promise<string> {
    if (MEDIA_DATA_URL.test(value)) return value;
    const resource = this.resource(value, basePath);
    if (!resource) return '';
    try {
      const asset = await this.load(resource);
      return MEDIA_MIME.test(asset.mime) ? `data:${asset.mime.split(';')[0]};base64,${asset.data}` : '';
    } catch {
      return '';
    }
  }

  /** An @import inlined (three deep at most, each file once); '' when it cannot be. */
  async #imported(reference: string, basePath: string, depth: number, seen: Set<string>): Promise<string> {
    const resource = this.resource(reference, basePath);
    if (depth >= 3 || !resource || seen.has(resource)) return '';
    try {
      return await this.css(await this.text(resource, CSS_MIME), resource, depth + 1, new Set([...seen, resource]));
    } catch {
      return ''; // Keep the rest of the page readable.
    }
  }

  /** CSS with its imports inlined and every url() a data URL. */
  async css(css: string, basePath = this.sourcePath, depth = 0, seen = new Set<string>()): Promise<string> {
    let result = css;
    for (const match of [
      ...css.matchAll(/@import\s+(?:url\(\s*(['"]?)(.*?)\1\s*\)|(['"])(.*?)\3)\s*([^;]*);/gi),
    ].reverse()) {
      const imported = await this.#imported(match[2] || match[4] || '', basePath, depth, seen);
      const media = match[5]?.trim();
      result =
        result.slice(0, match.index) +
        (media && imported ? `@media ${media}{${imported}}` : imported) +
        result.slice(match.index! + match[0].length);
    }
    result = result.replace(/@import\s[^;]*(?:;|$)/gi, '');
    const urls = [...result.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)];
    for (const match of urls.reverse()) {
      const value = match[2]!;
      const replacement = value.startsWith('#') ? `url(${value})` : `url("${await this.dataUrl(value, basePath)}")`;
      result = result.slice(0, match.index) + replacement + result.slice(match.index! + match[0].length);
    }
    return result;
  }
}

/** Drops event handlers (unless interactive), what DOMPurify forbids (static) and frames, objects and meta tags. */
function stripPage(doc: Document, interactive: boolean) {
  if (interactive)
    for (const marker of doc.querySelectorAll('[data-artifact-text]')) marker.replaceWith(...marker.childNodes);
  // Static preview drops event handlers. Interactive markup is delivered only
  // to the opaque frame, never inserted into the parent or static frame DOM.
  for (const element of doc.querySelectorAll(`[${preservedAttributes}]`)) {
    const attrs = JSON.parse(element.getAttribute(preservedAttributes)!) as { name: string; value: string }[];
    element.setAttribute(
      preservedAttributes,
      JSON.stringify(attrs.filter(attr => attr.name === 'style' || interactive)),
    );
  }
  if (!interactive)
    DOMPurify.sanitize(doc.documentElement, {
      IN_PLACE: true,
      ADD_TAGS: ['template', 'link'],
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'meta', 'base'],
      FORBID_ATTR: ['srcset', 'ping', 'download', 'autofocus', 'formaction', 'autoplay'],
    });
  doc.querySelectorAll('iframe,object,embed,base,meta').forEach(node => {
    node.remove();
  });
}

/** Each linked stylesheet inlined; other links removed. */
async function inlineStylesheets(doc: Document, resources: ArtifactResources) {
  await Promise.all(
    [...doc.querySelectorAll('link')].map(async node => {
      const href = node.getAttribute('href') ?? '';
      const resource = node.rel === 'stylesheet' ? resources.resource(href) : null;
      if (resource) {
        try {
          const style = doc.createElement('template');
          style.setAttribute(stylesheetMarker, '');
          style.content.textContent = await resources.css(await resources.text(resource, CSS_MIME), resource);
          node.replaceWith(style);
          return;
        } catch {
          /* Missing stylesheet: retain readable content. */
        }
      }
      node.remove();
    }),
  );
}

/** Interactive mode: each script's source inlined, and only its type and id kept. */
async function inlineScripts(doc: Document, resources: ArtifactResources) {
  for (const script of doc.querySelectorAll('script')) {
    const src = script.getAttribute('src');
    script.removeAttribute('src');
    if (src) {
      const resource = resources.resource(src);
      try {
        script.textContent = resource ? await resources.text(resource, SCRIPT_MIME) : '';
      } catch {
        script.remove();
      }
    }
    // Inline script text is passed only to the opaque frame, never evaluated here.
    for (const attr of [...script.attributes])
      if (!['type', 'id'].includes(attr.name)) script.removeAttribute(attr.name);
  }
}

/** An attribute that embeds media: an image, recording or video's source or poster, or an SVG image. */
const embedsMedia = (element: Element, name: string) =>
  (['IMG', 'AUDIO', 'VIDEO', 'SOURCE'].includes(element.tagName) && ['src', 'poster'].includes(name)) ||
  (element.namespaceURI === 'http://www.w3.org/2000/svg' && element.localName === 'image');

/** Media inlined as data URLs (an element whose media cannot be read is removed); other links dropped. */
async function cleanAttributes(element: Element, resources: ArtifactResources) {
  for (const attribute of [...element.attributes]) {
    if (/^(?:srcset|ping|download|autofocus|formaction|autoplay|target)$/i.test(attribute.name)) {
      element.removeAttribute(attribute.name);
      continue;
    }
    if (!/^(?:href|xlink:href|src|action|poster)$/i.test(attribute.name)) continue;
    if (embedsMedia(element, attribute.name)) {
      const url = await resources.dataUrl(attribute.value);
      if (url) element.setAttribute(attribute.name, url);
      else element.remove();
    } else if (!attribute.value.startsWith('#')) element.removeAttribute(attribute.name);
  }
}

/** One element made safe for the frame: its links and media, controls, buttons that submit nothing, and its CSS. */
async function cleanElement(element: Element, resources: ArtifactResources, interactive: boolean) {
  await cleanAttributes(element, resources);
  if (element.tagName === 'AUDIO' || element.tagName === 'VIDEO') {
    element.setAttribute('controls', '');
    element.setAttribute('preload', 'metadata');
  }
  if (element.tagName === 'BUTTON' && !interactive) element.setAttribute('type', 'button');
  if (element.tagName === 'FORM') element.removeAttribute('action');
  await inlineElementCss(element, resources);
}

/** The url()s and imports in an element's parked style attribute, or in a parked stylesheet, inlined. */
async function inlineElementCss(element: Element, resources: ArtifactResources) {
  if (element.hasAttribute(preservedAttributes)) {
    const attrs = JSON.parse(element.getAttribute(preservedAttributes)!) as { name: string; value: string }[];
    for (const attr of attrs) if (attr.name === 'style') attr.value = await resources.css(attr.value);
    element.setAttribute(preservedAttributes, JSON.stringify(attrs));
  }
  if (!element.hasAttribute(stylesheetMarker)) return;
  if (element instanceof HTMLTemplateElement)
    element.content.textContent = await resources.css(element.content.textContent ?? '');
  // An SVG stylesheet, parked as an SVG <desc>.
  else element.textContent = await resources.css(element.textContent ?? '');
}

/** Dependencies are inlined before either preview mode. Static frames forbid
 * scripts; the separately authorized interactive mode runs only in an opaque realm. */
export async function prepareArtifactPage(
  page: ArtifactPage,
  sourcePath: string,
  requestAsset: RequestArtifactAsset,
  { interactive = false, remote = false }: ArtifactPageOptions = {},
): Promise<string> {
  const doc = documentFrom(page.html);
  stripPage(doc, interactive);
  const resources = new ArtifactResources(sourcePath, requestAsset, remote);
  await inlineStylesheets(doc, resources);
  if (interactive) await inlineScripts(doc, resources);
  await Promise.all([...doc.querySelectorAll('*')].map(element => cleanElement(element, resources, interactive)));
  const base = doc.createElement('template');
  base.setAttribute(stylesheetMarker, '');
  base.content.textContent = baseStyle;
  doc.head.prepend(base);
  return documentHtml(doc);
}

/** Called only after the independently restricted frame has loaded. */
export function writeArtifactFrame(frame: HTMLIFrameElement, html: string): Document {
  const target = frame.contentDocument;
  if (!target) throw new Error(t('Cannot access the preview frame'));
  // Sanitized markup is parsed in the preview realm, whose own restrictive
  // policy permits document CSS while still forbidding scripts and networks.
  const Parser = (frame.contentWindow as Window & { DOMParser: typeof DOMParser }).DOMParser;
  const parsed = new Parser().parseFromString(html, 'text/html');
  target.documentElement.replaceChildren(target.importNode(parsed.head, true), target.importNode(parsed.body, true));
  target.documentElement.lang = parsed.documentElement.lang || 'zh-CN';
  return target;
}
