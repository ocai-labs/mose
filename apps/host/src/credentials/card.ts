// type credential, the sign-in card: a site's username and password for the vault. The card's params and result hold
// the site, the username and the saved sign-in's id, never a password: the page sends the password once, in
// request.answer, and it goes straight into the vault here (the model gets the credentialId).
import type { CredentialAnswer } from '@mose/protocol';
import { type AnswerCheck, RequestRefusal } from '../requests/cards.ts';
import { type CredentialVault, VaultRefusal } from './vault.ts';

/** The card's fields: the site, and for a new password of a saved sign-in its username and id. */
export interface CredentialCard {
  site: string;
  username?: string;
  credentialId?: string;
}

/** The host's line for a sign-in card, which a page shows when it cannot show the card itself. */
export const credentialText = ({ site, credentialId }: CredentialCard) =>
  credentialId ? `Update the password for ${site}` : `Sign in to ${site}`;

/**
 * The sign-in card's own check: decline and self as they are; save puts the sign-in in the vault (a new password for
 * the saved one the card names, if it still exists) and the card shows its username and id.
 */
export function answerCredential(vault: Pick<CredentialVault, 'get' | 'save'>): AnswerCheck {
  return (params, answer) => {
    const { action, username, password } = answer as CredentialAnswer;
    if (action === 'decline') return { status: 'declined' };
    if (action === 'self') return { status: 'answered', result: { action: 'self' } };
    if (!password) throw new RequestRefusal('Enter a password.');
    const { site, credentialId } = params as unknown as CredentialCard;
    const update = credentialId && vault.get(credentialId)?.site === site ? credentialId : undefined;
    const entry = refused(() =>
      vault.save({ ...(update ? { id: update } : { site }), username: username ?? '', password }),
    );
    return { status: 'answered', result: { action: 'save', username: entry.username, credentialId: entry.id } };
  };
}

/** The vault's refusal of what the user entered, as the card's. */
function refused<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof VaultRefusal) throw new RequestRefusal(error.message);
    throw error;
  }
}
