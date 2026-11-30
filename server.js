/**
 * 方言语料采集工具 - 服务端（零第三方依赖，Node.js 18+）
 * 启动：node server.js      （HTTP，默认 8080）
 *       HTTPS_CERT=cert/fullchain.pem HTTPS_KEY=cert/privkey.pem node server.js
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;

/* ---------- 数据路径配置（FR-29 / V3.4） ----------
 * 配置文件固定在项目根，不随数据目录迁移走，避免「把配置自身搬走」的鸡生蛋问题。
 * data_root 为空表示使用项目内的 data/ 与 recordings/（向后兼容既有部署）。
 */
const DATAPATH_CONFIG = path.join(ROOT, 'datapath.json');
const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024; // 默认配额 1G
const DEFAULT_WARN_RATIO = 80;                  // 默认报警比例 80%

const DIRS = {
  data: '',
  public: path.join(ROOT, 'public'),
  recordings: '',
  cert: path.join(ROOT, 'cert'),
};
const FILES = {
  corpus: '', baselines: '', sessions: '', ledger: '', trash: '', oplog: '',
};

// 当前数据根：相对 ROOT 的项目内目录（兼容）或用户配置的绝对路径
let dataRoot = '';
let quotaBytes = DEFAULT_QUOTA_BYTES;
let warnRatio = DEFAULT_WARN_RATIO;

function readDataPathConfig() {
  let cfg = {};
  try {
    if (fs.existsSync(DATAPATH_CONFIG)) cfg = JSON.parse(fs.readFileSync(DATAPATH_CONFIG, 'utf8')) || {};
  } catch (err) {
    console.error('[ERROR] datapath.json 解析失败，使用默认配置:', err.message);
  }
  dataRoot = typeof cfg.data_root === 'string' && cfg.data_root.trim() ? cfg.data_root.trim() : '';
  quotaBytes = Number(cfg.quota_bytes) > 0 ? Number(cfg.quota_bytes) : DEFAULT_QUOTA_BYTES;
  warnRatio = Number(cfg.warn_ratio) > 0 && Number(cfg.warn_ratio) <= 100 ? Number(cfg.warn_ratio) : DEFAULT_WARN_RATIO;
  applyDataPaths();
}

function applyDataPaths() {
  const base = dataRoot ? path.resolve(dataRoot) : ROOT;
  DIRS.data = dataRoot ? base : path.join(ROOT, 'data');
  DIRS.recordings = dataRoot ? path.join(base, 'recordings') : path.join(ROOT, 'recordings');
  FILES.corpus = path.join(DIRS.data, 'corpus.json');
  FILES.baselines = path.join(DIRS.data, 'baselines.json');
  FILES.sessions = path.join(DIRS.data, 'sessions.json');
  FILES.ledger = path.join(DIRS.data, 'ledger.jsonl');
  FILES.trash = path.join(DIRS.data, 'trash.jsonl');
  FILES.oplog = path.join(DIRS.data, 'oplog.jsonl');
}

function saveDataPathConfig() {
  const cfg = {
    data_root: dataRoot,
    quota_bytes: quotaBytes,
    warn_ratio: warnRatio,
    updated_at: nowIsoSafe(),
  };
  const tmp = DATAPATH_CONFIG + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, DATAPATH_CONFIG);
  return cfg;
}

// nowIso 定义在下方，这里给配置写入用的安全别名
function nowIsoSafe() { return new Date().toISOString(); }

// wav 相对路径解析：统一基准，避免散落的 path.resolve(ROOT, ...)
function resolveWav(rel) {
  if (!rel) return '';
  const base = dataRoot ? path.resolve(dataRoot) : ROOT;
  return path.resolve(base, String(rel));
}

readDataPathConfig();

const PORT = Number(process.env.PORT || (process.env.HTTPS_CERT ? 8443 : 8080));
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// 后台管理账号密码：默认均为 admin，可通过环境变量覆盖
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin';
const AUTH_TTL_MS = 12 * 60 * 60 * 1000;
const authSessions = new Map();

function issueAdminToken() {
  const token = crypto.randomBytes(24).toString('hex');
  authSessions.set(token, Date.now() + AUTH_TTL_MS);
  return token;
}

for (const dir of Object.values(DIRS)) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
// 配置路径下若无语料基线文件，从项目内置示例兜底（防止手改 datapath.json 指向空目录后启动崩溃）
if (!fs.existsSync(FILES.corpus)) {
  const builtin = path.join(ROOT, 'data', 'corpus.json');
  if (fs.existsSync(builtin)) fs.copyFileSync(builtin, FILES.corpus);
}
if (!fs.existsSync(FILES.sessions)) fs.writeFileSync(FILES.sessions, '{}', 'utf8');
if (!fs.existsSync(FILES.ledger)) fs.writeFileSync(FILES.ledger, '', 'utf8');
if (!fs.existsSync(FILES.trash)) fs.writeFileSync(FILES.trash, '', 'utf8');
if (!fs.existsSync(FILES.oplog)) fs.writeFileSync(FILES.oplog, '', 'utf8');

let corpus = JSON.parse(fs.readFileSync(FILES.corpus, 'utf8'));
let corpusById = new Map(corpus.map((item) => [item.id, item]));

function nowIso() {
  return new Date().toISOString();
}

function saveBaselines(items) {
  const tmp = FILES.baselines + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
  fs.renameSync(tmp, FILES.baselines);
}

function seedBaselines() {
  const time = nowIso();
  const items = [{
    id: 'B001',
    name: '默认语料基线',
    description: '系统初始语料清单，由当前 corpus.json 自动生成',
    enabled: true,
    is_default: true,
    corpus_ids: corpus.map((item) => item.id),
    created_at: time,
    updated_at: time,
  }];
  saveBaselines(items);
  return items;
}

function loadBaselines() {
  if (!fs.existsSync(FILES.baselines)) return seedBaselines();
  try {
    const data = JSON.parse(fs.readFileSync(FILES.baselines, 'utf8'));
    const items = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : []);
    return items.length ? items : seedBaselines();
  } catch (err) {
    console.error('[ERROR] baselines.json 解析失败，已重建默认基线:', err.message);
    return seedBaselines();
  }
}

let baselines = loadBaselines();

function findBaseline(id) {
  return baselines.find((item) => item.id === String(id || ''));
}

function baselineCorpusCount(item) {
  return (item.corpus_ids || []).filter((id) => corpusById.has(id)).length;
}

function baselineSummary(item) {
  return Object.assign({}, item, { corpus_count: baselineCorpusCount(item) });
}

function setBaselineDefault(id) {
  const target = findBaseline(id);
  if (!target) return null;
  const time = nowIso();
  for (const item of baselines) {
    item.is_default = item.id === target.id;
    if (item.is_default) item.enabled = true; // 默认基线必须处于启用状态
    item.updated_at = time;
  }
  saveBaselines(baselines);
  console.log('[BASELINE_DEFAULT]', target.id, target.name);
  return target;
}

function setBaselineEnabled(id, enabled) {
  const target = findBaseline(id);
  if (!target) return null;
  const time = nowIso();
  target.enabled = !!enabled;
  target.updated_at = time;
  if (!target.enabled && target.is_default) {
    // 关闭默认基线时，把默认转移到第一个仍启用的基线；没有则取消默认
    const next = baselines.find((item) => item.id !== target.id && item.enabled);
    if (next) {
      next.is_default = true;
      next.updated_at = time;
    } else {
      target.is_default = false;
    }
  }
  saveBaselines(baselines);
  console.log('[BASELINE_STATE]', target.id, target.enabled ? 'enabled' : 'disabled');
  return target;
}

function setCorpus(items) {
  corpus = items;
  corpusById = new Map(items.map((item) => [item.id, item]));
  fs.writeFileSync(FILES.corpus + '.tmp', JSON.stringify(items, null, 2), 'utf8');
  fs.renameSync(FILES.corpus + '.tmp', FILES.corpus);
}

function readSessions() {
  try {
    return JSON.parse(fs.readFileSync(FILES.sessions, 'utf8'));
  } catch (err) {
    console.error('[ERROR] sessions.json 解析失败:', err.message);
    return {};
  }
}

function writeSessions(sessions) {
  const tmp = FILES.sessions + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2), 'utf8');
  fs.renameSync(tmp, FILES.sessions);
}

/* ---------- 会话身份：用户 + 语种 + 语料基线 → 唯一会话 ID ---------- */

