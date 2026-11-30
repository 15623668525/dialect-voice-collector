// 会话级回收站隔离冒烟（V3.20 / FR-45）
// 重点：删除源会话不影响已同步到其它会话的数据与 wav。
// 用法：node deploy/session_trash_smoke.js <cdpPort=9370> <base=http://127.0.0.1:18140>
const port = process.argv[2] || '9370';
const base = (process.argv[3] || 'http://127.0.0.1:18140').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }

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
async function japi(path, opts) { const r = await fetch(base + path, opts); return { status: r.status, data: await r.json() }; }
async function newSession(name, lang, baseline) {
  const { status, data } = await japi('/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, language: lang, baseline_id: baseline }),
  });
  assert(status === 201 || status === 200, '创建会话 ' + name + ' / ' + lang + ' / ' + baseline);
  return data.session;
}
async function saveRecord(sid, cid) {
  const r = await fetch(base + '/api/records', {
    method: 'POST', headers: { 'X-Session-Id': sid, 'X-Corpus-Id': cid, 'Content-Type': 'audio/wav' }, body: makeWav(),
  });
  assert(r.ok, '会话 ' + sid + ' 写入录音 ' + cid);
}

async function main() {
  console.log('[1] 造源会话 A（B001）与目标会话 B（B002，同名同语种）');
  const a = await newSession('同步删除测试', '河南话', 'B001');
  await saveRecord(a.id, 'C001'); // B001 的 C001 text = 去示例站怎么走
  const b = await newSession('同步删除测试', '河南话', 'B002');
  const sync = await japi('/api/sessions/' + b.id + '/sync', { method: 'POST' });
  assert(sync.data.ok && sync.data.copied >= 1, 'B 从 A 同步了 ' + sync.data.copied + ' 条');
  const bRowsBefore = (await japi('/api/ledger')).data.rows.filter((r) => r.session_id === b.id);
  assert(bRowsBefore.length >= 1, 'B 同步后台账有 ' + bRowsBefore.length + ' 条');
  const syncedRow = bRowsBefore.find((r) => r.synced && r.synced_from && r.synced_from.session_id === a.id);
  assert(!!syncedRow, 'B 存在来源为 A 的同步副本');
  const bWav = syncedRow.wav_file;

  console.log('[2] 删除源会话 A → 进回收站，B 不受影响');
  const del = await japi('/api/sessions/' + a.id + '/trash', { method: 'POST' });
  assert(del.data.ok && del.data.trash_id, 'A 删除成功，回收站 ID ' + del.data.trash_id);
  assert(del.data.record_count === 1, 'A 的 1 条录音进入回收站');
  const aGone = await japi('/api/sessions/' + a.id);
  assert(aGone.status === 404, 'A 已从会话维护移除');
  const aRows = (await japi('/api/ledger')).data.rows.filter((r) => r.session_id === a.id);
  assert(aRows.length === 0, 'A 的台账已从活动台账清空');
  const bRowsAfter = (await japi('/api/ledger')).data.rows.filter((r) => r.session_id === b.id);
  assert(bRowsAfter.length === bRowsBefore.length, 'B 台账条数不变：' + bRowsAfter.length);
  const bWavRow = bRowsAfter.find((r) => r.wav_file === bWav);
  assert(!!bWavRow, 'B 的同步副本 wav_file 引用仍在');

  console.log('[3] 回收站两类数据');
  const trash = (await japi('/api/trash')).data.rows;
  const sessionEntry = trash.find((r) => r.trash_kind === 'session' && r.session_id === a.id);
  assert(!!sessionEntry, '回收站存在会话类条目');
  assert(sessionEntry.record_count === 1 && sessionEntry.rows.length === 1, '会话条目含完整台账快照');
  assert((sessionEntry.wav_files || []).length === 1, '会话条目记录 wav 清单');
  assert(trash.every((r) => r.trash_kind === 'session' || r.type === 'record' || r.type === 'skip'), '回收站条目类型合法');

  console.log('[4] 恢复会话 A → 原样回归，B 仍不受影响');
  const rest = await japi('/api/trash/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trash_id: sessionEntry.trash_id }),
  });
  assert(rest.data.ok && rest.data.restored.type === 'session', '会话恢复成功');
  const aBack = await japi('/api/sessions/' + a.id);
  assert(aBack.status === 200, 'A 会话信息已恢复');
  const aRowsBack = (await japi('/api/ledger')).data.rows.filter((r) => r.session_id === a.id);
  assert(aRowsBack.length === 1, 'A 的 1 条台账已恢复');
  const bRowsAfterRestore = (await japi('/api/ledger')).data.rows.filter((r) => r.session_id === b.id);
  assert(bRowsAfterRestore.length === bRowsBefore.length, '恢复 A 后 B 台账仍不变');

  console.log('[5] 再次删除 A 并彻底删除 → B 的 wav 仍在');
  const del2 = await japi('/api/sessions/' + a.id + '/trash', { method: 'POST' });
  const trash2 = (await japi('/api/trash')).data.rows;
  const entry2 = trash2.find((r) => r.trash_id === del2.data.trash_id);
  const aWav = entry2.wav_files[0];
  const purge = await japi('/api/trash/purge', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trash_id: entry2.trash_id }),
  });
  assert(purge.data.ok && purge.data.purged.type === 'session', '会话彻底删除成功');
  const stillInTrash = (await japi('/api/trash')).data.rows.find((r) => r.trash_id === entry2.trash_id);
  assert(!stillInTrash, '会话条目已从回收站移除');
  const bFinal = (await japi('/api/ledger')).data.rows.find((r) => r.wav_file === bWav);
  assert(!!bFinal, 'B 的同步副本台账仍在');
  assert(!(await japi('/api/ledger')).data.rows.some((r) => r.wav_file === aWav || r.session_id === a.id), 'A 的台账与 wav 引用已清空');

  console.log('[6] UI 按钮与两类卡片');
  // 前一步已彻底删除会话条目，回收站此时为空；再造一个会话并删除，供 UI 渲染检查
  const c = await newSession('UI删除测试', '河南话', 'B001');
  await saveRecord(c.id, 'C002');
  await japi('/api/sessions/' + c.id + '/trash', { method: 'POST' });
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
  await goto(base + '/admin.html');
  await ev("sessionStorage.setItem('corpus_admin_token','SMOKE-TOKEN')");
  await send('Page.reload', { ignoreCache: true }); await sleep(1000);
  await send('Page.navigate', { url: base + '/admin.html#sessions' }); await sleep(900);
  for (let i = 0; i < 100; i++) { if (await ev(`document.querySelectorAll('.session-trash-btn').length > 0`)) break; await sleep(50); }
  const delBtns = await ev(`document.querySelectorAll('.session-trash-btn').length`);
  assert(delBtns === 1, '会话维护有 1 个删除按钮（仅剩 B）');
  await send('Page.navigate', { url: base + '/admin.html#trash' }); await sleep(900);
  for (let i = 0; i < 100; i++) { if (await ev(`document.querySelectorAll('.trash-card').length > 0`)) break; await sleep(50); }
  const cards = await ev(`[...document.querySelectorAll('.trash-card')].map(c=>({cls:c.className,txt:c.textContent.slice(0,120)}))`);
  assert(cards.some((c) => c.cls.includes('session-trash-card')), '回收站渲染会话类卡片');
  ws.close();
  console.log('\n[PASS] 会话级回收站冒烟全部通过');
}

main().catch((e) => { console.error('\n[FAIL] ' + e.message); process.exitCode = 1; });
