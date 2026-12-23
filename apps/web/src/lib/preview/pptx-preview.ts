// biome-ignore-all lint/complexity/noExcessiveCognitiveComplexity: an OOXML reader walks nested slide, shape, text and table parts in one place, kept together with its tests (office-preview.test.ts)
// biome-ignore-all lint/complexity/noExcessiveLinesPerFunction: readPptxPreview keeps its part cache and size budget in one closure the shape readers share
import JSZip from 'jszip';
import { t } from '@/lib/i18n.ts';
import { assertOfficeArchive, readOfficePart } from './office-zip.ts';

export interface PptxPreview {
  title: string;
  pages: { title: string; html: string; notes?: string }[];
  warnings: string[];
}
type Relationships = Map<string, { path: string; type: string }>;
type Geometry = { x: number; y: number; sx: number; sy: number };
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
  );
const number = (value: string | null | undefined, fallback = 0) => {
  const result = Number(value);
  return value != null && value !== '' && Number.isFinite(result) ? result : fallback;
};
const elements = (node: Element | Document) =>
  Array.from(node.childNodes).filter((item): item is Element => item.nodeType === 1);
const children = (node: Element | Document, name: string) =>
  elements(node).filter(element => element.localName === name);
const child = (node: Element | Document | null | undefined, name: string) =>
  node ? children(node, name)[0] : undefined;
const descendants = (node: Element | Document | undefined, name: string) =>
  node ? Array.from(node.getElementsByTagNameNS('*', name)) : [];
const first = (node: Element | Document | undefined, name: string) => descendants(node, name)[0];
const attribute = (node: Element, name: string) =>
  Array.from(node.attributes).find(item => item.localName === name)?.value ?? '';
const textAligns = new Map([
  ['ctr', 'center'],
  ['r', 'right'],
  ['just', 'justify'],
]);
const shapeRadii = new Map([
  ['ellipse', 'border-radius:50%;'],
  ['roundRect', 'border-radius:12px;'],
]);
const verticalAligns = new Map([
  ['ctr', 'center'],
  ['b', 'flex-end'],
]);

/** Native OOXML preview: text, ordinary shapes, raster pictures and tables.
 * Relationships are resolved only within the archive; none trigger a network request. */
