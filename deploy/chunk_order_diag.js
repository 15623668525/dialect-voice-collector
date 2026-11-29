// chunks 入列时序诊断：hook ScriptProcessor 的 onaudioprocess，记录每帧写入时的 phase / 时间 / RMS
// 用法: node deploy/chunk_order_diag.js <cdpPort> <baseUrl>
const WebSocket = globalThis.WebSocket; // Node 22 内置
const port = process.argv[2] || '9400';
const base = process.argv[3] || 'http://127.0.0.1:18160';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page' && p.url.includes(base.replace(/^http:\/\//, '')));
  if (!page) throw new Error('找不到目标页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0; const pend = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails));
    return m.result?.result?.value;
  };

  await send('Page.enable'); await send('Runtime.enable');
  await ev(`localStorage.clear();location.href='${base}/';`);
  await sleep(1200);

  console.log('[setup] 保存会话信息');
  await ev(`(function(){
    document.getElementById('nameInput').value='时序诊断员';
    document.getElementById('langInput').value='河南话';
    document.getElementById('saveSessionBtn').click();
  })()`);
  await sleep(1500);

  // 注入 hook：在每次 attachProcessor 创建 processor 时，包裹其 onaudioprocess setter
  console.log('[setup] 注入 onaudioprocess 记录器');
  await ev(`(function(){
    window.__frameLog = [];
    window.__segSeq = 0;
    const origCreate = state.ctx.createScriptProcessor.bind(state.ctx);
    // 直接 hook 全局：定时轮询 state.processor 并包裹其回调
    window.__hookTimer = setInterval(function(){
      const p = state.processor;
      if (p && !p.__wrapped) {
        p.__wrapped = true;
        const orig = p.onaudioprocess;
        p.onaudioprocess = function(e){
          const d = e.inputBuffer.getChannelData(0);
          let s = 0; for (let i=0;i<d.length;i++) s += d[i]*d[i];
          const rms = Math.sqrt(s/d.length);
          window.__frameLog.push({
            t: Math.round(performance.now()),
            phase: state.phase,
            sampleIdx: window.__segSeq++,
            rms: Math.round(rms*10000)/10000,
            chunkLenBefore: state.chunks ? state.chunks.length : -1
          });
          if (orig) orig.call(this, e);
        };
      }
    }, 2);
  })()`);

  const hold = async (ms) => {
    await ev(`(function(){
      const b=document.getElementById('micBtn');
      b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:77,isPrimary:true}));
    })()`);
    await sleep(ms);
    await ev(`window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:77,isPrimary:true}))`);
  };

  console.log('[record] 第一段 1800ms');
  await hold(1800);
  await sleep(600);
  console.log('[record] 第二段（续录）1800ms');
  await hold(1800);
  await sleep(800);

  const log = await ev(`window.__frameLog`);
  console.log('[result] 总帧数:', log.length);
  // 按 phase 分组，统计每段前 5 帧
  let segment = 0; let prevPhase = '';
  const groups = [];
  for (const f of log) {
    if (f.phase !== prevPhase && (f.phase === 'recording' || prevPhase === 'recording')) {
      if (prevPhase === 'recording') segment++;
    }
    if (f.phase !== prevPhase) prevPhase = f.phase;
    (groups[segment] = groups[segment] || []).push(f);
  }
  for (let g = 0; g < groups.length; g++) {
    const arr = groups[g].filter((f) => f.phase === 'recording');
    if (!arr.length) continue;
    console.log(`  录音段${g+1}: ${arr.length}帧, 起始t=${arr[0].t}, 前6帧RMS=[${arr.slice(0,6).map(f=>f.rms).join(', ')}], chunkLenBefore=[${arr.slice(0,6).map(f=>f.chunkLenBefore).join(',')}]`);
  }
  require('fs').writeFileSync('.tmp_chunkdiag/frame_log.json', JSON.stringify(log));
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
