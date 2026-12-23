// Renders Compose fixtures off the test thread with the unmodified checker
// (Node's native TypeScript stripping), so several `docker compose config`
// calls run at once. Results cross the thread boundary as plain JSON data.
import { parentPort } from 'node:worker_threads';
import { ComposeSourceError, renderCompose } from '../../src/config-check.ts';

parentPort.on('message', ({ index, files }) => {
  let result;
  try {
    result = { config: renderCompose(files) };
  } catch (error) {
    result =
      error instanceof ComposeSourceError
        ? { violations: error.violations }
        : { error: error instanceof Error ? error.message : String(error) };
  }
  parentPort.postMessage({ index, result });
});
