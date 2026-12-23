// Local synthetic fixture service, launched only in the disposable test stack.
import http from 'node:http';

const form = `<!doctype html><html><head><title>Browser fixture</title><style>
body { margin:0; font:20px sans-serif } button { position:absolute; left:20px; top:60px; width:180px; height:40px }
input { position:absolute; left:20px; top:120px; width:240px; height:40px }
output { position:absolute; left:20px; top:180px }
</style></head><body><h1>Local browser fixture</h1><button onclick="document.querySelector('output').textContent='Clicked'">Click fixture</button>
<input aria-label="Fixture text" oninput="document.querySelector('output').textContent='Typed: '+this.value"><output>Ready</output><div id="release-proof" style="position:absolute;top:230px"></div><script>
let mouseReleased=false,shiftReleased=false;
function proof(){document.querySelector('#release-proof').textContent='Mouse released: '+mouseReleased+'; Shift released: '+shiftReleased;}
addEventListener('mouseup',()=>{mouseReleased=true;proof()});
addEventListener('keydown',e=>{if(e.key==='Shift'){shiftReleased=false;proof()}});
addEventListener('keyup',e=>{if(e.key==='Shift'){shiftReleased=true;proof()}});
</script></body></html>`;
// A single-page app like Google Flights: the URL changes in place (pushState on a click, a
// same-URL replaceState every 200 ms), prices update inside kept nodes, a result row is a
// pass-through (pointer-events: none) link over its content, one list is rebuilt
// with new nodes and the same names, and 350 more controls push the page past the
// snapshot's 300-element cap.
const spa = `<!doctype html><html><head><title>SPA fixture</title><style>
body { margin:0; font:16px sans-serif } button { display:block; margin:2px 8px; height:28px }
</style></head><body><h1>SPA fixture</h1><output id="out">Ready</output>
<button id="push">Push URL</button>
<div style="position:relative;width:220px"><button id="badged" style="width:200px;height:40px;margin:2px 8px" onclick="document.querySelector('#out').textContent='Picked badged'">Badged fare</button><span style="position:absolute;left:78px;top:10px;width:60px;height:24px;background:#fc0">-5%</span></div>
<div style="position:relative;width:300px;height:44px;margin:2px 8px" onclick="document.querySelector('#out').textContent='Picked row'"><div role="link" aria-label="Pass-through row" style="position:absolute;inset:0;pointer-events:none"></div><div style="padding:10px">Row content $199</div></div>
<div style="position:relative;width:300px;height:44px;margin:2px 8px"><div role="link" aria-label="Row behind dialog" style="position:absolute;inset:0;pointer-events:none" onclick="document.querySelector('#out').textContent='Clicked through dialog'"></div><div role="dialog" style="position:absolute;inset:0;background:#ccc" onclick="document.querySelector('#out').textContent='Clicked through dialog'">Dialog</div></div>
<div id="prices"></div><div id="rebuilt"></div><div id="filler"></div><script>
const out = document.querySelector('#out');
let tick = 0;
const prices = document.querySelector('#prices');
for (let i = 1; i <= 5; i++) {
  const b = document.createElement('button'); b.dataset.i = i;
  b.onclick = () => { out.textContent = 'Picked price ' + i; };
  prices.append(b);
}
function render() {
  tick++;
  for (const b of prices.children) b.textContent = 'Fare ' + b.dataset.i + ' from $' + (100 + Number(b.dataset.i) * 10 + tick % 7);
}
// Rebuilt less often than prices tick: a rebuild between a press and its release defeats a human click too.
function rebuild() {
  const rebuilt = document.querySelector('#rebuilt'); rebuilt.textContent = '';
  for (let i = 1; i <= 5; i++) {
    const b = document.createElement('button'); b.textContent = 'Nonstop ' + i;
    b.onclick = () => { out.textContent = 'Picked nonstop ' + i; };
    rebuilt.append(b);
  }
}
render(); setInterval(render, 200); rebuild(); setInterval(rebuild, 1000);
setInterval(() => history.replaceState({ tick }, '', location.href), 200);
let pushes = 0;
document.querySelector('#push').onclick = () => { history.pushState({}, '', '/spa?step=' + (++pushes)); out.textContent = 'Pushed ' + pushes; };
const filler = document.querySelector('#filler');
for (let i = 1; i <= 350; i++) {
  const b = document.createElement('button'); b.textContent = 'Filler ' + i;
  b.onclick = () => { out.textContent = 'Picked filler ' + i; };
  filler.append(b);
}
addEventListener('keydown', e => { if (e.key === 'Escape') out.textContent = 'Escaped'; });
</script></body></html>`;
// A document that replaces itself before DOMContentLoaded: the navigation commits a second loader.
const replaced = `<!doctype html><html><head><title>Replaced</title><script>location.replace('/form?replaced=1')</script></head><body>Replacing</body></html>`;
http
  .createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader(
      'content-security-policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'",
    );
    if (req.url?.startsWith('/spa')) res.end(spa);
    else if (req.url === '/replace') res.end(replaced);
    else if (req.url === '/redirect') {
      res.statusCode = 302;
      res.setHeader('location', '/form?redirected=1');
      res.end();
    } else if (req.url === '/unusual')
      res.end('<!doctype html><title>Sorry...</title><h1>Unusual traffic from your computer network</h1>');
    // Some sites: an invisible reCAPTCHA badge on every page is no check for the user.
    else if (req.url === '/invisible-check')
      res.end(
        '<!doctype html><title>Store</title><h1>Store</h1><button>Order</button><div class="grecaptcha-badge" style="visibility:hidden;width:256px;height:60px;position:fixed;bottom:14px;right:-186px"><iframe title="reCAPTCHA" width="256" height="60" src="/recaptcha/enterprise/anchor?ar=1&size=invisible"></iframe></div>',
      );
    // A check the detector keeps seeing after the user handed the browser back with nothing to solve.
    else if (req.url === '/stuck-check')
      res.end(
        '<!doctype html><title>Store</title><h1>Store</h1><p>Please complete the security check to continue.</p>',
      );
    else if (req.url === '/http-block') {
      res.statusCode = 429;
      res.end('<title>Local fixture</title><p>Try later</p>');
    } else res.end(form);
  })
  .listen(8081, '0.0.0.0');
