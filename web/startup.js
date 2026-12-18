(() => {
  let preference = 'system';
  try {
    const saved = localStorage.getItem('ride-map-theme');
    if (saved === 'light' || saved === 'dark') preference = saved;
  } catch {}
  document.documentElement.dataset.themePreference = preference;
  document.documentElement.dataset.theme = preference === 'system'
    ? matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    : preference;

  const controller = new AbortController();
  let closed = false;
  window.addEventListener('pagehide', () => { closed = true; controller.abort(); }, { once: true });
  const url = new URL('./dataset.json', document.baseURI);
  const key = 'along:public:v1:' + url.pathname;
  function forget() {
    try { localStorage.removeItem(key); } catch {}
  }
  function remember(text, etag, allowed) {
    if (!allowed || !etag || text.length > 2000000) return forget();
    try {
      if (JSON.parse(text).format !== 'public-ride-map') return forget();
      localStorage.setItem(key, JSON.stringify({ text, etag, saved: Date.now() }));
    } catch { forget(); }
  }
  let cached;
  try {
    const entry = JSON.parse(localStorage.getItem(key));
    if (entry && Date.now() - entry.saved < 86400000 && typeof entry.text === 'string' &&
        /^(W\/)?"[a-f0-9]{64}"$/.test(entry.etag) && JSON.parse(entry.text).format === 'public-ride-map') cached = entry;
    else if (entry) forget();
  } catch { forget(); }
  const dataset = (async etag => {
    try {
      const headers = etag ? { 'If-None-Match': etag } : {};
      const response = await fetch(url, { headers, cache: 'no-store', signal: controller.signal });
      if (closed) return { kind: 'closed' };
      if (response.status === 304 && etag) return { kind: 'unchanged' };
      if (response.status === 404) { forget(); return { kind: 'missing' }; }
      if (!response.ok) return { kind: 'failed', message: '地图数据暂不可用，请稍后刷新。' };
      const text = await response.text();
      return closed ? { kind: 'closed' } : { kind: 'available', text, etag: response.headers.get('ETag'), allowed: response.headers.get('X-Along-Cache') === 'public-v1' };
    } catch {
      return closed ? { kind: 'closed' } : { kind: 'failed', message: '地图服务暂时无法连接，请稍后刷新。' };
    }
  })(cached?.etag);
  window.alongStartup = { dataset, cached, remember, forget, get closed() { return closed; } };
  cached = null;
})();
