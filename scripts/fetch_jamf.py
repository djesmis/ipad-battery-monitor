"""從 Jamf Pro 抓全校 iPad 電量，算出需要追蹤的平板，輸出成監控後台用的 data.json。

只用 Python 標準函式庫（GitHub Actions 不必安裝套件）。
帳密只從環境變數讀取：
  JAMF_URL               例：https://xxxx.jamfcloud.com
  JAMF_CLIENT_ID / JAMF_CLIENT_SECRET   （建議：Jamf「API 角色與用戶端」建立的唯讀用戶端）
  或 JAMF_USER / JAMF_PASSWORD           （沒有用戶端時退而使用帳號密碼）
  GCHAT_WEBHOOK          （選填）Google Chat 聊天室的 Webhook 網址，有新問題時推播
  JAMF_SEND_UPDATE_INVENTORY=1           （選填）請所有平板立刻回報最新電量
  JAMF_UPDATE_INTERVAL_MIN=30            （選填）上面的指令多久送一次，預設 30 分鐘

學校名稱、分車規則、判斷門檻都在專案根目錄的 config.json，其他學校只要改那個檔。

輸出的 data.json 只放「裝置名稱、電量、回報時間、機型」，不放序號、IP、UDID 等資訊。
"""
from __future__ import annotations

import argparse
import base64
import csv
import io
import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

UTC = dt.timezone.utc
HISTORY_MAX = 400  # 安全上限；平常靠 thin_history 控制筆數
FULL_HOURS = 48   # 最近 48 小時的回報每一筆都留
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_config(path=None):
    """讀 config.json（學校名稱、分車、門檻），並設定下面會用到的全域值。"""
    global CFG, TPE, LOW, CRITICAL, NIGHT_FULL, STALE_HOURS, HISTORY_DAYS, NIGHT_START, NIGHT_END, CARTS, OTHER
    CFG = json.load(open(path or os.path.join(ROOT, "config.json"), encoding="utf-8"))
    th = CFG.get("thresholds", {})
    LOW = th.get("low", 50)                  # 低於這個百分比 → 需要追蹤
    CRITICAL = th.get("critical", 20)        # 低於這個百分比 → 危險
    NIGHT_FULL = th.get("nightFull", 80)     # 半夜還在充電車裡，電量應該要超過這個值
    STALE_HOURS = th.get("staleHours", 72)   # 超過這麼久沒回報 → 失聯
    HISTORY_DAYS = CFG.get("historyDays", 14)
    TPE = dt.timezone(dt.timedelta(hours=CFG.get("utcOffsetHours", 8)))  # 學校所在時區
    hm = lambda s: tuple(int(x) for x in s.split(":"))
    NIGHT_START = hm(CFG.get("night", {}).get("start", "00:00"))
    NIGHT_END = hm(CFG.get("night", {}).get("end", "07:30"))
    # 依 Jamf 使用者名稱（或裝置名稱）裡的代號分車
    CARTS = [(c["prefix"].upper(), c["label"], c.get("kind", "student")) for c in CFG.get("carts", [])]
    OTHER = CFG.get("otherLabel", "其他")
    # 選用：裝置名稱有固定格式時（例如 iPad-A01），用正規表示式直接取出車的代號和格號
    global NAME_RE, TEACHER_RE, EXCLUDE_NAMES, EXCLUDE_CARTS
    naming = CFG.get("naming", {})
    NAME_RE = re.compile(naming["devicePattern"], re.I) if naming.get("devicePattern") else None
    TEACHER_RE = re.compile(naming["teacherUserPattern"], re.I) if naming.get("teacherUserPattern") else None
    ex = CFG.get("exclude", {})
    EXCLUDE_NAMES = {n.upper() for n in ex.get("names", [])}
    EXCLUDE_CARTS = {c.upper() for c in ex.get("carts", [])}
    # 選用（大忠版）：充電車斷電時段、上課時段、耗電判斷、維修備註簿
    global KEEP_NIGHT, POWER, DAYTIME, FAST_DRAIN, NIGHT_DRAIN, EVENT_DAYS
    KEEP_NIGHT = bool(CFG.get("night", {}).get("keepAllDay"))  # 「半夜沒充飽」保留到下一次斷電，不因早上回升就消失
    pw, day = CFG.get("power"), CFG.get("daytime")
    POWER = (hm(pw["off"]), hm(pw["on"])) if pw else None
    DAYTIME = (hm(day["start"]), hm(day["end"])) if day else None
    FAST_DRAIN = th.get("fastDrainPerHour", 20)   # 白天每小時掉超過這麼多 %，而且明顯比同車快 → 耗電異常
    NIGHT_DRAIN = th.get("nightDrain", 10)        # 斷電期間掉超過這麼多 % → 夜間耗電（沒自動鎖定、開著影片）
    EVENT_DAYS = CFG.get("eventDays", 60)         # 耗電紀錄保留幾天
    return CFG


def log(*a):
    print(*a, file=sys.stderr, flush=True)


