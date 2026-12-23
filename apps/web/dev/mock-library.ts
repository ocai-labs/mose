// The Library: documents and uploads, on the dev mock host (mock-domains.ts). The documents are mock-preview.ts's, and
// uploads of every category (documents, a folder with its files, other files, images, a video, audio, one deleted);
// Upload, Rename and Delete change them for as long as the mock runs. GET /api/work/file serves an upload's bytes: a
// picture drawn for each image, text for anything else. Dev only.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ClientMessageOf, UploadFile, UploadListing } from '@mose/protocol';
import type { Client } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';
import { docListing } from './mock-preview.ts';

const daysAgo = (days: number, hour = 10) => {
  const at = new Date();
  at.setDate(at.getDate() - days);
  at.setHours(hour, 0, 0, 0);
  return at.toISOString();
};

const upload = (day: number, file: string, kind: string, size: number, extra: Partial<UploadListing> = {}) => ({
  path: `/work/uploads/${daysAgo(day).slice(0, 10)}/${file}`,
  name: file.replace(/^[0-9a-f]+-/, ''),
  kind,
  size,
  uploadedAt: daysAgo(day, 11),
  conversation: 'main',
  ...extra,
});

let uploads: UploadListing[] = [
  upload(0, '1a-cat-on-sofa.png', 'png', 284_113),
  upload(0, '2b-report.pdf', 'pdf', 1_204_551),
  upload(1, '3c-letter', 'folder', 9_840, {
    files: 4,
    members: [
      { path: 'main.tex', size: 4_120 },
      { path: 'sections/intro.tex', size: 2_210 },
      { path: 'sections/closing.tex', size: 1_380 },
      { path: 'figures/logo.png', size: 2_130 },
    ],
  }),
  upload(2, '4d-budget.xlsx', 'xlsx', 48_220),
  upload(2, '5e-dog.jpeg', 'jpeg', 512_004, { name: 'Dog at the beach.jpeg' }),
  upload(3, '6f-letter.tex', 'text', 3_301),
  upload(3, '7a-tool.exe', 'file', 2_400_112),
  upload(5, '8b-clip.mp4', 'file', 8_120_400),
  upload(6, '9c-voice-note.m4a', 'file', 640_800),
  upload(8, '10d-sunset.webp', 'webp', 198_440),
  upload(9, '11e-notes.md', 'md', 2_048),
  upload(12, '12f-old-draft.pdf', 'pdf', 80_000, { deletedAt: daysAgo(10) }),
];

const IMAGE_KINDS = new Set(['png', 'jpeg', 'webp', 'gif']);
const NAMED = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'csv', 'tsv', 'json']);
const kindOf = (name: string) => {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'jpg') return 'jpeg';
  if (IMAGE_KINDS.has(ext) || NAMED.has(ext)) return ext;
  return /\.(tex|py|ts|js|html|css|yaml|yml|log)$/i.test(name) ? 'text' : 'file';
};
const bytes = (data: string) => Math.floor((data.length * 3) / 4) - (data.match(/=+$/)?.[0].length ?? 0);
let serial = 0;

/**
 * What uploads.add saves, in the order sent: each file alone, and the files of a folder (path "folder/…") as that
 * folder, where its first file was. Names are cleaned a little, as the host does (spaces collapsed).
 */
function added(files: readonly UploadFile[]): UploadListing[] {
  const now = new Date().toISOString();
  const dir = `/work/uploads/${now.slice(0, 10)}`;
  const folders = new Map<string, UploadListing & { members: { path: string; size: number }[] }>();
  const listed: UploadListing[] = [];
  const entry = (name: string, kind: string, size: number): UploadListing => {
    const shown = name.normalize('NFC').replace(/\s+/g, ' ').trim();
    const path = `${dir}/${(++serial).toString(16)}-${shown}`;
    return { path, name: shown, kind, size, uploadedAt: now, conversation: 'main' };
  };
  for (const file of files) {
    const [top, ...rest] = file.path?.split('/') ?? [];
    const size = bytes(file.data);
    if (!top || !rest.length) {
      listed.push(entry(file.name, kindOf(file.name), size));
      continue;
    }
    let folder = folders.get(top);
    if (!folder) {
      folder = { ...entry(top, 'folder', 0), files: 0, members: [] };
      folders.set(top, folder);
      listed.push(folder);
    }
    folder.members.push({ path: rest.join('/'), size });
    folder.size = (folder.size ?? 0) + size;
    folder.files = folder.members.length;
  }
  return listed;
}

