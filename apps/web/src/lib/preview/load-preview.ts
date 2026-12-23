// A workspace file read for its preview: a PDF opened with pdf.js, a Word file as sanitized HTML, a workbook or CSV as
// sheets, a PowerPoint file as slides, Markdown or plain text. Each reader is loaded only when a file needs it.
import type { WorkspaceAsset } from '@mose/protocol';
import DOMPurify from 'dompurify';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  assetBytes,
  assetSize,
  MARKDOWN_PREVIEW_BYTES,
  PREVIEW_MAX_BYTES,
  type PreviewSheet,
  parseDelimited,
  readWorkbook,
  TEXT_PREVIEW_BYTES,
  textHead,
} from './file-preview-data.ts';
import { validateOfficeArchive } from './office-zip.ts';

export type PreviewModel =
  | { type: 'pdf'; document: PDFDocumentProxy; dispose: () => Promise<void> }
  | { type: 'docx'; html: string; warnings: string[] }
  | { type: 'sheets'; sheets: PreviewSheet[] }
  | { type: 'pptx'; title: string; pages: { title: string; html: string; notes?: string }[]; warnings: string[] }
  /** `truncated`: the text is the file's first part only (the whole file is `size` bytes). */
  | { type: 'markdown' | 'text'; text: string; path: string; truncated: boolean; size: number }
  /** A file too large to read for a preview: offered as a download only. */
  | { type: 'large'; size: number };

async function openPdf(bytes: Uint8Array<ArrayBuffer>): Promise<PreviewModel> {
  const [pdf, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
  pdf.GlobalWorkerOptions.workerSrc = worker.default;
  const loading = pdf.getDocument({
    data: bytes,
    useWorkerFetch: false,
    useWasm: false,
    useSystemFonts: true,
    disableFontFace: true,
    maxImageSize: 16_000_000,
    verbosity: 0,
  });
  try {
    return { type: 'pdf', document: await loading.promise, dispose: () => loading.destroy() };
  } catch (error) {
    void loading.destroy();
    throw error;
  }
}

/** A Word file as HTML with no scripts, styles, frames or remote pictures; its links open in a new tab. */
async function readDocx(bytes: Uint8Array<ArrayBuffer>): Promise<PreviewModel> {
  await validateOfficeArchive(bytes);
  const { default: mammoth } = await import('mammoth');
  const result = await mammoth.convertToHtml(
    { arrayBuffer: bytes.buffer },
    { externalFileAccess: false, includeEmbeddedStyleMap: false },
  );
  const html = DOMPurify.sanitize(result.value, {
    FORBID_TAGS: ['script', 'style', 'iframe', 'form', 'object', 'embed'],
    FORBID_ATTR: ['style', 'srcset'],
  });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const image of doc.images)
    if (!/^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,/i.test(image.getAttribute('src') ?? '')) image.remove();
  for (const link of doc.querySelectorAll('a[href]')) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
  return { type: 'docx', html: doc.body.innerHTML, warnings: result.messages.map(message => message.message) };
}

/**
 * A UTF-8 text file: a CSV or TSV as one sheet, Markdown, or plain text. Other bytes are refused. Only the file's first
 * part (TEXT_PREVIEW_BYTES, less for Markdown, which takes longer to lay out) is decoded and shown.
 */
function readText(source: WorkspaceAsset, extension: string | undefined): PreviewModel {
  const markdown = extension === 'md' || extension === 'markdown';
  const { bytes, truncated } = textHead(source.data, markdown ? MARKDOWN_PREVIEW_BYTES : TEXT_PREVIEW_BYTES);
  let text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (extension === 'csv' || extension === 'tsv') {
    // A cut file's last line is only part of a row.
    if (truncated) text = text.slice(0, text.lastIndexOf('\n') + 1);
    const sheet = parseDelimited(text, extension === 'tsv' ? '\t' : ',');
    return { type: 'sheets', sheets: [{ ...sheet, truncated: sheet.truncated || truncated }] };
  }
  return { type: markdown ? 'markdown' : 'text', text, path: source.path, truncated, size: assetSize(source) };
}

/** A workspace file's preview model; a file over PREVIEW_MAX_BYTES is not read at all. */
export async function loadPreview(source: WorkspaceAsset): Promise<PreviewModel> {
  const size = assetSize(source);
  if (size > PREVIEW_MAX_BYTES) return { type: 'large', size };
  const extension = source.name.split('.').at(-1)?.toLowerCase();
  if (extension === 'pdf' || source.mime === 'application/pdf') return openPdf(assetBytes(source.data));
  if (extension === 'docx') return readDocx(assetBytes(source.data));
  if (extension === 'xlsx') return { type: 'sheets', sheets: await readWorkbook(assetBytes(source.data)) };
  if (extension === 'pptx') {
    const { readPptxPreview } = await import('./pptx-preview.ts');
    return { type: 'pptx', ...(await readPptxPreview(assetBytes(source.data))) };
  }
  return readText(source, extension);
}