// 归一化：去首尾空白、压缩内部空白、统一小写（"韩 " 与 "测试员"、"河南话" 与 " 河南话" 视为同一人）
function normSessionPart(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// 会话身份指纹：三者组合的 sha256，用于判断「是否同一个会话」
function sessionKeyHash(name, language, baselineId) {
  const raw = [
    normSessionPart(name),
    normSessionPart(language),
    String(baselineId || '').trim(),
  ].join('\u0001');
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

const SESSION_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

// 由指纹派生 17 位大写会话 ID（S + 16 位），与历史 ID 外观一致，如 <SESSION_ID>
function sessionIdFromHash(hash) {
  const buf = Buffer.from(hash, 'hex');
  let out = 'S';
  for (let i = 0; i < 16; i++) out += SESSION_ID_ALPHABET[buf[i] % SESSION_ID_ALPHABET.length];
  return out;
}

// 取一个未被占用的 ID：极小概率撞车时加盐重算，绝不覆盖已有会话
function uniqueSessionId(hash, sessions) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const h = attempt === 0
      ? hash
      : crypto.createHash('sha256').update(hash + '#' + attempt).digest('hex');
    const id = sessionIdFromHash(h);
    if (!sessions[id]) return id;
  }
  return newId('S');
}

function sessionIdentityHash(session) {
  if (session.session_key) return session.session_key;
  return sessionKeyHash(session.name, session.language, session.baseline_id || '');
}

/* ---------- 跨基线语料同步：同姓名 + 同语种，复用其它基线已录的相同语料 ---------- */

/**
 * 语料文本归一化：忽略空白与句尾标点差异。
 * 不同基线来自不同 CSV（ID 不同、标点可能略有差异），只有按文本比对才能认出「同一句话」，
 * 从而避免同一人在不同基线里反复录同一句。
 */
function normCorpusText(value) {
  return String(value || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。．.！!？?、，,；;：:…~～]+$/g, '')
    .toLowerCase();
}

// 预估同步耗时（含一次检查 + 逐条拷贝 wav），前端据此显示倒计时
function estimateSyncMs(count) {
  if (!count) return 0;
  return Math.max(1000, 400 + count * 120);
}

/**
 * 计算同步计划（只读，不做任何写入）：
 * 1) 目标 = 当前基线下的语料；2) 源 = 同姓名 + 同语种、其它基线的会话录音；
 * 3) 按归一化文本配对，跳过当前会话已录、保留当前会话主动跳过的语料。
 */
function buildSyncPlan(session, sessions, ledgerRows) {
  const rows = ledgerRows || readLedger();
  const baseline = session.baseline_id ? findBaseline(session.baseline_id) : null;
  const empty = { items: [], unavailable: [], preserved: [], source_sessions: [] };
  if (!baseline) return empty;

  const nameKey = normSessionPart(session.name);
  const langKey = normSessionPart(session.language);
  const otherIds = new Set(Object.values(sessions)
    .filter((s) => s.id !== session.id
      && normSessionPart(s.name) === nameKey
      && normSessionPart(s.language) === langKey)
    .map((s) => s.id));

  const done = new Set();
  const skipped = new Set();
  const sourceByText = new Map();
  const sourceSessions = new Set();

  for (const r of rows) {
    if (r.session_id === session.id) {
      if (r.type === 'record') done.add(r.corpus_id);
      else if (r.type === 'skip') skipped.add(r.corpus_id);
      continue;
    }
    if (r.type !== 'record' || !otherIds.has(r.session_id)) continue;
    const srcItem = corpusById.get(r.corpus_id);
    const key = normCorpusText(srcItem ? srcItem.text : r.text);
    if (!key) continue;
    // 同一条语料在源侧可能录过多次，取时间最新的一条
    const prev = sourceByText.get(key);
    if (!prev || String(r.created_at || '') >= String(prev.record.created_at || '')) {
      sourceByText.set(key, { record: r, session: sessions[r.session_id] });
    }
  }

  const items = [];
  const unavailable = [];
  const preserved = [];
  for (const cid of (baseline.corpus_ids || [])) {
    if (done.has(cid)) continue;
    const item = corpusById.get(cid);
    if (!item) continue;
    const src = sourceByText.get(normCorpusText(item.text));
    if (!src) continue;
    if (skipped.has(cid)) { preserved.push(cid); continue; } // 用户主动跳过的不覆盖
    const wavFile = String(src.record.wav_file || '');
    const full = resolveWav(wavFile);
    const wavExists = !!full && full.startsWith(DIRS.recordings + path.sep) && fs.existsSync(full);
    const plan = {
      corpus_id: cid,
      text: item.text,
      from_session_id: src.session.id,
      from_record_id: src.record.record_id || '',
      from_corpus_id: src.record.corpus_id || '',
      from_baseline_id: src.session.baseline_id || '',
      wav_file: wavFile,
      duration_ms: Number(src.record.duration_ms || 0),
      sha256: src.record.sha256 || '',
      source_created_at: src.record.created_at || '',
    };
    if (wavExists) {
      items.push(plan);
      sourceSessions.add(src.session.id);
    } else {
      unavailable.push(plan);
    }
  }
  return { items, unavailable, preserved, source_sessions: [...sourceSessions] };
}

// 执行同步：拷贝 wav 到当前会话目录 + 追加台账（type=record，带 synced_from 溯源）
// 说明（V3.1）：同步与录入并行，前端不再阻塞麦克风，因此执行前必须按最新台账再过滤一次，
// 避免「预检后用户已手工录了同一条」导致重复；整批完成才写一条操作日志。
function applySyncPlan(session, plan) {
  fs.mkdirSync(path.join(DIRS.recordings, session.id), { recursive: true });
  const doneNow = new Set(readLedger()
    .filter((r) => r.session_id === session.id && r.type === 'record')
    .map((r) => r.corpus_id));
  const copied = [];
  const failed = [];
  const skippedAlready = [];
  for (const it of plan.items) {
    if (doneNow.has(it.corpus_id)) { skippedAlready.push(it.corpus_id); continue; }
    const item = corpusById.get(it.corpus_id);
    const srcFull = resolveWav(it.wav_file);
    if (!item || !srcFull.startsWith(DIRS.recordings + path.sep) || !fs.existsSync(srcFull)) {
      failed.push({ corpus_id: it.corpus_id, reason: '源录音文件不存在' });
      continue;
    }
    const recordId = newId('R');
    const relWav = path.join('recordings', session.id, recordId + '_' + it.corpus_id + '.wav');
    try {
      fs.copyFileSync(srcFull, resolveWav(relWav));
    } catch (err) {
      failed.push({ corpus_id: it.corpus_id, reason: '拷贝失败：' + err.message });
      continue;
    }
    const size = fs.statSync(resolveWav(relWav)).size;
    const entry = {
      type: 'record',
      record_id: recordId,
      corpus_id: it.corpus_id,
      text: item.text,
      baseline: item.baseline,
      faq_id: item.faq_id,
      destination: item.destination,
      accent: item.accent || session.language,
      session_id: session.id,
      name: session.name,
      language: session.language,
      wav_file: relWav.replace(/\\/g, '/'),
      size_bytes: size,
      duration_ms: it.duration_ms,
      sha256: it.sha256 || crypto.createHash('sha256').update(fs.readFileSync(resolveWav(relWav))).digest('hex'),
      synced: true,
      synced_from: {
        session_id: it.from_session_id,
        record_id: it.from_record_id,
        corpus_id: it.from_corpus_id,
        baseline_id: it.from_baseline_id,
        created_at: it.source_created_at,
      },
      created_at: nowIso(),
    };
    appendLedger(entry);
    copied.push({
      corpus_id: it.corpus_id,
      record_id: recordId,
      from_session_id: it.from_session_id,
      from_record_id: it.from_record_id,
    });
  }

  // 整批拷贝完成后落一条操作日志，后台「操作日志 / 同步」里能看到本次同步结果
  if (copied.length || failed.length) {
    const sources = [...new Set(copied.map((c) => c.from_session_id))];
    const parts = [`后台同步完成：复用 ${copied.length} 条已录语料`];
    if (failed.length) parts.push(`失败 ${failed.length} 条`);
    if (skippedAlready.length) parts.push(`跳过已录 ${skippedAlready.length} 条`);
    if (sources.length) parts.push(`来源会话 ${sources.join('、')}`);
    appendOpLog('sync', {
      type: 'record',
      session_id: session.id,
      name: session.name,
      language: session.language,
      corpus_count: copied.length,
      source_sessions: sources,
      detail: parts.join('，'),
    });
  }
  return { copied, failed, skipped_already: skippedAlready };
}

function readLedgerEntries() {
  const entries = [];
  const text = fs.readFileSync(FILES.ledger, 'utf8');
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try { entries.push({ line, item: JSON.parse(line) }); } catch (_) { /* 跳过坏行 */ }
  }
  return entries;
}

function readLedger() {
  return readLedgerEntries().map((entry) => entry.item);
}

// 通用 JSONL 读写
function appendJsonLine(file, entry) {
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
}

function readJsonLines(file) {
  const entries = [];
  if (!fs.existsSync(file)) return entries;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try { entries.push({ line, item: JSON.parse(line) }); } catch (_) { /* 跳过坏行 */ }
  }
  return entries;
}

function backupFile(file) {
  const backup = file + '.bak-' + stamp();
  fs.copyFileSync(file, backup);
  return path.basename(backup);
}

function rewriteJsonLines(file, lines) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
  fs.renameSync(tmp, file);
}

const OP_TEXT = {
  create: '生成',
  sync: '同步',
  delete: '删除',
  restore: '恢复',
  purge: '彻底删除',
  datapath: '数据路径',
  storage: '存储告警',
  export: '导出',
};

