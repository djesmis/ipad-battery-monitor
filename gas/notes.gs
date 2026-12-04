/**
 * 大忠國小 iPad 電量監控站：維修備註 API
 *
 * 放在「平板維修備註簿」試算表裡：擴充功能 → Apps Script，把這整段貼上。
 * 1. 執行一次 setup()，到「執行紀錄」複製「管理碼」。
 * 2. 部署 → 新增部署作業 → 網頁應用程式；執行身分「我」、存取權「任何人」。
 * 3. 把網頁應用程式網址填進 config.json 的 notes.apiUrl。
 *
 * 試算表不用公開分享。網頁要讀寫備註都必須帶管理碼，沒有管理碼的人什麼都看不到。
 */
const HEAD = ['日期', '平板', '類型', '備註', '狀態', '編號'];

function setup() {
  const sh = sheet_();
  sh.getRange('A:F').setNumberFormat('@');
  sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.hideColumns(6);
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['處理中', '觀察中', '已處理'], true).setAllowInvalid(true).build();
  sh.getRange(2, 5, sh.getMaxRows() - 1, 1).setDataValidation(rule);
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('NOTE_KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    props.setProperty('NOTE_KEY', key);
  }
  Logger.log('管理碼：' + key + '（在網頁的平板詳細資料輸入一次，那台裝置就會記住）');
}

function doGet() {
  return json_({ ok: true, message: '維修備註 API 正常運作' });
}

function doPost(e) {
  let p = {};
  try { p = JSON.parse(e.postData.contents); } catch (err) { /* 格式不對就當成沒帶管理碼 */ }
  return json_(handle_(p));
}

function handle_(p) {
  const key = PropertiesService.getScriptProperties().getProperty('NOTE_KEY');
  if (!key || String(p.key || '') !== key) return { ok: false, error: 'key' };
  const sh = sheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (p.action === 'add') {
      const text = clean_(p.text, 500);
      if (!text) return { ok: false, error: 'empty' };
      const today = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/M/d');
      sh.appendRow([today, clean_(p.name, 40), clean_(p.type, 20), text, clean_(p.status, 10) || '處理中', Utilities.getUuid()]);
    } else if (p.action === 'status' || p.action === 'delete') {
      const row = findRow_(sh, String(p.id || ''));
      if (!row) return { ok: false, error: 'notfound', notes: list_(sh) };
      if (p.action === 'delete') sh.deleteRow(row);
      else sh.getRange(row, 5).setValue(clean_(p.status, 10));
    }
    return { ok: true, notes: list_(sh) };
  } finally {
    lock.releaseLock();
  }
}

function sheet_() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
}

// 去掉頭尾空白、限制長度；開頭是 = + - @ 的加上 ' 避免被當成公式
function clean_(v, max) {
  const s = String(v == null ? '' : v).trim().slice(0, max);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

// 讀出全部備註；手動在試算表新增、還沒有編號的列，順便補上編號
function list_(sh) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const vals = sh.getRange(2, 1, n, 6).getDisplayValues();
  const out = [];
  vals.forEach((r, i) => {
    if (!r[1] && !r[3]) return;
    let id = r[5];
    if (!id) {
      id = Utilities.getUuid();
      sh.getRange(i + 2, 6).setValue(id);
    }
    out.push({ id: id, date: r[0], name: r[1], type: r[2], text: r[3], status: r[4] });
  });
  return out;
}

function findRow_(sh, id) {
  if (!id) return 0;
  const n = sh.getLastRow() - 1;
  if (n < 1) return 0;
  const ids = sh.getRange(2, 6, n, 1).getDisplayValues();
  for (let i = 0; i < ids.length; i++) if (ids[i][0] === id) return i + 2;
  return 0;
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
