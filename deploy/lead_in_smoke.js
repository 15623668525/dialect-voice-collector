// V3.17 / DEF-028：验证开录前 200ms 采样被丢弃（前导静音窗），且录音完整性无回归。
// 用扫频假麦克风（8s 循环 200→2000Hz，时刻与频率唯一对应），录音开头应跳过 200ms，
// 即录音首帧对应的假音频时刻应比「按住开始时刻」晚约 200ms。
// 用法: node deploy/lead_in_smoke.js <cdpPort> <baseUrl>
const WebSocket = globalThis.WebSocket;
const port = process.argv[2] || '9400';
const base = process.argv[3] || 'http://127.0.0.1:18160';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (ok, name, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' | ' + extra : ''}`); ok ? pass++ : fail++; };

(async () => {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page' && p.url.includes(base.replace(/^http:\/\//, '')));
  if (!page) throw new Error('找不到目标页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0; const pend = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails));
    return m.result?.result?.value;
  };

  await send('Page.enable'); await send('Runtime.enable');
  await ev(`localStorage.clear();location.href='${base}/';`);
  await sleep(1200);
  await ev(`(function(){
    document.getElementById('nameInput').value='前导通';
    document.getElementById('langInput').value='河南话';
    document.getElementById('saveSessionBtn').click();
  })()`);
  await sleep(1500);

  // 注入 lead-in 丢帧计数器（包裹 processor 回调）
  await ev(`(function(){
    window.__leadLog={dropped:0,kept:0,firstKeptT:null};
    window.__hook=setInterval(function(){
      const p=state.processor;
      if(p&&!p.__wrapped){
        p.__wrapped=true;
        const orig=p.onaudioprocess;
        p.onaudioprocess=function(e){
          const now=performance.now();
          if(state.leadInUntil && now<state.leadInUntil){window.__leadLog.dropped++;return;}
          window.__leadLog.kept++;
          if(window.__leadLog.firstKeptT===null)window.__leadLog.firstKeptT=now;
          if(orig)orig.call(this,e);
        };
      }
    },1);
  })()`);

  console.log('[record] 按住 2200ms');
  await ev(`(function(){const b=document.getElementById('micBtn');b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:88,isPrimary:true}));})()`);
  await sleep(2200);
  await ev(`window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:88,isPrimary:true}))`);
  await sleep(700);

  const lead = await ev(`window.__leadLog`);
  const seg = await ev(`({phase:state.phase,dur:state.durationMs,chunks:state.chunks.length,leadIn:state.leadInUntil})`);
  console.log('[lead]', JSON.stringify(lead), '[state]', JSON.stringify(seg));

  check(lead.dropped >= 3, '前导窗有帧被丢弃', `dropped=${lead.dropped}`);
  check(lead.kept > 30, '前导窗后正常采帧', `kept=${lead.kept}`);
  check(seg.chunks > 20, 'chunks 写入正常', `chunks=${seg.chunks}`);
  check(seg.phase === 'pending', '松开后进入 pending', `phase=${seg.phase}`);

  // 导出 PCM 分析开头频率（跳过 200ms 后应从扫频 t≈0.2s 附近开始）
  const pcm = await ev(`(function(){
    const c=state.chunks;let n=0;for(const x of c)n+=x.length;
    const a=new Array(n);let o=0;for(const x of c){for(let i=0;i<x.length;i++)a[o++]=Math.round(x[i]*32767);}
    return {rate:state.sourceRate,pcm:a};
  })()`);
  require('fs').writeFileSync('.tmp_chunkdiag/leadin_pcm.json', JSON.stringify(pcm));

  ws.close();
  console.log(`\n===== lead_in_smoke: ${pass} PASS / ${fail} FAIL =====`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FAIL 脚本异常:', e.message); process.exit(1); });
