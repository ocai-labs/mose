// The agent's browser against a fake runner: the needs-user wait and its handback, a call ended by a new user
// message, and the guard telling a self-recovered Chromium from a crash.
import { describe, expect, it } from 'vitest';
import { AgentBrowser } from '../../src/browser/agent-browser.ts';
import { BrowserGuard } from '../../src/browser/guard.ts';
import { USER_MESSAGE_ENDED, WAITING_FOR_USER } from '../../src/browser/notices.ts';
import { Redactor } from '../../src/shared/redact.ts';
import type { TurnScope } from '../../src/tools/host-tool.ts';
import { fakeRunner } from './helpers/fake-box.ts';

function scope(turnId = 't1', conversation = 'main') {
  const stop = new AbortController();
  let user = new AbortController();
  const value: TurnScope & { write(): void } = {
    conversation,
    turnId,
    startedBy: 'user',
    userTexts: () => [],
    signal: stop.signal,
    userSignal: () => user.signal,
    heldByUserMessage: () => false,
    current: () => true,
    markBrowserUsed: () => {},
    browserUsed: true,
    cards: { start: () => {}, finish: () => {} },
    redactor: new Redactor([]),
    write: () => {
      user.abort();
      user = new AbortController();
    },
  };
  return value;
}

const text = (outcome: { content: { type: string; text?: string }[] }) =>
  outcome.content.map(part => part.text).join(' ');

describe('the agent browser', () => {
  it('waits for the user on a sign-in, refuses calls meanwhile, and resumes on handback', async () => {
    const runner = fakeRunner([
      { success: false, content: [{ type: 'text', text: 'Sign-in page' }], needsUser: 'login_required' },
      { success: true, content: [{ type: 'text', text: '{"title":"Inbox"}' }] },
    ]);
    const waits: unknown[] = [];
    let holder: 'agent' | 'user' = 'agent';
    const session = new AgentBrowser({
      runner,
      onWait: (_conversation, wait) => waits.push(wait),
      notice: () => {},
      holder: () => holder,
    });
    const first = await session.call(scope(), 'browser_navigate', { url: 'https://mail.example' });
    expect(first.status).toBe('user_turn');
    expect(session.waitingIn('main')?.reason).toBe('login_required');
    const held = await session.call(scope('t1'), 'browser_navigate', { url: 'https://mail.example' });
    expect(text(held)).toBe(WAITING_FOR_USER);
    expect(runner.calls).toHaveLength(1);
    // A chat reply while the user holds the browser does not take it from them.
    holder = 'user';
    expect(await session.userReply('main')).toBe(false);
    holder = 'agent';
    expect(await session.handBack()).toBe('main');
    expect(runner.resumes()).toBe(1);
    expect(session.waitingIn('main')).toBeUndefined();
    expect(waits.at(-1)).toBeUndefined();
    session.turnEnded({ conversation: 'main', turn: 't1' });
    expect((await session.call(scope('t3'), 'browser_snapshot', { url: 'https://mail.example' })).success).toBe(true);
  });

  it('ends a running call when the user writes, and says how far it got', async () => {
    const runner = fakeRunner([
      (_call, signal) =>
        new Promise(resolve =>
          signal?.addEventListener('abort', () =>
            resolve({ success: false, content: [{ type: 'text', text: 'Stopped after loading' }] }),
          ),
        ),
    ]);
    const session = new AgentBrowser({ runner, onWait: () => {}, notice: () => {}, holder: () => 'agent' });
    const turn = scope();
    const pending = session.call(turn, 'browser_navigate', { url: 'https://a.example' });
    await new Promise(resolve => setTimeout(resolve, 10));
    turn.write();
    const outcome = await pending;
    expect(outcome).toMatchObject({ success: false, status: 'cancelled' });
    expect(text(outcome)).toContain(USER_MESSAGE_ENDED);
    expect(text(outcome)).toContain('Stopped after loading');
  });
});

/**
 * A runner that keeps the console's lease epoch as the real one does: its session takes the epoch when it opens (and
 * at every resume), a takeover makes the console's epoch new, and an action under another epoch fails as
 * "intervened" (packages/browser-tools control.ts).
 */
function epochRunner() {
  let console = 1;
  let session = console;
  const runner = fakeRunner([]);
  const resume = runner.resume;
  runner.resume = async () => {
    await resume();
    session = console;
  };
  runner.call = async (tool, args) => {
    runner.calls.push({ tool, args });
    if (session !== console)
      return {
        success: false,
        content: [{ type: 'text', text: 'The user used the browser since your last action.' }],
        needsUser: 'unexpected',
        detail: { control: 'intervened' },
      };
    return { success: true, content: [{ type: 'text', text: '{}' }] };
  };
  return { runner, takeover: () => console++ };
}