// 操作日志：生成 / 删除（移入回收站）/ 恢复 / 彻底删除
function appendOpLog(action, entry) {
  const log = {
    op_id: newId('OP'),
    action,
    action_text: OP_TEXT[action] || action,
    time: nowIso(),
    type: (entry && entry.type) || '',
    corpus_id: (entry && entry.corpus_id) || '',
    record_id: (entry && entry.record_id) || '',
    text: (entry && entry.text) || '',
    name: (entry && entry.name) || '',
    language: (entry && entry.language) || '',
    wav_file: (entry && entry.wav_file) || '',
    detail: (entry && entry.detail) || '',
    corpus_count: (entry && entry.corpus_count) || 0,
    source_sessions: (entry && entry.source_sessions) || [],
  };
  appendJsonLine(FILES.oplog, log);
  console.log('[OPLOG]', action, log.corpus_id, log.record_id);
  return log;
}

/* ---------- 数据路径归集：迁移、占用统计（FR-29 / V3.4） ---------- */

// 递归统计目录：返回 { bytes, files }。损坏/不可读的条目跳过，不影响整体统计。
function statTree(dir) {
  let bytes = 0;
  let files = 0;
  let skipped = 0;
  if (!fs.existsSync(dir)) return { bytes, files, skipped };
  const walk = (cur, depth) => {
    if (depth > 24) return;
    let names;
    try { names = fs.readdirSync(cur, { withFileTypes: true }); }
    catch (_) { skipped += 1; return; }
    for (const ent of names) {
      const full = path.join(cur, ent.name);
      try {
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile()) { bytes += fs.statSync(full).size; files += 1; }
      } catch (_) { skipped += 1; }
    }
  };
  walk(dir, 0);
  return { bytes, files, skipped };
}

// 各类数据文件的占用明细（语料基线 / 台账 / 音频 / 操作日志 / 其它）
function storageBreakdown() {
  const dataStat = statTree(DIRS.data);
  const recStat = statTree(DIRS.recordings);
  const sizeOf = (f) => { try { return fs.statSync(f).size; } catch (_) { return 0; } };
  const corpusBytes = sizeOf(FILES.corpus) + sizeOf(FILES.baselines) + sizeOf(FILES.sessions);
  const ledgerBytes = sizeOf(FILES.ledger) + sizeOf(FILES.trash);
  const oplogBytes = sizeOf(FILES.oplog);
  return {
    corpus: corpusBytes,        // 语料基线 + 会话
    ledger: ledgerBytes,        // 台账 + 回收站
    recordings: recStat.bytes,  // 音频文件
    oplog: oplogBytes,          // 操作日志
    other: Math.max(0, dataStat.bytes - corpusBytes - ledgerBytes - oplogBytes),
    total: dataStat.bytes + recStat.bytes,
    wav_count: recStat.files,
    data_files: dataStat.files,
    skipped: dataStat.skipped + recStat.skipped,
  };
}

function dataPathInfo() {
  const bd = storageBreakdown();
  const ratio = quotaBytes > 0 ? (bd.total / quotaBytes * 100) : 0;
  return {
    ok: true,
    data_root: dataRoot || path.join(ROOT, 'data'),
    is_custom: !!dataRoot,
    project_root: ROOT,
    quota_bytes: quotaBytes,
    warn_ratio: warnRatio,
    used_bytes: bd.total,
    used_ratio: Math.round(ratio * 100) / 100,
    over_warn: ratio >= warnRatio,
    breakdown: {
      corpus: bd.corpus,
      ledger: bd.ledger,
      recordings: bd.recordings,
      oplog: bd.oplog,
      other: bd.other,
      wav_count: bd.wav_count,
      data_files: bd.data_files,
    },
  };
}

// 递归复制目录（只复制文件，保留相对结构；目标已存在的同名文件会被覆盖）
function copyTree(src, dest) {
  let copied = 0;
  let bytes = 0;
  if (!fs.existsSync(src)) return { copied, bytes };
  fs.mkdirSync(dest, { recursive: true });
  const walk = (cur, rel, depth) => {
    if (depth > 24) return;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const out = path.join(dest, rel, ent.name);
      if (ent.isDirectory()) walk(full, path.join(rel, ent.name), depth + 1);
      else if (ent.isFile()) {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.copyFileSync(full, out);
        copied += 1;
        bytes += fs.statSync(out).size;
      }
    }
  };
  walk(src, '', 0);
  return { copied, bytes };
}

/**
 * 迁移数据到新路径（FR-29）：先复制到目标，校验数据包完整，再切换配置。
 * 原目录保留不删除（作为备份），绝不覆盖已有且不同的目标数据，除非 allowOverwrite。
 * 返回迁移摘要；失败时抛错，调用方不得切换 dataRoot。
 */
function migrateData(targetRoot) {
  const target = path.resolve(targetRoot);
  if (target === ROOT || target === path.dirname(ROOT)) throw new Error('目标路径不能是项目根目录或其父目录');
  if (target === path.resolve(DIRS.data)) throw new Error('目标路径与当前数据目录相同，无需迁移');

  // 目标不能位于当前数据目录或 recordings 目录内部（否则递归复制自身）
  const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);
  if (inside(target, path.resolve(DIRS.data)) || inside(target, path.resolve(DIRS.recordings))) {
    throw new Error('目标路径不能位于现有数据目录内部');
  }

  // 若目标已有数据文件且非空，要求显式覆盖
  const dataNames = ['corpus.json', 'baselines.json', 'sessions.json', 'ledger.jsonl', 'trash.jsonl', 'oplog.jsonl'];
  const existing = dataNames.filter((n) => fs.existsSync(path.join(target, n)));
  if (existing.length) throw new Error('目标目录已存在数据文件（' + existing.join('、') + '），为避免覆盖请选择空目录');

  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.join(target, 'recordings'), { recursive: true });

  // 1) 复制数据文件
  let dataFiles = 0;
  for (const name of dataNames) {
    const src = path.join(DIRS.data, name);
    if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(target, name)); dataFiles += 1; }
  }
  // 2) 复制音频目录
  const rec = copyTree(DIRS.recordings, path.join(target, 'recordings'));

  // 3) 校验：关键文件 corpus.json 必须存在；wav 数量一致
  if (!fs.existsSync(path.join(target, 'corpus.json'))) throw new Error('迁移后缺少 corpus.json，已中止');
  const srcWav = statTree(DIRS.recordings).files;
  const dstWav = statTree(path.join(target, 'recordings')).files;
  if (srcWav !== dstWav) throw new Error(`音频文件数不一致（源 ${srcWav} / 目标 ${dstWav}），已中止`);

  // 4) 切换配置与路径（此时数据已在目标就绪）
  const from = dataRoot || path.join(ROOT, 'data');
  dataRoot = target;
  applyDataPaths();
  // 内存中的 corpus 指向同一份内容（新路径已复制），无需重新加载，但保险起见刷新
  try { corpus = JSON.parse(fs.readFileSync(FILES.corpus, 'utf8')); corpusById = new Map(corpus.map((it) => [it.id, it])); } catch (_) {}
  saveDataPathConfig();

  appendOpLog('datapath', {
    detail: `数据归集：从 ${from} 迁移到 ${target}（数据文件 ${dataFiles} 个，音频 ${dstWav} 个，原目录已保留）`,
  });
  console.log('[DATAPATH] migrated', from, '->', target, 'data', dataFiles, 'wav', dstWav);

  return {
    from, to: target, data_files: dataFiles, wav_files: dstWav,
    bytes: statTree(target).bytes, kept_source: true,
  };
}

// 删除台账条目 → 移入回收站（保留 wav，支持恢复），并记录操作日志
function moveToTrash(lineNo) {
  const entries = readLedgerEntries();
  if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > entries.length) return null;
  const target = entries[lineNo - 1];
  const backup = backupFile(FILES.ledger);
  const kept = entries.filter((_, index) => index !== lineNo - 1).map((entry) => entry.line);
  rewriteJsonLines(FILES.ledger, kept);

  const trashed = Object.assign({}, target.item, {
    trash_id: newId('T'),
    deleted_at: nowIso(),
    original_line: lineNo,
  });
  appendJsonLine(FILES.trash, trashed);
  appendOpLog('delete', Object.assign({}, target.item, {
    detail: `移入回收站（原台账第 ${lineNo} 条）`,
  }));
  return { backup, item: target.item, trashed, total: kept.length };
}

