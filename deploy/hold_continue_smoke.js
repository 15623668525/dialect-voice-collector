// 采集页「松开后直接按住续录 = 保存并继续」隔离冒烟（FR-31 / V3.6）
// 用法：node deploy/hold_continue_smoke.js <cdpPort> <base>
const port = process.argv[2] || '9348';
const base = (process.argv[3] || 'http://127.0.0.1:18112').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }

async function ledger() {
  const r = await fetch(base + '/api/ledger');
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
    micDisabled: document.getElementById('micBtn').disabled,
    micText: document.getElementById('micBtn').textContent.trim(),
    status: document.getElementById('recordStatus').textContent.trim(),
    progress: document.getElementById('progressText').textContent.trim(),
    id: document.getElementById('idTag').textContent.trim(),
    audioPaused: document.getElementById('previewAudio').paused,
    done: !document.getElementById('doneCard').hidden,
    // FR-40 起 id=saveBtn 是显式「保存」按钮；旧断言针对的「保存并继续」按钮不应回归
    saveContinueBtn: Array.from(document.querySelectorAll('button')).some(function(b){return b.textContent.trim()==='保存并继续'}),
    decisionBtns: Array.from(document.querySelectorAll('.decision-btns button')).map(function(b){return b.textContent.trim()})
  })})()`));
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 100; i++) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('等待超时：' + label);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 采集页准备会话');
  await goto(base + '/');
  await ev(`(async function(){
    document.getElementById('nameInput').value='续录测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(800);
  const s0 = await snap();
  assert(s0.micText === '按住说话' && !s0.micDisabled, '保存信息后麦克风可用：' + s0.micText);
  const firstId = s0.id;

  console.log('[2] 第一次录音，松开进入待确认');
  await down();
  await sleep(1000);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '进入待确认');
  const s1 = await snap();
  console.log('  ' + JSON.stringify(s1));
  assert(!s1.saveContinueBtn, '「保存并继续」按钮仍未回归（新增的是「保存」按钮）');
  assert(s1.decisionBtns.join() === '保存,重录,跳过', '决策区为 保存 / 重录 / 跳过：' + s1.decisionBtns.join());
  assert(!s1.micDisabled, '待确认态麦克风已开放');
  assert(s1.micText === '按住说话', '麦克风文案统一为按住说话：' + s1.micText);
  assert(!s1.audioPaused, '松开后仍在自动试听');
  assert(s1.status === '按住说话等同于点击保存+点击按住说话', '状态文案说明按住=保存+录音：' + s1.status);

  console.log('[3] 再次按住麦克风 = 保存并继续，并立刻开始下一条');
  await down();
  await waitFor("!document.getElementById('countdownBox').hidden", '续录进入录音中');
  const s2 = await snap();
  console.log('  ' + JSON.stringify(s2));
  assert(!s2.pending && s2.countdown, '进入新一条的录音中状态');
  assert(s2.id !== firstId, '已切换到下一条语料：' + firstId + ' → ' + s2.id);
  assert(/已录 1/.test(s2.progress), '进度显示已录 1：' + s2.progress);
  let rows = await ledger();
  assert(rows.length === 1 && rows[0].corpus_id === firstId, '台账已落盘第一条 ' + firstId);
  await sleep(900);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '第二条待确认');
  const s3 = await snap();
  assert(!s3.micDisabled && s3.micText === '按住说话', '第二条松开后麦克风同样开放');

  console.log('[4] 再续录一次，第二条落盘并开始第三条');
  await down();
  await waitFor("!document.getElementById('countdownBox').hidden", '第三条录音中');
  rows = await ledger();
  assert(rows.length === 2 && rows.map((r) => r.corpus_id).join() === firstId + ',' + s2.id, '台账两条均为真人录音且顺序正确');
  await sleep(900);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '第三条待确认');

  console.log('[5] 保存失败时保持待确认，不误开新录音');
  await ev(`(function(){window.__origApi=window.api;window.api=function(u,o){if(u==='/api/records')return Promise.reject(new Error('模拟保存失败'));return window.__origApi(u,o)}})()`);
  await down();
  await sleep(700);
  const s4 = await snap();
  console.log('  ' + JSON.stringify(s4));
  assert(s4.pending && !s4.countdown, '保存失败后仍停留在待确认，未开始新录音');
  assert(!s4.micDisabled, '保存失败后麦克风仍可用以便重试');
  assert((await ledger()).length === 2, '保存失败未写入台账');
  await ev("window.api=window.__origApi");

  console.log('[6] 重录 / 跳过仍可用');
  await ev("document.getElementById('redoBtn').click()");
  await sleep(300);
  const s5 = await snap();
  assert(!s5.pending && s5.micText === '按住说话', '重录后回到待录态：' + s5.micText);
  assert((await ledger()).length === 2, '重录不产生台账记录');
  await down();
  await sleep(900);
  await up();
  await waitFor("!document.getElementById('decisionPanel').hidden", '重录后再次待确认');
  await ev("document.getElementById('skipBtn').click()");
  await sleep(700);
  const s6 = await snap();
  console.log('  ' + JSON.stringify(s6));
  assert(s6.done, '三条处理完进入完成页');
  rows = await ledger();
  assert(rows.length === 3 && rows.filter((r) => r.type === 'skip').length === 1, '台账 2 录 + 1 跳，跳过仍可用');
  assert(/已录 2 · 跳过 1/.test(s6.progress), '进度正确：' + s6.progress);

  console.log('\n[通过] FR-31 按住续录全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
