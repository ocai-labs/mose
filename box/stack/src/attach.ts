import net from 'node:net';

// Run via `docker compose exec -T agent-core node /app/attach.mjs`. Pipes stdio to the
// console's Unix socket; the host-side bridge owns the localhost listener.
const socket = net.connect('/tmp/mose-console.sock');
socket.on('error', error => {
  process.stderr.write(`attach: ${error.message}\n`);
  process.exit(1);
});
socket.on('close', () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
process.stdin.on('end', () => socket.end());
