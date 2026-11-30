'use strict';

const $ = (id) => document.getElementById(id);
const STORAGE_KEY = 'corpus_collector_session';
const BASELINE_KEY = 'corpus_collector_baseline';
const TARGET_RATE = 16000;
const MAX_MS = 5000; // 按住说话最长 5 秒，仅保留 5 秒内的声音
const MAX_SAMPLES = Math.round(TARGET_RATE * MAX_MS / 1000);
// DEF-025：4096 采样/块在 16k 下相当于 256ms，松开时未满一块的音频会被丢弃；
// 512 采样/块把最大丢失压到 32ms，且首尾各少丢约 1 个渲染量子的启动/收尾开销。
const AUDIO_BUFFER_SIZE = 512;
// V3.17 / DEF-028：手机外放续录/重录时，试听尾音经声学回路被麦克风采回（上一句或本句句尾），
// AEC 从试听切换到采集需数百毫秒收敛。实测残留脉冲仅出现在开录前约 100ms，正式语音起点 940~1340ms。
// 开录后丢弃前 200ms 采样可零损失消除该残留（远小于语音起点），不改变用户按住/松开的交互。
const LEAD_IN_MS = 200;

const state = {
  items: [],
  baselines: [],
  baselineId: '',
  session: null,
  editing: false,
  index: 0,
  recorded: new Set(),
  skipped: new Set(),
  phase: 'idle', // idle | requesting | recording | pending | saving（按下麦克风时保存上一条）
  keepDecisionSpace: false, // FR-33：续录按住期间保留决策区占位，避免按钮因页面缩短而下移
  holdPointerId: null, // DEF-026：只有发起本次录音的指针松开才结束录音，避免其它点击误停
  syncRunning: false, // 后台正在拷贝其它基线的已录语料（不阻塞录音）
  syncingIds: new Set(), // 正在后台同步的语料 ID：待录统计立即排除，避免重复录
  syncTotal: 0,
  syncError: '', // 后台同步失败提示（可重试，但不锁录音）
  syncGen: 0, // 切换基线/会话时递增，用于丢弃过期的同步回调
  blob: null,
  durationMs: 0,
  previewUrl: '',
  previewCorpusId: '', // FR-37：当前试听录音对应的语料 ID（与下一句预览解耦）
  previewText: '', // FR-37：当前试听录音对应的语料 text，便于排查“播放上一条”
  lastSaved: null, // V3.18：最近一条已落盘录音快照 { corpusId, text, durationMs, url }，供 idle 态手动回听
  ctx: null,
  stream: null,
  source: null,
  sourceRate: TARGET_RATE,
  processor: null,
  silentGain: null,
  chunks: [],
  startedAt: 0,
  timer: null,
  stopRequested: false,
  leadInUntil: 0, // V3.17：开录后前 LEAD_IN_MS 的采样丢弃截止时刻（performance.now 时间戳）
  warmupPromise: null, // DEF-025：麦克风流预热中的 Promise，避免并发重复请求权限
};

let toastTimer = null;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

async function api(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `请求失败 ${res.status}`);
  return data;
}

function currentItem() { return state.items[state.index]; }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function currentBaseline() {
  return state.baselines.find((b) => b.id === state.baselineId) || null;
}

function closeBaselineMenu() {
  $('baselineMenu').hidden = true;
  $('baselineBtn').setAttribute('aria-expanded', 'false');
}

function renderBaselinePicker() {
  const current = currentBaseline();
  $('baselineName').textContent = current ? current.name : '全部语料';
  $('baselineBtn').disabled = state.baselines.length === 0;
  closeBaselineMenu();
}

function toggleBaselineMenu() {
  const menu = $('baselineMenu');
  if (!menu.hidden) { closeBaselineMenu(); return; }
  if (!state.baselines.length) {
    menu.innerHTML = '<div class="baseline-empty">暂无可用语料基线</div>';
  } else {
    menu.innerHTML = state.baselines.map((b) => {
      const active = b.id === state.baselineId;
      return `<button class="baseline-option${active ? ' active' : ''}" type="button" role="option" aria-selected="${active}" data-baseline-id="${esc(b.id)}">`
        + `<span class="baseline-option-title">${esc(b.name)}</span>`
        + `<span class="baseline-option-meta">${esc(b.description || '—')} · ${b.corpus_count} 条${active ? ' · 当前' : ''}</span>`
        + `</button>`;
    }).join('');
  }
  menu.hidden = false;
  $('baselineBtn').setAttribute('aria-expanded', 'true');
}

async function loadCorpus(baselineId) {
  const url = baselineId
    ? `/api/corpus?baseline=${encodeURIComponent(baselineId)}`
    : '/api/corpus';
  const data = await api(url);
  state.items = data.items || [];
  const next = nextUnprocessed(0);
  state.index = next >= 0 ? next : state.items.length;
  render();
}