describe('a takeover with nothing waiting', () => {
  function setUp() {
    const { runner, takeover } = epochRunner();
    let holder: 'agent' | 'user' = 'agent';
    const session = new AgentBrowser({ runner, onWait: () => {}, notice: () => {}, holder: () => holder });
    /** The user takes the browser and hands it back (the console's handback, as app.ts passes it on). */
    const takeOverAndHandBack = async () => {
      holder = 'user';
      takeover();
      holder = 'agent';
      return session.userHandedBack();
    };
    return { runner, session, takeOverAndHandBack };
  }
  const url = { url: 'https://shop.example' };

  it('leaves the browser usable for the next task when it happened while no task had the browser', async () => {
    const { runner, session, takeOverAndHandBack } = setUp();
    expect((await session.call(scope('t1'), 'browser_navigate', url)).success).toBe(true);
    session.turnEnded({ conversation: 'main', turn: 't1' });
    expect(await takeOverAndHandBack()).toBeUndefined();
    const next = await session.call(scope('t2'), 'browser_snapshot', url);
    expect(next.success).toBe(true);
    expect(session.waitingIn('main')).toBeUndefined();
    expect(runner.resumes()).toBe(1);
    // Once: the session is fresh now.
    expect((await session.call(scope('t2'), 'browser_snapshot', url)).success).toBe(true);
    expect(runner.resumes()).toBe(1);
  });

  it('leaves it usable after a task whose browser steps had ended while its turn still replied', async () => {
    const { session, takeOverAndHandBack } = setUp();
    expect((await session.call(scope('t1'), 'browser_navigate', url)).success).toBe(true);
    // t1 still holds the browser (its reply streams) when the user takes it and hands it back, then ends.
    await takeOverAndHandBack();
    session.turnEnded({ conversation: 'main', turn: 't1' });
    const next = await session.call(scope('t2', 'topic-1'), 'browser_navigate', url);
    expect(next.success).toBe(true);
    expect(session.waitingIn('topic-1')).toBeUndefined();
  });

  it('still makes the task it interrupted look at the page again', async () => {
    const { runner, session, takeOverAndHandBack } = setUp();
    expect((await session.call(scope('t1'), 'browser_navigate', url)).success).toBe(true);
    await takeOverAndHandBack();
    const after = await session.call(scope('t1'), 'browser_snapshot', url);
    expect(after.success).toBe(false);
    expect(text(after)).toContain('used the browser since your last action');
    expect(session.waitingIn('main')?.text).toBe('You used the browser; the agent needs to look at the page again');
    expect(runner.resumes()).toBe(0);
    // The user's reply hands it back as before, and the task goes on.
    expect(await session.userReply('main')).toBe(true);
    session.turnEnded({ conversation: 'main', turn: 't1' });
    expect((await session.call(scope('t2'), 'browser_snapshot', url)).success).toBe(true);
    expect(runner.resumes()).toBe(1);
  });

  it('does not reopen the session while the user holds the browser again', async () => {
    const { runner } = epochRunner();
    let holder: 'agent' | 'user' = 'agent';
    const session = new AgentBrowser({ runner, onWait: () => {}, notice: () => {}, holder: () => holder });
    await session.userHandedBack();
    holder = 'user';
    await session.call(scope('t1'), 'browser_snapshot', url);
    expect(runner.resumes()).toBe(0);
  });
});

