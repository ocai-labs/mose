// One conversation (the main chat or a topic): one turn at a time, run by the host whether or not a page is open
// (pages only observe).
// - A message sent while a turn runs shows at once, is steered into the turn at its next step boundary, and ends
//   a browser call that is running (the call answers how far it got).
// - Stop ends the turn; Stop-and-send ends it and starts the next with the message.
// - A turn may have to wait for a slot (Conversations caps topic turns): its inputs wait in pending_inputs meanwhile,
//   and a restart queues it again (restoreQueued). Stop drops it from the line.
// - Every finished step is stored before the next starts; a turn cut off by a restart is closed as failed
//   (recovery.ts, before the Conversation is made).
// - After each model step the conversation's context use is sent (chat.context) and kept for its chat.reset.
// - A turn is started by the user (a message) or by the host itself (startHost, host-run.ts): its input is hidden, its
//   header shows as it is accepted, its origin rides on TurnScope and on its pending inputs, and `done` brings back its
//   answer. keep() may drop it at the end (store.deleteTurn, a fresh chat.reset); until then its agent messages are not
//   reported (messageDone), and a dropped one is not counted or shown as unread, and takes back what it changed: the
//   context meter, the window's usage, the notices and document cards posted while it ran. The user writing into it
//   makes it theirs (never dropped): TurnScope then says so at once (startedBy, origin, userTexts).
// - A hand-back after a host turn nobody wrote into continues it as the host's, with its origin (its limits hold) and
//   its keep(); it is marked continued (TurnEndInfo, HostTurnResult): whoever started that turn has finished with it.
// - Host notes (hostNote) ride on the first input of the next turn that starts (taken then, not while it waits); a
//   dropped host turn gives back the notes it took.
// - With a window (window.ts), the model gets the window's frozen prompt and messages, and the window may rotate before
//   a turn starts (never for a steered message; only for the fuse when the turn continues a browser task; only for the
//   hard threshold or the fuse before a host turn). A turn waiting for the summary keeps its inputs pending meanwhile,
//   holds no topic slot (it takes one again after) and keeps the browser a hand-back left it. Without a window, every
//   turn sends the whole history with deps.instructions().
// - A turn the host started that is still waiting (for a slot or the summary) when the user writes becomes the user's
//   turn: it runs with their messages, as a user turn. Stop on one nobody wrote into drops it: it never ran.
import { randomUUID } from 'node:crypto';
import type { ChatItem, ContextUse, TurnOutcome, TurnState } from '@mose/protocol';
import type { TurnScope } from '../tools/host-tool.ts';
import { keepContextUse, storedContextUse } from './context-use.ts';
import { type ConversationDeps, guarded, InputError, NOT_SAVED, USER_ACTIVE_MS } from './conversation-deps.ts';
import {
  addHostNote,
  dropWaitingHostRun,
  type HostRun,
  holdPosted,
  hostRun,
  originOf,
  settleHostRun,
  showHeader,
  storeStartInputs,
} from './host-run.ts';
import type { HostTurnRequest, HostTurnStart } from './host-turn.ts';
import type { PendingInput } from './transcript.ts';
import { callTurn } from './turn-call.ts';
import { messageAttachments, type TurnInputOptions, type TurnNote, type UserSend, userMessage } from './turn-input.ts';
import { TurnItems } from './turn-items.ts';
import type { TurnResult } from './turn-runner.ts';
import { type Running, runningTurn, turnEndInfo, turnScope } from './turn-scope.ts';
import { type BrowserWait, TurnTracker } from './turn-state.ts';
import { closeTurn, type Input, moveItems, storeInputs } from './turn-store.ts';
import type { TurnWindow } from './window.ts';

export { type ConversationDeps, InputError, NOT_SAVED, USER_ACTIVE_MS };

/** A turn waiting for a slot or the window, with its inputs (stored as pending); cancel takes it out of the line. */
interface Queued {
  id: string;
  inputs: Input[];
  host: HostRun | undefined;
  cancel(): void;
}

