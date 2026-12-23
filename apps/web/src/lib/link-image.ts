// A web picture in a reply, through the host (apps/host/src/links/http.ts): the page's CSP lets no other site's in.

/** The host's path for a web picture the user asked to see. */
export async function webPicturePath(url: string): Promise<string> {
  const response = await fetch('/api/link/image', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const path = response.ok ? ((await response.json()) as { path?: unknown }).path : undefined;
  if (typeof path !== 'string' || !path.startsWith('/api/link/image/')) throw new Error('no picture');
  return path;
}
