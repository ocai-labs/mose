// The host's English the Ideas page shows, in the page's language: the catalogue of common uses (by id) and the
// host's notes and refusals. Read when shown, so the page's language applies; anything else shows as the host wrote it.
// The catalogue's English is apps/host/src/ideas/catalogue.ts (test/ideas.test.ts checks they agree).
import { t } from './i18n.ts';

export interface CatalogueText {
  title: string;
  what: string;
  prompt: string;
}

const CATALOGUE: Record<string, () => CatalogueText> = {
  'eff-interview-pack': () => ({
    title: t('Prepare for an interview'),
    what: t(
      'Share the company and role, and I will research public information and create a document with common questions, recent company news, and questions to ask.',
    ),
    prompt: t(
      'Help me prepare for an interview. First ask for the company, role, and interview date, then research public information and create a document.',
    ),
  }),
  'eff-deadlines': () => ({
    title: t('Track an important deadline'),
    what: t('I can check official dates for applications, renewals, or filings and remind you in advance.'),
    prompt: t(
      'Help me track a deadline. First ask what it is and which website to check, then verify the date and remind me in advance.',
    ),
  }),
  'eff-compare': () => ({
    title: t('Compare your options'),
    what: t(
      'I can research tools, services, or other options against your priorities and create a comparison document.',
    ),
    prompt: t(
      'Help me compare some options. First ask which options and criteria matter, then research them and create a comparison document.',
    ),
  }),
  'eff-read-file': () => ({
    title: t('Summarize a long document'),
    what: t('Upload a PDF or document and I will identify its main points, action items, and important terms.'),
    prompt: t(
      'I will upload a document. Please summarize its main points, action items, and anything I should watch for.',
    ),
  }),
  'eff-weekly-review': () => ({
    title: t('Review your week'),
    what: t('At a regular time each week, I can help you review your progress and decide what to prioritize next.'),
    prompt: t('Help me set up a weekly review. First ask when I would like to review, then create a scheduled task.'),
  }),
  'health-habit': () => ({
    title: t('Change a habit'),
    what: t('I can remind you before the times you find difficult and help you track your progress.'),
    prompt: t(
      'I want to change a habit. First ask what it is and when it usually happens, then help me set a goal and reminder.',
    ),
  }),
  'health-workout': () => ({
    title: t('Build a gradual workout plan'),
    what: t('I can create a plan around your time, equipment, and current fitness, and remind you on training days.'),
    prompt: t(
      'Help me create a workout plan. First ask how often I can train, what equipment I have, and my current fitness, then create a document and reminders.',
    ),
  }),
  'health-visit': () => ({
    title: t('Turn visit notes into action items'),
    what: t(
      'Upload your visit summary and I can organize follow-up dates, medication instructions, questions for your doctor, and reminders.',
    ),
    prompt: t(
      'I will upload a visit summary. Please organize follow-up dates, medication instructions, and questions for my doctor, then help me set reminders.',
    ),
  }),
  'health-meals': () => ({
    title: t('Plan meals for the week'),
    what: t('I can prepare a weekly menu and shopping list based on your preferences and goals.'),
    prompt: t(
      'Help me plan meals for a week. First ask about my preferences, dietary restrictions, and goals, then create a menu and shopping list.',
    ),
  }),
  'fin-quotes': () => ({
    title: t('Compare quotes'),
    what: t(
      'Upload quotes for a project, repair, or insurance and I can compare their details and research typical prices.',
    ),
    prompt: t(
      'I will upload some quotes. Please compare them, research typical prices, and explain which offers better value.',
    ),
  }),
  'fin-plans': () => ({
    title: t('Compare utility or phone plans'),
    what: t('Upload a bill and I can research plans in your area and estimate potential savings based on your usage.'),
    prompt: t('Help me find a cheaper electricity or phone plan. First ask where I live, then I will upload a bill.'),
  }),
  'fin-savings': () => ({
    title: t('Track a savings goal'),
    what: t('Set a target and deadline, and I can remind you to record your progress each month.'),
    prompt: t(
      'I want to set a savings goal. First ask about the target, deadline, and monthly savings, then create a goal and monthly reminder.',
    ),
  }),
  'fin-subscriptions': () => ({
    title: t('Organize your subscriptions'),
    what: t(
      'List your subscriptions and I can research prices and cancellation instructions, create a checklist, and remind you before renewals.',
    ),
    prompt: t(
      'Help me organize my subscriptions. First ask which subscriptions I have and their renewal dates, then research prices and cancellation instructions and set reminders.',
    ),
  }),
  'rel-dates': () => ({
    title: t('Remember important dates'),
    what: t('I can record birthdays and anniversaries, remind you in advance, and help find gift ideas.'),
    prompt: t(
      'Help me remember important dates. First ask who they are for, the dates, and how far in advance I should be reminded.',
    ),
  }),
  'rel-reconnect': () => ({
    title: t('Keep in touch'),
    what: t('Tell me who you would like to reconnect with and I can remind you to reach out and suggest how to start.'),
    prompt: t(
      'I want to reconnect with some people. First ask who they are and how often I want to reach out, then set reminders.',
    ),
  }),
  'rel-trivia': () => ({
    title: t('Host a family trivia night'),
    what: t('I can create trivia questions and rounds based on your family interests in a ready-to-use document.'),
    prompt: t(
      'Help me prepare a family trivia night. First ask how many people are playing and what they like, then create a document with questions.',
    ),
  }),
  'rel-pet': () => ({
    title: t('Keep track of pet care'),
    what: t('I can remind you about vaccinations, parasite prevention, and checkups, and research supply prices.'),
    prompt: t(
      'Help me keep track of pet care. First ask about my pet and the latest vaccination and parasite prevention dates, then set reminders.',
    ),
  }),
  'shop-big': () => ({
    title: t('Compare major purchases'),
    what: t('I can research cars, appliances, and other major purchases against your budget and needs.'),
    prompt: t(
      'I am planning a major purchase. First ask what I am buying, my budget, and priorities, then create a comparison document.',
    ),
  }),
  'shop-price-watch': () => ({
    title: t('Watch for a price drop'),
    what: t(
      'Share the item and target price, and I can check the website regularly and let you know when the price drops.',
    ),
    prompt: t(
      'Help me watch an item price. First ask about the item, the website, and my target price, then schedule a regular check.',
    ),
  }),
  'shop-best-version': () => ({
    title: t('Find the right model'),
    what: t('Share a picture or model number and I can compare versions and recommend one based on your needs.'),
    prompt: t(
      'Help me choose the right model. I will share a picture or model number; first ask how I will use it and my budget.',
    ),
  }),
};

