// The Ideas page's catalogue of common uses (five groups, about twenty entries): generic, no personal data.
// Limited to what mose can do today. Uses that need a connection it does not have (mail, calendar or contacts, bank
// feeds, health devices, sending messages for the user, paying or ordering) are left out rather than shown disabled,
// and the ones kept stop short of those steps (a reminder instead of a calendar entry, a checklist instead of
// cancelling a subscription). The text is English; the page shows it in the user's language.
import type { CatalogueCategory } from '@mose/protocol';

/** What mose can do today; every entry may use only these. */
export type Capability = 'research' | 'browser' | 'files' | 'schedule' | 'monitor' | 'docs' | 'goals' | 'memory';

export interface CatalogueEntry {
  /** Stable id; feedback is stored by it. */
  id: string;
  category: CatalogueCategory;
  title: string;
  /** What I can do for you, one or two sentences. */
  what: string;
  /** What Start puts in the main chat, in the user's voice; it asks for the specifics first. */
  prompt: string;
  needs: Capability[];
}

export const CATALOGUE: readonly CatalogueEntry[] = [
  // Productivity
  {
    id: 'eff-interview-pack',
    category: 'productivity',
    title: 'Prepare for an interview',
    needs: ['research', 'docs'],
    what: 'Share the company and role, and I will research public information and create a document with common questions, recent company news, and questions to ask.',
    prompt:
      'Help me prepare for an interview. First ask for the company, role, and interview date, then research public information and create a document.',
  },
  {
    id: 'eff-deadlines',
    category: 'productivity',
    title: 'Track an important deadline',
    needs: ['research', 'schedule'],
    what: 'I can check official dates for applications, renewals, or filings and remind you in advance.',
    prompt:
      'Help me track a deadline. First ask what it is and which website to check, then verify the date and remind me in advance.',
  },
  {
    id: 'eff-compare',
    category: 'productivity',
    title: 'Compare your options',
    needs: ['research', 'docs'],
    what: 'I can research tools, services, or other options against your priorities and create a comparison document.',
    prompt:
      'Help me compare some options. First ask which options and criteria matter, then research them and create a comparison document.',
  },
  {
    id: 'eff-read-file',
    category: 'productivity',
    title: 'Summarize a long document',
    needs: ['files', 'docs'],
    what: 'Upload a PDF or document and I will identify its main points, action items, and important terms.',
    prompt:
      'I will upload a document. Please summarize its main points, action items, and anything I should watch for.',
  },
  {
    id: 'eff-weekly-review',
    category: 'productivity',
    title: 'Review your week',
    needs: ['schedule', 'memory'],
    what: 'At a regular time each week, I can help you review your progress and decide what to prioritize next.',
    prompt: 'Help me set up a weekly review. First ask when I would like to review, then create a scheduled task.',
  },
  // Health
  {
    id: 'health-habit',
    category: 'health',
    title: 'Change a habit',
    needs: ['schedule', 'goals', 'memory'],
    what: 'I can remind you before the times you find difficult and help you track your progress.',
    prompt:
      'I want to change a habit. First ask what it is and when it usually happens, then help me set a goal and reminder.',
  },
  {
    id: 'health-workout',
    category: 'health',
    title: 'Build a gradual workout plan',
    needs: ['docs', 'schedule', 'goals'],
    what: 'I can create a plan around your time, equipment, and current fitness, and remind you on training days.',
    prompt:
      'Help me create a workout plan. First ask how often I can train, what equipment I have, and my current fitness, then create a document and reminders.',
  },
  {
    id: 'health-visit',
    category: 'health',
    title: 'Turn visit notes into action items',
    needs: ['files', 'docs', 'schedule'],
    what: 'Upload your visit summary and I can organize follow-up dates, medication instructions, questions for your doctor, and reminders.',
    prompt:
      'I will upload a visit summary. Please organize follow-up dates, medication instructions, and questions for my doctor, then help me set reminders.',
  },
  {
    id: 'health-meals',
    category: 'health',
    title: 'Plan meals for the week',
    needs: ['docs', 'memory'],
    what: 'I can prepare a weekly menu and shopping list based on your preferences and goals.',
    prompt:
      'Help me plan meals for a week. First ask about my preferences, dietary restrictions, and goals, then create a menu and shopping list.',
  },
  // Finance
  {
    id: 'fin-quotes',
    category: 'finance',
    title: 'Compare quotes',
    needs: ['files', 'research', 'docs'],
    what: 'Upload quotes for a project, repair, or insurance and I can compare their details and research typical prices.',
    prompt:
      'I will upload some quotes. Please compare them, research typical prices, and explain which offers better value.',
  },
  {
    id: 'fin-plans',
    category: 'finance',
    title: 'Compare utility or phone plans',
    needs: ['files', 'research', 'docs'],
    what: 'Upload a bill and I can research plans in your area and estimate potential savings based on your usage.',
    prompt: 'Help me find a cheaper electricity or phone plan. First ask where I live, then I will upload a bill.',
  },
  {
    id: 'fin-savings',
    category: 'finance',
    title: 'Track a savings goal',
    needs: ['goals', 'schedule'],
    what: 'Set a target and deadline, and I can remind you to record your progress each month.',
    prompt:
      'I want to set a savings goal. First ask about the target, deadline, and monthly savings, then create a goal and monthly reminder.',
  },
  {
    id: 'fin-subscriptions',
    category: 'finance',
    title: 'Organize your subscriptions',
    needs: ['research', 'docs', 'schedule'],
    what: 'List your subscriptions and I can research prices and cancellation instructions, create a checklist, and remind you before renewals.',
    prompt:
      'Help me organize my subscriptions. First ask which subscriptions I have and their renewal dates, then research prices and cancellation instructions and set reminders.',
  },
  // Relationships
  {
    id: 'rel-dates',
    category: 'relationships',
    title: 'Remember important dates',
    needs: ['schedule', 'memory', 'research'],
    what: 'I can record birthdays and anniversaries, remind you in advance, and help find gift ideas.',
    prompt:
      'Help me remember important dates. First ask who they are for, the dates, and how far in advance I should be reminded.',
  },
  {
    id: 'rel-reconnect',
    category: 'relationships',
    title: 'Keep in touch',
    needs: ['schedule', 'memory'],
    what: 'Tell me who you would like to reconnect with and I can remind you to reach out and suggest how to start.',
    prompt:
      'I want to reconnect with some people. First ask who they are and how often I want to reach out, then set reminders.',
  },
  {
    id: 'rel-trivia',
    category: 'relationships',
    title: 'Host a family trivia night',
    needs: ['docs', 'memory'],
    what: 'I can create trivia questions and rounds based on your family interests in a ready-to-use document.',
    prompt:
      'Help me prepare a family trivia night. First ask how many people are playing and what they like, then create a document with questions.',
  },
  {
    id: 'rel-pet',
    category: 'relationships',
    title: 'Keep track of pet care',
    needs: ['schedule', 'research'],
    what: 'I can remind you about vaccinations, parasite prevention, and checkups, and research supply prices.',
    prompt:
      'Help me keep track of pet care. First ask about my pet and the latest vaccination and parasite prevention dates, then set reminders.',
  },
  // Shopping
  {
    id: 'shop-big',
    category: 'shopping',
    title: 'Compare major purchases',
    needs: ['research', 'docs'],
    what: 'I can research cars, appliances, and other major purchases against your budget and needs.',
    prompt:
      'I am planning a major purchase. First ask what I am buying, my budget, and priorities, then create a comparison document.',
  },
  {
    id: 'shop-price-watch',
    category: 'shopping',
    title: 'Watch for a price drop',
    needs: ['research', 'browser', 'monitor', 'schedule'],
    what: 'Share the item and target price, and I can check the website regularly and let you know when the price drops.',
    prompt:
      'Help me watch an item price. First ask about the item, the website, and my target price, then schedule a regular check.',
  },
  {
    id: 'shop-best-version',
    category: 'shopping',
    title: 'Find the right model',
    needs: ['files', 'research', 'docs'],
    what: 'Share a picture or model number and I can compare versions and recommend one based on your needs.',
    prompt:
      'Help me choose the right model. I will share a picture or model number; first ask how I will use it and my budget.',
  },
];

export const catalogueEntry = (id: string) => CATALOGUE.find(entry => entry.id === id);
