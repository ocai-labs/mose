// Previews: documents, workspace files and Office files, on the dev mock host (mock-domains.ts). The sample files are
// made here at first use (a PDF, a Word file, a workbook, a PowerPoint file, a deck with its picture, an HTML page with
// its stylesheet, CSV, Markdown); any other path gets the sample of its extension, so a Library entry opens too. The
// main conversation gets a reply linking them and a document card. Edits are kept in memory. Dev only.
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { type ChatItem, type DocContent, type DocListing, MAIN, type WorkspaceAsset } from '@mose/protocol';
import { conversations } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const docs: DocContent[] = [
  {
    docId: '/work/documents/restaurant-comparison.md',
    title: 'Restaurant comparison',
    updatedAt: minutesAgo(4),
    markdown: [
      '# Restaurant comparison',
      '',
      'Three places for Saturday dinner, **party of six**, under $60 a head.',
      '',
      '| Restaurant | Cuisine | Price | Walk | Notes |',
      '| --- | --- | --- | --- | --- |',
      '| Ella | New American | $$$ | 8 min | Private room for 6–8, book two days ahead |',
      '| Kru | Japanese | $$ | 12 min | Omakase counter seats 6 exactly |',
      '| Localis | Seasonal | $$$ | 15 min | Tasting menu only after 7:30 |',
      '',
      '## Recommendation',
      '',
      'Kru: the counter fits the group, the price is in range, and the 6:30 slot is open.',
      '',
      '## Next steps',
      '',
      '- [ ] Confirm the headcount with everyone',
      '- [ ] Book Kru for 6:30 (deposit $20 a person)',
      '- [x] Check the parking near Kru',
      '',
      'Sources: the restaurants’ own pages, checked today. Prices change; the deposit is refundable until Thursday.',
    ].join('\n'),
  },
  {
    docId: '/work/documents/kyoto-trip.md',
    title: 'Kyoto trip, five days',
    updatedAt: minutesAgo(60 * 24 * 4),
    markdown: [
      '# Kyoto trip, five days',
      '',
      '## Day 1: Higashiyama',
      '',
      '1. Kiyomizu-dera before 8:00, ahead of the crowds',
      '2. Walk down Sannenzaka and Ninenzaka',
      '3. Lunch at a yudofu place near Nanzen-ji',
      '',
      '## Day 2: Arashiyama',
      '',
      '- Bamboo grove at opening',
      '- Okochi Sanso villa (¥1,000 with tea)',
      '- Boat ride on the Hozu river if the weather holds',
      '',
      '> Rail pass: the ICOCA card covers every bus and train here.',
    ].join('\n'),
  },
  {
    docId: '/work/documents/garden-plan.md',
    title: 'Garden plan',
    updatedAt: minutesAgo(60 * 3),
    markdown: [
      '# Garden plan',
      '',
      'What to plant in each bed this spring, when to sow it, and how much seed to buy.',
      '',
      '| Bed | Plant | Sow | Seed |',
      '| --- | --- | --- | --- |',
      '| North | Peas | Early March | 1 packet |',
      '| Middle | Tomatoes | Seedlings in May | 6 plants |',
      '| South | Lettuce, radish | Every two weeks from April | 2 packets each |',
    ].join('\n'),
  },
  {
    docId: '/work/documents/laptop-comparison.md',
    title: 'Laptop comparison',
    updatedAt: minutesAgo(60 * 24),
    markdown: [
      '# Laptop comparison',
      '',
      'Three 14-inch laptops under $1,500 compared on weight, battery life, screen and ports.',
      '',
      '| Laptop | Weight | Battery | Ports |',
      '| --- | --- | --- | --- |',
      '| A | 1.2 kg | 14 h | 2× USB-C |',
      '| B | 1.4 kg | 11 h | 2× USB-C, HDMI |',
      '| C | 1.3 kg | 16 h | 3× USB-C, SD |',
      '',
      'C wins on battery and ports; A is the lightest.',
    ].join('\n'),
  },
  {
    docId: '/work/documents/reading-list.md',
    title: 'Reading list for autumn',
    updatedAt: minutesAgo(60 * 24 * 20),
    markdown: ['# Reading list for autumn', '', '- A novel set by the sea', '- A history of maps', '- A cookbook'].join(
      '\n',
    ),
  },
];

