// ui_request: one tool for every card that needs the user's own hand, its types from a registry (REQUESTS), and its
// description built from their purposes. A new card is an entry here (and its type in packages/protocol requests.ts),
// never a new tool. credential is offered only with the browser tools, like the rest of signing in (browser/sign-in.ts).
import type { KnownRequestType } from '@mose/protocol';
import { z } from 'zod';
import type { SignIn } from '../browser/sign-in.ts';
import { type HostTool, ToolError, textOutcome } from '../tools/host-tool.ts';
import { expiredText, type RequestCards } from './cards.ts';
import { choiceForModel, choiceText, MAX_OPTIONS, MAX_QUESTIONS, parseQuestions } from './choice.ts';

/** What each type asks of the user, for the tool's description. browser: only where there are browser tools. */
export const REQUESTS: Record<KnownRequestType, { browser: boolean; purpose: string }> = {
  choice: {
    browser: false,
    purpose:
      'choice: show text or picture options and wait for the pick (single, multiple, or "Other"), in questions. Only when the user must make a clear choice; never turn an ordinary list into questions. You read the "Other" text, so never ask there for a password, PIN or code.',
  },
  credential: {
    browser: true,
    purpose:
      "credential: a card asking for this site's username and password, in url (the current page URL) and optional credentialId (the saved sign-in whose password to replace after a failed sign-in). The user saves it (you get its credentialId), signs in in the browser themselves, or declines. Never ask for a password in chat.",
  },
};

const option = z.object({
  id: z.string().max(120),
  label: z.string().max(300),
  description: z.string().max(1000).optional(),
  image: z.string().max(2048).optional().describe('A public https image URL, or a /work/… image.'),
});
const question = z.object({
  id: z.string().max(120),
  question: z.string().max(2000),
  header: z.string().max(100).optional(),
  multiple: z.boolean().optional(),
  allowOther: z.boolean().optional().describe('A free answer too (default true).'),
  options: z.array(option).max(MAX_OPTIONS),
});

interface RequestInput {
  type: KnownRequestType;
  questions?: z.infer<typeof question>[] | undefined;
  url?: string | undefined;
  credentialId?: string | undefined;
}

export function requestTools({ cards, signIn }: { cards: RequestCards; signIn?: SignIn | undefined }): HostTool[] {
  const types = (Object.keys(REQUESTS) as KnownRequestType[]).filter(type => signIn || !REQUESTS[type].browser);
  const request: HostTool<RequestInput> = {
    name: 'ui_request',
    description: `Show the user a card that needs their own hand, and wait for the answer. Types:\n${types
      .map(type => `- ${REQUESTS[type].purpose}`)
      .join('\n')}`,
    inputSchema: z.object({
      type: z.enum(types as [KnownRequestType, ...KnownRequestType[]]),
      questions: z.array(question).min(1).max(MAX_QUESTIONS).optional().describe('type choice: the questions to show.'),
      ...(signIn
        ? {
            url: z
              .string()
              .max(2048)
              .optional()
              .describe('type credential: the current page URL (the url of your last browser result).'),
            credentialId: z
              .string()
              .max(64)
              .optional()
              .describe('type credential: optional, the saved sign-in whose password to replace.'),
          }
        : {}),
    }) as unknown as z.ZodType<RequestInput>,
    execute: async (input, { callId, scope }) => {
      if (input.type === 'credential') {
        if (!signIn) throw new ToolError('type credential needs the browser, which is not available now.');
        if (!input.url) throw new ToolError('type credential needs url: the current page URL.');
        return signIn.card(scope, callId, { url: input.url, credentialId: input.credentialId });
      }
      const questions = parseQuestions(input.questions);
      const outcome = await cards.open(scope, callId, {
        type: 'choice',
        params: { questions },
        text: choiceText(questions),
      });
      if (outcome.status === 'answered')
        return textOutcome(
          true,
          JSON.stringify(choiceForModel(questions, outcome.result.answers as Parameters<typeof choiceForModel>[1])),
        );
      if (outcome.status === 'expired')
        return textOutcome(false, expiredText(outcome.why), outcome.why === 'stopped' ? 'cancelled' : undefined);
      return textOutcome(true, 'The user declined to answer.');
    },
  };
  return [request];
}
