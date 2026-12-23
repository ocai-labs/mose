import { writeFileSync } from 'node:fs';
import http from 'node:http';

// Plain-HTTP fake login site for browser and takeover tests. Test-only (this service exists only in
// compose.test.yaml). The cookie holds just the fake user name; the password is never stored.
const page = (
  title: string,
  body: string,
) => `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px sans-serif;margin:0;padding:16px}input,button{position:absolute;left:20px;width:400px;height:40px;font-size:18px}</style>
</head><body>${body}</body></html>`;
const userPattern = /^[a-z0-9_-]{1,32}$/i;
http
  .createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture-fake-internet:8080');
    const user = /(?:^|;\s*)fixture_user=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const html = (status: number, title: string, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
      res.end(page(title, body));
    };
    if (url.pathname === '/links') {
      // A page with one link and no login form, for browser tool tests.
      html(200, 'Links', '<h1>Links</h1><p><a href="/article/1" style="font-size:24px">Article 1</a></p>');
    } else if (url.pathname === '/login' && req.method === 'POST') {
      let form = '';
      req.setEncoding('utf8');
      req.on('data', (part: string) => {
        form += part;
        if (form.length > 4096) req.destroy();
      });
      req.on('end', () => {
        const name = new URLSearchParams(form).get('user') ?? '';
        if (!userPattern.test(name)) {
          html(400, 'Login failed', '<h1>Login failed</h1>');
          return;
        }
        res.writeHead(303, {
          location: '/account',
          'set-cookie': `fixture_user=${name}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`,
        });
        res.end();
      });
    } else if (url.pathname === '/login') {
      html(
        200,
        'Login',
        `<h1>Fake login (test fixture)</h1><form method="post" action="/login">
<input name="user" placeholder="user name" autocomplete="off" style="top:80px">
<input name="password" type="password" placeholder="password (ignored)" style="top:140px">
<button type="submit" style="top:200px">Sign in</button></form>`,
      );
    } else if (url.pathname === '/account') {
      if (!user || !userPattern.test(user)) {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      html(
        200,
        `Account: ${user}`,
        `<h1>Account: ${user}</h1><ul>${[1, 2, 3]
          .map(n => `<li><a data-article="${n}" href="/article/${n}" style="font-size:24px">Article ${n}</a></li>`)
          .join('')}</ul>
<p><a href="/logout">Sign out</a></p>`,
      );
    } else if (/^\/article\/[1-3]$/.test(url.pathname)) {
      const n = url.pathname.slice(-1);
      html(
        200,
        `Article ${n}`,
        `<h1>Article ${n}</h1>${Array.from({ length: 60 }, (_, i) => `<p>Paragraph ${i + 1} of article ${n}. A sample paragraph.</p>`).join('')}`,
      );
    } else if (url.pathname === '/logout') {
      res.writeHead(302, { location: '/login', 'set-cookie': 'fixture_user=; Max-Age=0; Path=/' });
      res.end();
    } else if (url.pathname === '/latency') {
      // Click-to-photon page: each mousedown flips the whole viewport between black and white.
      html(
        200,
        'black',
        `<script>let white=false;addEventListener('mousedown',()=>{white=!white;
document.body.style.background=white?'#fff':'#000';document.title=white?'white':'black';});</script>
<style>body{background:#000;height:100vh}</style>`,
      );
    } else if (url.pathname === '/animate') {
      html(
        200,
        'animate',
        `<div id="n" style="font:48px sans-serif">0</div><script>let n=0;(function f(){
document.getElementById('n').textContent=String(++n);requestAnimationFrame(f);})();</script>`,
      );
    } else {
      html(404, 'Not found', '<h1>Not found</h1>');
    }
  })
  .listen(8080, '0.0.0.0', () => {
    // The stub healthcheck reads this heartbeat.
    const tick = () => writeFileSync('/tmp/heartbeat', String(Date.now()));
    tick();
    setInterval(tick, 1000);
  });
