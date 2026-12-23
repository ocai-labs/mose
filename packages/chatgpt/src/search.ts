// Web search on the signed-in plan: the Responses API's hosted web_search tool, which the backend runs itself (as
// Codex's own search does), so the model searches without a search service of ours. The turn sees it as a
// provider-executed tool: a call with no input, then a result with what it did ({ action: { type: 'search', query } },
// or openPage / findInPage with a url), and the pages the answer cites come as `source` parts (url_citation
// annotations, with titles).
import { openai } from '@ai-sdk/openai';
import type { ToolSet } from 'ai';

/** The tool's name in a turn's tool set, as the model knows it. */
export const WEB_SEARCH_TOOL = 'web_search';

/** The tools the backend runs itself, for a chat turn on the plan. */
export function chatgptTools(): ToolSet {
  return { [WEB_SEARCH_TOOL]: openai.tools.webSearch({}) };
}
