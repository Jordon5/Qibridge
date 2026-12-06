'use strict';

const $ = id => document.getElementById(id);
const endpoint = '/api/dsh-instances';
const form = $('instance-form');
const dialog = $('instance-dialog');
const removeDialog = $('remove-dialog');
const defaultInstance = $('default-instance-panel');
const defaultConsole = $('default-console');
const checks = new Map();
let csrfToken, entries = new Map(), editing, removing;
const native = document.documentElement.getAttribute('data-native-shell') === 'android';
let tunnelOnline = !native;
let lastSessionRequest = 0, initialization = 0;
function safeWorkbenchHref(value) {
  if (typeof value !== 'string' || !value || /[\\\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search) return null;
    if (url.pathname !== '/' && !/^\/dsh\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/$/.test(url.pathname)) return null;
    if (url.hash && !url.hash.startsWith('#resume=')) return null;
    return url.href;
  } catch { return null; }
}
async function refreshLastSession() {
  const ticket = ++lastSessionRequest;
  const panel = $('last-session-panel'), link = $('last-session-link'), retry = $('last-session-retry');
  link.hidden = true; link.removeAttribute('href'); retry.hidden = false; retry.disabled = true;
  if (!tunnelOnline) { panel.hidden = true; return; }
  if (!panel.hidden) message($('last-session-status'), '正在检查上次会话…');
  try {
    const response = await fetch('/api/last-session', { cache: 'no-store', credentials: 'same-origin' });
    if (response.status === 404) {
      if (ticket === lastSessionRequest) panel.hidden = true;
      return;
    }
    const data = await response.json();
    if (ticket !== lastSessionRequest) return;
    if (!response.ok || !['none', 'ready', 'missing', 'offline'].includes(data.status)) throw new Error('probe failed');
    panel.hidden = data.status === 'none';
    if (panel.hidden) return;
    const href = safeWorkbenchHref(data.status === 'ready' ? data.href : data.workbench);
    const name = typeof data.instanceName === 'string' ? data.instanceName : '原工作台';
    if (data.status === 'ready' && href) {
      message($('last-session-status'), name);
      link.textContent = '继续上次会话'; link.href = href; link.hidden = false; retry.hidden = true;
    } else if (data.status === 'missing') {
      message($('last-session-status'), href ? `原会话已不存在 · ${name}。可打开工作台选择其他会话。` : '原实例已移除或连接已更换。请从下方选择工作台。');
      if (href) { link.textContent = '打开原工作台'; link.href = href; link.hidden = false; }
    } else {
      message($('last-session-status'), '暂时无法连接原工作台，请重试。', 'error');
      if (data.status === 'offline' && href) { link.textContent = '打开原工作台'; link.href = href; link.hidden = false; }
    }
  } catch {
    if (ticket !== lastSessionRequest) return;
    panel.hidden = false; message($('last-session-status'), '无法检查上次会话，请重试。', 'error');
  } finally { if (ticket === lastSessionRequest) retry.disabled = false; }
}
$('last-session-retry').addEventListener('click', () => void refreshLastSession());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && tunnelOnline) void refreshLastSession();
});

async function request(path = '', body) {
  if (!tunnelOnline) throw new Error('SSH 连接已断开');
  const response = await fetch(endpoint + path, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `请求失败（${response.status}）`);
  return data;
}

function message(element, text = '', kind = '') {
  element.textContent = text;
  element.dataset.kind = kind;
}

function element(tag, className, text) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (text) result.textContent = text;
  return result;
}