// 从回收站恢复到台账（wav 保留，直接追加回台账），并记录操作日志
function restoreFromTrash(trashId) {
  const entries = readJsonLines(FILES.trash);
  const hit = entries.find((e) => e.item.trash_id === trashId);
  if (hit && hit.item.trash_kind === 'session') return restoreSession(trashId);
  const idx = entries.findIndex((e) => e.item.trash_id === trashId);
  if (idx < 0) return null;
  const target = entries[idx];
  const backup = backupFile(FILES.trash);
  const kept = entries.filter((_, i) => i !== idx).map((e) => e.line);
  rewriteJsonLines(FILES.trash, kept);

  const restored = Object.assign({}, target.item);
  delete restored.trash_id;
  delete restored.deleted_at;
  delete restored.original_line;
  appendLedger(restored);
  appendOpLog('restore', Object.assign({}, restored, {
    detail: `从回收站恢复语料 ${restored.corpus_id || ''}`,
  }));
  return { backup, item: restored, total: readLedgerEntries().length, trash_total: kept.length };
}

// 从回收站彻底删除（移除记录 + 删除 wav），并记录操作日志
function purgeFromTrash(trashId) {
  const entries = readJsonLines(FILES.trash);
  const hit = entries.find((e) => e.item.trash_id === trashId);
  if (hit && hit.item.trash_kind === 'session') return purgeSession(trashId);
  const idx = entries.findIndex((e) => e.item.trash_id === trashId);
  if (idx < 0) return null;
  const target = entries[idx];
  const backup = backupFile(FILES.trash);
  const kept = entries.filter((_, i) => i !== idx).map((e) => e.line);
  rewriteJsonLines(FILES.trash, kept);

  let wavDeleted = false;
  const item = target.item;
  if (item.type === 'record' && item.wav_file) {
    const full = resolveWav(item.wav_file);
    const recordingsRoot = DIRS.recordings + path.sep;
    if (full.startsWith(recordingsRoot) && fs.existsSync(full)) {
      fs.unlinkSync(full);
      wavDeleted = true;
    }
  }
  appendOpLog('purge', Object.assign({}, item, {
    detail: `彻底删除语料 ${item.corpus_id || ''}${wavDeleted ? '，wav 已移除' : ''}`,
  }));
  return { backup, item, wav_deleted: wavDeleted, total: kept.length };
}

/* ---------- 会话级回收站（FR-45 / V3.20） ----------
 * 删除一个会话 = 该会话全部台账行 + session 对象 + wav 目录整体移入回收站。
 * 安全边界：只按 session_id 过滤台账、只搬 recordings/<session_id>/ 目录。
 * 同步到其它会话的副本在各自会话目录下（applySyncPlan 用 copyFileSync 生成独立文件），
 * 因此本会话的删除/恢复/彻底删除都不会影响其它会话的数据或 wav。
 */
function countWavFiles(dir) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    let st;
    try { st = fs.statSync(full); } catch (_) { continue; }
    if (st.isDirectory()) n += countWavFiles(full);
    else if (/\.wav$/i.test(name)) n++;
  }
  return n;
}

function sessionToTrash(sessionId) {
  const sessions = readSessions();
  const session = sessions[sessionId];
  if (!session) return null;
  const entries = readLedgerEntries();
  const own = entries.filter((e) => e.item.session_id === sessionId);
  const keptLines = entries.filter((e) => e.item.session_id !== sessionId).map((e) => e.line);
  const backup = backupFile(FILES.ledger);
  rewriteJsonLines(FILES.ledger, keptLines);

  const sessionBackup = backupFile(FILES.sessions);
  delete sessions[sessionId];
  writeSessions(sessions);

  // wav 目录整体搬到回收站专用目录；失败则保留原处，仍记录 wav_files 供彻底删除兜底
  const trashId = newId('T');
  const srcDir = path.join(DIRS.recordings, sessionId);
  const dstDir = path.join(DIRS.recordings, '.trash', trashId);
  if (fs.existsSync(srcDir)) {
    try {
      fs.mkdirSync(path.dirname(dstDir), { recursive: true });
      fs.renameSync(srcDir, dstDir);
    } catch (err) {
      console.error('[SESSION_TRASH] wav 目录移动失败，保留原处:', err.message);
    }
  }
  const rows = own.map((e) => e.item);
  const trashed = {
    type: 'session',
    trash_kind: 'session',
    trash_id: trashId,
    deleted_at: nowIso(),
    session_id: sessionId,
    session: session,
    rows: rows,
    record_count: rows.filter((r) => r.type === 'record').length,
    skip_count: rows.filter((r) => r.type === 'skip').length,
    wav_dir_trash: fs.existsSync(dstDir) ? path.join('recordings', '.trash', trashId).replace(/\\/g, '/') : '',
    wav_files: rows.filter((r) => r.type === 'record' && r.wav_file).map((r) => r.wav_file),
    source_session_ids: [...new Set(rows.filter((r) => r.synced_from && r.synced_from.session_id)
      .map((r) => r.synced_from.session_id).filter((id) => id !== sessionId))],
  };
  appendJsonLine(FILES.trash, trashed);
  appendOpLog('delete', {
    type: 'session', session_id: sessionId, name: session.name, language: session.language,
    corpus_count: trashed.record_count,
    detail: `整个会话移入回收站（台账 ${rows.length} 条 / 录音 ${trashed.record_count} 条 / wav ${trashed.record_count} 个）`,
  });
  console.log('[SESSION_TRASH]', sessionId, 'rows', rows.length, 'trash', trashId);
  return {
    backup, session_backup: sessionBackup, trashed,
    ledger_total: keptLines.length, session_total: Object.keys(sessions).length,
  };
}

function restoreSession(trashId) {
  const entries = readJsonLines(FILES.trash);
  const idx = entries.findIndex((e) => e.item.trash_id === trashId && e.item.trash_kind === 'session');
  if (idx < 0) return null;
  const item = entries[idx].item;
  const sessions = readSessions();
  if (sessions[item.session_id]) return { conflict: item.session_id };

  const backup = backupFile(FILES.trash);
  const kept = entries.filter((_, i) => i !== idx).map((e) => e.line);
  rewriteJsonLines(FILES.trash, kept);

  const sessionBackup = backupFile(FILES.sessions);
  sessions[item.session_id] = item.session;
  writeSessions(sessions);

  const ledgerBackup = backupFile(FILES.ledger);
  for (const row of (item.rows || [])) appendLedger(row);

  // wav 从 .trash 目录移回会话目录；目标已存在同名文件时不覆盖旧文件（recordId 唯一，正常不会撞名）
  const trashDir = item.wav_dir_trash ? resolveWav(item.wav_dir_trash) : '';
  const targetDir = path.join(DIRS.recordings, item.session_id);
  if (trashDir && fs.existsSync(trashDir) && path.basename(path.dirname(trashDir)) === '.trash') {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of fs.readdirSync(trashDir)) {
      const to = path.join(targetDir, name);
      if (!fs.existsSync(to)) fs.renameSync(path.join(trashDir, name), to);
    }
    try { fs.rmdirSync(trashDir); } catch (_) { /* 非空则保留，避免丢文件 */ }
  }
  appendOpLog('restore', {
    type: 'session', session_id: item.session_id, name: (item.session || {}).name,
    language: (item.session || {}).language, corpus_count: item.record_count || 0,
    detail: `从回收站恢复会话 ${item.session_id}（录音 ${item.record_count || 0} 条）`,
  });
  console.log('[SESSION_RESTORE]', item.session_id, 'rows', (item.rows || []).length);
  return {
    item, backup, session_backup: sessionBackup, ledger_backup: ledgerBackup,
    total: readLedgerEntries().length, trash_total: kept.length, session_total: Object.keys(sessions).length,
  };
}

function purgeSession(trashId) {
  const entries = readJsonLines(FILES.trash);
  const idx = entries.findIndex((e) => e.item.trash_id === trashId && e.item.trash_kind === 'session');
  if (idx < 0) return null;
  const item = entries[idx].item;
  const backup = backupFile(FILES.trash);
  const kept = entries.filter((_, i) => i !== idx).map((e) => e.line);
  rewriteJsonLines(FILES.trash, kept);

  let wavDeleted = 0;
  // 只删本回收站条目的 .trash 子目录，绝不触碰其它会话目录
  const trashDir = item.wav_dir_trash ? resolveWav(item.wav_dir_trash) : '';
  if (trashDir && path.basename(path.dirname(trashDir)) === '.trash' && fs.existsSync(trashDir)) {
    wavDeleted = countWavFiles(trashDir);
    fs.rmSync(trashDir, { recursive: true, force: true });
  } else {
    // 兜底：按 wav_files 逐个删，严格限定在本会话目录内
    const prefix = path.join(DIRS.recordings, item.session_id) + path.sep;
    for (const rel of (item.wav_files || [])) {
      const full = resolveWav(rel);
      if (full.startsWith(prefix) && fs.existsSync(full)) { fs.unlinkSync(full); wavDeleted++; }
    }
  }
  appendOpLog('purge', {
    type: 'session', session_id: item.session_id, name: (item.session || {}).name,
    language: (item.session || {}).language, corpus_count: item.record_count || 0,
    detail: `彻底删除会话 ${item.session_id}，wav 移除 ${wavDeleted} 个（其它会话同步副本不受影响）`,
  });
  console.log('[SESSION_PURGE]', item.session_id, 'wav', wavDeleted);
  return { item, backup, wav_deleted: wavDeleted, total: kept.length };
}

