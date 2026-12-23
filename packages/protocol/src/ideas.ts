// Ideas (apps/host/src/ideas): a few suggestions of what else the agent can do for the user, drawn from
// their recent chats, memory, goals and the latest dream, plus a fixed catalogue of common uses. Each one can be
// started (it goes to the main chat), liked (more like this) or dismissed (never suggested again). The state is pushed
// (agent.ideas); actions are requests by id, so the host owns every prompt and limit. The message names are the old
// project's, so its iOS app can move over with little change.
import { z } from 'zod';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

export const IDEA_CATEGORIES = [
  'productivity',
  'health',
  'finance',
  'relationships',
  'shopping',
  'interests',
  'other',
] as const;
export const IdeaCategorySchema = z.enum(IDEA_CATEGORIES);
export type IdeaCategory = z.infer<typeof IdeaCategorySchema>;

export const CATALOGUE_CATEGORIES = ['productivity', 'health', 'finance', 'relationships', 'shopping'] as const;
export type CatalogueCategory = (typeof CATALOGUE_CATEGORIES)[number];

/** new: just shown; liked: more like this (kept through the next batch); accepted: started. */
export const IdeaStateSchema = z.enum(['new', 'liked', 'accepted']);
export type IdeaState = z.infer<typeof IdeaStateSchema>;

/** Where an idea came from: what it was drawn from, and the host's wording of it for the page. */
export const IdeaSourceSchema = z.object({
  kind: z.enum(['journal', 'goal', 'now', 'dream', 'user']),
  ref: str,
  label: str,
});

export const IdeaCardSchema = z.object({
  id: str,
  title: str,
  /** What the agent can do. */
  what: str,
  /** Why now, one line. */
  why: str,
  source: IdeaSourceSchema,
  category: IdeaCategorySchema,
  /** What Start puts in the main chat. */
  prompt: str,
  createdAt: str,
  state: IdeaStateSchema,
});
export type IdeaCard = z.infer<typeof IdeaCardSchema>;

/** A catalogue entry: English text the page words in the user's language. */
export const CatalogueIdeaSchema = z.object({
  id: str,
  category: z.enum(CATALOGUE_CATEGORIES),
  title: str,
  what: str,
  prompt: str,
  liked: z.boolean(),
  started: z.boolean(),
});
export type CatalogueIdea = z.infer<typeof CatalogueIdeaSchema>;

/** enabled: off stops every batch; auto 'daily': a batch after each nightly dream; count: ideas per batch. */
export const IdeaSettingsSchema = z.object({
  enabled: z.boolean(),
  auto: z.enum(['daily', 'off']),
  count: z.number().int().min(1).max(8),
});
export type IdeaSettings = z.infer<typeof IdeaSettingsSchema>;

export const IdeasStateSchema = IdeaSettingsSchema.extend({
  ideas: z.array(IdeaCardSchema),
  catalogue: z.array(CatalogueIdeaSchema),
  /** Ideas made since the page last showed them. */
  newCount: z.number(),
  /** Refreshes left today (maintenance day), of manualPerDay. */
  manualLeft: z.number(),
  manualPerDay: z.number(),
  generating: z.boolean(),
  lastGeneratedAt: opt(str),
  /** Why the last batch made nothing (it failed, nothing was new). */
  note: opt(str),
});
export type IdeasState = z.infer<typeof IdeasStateSchema>;

const target = { ideaId: opt(str), catalogId: opt(str) };

export const ideasClientMessages = [
  /** Answers ideas.state. */
  tagged('ideas.get', { requestId }),
  /** A new batch now (at most manualPerDay a day); answers ideas.state once it is made, or an `input` error. */
  tagged('ideas.regenerate', { requestId }),
  /** The page showed the ideas: they stop counting as new. Answers ideas.state. */
  tagged('ideas.seen', { requestId }),
  /** more_like_this keeps the idea and leans the next batch towards it; not_interested hides it for good. */
  tagged('ideas.feedback', { requestId, ...target, kind: z.enum(['more_like_this', 'not_interested']) }),
  /** Start: the host records it and answers ideas.started with the text for the main chat's composer. */
  tagged('ideas.start', { requestId, ...target }),
  /** The settings on the Ideas page. Answers ideas.state. */
  tagged('ideas.configure', { requestId, settings: IdeaSettingsSchema.partial() }),
] as const;

export const ideasServerMessages = [
  tagged('ideas.state', { requestId, ideas: IdeasStateSchema }),
  tagged('ideas.started', { requestId, prompt: str, title: str }),
  /** Sent after welcome and whenever the ideas change. */
  tagged('agent.ideas', IdeasStateSchema.shape),
] as const;

export const IDEAS_KINDS = kindsOf(ideasClientMessages);
