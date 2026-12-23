// Saved sign-ins as Settings → Passwords lists and changes them. The password only ever lives in an input and the one
// message that carries it; nothing here keeps or logs it.
import type { CredentialEntry } from '@mose/protocol';
import type { CredentialChange } from '@/lib/connection/settings.ts';

/** One part of a username with its middle hidden: the first and last character stay; a short part keeps its first. */
function maskPart(part: string): string {
  const chars = [...part];
  if (!chars.length) return '';
  return chars.length < 3 ? `${chars[0]}***` : `${chars[0]}***${chars.at(-1)}`;
}

/**
 * A username as Settings lists it, so a glance at the screen does not read it: `o***s@g***l.com`. An email keeps the
 * first and last character of its local part and of its domain name, and the domain's ending; anything else is masked
 * as one part.
 */
export function maskUsername(username: string): string {
  const at = username.lastIndexOf('@');
  if (at <= 0) return maskPart(username);
  const domain = username.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? `${maskPart(domain.slice(0, dot))}${domain.slice(dot)}` : maskPart(domain);
  return `${maskPart(username.slice(0, at))}@${host}`;
}

/** Settings' order: by site, then username. */
export const sortCredentials = (list: readonly CredentialEntry[]) =>
  [...list].sort((a, b) => a.site.localeCompare(b.site) || a.username.localeCompare(b.username));

/**
 * The Add page's or the Edit form's change, or undefined while it cannot be sent: adding needs site, username and
 * password; editing needs a username, and an empty password keeps the saved one.
 */
export function credentialChange(
  id: string | undefined,
  fields: { site: string; username: string; password: string },
): CredentialChange | undefined {
  const username = fields.username.trim();
  if (!username) return;
  if (id) return { id, username, ...(fields.password ? { password: fields.password } : {}) };
  const site = fields.site.trim();
  if (!site || !fields.password) return;
  return { site, username, password: fields.password };
}
