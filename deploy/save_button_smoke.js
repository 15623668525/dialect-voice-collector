// 决策区显式「保存」按钮隔离冒烟（V3.15 / FR-40）
// 前置：隔离实例用 deploy/sync_seed.py 造数据，默认基线 B002 含 C003 / C004 / C007 三条。
// 用法：node deploy/save_button_smoke.js <cdpPort=9365> <base=http://127.0.0.1:18136>
const port = process.argv[2] || '9365';
const base = (process.argv[3] || 'http://127.0.0.1:18136').replace(/\/$/, '');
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
  const clickSave = () => ev("document.getElementById('saveBtn').click()");
  const snap = async () => JSON.parse(await ev(`(function(){return JSON.stringify({
    pending: !document.getElementById('decisionPanel').hidden,
    countdown: !document.getElementById('countdownBox').hidden,
    id: document.getElementById('idTag').textContent.trim(),
    micText: document.getElementById('micBtn').textContent.trim(),
    micDisabled: document.getElementById('micBtn').disabled,
    status: document.getElementById('recordStatus').textContent.trim(),
    buttons: Array.from(document.querySelectorAll('.decision-btns button')).map(function(b){return b.textContent.trim()}),
    progress: document.getElementById('progressText').textContent.trim(),
    toast: document.getElementById('toast').textContent.trim(),
    done: !document.getElementById('doneCard').hidden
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
    document.getElementById('nameInput').value='保存按钮测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(800);
  await recordOnce();
  const s1 = await snap();
  console.log('  ' + JSON.stringify(s1));
  assert(s1.pending, '松开后进入待确认态');
  assert(s1.buttons.join() === '保存,重录,跳过', '决策区按钮依次为 保存 / 重录 / 跳过：' + s1.buttons.join());
  assert(s1.micText === '按住说话', '麦克风文案改为按住说话：' + s1.micText);
  assert(s1.status === '按住说话等同于点击保存+点击按住说话', '提示语说明按住=保存+录音：' + s1.status);
  assert((await ledger()).length === 0, 'pending 态尚未落盘');

  console.log('[2] 保存失败时保持待确认，不吞掉录音');
  await ev(`(function(){window.__origApi=window.api;window.api=function(u,o){if(u==='/api/records')return Promise.reject(new Error('模拟保存失败'));return window.__origApi(u,o)}})()`);
  await clickSave();
  await sleep(600);
  const s2 = await snap();
  assert(s2.pending && !s2.countdown, '保存失败后仍在待确认，未开新录音');
  assert(/保存失败/.test(s2.toast), '给出保存失败提示：' + s2.toast);
  assert((await ledger()).length === 0, '保存失败未写台账');
  await ev("window.api=window.__origApi");

  console.log('[3] 点击「保存」：落盘当前条并回到待录态（不自动开录）');
  await clickSave();
  await waitFor("document.getElementById('decisionPanel').hidden && !document.getElementById('micBtn').disabled", '保存完成并回到待录态');
  const s3 = await snap();
  console.log('  ' + JSON.stringify(s3));
  assert(!s3.pending && !s3.countdown, '保存后回到待录态，未自动开始录音');
  assert(s3.micText === '按住说话' && !s3.micDisabled, '麦克风恢复可用：' + s3.micText);
  assert(/已录 1/.test(s3.progress), '进度已录 1：' + s3.progress);
  let rows = await ledger();
  assert(rows.length === 1 && rows[0].corpus_id === 'C003', '保存按钮落盘 C003，与按住续录同源：' + rows.map((r) => r.corpus_id).join());
  assert(/可在下方回听上一条/.test(s3.toast), '提示指向新增加的上一条回听条：' + s3.toast);

  console.log('[4] 第二条同样用保存按钮落盘');
  await recordOnce();
  await clickSave();
  await waitFor("document.getElementById('decisionPanel').hidden && !document.getElementById('micBtn').disabled", '第二条保存完成');
  rows = await ledger();
  assert(rows.length === 2 && rows.map((r) => r.corpus_id).join() === 'C003,C004', '两条顺序正确：' + rows.map((r) => r.corpus_id).join());

  console.log('[5] 末条用保存按钮闭环');
  await recordOnce();
  const s4 = await snap();
  assert(s4.micText === '完成保存', '末句仍为完成保存：' + s4.micText);
  await clickSave();
  await waitFor("!document.getElementById('doneCard').hidden", '完成卡出现');
  const s5 = await snap();
  assert(/本次基线录制完成/.test(s5.toast), '末句保存给出闭环提示：' + s5.toast);
  assert(/已录 3/.test(s5.progress) && /待录 0/.test(s5.progress), '进度归零：' + s5.progress);
  rows = await ledger();
  assert(rows.length === 3 && rows.map((r) => r.corpus_id).join() === 'C003,C004,C007', '三条台账顺序完整：' + rows.map((r) => r.corpus_id).join());

  console.log('[6] 刷新后仍为完成态');
  await goto(base + '/');
  await sleep(1000);
  const s6 = await snap();
  assert(s6.done && /已录 3/.test(s6.progress), '刷新后保持完成态：' + s6.progress);
  assert((await ledger()).length === 3, '刷新不产生重复或丢失');

  console.log('\n[通过] FR-40 显式保存按钮与文案调整全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