const newestFirst = () => [...uploads].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
const listing = (client: Client, requestId: string) =>
  client.send({ t: 'uploads.listing', requestId, uploads: newestFirst() });
const refuse = (client: Client, requestId: string, message: string) =>
  client.send({ t: 'error', code: 'input', message, requestId });

/** A picture for an image upload: a colored square with its name. */
function picture(name: string): string {
  const hue = [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360;
  const label = name.replace(/[<>&"]/g, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480"><rect width="640" height="480" fill="hsl(${hue} 55% 62%)"/><circle cx="470" cy="150" r="70" fill="hsl(${(hue + 40) % 360} 80% 85%)"/><path d="M0 400 L200 250 L340 360 L460 280 L640 420 L640 480 L0 480Z" fill="hsl(${hue} 45% 38%)"/><text x="32" y="64" font-family="sans-serif" font-size="28" fill="white">${label}</text></svg>`;
}

function workFile(request: IncomingMessage, response: ServerResponse): boolean {
  const url = new URL(request.url ?? '/', 'http://mock');
  if (request.method !== 'GET' || url.pathname !== '/api/work/file') return false;
  const path = url.searchParams.get('path') ?? '';
  // The `media` reply's files (mock-chat.ts): a picture for each image, text for anything else.
  const owner = path.startsWith('/work/mock/')
    ? { path, name: path.split('/').pop() ?? path }
    : uploads.find(entry => path === entry.path || path.startsWith(`${entry.path}/`));
  if (!owner || ('deletedAt' in owner && owner.deletedAt)) {
    response.statusCode = 404;
    response.end('Not found');
    return true;
  }
  const name = path.split('/').pop() ?? path;
  if (IMAGE_KINDS.has(kindOf(name))) {
    response.setHeader('Content-Type', 'image/svg+xml');
    response.end(picture(owner.path === path ? owner.name : name));
  } else {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.end(`${name}\n\nA stand-in for the uploaded file on the dev mock host.\n`);
  }
  return true;
}

export const library: MockDomain = {
  handlers: {
    'doc.list': (client, { requestId }) => client.send({ t: 'doc.listing', requestId, docs: docListing() }),
    'uploads.list': (client, { requestId }) => listing(client, requestId),
    'uploads.add': (client, { requestId, files }: ClientMessageOf<'uploads.add'>) => {
      if (files.length === 0) return refuse(client, requestId, 'There is nothing to upload.');
      const made = added(files);
      uploads = [...made, ...uploads];
      // As the host does, after a moment: the bytes take time to go up.
      const answer = { t: 'uploads.listing', requestId, added: made.map(entry => entry.path) } as const;
      setTimeout(() => client.send({ ...answer, uploads: newestFirst() }), 600);
    },
    'uploads.rename': (client, { requestId, path, name }) => {
      const target = uploads.find(entry => entry.path === path && !entry.deletedAt);
      if (!target) return refuse(client, requestId, 'That file is no longer in the Library.');
      uploads = uploads.map(entry => (entry === target ? { ...entry, name: name.trim() } : entry));
      listing(client, requestId);
    },
    'uploads.delete': (client, { requestId, path }) => {
      const target = uploads.find(entry => entry.path === path && !entry.deletedAt);
      if (!target) return refuse(client, requestId, 'That file is no longer in the Library.');
      const deletedAt = new Date().toISOString();
      uploads = uploads.map(entry => (entry === target ? { ...entry, deletedAt } : entry));
      listing(client, requestId);
    },
  },
  http: workFile,
};
