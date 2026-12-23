// The host put together: state, memory, the model, the browser (runner, guard, the agent's browser, takeover lock),
// the conversations and the HTTP server. main.ts runs it against the real box; tests run it with fakes.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type http from 'node:http';
import { join } from 'node:path';
import { MAIN, type ModelState, type ServerMessage } from '@mose/protocol';
import type { LanguageModel, ToolSet } from 'ai';
import { AgentBrowser } from './browser/agent-browser.ts';
import type { BrowserGuard } from './browser/guard.ts';
import { followBrowser } from './browser/holder.ts';
import type { BrowserPolicyBox } from './browser/policy.ts';
import type { RunnerClient } from './browser/runner-client.ts';
import { TakeoverLock } from './browser/takeover.ts';
import { browserToolset } from './browser/turn-tools.ts';
import { storedContextUse } from './chat/context-use.ts';
import { Conversations } from './chat/conversations.ts';
import { instructions } from './chat/instructions.ts';
import { topicTools } from './chat/topic-tools.ts';
import { TraceRecorder } from './chat/trace.ts';
import { TranscriptStore } from './chat/transcript.ts';
import { conversationWindow } from './chat/window.ts';
import { contextSize, type HostConfig } from './config.ts';
import { HostSignIns } from './credentials/sign-ins.ts';
import { Goals } from './goals/goals.ts';
import { goalTools } from './goals/tools.ts';
import { collectSources } from './ideas/batch.ts';
import { Ideas } from './ideas/ideas.ts';
import { Checkpoints } from './memory/checkpoint.ts';
import { consolidate } from './memory/consolidate.ts';
import { dream } from './memory/dreams.ts';
import { AgentIdentity, LAST_CONSOLIDATION } from './memory/identity.ts';
import { readJournal } from './memory/journal.ts';
import { Maintenance } from './memory/maintenance.ts';
import { Memory } from './memory/memory.ts';
import { searchHits, storeContext } from './memory/search-hits.ts';
import { isStandingRule } from './memory/standing-rule.ts';
import { SystemFiles } from './memory/system-files.ts';
import { memoryTools } from './memory/tools.ts';
import { createObjectCaller, type ObjectCaller } from './model/object.ts';
import type { Providers } from './model/providers.ts';
import { UsageLog } from './model/usage.ts';
import { agentSelf } from './requests/agent-self.ts';
import { FeedLog } from './review/feed.ts';
import { HeartbeatRow, morningReview } from './review/morning.ts';
import type { Review } from './review/review.ts';
import { TaskNotes } from './review/task-notes.ts';
import { reviewFiles, reviewTools } from './review/tools.ts';
import { CheckpointSoon } from './schedules/checkpoint-soon.ts';
import { pageScheduleAction } from './schedules/page-action.ts';
import { ScheduleRuns } from './schedules/runs.ts';
import { Scheduler } from './schedules/scheduler.ts';
import { scheduleTools } from './schedules/tools.ts';
import { describeEnds, describeWhen, runsPerDay, ScheduleError } from './schedules/when.ts';
import { Accounts } from './server/accounts.ts';
import { agentBusy } from './server/apply-when-idle.ts';
import { hostSettings } from './server/host-settings.ts';
import { createHostServer } from './server/http.ts';
import { Pages } from './server/pages.ts';
import type { PublicAccess } from './server/public-url.ts';
import { localHost } from './server/static.ts';
import { VncBridge } from './server/vnc.ts';
import { Redactor } from './shared/redact.ts';
import { userZone } from './shared/time.ts';
import type { Sidecar } from './tailscale/sidecar.ts';
import { DelegatedTasks } from './tasks/delegated.ts';
import { shellTool } from './tools/shell.ts';
import type { WorkFiles } from './work/files.ts';
import { Workspace } from './work/workspace.ts';

