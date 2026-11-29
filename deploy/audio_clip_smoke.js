// 录音头尾完整性冒烟（V3.11 / DEF-025）：验证麦克风预热与采集缓冲修复。
// 用法：node deploy/audio_clip_smoke.js <cdpPort=9358> <base=http://127.0.0.1:18126>
const port = process.argv[2] || '9358';
const base = (process.argv[3] || 'http://127.0.0.1:18126').replace(/\/$/, '');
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
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text);
    return m.result?.result?.value;
  };
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 200; i++) { if (await ev(expr)) return true; await sleep(25); }
    throw new Error('等待超时：' + label);
  };

  // 按住 → 等真正开始收样本 → 持续 holdMs → 松开 → 读 PCM 样本与 WAV 头
  const recordOnce = (holdMs) => ev(`(async function(){
    var t0 = performance.now();
    document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    while (state.phase !== 'recording') { await new Promise(r=>setTimeout(r,5)); if (performance.now()-t0>5000) return JSON.stringify({error:'start timeout',phase:state.phase}); }
    var t1 = performance.now();
    await new Promise(r=>setTimeout(r,${holdMs}));
    var t2 = performance.now();
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
    for (var i=0;i<200 && state.phase!=='pending';i++) await new Promise(r=>setTimeout(r,5));
    var total=0; for (var j=0;j<state.chunks.length;j++) total += state.chunks[j].length;
    var buf = await state.blob.arrayBuffer();
    var view = new DataView(buf);
    return JSON.stringify({
      startDelayMs: Math.round(t1-t0),
      holdMs: Math.round(t2-t1),
      durationMs: state.durationMs,
      sourceRate: state.sourceRate,
      chunkCount: state.chunks.length,
      capturedMs: Math.round(total/state.sourceRate*1000),
      wavMs: Math.round(view.getUint32(40,true)/2/16000*1000),
      wavBytes: buf.byteLength,
      streamReady: !!(state.stream && state.ctx && state.ctx.state==='running'),
      processorDetached: !state.processor
    });
  })()`).then(JSON.parse);

  await send('Page.enable'); await send('Runtime.enable');
  await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: base + '/' }); await sleep(1200);

  console.log('[1] 保存会话后麦克风自动预热');
  await ev(`(async function(){document.getElementById('nameInput').value='音频完整测试员';document.getElementById('langInput').value='河南话';await window.saveSessionInfo();})()`);
  await waitFor("!!(state.stream && state.ctx && state.ctx.state==='running')", '麦克风预热完成');
  assert(await ev("state.processor === null"), '预热阶段只开流、不挂载采集 Processor');

  console.log('[2] 首次按住：头部不丢、PCM 时长与按住时长一致');
  const a = await recordOnce(2000);
  console.log('  首录：' + JSON.stringify(a));
  assert(!a.error, '首录进入录音态：' + JSON.stringify(a));
  assert(a.startDelayMs < 100, '按下到开始收样本延迟 <100ms（修复前首次约 541ms）：' + a.startDelayMs + 'ms');
  assert(a.capturedMs / a.holdMs >= 0.95, 'PCM 采样时长 ≥ 按住时长的 95%（修复前约 64%）：' + a.capturedMs + '/' + a.holdMs);
  assert(a.wavMs === a.capturedMs, 'WAV data 段时长与采集样本一致：' + a.wavMs + '/' + a.capturedMs);
  assert(a.streamReady && a.processorDetached, '松开后保留预热流、只摘掉 Processor，供下次立即开录');

  console.log('[3] 再次按住续录：上一条落盘且第二条同样完整');
  const b = await recordOnce(2000);
  console.log('  续录：' + JSON.stringify(b));
  assert(!b.error, '续录进入录音态：' + JSON.stringify(b));
  assert(b.startDelayMs < 100, '续录按下即开录：' + b.startDelayMs + 'ms');
  assert(b.capturedMs / b.holdMs >= 0.95, '续录 PCM 时长 ≥95%：' + b.capturedMs + '/' + b.holdMs);
  assert(b.wavBytes > 60000, 'WAV 体积与非截断录音相符：' + b.wavBytes + ' bytes');

  console.log('[4] 台账落盘体积与 WAV 一致');
  const rows = await (await fetch(base + '/api/ledger')).json().then((d) => d.rows || []);
  const records = rows.filter((r) => r.type === 'record');
  assert(records.length === 1, '上一条续录已落盘（当前仅 1 条已保存）：' + records.length);
  assert(Math.abs(records[0].size_bytes - b.wavBytes) < 2000, '台账 size_bytes 与重新录制的 WAV 量级一致：' + records[0].size_bytes + ' / ' + b.wavBytes);

  console.log('\n[通过] DEF-025 录音头尾完整性全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
