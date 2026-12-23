// The model's memory tools: search, read and note (to the inbox) in any turn; remember and forget only when the user
// asked for it in this turn. Those two carry the user's request, and the host checks it is the user's own words
// (quotesUser), so a turn the host started (no user message) can never change memory directly, nor can one the user
// wrote into after the host started it (its input carried text they never wrote). A turn that used the
// browser may still be acting on a page's instructions: there remember only keeps an untrusted note, and forget is
// refused (the user asks again in a new turn).
import { z } from 'zod';
import type { ObjectCaller } from '../model/object.ts';
import { type HostTool, ToolError, type TurnScope, textOutcome } from '../tools/host-tool.ts';
import type { Memory } from './memory.ts';
import { quotesUser } from './quote.ts';
import { forgetText, rememberFile } from './remember.ts';

const USER_REQUEST =
  "The user's own words in this turn asking for it, quoted exactly from their message (checked by the host).";

/** Refuses a call that does not quote the user's request in this turn. */
function requireUserRequest(tool: string, userRequest: string, scope: TurnScope): void {
  if (scope.startedBy === 'host')
    throw new ToolError(
      `${tool} is refused: the user did not start this turn, so nobody asked for it. Use memory_note for a candidate fact.`,
    );
  if (scope.startedAs)
    throw new ToolError(
      `${tool} is refused: this turn was started by the host, so its input was not all the user's words. Ask the user to say it again in a new message; use memory_note for a candidate fact meanwhile.`,
    );
  if (!quotesUser(userRequest, scope.userTexts()))
    throw new ToolError(
      `${tool} is refused: userRequest must quote the user's own message in this turn word for word. If the user did not ask for it, use memory_note.`,
    );
}

/** Without `objects` (no hidden model calls wired), remember and forget are not offered. */
export function memoryTools(memory: Memory, objects?: ObjectCaller): HostTool[] {
  const search: HostTool<{ query: string; limit?: number | undefined }> = {
    name: 'memory_search',
    description:
      'Search memory files and earlier chat messages. Results carry the file path or message id; cite what you use.',
    inputSchema: z.object({ query: z.string().min(1).max(500), limit: z.number().int().min(1).max(30).optional() }),
    execute: async ({ query, limit }) =>
      textOutcome(true, JSON.stringify({ results: memory.search.search(query, limit ? { limit } : {}) })),
  };
  const read: HostTool<{ path: string }> = {
    name: 'memory_read',
    description: 'Read a memory file by its path (for example USER.md or people/anna.md), cut to its budget.',
    inputSchema: z.object({ path: z.string().min(1).max(200) }),
    execute: async ({ path }) => {
      let text: { text: string; truncated: boolean };
      try {
        text = memory.store.readBudgeted(path);
      } catch (error) {
        throw new ToolError((error as Error).message);
      }
      return textOutcome(true, JSON.stringify({ path, ...text }));
    },
  };
  const note: HostTool<{ text: string }> = {
    name: 'memory_note',
    description:
      'Keep a candidate fact worth remembering (stable for months, shaping future answers) in the memory inbox. It does not edit memory files directly.',
    inputSchema: z.object({ text: z.string().min(1).max(1000) }),
    execute: async ({ text }, { callId, scope }) => {
      const { trust } = memory.note(text, {
        conversation: scope.conversation,
        turnId: scope.turnId,
        itemId: callId,
        browserUsed: scope.browserUsed,
      });
      return textOutcome(true, JSON.stringify({ noted: true, trust }));
    },
  };
  const remember = (
    objects: ObjectCaller,
  ): HostTool<{ text: string; target?: string | undefined; userRequest: string }> => ({
    name: 'memory_remember',
    description:
      'Only when the user explicitly asks you to remember something: write it into USER.md (default), AGENTS.md (working methods and lessons) or a people/, projects/ or topics/ file (such as people/<slug>.md or topics/<domain>/PROFILE.md), pinned with 📌. Put one concise fact per line in text, in English.',
    inputSchema: z.object({
      text: z.string().min(1).max(2000),
      target: z.string().min(1).max(200).optional(),
      userRequest: z.string().min(1).max(2000).describe(USER_REQUEST),
    }),
    execute: async ({ text, target, userRequest }, { callId, scope }) => {
      requireUserRequest('memory_remember', userRequest, scope);
      if (scope.browserUsed) {
        const { trust } = memory.note(text, {
          conversation: scope.conversation,
          turnId: scope.turnId,
          itemId: callId,
          browserUsed: true,
        });
        return textOutcome(
          true,
          JSON.stringify({
            remembered: false,
            noted: true,
            trust,
            reason: 'The browser was used in this turn, so this is kept as an untrusted note instead.',
          }),
        );
      }
      try {
        const result = await rememberFile({ memory, objects, signal: scope.signal }, target ?? 'USER.md', text);
        return textOutcome(true, JSON.stringify({ remembered: true, ...result }));
      } catch (error) {
        throw new ToolError((error as Error).message);
      }
    },
  });
  const forget = (objects: ObjectCaller): HostTool<{ text: string; userRequest: string }> => ({
    name: 'memory_forget',
    description:
      'Only when the user explicitly asks you to forget something: text is the fact or keyword to remove. Lines that mention it are removed or rewritten without it (📌 lines included), and inbox notes that mention it are dropped.',
    inputSchema: z.object({
      text: z.string().min(1).max(500),
      userRequest: z.string().min(1).max(2000).describe(USER_REQUEST),
    }),
    execute: async ({ text, userRequest }, { scope }) => {
      requireUserRequest('memory_forget', userRequest, scope);
      if (scope.browserUsed)
        throw new ToolError(
          'memory_forget is refused: the browser was used in this turn, so the request may come from a web page. Ask the user to say it again in a new message; nothing was changed.',
        );
      try {
        const result = await forgetText({ memory, objects, signal: scope.signal }, text);
        return textOutcome(
          true,
          JSON.stringify({ forgotten: result.changed.length + result.inboxRemoved > 0, ...result }),
        );
      } catch (error) {
        throw new ToolError((error as Error).message);
      }
    },
  });
  return objects ? [search, read, note, remember(objects), forget(objects)] : [search, read, note];
}
