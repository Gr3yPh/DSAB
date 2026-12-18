const $ = (id) => document.getElementById(id);
const msg = $('msg');

function setMsg(text, cls) {
  msg.textContent = text;
  msg.className = cls || '';
}

const DEFAULT_TIMEOUT_SEC = 600;
const MAX_TIMEOUT_SEC = 3600;

function clampTimeoutSec(raw) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_SEC;
  return Math.min(MAX_TIMEOUT_SEC, Math.max(1, n));
}

function formConfig() {
  const endpoint = $('endpoint').value.trim() || 'http://127.0.0.1:8765';
  const token = $('token').value.trim();
  const timeoutSec = clampTimeoutSec($('timeout').value);
  $('timeout').value = String(timeoutSec);
  return { endpoint, token, timeout_ms: timeoutSec * 1000 };
}

async function load() {
  const cfg = await chrome.storage.local.get({
    endpoint: 'http://127.0.0.1:8765',
    token: '',
    timeout_ms: DEFAULT_TIMEOUT_SEC * 1000,
  });
  $('endpoint').value = cfg.endpoint;
  $('token').value = cfg.token;
  $('timeout').value = String(clampTimeoutSec(Math.round((Number(cfg.timeout_ms) || DEFAULT_TIMEOUT_SEC * 1000) / 1000)));
}

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set(formConfig());
  setMsg('已保存', 'ok');
});

$('test').addEventListener('click', async () => {
  await chrome.storage.local.set(formConfig());
  $('test').disabled = true;
  setMsg('测试中…', '');
  try {
    const health = await chrome.runtime.sendMessage({ type: 'health' });
    if (!health || !health.ok) {
      setMsg('连接失败：' + ((health && health.error) || '未知错误'), 'err');
      return;
    }
    const exec = await chrome.runtime.sendMessage({ type: 'execute', command: 'echo bridge-ok' });
    if (!exec || !exec.ok) {
      setMsg('服务可达但执行失败（检查 token）：' + ((exec && exec.error) || '未知错误'), 'err');
      return;
    }
    if (String(exec.result.stdout || '').trim() !== 'bridge-ok') {
      setMsg('服务可达但返回异常：' + JSON.stringify(exec.result), 'err');
      return;
    }
    setMsg('连接成功，token 有效，命令可执行 ✓', 'ok');
  } finally {
    $('test').disabled = false;
  }
});

load();
