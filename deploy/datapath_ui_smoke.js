// 数据路径模块 UI 冒烟：后台页面加载占用、改配额高亮、模块首页卡片
// 用法：node deploy/datapath_ui_smoke.js <cdpPort> <base>
const port = process.argv[2] || '9344';
const base = (process.argv[3] || 'http://127.0.0.1:18110').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }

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

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 登录后台');
  await goto(base + '/admin');
  await ev(`(function(){document.getElementById('loginUser').value='admin';document.getElementById('loginPass').value='admin';document.getElementById('loginBtn').click()})()`);
  await sleep(700);
  const logged = await ev("!document.getElementById('adminPanel').hidden");
  assert(logged, '后台登录成功');

  console.log('[2] 模块首页出现「数据路径」卡片');
  const card = await ev("!!document.getElementById('goDatapathBtn') && document.getElementById('goDatapathBtn').textContent.includes('数据路径')");
  assert(card, '首页存在数据路径模块卡片');
  const hpTag = await ev("document.getElementById('homeDatapathTag').textContent.trim()");
  assert(/%/.test(hpTag), '首页卡片显示占用比例：' + hpTag);

  console.log('[3] 进入数据路径模块');
  await ev("document.getElementById('goDatapathBtn').click()");
  await sleep(600);
  const view = await ev("!document.getElementById('datapathView').hidden");
  assert(view, '数据路径视图可见');
  const st = await ev(`JSON.stringify({
    root: document.getElementById('dpRootInput').value,
    quota: document.getElementById('dpQuotaInput').value,
    warn: document.getElementById('dpWarnInput').value,
    used: document.getElementById('dpUsedText').textContent.trim(),
    ratio: document.getElementById('dpRatioTag').textContent.trim(),
    rows: document.getElementById('dpBreakdown').querySelectorAll('tr').length,
    alert: document.getElementById('dpAlert').textContent.trim(),
    trackW: document.getElementById('dpTrackFill').style.width
  })`);
  const s = JSON.parse(st);
  console.log('  状态：', st);
  assert(s.rows === 5, '占用明细 5 行（语料/台账/音频/日志/其它）');
  assert(/\d/.test(s.used), '已用空间已显示：' + s.used);
  assert(/%/.test(s.ratio), '配额比例已显示：' + s.ratio);

  console.log('[4] 改配额触发超限高亮');
  await ev(`(function(){document.getElementById('dpQuotaInput').value='0.000001';document.getElementById('dpWarnInput').value='50';document.getElementById('dpSaveBtn').click()})()`);
  await sleep(800);
  const over = await ev(`JSON.stringify({
    alert: document.getElementById('dpAlert').textContent.trim(),
    danger: document.getElementById('dpTrack').classList.contains('danger'),
    msg: document.getElementById('dpMsg').textContent.trim()
  })`);
  const o = JSON.parse(over);
  console.log('  超限：', over);
  assert(o.danger, '进度条进入 danger 高亮态');
  assert(/超过报警比例/.test(o.alert), '显示超限警示文案');
  assert(/保存/.test(o.msg) || /迁移/.test(o.msg), '保存反馈正常：' + o.msg);

  console.log('[5] 恢复默认配额');
  await ev(`(function(){document.getElementById('dpQuotaInput').value='1';document.getElementById('dpSaveBtn').click()})()`);
  await sleep(700);
  const restored = await ev("document.getElementById('dpTrack').classList.contains('danger')");
  assert(!restored, '恢复 1G 后不再高亮');

  console.log('\n[通过] 数据路径模块 UI 全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.stack || e); process.exit(1); });
