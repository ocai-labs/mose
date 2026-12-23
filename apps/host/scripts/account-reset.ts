// pnpm account:reset (repository root): forgets the web app's account, for a forgotten password or to start over.
// It deletes <stateDir>/account.json, so every browser and app is signed out (open pages within a minute) and
// the next visit shows "create account" again. Conversations, memory, settings and the ChatGPT sign-in are kept.
// Works while the host runs. For the host in Docker, run it inside the container:
//   pnpm host:docker exec host pnpm account:reset
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { resetAccountFile } from '../src/server/accounts.ts';

/** True when there was an account to remove. */
export const resetAccount = (directory = loadConfig().stateDir) => resetAccountFile(join(directory, 'account.json'));

if (import.meta.main) {
  const { stateDir } = loadConfig();
  const removed = resetAccount(stateDir);
  console.log(
    removed
      ? `Removed the account in ${stateDir}. Open the web app to create a new one; every browser and app has been signed out. In Docker with MOSE_LAN on, run pnpm host:docker first: the account is only created while the page is on this computer alone.`
      : `There is no account in ${stateDir}; the web app already asks to create one.`,
  );
}
