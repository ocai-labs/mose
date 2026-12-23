/**
 * Copies text. navigator.clipboard exists only on secure pages (localhost, https); a page opened from a LAN
 * address (http://192.168.x.x) falls back to the older copy command on a hidden textarea. Rejects when neither works.
 */
export async function copyText(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.className = 'fixed top-0 left-0 opacity-0';
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, text.length); // iOS Safari ignores select() alone.
  try {
    if (!document.execCommand('copy')) throw new Error('copy command refused');
  } finally {
    area.remove();
  }
}