async function selectBaseline(id) {
  closeBaselineMenu();
  if (id === state.baselineId) return;
  clearLastSaved(); // V3.18：换基线后上一条已保存快照不再属于当前语料上下文
  if (state.phase === 'recording') return toast('请先结束当前录音');
  if (state.phase === 'pending' || state.phase === 'saving') return toast('请先处理当前录音');
  const target = state.baselines.find((b) => b.id === id);
  if (!target) return;
  // 换基线即换会话：作废仍在进行的后台同步回调
  state.syncGen += 1;
  clearSyncState();
  try {
    state.baselineId = id;
    localStorage.setItem(BASELINE_KEY, id);
    await loadCorpus(id);
    renderBaselinePicker();
    if (state.session) {
      // 会话身份包含语料基线：换基线就换到（或新建）该基线下同人同语种的会话
      const data = await resolveSession(state.session.name, state.session.language);
      render();
      toast(`已切换到语料基线：${target.name} · 会话 ${data.session.id}${data.reused ? '（继续原进度）' : '（新建）'}`);
      // 后台同步其它基线的已录语料，不阻塞录入
      startBackgroundSync();
    } else {
      render();
      toast(`已切换到语料基线：${target.name}（${state.items.length} 条）`);
    }
  } catch (err) {
    toast('切换语料基线失败：' + err.message);
  }
}

function updateCountdown() {
  const remain = Math.max(0, MAX_MS - state.durationMs);
  const seconds = (remain / 1000).toFixed(1);
  $('recordStatus').textContent = `剩余 ${seconds} 秒（最长 5 秒，到时自动结束）`;
  $('micBtn').textContent = `松开发送（${seconds}s）`;
  $('countdownFill').style.width = (remain / MAX_MS * 100) + '%';
  $('countdownFill').classList.toggle('expiring', remain <= 1500);
}

