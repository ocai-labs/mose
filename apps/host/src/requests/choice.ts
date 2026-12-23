// type choice: questions with options on a request card, answered by question id. The model's questions are checked
// here (its errors are the model's); the page's answer is checked against the questions (its errors are the page's).
import type { InputQuestion, QuestionAnswer } from '@mose/protocol';
import { ToolError } from '../tools/host-tool.ts';
import { workPath } from '../work/paths.ts';
import { type AnswerCheck, RequestRefusal } from './cards.ts';

export const MAX_QUESTIONS = 6;
export const MAX_OPTIONS = 16;

/** A picture the page can show: a public https one, or one in the workspace (the host serves it as an image). */
const PICTURE = /^https:\/\/\S+$/i;
const picture = (image: string) => {
  if (PICTURE.test(image)) return true;
  try {
    return workPath(image) === image;
  } catch {
    return false;
  }
};

export const ASKS_FOR_SECRET =
  'A choice card cannot ask for a password, PIN or one-time code: you would read what the user types. For a sign-in use ui_request type credential (with the browser tools) or browser_login; for a code, let the user type it in the browser themselves (browser_login with handoff).';

/**
 * Asking the user to type a secret: an asking word ("enter", "what is", 输入, …) followed within a few words by a
 * password, passcode, PIN or a one-time or verification code, or 密码是什么. "Should I reset your password?" asks for
 * nothing. PIN counts only in capitals ("pin" is also a map pin), "pin code" in any case.
 */
const ASKS_EN =
  /\b(?:enter|type(?! of)|provide|give|share|send|tell|paste|input|fill in|reply with|what(?:'s| is| are))(?:\s+[\w'-]+){0,3}?\s+(?:pass(?:word|code|phrase)|one[- ]time (?:code|password)|otp|(?:verification|security|2fa|mfa|sms|login|sign[- ]in|authentication|authenticator) code|pin (?:code|number))s?\b/i;
const ASKS_ZH =
  /(?:输入|提供|告诉|填写|发送|发给|给我|回复)[^，。？！,.?!\n]{0,12}(?:密码|口令|验证码|动态码|校验码|PIN)|(?:密码|口令|验证码|动态码|校验码)(?:是什么|是多少)/i;

/**
 * A question that asks the user to type a secret into its free answer, which the model reads. A question without a
 * free answer cannot carry what the user types, so only one that takes one is looked at: its title, header and
 * option labels.
 */
export function asksForSecret(question: Pick<InputQuestion, 'question' | 'header' | 'allowOther' | 'options'>) {
  if (!question.allowOther) return false;
  return [question.question, question.header ?? '', ...question.options.map(option => option.label)].some(text => {
    const words = text.replace(/\bPIN(s?)\b/g, 'pin code$1');
    return ASKS_EN.test(words) || ASKS_ZH.test(words);
  });
}

/** The model's questions as the card shows them; throws ToolError for the model. */
export function parseQuestions(value: unknown): InputQuestion[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_QUESTIONS)
    throw new ToolError(`type choice needs questions: 1 to ${MAX_QUESTIONS}.`);
  const ids = new Set<string>();
  const questions = value.map((raw, index) => parseQuestion(raw, index, ids));
  if (questions.some(asksForSecret)) throw new ToolError(ASKS_FOR_SECRET);
  return questions;
}

function parseQuestion(raw: unknown, index: number, ids: Set<string>): InputQuestion {
  if (!raw || typeof raw !== 'object') throw new ToolError('Invalid question format.');
  const item = raw as Record<string, unknown>;
  const id = text(item.id, 120) || `question-${index + 1}`;
  const question = text(item.question, 2000);
  if (!question || ids.has(id) || ['__proto__', 'prototype', 'constructor'].includes(id))
    throw new ToolError('Each question needs its text and a unique id.');
  ids.add(id);
  const options = Array.isArray(item.options) ? item.options : [];
  if (options.length > MAX_OPTIONS) throw new ToolError(`At most ${MAX_OPTIONS} options per question.`);
  const allowOther = item.allowOther !== false;
  if (!options.length && !allowOther)
    throw new ToolError('A question needs at least one option or must allow another answer.');
  const optionIds = new Set<string>();
  const header = text(item.header, 100);
  return {
    id,
    question,
    ...(header ? { header } : {}),
    multiple: item.multiple === true,
    allowOther,
    options: options.map((option, optionIndex) => parseOption(option, optionIndex, optionIds)),
  };
}

