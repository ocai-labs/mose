// An Activity entry's detail (the task dialog): its steps told as timeline lines, and how it ended. The detail comes
// from the host when the dialog asks (ActivityDetail, activity.get), its steps in the chat's own shape, so the chat's
// step wording serves here too. A turn the host wrote a note for is told by the note's lines (ActivityDetail.lines);
// the note's title and summary already come as the entry's own.
import type { ActivityDetail, ActivityEntry, ActivityStep } from '@mose/protocol';
import { groupStatus, hostOf, type StepItem, type StepStatus, stepStatus, stepTitle } from './stream.ts';

/** One line of an entry's timeline: one or more steps told in a sentence. */
export interface TaskLine {
  id: string;
  steps: StepItem[];
  text: string;
  status: StepStatus;
}

/** An entry's step as the chat's step item. */
export const stepItem = (step: ActivityStep): StepItem => ({ ...step, kind: 'tool' });

/** Looking around a page: folded into the line before it on the same site. */
const looking: ReadonlySet<string> = new Set([
  'browser_snapshot',
  'browser_screenshot',
  'browser_read_page',
  'browser_tab_list',
  'browser_wait',
  'browser_scroll',
]);

/** The site a step worked on, as a host name. */
export function stepPlace(item: StepItem): string | undefined {
  const url = item.presentation?.url;
  return url ? hostOf(url) || undefined : undefined;
}

/** A line still running is running; a note's line goes by its ok, any other by its steps. */
function lineStatus(line: TaskLine, note: number | undefined): StepStatus {
  if (line.steps.some(step => stepStatus(step) === 'running')) return 'running';
  return note === undefined ? groupStatus(line.steps) : line.status;
}

type Line = TaskLine & { note?: number; place?: string | undefined };

/** Each step id a note's line names, with that line's index. */
function notedSteps(lines: ActivityDetail['lines']): Map<string, number> {
  const noted = new Map<string, number>();
  lines?.forEach((line, index) => {
    for (const id of line.ids) noted.set(id, index);
  });
  return noted;
}

/** A step a note's line names joins that line, or starts it where it is the first. */
function addNoted(lines: Line[], step: StepItem, index: number, note: { text: string; ok: boolean }) {
  const line = lines.find(item => item.note === index);
  if (line) line.steps.push(step);
  else lines.push({ id: step.id, steps: [step], text: note.text, status: note.ok ? 'ok' : 'failed', note: index });
}

/** A step no note names: looking around the page the line before (with no note) was on joins that line; any other
 * starts a line of its own, its plain label with the site. */
function addPlain(lines: Line[], step: StepItem) {
  const place = stepPlace(step);
  const last = lines.at(-1);
  if (last && last.note === undefined && looking.has(step.tool.replaceAll('.', '_')) && last.place === place)
    last.steps.push(step);
  else {
    const title = stepTitle(step);
    lines.push({ id: step.id, steps: [step], text: place ? `${title} · ${place}` : title, status: 'ok', place });
  }
}

/** An entry's steps as timeline lines: the host's note where it covers them (each of its lines gathers the steps it
 * names, where its first one was); otherwise a plain label with the site, looking around a page (elements,
 * screenshot, tabs) folded into the line before it on the same site. */
export function taskLines(detail: Pick<ActivityDetail, 'steps' | 'lines'>): TaskLine[] {
  const noted = notedSteps(detail.lines);
  const lines: Line[] = [];
  for (const step of (detail.steps ?? []).map(stepItem)) {
    const index = noted.get(step.id);
    const note = index === undefined ? undefined : detail.lines?.[index];
    if (index !== undefined && note) addNoted(lines, step, index, note);
    else addPlain(lines, step);
  }
  return lines.map(({ note, place: _place, ...line }) => ({ ...line, status: lineStatus(line, note) }));
}

/** How the entry ended, for the dialog's badge and its last node: still going (by its detail's steps, once it has
 * come), not completed, or done. */
export function entryStatus(
  entry: Pick<ActivityEntry, 'status'>,
  detail: Pick<ActivityDetail, 'steps'> | undefined,
): StepStatus {
  if (detail?.steps?.some(step => stepStatus(stepItem(step)) === 'running')) return 'running';
  if (entry.status === 'failed' || entry.status === 'interrupted' || entry.status === 'blocked') return 'failed';
  return 'ok';
}
