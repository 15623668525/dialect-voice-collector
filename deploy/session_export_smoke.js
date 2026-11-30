// 会话导出 ZIP 隔离冒烟（V3.19 / FR-44）
// 前置：隔离实例从项目根复制 server.js + public/*，用 sync_seed.py 造语料。
// 用法：node deploy/session_export_smoke.js <cdpPort=9369> <base=http://127.0.0.1:18139>
const port = process.argv[2] || '9369';
const base = (process.argv[3] || 'http://127.0.0.1:18139').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }

// 生成一个合法 16-bit PCM WAV（1 秒 1kHz 正弦，单声道 16k）
function makeWav() {
  const rate = 16000, n = rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * 1000) * 8000), 44 + i * 2);
  return buf;
}

// 解析 store 模式 ZIP：返回 { entries: Map<name, Buffer> }
function parseZip(buf) {
  assert(buf.readUInt32LE(0) === 0x04034b50, 'ZIP local header 签名正确');
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  assert(eocd >= 0, '找到 EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < count; i++) {
    assert(buf.readUInt32LE(cursor) === 0x02014b50, '中央目录签名正确 #' + i);
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    assert(method === 0, '条目使用 store 模式：' + name);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    entries.set(name, buf.subarray(start, start + compSize));
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function main() {
  console.log('[1] 造会话与两条录音');
  const wav = makeWav();
  const sr = await fetch(base + '/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '导出测试员', language: '河南话', baseline_id: '' }),
  });
  const sd = await sr.json();
  assert(sd.ok && sd.session && sd.session.id, '创建会话成功');
  const sid = sd.session.id;
  for (const cid of ['C001', 'C002']) {
    const rr = await fetch(base + '/api/records', {
      method: 'POST',
      headers: { 'X-Session-Id': sid, 'X-Corpus-Id': cid, 'Content-Type': 'audio/wav' },
      body: wav,
    });
    assert(rr.ok, '写入录音 ' + cid);
  }

  console.log('[2] 参数校验');
  let r = await fetch(base + '/api/session-export');
  assert(r.status === 400, '缺少 session 参数返回 400');
  r = await fetch(base + '/api/session-export?session=NOTEXIST');
  assert(r.status === 404, '会话不存在返回 404');

  console.log('[3] 导出 ZIP 结构');
  r = await fetch(base + '/api/session-export?session=' + encodeURIComponent(sid));
  assert(r.ok, '导出成功');
  assert(/application\/zip/.test(r.headers.get('content-type') || ''), 'Content-Type 为 application/zip');
  assert(/attachment/.test(r.headers.get('content-disposition') || ''), 'Content-Disposition 为附件下载');
  const zip = Buffer.from(await r.arrayBuffer());
  const entries = parseZip(zip);
  const names = [...entries.keys()];
  assert(names.includes('mapping.csv'), '包含 mapping.csv');
  assert(names.includes('session.json'), '包含 session.json');
  const wavNames = names.filter((n) => n.startsWith('wav/') && n.endsWith('.wav'));
  assert(wavNames.length === 2, '包含 2 个 wav 文件：' + wavNames.join(', '));
  assert(wavNames.every((n) => entries.get(n).equals(wav)), 'wav 字节与原始录音一致');

  console.log('[4] 映射表与会话元数据');
  const csv = entries.get('mapping.csv').toString('utf8');
  assert(csv.charCodeAt(0) === 0xFEFF, 'mapping.csv 带 UTF-8 BOM');
  assert(/语音文件,语料ID,语料文本/.test(csv), 'mapping.csv 表头含语音文件/语料ID/语料文本');
  assert(csv.includes('去示例站怎么走') && csv.includes('到二七广场'), 'mapping.csv 含两条语料 text');
  assert(csv.includes('C001') && csv.includes('C002'), 'mapping.csv 含两个语料 ID');
  const meta = JSON.parse(entries.get('session.json').toString('utf8'));
  assert(meta.session_id === sid && meta.name === '导出测试员', 'session.json 会话信息正确');
  assert(meta.record_count === 2 && meta.wav_count === 2 && meta.missing_wav.length === 0, 'session.json 统计正确');

  console.log('[5] UI 按钮与下载链路');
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
  const goto = async (u) => { await send('Page.navigate', { url: u }); await sleep(900); };
  await send('Page.enable'); await send('Runtime.enable');
  // 无 ADMIN_TOKEN 的隔离实例任意 token 均可通过，注入令牌后再强制刷新进入后台
  await goto(base + '/admin.html');
  await ev("sessionStorage.setItem('corpus_admin_token','SMOKE-TOKEN')");
  await send('Page.reload', { ignoreCache: true });
  await sleep(1000);
  await send('Page.navigate', { url: base + '/admin.html#ledger' });
  await sleep(900);
  const order = await ev(`[...document.querySelectorAll('#ledgerView .filter-row button')].map(b=>b.id)`);
  assert(order.indexOf('sessionExportBtn') === order.indexOf('exportBtn') + 1, '会话导出按钮紧随导出 CSV 之后：' + order.join(','));
  await waitForFilter();
  async function waitForFilter() {
    for (let i = 0; i < 100; i++) {
      const opts = await ev(`document.getElementById('sessionFilter').options.length`);
      if (opts > 1) return;
      await sleep(50);
    }
    throw new Error('会话筛选未加载');
  }
  // 未选会话：应提示
  await ev(`window.__alerts=[]; window.alert=function(m){window.__alerts.push(String(m))}; document.getElementById('sessionExportBtn').click()`);
  await sleep(200);
  const alerts = await ev(`window.__alerts`);
  assert(alerts.some((a) => a.includes('选择具体会话')), '未选会话时给出选择提示');

  // 选中会话并拦截锚点下载，验证拿到的是 zip blob
  await ev(`(function(){
    var sel=document.getElementById('sessionFilter'); sel.value=${JSON.stringify(sid)};
    sel.dispatchEvent(new Event('change',{bubbles:true}));
    window.__dl={};
    var oldClick=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){ window.__dl.name=this.download; window.__dl.href=this.href; return oldClick.apply(this,arguments); };
    var oldCreate=URL.createObjectURL;
    URL.createObjectURL=function(b){ window.__dl.blob=b; return oldCreate.call(URL,b); };
    document.getElementById('sessionExportBtn').click();
  })()`);
  for (let i = 0; i < 120; i++) { if (await ev(`!!window.__dl.blob`)) break; await sleep(50); }
  const dl = await ev(`(async function(){
    if(!window.__dl.blob) return null;
    var b=await window.__dl.blob.arrayBuffer();
    var u=new Uint8Array(b.slice(0,4));
    return {name:window.__dl.name,size:window.__dl.blob.size,head:Array.from(u)};
  })()`);
  assert(dl && dl.name === sid + '.zip', '下载文件名为会话 ID + .zip');
  assert(dl.head[0] === 0x50 && dl.head[1] === 0x4B, '下载 blob 为 ZIP（PK 头）');
  assert(dl.size > 44 * 2, 'ZIP 体积合理：' + dl.size + ' 字节');
  const restored = await ev(`document.getElementById('sessionExportBtn').disabled === false && document.getElementById('sessionExportBtn').textContent.trim() === '会话导出'`);
  assert(restored, '导出后按钮恢复可用');
  ws.close();
  console.log('\n[PASS] 会话导出 ZIP 冒烟全部通过');
}

main().catch((e) => { console.error('\n[FAIL] ' + e.message); process.exitCode = 1; });
