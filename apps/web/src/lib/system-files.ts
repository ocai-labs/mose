// System Files page: pure helpers for the tree, the "About this file" note and the host's refusals.
import type { FileAbout, FileWriter, HandEdits, SystemFileEntry } from '@mose/protocol';
import { t } from './i18n.ts';

export const writerLabels = (): Record<FileWriter, string> => ({
  user: t('User'),
  agent: t('Agent'),
  system: t('System generated'),
});
export const handEditLabels = (): Record<HandEdits, string> => ({
  kept: t('Manual edits are kept'),
  overwritten: t('Manual edits are overwritten'),
  readOnly: t('Read-only'),
});

/** The note's lines: purpose, then writers · manual edits (· read-only), then the note. */
export function aboutLines(about: FileAbout): { purpose: string; meta: string; note?: string } {
  const writers = writerLabels();
  const meta = [
    t('Written by: {writers}', { writers: about.writers.map(writer => writers[writer]).join(', ') }),
    handEditLabels()[about.handEdits],
  ];
  if (about.readOnly && about.handEdits !== 'readOnly') meta.push(t('Read-only'));
  return {
    purpose: aboutText(about.purpose),
    meta: meta.join(' · '),
    ...(about.note ? { note: aboutText(about.note) } : {}),
  };
}

export type FileNode =
  | { kind: 'folder'; name: string; path: string; children: FileNode[] }
  | { kind: 'file'; name: string; path: string; entry: SystemFileEntry };

/** Folders (also empty ones) before files, each sorted by name; paths are `a/b/c` without a leading slash. */
export function buildTree(folders: readonly string[], files: readonly SystemFileEntry[]): FileNode[] {
  const root: FileNode & { kind: 'folder' } = { kind: 'folder', name: '', path: '', children: [] };
  const index = new Map<string, FileNode & { kind: 'folder' }>([['', root]]);
  const folder = (path: string): FileNode & { kind: 'folder' } => {
    const found = index.get(path);
    if (found) return found;
    const cut = path.lastIndexOf('/');
    const node: FileNode & { kind: 'folder' } = { kind: 'folder', name: path.slice(cut + 1), path, children: [] };
    folder(cut < 0 ? '' : path.slice(0, cut)).children.push(node);
    index.set(path, node);
    return node;
  };
  for (const path of folders) if (path) folder(path);
  for (const entry of files) {
    const cut = entry.path.lastIndexOf('/');
    folder(cut < 0 ? '' : entry.path.slice(0, cut)).children.push({
      kind: 'file',
      name: entry.path.slice(cut + 1),
      path: entry.path,
      entry,
    });
  }
  const sort = (nodes: FileNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind === b.kind) return a.name.localeCompare(b.name, 'en');
      return a.kind === 'folder' ? -1 : 1;
    });
    for (const node of nodes) if (node.kind === 'folder') sort(node.children);
  };
  sort(root.children);
  return root.children;
}

