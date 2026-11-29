/**
 * 5 秒倒计时冒烟测试：长按住 6 秒，验证自动截止、按钮置灰、录音不超 5 秒
 * 前置：页面已打开（本地 18080 或公网），CDP 端口 9333，使用假麦克风
 */
'use strict';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const port = process.argv[2] || '9333';
  const base = (process.argv[3] || 'http://127.0.0.1:18080').replace(/\/$/, '');
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const page = targets.find((t) => t.type === 'page' && t.url.includes(new URL(base).host));
  if (!page) throw new Error('未找到测试页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const msg = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (msg.result?.exceptionDetails) throw new Error(msg.result.exceptionDetails.text);
    return msg.result?.result?.value;
  };

  await evaluate('location.reload()');
  await sleep(2500);
  const expression = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (id) => document.getElementById(id);
    if (!$('nameInput').disabled) { $('nameInput').value = '倒计时测试'; $('langInput').value = '郑州话'; await saveSessionInfo(); await sleep(400); }
    $('micBtn').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await sleep(1200);
    const during = [$('countdownBox').hidden, $('countdownFill').style.width, $('micBtn').textContent, $('recordStatus').textContent];
    await sleep(5000);
    const after = [$('decisionPanel').hidden, $('micBtn').disabled, $('recordInfo').textContent, $('countdownBox').hidden];
    await window.saveRecord(); await sleep(900);
    const ledger = await (await fetch('/api/ledger')).json();
    const last = ledger.rows[ledger.rows.length - 1];
    return JSON.stringify({ during, after, duration_ms: last && last.duration_ms, size_bytes: last && last.size_bytes });
  })()`;
  console.log(await evaluate(expression));
  ws.close();
})().catch((e) => { console.error('测试失败:', e.message); process.exit(1); });
