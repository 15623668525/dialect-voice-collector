// 采集页面精简版面冒烟（V3.9 / FR-34，V3.10 / FR-35 更新会话行断言）：六项版面与文案调整逐条断言。
// 用法：node deploy/layout_compact_smoke.js <cdpPort=9356> <base=http://127.0.0.1:18122>
const port = process.argv[2] || '9356';
const base = (process.argv[3] || 'http://127.0.0.1:18122').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }
const near = (a, b, tol) => Math.abs(a - b) <= tol;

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
  const snap = () => ev(`(function(){
    var box = function(sel){ var e=document.querySelector(sel); if(!e) return null; var r=e.getBoundingClientRect(); return {top:r.top, bottom:r.bottom, h:r.height, cy:(r.top+r.bottom)/2}; };
    var txt = function(id){ var e=document.getElementById(id); return e ? e.textContent.trim() : ''; };
    var dh = document.querySelector('#decisionPanel .decision-head span');
    return JSON.stringify({
      nameLabel: box('#sessionCard .form-row label:nth-of-type(1) .field-label'),
      nameInput: box('#nameInput'),
      langLabel: box('#sessionCard .form-row label:nth-of-type(2) .field-label'),
      langInput: box('#langInput'),
      heading: box('#sessionCard .card-head h2'),
      saveBtn: box('#saveSessionBtn'),
      editBtn: box('#editSessionBtn'),
      sessionHint: box('#sessionHint'),
      sessionId: box('#sessionIdText'),
      sessionName: box('#sessionHint .session-name'),
      sessionLang: box('#sessionHint .session-lang'),
      copyBtn: !!document.querySelector('#copySessionBtn, .session-id-line, .link-mini'),
      idTag: box('#idTag'),
      destTag: box('#destTag'),
      readHint: box('#readHint'),
      metaRowH: document.querySelector('.meta-row').getBoundingClientRect().height,
      corpusText: box('#corpusText'),
      saveText: txt('saveSessionBtn'),
      editText: txt('editSessionBtn'),
      hintText: txt('sessionHint'),
      idText: txt('sessionIdText'),
      readHintText: txt('readHint'),
      statusText: txt('recordStatus'),
      decisionText: dh ? dh.textContent.trim() : '',
      oldBtnRow: !!document.querySelector('#sessionCard .btn-row'),
      oldCorpusHint: !!document.querySelector('#corpusCard > p.hint'),
      scrollHeight: document.documentElement.scrollHeight
    });
  })()`).then(JSON.parse);
  const waitFor = async (expr, label) => {
    for (let i = 0; i < 120; i++) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('等待超时：' + label);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  console.log('[1] 采集页准备会话（390px 手机视口）');
  await goto(base + '/');
  await ev(`(async function(){
    document.getElementById('nameInput').value='布局测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(800);
  const s = await snap();
  console.log('  版面：', JSON.stringify({ scrollHeight: s.scrollHeight, sessionCardH: s.sessionHint.top - s.heading.top }));

  console.log('[2] 姓名 / 语种各自标签与输入框同一行');
  assert(near(s.nameLabel.cy, s.nameInput.cy, 6), '姓名标签与输入框垂直居中对齐：' + s.nameLabel.cy + ' / ' + s.nameInput.cy);
  assert(near(s.langLabel.cy, s.langInput.cy, 6), '语种标签与输入框垂直居中对齐：' + s.langLabel.cy + ' / ' + s.langInput.cy);
  assert(s.langInput.top - s.nameInput.top > 30, '姓名与语种各占一行、没有并排挤压：' + (s.langInput.top - s.nameInput.top));

  console.log('[3] 保存 / 编辑按钮并入「采集人信息」标题行');
  assert(near(s.saveBtn.cy, s.heading.cy, 10) && near(s.editBtn.cy, s.heading.cy, 10), '保存与编辑按钮和标题同一行');
  assert(s.saveText === '保存' && s.editText === '编辑', '按钮文案为「保存 / 编辑」：' + s.saveText + ' / ' + s.editText);
  assert(!s.oldBtnRow, '采集人信息卡片不再有单独按钮行');

  console.log('[4] 当前会话：姓名 / 语种 / ID 合并为一行，复制功能取消');
  assert(s.hintText.startsWith('当前会话：布局测试员 · 河南话 · ID ') && s.idText.length >= 10, '会话行展示姓名 + 语种 + ID：' + s.hintText);
  assert(!s.copyBtn, '会话 ID 复制按钮与旧会话行已移除');
  assert(s.sessionHint.h <= 26, '会话信息保持单行：' + s.sessionHint.h + 'px');
  assert(near(s.sessionId.cy, s.sessionName.cy, 6) && near(s.sessionId.cy, s.sessionLang.cy, 6), '姓名 / 语种 / ID 垂直居中同一行');

  console.log('[5] 朗读提示并入语料编号 / 目的地这一行');
  assert(s.readHintText === '请按下方文字自然读出，可按方言口音发挥', '提示文案已更新：' + s.readHintText);
  assert(near(s.idTag.cy, s.readHint.cy, 8) && near(s.destTag.cy, s.readHint.cy, 8), '提示与 C291 / 目的地标签同一行');
  assert(s.corpusText.top >= s.readHint.bottom, '提示语位于语料正文上方，「下方文字」指向正确');
  assert(!s.oldCorpusHint, '语料正文下方不再有独立提示行');

  console.log('[6] 录完一句后两条冗长文案已精简');
  await ev("document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
  await waitFor("!document.getElementById('countdownBox').hidden", '进入录音中');
  await sleep(900);
  await ev("window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
  await waitFor("!document.getElementById('decisionPanel').hidden", '进入待确认');
  const s2 = await snap();
  assert(s2.statusText === '按住说话等同于点击保存+点击按住说话', '录音完成提示已改为按住=保存+录音：' + s2.statusText);
  assert(s2.decisionText === '自动播放当前录音，不满意可以重录或跳过', '试听提示已精简：' + s2.decisionText);

  console.log('[7] 360px 窄屏复核，压缩后的行不再回退为多行');
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 1, mobile: true });
  await goto(base + '/');
  await ev(`(async function(){
    document.getElementById('nameInput').value='布局测试员';
    document.getElementById('langInput').value='河南话';
    await window.saveSessionInfo();
  })()`);
  await sleep(600);
  const s3 = await snap();
  assert(s3.sessionHint.h <= 26, '窄屏会话信息仍为单行：' + s3.sessionHint.h + 'px');
  assert(near(s3.idTag.cy, s3.readHint.cy, 8) && s3.metaRowH <= 30, '窄屏朗读提示仍与编号同行：' + JSON.stringify({ tag: s3.idTag.cy, hint: s3.readHint.cy }));

  console.log('\n[通过] FR-34 采集页版面精简六项全部断言通过');
  ws.close();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
