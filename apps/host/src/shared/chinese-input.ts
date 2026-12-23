// Chinese the host has to read: PROACTIVE_PREFERENCES.md is the user's own file and may be written in Chinese (its
// section headings, times, weekdays and quiet days). Only reading lives here; nothing is written in Chinese.

/** Section headings of PROACTIVE_PREFERENCES.md written in Chinese. */
export const ZH_SECTIONS = {
  neverTell: /不要提|不想听|别提|不要告诉/u,
  tellMe: /想听|告诉我/u,
  when: /什么时候|时段|时间/u,
  how: /格式|怎么说|方式/u,
};
/** 9点 · 9点半 · 9点15分 · 9：30; the groups are hour, minute after a colon, and what follows 点. */
export const ZH_TIME = String.raw`(\d{1,2})(?:[:：](\d{2})|点(半|\d{1,2}分?)?)`;
export const ZH_RANGE_WORDS = '～|到|至';
export const zhMinutes = (after: string) => (after === '半' ? 30 : Number(after.replace('分', '')));
export const ZH_OFF = /免打扰|不打扰|勿扰|别打扰|不要打扰|不联系|休息/u;
export const ZH_TIME_HINT = /\d{1,2}[：点]/u;
const DAY: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
  七: 7,
  1: 1,
  2: 2,
  3: 3,
  4: 4,
  5: 5,
  6: 6,
  7: 7,
};
/** Chinese weekday words in a line (工作日 · 周末 · 每天 · 周一至周五 · 周一、三 · 星期六); returns the line without them. */
export function takeZhDays(
  line: string,
  add: (day: number) => void,
  span: (from: number, to: number) => number[],
): string {
  let text = line.replace(/星期|礼拜/gu, '周');
  const take = (pattern: RegExp, fn: (groups: string[]) => number[]) => {
    text = text.replace(pattern, (...match: string[]) => {
      for (const day of fn(match)) add(day);
      return ' ';
    });
  };
  take(/工作日/gu, () => [1, 2, 3, 4, 5]);
  take(/周末/gu, () => [6, 7]);
  take(/每天|每日|天天/gu, () => [1, 2, 3, 4, 5, 6, 7]);
  take(/周([一二三四五六日天七1-7])\s*(?:-|–|—|~|～|到|至)\s*周?([一二三四五六日天七1-7])/gu, m =>
    span(DAY[m[1]!]!, DAY[m[2]!]!),
  );
  take(/周([一二三四五六日天七1-7](?:\s*[、，,和及/]\s*周?[一二三四五六日天七1-7])*)/gu, m =>
    [...m[1]!.matchAll(/[一二三四五六日天七1-7]/gu)].map(d => DAY[d[0]]!),
  );
  return text;
}