function render() {
  // FR-32：待确认态（含保存中）直接展示下一句待录语料，方便提前预览；
  // state.index 始终指向刚录的那条，保存 / 重录 / 跳过都基于它，不受展示切换影响。
  const showNext = state.phase === 'pending' || state.phase === 'saving';
  const previewIndex = showNext ? nextPreviewIndex() : -1;
  const item = previewIndex >= 0 ? state.items[previewIndex] : currentItem();
  // FR-39：待确认态下若除刚录这条外已无可录语料，则本次按住是最后一条的收尾落盘
  const finalTake = showNext && previewIndex < 0;
  const hasSession = !!state.session;
  const editing = state.editing && hasSession;
  const itemSyncing = !!item && state.syncingIds.has(item.id);

  $('sessionTag').textContent = editing ? '编辑中' : (hasSession ? '已保存' : '未保存');
  $('sessionTag').className = 'tag' + (hasSession && !editing ? ' saved' : '');
  $('nameInput').disabled = hasSession && !editing;
  $('langInput').disabled = hasSession && !editing;
  $('editSessionBtn').disabled = !hasSession || editing;
  $('saveSessionBtn').textContent = '保存';
  $('saveSessionBtn').disabled = !!(hasSession && !editing);
  // FR-35：当前会话的姓名 / 语种 / ID 同一行展示；会话 ID 只展示、不再提供复制
  const hint = $('sessionHint');
  hint.textContent = '';
  if (hasSession && !editing) {
    const label = document.createElement('span');
    label.className = 'hint-label';
    label.textContent = '当前会话：';
    const name = document.createElement('span');
    name.className = 'session-name';
    name.textContent = state.session.name;
    const lang = document.createElement('span');
    lang.className = 'session-lang';
    lang.textContent = state.session.language;
    const idPrefix = document.createElement('span');
    idPrefix.className = 'id-prefix';
    idPrefix.textContent = 'ID ';
    const code = document.createElement('code');
    code.id = 'sessionIdText';
    code.textContent = state.session.id;
    hint.append(label, name, document.createTextNode(' · '), lang, document.createTextNode(' · '), idPrefix, code);
    hint.title = `${state.session.name} · ${state.session.language} · ${state.session.id}`
      + (state.session.baseline_name ? ` · ${state.session.baseline_name}` : '');
  } else {
    hint.textContent = '保存后本次采集无需再次填写';
    hint.title = hint.textContent;
  }

  // 统一口径：四段互斥、且只统计当前基线语料，任意时刻 已录 + 同步中 + 跳过 + 待录 = 总数
  const p = countProgress();
  $('progressText').textContent = p.syncing
    ? `已录 ${p.recorded} · 同步中 ${p.syncing} · 跳过 ${p.skipped} · 待录 ${p.pending}`
    : `已录 ${p.recorded} · 跳过 ${p.skipped} · 待录 ${p.pending}`;
  // 卡片标题「待录语料」下的计数 = 真正待录条数 / 当前基线总数（不再显示当前条位置）
  $('counter').textContent = `${p.pending} / ${p.total}`;
  $('counter').title = `待录 ${p.pending} 条，本基线共 ${p.total} 条`;

  // 麦克风状态必须在「全部录完」提前返回之前更新，否则会停留在上次的锁定文案
  const mic = $('micBtn');
  // FR-31：待确认态也开放麦克风——再次按下即「保存并继续」，无需三选一
  const micReady = state.phase === 'idle' || state.phase === 'pending';
  // 待确认态即使预览的下一条正在后台同步也允许按下：先保存刚录的这条，再按同步结果决定是否开录
  mic.disabled = !micReady || !hasSession || (itemSyncing && state.phase !== 'pending') || !item;
  mic.classList.toggle('recording', state.phase === 'recording');
  if (state.phase === 'recording') { /* 倒计时由 updateCountdown 实时刷新 */ }
  else if (state.phase === 'requesting') mic.textContent = '正在准备麦克风…';
  else if (state.phase === 'saving') mic.textContent = '正在保存上一条…';
  // FR-39：末句为「完成保存」；FR-40：其余待确认态统一为「按住说话」
  // （按住 = 点击保存 + 点击按住说话，提示语见 recordStatus）
  else if (state.phase === 'pending') mic.textContent = finalTake ? '完成保存' : '按住说话';
  else if (itemSyncing) mic.textContent = '该条正在后台同步';
  else mic.textContent = hasSession ? '按住说话' : '请先保存信息';

  // FR-37：试听条上方固定展示“刚录这条”对应的语料文本，不随下一句预览切换。
  const previewing = state.phase === 'pending' || state.phase === 'saving';
  $('previewCorpusBox').hidden = !previewing;
  $('previewCorpusText').textContent = previewing ? (state.previewText || '（未获取到语料文本）') : '';
  $('previewCorpusId').textContent = previewing ? (state.previewCorpusId || '') : '';
  // DEF-027：只要预览 Blob 变化就同步 audio.src，不再依赖 pending 分支；
  // 避免 render 提前返回（如无待录项）时 audio 仍指向上一条已撤销的 Blob。
  // V3.16 / DEF-028：仅在 pending 态同步；saving/requesting/recording 态下 stopPreview()
  // 已清 src + load() 丢弃硬件缓冲，不能再被 render 把旧 Blob 挂回去导致试听尾音残留。
  const audio = $('previewAudio');
  if (audio && state.phase === 'pending' && state.previewUrl && audio.getAttribute('src') !== state.previewUrl) audio.src = state.previewUrl;

  // V3.18：保存后保留“上一条已保存”手动试听条；非 idle 态立即停播清源，
  // 避免手机外放经声学回路串入下一条录音（延续 V3.16/V3.17 的防串音约束）。
  const saved = state.lastSaved;
  const showSaved = state.phase === 'idle' && !!saved;
  $('savedPanel').hidden = !showSaved;
  if (showSaved) {
    $('savedCorpusId').textContent = saved.corpusId;
    $('savedText').textContent = saved.text;
    $('savedInfo').textContent = `${(saved.durationMs / 1000).toFixed(1)} 秒`;
    const savedAudio = $('savedAudio');
    if (savedAudio && savedAudio.getAttribute('src') !== saved.url) savedAudio.src = saved.url;
  } else {
    stopSavedPlayback();
  }

  $('corpusCard').hidden = !item;
  $('doneCard').hidden = !!item;
  if (!item) {
    // 待录归零但仍有一批语料在后台拷贝：别说成「全部处理」，说明正在拷贝
    if (p.syncing) {
      $('doneTitle').textContent = `剩余 ${p.syncing} 条语料正在后台拷贝…`;
      $('doneHint').textContent = '录音部分已完成，拷贝结束后进度会自动更新，无需等待。';
    } else {
      $('doneTitle').textContent = '本轮语料已全部处理';
      $('doneHint').textContent = '可点击右上角「后台管理」查看台账与导入语料，或返回第一条继续补录。';
    }
    return;
  }

  $('idTag').textContent = item.id;
  $('destTag').textContent = item.destination;
  $('corpusText').textContent = item.text;

  // FR-33：续录按住期间决策区改为「不可见但占位」，页面高度不缩，麦克风按钮不会跑位
  const decisionPlaceholder = state.keepDecisionSpace
    && (state.phase === 'saving' || state.phase === 'requesting' || state.phase === 'recording');
  $('decisionPanel').hidden = state.phase !== 'pending';
  $('decisionPanel').classList.toggle('decision-placeholder', decisionPlaceholder);
  if (state.phase === 'pending') {
    $('recordInfo').textContent = `${(state.durationMs / 1000).toFixed(1)} 秒 · WAV`;
  }
  $('countdownBox').hidden = state.phase !== 'recording';
  $('recordStatus').classList.toggle('blocked', itemSyncing && state.phase !== 'pending');
  if (state.phase === 'recording') {
    updateCountdown();
  } else if (itemSyncing) {
    $('recordStatus').textContent = '该条正在后台同步，无需重录；可先录其它语料';
  } else {
    // FR-34：待确认提示压成一句；试听说明见决策区，不再重复占两行
    $('recordStatus').textContent = state.phase === 'pending'
      ? (finalTake ? '点击「完成保存」结束本次基线录制（未保存录音刷新会丢失）' : '按住说话等同于点击保存+点击按住说话')
      : state.phase === 'saving'
        ? '正在保存本次录音并切换到下一条…'
        : (hasSession ? '按住按钮开始录音，松开后自动播放（最长 5 秒）；再按住即保存并继续' : '请先保存姓名和语种');
  }
}

function nextUnprocessed(fromIndex) {
  // 正在后台同步的语料不再让用户录，避免同一语料出现两份录音
  const usable = (id) => !state.recorded.has(id) && !state.skipped.has(id) && !state.syncingIds.has(id);
  for (let i = fromIndex; i < state.items.length; i++) {
    if (usable(state.items[i].id)) return i;
  }
  for (let i = 0; i < fromIndex; i++) {
    if (usable(state.items[i].id)) return i;
  }
  return -1;
}