export class Conversation {
  readonly #deps: ConversationDeps;
  readonly tracker: TurnTracker;
  #running: Running | undefined;
  #queued: Queued | undefined;
  #note: TurnNote | undefined;
  /** When the user last wrote here. */
  #userAt: number | undefined;
  #context: ContextUse | undefined;
  /** The last turn that ended, when the host started it and nobody wrote into it (a hand-back continues it). */
  #lastHost: Pick<HostTurnRequest, 'origin' | 'keep'> | undefined;
  #closed = false;
  readonly #window: TurnWindow | undefined;

  constructor(deps: ConversationDeps) {
    this.#deps = deps;
    const last = deps.store.lastTurn();
    this.tracker = new TurnTracker(
      state => deps.emit({ ...state, t: 'chat.turn' }),
      last && last.status !== 'running'
        ? { outcome: last.status, ...(last.detail ? { detail: last.detail } : {}), at: last.endedAt ?? last.startedAt }
        : undefined,
    );
    if (deps.restarted) this.#note = 'restarted';
    this.tracker.blocked(deps.model() ? undefined : 'noModel');
    this.#context = storedContextUse(deps.store);
    const lastUser = deps.store.page().items.findLast(item => item.kind === 'user');
    if (lastUser) this.#userAt = Date.parse(lastUser.at);
    this.#window = deps.window?.({
      store: deps.store,
      emit: deps.emit,
      busy: () => this.busy,
      instructions: deps.instructions,
      rotated: ({ tokens, reordered }) => {
        // The meter starts again from what the new window holds; pages get the divider above the moved messages.
        this.#stepContext(tokens);
        if (reordered) deps.emit({ t: 'chat.reset', ...this.snapshot() });
      },
    });
  }

  get id(): string {
    return this.#deps.store.id;
  }
  get turn(): TurnState {
    return this.tracker.state;
  }
  get running(): boolean {
    return this.#running !== undefined;
  }
  /** A turn runs, or waits for a slot. */
  get busy(): boolean {
    return this.#running !== undefined || this.#queued !== undefined;
  }

  /** The browser waits for the user here. */
  get waiting(): boolean {
    return this.tracker.wait !== undefined;
  }

  /**
   * The user is talking here: a turn of theirs runs or waits (a host turn they wrote into counts), the browser waits
   * for them, or they wrote here less than USER_ACTIVE_MS ago and after `since` (epoch ms; a schedule's runs leave
   * out the message that made the schedule, schedules/runs.ts). A turn of theirs or the browser's wait always counts.
   */
  userActive(since = Number.NEGATIVE_INFINITY): boolean {
    const turn = this.#running ?? this.#queued;
    if (turn && (!turn.host || turn.host.userJoined)) return true;
    if (this.waiting || this.#deps.browserWaiting?.() === true) return true;
    const at = this.#userAt;
    return at !== undefined && at > since && (this.#deps.now?.() ?? Date.now()) - at < USER_ACTIVE_MS;
  }

  /** The newest page (a streaming answer with all its text so far), the turn as it is now, and the context use. */
  snapshot(): { items: ChatItem[]; more: boolean; turn: TurnState; context?: ContextUse } {
    const page = this.#deps.store.page();
    const live = this.#running?.items.live();
    const items = live ? page.items.map(item => (item.id === live.id ? live : item)) : page.items;
    return { items, more: page.more, turn: this.tracker.state, ...(this.#context ? { context: this.#context } : {}) };
  }

  older(before: string) {
    return this.#deps.store.page(before);
  }

  // Sending ----------------------------------------------------------------------------------------------------

  /**
   * A user message (with files or images, never [], text may be ''): starts a turn or joins the running one (stop:
   * ends it). Its images and the images and PDFs among its files go to the model as the files themselves (media.ts).
   */
  async send(text: string, { stop = false, ...sent }: UserSend = {}): Promise<void> {
    if (this.#closed) throw new InputError('This conversation is closed.');
    const clean = text.trim();
    if (!clean && !sent.files && !sent.images?.length) throw new InputError('The message is empty.');
    if (!this.#deps.model()) throw new InputError('No model is configured, so the agent cannot answer yet.');
    const { input: attached, shown } = messageAttachments(sent, this.#deps, clean);
    const [id, running] = [randomUUID(), this.#running];
    const input: Input = { id, message: this.#input(clean, attached).message };
    if (this.#queued) {
      this.#showUser(id, clean, this.#queued.id, shown);
      this.#join(input);
      return;
    }
    const turnId = running?.id ?? randomUUID();
    this.#showUser(id, clean, running && !stop && !running.abort.signal.aborted ? running.id : turnId, shown);
    if (!running) {
      // A reply while the browser waits here continues that task: the window keeps it (only the fuse rotates).
      const task = this.#deps.browserWaiting?.() === true;
      if (task) await this.#deps.userReply?.();
      // Deleted while the browser was handed back: no turn starts and nothing more is written.
      if (this.#closed) throw new InputError('This conversation is closed.');
      if (this.#running) this.#steer(this.#running, input, true);
      else if (this.#queued) this.#join(input);
      else this.#begin(turnId, [input], { task });
      return;
    }
    if (stop || running.abort.signal.aborted) {
      running.continueAfter = true;
      this.#deps.store.addPending({ id, turnId: running.id, message: input.message });
      if (stop) this.#stop(running);
      return;
    }
    void this.#deps.userReply?.();
    this.#steer(running, input, true);
  }

  /** Stop: ends the running turn (or drops the queued one); resolves once it has ended. */
  async interrupt(): Promise<void> {
    if (this.#queued) this.#dropQueued();
    const running = this.#running;
    if (!running) return;
    this.#stop(running);
    await running.done;
  }

  /**
   * The user handed the browser back while it waited: the task continues by itself. After a host turn
   * nobody wrote into (a scheduled run that met a CAPTCHA), it continues as the host's, with that turn's origin and
   * keep(), so the run's limits still hold (a review's continuation that says nothing is dropped like the review).
   */
  resumeAfterHandback(context: string): void {
    if (this.#closed || !this.#deps.model()) return;
    const { message, note } = this.#input('', { context });
    const input: Input = { id: randomUUID(), message };
    if (this.#running) this.#steer(this.#running, input);
    else if (this.#queued) this.#enqueue(input);
    else {
      const last = this.#lastHost;
      const host = last ? hostRun({ text: '', ...last }, { note, continued: true }).run : undefined;
      this.#begin(randomUUID(), [{ ...input, ...(last ? { origin: last.origin } : {}) }], { task: true, host });
    }
  }

  /**
   * A turn the host starts itself (a scheduled run, the review): its text is the hidden input (no user item), its
   * header shows now (also when it then waits for a slot or the window), and `done` resolves when it ends. Refused
   * while the conversation is closed, has no model, or a turn runs or waits here (the browser waiting for the user
   * included): the caller tries again later.
   */
  startHost(request: HostTurnRequest): HostTurnStart {
    if (this.#closed) return { refused: 'closed' };
    if (!this.#deps.model()) return { refused: 'noModel' };
    if (this.busy || this.waiting) return { refused: 'busy' };
    const turnId = randomUUID();
    const { message, note } = this.#input(request.text, { context: request.context });
    const { run, done } = hostRun(request, { note });
    guarded('showing the turn header', () => showHeader(run, turnId, this.#deps.store, this.#deps.emit));
    try {
      this.#begin(turnId, [{ id: randomUUID(), message, origin: request.origin }], { host: run });
    } catch (error) {
      console.error('[chat] starting a host turn failed:', error);
      this.#ended('failed', NOT_SAVED);
      this.#finishHost(run, turnId, { outcome: 'failed', detail: NOT_SAVED });
    }
    return { turnId, done };
  }

  /**
   * An item from the host (a reminder going off): shown and stored, and it lands like an agent message. With the
   * running turn's id (a tool's document card) it is that turn's: a host turn nobody wrote into neither reports it (a
   * topic does not turn unread) nor keeps it when dropped.
   */
  post(item: ChatItem, turnId?: string): void {
    if (this.#closed) return;
    this.#deps.store.upsertItem(item);
    this.#deps.emit({ t: 'chat.item', item });
    if (!holdPosted(this.#running, item.id, turnId)) guarded('reporting an item', () => this.#deps.posted?.(item));
  }

  /**
   * A line for the model, kept (in the meta) until the next turn's first input carries it as <context>. `key` (a
   * schedule id): only the newest note with that key is kept. At most MAX_HOST_NOTES wait (the newest).
   */
  hostNote(text: string, key?: string): void {
    if (!this.#closed) addHostNote(this.#deps.store, text, key);
  }

  /**
   * A user turn that waited for a slot when the host stopped (recovery.ts): it waits again, or starts if one is free.
   * A host turn that was still waiting is dropped by recovery instead (nothing would take its result).
   */
  restoreQueued(turnId: string, inputs: readonly PendingInput[]): void {
    if (!inputs.length) return;
    const restored = inputs.map(({ id, message }) => ({ id, message }));
    if (!this.#deps.model()) {
      // Nothing can run it: its messages stay in the history, shown but never run, as after Stop.
      storeInputs(this.#deps.store, turnId, restored);
      return;
    }
    this.#begin(turnId, restored);
  }

  /** A line from the host itself (the browser restarted, a site is blocked…); a dropped host run takes its own. */
  notice(text: string) {
    const item: ChatItem = { id: `notice-${randomUUID()}`, kind: 'notice', text, at: new Date().toISOString() };
    this.#deps.store.upsertItem(item);
    holdPosted(this.#running, item.id, this.#running?.id);
    this.#deps.emit({ t: 'chat.item', item });
  }

  /** Who holds the browser, and its wait, for the turn snapshot. */
  browserWait(wait: BrowserWait | undefined) {
    this.tracker.browserWait(wait);
    this.#deps.waitChanged?.();
  }
  browserHolder(holder: 'agent' | 'user') {
    this.tracker.holder(holder);
  }
  modelChanged() {
    this.tracker.blocked(this.#deps.model() ? undefined : 'noModel');
  }

  /** Resolves once no turn runs or waits (follow-up turns included). */
  async idle(): Promise<void> {
    for (;;) {
      if (this.#running) await this.#running.done;
      else if (this.#queued) await new Promise(resolve => setTimeout(resolve, 5));
      else return;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#window?.close();
    await this.interrupt();
  }

  /** The maintenance clock: an idle conversation's window may prepare its summary. */
  tick(now = Date.now()): void {
    if (this.#closed || this.busy) return;
    guarded('the window tick', () => this.#window?.tick(now));
  }

  #takeNote(): { note?: TurnNote } {
    const note = this.#note;
    this.#note = undefined;
    return note ? { note } : {};
  }

  /** A turn input: the text, how the previous turn ended and the host's context (host notes join as it starts). */
  #input(text: string, extra: Pick<TurnInputOptions, 'context' | 'attachments' | 'media'> = {}) {
    const { note } = this.#takeNote();
    return { message: userMessage(text, { ...extra, note }), note };
  }

  #showUser(id: string, text: string, turnId: string, shown: ReturnType<typeof messageAttachments>['shown']) {
    this.#userAt = this.#deps.now?.() ?? Date.now();
    const item: ChatItem = { id, kind: 'user', text, at: new Date().toISOString(), turnId, ...shown };
    this.#deps.store.upsertItem(item);
    this.#deps.emit({ t: 'chat.item', item });
    this.#deps.messageDone?.(item);
  }

  /** `user`: the user wrote it (a host turn becomes theirs too). */
  #steer(running: Running, input: Input, user = false) {
    if (user && running.host) running.host.userJoined = true;
    this.#deps.store.addPending({ id: input.id, turnId: running.id, message: input.message });
    running.undelivered.push(input);
    running.inputIds.push(input.id);
    // A browser call that runs now ends early; calls of this step that have not started do not run.
    running.userAbort.abort();
    running.userAbort = new AbortController();
    void running.steering.steer(input.message, { id: input.id }).then(outcome => {
      if (outcome.type === 'delivered') running.undelivered = running.undelivered.filter(item => item.id !== input.id);
    });
  }

  #stop(running: Running) {
    if (running.abort.signal.aborted) return;
    this.tracker.stop();
    running.abort.abort();
  }

  // Waiting for a slot -----------------------------------------------------------------------------------------

  /**
   * Starts the turn now, or keeps it (durably) until Conversations has a slot. `slotHeld`: the turn that just ended
   * passes its slot on (Stop and send), so the follow-up does not queue behind others.
   */
  #begin(
    turnId: string,
    inputs: Input[],
    {
      slotHeld = false,
      host,
      windowChecked = false,
      task = false,
    }: { slotHeld?: boolean; host?: HostRun | undefined; windowChecked?: boolean; task?: boolean } = {},
  ): void {
    if (!windowChecked && this.#beforeTurn(turnId, inputs, { slotHeld, host, task })) return;
    const ticket = slotHeld || !this.#deps.slot ? true : this.#deps.slot(() => this.#startQueued());
    if (ticket === true) {
      try {
        this.#start(turnId, inputs, host);
      } catch (error) {
        if (this.#deps.slot) this.#deps.slotFreed?.();
        throw error;
      }
      return;
    }
    this.#queued = { id: turnId, inputs: [], host, cancel: ticket };
    for (const input of inputs) this.#enqueue(input);
    this.tracker.preparing(turnId);
    guarded('letting the browser go while queued', () => this.#deps.queued?.());
  }

  /**
   * Lets the window rotate before the turn; true when the turn waits for it (as a queued turn: its inputs are pending
   * and messages sent meanwhile join it; Stop drops it). A window that fails leaves the turn in the old window. While
   * it waits the turn holds no slot (a Stop-and-send follow-up gives back the one passed on to it) and takes one after.
   */
  #beforeTurn(
    turnId: string,
    inputs: Input[],
    { slotHeld, host, task }: { slotHeld: boolean; host: HostRun | undefined; task: boolean },
  ): boolean {
    if (!this.#window) return false;
    let before: { wait?: Promise<void>; notice?: string };
    try {
      const own = host && !host.userJoined;
      // A run's header moves below the divider with the turn's inputs (it heads them).
      const ids = [...(host?.header ? [host.header.id] : []), ...inputs.map(input => input.id)];
      before = this.#window.beforeTurn(Date.now(), ids, { task, ...(own ? { host: true } : {}) });
    } catch (error) {
      console.error('[chat] starting a new context window failed:', error);
      return false;
    }
    const { wait } = before;
    if (!wait) return false;
    if (slotHeld) this.#deps.slotFreed?.();
    let cancelled = false;
    this.#queued = {
      id: turnId,
      inputs: [],
      host,
      cancel: () => {
        cancelled = true;
      },
    };
    for (const input of inputs) this.#enqueue(input);
    this.tracker.preparing(turnId, before.notice);
    void wait
      .catch(error => console.error('[chat] starting a new context window failed:', error))
      .then(() => {
        const queued = this.#queued;
        if (cancelled || queued?.id !== turnId) return;
        this.#queued = undefined;
        try {
          this.#begin(turnId, queued.inputs, { host: queued.host, windowChecked: true });
        } catch (error) {
          console.error('[chat] starting the turn after the new window failed:', error);
          this.#failedToStart(queued);
        }
      });
    return true;
  }

  #enqueue(input: Input) {
    const queued = this.#queued!;
    const { id, message, origin } = input;
    this.#deps.store.addPending({ id, turnId: queued.id, message, ...(origin ? { origin } : {}) });
    queued.inputs.push(input);
  }

  /** A user message joins the waiting turn, which is the user's from now on (even one the host started). */
  #join(input: Input) {
    this.#enqueue(input);
    if (this.#queued!.host) this.#queued!.host.userJoined = true;
  }

  #startQueued(): boolean {
    const queued = this.#queued;
    if (!queued || this.#closed || this.#running) return false;
    this.#queued = undefined;
    try {
      this.#start(queued.id, queued.inputs, queued.host);
    } catch (error) {
      console.error('[chat] starting the queued turn failed:', error);
      this.#failedToStart(queued);
      return false;
    }
    return true;
  }

  #failedToStart(queued: Queued) {
    this.#ended('failed', NOT_SAVED);
    if (queued.host) this.#finishHost(queued.host, queued.id, { outcome: 'failed', detail: NOT_SAVED });
  }

  /**
   * Stop before the queued turn started: its messages stay in the history, shown but never run. A host turn nobody
   * wrote into is dropped instead: its hidden input never joins the history.
   */
  #dropQueued() {
    const queued = this.#queued!;
    this.#queued = undefined;
    queued.cancel();
    this.#lastHost = undefined;
    if (queued.host && !queued.host.userJoined) {
      this.#dropWaitingHost(queued, queued.host);
      return;
    }
    let dropped = false;
    try {
      storeInputs(this.#deps.store, queued.id, queued.inputs);
    } finally {
      if (queued.host) dropped = this.#settleHost(queued.host, queued.id, { outcome: 'interrupted' });
      this.#ended('interrupted', undefined, dropped);
      if (queued.host) this.#finishHost(queued.host, queued.id);
    }
  }

  /**
   * A host turn that never started, which nobody wrote into: its pending inputs and its header go, how the previous
   * turn ended waits again (its host notes were never taken), and `done` resolves as interrupted and dropped.
   */
  #dropWaitingHost(queued: Queued, run: HostRun) {
    dropWaitingHostRun(this.#deps.store, run, queued.id, queued.inputs);
    if (run.note) this.#note = run.note;
    this.#ended('interrupted', undefined, true);
    this.#finishHost(run, queued.id);
  }

  /** Pages see how the turn ended; a dropped turn is not reported (a topic does not turn unread). */
  #ended(outcome: TurnOutcome, detail?: string, dropped = false) {
    this.tracker.end(outcome, detail);
    if (!dropped) guarded('reporting how the turn ended', () => this.#deps.outcome?.(outcome));
  }

  // A host turn's end ----------------------------------------------------------------------------------------

  /** The host turn ended: keep() decides; a dropped one gives back what its input took. Returns `dropped`. */
  #settleHost(run: HostRun, turnId: string, ended: TurnResult): boolean {
    return settleHostRun(run, turnId, ended, {
      store: this.#deps.store,
      report: item => guarded('reporting a message', () => this.#deps.messageDone?.(item)),
      giveBack: () => {
        this.#note = run.note;
        const before = run.contextBefore;
        if (before) this.#context = keepContextUse(this.#deps.store, before.used, before.window);
        const usage = run.windowBefore;
        if (usage) guarded('restoring the window use', () => this.#window?.restoreUsage(usage));
      },
    });
  }

  /** After pages saw the end: a dropped turn's conversation is sent again, and `done` resolves. */
  #finishHost(run: HostRun, turnId: string, failed?: TurnResult) {
    if (failed) this.#settleHost(run, turnId, failed);
    if (run.result?.dropped && !this.#closed) this.#deps.emit({ t: 'chat.reset', ...this.snapshot() });
    if (run.result) run.resolve(run.result);
  }

  // One turn ---------------------------------------------------------------------------------------------------

  #start(turnId: string, given: Input[], host: HostRun | undefined): void {
    const { store } = this.#deps;
    const { inputs, notes } = storeStartInputs(store, turnId, given);
    if (host) {
      host.notes = notes;
      host.contextBefore = this.#context;
      try {
        host.windowBefore = this.#window?.usage();
      } catch (error) {
        console.error('[chat] reading the window use failed:', error);
      }
    }
    const said: string[] = [];
    const items = new TurnItems({
      turnId,
      store,
      tracker: this.tracker,
      emit: this.#deps.emit,
      redactor: this.#deps.redactor,
      // A host turn's messages are reported once keep() has decided (a dropped one is neither indexed nor unread).
      onAgentDone: item => {
        said.push(item.id);
        if (host) host.said.push(item.id);
        else this.#deps.messageDone?.(item);
      },
    });
    const { running, finish } = runningTurn({ id: turnId, host, inputIds: inputs.map(input => input.id), items, said });
    this.#running = running;
    this.tracker.preparing(turnId);
    void this.#run(running).finally(finish);
  }

  async #run(running: Running): Promise<void> {
    const result = await callTurn({
      deps: this.#deps,
      window: this.#window,
      tracker: this.tracker,
      turn: running,
      scope: this.#scope(running),
      stepped: (inputTokens, droppedMessages) => {
        if (inputTokens) this.#stepContext(inputTokens);
        guarded('recording the window use', () => this.#window?.stepUsage(inputTokens, droppedMessages));
      },
    });
    this.#end(running, result);
  }

  /** Keeps and sends the context use after a model step. */
  #stepContext(tokens: number) {
    const window = this.#deps.contextWindow;
    if (!window) return;
    this.#context = keepContextUse(this.#deps.store, tokens, window);
    this.#deps.emit({ t: 'chat.context', context: this.#context });
  }

  /**
   * Frees the browser lease, the slot (unless the next turn keeps it) and the turn's memory notes; one failing does
   * not skip the others.
   */
  #cleanUp(running: Running, { keepSlot, ended, dropped }: { keepSlot: boolean; ended: TurnResult; dropped: boolean }) {
    const deps = this.#deps;
    guarded('cleaning up after the turn', () => deps.releaseBrowser?.(running.id));
    if (!keepSlot) guarded('cleaning up after the turn', () => deps.slotFreed?.());
    guarded('cleaning up after the turn', () =>
      deps.turnEnded?.(running.id, turnEndInfo(running, deps.store, { ...ended, dropped })),
    );
  }

  #scope(running: Running): TurnScope {
    const deps = this.#deps;
    return turnScope(running, {
      conversation: this.id,
      store: deps.store,
      cards: running.items,
      redactor: deps.redactor,
      current: () => this.#running === running && !running.abort.signal.aborted,
      browserUsed: turnId => deps.browserUsed?.(turnId),
    });
  }

  /** Stores the end (closeTurn), frees what the turn held, and starts the next turn with what waits. */
  #end(running: Running, result: TurnResult) {
    const { store, emit } = this.#deps;
    guarded('closing the turn items', () => running.items.close());
    // Not stored with a finished step: steered in (delivered or not), or waiting for the next turn, in order.
    const { ended, leftovers, startNext } = closeTurn(store, emit, running.id, result, running.continueAfter);
    if (ended.outcome === 'interrupted') this.#note = 'interrupted';
    this.#running = undefined;
    const next = startNext && !this.#closed ? randomUUID() : undefined;
    // Moved first: a message sent after Stop shows under the old turn until then, and a dropped turn takes its items.
    if (next) moveItems(store, emit, leftovers, next);
    // Before the window and the checkpoints hear of it: a dropped host turn is gone from the history.
    const { host } = running;
    const dropped = host ? this.#settleHost(host, running.id, ended) : false;
    const origin = dropped ? undefined : originOf(host);
    this.#lastHost = origin ? { origin, ...(host?.keep ? { keep: host.keep } : {}) } : undefined;
    // A closed conversation (a deleted topic) counts nothing more and its window stays stopped.
    if (!this.#closed) {
      // Counted first: a summary the window starts now includes this turn.
      guarded('counting the turn', () => this.#deps.turnEnding?.(running.id, { dropped }));
      const failed = ended.outcome === 'failed';
      if (!dropped)
        guarded('the window after the turn', () =>
          this.#window?.turnEnded({ turnId: running.id, failed, now: Date.now() }),
        );
    }
    this.#cleanUp(running, { keepSlot: next !== undefined, ended, dropped });
    // Ended and started in one go: pages see the old turn's end, then the new one preparing.
    this.#ended(ended.outcome, ended.detail, dropped);
    if (next) this.#beginNext(next, leftovers);
    if (host) this.#finishHost(host, running.id);
  }

  #beginNext(turnId: string, leftovers: Input[]) {
    try {
      this.#begin(turnId, leftovers, { slotHeld: true });
    } catch (error) {
      console.error('[chat] starting the next turn failed:', error);
      this.#running = undefined;
      this.#ended('failed', NOT_SAVED);
    }
  }
}

export type { PendingInput };
