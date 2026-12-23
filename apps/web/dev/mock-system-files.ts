// System Files: the memory folder's tree, files and history, on the dev mock host (mock-domains.ts). Files live in
// memory here with a version and a history of their own; writes and restores keep the real host's rules that the page
// shows (read-only files, stale versions). Dev only.
import { createHash, randomBytes } from 'node:crypto';
import type { FileAbout, MemoryCommit, SystemFileContent, SystemFileEntry } from '@mose/protocol';
import type { Client } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';

interface MockFile {
  content: string;
  modifiedAt: string;
  /** Newest first, each with the text it had then. */
  history: (MemoryCommit & { content: string })[];
}

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const hash = () => randomBytes(20).toString('hex');
const versionOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** The notes the real host gives (apps/host/src/memory/system-files.ts), for the files seeded here. */
const ABOUT: [RegExp, Omit<FileAbout, 'known'>][] = [
  [
    /^SOUL\.md$/u,
    {
      purpose:
        'Persona and communication style: who the agent is, its name, how it speaks, and its principles. Loaded at the start of each conversation.',
      writers: ['user'],
      handEdits: 'kept',
      readOnly: false,
      note: 'This file belongs to you; the agent changes only its Name line, when you rename it.',
    },
  ],
  [
    /^USER\.md$/u,
    {
      purpose:
        'Working notes about you: name, preferences, recent developments, and things to avoid. Loaded at the start of each conversation.',
      writers: ['user', 'agent'],
      handEdits: 'kept',
      readOnly: false,
      note: 'The agent updates this when you ask it to remember something or during nightly consolidation, building on your edits.',
    },
  ],
  [
    /^NOW\.md$/u,
    {
      purpose:
        'Current tasks and commitments, including pending and completed items. Loaded at the start of each conversation.',
      writers: ['user', 'agent'],
      handEdits: 'kept',
      readOnly: false,
      note: 'The agent adds, checks off, or removes entries after conversations.',
    },
  ],
  [
    /^INDEX\.md$/u,
    {
      purpose:
        'Memory index: one line per file, describing its contents and size. The agent uses it to choose files to read. Loaded at the start of each conversation.',
      writers: ['system'],
      handEdits: 'overwritten',
      readOnly: true,
      note: 'Its file list is regenerated whenever memory changes; read-only.',
    },
  ],
  [
    /^inbox\.md$/u,
    {
      purpose:
        'Candidate memories from conversations are recorded here with their trust status, then accepted or discarded during nightly consolidation. Not included in conversation context.',
      writers: ['agent'],
      handEdits: 'overwritten',
      readOnly: true,
      note: 'The system parses each line and removes processed entries during consolidation, so this file is read-only. Ask the agent to forget an item in chat.',
    },
  ],
  [
    /^journal\/[^/]+\.md$/u,
    {
      purpose: 'Daily notes: key points and verified facts recorded after conversations, one file per day.',
      writers: ['agent', 'user'],
      handEdits: 'kept',
      readOnly: false,
      note: 'The agent only appends; it does not rewrite existing content.',
    },
  ],
  [
    /^people\/[^/]+\.md$/u,
    {
      purpose:
        'A page for an important person. Frontmatter records display_name / summary / rank / updated; the body contains Facts and History.',
      writers: ['agent', 'user'],
      handEdits: 'kept',
      readOnly: false,
      note: 'Maintained during nightly consolidation. Your edits are kept, though they may be merged or reworded.',
    },
  ],
  [
    /^dreams\/SYNTHESIS\.md$/u,
    {
      purpose:
        'A short summary of how to work well with you. The agent distills it each night from its daily reflections and reads it at the start of each conversation, so the lessons carry over.',
      writers: ['agent', 'user'],
      handEdits: 'kept',
      readOnly: false,
      note: 'Rewritten after each new reflection, building on your edits: remove a line you disagree with and it stays gone.',
    },
  ],
  [
    /^dreams\/[^/]+\.md$/u,
    {
      purpose:
        'The agent wrote this note to itself at the end of the day. It looks back on your conversations and works out what helped, what missed, and what to do differently next time. Treat it as one day’s impressions, which later days may revise. Not loaded into conversations.',
      writers: ['agent', 'user'],
      handEdits: 'kept',
      readOnly: false,
      note: 'The numbers at the top are counted by the host, not written by the model. You can edit it at any time.',
    },
  ],
  [
    /^topics\/[^/]+\/PROFILE\.md$/u,
    {
      purpose: 'Topic profile: preferences and knowledge about a subject such as food or travel.',
      writers: ['agent', 'user'],
      handEdits: 'kept',
      readOnly: false,
      note: 'Maintained during nightly consolidation; your edits are kept.',
    },
  ],
];
const GENERIC: FileAbout = {
  purpose:
    'A file in the memory directory. The agent reads it as needed using INDEX.md and may update it during consolidation.',
  writers: ['agent', 'user'],
  handEdits: 'kept',
  readOnly: false,
  known: false,
};
const aboutFor = (path: string): FileAbout => {
  const found = ABOUT.find(([pattern]) => pattern.test(path));
  return found ? { ...found[1], known: true } : GENERIC;
};

