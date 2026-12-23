// topic_open and topic_send: the agent opens a topic, or continues one, only when the user tells it to in this turn.
// Both run the user-request check self_set uses (tools/user-request.ts) and are offered
// only in a turn the user started (userTurnsOnly), so a scheduled run or the morning review never gets them.
// - The turn they start in the topic is the user's: its message is the user's own message of this turn (shown there
//   as they wrote it, and what quotes in that turn are checked against), and the task rides on it as host context the
//   user does not see. The topic does not get the rest of this conversation's history.
// - topic_open opens the topic as the user's + does (chat.topics, its items and turn as for any topic), titled by the
//   agent, and puts a line with a link to it (topicHref, as the review links a topic) in this conversation.
// - topic_send refuses main, an unknown topic, and a topic whose turn runs, waits for a slot or waits for the user.
import { randomUUID } from 'node:crypto';
import { isMain, MAX_TITLE, type Topic, topicHref } from '@mose/protocol';
import { z } from 'zod';
import { type HostTool, ToolError, type TurnScope, textOutcome } from '../tools/host-tool.ts';
import { quotedMessage, userRequestRefusal } from '../tools/user-request.ts';
import type { Conversation } from './conversation.ts';
import type { Conversations } from './conversations.ts';
import { cleanTitle } from './topic-title.ts';

export interface TopicToolsDeps {
  /** Undefined until the host has made them. */
  conversations(): Pick<Conversations, 'get' | 'openTopic' | 'topics' | 'deleteTopic'> | undefined;
}

const USER_REQUEST =
  "The user's own words in this turn telling you to do it in a topic, quoted exactly from their message (checked by the host).";

/** How many topics a refusal for an unknown one lists. */
const LISTED_TOPICS = 20;

/** A topic's title as Markdown link text. */
const linkText = (title: string) => title.replace(/[[\]]/gu, '').trim() || 'topic';
export const topicLink = (id: string, title: string) => `[${linkText(title)}](${topicHref(id)})`;

export function topicTools(deps: TopicToolsDeps): HostTool[] {
  const open: HostTool<{ title: string; brief: string; userRequest: string }> = {
    name: 'topic_open',
    userTurnsOnly: true,
    description:
      "Only when the user tells you in their message to do something in a new topic (side chat) or session: opens one and starts the work there. brief is the task, written so it stands on its own: the topic sees it and the user's message, not the rest of this chat. The chat shows a link to the new topic under this step. Returns its id.",
    inputSchema: z.object({
      title: z.string().min(1).max(200).describe(`A few words naming the topic (at most ${MAX_TITLE} characters).`),
      brief: z.string().min(1).max(8000),
      userRequest: z.string().min(1).max(2000).describe(USER_REQUEST),
    }),
    execute: async ({ title: given, brief, userRequest }, { scope }) => {
      const words = asked('topic_open', scope, userRequest);
      const title = cleanTitle(given);
      if (!title) throw new ToolError('topic_open is refused: the title is empty. Nothing was changed.');
      const conversations = ready(deps);
      const from = where(conversations, scope.conversation);
      const topic = conversations.openTopic(title);
      try {
        await topic.send(words, {
          context: `You opened this topic from ${from} because the user asked you to (their words are above). Your task here: ${brief.trim()}`,
        });
      } catch (error) {
        await conversations.deleteTopic(topic.id).catch(() => {});
        throw new ToolError(`topic_open failed: ${(error as Error).message} Nothing was changed.`);
      }
      showLink(conversations.get(scope.conversation), scope, topicLink(topic.id, title));
      return textOutcome(
        true,
        JSON.stringify({
          opened: true,
          conversation: topic.id,
          title,
          next: 'The topic is working on it by itself and its result stays there. Do not do the task here as well: tell the user in one short sentence that it runs there. The chat already shows a link to it under this step: do not repeat the link.',
        }),
      );
    },
  };

  const send: HostTool<{ conversation: string; instruction: string; userRequest: string }> = {
    name: 'topic_send',
    userTurnsOnly: true,
    description:
      "Only when the user tells you in their message to continue something in an existing topic (side chat): starts a turn there with instruction, as if the user had sent it there. conversation: the topic's id (from a topic link or an earlier result) or its exact title. Refused for the main chat and for a topic that is busy.",
    inputSchema: z.object({
      conversation: z.string().min(1).max(200),
      instruction: z.string().min(1).max(8000),
      userRequest: z.string().min(1).max(2000).describe(USER_REQUEST),
    }),
    execute: async ({ conversation: named, instruction, userRequest }, { scope }) => {
      const words = asked('topic_send', scope, userRequest);
      const conversations = ready(deps);
      const target = topicNamed(conversations, named);
      if (target.conversation.busy || target.conversation.waiting)
        throw new ToolError(
          `topic_send is refused: "${target.title}" is busy with a turn (or waits for the user). Tell the user, or try again once it has finished. Nothing was sent.`,
        );
      const from = where(conversations, scope.conversation);
      try {
        await target.conversation.send(words, {
          context: `The user asked in ${from} (their words are above) to continue here: ${instruction.trim()}`,
        });
      } catch (error) {
        throw new ToolError(`topic_send failed: ${(error as Error).message} Nothing was sent.`);
      }
      return textOutcome(
        true,
        JSON.stringify({
          sent: true,
          conversation: target.conversation.id,
          title: target.title,
          link: topicLink(target.conversation.id, target.title),
          next: 'The topic is working on it by itself and its result stays there. Do not do the task here as well: tell the user in one short sentence that it runs there, linking the topic as given.',
        }),
      );
    },
  };
  return [open, send];
}

