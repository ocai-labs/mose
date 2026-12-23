// Runs inside the sandboxed /mermaid-frame.html (opaque origin, no network).
// The main page's CSP forbids inline styles, which Mermaid's SVG output
// needs while it lays out text, so rendering happens here and only the
// finished SVG markup goes back to the page, which shows it as an image.
import mermaid from 'mermaid';

export interface DiagramRequest {
  id: string;
  source: string;
  dark: boolean;
}
export type DiagramReply = { id: string; svg: string } | { id: string; error: string };

let theme: boolean | undefined;
let queue = Promise.resolve();

async function render({ id, source, dark }: DiagramRequest): Promise<DiagramReply> {
  if (theme !== dark) {
    // 'strict' is Mermaid's default; stated so the sandbox never relaxes it.
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default' });
    theme = dark;
  }
  try {
    const { svg } = await mermaid.render(`diagram-${id.replace(/\W/g, '')}`, source);
    return { id, svg };
  } catch (error) {
    return { id, error: error instanceof Error ? error.message : String(error) };
  }
}

window.addEventListener('message', event => {
  if (event.source !== window.parent) return;
  const request = event.data as DiagramRequest;
  if (typeof request?.id !== 'string' || typeof request.source !== 'string') return;
  // Mermaid keeps global state while rendering; one diagram at a time.
  queue = queue.then(() => render(request)).then(reply => window.parent.postMessage(reply, '*'));
});
window.parent.postMessage({ ready: true }, '*');