/** The folders that must be open for `path` to show: people and people/work for people/work/a.md. */
export function ancestors(path: string): string[] {
  const parts = path.split('/');
  parts.pop();
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A leading `---` YAML block (people pages) apart from the Markdown body, so it shows as code, not text and rules. */
export function splitFrontmatter(text: string): { frontmatter?: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
  return match ? { frontmatter: match[1]!, body: text.slice(match[0].length) } : { body: text };
}

/** JSON pretty-printed for reading; anything unparsable as it is. */
export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * The host's notes are fixed English sentences (apps/host/src/memory/system-files.ts); the ones the page knows are
 * shown in its language, any other as the host wrote it. Read when shown, so the page's language applies.
 */
const aboutTexts: Record<string, () => string> = {
  'Persona and communication style: who the agent is, its name, how it speaks, and its principles. Loaded at the start of each conversation.':
    () =>
      t(
        'Persona and communication style: who the agent is, its name, how it speaks, and its principles. Loaded at the start of each conversation.',
      ),
  'This file belongs to you; the agent changes only its Name line, when you rename it.': () =>
    t('This file belongs to you; the agent changes only its Name line, when you rename it.'),
  'Working notes about you: name, preferences, recent developments, and things to avoid. Loaded at the start of each conversation.':
    () =>
      t(
        'Working notes about you: name, preferences, recent developments, and things to avoid. Loaded at the start of each conversation.',
      ),
  'The agent updates this when you ask it to remember something or during nightly consolidation, building on your edits.':
    () =>
      t(
        'The agent updates this when you ask it to remember something or during nightly consolidation, building on your edits.',
      ),
  'Current tasks and commitments, including pending and completed items. Loaded at the start of each conversation.':
    () =>
      t(
        'Current tasks and commitments, including pending and completed items. Loaded at the start of each conversation.',
      ),
  'The agent adds, checks off, or removes entries after conversations.': () =>
    t('The agent adds, checks off, or removes entries after conversations.'),
  'Procedural memory: the agent’s own guide to conventions, website and tool quirks, and lessons learned. Loaded at the start of each conversation.':
    () =>
      t(
        'Procedural memory: the agent’s own guide to conventions, website and tool quirks, and lessons learned. Loaded at the start of each conversation.',
      ),
  'Memory index: one line per file, describing its contents and size. The agent uses it to choose files to read. Loaded at the start of each conversation.':
    () =>
      t(
        'Memory index: one line per file, describing its contents and size. The agent uses it to choose files to read. Loaded at the start of each conversation.',
      ),
  'Its file list is regenerated whenever memory changes; read-only.': () =>
    t('Its file list is regenerated whenever memory changes; read-only.'),
  'Candidate memories from conversations are recorded here with their trust status, then accepted or discarded during nightly consolidation. Not included in conversation context.':
    () =>
      t(
        'Candidate memories from conversations are recorded here with their trust status, then accepted or discarded during nightly consolidation. Not included in conversation context.',
      ),
  'The system parses each line and removes processed entries during consolidation, so this file is read-only. Ask the agent to forget an item in chat.':
    () =>
      t(
        'The system parses each line and removes processed entries during consolidation, so this file is read-only. Ask the agent to forget an item in chat.',
      ),
  'Proactive contact preferences: Tell me about / Never tell me about / When / How. The agent reads this before proactively messaging you.':
    () =>
      t(
        'Proactive contact preferences: Tell me about / Never tell me about / When / How. The agent reads this before proactively messaging you.',
      ),
  'The When section must list readable time windows, one per line. The agent changes this file only when you ask in chat.':
    () =>
      t(
        'The When section must list readable time windows, one per line. The agent changes this file only when you ask in chat.',
      ),
  'Heartbeat checklist: one item per line, checked during the morning review. The agent only notifies you when needed. This file contains the checklist, not results.':
    () =>
      t(
        'Heartbeat checklist: one item per line, checked during the morning review. The agent only notifies you when needed. This file contains the checklist, not results.',
      ),
  'The agent changes this file only when you ask in chat.': () =>
    t('The agent changes this file only when you ask in chat.'),
  'A short summary of how to work well with you. The agent distills it each night from its daily reflections and reads it at the start of each conversation, so the lessons carry over.':
    () =>
      t(
        'A short summary of how to work well with you. The agent distills it each night from its daily reflections and reads it at the start of each conversation, so the lessons carry over.',
      ),
  'Rewritten after each new reflection, building on your edits: remove a line you disagree with and it stays gone.':
    () =>
      t(
        'Rewritten after each new reflection, building on your edits: remove a line you disagree with and it stays gone.',
      ),
  'The agent wrote this note to itself at the end of the day. It looks back on your conversations and works out what helped, what missed, and what to do differently next time. Treat it as one day’s impressions, which later days may revise. Not loaded into conversations.':
    () =>
      t(
        'The agent wrote this note to itself at the end of the day. It looks back on your conversations and works out what helped, what missed, and what to do differently next time. Treat it as one day’s impressions, which later days may revise. Not loaded into conversations.',
      ),
  'The numbers at the top are counted by the host, not written by the model. You can edit it at any time.': () =>
    t('The numbers at the top are counted by the host, not written by the model. You can edit it at any time.'),
  'Daily notes: key points and verified facts recorded after conversations, one file per day.': () =>
    t('Daily notes: key points and verified facts recorded after conversations, one file per day.'),
  'The agent only appends; it does not rewrite existing content.': () =>
    t('The agent only appends; it does not rewrite existing content.'),
  'A page for an important person. Frontmatter records display_name / summary / rank / updated; the body contains Facts and History.':
    () =>
      t(
        'A page for an important person. Frontmatter records display_name / summary / rank / updated; the body contains Facts and History.',
      ),
  'Maintained during nightly consolidation. Your edits are kept, though they may be merged or reworded.': () =>
    t('Maintained during nightly consolidation. Your edits are kept, though they may be merged or reworded.'),
  'Long-term projects: goals, progress, decisions, and next steps. Moved to archive/ when complete.': () =>
    t('Long-term projects: goals, progress, decisions, and next steps. Moved to archive/ when complete.'),
  'Topic profile: preferences and knowledge about a subject such as food or travel.': () =>
    t('Topic profile: preferences and knowledge about a subject such as food or travel.'),
  'Maintained during nightly consolidation; your edits are kept.': () =>
    t('Maintained during nightly consolidation; your edits are kept.'),
  'Preferences and knowledge organized by topic.': () => t('Preferences and knowledge organized by topic.'),
  'Archive of completed projects and infrequently used content. Not included in conversation context; searched when needed.':
    () =>
      t(
        'Archive of completed projects and infrequently used content. Not included in conversation context; searched when needed.',
      ),
  'A file in the memory directory. The agent reads it as needed using INDEX.md and may update it during consolidation.':
    () =>
      t(
        'A file in the memory directory. The agent reads it as needed using INDEX.md and may update it during consolidation.',
      ),
};
export const aboutText = (text: string) => (Object.hasOwn(aboutTexts, text) ? aboutTexts[text]!() : text);

/** The host's refusals of a file request, likewise. */
const fileErrors: Record<string, () => string> = {
  'This is not a file in memory.': () => t('This is not a file in memory.'),
  'This file does not exist.': () => t('This file does not exist.'),
  'This file is read-only.': () => t('This file is read-only.'),
  'A file is limited to 100000 characters.': () => t('A file is limited to {count} characters.', { count: 100000 }),
  'This file is too large to edit here.': () => t('This file is too large to edit here.'),
  'This file has changed. Reopen it before editing.': () => t('This file has changed. Reopen it before editing.'),
  'Memory is being updated; try again in a moment.': () => t('Memory is being updated; try again in a moment.'),
  'Version history is not available.': () => t('Version history is not available.'),
  'This file does not exist in that version.': () => t('This file does not exist in that version.'),
};
export const fileErrorText = (text: string) => (Object.hasOwn(fileErrors, text) ? fileErrors[text]!() : text);

/** The host's refusal of a save or restore whose version is no longer the file's. */
export const isStaleRefusal = (text: string) => text === 'This file has changed. Reopen it before editing.';

/**
 * The editor of one file. A draft remembers the version it started from, and Save sends that one: a newer change
 * (the agent's, or one seen after a reload) is never overwritten by a draft that did not see it. After a stale
 * refusal, reloading shows the latest file and keeps the draft's text apart, to copy from.
 */
export interface Editor {
  draft?: { text: string; version: string } | undefined;
  /** The host refused a save because the file changed after the draft began. */
  stale: boolean;
  /** A draft's text kept across a reload. */
  kept?: string | undefined;
}

export type EditorAction =
  | { type: 'edit'; file: { content: string; version: string } }
  | { type: 'change'; text: string }
  | { type: 'close' }
  | { type: 'stale' }
  | { type: 'reload' }
  | { type: 'dismissKept' };

export const EMPTY_EDITOR: Editor = { stale: false };

export function editorReducer(state: Editor, action: EditorAction): Editor {
  switch (action.type) {
    case 'edit':
      return { ...state, draft: { text: action.file.content, version: action.file.version }, stale: false };
    case 'change':
      return state.draft ? { ...state, draft: { ...state.draft, text: action.text } } : state;
    case 'close':
      return { ...state, draft: undefined, stale: false };
    case 'stale':
      return { ...state, stale: true };
    case 'reload':
      return { draft: undefined, stale: false, kept: state.draft?.text ?? state.kept };
    case 'dismissKept':
      return { ...state, kept: undefined };
  }
}
