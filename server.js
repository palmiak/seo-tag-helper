// Zero-dependency server: serves public/ and exposes GET /api/fetch?url=...
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 4173;
const PUBLIC = path.join(__dirname, 'public');
const MAX_BYTES = 2 * 1024 * 1024;

const decode = (s = '') =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

function parseAttrs(tag) {
  const attrs = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return attrs;
}

function extract(html, baseUrl) {
  const headEnd = html.search(/<\/head>/i);
  const head = headEnd > -1 ? html.slice(0, headEnd) : html.slice(0, 200000);
  const meta = {};
  for (const m of head.matchAll(/<meta\b([^>]*)>/gi)) {
    const a = parseAttrs(m[1]);
    const key = (a.property || a.name || '').toLowerCase();
    if (key && a.content !== undefined && !(key in meta)) meta[key] = decode(a.content);
  }
  const titleMatch = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const abs = (u) => {
    if (!u) return '';
    try { return new URL(u, baseUrl).href; } catch { return u; }
  };
  const tw = (k) => meta['twitter:' + k] || '';
  return {
    url: baseUrl,
    title: titleMatch ? decode(titleMatch[1]) : '',
    description: meta['description'] || '',
    ogTitle: meta['og:title'] || '',
    ogDescription: meta['og:description'] || '',
    ogUrl: meta['og:url'] || '',
    ogImage: abs(meta['og:image'] || meta['og:image:url']),
    ogImageAlt: meta['og:image:alt'] || '',
    twitterCard: tw('card'),
    twitterTitle: tw('title'),
    twitterDescription: tw('description'),
    twitterImage: abs(tw('image') || tw('image:src')),
    twitterImageAlt: tw('image:alt'),
  };
}

// Image file size and format. The browser can't read these cross-origin, so we do it here.
async function handleImage(reqUrl, res) {
  const send = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  let target;
  try {
    target = new URL(reqUrl.searchParams.get('url') || '');
    if (!/^https?:$/.test(target.protocol)) throw new Error();
  } catch {
    return send(400, { error: 'Invalid image URL.' });
  }
  const opts = (extra = {}) => ({
    redirect: 'follow',
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SeoTagHelper/1.0)', Accept: 'image/*,*/*' },
    ...extra,
  });
  try {
    let type = '', bytes = null;
    let r = await fetch(target, opts({ method: 'HEAD' })).catch(() => null);
    if (r && r.ok) {
      type = r.headers.get('content-type') || '';
      const cl = r.headers.get('content-length');
      if (cl) bytes = Number(cl);
    }
    if (!r || !r.ok || bytes == null || !type) {
      r = await fetch(target, opts());
      if (!r.ok) return send(502, { error: `HTTP ${r.status}` });
      type = r.headers.get('content-type') || type;
      const cl = r.headers.get('content-length');
      if (cl) bytes = Number(cl);
      else {
        const reader = r.body.getReader();
        let total = 0;
        while (total < 8 * 1024 * 1024) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
        }
        bytes = total;
      }
      r.body.cancel().catch(() => {});
    }
    const format = type.split(';')[0].trim().replace(/^image\//, '').replace('jpg', 'jpeg').replace('svg+xml', 'svg');
    send(200, { format, bytes });
  } catch (e) {
    send(502, { error: e.message });
  }
}

async function handleFetch(reqUrl, res) {
  const send = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  let target;
  try {
    target = new URL(reqUrl.searchParams.get('url') || '');
    if (!/^https?:$/.test(target.protocol)) throw new Error();
  } catch {
    return send(400, { error: 'Enter a full URL starting with http:// or https://' });
  }
  try {
    const r = await fetch(target, {
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SeoTagHelper/1.0)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    if (!r.ok) return send(502, { error: `The site answered with HTTP ${r.status}.` });
    const type = r.headers.get('content-type') || '';
    if (type && !/html|xml/i.test(type))
      return send(415, { error: `That URL returned ${type.split(';')[0]}, not an HTML page.` });
    // read up to MAX_BYTES
    const reader = r.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    reader.cancel().catch(() => {});
    const html = Buffer.concat(chunks).toString('utf8');
    send(200, extract(html, r.url));
  } catch (e) {
    const timedOut = e.name === 'TimeoutError';
    send(502, { error: timedOut ? 'The site took longer than 10 seconds to respond.' : `Could not reach that URL (${e.cause?.code || e.message}).` });
  }
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };

http
  .createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/api/fetch') return handleFetch(u, res);
    if (u.pathname === '/api/image') return handleImage(u, res);
    const file = path.join(PUBLIC, u.pathname === '/' ? 'index.html' : path.normalize(u.pathname));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  })
  .listen(PORT, '127.0.0.1', () => console.log(`SEO tag helper running at http://localhost:${PORT}`));
