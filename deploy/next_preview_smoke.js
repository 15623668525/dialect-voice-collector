// 采集页「松开后提示语切下一句 / 点重录切回刚录这句」隔离冒烟（V3.7 / FR-32）
// 前置：隔离实例用 deploy/sync_seed.py 造数据，默认基线 B002 含 C003 / C004 / C007 三条。
// 用法：node deploy/next_preview_smoke.js <cdpPort=9349> <base=http://127.0.0.1:18113>
const port = process.argv[2] || '9349';
const base = (process.argv[3] || 'http://127.0.0.1:18113').replace(/\/$/, '');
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
  const goto = async (u) => { await send('Page.navigate', { url: u }); await sleep(1000); };
  const down = () => ev("document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
  const up = () => ev("window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
  const snap = async () => JSON.parse(await ev(`(function(){return JSON.stringify({
    pending: !document.getElementById('decisionPanel').hidden,
    countdown: !document.getElementById('countdownBox').hidden,
    id: document.getElementById('idTag').textContent.trim(),
    dest: document.getElementById('destTag').textContent.trim(),
    text: document.getElementById('corpusText').textContent.trim(),
    status: document.getElementById('recordStatus').textContent.trim(),
    micText: document.getElementById('micBtn').textContent.trim(),
    decisionHead: document.querySelector('#decisionPanel .decision-head span') ? document.querySelector('#decisionPanel .decision-head span').textContent.trim() : '',
    audioSrc: document.getElementById('previewAudio').getAttribute('src') || '',
    done: !document.getElementById('doneCard').hidden
  })})()`));
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 120; i++) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('等待超时：' + label);
  };
  const record = async () => {
    await down();
    await waitFor("!document.getElementById('countdownBox').hidden", '进入录音中');
    await sleep(900);
    await up();
    await waitFor("!document.getElementById('decisionPanel').hidden", '进入待确认');
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 采集页准备会话，确认首句');
  await goto(base + '/');
  await ev(`(async function(){
    document.getElementById('nameInput').value='提示语预览测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(800);
  const s0 = await snap();
  assert(s0.id === 'C003' && s0.text === '去示例站怎么走。', '首句为 C003：' + s0.id + ' ' + s0.text);

  console.log('[2] 录完第一句，提示语立即切到下一句 C004');
  await record();
  const s1 = await snap();
  console.log('  ' + JSON.stringify(s1));
  assert(s1.pending, '松开后进入待确认');
  assert(s1.id === 'C004' && s1.text === '到二七广场', '提示语已切为下一句 C004：' + s1.id + ' ' + s1.text);
  assert(s1.dest === '二七广场', '目的地标签同步切为下一句：' + s1.dest);
  assert(/^blob:/.test(s1.audioSrc), '试听源仍是刚录的音频');
  assert(s1.status === '按住说话等同于点击保存+点击按住说话' && s1.decisionHead === '自动播放当前录音，不满意可以重录或跳过', '提示语说明按住=保存+录音：' + s1.status + ' / ' + s1.decisionHead);

  console.log('[3] 点「重录」切回刚录制的 C003，不落台账');
  await ev("document.getElementById('redoBtn').click()");
  await sleep(300);
  const s2 = await snap();
  assert(!s2.pending && s2.id === 'C003' && s2.text === '去示例站怎么走。', '重录后切回刚录制的 C003：' + s2.id + ' ' + s2.text);
  assert((await ledger()).length === 0, '重录不产生台账记录');

  console.log('[4] 重新录 C003 后再按住，保存的仍是 C003 而非屏幕上的 C004');
  await record();
  await down();
  await waitFor("!document.getElementById('countdownBox').hidden", '续录 C004 中');
  const s3 = await snap();
  assert(s3.id === 'C004' && !s3.pending, '续录时显示 C004 且处于录音中');
  let rows = await ledger();
  assert(rows.length === 1 && rows[0].corpus_id === 'C003', '台账落盘刚录的 C003（不是预览的 C004）');
  await sleep(900);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", 'C004 待确认');

  console.log('[5] 第二句录完，提示语切到 C007');
  const s4 = await snap();
  console.log('  ' + JSON.stringify(s4));
  assert(s4.id === 'C007' && s4.text === '示例站东广场怎么走', '提示语切到第三句 C007：' + s4.id + ' ' + s4.text);

  console.log('[6] 最后一句录完，无下一句时保留当前句并明确提示');
  await down();
  await waitFor("!document.getElementById('countdownBox').hidden", '续录 C007 中');
  rows = await ledger();
  assert(rows.length === 2 && rows.map((r) => r.corpus_id).join() === 'C003,C004', '台账两条顺序正确');
  await sleep(900);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", 'C007 待确认');
  const s5 = await snap();
  console.log('  ' + JSON.stringify(s5));
  assert(s5.id === 'C007', '末句无下一条时仍显示 C007');
  assert(s5.micText === '完成保存' && /完成保存/.test(s5.status), '末句按钮改为「完成保存」并提示收尾：' + s5.micText + ' / ' + s5.status);

  console.log('[7] 再次按住「完成保存」收尾，三条台账顺序完整');
  await down();
  await waitFor("!document.getElementById('doneCard').hidden", '本轮完成');
  const doneToast = await ev("document.getElementById('toast').textContent.trim()");
  assert(/本次基线录制完成/.test(doneToast), '收尾保存给出基线闭环提示：' + doneToast);
  await sleep(300);
  rows = await ledger();
  assert(rows.length === 3 && rows.map((r) => r.corpus_id).join() === 'C003,C004,C007', '三条台账顺序与录音一致：' + rows.map((r) => r.corpus_id).join());

  console.log('\n[通过] FR-32 提示语预览与重录回退全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
