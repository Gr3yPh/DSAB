// DeepSeek Agent Bridge - content script for https://chat.deepseek.com
// Watches the latest assistant message, executes <run_bash>...</run_bash> tags
// through the local Go bridge, and sends the results back into the chat.

(() => {
  'use strict';

  const DEFAULTS = { endpoint: 'http://127.0.0.1:8765', token: '', enabled: false };
  const MAX_STEPS = 15;
  const MAX_RESULT_CHARS = 12000;
  const MAX_TOTAL_RESULT_CHARS = 24000;

  const PROTOCOL_PROMPT = `【本机工具协议】
你可以通过输出标签来调用我电脑上的 bash。必须严格遵守以下规则：
1. 需要执行命令时，只输出 <run_bash>命令</run_bash> 标签，标签内只放一条可直接在 bash 中执行的命令，不要用 markdown 代码块包裹。
2. 一次可以输出多个 <run_bash> 标签，我会按顺序执行。
3. 我会把结果以 <run_result exit="0">...</run_result> 的格式发给你，exit 是退出码，里面包含 stdout 和 stderr。
4. 收到结果后，如需继续请再输出下一个 <run_bash> 标签；不需要解释你要执行什么，直接输出标签。
5. 任务完成后用普通文字总结，不要再输出 <run_bash> 标签。
6. 当前命令在本地一个沙箱工作目录中执行。不要执行破坏性、提权或修改系统配置的命令；危险命令会被拒绝。
7. 如果命令执行失败，根据 stderr 和退出码修正命令后重试。

我的任务：
`;

  // ---------- state ----------
  const state = {
    config: { ...DEFAULTS },
    armed: false,
    processedKeys: new Set(),
    steps: 0,
    lastPath: location.pathname,
    navGraceUntil: 0,
    freshSendAt: 0,
    busy: false,
    ticking: false,
    runId: 0,
    activeRequestId: null,
    panelOpen: false,
    statusText: '未启用',
    statusKind: '',
  };

  let els = null;
  let confirmResolver = null;

  // ---------- helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function truncate(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function nowStr() {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }

  // ---------- panel (shadow DOM) ----------
  function ensurePanel() {
    if (els && document.documentElement.contains(els.host)) return;
    const host = document.createElement('div');
    host.id = 'freeds-agent-bridge-host';
    // Zero-size fixed host; the panel is fixed-positioned near the composer
    // trigger when open, and the confirm overlay covers the viewport when shown.
    host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .panel {
          display: none; position: fixed; left: 8px; top: 8px; z-index: 5;
          width: 268px; background: #1c1d21; color: #e6e7ea; border: 1px solid #34363d;
          border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,.45);
          font: 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; overflow: hidden;
        }
        .panel.show { display: block; }
        .hdr { display: flex; align-items: center; gap: 6px; padding: 9px 8px 9px 11px; background: #23242a; }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #6b6d75; flex: none; }
        .dot.on { background: #4ade80; box-shadow: 0 0 6px #4ade80; }
        .dot.run { background: #facc15; box-shadow: 0 0 6px #facc15; }
        .dot.err { background: #f87171; }
        .title { font-weight: 600; font-size: 12px; flex: 1; }
        .sw { display: flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; color: #b8bac2; }
        .sw input { accent-color: #4d6bfe; margin: 0; cursor: pointer; }
        .close {
          flex: none; width: 22px; height: 22px; padding: 0; margin: 0; border: 0; border-radius: 6px;
          background: transparent; color: #8f929b; font: 16px/1 system-ui, sans-serif; cursor: pointer;
          display: inline-flex; align-items: center; justify-content: center;
        }
        .close:hover { background: #353742; color: #e6e7ea; }
        .status { padding: 7px 11px; color: #c9cbd2; min-height: 30px; word-break: break-word; }
        .row { display: flex; gap: 6px; padding: 0 11px 9px; }
        button {
          flex: 1; padding: 5px 8px; border: 1px solid #3d3f47; border-radius: 7px;
          background: #2b2c33; color: #e6e7ea; font: inherit; cursor: pointer;
        }
        button:hover { background: #353742; }
        button.primary { background: #4d6bfe; border-color: #4d6bfe; color: #fff; }
        button.primary:hover { background: #5d78ff; }
        .log { padding: 0 11px 9px; max-height: 96px; overflow-y: auto; color: #8f929b; font-size: 11px; }
        .log div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .overlay {
          position: fixed; inset: 0; background: rgba(0,0,0,.55); display: none;
          align-items: center; justify-content: center; z-index: 10;
        }
        .overlay.show { display: flex; }
        .modal {
          width: 420px; max-width: 90vw; background: #1c1d21; color: #e6e7ea;
          border: 1px solid #4b4d57; border-radius: 12px; padding: 14px;
          box-shadow: 0 12px 40px rgba(0,0,0,.6);
          font: 13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
        }
        .modal h3 { margin: 0 0 8px; font-size: 14px; color: #fbbf24; }
        .modal pre {
          margin: 8px 0 12px; padding: 8px; background: #111216; border-radius: 7px;
          white-space: pre-wrap; word-break: break-word; max-height: 160px; overflow: auto;
          font: 12px/1.45 ui-monospace, monospace; color: #fca5a5;
        }
        .modal .row { padding: 0; }
        .modal button { flex: 1; }
        button.danger { background: #b91c1c; border-color: #b91c1c; color: #fff; }
        button.danger:hover { background: #dc2626; }
      </style>
      <div class="panel" id="panel">
        <div class="hdr">
          <span class="dot" id="dot"></span>
          <span class="title">Agent Bridge</span>
          <label class="sw"><input type="checkbox" id="en"> 自动</label>
          <button class="close" id="closeBtn" type="button" aria-label="关闭" title="关闭">×</button>
        </div>
        <div class="status" id="status">未启用</div>
        <div class="row">
          <button class="primary" id="promptBtn">填入提示词</button>
          <button id="stopBtn">停止</button>
        </div>
        <div class="log" id="log"></div>
      </div>
      <div class="overlay" id="overlay">
        <div class="modal">
          <h3>⚠ 模型请求执行危险命令</h3>
          <div>请确认是否允许在本地沙箱目录中执行：</div>
          <pre id="dangerCmd"></pre>
          <div class="row">
            <button class="danger" id="allowBtn">允许执行</button>
            <button id="denyBtn">拒绝</button>
          </div>
        </div>
      </div>
    `;
    document.documentElement.appendChild(host);
    const $ = (id) => root.getElementById(id);
    els = {
      host, root,
      panel: $('panel'), closeBtn: $('closeBtn'),
      dot: $('dot'), status: $('status'), log: $('log'), en: $('en'),
      promptBtn: $('promptBtn'), stopBtn: $('stopBtn'),
      overlay: $('overlay'), dangerCmd: $('dangerCmd'), allowBtn: $('allowBtn'), denyBtn: $('denyBtn'),
      trigger: document.getElementById('freeds-composer-trigger'),
    };

    els.closeBtn.addEventListener('click', () => setPanelOpen(false));

    els.en.addEventListener('change', async () => {
      const enabled = els.en.checked;
      state.config.enabled = enabled;
      await chrome.storage.local.set({ enabled });
      if (enabled) {
        state.armed = false;
        state.steps = 0;
        state.processedKeys = new Set();
        setStatus('已启用：发送消息后自动接管');
        addLog('已启用自动执行');
      } else {
        state.armed = false;
        setStatus('未启用');
        addLog('已关闭自动执行');
      }
      updateTrigger();
    });

    els.promptBtn.addEventListener('click', async () => {
      const ta = getTextarea();
      if (!ta) { addLog('找不到输入框'); return; }
      setNativeValue(ta, PROTOCOL_PROMPT);
      ta.focus();
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (_) {}
      state.armed = false;
      setStatus('提示词已填入，在末尾写上任务后发送');
      addLog('已填入启动提示词');
      setPanelOpen(false);
    });

    els.stopBtn.addEventListener('click', () => {
      state.runId += 1;
      cancelActiveRequest();
      state.armed = false;
      state.busy = false;
      state.steps = 0;
      markRuntimeCancelled();
      setStatus('已手动停止');
      addLog('手动停止');
      if (confirmResolver) { const r = confirmResolver; confirmResolver = null; els.overlay.classList.remove('show'); r(false); }
    });

    els.allowBtn.addEventListener('click', () => closeConfirm(true));
    els.denyBtn.addEventListener('click', () => closeConfirm(false));
    ensurePageStyle();
    renderEnabled();
    ensureTrigger();
  }

  // ---------- composer trigger button + popover positioning ----------
  function getToggleCluster() {
    const composer = getComposer();
    if (!composer) return null;
    const toggle = composer.querySelector('.ds-toggle-button');
    if (toggle && toggle.parentElement) return toggle.parentElement;
    return null;
  }

  function bindTrigger(btn) {
    if (btn.dataset.freedsBound === '1') return;
    btn.dataset.freedsBound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePanel();
    });
  }

  function ensureTrigger() {
    if (!els) return;
    let btn = document.getElementById('freeds-composer-trigger');
    if (!btn) {
      const cluster = getToggleCluster();
      if (!cluster) return;
      ensurePageStyle();
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'freeds-composer-trigger';
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', 'false');
      btn.title = 'Agent Bridge';
      const dot = document.createElement('span');
      dot.className = 'freeds-trigger-dot';
      const label = document.createElement('span');
      label.className = 'freeds-trigger-label';
      label.textContent = 'Agent Bridge';
      btn.append(dot, label);
      bindTrigger(btn);
      cluster.appendChild(btn);
    } else {
      bindTrigger(btn);
    }
    els.trigger = btn;
    updateTrigger();
  }

  function updateTrigger() {
    if (!els) return;
    const btn = document.getElementById('freeds-composer-trigger');
    if (!btn) return;
    const kindCls = state.statusKind === 'run' ? 'run' : state.statusKind === 'err' ? 'err' : state.config.enabled ? 'on' : '';
    const dot = btn.querySelector('.freeds-trigger-dot');
    if (dot) dot.className = 'freeds-trigger-dot' + (kindCls ? ' ' + kindCls : '');
    btn.classList.toggle('open', !!state.panelOpen);
    btn.setAttribute('aria-expanded', String(!!state.panelOpen));
    btn.title = 'Agent Bridge · ' + (state.statusText || '未启用');
  }

  function positionPanel() {
    if (!els || !els.panel.classList.contains('show')) return;
    const panel = els.panel;
    const pw = panel.offsetWidth || 268;
    const ph = panel.offsetHeight || 200;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const trigger = document.getElementById('freeds-composer-trigger');
    const r = trigger ? trigger.getBoundingClientRect() : null;
    if (!r || (r.width === 0 && r.height === 0)) {
      panel.style.left = Math.max(8, vw - pw - 16) + 'px';
      panel.style.top = 'auto';
      panel.style.bottom = '16px';
      return;
    }
    panel.style.left = Math.max(8, Math.min(r.left, vw - pw - 8)) + 'px';
    // Prefer sitting completely above the composer box so the input stays usable.
    const composer = getComposer();
    const cr = composer ? composer.getBoundingClientRect() : null;
    const anchorTop = cr && cr.height ? Math.min(r.top, cr.top) : r.top;
    const above = anchorTop - 10;
    const below = vh - r.bottom - 10;
    if (above >= ph || above >= below) {
      // Anchor to the top edge of the trigger; grows upward as logs are added.
      panel.style.top = 'auto';
      panel.style.bottom = Math.max(8, vh - anchorTop + 10) + 'px';
      panel.style.maxHeight = Math.max(160, above) + 'px';
      panel.style.overflowY = 'auto';
    } else {
      panel.style.bottom = 'auto';
      panel.style.top = Math.max(8, r.bottom + 10) + 'px';
      panel.style.maxHeight = Math.max(160, below) + 'px';
      panel.style.overflowY = 'auto';
    }
  }

  function setPanelOpen(open) {
    ensurePanel();
    state.panelOpen = !!open;
    els.panel.classList.toggle('show', state.panelOpen);
    if (state.panelOpen) positionPanel();
    updateTrigger();
  }

  function togglePanel() {
    setPanelOpen(!state.panelOpen);
  }

  function closeConfirm(ok) {
    els.overlay.classList.remove('show');
    if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(ok); }
  }

  function confirmDangerous(command, reason) {
    ensurePanel();
    els.dangerCmd.textContent = command + (reason ? '\n\n原因: ' + reason : '');
    els.overlay.classList.add('show');
    return new Promise((resolve) => { confirmResolver = resolve; });
  }

  function renderEnabled() {
    if (!els) return;
    els.en.checked = !!state.config.enabled;
    if (!state.config.enabled) {
      state.statusKind = '';
      state.statusText = '未启用';
      els.dot.className = 'dot';
      els.status.textContent = '未启用';
    }
    updateTrigger();
  }

  function setStatus(text, kind) {
    ensurePanel();
    state.statusText = text;
    state.statusKind = kind || '';
    els.status.textContent = text;
    els.dot.className = 'dot' + (kind === 'run' ? ' run' : kind === 'err' ? ' err' : state.config.enabled ? ' on' : '');
    updateTrigger();
  }

  function addLog(text) {
    ensurePanel();
    const div = document.createElement('div');
    div.textContent = '[' + nowStr() + '] ' + truncate(text, 80);
    div.title = text;
    els.log.prepend(div);
    while (els.log.children.length > 8) els.log.removeChild(els.log.lastChild);
  }

  // ---------- DeepSeek DOM helpers ----------
  function getTextarea() {
    return document.querySelector('textarea[name="search"]') || document.querySelector('textarea');
  }

  function getComposer() {
    const ta = getTextarea();
    return (ta && ta.closest('.aaff8b8f')) || document.querySelector('.aaff8b8f');
  }

  function getItems() {
    const lists = Array.from(document.querySelectorAll('.ds-virtual-list-visible-items'));
    if (!lists.length) return [];
    // The page has multiple virtual lists (main chat + sidebar history). Prefer
    // the printable main chat list, or fall back to the largest visible list.
    let list = lists.find((l) => l.closest('.ds-virtual-list--printable'));
    if (!list) {
      list = lists.slice().sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.width * rb.height - ra.width * ra.height;
      })[0];
    }
    return list ? Array.from(list.children) : [];
  }

  function getSendButton() {
    const composer = getComposer();
    if (!composer) return null;
    const buttons = Array.from(composer.querySelectorAll('[role="button"], button'));
    return buttons.find((b) => b.className && String(b.className).includes('ds-button--circle')) || buttons[buttons.length - 1] || null;
  }

  function isGenerating() {
    const btn = getSendButton();
    if (!btn) return false;
    const cls = String(btn.className || '');
    const path = btn.querySelector('svg path');
    const d = (path && path.getAttribute('d')) || '';
    // Stop icon (rounded square) starts with this path in the current DeepSeek UI.
    if (d.startsWith('M2 4.88')) return true;
    // Fallback: send button is enabled while the textarea is empty => it is a stop button.
    const ta = getTextarea();
    if (!cls.includes('ds-button--disabled') && ta && ta.value.trim() === '') return true;
    return false;
  }

  function isAssistantItem(item) {
    return !!item.querySelector('.ds-assistant-message-main-content, .ds-markdown');
  }

  function extractAssistantText(item) {
    const container = item.querySelector('.ds-assistant-message-main-content')
      || item.querySelector('.ds-markdown')
      || item.querySelector('.ds-message');
    if (!container) return '';
    const clone = container.cloneNode(true);
    // Ignore tags shown inside code blocks (examples, documentation, etc.).
    clone.querySelectorAll('pre, code, script, style').forEach((n) => n.remove());
    return (clone.textContent || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '');
  }

  function parseCommands(text) {
    const cmds = [];
    const re = /<run_bash\s*>([\s\S]*?)<\/run_bash\s*>/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      const cmd = m[1].trim();
      if (cmd) cmds.push(cmd);
    }
    return cmds;
  }

  function setNativeValue(ta, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function fillAndSend(text) {
    const ta = getTextarea();
    if (!ta) return false;
    ta.focus();
    setNativeValue(ta, text);
    await sleep(120);
    for (let i = 0; i < 25; i++) {
      const btn = getSendButton();
      if (btn && !String(btn.className || '').includes('ds-button--disabled')) {
        btn.click();
        return true;
      }
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(100);
    }
    return false;
  }

  function formatResult(cmd, resp) {
    let body;
    if (!resp || !resp.ok) {
      body = '<error>' + String((resp && resp.error) || '未知错误') + '</error>';
      return '<run_result exit="-1">\n' + body + '\n</run_result>';
    }
    const r = resp.result || {};
    const exit = typeof r.exit_code === 'number' ? r.exit_code : -1;
    let out = String(r.stdout || '');
    let err = String(r.stderr || '');
    out = truncate(out, MAX_RESULT_CHARS);
    err = truncate(err, MAX_RESULT_CHARS);
    const sanitize = (s) => s.replace(/<\/run_result>/gi, '<\\/run_result>');
    body = '<stdout>\n' + sanitize(out) + '\n</stdout>';
    if (err.trim()) body += '\n<stderr>\n' + sanitize(err) + '\n</stderr>';
    if (r.timed_out) body += '\n<note>命令超时，进程已被终止</note>';
    if (r.truncated) body += '\n<note>输出过长，已截断</note>';
    return '<run_result exit="' + exit + '">\n' + body + '\n</run_result>';
  }

  let reqSeq = 0;

  async function bridgeExecute(payload) {
    const requestId = 'req-' + (++reqSeq) + '-' + Date.now().toString(36);
    state.activeRequestId = requestId;
    try {
      return await chrome.runtime.sendMessage({ type: 'execute', requestId, ...payload });
    } finally {
      if (state.activeRequestId === requestId) state.activeRequestId = null;
    }
  }

  function cancelActiveRequest() {
    const requestId = state.activeRequestId;
    if (!requestId) return;
    state.activeRequestId = null;
    try { chrome.runtime.sendMessage({ type: 'cancel', requestId }); } catch (_) {}
  }

  async function executeViaBridge(cmd, onConfirm) {
    let resp = await bridgeExecute({ command: cmd });
    if (resp && !resp.ok && resp.code === 'dangerous_command') {
      setStatus('等待确认危险命令…', 'run');
      addLog('危险命令待确认: ' + truncate(cmd, 50));
      if (onConfirm) onConfirm();
      const allowed = await confirmDangerous(cmd, resp.error);
      if (allowed) {
        resp = await bridgeExecute({ command: cmd, allow_dangerous: true });
      } else {
        resp = {
          ok: true,
          result: { exit_code: 126, stdout: '', stderr: 'Command denied by the user.', timed_out: false, truncated: false },
        };
        addLog('已拒绝危险命令');
      }
    }
    return resp;
  }

  // ---------- agent-style conversation rendering ----------
  const runtimeByKey = new Map();

  const PAGE_CSS = `
.freeds-tool-turn > *:not(.freeds-injected),
.freeds-protocol-turn > *:not(.freeds-injected) { display: none !important; }
.freeds-result-turn { display: none !important; }
/* DeepSeek renders a tiny scrollbar minimap by cloning chat DOM into a
   non-printable virtual list; keep our injected cards out of that clone. */
.ds-virtual-list:not(.ds-virtual-list--printable) .freeds-injected { display: none !important; }

/* Composer pill button that opens the Agent Bridge panel. */
#freeds-composer-trigger {
  all: unset;
  box-sizing: border-box;
  display: inline-flex !important;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex: none;
  height: 34px;
  padding: 0 12px;
  margin: 0 10px 0 0;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 18px;
  background: transparent;
  color: #0f1115;
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 24px;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  transition: background .15s ease, border-color .15s ease, color .15s ease;
}
#freeds-composer-trigger:hover { background: rgba(0, 0, 0, 0.04); }
#freeds-composer-trigger:focus-visible { outline: 2px solid rgba(77, 107, 254, .55); outline-offset: 1px; }
#freeds-composer-trigger.open {
  border-color: rgb(183, 200, 254);
  background: rgb(237, 243, 254);
  color: rgb(57, 100, 254);
}
#freeds-composer-trigger .freeds-trigger-dot {
  box-sizing: border-box;
  width: 8px; height: 8px; border-radius: 50%; flex: none;
  background: #9ca3af;
  transition: background .15s ease, box-shadow .15s ease;
}
#freeds-composer-trigger .freeds-trigger-dot.on { background: #22c55e; box-shadow: 0 0 0 3px rgba(34, 197, 94, .16); }
#freeds-composer-trigger .freeds-trigger-dot.run { background: #f59e0b; box-shadow: 0 0 0 3px rgba(245, 158, 11, .18); animation: freeds-trigger-pulse 1.2s ease-in-out infinite; }
#freeds-composer-trigger .freeds-trigger-dot.err { background: #ef4444; box-shadow: 0 0 0 3px rgba(239, 68, 68, .16); }
@keyframes freeds-trigger-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
:is(body.dark, html.dark) #freeds-composer-trigger { border-color: rgba(255, 255, 255, 0.12); color: rgb(249, 250, 251); }
:is(body.dark, html.dark) #freeds-composer-trigger:hover { background: rgba(255, 255, 255, 0.07); }
:is(body.dark, html.dark) #freeds-composer-trigger.open {
  border-color: rgb(72, 104, 178);
  background: rgb(40, 49, 66);
  color: rgb(103, 158, 254);
}

.freeds-injected { box-sizing: border-box; font-family: inherit; color: #26282c; }
:is(body.dark, html.dark) .freeds-injected { color: #e6e7ea; }
.freeds-tool-cards { display: flex; flex-direction: column; gap: 8px; margin: 6px 0 10px; width: 100%; }
.freeds-tool-note { color: inherit; opacity: .72; font-size: 14px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }

.freeds-card {
  border: 1px solid rgba(15, 23, 42, 0.09);
  background: rgba(15, 23, 42, 0.035);
  border-radius: 10px;
  overflow: hidden;
  color: inherit;
  transition: background .15s ease, border-color .15s ease;
}
.freeds-card:hover { background: rgba(15, 23, 42, 0.055); }
.freeds-card-head {
  display: flex; align-items: center; gap: 10px;
  padding: 9px 12px 9px 11px; cursor: pointer; user-select: none; outline: none;
}
.freeds-card-head:focus-visible { box-shadow: inset 0 0 0 2px rgba(77, 107, 254, .55); border-radius: 10px; }
.freeds-chev {
  flex: none; width: 10px; font-size: 16px; line-height: 1; opacity: .55;
  transform: rotate(0deg); transition: transform .16s ease; display: inline-flex; justify-content: center;
}
.freeds-card.open .freeds-chev { transform: rotate(90deg); }
.freeds-status-ic {
  flex: none; width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center;
  font-size: 15px; font-weight: 700; line-height: 1;
}
.freeds-status-ok { color: #16a34a; }
.freeds-status-fail, .freeds-status-denied { color: #dc2626; }
.freeds-status-running, .freeds-status-confirm, .freeds-status-timeout { color: #d97706; }
.freeds-status-pending, .freeds-status-generating, .freeds-status-cancelled { color: #8b8f98; }
:is(body.dark, html.dark) .freeds-status-ok { color: #4ade80; }
:is(body.dark, html.dark) .freeds-status-fail, :is(body.dark, html.dark) .freeds-status-denied { color: #f87171; }
:is(body.dark, html.dark) .freeds-status-running, :is(body.dark, html.dark) .freeds-status-confirm, :is(body.dark, html.dark) .freeds-status-timeout { color: #fbbf24; }
.freeds-spin {
  width: 13px; height: 13px; border-radius: 50%;
  border: 2px solid currentColor; border-top-color: transparent;
  animation: freeds-spin .8s linear infinite; display: inline-block; box-sizing: border-box;
}
@keyframes freeds-spin { to { transform: rotate(360deg); } }
.freeds-head-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.freeds-tool-name { font-size: 14px; font-weight: 600; line-height: 1.35; color: inherit; }
.freeds-cmd-preview {
  font-size: 12.5px; line-height: 1.4; color: inherit; opacity: .6;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.freeds-badge {
  flex: none; padding: 3px 9px; border-radius: 6px; font-size: 12px; font-weight: 600; line-height: 1.45;
  white-space: nowrap;
}
.freeds-badge-ok { color: #15803d; background: rgba(34, 197, 94, .16); }
.freeds-badge-fail, .freeds-badge-denied { color: #b91c1c; background: rgba(239, 68, 68, .13); }
.freeds-badge-running, .freeds-badge-confirm, .freeds-badge-timeout { color: #b45309; background: rgba(245, 158, 11, .16); }
.freeds-badge-pending, .freeds-badge-generating, .freeds-badge-cancelled { color: inherit; opacity: .65; background: rgba(127, 127, 127, .14); }
.freeds-card-body {
  display: none; padding: 2px 14px 12px 39px;
  border-top: 1px solid rgba(127, 127, 127, .14);
}
.freeds-card.open .freeds-card-body { display: block; }
.freeds-section-label { margin: 9px 0 4px; font-size: 11.5px; font-weight: 600; letter-spacing: .02em; opacity: .55; }
.freeds-pre {
  margin: 0; padding: 8px 10px; border-radius: 7px; background: rgba(127, 127, 127, .13);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word;
  max-height: 260px; overflow: auto; color: inherit;
}
.freeds-pre-err { color: #b91c1c; }
:is(body.dark, html.dark) .freeds-pre-err { color: #fca5a5; }
.freeds-muted { font-size: 12.5px; opacity: .55; padding: 2px 0; }
.freeds-meta { margin-top: 8px; font-size: 12px; opacity: .55; }

.freeds-user-task-wrap { display: flex; justify-content: flex-end; width: 100%; margin: 2px 0 6px; }
.freeds-user-task {
  max-width: 78%; background: #4d6bfe; color: #fff; padding: 9px 14px; border-radius: 14px;
  font-size: 15px; line-height: 1.55; white-space: pre-wrap; word-break: break-word;
  font-family: inherit; box-shadow: 0 1px 2px rgba(0, 0, 0, .08);
}

:is(body.dark, html.dark) .freeds-card { border-color: rgba(255, 255, 255, .09); background: rgba(255, 255, 255, .055); }
:is(body.dark, html.dark) .freeds-card:hover { background: rgba(255, 255, 255, .08); }
:is(body.dark, html.dark) .freeds-card-body { border-top-color: rgba(255, 255, 255, .09); }
:is(body.dark, html.dark) .freeds-pre { background: rgba(0, 0, 0, .28); }
:is(body.dark, html.dark) .freeds-badge-ok { color: #86efac; background: rgba(34, 197, 94, .18); }
:is(body.dark, html.dark) .freeds-badge-fail, :is(body.dark, html.dark) .freeds-badge-denied { color: #fca5a5; background: rgba(239, 68, 68, .16); }
:is(body.dark, html.dark) .freeds-badge-running, :is(body.dark, html.dark) .freeds-badge-confirm, :is(body.dark, html.dark) .freeds-badge-timeout { color: #fcd34d; background: rgba(245, 158, 11, .18); }
`;

  function ensurePageStyle() {
    if (document.getElementById('freeds-agent-bridge-style')) return;
    const style = document.createElement('style');
    style.id = 'freeds-agent-bridge-style';
    style.textContent = PAGE_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function itemKey(item, index) {
    return item.getAttribute('data-virtual-list-item-key') || ('idx-' + index);
  }

  function extractUserText(item) {
    const container = item.querySelector('.ds-collapsible-text') || item.querySelector('.ds-message') || item;
    return (container.textContent || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '');
  }

  function isUserResultItem(item) {
    if (isAssistantItem(item)) return false;
    return extractUserText(item).trim().startsWith('<run_result');
  }

  function parseResults(text) {
    const results = [];
    const re = /<run_result\b([^>]*)>([\s\S]*?)<\/run_result\s*>/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      const attrs = m[1] || '';
      const body = m[2] || '';
      const em = /exit\s*=\s*["']?(-?\d+)/i.exec(attrs);
      const exit_code = em ? parseInt(em[1], 10) : -1;
      const stdoutMatch = /<stdout\b[^>]*>([\s\S]*?)<\/stdout\s*>/i.exec(body);
      const stderrMatch = /<stderr\b[^>]*>([\s\S]*?)<\/stderr\s*>/i.exec(body);
      let stdout = stdoutMatch ? stdoutMatch[1] : '';
      let stderr = stderrMatch ? stderrMatch[1] : '';
      const notes = [];
      const noteRe = /<note\b[^>]*>([\s\S]*?)<\/note\s*>/gi;
      let nm;
      while ((nm = noteRe.exec(body)) !== null) notes.push(nm[1].trim());
      if (!stdoutMatch && !stderrMatch) {
        const errMatch = /<error\b[^>]*>([\s\S]*?)<\/error\s*>/i.exec(body);
        stderr = errMatch ? errMatch[1] : body.trim();
      }
      results.push({ exit_code, stdout, stderr, notes });
    }
    return results;
  }

  function classifyResult(r) {
    if (r && r.timed_out) return 'timeout';
    if (r && r.exit_code === 126 && /Command denied by the user/i.test(r.stderr || '')) return 'denied';
    if (r && r.exit_code === 0) return 'ok';
    return 'fail';
  }

  const STATUS_LABEL = {
    ok: '完成', fail: '失败', denied: '已拒绝', timeout: '超时',
    running: '运行中', confirm: '等待确认', pending: '待执行', generating: '生成中', cancelled: '已停止',
  };
  const STATUS_ICON = { ok: '✓', fail: '✗', denied: '⊘', timeout: '!', pending: '·', generating: '⋯', cancelled: '–' };

  function buildStatusIcon(status) {
    const ic = el('span', 'freeds-status-ic freeds-status-' + status);
    if (status === 'running' || status === 'confirm') ic.append(el('span', 'freeds-spin'));
    else ic.textContent = STATUS_ICON[status] || '·';
    return ic;
  }

  function resolveStep(data, idx) {
    const rt = data.runtime && data.runtime[idx];
    const rr = data.results && data.results[idx];
    if (rr) {
      let status = classifyResult({ exit_code: rr.exit_code, stderr: rr.stderr, timed_out: rt && rt.timed_out });
      const notes = rr.notes || [];
      if (status === 'fail' && notes.some((n) => n.includes('超时'))) status = 'timeout';
      return {
        status,
        exit_code: rr.exit_code,
        stdout: rr.stdout,
        stderr: rr.stderr,
        duration_ms: rt && typeof rt.duration_ms === 'number' ? rt.duration_ms : undefined,
        timed_out: !!((rt && rt.timed_out) || status === 'timeout'),
        notes,
      };
    }
    if (rt) {
      return {
        status: rt.status || 'pending',
        exit_code: rt.exit_code,
        stdout: rt.stdout || '',
        stderr: rt.stderr || '',
        duration_ms: rt.duration_ms,
        timed_out: !!rt.timed_out,
        notes: rt.notes || [],
      };
    }
    return { status: data.streaming ? 'generating' : 'pending', stdout: '', stderr: '' };
  }

  function buildCard(cmd, step, idx) {
    const card = el('div', 'freeds-card');
    card.dataset.idx = String(idx);

    const head = el('div', 'freeds-card-head');
    head.setAttribute('role', 'button');
    head.setAttribute('tabindex', '0');
    head.setAttribute('aria-expanded', 'false');

    const main = el('div', 'freeds-head-main');
    main.append(
      el('div', 'freeds-tool-name', 'Bash'),
      el('div', 'freeds-cmd-preview', truncate(cmd.replace(/\s+/g, ' '), 200)),
    );
    const badge = el('span', 'freeds-badge freeds-badge-' + step.status, STATUS_LABEL[step.status] || step.status);
    head.append(el('span', 'freeds-chev', '›'), buildStatusIcon(step.status), main, badge);

    const body = el('div', 'freeds-card-body');
    body.append(el('div', 'freeds-section-label', '命令'), el('pre', 'freeds-pre', cmd));

    const stdout = String(step.stdout || '').replace(/\s+$/, '');
    const stderr = String(step.stderr || '').replace(/\s+$/, '');
    if (!stdout && !stderr) {
      let emptyText = '(无输出)';
      if (step.status === 'running' || step.status === 'confirm') emptyText = '执行中…';
      else if (step.status === 'pending' || step.status === 'generating') emptyText = '等待执行…';
      body.append(el('div', 'freeds-section-label', '输出'), el('div', 'freeds-muted', emptyText));
    } else {
      if (stdout) body.append(el('div', 'freeds-section-label', '输出'), el('pre', 'freeds-pre', stdout));
      if (stderr) body.append(el('div', 'freeds-section-label', '错误输出'), el('pre', 'freeds-pre freeds-pre-err', stderr));
    }

    const metaParts = [];
    if (typeof step.exit_code === 'number') metaParts.push('exit ' + step.exit_code);
    if (typeof step.duration_ms === 'number') metaParts.push(step.duration_ms + 'ms');
    if (step.timed_out) metaParts.push('已超时终止');
    if (step.notes && step.notes.length) metaParts.push(...step.notes);
    if (metaParts.length) body.append(el('div', 'freeds-meta', metaParts.join(' · ')));

    const toggle = () => {
      const open = card.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    card.append(head, body);
    return card;
  }

  function renderToolCards(item, data) {
    const sig = JSON.stringify({
      c: data.commands, r: data.results, rt: data.runtime,
      s: data.streaming, n: data.note,
    });
    let inj = item.querySelector(':scope > .freeds-injected');
    if (inj && inj.dataset.sig === sig) return;

    const openSet = new Set();
    if (inj) inj.querySelectorAll('.freeds-card.open').forEach((c) => openSet.add(c.dataset.idx));

    const wrap = el('div', 'freeds-injected freeds-tool-cards');
    wrap.dataset.sig = sig;
    if (data.note) wrap.append(el('div', 'freeds-tool-note', data.note));

    if (!data.commands.length) {
      const card = buildCard(data.streaming ? '正在生成命令…' : '无法解析命令标签', {
        status: data.streaming ? 'generating' : 'fail',
        stdout: '', stderr: '', notes: [], exit_code: data.streaming ? undefined : -1,
      }, 0);
      wrap.append(card);
    } else {
      data.commands.forEach((cmd, idx) => {
        const step = resolveStep(data, idx);
        const card = buildCard(cmd, step, idx);
        if (openSet.has(String(idx))) {
          card.classList.add('open');
          const head = card.querySelector('.freeds-card-head');
          if (head) head.setAttribute('aria-expanded', 'true');
        }
        wrap.append(card);
      });
    }

    if (inj) inj.replaceWith(wrap);
    else item.append(wrap);
  }

  function renderUserTask(item, utext) {
    let task = utext.trim();
    const marker = '我的任务：';
    const pos = utext.lastIndexOf(marker);
    if (pos >= 0) task = utext.slice(pos + marker.length).trim() || task;
    const sig = 'task:' + task;
    const inj = item.querySelector(':scope > .freeds-injected');
    if (inj && inj.dataset.sig === sig) return;
    const wrap = el('div', 'freeds-injected freeds-user-task-wrap');
    wrap.dataset.sig = sig;
    wrap.append(el('div', 'freeds-user-task', task));
    if (inj) inj.replaceWith(wrap);
    else item.append(wrap);
  }

  function markRuntimeCancelled() {
    let changed = false;
    for (const steps of runtimeByKey.values()) {
      for (const s of steps) {
        if (s && (s.status === 'running' || s.status === 'confirm' || s.status === 'pending')) {
          s.status = 'cancelled';
          changed = true;
        }
      }
    }
    if (changed) { try { decorateConversation(); } catch (_) {} }
  }

  function setItemRole(item, role) {
    item.classList.toggle('freeds-tool-turn', role === 'tool');
    item.classList.toggle('freeds-result-turn', role === 'result');
    item.classList.toggle('freeds-protocol-turn', role === 'protocol');
    if (role !== 'tool' && role !== 'protocol') {
      const inj = item.querySelector(':scope > .freeds-injected');
      if (inj) inj.remove();
    }
  }

  function decorateConversation() {
    ensurePageStyle();
    const items = getItems();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (isAssistantItem(item)) {
        const text = extractAssistantText(item);
        // Only transform assistant messages that actually contain a tool tag.
        // Tags inside code blocks were already stripped by extractAssistantText.
        if (!/<run_bash\b/i.test(text)) {
          setItemRole(item, 'normal');
          continue;
        }
        setItemRole(item, 'tool');
        const streaming = i === items.length - 1 && isGenerating();
        const commands = parseCommands(text);
        const next = items[i + 1];
        const results = next && isUserResultItem(next) ? parseResults(extractUserText(next)) : [];
        const runtime = runtimeByKey.get(itemKey(item, i)) || null;
        const note = text
          .replace(/<run_bash\s*>[\s\S]*?<\/run_bash\s*>/gi, '')
          .replace(/<run_bash[\s\S]*$/i, '')
          .trim();
        renderToolCards(item, { commands, results, runtime, streaming, note });
      } else {
        const utext = extractUserText(item);
        if (isUserResultItem(item)) {
          setItemRole(item, 'result');
        } else if (utext.includes('【本机工具协议】')) {
          setItemRole(item, 'protocol');
          renderUserTask(item, utext);
        } else {
          setItemRole(item, 'normal');
        }
      }
    }
  }

  // ---------- state machine ----------
  function checkNavigation() {
    const path = location.pathname;
    if (path !== state.lastPath) {
      state.lastPath = path;
      state.processedKeys = new Set();
      state.armed = false;
      state.steps = 0;
      runtimeByKey.clear();
      // Navigating to a conversation URL loads history; don't treat its old
      // messages as fresh until loading settles. A real user send (captured via
      // freshSendAt) bypasses this grace period.
      state.navGraceUntil = path.startsWith('/a/chat/') ? Date.now() + 2000 : 0;
    }
  }

  async function tick() {
    checkNavigation();
    if (state.busy || !state.config.enabled) return;

    const items = getItems();
    if (!items.length) return;
    const last = items[items.length - 1];

    if (isGenerating()) return;

    if (!isAssistantItem(last)) {
      // The newest message is a user message: a new turn has started.
      const fresh = Date.now() - state.freshSendAt < 15000;
      if ((fresh || Date.now() > state.navGraceUntil) && !state.armed) {
        state.armed = true;
        state.steps = 0;
        state.processedKeys = new Set();
        setStatus('监听中：等待模型回复…', 'run');
        addLog('检测到新消息，开始监听');
      }
      return;
    }

    if (!state.armed) return;

    const key = itemKey(last, items.length - 1);
    if (state.processedKeys.has(key)) return;

    const text = extractAssistantText(last);
    if (!text.trim()) return;
    state.processedKeys.add(key);

    const commands = parseCommands(text);
    if (!commands.length) {
      state.armed = false;
      setStatus('完成：模型已结束回复');
      addLog('模型回复完成（无命令标签）');
      return;
    }

    if (state.steps >= MAX_STEPS) {
      state.armed = false;
      setStatus('已达到最大循环次数 (' + MAX_STEPS + ')，已停止', 'err');
      addLog('达到最大循环次数，停止');
      return;
    }

    state.busy = true;
    const runId = ++state.runId;
    const runtime = commands.map(() => ({ status: 'pending' }));
    runtimeByKey.set(key, runtime);
    const refreshCards = () => {
      try { decorateConversation(); } catch (_) {}
    };
    refreshCards();
    try {
      setStatus('执行 ' + commands.length + ' 条命令…', 'run');
      let resultMsg = '';
      for (let ci = 0; ci < commands.length; ci++) {
        const cmd = commands[ci];
        runtime[ci].status = 'running';
        refreshCards();
        addLog('执行: ' + truncate(cmd.replace(/\s+/g, ' '), 60));
        const resp = await executeViaBridge(cmd, () => {
          runtime[ci].status = 'confirm';
          refreshCards();
        });
        if (runId !== state.runId) return; // stopped / disabled while waiting
        const snippet = resp && resp.ok && resp.result
          ? 'exit=' + resp.result.exit_code + ' ' + (resp.result.duration_ms || 0) + 'ms'
          : '失败: ' + ((resp && resp.error) || '未知');
        addLog('结果: ' + snippet);
        if (resp && resp.ok && resp.result) {
          const r = resp.result;
          const notes = [];
          if (r.timed_out) notes.push('命令超时，进程已被终止');
          if (r.truncated) notes.push('输出过长，已截断');
          runtime[ci] = {
            status: classifyResult(r),
            exit_code: r.exit_code,
            stdout: r.stdout || '',
            stderr: r.stderr || '',
            duration_ms: r.duration_ms,
            timed_out: !!r.timed_out,
            notes,
          };
        } else {
          runtime[ci] = {
            status: 'fail',
            exit_code: -1,
            stdout: '',
            stderr: String((resp && resp.error) || '未知错误'),
            notes: [],
          };
        }
        refreshCards();
        resultMsg += formatResult(cmd, resp) + '\n';
        if (resultMsg.length > MAX_TOTAL_RESULT_CHARS) break;
      }
      if (resultMsg.length > MAX_TOTAL_RESULT_CHARS) {
        resultMsg = resultMsg.slice(0, MAX_TOTAL_RESULT_CHARS) + '\n<note>结果过多，已截断</note>';
      }
      if (runId !== state.runId) return;
      state.steps += 1;
      setStatus('回传结果并等待模型…', 'run');
      const sent = await fillAndSend(resultMsg.trim());
      if (runId !== state.runId) return;
      if (!sent) {
        state.armed = false;
        setStatus('发送结果失败，已停止', 'err');
        addLog('发送按钮不可用，无法回传结果');
      } else {
        addLog('已回传结果 (' + state.steps + '/' + MAX_STEPS + ')');
        setStatus('等待模型下一条回复…', 'run');
      }
    } catch (err) {
      state.armed = false;
      setStatus('出错，已停止: ' + truncate(String(err && err.message ? err.message : err), 60), 'err');
      addLog('错误: ' + String(err && err.message ? err.message : err));
    } finally {
      state.busy = false;
      setTimeout(safeTick, 80);
    }
  }

  async function safeTick() {
    if (state.ticking) return;
    state.ticking = true;
    try {
      checkNavigation();
      ensurePanel();
      ensureTrigger();
      if (state.panelOpen) positionPanel();
      decorateConversation();
      await tick();
    } catch (_) {}
    state.ticking = false;
  }

  // ---------- init ----------
  async function init() {
    ensurePanel();
    try {
      const stored = await chrome.storage.local.get(DEFAULTS);
      state.config = { ...DEFAULTS, ...stored };
      state.armed = false;
      state.processedKeys = new Set();
      renderEnabled();
      if (state.config.enabled) setStatus('已启用：发送消息后自动接管');
    } catch (err) {
      addLog('读取配置失败: ' + err.message);
    }

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      for (const k of Object.keys(DEFAULTS)) {
        if (k in changes) state.config[k] = changes[k].newValue !== undefined ? changes[k].newValue : DEFAULTS[k];
      }
      if (changes.enabled) {
        state.armed = false;
        state.steps = 0;
        state.processedKeys = new Set();
        state.runId += 1;
        cancelActiveRequest();
        markRuntimeCancelled();
      }
      if (els) {
        els.en.checked = !!state.config.enabled;
        if (!state.config.enabled) {
          state.statusKind = '';
          state.statusText = '未启用';
          els.dot.className = 'dot';
          els.status.textContent = '未启用';
          updateTrigger();
        } else if (!changes.enabled) {
          setStatus('已启用：发送消息后自动接管');
        }
      }
    });

    const observer = new MutationObserver(() => { safeTick(); });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    // Track real user sends (click send or press Enter) so a fresh message is
    // never swallowed by the history-navigation grace period.
    document.addEventListener('click', (e) => {
      const target = e.target;
      if (!target || !target.closest) return;
      const composer = getComposer();
      if (!composer || !composer.contains(target)) return;
      const btn = target.closest('[role="button"], button');
      if (btn && btn.className && String(btn.className).includes('ds-button--circle')) {
        state.freshSendAt = Date.now();
      }
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      const target = e.target;
      if (target && target.tagName === 'TEXTAREA' && target.closest && target.closest('.aaff8b8f')) {
        state.freshSendAt = Date.now();
      }
    }, true);

    // Close the Agent Bridge popover on outside click / Escape; keep position
    // anchored to the composer button while open.
    document.addEventListener('pointerdown', (e) => {
      if (!state.panelOpen || !els) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.includes(els.host)) return;
      const trigger = document.getElementById('freeds-composer-trigger');
      if (trigger && path.includes(trigger)) return;
      setPanelOpen(false);
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !state.panelOpen || !els) return;
      if (els.overlay.classList.contains('show')) return;
      setPanelOpen(false);
    }, true);
    window.addEventListener('resize', () => { if (state.panelOpen) positionPanel(); });
    window.addEventListener('scroll', () => { if (state.panelOpen) positionPanel(); }, true);

    setInterval(safeTick, 700);
    safeTick();
  }

  if (document.body) init();
  else window.addEventListener('DOMContentLoaded', init, { once: true });
})();
