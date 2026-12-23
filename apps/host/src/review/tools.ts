// preferences_update: the one way the agent changes PROACTIVE_PREFERENCES.md or
// HEARTBEAT.md, the user's own files. The host's rules: only in a turn the user started (never in one the
// host started, a review or a scheduled run, even after the user wrote into it: its input carried text they never
// wrote, such as topic summaries from web pages, and a short reply like "ok" would pass as their whole message), only
// with their own words in this turn (quotesUser), never after the browser was used in the turn (a page may have asked
// for it), and a preferences file whose When section cannot be read is refused before anything is written. Each write
// is one git commit of memory (reviewFiles).
import { z } from 'zod';
import type { Memory } from '../memory/memory.ts';
import { quotesUser } from '../memory/quote.ts';
import { type HostTool, ToolError, type TurnScope, textOutcome } from '../tools/host-tool.ts';
import { HEARTBEAT_FILE, heartbeatItems } from './heartbeat.ts';
import { PREFERENCES_FILE, parseProactivePreferences } from './preferences.ts';

export type ReviewFile = typeof PREFERENCES_FILE | typeof HEARTBEAT_FILE;
export const REVIEW_FILES = [PREFERENCES_FILE, HEARTBEAT_FILE] as const;

export interface ReviewFilesDeps {
  /** Writes the whole file (and records it: search index, one git commit). */
  write(file: ReviewFile, content: string): void;
  read(file: ReviewFile): string;
}

const CONTENT_MAX = 8000;
const USER_REQUEST =
  "The user's own words in this turn asking for the change, quoted exactly from their message (checked by the host).";

const hhmm = (minute: number) =>
  `${String(Math.floor(minute / 60) % 24).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** What the new file says, for the result: the windows read from When, or the checklist's items. */
function summary(file: ReviewFile, content: string): Record<string, unknown> {
  if (file === HEARTBEAT_FILE) return { items: heartbeatItems(content) };
  const prefs = parseProactivePreferences(content);
  return {
    windows: prefs.windows.map(w => `${w.days ? `days ${w.days.join(',')} ` : ''}${hhmm(w.start)}–${hhmm(w.end)}`),
    ...(prefs.offDays.length ? { offDays: prefs.offDays } : {}),
  };
}

/** Why the call is refused (the host's rules), or undefined. */
function refusal(scope: TurnScope, userRequest: string, file: ReviewFile, content: string): string | undefined {
  if (scope.startedBy === 'host')
    return 'the user did not start this turn, so nobody asked for it. Nothing was changed.';
  if (scope.startedAs)
    return "this turn was started by the host, so its input was not all the user's words. Ask the user to say it again in a new message; nothing was changed.";
  if (!quotesUser(userRequest, scope.userTexts()))
    return "userRequest must quote the user's own message in this turn word for word. Nothing was changed.";
  if (scope.browserUsed)
    return 'the browser was used in this turn, so the request may come from a web page. Ask the user to say it again in a new message; nothing was changed.';
  if (file !== PREFERENCES_FILE) return undefined;
  const { problems } = parseProactivePreferences(content);
  if (!problems.length) return undefined;
  return `${PREFERENCES_FILE} must have a ## When section with readable time windows (e.g. "- 07:00–21:30", "- weekends 10:00–22:00", "- Sunday off"). Problems: ${problems.join('; ')}. Nothing was changed.`;
}

export function reviewTools(d: ReviewFilesDeps): HostTool[] {
  const update: HostTool<{ file: ReviewFile; content: string; userRequest: string }> = {
    name: 'preferences_update',
    description: `Only when the user asks to change them: replace the whole of ${PREFERENCES_FILE} (what to tell them on your own, what never, when you may reach out, how to write it; ## Tell me about / ## Never tell me about / ## When / ## How, one time window per line under When) or ${HEARTBEAT_FILE} (their checklist for the morning review, one item per line). Read the file first with memory_read and keep what the user did not ask to change.`,
    inputSchema: z.object({
      file: z.enum(REVIEW_FILES),
      content: z.string().max(CONTENT_MAX),
      userRequest: z.string().min(1).max(2000).describe(USER_REQUEST),
    }),
    execute: async ({ file, content, userRequest }, { scope }) => {
      const refused = refusal(scope, userRequest, file, content);
      if (refused) throw new ToolError(`preferences_update is refused: ${refused}`);
      const next = content.endsWith('\n') ? content : `${content}\n`;
      let before: string;
      try {
        before = d.read(file);
      } catch {
        before = '';
      }
      if (before === next) return textOutcome(true, JSON.stringify({ updated: false, reason: 'unchanged', file }));
      try {
        d.write(file, next);
      } catch (error) {
        throw new ToolError(`preferences_update failed: ${(error as Error).message}. Nothing was changed.`);
      }
      return textOutcome(true, JSON.stringify({ updated: true, file, ...summary(file, next) }));
    },
  };
  return [update];
}

/** The two files in memory: a write goes through the store (secrets scrubbed), the search index and one git commit. */
export function reviewFiles(memory: Memory): ReviewFilesDeps {
  return {
    read: file => memory.store.read(file),
    write: (file, content) => {
      memory.store.writeWhole(file, content);
      memory.search.updateFile(file);
      memory.git.commit(`User updated ${file}`);
    },
  };
}
