/** Whose message a Reply quotes: the agent's ("Replying to Mose") or the user's own ("Replying to yourself"). */
export type ReplyFrom = 'agent' | 'user';
/** A Reply picked on a message, on its way to the composer; id tells two picks of the same text apart. */
export type ReplyDraft = { text: string; from: ReplyFrom; id: number };