class Jamf:
    def __init__(self, base: str):
        self.base = base.rstrip("/")
        self.token = None
        self.kind = None

    def _req(self, method, path, headers=None, data=None, timeout=60, raw=False):
        r = urllib.request.Request(self.base + path, method=method, headers=headers or {}, data=data)
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            body = resp.read()
            if raw:
                return body
            return json.loads(body) if body else None

    def login(self, use_client=True):
        cid, secret = os.environ.get("JAMF_CLIENT_ID"), os.environ.get("JAMF_CLIENT_SECRET")
        if use_client and cid and secret:
            data = urllib.parse.urlencode({"client_id": cid, "client_secret": secret,
                                           "grant_type": "client_credentials"}).encode()
            res = self._req("POST", "/api/oauth/token",
                            {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"}, data)
            self.token, self.kind = res["access_token"], "oauth"
            log("以 API 用戶端登入 Jamf")
        else:
            user, pw = os.environ["JAMF_USER"], os.environ["JAMF_PASSWORD"]
            basic = base64.b64encode(f"{user}:{pw}".encode()).decode()
            res = self._req("POST", "/api/v1/auth/token", {"Authorization": "Basic " + basic, "Accept": "application/json"})
            self.token, self.kind = res["token"], "basic"
            log("以帳號密碼登入 Jamf")

    def login_and_fetch(self):
        """先用 API 用戶端；登入或讀取失敗、而且還有帳號密碼時，自動改用帳號密碼（切換期間不中斷）。"""
        try:
            self.login()
            return self.mobile_devices()
        except urllib.error.HTTPError as e:
            tried_client = os.environ.get("JAMF_CLIENT_ID") and os.environ.get("JAMF_CLIENT_SECRET")
            if not tried_client or self.kind == "basic" or not (os.environ.get("JAMF_USER") and os.environ.get("JAMF_PASSWORD")):
                raise
            log("API 用戶端無法讀取平板資料：HTTP", e.code, "，改用帳號密碼")
            self.token = None
            self.login(use_client=False)
            return self.mobile_devices()

    def get(self, path):
        return self._req("GET", path, {"Authorization": "Bearer " + self.token, "Accept": "application/json"})

    def post(self, path, raw=False):
        return self._req("POST", path, {"Authorization": "Bearer " + self.token, "Accept": "application/json"}, b"", raw=raw)

    def post_json(self, path, payload):
        return self._req("POST", path, {"Authorization": "Bearer " + self.token, "Accept": "application/json",
                                        "Content-Type": "application/json"}, json.dumps(payload).encode())

    def management_ids(self, devs):
        """平板的 managementId（新版 MDM 指令要用）。inventory 詳細資料裡有就直接用，沒有再查平板清單。"""
        out = {}
        for d in devs:
            mid = d.get("managementId") or (d.get("general") or {}).get("managementId")
            if mid:
                out[str(d["mobileDeviceId"])] = mid
        if len(out) < len(devs):
            page = 0
            while True:
                r = self.get(f"/api/v2/mobile-devices?page={page}&page-size=500")
                for x in r.get("results") or []:
                    if x.get("managementId"):
                        out.setdefault(str(x["id"]), x["managementId"])
                if (page + 1) * 500 >= r.get("totalCount", 0) or not r.get("results"):
                    break
                page += 1
        return out

    def restart(self, ids, devs):
        """大忠版：用 Jamf Pro API 送重新開機（Classic API 的 RestartDevice 已淘汰，會回 HTTP 400）。
        回傳 (成功台數, 錯誤說明或 '')。整批失敗時改成一台一台送，找出是哪幾台不行。"""
        mids = self.management_ids([d for d in devs if str(d["mobileDeviceId"]) in ids])
        want = [i for i in ids if i in mids]
        missing = len(ids) - len(want)

        def send(batch):
            self.post_json("/api/v2/mdm/commands", {"clientData": [{"managementId": mids[i]} for i in batch],
                                                     "commandData": {"commandType": "RESTART_DEVICE"}})

        def why(e):
            try:
                body = e.read().decode("utf-8", "replace")[:200]
            except Exception:
                body = ""
            return f"HTTP {e.code}" + (f"：{body}" if body else "") + ("（Jamf 帳號沒有重新開機的權限）" if e.code in (401, 403) else "")

        ok, bad, first, retry = 0, [], "", []
        for k in range(0, len(want), 100):  # 全校四五百台，一次 100 台分批送
            batch = want[k:k + 100]
            try:
                send(batch)
                ok += len(batch)
            except urllib.error.HTTPError as e:
                first = first or why(e)
                if e.code in (401, 403):
                    return 0, first
                retry += batch
        if not retry:
            return ok, (f"{missing} 台查不到 managementId" if missing else "")
        for i in retry:
            try:
                send([i])
                ok += 1
            except urllib.error.HTTPError:
                bad.append(i)
        name = {str(d["mobileDeviceId"]): (d.get("general") or {}).get("displayName") or "" for d in devs}
        note = first if not ok else (f"{len(bad)} 台送不出去：" + "、".join(name.get(i, i) for i in bad[:8]) if bad else "")
        if missing:
            note += f"；{missing} 台查不到 managementId"
        return ok, note

    def logout(self):
        try:
            if self.token and self.kind == "basic":  # OAuth 權杖會自己過期，不必登出
                self.post("/api/v1/auth/invalidate-token")
        except Exception:
            pass

    def mobile_devices(self):
        out, page = [], 0
        while True:
            d = self.get(f"/api/v2/mobile-devices/detail?section=GENERAL&section=HARDWARE"
                         f"&section=USER_AND_LOCATION&page={page}&page-size=200&sort=displayName%3Aasc")
            out += d["results"]
            if len(out) >= d["totalCount"] or not d["results"]:
                return out
            page += 1


def parse_time(s):
    if not s:
        return None
    try:
        value = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except (ValueError, TypeError, AttributeError):
        return None
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def iso(t):
    return t.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if t else None


def classify(username: str, name: str):
    if NAME_RE:
        m = NAME_RE.search(name or "")
        if m:
            prefix, slot = m.group(1).upper(), int(m.group(2))
            for p, label, kind in CARTS:
                if p == prefix:
                    if TEACHER_RE and TEACHER_RE.search(username or ""):
                        kind = "teacher"
                    return p, label, kind, slot
            return "OTHER", OTHER, "other", slot
    for key in (username, name):
        key = (key or "").upper()
        for prefix, label, kind in CARTS:
            if re.search(rf"(^|[-_]){re.escape(prefix)}[-_]", key):
                m = re.search(r"-(\d+)\s*$", key)
                return prefix, label, kind, (int(m.group(1)) if m else None)
    return "OTHER", OTHER, "other", None


def is_excluded(name: str):
    """config.json 的 exclude：不監測的平板，不顯示、不判斷、不送指令。"""
    n = (name or "").upper()
    if n in EXCLUDE_NAMES:
        return True
    m = NAME_RE.search(name or "") if NAME_RE else None
    return bool(m and m.group(1).upper() in EXCLUDE_CARTS)


def is_night(t: dt.datetime):
    hm = t.astimezone(TPE).timetuple()[3:5]
    if NIGHT_START <= NIGHT_END:
        return NIGHT_START <= hm < NIGHT_END
    return hm >= NIGHT_START or hm < NIGHT_END  # 例如 22:00～06:00 跨過午夜


def night_date(t: dt.datetime):
    """這筆回報屬於哪一晚：跨午夜的時段（例如 22:00～06:00）算到隔天。"""
    local = t.astimezone(TPE)
    if NIGHT_START > NIGHT_END and local.timetuple()[3:5] >= NIGHT_START:
        local += dt.timedelta(days=1)
    return local.strftime("%Y-%m-%d")


def last_window(now, start_hm, end_hm):
    """最近一次已開始的時段，例如 18:40～隔天 07:50；回傳（開始, 結束）。"""
    local = now.astimezone(TPE)
    start = local.replace(hour=start_hm[0], minute=start_hm[1], second=0, microsecond=0)
    if start > local:
        start -= dt.timedelta(days=1)
    end = start.replace(hour=end_hm[0], minute=end_hm[1])
    if end <= start:
        end += dt.timedelta(days=1)
    return start, end


def charged_since(hist, since_iso, rise=2):
    """從某次回報之後，電量有沒有比途中最低點高出 rise% 以上（代表有接上充電）。"""
    t0 = parse_time(since_iso)
    low = None
    for t, b in hist:
        if parse_time(t) < t0:
            continue
        if low is not None and b >= low + rise:
            return True
        low = b if low is None else min(low, b)
    return False


def _hm(t):
    return t.astimezone(TPE).strftime("%H:%M")


def _at(day, hm):
    # day：台灣時間某天 00:00；hm：(時, 分)
    return day.replace(hour=hm[0], minute=hm[1])


def thin_history(hist, now):
    """大忠版：最近 48 小時每一筆都留；更早的每天只留重點，讓 14 天的紀錄都放得下：
    斷電前最後一筆、復電後第一筆、白天最低、每 2 小時第一筆。"""
    cut = now - dt.timedelta(hours=FULL_HOURS)
    by_day = {}
    for p in hist:
        t = parse_time(p[0])
        if t < cut:
            by_day.setdefault(t.astimezone(TPE).date(), []).append((t, p))
    keep = set()
    for day, lst in by_day.items():
        d0 = dt.datetime(day.year, day.month, day.day, tzinfo=TPE)
        if POWER:
            before = [x for x in lst if x[0] < _at(d0, POWER[0])]
            if before:
                keep.add(before[-1][1][0])
            after = [x for x in lst if x[0] >= _at(d0, POWER[1])]
            if after:
                keep.add(after[0][1][0])
        if DAYTIME:
            dayp = [x for x in lst if _at(d0, DAYTIME[0]) <= x[0] <= _at(d0, DAYTIME[1])]
            if dayp:
                keep.add(min(dayp, key=lambda x: x[1][1])[1][0])
        seen = set()
        for t, p in lst:
            k = t.astimezone(TPE).hour // 2
            if k not in seen:
                seen.add(k)
                keep.add(p[0])
    return [p for p in hist if parse_time(p[0]) >= cut or p[0] in keep]


def best_drain(pts, start, end):
    """白天耗電：間隔 45 分鐘～3 小時、中間沒有充電的兩筆回報，換算每小時掉多少 %。回傳（速度, 起, 迄）或 None。"""
    day = [(t, b) for t, b in pts if start <= t <= end]
    best = None
    for i in range(len(day)):
        for j in range(i + 1, len(day)):
            gap = (day[j][0] - day[i][0]).total_seconds() / 3600
            if gap > 3:
                break
            if any(day[k + 1][1] > day[k][1] + 1 for k in range(i, j)):
                break  # 中間有回升（接上充電），不算
            if gap >= 0.75 and day[j][1] < day[i][1]:
                rate = (day[i][1] - day[j][1]) / gap
                if not best or rate > best[0]:
                    best = (rate, day[i], day[j])
                break
    return best


def daily_stats(d, prev_daily, now):
    """大忠版：每日摘要（保留 HISTORY_DAYS 天）。今天和昨天的回報還完整，每輪重新計算；更早的沿用上一輪存下來的。
    每天一列：[早上第一筆時間, 電量, 白天最低時間, 電量, 每小時耗電, 斷電前時間, 電量, 半夜沒充飽 1/0]"""
    pts = [(parse_time(t), b) for t, b in d.get("history") or []]
    local = now.astimezone(TPE)
    today = dt.datetime(local.year, local.month, local.day, tzinfo=TPE)
    oldest = (today - dt.timedelta(days=HISTORY_DAYS - 1)).strftime("%Y-%m-%d")
    out = {k: v for k, v in (prev_daily or {}).items() if k >= oldest and isinstance(v, list)}
    on = POWER[1] if POWER else (5, 0)
    for back in (1, 0):
        d0 = today - dt.timedelta(days=back)
        key = d0.strftime("%Y-%m-%d")
        if not [1 for t, _ in pts if d0 <= t < d0 + dt.timedelta(days=1)]:
            out.pop(key, None)
            continue
        first = next(((t, b) for t, b in pts if _at(d0, on) <= t < d0 + dt.timedelta(hours=12)), None)
        low = rate = before = None
        if DAYTIME:
            dayp = [(t, b) for t, b in pts if _at(d0, DAYTIME[0]) <= t <= _at(d0, DAYTIME[1])]
            low = min(dayp, key=lambda p: p[1]) if dayp else None
            bd = best_drain(pts, _at(d0, DAYTIME[0]), _at(d0, DAYTIME[1]))
            rate = round(bd[0]) if bd else None
        if POWER:
            off = _at(d0, POWER[0])
            bl = [(t, b) for t, b in pts if off - dt.timedelta(minutes=90) <= t < off]
            before = bl[-1] if bl else None
        nf = 0
        if d["kind"] == "student":
            ns = _at(d0 - dt.timedelta(days=1), NIGHT_START)
            win = [(t, b) for t, b in pts if ns <= t <= _at(d0, NIGHT_END)]
            nf = 1 if win and win[0][1] < NIGHT_FULL else 0
        f = lambda p: [_hm(p[0]), p[1]] if p else [None, None]
        out[key] = f(first) + f(low) + [rate] + f(before) + [nf]
    return dict(sorted(out.items()))


def build(devs, prev, now):
    prev_by_id = {str(d["id"]): d for d in prev.get("devices", [])}
    cutoff = now - dt.timedelta(days=HISTORY_DAYS)
    out = []
    for x in devs:
        g, h, ul = x.get("general") or {}, x.get("hardware") or {}, x.get("userAndLocation") or {}
        did = str(x.get("mobileDeviceId"))
        name = g.get("displayName") or ""
        user = ul.get("username") or ""
        if is_excluded(name):
            continue
        cart, cart_label, kind, slot = classify(user, name)
        bat = h.get("batteryLevel")
        rep = parse_time(g.get("lastInventoryUpdateDate"))
        contact = parse_time(g.get("lastContactDate"))

        hist = [list(p) for p in prev_by_id.get(did, {}).get("history", [])]
        if rep and bat is not None and all(p[0] != iso(rep) for p in hist):
            hist.append([iso(rep), bat])
        # 依時間排好：Jamf 偶爾會把「回報時間」倒回比較舊的一筆，不排序的話最新一筆會算錯
        uniq = {p[0]: p for p in hist if parse_time(p[0]) and parse_time(p[0]) >= cutoff}  # 同一時間只留一筆
        hist = thin_history(sorted(uniq.values(), key=lambda p: parse_time(p[0])), now)[-HISTORY_MAX:]

        flags = []
        night_of = None  # 「半夜沒充飽」是哪一晚（台灣日期），每晚各提醒一次
        age_h = (now - rep).total_seconds() / 3600 if rep else None
        if bat is not None:
            if bat < CRITICAL:
                flags.append("critical")
            elif bat < LOW:
                flags.append("low")
        if age_h is None or age_h > STALE_HOURS:
            flags.append("stale")
        pts = [(parse_time(t), b) for t, b in hist]
        extra = {}
        if KEEP_NIGHT and kind == "student":
            # 大忠版：斷電後到隔天早上（18:40～07:50）的「第一筆」回報就是前一天充到多少；
            # 不到門檻就標記，保留到下一次斷電，早上開始回升只註明、不取消
            ws, we = last_window(now, NIGHT_START, NIGHT_END)
            win = [(t, b) for t, b in pts if ws <= t <= min(we, now)]
            if win and win[0][1] < NIGHT_FULL:
                flags.append("night")
                night_of = night_date(win[0][0])
                extra["nightFirst"] = [iso(win[0][0]), win[0][1]]
                later = [p for p in pts if p[0] > win[0][0]]
                if later and later[-1][1] >= win[0][1] + 2:
                    extra["nightRecovered"] = [iso(later[-1][0]), later[-1][1]]
        if POWER and kind != "other":
            # 夜間耗電：斷電期間（18:40～06:40）電量一直掉 → 螢幕沒自動鎖定、開著影片或直播
            ps, pe = last_window(now, POWER[0], POWER[1])
            pw = [(t, b) for t, b in pts if ps <= t <= min(pe, now)]
            # 起點：斷電前 90 分鐘內最後一筆（斷電前那一輪回報）；沒有的話用斷電後第一筆
            before = [(t, b) for t, b in pts if ps - dt.timedelta(minutes=90) <= t < ps]
            base = before[-1] if before else (pw[0] if pw else None)
            cand = pw if before else pw[1:]
            if base and cand:
                low_t, low_b = min(cand, key=lambda p: p[1])
                if (low_t - base[0]).total_seconds() >= 3 * 3600 and base[1] - low_b >= NIGHT_DRAIN:
                    flags.append("nightDrain")
                    extra["nightDrain"] = [iso(base[0]), base[1], iso(low_t), low_b]
                    extra["nightDrainOf"] = ps.strftime("%Y-%m-%d")
        if DAYTIME and kind != "other":
            # 白天耗電（當作使用量）：間隔 45 分鐘～3 小時、中間沒有充電的兩筆回報，換算每小時掉多少 %
            local = now.astimezone(TPE)
            ds = local.replace(hour=DAYTIME[0][0], minute=DAYTIME[0][1], second=0, microsecond=0)
            de = local.replace(hour=DAYTIME[1][0], minute=DAYTIME[1][1], second=0, microsecond=0)
            best = best_drain(pts, ds, min(de, now))
            if best:
                extra["drainToday"] = round(best[0])
                extra["drainPair"] = [iso(best[1][0]), best[1][1], iso(best[2][0]), best[2][1]]
        if kind == "student":
            # 半夜（預設 00:00–07:30）回報時電量還不到 80% → 很可能整晚沒充到電
            recent_night = [p for p in hist if is_night(parse_time(p[0]))
                            and (now - parse_time(p[0])).total_seconds() < 20 * 3600]
            # 但之後若已回升到 80% 以上，或半夜之後電量開始往上升（線重新插好、有在充），就不必再追
            # （大忠版 keepAllDay 已在上面另外判斷，這裡略過）
            if not KEEP_NIGHT and recent_night and recent_night[-1][1] < NIGHT_FULL and hist[-1][1] < NIGHT_FULL \
                    and not charged_since(hist, recent_night[-1][0]):
                flags.append("night")
                night_of = night_date(parse_time(recent_night[-1][0]))
            # 跟「至少 2 小時前」的那次回報比：兩次都低於 50%，而且沒有回升
            # （回報間隔不固定，所以找「至少 2 小時前」的那一筆來比，不只比相鄰兩次）
            if len(hist) >= 2:
                t2, b2 = parse_time(hist[-1][0]), hist[-1][1]
                older = [p for p in hist[:-1] if (t2 - parse_time(p[0])).total_seconds() >= 2 * 3600]
                if older:
                    b1 = older[-1][1]
                    if b1 < LOW and b2 < LOW and b2 <= b1 + 2:
                        flags.append("persist")
        trend = None
        if len(hist) >= 2 and rep and hist[-1][0] == iso(rep):
            trend = hist[-1][1] - hist[-2][1]

        out.append({
            "id": did, "name": name, "user": user, "cart": cart, "cartLabel": cart_label,
            "kind": kind, "slot": slot, "model": h.get("model") or "", "battery": bat,
            "reportedAt": iso(rep), "contactAt": iso(contact), "trend": trend,
            "flags": flags, "nightOf": night_of, "history": hist, **extra,
        })
    return out


def apply_usage(devices, prev, now):
    """大忠版：白天耗電跟同車比較、累積耗電紀錄（保留 EVENT_DAYS 天），同一台白天耗電異常 2 天以上 → 電池觀察。"""
    today = now.astimezone(TPE).strftime("%Y-%m-%d")
    oldest = (now.astimezone(TPE) - dt.timedelta(days=EVENT_DAYS)).strftime("%Y-%m-%d")
    events = {k: v for k, v in (prev.get("events") or {}).items() if isinstance(v, dict)}
    by_cart = {}
    for d in devices:
        if d.get("drainToday") is not None and d["kind"] != "other":
            by_cart.setdefault(d["cart"], []).append(d["drainToday"])
    medians = {}
    for cart, rates in by_cart.items():
        r = sorted(rates)
        medians[cart] = r[len(r) // 2] if len(r) >= 3 else None
    for d in devices:
        rate = d.get("drainToday")
        med = medians.get(d["cart"])
        if med is not None:
            d["drainCartMedian"] = med
        if rate is not None and rate >= FAST_DRAIN and (med is None or rate >= 2 * med):
            d["flags"].append("fastDrain")
        ev = events.get(d["id"], {})
        if "fastDrain" in d["flags"]:
            ev["fast"] = sorted(set(ev.get("fast", [])) | {today})
        if "nightDrain" in d["flags"]:
            ev["night"] = sorted(set(ev.get("night", [])) | {d.get("nightDrainOf") or today})
        ev = {k: [x for x in v if x >= oldest] for k, v in ev.items()}
        ev = {k: v for k, v in ev.items() if v}
        if ev:
            events[d["id"]] = ev
            d["events"] = ev
        else:
            events.pop(d["id"], None)
        if len(ev.get("fast", [])) >= 2:
            d["flags"].append("batteryWatch")
    alive = {d["id"] for d in devices}
    return {k: v for k, v in events.items() if k in alive}


def note_key(name):
    """備註簿的「平板」欄可以寫 iPad-A07、A07、A7、a7、A車7號，都對到 iPad-A07。"""
    m = re.match(r"^\s*(?:ipad\s*-?\s*)?([A-Za-z])\s*車?\s*-?\s*0*(\d{1,2})\s*號?\s*$", name, re.I)
    if m:
        return f"IPAD-{m.group(1).upper()}{int(m.group(2)):02d}"
    return name.strip().upper()


def push_targets(devs, now, last_cmd, interval):
    """大忠版：決定這一輪要不要請平板回報、請哪些平板。回傳（ids 或 None 表示這輪不送, 種類, 間隔）。
    種類：白天、斷電前、半夜、復電後。
    白天照間隔送（斷電前最後一輪就是「斷電前一次」）；斷電時段只在中間送一次；
    復電後第一輪一定送，之後恢復正常間隔。
    超過 skipAsleepHours 沒連線的（沒電關機、不在車上）只在復電後那一輪叫，避免 Jamf 裡排一堆叫不醒的指令。"""
    ps_cfg = CFG.get("push") or {}
    local = now.astimezone(TPE)
    last_local = last_cmd.astimezone(TPE) if last_cmd else None
    in_power = first_morning = False
    if POWER:
        ps, pe = last_window(now, POWER[0], POWER[1])
        in_power = ps <= local < pe
        if in_power:
            mid = ps + (pe - ps) / 2
            if (last_local and last_local >= ps) or local < mid - dt.timedelta(minutes=20):
                return None, "半夜", interval  # 這次斷電已經叫過，或還沒到半夜中間
        else:
            # 復電後第一輪：上一次是在復電前送的
            first_morning = last_local is None or last_local < pe
    if not in_power and not first_morning and last_cmd is not None \
            and (now - last_cmd).total_seconds() < (interval - 5) * 60:
        return None, "白天", interval
    kind = "半夜" if in_power else "復電後" if first_morning and last_cmd is not None else "白天"
    if kind == "白天" and POWER:
        off = local.replace(hour=POWER[0][0], minute=POWER[0][1], second=0, microsecond=0)
        if off - dt.timedelta(minutes=30) <= local < off:
            kind = "斷電前"
    asleep_h = float(ps_cfg.get("skipAsleepHours", 24))

    def want(d):
        g = d.get("general") or {}
        if not g.get("managed") or is_excluded(g.get("displayName")):
            return False
        if first_morning or not asleep_h:
            return True
        c = parse_time(g.get("lastContactDate"))
        return c is None or (now - c).total_seconds() <= asleep_h * 3600

    return ",".join(str(d["mobileDeviceId"]) for d in devs if want(d)), kind, interval


def update_push_log(log_list, devices, now, keep_days=14):
    """大忠版：每次「請平板回報」記一筆；並算出每一筆之後（到下一筆之前）有幾台平板回報。"""
    entries = [e for e in (log_list or []) if parse_time(e.get("at")) and
               (now - parse_time(e["at"])).total_seconds() <= keep_days * 86400]
    times = []
    for d in devices:
        ts = {t for t, _ in (d.get("history") or [])}
        if d.get("reportedAt"):
            ts.add(d["reportedAt"])
        times.append(sorted(parse_time(t) for t in ts if parse_time(t)))
    cut = now - dt.timedelta(hours=FULL_HOURS - 6)  # 更早的紀錄已經精簡過，回報數沿用當時算的
    asks = [e for e in entries if not str(e.get("kind", "")).startswith("重開機")]
    for e in entries:
        if str(e.get("kind", "")).startswith("重開機"):
            e.pop("replied", None)  # 重開機不是請回報，不算回報數
    for i, e in enumerate(asks):
        a = parse_time(e["at"])
        if a < cut and "replied" in e:
            continue
        b = parse_time(asks[i + 1]["at"]) if i + 1 < len(asks) else now
        e["replied"] = sum(1 for ts in times if any(a <= t < b for t in ts))
    return entries


def write_step_summary(entries, now):
    """把最近的「請平板回報」紀錄寫到 GitHub Actions 這次執行的摘要頁。"""
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    tpe = lambda t: parse_time(t).astimezone(TPE).strftime("%m/%d %H:%M")
    rows = ["## 請平板回報紀錄（最近 10 次）", "", "| 時間 | 種類 | 送出 | 之後有回報 | 備註 |", "|---|---|---|---|---|"]
    for e in reversed(entries[-10:]):
        rows.append(f"| {tpe(e['at'])} | {e.get('kind', '')} | {e.get('sent', 0)} 台 | {e.get('replied', 0)} 台 | {e.get('error', '')} |")
    if not entries:
        rows.append("| — | 還沒有紀錄（要先設 JAMF_SEND_UPDATE_INVENTORY=1） | | | |")
    try:
        with open(path, "a", encoding="utf-8") as f:
            f.write("\n".join(rows) + "\n")
    except OSError:
        pass


def restart_targets(devs, now, last_restart):
    """大忠版：每天定時重新開機（關掉開著的影片、沒結束的課堂）。
    config.json 的 restart：{"at": "18:00", "carts": ["*"]}。在 at 之後 40 分鐘內的第一輪送一次，一天只送一次；
    其他時間就算有人手動觸發執行，也不會送。回傳要重開的 id 清單（逗號分隔），這輪不送就回傳 None。
    carts 寫 "*" 代表全部平板。超過 skipAsleepHours 沒連線的不送：指令會在 Jamf 排隊，
    等它哪天上課時連上線才突然重開，反而干擾上課。"""
    rc = CFG.get("restart") or {}
    carts = {str(c).upper() for c in rc.get("carts") or []}
    if not rc.get("at") or not carts:
        return None
    every = bool(carts & {"*", "ALL", "全部"})
    asleep_h = float(rc.get("skipAsleepHours", (CFG.get("push") or {}).get("skipAsleepHours", 24)))
    h, m = (int(x) for x in str(rc["at"]).split(":"))
    local = now.astimezone(TPE)
    start = local.replace(hour=h, minute=m, second=0, microsecond=0)
    if not (start <= local < start + dt.timedelta(minutes=40)):
        return None
    if last_restart and last_restart.astimezone(TPE) >= start:
        return None  # 今天已經送過
    ids = []
    for d in devs:
        g = d.get("general") or {}
        name = g.get("displayName") or ""
        if not g.get("managed") or is_excluded(name):
            continue
        if not every:
            cart = classify((d.get("userAndLocation") or {}).get("username") or "", name)[0]
            if str(cart).upper() not in carts:  # 整車：學生機和放在車上的老師機都算
                continue
        c = parse_time(g.get("lastContactDate"))
        if asleep_h and c is not None and (now - c).total_seconds() > asleep_h * 3600:
            continue  # 很久沒連線（沒電、不在車上），不排隊
        ids.append(str(d["mobileDeviceId"]))
    return ",".join(ids)


def load_notes():
    """大忠版：讀「平板維修備註簿」（Google 試算表發布成 CSV）。讀不到就略過，不影響其他功能。"""
    url = (CFG.get("notes") or {}).get("csvUrl")
    if not url:
        return {}
    try:
        with urllib.request.urlopen(url, timeout=20) as r:
            text = r.read().decode("utf-8-sig")
    except Exception as e:
        log("讀取維修備註簿失敗：", type(e).__name__)
        return {}
    done = {"已處理", "完成", "已完成", "結案", "刪除"}
    notes = {}
    for row in csv.DictReader(io.StringIO(text)):
        row = {(k or "").strip(): (v or "").strip() for k, v in row.items()}
        name = row.get("平板") or row.get("裝置名稱") or ""
        if not name or row.get("狀態") in done:
            continue
        notes.setdefault(note_key(name), []).append({
            "type": row.get("類型", ""), "text": row.get("備註", ""), "status": row.get("狀態", ""), "date": row.get("日期", ""),
        })
    return notes


def summarize(devices):
    s = {"total": len(devices)}
    for f in ("critical", "low", "night", "persist", "stale", "nightDrain", "fastDrain", "batteryWatch"):
        s[f] = sum(1 for d in devices if f in d["flags"])
    s["needCheck"] = sum(1 for d in devices if d["kind"] == "student" and "stale" not in d["flags"] and
                         any(f in d["flags"] for f in ("critical", "low", "night", "persist", "nightDrain")))
    return s


ALERT_FLAGS = ("critical", "night", "persist", "batteryWatch")


def alert_tags(d):
    """這台現在要通知的標記；「半夜沒充飽」帶上是哪一晚，例如 night@2026-11-27。"""
    tags = {f for f in d["flags"] if f in ALERT_FLAGS and f != "night"}
    if "night" in d["flags"]:
        tags.add("night@" + (d.get("nightOf") or ""))
    if "nightDrain" in d["flags"]:
        tags.add("nightDrain@" + (d.get("nightDrainOf") or ""))
    if "fastDrain" in d["flags"]:
        tags.add("fastDrain@" + ((d.get("drainPair") or [""])[0] or "")[:10])
    return tags


def notify(devices, prev, now):
    """同一台平板出現「新的」問題標記才推播。

    alerted 記的是每台「已經通知過的標記」，例如 {"123": "critical,night@2026-11-27"}。
    平板每小時回報一次也不會重複通知；某個標記解除後又出現，才會再通知。
    「半夜沒充飽」每晚各算一次：前一晚通知過、隔天半夜還是沒充飽，會再提醒一次。
    """
    hook = os.environ.get("GCHAT_WEBHOOK")
    by_id = {d["id"]: d for d in devices}
    known = {}
    for k, v in prev.get("alerted", {}).items():
        d = by_id.get(k)
        if not d:
            continue
        cur = alert_tags(d)
        if re.match(r"\d{4}-", str(v)):
            # 舊格式（記回報時間）：當作現在的標記都通知過了，避免改版後一次重推；
            # 「連續低電量」是這版才修好的判斷，第一次出現仍要通知
            known[k] = cur - {"persist"}
        else:
            old = set(filter(None, str(v).split(",")))
            if "night" in old:  # 沒有日期的舊寫法：當作這一晚已經通知過
                old = (old - {"night"}) | {t for t in cur if t.startswith("night@")}
            known[k] = old & cur  # 已解除的標記拿掉，之後再出現會再通知
    fresh = []
    for d in devices:
        if (d["kind"] == "student" and d["reportedAt"] and "stale" not in d["flags"]
                and alert_tags(d) - known.get(d["id"], set())):
            fresh.append(d)
    if hook and fresh:
        reason = {"critical": "電量危險", "night": "半夜沒充飽", "persist": "連續低電量",
                  "nightDrain": "夜間耗電", "fastDrain": "白天耗電異常", "batteryWatch": "電池觀察（耗電異常 2 天以上）"}
        batch = sorted(fresh, key=lambda d: (d["cart"], d["slot"] or 0))[:30]
        lines = [f"🔋 *平板電量警示*（{now.astimezone(TPE):%m/%d %H:%M}）本次列出 {len(batch)} 台需要檢查的平板："]
        for d in batch:
            tags = "、".join(reason[f] for f in d["flags"] if f in reason)
            lines.append(f"• {d['cartLabel']} {d['slot'] or ''} 號（{d['name']}）{d['battery']}%｜{tags}")
        site = os.environ.get("SITE_URL")
        if site:
            lines.append(f"👉 監控後台：{site}")
        try:
            req = urllib.request.Request(hook, method="POST", data=json.dumps({"text": chr(10).join(lines)}).encode(),
                                         headers={"Content-Type": "application/json; charset=UTF-8"})
            urllib.request.urlopen(req, timeout=20).read()
            for d in batch:  # 只記實際列出的平板；其餘留待下一輪推播
                known[d["id"]] = known.get(d["id"], set()) | alert_tags(d)
            log(f"已推播 {len(batch)} 台，另有 {len(fresh) - len(batch)} 台待下次推播")
        except Exception as e:  # 推播失敗不影響後台更新
            log("推播失敗：", type(e).__name__)
    # 只保留還有問題標記的平板，避免紀錄無限長大
    return {k: ",".join(sorted(v)) for k, v in known.items() if v}


def load_previous(path):
    """讀取並檢查上一輪資料；損壞或缺失時停止，避免以空資料覆蓋歷史。"""
    with open(path, encoding="utf-8") as f:
        prev = json.load(f)
    if not isinstance(prev, dict) or not parse_time(prev.get("generatedAt")):
        raise ValueError("上一輪資料缺少有效的產生時間")
    devices, alerted = prev.get("devices"), prev.get("alerted")
    if not isinstance(devices, list) or not isinstance(alerted, dict):
        raise ValueError("上一輪資料缺少裝置清單或通知狀態")
    if any(not isinstance(d, dict) or "id" not in d or not isinstance(d.get("history"), list) for d in devices):
        raise ValueError("上一輪裝置紀錄格式不正確")
    return prev


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prev", default="prev.json")
    ap.add_argument("--out", default="site/data.json")
    ap.add_argument("--config", default=None, help="預設是專案根目錄的 config.json")
    a = ap.parse_args()
    load_config(a.config)
    try:
        prev = load_previous(a.prev)
    except (OSError, ValueError, TypeError) as e:
        raise SystemExit(f"無法使用上一輪資料，為保護紀錄已停止更新：{e}") from e
    now = dt.datetime.now(UTC)
    jamf = Jamf(os.environ["JAMF_URL"])
    try:
        devs = jamf.login_and_fetch()
        last_cmd = parse_time(prev.get("inventoryCommandAt"))
        push_log = list(prev.get("pushLog") or [])
        interval = float(os.environ.get("JAMF_UPDATE_INTERVAL_MIN") or 30)
        if os.environ.get("JAMF_SEND_UPDATE_INVENTORY") == "1":
            # 「請平板回報」照設定的間隔送（預設 30 分鐘；排程每 30 分鐘跑一次，所以每次都會送）；
            # 留 5 分鐘緩衝，避免排程時間些微提早造成整整跳過一輪
            ids, kind, interval = push_targets(devs, now, last_cmd, interval)
            if ids is not None:
                n = ids.count(",") + 1 if ids else 0
                try:
                    if ids:
                        jamf.post(f"/JSSResource/mobiledevicecommands/command/UpdateInventory/id/{ids}", raw=True)
                        log(f"已請 {n} 台平板回報最新電量（{kind}）")
                    else:
                        log("沒有需要請回報的平板")
                    last_cmd = now
                    push_log.append({"at": iso(now), "kind": kind, "sent": n})
                except urllib.error.HTTPError as e:
                    log("送出更新電量指令失敗：", e.code)
                    push_log.append({"at": iso(now), "kind": kind, "sent": 0, "error": f"送出失敗 HTTP {e.code}"})
                except Exception as e:
                    log("送出更新電量指令失敗：", type(e).__name__)
                    push_log.append({"at": iso(now), "kind": kind, "sent": 0, "error": f"送出失敗 {type(e).__name__}"})
            else:
                log(f"距上次請平板回報不到 {interval:.0f} 分鐘，這次略過")
        # 大忠版：每天定時重新開機（config.json 的 restart）
        last_restart = parse_time(prev.get("restartAt"))
        rids = restart_targets(devs, now, last_restart)
        if rids is not None:
            ids = rids.split(",") if rids else []
            cl = [str(c) for c in (CFG.get("restart") or {}).get("carts") or []]
            carts = "全部" if {"*", "ALL", "全部"} & {c.upper() for c in cl} else "、".join(cl) + " 車"
            kind = f"重開機（{carts}）"
            try:
                ok, note = jamf.restart(ids, devs) if ids else (0, "")
                log(f"已請{carts} {ok}/{len(ids)} 台平板重新開機" + (f"（{note}）" if note else ""))
                if ok or not ids:
                    last_restart = now
                    entry = {"at": iso(now), "kind": kind, "sent": ok}
                    if note:
                        entry["note"] = note
                    push_log.append(entry)
                else:
                    push_log.append({"at": iso(now), "kind": kind, "sent": 0, "error": f"送出失敗 {note}"})
            except urllib.error.HTTPError as e:
                log("送出重新開機指令失敗：", e.code)
                push_log.append({"at": iso(now), "kind": kind, "sent": 0, "error": f"送出失敗 HTTP {e.code}"})
            except Exception as e:
                log("送出重新開機指令失敗：", type(e).__name__)
                push_log.append({"at": iso(now), "kind": kind, "sent": 0, "error": f"送出失敗 {type(e).__name__}"})
    finally:
        jamf.logout()

    devices = build(devs, prev, now)
    events = apply_usage(devices, prev, now)
    prev_daily = {str(x.get("id")): x.get("daily") for x in prev.get("devices", []) if isinstance(x, dict)}
    for d in devices:
        d["daily"] = daily_stats(d, prev_daily.get(d["id"]), now)
    push_log = update_push_log(push_log, devices, now)
    write_step_summary(push_log, now)
    notes = load_notes()
    for d in devices:
        if d["name"].upper() in notes:
            d["notes"] = notes[d["name"].upper()]
    data = {
        "generatedAt": iso(now),
        "school": CFG.get("school", {}),
        "thresholds": {"low": LOW, "critical": CRITICAL, "nightFull": NIGHT_FULL, "staleHours": STALE_HOURS,
                       "nightStart": "%02d:%02d" % NIGHT_START, "nightEnd": "%02d:%02d" % NIGHT_END,
                       "fastDrainPerHour": FAST_DRAIN, "nightDrain": NIGHT_DRAIN,
                       "power": CFG.get("power"), "daytime": CFG.get("daytime")},
        "notesEditUrl": (CFG.get("notes") or {}).get("editUrl") or "",
        "notesApi": (CFG.get("notes") or {}).get("apiUrl") or "",
        "events": events,
        "carts": [label for _, label, _ in CARTS] + [OTHER],
        "summary": summarize(devices),
        "devices": devices,
        "alerted": notify(devices, prev, now),
        "inventoryCommandAt": iso(last_cmd),
        "restartAt": iso(last_restart),
        "pushLog": push_log,
    }
    os.makedirs(os.path.dirname(a.out) or ".", exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    log("完成：", json.dumps(data["summary"], ensure_ascii=False))


if __name__ == "__main__":
    main()