export async function readPptxPreview(bytes: Uint8Array): Promise<PptxPreview> {
  assertOfficeArchive(bytes);
  const zip = await JSZip.loadAsync(bytes);
  const warnings = new Set<string>();
  const partCache = new Map<string, Promise<Uint8Array | undefined>>();
  let inflatedBytes = 0;
  const part = (path: string) => {
    let result = partCache.get(path);
    if (!result) {
      const entry = zip.file(path);
      result = entry
        ? readOfficePart(entry).then(data => {
            inflatedBytes += data.length;
            if (inflatedBytes > 64 * 1024 * 1024) throw new Error(t('The presentation unpacks to more than 64 MiB.'));
            return data;
          })
        : Promise.resolve(undefined);
      partCache.set(path, result);
    }
    return result;
  };
  const xmlCache = new Map<string, Promise<Document | undefined>>();
  const xml = (path: string) => {
    let promise = xmlCache.get(path);
    if (!promise) {
      promise = part(path).then(data => {
        if (!data) return undefined;
        const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
        if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error(t('The presentation contains unsupported XML entities.'));
        const document = new DOMParser().parseFromString(text, 'application/xml');
        if (document.getElementsByTagName('parsererror').length) throw new Error(t('The presentation XML is damaged.'));
        return document;
      });
      xmlCache.set(path, promise);
    }
    return promise;
  };
  const rels = async (path: string): Promise<Relationships> => {
    const slash = path.lastIndexOf('/'),
      directory = path.slice(0, slash + 1);
    const document = await xml(`${directory}_rels/${path.slice(slash + 1)}.rels`);
    const result: Relationships = new Map();
    for (const relation of descendants(document, 'Relationship')) {
      if (relation.getAttribute('TargetMode') === 'External') {
        if (!/hyperlink$/.test(relation.getAttribute('Type') ?? ''))
          warnings.add(
            t('Externally linked media was not loaded; the preview only uses files inside the presentation.'),
          );
        continue;
      }
      const target = relation.getAttribute('Target') ?? '';
      // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects relationship targets containing NUL
      if (!target || /[\\:\u0000]/.test(target)) continue;
      const segments: string[] = [];
      let safe = true;
      for (const segment of (target.startsWith('/') ? target.slice(1) : directory + target).split('/')) {
        if (segment === '..') {
          if (!segments.length) {
            safe = false;
            break;
          }
          segments.pop();
        } else if (segment && segment !== '.') segments.push(segment);
      }
      if (safe)
        result.set(relation.getAttribute('Id') ?? '', {
          path: segments.join('/'),
          type: relation.getAttribute('Type') ?? '',
        });
    }
    return result;
  };
  const presentation = await xml('ppt/presentation.xml');
  if (!presentation) throw new Error(t('No PowerPoint presentation entry found.'));
  const presentationRels = await rels('ppt/presentation.xml');
  const size = first(presentation, 'sldSz');
  const width = number(size?.getAttribute('cx'), 12_192_000),
    height = number(size?.getAttribute('cy'), 6_858_000);
  if (width <= 0 || height <= 0) throw new Error(t('Invalid slide size.'));
  const scale = Math.min(1280 / width, 720 / height);
  const rootGeometry = { x: (1280 - width * scale) / 2, y: (720 - height * scale) / 2, sx: scale, sy: scale };
  const theme = await xml('ppt/theme/theme1.xml');
  const palette = new Map<string, string>();
  for (const item of first(theme, 'clrScheme') ? elements(first(theme, 'clrScheme')!) : []) {
    const choice = elements(item)[0];
    const raw = choice?.getAttribute('lastClr') || choice?.getAttribute('val');
    if (raw && /^[\da-f]{6}$/i.test(raw)) palette.set(item.localName, `#${raw}`);
  }
  const color = (node: Element | undefined, fallback: string) => {
    if (!node) return fallback;
    const choice = elements(node).find(element => ['srgbClr', 'sysClr', 'schemeClr'].includes(element.localName));
    if (!choice) return fallback;
    const value = choice.localName === 'sysClr' ? choice.getAttribute('lastClr') : choice.getAttribute('val');
    if (choice.localName !== 'schemeClr') return value && /^[\da-f]{6}$/i.test(value) ? `#${value}` : fallback;
    const alias: Record<string, string> = { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' };
    return palette.get(alias[value ?? ''] ?? value ?? '') ?? fallback;
  };
  const raster = async (path: string) => {
    const data = await part(path);
    if (!data) return undefined;
    let mime = '';
    if (data[0] === 137 && data[1] === 80 && data[2] === 78 && data[3] === 71) mime = 'image/png';
    else if (data[0] === 255 && data[1] === 216) mime = 'image/jpeg';
    else if (String.fromCharCode(...data.subarray(0, 3)) === 'GIF') mime = 'image/gif';
    else if (String.fromCharCode(...data.subarray(8, 12)) === 'WEBP') mime = 'image/webp';
    else if (data[0] === 66 && data[1] === 77) mime = 'image/bmp';
    if (!mime) {
      warnings.add(t('Some vector or special image formats are not shown; download the original file to view them.'));
      return undefined;
    }
    let binary = '';
    for (let index = 0; index < data.length; index += 8192)
      binary += String.fromCharCode(...data.subarray(index, index + 8192));
    return `data:${mime};base64,${btoa(binary)}`;
  };
  const textBody = (body: Element | undefined, fontSize = 20) => {
    if (!body) return '';
    return children(body, 'p')
      .map(paragraph => {
        const properties = child(paragraph, 'pPr'),
          defaultRun = child(properties, 'defRPr');
        const alignment = properties?.getAttribute('algn');
        const textAlign = textAligns.get(alignment ?? '') ?? 'left';
        const bullet = child(properties, 'buChar')?.getAttribute('char');
        const content = elements(paragraph)
          .map(run => {
            if (run.localName === 'br') return '<br>';
            if (!['r', 'fld'].includes(run.localName)) return '';
            const properties = child(run, 'rPr') ?? defaultRun;
            const font = (number(properties?.getAttribute('sz'), fontSize * 100) / 100) * 12_700 * scale;
            const family = child(properties, 'latin')
              ?.getAttribute('typeface')
              ?.replace(/["'\\;{}<>]/g, '')
              .slice(0, 100);
            const style = `font-size:${font}px;color:${color(child(properties, 'solidFill'), '#222222')};${properties?.getAttribute('b') === '1' ? 'font-weight:700;' : ''}${properties?.getAttribute('i') === '1' ? 'font-style:italic;' : ''}${properties?.getAttribute('u') && properties.getAttribute('u') !== 'none' ? 'text-decoration:underline;' : ''}${family && !family.startsWith('+') ? `font-family:&quot;${escapeHtml(family)}&quot;,Geist,sans-serif;` : ''}`;
            return `<span style="${style}">${escapeHtml(first(run, 't')?.textContent ?? '')}</span>`;
          })
          .join('');
        return `<p style="margin:0;text-align:${textAlign};line-height:1.2;white-space:pre-wrap;overflow-wrap:anywhere">${bullet ? `${escapeHtml(bullet)} ` : ''}${content || '<br>'}</p>`;
      })
      .join('');
  };
  const pages: PptxPreview['pages'] = [];
  const slideIds = descendants(presentation, 'sldId');
  if (slideIds.length > 200) throw new Error(t('The presentation exceeds the 200-slide preview limit.'));
  for (const id of slideIds) {
    const relationId = Array.from(id.attributes).find(item => item.localName === 'id' && item.prefix)?.value;
    const slidePath = relationId ? presentationRels.get(relationId)?.path : undefined;
    if (!slidePath) {
      warnings.add(t('Some slide relationships are missing.'));
      continue;
    }
    const slide = await xml(slidePath);
    if (!slide) continue;
    const relationships = await rels(slidePath);
    const layoutPath = [...relationships.values()].find(item => item.type.endsWith('/slideLayout'))?.path;
    const layout = layoutPath ? await xml(layoutPath) : undefined;
    const layoutRels = layoutPath ? await rels(layoutPath) : new Map();
    const masterPath = [...layoutRels.values()].find(item => item.type.endsWith('/slideMaster'))?.path;
    const master = masterPath ? await xml(masterPath) : undefined;
    const placeholder = (shape: Element) => {
      const ph = first(shape, 'ph');
      if (!ph) return undefined;
      return descendants(layout, 'sp').find(candidate => {
        const other = first(candidate, 'ph');
        return other && (other.getAttribute('idx') ?? '0') === (ph.getAttribute('idx') ?? '0');
      });
    };
    const renderShape = async (shape: Element, geometry: Geometry, relationMap: Relationships): Promise<string> => {
      if (shape.localName === 'grpSp') {
        const transform = first(child(shape, 'grpSpPr'), 'xfrm'),
          off = child(transform, 'off'),
          ext = child(transform, 'ext'),
          chOff = child(transform, 'chOff'),
          chExt = child(transform, 'chExt');
        const sx =
          (geometry.sx * number(ext?.getAttribute('cx'), 1)) / Math.max(1, number(chExt?.getAttribute('cx'), 1));
        const sy =
          (geometry.sy * number(ext?.getAttribute('cy'), 1)) / Math.max(1, number(chExt?.getAttribute('cy'), 1));
        const group = {
          x: geometry.x + number(off?.getAttribute('x')) * geometry.sx - number(chOff?.getAttribute('x')) * sx,
          y: geometry.y + number(off?.getAttribute('y')) * geometry.sy - number(chOff?.getAttribute('y')) * sy,
          sx,
          sy,
        };
        return (await Promise.all(elements(shape).map(item => renderShape(item, group, relationMap)))).join('');
      }
      if (!['sp', 'pic', 'graphicFrame', 'cxnSp'].includes(shape.localName)) return '';
      const properties = child(shape, 'spPr'),
        inherited = placeholder(shape);
      const transform = child(properties, 'xfrm') ?? child(shape, 'xfrm') ?? first(inherited, 'xfrm');
      const off = child(transform, 'off'),
        ext = child(transform, 'ext');
      const x = geometry.x + number(off?.getAttribute('x')) * geometry.sx,
        y = geometry.y + number(off?.getAttribute('y')) * geometry.sy;
      const w = number(ext?.getAttribute('cx'), width) * geometry.sx,
        h = number(ext?.getAttribute('cy'), height) * geometry.sy;
      const rotate = number(transform?.getAttribute('rot')) / 60_000;
      const positioning = `position:absolute;left:${x}px;top:${y}px;width:${Math.max(1, w)}px;height:${Math.max(1, h)}px;box-sizing:border-box;${rotate ? `transform:rotate(${rotate}deg);` : ''}`;
      if (shape.localName === 'pic') {
        const embed = first(shape, 'blip');
        const target = embed && relationMap.get(attribute(embed, 'embed'))?.path;
        const image = target ? await raster(target) : undefined;
        return image
          ? `<img alt="${escapeHtml(first(shape, 'cNvPr')?.getAttribute('descr') ?? '')}" src="${image}" style="${positioning}object-fit:fill">`
          : '';
      }
      if (shape.localName === 'graphicFrame') {
        const table = first(shape, 'tbl');
        if (!table) {
          warnings.add(t('Charts, SmartArt and embedded objects need PowerPoint to view.'));
          return '';
        }
        const columns = descendants(child(table, 'tblGrid'), 'gridCol');
        const rows = children(table, 'tr')
          .map(
            row =>
              `<tr style="height:${number(row.getAttribute('h')) * geometry.sy}px">${children(row, 'tc')
                .map(cell => {
                  if (cell.getAttribute('hMerge') === '1' || cell.getAttribute('vMerge') === '1') return '';
                  return `<td colspan="${Math.max(1, number(cell.getAttribute('gridSpan'), 1))}" rowspan="${Math.max(1, number(cell.getAttribute('rowSpan'), 1))}" style="border:1px solid #b6b6b6;padding:4px 6px;background:${color(child(child(cell, 'tcPr'), 'solidFill'), 'transparent')}">${textBody(child(cell, 'txBody'), 16)}</td>`;
                })
                .join('')}</tr>`,
          )
          .join('');
        return `<table style="${positioning}border-collapse:collapse;table-layout:fixed"><colgroup>${columns.map(column => `<col style="width:${number(column.getAttribute('w')) * geometry.sx}px">`).join('')}</colgroup><tbody>${rows}</tbody></table>`;
      }
      const line = child(properties, 'ln'),
        preset = first(properties, 'prstGeom')?.getAttribute('prst');
      const fill = child(properties, 'noFill') ? 'transparent' : color(child(properties, 'solidFill'), 'transparent');
      const stroke =
        line && !child(line, 'noFill')
          ? `${Math.max(1, number(line.getAttribute('w'), 9525) * geometry.sx)}px solid ${color(child(line, 'solidFill'), '#555555')}`
          : 'none';
      const body = child(shape, 'txBody'),
        bodyProperties = child(body, 'bodyPr');
      const inset = ['tIns', 'rIns', 'bIns', 'lIns'].map(
        key => number(bodyProperties?.getAttribute(key), key === 'lIns' || key === 'rIns' ? 91440 : 45720) * scale,
      );
      const vertical = bodyProperties?.getAttribute('anchor');
      const style = `${positioning}background:${fill};border:${stroke};${shapeRadii.get(preset ?? '') ?? ''}padding:${inset.map(value => `${value}px`).join(' ')};display:flex;flex-direction:column;justify-content:${verticalAligns.get(vertical ?? '') ?? 'flex-start'};overflow:hidden;`;
      if (preset && !['rect', 'roundRect', 'ellipse', 'line'].includes(preset))
        warnings.add(t('Some special shapes are shown as their bounding boxes.'));
      return `<div style="${style}">${textBody(body)}</div>`;
    };
    const renderTree = async (document: Document | undefined, relations: Relationships, decorationsOnly = false) => {
      const tree = first(document, 'spTree');
      if (!tree) return '';
      return (
        await Promise.all(
          elements(tree)
            .filter(shape => !decorationsOnly || !first(shape, 'ph'))
            .map(shape => renderShape(shape, rootGeometry, relations)),
        )
      ).join('');
    };
    const masterRels = masterPath ? await rels(masterPath) : new Map();
    const layers = await Promise.all([
      renderTree(master, masterRels, true),
      renderTree(layout, layoutRels, true),
      renderTree(slide, relationships),
    ]);
    const background = color(
      first(first(slide, 'bg') ?? first(layout, 'bg') ?? first(master, 'bg'), 'solidFill'),
      '#ffffff',
    );
    const title =
      descendants(slide, 't')
        .map(element => element.textContent ?? '')
        .find(value => value.trim()) ?? t('Slide {number}', { number: pages.length + 1 });
    const notesPath = [...relationships.values()].find(item => item.type.endsWith('/notesSlide'))?.path;
    const notesDocument = notesPath ? await xml(notesPath) : undefined;
    const notes = descendants(notesDocument, 'sp')
      .filter(shape => !['sldNum', 'hdr', 'ftr', 'dt'].includes(first(shape, 'ph')?.getAttribute('type') ?? ''))
      .flatMap(shape => descendants(shape, 't').map(text => text.textContent ?? ''))
      .join('\n')
      .trim();
    if (first(slide, 'timing') || first(slide, 'transition'))
      warnings.add(t('Animations, transitions and embedded audio or video do not play in this static preview.'));
    pages.push({
      title,
      html: `<!doctype html><html><head><meta charset="utf-8"><style>*{box-sizing:border-box}html,body{margin:0;width:1280px;height:720px;overflow:hidden}body{position:relative;font-family:Geist,Arial,sans-serif;background:${background}}</style></head><body>${layers.join('')}</body></html>`,
      ...(notes ? { notes } : {}),
    });
  }
  if (!pages.length) throw new Error(t('The presentation has no slides to preview.'));
  const properties = await xml('docProps/core.xml');
  return { title: first(properties, 'title')?.textContent?.trim() || pages[0]!.title, pages, warnings: [...warnings] };
}