// FR-32：待确认态展示的下一句，与 goNext() 同源（含回绕补录），但不包含刚录的这条。
// 找不到下一条（例如只剩刚录的这句）时返回 -1，render() 继续展示当前条。
function nextPreviewIndex() {
  const total = state.items.length;
  if (total <= 1) return -1;
  for (let k = 1; k < total; k++) {
    const i = (state.index + k) % total;
    const it = state.items[i];
    if (state.recorded.has(it.id) || state.skipped.has(it.id) || state.syncingIds.has(it.id)) continue;
    return i;
  }
  return -1;
}

function goNext() {
  const next = nextUnprocessed(state.index + 1);
  if (next < 0) { state.index = state.items.length; render(); return; }
  state.index = next;
  render();
}

/* ---------- 会话：姓名 + 语种 + 语料基线 唯一确定一个会话 ID ---------- */

async function resolveSession(name, language) {
  const data = await api('/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, language, baseline_id: state.baselineId }),
  });
  clearLastSaved(); // V3.18：会话身份变化时旧会话的已保存快照不再展示
  state.session = data.session;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data.session));
  await loadProgress();
  const next = nextUnprocessed(0);
  state.index = next >= 0 ? next : state.items.length;
  return data;
}

/* ---------- 跨基线语料同步（V3.1）：后台并行拷贝，不阻塞录入 ---------- */

// 进度四段的唯一口径（V3.2）：
// 只统计当前基线的语料，且「已录 > 跳过 > 同步中」互斥判断，保证任意时刻四段之和 = 总数。
// 之前直接用 Set.size 会让台账里不在当前基线的 corpus_id、以及同一语料的重复行把数字撑大。
function countProgress() {
  const total = state.items.length;
  let recorded = 0;
  let skipped = 0;
  let syncing = 0;
  for (const it of state.items) {
    if (state.recorded.has(it.id)) recorded += 1;
    else if (state.skipped.has(it.id)) skipped += 1;
    else if (state.syncingIds.has(it.id)) syncing += 1;
  }
  return { total, recorded, skipped, syncing, pending: Math.max(0, total - recorded - skipped - syncing) };
}

// 待录语料 ID：与 countProgress 完全同源（已录 / 跳过 / 正在后台同步都不再算待录）
function pendingIds() {
  const out = [];
  for (const it of state.items) {
    if (state.recorded.has(it.id)) continue;
    if (state.skipped.has(it.id)) continue;
    if (state.syncingIds.has(it.id)) continue;
    out.push(it.id);
  }
  return out;
}

function renderSyncBanner() {
  const el = $('syncBanner');
  if (!state.syncRunning && !state.syncError) { el.hidden = true; return; }
  el.hidden = false;
  el.classList.toggle('error', !!state.syncError);
  // 条数与进度条同源：已被真人录音覆盖的条目不再算「正在拷贝」
  const syncing = countProgress().syncing;
  $('syncBannerText').textContent = state.syncError
    ? state.syncError
    : (syncing
      ? `正在后台拷贝其它基线的已录语料 ${syncing} 条，可继续录音`
      : '正在后台核对可复用录音，可继续录音');
  $('syncRetryBtn').hidden = !state.syncError;
}

function clearSyncState() {
  state.syncRunning = false;
  state.syncError = '';
  state.syncingIds.clear();
  state.syncTotal = 0;
  renderSyncBanner();
}

function jumpToNextPending() {
  const next = nextUnprocessed(0);
  state.index = next >= 0 ? next : state.items.length;
}

let syncInflight = null; // 并发闸门：同一时刻只允许一条后台同步链路

/**
 * 进入 / 切换会话后先跑一次预检（只读、几十毫秒），把可复用的语料**立即**从待录里扣掉，
 * 随后在后台拷贝；全程不等待拷贝，麦克风即时可用。
 * 返回 { total } 仅表示本次识别到的可复用条数。
 */
function startBackgroundSync() {
  if (!state.session) return Promise.resolve({ total: 0 });
  if (syncInflight) return syncInflight; // 已在同步中：直接复用，避免重复拷贝
  syncInflight = runBackgroundSync().finally(() => { syncInflight = null; });
  return syncInflight;
}

async function runBackgroundSync() {
  const sid = encodeURIComponent(state.session.id);
  const gen = state.syncGen;
  let preview;
  try {
    preview = await api(`/api/sessions/${sid}/sync-preview`);
  } catch (err) {
    if (gen !== state.syncGen) return { total: 0 };
    if (!/会话不存在/.test(err.message || '')) {
      state.syncError = '后台同步检查失败：' + err.message;
      renderSyncBanner();
    }
    return { total: 0 };
  }
  if (gen !== state.syncGen) return { total: 0 };
  const total = preview.total || 0;
  if (!total) { renderSyncBanner(); return { total: 0 }; }

  // ① 立即重算待录：命中条目记为「同步中」，从待录扣除并跳到下一条可录
  for (const cid of (preview.corpus_ids || [])) state.syncingIds.add(cid);
  state.syncTotal = total;
  state.syncRunning = true;
  state.syncError = '';
  renderSyncBanner();
  jumpToNextPending();
  render();

  // ② 后台执行拷贝，不 await 完成，用户可马上开始录音
  try {
    const res = await api(`/api/sessions/${sid}/sync`, { method: 'POST' });
    if (gen !== state.syncGen) return { total };
    const cur = currentItem();
    const curId = cur ? cur.id : '';
    state.syncingIds.clear();
    state.syncRunning = false;
    await loadProgress(); // 以台账为准重新统计已录 / 待录
    if (curId && !state.recorded.has(curId) && !state.skipped.has(curId)) {
      const i = state.items.findIndex((x) => x.id === curId);
      if (i >= 0) state.index = i; // 不打断当前正在看/录的这条
    }
    renderSyncBanner();
    render();
    const copied = res.copied || 0;
    if (copied) toast(`后台同步完成：已复用 ${copied} 条录音，待录语料已更新（已记入操作日志）`, 4500);
    return { total, copied };
  } catch (err) {
    if (gen !== state.syncGen) return { total };
    // 失败不锁录音：这批语料退回待录，用户可继续录，或点提示条上的「重试」
    state.syncingIds.clear();
    state.syncRunning = false;
    if (/会话不存在/.test(err.message || '')) { renderSyncBanner(); render(); return { total }; }
    state.syncError = '后台同步失败：' + err.message;
    renderSyncBanner();
    jumpToNextPending();
    render();
    toast('后台同步失败，仍可继续录音；可点下方「重试」', 4500);
    return { total };
  }
}

