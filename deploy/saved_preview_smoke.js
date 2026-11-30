// 保存后「上一条已保存」回听条隔离冒烟（V3.18 / 方案 B）
// 前置：隔离实例用 deploy/sync_seed.py 造数据，默认基线 B002 含 C003 / C004 / C007 三条。
// 用法：node deploy/saved_preview_smoke.js <cdpPort=9366> <base=http://127.0.0.1:18137>
const port = process.argv[2] || '9366';
const base = (process.argv[3] || 'http://127.0.0.1:18137').replace(/\/$/, '');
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
  const goto = async (u) => { await send('Page.navigate', { url: u }); await sleep(1000); };
  const down = () => ev("document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1}))");
  const up = () => ev("window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1}))");
  const clickSave = () => ev("document.getElementById('saveBtn').click()");
  const clickRedo = () => ev("document.getElementById('redoBtn').click()");
  const snap = async () => JSON.parse(await ev(`(function(){return JSON.stringify({
    pending: !document.getElementById('decisionPanel').hidden,
    recording: !document.getElementById('countdownBox').hidden,
    id: document.getElementById('idTag').textContent.trim(),
    text: document.getElementById('corpusText').textContent.trim(),
    previewId: document.getElementById('previewCorpusId').textContent.trim(),
    previewText: document.getElementById('previewCorpusText').textContent.trim(),
    saved: !document.getElementById('savedPanel').hidden,
    savedId: document.getElementById('savedCorpusId').textContent.trim(),
    savedText: document.getElementById('savedText').textContent.trim(),
    savedInfo: document.getElementById('savedInfo').textContent.trim(),
    savedSrc: document.getElementById('savedAudio').getAttribute('src') || '',
    savedPaused: document.getElementById('savedAudio').paused,
    toast: document.getElementById('toast').textContent.trim(),
    progress: document.getElementById('progressText').textContent.trim()
  })})()`));
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 160; i++) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('等待超时：' + label);
  };
  const recordOnce = async () => {
    await down();
    await waitFor("!document.getElementById('countdownBox').hidden", '进入录音中');
    await sleep(850);
    await up();
    await waitFor("!document.getElementById('decisionPanel').hidden", '进入待确认');
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 准备会话，录完第一条');
  await goto(base + '/');
  await ev("localStorage.clear()");
  await goto(base + '/');
  await ev(`(async function(){
    document.getElementById('nameInput').value='回听条测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(800);
  await recordOnce();
  const s1 = await snap();
  console.log('  ' + JSON.stringify(s1));
  assert(s1.pending, '松开后进入待确认态');
  assert(!s1.saved, 'pending 态不显示上一条回听条（只显示当前 pending 试听）');
  // FR-32：pending 页展示的是下一句，刚录的那条要看 previewCorpusId/previewCorpusText
  const firstId = s1.previewId;
  const firstText = s1.previewText;

  console.log('[2] 保存后出现上一条回听条，语料与文本对应');
  await clickSave();
  await waitFor("!document.getElementById('savedPanel').hidden", '回听条出现');
  const s2 = await snap();
  console.log('  ' + JSON.stringify(s2));
  assert(!s2.pending, '保存后回到待录态');
  assert(s2.saved && s2.savedId === firstId, '回听条语料 ID 与刚保存的一致：' + s2.savedId);
  assert(s2.savedText === firstText, '回听条文本与刚保存的语料一致');
  assert(s2.savedSrc.startsWith('blob:'), '回听条 audio 指向有效 Blob URL');
  assert(s2.savedPaused, '回听条不自动播放（避免手机外放串音）');
  assert(/秒$/.test(s2.savedInfo), '回听条显示时长：' + s2.savedInfo);
  assert(/可在下方回听上一条/.test(s2.toast), '保存提示指向回听条：' + s2.toast);

  console.log('[3] 开始下一条录音时立即停播清源，不留在录音态');
  await down();
  await waitFor("!document.getElementById('countdownBox').hidden", '第二条进入录音中');
  const s3 = await snap();
  console.log('  ' + JSON.stringify(s3));
  assert(s3.recording && !s3.saved, '录音中回听条隐藏');
  assert(!s3.savedSrc, '录音中回听条 audio 源已清空：' + s3.savedSrc);
  await sleep(850);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '第二条待确认');
  assert(!(await snap()).saved, '第二条 pending 态仍不显示回听条');

  console.log('[4] 重录未保存录音后，仍可回听上一条已落盘录音');
  await clickRedo();
  await waitFor("document.getElementById('decisionPanel').hidden && !document.getElementById('savedPanel').hidden", '回到 idle 且回听条恢复');
  const s4 = await snap();
  console.log('  ' + JSON.stringify(s4));
  assert(s4.savedId === firstId && s4.savedText === firstText, '重录只丢弃未保存录音，上一条已保存快照保留');
  assert(s4.savedSrc.startsWith('blob:') && s4.savedPaused, '回听条重新挂回 Blob URL 且不自动播放');

  console.log('[5] 第二条保存后回听条切换到最新落盘录音');
  await recordOnce();
  const beforeSecondSave = await snap();
  const secondId = beforeSecondSave.previewId;
  const secondText = beforeSecondSave.previewText;
  await clickSave();
  await waitFor("!document.getElementById('savedPanel').hidden", '第二条回听条出现');
  const s5 = await snap();
  console.log('  ' + JSON.stringify(s5));
  assert(s5.savedId === secondId && s5.savedText === secondText, '回听条切换到 C004：' + s5.savedId);
  assert(s5.savedId !== firstId, '旧回听快照已被替换');
  assert(/已录 2/.test(s5.progress), '进度已录 2：' + s5.progress);

  console.log('saved_preview_smoke 全部通过');
  ws.close();
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