function appendLedger(entry) {
  fs.appendFileSync(FILES.ledger, JSON.stringify(entry) + '\n', 'utf8');
}

function newId(prefix) {
  return prefix + Date.now().toString(36).toUpperCase() + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function send(res, status, body, headers = {}) {
  const isBuffer = Buffer.isBuffer(body);
  const payload = isBuffer ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, Object.assign({
    'Content-Type': isBuffer ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  }, headers));
  res.end(payload);
}

function jsonError(res, status, message) {
  send(res, status, { ok: false, error: message });
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大（上限 20MB）'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req, 1024 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { throw new Error('JSON 格式错误'); }
}

function safeName(value) {
  return String(value || '').trim().slice(0, 100);
}

function isWav(buf) {
  return buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
}

function checkAdmin(req, res) {
  if (!ADMIN_TOKEN) return true;
  const supplied = String(req.headers['x-admin-token'] || '');
  if (supplied === ADMIN_TOKEN) return true;
  // 登录后签发的会话令牌
  const expires = authSessions.get(supplied);
  if (expires && expires > Date.now()) return true;
  if (expires) authSessions.delete(supplied);
  // audio 标签无法自定义请求头，允许 ?token= 作为等价凭据
  try {
    const queryToken = new URL(req.url, 'http://localhost').searchParams.get('token');
    if (queryToken === ADMIN_TOKEN || (queryToken && authSessions.get(queryToken) > Date.now())) return true;
  } catch (_) { /* ignore */ }
  jsonError(res, 401, '需要管理员登录');
  return false;
}

