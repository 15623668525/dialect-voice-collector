// DEF-028 / V3.16 冒烟：验证回声消除约束 + 试听缓冲彻底清空 + 录音无回归。
// 用法：node deploy/aec_echo_smoke.js <cdpPort=9390> <base=http://127.0.0.1:18150>
const port = process.argv[2] || '9390';
const base = (process.argv[3] || 'http://127.0.0.1:18150').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }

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

  console.log('[1] 注入 getUserMedia 约束探针并重载');
  await send('Page.navigate', { url: base + '/' }); await sleep(700);
  await ev(`(function(){
    localStorage.removeItem('corpus_collector_session');
    localStorage.setItem('corpus_collector_baseline','B003');
    window.__gumConstraints = [];
    var orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function(c){ window.__gumConstraints.push(JSON.parse(JSON.stringify(c))); return orig(c); };
    return true;
  })()`);
  await send('Page.reload'); await sleep(1200);
  // reload 会清掉注入的 hook，用 addScriptToEvaluateOnNewDocument 方式重装
  console.log('  （改用新文档脚本注入，确保 reload 后仍生效）');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__gumConstraints = [];
    try {
      var orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = function(c){ window.__gumConstraints.push(JSON.parse(JSON.stringify(c))); return orig(c); };
    } catch(e) {}
  ` });
  await send('Page.reload'); await sleep(1200);

  console.log('[2] 保存会话触发麦克风预热，检查 AEC 约束');
  await ev(`(async function(){
    document.getElementById('nameInput').value='回声消除测试员'+Date.now();
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await waitFor("!!(state.stream && state.ctx && state.ctx.state==='running')", '麦克风预热');
  const constraints = await ev(`JSON.stringify(window.__gumConstraints || [])`);
  console.log('  捕获约束: ' + constraints);
  const cs = JSON.parse(constraints);
  assert(cs.length >= 1, 'getUserMedia 被调用至少一次');
  const audio = cs[cs.length - 1].audio;
  assert(audio.echoCancellation === true, 'echoCancellation 已开启（DEF-028 修复串音核心）');
  assert(audio.noiseSuppression === false, 'noiseSuppression 保持关闭以保真');
  assert(audio.autoGainControl === false, 'autoGainControl 保持关闭以保真');

  console.log('[3] 录第一段 → pending 态试听 src 应存在');
  const rec = (holdMs) => ev(`(async function(){
    var t0=performance.now();
    document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    while(state.phase!=='recording'){await new Promise(r=>setTimeout(r,5));if(performance.now()-t0>6000)return {error:'timeout'};}
    await new Promise(r=>setTimeout(r,${holdMs}));
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
    for(var i=0;i<300&&state.phase!=='pending';i++)await new Promise(r=>setTimeout(r,5));
    return {phase:state.phase, src:document.getElementById('previewAudio').getAttribute('src'), previewUrl:state.previewUrl};
  })()`);
  const seg1 = await rec(1500);
  assert(seg1.phase === 'pending', '录完进入 pending 态');
  assert(!!seg1.src && seg1.src === seg1.previewUrl, 'pending 态试听 src 指向当前 Blob');

  console.log('[4] 按住续录：saving 态试听 src 应被清空且不被 render 挂回');
  const holdContinue = await ev(`(async function(){
    var t0=performance.now();
    document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    // 在 saving 态采样（saveRecord 是异步 POST，此窗口可观察到 src 状态）
    var seenSavingSrcNonNull=false, seenSaving=false;
    while(state.phase!=='recording'){
      if(state.phase==='saving'){ seenSaving=true; if(document.getElementById('previewAudio').getAttribute('src')) seenSavingSrcNonNull=true; }
      await new Promise(r=>setTimeout(r,3));
      if(performance.now()-t0>6000) return {error:'timeout',phase:state.phase};
    }
    await new Promise(r=>setTimeout(r,1500));
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
    for(var i=0;i<300&&state.phase!=='pending';i++)await new Promise(r=>setTimeout(r,5));
    return {seenSaving:seenSaving, seenSavingSrcNonNull:seenSavingSrcNonNull, phase:state.phase};
  })()`);
  console.log('  ' + JSON.stringify(holdContinue));
  assert(!holdContinue.error, '续录进入录音态');
  assert(holdContinue.seenSaving, '观察到 saving 态（保存上一条中）');
  assert(holdContinue.seenSavingSrcNonNull === false, 'saving 态试听 src 始终为空（未挂回旧 Blob，缓冲已丢弃）');

  console.log('[5] 台账落盘与音频完整性回归');
  const rows = await (await fetch(base + '/api/ledger')).json().then((d) => d.rows || []);
  const records = rows.filter((r) => r.type === 'record');
  assert(records.length >= 1, '至少 1 条录音落盘：' + records.length);
  assert(records.every((r) => r.size_bytes > 20000), '录音 WAV 体积正常（非截断空文件）');

  console.log('\n[通过] DEF-028 回声消除与试听缓冲清空全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
