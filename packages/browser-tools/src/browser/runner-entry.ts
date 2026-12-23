import { connectBrowser } from './connect.ts';
import { SocketBrowserControl } from './control.ts';
import { HandedBackChecks } from './detection.ts';
import { superviseRunner } from './runner-lifecycle.ts';
import { BrowserToolRunner } from './runner-protocol.ts';
import { browserToolDescriptors } from './tool-schemas.ts';
import type { BrowserSession } from './tools.ts';

// One id sequence for the whole process: handback opens a new session, and old ids must stay invalid.
const elementIds = { issued: 0 };
// Likewise process-wide: the sites the user handed the browser back over.
const handedBack = new HandedBackChecks();
const runner = new BrowserToolRunner({
  tools: browserToolDescriptors,
  handedBack,
  async open() {
    const control = new SocketBrowserControl();
    let session: BrowserSession | undefined;
    try {
      session = await connectBrowser({ control, elementIds, handedBack });
      // Verify the console socket and acquire a fresh epoch before advertising tools.
      await control.display();
      return { session, closeControl: () => control.close() };
    } catch (error) {
      control.close();
      await session?.close().catch(() => {});
      throw error;
    }
  },
  send: message =>
    new Promise<void>((resolve, reject) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, error => {
        if (error) {
          reject(error);
          return;
        }
        if (message.t === 'fatal') process.stdin.destroy();
        resolve();
      });
    }),
  log: message => {
    process.stderr.write(`${message}\n`);
  },
});

// Read stdin from the first moment, also while connecting: an unread stream never emits 'end',
// so a runner stuck in connectBrowser would otherwise outlive its killed docker exec client.
let accept: ((chunk: Buffer) => void) | undefined;
const early: Buffer[] = [];
const lifecycle = superviseRunner({
  input: process.stdin,
  output: process.stdout,
  signals: process,
  onData: chunk => {
    if (accept) accept(chunk);
    else early.push(chunk);
  },
  close: () => runner.close(),
  exit: code => process.exit(code),
  code: () => (runner.failed ? 1 : 0),
});

try {
  if (await runner.start()) {
    accept = chunk => runner.write(chunk);
    for (const chunk of early.splice(0)) runner.write(chunk);
    // From here stdin end, EPIPE or a signal shuts down through the lifecycle.
  } else await lifecycle.shutdown(1);
} catch {
  // No exception strings: Playwright errors may contain page text or typed values.
  process.stderr.write('Browser runner transport failed\n');
  await lifecycle.shutdown(1);
}
