// The agent's own name and avatar put together for the host (app.ts): self_set (self-set.ts), the first-run intro in
// main (first-run.ts), and what a rename reaches: SOUL.md, a host note for every other conversation's next turn (each
// window keeps the prompt it started with, the old name in it), and the Identity tab for every page. The avatar is
// the user's setting, as if picked on the Identity tab, so every page gets it.
import { MAIN } from '@mose/protocol';
import type { Conversations } from '../chat/conversations.ts';
import type { TranscriptStore } from '../chat/transcript.ts';
import { AGENT_NAME_NOTE, DEFAULT_AGENT_NAME, nameAgent, renamedNote } from '../memory/agent-name.ts';
import type { Memory } from '../memory/memory.ts';
import type { HostTool } from '../tools/host-tool.ts';
import type { WorkFiles } from '../work/files.ts';
import type { RequestCards } from './cards.ts';
import { FIRST_RUN_SHOWN, FirstRun } from './first-run.ts';
import { pickedOnCard, selfSetTools } from './self-set.ts';

/** How far back in a conversation a picked avatar is looked for. */
const PICKED_ITEMS = 1000;

export interface AgentSelfDeps {
  memory: Memory;
  /** The transcript: main's items and meta. */
  store: TranscriptStore;
  cards: Pick<RequestCards, 'hostCard'>;
  /** Made after this (their tools come from here). */
  conversations(): Conversations | undefined;
  /** Saves the avatar setting (a data URL, or null for the stock one); throws a SettingsRefusal when it is not one. */
  setAvatar(dataUrl: string | null): void;
  /** /work, where an avatar comes from. */
  files?: Pick<WorkFiles, 'read'> | undefined;
  /** The name changed: pages get the Identity tab again. */
  identityChanged(): void;
}

export function agentSelf(deps: AgentSelfDeps): { tools: HostTool[]; firstRun: FirstRun } {
  const { memory, store } = deps;
  const main = () => deps.conversations()?.main;
  /** `from`: the conversation whose turn renamed (its tool result says so already). */
  const rename = async (name: string, from: string) => {
    const changed = await nameAgent(memory, name);
    if (!changed) return false;
    for (const conversation of deps.conversations()?.all() ?? [])
      if (conversation.id !== from) conversation.hostNote(renamedNote(name), AGENT_NAME_NOTE);
    deps.identityChanged();
    return true;
  };
  const tools = selfSetTools({
    rename,
    setAvatar: deps.setAvatar,
    files: deps.files,
    picked: (conversation, path) => pickedOnCard(store.page(conversation, undefined, PICKED_ITEMS).items, path),
  });
  const firstRun = new FirstRun({
    // New: the default name, an empty main chat and no topic (archived ones included); someone who kept the default
    // name and only used topics is not new.
    isNew: () =>
      memory.agentName() === DEFAULT_AGENT_NAME &&
      store.page(MAIN, undefined, 1).items.length === 0 &&
      store.conversations().every(record => record.id === MAIN),
    decided: () => store.getMeta(MAIN, FIRST_RUN_SHOWN) !== undefined,
    markDecided: () => store.setMeta(MAIN, FIRST_RUN_SHOWN, new Date().toISOString()),
    item: id => store.item(MAIN, id),
    post: item => main()?.post(item),
    ask: (item, end) => deps.cards.hostCard(MAIN, item, shown => main()?.post(shown), end),
    // Main hears it from the intro's own note.
    rename: name => rename(name, MAIN),
    note: text => main()?.hostNote(text, AGENT_NAME_NOTE),
  });
  return { tools, firstRun };
}