async function saveSessionInfo() {
  const name = $('nameInput').value.trim();
  const language = $('langInput').value.trim();
  if (!name || !language) return toast('姓名和语种都要填写');
  const unchanged = state.session
    && state.session.name === name
    && state.session.language === language
    && (state.session.baseline_id || '') === (state.baselineId || '');
  if (unchanged && !state.editing) return toast('信息未变化，保持当前会话');
  try {
    const data = await resolveSession(name, language);
    state.editing = false;
    // 会话变了：作废旧会话仍在跑的后台同步
    state.syncGen += 1;
    clearSyncState();
    render();

    const head = data.reused ? `已进入会话 ${data.session.id}` : `已创建会话 ${data.session.id}`;
    toast(`${head}${data.reused ? '（继续原进度）' : ''}，可立即开始录音`, 3000);

    // 预检 + 后台拷贝：不阻塞录入，待录语料在预检后即时重算
    startBackgroundSync();
    // DEF-025：用户已确认采集信息，提前打开麦克风，首次按住无需等待设备初始化
    ensureAudioStream().catch(() => {});
  } catch (err) {
    toast('保存失败：' + err.message);
  }
}

function editSession() {
  if (!state.session) return;
  state.editing = true;
  $('nameInput').disabled = false;
  $('langInput').disabled = false;
  render();
  $('nameInput').focus();
}

async function loadProgress() {
  if (!state.session) return;
  const data = await api(`/api/sessions/${encodeURIComponent(state.session.id)}/progress`);
  state.recorded = new Set(data.recorded || []);
  state.skipped = new Set(data.skipped || []);
}

/* ---------- 录音：ScriptProcessor 采 PCM → 前端编码 16k/16bit WAV ---------- */

function encodeWav(chunks, sourceRate) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const raw = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) { raw.set(c, offset); offset += c.length; }

  let samples = raw;
  if (sourceRate !== TARGET_RATE) {
    const outLen = Math.max(1, Math.round(total * TARGET_RATE / sourceRate));
    samples = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * sourceRate / TARGET_RATE;
      const a = Math.min(total - 1, Math.floor(pos));
      const b = Math.min(total - 1, a + 1);
      samples[i] = raw[a] + (raw[b] - raw[a]) * (pos - a);
    }
  }

  // 只保留 5 秒内的声音，超出部分直接截断
  if (samples.length > MAX_SAMPLES) samples = samples.subarray(0, MAX_SAMPLES);

  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const str = (at, s) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE'); str(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  str(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function clearHoldPointer() {
  if (state.holdPointerId !== null) {
    try { $('micBtn').releasePointerCapture(state.holdPointerId); } catch (_) {}
  }
  state.holdPointerId = null;
}