const folders = ['journal', 'people', 'projects', 'topics', 'topics/food'];
const files = new Map<string, MockFile>();

function seed(path: string, versions: [days: number, message: string, content: string][]) {
  const history = versions
    .map(([days, message, content]) => ({ hash: hash(), date: daysAgo(days), message, content }))
    .reverse();
  files.set(path, { content: history[0]!.content, modifiedAt: history[0]!.date, history });
}

seed('SOUL.md', [
  [
    30,
    'Memory as found at start',
    '# SOUL\n\n<!-- This file belongs to the user; only the user edits it. -->\nName: Mose\n\nYou are the user’s personal assistant for everyday tasks. Be concise, warm and honest, in the user’s language; respect their preferences and say when you are unsure.\n',
  ],
]);
seed('USER.md', [
  [30, 'Memory as found at start', '# USER\n'],
  [12, 'Nightly consolidation', '# USER\n\n- Lives in Hangzhou; works from home on Fridays\n- Prefers aisle seats\n'],
  [
    2,
    'User remembered: USER.md',
    '# USER\n\n- Lives in Hangzhou; works from home on Fridays\n- Prefers aisle seats\n- Likes gardening on weekends 📌\n- Avoids red-eye flights 📌\n',
  ],
]);
seed('NOW.md', [
  [30, 'Memory as found at start', '# NOW\n'],
  [
    1,
    'Checkpoint: Weekend plans',
    '# NOW\n\n- [ ] Book the dentist before Friday (2026-12-06)\n- [ ] Water the plants while Alex is away (2026-12-06)\n- [x] Renew the library card (2026-12-01)\n',
  ],
]);
seed('AGENTS.md', [
  [
    30,
    'Memory as found at start',
    '# AGENTS\n\n<!-- Working methods, site quirks and lessons (not facts about the user). -->\n- Check the train site’s seat map before booking; it hides aisle seats until the last step\n',
  ],
]);
seed('INDEX.md', [
  [
    1,
    'Checkpoint: Weekend plans',
    '# Memory index\n\n- SOUL.md: persona and name\n- USER.md: the user’s profile and preferences\n- NOW.md: current work and commitments\n- AGENTS.md: methods and lessons\n\n## Files\n\n- AGENTS.md — AGENTS (64 tokens)\n- NOW.md — NOW (58 tokens)\n- USER.md — USER (52 tokens)\n- people/alex.md — Alex: Neighbour, keeps a spare key (96 tokens)\n- topics/food/PROFILE.md — Food (70 tokens)\n- journal/ — 2 daily files, latest 2026-12-06\n',
  ],
]);
seed('inbox.md', [
  [
    0,
    'Notes from turn t-42',
    '# Inbox\n- [2026-12-06T09:12:00.000Z] [trusted] [src:main/t-42/i-3] Prefers window seats on short flights\n- [2026-12-06T09:30:00.000Z] [untrusted] [src:main/t-43/i-1] The bakery on Wulin Road closes at 18:00\n',
  ],
]);
seed('journal/2026-12-05.md', [
  [
    2,
    'Checkpoint: Flights',
    '## 09:10–09:40 · Main chat\n\nLooked for flights to Chengdu; picked the 10:05 departure with an aisle seat.\n',
  ],
]);
seed('journal/2026-12-06.md', [
  [
    1,
    'Checkpoint: Weekend plans',
    '## 18:02–18:20 · Weekend plans\n\nPlanned the weekend: gardening on Saturday, dinner with Alex on Sunday.\n\n### Verified extraction\n\n- Alex is away next week\n',
  ],
]);
const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString('sv');
seed(`dreams/${yesterday}.md`, [
  [
    0,
    `Dream for ${yesterday}, synthesis rewritten`,
    `---\ndate: ${yesterday}\nwindow_start: ${yesterday} 04:00 UTC+08:00\nwindow_end: next day 04:00 UTC+08:00\nuser_turns: 23\ncorrected_turns: 1\ncorrection_free_rate: 0.96\nopen_commitments: 2\n---\n\n# Dream: ${yesterday}\n\nI am fairly sure the user plans trips well ahead and wants the options narrowed to two or three, not listed in full. I am less sure how much they want to spend on the ryokan, and should ask rather than guess.\n\nWhat is alive tonight is the Kyoto trip: the ryokan has not answered about the late check-in, and I promised to look at dinner places near it once it does. The dentist still needs booking before Friday.\n\nWhere I helped today was the flight search: one clear pick with an aisle seat. Where I missed: I quoted a price without tax and was corrected; from now on I give the full price first.\n\n**Tomorrow's first move:** Check whether the ryokan answered about the late check-in before suggesting dinner places.\n`,
  ],
]);
seed('dreams/SYNTHESIS.md', [
  [
    0,
    `Dream for ${yesterday}, synthesis rewritten`,
    "# How to work with the user\n\n## Who they are and how to act for them\n\nThey plan ahead and decide fast once the options are narrowed. Answer in Chinese, give two or three picks with the full price first, and check the official site before quoting rules.\n\n## What they value\n\n- Aisle seats and no red-eye flights\n- Weekends kept for gardening\n\n## Boundaries\n\n- Never book or pay without asking\n\n## Current frictions\n\n- Quoted a price without tax (since 2026-12-10)\n\n## What I'm still unsure about\n\n- How much they want to spend on the ryokan\n",
  ],
]);
seed('people/alex.md', [
  [
    3,
    'Nightly consolidation',
    '---\ndisplay_name: Alex\nsummary: Neighbour, keeps a spare key\nrank: 2\nupdated: 2026-12-04\n---\n<!-- This is the assistant’s understanding of this person and may be outdated; defer to the user’s latest account. -->\n# Alex\n\n## Facts\n- Lives next door\n- Keeps a spare key\n\n## History\n- 2026-12-04 Will be away next week\n',
  ],
]);
seed('topics/food/PROFILE.md', [
  [
    5,
    'Nightly consolidation',
    '---\nupdated: 2026-12-02\nentries: 3\n---\n<!-- This is the assistant’s understanding of the user’s preferences in this domain and may be outdated; defer to the user’s latest account. -->\n# Food\n\n## Tastes\n- Likes spicy Sichuan dishes\n- No coriander\n\n## Places\n- Favourite bakery on Wulin Road\n',
  ],
]);

