// Background service worker: owns config + talks to the local Go bridge.
// Content scripts cannot fetch http://127.0.0.1 from an https page (mixed content),
// so every request is proxied through here.

const DEFAULTS = {
  endpoint: 'http://127.0.0.1:8765',
  token: '',
  enabled: false,
  timeout_ms: 600000,
};

const activeRequests = new Map();

async function getConfig() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

async function callBridge(method, path, body, signal) {
  const cfg = await getConfig();
  const endpoint = String(cfg.endpoint || DEFAULTS.endpoint).replace(/\/+$/, '');
  const headers = {};
  if (cfg.token) headers['X-Bridge-Token'] = cfg.token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(endpoint + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal && signal.aborted) {
      return { ok: false, status: 0, canceled: true, error: '请求已取消' };
    }
    return { ok: false, status: 0, error: '无法连接本地服务：' + (err && err.message ? err.message : String(err)) };
  }

  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: (data && data.error) || text || ('HTTP ' + res.status),
      code: data && data.code,
    };
  }
  return { ok: true, status: res.status, data };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg && msg.type) {
      case 'getConfig':
        return { ok: true, config: await getConfig() };
      case 'health':
        return await callBridge('GET', '/health');
      case 'execute': {
        const requestId = msg.requestId || ('auto-' + Date.now() + '-' + Math.random().toString(36).slice(2));
        const ac = new AbortController();
        activeRequests.set(requestId, ac);
        try {
          const cfg = await getConfig();
          const payload = { command: msg.command };
          const timeoutMs = msg.timeout_ms != null ? msg.timeout_ms : Number(cfg.timeout_ms);
          if (timeoutMs > 0) payload.timeout_ms = timeoutMs;
          if (msg.allow_dangerous) payload.allow_dangerous = true;
          const resp = await callBridge('POST', '/execute', payload, ac.signal);
          if (resp.ok) return { ok: true, result: resp.data };
          return resp;
        } finally {
          activeRequests.delete(requestId);
        }
      }
      case 'cancel': {
        const ac = activeRequests.get(msg.requestId);
        if (ac) ac.abort();
        return { ok: true, canceled: !!ac };
      }
      default:
        return { ok: false, error: 'unknown message type' };
    }
  })().then(sendResponse).catch((err) => {
    sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  });
  return true; // async response
});
