/** A rough token count: about 4 characters per token, 2 when the text is mostly Chinese, Japanese or Korean. */
export function estimateTokens(text: string): number {
  const cjk = (text.match(/[㐀-鿿぀-ヿ가-힯]/gu) ?? []).length;
  return Math.ceil(text.length / (cjk > text.length / 4 ? 2 : 4));
}

/** The longest prefix of `text` within `budget` tokens, by the same estimate. */
export function truncateToTokens(text: string, budget: number): { text: string; truncated: boolean } {
  const cjk = (text.match(/[㐀-鿿぀-ヿ가-힯]/gu) ?? []).length;
  const limit = budget * (cjk > text.length / 4 ? 2 : 4);
  return { text: text.slice(0, limit), truncated: text.length > limit };
}

/** A size in tokens, or how to read it at each use (it follows the model: config.ts contextSize). */
export type TokenSize = number | (() => number);
export const tokenSize = (size: TokenSize): number => (typeof size === 'function' ? size() : size);
