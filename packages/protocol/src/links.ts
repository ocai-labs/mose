// Link cards: a page the agent gave the user to open (a bare URL alone on its line, reply-links.ts) shows as its own
// card with the page's Open Graph title and picture. The page asks the host (link.preview, messages.ts); the host reads
// the page itself (public HTTPS only) and answers link.result.
import { z } from 'zod';

const str = z.string();
const opt = <T extends z.ZodType>(schema: T) => z.exactOptional(schema);

/**
 * A web page's Open Graph card. image and favicon are the page's own URLs; the page shows them through the host instead
 * (imagePath, iconPath: same-origin paths such as /api/link/image/<id>, fetched with the session cookie, answered as
 * WebP), so no third party sees the user. site: og:site_name or application-name, plain text. imageAlt: og:image:alt.
 */
export const LinkPreviewSchema = z.object({
  url: str,
  title: str,
  description: opt(str),
  image: opt(str),
  favicon: opt(str),
  site: opt(str),
  imagePath: opt(str),
  iconPath: opt(str),
  imageAlt: opt(str),
});
export type LinkPreview = z.infer<typeof LinkPreviewSchema>;

/**
 * Why a preview failed. code: invalid_path (not a link the host reads), forbidden (not public HTTPS), too_large,
 * busy (too many reads at once; ask again shortly), unavailable (anything else). message is worded by the host.
 */
export const LinkErrorSchema = z.object({ code: str, message: str });
export type LinkError = z.infer<typeof LinkErrorSchema>;