const entryOf = (path: string, file: MockFile): SystemFileEntry => ({
  path,
  format: 'markdown',
  size: Buffer.byteLength(file.content),
  modifiedAt: file.modifiedAt,
  readOnly: aboutFor(path).readOnly,
});
const contentOf = (path: string, file: MockFile): SystemFileContent => ({
  ...entryOf(path, file),
  content: file.content,
  truncated: false,
  version: versionOf(file.content),
  about: aboutFor(path),
  history: file.history.map(({ hash, date, message }) => ({ hash, date, message })),
});

/** Every memory file and its text, for the mock search. */
export const memoryFiles = (): [string, string][] => [...files].map(([path, file]) => [path, file.content]);

const refuse = (client: Client, requestId: string, message: string) =>
  client.send({ t: 'error', code: 'input', message, requestId });

function save(client: Client, requestId: string, path: string, content: string, version: string, message: string) {
  const file = files.get(path);
  if (!file) return refuse(client, requestId, 'This file does not exist.');
  if (aboutFor(path).readOnly) return refuse(client, requestId, 'This file is read-only.');
  if (version !== versionOf(file.content))
    return refuse(client, requestId, 'This file has changed. Reopen it before editing.');
  if (/password\s*[:=]/iu.test(content)) return refuse(client, requestId, 'Contains sensitive information');
  if (content !== file.content) {
    file.content = content;
    file.modifiedAt = new Date().toISOString();
    file.history.unshift({ hash: hash(), date: file.modifiedAt, message, content });
  }
  client.send({ t: 'files.content', requestId, saved: true, file: contentOf(path, file) });
}

export const systemFiles: MockDomain = {
  handlers: {
    'files.list': (client, { requestId }) =>
      client.send({
        t: 'files.listing',
        requestId,
        folders,
        files: [...files].map(([path, file]) => entryOf(path, file)),
      }),
    'files.read': (client, { requestId, path }) => {
      const file = files.get(path);
      if (!file) return refuse(client, requestId, 'This file does not exist.');
      client.send({ t: 'files.content', requestId, file: contentOf(path, file) });
    },
    'files.write': (client, { requestId, path, content, version }) =>
      save(client, requestId, path, content, version, `User edit: ${path}`),
    'files.restore': (client, { requestId, path, hash: at, version }) => {
      const old = files.get(path)?.history.find(commit => commit.hash === at);
      if (!old) return refuse(client, requestId, 'This file does not exist in that version.');
      save(client, requestId, path, old.content, version, `User restored ${path} to ${at.slice(0, 7)}`);
    },
  },
};
