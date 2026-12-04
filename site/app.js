(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const DONE_KEY = 'ipadBatt.done.v2';
  const PREF_KEY = 'ipadBatt.pref.v1';
  const NOTE_KEY = 'ipadBatt.noteKey.v1';
  const REFRESH_MS = 5 * 60 * 1000;
  // 每 30 分鐘抓一次；保留排程與發布延遲空間，超過 70 分鐘才提醒「可能延遲」
  const STALE_DATA_MIN = 70;
  const APP_VERSION = '1.4.6-dz8'; // 改版時同步改 sw.js、version.json、index.html 的 ?v=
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
  const pref = Object.assign({ showTeacher: false, hideDone: false }, load(PREF_KEY, {}));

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
    const off = (data && data.thresholds.power && data.thresholds.power.off) || '18:30';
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
    const tiles = [
      { n: s.needCheck, l: '學生機要檢查', sub: '充電車上電量有狀況', c: 'var(--brand)', go: '#todo' },
      { n: data.devices.filter((d) => d.flags.includes('night')).length, l: '半夜沒充飽', sub: `${nightRange()} 第一筆不到 ${th.nightFull}%`, c: 'var(--night)', go: '#todo' },
      { n: s.nightDrain || 0, l: '夜間耗電', sub: `斷電期間掉超過 ${th.nightDrain ?? 10}%`, c: 'var(--drain)', go: '#todo' },
      { n: (s.fastDrain || 0) + (s.batteryWatch || 0), l: '耗電觀察', sub: `白天耗電快 ${s.fastDrain || 0}・電池觀察 ${s.batteryWatch || 0}`, c: 'var(--watch)', go: '#usage' },
      { n: s.stale, l: `${staleDays()} 天以上沒回報`, sub: '電量資料已過期', c: 'var(--stale)', go: '#staleList' },
    ];
    $('#tiles').innerHTML = tiles.map((t, i) => `<button class="tile" data-go="${t.go}" style="--c:${t.c}"><div class="num">${t.n}</div><div class="lbl">${t.l}</div><small>${t.sub}</small></button>`).join('');
    $('#tiles').querySelectorAll('.tile').forEach((b) => b.addEventListener('click', () => document.querySelector(b.dataset.go).scrollIntoView({ behavior: 'smooth', block: 'start' })));
  }

  const staleDays = () => Math.round(data.thresholds.staleHours / 24);
  const nightRange = () => `${(data.thresholds.nightStart || '00:00').replace(/^0(\d):/, '$1:')}–${(data.thresholds.nightEnd || '07:30').replace(/^0(\d):/, '$1:')}`;

  function renderTodo() {
    let items = todoItems();
    const allCount = items.length;
    if (pref.hideDone) items = items.filter((d) => !isDone(d));
    let lastCart = null;
    const head = (d) => {
      if (d.cartLabel === lastCart) return '';
      lastCart = d.cartLabel;
      const list = items.filter((x) => x.cartLabel === d.cartLabel), left = list.filter((x) => !isDone(x)).length;
      return `<h3 class="todo-cart">${esc(d.cartLabel || '其他')}<small>${list.length} 台${left < list.length ? `・還有 ${left} 台沒檢查` : ''}</small></h3>`;
    };
    $('#todoList').innerHTML = items.length ? items.map((d) => `${head(d)}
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
    $('#pushLog').innerHTML = `<table class="push-table"><thead><tr><th>時間</th><th>種類</th><th>送出</th><th>之後有回報</th></tr></thead><tbody>
      ${log.map((e) => `<tr class="${night.has(e.kind) ? 'is-night' : ''}${e.error ? ' is-err' : ''}"><td>${when(e.at)}</td><td>${esc(e.kind || '')}</td>
        <td>${e.error ? esc(e.error) : `${e.sent} 台`}</td>
        <td>${e.error ? '—' : `${e.replied ?? 0} 台${e.sent ? `（${Math.round(((e.replied ?? 0) / e.sent) * 100)}%）` : ''}`}</td></tr>`).join('')}
      </tbody></table>`;
  }

  function chart(hist) {
    if (!hist || hist.length < 2) return '<p class="chart-cap">電量紀錄還不夠多，監控站會持續累積（最多 14 天、80 筆）。</p>';
    const W = 560, H = 180, P = 28;
    const t0 = Date.parse(hist[0][0]), t1 = Date.parse(hist[hist.length - 1][0]);
    const x = (t) => P + ((Date.parse(t) - t0) / Math.max(1, t1 - t0)) * (W - P * 2);
    const y = (v) => H - P - (v / 100) * (H - P * 2);
    const pts = hist.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="電量變化圖">
      <line x1="${P}" x2="${W - P}" y1="${y(data.thresholds.low)}" y2="${y(data.thresholds.low)}" stroke="#e8890c" stroke-dasharray="4 4"/>
      <text x="${P}" y="${y(data.thresholds.low) - 4}" font-size="11" fill="#e8890c">${data.thresholds.low}%</text>
      <line x1="${P}" x2="${W - P}" y1="${y(0)}" y2="${y(0)}" stroke="#ddd"/>
      <line x1="${P}" x2="${W - P}" y1="${y(100)}" y2="${y(100)}" stroke="#eee"/>
      <polyline points="${pts}" fill="none" stroke="#1f6f5c" stroke-width="2.5" stroke-linejoin="round"/>
      ${hist.map(([t, v]) => `<circle cx="${x(t)}" cy="${y(v)}" r="3.5" fill="#1f6f5c"><title>${when(t)}：${v}%</title></circle>`).join('')}
      <text x="${P}" y="${H - 6}" font-size="11" fill="#777">${when(hist[0][0])}</text>
      <text x="${W - P}" y="${H - 6}" font-size="11" fill="#777" text-anchor="end">${when(hist[hist.length - 1][0])}</text>
    </svg><p class="chart-cap">每個點是平板回報給 Jamf 的電量（最多 14 天、80 筆）。</p>`;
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
      ${notesBox(d)}
      ${chart(d.history)}`;
    if (!dlg.open) dlg.showModal();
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
  $('#reload').addEventListener('click', () => { fetchData().then((ok) => toast(ok ? '已重新讀取資料' : '讀取失敗，請稍後再試')); });
  $('#copyList').addEventListener('click', async () => {
    const items = todoItems().filter((d) => !isDone(d));
    const text = items.length ? [`iPad 電量待檢查（${when(data.generatedAt)}）`, ...items.map((d) => `・${where(d)}：${d.battery}%（${d.flags.filter((f) => FLAG[f]).map((f) => FLAG[f].t).join('、')}）`)].join('\n') : '目前沒有需要檢查的平板';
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
