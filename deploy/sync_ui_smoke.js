// 采集页「后台并行同步」UI 冒烟（V3.1）
// 验证：保存信息后立即重算待录并可录音；拷贝在后台进行；完成后进度/日志更新；无命中零打扰。
// 用法：node deploy/sync_ui_smoke.js <cdpPort=9341> <base=http://127.0.0.1:18090> <root=.tmp_sync_test>
const fs = require('fs');
const path = require('path');

const port = process.argv[2] || '9341';
const base = (process.argv[3] || 'http://127.0.0.1:18090').replace(/\/$/, '');
const root = path.resolve(process.argv[4] || '.tmp_sync_test');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RATE = 16000;
// 人为拖慢后台拷贝请求，制造「拷贝进行中」窗口，用来验证此刻仍可录音
const HOLD_SYNC_MS = 4000;

function makeWav(ms, freq) {
  const n = Math.round(RATE * ms / 1000);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(9000 * Math.sin(i * freq)), 44 + i * 2);
  return buf;
}

async function apiCall(method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method,
    headers: Object.assign(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}, headers),
    body: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok || data.ok === false) throw new Error(`${method} ${p} -> ${res.status} ${data.error || ''}`);
  return data;
}

function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
}

// 「已录 X · 同步中 Y · 跳过 Z · 待录 W」四段求和，用于校验口径自洽（应等于当前基线语料总数）
function progressSum(text) {
  return (String(text).match(/\d+/g) || []).reduce((n, v) => n + Number(v), 0);
}

