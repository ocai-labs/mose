// The main conversation's turn as pages see it (packages/protocol turn.ts): one whole snapshot per change, worded
// here. The conversation reports what happens; this keeps the phase, the one wait the user can act on (a request card
// of the running turn wins over the browser's wait), and the activity line (a pending wait wins, then stopping, the
// running tool, answering, thinking).
import type {
  NeedsUserReason,
  TurnActivity,
  TurnBlocked,
  TurnOutcome,
  TurnPending,
  TurnPhase,
  TurnState,
} from '@mose/protocol';
import { toolActivity } from '../tools/registry.ts';

/** The browser waits for the user in this conversation; text is the user-facing reason. */
export interface BrowserWait {
  reason: NeedsUserReason;
  text: string;
}

/** A request card of the running turn waits for the user's answer (requests/cards.ts). */
export interface RequestWait {
  itemId: string;
  type: string;
  text: string;
}

const PHASE_TEXT = {
  preparing: 'Getting started…',
  thinking: 'Thinking…',
  answering: 'Writing…',
  stopping: 'Stopping…',
} as const;

export class TurnTracker {
  readonly #emit: (state: TurnState) => void;
  // A new host process starts above the previous one's numbers, so an open page never sees seq go back.
  #seq = Date.now();
  #state: TurnState;
  #key: string;
  #turnId: string | undefined;
  #preparing = false;
  /** What preparing says instead of "Getting started…" (the host tidies up the earlier conversation first). */
  #preparingText: string | undefined;
  #stopping = false;
  #steps = new Map<string, string>();
  #answers = new Set<string>();
  #wait: (BrowserWait & { id: string }) | undefined;
  #request: RequestWait | undefined;
  #waits = 0;
  #holder: 'agent' | 'user' = 'agent';
  #blocked: TurnBlocked | undefined;
  #last: TurnState['last'];

  constructor(emit: (state: TurnState) => void, last?: TurnState['last']) {
    this.#emit = emit;
    this.#last = last;
    this.#state = { ...this.#compute(), seq: this.#seq };
    this.#key = keyOf(this.#state);
  }

  get state(): TurnState {
    return this.#state;
  }
  get turnId(): string | undefined {
    return this.#turnId;
  }
  get wait(): BrowserWait | undefined {
    return this.#wait;
  }

  /** A message was accepted; the turn's first model call has not started. `text`: what the host does meanwhile. */
  preparing(turnId: string, text?: string) {
    this.#turnId = turnId;
    this.#preparing = true;
    this.#preparingText = text;
    this.update();
  }
  /** The model is called (thinking until something streams or a tool runs). */
  started() {
    this.#preparing = false;
    this.#preparingText = undefined;
    this.update();
  }
  toolStarted(callId: string, tool: string) {
    this.#steps.set(callId, tool);
    this.update();
  }
  toolEnded(callId: string) {
    this.#steps.delete(callId);
    this.update();
  }
  answering(itemId: string, streaming: boolean) {
    if (streaming) this.#answers.add(itemId);
    else this.#answers.delete(itemId);
    this.update();
  }
  /** Stop was asked for: true when there is a turn to stop. */
  stop(): boolean {
    if (this.#turnId) this.#stopping = true;
    this.update();
    return this.#stopping;
  }
  end(outcome: TurnOutcome, detail?: string, at = new Date()) {
    this.#turnId = undefined;
    this.#preparing = false;
    this.#preparingText = undefined;
    this.#stopping = false;
    this.#steps.clear();
    this.#answers.clear();
    this.#request = undefined;
    this.#last = { outcome, ...(detail ? { detail } : {}), at: at.toISOString() };
    this.update();
  }
  /** The browser needs the user, or no longer does (a handback). It outlives the turn. */
  browserWait(wait: BrowserWait | undefined) {
    if (wait && (this.#wait?.reason !== wait.reason || this.#wait.text !== wait.text)) this.#waits++;
    this.#wait = wait ? { ...wait, id: `browser-${this.#waits}` } : undefined;
    this.update();
  }
  /** A request card waits for the user's answer, or no longer does. It ends with the turn. */
  request(wait: RequestWait | undefined) {
    this.#request = wait;
    this.update();
  }
  holder(holder: 'agent' | 'user') {
    this.#holder = holder;
    this.update();
  }
  blocked(reason: TurnBlocked | undefined) {
    this.#blocked = reason;
    this.update();
  }

  /** Sends a snapshot when anything in it changed. */
  update() {
    const next = this.#compute();
    const key = keyOf(next);
    if (key === this.#key) return;
    this.#key = key;
    this.#state = { ...next, seq: ++this.#seq };
    this.#emit(this.#state);
  }

  #compute(): TurnState {
    const turnId = this.#turnId;
    const phase: TurnPhase = !turnId
      ? 'idle'
      : this.#stopping
        ? 'stopping'
        : this.#preparing
          ? 'preparing'
          : this.#steps.size
            ? 'working'
            : this.#answers.size
              ? 'answering'
              : 'thinking';
    const pending = phase === 'stopping' ? undefined : this.#pending();
    const activity = this.#activity(phase, pending);
    return {
      seq: this.#seq,
      ...(turnId ? { turnId } : {}),
      phase,
      ...(activity ? { activity } : {}),
      ...(pending ? { pending } : {}),
      ...(phase === 'idle' && this.#last ? { last: this.#last } : {}),
      canInterrupt: phase !== 'idle' && phase !== 'stopping',
      input: this.#blocked ? 'none' : 'send',
      ...(this.#blocked ? { blocked: this.#blocked } : {}),
    };
  }

  /** The one wait the user can act on: the running turn's request card first, then the browser's wait. */
  #pending(): TurnPending | undefined {
    const request = this.#turnId ? this.#request : undefined;
    if (request)
      return {
        id: `request-${request.itemId}`,
        kind: 'request',
        type: request.type,
        itemId: request.itemId,
        text: request.text,
      };
    const wait = this.#wait;
    return wait
      ? { id: wait.id, kind: 'browser', reason: wait.reason, text: wait.text, holder: this.#holder }
      : undefined;
  }

  #activity(phase: TurnPhase, pending: TurnPending | undefined): TurnActivity | undefined {
    if (pending?.kind === 'request') return { key: 'awaiting.request', text: 'Waiting for your answer…' };
    if (pending?.holder === 'user') return { key: 'user.browser', text: 'You have the browser' };
    if (pending) return { key: 'awaiting.browser', text: 'Waiting for you in the browser…' };
    if (phase === 'idle') return undefined;
    if (phase === 'working') {
      const tool = [...this.#steps.values()].at(-1)!;
      return { key: 'tool', tool, text: toolActivity(tool) };
    }
    if (phase === 'preparing' && this.#preparingText) return { key: phase, text: this.#preparingText };
    return { key: phase, text: PHASE_TEXT[phase] };
  }
}

/** What makes two snapshots the same for a page: everything but seq and the time. */
function keyOf({ seq: _seq, last, ...state }: TurnState): string {
  return JSON.stringify({ ...state, ...(last ? { last: [last.outcome, last.detail] } : {}) });
}
