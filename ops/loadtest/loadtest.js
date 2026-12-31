// Read-only load test of the customer backend. Run ON the VPS against a staging-data copy, never production:
//   node loadtest.js http://127.0.0.1:6012 [seconds per step]
// Every request carries its own X-Forwarded-For (trusted from loopback only), so it stands for many
// shoppers and the per-address rate limits stay out of the measurement.
// ponytail: runs on the same 2 cores as the server, so real capacity is somewhat higher than shown.
const http = require('http');
const base = process.argv[2], secs = Number(process.argv[3]) || 4;
if (!/:6\d\d\d$/.test(base || '')) { console.error('staging ports (6xxx) only'); process.exit(2); }
const agent = new http.Agent({ keepAlive: true, maxSockets: 500 });
const get = (path) => new Promise((ok) => {
  const t = performance.now();
  const ip = [10, 0, 0, 0].map((x, i) => (i ? Math.floor(Math.random() * 254) + 1 : x)).join('.');
  const r = http.get(base + path, { agent, headers: { 'X-Forwarded-For': ip }, timeout: 20000 }, (res) => {
    let body = ''; const keep = path === boot; res.on('data', (d) => { if (keep) body += d; }); res.on('end', () => ok({ ms: performance.now() - t, status: res.statusCode, body }));
  });
  r.on('timeout', () => r.destroy()); r.on('error', () => ok({ ms: performance.now() - t, status: 0 }));
});
const boot = '/api/v1/products?limit=200&pincode=411001';
const pick = (a) => a[Math.floor(Math.random() * a.length)];
(async () => {
  const products = JSON.parse((await get(boot)).body).products;
  const cats = [...new Set(products.map((p) => p.deepestCategoryName))], ids = products.map((p) => p.productId);
  const words = cats.flatMap((c) => c.toLowerCase().split(/\s+/)).filter((w) => w.length > 3);
  const z = 'pincode=411001', page = () => 1 + Math.floor(Math.random() * 12);
  const kinds = {
    'home list, same for all': () => `/api/v1/products?limit=20&${z}`,
    'list, any page+size': () => `/api/v1/products?limit=${10 + Math.floor(Math.random() * 40)}&page=${page()}&${z}`,
    'category': () => `/api/v1/products/category/${encodeURIComponent(pick(cats))}?sort=${pick(['new', 'price_low', 'price_high', 'rating'])}&limit=${10 + Math.floor(Math.random() * 40)}&${z}`,
    'search': () => `/api/v1/products/search?q=${encodeURIComponent(pick(words) + ' ' + pick(words))}&${z}`,
    'product page': () => `/api/v1/products/${pick(ids)}?${z}`,
  };
  kinds['mixed browsing'] = () => kinds[pick(['home list, same for all', 'list, any page+size', 'category', 'category', 'search', 'product page', 'product page', 'product page'])]();
  for (const [name, path] of Object.entries(kinds)) for (const users of name === 'mixed browsing' ? [10, 50, 100] : [10]) {
    const all = [], end = performance.now() + secs * 1000, t0 = performance.now();
    await Promise.all(Array.from({ length: users }, async () => { while (performance.now() < end) all.push(await get(path())); }));
    const ms = all.map((r) => r.ms).sort((a, b) => a - b), bad = all.filter((r) => r.status !== 200).length;
    console.log(`${name.padEnd(24)} ${String(users).padStart(3)} at once  ${(all.length / ((performance.now() - t0) / 1000)).toFixed(0).padStart(5)}/s  typical ${ms[ms.length >> 1].toFixed(0).padStart(5)} ms  slowest 5% ${ms[Math.floor(ms.length * 0.95)].toFixed(0).padStart(5)} ms  failed ${bad}`);
  }
  process.exit(0);
})();