/** The user's message this turn that asked for it, once the host's rules let the call through; else a ToolError. */
function asked(tool: string, scope: TurnScope, userRequest: string): string {
  const refused = userRequestRefusal(scope, userRequest);
  if (refused) throw new ToolError(`${tool} is refused: ${refused}`);
  const words = quotedMessage(scope, userRequest);
  if (!words) throw new ToolError(`${tool} is refused: the user's message was not found. Nothing was changed.`);
  return words;
}

function ready(deps: TopicToolsDeps) {
  const conversations = deps.conversations();
  if (!conversations) throw new ToolError('Topics are not ready yet. Try again in a moment.');
  return conversations;
}

/** Where the user asked, as the topic's input names it. */
function where(conversations: Pick<Conversations, 'topics'>, id: string): string {
  if (isMain(id)) return 'the main chat';
  const title = conversations.topics().find(topic => topic.id === id)?.title;
  return title ? `the topic "${title}"` : 'another topic';
}

/** The topic a call names by id or exact title (one only); else a ToolError that lists the topics. */
function topicNamed(
  conversations: Pick<Conversations, 'get' | 'topics'>,
  named: string,
): { conversation: Conversation; title: string } {
  const name = named.trim();
  if (isMain(name) || /^main( chat)?$/iu.test(name))
    throw new ToolError(
      'topic_send is refused: that is the main chat, not a topic. Do the work here instead. Nothing was sent.',
    );
  const topics = conversations.topics();
  const byTitle = topics.filter(topic => topic.title.toLowerCase() === name.toLowerCase());
  const topic: Topic | undefined = topics.find(t => t.id === name) ?? (byTitle.length === 1 ? byTitle[0] : undefined);
  const conversation = topic && conversations.get(topic.id);
  if (!topic || !conversation) {
    const listed = topics.slice(0, LISTED_TOPICS).map(({ id, title }) => ({ id, title }));
    throw new ToolError(
      `topic_send is refused: there is no topic ${byTitle.length > 1 ? 'with only that title' : 'with that id or title'}. Nothing was sent. The topics, newest first: ${JSON.stringify(listed)}`,
    );
  }
  return { conversation, title: topic.title };
}

/** The line in the asking conversation that links the new topic: an agent message, as the review's pointer is. */
function showLink(conversation: Conversation | undefined, scope: TurnScope, text: string) {
  conversation?.post(
    { id: randomUUID(), kind: 'agent', text, done: true, at: new Date().toISOString(), turnId: scope.turnId },
    scope.turnId,
  );
}