/** The Library's list of the documents above (mock-library.ts serves it), so every listed document opens. */
export function docListing(): DocListing[] {
  const intro = (markdown: string) =>
    markdown.split('\n').find(line => line.trim() !== '' && !/^[#|>-]/.test(line.trim())) ?? '';
  return docs
    .map(doc => ({
      docId: doc.docId,
      title: doc.title,
      summary: intro(doc.markdown),
      updatedAt: doc.updatedAt,
      size: doc.markdown.length,
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** A document by its id: one of the samples, or a short one named after the path. */
function docOf(docId: string): DocContent {
  const known = docs.find(doc => doc.docId === docId);
  if (known) return known;
  const title = (docId.split('/').pop() ?? docId).replace(/\.md$/i, '');
  return { docId, title, updatedAt: minutesAgo(30), markdown: `# ${title}\n\nA document the agent wrote.` };
}

/** A PDF of `pages` pages, each with a heading and a few lines of text, with a correct cross-reference table. */
function pdf(title: string, pages: string[][]): Buffer {
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((lines, index) => {
    const id = pageIds[index]!;
    const text = [`BT /F1 24 Tf 72 720 Td (${title}) Tj ET`]
      .concat(lines.map((line, at) => `BT /F1 13 Tf 72 ${680 - at * 22} Td (${line}) Tj ET`))
      .join('\n');
    objects[id] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`;
    objects[id + 1] = `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
  });
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = body.length;
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) body += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A 480 × 270 PNG bar chart: monthly revenue in the deck's green on a light grid. */
function chartPng(): Buffer {
  const width = 480,
    height = 270,
    bars = [42, 55, 48, 63, 71, 80];
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      const bar = Math.floor((x - 40) / 70);
      const inBar = bar >= 0 && bar < bars.length && (x - 40) % 70 < 46;
      const top = height - 30 - bars[bar]! * 2.6;
      const grid = (height - 30 - y) % 52 === 0 && y < height - 30;
      let rgb = [248, 249, 250];
      if (grid) rgb = [222, 226, 230];
      if (inBar && y >= top && y < height - 30) rgb = [26, 127, 90];
      if (y === height - 30) rgb = [91, 98, 112];
      row.set(rgb, 1 + x * 3);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function docx(): Promise<Buffer> {
  const { default: JSZip } = await import('jszip');
  const paragraph = (text: string, style?: string) =>
    `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  const cell = (text: string) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
  const table = `<w:tbl>${[
    ['Item', 'Owner', 'Due'],
    ['Venue contract', 'Maya', 'Oct 3'],
    ['Catering tasting', 'Jon', 'Oct 10'],
  ]
    .map(row => `<w:tr>${row.map(cell).join('')}</w:tr>`)
    .join('')}</w:tbl>`;
  const body = [
    paragraph('Offsite planning notes', 'Heading1'),
    paragraph('We meet in Sonoma on October 17–18. Twenty-two people confirmed so far.'),
    paragraph('Open items', 'Heading2'),
    table,
    paragraph('Budget: $18,000, of which $11,200 is committed.'),
  ].join('');
  return new JSZip()
    .file(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    )
    .file(
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    )
    .file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    )
    .generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function xlsx(): Promise<Buffer> {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Budget');
  sheet.addRows([
    ['Q3 budget', null, null],
    ['Item', 'Planned', 'Actual'],
    ['Venue', 6000, 6400],
    ['Catering', 4200, 3900],
    ['Travel', 5000, 5350],
    ['Total', { formula: 'B3+B4+B5', result: 15200 }, { formula: 'C3+C4+C5', result: 15650 }],
  ]);
  sheet.mergeCells('A1:C1');
  sheet.getCell('A1').font = { bold: true, color: { argb: 'FF1A7F5A' } };
  for (const address of ['A2', 'B2', 'C2']) {
    sheet.getCell(address).font = { bold: true };
    sheet.getCell(address).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEF2F5' } };
  }
  const months = workbook.addWorksheet('By month');
  months.addRow(['Month', 'Revenue', 'New users']);
  for (const [index, month] of ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'].entries())
    months.addRow([month, 42_000 + index * 6_500, 1_800 + index * 420]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function pptx(): Promise<Buffer> {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const presentation = new PptxGenJS();
  presentation.layout = 'LAYOUT_WIDE';
  presentation.title = 'Product pitch';
  const first = presentation.addSlide();
  first.addText('Product pitch', { x: 1, y: 2.4, w: 11, h: 1.2, fontSize: 44, bold: true, color: '1F2328' });
  first.addText('Mose, a personal agent that keeps going', { x: 1, y: 3.6, w: 11, h: 0.8, fontSize: 24 });
  first.addNotes('Open with the one-line promise, then the demo.');
  const second = presentation.addSlide();
  second.addText('Numbers', { x: 0.8, y: 0.5, w: 11, h: 0.9, fontSize: 32, bold: true });
  second.addTable(
    [
      [{ text: 'Metric' }, { text: 'Q2' }, { text: 'Q3' }],
      [{ text: 'Weekly users' }, { text: '1,200' }, { text: '3,050' }],
      [{ text: 'Tasks finished' }, { text: '18k' }, { text: '47k' }],
    ],
    { x: 0.8, y: 1.8, w: 7, h: 1.5, fontSize: 18 },
  );
  second.addImage({ data: `data:image/png;base64,${chartPng().toString('base64')}`, x: 8.3, y: 1.8, w: 4.4, h: 2.5 });
  presentation.addSlide().addText('Thank you', { x: 1, y: 3, w: 11, h: 1, fontSize: 40, align: 'center' });
  return Buffer.from((await presentation.write({ outputType: 'uint8array' })) as Uint8Array);
}

const deck = {
  deck: 1,
  name: 'Q3 review',
  accent: '#1a7f5a',
  pages: [
    { layout: 'cover', heading: 'Q3 review', subheading: 'October 2026' },
    {
      heading: 'Key points',
      points: ['Revenue up 12%', '30k new users', 'Churn down to 2.1%'],
      picture: 'chart.png',
      caption: 'Monthly revenue',
      speakerNotes: 'Start with revenue, then users.',
    },
    { heading: 'What we will do next', points: ['Ship the mobile app', 'Open two new regions', 'Hire four engineers'] },
    { layout: 'statement', heading: 'Keep the pace', subheading: 'Same team, bigger goals' },
  ],
};

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Weekend in Sacramento</title>
<link rel="stylesheet" href="style.css"></head>
<body>
<header><h1>Weekend in Sacramento</h1><p>Saturday sunny, a high of 74°F; Sunday may rain after 2 pm.</p></header>
<main>
<section><h2>Saturday</h2><ul><li>River walk before noon</li><li>Lunch at the Public Market</li><li>Crocker Art Museum</li></ul></section>
<section><h2>Sunday</h2><ul><li>Farmers market (8–12)</li><li>Old Sacramento if it stays dry</li></ul></section>
<img src="chart.png" alt="Budget chart">
<p>Budget: <strong>$280</strong> of $300.</p>
<button id="count" type="button">Liked 0 times</button>
</main>
<script>let n = 0; document.getElementById('count').addEventListener('click', e => { e.target.textContent = 'Liked ' + ++n + ' times'; });</script>
</body></html>`;

const css =
  'body{font-family:system-ui,sans-serif;margin:0;color:#1f2328}header{background:#1a7f5a;color:white;padding:24px 40px}main{padding:24px 40px;display:grid;gap:12px}section{border:1px solid #dde3e8;border-radius:12px;padding:8px 20px}img{max-width:420px;border-radius:8px}button{padding:8px 16px;border-radius:8px;border:1px solid #1a7f5a;background:white;color:#1a7f5a}';

const csv =
  'name,team,start,notes\r\nAda,Platform,2026-03-01,"Leads the ""core"" rewrite"\r\nGrace,Mobile,2026-05-15,"Remote, Pacific time"\r\nLinus,Infra,2026-07-20,On call in October\r\n';

const markdown = [
  '# Packing list',
  '',
  'For the Kyoto trip, **5 nights**.',
  '',
  '- Passport and the JR pass voucher',
  '- Two layers: mornings are 9°C',
  '- Walking shoes',
  '',
  '```text',
  'Flight: NH 7, departs 13:05',
  '```',
].join('\n');

type Sample = { mime: string; kind: WorkspaceAsset['kind']; bytes: () => Buffer | Promise<Buffer> };

const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
} as const;
const reportPdf = () =>
  pdf('Quarterly report', [
    ['Revenue grew 12% over Q2.', 'New users: 30,400.', 'Churn fell to 2.1%.'],
    ['Outlook', 'Two new regions open in Q4.', 'Hiring: four engineers.'],
  ]);

/** The sample for each extension; a path with another one is read as a small text file. */
const samples: Record<string, Sample> = {
  pdf: { mime: MIME.pdf, kind: 'file', bytes: reportPdf },
  docx: { mime: MIME.docx, kind: 'file', bytes: docx },
  xlsx: { mime: MIME.xlsx, kind: 'file', bytes: xlsx },
  pptx: { mime: MIME.pptx, kind: 'file', bytes: pptx },
  png: { mime: 'image/png', kind: 'image', bytes: chartPng },
  html: { mime: 'text/html', kind: 'html', bytes: () => Buffer.from(html) },
  css: { mime: 'text/css', kind: 'text', bytes: () => Buffer.from(css) },
  csv: { mime: 'text/csv', kind: 'text', bytes: () => Buffer.from(csv) },
  md: { mime: 'text/markdown', kind: 'text', bytes: () => Buffer.from(markdown) },
  json: { mime: 'application/json', kind: 'text', bytes: () => Buffer.from(JSON.stringify(deck, null, 2)) },
  txt: { mime: 'text/plain', kind: 'text', bytes: () => Buffer.from('Plain notes.\nSecond line.\n') },
};

/** What asset.save wrote, by path. */
const saved = new Map<string, Buffer>();

const versionOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 12);

async function assetOf(path: string): Promise<WorkspaceAsset> {
  const name = path.split('/').pop() || path;
  const extension = name.split('.').at(-1)?.toLowerCase() ?? '';
  const sample = samples[extension] ?? samples.txt!;
  const bytes = saved.get(path) ?? (await sample.bytes());
  return {
    path,
    name,
    mime: sample.mime,
    size: bytes.length,
    data: bytes.toString('base64'),
    version: versionOf(bytes),
    kind: sample.kind,
  };
}

const FILES = '/work/files';
// The main conversation's newest reply links the samples, and a document card follows it.
const reply: ChatItem = {
  id: 'preview-files',
  kind: 'agent',
  done: true,
  at: minutesAgo(6),
  phase: 'final_answer',
  text: [
    'Here is everything from this week:',
    '',
    `- [Q3 review deck](${FILES}/q3-review.deck.json) and [the pitch](${FILES}/pitch.pptx)`,
    `- [Quarterly report](${FILES}/report.pdf), [offsite notes](${FILES}/offsite-notes.docx), [budget](${FILES}/budget.xlsx)`,
    `- [Weekend page](${FILES}/weekend/index.html), [team list](${FILES}/team.csv), [packing list](${FILES}/packing.md)`,
    `- [Revenue chart](${FILES}/chart.png)`,
  ].join('\n'),
};
const card: ChatItem = {
  id: 'preview-doc',
  kind: 'doc',
  docId: docs[0]!.docId,
  title: docs[0]!.title,
  summary: 'Three places for Saturday dinner; Kru fits the group best.',
  updatedAt: docs[0]!.updatedAt,
};
conversations.get(MAIN)?.history.push(reply, card);

export const preview: MockDomain = {
  handlers: {
    'doc.get': (client, { requestId, docId }) => client.send({ t: 'doc.content', requestId, doc: docOf(docId) }),
    'asset.get': async (client, { requestId, path }) =>
      client.send({ t: 'asset.result', requestId, asset: await assetOf(path) }),
    'asset.save': async (client, { requestId, path, data, version }) => {
      const current = await assetOf(path);
      if (current.version !== version) {
        client.send({
          t: 'asset.result',
          requestId,
          error: { code: 'conflict', message: 'The file changed since it was opened. Reopen it to see the new one.' },
        });
        return;
      }
      saved.set(path, Buffer.from(data, 'utf8'));
      client.send({ t: 'asset.result', requestId, asset: await assetOf(path) });
    },
    // The host turns an Office file into a PDF, which takes a moment.
    'office.preview': async (client, { requestId, path }) => {
      await sleep(1200);
      const name = `${(path.split('/').pop() || path).replace(/\.[^.]+$/, '')}.pdf`;
      const bytes = pdf(name, [['The layout preview of this file, as the host renders it.']]);
      client.send({
        t: 'office.result',
        requestId,
        asset: {
          path,
          name,
          mime: MIME.pdf,
          size: bytes.length,
          data: bytes.toString('base64'),
          kind: 'file',
        },
      });
    },
  },
};
