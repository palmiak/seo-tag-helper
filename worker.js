// Cloudflare Worker: serves public/ as static assets and exposes
//   GET /api/fetch?url=...  page tags
//   GET /api/image?url=...  image file size and format
// (browsers can't read either cross-origin)

const MAX_BYTES = 2 * 1024 * 1024;
const UA = 'Mozilla/5.0 (compatible; SeoTagHelper/1.0)';

const json = (code, body) =>
  new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });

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

export function extract(html, baseUrl) {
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

function parseTarget(reqUrl) {
  try {
    const t = new URL(reqUrl.searchParams.get('url') || '');
    return /^https?:$/.test(t.protocol) ? t : null;
  } catch {
    return null;
  }
}

// Read up to `limit` bytes of a response body.
async function readBody(res, limit) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  reader.cancel().catch(() => {});
  return { chunks, total };
}

async function handleFetch(reqUrl) {
  const target = parseTarget(reqUrl);
  if (!target) return json(400, { error: 'Enter a full URL starting with http:// or https://' });
  try {
    const r = await fetch(target, {
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
    });
    if (!r.ok) return json(502, { error: `The site answered with HTTP ${r.status}.` });
    const type = r.headers.get('content-type') || '';
    if (type && !/html|xml/i.test(type))
      return json(415, { error: `That URL returned ${type.split(';')[0]}, not an HTML page.` });
    const { chunks, total } = await readBody(r, MAX_BYTES);
    const all = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { all.set(c, off); off += c.length; }
    return json(200, extract(new TextDecoder('utf-8').decode(all), r.url));
  } catch (e) {
    const timedOut = e.name === 'TimeoutError';
    return json(502, { error: timedOut ? 'The site took longer than 10 seconds to respond.' : 'Could not reach that URL.' });
  }
}

async function handleImage(reqUrl) {
  const target = parseTarget(reqUrl);
  if (!target) return json(400, { error: 'Invalid image URL.' });
  const opts = (extra = {}) => ({
    redirect: 'follow',
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': UA, Accept: 'image/*,*/*' },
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
      if (!r.ok) return json(502, { error: `HTTP ${r.status}` });
      type = r.headers.get('content-type') || type;
      const cl = r.headers.get('content-length');
      if (cl) {
        bytes = Number(cl);
        r.body.cancel().catch(() => {});
      } else {
        bytes = (await readBody(r, 8 * 1024 * 1024)).total;
      }
    }
    const format = type.split(';')[0].trim().replace(/^image\//, '').replace('jpg', 'jpeg').replace('svg+xml', 'svg');
    return json(200, { format, bytes });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/fetch') return handleFetch(url);
    if (url.pathname === '/api/image') return handleImage(url);
    return env.ASSETS.fetch(request);
  },
};
