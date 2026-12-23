// A standing rule or preference ("from now on always…", 以后都…) is not an open item: it belongs in USER.md, a
// domain profile or AGENTS.md, never in NOW.md. Checkpoints use this to keep such notes out of NOW, and nightly
// consolidation to refuse NOW rows that read as one. Text with an absolute date is a dated event, never a rule.
// The user may write in Chinese, so the wording is matched in both languages.

const EN_STANDING_RULE = /\b(?:always|never|from now on|every time|whenever)\b/iu;
const ZH_STANDING_RULE = /以后|今后|往后|从现在起|此后|每次|每当|总是|一律|始终|永远/u;
const EN_DATE = /\d{4}[-./]\d{1,2}/u;
const ZH_DATE = /\d{4}年\d{1,2}|\d{1,2}月\d{1,2}[日号]/u;

export function isStandingRule(text: string): boolean {
  return (EN_STANDING_RULE.test(text) || ZH_STANDING_RULE.test(text)) && !EN_DATE.test(text) && !ZH_DATE.test(text);
}
