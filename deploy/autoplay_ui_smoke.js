// 采集页「松开后自动试听」UI 冒烟（V3.3 / FR-28）
// 验证：松开「按住说话」后 <audio> 自动播放（paused=false、进度前进）；
//       重渲染不打断；重录/保存后停止播放。
// 用法：node deploy/autoplay_ui_smoke.js <cdpPort=9342> <base=http://127.0.0.1:18104>
// 说明：浏览器建议带 --use-fake-device-for-media-stream --autoplay-policy=no-user-gesture-required
const fs = require('fs');
const path = require('path');

const port = process.argv[2] || '9342';
const base = (process.argv[3] || 'http://127.0.0.1:18104').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
}

async function main() {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page' && p.url !== 'about:blank') || pages.find((p) => p.type === 'page');
  if (!page) throw new Error('找不到调试页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalJs = async (expression) => {
    const m = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.text + ' ' + (m.result.exceptionDetails.exception?.description || ''));
    return m.result?.result?.value;
  };
  const shot = async (name) => {
    const dir = path.join(__dirname, 'shots');
    fs.mkdirSync(dir, { recursive: true });
    const m = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(dir, name), Buffer.from(m.result.data, 'base64'));
  };
  const centerOf = async (elementId) => JSON.parse(await evalJs(`(function(){var r=document.getElementById('${elementId}').getBoundingClientRect();return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)})})()`));
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  const audioState = async () => JSON.parse(await evalJs(`(function(){var a=document.getElementById('previewAudio');return JSON.stringify({paused:a.paused,ct:Math.round(a.currentTime*100)/100,dur:Math.round((a.duration||0)*100)/100,src:a.getAttribute('src')||'',status:document.getElementById('recordStatus').textContent.trim()})})()`));
  const waitPending = async () => {
    for (let i = 0; i < 80; i++) {
      if (await evalJs("!document.getElementById('decisionPanel').hidden")) return true;
      await sleep(50);
    }
    return false;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: base + '/' });
  await sleep(1200);

  console.log('[1] 保存会话信息');
  await evalJs(`(function(){document.getElementById('nameInput').value='自动播放测试员';document.getElementById('langInput').value='河南话';document.getElementById('saveSessionBtn').click()})()`);
  await sleep(500);
  const saved = JSON.parse(await evalJs("JSON.stringify({tag:document.getElementById('sessionTag').textContent.trim(),micDisabled:document.getElementById('micBtn').disabled})"));
  assert(saved.tag === '已保存' && !saved.micDisabled, '会话已保存且麦克风可用：' + JSON.stringify(saved));

  console.log('[2] 合成事件按住说话 2 秒后松开');
  await evalJs("document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
  await sleep(2000);
  const recording = await evalJs("document.getElementById('countdownBox').hidden ? 'idle' : 'recording'");
  assert(recording === 'recording', '松开前处于录音中：' + recording);
  await evalJs("window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
  assert(await waitPending(), '松开后进入「保存 / 重录 / 跳过」面板');

  console.log('[3] 松开后立即自动播放');
  const a1 = await audioState();
  console.log('  松开即采样：', JSON.stringify(a1));
  assert(!a1.paused, '松开后录音自动播放（paused=false）');
  assert(/^blob:/.test(a1.src), '音频源为刚录的 blob URL');
  assert(a1.status === '按住说话等同于点击保存+点击按住说话', '文案说明按住=保存+录音：' + a1.status);
  await shot('autoplay_pending_390.png');

  await sleep(500);
  const a2 = await audioState();
  console.log('  0.5 秒后：', JSON.stringify(a2));
  assert(a2.ct > a1.ct, '播放进度在前进：' + a1.ct + ' → ' + a2.ct);

  console.log('[4] 后台同步完成等场景再次 render 不打断播放');
  await evalJs('if (typeof render === "function") render();');
  await sleep(200);
  const a3 = await audioState();
  console.log('  render 后：', JSON.stringify(a3));
  assert((!a3.paused && a3.ct >= a2.ct) || (a3.src === a2.src && a3.ct >= (a3.dur || 0) - 0.05), '再次 render 未打断自动播放（短音频自然播完也视为未打断）');

  console.log('[5] 点「重录」后播放停止');
  await evalJs("document.getElementById('redoBtn').click()");
  await sleep(200);
  const a4 = await audioState();
  console.log('  重录后：', JSON.stringify(a4));
  assert(a4.paused && a4.ct === 0, '重录后播放停止且进度归零');

  console.log('[6] 再录一条并保存，播放同样停止');
  await evalJs("document.getElementById('micBtn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
  await sleep(900);
  await evalJs("window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
  assert(await waitPending(), '第二次录音进入待确认');
  const a5 = await audioState();
  assert(!a5.paused, '第二次录音同样自动播放');
  await evalJs("window.saveRecord()");
  await sleep(500);
  const a6 = await audioState();
  console.log('  保存后：', JSON.stringify(a6));
  assert(a6.paused, '保存后播放停止');

  console.log('\n[通过] FR-28 自动试听全部断言通过');
  ws.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