function parseOption(raw: unknown, index: number, ids: Set<string>): InputQuestion['options'][number] {
  if (!raw || typeof raw !== 'object') throw new ToolError('Invalid option format.');
  const option = raw as Record<string, unknown>;
  const id = text(option.id, 120) || `option-${index + 1}`;
  const label = text(option.label, 300);
  if (!label || ids.has(id)) throw new ToolError('Each option needs a label and a unique id.');
  ids.add(id);
  const description = text(option.description, 1000);
  const image = text(option.image, 2048);
  if (image && !picture(image))
    throw new ToolError('Option images must be public https image URLs or workspace images (/work/…).');
  return { id, label, ...(description ? { description } : {}), ...(image ? { image } : {}) };
}

/** The page's answers checked against the questions; throws RequestRefusal for the page. */
export function validateAnswers(questions: InputQuestion[], value: unknown): Record<string, QuestionAnswer> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new RequestRefusal('Choose or type an answer.');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(id => !questions.some(question => question.id === id)))
    throw new RequestRefusal('The answer contains an unknown question.');
  return Object.fromEntries(questions.map(question => [question.id, checkAnswer(question, input[question.id])]));
}

function checkAnswer(question: InputQuestion, raw: unknown): QuestionAnswer {
  if (!raw || typeof raw !== 'object') throw new RequestRefusal('Answer every question.');
  const answer = raw as { selected?: unknown; other?: unknown };
  const selected = picks(question, answer.selected);
  if (answer.other !== undefined && (typeof answer.other !== 'string' || answer.other.length > 4000))
    throw new RequestRefusal('Other answers can be at most 4000 characters.');
  const other = text(answer.other, 4000);
  if (other && !question.allowOther) throw new RequestRefusal('This question does not take other answers.');
  if (!selected.length && !other) throw new RequestRefusal('Answer every question.');
  if (!question.multiple && selected.length + (other ? 1 : 0) > 1)
    throw new RequestRefusal('Choose only one answer for this question.');
  return { selected, ...(other ? { other } : {}) };
}

/** The picked option ids, each once; a refusal for one the question does not have. */
function picks(question: InputQuestion, selected: unknown): string[] {
  const known = (id: unknown) => typeof id === 'string' && question.options.some(option => option.id === id);
  if (!Array.isArray(selected) || !selected.every(known))
    throw new RequestRefusal('That option is no longer available. Choose again.');
  return [...new Set(selected as string[])];
}

/** The choice card's own check: the answers fit its questions. */
export const answerChoice: AnswerCheck = (params, answer) => ({
  status: 'answered',
  result: { answers: validateAnswers((params.questions ?? []) as InputQuestion[], answer.answers) },
});

/** The host's line for a choice card, which a page shows when it cannot show the card itself. */
export const choiceText = (questions: readonly InputQuestion[]) =>
  questions[0]?.question.slice(0, 300) || 'A choice is waiting for you';

/** What the model reads: each question's picks by their labels, then the free answer. */
export function choiceForModel(questions: readonly InputQuestion[], answers: Record<string, QuestionAnswer>) {
  return {
    answers: Object.fromEntries(
      questions.map(question => {
        const answer = answers[question.id];
        const picked = (answer?.selected ?? []).map(id => question.options.find(option => option.id === id)?.label);
        return [question.id, [...picked.filter(Boolean), ...(answer?.other ? [answer.other] : [])]];
      }),
    ),
  };
}

function text(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}
