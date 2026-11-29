// 采集页「按住麦克风时版面/按钮不下移」隔离冒烟（V3.8 / FR-33 / DEF-023）
// 前置：隔离实例用 deploy/sync_seed.py 造数据，默认基线 B002 含 C003 / C004 / C007 三条。
// 用法：node deploy/mic_no_shift_smoke.js <cdpPort=9355> <base=http://127.0.0.1:18120>
const port = process.argv[2] || '9355';
const base = (process.argv[3] || 'http://127.0.0.1:18120').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }

async function ledger() {
  const token = process.env.ADMIN_TOKEN || '';
  const r = await fetch(base + '/api/ledger', { headers: token ? { 'X-Admin-Token': token } : {} });
  return (await r.json()).rows || [];
}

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
  const down = () => ev("document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
  const up = () => ev("window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
  const snap = async () => JSON.parse(await ev(`(function(){
    var b=document.getElementById('micBtn'), p=document.getElementById('decisionPanel'), r=b.getBoundingClientRect();
    return JSON.stringify({
      top:Math.round(r.top*10)/10, scrollY:Math.round(window.scrollY),
      docTop:Math.round((r.top+window.scrollY)*10)/10, sh:document.documentElement.scrollHeight,
      decHidden:p.hidden, placeholder:p.classList.contains('decision-placeholder'),
      pending:!p.hidden, mic:b.textContent.trim(), countdown:!document.getElementById('countdownBox').hidden
    });
  })()`));
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 120; i++) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('等待超时：' + label);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  // V3.9 版面压缩后页面更短，用 600px 高度保留 250px 的真实滚动余量
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 600, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 准备会话与滚动位置');
  await send('Page.navigate', { url: base + '/' }); await sleep(1200);
  await ev(`(async function(){
    document.getElementById('nameInput').value='按钮位移测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(700);
  const idle = await snap();
  assert(!idle.mic.includes('继续'), '初始为待录态：' + idle.mic);

  // 录完第一句，进入待确认态（此时决策区真实显示，页面较高）
  await down(); await waitFor("!document.getElementById('countdownBox').hidden", '首次录音中');
  await sleep(900); await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '首次待确认');
  await ev('window.scrollTo(0, 250)'); await sleep(150);
  const base1 = await snap();
  console.log('  按下前：' + JSON.stringify(base1));
  assert(base1.scrollY === 250, '页面已滚动到 250px 复现真实拇指操作位置');

  console.log('[2] 按住「按住继续下一条」：按钮坐标与滚动位置保持不变');
  await down();
  let elapsed = 0;
  for (const t of [40, 120, 300, 600]) {
    await sleep(t - elapsed); elapsed = t;
    const s = await snap();
    console.log('  +' + t + 'ms：' + JSON.stringify(s));
    assert(Math.abs(s.top - base1.top) <= 1, '+' + t + 'ms 按钮视口坐标未下移：' + base1.top + ' → ' + s.top);
    assert(s.scrollY === base1.scrollY, '+' + t + 'ms 页面滚动位置未被钳制：' + s.scrollY);
    assert(s.decHidden && s.placeholder, '+' + t + 'ms 决策区 hidden 语义保持，且以占位方式不可见');
  }
  await sleep(400);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '第二句待确认');
  const after1 = await snap();
  console.log('  松开后：' + JSON.stringify(after1));
  assert(Math.abs(after1.top - base1.top) <= 1, '松开后按钮坐标仍稳定：' + after1.top);
  let rows = await ledger();
  assert(rows.length === 1 && rows[0].corpus_id === 'C003', '落盘仍是刚录的 C003');

  console.log('[3] 第二轮续录仍无位移');
  await ev('window.scrollTo(0, 250)'); await sleep(150);
  const base2 = await snap();
  await down();
  await sleep(180);
  const mid2 = await snap();
  console.log('  按住中：' + JSON.stringify(mid2));
  assert(Math.abs(mid2.top - base2.top) <= 1, '第二轮按钮坐标未下移：' + base2.top + ' → ' + mid2.top);
  assert(mid2.decHidden && mid2.placeholder, '第二轮决策区同样保留占位（hidden 语义不变）');
  await sleep(800);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '第三句待确认');
  rows = await ledger();
  assert(rows.length === 2 && rows.map((r) => r.corpus_id).join() === 'C003,C004', '两条台账顺序正确');

  console.log('\n[通过] FR-33 按住麦克风按钮不下移全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