async function startHold() {
  // FR-31：待确认态再次按住麦克风 = 「保存并继续」——先落盘当前录音，切到下一条后立即开录
  if (state.phase === 'pending') {
    state.keepDecisionSpace = true;
    state.phase = 'saving';
    state.stopRequested = false;
    stopPreview();
    render();
    const ok = await saveRecord();
    if (!ok) { state.keepDecisionSpace = false; state.phase = 'pending'; clearHoldPointer(); render(); return; }
    // saveRecord() 内部会 resetPending()（含清空占位标记），续录仍在进行，需重新置位
    state.keepDecisionSpace = true;
    // FR-39：最后一条已落盘，明确提示基线闭环，不再含糊地说「全部处理」
    if (!currentItem()) { state.keepDecisionSpace = false; clearHoldPointer(); render(); toast('已保存最后一条，本次基线录制完成'); return; }
  }
  const cur = currentItem();
  if (!cur) { clearHoldPointer(); return toast('本轮语料已全部处理'); }
  if (state.syncingIds.has(cur.id)) { clearHoldPointer(); return toast('该条正在后台同步，无需重录；可先录其它语料'); }
  if (state.phase !== 'idle' || !state.session) { clearHoldPointer(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    clearHoldPointer();
    return toast('当前环境不支持录音；公网访问必须使用 HTTPS');
  }
  if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) {
    clearHoldPointer();
    return toast('浏览器仅在 HTTPS 或 localhost 下允许麦克风，请切换 HTTPS 访问');
  }
  // V3.18：开始新录音前立即停掉上一条已保存录音并清源，避免手机外放被采回。
  stopSavedPlayback();
  state.phase = 'requesting';
  state.stopRequested = false;
  render();
  try {
    // DEF-025：麦克风 / AudioContext 在会话就绪后已预热，这里通常同步返回，
    // 用户一按下就开始收样本，不再把设备初始化时间算进录音却丢掉这段声音。
    if (!await ensureAudioStream()) throw new Error('麦克风未就绪');
    if (state.phase !== 'requesting') return;
    attachProcessor();
    state.chunks = [];
    // V3.17 / DEF-028：丢弃开录瞬间 200ms 的采样，避开试听尾音声学残留与 AEC 收敛期。
    // 该窗口远早于真实语音起点（实测 940~1340ms），不会截掉用户说话。
    state.leadInUntil = performance.now() + LEAD_IN_MS;
    state.startedAt = Date.now();
    state.durationMs = 0;
    state.phase = 'recording';
    render();
    state.timer = setInterval(() => {
      state.durationMs = Date.now() - state.startedAt;
      if (state.durationMs >= MAX_MS) { stopHold(); return; }
      updateCountdown();
    }, 200);
    // DEF-026：若在保存/准备阶段就已松手，视为取消本次续录，不再产生 <100ms 的空录音提示。
    if (state.stopRequested) {
      state.stopRequested = false;
      state.keepDecisionSpace = false;
      clearHoldPointer();
      state.phase = 'idle';
      render();
    }
  } catch (err) {
    detachProcessor();
    clearHoldPointer();
    state.phase = 'idle';
    render();
    toast('无法使用麦克风：' + (err.message || '请检查浏览器权限'));
  }
}

/* DEF-025：麦克风流与 AudioContext 预热常驻，Processor 每次录音临时挂载。
   getUserMedia / ctx.resume() 首次可能耗时数百毫秒，放到按住之前完成，
   避免用户已经开始说话、采集却还没开始（头部被截）。 */
async function ensureAudioStream() {
  if (state.stream && state.ctx) {
    // 标签页切到后台时浏览器可能自动 suspend，先尝试恢复，避免重复打开麦克风
    if (state.ctx.state !== 'running') { try { await state.ctx.resume(); } catch (_) {} }
    if (state.ctx.state === 'running') return true;
  }
  if (state.warmupPromise) return state.warmupPromise;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
  const task = (async () => {
    try {
      // V3.16 / DEF-028：手机外放时自动试听的声音会被麦克风录进下一句（串音）。
      // 重新开启回声消除（AEC），让设备从播放通道抵消这段声音；降噪与 AGC 仍关闭以尽量保真。
      state.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try { state.ctx = new AudioCtx({ sampleRate: TARGET_RATE }); }
      catch (_) { state.ctx = new AudioCtx(); }
      await state.ctx.resume();
      state.sourceRate = state.ctx.sampleRate || TARGET_RATE;
      state.source = state.ctx.createMediaStreamSource(state.stream);
      state.silentGain = state.ctx.createGain();
      state.silentGain.gain.value = 0;
      state.silentGain.connect(state.ctx.destination);
      return true;
    } catch (err) {
      cleanupAudio();
      throw err;
    }
  })();
  state.warmupPromise = task;
  try { return await task; } finally { if (state.warmupPromise === task) state.warmupPromise = null; }
}

function attachProcessor() {
  if (state.processor || !state.ctx || !state.source) return;
  state.processor = state.ctx.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
  state.processor.onaudioprocess = (e) => {
    if (state.phase !== 'recording') return;
    // V3.17 / DEF-028：前导窗内丢弃试听尾音残留，不写入 WAV。
    if (state.leadInUntil && performance.now() < state.leadInUntil) return;
    state.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  };
  state.source.connect(state.processor);
  state.processor.connect(state.silentGain);
}

function detachProcessor() {
  try { if (state.processor) state.processor.onaudioprocess = null; } catch (_) {}
  try { if (state.source && state.processor) state.source.disconnect(state.processor); } catch (_) {}
  try { if (state.processor) state.processor.disconnect(); } catch (_) {}
  state.processor = null;
}