export interface HostParts {
  config: HostConfig;
  log(line: string): void;
  model(): { id: string; model: LanguageModel; tools?: ToolSet; service?: string } | undefined;
  /** The model background work runs on (hidden calls, the turns the host starts); undefined: the chat model. */
  backgroundModel?(): { id: string; model: LanguageModel; tools?: ToolSet; service?: string } | undefined;
  /** Settings → AI services: the services and uses behind `model` and `backgroundModel`; without them those pages
   * answer `unavailable` (tests pass a fixed model). */
  providers?: Providers;
  /** Hidden structured calls; built from the models when absent (tests pass a fake). */
  objects?: ObjectCaller;
  runner: RunnerClient;
  guard?: BrowserGuard;
  /** agent-core's console (the takeover lock). */
  attachConsole(): ChildProcessWithoutNullStreams;
  /** The browser's VNC socket on stdio. */
  vncPipe(): ChildProcessWithoutNullStreams;
  setViewerInput?(on: boolean): Promise<void>;
  /** Secrets to keep out of what the model and pages see. */
  secrets?: string[];
  /** The box's work volume (work/files.ts); without it the Library and the files on messages answer `unavailable`. */
  workFiles?: WorkFiles;
  /** One shell_run command in the box's work container (tools/shell.ts); without it the model has no command line. */
  shell?(): ChildProcessWithoutNullStreams;
  /** MOSE_PUBLIC_URL (server/public-url.ts, read by main.ts); without it the public address is Remote access's, if
   * any. */
  publicAccess?: PublicAccess;
  /** Settings → Devices → Remote access: the Tailscale sidecar (main.ts finds the host's Compose project), or why
   * this host cannot run it; without it the pages show no Remote access controls (tests). */
  remoteAccess?: { sidecar: Sidecar } | { unavailable: string };
  /** Settings → Browser's way into the box (browser/policy.ts); without it (tests) the choice is only saved. */
  browserBox?: BrowserPolicyBox;
}

export interface Host {
  server: http.Server;
  conversations: Conversations;
  pages: Pages;
  accounts: Accounts;
  close(): Promise<void>;
}

/** How long close() waits for the memory loop's background calls to stop (main.ts gives the whole close 5 s). */
const CLOSE_WAIT_MS = 3000;

