// The host process: `node apps/host/src/main.ts` (in the container: `pnpm host:docker`). Starts the box (LAN block
// first, or no start at all), then serves the page, /ws and /vnc on MOSE_LISTEN:MOSE_PORT.

import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createHost } from './app.ts';
import { boxCompose } from './box/compose.ts';
import { startBox, viewerInput } from './box/start.ts';
import { chromiumControl } from './browser/control.ts';
import { BrowserGuard } from './browser/guard.ts';
import { composePolicyBox } from './browser/policy.ts';
import { BrowserRunnerClient } from './browser/runner-client.ts';
import { loadConfig } from './config.ts';
import { ChatGptAccount } from './model/chatgpt-account.ts';
import { Providers } from './model/providers.ts';
import { type PublicAccess, publicAccessFromEnv } from './server/public-url.ts';
import { composePrefix, dockerRunner, hostContainer, Sidecar } from './tailscale/sidecar.ts';
import { BoxWorkFiles } from './work/files.ts';

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const config = loadConfig();
const compose = boxCompose(config.box.project, config.box.composeFile);
const control = chromiumControl(compose, log, config.boxUp);

// MOSE_PUBLIC_URL: the page's public HTTPS address from the user's own proxy (server/public-url.ts); a wrong one stops
// here, before anything starts.
let publicAccess: PublicAccess | undefined;
try {
  publicAccess = publicAccessFromEnv();
} catch (error) {
  console.error(`[public] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// Settings → Devices → Remote access: the `tailscale` service of this container's own Compose project
// (tailscale/sidecar.ts). With pnpm start there is no project to add it to, so Settings says where it works.
async function remoteAccess(): Promise<{ sidecar: Sidecar } | { unavailable: string }> {
  if (!existsSync('/.dockerenv')) return { unavailable: 'Available when mose runs with pnpm host:docker.' };
  const docker = dockerRunner();
  try {
    const self = await hostContainer(docker, hostname());
    return {
      sidecar: new Sidecar({
        compose: dockerRunner(composePrefix(self.project)),
        docker,
        target: `http://${self.service}:${config.port}`,
      }),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`[tailscale] Remote access is unavailable: ${reason}`);
    return { unavailable: `Remote access is unavailable: ${reason}` };
  }
}

if (config.boxUp) {
  try {
    await startBox({
      project: config.box.project,
      stackRoot: dirname(config.box.composeFile),
      compose,
      browser: control,
      log,
    });
  } catch (error) {
    console.error(`[box] ${error instanceof Error ? error.message : String(error)}. Mose does not start without it.`);
    process.exit(1);
  }
}

// Settings → AI services → ChatGPT: a ChatGPT plan the `chatgpt` service runs on (chatgpt.json holds its tokens).
const chatgpt = new ChatGptAccount({
  file: join(config.stateDir, 'chatgpt.json'),
  callbackHost: config.chatgptCallbackHost,
  log,
});

// Settings → AI services (services.json; on the first start made from provider.json and voice.json, else from the AI
// Gateway with AI_GATEWAY_API_KEY, MOSE_MODEL and MOSE_BACKGROUND_MODEL). Background work (hidden calls, the turns the
// host starts) runs on the background use's model, else on the chat model.
const providers = new Providers({
  file: join(config.stateDir, 'services.json'),
  fallback: { model: config.model.id, apiKey: config.model.gatewayKey, backgroundModel: config.model.backgroundId },
  chatgpt,
  readWindows: true,
  log,
});
const chosen = providers.chat();
if (!chosen) log('[model] No chat model yet: the page shows the chat, but Send stays blocked until one is picked');
else log(`[model] chat on ${chosen.id}`);
const background = providers.background();
if (background) log(`[model] background work on ${background.id}`);

const guard = new BrowserGuard({ ...control, file: join(config.stateDir, 'browser-crashes.json'), log });
const runner = new BrowserRunnerClient({ compose, onTrouble: () => void guard.check() });
const host = createHost({
  config,
  log,
  ...(publicAccess ? { publicAccess } : {}),
  remoteAccess: await remoteAccess(),
  model: () => providers.chat(),
  backgroundModel: () => providers.background(),
  providers,
  runner,
  guard,
  attachConsole: () => compose.spawn(['exec', '-T', 'agent-core', 'node', '/app/attach.mjs']),
  vncPipe: () => compose.spawn(['exec', '-T', 'browser', 'node', '/opt/box/vnc-pipe.mjs']),
  setViewerInput: viewerInput(compose, log),
  secrets: [config.model.gatewayKey, ...providers.secrets()].filter((key): key is string => key !== undefined),
  // /work through the box's file service (box/stack/docker/files.mjs), one long-lived exec.
  workFiles: new BoxWorkFiles({
    spawn: () => compose.spawn(['exec', '-T', 'files', 'node', '/app/files.mjs', '--serve']),
    log,
  }),
  // Settings → Browser: the policy file through the files service, a Chromium restart that keeps the tabs.
  browserBox: composePolicyBox(compose),
  // shell_run: each command one exec into the work container (box/stack/docker/work/shell.mjs), as its user.
  shell: () =>
    compose.spawn(['exec', '-T', '-u', '1000:1000', 'work', '/usr/local/bin/no-core-dumps', 'node', '/app/shell.mjs']),
});

host.server.listen(config.port, config.listen, () =>
  log(`[host] Listening on http://${config.listen}:${config.port}/`),
);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  log('[host] Stopping');
  chatgpt.close();
  // A running turn is left as it is: the next start closes it as cut off, with a notice.
  await Promise.race([host.close(), new Promise(resolve => setTimeout(resolve, 5000))]);
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
