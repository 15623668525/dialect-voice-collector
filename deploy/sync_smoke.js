// 跨基线语料同步冒烟（纯 API，不依赖浏览器）
// 用法：node deploy/sync_smoke.js <base=http://127.0.0.1:18090> <root=.tmp_sync_test>
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const base = (process.argv[2] || 'http://127.0.0.1:18090').replace(/\/$/, '');
const root = path.resolve(process.argv[3] || '.tmp_sync_test');
const RATE = 16000;

function makeWav(ms, freq) {
  const n = Math.round(RATE * ms / 1000);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(9000 * Math.sin(i * freq)), 44 + i * 2);
  return buf;
}

async function call(method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method,
    headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, headers),
    body: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
  if (!res.ok || data.ok === false) throw new Error(`${method} ${p} -> ${res.status} ${data.error || text.slice(0, 120)}`);
  return data;
}

function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
}

function ledgerRows() {
  const file = path.join(root, 'data', 'ledger.jsonl');
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

(async () => {
  console.log('[1] 服务与基线状态');
  const health = await call('GET', '/api/health');
  assert(health.corpus_count === 7, `语料池 7 条（实际 ${health.corpus_count}）`);
  assert(health.baseline_count === 3, `基线 3 条（实际 ${health.baseline_count}）`);

  console.log('[2] 在 B001 录制两条语料');
  const s1 = (await call('POST', '/api/sessions', { name: '测试员', language: '河南话', baseline_id: 'B001' })).session;
  const wavA = makeWav(400, 0.031);
  const wavB = makeWav(420, 0.047);
  await call('POST', '/api/records', wavA, {
    'Content-Type': 'audio/wav', 'X-Session-Id': s1.id, 'X-Corpus-Id': 'C001', 'X-Duration-Ms': '400',
  });
  await call('POST', '/api/records', wavB, {
    'Content-Type': 'audio/wav', 'X-Session-Id': s1.id, 'X-Corpus-Id': 'C002', 'X-Duration-Ms': '420',
  });
  const p1 = await call('GET', `/api/sessions/${s1.id}/progress`);
  assert(p1.recorded.length === 2, 'B001 会话已录 2 条');

  console.log('[3] 同人同语种进入 B002：预检应命中 2 条（文本带句号差异）');
  const s2 = (await call('POST', '/api/sessions', { name: '测试员', language: '河南话', baseline_id: 'B002' })).session;
  assert(s2.id !== s1.id, '换基线生成不同会话 ID');
  const pv2 = await call('GET', `/api/sessions/${s2.id}/sync-preview`);
  assert(pv2.total === 2, `预检命中 2 条（实际 ${pv2.total}）`);
  assert(pv2.estimated_ms >= 1000, `给出预估耗时 ${pv2.estimated_ms}ms`);
  assert(pv2.source_sessions.includes(s1.id), '来源会话正确');
  assert(Array.isArray(pv2.corpus_ids) && pv2.corpus_ids.join() === 'C003,C004',
    `预检返回完整 ID 列表供前端即时重算（实际 ${pv2.corpus_ids}）`);

  console.log('[4] 执行同步：wav 拷贝 + 台账追加');
  const before = ledgerRows().length;
  const sync2 = await call('POST', `/api/sessions/${s2.id}/sync`);
  assert(sync2.copied === 2, `拷贝 2 条（实际 ${sync2.copied}）`);
  assert(sync2.failed.length === 0, '无拷贝失败');
  const after = ledgerRows();
  assert(after.length === before + 2, `台账新增 2 行（${before} → ${after.length}）`);
  const syncedRows = after.filter((r) => r.session_id === s2.id && r.synced);
  assert(syncedRows.length === 2, '新增行标记为 synced');
  assert(syncedRows.every((r) => r.synced_from && r.synced_from.session_id === s1.id), 'synced_from 指向源会话');

  const dir2 = path.join(root, 'recordings', s2.id);
  const files2 = fs.existsSync(dir2) ? fs.readdirSync(dir2).filter((f) => f.endsWith('.wav')) : [];
  assert(files2.length === 2, `会话目录内有 2 个 wav（实际 ${files2.length}）`);
  const srcHash = crypto.createHash('sha256').update(wavA).digest('hex');
  const copyMatch = syncedRows.some((r) => r.sha256 === srcHash
    && crypto.createHash('sha256').update(fs.readFileSync(path.join(root, r.wav_file))).digest('hex') === srcHash);
  assert(copyMatch, '拷贝文件字节与源录音一致');

  console.log('[4b] 并行场景：用户真录覆盖后台同步副本（不产生重复台账）');
  const wavC = makeWav(450, 0.061);
  const rep = await call('POST', '/api/records', wavC, {
    'Content-Type': 'audio/wav', 'X-Session-Id': s2.id, 'X-Corpus-Id': 'C003', 'X-Duration-Ms': '450',
  });
  assert(!!rep.replaced_synced, `真录替换了同步副本 ${rep.replaced_synced}`);
  const afterRep = ledgerRows();
  assert(afterRep.length === before + 2, `台账行数不变（仍 ${afterRep.length} 行，未产生重复）`);
  const c003Rows = afterRep.filter((r) => r.session_id === s2.id && r.corpus_id === 'C003');
  assert(c003Rows.length === 1 && !c003Rows[0].synced, 'C003 只剩一条真人录音（同步副本已移除）');
  assert(c003Rows[0].sha256 === crypto.createHash('sha256').update(wavC).digest('hex'), 'C003 台账指向真录音');
  const dir2b = fs.readdirSync(dir2).filter((f) => f.endsWith('.wav'));
  assert(dir2b.length === 2, `会话目录仍 2 个 wav，旧副本已删（实际 ${dir2b.length}）`);

  console.log('[5] 幂等：再次预检/同步不应重复拷贝');
  const pv2b = await call('GET', `/api/sessions/${s2.id}/sync-preview`);
  assert(pv2b.total === 0, '同步后预检为 0');
  const sync2b = await call('POST', `/api/sessions/${s2.id}/sync`);
  assert(sync2b.copied === 0, '重复同步拷贝 0 条');
  const p2 = await call('GET', `/api/sessions/${s2.id}/progress`);
  assert(p2.recorded.length === 2, 'B002 会话已录 2 条（待录列表已更新）');

  console.log('[6] 跳过保护：手动跳过的语料不被同步覆盖');
  const s3 = (await call('POST', '/api/sessions', { name: '测试员', language: '河南话', baseline_id: 'B003' })).session;
  await call('POST', '/api/skips', { session_id: s3.id, corpus_id: 'C005' });
  const pv3 = await call('GET', `/api/sessions/${s3.id}/sync-preview`);
  assert(pv3.total === 1 && pv3.preserved === 1, `预检 1 条 / 保留 1 条（实际 ${pv3.total}/${pv3.preserved}）`);
  const sync3 = await call('POST', `/api/sessions/${s3.id}/sync`);
  assert(sync3.copied === 1, '只同步未被跳过的 1 条');
  const p3 = await call('GET', `/api/sessions/${s3.id}/progress`);
  assert(p3.recorded.join() === 'C006', `已录为 C006（实际 ${p3.recorded.join()}）`);
  assert(p3.skipped.join() === 'C005', '跳过仍为 C005');

  console.log('[7] 隔离：不同姓名 / 不同语种不串语料');
  const s4 = (await call('POST', '/api/sessions', { name: '李四', language: '河南话', baseline_id: 'B002' })).session;
  const pv4 = await call('GET', `/api/sessions/${s4.id}/sync-preview`);
  assert(pv4.total === 0, '不同姓名无可同步语料');
  const s5 = (await call('POST', '/api/sessions', { name: '测试员', language: '普通话', baseline_id: 'B002' })).session;
  const pv5 = await call('GET', `/api/sessions/${s5.id}/sync-preview`);
  assert(pv5.total === 0, '不同语种无可同步语料');

  console.log('[8] 操作日志：拷贝完成后落一条汇总日志');
  const oplog = await call('GET', '/api/oplog');
  const syncLogs = oplog.rows.filter((r) => r.action === 'sync');
  assert(syncLogs.length === 2, `两次有效同步各 1 条日志，共 2 条（实际 ${syncLogs.length}）`);
  assert(syncLogs.every((r) => r.action_text === '同步'), '日志动作文本为「同步」');
  assert(syncLogs.every((r) => /后台同步完成：复用 \d+ 条/.test(r.detail || '')), '说明含「后台同步完成：复用 N 条」');
  const sum = syncLogs.reduce((n, r) => n + (r.corpus_count || 0), 0);
  assert(sum === 3, `日志 corpus_count 合计 3 条（实际 ${sum}）`);
  assert(syncLogs.every((r) => Array.isArray(r.source_sessions) && r.source_sessions.length),
    '日志记录了来源会话');
  assert(!oplog.rows.some((r) => r.action === 'sync' && r.corpus_id === 'C003' && r.corpus_count === 0),
    '无命中时（重复同步）不写空日志');

  console.log('\n全部通过：跨基线同步可用、幂等、不串人、不覆盖手动跳过。');
})().catch((err) => {
  console.error('\n失败：' + err.message);
  process.exit(1);
});
