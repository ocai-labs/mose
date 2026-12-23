// Saved sign-ins wired for the host (app.ts): the vault in the state folder, the request cards (a sign-in card's
// password goes to the vault and nowhere else) and browser_login, which needs the browser and so comes later.
import { join } from 'node:path';
import type { AgentBrowser } from '../browser/agent-browser.ts';
import { SignIn } from '../browser/sign-in.ts';
import { RequestCards } from '../requests/cards.ts';
import { answerChoice } from '../requests/choice.ts';
import { requestTools } from '../requests/tools.ts';
import type { HostTool } from '../tools/host-tool.ts';
import { answerCredential } from './card.ts';
import { CredentialVault } from './vault.ts';

export class HostSignIns {
  readonly vault: CredentialVault;
  readonly requests: RequestCards;
  #signIn: SignIn | undefined;

  constructor({ stateDir, envKey, log }: { stateDir: string; envKey: string | undefined; log(line: string): void }) {
    this.vault = new CredentialVault({
      file: join(stateDir, 'credentials.json'),
      keyFile: join(stateDir, 'vault.key'),
      envKey,
      log,
    });
    this.requests = new RequestCards({ choice: answerChoice, credential: answerCredential(this.vault) });
  }

  /** browser_login and credentials_list sign in through this browser. */
  useBrowser(browser: Pick<AgentBrowser, 'call'>) {
    this.#signIn = new SignIn({ vault: this.vault, cards: this.requests, browser });
  }

  /** ui_request always; signing in only where there is a browser (the runner is ready). */
  tools(browserReady: boolean): HostTool[] {
    const signIn = browserReady ? this.#signIn : undefined;
    return [...(signIn?.tools() ?? []), ...requestTools({ cards: this.requests, signIn })];
  }
}