describe('the browser guard', () => {
  it('counts a Chromium that came back by itself as recovered, not a crash', async () => {
    let alive = false;
    let restarts = 0;
    const guard = new BrowserGuard({
      probe: async () => alive,
      restart: async () => {
        restarts++;
        return true;
      },
      recoverMs: 200,
      recoverPollMs: 20,
    });
    const events: string[] = [];
    guard.subscribe(event => events.push(event.kind));
    setTimeout(() => {
      alive = true;
    }, 50);
    await guard.check();
    expect(events).toEqual(['recovered']);
    expect(restarts).toBe(0);
    expect(guard.crashesSince(0)).toEqual([]);
  });

  it('restarts a browser that stays dead and blocks a site that keeps crashing it', async () => {
    let now = 1_000_000;
    let restarts = 0;
    const guard = new BrowserGuard({
      probe: async () => false,
      restart: async () => {
        restarts++;
        return true;
      },
      now: () => now,
      recoverMs: 30,
      recoverPollMs: 10,
      probeIntervalMs: 0,
    });
    guard.noteCall({ url: 'https://crashy.example/a' });
    await guard.check();
    now += 1000;
    guard.noteCall({ url: 'https://crashy.example/b' });
    await guard.check();
    expect(restarts).toBe(2);
    expect(guard.blocked({ url: 'https://crashy.example/c' })?.site).toBe('crashy.example');
  });

  it('after giving up, refuses calls while the browser stays dead, and runs them once it answers', async () => {
    let alive = false;
    const guard = new BrowserGuard({
      probe: async () => alive,
      restart: async () => true,
      restartLimit: 1,
      recoverMs: 20,
      recoverPollMs: 5,
      probeIntervalMs: 0,
    });
    const dead = { success: false, content: [{ type: 'text' as const, text: 'Try again shortly' }] };
    const runner = fakeRunner([dead, dead, { success: true, content: [{ type: 'text', text: 'ok' }] }]);
    const session = new AgentBrowser({ runner, guard, onWait: () => {}, notice: () => {}, holder: () => 'agent' });
    const call = (site: string) => session.call(scope(), 'browser_navigate', { url: `https://${site}.example` });
    await call('a'); // restarted
    expect(text(await call('b'))).toContain('stays off until'); // gave up
    const refused = await call('c');
    expect(runner.calls).toHaveLength(2);
    expect(text(refused)).toContain('stays off until');
    alive = true;
    expect(text(await call('d'))).toBe('ok');
    expect(runner.calls).toHaveLength(3);
  });

  it('after giving up, probes at most once per interval for refused calls', async () => {
    let probes = 0;
    const guard = new BrowserGuard({
      probe: async () => {
        probes++;
        return false;
      },
      restart: async () => true,
      restartLimit: 1,
      recoverMs: 20,
      recoverPollMs: 5,
      probeIntervalMs: 60_000,
    });
    const dead = { success: false, content: [{ type: 'text' as const, text: 'Try again shortly' }] };
    const runner = fakeRunner([dead, dead]);
    const session = new AgentBrowser({ runner, guard, onWait: () => {}, notice: () => {}, holder: () => 'agent' });
    const call = (site: string) => session.call(scope(), 'browser_navigate', { url: `https://${site}.example` });
    await call('a'); // restarted
    expect(text(await call('b'))).toContain('stays off until'); // gave up
    const before = probes;
    expect(text(await call('c'))).toContain('stays off until');
    expect(text(await call('d'))).toContain('stays off until');
    expect(probes - before).toBeLessThanOrEqual(1);
    expect(runner.calls).toHaveLength(2);
  });

  describe('crash notices in the chat', () => {
    const dead = { success: false, content: [{ type: 'text' as const, text: 'Try again shortly' }] };
    function setup({ restarts = true, alive = () => false } = {}) {
      const notices: [string, string][] = [];
      const guard = new BrowserGuard({
        probe: async () => alive(),
        restart: async () => restarts,
        restartLimit: 10,
        recoverMs: 10,
        recoverPollMs: 5,
        probeIntervalMs: 0,
      });
      const runner = fakeRunner([dead, dead, dead, dead]);
      const session = new AgentBrowser({
        runner,
        guard,
        onWait: () => {},
        notice: (conversation, notice) => notices.push([conversation, notice]),
        holder: () => 'agent',
      });
      return { guard, session, notices };
    }

    it('says nothing when the browser fails with no task on it', async () => {
      const { guard, notices } = setup({ restarts: false });
      await guard.check();
      await guard.check();
      expect(notices).toEqual([]);
    });

    it('tells the task that has the browser once while it stays down', async () => {
      const { guard, session, notices } = setup({ restarts: false });
      await session.call(scope('t1', 'topic-1'), 'browser_navigate', { url: 'https://a.example' });
      await guard.check();
      await session.call(scope('t1', 'topic-1'), 'browser_navigate', { url: 'https://b.example' });
      expect(notices).toEqual([
        [
          'topic-1',
          'The browser crashed while visiting a.example and could not restart; browser tools are unavailable for now.',
        ],
      ]);
    });

    it('says nothing when it restarted, and tells again after it was back and went down', async () => {
      let restarts = true;
      const notices: string[] = [];
      const guard = new BrowserGuard({
        probe: async () => false,
        restart: async () => restarts,
        restartLimit: 10,
        recoverMs: 10,
        recoverPollMs: 5,
        probeIntervalMs: 0,
      });
      const session = new AgentBrowser({
        runner: fakeRunner([dead, dead, dead]),
        guard,
        onWait: () => {},
        notice: (_conversation, notice) => notices.push(notice),
        holder: () => 'agent',
      });
      await session.call(scope(), 'browser_navigate', { url: 'https://a.example' }); // restarted
      expect(notices).toEqual([]);
      restarts = false;
      await session.call(scope(), 'browser_navigate', { url: 'https://b.example' }); // could not restart
      restarts = true;
      await guard.check(); // back
      restarts = false;
      await guard.check(); // down again
      expect(notices).toHaveLength(2);
      expect(notices[0]).toContain('b.example and could not restart');
      expect(notices[1]).toBe('The browser crashed and could not restart; browser tools are unavailable for now.');
    });

    it('still tells of a site it blocked', async () => {
      const { session, notices } = setup();
      await session.call(scope(), 'browser_navigate', { url: 'https://crashy.example/a' });
      await session.call(scope(), 'browser_navigate', { url: 'https://crashy.example/b' });
      expect(notices).toHaveLength(1);
      expect(notices[0]?.[1]).toMatch(
        /^The browser crashed while visiting crashy\.example\. crashy\.example has crashed it 2 times/,
      );
    });
  });
});
