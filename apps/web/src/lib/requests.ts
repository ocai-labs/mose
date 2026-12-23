// Request cards: one chat item kind for every card that needs the user's own hand. Each known type reads its params
// and result here into what its card shows; an unknown type, or one whose fields do not read, shows the host's `text`
// line instead, so a newer host never breaks the page. Also what the sign-in card sends and says: the password only
// ever lives in an input and the one message that carries it; nothing here keeps or logs it.
import {
  ChoiceParamsSchema,
  ChoiceResultSchema,
  type CredentialAnswer,
  CredentialParamsSchema,
  CredentialResultSchema,
  type InputQuestion,
  type QuestionAnswer,
  type RequestItem,
} from '@mose/protocol';
import { t } from '@/lib/i18n.ts';
import { workFileUrl } from '@/lib/library.ts';
import { workspaceReference } from '@/lib/markdown/resource.ts';

/** The agent's speech bubble as the cards wear it. */
export const cardBubble = 'min-h-11 rounded-[22px] bg-secondary px-[15px] py-[11px]';

/** A choice card as its view reads it. */
export interface QuestionItem {
  id: string;
  at: string;
  questions: InputQuestion[];
  status: 'pending' | 'answered' | 'expired';
  answers?: Record<string, QuestionAnswer>;
}

/** A sign-in card as its view reads it: saved (the agent signs in with it) or self (the user signs in themselves). */
export interface CredentialItem {
  id: string;
  at: string;
  site: string;
  username?: string;
  credentialId?: string;
  status: 'pending' | 'saved' | 'self' | 'declined' | 'expired';
}

export function choiceCard(item: RequestItem): QuestionItem | undefined {
  if (item.type !== 'choice') return undefined;
  const params = ChoiceParamsSchema.safeParse(item.params);
  if (!params.success || !params.data.questions.length) return undefined;
  const result = item.result ? ChoiceResultSchema.safeParse(item.result) : undefined;
  return {
    id: item.id,
    at: item.at,
    questions: params.data.questions,
    // A choice has no "no": a declined one reads as ended.
    status: item.status === 'pending' || item.status === 'answered' ? item.status : 'expired',
    ...(result?.success ? { answers: result.data.answers } : {}),
  };
}

export function credentialCard(item: RequestItem): CredentialItem | undefined {
  if (item.type !== 'credential') return undefined;
  const params = CredentialParamsSchema.safeParse(item.params);
  if (!params.success) return undefined;
  const result = item.result ? CredentialResultSchema.safeParse(item.result) : undefined;
  const action = result?.success ? result.data.action : undefined;
  const username = (result?.success ? result.data.username : undefined) ?? params.data.username;
  const credentialId = (result?.success ? result.data.credentialId : undefined) ?? params.data.credentialId;
  return {
    id: item.id,
    at: item.at,
    site: params.data.site,
    ...(username ? { username } : {}),
    ...(credentialId ? { credentialId } : {}),
    status:
      item.status === 'answered'
        ? action === 'save'
          ? 'saved'
          : 'self'
        : item.status === 'declined'
          ? 'declined'
          : item.status,
  };
}

/**
 * An option's picture: a web image or an inline one as it is, a workspace image (/work/…) from the host; anything else
 * shows as unavailable.
 */
export function optionImageSrc(src: string): string | undefined {
  if (/^(?:https:\/\/|data:image\/(?:png|jpeg|webp|gif|svg\+xml)[;,])/i.test(src)) return src;
  const path = src.startsWith('/work/') ? workspaceReference(src) : undefined;
  return path ? workFileUrl(path) : undefined;
}

/** Save needs a username and a password; spaces alone are not a username. */
export const canSaveCredential = (username: string, password: string) => Boolean(username.trim() && password);

/** The card's answer for an action: save carries the username (trimmed) and the password as typed. */
export function credentialAnswer(action: CredentialAnswer['action'], username = '', password = ''): CredentialAnswer {
  return action === 'save' ? { action, username: username.trim(), password } : { action };
}

/** What the card asks for: a new sign-in, or a new password for a saved one. */
export const credentialTitle = (item: CredentialItem) =>
  item.credentialId
    ? t('Update the password for {site}', { site: item.site })
    : t('Sign in to {site}', { site: item.site });

/** The card's line under "Secure Store" and its button's words, by status. */
export function credentialCardText(item: CredentialItem): { line: string; button: string } {
  switch (item.status) {
    case 'saved':
      return { line: t('Login details saved'), button: t('Signed in') };
    case 'self':
      return { line: t("You're signing in yourself"), button: t('Signing in on the desktop') };
    case 'declined':
      return { line: t('Not saved'), button: t('Skipped') };
    case 'expired':
      return { line: t('Request ended'), button: t('Ended') };
    default:
      return { line: credentialTitle(item), button: t('Enter login details') };
  }
}