// 仅在异常 / 页面离开时真正释放设备；正常录完一次只摘掉 Processor，保留预热的流供下次立即开录
// V3.16：历史遗留的同名重复定义已删除，本版为唯一生效版本（复用 detachProcessor，逻辑一致）。
function cleanupAudio() {
  clearInterval(state.timer); state.timer = null;
  detachProcessor();
  try { if (state.source) state.source.disconnect(); } catch (_) {}
  try { if (state.silentGain) state.silentGain.disconnect(); } catch (_) {}
  try { if (state.stream) state.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  try { if (state.ctx) state.ctx.close(); } catch (_) {}
  state.source = state.silentGain = state.stream = state.ctx = null;
}

function stopHold() {
  if (state.phase === 'requesting' || state.phase === 'saving') { state.stopRequested = true; return; }
  if (state.phase !== 'recording') return;
  clearHoldPointer();
  state.durationMs = Math.min(Date.now() - state.startedAt, MAX_MS);
  clearInterval(state.timer); state.timer = null;
  // DEF-025：只摘掉采集 Processor，保留已预热的麦克风流与 AudioContext，
  // 下次按住不再等待 getUserMedia / resume；彻底释放交给 cleanupAudio（异常 / 离开页面）。
  detachProcessor();
  if (!state.chunks.length || state.durationMs < 100) {
    state.phase = 'idle';
    render();
    toast('录音时间过短，请重新按住说话');
    return;
  }
  const justRecorded = currentItem();
  state.previewCorpusId = justRecorded ? justRecorded.id : '';
  state.previewText = justRecorded ? justRecorded.text : '';
  state.blob = encodeWav(state.chunks, state.sourceRate || TARGET_RATE);
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = URL.createObjectURL(state.blob);
  state.phase = 'pending';
  state.keepDecisionSpace = false;
  render();
  // FR-28：松开「按住说话」后立即自动试听，无需手动点播放
  playPreview();
}

// 自动试听：从 blob URL 播放刚录的这段。play() 返回的 Promise 必须 catch，
// 否则浏览器在极少数情况下拒绝自动播放时会产生未捕获异常（控件仍可手动播放）。
function playPreview() {
  const audio = $('previewAudio');
  if (!audio || !state.previewUrl) return;
  try {
    // DEF-027：播放前再确认 src 指向本次 Blob，避免任何 render 分支漏同步时放到上一条。
    if (audio.getAttribute('src') !== state.previewUrl) audio.src = state.previewUrl;
    audio.currentTime = 0;
    const p = audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => { /* 被浏览器拦截时保留手动播放控件 */ });
  } catch (_) { /* 同上 */ }
}

function stopPreview() {
  const audio = $('previewAudio');
  // V3.16 / DEF-028：pause() 只停播放，不会丢弃已送入硬件缓冲的音频帧；
  // 手机外放时这些残留尾音会被接下来录制的麦克风采集。必须清 src + load() 强制丢弃缓冲。
  try { audio.pause(); audio.currentTime = 0; audio.removeAttribute('src'); audio.load(); } catch (_) {}
}

// V3.18：保存成功后把 pending 预览转存为“上一条已保存”快照。
// 重新 createObjectURL（而非复用 previewUrl），因为 resetPending() 会撤销 previewUrl。
function stashSavedPreview() {
  const item = currentItem();
  if (!state.blob || !state.previewUrl || !item) return;
  stopSavedPlayback();
  if (state.lastSaved && state.lastSaved.url) URL.revokeObjectURL(state.lastSaved.url);
  state.lastSaved = {
    corpusId: item.id,
    text: item.text,
    durationMs: state.durationMs,
    url: URL.createObjectURL(state.blob),
  };
}

// V3.18：只停播放并清 audio 源，不释放 state.lastSaved.url，便于回到 idle 时再挂回。
function stopSavedPlayback() {
  const audio = $('savedAudio');
  if (!audio) return;
  try {
    if (audio.getAttribute('src') || !audio.paused) {
      audio.pause();
      audio.currentTime = 0;
      audio.removeAttribute('src');
      audio.load();
    }
  } catch (_) {}
}

// V3.18：会话/基线切换或页面离开时彻底释放上一条已保存快照。
function clearLastSaved() {
  stopSavedPlayback();
  if (state.lastSaved && state.lastSaved.url) URL.revokeObjectURL(state.lastSaved.url);
  state.lastSaved = null;
}

async function saveRecord() {
  if (!state.blob || !currentItem() || !state.session) return false;
  const corpusId = currentItem().id;
  try {
    const res = await api('/api/records', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'X-Session-Id': state.session.id,
        'X-Corpus-Id': corpusId,
        'X-Duration-Ms': String(state.durationMs),
      },
      body: state.blob,
    });
    // 并发兜底：这条若正好在后台同步队列里，真人录音已覆盖同步副本，把标记清掉
    state.syncingIds.delete(corpusId);
    if (!countProgress().syncing && state.syncRunning) state.syncRunning = false;
    renderSyncBanner();
    // V3.18：先转存本次录音，resetPending() 才会清掉 pending 预览（含撤销 previewUrl）
    stashSavedPreview();
    state.recorded.add(corpusId);
    resetPending();
    goNext();
    // FR-39 / FR-40：显式保存按钮与按住续录共用本函数；末句保存后给出闭环提示而非「进入下一条」
    if (!currentItem()) {
      toast('已保存最后一条，本次基线录制完成（可在下方回听）'
        + (res && res.replaced_synced ? '，已替换同步副本' : ''));
    } else {
      toast(res && res.replaced_synced
        ? '已保存录音（替换了同步副本），可在下方回听上一条'
        : '已保存录音，可在下方回听上一条');
    }
    return true;
  } catch (err) {
    toast('保存失败：' + err.message);
    return false;
  }
}

async function skipRecord() {
  if (!currentItem() || !state.session) return;
  try {
    await api('/api/skips', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.session.id, corpus_id: currentItem().id }),
    });
    state.skipped.add(currentItem().id);
    resetPending();
    goNext();
    // FR-39：最后一条被跳过时同样给出闭环提示，避免用户误以为还要继续录
    toast(currentItem() ? '已跳过，进入下一条' : '最后一条已跳过，本次基线处理完成');
  } catch (err) { toast('跳过记录失败：' + err.message); }
}

function redoRecord() {
  resetPending();
  render();
  toast('已清除本次录音，可以重新录制');
}