function action(label, handler) {
  const button = element('button', '', label);
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

function instanceCount() { return entries.size + Number(!defaultInstance.hidden); }

function render() {
  const list = $('instance-list');
  const count = $('instance-count');
  count.hidden = false;
  count.textContent = `${instanceCount()} 个实例`;
  list.replaceChildren(defaultInstance);
  for (const entry of entries.values()) {
    const row = element('li', 'row');
    const detail = element('div');
    const result = element('p', 'row-status');
    result.setAttribute('role', 'status');
    detail.append(element('strong', 'row-name', entry.name), element('div', 'row-endpoint', entry.url), result);
    const buttons = element('div', 'row-buttons');
    const open = element('a', 'open', '打开工作台');
    open.href = `/dsh/${entry.route}/`;
    if (!native) open.target = '_blank';
    open.rel = 'noopener';
    open.setAttribute('aria-label', `打开 ${entry.name} 工作台`);
    const updateStatus = () => {
      const check = checks.get(entry.route);
      test.disabled = check?.kind === 'pending';
      message(result, check?.text, check?.kind);
    };
    const test = action('测试连接', async () => {
      checks.set(entry.route, { text: '正在验证 DSH 会话接口…', kind: 'pending' });
      updateStatus();
      try {
        await request(`/${entry.id}/test`, { route: entry.route });
        if (entries.get(entry.id)?.route === entry.route) checks.set(entry.route, { text: '连接正常，已读取会话列表', kind: 'ok' });
      } catch (error) {
        if (entries.get(entry.id)?.route === entry.route) checks.set(entry.route, { text: error.message, kind: 'error' });
      }
      updateStatus();
      // A different row may have changed while this connection was being checked.
      if (!result.isConnected && entries.get(entry.id)?.route === entry.route) render();
    });
    updateStatus();
    buttons.append(open, test, action('编辑', () => edit(entry)), action('移除', () => {
      removing = entry;
      $('remove-message').textContent = `移除「${entry.name}」的连接配置？已打开的对应工作台将断开。`;
      message($('remove-status'));
      removeDialog.showModal();
    }));
    row.append(detail, buttons);
    list.append(row);
  }
}

function edit(entry) {
  editing = entry;
  form.reset();
  $('instance-heading').textContent = entry ? '编辑实例' : '添加实例';
  $('instance-name').value = entry?.name || '';
  $('instance-url').value = entry?.url || '';
  $('token-hint').textContent = entry ? '地址不变时，留空可保留已保存的令牌。更换地址时请提供对应的令牌。' : 'URL 已包含 token 时，此处可留空。';
  message($('form-status'));
  dialog.showModal();
  $('instance-name').focus();
}

function lockDialog(target, submit, cancel) {
  for (const control of target.querySelectorAll('input,button')) control.disabled = true;
  const preventCancel = event => event.preventDefault();
  target.addEventListener('cancel', preventCancel);
  return () => {
    for (const control of target.querySelectorAll('input')) control.disabled = false;
    submit.disabled = cancel.disabled = false;
    target.removeEventListener('cancel', preventCancel);
  };
}

$('add-instance').addEventListener('click', () => edit());
$('cancel-instance').addEventListener('click', () => dialog.close());
$('cancel-remove').addEventListener('click', () => removeDialog.close());
dialog.addEventListener('close', () => form.reset());
form.addEventListener('submit', async event => {
  event.preventDefault();
  const token = $('instance-token').value.trim();
  const body = {
    name: $('instance-name').value, url: $('instance-url').value.trim(),
    ...(token ? { token } : {}), ...(editing ? { route: editing.route } : {})
  };
  const unlock = lockDialog(dialog, $('save-instance'), $('cancel-instance'));
  message($('form-status'), '正在保存…');
  try {
    const entry = await request(editing ? `/${editing.id}` : '', body);
    if (editing) checks.delete(editing.route);
    entries.set(entry.id, entry);
    render();
    void refreshLastSession();
    dialog.close();
    message($('page-status'), `已保存「${entry.name}」`);
  } catch (error) { message($('form-status'), error.message, 'error'); }
  finally { unlock(); }
});

$('remove-form').addEventListener('submit', async event => {
  event.preventDefault();
  const entry = removing;
  const unlock = lockDialog(removeDialog, $('confirm-remove'), $('cancel-remove'));
  try {
    await request(`/${entry.id}/remove`, { route: entry.route });
    checks.delete(entry.route);
    entries.delete(entry.id);
    render();
    void refreshLastSession();
    removeDialog.close();
    message($('page-status'), instanceCount() ? `已移除「${entry.name}」` : '没有可打开的实例。');
  } catch (error) { message($('remove-status'), error.message, 'error'); }
  finally { unlock(); }
});

async function initialize() {
  const ticket = ++initialization;
  const status = $('page-status');
  const retry = $('instance-retry-row');
  retry.hidden = true;
  try {
    const data = await request();
    if (ticket !== initialization) return;
    csrfToken = data.csrfToken;
    entries = new Map(data.entries.map(entry => [entry.id, entry]));
    const legacy = !native && !data.defaultConsole && data.legacyConsole;
    defaultInstance.hidden = !data.defaultConsole && !legacy;
    $('default-instance-description').textContent = legacy ? '连接旧版栖桥的默认 DSH。' : '连接当前控制台使用的 DSH。';
    if (legacy) defaultConsole.href = 'http://127.0.0.1:8787/';
    $('add-instance').disabled = false;
    $('instance-list').inert = false;
    render();
    const expired = new URLSearchParams(location.search).has('expired');
    message(status, expired ? '该连接配置已更新或移除，请重新选择实例。' :
      native && data.legacyConsole ? '旧版默认工作台使用另一个控制台端口。请从连接设置连接该端口。' :
      instanceCount() ? '' : '没有可打开的实例。');
  } catch (error) {
    if (ticket !== initialization) return;
    retry.hidden = false;
    message(status, `无法读取实例：${error.message}`, 'error');
  }
}

function refreshManager() {
  void initialize();
  void refreshLastSession();
}
$('instance-retry').addEventListener('click', refreshManager);
if (native) {
  for (const link of [defaultConsole, $('last-session-link')]) link.removeAttribute('target');
  window.addEventListener('dsh-tunnel-state', event => {
    if (typeof event.detail?.online !== 'boolean') return;
    const online = event.detail.online;
    if (online !== tunnelOnline) {
      tunnelOnline = online;
      if (online) { refreshManager(); return; }
      initialization++;
      void refreshLastSession();
    }
    if (!online) {
      $('add-instance').disabled = true;
      $('instance-list').inert = true;
      $('instance-retry-row').hidden = true;
      message($('page-status'), event.detail.retrying ? '正在恢复 SSH 连接…' : 'SSH 连接已断开。请返回连接设置。');
    }
  });
} else refreshManager();
