/**
 * 无头浏览器 UI 冒烟测试：验证保存信息 → 录音 → 保存/重录/跳过状态机
 * 用法：Edge/Chrome 以 --remote-debugging-port=9333 --use-fake-ui-for-media-stream
 *       --use-fake-device-for-media-stream 打开首页后，执行 node deploy/ui_smoke.js
 */
'use strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const port = process.argv[2] || '9333';
  const base = (process.argv[3] || 'http://127.0.0.1:18080').replace(/\/$/, '');
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const page = targets.find((t) => t.type === 'page' && t.url.includes(new URL(base).host));
  if (!page) throw new Error('未找到浏览器页面');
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
    const log = [];
    $('nameInput').value = '自动化'; $('langInput').value = '郑州话';
    await saveSessionInfo(); await sleep(400);
    log.push(['保存信息后', $('sessionTag').textContent, $('micBtn').disabled, $('micBtn').textContent]);
    const hold = async (ms) => {
      $('micBtn').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await sleep(ms);
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      await sleep(600);
    };
    await hold(1400);
    log.push(['录音完成', $('decisionPanel').hidden, $('micBtn').disabled, $('micBtn').textContent, $('recordInfo').textContent]);
    await window.saveRecord(); await sleep(900);
    log.push(['保存后', $('counter').textContent, $('decisionPanel').hidden, $('micBtn').disabled, $('progressText').textContent]);
    await hold(1200);
    $('redoBtn').click(); await sleep(200);
    log.push(['重录后', $('decisionPanel').hidden, $('micBtn').disabled, $('micBtn').textContent]);
    await hold(1200);
    $('skipBtn').click(); await sleep(900);
    log.push(['跳过后', $('counter').textContent, $('decisionPanel').hidden, $('micBtn').disabled, $('progressText').textContent]);
    return JSON.stringify(log);
  })()`;

  const raw = await evaluate(expression);
  const rows = JSON.parse(raw);
  console.log('步骤 | 状态');
  for (const row of rows) console.log(row[0] + ' | ' + row.slice(1).join(' | '));
  ws.close();
})().catch((e) => { console.error('测试失败:', e.message); process.exit(1); });