/** A catalogue entry in the page's language; the host's text when the page does not know the entry. */
export const catalogueText = (id: string, host: CatalogueText): CatalogueText => CATALOGUE[id]?.() ?? host;

const HOST: Record<string, () => string> = {
  'The last batch of ideas failed.': () => t('The last batch of ideas failed.'),
  'No new ideas this time.': () => t('No new ideas this time.'),
  'Ideas are already being made; wait a moment.': () => t('Ideas are already being made; wait a moment.'),
  'Ideas are turned off.': () => t('Ideas are turned off.'),
  'No refreshes left today (3 a day).': () => t('No refreshes left today (3 a day).'),
  'Not enough to go on yet. Chat a little more and try again.': () =>
    t('Not enough to go on yet. Chat a little more and try again.'),
  'Could not make new ideas. Try again later.': () => t('Could not make new ideas. Try again later.'),
  'No new ideas this time. Try again later.': () => t('No new ideas this time. Try again later.'),
  'This idea is gone; the page shows the current ones.': () => t('This idea is gone; the page shows the current ones.'),
  'No such idea.': () => t('No such idea.'),
  'Ideas per batch is 1 to 8.': () => t('Ideas per batch is 1 to 8.'),
};

export const ideaHostText = (text: string): string => (Object.hasOwn(HOST, text) ? HOST[text]!() : text);
