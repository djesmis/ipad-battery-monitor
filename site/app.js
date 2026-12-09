(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const DONE_KEY = 'ipadBatt.done.v2';
  const PREF_KEY = 'ipadBatt.pref.v1';
  const NOTE_KEY = 'ipadBatt.noteKey.v1';
  const REFRESH_MS = 5 * 60 * 1000;
  // 每 30 分鐘抓一次；保留排程與發布延遲空間，超過 70 分鐘才提醒「可能延遲」
  const STALE_DATA_MIN = 70;
  const APP_VERSION = '1.4.6-dz15'; // 改版時同步改 sw.js、version.json、index.html 的 ?v=
  const FLAG = {
    critical: { t: '電量危險', c: 'var(--crit)' },
    low: { t: '電量偏低', c: 'var(--low)' },
    night: { t: '半夜沒充飽', c: 'var(--night)' },
    persist: { t: '連續低電量', c: 'var(--crit)' },
    stale: { t: '很久沒回報', c: 'var(--stale)' },
    nightDrain: { t: '夜間耗電', c: 'var(--drain)' },
    fastDrain: { t: '白天耗電快', c: 'var(--low)' },
    batteryWatch: { t: '電池觀察', c: 'var(--watch)' },
  };
  const PROBLEM = ['critical', 'low', 'night', 'persist', 'nightDrain'];
  let data = null;
  let dataReadFailed = false;
  // 維修備註：網頁直接透過 Apps Script 讀寫試算表；要有管理碼才看得到
  let noteKey = load(NOTE_KEY, '');
  let liveNotes = null; // null = 還沒讀到
  let notesState = ''; // '' | 'loading' | 'error'
  const NOTE_DONE = new Set(['已處理', '完成', '已完成', '結案']);
  const NOTE_TYPES = ['夜間耗電', '電池', '充電', '螢幕', '其他'];
  let done = load(DONE_KEY, {});
  const pref = Object.assign({ showTeacher: false, hideDone: false, groupBy: 'cart' }, load(PREF_KEY, {}));

  function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 無痕模式 */ } }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function color(d) {
    if (d.flags.includes('stale')) return 'var(--stale)';
    if (d.battery == null) return 'var(--stale)';
    if (d.battery < data.thresholds.critical) return 'var(--crit)';
    if (d.battery < data.thresholds.low) return 'var(--low)';
    return 'var(--ok)';
  }
  function ago(iso) {
    if (!iso) return '從未回報';
    const m = Math.max(0, (Date.now() - Date.parse(iso)) / 60000);
    if (m < 1) return '剛剛';
    if (m < 60) return `${Math.round(m)} 分鐘前`;
    if (m < 60 * 24) return `${Math.round(m / 60)} 小時前`;
    const d = Math.round(m / 1440);
    return d < 60 ? `${d} 天前` : `${Math.round(d / 30)} 個月前`;
  }
  function when(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }) : '—');
  const md = (s) => (s ? s.slice(5).replace('-', '/') : '');
  // 依據：為什麼被標記（顯示在待檢查卡片、詳細視窗、巡車單）
  function evidence(d) {
    const out = [];
    if (d.nightFirst) out.push(`斷電後第一次回報 ${when(d.nightFirst[0])} ${d.nightFirst[1]}%${d.nightRecovered ? `（${hhmm(d.nightRecovered[0])} 已回升到 ${d.nightRecovered[1]}%）` : ''}`);
    if (d.nightDrain) out.push(`夜間 ${hhmm(d.nightDrain[0])} ${d.nightDrain[1]}% → ${hhmm(d.nightDrain[2])} ${d.nightDrain[3]}%`);
    if (d.flags.includes('fastDrain') && d.drainPair) out.push(`今天 ${hhmm(d.drainPair[0])} ${d.drainPair[1]}% → ${hhmm(d.drainPair[2])} ${d.drainPair[3]}%，每小時掉 ${d.drainToday}%${d.drainCartMedian != null ? `（同車一般 ${d.drainCartMedian}%）` : ''}`);
    return out;
  }
  // 「平板」欄寫 iPad-A07、A07、A7、A車7號都算同一台
  const noteKeyOf = (name) => {
    const m = /^\s*(?:ipad\s*-?\s*)?([a-z])\s*車?\s*-?\s*0*(\d{1,2})\s*號?\s*$/i.exec(name || '');
    return m ? `IPAD-${m[1].toUpperCase()}${String(Number(m[2])).padStart(2, '0')}` : String(name || '').trim().toUpperCase();
  };
  const notesOf = (d) => (liveNotes ? liveNotes.filter((n) => noteKeyOf(n.name) === noteKeyOf(d.name)) : (d.notes || []));
  const openNotesOf = (d) => notesOf(d).filter((n) => !NOTE_DONE.has(n.status));
  const noteMark = (d) => (openNotesOf(d).length ? '<span class="note-mark" title="有還沒處理完的維修備註">📝</span>' : '');
  // 格號：名稱最後是「數字-數字」時（例：TEA-1-30）顯示 1-30，避免幾台都顯示成 30 分不出來
  const slotNo = (d) => {
    if (d.slot == null) return '—';
    const m = /(?:^|[-_])(\d+)[-_](\d+)$/.exec(d.name || '');
    return m && Number(m[2]) === d.slot ? `${Number(m[1])}-${String(d.slot).padStart(2, '0')}` : String(d.slot).padStart(2, '0');
  };
  const where = (d) => d.kind === 'other' ? d.name : `${d.cartLabel}${d.slot != null ? ` ${slotNo(d)} 號` : ''}`;
  // 「已檢查」：記下打勾當時的問題。平板之後再回報不會取消；
  // 只有出現打勾時沒有的新問題、換了一個晚上（半夜沒充飽是另一晚的），或過了下一次斷電（18:30）才重新列出
  const probFlags = (d) => d.flags.filter((f) => PROBLEM.includes(f) || f === 'stale').sort();
  function lastPowerOff() {
    const off = (data && data.thresholds.power && data.thresholds.power.off) || '18:40';
    const [h, m] = off.split(':').map(Number);
    const t = new Date(); t.setHours(h, m, 0, 0);
    if (t > new Date()) t.setDate(t.getDate() - 1);
    return t.getTime();
  }
  function isDone(d) {
    const r = done[d.id];
    if (!r || r.t < lastPowerOff()) return false;
    if ((d.nightOf || '') !== (r.n || '') && d.flags.includes('night')) return false;
    return probFlags(d).every((f) => r.f.includes(f));
  }
  // 待檢查卡片：電量還夠、只是半夜沒充飽的，改用紫色（跟「半夜沒充飽」標籤同色），避免綠色被誤會成沒問題
  const todoColor = (d) => (color(d) === 'var(--ok)' && d.flags.includes('night') ? 'var(--night)' : color(d));
  const batt = (d, c = color(d)) => `<span class="batt" style="--c:${c};--p:${d.battery ?? 0}"><span>${d.battery ?? '?'}%</span></span>`;
  const tags = (d) => d.flags.filter((f) => FLAG[f]).map((f) => `<span class="tag" style="--t:${FLAG[f].c}">${FLAG[f].t}</span>`).join('');

  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 2200);
  }

  async function fetchData() {
    const st = $('#status');
    try {
      const res = await fetch(`data.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(res.status);
      data = await res.json();
      dataReadFailed = false;
      // 清掉過期的打勾紀錄（上一次斷電前打的，或平板已從 Jamf 刪除）
      const cut = lastPowerOff(), ids = new Set(data.devices.map((d) => d.id));
      done = Object.fromEntries(Object.entries(done).filter(([k, r]) => ids.has(k) && r && r.t >= cut));
      save(DONE_KEY, done);
      render();
      loadNotes();
      return true;
    } catch (e) {
      dataReadFailed = true;
      st.className = 'status error';
      $('#statusText').textContent = data ? '讀取資料失敗，目前顯示上次資料，稍後會自動再試' : '讀取資料失敗，稍後會自動再試';
      if (!data) $('#tiles').innerHTML = '<p class="empty">暫時讀不到電量資料，請稍後按「重新整理」再試一次。</p>';
      return false;
    }
  }

  // 學校名稱與門檻數字來自 config.json（由 fetch_jamf.py 寫進 data.json）
  function applyConfig() {
    const sc = data.school || {}, th = data.thresholds;
    document.querySelectorAll('[data-school]').forEach((el) => { if (sc[el.dataset.school]) el.textContent = sc[el.dataset.school]; });
    if (sc.shortName) document.title = `iPad 電量監控站｜${sc.shortName}${sc.team || ''}`;
    const hm = (s) => (s ? s.replace(/^0(\d):/, '$1:') : s);
    const v = { low: th.low, critical: th.critical, lowMinus1: th.low - 1, nightFull: th.nightFull,
      staleDays: Math.round(th.staleHours / 24), nightStart: hm(th.nightStart), nightEnd: hm(th.nightEnd),
      nightDrain: th.nightDrain ?? 10, fastDrain: th.fastDrainPerHour ?? 20 };
    document.querySelectorAll('[data-t]').forEach((el) => { if (v[el.dataset.t] != null) el.textContent = v[el.dataset.t]; });
  }

  function renderStatus() {
    if (dataReadFailed) return;
    const age = (Date.now() - Date.parse(data.generatedAt)) / 60000;
    $('#status').className = 'status ' + (age < STALE_DATA_MIN ? 'fresh' : 'old');
    $('#statusText').textContent = `資料更新於 ${when(data.generatedAt)}（${ago(data.generatedAt)}）${data.inventoryCommandAt ? `・${ago(data.inventoryCommandAt)}已請平板回報` : ''}${age >= STALE_DATA_MIN ? '・自動更新可能延遲' : ''}`;
  }

  function todoItems() {
    return data.devices
      .filter((d) => (d.kind === 'student' || (pref.showTeacher && d.kind === 'teacher')))
      .filter((d) => !d.flags.includes('stale') && d.flags.some((f) => PROBLEM.includes(f)))
      .sort(byCart);
  }
  // 依 config.json 的車子順序（A、B、C…），車內依格號；「其他」排最後
  function byCart(a, b) {
    const ia = data.carts.indexOf(a.cartLabel), ib = data.carts.indexOf(b.cartLabel);
    return ((ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib)) || ((a.slot ?? 999) - (b.slot ?? 999)) || String(a.name).localeCompare(String(b.name));
  }

  function renderTiles() {
    const s = data.summary, th = data.thresholds;
    const icons = [
      '<path d="M9 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="m9 13 2 2 4-4"/>',
      '<path d="M20 15A8 8 0 0 1 9 4a8 8 0 1 0 11 11Z"/><path d="M17 3v4m-2-2h4"/>',
      '<rect x="3" y="7" width="17" height="10" rx="2"/><path d="M22 10v4m-10-5-3 4h5l-3 4"/>',
      '<path d="M3 17h4l3-10 4 14 3-10h4"/>',
      '<path d="m3 3 18 18M5 8a13 13 0 0 1 3-2m4-1a14 14 0 0 1 9 3M6 12a10 10 0 0 1 6-2m4 1 2 1m-9 4a5 5 0 0 1 6 0"/><circle cx="12" cy="20" r="1"/>',
    ];
    const backgrounds = ['#eaf1e3', '#f0ecf7', '#f9eaf0', '#fbf0dc', '#eaf0f5'];
    const tiles = [
      { n: s.needCheck, l: '學生機要檢查', sub: '充電車上電量有狀況', c: 'var(--brand)', go: '#todo' },
      { n: data.devices.filter((d) => d.flags.includes('night')).length, l: '半夜沒充飽', sub: `${nightRange()} 第一筆不到 ${th.nightFull}%`, c: 'var(--night)', go: '#todo' },
      { n: s.nightDrain || 0, l: '夜間耗電', sub: `斷電期間掉超過 ${th.nightDrain ?? 10}%`, c: 'var(--drain)', go: '#todo' },
      { n: (s.fastDrain || 0) + (s.batteryWatch || 0), l: '耗電觀察', sub: `白天耗電快 ${s.fastDrain || 0}・電池觀察 ${s.batteryWatch || 0}`, c: 'var(--watch)', go: '#usage' },
      { n: s.stale, l: `${staleDays()} 天以上沒回報`, sub: '電量資料已過期', c: 'var(--stale)', go: '#staleList' },
    ];
    $('#tiles').innerHTML = tiles.map((t, i) => `<button class="tile" type="button" data-go="${t.go}" style="--c:${t.c};--tile-bg:${backgrounds[i]}"><span class="tile-top" aria-hidden="true"><span class="tile-icon"><svg viewBox="0 0 24 24" focusable="false">${icons[i]}</svg></span><span class="tile-arrow">↗</span></span><span class="num">${t.n}</span><span class="tile-unit">台</span><div class="lbl">${t.l}</div><small>${t.sub}</small></button>`).join('');
    $('#tiles').querySelectorAll('.tile').forEach((b) => b.addEventListener('click', () => document.querySelector(b.dataset.go).scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' })));
  }

  const staleDays = () => Math.round(data.thresholds.staleHours / 24);
  const nightRange = () => `${(data.thresholds.nightStart || '00:00').replace(/^0(\d):/, '$1:')}–${(data.thresholds.nightEnd || '07:30').replace(/^0(\d):/, '$1:')}`;

  // 「依問題」分組：每台只放在最主要的一類，其他問題仍顯示在標籤上
  const PROB_GROUPS = [
    { f: 'night', t: '半夜沒充飽', how: '昨晚沒充到電：先看整台車有沒有通電、定時器有沒有跑掉，再看充電線有沒有插好。' },
    { f: 'critical', t: '電量危險', how: '下一堂課可能撐不住，請馬上接上充電。' },
    { f: 'persist', t: '連續低電量', how: '好幾次回報都很低：充電線或充電孔可能壞了，換一條線或換一格試試。' },
    { f: 'low', t: '電量偏低', how: '確認有插好、螢幕出現充電閃電符號。' },
    { f: 'nightDrain', t: '夜間耗電', how: '晚上開著 App 或課堂：關閉開著的 App，開啟「自動鎖定」。' },
  ];
  const mainProblem = (d) => (PROB_GROUPS.find((g) => d.flags.includes(g.f)) || PROB_GROUPS[PROB_GROUPS.length - 1]).f;
  function groupedTodo(items) {
    if (pref.groupBy !== 'problem') return items.map((d) => ({ d, key: d.cartLabel || '其他' }));
    return PROB_GROUPS.flatMap((g) => items.filter((d) => mainProblem(d) === g.f).map((d) => ({ d, key: g.f })));
  }
  function renderTodo() {
    let items = todoItems();
    const allCount = items.length;
    if (pref.hideDone) items = items.filter((d) => !isDone(d));
    document.querySelectorAll('#groupBy [data-g]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.g === pref.groupBy)));
    const rows = groupedTodo(items);
    let lastKey = null;
    const head = (key) => {
      if (key === lastKey) return '';
      lastKey = key;
      const list = rows.filter((r) => r.key === key).map((r) => r.d), left = list.filter((x) => !isDone(x)).length;
      const count = `${list.length} 台${left < list.length ? `・還有 ${left} 台沒檢查` : ''}`;
      if (pref.groupBy !== 'problem') return `<h3 class="todo-cart">${esc(key)}<small>${count}</small></h3>`;
      const g = PROB_GROUPS.find((x) => x.f === key);
      const byCart = new Map();
      list.forEach((d) => byCart.set(d.cartLabel || '其他', (byCart.get(d.cartLabel || '其他') || 0) + 1));
      const carts = [...byCart].map(([c, n]) => `${c.replace(/（.*）/, '')} ${n}`).join('、');
      return `<h3 class="todo-cart" id="tg-${key}" style="--gc:${FLAG[key].c}"><span class="tc-dot"></span>${esc(g.t)}<small>${count}</small></h3>
        <p class="todo-how">${esc(g.how)}<span>分布：${esc(carts)}</span></p>`;
    };
    // 依問題：最上面放各類台數，點一下跳到那一類（手機上不用一直往下滑）
    const jump = pref.groupBy === 'problem' && rows.length ? `<nav class="todo-jump" aria-label="跳到問題類別">${PROB_GROUPS
      .map((g) => [g, rows.filter((r) => r.key === g.f).length]).filter(([, n]) => n)
      .map(([g, n]) => `<button type="button" data-jump="${g.f}" style="--gc:${FLAG[g.f].c}"><span class="tc-dot"></span>${g.t}<b>${n}</b></button>`).join('')}</nav>` : '';
    $('#todoList').innerHTML = rows.length ? jump + rows.map(({ d, key }) => `${head(key)}
      <div class="todo ${isDone(d) ? 'done' : ''}" style="--c:${todoColor(d)}">
        ${batt(d, todoColor(d))}
        <button class="open" data-id="${d.id}" type="button">
          <div class="where">${esc(where(d))}${noteMark(d)}</div>
          <div class="meta">${esc(d.name)}・${ago(d.reportedAt)}回報${d.trend != null && d.trend !== 0 ? `・比上次${d.trend > 0 ? '多' : '少'} ${Math.abs(d.trend)}%` : ''}</div>
          ${evidence(d).map((e) => `<div class="meta evid">${esc(e)}</div>`).join('')}
          <div class="tags">${tags(d)}</div>
        </button>
        <label class="done-box"><input type="checkbox" data-done="${d.id}" ${isDone(d) ? 'checked' : ''}>已檢查</label>
      </div>`).join('') : `<div class="empty">${allCount ? '已檢查的平板目前已隱藏；取消「隱藏已檢查」可再次查看。' : '目前沒有符合條件的待檢查平板，未回報的平板請另行確認。'}</div>`;
  }

  function renderCarts() {
    const groups = new Map();
    for (const d of data.devices) {
      const k = d.cartLabel; if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(d);
    }
    const order = data.carts || [];  // 依 config.json 的車子順序排
    const keys = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 99) % 99 - (order.indexOf(b) + 99) % 99);
    $('#carts').innerHTML = keys.map((k) => {
      const list = groups.get(k).sort((a, b) => (a.slot ?? 999) - (b.slot ?? 999) || a.name.localeCompare(b.name));
      const bad = list.filter((d) => !d.flags.includes('stale') && d.flags.some((f) => PROBLEM.includes(f))).length;
      const stale = list.filter((d) => d.flags.includes('stale')).length;
      const usage = cartUsage(list);
      return `<div class="cart"><div class="cart-head"><h3>${esc(k)}</h3>
        <span class="sum">${list.length} 台${bad ? `・<b>${bad} 台要注意</b>` : (stale ? '' : '・正常')}${stale ? `・${stale} 台沒回報` : ''}${usage != null ? `・今天每小時耗電約 ${usage}%` : ''}</span></div>
        <div class="slots">${list.map((d) => `<button class="slot ${d.flags.includes('stale') ? 'stale' : ''} ${!d.flags.includes('stale') && d.flags.some((f) => PROBLEM.includes(f)) ? 'flag' : ''}"
          style="--c:${color(d)};--p:${d.battery ?? 0};--o:${d.flags.includes('night') || d.flags.includes('persist') ? 'var(--night)' : color(d)}" data-id="${d.id}" type="button" title="${esc(d.name)}：${d.battery ?? '?'}%（${ago(d.reportedAt)}回報）">
          <span class="n">${slotNo(d)}</span><span class="v">${d.battery ?? '?'}</span>${noteMark(d)}</button>`).join('')}</div></div>`;
    }).join('');
  }

  // 一台車今天白天的耗電（每小時 %）中位數，當作使用量
  function cartUsage(list) {
    const r = list.map((d) => d.drainToday).filter((x) => x != null).sort((a, b) => a - b);
    return r.length >= 3 ? r[Math.floor(r.length / 2)] : null;
  }
  function renderUsage() {
    const th = data.thresholds;
    const sortCart = (a, b) => (data.carts.indexOf(a.cartLabel) - data.carts.indexOf(b.cartLabel)) || ((a.slot ?? 999) - (b.slot ?? 999));
    const fast = data.devices.filter((d) => d.flags.includes('fastDrain')).sort(sortCart);
    const watch = data.devices.filter((d) => d.flags.includes('batteryWatch')).sort(sortCart);
    const noted = data.devices.filter((d) => openNotesOf(d).length).sort(sortCart);
    const known = new Set(data.devices.map((d) => noteKeyOf(d.name)));
    const loose = (liveNotes || []).filter((n) => !NOTE_DONE.has(n.status) && !known.has(noteKeyOf(n.name)));
    const item = (d, sub) => `<button class="usage-item" data-id="${d.id}" type="button"><b>${esc(where(d))}</b>${noteMark(d)}<small>${esc(sub)}</small></button>`;
    const groups = new Map();
    for (const d of data.devices) { if (d.kind === 'other') continue; if (!groups.has(d.cartLabel)) groups.set(d.cartLabel, []); groups.get(d.cartLabel).push(d); }
    const bars = [...groups.entries()].sort((a, b) => data.carts.indexOf(a[0]) - data.carts.indexOf(b[0]))
      .map(([label, list]) => [label, cartUsage(list)]).filter(([, u]) => u != null);
    const sheetLink = data.notesEditUrl ? `<a class="quiet-link" href="${esc(data.notesEditUrl)}" target="_blank" rel="noopener">在試算表看全部備註</a>` : '';
    let btn = '';
    if (!data.notesApi) btn = '<span class="hint">維修備註還沒設定（config.json 的 notes.apiUrl）</span>';
    else if (!noteKey) btn = `<p class="hint">點任何一台平板就能在詳細資料裡寫備註。先輸入管理碼才看得到備註：</p>${unlockForm()}`;
    else if (notesState === 'error') btn = '<span class="hint">暫時讀不到維修備註，稍後會自動再試。</span>';
    else btn = `<span class="hint">點任何一台平板，就能在詳細資料裡新增、處理或刪除備註。</span>${sheetLink}`;
    $('#usageBody').innerHTML = `
      <div class="usage-actions">${btn}</div>
      <h3 class="usage-h">今天白天耗電異常（${fast.length} 台）</h3>
      <p class="hint">每小時掉超過 ${th.fastDrainPerHour ?? 20}%，而且是同車其他平板的 2 倍以上。整車都掉很快通常是那堂課用了相機、影片等吃電的 App，不算異常。</p>
      <div class="usage-list">${fast.length ? fast.map((d) => item(d, `每小時掉 ${d.drainToday}%${d.drainCartMedian != null ? `・同車一般 ${d.drainCartMedian}%` : ''}`)).join('') : '<div class="empty">今天沒有耗電異常的平板 👍</div>'}</div>
      <h3 class="usage-h">電池觀察名單（${watch.length} 台）</h3>
      <p class="hint">近 60 天內有 2 天以上白天耗電異常，電池可能老化。可以點平板寫維修備註，學期末報修或汰換時參考。</p>
      <div class="usage-list">${watch.length ? watch.map((d) => item(d, `異常日期：${(d.events?.fast || []).map(md).join('、')}`)).join('') : '<div class="empty">目前沒有需要觀察的平板</div>'}</div>
      ${noted.length ? `<h3 class="usage-h">還沒處理完的維修備註（${noted.length} 台）</h3>
      <div class="usage-list">${noted.map((d) => item(d, openNotesOf(d).map((n) => `${n.type ? `［${n.type}］` : ''}${n.text}${n.status ? `（${n.status}）` : ''}`).join('；'))).join('')}</div>` : ''}
      ${loose.length ? `<h3 class="usage-h">其他備註（沒有對到平板）</h3>
      <div class="usage-list">${loose.map((n) => `<div class="usage-item static"><b>${esc(n.name || '—')}</b><small>${esc(`${n.type ? `［${n.type}］` : ''}${n.text}${n.status ? `（${n.status}）` : ''}`)}</small></div>`).join('')}</div>` : ''}
      ${bars.length ? `<h3 class="usage-h">今天各車使用量（每小時平均耗電）</h3>
      <div class="usage-bars">${bars.map(([label, u]) => `<div class="ub"><span>${esc(label)}</span><i style="--w:${Math.min(100, u * 3)}%"></i><b>${u}%</b></div>`).join('')}</div>` : ''}`;
  }

  function renderStale() {
    const all = data.devices.filter((d) => d.flags.includes('stale'));
    if (!all.length) { $('#staleList').innerHTML = `<div class="empty">全部平板 ${staleDays()} 天內都有回報 👍</div>`; return; }
    // 跟充電車總覽一樣依車分組（照 config.json 的車子順序），車內依格號排
    $('#staleList').innerHTML = cartGroups().map(([label, list]) => {
      const st = list.filter((d) => d.flags.includes('stale'));
      if (!st.length) return '';
      const items = st.map((d) => `<button class="stale-item" data-id="${d.id}" type="button" title="${esc(d.name)}">${d.kind === 'other' ? esc(d.name) : `${slotNo(d)} 號`}<small>${d.battery ?? '?'}%・${ago(d.reportedAt)}</small></button>`).join('');
      return `<div class="cart stale-cart"><div class="cart-head"><h3>${esc(label)}</h3>
        <span class="sum">${st.length} 台沒回報・共 ${list.length} 台</span></div>
        <div class="stale-items">${items}</div></div>`;
    }).join('');
  }

  function renderPushLog() {
    const log = (data.pushLog || []).slice(-60).reverse();
    if (!log.length) { $('#pushLog').innerHTML = '<div class="empty">還沒有紀錄。GitHub 的 Variables 要設定 JAMF_SEND_UPDATE_INVENTORY = 1，系統才會叫平板回報。</div>'; return; }
    const night = new Set(['斷電前', '半夜', '復電後']);
    const latestAsk = (data.pushLog || []).filter((e) => !String(e.kind || '').startsWith('重開機') && !e.error).map((e) => e.at).pop();
    $('#pushLog').innerHTML = `<table class="push-table"><thead><tr><th>時間</th><th>種類</th><th>送出</th><th>之後有回報</th></tr></thead><tbody>
      ${log.map((e) => `<tr class="${night.has(e.kind) ? 'is-night' : ''}${String(e.kind || '').startsWith('重開機') ? 'is-restart' : ''}${e.error ? ' is-err' : ''}"><td>${when(e.at)}</td><td>${esc(e.kind || '')}</td>
        <td>${e.error ? esc(e.error) : `${e.sent} 台`}</td>
        <td>${e.error ? '—' : String(e.kind || '').startsWith('重開機') ? esc(e.note || '已送出，平板醒著就會重開')
          : e.at === latestAsk ? '統計中' : `${e.replied ?? 0} 台${e.sent ? `（${Math.round(((e.replied ?? 0) / e.sent) * 100)}%）` : ''}`}</td></tr>`).join('')}
      </tbody></table>`;
  }

  // ── 電量紀錄（大忠版）：可點、可滑的圖＋每日摘要 ──
  // 時間一律用台灣時間算，不受電腦時區影響
  const HR = 3600e3, DAYMS = 24 * HR, TZ = 8 * HR, WKD = '日一二三四五六';
  const tp = (t) => { const x = new Date(t + TZ); return { y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes(), w: x.getUTCDay() }; };
  const dayStart = (t) => { const p = tp(t); return Date.UTC(p.y, p.m - 1, p.d) - TZ; };
  const hmOf = (s, dflt) => (s ? s.split(':').map(Number) : dflt);
  const atHm = (d0, [h, mi]) => d0 + h * HR + mi * 60e3;
  const tHm = (t) => { const p = tp(t); return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`; };
  const tMd = (t) => { const p = tp(t); return `${p.m}/${p.d}`; };
  const tMdw = (t) => `${tMd(t)}（${WKD[tp(t).w]}）`;
  const weekend = (t) => [0, 6].includes(tp(t).w);
  const dayKey = (t) => { const p = tp(t); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
  const keyStart = (k) => Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)) - TZ;
  const chartState = {}; // 每台平板的範圍、選的那天，重新整理畫面時保留
  function cfgTimes() {
    const th = data.thresholds || {};
    return {
      off: th.power ? hmOf(th.power.off) : null, on: th.power ? hmOf(th.power.on) : null,
      nStart: hmOf(th.nightStart, [18, 30]), nEnd: hmOf(th.nightEnd, [7, 50]),
      dStart: th.daytime ? hmOf(th.daytime.start) : null, dEnd: th.daytime ? hmOf(th.daytime.end) : null,
      low: th.low ?? 50, crit: th.critical ?? 20, nightFull: th.nightFull ?? 80, fast: th.fastDrainPerHour ?? 20,
    };
  }
  function pairDrain(pts, a, b) {
    const day = pts.filter(([t]) => t >= a && t <= b); let best = null;
    for (let i = 0; i < day.length; i++) for (let j = i + 1; j < day.length; j++) {
      const gap = (day[j][0] - day[i][0]) / HR;
      if (gap > 3 || day[j][1] > day[j - 1][1] + 1) break;
      if (gap >= 0.75 && day[j][1] < day[i][1]) { const r = (day[i][1] - day[j][1]) / gap; if (!best || r > best[0]) best = [r, day[i], day[j]]; break; }
    }
    return best;
  }
  // 每日摘要：後端存的數字＋耗電紀錄（夜間的問題記在隔天早上那一列）
  function dailyRows(d) {
    const c = cfgTimes(), out = [], today = dayStart(Date.now());
    const night = new Set((d.events?.night || []).map((k) => dayKey(keyStart(k) + DAYMS)));
    const fast = new Set(d.events?.fast || []);
    for (let i = 0; i < 14; i++) {
      const d0 = today - i * DAYMS, k = dayKey(d0), r = (d.daily || {})[k];
      const issues = [];
      if (r && r[7]) issues.push(['半夜沒充飽', 'var(--night)']);
      if (night.has(k)) issues.push(['夜間耗電', 'var(--drain)']);
      if (fast.has(k)) issues.push(['白天耗電快', 'var(--crit)']);
      const lows = r ? [r[1], r[3], r[6]].filter((v) => v != null) : [];
      const lo = lows.length ? Math.min(...lows) : null;
      if (lo != null && lo < c.crit) issues.push(['電量危險', 'var(--crit)']);
      else if (lo != null && lo < c.low) issues.push(['電量偏低', 'var(--low)']);
      out.push({ d0, k, r, issues, today: i === 0 });
    }
    return out;
  }
  function chartBlock(d) {
    const st = chartState[d.id] || (chartState[d.id] = { range: 3, focus: null, all: false });
    const rows = dailyRows(d), c = cfgTimes();
    const shown = st.all ? rows : rows.slice(0, 7).filter((x) => x.today || x.issues.length || !weekend(x.d0));
    const cell = (t, b, l) => `<td class="n" data-l="${l}">${b != null ? `<small>${esc(t || '')}</small>${b}%` : '—'}</td>`;
    const body = shown.map((x) => {
      const r = x.r || [], wk = weekend(x.d0);
      const iss = x.issues.length ? x.issues.map(([t, col]) => `<span class="chip" style="--t:${col}">${t}</span>`).join('')
        : `<span class="day-ok">${x.r ? '正常' : (wk ? '假日' : '沒有紀錄')}</span>`;
      return `<tr data-day="${x.d0}" class="${wk && !x.issues.length ? 'wk' : ''}${st.focus === x.d0 ? ' sel' : ''}">
        <td class="dd">${x.today ? '今天' : tMdw(x.d0)}${x.today ? `<small>${tMdw(x.d0)}</small>` : wk ? '<small>假日</small>' : ''}</td>
        ${cell(r[0], r[1], '早上第一筆')}${cell(r[2], r[3], '白天最低')}
        <td class="n" data-l="每小時耗電">${r[4] != null ? `${r[4]}%` : '—'}</td>
        ${cell(r[5], r[6], '斷電前')}<td class="iss">${iss}</td></tr>`;
    }).join('');
    const btn = (t, n) => `<button type="button" data-range="${n}" aria-pressed="${!st.focus && st.range === n}">${t}</button>`;
    return `<section class="hist" data-dev="${esc(d.id)}">
      <div class="hist-head"><h4>電量紀錄</h4><div class="range" role="group" aria-label="顯示範圍">
        ${btn('今天', 1)}${btn('3 天', 3)}${btn('14 天', 14)}${st.focus ? `<button type="button" aria-pressed="true" data-range="0">${tMdw(st.focus)} ✕</button>` : ''}</div></div>
      <div class="hfig" tabindex="0" aria-label="電量變化圖，可用左右鍵逐筆查看"><svg></svg><div class="htip"></div></div>
      <p class="hint">在圖上點一下或左右滑，就會顯示那一筆的時間和電量；電腦也可以用鍵盤左右鍵。</p>
      <div class="hlegend">
        ${c.off ? `<span><i style="background:var(--off-band)"></i>斷電 ${esc(data.thresholds.power.off)}–${esc(data.thresholds.power.on)}</span>` : ''}
        <span><i style="background:var(--wk-band)"></i>假日</span>
        <span><i class="ln dash"></i>超過 3 小時沒回報</span>
        <span><i class="ln" style="border-color:var(--drain)"></i>夜間耗電</span>
        <span><i class="ln" style="border-color:var(--crit)"></i>白天耗電快</span>
        <span><i class="ring"></i>斷電後第一筆</span>
      </div>
      <div class="hist-head"><h4>每日摘要</h4><span class="hint">點一列，圖就跳到那一天；夜間的問題記在隔天早上那一列</span></div>
      <table class="days"><thead><tr><th>日期</th><th class="n">早上第一筆</th><th class="n">白天最低</th><th class="n">每小時耗電</th><th class="n">斷電前</th><th>問題</th></tr></thead>
        <tbody>${body || '<tr><td colspan="6" class="day-ok">還沒有每日摘要，系統會從今天開始累積。</td></tr>'}</tbody></table>
      <button type="button" class="btn-more" data-more>${st.all ? '只看最近 7 天' : '顯示 14 天（含假日）'}</button>
    </section>`;
  }
  function mountChart(d) {
    const box = document.querySelector(`#detailBody .hist[data-dev="${CSS.escape(d.id)}"]`); if (!box) return;
    const st = chartState[d.id], fig = box.querySelector('.hfig'), svg = fig.querySelector('svg'), tip = fig.querySelector('.htip');
    const c = cfgTimes(), now = Date.now();
    const hist = (d.history || []).map(([t, b]) => [Date.parse(t), b]).filter(([t]) => !Number.isNaN(t));
    let view = [], X, Y, cur = -1;
    // 要標出來的問題段落
    const marks = [];
    (d.events?.night || []).forEach((k) => {
      if (!c.off) return;
      const off = atHm(keyStart(k), c.off), on = atHm(keyStart(k) + DAYMS, c.on);
      const base = hist.filter(([t]) => t >= off - 90 * 60e3 && t < off).pop() || hist.find(([t]) => t >= off && t < on);
      const win = hist.filter(([t]) => t > (base ? base[0] : off) && t <= on);
      if (base && win.length) { const lo = win.reduce((a, x) => (x[1] < a[1] ? x : a)); marks.push([base[0], lo[0], 'var(--drain)']); }
    });
    (d.events?.fast || []).forEach((k) => {
      if (!c.dStart) return;
      const p = pairDrain(hist, atHm(keyStart(k), c.dStart), atHm(keyStart(k), c.dEnd));
      if (p) marks.push([p[1][0], p[2][0], 'var(--crit)']);
    });
    function draw() {
      const W = fig.clientWidth, H = fig.clientHeight, L = 40, R = 10, TOP = 22, B = W < 520 ? 40 : 46;
      const end = st.focus ? st.focus + DAYMS : dayStart(now) + DAYMS;
      const start = st.focus ? st.focus - 6 * HR : end - st.range * DAYMS;
      const pw = W - L - R, ph = H - TOP - B, pxDay = pw / ((end - start) / DAYMS);
      X = (t) => L + ((t - start) / (end - start)) * pw;
      Y = (v) => TOP + (1 - v / 100) * ph;
      const vis = (a, b) => [Math.max(a, start), Math.min(b, end)];
      const g = [`<defs><clipPath id="hclip"><rect x="${L}" y="${TOP - 8}" width="${pw}" height="${ph + 16}"/></clipPath></defs>`];
      for (let d0 = dayStart(start) - DAYMS; d0 < end; d0 += DAYMS) {
        const [a, b] = vis(d0, d0 + DAYMS);
        if (weekend(d0) && b > a) g.push(`<rect x="${X(a)}" y="${TOP}" width="${X(b) - X(a)}" height="${ph}" fill="var(--wk-band)"/>`);
      }
      if (c.off) for (let d0 = dayStart(start) - DAYMS; d0 < end; d0 += DAYMS) {
        const [a, b] = vis(atHm(d0, c.off), atHm(d0 + DAYMS, c.on));
        if (b <= a) continue;
        g.push(`<rect x="${X(a)}" y="${TOP}" width="${X(b) - X(a)}" height="${ph}" fill="var(--off-band)"/>`);
        if (X(b) - X(a) > 44) g.push(`<text x="${(X(a) + X(b)) / 2}" y="${TOP + ph - 7}" font-size="11" fill="#7d879a" text-anchor="middle">斷電</text>`);
      }
      [[100, '#e3e9e5', ''], [c.low, 'var(--low)', '5 4'], [0, '#c9d3ce', '']].forEach(([v, col, dash]) => {
        g.push(`<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="${col}" ${dash ? `stroke-dasharray="${dash}"` : ''}/>`);
        g.push(`<text x="${L - 6}" y="${Y(v) + 4}" font-size="11" fill="${v === c.low ? 'var(--low)' : '#8b958f'}" text-anchor="end">${v}%</text>`);
      });
      for (let d0 = dayStart(start); d0 < end; d0 += DAYMS) {
        const [a, b] = vis(d0, d0 + DAYMS), w = X(b) - X(a), cx = (X(a) + X(b)) / 2;
        if (d0 >= start) g.push(`<line x1="${X(d0)}" x2="${X(d0)}" y1="${TOP}" y2="${TOP + ph + 6}" stroke="#b9c6bf"/>`);
        const today = d0 === dayStart(now), col = today ? 'var(--board)' : weekend(d0) ? '#a0896a' : '#5a6963', fw = today ? 700 : 500;
        if (w >= 96) g.push(`<text x="${cx}" y="${H - 8}" font-size="13" font-weight="${fw}" fill="${col}" text-anchor="middle">${today ? '今天 ' : ''}${tMdw(d0)}</text>`);
        else if (w >= 26) {
          g.push(`<text x="${cx}" y="${H - 22}" font-size="11" font-weight="${fw}" fill="${col}" text-anchor="middle">${tp(d0).d === 1 || d0 <= start ? tMd(d0) : tp(d0).d}</text>`);
          g.push(`<text x="${cx}" y="${H - 8}" font-size="11" fill="${col}" text-anchor="middle">${WKD[tp(d0).w]}</text>`);
        }
        if (pxDay >= 150) [6, 12, 18].forEach((h) => {
          const t = d0 + h * HR; if (t <= start || t >= end) return;
          g.push(`<line x1="${X(t)}" x2="${X(t)}" y1="${TOP}" y2="${TOP + ph}" stroke="#d9e1dc" stroke-dasharray="2 4"/>`);
          g.push(`<text x="${X(t)}" y="${TOP + ph + 15}" font-size="10.5" fill="#8b958f" text-anchor="middle">${String(h).padStart(2, '0')}</text>`);
        });
      }
      g.push('<g clip-path="url(#hclip)">');
      view = hist.filter(([t]) => t >= start && t < end);
      const i0 = Math.max(0, hist.findIndex(([t]) => t >= start) - 1);
      let i1 = hist.length; for (let i = hist.length - 1; i >= 0; i--) if (hist[i][0] < end) { i1 = i + 2; break; }
      const seg = hist.findIndex(([t]) => t >= start) < 0 ? hist.slice(-1) : hist.slice(i0, i1);
      for (let i = 1; i < seg.length; i++) {
        const [a, b] = [seg[i - 1], seg[i]], gap = b[0] - a[0] > 3 * HR;
        g.push(`<line x1="${X(a[0])}" y1="${Y(a[1])}" x2="${X(b[0])}" y2="${Y(b[1])}" stroke="${gap ? '#a7b2ad' : 'var(--plot)'}" stroke-width="${gap ? 1.8 : 2.4}" ${gap ? 'stroke-dasharray="5 5"' : ''} stroke-linecap="round"/>`);
      }
      marks.forEach(([a, b, col]) => {
        const p = hist.filter(([t]) => t >= a && t <= b);
        if (p.length > 1) g.push(`<polyline points="${p.map(([t, v]) => `${X(t)},${Y(v)}`).join(' ')}" fill="none" stroke="${col}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" opacity=".9"/>`);
      });
      if (view.length <= 70) view.forEach(([t, v]) => g.push(`<circle cx="${X(t)}" cy="${Y(v)}" r="2.6" fill="var(--plot)"/>`));
      for (let d0 = dayStart(start); d0 < end + DAYMS; d0 += DAYMS) {
        const nf = hist.find(([t]) => t >= atHm(d0 - DAYMS, c.nStart) && t <= atHm(d0, c.nEnd));
        if (nf && nf[0] >= start && nf[0] < end && (pxDay >= 90 || nf[1] < c.nightFull)) g.push(`<circle cx="${X(nf[0])}" cy="${Y(nf[1])}" r="5.5" fill="#fff" stroke="var(--night)" stroke-width="2.5"/>`);
      }
      g.push('</g>');
      if (now >= start && now < end) g.push(`<line x1="${X(now)}" x2="${X(now)}" y1="${TOP - 6}" y2="${TOP + ph}" stroke="var(--board)" stroke-width="1.5"/><text x="${X(now)}" y="${TOP - 9}" font-size="11" fill="var(--board)" text-anchor="${X(now) > W - 40 ? 'end' : 'middle'}">現在</text>`);
      if (!view.length) {
        const lastP = hist.filter(([t]) => t < start).pop();
        g.push(`<text x="${L + pw / 2}" y="${TOP + ph * 0.22}" font-size="14" fill="#5a6963" text-anchor="middle">這段時間沒有回報</text>`);
        if (lastP) g.push(`<text x="${L + pw / 2}" y="${TOP + ph * 0.22 + 20}" font-size="13" fill="#8b958f" text-anchor="middle">最後一筆：${tMdw(lastP[0])} ${tHm(lastP[0])} ${lastP[1]}%</text>`);
      }
      g.push('<g class="cursor"></g>');
      svg.innerHTML = g.join('');
      cur = -1; tip.classList.remove('on');
    }
    function show(i) {
      if (!view.length) return;
      cur = Math.max(0, Math.min(view.length - 1, i));
      const [t, v] = view[cur], x = X(t), y = Y(v);
      svg.querySelector('.cursor').innerHTML = `<line x1="${x}" x2="${x}" y1="${Y(100)}" y2="${Y(0)}" stroke="var(--ink)"/><circle cx="${x}" cy="${y}" r="6" fill="var(--ink)" stroke="#fff" stroke-width="2"/>`;
      tip.innerHTML = `${tMdw(t)} ${tHm(t)}　<b>${v}%</b>`;
      tip.classList.add('on');
      const w = tip.offsetWidth;
      tip.style.left = `${Math.max(w / 2, Math.min(fig.clientWidth - w / 2, x))}px`;
      tip.style.top = `${Math.max(-34, y - 48)}px`;
    }
    const nearest = (px) => { let best = 0, bd = Infinity; view.forEach(([t], i) => { const dd = Math.abs(X(t) - px); if (dd < bd) { bd = dd; best = i; } }); return best; };
    const pos = (e) => e.clientX - fig.getBoundingClientRect().left;
    let down = false;
    fig.addEventListener('pointerdown', (e) => { down = true; show(nearest(pos(e))); });
    fig.addEventListener('pointermove', (e) => { if (down || e.pointerType === 'mouse') show(nearest(pos(e))); });
    fig.addEventListener('pointerup', () => { down = false; });
    fig.addEventListener('pointercancel', () => { down = false; });
    fig.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); show(cur < 0 ? view.length - 1 : cur + (e.key === 'ArrowLeft' ? -1 : 1));
    });
    box.addEventListener('click', (e) => {
      const rb = e.target.closest('[data-range]'), tr = e.target.closest('tr[data-day]'), more = e.target.closest('[data-more]');
      if (rb) { const n = +rb.dataset.range; st.focus = null; if (n) st.range = n; }
      else if (tr) { const d0 = +tr.dataset.day; st.focus = st.focus === d0 ? null : d0; }
      else if (more) st.all = !st.all;
      else return;
      box.outerHTML = chartBlock(d);
      mountChart(d);
      if (tr) document.querySelector('#detailBody .hfig')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    draw();
    new ResizeObserver(() => { if (fig.isConnected) draw(); }).observe(fig);
  }

  function advice(d) {
    if (d.flags.includes('stale')) return `這台超過 ${staleDays()} 天沒回報，電量是舊資料。請找到平板，接上充電線開機並連上 Wi-Fi，回報後就會更新。`;
    if (d.flags.includes('nightDrain')) return '充電車斷電期間電量一直往下掉，多半是螢幕沒有自動鎖定，或開著影片、直播（例如 Safari 的 YouTube）。請關掉開著的 App，並確認「設定 → 螢幕顯示與亮度 → 自動鎖定」有開啟。';
    if (d.flags.includes('night')) return '這台半夜回報時電量未達門檻。若當時放在充電車上，請檢查充電線、接頭及插座，也可以換一條線試試看。';
    if (d.flags.includes('persist')) return `連續兩次回報都低於 ${data.thresholds.low}% 而且沒有明顯回升。若已放回充電車，請檢查充電線是否插好、線材是否損壞。`;
    if (d.flags.includes('critical')) return '電量非常低，下一堂課可能撐不住。如果它現在在充電車上，請確認充電線有插好（螢幕應該會出現充電閃電符號）。';
    if (d.flags.includes('batteryWatch')) return '近 60 天內有 2 天以上白天耗電明顯比同車其他平板快，電池可能老化。建議在下方寫維修備註，持續觀察或報修。';
    if (d.flags.includes('fastDrain')) return '今天白天耗電明顯比同車其他平板快。偶爾一次可能是那堂課的用法；如果之後又發生，就會列入電池觀察名單。';
    if (d.flags.includes('low')) return '電量偏低。如果剛下課才放回車上是正常的；若放回車上好幾個小時還是偏低，就要檢查充電線。';
    return '電量正常 👍';
  }

  function unlockForm() {
    return `<form class="unlock-form" autocomplete="off"><input name="key" type="password" placeholder="管理碼" aria-label="管理碼" required>
      <button class="btn" type="submit">解鎖備註</button></form>`;
  }
  function defaultType(d) {
    if (d.flags.includes('nightDrain')) return '夜間耗電';
    if (d.flags.includes('batteryWatch') || d.flags.includes('fastDrain')) return '電池';
    if (['night', 'persist', 'critical', 'low'].some((f) => d.flags.includes(f))) return '充電';
    return '其他';
  }
  function noteRow(n) {
    const doneN = NOTE_DONE.has(n.status);
    const meta = [n.date, n.type, n.status || '處理中'].filter(Boolean).map(esc).join('　');
    const act = liveNotes && n.id ? `<div class="nb-act">
        ${doneN ? `<button type="button" class="nb-btn" data-note-act="status" data-note-id="${esc(n.id)}" data-v="處理中">改回處理中</button>`
          : `<button type="button" class="nb-btn ok" data-note-act="status" data-note-id="${esc(n.id)}" data-v="已處理">✓ 已處理</button>`}
        <button type="button" class="nb-btn del" data-note-act="delete" data-note-id="${esc(n.id)}">刪除</button></div>` : '';
    return `<div class="nb-item${doneN ? ' is-done' : ''}"><div class="nb-text"><small>${meta}</small>${esc(n.text)}</div>${act}</div>`;
  }
  function notesBox(d) {
    const all = notesOf(d).slice().reverse();
    const open = all.filter((n) => !NOTE_DONE.has(n.status)), closed = all.filter((n) => NOTE_DONE.has(n.status));
    if (!data.notesApi) {
      return open.length ? `<section class="notes-box"><div class="nb-head"><b>📝 維修備註</b></div>${open.map(noteRow).join('')}</section>` : '';
    }
    if (!noteKey) {
      return `<section class="notes-box locked"><div class="nb-head"><b>📝 維修備註</b></div>
        <p class="hint">輸入管理碼後，就能在這裡寫這台的備註（這台電腦或手機會記住，下次不用再輸入）。</p>${unlockForm()}</section>`;
    }
    const body = liveNotes == null
      ? `<p class="hint">${notesState === 'error' ? '暫時讀不到維修備註，請稍後再試。' : '正在讀取備註…'}</p>`
      : `${open.length ? open.map(noteRow).join('') : '<p class="hint">這台目前沒有待處理的備註。</p>'}
        ${closed.length ? `<details class="nb-closed"><summary>已處理 ${closed.length} 筆</summary>${closed.map(noteRow).join('')}</details>` : ''}`;
    const dt = defaultType(d);
    return `<section class="notes-box"><div class="nb-head"><b>📝 維修備註</b>
        ${data.notesEditUrl ? `<a class="quiet-link" href="${esc(data.notesEditUrl)}" target="_blank" rel="noopener">開啟試算表</a>` : ''}</div>
      ${body}
      <form class="nb-form" data-note-for="${esc(d.id)}" autocomplete="off">
        <select name="type" aria-label="類型">${NOTE_TYPES.map((t) => `<option${t === dt ? ' selected' : ''}>${t}</option>`).join('')}</select>
        <input name="text" maxlength="500" required placeholder="發生什麼事、怎麼處理的" aria-label="備註內容">
        <select name="status" aria-label="狀態"><option>處理中</option><option>觀察中</option><option>已處理</option></select>
        <button class="btn" type="submit">新增備註</button>
      </form></section>`;
  }

  async function notesApi(action, payload = {}) {
    const res = await fetch(data.notesApi, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // 不觸發 CORS 預檢，Apps Script 才收得到
      body: JSON.stringify(Object.assign({ key: noteKey, action }, payload)),
    });
    const j = await res.json();
    if (!j.ok && j.error === 'key') {
      noteKey = ''; save(NOTE_KEY, ''); liveNotes = null;
      throw new Error('key');
    }
    if (j.notes) liveNotes = j.notes;
    if (!j.ok) throw new Error(j.error || 'fail');
    return j;
  }
  function refreshNotesUI() {
    if (!data) return;
    renderTodo(); renderUsage(); renderCarts();
    const id = $('#detail').dataset.dev;
    if ($('#detail').open && id) openDetail(id, true);
  }
  async function loadNotes() {
    if (!data || !data.notesApi || !noteKey) return;
    notesState = 'loading';
    try { await notesApi('list'); notesState = ''; } catch (e) {
      notesState = e.message === 'key' ? '' : 'error';
      if (e.message === 'key') toast('管理碼不對，請重新輸入');
    }
    refreshNotesUI();
  }

  function openDetail(id, keepOpen) {
    const d = data.devices.find((x) => x.id === id); if (!d) return;
    const dlg = $('#detail');
    const scroll = keepOpen ? dlg.scrollTop : 0;
    dlg.dataset.dev = id;
    $('#detailBody').innerHTML = `
      <h3>${esc(where(d))}</h3>
      <div class="tags" style="margin-top:6px">${tags(d) || '<span class="tag" style="--t:var(--ok)">正常</span>'}</div>
      <dl>
        <dt>目前電量</dt><dd>${batt(d)}</dd>
        <dt>裝置名稱</dt><dd>${esc(d.name)}</dd>
        <dt>Jamf 使用者</dt><dd>${esc(d.user || '—')}</dd>
        <dt>機型</dt><dd>${esc(d.model)}</dd>
        <dt>電量回報時間</dt><dd>${when(d.reportedAt)}（${ago(d.reportedAt)}）</dd>
        <dt>最後連線時間</dt><dd>${when(d.contactAt)}（${ago(d.contactAt)}）</dd>
        ${d.drainToday != null ? `<dt>今天白天耗電</dt><dd>每小時約 ${d.drainToday}%${d.drainCartMedian != null ? `（同車一般 ${d.drainCartMedian}%）` : ''}</dd>` : ''}
        ${d.events?.fast ? `<dt>白天耗電異常</dt><dd>${d.events.fast.map(md).join('、')}</dd>` : ''}
        ${d.events?.night ? `<dt>夜間耗電</dt><dd>${d.events.night.map(md).join('、')}</dd>` : ''}
      </dl>
      ${evidence(d).map((e) => `<p class="evid">📌 ${esc(e)}</p>`).join('')}
      <div class="advice">💡 ${advice(d)}</div>
      ${chartBlock(d)}
      ${notesBox(d)}`;
    if (!dlg.open) dlg.showModal();
    mountChart(d);
    dlg.scrollTop = scroll;
  }

  function render() {
    applyConfig(); renderStatus(); renderTiles(); renderTodo(); renderUsage(); renderCarts(); renderStale(); renderPushLog();
  }

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-id]');
    if (t && !e.target.closest('[data-done]')) openDetail(t.dataset.id);
  });
  document.addEventListener('change', (e) => {
    const id = e.target.dataset?.done; if (!id) return;
    const d = data.devices.find((x) => x.id === id);
    if (e.target.checked) done[d.id] = { t: Date.now(), f: probFlags(d), n: d.nightOf || '' }; else delete done[d.id];
    save(DONE_KEY, done); renderTodo();
  });
  $('#detail').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  document.addEventListener('submit', async (e) => {
    const f = e.target;
    if (f.classList.contains('unlock-form')) {
      e.preventDefault();
      const prev = noteKey;
      noteKey = f.key.value.trim();
      f.querySelector('button').disabled = true;
      try {
        await notesApi('list'); save(NOTE_KEY, noteKey); notesState = ''; toast('已解鎖維修備註');
      } catch (err) {
        noteKey = err.message === 'key' ? '' : prev;
        toast(err.message === 'key' ? '管理碼不對' : '連不上備註服務，請稍後再試');
      }
      refreshNotesUI();
    } else if (f.classList.contains('nb-form')) {
      e.preventDefault();
      const d = data.devices.find((x) => x.id === f.dataset.noteFor); if (!d) return;
      const btn = f.querySelector('button'); btn.disabled = true; btn.textContent = '儲存中…';
      try {
        await notesApi('add', { name: d.name, type: f.type.value, text: f.text.value, status: f.status.value });
        toast('已新增備註');
      } catch (err) { toast(err.message === 'key' ? '管理碼失效，請重新輸入' : '沒有存成功，請再試一次'); btn.disabled = false; btn.textContent = '新增備註'; return; }
      refreshNotesUI();
    }
  });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-note-act]'); if (!b) return;
    const act = b.dataset.noteAct;
    if (act === 'delete' && !confirm('確定刪除這筆備註？試算表裡也會一起刪掉，無法復原。\n（只是處理完的話，按「✓ 已處理」就好，紀錄會保留。）')) return;
    b.disabled = true;
    try {
      await notesApi(act, { id: b.dataset.noteId, status: b.dataset.v });
      toast(act === 'delete' ? '已刪除' : `已改成「${b.dataset.v}」`);
    } catch (err) { toast(err.message === 'key' ? '管理碼失效，請重新輸入' : '沒有存成功，請再試一次'); }
    refreshNotesUI();
  });
  $('#showTeacher').checked = pref.showTeacher;
  $('#hideDone').checked = pref.hideDone;
  $('#showTeacher').addEventListener('change', (e) => { pref.showTeacher = e.target.checked; save(PREF_KEY, pref); renderTodo(); });
  $('#hideDone').addEventListener('change', (e) => { pref.hideDone = e.target.checked; save(PREF_KEY, pref); renderTodo(); });
  $('#todoList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-jump]'); if (!b) return;
    document.getElementById(`tg-${b.dataset.jump}`)?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
  });
  $('#groupBy').addEventListener('click', (e) => {
    const b = e.target.closest('[data-g]'); if (!b) return;
    pref.groupBy = b.dataset.g; save(PREF_KEY, pref); renderTodo();
  });
  $('#reload').addEventListener('click', () => { fetchData().then((ok) => toast(ok ? '已重新讀取資料' : '讀取失敗，請稍後再試')); });
  $('#copyList').addEventListener('click', async () => {
    const items = todoItems().filter((d) => !isDone(d));
    const lines = [`iPad 電量待檢查（${when(data.generatedAt)}）`];
    let last = null;
    groupedTodo(items).forEach(({ d, key }) => {
      if (key !== last) { last = key; lines.push('', `【${pref.groupBy === 'problem' ? FLAG[key].t : key}】`); }
      lines.push(`・${where(d)}：${d.battery}%（${d.flags.filter((f) => FLAG[f]).map((f) => FLAG[f].t).join('、')}）`);
    });
    const text = items.length ? lines.join('\n') : '目前沒有需要檢查的平板';
    try { await navigator.clipboard.writeText(text); toast(`已複製 ${items.length} 台的清單，可以貼到 LINE`); } catch { toast('複製失敗，請手動選取'); }
  });

  // ── 列印巡車單 ──────────────────────────────────────────
  // 黑白印表機也看得懂：除了顏色，每格再用一個字標問題（危／低／夜／續／久）
  const MARK = { critical: '危', low: '低', night: '夜', persist: '續', stale: '久' };
  const isProblem = (d) => !d.flags.includes('stale') && d.flags.some((f) => PROBLEM.includes(f));
  const marks = (d) => (d.flags.includes('stale') ? ['stale'] : d.flags.filter((f) => MARK[f])).map((f) => MARK[f]).join('');
  const cartIndex = (label) => { const i = (data.carts || []).indexOf(label); return i < 0 ? 999 : i; };

  function cartGroups() {
    const groups = new Map();
    for (const d of data.devices) {
      if (!groups.has(d.cartLabel)) groups.set(d.cartLabel, []);
      groups.get(d.cartLabel).push(d);
    }
    return [...groups.keys()]
      .sort((a, b) => cartIndex(a) - cartIndex(b))
      .map((k) => [k, groups.get(k).sort((a, b) => (a.slot ?? 999) - (b.slot ?? 999) || a.name.localeCompare(b.name))]);
  }

  function buildPrintSheet() {
    if (!data) return;
    const th = data.thresholds;
    const school = (data.school && data.school.shortName) || '';
    const now = new Date().toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const todo = data.devices.filter((d) => d.kind === 'student' && isProblem(d))
      .sort((a, b) => cartIndex(a.cartLabel) - cartIndex(b.cartLabel) || (a.slot ?? 999) - (b.slot ?? 999));
    const legend = `<div class="ps-legend">
      <span><i class="ps-ok"></i>${th.low}% 以上</span><span><i class="ps-low"></i>${th.critical}–${th.low - 1}%</span>
      <span><i class="ps-crit"></i>低於 ${th.critical}%</span><span><i class="ps-stale"></i>${staleDays()} 天以上沒回報</span>
      <span class="ps-key">粗框＋□＝要檢查　危＝低於 ${th.critical}%　低＝低於 ${th.low}%　夜＝半夜沒充飽　續＝連續低電量　久＝很久沒回報</span></div>`;
    const carts = cartGroups().map(([label, list]) => {
      const bad = list.filter(isProblem).length;
      const stale = list.filter((d) => d.flags.includes('stale')).length;
      const cells = list.map((d) => {
        let cls;
        if (d.flags.includes('stale')) cls = 'stale';
        else if (d.flags.includes('critical')) cls = 'crit';
        else if ((d.battery ?? 0) < th.low) cls = 'low';
        else cls = 'ok';
        if (isProblem(d)) cls += ' flag';
        return `<div class="ps-slot ${cls}"><span class="n">${slotNo(d)}</span><span class="v">${d.battery ?? '?'}%</span><span class="m">${marks(d) || '&nbsp;'}</span>${isProblem(d) ? '<span class="box">□</span>' : ''}</div>`;
      }).join('');
      return `<section class="ps-cart"><h3>${esc(label)}<small>${list.length} 台${bad ? `・要檢查 ${bad} 台` : (stale ? '' : '・正常')}${stale ? `・沒回報 ${stale} 台` : ''}</small></h3><div class="ps-grid">${cells}</div></section>`;
    }).join('');
    // 巡車單：一台車一段，依號碼排，充電問題和很久沒回報的放在一起，一車看完再換下一車
    const kindNote = (d) => (d.kind === 'teacher' ? '（老師機）' : d.kind === 'other' ? '（其他）' : '');
    const isStale = (d) => d.flags.includes('stale');
    const items = data.devices.filter((d) => isStale(d) || (d.kind === 'student' && isProblem(d)));
    const byCart = new Map();
    for (const d of items) { if (!byCart.has(d.cartLabel)) byCart.set(d.cartLabel, []); byCart.get(d.cartLabel).push(d); }
    const route = [...byCart.entries()].sort((a, b) => cartIndex(a[0]) - cartIndex(b[0]))
      .map(([label, list]) => [label, list.sort((a, b) => (a.slot ?? 999) - (b.slot ?? 999) || a.name.localeCompare(b.name))]);
    const staleCount = items.filter(isStale).length;
    const problem = (d) => (isStale(d)
      ? `<b class="ps-stale-tag">${ago(d.reportedAt)}沒回報</b>`
      : d.flags.filter((f) => FLAG[f] && f !== 'stale').map((f) => FLAG[f].t).join('、'));
    const charging = ['critical', 'low', 'night', 'persist'];
    const checks = (d) => (isStale(d)
      ? '□ 已開機連上 Wi-Fi　□ 沒電，接上充電<br>□ 不在車上：＿＿＿　□ 其他：＿＿＿'
      : !d.flags.some((f) => charging.includes(f))
        ? '□ 已關閉開著的 App　□ 已開啟自動鎖定<br>□ 其他：＿＿＿＿'
        : `□ 換線後會充　□ 換一格會充<br>□ 平板充電孔　${d.flags.includes('nightDrain') ? '□ 已開啟自動鎖定' : '□ 其他：＿＿＿＿'}`);
    const sections = route.map(([label, list]) => {
      const nStale = list.filter(isStale).length;
      const nDrain = list.filter((d) => !isStale(d) && !d.flags.some((f) => charging.includes(f))).length;
      const nCharge = list.length - nStale - nDrain;
      return `<section class="ps-stop"><h3>${esc(label)}<small>${[nCharge ? `充電 ${nCharge} 台` : '', nDrain ? `夜間耗電 ${nDrain} 台` : '', nStale ? `沒回報 ${nStale} 台` : ''].filter(Boolean).join('・')}</small></h3>
        <table class="ps-table"><thead><tr><th>號碼</th><th>電量</th><th>問題</th><th>裝置名稱／回報時間</th><th>現場檢查結果</th></tr></thead><tbody>
        ${list.map((d) => `<tr class="${isStale(d) ? 'ps-row-stale' : ''}">
          <td class="ps-where"><b>${d.slot == null ? esc(d.name) : `${slotNo(d)} 號`}</b>${kindNote(d)}</td>
          <td class="ps-num">${d.battery ?? '?'}%</td>
          <td>${problem(d)}</td>
          <td class="ps-small">${esc(d.name)}<br>${isStale(d) ? `最後回報 ${when(d.reportedAt)}` : (evidence(d).map(esc).join('<br>') || `${when(d.reportedAt)} 回報`)}</td>
          <td class="ps-checks">${checks(d)}</td></tr>`).join('')}
        </tbody></table></section>`;
    }).join('');
    const routeLine = route.map(([label, list]) => `${esc(label)} ${list.length}`).join('　→　');
    const head = (title, extra) => `<header class="ps-head"><h1>${title}</h1>
        <p>${esc(school)}・資料時間 ${when(data.generatedAt)}・列印時間 ${now}${extra}</p></header>`;
    if (printMode === 'map') {
      $('#printSheet').innerHTML = `
        ${head('🗺️ iPad 充電車電量分布', '')}
        ${legend}
        <div class="ps-carts">${carts}</div>
        <p class="ps-foot">號碼＝平板編號。印出後電量仍會變動，以現場平板右上角的電量為準。</p>`;
      return;
    }
    $('#printSheet').innerHTML = `
      ${head('🔌 iPad 充電車巡車單', `・要檢查 ${items.length} 台（其中沒回報 ${staleCount} 台）`)}
      ${route.length ? `<p class="ps-route"><b>巡車順序：</b>${routeLine}</p>
      <p class="ps-note">「沒回報」的平板可能沒電關機、沒連上 Wi-Fi 或不在車上：找到後接上充電、開機連上 Wi-Fi，回報後網頁就會更新。</p>
      ${sections}` : '<p class="ps-empty">目前沒有需要檢查的平板 🎉</p>'}
      <p class="ps-foot">各車格子圖請用「列印充電分布」另外印。修好的平板當晚充飽、或重新回報後，網頁上的標記會自動消失。</p>`;
  }

  // 兩種列印：巡車單（要檢查的清單）、充電分布（各車格子圖）
  let printMode = 'sheet';
  function printAs(mode) {
    if (!data) { toast('資料還在讀取，請稍候再試'); return; }
    printMode = mode;
    buildPrintSheet();
    window.print();
  }
  $('#printSheetBtn').addEventListener('click', () => printAs('sheet'));
  $('#printMapBtn').addEventListener('click', () => printAs('map'));
  window.addEventListener('beforeprint', buildPrintSheet); // 直接按 Ctrl+P 印目前選的那一種（預設巡車單）
  window.addEventListener('afterprint', () => { printMode = 'sheet'; }); // iOS 列印是非同步的，印完才切回

  // ── 新版本通知 ──────────────────────────────────────────
  // 用 version.json 當「閘門」：版本號真的不一樣才提示，避免假更新一直跳。
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const RELOAD_KEY = 'ipadBatt.reloadedFor';
  let swReg = null;
  let newVersion = null;
  let wantReload = false;

  function showUpdate(ver) {
    newVersion = ver;
    $('#updateVer').textContent = `v${ver}`;
    $('#updateBar').hidden = false;
  }

  async function checkVersion() {
    try {
      const res = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return;
      const { version } = await res.json();
      if (!version || version === APP_VERSION) {
        sessionStorage.removeItem(RELOAD_KEY);
        return;
      }
      if (swReg) swReg.update().catch(() => {}); // 順便請瀏覽器去抓新的 Service Worker
      showUpdate(version);
    } catch { /* 斷線時略過 */ }
  }

  function applyUpdate() {
    $('#updateBar').hidden = true;
    const waiting = swReg && swReg.waiting;
    // 同一個版本已經重新整理過還是舊的（網頁快取還沒過期）：改用帶版本號的網址強制拿新頁
    const already = sessionStorage.getItem(RELOAD_KEY) === newVersion;
    sessionStorage.setItem(RELOAD_KEY, newVersion || '');
    if (waiting && !already) {
      wantReload = true;
      waiting.postMessage({ type: 'SKIP_WAITING' });
      setTimeout(() => location.reload(), 3000); // 保險：新 Service Worker 沒接手也照樣重新整理
    } else if (already) {
      location.replace(`${location.pathname}?v=${encodeURIComponent(newVersion)}`);
    } else {
      location.reload();
    }
  }

  $('#updateNow').addEventListener('click', applyUpdate);
  $('#updateLater').addEventListener('click', () => { $('#updateBar').hidden = true; });

  if ('serviceWorker' in navigator) {
    if (isLocal) {
      // 本機開發不用 Service Worker，避免快取擋住修改
      navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
    } else {
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (wantReload) location.reload(); });
      navigator.serviceWorker.register('sw.js').then((reg) => {
        swReg = reg;
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            // 已經有舊版在控制畫面、新版裝好在等待 → 再用 version.json 確認真的換版
            if (nw.state === 'installed' && navigator.serviceWorker.controller) checkVersion();
          });
        });
      }).catch(() => {});
    }
  }

  fetchData();
  checkVersion();
  setInterval(fetchData, REFRESH_MS);
  setInterval(checkVersion, REFRESH_MS);
  setInterval(() => data && renderStatus(), 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { fetchData(); checkVersion(); } });
})();