function resetPending() {
  stopPreview();
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = '';
  state.previewCorpusId = '';
  state.previewText = '';
  state.blob = null;
  state.durationMs = 0;
  state.chunks = [];
  state.leadInUntil = 0;
  state.phase = 'idle';
  state.keepDecisionSpace = false;
}

async function init() {
  // 1. 加载启用中的语料基线，决定本次采集使用哪条清单
  try {
    const r = await api('/api/baselines/options');
    state.baselines = r.items || [];
    const savedId = localStorage.getItem(BASELINE_KEY) || '';
    const valid = state.baselines.find((b) => b.id === savedId);
    state.baselineId = valid ? savedId : (r.default_id || (state.baselines[0] && state.baselines[0].id) || '');
  } catch (_) {
    // 兼容旧服务端：未提供公开基线接口时退回全量语料
    state.baselines = [];
    state.baselineId = '';
  }
  renderBaselinePicker();

  // 2. 按选定基线加载语料
  try {
    await loadCorpus(state.baselineId);
  } catch (err) {
    toast('加载语料失败：' + err.message);
    return;
  }

  // 3. 恢复采集人会话与进度（会话身份含基线，基线不一致时按当前基线重新解析）
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && saved.id && saved.name && saved.language) {
      state.session = saved;
      if ((saved.baseline_id || '') === (state.baselineId || '')) {
        try {
          await loadProgress();
        } catch (_) {
          await resolveSession(saved.name, saved.language).catch(() => {});
        }
      } else {
        await resolveSession(saved.name, saved.language).catch(() => {
          state.session = saved;
        });
      }
    }
  } catch (_) { localStorage.removeItem(STORAGE_KEY); state.session = null; }

  // 4. 进入会话即检查其它语料基线已录的相同语料；预检后立即重算待录，拷贝在后台进行
  if (state.session) {
    startBackgroundSync();
    // DEF-025：恢复的会话通常已获得麦克风权限，静默预热，按住即可开录
    ensureAudioStream().catch(() => {});
  }
  const next = nextUnprocessed(0);
  state.index = next >= 0 ? next : state.items.length;
  render();
}

$('syncRetryBtn').addEventListener('click', () => {
  state.syncError = '';
  renderSyncBanner();
  startBackgroundSync();
});

$('adminBtn').addEventListener('click', () => { window.location.href = '/admin'; });
$('baselineBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleBaselineMenu(); });
$('baselineMenu').addEventListener('click', (e) => {
  const opt = e.target.closest('[data-baseline-id]');
  if (!opt) return;
  selectBaseline(opt.dataset.baselineId);
});
document.addEventListener('click', (e) => {
  if (!$('baselinePicker').contains(e.target)) closeBaselineMenu();
});
$('saveSessionBtn').addEventListener('click', saveSessionInfo);
$('editSessionBtn').addEventListener('click', editSession);
// DEF-026：只让发起本次录音的那个指针结束录音；其它点击/多指触摸不再误停。
$('micBtn').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (state.holdPointerId !== null) return;
  if (state.phase !== 'idle' && state.phase !== 'pending') return;
  state.holdPointerId = e.pointerId;
  try { $('micBtn').setPointerCapture(e.pointerId); } catch (_) {}
  startHold();
});
const onHoldRelease = (e) => {
  if (state.holdPointerId === null || e.pointerId !== state.holdPointerId) return;
  clearHoldPointer();
  stopHold();
};
window.addEventListener('pointerup', onHoldRelease);
window.addEventListener('pointercancel', onHoldRelease);
// 手机长按麦克风不要弹出系统菜单（菜单会触发 pointercancel，表现为“按不住”）。
$('micBtn').addEventListener('contextmenu', (e) => e.preventDefault());
// FR-40：显式「保存」按钮，与按住麦克风时隐含的「保存上一条」共用 saveRecord() 链路
$('saveBtn').addEventListener('click', async () => {
  if (state.phase === 'saving') return toast('正在保存，请稍候');
  if (state.phase !== 'pending') return;
  state.phase = 'saving';
  state.keepDecisionSpace = true; // 保存期间保留决策区高度，避免按钮跑位
  stopPreview();
  render();
  const ok = await saveRecord();
  if (!ok) { state.phase = 'pending'; state.keepDecisionSpace = false; render(); }
  // saveRecord() 成功时内部已 resetPending() + goNext()，回到 idle 或完成页
});
$('redoBtn').addEventListener('click', () => {
  if (state.phase === 'saving') return toast('正在保存，请稍候');
  redoRecord();
});
$('skipBtn').addEventListener('click', () => {
  if (state.phase === 'saving') return toast('正在保存，请稍候');
  skipRecord();
});
$('prevBtn').addEventListener('click', () => {
  if (state.phase === 'pending' || state.phase === 'saving') return toast('请先处理当前录音');
  if (state.index > 0) { state.index--; render(); }
});
$('nextBtn').addEventListener('click', () => {
  if (state.phase === 'pending' || state.phase === 'saving') return toast('请先处理当前录音');
  if (state.index + 1 < state.items.length) { state.index++; render(); }
});
$('restartBtn').addEventListener('click', () => { state.index = 0; render(); });

// DEF-025：预热流在页面离开时释放，避免麦克风指示灯常亮；V3.18：同时释放上一条试听 URL
window.addEventListener('pagehide', () => { cleanupAudio(); clearLastSaved(); });

init();
