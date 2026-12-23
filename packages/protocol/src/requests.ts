// Request cards: a chat item that needs the user's own hand (pick an option, give a site's sign-in), from the agent's
// ui_request or the host itself. `type` is open-ended: a page shows `text`, the host's line for it, for a type it does
// not know, so a newer host never breaks an older page. Each known type has its schemas in REQUEST_TYPES.
import { z } from 'zod';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

/** One question of a choice card; multiple: several options may be picked; allowOther: a free answer too. */
export const InputQuestionSchema = z.object({
  id: str,
  question: str,
  header: opt(str),
  multiple: z.boolean(),
  allowOther: z.boolean(),
  options: z.array(z.object({ id: str, label: str, description: opt(str), image: opt(str) })),
});
export type InputQuestion = z.infer<typeof InputQuestionSchema>;

/** The options picked (their ids) and the free answer. */
export const QuestionAnswerSchema = z.object({ selected: z.array(str), other: opt(str) });
export type QuestionAnswer = z.infer<typeof QuestionAnswerSchema>;

/**
 * The card as a chat item. params and result are the type's display fields (never a secret). where: which clients
 * can act on it; the others show it read-only. status: declined is the user's no. at, answeredAt: ISO.
 */
export const RequestItemSchema = z.object({
  id: str,
  kind: z.literal('request'),
  type: str,
  at: str,
  where: z.enum(['any', 'computer', 'phone']),
  status: z.enum(['pending', 'answered', 'declined', 'expired']),
  text: str,
  params: z.record(str, z.unknown()),
  result: opt(z.record(str, z.unknown())),
  answeredAt: opt(str),
});
export type RequestItem = z.infer<typeof RequestItemSchema>;

/** type choice: options to pick from; the result and the answer are the answers by question id. */
export const ChoiceParamsSchema = z.object({ questions: z.array(InputQuestionSchema) });
export const ChoiceResultSchema = z.object({ answers: z.record(str, QuestionAnswerSchema) });
export const ChoiceAnswerSchema = ChoiceResultSchema;
export type ChoiceParams = z.infer<typeof ChoiceParamsSchema>;
export type ChoiceResult = z.infer<typeof ChoiceResultSchema>;

/**
 * type credential: a site's sign-in for the password vault. site is the registrable domain the host derived from the
 * tab; username prefills it (an update of credentialId). The result says what the user did: saved it (the agent signs
 * in with it) or signs in themselves. Neither holds a password: the page sends that once, in request.answer, and it
 * goes to the vault and nowhere else.
 */
export const CredentialParamsSchema = z.object({ site: str, username: opt(str), credentialId: opt(str) });
export const CredentialResultSchema = z.object({
  action: z.enum(['save', 'self']),
  username: opt(str),
  credentialId: opt(str),
});
export const CredentialAnswerSchema = z.object({
  action: z.enum(['save', 'self', 'decline']),
  username: opt(str.max(512)),
  password: opt(str.max(1024)),
});
export type CredentialParams = z.infer<typeof CredentialParamsSchema>;
export type CredentialResult = z.infer<typeof CredentialResultSchema>;
export type CredentialAnswer = z.infer<typeof CredentialAnswerSchema>;

/** The types this version knows: how to read a card's params and result, and what its answer must be. */
export const REQUEST_TYPES = {
  choice: { params: ChoiceParamsSchema, result: ChoiceResultSchema, answer: ChoiceAnswerSchema },
  credential: { params: CredentialParamsSchema, result: CredentialResultSchema, answer: CredentialAnswerSchema },
} as const;
export type KnownRequestType = keyof typeof REQUEST_TYPES;

export const requestsClientMessages = [
  /** The answer to a card, checked by the host against its type's answer schema. conversation: absent for main. */
  tagged('request.answer', {
    requestId,
    conversation: opt(str),
    itemId: str,
    answer: z.record(str, z.unknown()),
  }),
] as const;

export const requestsServerMessages = [
  /** The card took the answer; its chat.item with the new status follows. */
  tagged('request.answered', { requestId, itemId: str }),
] as const;

export const REQUESTS_KINDS = kindsOf(requestsClientMessages);
