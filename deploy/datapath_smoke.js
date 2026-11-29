// 数据路径归集（FR-29 / V3.4）隔离冒烟
// 用法：node deploy/datapath_smoke.js <base> <root> <targetAbs>
//   base   = http://127.0.0.1:18110
//   root   = 隔离实例目录（用于直接读文件核对）
//   target = 迁移目标绝对路径（须事先为空目录）
const fs = require('fs');
const path = require('path');

const base = (process.argv[2] || 'http://127.0.0.1:18110').replace(/\/$/, '');
const root = path.resolve(process.argv[3] || '.tmp_dp');
const target = path.resolve(process.argv[4] || '');

function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
}
async function api(method, p, body, headers = {}) {
  const opt = { method, headers: Object.assign({}, headers) };
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) opt.body = body;
    else { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  }
  const res = await fetch(base + p, opt);
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
  return { status: res.status, data };
}
function wav(ms) {
  const R = 16000, n = Math.round(R * ms / 1000), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(R, 24); b.writeUInt32LE(R * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii'); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin(i * 0.04)), 44 + i * 2);
  return b;
}
function countWav(dir) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) n += countWav(f);
    else if (e.isFile() && f.endsWith('.wav')) n += 1;
  }
  return n;
}

async function main() {
  if (!target) throw new Error('请提供迁移目标绝对路径');

  console.log('[1] 默认配置与占用统计');
  let r = await api('GET', '/api/datapath');
  assert(r.status === 401, '未登录读取 datapath 返回 401（管理员保护）');

  // 先造数据：会话 + 3 条录音 + 1 条跳过
  const login = await api('POST', '/api/admin/login', { username: 'admin', password: 'admin' });
  assert(login.status >= 200 && login.status < 300 && login.data.token, '管理员登录成功');
  const token = login.data.token;
  const H = { 'X-Admin-Token': token };

  const sess = await api('POST', '/api/sessions', { name: '归集测试员', language: '河南话', baseline_id: 'B001' }, H);
  assert(sess.status >= 200 && sess.status < 300 && sess.data.session, '创建会话成功');
  const sid = sess.data.session.id;
  for (const cid of ['C001', 'C002', 'C003']) {
    const rec = await api('POST', '/api/records', wav(600), Object.assign({
      'Content-Type': 'audio/wav', 'X-Session-Id': sid, 'X-Corpus-Id': cid, 'X-Duration-Ms': '600',
    }, H));
    assert(rec.status >= 200 && rec.status < 300, '上传录音 ' + cid + ' 成功');
  }
  const srcWav = countWav(path.join(root, 'recordings'));
  assert(srcWav === 3, '源目录音频文件数 = 3（实际 ' + srcWav + '）');

  r = await api('GET', '/api/datapath', undefined, H);
  assert(r.status === 200 && r.data.ok, '管理员读取 datapath 成功');
  assert(r.data.is_custom === false, '默认为项目内路径（is_custom=false）');
  assert(r.data.used_bytes > 0, '占用统计 > 0（实际 ' + r.data.used_bytes + '）');
  assert(r.data.breakdown.recordings > 0, '音频占用 > 0（实际 ' + r.data.breakdown.recordings + '）');
  assert(r.data.breakdown.wav_count === 3, 'wav_count = 3');
  assert(r.data.quota_bytes === 1024 * 1024 * 1024, '默认配额为 1G');
  assert(r.data.warn_ratio === 80, '默认报警比例 80%');
  assert(r.data.over_warn === false, '未超限（over_warn=false）');

  console.log('[2] 修改配额与报警比例');
  r = await api('POST', '/api/datapath', { quota_bytes: 4096, warn_ratio: 50 }, H);
  assert(r.status === 200 && r.data.quota_bytes === 4096, '配额改为 4096 字节');
  assert(r.data.warn_ratio === 50, '报警比例改为 50%');
  assert(r.data.over_warn === true, '占用超过 4096 字节触发 over_warn=true');
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'datapath.json'), 'utf8'));
  assert(cfg.quota_bytes === 4096 && cfg.warn_ratio === 50, '配置已落盘 datapath.json');

  console.log('[3] 非法路径拒绝');
  r = await api('POST', '/api/datapath', { data_root: 'relative/path' }, H);
  assert(r.status === 400 && /绝对路径/.test(r.data.error), '相对路径被拒绝');
  r = await api('POST', '/api/datapath', { data_root: root }, H);
  assert(r.status === 400 && /项目根/.test(r.data.error), '项目根目录被拒绝');
  r = await api('POST', '/api/datapath', { data_root: path.join(root, 'data', 'nested') }, H);
  assert(r.status === 400 && /内部/.test(r.data.error), '数据目录内部的路径被拒绝');
  let still = await api('GET', '/api/datapath', undefined, H);
  assert(still.data.is_custom === false, '非法路径未改变当前配置');

  console.log('[4] 迁移到目标路径');
  // 恢复一个宽松配额，避免报警影响迁移断言
  await api('POST', '/api/datapath', { quota_bytes: 1024 * 1024 * 1024, warn_ratio: 80 }, H);
  r = await api('POST', '/api/datapath', { data_root: target }, H);
  assert(r.status === 200 && r.data.migration, '迁移成功并返回 migration 摘要');
  assert(r.data.migration.from && r.data.migration.to === target, '迁移 from/to 正确');
  assert(r.data.migration.wav_files === 3, '迁移音频 3 个');
  assert(r.data.is_custom === true && r.data.data_root === target, '当前路径已切换到目标');

  console.log('[5] 迁移完整性核对（直接读文件）');
  for (const name of ['corpus.json', 'baselines.json', 'sessions.json', 'ledger.jsonl', 'trash.jsonl', 'oplog.jsonl']) {
    assert(fs.existsSync(path.join(target, name)), '目标存在 ' + name);
  }
  assert(countWav(path.join(target, 'recordings')) === 3, '目标音频数 = 3');
  assert(countWav(path.join(root, 'recordings')) === 3, '源目录音频仍在（原目录保留备份）');
  const ledgerSrc = fs.readFileSync(path.join(root, 'data', 'ledger.jsonl'), 'utf8');
  const ledgerDst = fs.readFileSync(path.join(target, 'ledger.jsonl'), 'utf8');
  assert(ledgerSrc === ledgerDst, '台账内容迁移前后一致');

  console.log('[6] 迁移后继续录音写入新路径');
  const rec2 = await api('POST', '/api/records', wav(500), Object.assign({
    'Content-Type': 'audio/wav', 'X-Session-Id': sid, 'X-Corpus-Id': 'C004', 'X-Duration-Ms': '500',
  }, H));
  assert(rec2.status >= 200 && rec2.status < 300, '迁移后新录音写入成功');
  assert(countWav(path.join(target, 'recordings')) === 4, '新音频落在目标路径（目标 4 个）');
  const ledgerDst2 = fs.readFileSync(path.join(target, 'ledger.jsonl'), 'utf8');
  assert(ledgerDst2.length > ledgerDst.length, '新台账行追加到目标路径');

  console.log('[7] 操作日志可追溯');
  r = await api('GET', '/api/oplog', undefined, H);
  const dpLogs = (r.data.rows || []).filter((x) => x.action === 'datapath');
  assert(dpLogs.length >= 2, '存在数据路径相关日志（迁移 + 策略更新），实际 ' + dpLogs.length);
  assert(dpLogs.some((x) => /迁移/.test(x.detail)), '迁移日志含说明');
  assert(dpLogs.some((x) => /配额/.test(x.detail)), '策略日志含配额说明');

  console.log('[8] 重复提交同一路径幂等（仅改配额等设置不误判为迁移）');
  r = await api('POST', '/api/datapath', { data_root: target, quota_bytes: 1024 * 1024 * 1024, warn_ratio: 75 }, H);
  assert(r.status === 200, '同路径再次提交返回成功');
  assert(!r.data.migration, '同路径不重复迁移（无 migration 字段）');
  assert(r.data.warn_ratio === 75, '同路径提交时其它设置仍生效');

  console.log('\n全部通过：数据路径归集、迁移完整性、配额报警、日志追溯均正常。');
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });
