// One row per tool: the step title a card shows and the activity line while it runs, both worded by the host.
// Browser tools come from the runner's descriptors (browser/tool-schemas.ts); their rows are here so every tool's
// wording lives in one table.

export interface ToolRow {
  /** Step title, e.g. "Open page". */
  title: string;
  /** Activity line while it runs, e.g. "Opening page…". */
  activity: string;
  /** Uses the browser: a turn that runs it taints its memory notes (memory/tools.ts). */
  browser?: true;
  /** No step card: the reply shows what it made (the picture, the pages it cites). Its activity
   * line still shows while it runs. */
  quiet?: true;
  /** The one part of the call's input its card shows while it runs (cleaned by presentation.ts); nothing else of the
   * input is stored. */
  detail?(input: unknown): string | undefined;
}

export const TOOLS: Readonly<Record<string, ToolRow>> = {
  browser_navigate: { title: 'Open page', activity: 'Opening page…', browser: true },
  browser_read_page: { title: 'Read page', activity: 'Reading page…', browser: true },
  browser_snapshot: { title: 'Check page elements', activity: 'Inspecting page elements…', browser: true },
  browser_screenshot: { title: 'View page screenshot', activity: 'Viewing page screenshot…', browser: true },
  browser_click: { title: 'Click on page', activity: 'Clicking page…', browser: true },
  browser_type: { title: 'Fill in text', activity: 'Filling in text…', browser: true },
  browser_key: { title: 'Press keys', activity: 'Pressing keys…', browser: true },
  browser_scroll: { title: 'Scroll page', activity: 'Scrolling page…', browser: true },
  browser_wait: { title: 'Wait for page', activity: 'Waiting for page…', browser: true },
  browser_back: { title: 'Go back', activity: 'Going back…', browser: true },
  browser_tab_list: { title: 'Check tabs', activity: 'Viewing tabs…', browser: true },
  browser_tab_switch: { title: 'Switch tab', activity: 'Switching tab…', browser: true },
  browser_login: { title: 'Sign in', activity: 'Signing in…', browser: true },
  browser_task: { title: 'Browse the web', activity: 'Browsing…', browser: true },
  // The browser agent's report (browser/report.ts): the browser_task card shows it, so no card of their own.
  record_findings: { title: 'Note findings', activity: 'Noting findings…', quiet: true },
  task_report: { title: 'Report back', activity: 'Reporting back…', quiet: true },
  credentials_list: { title: 'Check saved sign-ins', activity: 'Checking saved sign-ins…' },
  ui_request: { title: 'Ask you', activity: 'Waiting for your answer…' },
  memory_search: { title: 'Search memory', activity: 'Searching memory…' },
  memory_read: { title: 'Read memory', activity: 'Reading memory…' },
  memory_note: { title: 'Save a note', activity: 'Saving memory…' },
  schedule_create: { title: 'Create a schedule', activity: 'Creating a schedule…' },
  schedule_list: { title: 'Check schedules', activity: 'Checking schedules…' },
  schedule_update: { title: 'Change a schedule', activity: 'Changing a schedule…' },
  schedule_cancel: { title: 'Cancel a schedule', activity: 'Cancelling a schedule…' },
  run_report: { title: 'Report the run', activity: 'Reporting the run…' },
  preferences_update: { title: 'Update preferences', activity: 'Updating preferences…' },
  self_set: { title: 'Change name or avatar', activity: 'Changing name or avatar…' },
  topic_open: { title: 'Open a side chat', activity: 'Opening a side chat…' },
  topic_send: { title: 'Continue in a side chat', activity: 'Sending to a side chat…' },
  doc_write: { title: 'Write a document', activity: 'Writing a document…' },
  doc_read: { title: 'Read a document', activity: 'Reading a document…' },
  deck_write: { title: 'Write a deck', activity: 'Writing a deck…' },
  image_generate: { title: 'Make an image', activity: 'Making an image…', quiet: true },
  // The command's first line while it runs; at the end the tool adds how it ended (tools/shell.ts).
  shell_run: {
    title: 'Run a command',
    activity: 'Running a command…',
    detail: input => cardCommand((input as { command?: unknown } | null)?.command),
  },
  // Run by the model's service itself (a ChatGPT plan), not the host: chat/turn-call.ts reports it to the turn.
  web_search: { title: 'Search the web', activity: 'Searching the web…', quiet: true },
};

/** shell_run's card: the command's first line, shortened (presentation.ts cleans it again). */
const CARD_COMMAND_CHARS = 160;
export function cardCommand(command: unknown): string | undefined {
  if (typeof command !== 'string') return undefined;
  const lines = command.trim().split('\n');
  const first = lines[0]!.trim();
  if (!first) return undefined;
  const more = lines.length > 1 || first.length > CARD_COMMAND_CHARS;
  return `${first.slice(0, CARD_COMMAND_CHARS)}${more ? ' …' : ''}`;
}

const FALLBACK: ToolRow = { title: 'Tool step', activity: 'Working…' };

/** The tools of the user's custom MCP servers (connectors/connectors.ts): mcp_<server>__<tool>. No host tool starts
 * with it, so a server's tool can never take a host tool's name. */
export const CONNECTOR_TOOL_PREFIX = 'mcp_';
const CONNECTOR: ToolRow = { title: 'Use a connector', activity: 'Using a connector…' };

export const toolRow = (name: string): ToolRow =>
  Object.hasOwn(TOOLS, name)
    ? TOOLS[name]!
    : name.startsWith(CONNECTOR_TOOL_PREFIX)
      ? CONNECTOR
      : name.startsWith('browser_')
        ? { ...FALLBACK, browser: true }
        : FALLBACK;
export const toolTitle = (name: string) => toolRow(name).title;
export const toolActivity = (name: string) => toolRow(name).activity;
export const usesBrowser = (name: string) => toolRow(name).browser === true;
export const isQuiet = (name: string) => toolRow(name).quiet === true;
