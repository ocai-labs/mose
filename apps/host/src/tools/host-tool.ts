// The shape every host tool has, and what a call knows about the turn it runs in.
import type { RequestItem, TaskReport, ToolStatus } from '@mose/protocol';
import type { FlexibleSchema } from 'ai';
import type { TurnOrigin } from '../chat/host-turn.ts';
import type { Redactor } from '../shared/redact.ts';
import type { StepOutcome } from './presentation.ts';

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; mediaType: string; base64: string };

/** What a tool returns: model-facing content, and for the card its status and picture. */
export interface ToolOutcome {
  success: boolean;
  content: ToolContent[];
  /** Card status when it is not plain done/error (user_turn, cancelled). */
  status?: ToolStatus;
  /** Base64 JPEG of the page after the step, for the card only (never the model). */
  thumbnail?: string;
  /** A delegated task's report (browser_task), for the card only: the model reads it in `content`. */
  report?: TaskReport;
  /** The card's detail, worded by the tool from allow-listed parts (shell_run: the command's first line and how it
   * ended); when set, the card shows it instead of anything taken from `content`. For the card only. */
  detail?: string;
}

/** Step cards of the running turn (the conversation implements it). */
export interface StepCards {
  start(callId: string, tool: string, input: unknown): void;
  finish(callId: string, tool: string, outcome: StepOutcome & { success: boolean }): void;
  /**
   * A request card of the turn, new or changed (requests/cards.ts): stored, sent, and while pending it is the turn's
   * wait. A card still pending when the turn ends expires. Absent where a turn cannot show cards.
   */
  request?(item: RequestItem): void;
}

/** The turn a tool call belongs to. */
export interface TurnScope {
  /** The conversation the turn runs in (MAIN or a topic id). */
  readonly conversation: string;
  readonly turnId: string;
  /** Who started the turn: the user (a message) or the host itself (no user message). */
  readonly startedBy: 'user' | 'host';
  /** What started a host turn (a scheduled run, the review, a hand-back); undefined for the user's turns. */
  readonly origin?: TurnOrigin;
  /**
   * What started the turn when the host did (a scheduled run, the review, a hand-back after one), kept after the user
   * writes into it (origin is undefined from then on); undefined for the turns the user started. Its input carried
   * text the user never wrote, so tools that act on the user's own words refuse in it.
   */
  readonly startedAs?: TurnOrigin;
  /**
   * The raw texts of the user messages that are part of this turn (as the user typed them), steered ones included,
   * oldest first. A host-started turn returns [].
   */
  userTexts(): readonly string[];
  /** Aborted when the turn is stopped. */
  readonly signal: AbortSignal;
  /** Aborted when the user sends a new message while this call runs. */
  userSignal(): AbortSignal;
  /** A user message sent mid-turn waits for the next step: a browser call now does not run. */
  heldByUserMessage(): boolean;
  /** Still the conversation's running turn (a call from an ended turn is refused). */
  current(): boolean;
  /** The turn used the browser (memory notes from it are untrusted; the transcript records it). */
  markBrowserUsed(): void;
  readonly browserUsed: boolean;
  readonly cards: StepCards;
  readonly redactor: Redactor;
}

export interface HostTool<INPUT = any> {
  name: string;
  description: string;
  /** Offered only in a turn the user started (user-request.ts userTurn): a turn the host started (a scheduled run,
   * the morning review, a hand-back of one) never gets it, even after the user wrote into it. */
  userTurnsOnly?: true;
  inputSchema: FlexibleSchema<INPUT>;
  execute(input: INPUT, call: { callId: string; scope: TurnScope }): Promise<ToolOutcome>;
}

/** A failure the tool words itself; its message goes to the model as is. Anything else becomes a generic text. */
export class ToolError extends Error {}

export const textOutcome = (success: boolean, text: string, status?: ToolStatus): ToolOutcome => ({
  success,
  content: [{ type: 'text', text }],
  ...(status ? { status } : {}),
});
