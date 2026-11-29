// 录音台账「会话筛选后四项统计跟随过滤」隔离冒烟（DEF-021 / V3.5）
// 用法：node deploy/ledger_filter_smoke.js <cdpPort> <base>
//   cdpPort = 9346，base = http://127.0.0.1:18111
const port = process.argv[2] || '9346';
const base = (process.argv[3] || 'http://127.0.0.1:18111').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }
async function api(method, p, body, headers = {}) {
  const opt = { method, headers: Object.assign({}, headers) };
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) opt.body = body;
    else { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  }
  const res = await fetch(base + p, opt);
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
  return { status: res.status, data };
}
function wav(ms) {
  const R = 16000, n = Math.round(R * ms / 1000), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(R, 24); b.writeUInt32LE(R * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii'); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin(i * 0.04)), 44 + i * 2);
  return b;
}

async function main() {
  console.log('[1] 构造台账数据：会话A(2录1跳) / 会话B(1录2跳) / 会话C(0录1跳)');
  const sessions = {};
  for (const [key, name, baseline] of [
    ['A', '筛选测试甲', 'B001'], ['B', '筛选测试乙', 'B002'], ['C', '筛选测试丙', 'B003'],
  ]) {
    const r = await api('POST', '/api/sessions', { name, language: '河南话', baseline_id: baseline });
    assert(r.status >= 200 && r.status < 300 && r.data.session, '创建会话 ' + key);
    sessions[key] = r.data.session.id;
  }
  for (const cid of ['C001', 'C002']) {
    const r = await api('POST', '/api/records', wav(600), {
      'Content-Type': 'audio/wav', 'X-Session-Id': sessions.A, 'X-Corpus-Id': cid, 'X-Duration-Ms': '600',
    });
    assert(r.status >= 200 && r.status < 300, '会话A录音 ' + cid);
  }
  await api('POST', '/api/skips', { session_id: sessions.A, corpus_id: 'C003' });
  const rb = await api('POST', '/api/records', wav(600), {
    'Content-Type': 'audio/wav', 'X-Session-Id': sessions.B, 'X-Corpus-Id': 'C007', 'X-Duration-Ms': '600',
  });
  assert(rb.status >= 200 && rb.status < 300, '会话B录音 C007');
  await api('POST', '/api/skips', { session_id: sessions.B, corpus_id: 'C004' });
  await api('POST', '/api/skips', { session_id: sessions.B, corpus_id: 'C005' });
  await api('POST', '/api/skips', { session_id: sessions.C, corpus_id: 'C006' });
  const led = await api('GET', '/api/ledger');
  assert(led.data.total === 7, '台账共 7 条（实际 ' + led.data.total + '）');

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
  const snap = async () => JSON.parse(await ev(`(function(){
    var stats = {};
    document.querySelectorAll('#stats .stat').forEach(function(el){
      stats[el.querySelector('span').textContent.trim()] = Number(el.querySelector('b').textContent.trim());
    });
    return JSON.stringify({
      stats: stats,
      rows: document.querySelectorAll('#tbody tr.ledger-row').length,
      home: document.getElementById('homeLedgerCount').textContent.trim(),
      options: document.getElementById('sessionFilter').options.length
    });
  })()`));
  const check = async (label, expected) => {
    const s = await snap();
    console.log('  ' + label + ' → ' + JSON.stringify(s));
    assert(s.stats['录音条数'] === expected.rec, label + ' 录音条数 = ' + expected.rec);
    assert(s.stats['会话数'] === expected.ses, label + ' 会话数 = ' + expected.ses);
    assert(s.stats['跳过条数'] === expected.skip, label + ' 跳过条数 = ' + expected.skip);
    assert(s.stats['台账总条目'] === expected.total, label + ' 台账总条目 = ' + expected.total);
    assert(s.rows === expected.total, label + ' 表格行数与总条目一致');
  };
  const filter = async (sid) => {
    await ev(`(function(){var s=document.getElementById('sessionFilter');s.value='${sid}';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await sleep(250);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[2] 登录后台并进入台账');
  await goto(base + '/admin');
  await ev(`(function(){document.getElementById('loginUser').value='admin';document.getElementById('loginPass').value='admin';document.getElementById('loginBtn').click()})()`);
  await sleep(700);
  assert(await ev("!document.getElementById('adminPanel').hidden"), '后台登录成功');
  await ev("document.getElementById('goLedgerBtn').click()");
  await sleep(500);
  await ev("document.getElementById('loadBtn').click()");
  await sleep(600);
  assert(await ev("!document.getElementById('ledgerView').hidden"), '台账视图可见');
  const s0 = await snap();
  assert(s0.options === 4, '会话下拉含「全部会话」+ 3 个会话（实际 ' + s0.options + '）');
  assert(s0.home === '7 条台账', '首页卡片显示全局 7 条台账');

  console.log('[3] 全部会话：全局统计');
  await check('全部', { rec: 3, ses: 2, skip: 4, total: 7 });

  console.log('[4] 筛选会话A（2录1跳）');
  await filter(sessions.A);
  await check('会话A', { rec: 2, ses: 1, skip: 1, total: 3 });
  assert((await snap()).home === '7 条台账', '筛选后首页卡片仍为全局 7 条');

  console.log('[5] 筛选会话B（1录2跳）');
  await filter(sessions.B);
  await check('会话B', { rec: 1, ses: 1, skip: 2, total: 3 });

  console.log('[6] 筛选会话C（0录1跳，仅跳过）');
  await filter(sessions.C);
  await check('会话C', { rec: 0, ses: 0, skip: 1, total: 1 });

  console.log('[7] 清空筛选恢复全局');
  await filter('');
  await check('清空', { rec: 3, ses: 2, skip: 4, total: 7 });

  console.log('全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
