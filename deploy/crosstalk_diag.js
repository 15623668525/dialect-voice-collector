// 串音 / 尾丢诊断：用带频率标记的假麦克风，连续录两段并导出 PCM 分析。
// 用法：node deploy/crosstalk_diag.js <cdpPort=9390> <base=http://127.0.0.1:18150>
// 假音频：0-2s 440Hz / 2-3s 静音 / 3-5s 1320Hz / 5-6s 静音，循环播放。
const fs = require('fs');
const port = process.argv[2] || '9390';
const base = (process.argv[3] || 'http://127.0.0.1:18150').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page' && p.url.includes('18150')) || pages.find((p) => p.type === 'page');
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
    for (let i = 0; i < 300; i++) { if (await ev(expr)) return true; await sleep(20); }
    throw new Error('等待超时：' + label);
  };

  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: base + '/' }); await sleep(800);
  // 清理上次诊断残留的会话/进度；固定选 B003（2 条语料）确保录完非末句
  await ev(`localStorage.removeItem('corpus_collector_session');localStorage.setItem('corpus_collector_baseline','B003');location.reload();`);
  await sleep(1200);

  console.log('[setup] 保存会话并预热麦克风');
  await ev(`(async function(){
    var name='串音诊断员'+Date.now();
    document.getElementById('nameInput').value=name;
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await waitFor("!!(state.stream && state.ctx && state.ctx.state==='running')", '麦克风预热');

  // 录制一段 holdMs 毫秒，返回 PCM 采样数组（Float32）与元信息
  const recordOnce = (holdMs) => ev(`(async function(){
    var t0 = performance.now();
    document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    while (state.phase !== 'recording') { await new Promise(r=>setTimeout(r,5)); if (performance.now()-t0>6000) return {error:'start timeout',phase:state.phase}; }
    var t1 = performance.now();
    await new Promise(r=>setTimeout(r,${holdMs}));
    var t2 = performance.now();
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
    for (var i=0;i<300 && state.phase!=='pending';i++) await new Promise(r=>setTimeout(r,5));
    var total=0; for (var j=0;j<state.chunks.length;j++) total += state.chunks[j].length;
    var pcm=[]; for (var j=0;j<state.chunks.length;j++){ var c=state.chunks[j]; for (var k=0;k<c.length;k++) pcm.push(Math.round(c[k]*10000)/10000); }
    return {
      startDelayMs: Math.round(t1-t0), holdMs: Math.round(t2-t1), durationMs: state.durationMs,
      sourceRate: state.sourceRate, chunkCount: state.chunks.length,
      capturedMs: Math.round(total/state.sourceRate*1000), pcm: pcm,
      previewCorpusId: state.previewCorpusId
    };
  })()`).then((r) => { console.log('  meta: ' + JSON.stringify({ ...r, pcm: r.pcm ? `[${r.pcm.length} samples]` : undefined })); return r; });

  console.log('[1] 录第一段 2000ms');
  const seg1 = await recordOnce(2000);
  if (seg1.error) throw new Error('第一段录音失败: ' + JSON.stringify(seg1));
  fs.writeFileSync('.tmp_crosstalk/seg1.json', JSON.stringify(seg1));

  console.log('[2] 按住续录第二段 2000ms（pending 态按住 = 保存上一条并立即开录）');
  const seg2 = await recordOnce(2000);
  if (seg2.error) throw new Error('第二段录音失败: ' + JSON.stringify(seg2));
  fs.writeFileSync('.tmp_crosstalk/seg2.json', JSON.stringify(seg2));

  console.log('[3] 保存第二段');
  await ev(`(async function(){ const r = await window.saveRecord(); return r; })()`);

  console.log('\nPCM 已导出到 .tmp_crosstalk/seg1.json 与 seg2.json');
  ws.close();
}
main().catch((e) => { console.error('诊断失败: ' + e.message); process.exit(1); });