async function main() {
  // 1. 准备源录音：测试员 / 河南话 / B001 已录 C001、C002（默认基线 B002 里对应 C003、C004）
  const s1 = (await apiCall('POST', '/api/sessions', { name: '测试员', language: '河南话', baseline_id: 'B001' })).session;
  await apiCall('POST', '/api/records', makeWav(400, 0.031), {
    'Content-Type': 'audio/wav', 'X-Session-Id': s1.id, 'X-Corpus-Id': 'C001', 'X-Duration-Ms': '400',
  });
  await apiCall('POST', '/api/records', makeWav(420, 0.047), {
    'Content-Type': 'audio/wav', 'X-Session-Id': s1.id, 'X-Corpus-Id': 'C002', 'X-Duration-Ms': '420',
  });

  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pages = targets.filter((t) => t.type === 'page');
  const page = pages.find((t) => t.url.includes(base.replace(/^https?:/, '').replace(/^\/*/, ''))) || pages[0];
  if (!page) throw new Error('no page target');
  if (pages.length > 1) console.log(`[warn] 检测到 ${pages.length} 个标签页，使用 ${page.url}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    // 拦截后台拷贝请求：拖住 HOLD_SYNC_MS，制造「同步中」窗口
    if (m.method === 'Fetch.requestPaused') {
      const { requestId, request } = m.params;
      const isSync = /\/sync$/.test(request.url) && request.method === 'POST';
      console.log(`  · paused ${request.method} ${request.url} sync=${isSync}`);
      if (isSync) {
        console.log(`  · 已拦截后台同步请求，挂起 ${HOLD_SYNC_MS}ms 供录制`);
        setTimeout(() => send('Fetch.continueRequest', { requestId }), HOLD_SYNC_MS);
      } else {
        send('Fetch.continueRequest', { requestId });
      }
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalJs = async (expression) => {
    const m = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.text + ' ' + (m.result.exceptionDetails.exception?.description || ''));
    return m.result?.result?.value;
  };
  const shot = async (name) => {
    const m = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const dir = path.join(__dirname, 'shots');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(m.result.data, 'base64'));
  };
  const goto = async (url) => { await send('Page.navigate', { url }); await sleep(1100); };
  const snap = async () => JSON.parse(await evalJs(`(function(){
    var b = document.getElementById('syncBanner');
    return JSON.stringify({
      banner: !b.hidden,
      bannerText: document.getElementById('syncBannerText').textContent.trim(),
      bannerErr: b.classList.contains('error'),
      retry: !document.getElementById('syncRetryBtn').hidden,
      progress: document.getElementById('progressText').textContent.trim(),
      micDisabled: document.getElementById('micBtn').disabled,
      micText: document.getElementById('micBtn').textContent.trim(),
      counter: document.getElementById('counter').textContent.trim(),
      idTag: document.getElementById('idTag').textContent.trim(),
      done: !document.getElementById('doneCard').hidden,
      toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent
    });
  })()`));

  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  // 页面级探针（不改产品代码）：记录所有 fetch 与关键状态，便于定位时序
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__net = [];
    (function(){
      var of = window.fetch;
      window.fetch = function(u, o){
        var m = (o && o.method) || 'GET';
        try { window.__net.push([Math.round(performance.now()), m, String(u).replace(location.origin, '')]); } catch(_) {}
        return of.apply(this, arguments);
      };
    })();
  ` });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const fetchResp = await send('Fetch.enable', { patterns: [{ urlPattern: '*/sync', requestStage: 'Request' }] });
  console.log('  · Fetch.enable ->', JSON.stringify(fetchResp.result || fetchResp.error));
  await send('DOMStorage.enable');
  await send('DOMStorage.clearDataForOrigin', { origin: base, storageTypes: 'local_storage' });
  await goto(`${base}/`);
  await evalJs("localStorage.clear(); sessionStorage.clear(); 'cleared'");
  await goto(`${base}/`);
  await sleep(1200);

  const label = await evalJs("document.getElementById('baselineName').textContent.trim()");
  console.log('默认语料基线 =', label);
  assert(label.includes('基线二'), '默认基线为 B002（3 条：2 条可复用 + 1 条待录）');

  const before = await snap();
  assert(!before.banner && before.progress === '已录 0 · 跳过 0 · 待录 3', '初始待录 3 条：' + before.progress);
  assert(before.counter === '3 / 3', '标题「待录语料」= 待录 3 / 共 3：' + before.counter);

  console.log('[1] 保存信息：立即重算待录，不再阻塞');
  await evalJs(`(function(){
    document.getElementById('nameInput').value='测试员';
    document.getElementById('langInput').value='河南话';
    document.getElementById('saveSessionBtn').click();
  })()`);

  // 10ms 采样，抓「拷贝进行中」的第一帧
  let s = null;
  for (let i = 0; i < 150; i++) {
    s = await snap();
    if (s.banner) break;
    await sleep(10);
  }
  console.log('同步中：', JSON.stringify(s));
  console.log('网络轨迹：', await evalJs('JSON.stringify(window.__net||[])'));
  assert(s.banner, '出现后台同步提示条');
  assert(/正在后台拷贝其它基线的已录语料 2 条/.test(s.bannerText), '文案说明后台条数：' + s.bannerText);
  assert(!s.bannerErr && !s.retry, '提示条为进行态（无错误/重试）');
  assert(!s.micDisabled, '同步进行中麦克风**未**被禁用（可直接录音）');
  assert(s.micText === '按住说话', '按钮文案保持「按住说话」：' + s.micText);
  assert(s.progress === '已录 0 · 同步中 2 · 跳过 0 · 待录 1', '待录语料即时重算：' + s.progress);
  assert(s.idTag === 'C007', '直接跳到唯一待录语料 C007（跳过同步中的两条）：' + s.idTag);
  assert(s.counter === '1 / 3', '标题「待录语料」计数 = 待录 1 / 共 3：' + s.counter);
  assert(progressSum(s.progress) === 3, '进度四段之和 = 总数 3：' + s.progress);
  await shot('sync_parallel_390.png');

  console.log('[2] 拷贝仍在进行时，立即录这条待录语料');
  await evalJs("document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
  await sleep(600);
  const rec = await snap();
  const phase = await evalJs("document.getElementById('decisionPanel').hidden ? (document.getElementById('countdownBox').hidden ? 'idle' : 'recording') : 'pending'");
  assert(phase === 'recording', '正在录音（阶段=' + phase + '）');
  assert(rec.banner, '录音时后台同步仍在进行（提示条还在）');
  assert(rec.progress.indexOf('同步中 2') >= 0, '进度显示同步中 2 条：' + rec.progress);
  await shot('sync_recording_while_copying_390.png');
  await evalJs("window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))");

  // 等录音编码完成、决策面板出现，再点保存（避免 blob 还没生成）
  let pendingReady = false;
  for (let i = 0; i < 60; i++) {
    pendingReady = await evalJs("!document.getElementById('decisionPanel').hidden");
    if (pendingReady) break;
    await sleep(50);
  }
  assert(pendingReady, '松开后进入「保存 / 重录 / 跳过」待确认状态');
  const beforeSave = await snap();
  await evalJs("document.getElementById('saveBtn').click()");

  // 等台账真正写入（以进度里的已录数变化为准）
  let saved = null;
  for (let i = 0; i < 60; i++) {
    saved = await snap();
    if (/已录 [1-9]/.test(saved.progress)) break;
    await sleep(50);
  }
  console.log('真人录音保存后：', JSON.stringify(saved));
  assert(/已录 [1-9]/.test(saved.progress), '真人录音已落库：' + saved.progress);
  assert(/待录 0/.test(saved.progress) || !saved.banner, '待录不再包含这条新录语料：' + saved.progress);
  assert(beforeSave.banner, '保存这条录音时后台同步仍未结束（证明二者并行）');

  // 待录为 0 但拷贝未完：完成卡应说明「正在后台拷贝」，不能谎称全部处理
  const doneTitle = await evalJs("document.getElementById('doneTitle').textContent.trim()");
  assert(/剩余 2 条语料正在后台拷贝/.test(doneTitle), '完成卡文案反映后台仍在拷贝：' + doneTitle);

  console.log('[3] 后台拷贝完成：进度与提示更新');
  let done = null;
  for (let i = 0; i < 120; i++) {
    done = await snap();
    if (!done.banner) break;
    await sleep(100);
  }
  assert(!done.banner, '拷贝完成后提示条自动消失');
  assert(done.progress === '已录 3 · 跳过 0 · 待录 0', '两条复用 + 一条真录 = 3 条已录：' + done.progress);
  assert(done.counter === '0 / 3', '标题计数与进度一致（待录 0 / 共 3）：' + done.counter);
  assert(done.done, '全部处理完进入「本轮语料已全部处理」');
  assert(/已复用 2 条录音/.test(done.toast), '提示已复用条数并说明已记日志：' + done.toast);
  await shot('sync_done_390.png');

  await send('Fetch.disable');

  console.log('[4] 再次进入：无待同步则零打扰');
  await goto(`${base}/`);
  await sleep(600);
  const idle = await snap();
  assert(!idle.banner, '无待同步语料时不显示提示条');
  assert(idle.progress === '已录 3 · 跳过 0 · 待录 0', '刷新后进度仍为 3 条：' + idle.progress);

  console.log('[5] 台账与操作日志可追溯');
  const ledger = await apiCall('GET', '/api/ledger');
  const synced = ledger.rows.filter((r) => r.synced);
  assert(synced.length === 2, `台账有 2 条同步记录（实际 ${synced.length}）`);
  assert(synced.every((r) => r.synced_from && r.synced_from.session_id === s1.id), '同步记录带来源会话溯源');
  const real = ledger.rows.filter((r) => !r.synced && r.corpus_id === 'C007');
  assert(real.length === 1, 'C007 为真人录音且未与同步记录混在一起');
  const oplog = await apiCall('GET', '/api/oplog');
  const syncLogs = oplog.rows.filter((r) => r.action === 'sync');
  assert(syncLogs.length === 1, `一次后台同步落 1 条日志（实际 ${syncLogs.length}）`);
  assert(syncLogs[0].corpus_count === 2, `日志记录复用 2 条（实际 ${syncLogs[0].corpus_count}）`);
  assert(/后台同步完成/.test(syncLogs[0].detail || ''), '日志说明为「后台同步完成」：' + syncLogs[0].detail);

  console.log('\nUI 冒烟全部通过（后台并行同步）。');
  ws.close();
  process.exit(0);
}

main().catch((err) => { console.error('\n失败：' + err.message); process.exit(1); });
