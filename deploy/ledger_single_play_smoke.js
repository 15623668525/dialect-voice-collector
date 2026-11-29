// 录音台账「同时只有一个语料播放、只有一个暂停按钮」隔离冒烟（FR-38 / V3.13）
// 用法：node deploy/ledger_single_play_smoke.js <cdpPort> <base>
//   cdpPort = 9362，base = http://127.0.0.1:18128
const port = process.argv[2] || '9362';
const base = (process.argv[3] || 'http://127.0.0.1:18128').replace(/\/$/, '');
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
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin(i * 0.08)), 44 + i * 2);
  return b;
}

async function main() {
  console.log('[1] 构造台账数据：1 会话 3 条录音');
  const s = await api('POST', '/api/sessions', { name: '单曲播放测试员', language: '河南话', baseline_id: 'B001' });
  assert(s.status >= 200 && s.status < 300 && s.data.session, '创建会话');
  const sid = s.data.session.id;
  for (const cid of ['C001', 'C002', 'C007']) {
    const r = await api('POST', '/api/records', wav(800), {
      'Content-Type': 'audio/wav', 'X-Session-Id': sid, 'X-Corpus-Id': cid, 'X-Duration-Ms': '800',
    });
    assert(r.status >= 200 && r.status < 300, '录音 ' + cid);
  }
  const led = await api('GET', '/api/ledger');
  assert(led.data.total === 3, '台账共 3 条（实际 ' + led.data.total + '）');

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
  assert(await ev("document.querySelectorAll('#tbody tr.ledger-row').length") === 3, '台账渲染 3 行');

  console.log('[3] 拦截 Audio.play/pause 记录声音通道');
  await ev(`(function(){
    window.__audioEvents = [];
    var ids = new WeakMap(), seq = 0;
    var op = HTMLMediaElement.prototype.play, pa = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.play = function(){
      if(!ids.has(this)) ids.set(this, ++seq);
      window.__audioEvents.push({op:'play', id:ids.get(this)});
      return op.apply(this, arguments);
    };
    HTMLMediaElement.prototype.pause = function(){
      if(ids.has(this)) window.__audioEvents.push({op:'pause', id:ids.get(this)});
      return pa.apply(this, arguments);
    };
  })()`);

  // 快照：按钮文本 / playing 类 / aria / 内部状态 / 声音通道在播数量
  const snap = async () => JSON.parse(await ev(`(function(){
    var btns = [].slice.call(document.querySelectorAll('#tbody .play-btn'));
    var evs = window.__audioEvents || [];
    var live = {};
    evs.forEach(function(e){ live[e.id] = (e.op === 'play'); });
    var sounding = Object.keys(live).filter(function(k){ return live[k]; }).length;
    return JSON.stringify({
      labels: btns.map(function(b){ return b.textContent.trim(); }),
      playingCls: btns.filter(function(b){ return b.classList.contains('playing'); }).length,
      ariaTrue: btns.filter(function(b){ return b.getAttribute('aria-pressed') === 'true'; }).length,
      isPlaying: (typeof isPlaying !== 'undefined') ? isPlaying : null,
      activeIdx: (typeof activePlayBtn !== 'undefined' && activePlayBtn) ? activePlayBtn.getAttribute('data-idx') : null,
      sounding: sounding,
      events: evs.slice()
    });
  })()`));
  const clickIdx = async (i) => {
    await ev(`(function(){var b=document.querySelectorAll('#tbody .play-btn')[${i}]; b.click();})()`);
    await sleep(180);
  };
  const checkOnly = async (s, expectIdx, label) => {
    console.log('  ' + label + ' → ' + JSON.stringify({labels:s.labels, playingCls:s.playingCls, sounding:s.sounding}));
    assert(s.playingCls === (expectIdx === null ? 0 : 1), label + '：playing 按钮数 = ' + (expectIdx === null ? 0 : 1));
    assert(s.ariaTrue === (expectIdx === null ? 0 : 1), label + '：aria-pressed=true 数 = ' + (expectIdx === null ? 0 : 1));
    assert(s.sounding <= 1, label + '：同时发声通道 <= 1（实际 ' + s.sounding + '）');
    s.labels.forEach((t, i) => {
      assert(t === (i === expectIdx ? '暂停' : '播放'), label + '：第 ' + (i + 1) + ' 个按钮文案 = ' + (i === expectIdx ? '暂停' : '播放'));
    });
  };

  console.log('[4] 初始态：全部为「播放」');
  await checkOnly(await snap(), null, '初始');

  console.log('[5] 点第 1 条播放');
  await clickIdx(0);
  await checkOnly(await snap(), 0, '点第1条');

  console.log('[6] 点第 2 条：第 1 条须复位为「播放」，仅第 2 条为「暂停」');
  const beforeSwitch = await snap();
  await clickIdx(1);
  const afterSwitch = await snap();
  await checkOnly(afterSwitch, 1, '点第2条');
  assert(afterSwitch.events.some((e) => e.op === 'pause' && beforeSwitch.events.filter((x) => x.op === 'play').some((p) => p.id === e.id)),
    '切换时上一条音频被 pause（声音被切掉）');

  console.log('[7] 点第 2 条暂停：全部回到「播放」');
  await clickIdx(1);
  await checkOnly(await snap(), null, '暂停第2条');

  console.log('[8] 再点第 2 条恢复播放：仅第 2 条为「暂停」');
  await clickIdx(1);
  await checkOnly(await snap(), 1, '恢复第2条');

  console.log('[9] 点第 3 条：第 2 条复位，仅第 3 条为「暂停」');
  await clickIdx(2);
  await checkOnly(await snap(), 2, '点第3条');

  console.log('[10] 播放中切换会话筛选触发 render()：全部复位为「播放」');
  await ev(`(function(){var s=document.getElementById('sessionFilter');s.value='${sid}';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await sleep(300);
  const afterRender = await snap();
  await checkOnly(afterRender, null, '筛选重渲染');
  assert(afterRender.sounding <= 1, '重渲染后声音通道 <= 1');

  console.log('\n[通过] FR-38 台账单曲播放全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
