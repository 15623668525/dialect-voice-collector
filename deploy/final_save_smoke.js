// 采集页「最后一条录完 → 完成保存 → 基线闭环」隔离冒烟（V3.14 / FR-39）
// 前置：隔离实例用 deploy/sync_seed.py 造数据，默认基线 B002 含 C003 / C004 / C007 三条。
// 用法：node deploy/final_save_smoke.js <cdpPort=9363> <base=http://127.0.0.1:18129>
const port = process.argv[2] || '9363';
const base = (process.argv[3] || 'http://127.0.0.1:18129').replace(/\/$/, '');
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
    text: document.getElementById('corpusText').textContent.trim(),
    status: document.getElementById('recordStatus').textContent.trim(),
    micText: document.getElementById('micBtn').textContent.trim(),
    micDisabled: document.getElementById('micBtn').disabled,
    previewId: document.getElementById('previewCorpusId').textContent.trim(),
    previewText: document.getElementById('previewCorpusText').textContent.trim(),
    progress: document.getElementById('progressText').textContent.trim(),
    toast: document.getElementById('toast').textContent.trim(),
    done: !document.getElementById('doneCard').hidden
  })})()`));
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 160; i++) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('等待超时：' + label);
  };
  const record = async () => {
    await down();
    await waitFor("!document.getElementById('countdownBox').hidden", '进入录音中');
    await sleep(850);
    await up();
    await waitFor("!document.getElementById('decisionPanel').hidden", '进入待确认');
  };
  const saveAndContinue = async () => {
    await down();
    await waitFor("!document.getElementById('countdownBox').hidden", '续录进入录音中');
    await sleep(850);
    await up();
    await waitFor("!document.getElementById('decisionPanel').hidden", '下一条待确认');
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 清理状态并保存会话');
  await goto(base + '/');
  await ev("localStorage.clear()");
  await goto(base + '/');
  await ev(`(async function(){
    document.getElementById('nameInput').value='闭环测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(800);
  const s0 = await snap();
  assert(s0.id === 'C003' && s0.micText === '按住说话', '首句 C003 且按钮为按住说话：' + s0.id + ' / ' + s0.micText);

  console.log('[2] 非最后一条：按钮统一为「按住说话」并说明按住=保存+录音');
  await record();
  const s1 = await snap();
  assert(s1.micText === '按住说话', '首条录完按钮为按住说话：' + s1.micText);
  assert(s1.status === '按住说话等同于点击保存+点击按住说话', '非末句提示语说明按住=保存+录音：' + s1.status);
  assert((await ledger()).length === 0, 'pending 态尚未落盘');

  console.log('[3] 续录保存 C003，进入 C004');
  await saveAndContinue();
  const s2 = await snap();
  assert(s2.id === 'C007' && s2.micText === '按住说话', 'C004 录完预览下一句 C007，仍非末句：' + s2.id + ' / ' + s2.micText);
  assert((await ledger()).length === 1, 'C003 已落盘');

  console.log('[4] 续录保存 C004，进入最后一条 C007');
  await saveAndContinue();
  const s3 = await snap();
  console.log('  ' + JSON.stringify(s3));
  assert(s3.id === 'C007', '最后一条为 C007：' + s3.id);
  assert(s3.pending && !s3.micDisabled, '最后一条录完处于待确认且按钮可用');
  assert(s3.micText === '完成保存', '末句按钮改为「完成保存」：' + s3.micText);
  assert(/完成保存/.test(s3.status) && /刷新/.test(s3.status), '提示语说明完成保存并警告刷新丢失：' + s3.status);
  assert(s3.previewId === 'C007' && /示例站东广场/.test(s3.previewText), '试听溯源仍指向刚录的 C007：' + s3.previewId + ' ' + s3.previewText);
  assert((await ledger()).length === 2, '末句仍为 pending，未提前落盘');

  console.log('[5] 按住「完成保存」：末句落盘并闭环');
  await down();
  await waitFor("!document.getElementById('doneCard').hidden", '完成卡出现');
  const s4 = await snap();
  console.log('  ' + JSON.stringify(s4));
  assert(/本次基线录制完成/.test(s4.toast), '收尾 toast 明确基线闭环：' + s4.toast);
  assert(/已录 3/.test(s4.progress) && /待录 0/.test(s4.progress), '进度归零：' + s4.progress);
  const rows = await ledger();
  assert(rows.length === 3 && rows.map((r) => r.corpus_id).join() === 'C003,C004,C007', '三条台账顺序完整：' + rows.map((r) => r.corpus_id).join());

  console.log('[6] 刷新页面：进度保持完成态，不再回到最后一条死循环');
  await goto(base + '/');
  await sleep(1000);
  const s5 = await snap();
  console.log('  ' + JSON.stringify(s5));
  assert(s5.done, '刷新后仍显示完成卡');
  assert(/已录 3/.test(s5.progress) && /待录 0/.test(s5.progress), '刷新后进度仍为 3/3：' + s5.progress);
  assert((await ledger()).length === 3, '刷新不产生重复或丢失录音');

  console.log('\n[通过] FR-39 最后一条完成保存与基线闭环全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
