import { statSync, writeFileSync } from 'node:fs';

// No sockets, credentials, forwarding, or application behavior in the stub.
const heartbeat = '/tmp/heartbeat';
if (process.argv.includes('--healthcheck')) {
  try {
    process.exit(Date.now() - statSync(heartbeat).mtimeMs < 10_000 ? 0 : 1);
  } catch {
    process.exit(1);
  }
}
const tick = () => writeFileSync(heartbeat, String(Date.now()));
tick();
setInterval(tick, 1_000);
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
