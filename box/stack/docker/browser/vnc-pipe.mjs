// Run by the host with `docker compose exec -T browser node /opt/box/vnc-pipe.mjs`: joins stdin/stdout to the VNC
// Unix socket. The host authenticates the page before it starts this.
import net from 'node:net';

const socket = net.connect('/tmp/vnc.sock');
socket.on('error', error => {
  console.error(error.message);
  process.exit(1);
});
socket.on('close', () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
process.stdin.on('end', () => socket.end());
