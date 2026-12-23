// Memory as the rest of the host uses it: the files, their search index and history, the resident core for the
// prompt, and notes with their trust. A turn that used the browser makes its notes untrusted, also the notes it made
// before it opened the browser (web pages can carry instructions, so nothing a page said becomes a trusted fact).
import { join } from 'node:path';
import { SYNTHESIS_FILE } from './dreams.ts';
import { MemoryGit } from './git.ts';
import { MemorySearch } from './search.ts';
import { MemoryStore, RESIDENT } from './store.ts';

export interface NoteSource {
  /** The conversation the note comes from (MAIN or a topic id). */
  conversation: string;
  turnId: string;
  itemId: string;
  browserUsed: boolean;
}

export class Memory {
  readonly store: MemoryStore;
  readonly search: MemorySearch;
  readonly git: MemoryGit;
  /** Notes per turn, by item id, so the browser can taint a turn's earlier notes. */
  #turnNotes = new Map<string, Set<string>>();
  #untrusted = new Set<string>();
  #changed = false;

  constructor(directory: string, indexFile: string = join(directory, '..', 'index.db'), log?: (line: string) => void) {
    this.store = new MemoryStore(directory);
    this.search = new MemorySearch(indexFile, this.store);
    this.git = new MemoryGit(directory, log);
    this.git.commit('Memory as found at start');
  }

  agentName(): string {
    return this.store.agentName();
  }

  /** SOUL, USER, NOW, AGENTS and INDEX within their budgets, for the system prompt, then the nightly synthesis once
   * there is one (dreams.ts). */
  core(): string {
    const synthesis = this.store.read(SYNTHESIS_FILE).trim() ? [SYNTHESIS_FILE] : [];
    return [...RESIDENT, ...synthesis]
      .map(path => {
        const { text, truncated } = this.store.readBudgeted(path);
        return `## ${path}${truncated ? ' (truncated)' : ''}\n\n${text.trim()}`;
      })
      .join('\n\n');
  }

  note(text: string, source: NoteSource): { trust: 'trusted' | 'untrusted' } {
    const trust = source.browserUsed || this.#untrusted.has(source.turnId) ? 'untrusted' : 'trusted';
    const notes = this.#turnNotes.get(source.turnId) ?? new Set<string>();
    notes.add(source.itemId);
    this.#turnNotes.set(source.turnId, notes);
    this.store.appendInbox({
      at: new Date().toISOString(),
      trust,
      conversationId: source.conversation,
      turnId: source.turnId,
      itemId: source.itemId,
      text,
    });
    this.search.updateFile('inbox.md');
    this.#changed = true;
    return { trust };
  }

  /** The turn used the browser: its notes so far, and any it makes later, are untrusted. */
  untrustTurn(turnId: string): void {
    if (this.#untrusted.has(turnId)) return;
    this.#untrusted.add(turnId);
    const notes = this.#turnNotes.get(turnId);
    if (!notes?.size) return;
    const inbox = this.store.read('inbox.md');
    let next = inbox;
    for (const entry of this.store.readInbox())
      if (entry.turnId === turnId && notes.has(entry.itemId) && entry.trust === 'trusted')
        next = next.replace(entry.raw, entry.raw.replace('] [trusted] [src:', '] [untrusted] [src:'));
    if (next !== inbox) {
      this.store.writeWhole('inbox.md', next);
      this.search.updateFile('inbox.md');
    }
  }

  /**
   * The turn was dropped from the history (a scheduled run with no change): its inbox notes go too, so nothing is
   * learned from a turn that, as far as the conversation knows, never happened. Call it before turnEnded.
   */
  dropTurn(turnId: string): void {
    const notes = this.#turnNotes.get(turnId);
    if (!notes?.size) return;
    const entries = this.store.readInbox().filter(entry => entry.turnId === turnId && notes.has(entry.itemId));
    this.#turnNotes.delete(turnId);
    if (!entries.length) return;
    this.store.clearInbox(entries);
    this.search.updateFile('inbox.md');
  }

  /** A turn ended: what it changed becomes one commit. */
  turnEnded(turnId: string): void {
    this.#turnNotes.delete(turnId);
    this.#untrusted.delete(turnId);
    if (!this.#changed) return;
    this.#changed = false;
    this.git.commit(`Notes from turn ${turnId}`);
  }

  close() {
    this.search.close();
  }
}
