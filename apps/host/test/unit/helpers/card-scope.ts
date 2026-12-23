// A tool call's turn scope that records the request cards it shows; stop() is Stop, write() a new user message.
import type { RequestItem } from '@mose/protocol';
import { Redactor } from '../../../src/shared/redact.ts';
import type { TurnScope } from '../../../src/tools/host-tool.ts';

export function cardScope({
  turnId = 't1',
  conversation = 'main',
  startedBy = 'user',
  held = false,
}: {
  turnId?: string;
  conversation?: string;
  startedBy?: 'user' | 'host';
  /** A user message waits undelivered (sent while the model wrote the call). */
  held?: boolean;
} = {}) {
  const stop = new AbortController();
  let user = new AbortController();
  const shown: RequestItem[] = [];
  const scope: TurnScope = {
    conversation,
    turnId,
    startedBy,
    userTexts: () => [],
    signal: stop.signal,
    userSignal: () => user.signal,
    heldByUserMessage: () => held,
    current: () => true,
    markBrowserUsed: () => {},
    browserUsed: false,
    cards: { start: () => {}, finish: () => {}, request: item => shown.push(item) },
    redactor: new Redactor([]),
  };
  return {
    scope,
    shown,
    stop: () => stop.abort(),
    write: () => {
      user.abort();
      user = new AbortController();
    },
  };
}
