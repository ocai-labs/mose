// Fakes for the box: a browser-tools runner, a child process with stdio streams, the takeover console and the VNC
// pipe. No Docker.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { RunnerClient, RunnerResult, ToolDescriptor } from '../../../src/browser/runner-client.ts';

export interface FakeCall {
  tool: string;
  args: unknown;
}

/** A runner answering each call with the next scripted result (or a function of the call). */
export function fakeRunner(
  answers: (RunnerResult | ((call: FakeCall, signal?: AbortSignal) => Promise<RunnerResult> | RunnerResult))[],
  names = ['browser_navigate', 'browser_snapshot'],
) {
  const calls: FakeCall[] = [];
  let resumes = 0;
  const tools: ToolDescriptor[] = names.map(name => ({
    name,
    description: `Fake ${name}`,
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, additionalProperties: true },
  }));
  const runner: RunnerClient & { calls: FakeCall[]; resumes(): number } = {
    tools,
    calls,
    resumes: () => resumes,
    ready: async () => {},
    call: async (tool, args, options) => {
      const call = { tool, args };
      calls.push(call);
      const next = answers.shift() ?? { success: true, content: [{ type: 'text', text: '{}' }] };
      return typeof next === 'function' ? next(call, options?.signal) : next;
    },
    resume: async () => {
      resumes++;
    },
    close: async () => {},
    browserRestarted: () => {},
  };
  return runner;
}

/** A child process whose stdin/stdout the test drives. */
export function fakeProcess() {
  const events = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exited = false;
  const child = Object.assign(events, {
    stdin,
    stdout,
    stderr,
    kill: () => {
      if (exited) return true;
      exited = true;
      stdout.end();
      setImmediate(() => {
        events.emit('exit', 0);
        events.emit('close', 0);
      });
      return true;
    },
  }) as unknown as ChildProcessWithoutNullStreams & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
  return child;
}

/** agent-core's console: answers takeover/release with state lines, as attach.mjs does. */
export function fakeConsole() {
  const child = fakeProcess();
  let buffer = '';
  const state = (controller: 'agent' | 'user') => child.stdout.write(`${JSON.stringify({ t: 'state', controller })}\n`);
  child.stdin.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (message.t === 'hello') state('agent');
      if (message.t === 'takeover') state('user');
      if (message.t === 'release') state('agent');
    }
  });
  return child;
}

/** The VNC pipe: speaks first (an RFB version line), then echoes what the viewer sends. */
export function fakeVncPipe() {
  const child = fakeProcess();
  setImmediate(() => child.stdout.write(Buffer.from('RFB 003.008\n')));
  child.stdin.on('data', (chunk: Buffer) => child.stdout.write(chunk));
  return child;
}
