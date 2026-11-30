// 后台「首页」导航隔离冒烟（V3.21）
// 六个子页的「首页」按钮必须回到本管理平台首页（#home），不得跳到采集页（/）。
// 顶部「← 返回采集」作为明确的采集页入口保留。
// 用法：node deploy/admin_home_nav_smoke.js <cdpPort=9371> <base=http://127.0.0.1:18141>
const port = process.argv[2] || '9371';
const base = (process.argv[3] || 'http://127.0.0.1:18141').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error('断言失败：' + m); console.log('  ✓ ' + m); }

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
  const goto = async (u) => { await send('Page.navigate', { url: u }); await sleep(900); };
  await send('Page.enable'); await send('Runtime.enable');

  console.log('[1] 进入后台管理首页');
  await goto(base + '/admin.html');
  await ev("sessionStorage.setItem('corpus_admin_token','SMOKE-TOKEN')");
  await send('Page.reload', { ignoreCache: true });
  await sleep(1000);
  const home = await ev(`({hash:location.hash,path:location.pathname,shown:!document.getElementById('moduleHome').hidden})`);
  assert(home.path === '/admin.html' && home.shown, '后台管理首页可见：' + home.path + home.hash);

  console.log('[2] 链接与文案静态检查');
  const stat = await ev(`({
    external:[...document.querySelectorAll('a[href="/"]')].map(a=>a.textContent.trim()),
    goHome:document.querySelectorAll('[data-go-home]').length,
    hint:document.querySelector('#moduleHome .hint').textContent,
    titles:[...document.querySelectorAll('[data-go-home]')].map(b=>b.title)
  })`);
  assert(stat.external.length === 1 && stat.external[0].includes('返回采集'), '仅顶部保留一个采集页入口：' + stat.external.join(','));
  assert(stat.goHome === 6, '六个子页均有 data-go-home 首页按钮，实际 ' + stat.goHome);
  assert(stat.titles.every((t) => t.includes('后台管理首页')), '六个按钮 title 均指向后台管理首页');
  assert(stat.hint.includes('回到本管理首页'), '首页说明文案已改为管理首页');

  console.log('[3] 六个子页逐一点击「首页」');
  const cards = [
    ['goCorpusBtn', 'corpusView'],
    ['goLedgerBtn', 'ledgerView'],
    ['goSessionsBtn', 'sessionsView'],
    ['goTrashBtn', 'trashView'],
    ['goOplogBtn', 'oplogView'],
    ['goDatapathBtn', 'datapathView'],
  ];
  for (const [cardId, viewId] of cards) {
    await ev(`document.getElementById(${JSON.stringify(cardId)}).click()`);
    await sleep(220);
    const entered = await ev(`({hash:location.hash,path:location.pathname,shown:!document.getElementById(${JSON.stringify(viewId)}).hidden})`);
    assert(entered.shown && entered.path === '/admin.html', viewId + ' 已进入：' + entered.path + entered.hash);
    await ev(`document.querySelector('#' + ${JSON.stringify(viewId)} + ' [data-go-home]').click()`);
    await sleep(220);
    const back = await ev(`({hash:location.hash,path:location.pathname,home:!document.getElementById('moduleHome').hidden,view:!document.getElementById(${JSON.stringify(viewId)}).hidden})`);
    assert(back.path === '/admin.html', viewId + ' 点首页后仍在后台（未跳采集页）');
    assert(back.hash === '#home', viewId + ' 点首页后 hash=#home，实际 ' + back.hash);
    assert(back.home && !back.view, viewId + ' 已隐藏且管理首页已显示');
  }

  console.log('[4] 顶部采集入口仍可用');
  const top = await ev(`({href:document.querySelector('.topbar-actions a[href="/"]').getAttribute('href'),text:document.querySelector('.topbar-actions a[href="/"]').textContent.trim()})`);
  assert(top.href === '/' && top.text.includes('返回采集'), '顶部入口文案与 href 保持不变：' + top.text + ' → ' + top.href);

  ws.close();
  console.log('\n[PASS] 后台首页导航冒烟全部通过');
}

main().catch((e) => { console.error('\n[FAIL] ' + e.message); process.exitCode = 1; });