function csvCell(value) {
  const s = value === undefined || value === null ? '' : String(value);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function ledgerCsv(rows) {
  const cols = ['created_at', 'record_id', 'corpus_id', 'text', 'session_id', 'name', 'language', 'accent', 'duration_ms', 'size_bytes', 'sha256', 'wav_file', 'type'];
  const head = cols.join(',');
  const lines = rows.map((r) => cols.map((c) => csvCell(r[c])).join(','));
  return '\uFEFF' + [head, ...lines].join('\r\n') + '\r\n';
}

/* ---------- 会话导出 ZIP（FR-44 / V3.19） ----------
 * 零第三方依赖：ZIP store 模式（wav 本身压缩收益低），UTF-8 文件名标志。
 * 只读取 wav / 台账生成映射表，绝不改动源数据。
 */
const CRC32_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function zipTimestamp(date) {
  const y = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((y - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

// entries: [{ name: '包内相对路径', data: Buffer }] → ZIP Buffer
function zipStore(entries) {
  const ts = zipTimestamp(new Date());
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const crc = crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0x0800, 6);      // UTF-8 filename
    local.writeUInt16LE(0, 8);           // store
    local.writeUInt16LE(ts.time, 10);
    local.writeUInt16LE(ts.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0); // central directory header
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(ts.time, 12);
    central.writeUInt16LE(ts.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}

function sessionMappingCsv(rows) {
  const cols = [
    ['wav_file', '语音文件'], ['corpus_id', '语料ID'], ['text', '语料文本'],
    ['record_id', '录音ID'], ['duration_ms', '时长毫秒'], ['size_bytes', '字节数'],
    ['sha256', 'SHA256'], ['name', '姓名'], ['language', '语种'], ['accent', '口音'],
    ['created_at', '创建时间'], ['synced', '同步'],
  ];
  const head = cols.map(([, label]) => csvCell(label)).join(',');
  const lines = rows.map((r) => cols.map(([key]) => csvCell(r[key])).join(','));
  return '\uFEFF' + [head, ...lines].join('\r\n') + '\r\n';
}

function buildSessionZip(session, rows) {
  const entries = [], missing = [];
  for (const r of rows) {
    const rel = r.wav_file || path.join('recordings', session.id, (r.record_id || '') + '_' + (r.corpus_id || '') + '.wav');
    const abs = resolveWav(rel);
    const base = path.basename(rel);
    if (fs.existsSync(abs)) entries.push({ name: 'wav/' + base, data: fs.readFileSync(abs) });
    else missing.push(base);
  }
  const manifest = {
    session_id: session.id,
    name: session.name || '',
    language: session.language || '',
    baseline_id: session.baseline_id || '',
    baseline_name: session.baseline_name || '',
    created_at: session.created_at || '',
    updated_at: session.updated_at || '',
    last_seen_at: session.last_seen_at || '',
    exported_at: nowIso(),
    record_count: rows.length,
    wav_count: entries.length,
    missing_wav: missing,
    files: {
      'mapping.csv': '语音文件 ↔ 语料 text 映射表（UTF-8 BOM）',
      'session.json': '会话元数据与导出清单',
      'wav/': '录音 WAV 文件目录',
    },
  };
  entries.unshift(
    { name: 'mapping.csv', data: Buffer.from(sessionMappingCsv(rows), 'utf8') },
    { name: 'session.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
  );
  return { zip: zipStore(entries), manifest };
}

function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

const CORPUS_HEADERS = ['id', 'text', 'faq_id', 'destination', 'baseline', 'accent'];
const HEADER_ALIASES = {
  id: ['id', '语料id', '语料编号', '序号'],
  text: ['text', '语料text', '语料文本', '拼接text', '语料内容'],
  faq_id: ['faq_id', 'faqid', '分组id'],
  destination: ['destination', '目的地'],
  baseline: ['baseline', '基线原文', '原始text'],
  accent: ['accent', '口音', '语种'],
};

function normalizeHeader(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '');
}

function corpusTemplateCsv() {
  const lines = [CORPUS_HEADERS.join(',')];
  for (const item of corpus.slice(0, 2)) {
    lines.push(CORPUS_HEADERS.map((c) => csvCell(item[c])).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function nextCorpusId(used) {
  let n = 1;
  while (used.has('C' + String(n).padStart(3, '0'))) n++;
  return 'C' + String(n).padStart(3, '0');
}

function nextBaselineId() {
  const used = new Set(baselines.map((b) => b.id));
  let n = 1;
  while (used.has('B' + String(n).padStart(3, '0'))) n++;
  return 'B' + String(n).padStart(3, '0');
}

function buildImportedCorpus(csvText, mode) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return { error: 'CSV 至少需要表头和 1 行语料' };
  const header = rows[0].map(normalizeHeader);
  const index = {};
  for (const field of CORPUS_HEADERS) {
    const candidates = HEADER_ALIASES[field].map(normalizeHeader);
    index[field] = header.findIndex((h) => candidates.includes(h));
  }
  if (index.text < 0) return { error: '未找到 text 列，请使用模板下载后填写（支持 text / 语料text / 语料文本）' };

  const base = mode === 'replace' ? [] : corpus.slice();
  const items = base.slice();
  const used = new Set(items.map((i) => i.id));
  const seenText = new Set(items.map((i) => i.text));
  const warnings = [];
  let added = 0;

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const get = (field) => (index[field] >= 0 ? String(row[index[field]] || '').trim() : '');
    const text = get('text');
    if (!text) { warnings.push(`第 ${r + 1} 行 text 为空，已跳过`); continue; }
    let id = get('id');
    if (!id) id = nextCorpusId(used);
    if (used.has(id)) {
      warnings.push(`第 ${r + 1} 行 ID ${id} 已存在，自动改为新 ID`);
      id = nextCorpusId(used);
    }
    used.add(id);
    if (seenText.has(text)) warnings.push(`第 ${r + 1} 行 text 与已有语料重复：${text}`);
    seenText.add(text);
    items.push({
      id,
      source_no: 0,
      faq_id: get('faq_id'),
      destination: get('destination'),
      baseline: get('baseline') || text,
      text,
      accent: get('accent'),
    });
    added++;
  }
  if (!added) return { error: '没有可导入的有效语料行' };
  return { items, added, warnings };
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(DIRS.public, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(DIRS.public)) return jsonError(res, 403, '禁止访问');
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return jsonError(res, 404, '文件不存在');
  const ext = path.extname(filePath).toLowerCase();
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon' };
  send(res, 200, fs.readFileSync(filePath), { 'Content-Type': types[ext] || 'application/octet-stream' });
}

const handler = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    let m;

    if (req.method === 'GET' && p === '/api/health') {
      return send(res, 200, {
        ok: true, corpus_count: corpus.length, baseline_count: baselines.length,
        ledger_count: readLedgerEntries().length,
        trash_count: readJsonLines(FILES.trash).length,
        oplog_count: readJsonLines(FILES.oplog).length,
        protocol: process.env.HTTPS_CERT ? 'https' : 'http', time: new Date().toISOString(),
      });
    }

    if (req.method === 'GET' && p === '/api/corpus') {
      const baselineId = url.searchParams.get('baseline');
      if (!baselineId) {
        return send(res, 200, { ok: true, total: corpus.length, items: corpus });
      }
      const baseline = findBaseline(baselineId);
      if (!baseline) return jsonError(res, 404, '语料基线不存在');
      if (!baseline.enabled) return jsonError(res, 409, '语料基线已关闭');
      const ids = new Set(baseline.corpus_ids || []);
      const items = corpus.filter((item) => ids.has(item.id));
      return send(res, 200, { ok: true, baseline: baseline.id, total: items.length, items });
    }

    // 公开接口：采集页语料基线选择器只需要启用基线的名称/语料数，不需要管理员令牌
    if (req.method === 'GET' && p === '/api/baselines/options') {
      const items = baselines
        .filter((b) => b.enabled && baselineCorpusCount(b) > 0)
        .map((b) => ({
          id: b.id, name: b.name, description: b.description || '',
          corpus_count: baselineCorpusCount(b), is_default: !!b.is_default,
        }));
      const fallback = baselines.find((b) => b.enabled && b.is_default)
        || baselines.find((b) => b.enabled);
      return send(res, 200, {
        ok: true, default_id: fallback ? fallback.id : '', total: items.length, items,
      });
    }

    if (req.method === 'POST' && p === '/api/admin/login') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (username !== ADMIN_USER || password !== ADMIN_PASS) {
        return jsonError(res, 401, '账号或密码不正确');
      }
      const token = issueAdminToken();
      console.log('[ADMIN_LOGIN]', username);
      return send(res, 200, { ok: true, token, username, expires_in: AUTH_TTL_MS / 1000 });
    }

    if (req.method === 'POST' && p === '/api/admin/logout') {
      const token = String(req.headers['x-admin-token'] || '');
      if (token) authSessions.delete(token);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/corpus/template') {
      if (!checkAdmin(req, res)) return;
      return send(res, 200, Buffer.from(corpusTemplateCsv(), 'utf8'), {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="corpus_template.csv"',
      });
    }

    if (req.method === 'POST' && p === '/api/corpus/import') {
      if (!checkAdmin(req, res)) return;
      const body = await readJsonBody(req);
      // 导入即新增独立语料基线：语料池只追加（冲突 ID 自动重编号），既有基线与全局默认不受影响
      const result = buildImportedCorpus(body.csv, 'append');
      if (result.error) return jsonError(res, 400, result.error);
      const backup = FILES.corpus + '.bak-' + stamp();
      fs.copyFileSync(FILES.corpus, backup);
      setCorpus(result.items);
      const newIds = result.items.slice(result.items.length - result.added).map((item) => item.id);
      const time = nowIso();
      const baseline = {
        id: nextBaselineId(),
        name: String(body.name || '').trim() || ('导入基线-' + stamp()),
        description: `由 CSV 导入创建（${result.added} 条）`,
        enabled: true,
        is_default: false,
        corpus_ids: newIds,
        created_at: time,
        updated_at: time,
      };
      baselines.push(baseline);
      saveBaselines(baselines);
      console.log('[IMPORT]', 'added', result.added, 'total', result.items.length, 'baseline', baseline.id, baseline.name);
      return send(res, 200, {
        ok: true, added: result.added, total: result.items.length,
        baseline_id: baseline.id, baseline_name: baseline.name, baseline_count: newIds.length,
        warnings: result.warnings, backup: path.basename(backup),
      });
    }

    if (req.method === 'GET' && p === '/api/baselines') {
      if (!checkAdmin(req, res)) return;
      return send(res, 200, { ok: true, total: baselines.length, items: baselines.map(baselineSummary) });
    }

    m = p.match(/^\/api\/baselines\/([A-Za-z0-9_-]+)\/corpus$/);
    if (req.method === 'GET' && m) {
      if (!checkAdmin(req, res)) return;
      const baseline = findBaseline(m[1]);
      if (!baseline) return jsonError(res, 404, '语料基线不存在');
      const ids = new Set(baseline.corpus_ids || []);
      const items = corpus.filter((item) => ids.has(item.id));
      return send(res, 200, { ok: true, baseline: baselineSummary(baseline), total: items.length, items });
    }

    m = p.match(/^\/api\/baselines\/([A-Za-z0-9_-]+)\/state$/);
    if (req.method === 'POST' && m) {
      if (!checkAdmin(req, res)) return;
      const body = await readJsonBody(req);
      const current = findBaseline(m[1]);
      if (!current) return jsonError(res, 404, '语料基线不存在');
      const enabled = body.enabled === undefined ? !current.enabled : !!body.enabled;
      const updated = setBaselineEnabled(m[1], enabled);
      return send(res, 200, { ok: true, item: baselineSummary(updated), items: baselines.map(baselineSummary) });
    }

    m = p.match(/^\/api\/baselines\/([A-Za-z0-9_-]+)\/default$/);
    if (req.method === 'POST' && m) {
      if (!checkAdmin(req, res)) return;
      const updated = setBaselineDefault(m[1]);
      if (!updated) return jsonError(res, 404, '语料基线不存在');
      return send(res, 200, { ok: true, item: baselineSummary(updated), items: baselines.map(baselineSummary) });
    }

    if (req.method === 'GET' && p === '/api/sessions') {
      if (!checkAdmin(req, res)) return;
      const sessions = readSessions();
      const ledgerRows = readLedger();
      // 计数口径（V3.2）：按语料去重，且只统计该会话当前基线内的语料。
      // 同一语料重录、同步副本被真人录音替换都会在台账留下多行，直接数行会把「已录」撑大。
      const doneBySession = new Map();
      const skippedBySession = new Map();
      const lastBySession = new Map();
      for (const r of ledgerRows) {
        if (r.type !== 'record' && r.type !== 'skip') continue;
        const bucket = r.type === 'record' ? doneBySession : skippedBySession;
        if (!bucket.has(r.session_id)) bucket.set(r.session_id, new Set());
        bucket.get(r.session_id).add(r.corpus_id);
        const at = String(r.created_at || '');
        if (at > String(lastBySession.get(r.session_id) || '')) lastBySession.set(r.session_id, at);
      }
      const items = Object.values(sessions).map((s) => {
        const baseline = s.baseline_id ? findBaseline(s.baseline_id) : null;
        const ids = (baseline ? (baseline.corpus_ids || []) : []).filter((id) => corpusById.has(id));
        const doneAll = doneBySession.get(s.id) || new Set();
        const skipAll = skippedBySession.get(s.id) || new Set();
        const recorded = ids.filter((id) => doneAll.has(id)).length;
        const skipped = ids.filter((id) => !doneAll.has(id) && skipAll.has(id)).length;
        const total = ids.length;
        const last = lastBySession.get(s.id) || '';
        return {
          id: s.id,
          name: s.name || '',
          language: s.language || '',
          baseline_id: s.baseline_id || '',
          baseline_name: s.baseline_name || (baseline ? baseline.name : ''),
          baseline_total: total,
          recorded,
          skipped,
          pending: Math.max(0, total - recorded - skipped),
          progress: total ? Math.min(100, Math.round((recorded / total) * 100)) : 0,
          created_at: s.created_at || '',
          updated_at: s.updated_at || s.created_at || '',
          last_activity_at: last || s.updated_at || s.created_at || '',
        };
      }).sort((a, b) => String(b.last_activity_at).localeCompare(String(a.last_activity_at)));

      return send(res, 200, {
        ok: true,
        total: items.length,
        items,
        summary: {
          users: new Set(items.map((i) => normSessionPart(i.name))).size,
          languages: [...new Set(items.map((i) => i.language).filter(Boolean))],
          baselines: new Set(items.map((i) => i.baseline_id).filter(Boolean)).size,
          recorded: items.reduce((n, i) => n + i.recorded, 0),
          active: items.filter((i) => i.recorded > 0).length,
        },
      });
    }

    if (req.method === 'POST' && p === '/api/sessions') {
      const body = await readJsonBody(req);
      const name = safeName(body.name);
      const language = safeName(body.language);
      if (!name || !language) return jsonError(res, 400, '姓名和语种不能为空');

      // 会话身份 = 用户 + 语种 + 语料基线；未指定基线时取全局默认基线
      const requested = String(body.baseline_id || '').trim();
      const fallbackBaseline = baselines.find((b) => b.is_default) || baselines[0];
      const baselineId = requested || (fallbackBaseline ? fallbackBaseline.id : '');
      const baseline = baselineId ? findBaseline(baselineId) : null;
      if (requested && !baseline) return jsonError(res, 404, '语料基线不存在');

      const keyHash = sessionKeyHash(name, language, baselineId);
      const sessions = readSessions();
      const list = Object.values(sessions);

      // 1) 同一组合 → 复用已有会话（进度、文件夹、台账全部延续）
      let session = list.find((s) => sessionIdentityHash(s) === keyHash);

      // 2) 兼容升级前的历史会话（无 baseline_id）：姓名+语种一致则认领，避免历史录音被切成两个会话
      if (!session) {
        session = list.find((s) => !s.baseline_id
          && normSessionPart(s.name) === normSessionPart(name)
          && normSessionPart(s.language) === normSessionPart(language));
      }

      if (session) {
        const now = nowIso();
        session.name = name;
        session.language = language;
        session.baseline_id = baselineId;
        session.baseline_name = baseline ? baseline.name : (session.baseline_name || '');
        session.session_key = keyHash;
        session.updated_at = now;
        session.last_seen_at = now;
        sessions[session.id] = session;
        writeSessions(sessions);
        return send(res, 200, { ok: true, reused: true, session });
      }

      const id = uniqueSessionId(keyHash, sessions);
      const now = nowIso();
      const created = {
        id,
        name,
        language,
        baseline_id: baselineId,
        baseline_name: baseline ? baseline.name : '',
        session_key: keyHash,
        created_at: now,
        updated_at: now,
        last_seen_at: now,
        folder: path.join('recordings', id),
      };
      sessions[id] = created;
      writeSessions(sessions);
      fs.mkdirSync(path.join(DIRS.recordings, id), { recursive: true });
      console.log('[SESSION]', id, name, language, baselineId, '(new)');
      return send(res, 201, { ok: true, reused: false, session: created });
    }

    // 整个会话移入回收站：台账行 + session 对象 + wav 目录（FR-45 / V3.20）
    // 只按 session_id 过滤，其它会话从本会话同步的副本在各自目录，不受影响
    m = p.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/trash$/);
    if (req.method === 'POST' && m) {
      if (!checkAdmin(req, res)) return;
      const result = sessionToTrash(m[1]);
      if (!result) return jsonError(res, 404, '会话不存在');
      return send(res, 200, {
        ok: true, session_id: m[1], trash_id: result.trashed.trash_id,
        record_count: result.trashed.record_count, skip_count: result.trashed.skip_count,
        source_session_ids: result.trashed.source_session_ids,
        ledger_total: result.ledger_total, session_total: result.session_total,
        backup: result.backup, session_backup: result.session_backup,
      });
    }

    // 同步预检（只读）：本次进入会话能复用多少条已录语料、预计耗时（前端倒计时用）
    m = p.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/sync-preview$/);
    if (req.method === 'GET' && m) {
      const sessions = readSessions();
      const session = sessions[m[1]];
      if (!session) return jsonError(res, 404, '会话不存在');
      const plan = buildSyncPlan(session, sessions);
      return send(res, 200, {
        ok: true,
        total: plan.items.length,
        estimated_ms: estimateSyncMs(plan.items.length),
        source_sessions: plan.source_sessions,
        preserved: plan.preserved.length,
        unavailable: plan.unavailable.length,
        // 完整 ID 列表：前端据此立即把待录语料重算（items 仅返回前 50 条明细）
        corpus_ids: plan.items.map((it) => it.corpus_id),
        items: plan.items.slice(0, 50).map((it) => ({
          corpus_id: it.corpus_id,
          text: it.text,
          from_session_id: it.from_session_id,
          from_baseline_id: it.from_baseline_id,
        })),
      });
    }

    // 执行同步：命中即拷贝，幂等（已录过的语料不会重复生成台账）
    m = p.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/sync$/);
    if (req.method === 'POST' && m) {
      const sessions = readSessions();
      const session = sessions[m[1]];
      if (!session) return jsonError(res, 404, '会话不存在');
      const started = Date.now();
      const plan = buildSyncPlan(session, sessions);
      const result = applySyncPlan(session, plan);
      if (result.copied.length) {
        session.updated_at = nowIso();
        writeSessions(sessions);
      }
      console.log('[SYNC]', session.id, 'copied', result.copied.length,
        'failed', result.failed.length, 'preserved', plan.preserved.length, 'ms', Date.now() - started);
      return send(res, 200, {
        ok: true,
        copied: result.copied.length,
        copied_items: result.copied,
        failed: result.failed,
        skipped_already: result.skipped_already.length,
        preserved: plan.preserved.length,
        unavailable: plan.unavailable.length,
        source_sessions: plan.source_sessions,
        elapsed_ms: Date.now() - started,
      });
    }

    m = p.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'GET' && m) {
      const sessions = readSessions();
      const session = sessions[m[1]];
      if (!session) return jsonError(res, 404, '会话不存在');
      const rows = readLedger().filter((r) => r.session_id === session.id && r.type === 'record');
      return send(res, 200, { ok: true, session, recorded: rows.map((r) => r.corpus_id), recorded_count: rows.length });
    }

    m = p.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/progress$/);
    if (req.method === 'GET' && m) {
      const sessions = readSessions();
      const session = sessions[m[1]];
      if (!session) return jsonError(res, 404, '会话不存在');
      const rows = readLedger().filter((r) => r.session_id === session.id);
      return send(res, 200, {
        ok: true,
        recorded: rows.filter((r) => r.type === 'record').map((r) => r.corpus_id),
        skipped: rows.filter((r) => r.type === 'skip').map((r) => r.corpus_id),
      });
    }

    if (req.method === 'POST' && p === '/api/records') {
      const sessionId = String(req.headers['x-session-id'] || '');
      const corpusId = String(req.headers['x-corpus-id'] || '');
      const sessions = readSessions();
      const session = sessions[sessionId];
      const item = corpusById.get(corpusId);
      if (!session) return jsonError(res, 404, '会话不存在，请重新填写姓名和语种');
      if (!item) return jsonError(res, 400, '语料 ID 不存在');
      const audio = await readBody(req);
      if (!isWav(audio)) return jsonError(res, 400, '音频必须为 16-bit PCM WAV 格式');
      if (audio.length > 20 * 1024 * 1024) return jsonError(res, 400, '音频文件过大');

      // 并发保护（V3.1）：同步与录入并行时，若后台刚为这条语料拷贝过录音，
      // 以本次真人录音为准——移除同步副本与其 wav，避免同一语料两条台账。
      let replacedSynced = '';
      try {
        const entries = readLedgerEntries();
        const hit = entries.find((e) => e.item.session_id === sessionId
          && e.item.corpus_id === corpusId
          && e.item.type === 'record'
          && e.item.synced === true);
        if (hit) {
          backupFile(FILES.ledger);
          rewriteJsonLines(FILES.ledger, entries.filter((e) => e !== hit).map((e) => e.line));
          const oldWav = resolveWav(hit.item.wav_file);
          if (oldWav && oldWav.startsWith(DIRS.recordings + path.sep) && fs.existsSync(oldWav)) fs.unlinkSync(oldWav);
          replacedSynced = hit.item.record_id || '';
          console.log('[SAVE] replace synced copy', replacedSynced, 'by real record', corpusId);
        }
      } catch (err) {
        console.log('[SAVE] replace synced copy failed:', err.message);
      }

      const recordId = newId('R');
      const wavFile = path.join('recordings', sessionId, recordId + '_' + corpusId + '.wav');
      fs.writeFileSync(resolveWav(wavFile), audio);
      const entry = {
        type: 'record',
        record_id: recordId,
        corpus_id: corpusId,
        text: item.text,
        baseline: item.baseline,
        faq_id: item.faq_id,
        destination: item.destination,
        accent: item.accent || session.language,
        session_id: sessionId,
        name: session.name,
        language: session.language,
        wav_file: wavFile.replace(/\\/g, '/'),
        size_bytes: audio.length,
        duration_ms: Number(req.headers['x-duration-ms'] || 0),
        sha256: crypto.createHash('sha256').update(audio).digest('hex'),
        created_at: new Date().toISOString(),
      };
      appendLedger(entry);
      appendOpLog('create', Object.assign({}, entry, {
        detail: `生成录音 ${recordId}（${corpusId}）${replacedSynced ? `，替换后台同步副本 ${replacedSynced}` : ''}`,
      }));
      console.log('[SAVE]', recordId, corpusId, session.name, entry.wav_file);
      return send(res, 201, { ok: true, record: entry, replaced_synced: replacedSynced });
    }

    if (req.method === 'POST' && p === '/api/skips') {
      const body = await readJsonBody(req);
      const sessions = readSessions();
      const session = sessions[String(body.session_id || '')];
      const item = corpusById.get(String(body.corpus_id || ''));
      if (!session || !item) return jsonError(res, 400, '会话或语料无效');
      const skipEntry = {
        type: 'skip', record_id: '', corpus_id: item.id, text: item.text,
        session_id: session.id, name: session.name, language: session.language,
        created_at: new Date().toISOString(),
      };
      appendLedger(skipEntry);
      appendOpLog('create', Object.assign({}, skipEntry, { detail: `跳过语料 ${item.id}（未录音）` }));
      console.log('[SKIP]', session.id, item.id);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && (p === '/api/ledger' || p === '/api/export')) {
      if (!checkAdmin(req, res)) return;
      const rows = readLedger().map((row, index) => Object.assign({ _line: index + 1 }, row));
      const sessionId = url.searchParams.get('session');
      const filtered = sessionId ? rows.filter((r) => r.session_id === sessionId) : rows;
      if (p === '/api/export') {
        return send(res, 200, Buffer.from(ledgerCsv(filtered), 'utf8'), {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="corpus_ledger.csv"',
        });
      }
      return send(res, 200, { ok: true, total: filtered.length, rows: filtered });
    }

    // 会话导出：会话下全部 wav + 映射表 + 会话元数据打包成 zip（FR-44 / V3.19）
    if (req.method === 'GET' && p === '/api/session-export') {
      if (!checkAdmin(req, res)) return;
      const sessionId = String(url.searchParams.get('session') || '');
      if (!sessionId) return jsonError(res, 400, '请先选择会话');
      const sessions = readSessions();
      const session = sessions[sessionId];
      if (!session) return jsonError(res, 404, '会话不存在');
      const rows = readLedger().filter((r) => r.session_id === sessionId && r.type === 'record');
      if (!rows.length) return jsonError(res, 400, '该会话暂无录音，无法导出');
      const built = buildSessionZip(session, rows);
      const asciiName = sessionId.replace(/[^A-Za-z0-9_-]/g, '_');
      const fullName = encodeURIComponent(sessionId + '_' + (session.name || 'session'));
      appendOpLog('export', {
        type: 'session', record_id: sessionId,
        name: session.name || '', language: session.language || '',
        corpus_count: rows.length,
        detail: `导出会话包（wav ${built.manifest.wav_count} 个，缺失 ${built.manifest.missing_wav.length} 个）`,
      });
      console.log('[EXPORT]', sessionId, 'wav=' + built.manifest.wav_count, 'bytes=' + built.zip.length);
      return send(res, 200, built.zip, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${asciiName}.zip"; filename*=UTF-8''${fullName}.zip`,
      });
    }

    // 删除台账条目 → 移入回收站（wav 保留，可恢复）
    if (req.method === 'POST' && p === '/api/ledger/delete') {
      if (!checkAdmin(req, res)) return;
      const body = await readJsonBody(req);
      const lineNo = Number(body.line);
      const result = moveToTrash(lineNo);
      if (!result) return jsonError(res, 400, '台账行号无效或记录不存在');
      console.log('[TRASH_ADD]', lineNo, result.item.type, result.item.corpus_id || '', result.trashed.trash_id);
      return send(res, 200, {
        ok: true, line: lineNo, total: result.total,
        moved: {
          type: result.item.type,
          record_id: result.item.record_id || '',
          corpus_id: result.item.corpus_id || '',
          wav_file: result.item.wav_file || '',
          trash_id: result.trashed.trash_id,
          wav_kept: true,
        },
        backup: result.backup,
      });
    }

    // 回收站列表
    if (req.method === 'GET' && p === '/api/trash') {
      if (!checkAdmin(req, res)) return;
      const rows = readJsonLines(FILES.trash).map((entry, index) => Object.assign({ _line: index + 1 }, entry.item));
      return send(res, 200, { ok: true, total: rows.length, rows });
    }

    // 回收站 → 恢复到台账
    if (req.method === 'POST' && p === '/api/trash/restore') {
      if (!checkAdmin(req, res)) return;
      const body = await readJsonBody(req);
      const result = restoreFromTrash(String(body.trash_id || ''));
      if (!result) return jsonError(res, 400, '回收站记录不存在');
      if (result.conflict) return jsonError(res, 409, `会话 ID ${result.conflict} 已被新会话占用，无法恢复`);
      console.log('[TRASH_RESTORE]', result.item.trash_kind === 'session' ? result.item.session_id : result.item.corpus_id || '', body.trash_id);
      return send(res, 200, {
        ok: true, trash_id: body.trash_id, total: result.total, trash_total: result.trash_total,
        session_total: result.session_total,
        restored: {
          type: result.item.trash_kind === 'session' ? 'session' : (result.item.type || ''),
          session_id: result.item.session_id || '', record_id: result.item.record_id || '',
          corpus_id: result.item.corpus_id || '', wav_file: result.item.wav_file || '',
        },
        backup: result.backup,
      });
    }

    // 回收站 → 彻底删除（含 wav）
    if (req.method === 'POST' && p === '/api/trash/purge') {
      if (!checkAdmin(req, res)) return;
      const body = await readJsonBody(req);
      const result = purgeFromTrash(String(body.trash_id || ''));
      if (!result) return jsonError(res, 400, '回收站记录不存在');
      console.log('[TRASH_PURGE]', result.item.trash_kind === 'session' ? result.item.session_id : result.item.corpus_id || '', body.trash_id);
      return send(res, 200, {
        ok: true, trash_id: body.trash_id, total: result.total,
        purged: {
          type: result.item.trash_kind === 'session' ? 'session' : (result.item.type || ''),
          session_id: result.item.session_id || '', record_id: result.item.record_id || '',
          corpus_id: result.item.corpus_id || '', wav_file: result.item.wav_file || '',
          wav_deleted: result.wav_deleted,
        },
        backup: result.backup,
      });
    }

    // 操作日志（倒序，最新在前）
    if (req.method === 'GET' && p === '/api/oplog') {
      if (!checkAdmin(req, res)) return;
      const rows = readJsonLines(FILES.oplog).map((entry, index) => Object.assign({ _line: index + 1 }, entry.item)).reverse();
      return send(res, 200, { ok: true, total: rows.length, rows });
    }

    // 数据路径：只读统计（路径 / 配额 / 占用 / 报警状态）
    if (req.method === 'GET' && p === '/api/datapath') {
      if (!checkAdmin(req, res)) return;
      return send(res, 200, dataPathInfo());
    }

    // 数据路径：更新配额/报警比例；若提供 data_root 且与当前不同则执行迁移
    if (req.method === 'POST' && p === '/api/datapath') {
      if (!checkAdmin(req, res)) return;
      const body = await readBody(req);
      let input;
      try { input = JSON.parse(body.toString('utf8') || '{}'); }
      catch (_) { return jsonError(res, 400, '请求体不是合法 JSON'); }

      const result = { ok: true };
      // 1) 配额与报警比例（始终可改）
      let quotaChanged = false;
      if (input.quota_bytes !== undefined) {
        const q = Number(input.quota_bytes);
        if (!Number.isFinite(q) || q <= 0 || q > 1024 * 1024 * 1024 * 1024) return jsonError(res, 400, '配额大小须为正数且不超过 1TB');
        if (q !== quotaBytes) { quotaBytes = q; quotaChanged = true; }
      }
      let warnChanged = false;
      if (input.warn_ratio !== undefined) {
        const r = Number(input.warn_ratio);
        if (!Number.isFinite(r) || r <= 0 || r > 100) return jsonError(res, 400, '报警比例须在 0~100 之间');
        if (r !== warnRatio) { warnRatio = r; warnChanged = true; }
      }
      // 2) 路径迁移（可选）
      let migrateError = null;
      if (input.data_root !== undefined && String(input.data_root).trim()) {
        let root = String(input.data_root).trim();
        if (!path.isAbsolute(root)) return jsonError(res, 400, '数据路径必须是绝对路径（如 /data 或 D:\\corpus-data）');
        // 幂等：传入路径等于当前生效路径时视为「无需迁移」（例如用户只改配额、路径框保留了原值）
        const effective = dataRoot ? path.resolve(dataRoot) : path.resolve(DIRS.data);
        if (path.resolve(root) !== effective) {
          try {
            result.migration = migrateData(root);
          } catch (err) {
            migrateError = err.message;
            // 配额/比例可能已改但未保存，回滚到磁盘值避免内存与配置不一致
            readDataPathConfig();
          }
        } else {
          saveDataPathConfig();
        }
      } else {
        saveDataPathConfig();
      }
      if (migrateError) return jsonError(res, 400, '迁移失败：' + migrateError);
      if (quotaChanged || warnChanged) {
        appendOpLog('datapath', {
          detail: `更新数据路径策略：配额 ${(quotaBytes / 1024 / 1024 / 1024).toFixed(2)}G，报警比例 ${warnRatio}%`,
        });
      }
      return send(res, 200, Object.assign(result, dataPathInfo()));
    }

    m = p.match(/^\/recordings\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+\.wav)$/);
    if (req.method === 'GET' && m) {
      if (!checkAdmin(req, res)) return;
      const file = path.join(DIRS.recordings, m[1], m[2]);
      if (!fs.existsSync(file)) return jsonError(res, 404, '音频不存在');
      return send(res, 200, fs.readFileSync(file), { 'Content-Type': 'audio/wav' });
    }

    if (req.method === 'GET' && (p === '/admin' || p === '/admin/')) {
      return serveStatic(res, '/admin.html');
    }

    if (req.method === 'GET' && !p.startsWith('/api/')) {
      return serveStatic(res, p);
    }

    jsonError(res, 404, '接口不存在');
  } catch (err) {
    console.error('[ERROR]', err);
    if (!res.headersSent) jsonError(res, 500, err.message || '服务端错误');
  }
};

const tls = process.env.HTTPS_CERT && process.env.HTTPS_KEY ? {
  cert: fs.readFileSync(process.env.HTTPS_CERT),
  key: fs.readFileSync(process.env.HTTPS_KEY),
} : null;

const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[START] 方言语料采集工具 http${tls ? 's' : ''}://0.0.0.0:${PORT}  语料 ${corpus.length} 条`);
  if (!tls) console.log('[WARN] 当前为 HTTP：公网浏览器麦克风不可用，请使用 HTTPS 部署');
});
