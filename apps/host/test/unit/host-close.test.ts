// Closing the real host (createHost) while the memory loop works: a window's summary call (a hidden structured call)
// is aborted by the host's close, and close() waits for it to stop before memory and the transcript close.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHost } from '../../src/app.ts';
import type { ObjectCaller } from '../../src/model/object.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { scriptedModel, until } from './helpers/scripted-model.ts';

describe('closing the host', () => {
  it('aborts a summary being written and waits for it before closing the transcript', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-host-close-'));
    const scripted = scriptedModel([{ text: 'Hello' }]);
    const seen: string[] = [];
    // The checkpoint's call runs until it is aborted (topic titles are not asked for in main).
    const objects: ObjectCaller = {
      object: call =>
        new Promise(resolve => {
          seen.push('called');
          call.signal?.addEventListener(
            'abort',
            () => {
              seen.push('aborted');
              setTimeout(() => {
                seen.push('returned');
                resolve({ failed: true, reason: 'aborted' } as never);
              }, 20);
            },
            { once: true },
          );
        }),
    };
    const base = config(stateDir);
    // 100 of 200 tokens after the first answer: the window starts its summary when the turn ends.
    const host = createHost({
      config: { ...base, model: { ...base.model, contextWindow: 200 } },
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      objects,
      runner: fakeRunner([]),
      attachConsole: fakeConsole,
      vncPipe: fakeVncPipe,
    });
    const url = await listen(host);
    const p = page(url, await signUp(url));
    await p.opened;
    p.send({ t: 'chat.send', text: 'hi' });
    await until(() => seen.includes('called'));
    p.socket.close();
    await host.close();
    expect(seen).toEqual(['called', 'aborted', 'returned']);
  });
});