export function createHost(parts: HostParts): Host {
  const { config, log } = parts;
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const store = new TranscriptStore(join(config.stateDir, 'transcript.db'));
  if (store.backup)
    log(`[transcript] The database is from another version: starting empty, the old one is ${store.backup}`);
  const memory = new Memory(join(config.stateDir, 'memory'), join(config.stateDir, 'memory-index.db'), log);
  const accounts = new Accounts(join(config.stateDir, 'account.json'));
  // Saved sign-ins: their passwords are hidden from everything the model and pages see, like the host's own keys.
  const signIns = new HostSignIns({ stateDir: config.stateDir, envKey: config.vaultKey, log });
  const redactor = new Redactor(parts.secrets ?? [], text => signIns.vault.redact(text));
  // Settings → Usage: every model call's tokens, turns' steps and hidden calls alike.
  const usage = new UsageLog({ file: join(config.stateDir, 'usage.jsonl'), log, zone: userZone });
  const objects =
    parts.objects ??
    createObjectCaller({
      models: () => ({ chat: parts.model(), background: parts.backgroundModel?.() }),
      // A hidden call counts under the use whose model it ran on (a background call on the chat model: chat).
      onUsage: call => usage.record(call, call),
      log,
    });

  let pages: Pages | undefined;
  const broadcast = (message: ServerMessage) => pages?.broadcast(message);
  // General settings, LAN access, the custom MCP servers (their tools join every turn) and dictation's /voice.
  const settings = hostSettings({
    config,
    broadcast,
    log,
    providers: parts.providers,
    usage,
    redactor,
    accounts,
    ...(parts.publicAccess ? { publicAccess: parts.publicAccess } : {}),
    ...(parts.remoteAccess ? { remoteAccess: parts.remoteAccess } : {}),
    ...(parts.browserBox ? { browserBox: parts.browserBox } : {}),
    busy: () =>
      agentBusy({ conversations: conversations?.all() ?? [], holder: lock.holder, schedules: scheduler?.list() ?? [] }),
  });
  const modelState = (model = parts.model()): ModelState => (model ? { model: model.id } : {});

  const lock = new TakeoverLock({
    attach: parts.attachConsole,
    ...(parts.setViewerInput ? { setViewerInput: parts.setViewerInput } : {}),
    log,
  });
  let conversations: Conversations | undefined;
  const browser = new AgentBrowser({
    runner: parts.runner,
    ...(parts.guard ? { guard: parts.guard } : {}),
    onWait: (conversation, wait) => conversations?.get(conversation)?.browserWait(wait),
    notice: (conversation, text) => (conversations?.get(conversation) ?? conversations?.main)?.notice(text),
    holder: () => lock.holder,
    title: conversation => store.conversation(conversation)?.title || 'Main chat',
  });
  const memoryToolset = memoryTools(memory, objects);
  const browsing = browserToolset({ browser, signIns, parts, usage, tasks: new DelegatedTasks({ repo: store.tasks }) });
  const reviewToolset = reviewTools(reviewFiles(memory));
  // /work: uploads, the agent's documents, images and workspace files; a written document's card goes into its chat.
  const { workFiles: files, providers } = parts;
  const workspace = files
    ? new Workspace({ files, stateDir: config.stateDir, log, providers, usage, search: memory.search })
    : undefined;
  // The model's command line: one exec into the work container per command.
  const shellToolset = parts.shell ? [shellTool({ spawn: parts.shell })] : [];
  // topic_open / topic_send: only at the user's word, in their own turns (chat/topic-tools.ts).
  const topicToolset = topicTools({ conversations: () => conversations });
  const workspaceToolset = () =>
    workspace?.tools((conversation, item, turnId) => conversations?.get(conversation)?.post(item, turnId)) ?? [];
  // The agent's name and avatar: self_set, and the first-run intro in main.
  const self = agentSelf({
    memory,
    store,
    cards: signIns.requests,
    conversations: () => conversations,
    setAvatar: avatar => settings.settings.set({ avatar }),
    files: workspace?.files,
    identityChanged: () => sendIdentity(),
  });

  // The memory loop: checkpoints journal each conversation, windows rotate before a turn, maintenance consolidates
  // the inbox at night. Their background calls stop when the host closes, and close() waits (a little) for them.
  const closing = new AbortController();
  // The chat model's context window and budget (its service's list, else MOSE_CONTEXT_WINDOW), read at each use.
  const context = () => contextSize(parts.providers?.contextWindow(), config.model);
  const checkpoints = new Checkpoints({ transcript: store, memory, objects, log, isStandingRule });
  const windows = conversationWindow({
    contextWindow: () => context().window,
    policy: config.window,
    checkpoints,
    journal: { read: date => readJournal(memory, date) },
    signal: closing.signal,
    log,
  });
  /** Checkpoint flushes started here (a turn's end, the clock), until they settle. */
  const flushing = new Set<Promise<unknown>>();
  const flush = (conversation: string) => {
    const running = checkpoints.flush(conversation, { signal: closing.signal });
    flushing.add(running);
    void running.finally(() => flushing.delete(running)).catch(() => {});
    return running;
  };
  // A deleted topic (already out of the list) or a closing host counts and journals nothing more.
  const gone = (conversation: string) => closing.signal.aborted || !conversations?.get(conversation);
  /** Counted before the window may start a summary (Conversation calls turnEnding first), so its count includes it. */
  const countTurn = (conversation: string, turnId: string) => {
    if (gone(conversation)) return;
    const tokens = storedContextUse(store.forConversation(conversation))?.used;
    checkpoints.turnEnded(conversation, { turnId, ...(tokens === undefined ? {} : { tokens }), now: Date.now() });
  };
  const checkpointAfterTurn = (conversation: string) => {
    if (gone(conversation)) return;
    if (checkpoints.due(conversation, Date.now(), 'turnEnd')) void flush(conversation);
  };

  // The feed: one Activity row per finished turn and run; the topic ones the user has not seen wait for the review.
  const activity = () => ({ entries: feed.view(), review: review?.state() ?? { quiet: false, pending: 0 } });
  // Pages get Activity (up to 100 rows) once per turn of the event loop, however many changes it saw (a review's end
  // marks the feed, writes its row and reports its state).
  let activityQueued = false;
  const activityChanged = () => {
    if (activityQueued) return;
    activityQueued = true;
    setImmediate(() => {
      activityQueued = false;
      if (closing.signal.aborted) return;
      try {
        broadcast({ t: 'activity', ...activity() });
        heartbeat.send(broadcast);
      } catch (error) {
        log(`[activity] ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  };
  // A turn that took a step gets a task note for Activity, one hidden call at a time, stopped by close.
  const notes = new TaskNotes({ objects, signal: closing.signal, log });
  const feed = new FeedLog({
    repo: store,
    isTopic: id => id !== MAIN && conversations?.get(id) !== undefined,
    title: id => store.conversation(id)?.title || 'Main chat',
    changed: activityChanged,
    note: source => notes.write(source),
    log,
  });
  let review: Review | undefined;
  const heartbeat = new HeartbeatRow(() => review, { feed, memory, log });
  /** The Identity tab as pages last got it: sent again only when it changed. */
  let sentIdentity: string | undefined;

  // Scheduled reminders and tasks: each belongs to the conversation that made it and runs there. A kept task run is
  // checkpointed a little later.
  const soon = new CheckpointSoon({
    state: conversation => (gone(conversation) ? 'gone' : conversations?.get(conversation)?.busy ? 'busy' : 'idle'),
    flush: conversation => void flush(conversation),
  });
  let scheduler: Scheduler | undefined;
  const runs = new ScheduleRuns({
    conversation: id => conversations?.get(id),
    hasItem: (conversation, itemId) => store.hasItem(conversation, itemId),
    scheduler: () => {
      if (!scheduler) throw new Error('The scheduler is not ready yet.');
      return scheduler;
    },
    repo: store,
    hasModel: () => parts.model() !== undefined,
    checkpointSoon: conversation => soon.schedule(conversation),
    runFinished: r => {
      feed.runFinished(r);
      if (r.kind === 'reminder' && r.status === 'sent')
        broadcast({
          t: 'agent.notify',
          kind: 'reminder',
          title: r.title,
          text: r.summary,
          at: r.at,
          conversation: r.conversation,
        });
    },
    log,
  });
  scheduler = new Scheduler(store, {
    fire: runs.fire,
    // A due slot waits while the schedule's previous run goes on; Run now is refused meanwhile.
    running: s => runs.isRunning(s.id),
    changed: () => broadcast({ t: 'schedules', schedules: schedules.view() }),
    ran: (id, status, result) => goals.runEnded(id, status, result),
    zone: userZone,
    ...(config.scheduleMinInterval === undefined ? {} : { minIntervalMinutes: config.scheduleMinInterval }),
    log,
  });
  const schedules = scheduler;
  // Goals (goals/): what the user pursues over time, tracked by scheduled tasks.
  const goals = new Goals({
    file: join(config.stateDir, 'goals.json'),
    schedules: () => schedules,
    topics: () => conversations?.topics() ?? [],
    changed: () => broadcast({ t: 'agent.goals', goals: goals.list() }),
    log,
  });
  // Ideas (ideas/): suggestions of what else the agent can do, made after each nightly dream and on the page.
  const ideas = new Ideas({
    file: join(config.stateDir, 'ideas.json'),
    objects,
    sources: today => collectSources(memory.store, date => readJournal(memory, date), goals.list(), today),
    hasModel: () => parts.model() !== undefined,
    changed: () => broadcast({ t: 'agent.ideas', ...ideas.view() }),
    log,
    zone: userZone,
  });
  const scheduleToolset = scheduleTools({
    scheduler: () => schedules,
    runs,
    describe: { when: describeWhen, ends: describeEnds, runsPerDay },
    zone: userZone,
    isScheduleError: error => error instanceof ScheduleError,
  });

  conversations = new Conversations({
    store,
    broadcast,
    maxTopicTurns: config.maxTopicTurns,
    objects,
    trace: new TraceRecorder({ dir: config.traceDir, log }),
    forgotten: conversation => {
      browser.forget(conversation);
      schedules.removeConversation(conversation);
    },
    seen: conversation => feed.seen(conversation),
    renamed: conversation => feed.renamed(conversation),
    log,
    // Every conversation gets the same tools: what a turn may do depends on who started it, not where it runs.
    wiring: conversation => ({
      redactor,
      model: parts.model,
      ...(parts.backgroundModel ? { backgroundModel: parts.backgroundModel } : {}),
      instructions: () =>
        instructions({ agentName: memory.agentName(), memoryCore: memory.core(), service: parts.model()?.tools }),
      tools: () => [
        ...browsing(),
        ...memoryToolset,
        ...scheduleToolset,
        ...goalTools(goals),
        ...reviewToolset,
        ...settings.connectors.tools(),
        ...workspaceToolset(),
        ...shellToolset,
        ...self.tools,
        ...topicToolset,
      ],
      contextBudget: () => context().budget,
      contextWindow: () => context().window,
      ...(workspace ? { media: workspace.files } : {}),
      browserWaiting: () => browser.waitingIn(conversation) !== undefined,
      userReply: () => browser.userReply(conversation),
      releaseBrowser: turn => browser.turnEnded({ conversation, turn }),
      queued: () => browser.letGo(conversation),
      browserUsed: turnId => memory.untrustTurn(turnId),
      // A dropped turn (a scheduled run with no change) is not counted or journalled.
      turnEnding: (turnId, { dropped }) => {
        if (!dropped) countTurn(conversation, turnId);
      },
      // A dropped turn's notes leave the inbox before its commit: it is as if it never ran.
      turnEnded: (turnId, info) => {
        const { dropped } = info;
        feed.turnEnded(conversation, turnId, info);
        // A linked side chat's answer the user has not seen goes on its goals' timelines.
        goals.topicReport(conversation, store.feedEntry(`turn:${turnId}`));
        if (dropped) memory.dropTurn(turnId);
        memory.turnEnded(turnId);
        if (!dropped) checkpointAfterTurn(conversation);
        // A turn may have changed SOUL or memory, or noted a candidate: pages get the Identity tab again.
        if (!dropped) sendIdentity();
      },
      window: windows,
      modelUsed: (turnId, tokens, source) => usage.record(tokens, source, turnId),
      messageDone: item => {
        memory.search.indexMessage(item.id, item.text, item.at ?? new Date().toISOString());
        // The user wrote in main while the first-run card waited: it ends, and this turn hears why.
        if (conversation === MAIN && item.kind === 'user') self.firstRun.userWrote();
      },
    }),
  });
  const chats = conversations;

  const agentIdentity = new AgentIdentity(memory.store, {
    get: key => store.getMeta(MAIN, key),
    set: (key, value) => store.setMeta(MAIN, key, value),
  });
  const maintenance = new Maintenance({
    windows: () => chats.all().map(conversation => ({ tick: (now: number) => conversation.tick(now) })),
    checkpoints: () =>
      chats.all().map(conversation => ({
        // A turn that waits (for a slot or the summary) counts as busy: its messages are not journaled yet.
        tick: (now: number) => {
          if (closing.signal.aborted || conversation.busy || !checkpoints.due(conversation.id, now, 'timer')) return;
          return flush(conversation.id);
        },
      })),
    busy: () => chats.all().some(conversation => conversation.busy),
    inboxCount: () => memory.store.readInbox().length,
    hasModel: () => parts.model() !== undefined,
    lastRun: () => store.getMeta(MAIN, LAST_CONSOLIDATION),
    setLastRun: at => {
      store.setMeta(MAIN, LAST_CONSOLIDATION, at);
      sendIdentity();
    },
    consolidate: async signal => {
      const report = await consolidate({ memory, objects, log, signal });
      agentIdentity.consolidated(report);
      if (report.outcome === 'aborted') return report;
      await dream({ memory, objects, log, signal, userMessages: store.userMessages });
      await ideas.nightly(signal);
      return report;
    },
    log,
  });
  maintenance.start();
  runs.recoverOpenRuns();
  schedules.start();

  // The first review after a start waits for the browser tools (or a minute).
  review = morningReview({
    store,
    main: () => chats.main,
    memory,
    feed,
    hasModel: () => parts.model() !== undefined,
    ready: () => runnerReady,
    notify: notice => broadcast({ t: 'agent.notify', ...notice }),
    changed: activityChanged,
    log,
  });
  const morning = review;

  function sendIdentity() {
    try {
      const now = identity();
      const json = JSON.stringify(now);
      if (json === sentIdentity) return;
      sentIdentity = json;
      broadcast({ ...now, t: 'identity' });
    } catch (error) {
      log(`[identity] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const identity = () => agentIdentity.identity();

  try {
    sentIdentity = JSON.stringify(identity());
  } catch {
    // Read again (and sent) at the next change.
  }

  const takeovers = followBrowser({ lock, browser, chats, store, broadcast, guard: parts.guard, log });
  lock.start();

  pages = new Pages({
    conversations: chats,
    agentName: () => memory.agentName(),
    model: modelState,
    holder: () => lock.holder ?? 'none',
    takeover: () => lock.takeover(),
    handBack: () => lock.handBack(),
    browser: () => lock.browser,
    answerDialog: accept => lock.answerDialog(accept),
    sessionActive: sessionId => accounts.isActive(sessionId),
    userActive: () => maintenance.touch(),
    schedules: () => schedules.view(),
    heartbeat,
    activity: { view: activity, detail: id => feed.detail(id) },
    takeovers: () => takeovers.list(),
    goals,
    ideas,
    identity,
    // A user edit may change the agent's name, persona or review files: the pages get the Identity tab again.
    files: new SystemFiles({ memory, changed: () => sendIdentity() }),
    ...(parts.providers ? { providers: parts.providers } : {}),
    // A service still connected is named by its preset; a removed one's lines keep only its id.
    usage: () => usage.state(parts.providers?.state().services),
    search: async query => {
      await workspace?.indexDocuments();
      return searchHits(memory.search, storeContext(store), query);
    },
    settings: settings.settings,
    ...(settings.remoteAccess ? { remoteAccess: settings.remoteAccess } : {}),
    connectors: settings.connectors,
    requests: signIns.requests,
    credentials: signIns.vault,
    ...(workspace ? { workspace } : {}),
    scheduleAction: (id, action) => pageScheduleAction(schedules, id, action),
    log,
  });
  // AI services changed in Settings: the next turn runs on its use's model, Send unblocks (or blocks), pages get the
  // model; every saved key is hidden and pages get the services (providers.share).
  providers?.share(redactor, broadcast, () => {
    for (const conversation of chats.all()) conversation.modelChanged();
    broadcast({ t: 'chat.model', ...modelState() });
  });
  const vnc = new VncBridge({ spawn: parts.vncPipe, sessionActive: sessionId => accounts.isActive(sessionId), log });
  const hostOk = (host: string | undefined) => localHost(host) || settings.hostOk(host);
  const server = createHostServer({
    accounts,
    pages,
    vnc,
    voice: settings.dictation,
    webDist: config.webDist,
    log,
    hostOk,
    ...(config.publishedOn ? { publishedOn: config.publishedOn } : {}),
    publicAccess: settings.publicAccess,
    ...(workspace ? { workFiles: workspace.files } : {}),
  });
  settings.attach(server);

  // The runner starts in the background; its tools join the next turn once it is ready.
  const runnerReady = parts.runner.ready();
  void runnerReady.catch((error: unknown) => {
    log(`[browser] Browser tools not ready yet: ${error instanceof Error ? error.message : String(error)}`);
  });
  // The review ticks once pages exist (a notice reaches them) and the runner is ready (or a minute passed).
  morning.start();
  // Once the conversations and pages exist: a new install's intro, or its card left pending by a restart.
  void self.firstRun.start().catch((error: unknown) => {
    log(`[first-run] ${error instanceof Error ? error.message : String(error)}`);
  });

  return {
    server,
    conversations: chats,
    pages,
    accounts,
    async close() {
      pages?.close();
      vnc.close();
      settings.dictation.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      lock.close();
      schedules.close();
      morning.close();
      soon.close();
      closing.abort();
      // A consolidation, a window's summary or a checkpoint still running stops (aborted) before memory and the
      // transcript close under it; a call that ignores the abort is not waited for long.
      const stopped = Promise.allSettled([maintenance.close(), windows.settled(), ...flushing]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        stopped,
        new Promise(resolve => {
          timer = setTimeout(resolve, CLOSE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      await browser.close();
      await settings.close();
      await workspace?.close();
      await memory.git.flush();
      memory.close();
      store.close();
    },
  };
}
