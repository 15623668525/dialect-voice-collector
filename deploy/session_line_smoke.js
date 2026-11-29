// 会话信息单行冒烟（V3.10 / FR-35）：取消会话 ID 复制，姓名 / 语种 / ID 同一行展示。
// 用法：node deploy/session_line_smoke.js <cdpPort=9357> <base=http://127.0.0.1:18124>
const port = process.argv[2] || '9357';
const base = (process.argv[3] || 'http://127.0.0.1:18124').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }
const near = (a, b, tol) => Math.abs(a - b) <= tol;

async function main() {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page') || pages[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => {
    const m = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.text + ' ' + (m.result.exceptionDetails.exception?.description || ''));
    return m.result?.result?.value;
  };
  const goto = async (u) => { await send('Page.navigate', { url: u }); await sleep(900); };
  const snap = () => ev(`(function(){
    var box = function(sel){ var e=document.querySelector(sel); if(!e) return null; var r=e.getBoundingClientRect(); return {top:r.top, bottom:r.bottom, h:r.height, cy:(r.top+r.bottom)/2, right:r.right}; };
    var hint=document.getElementById('sessionHint');
    var code=document.getElementById('sessionIdText');
    return JSON.stringify({
      hintText: hint.textContent.trim(),
      hintTitle: hint.getAttribute('title') || '',
      hintBox: box('#sessionHint'),
      labelBox: box('#sessionHint .hint-label'),
      nameBox: box('#sessionHint .session-name'),
      langBox: box('#sessionHint .session-lang'),
      idBox: box('#sessionIdText'),
      idText: code ? code.textContent.trim() : '',
      micBox: box('#micBtn'),
      copyBtn: !!document.getElementById('copySessionBtn'),
      oldLine: !!document.getElementById('sessionIdLine'),
      oldMini: !!document.querySelector('#sessionHint .link-mini, #sessionCard .link-mini'),
      codeCount: document.querySelectorAll('#sessionHint code').length
    });
  })()`).then(JSON.parse);
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 120; i++) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('等待超时：' + label);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 保存会话并检查服务端会话 ID');
  await goto(base + '/');
  // 连续跑多个 CDP 冒烟时 localStorage 可能残留上次会话，先清空再重载，确保从未保存态开始
  await ev("localStorage.removeItem('corpus_collector_session'); localStorage.removeItem('corpus_collector_baseline'); location.reload();");
  await sleep(1200);
  const before = await snap();
  assert(before.hintText === '保存后本次采集无需再次填写' && before.codeCount === 0, '未保存时只显示默认引导文案');
  assert(!before.copyBtn && !before.oldLine && !before.oldMini, '页面已无会话 ID 复制按钮及旧会话行');
  await ev(`(async function(){
    document.getElementById('nameInput').value='会话行测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await waitFor("!!document.getElementById('sessionIdText')", '会话 ID 展示');
  const sessions = await (await fetch(base + '/api/sessions')).json();
  const rows = sessions.items || sessions.sessions || [];
  const serverSession = rows.find((s) => s.name === '会话行测试员');
  assert(!!serverSession && !!serverSession.id, '服务端已生成会话 ID');

  console.log('[2] 姓名 / 语种 / ID 同一行，复制功能已取消');
  const s = await snap();
  assert(s.idText === serverSession.id, '页面展示的 ID 与服务端一致：' + s.idText);
  assert(s.hintText.startsWith('当前会话：会话行测试员 · 河南话 · ID ' + serverSession.id), '会话行包含姓名 / 语种 / ID：' + s.hintText);
  assert(s.hintBox.h <= 26, '会话信息只占一行：' + s.hintBox.h + 'px');
  assert(near(s.idBox.cy, s.nameBox.cy, 6) && near(s.idBox.cy, s.langBox.cy, 6), '姓名 / 语种 / ID 垂直居中同行');
  assert(s.idBox.right <= s.hintBox.right + 1, 'ID 完整显示、未被行尾裁切');
  assert(!s.copyBtn && !s.oldLine && !s.oldMini, '复制按钮与旧会话行均不存在');
  assert(s.hintTitle.includes(serverSession.id), '完整信息（含基线名）保留在 title：' + s.hintTitle);

  console.log('[3] 编辑态与保存后再次渲染仍保持单行');
  await ev("document.getElementById('editSessionBtn').click()");
  const edit = await snap();
  assert(edit.codeCount === 0 && edit.hintText === '保存后本次采集无需再次填写', '编辑态回退为引导文案、不残留 ID');
  await ev("document.getElementById('saveSessionBtn').click()");
  await sleep(300);
  const again = await snap();
  assert(again.idText === serverSession.id && again.hintBox.h <= 26, '保存后仍为同一会话 ID 且保持单行');

  console.log('[4] 360px 窄屏复核：ID 不截断、页面不增高');
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 1, mobile: true });
  await goto(base + '/');
  await ev(`(async function(){
    document.getElementById('nameInput').value='会话行测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await waitFor("!!document.getElementById('sessionIdText')", '窄屏会话 ID 展示');
  const narrow = await snap();
  assert(narrow.hintBox.h <= 26, '窄屏会话信息仍为单行：' + narrow.hintBox.h + 'px');
  assert(narrow.idText === serverSession.id && narrow.idBox.right <= narrow.hintBox.right + 1, '窄屏 ID 完整展示');
  assert(near(narrow.idBox.cy, narrow.nameBox.cy, 6), '窄屏三项仍同行');

  console.log('\n[通过] FR-35 会话信息单行展示与复制取消全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
