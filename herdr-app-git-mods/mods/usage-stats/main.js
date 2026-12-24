// Token usage dashboard popup. All numbers are computed locally from raw agent
// logs by the open-source tokscale CLI in WSL (no cc-switch / Token Monitor DB).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, props, theme, closeOverlay, checking, shared, setShared } from "herdr";

const TOKSCALE_SH = `
for d in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME"/.local/lib/node-*/bin; do
  if [ -x "$d/tokscale" ]; then exec "$d/tokscale" "$@"; fi
done
if command -v tokscale >/dev/null 2>&1; then exec tokscale "$@"; fi
echo "tokscale not found in WSL (install: npm install -g tokscale@4.27.2)" >&2
exit 127
`;

const RANGES = [
  { key: "today", label: "今日", flag: "--today" },
  { key: "week", label: "本周", flag: "--week" },
  { key: "month", label: "本月", flag: "--month" },
];

const CLIENT_NAMES = {
  "opencode": "OpenCode",
  "antigravity": "Antigravity",
  "antigravity-cli": "Antigravity",
  "antigravity-extension": "Antigravity",
  "codex": "Codex",
  "pi": "Pi",
  "omp": "OMP",
  "commandcode": "Command Code",
  "codebuddy": "CodeBuddy",
  "workbuddy": "WorkBuddy",
  "goose": "Goose",
  "dsh": "DSH",
  "claude": "Claude Code",
  "gemini": "Gemini CLI",
  "cursor": "Cursor",
  "copilot": "Copilot CLI",
};

function asNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function clientName(id) {
  return CLIENT_NAMES[id] || String(id || "unknown");
}

function fmtTok(n) {
  const v = asNum(n);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtCost(n) {
  const v = asNum(n);
  if (v === 0) return "$0";
  if (Math.abs(v) < 0.01) return `$${v.toFixed(4)}`;
  if (Math.abs(v) < 1) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(2)}`;
}

function fmtSpeed(v) {
  return v && v > 0 ? `${v.toFixed(1)} tok/s` : "—";
}

function fmtPct(v) {
  return v == null ? "—" : `${v.toFixed(1)}%`;
}

function fmtClock(ms, withDate) {
  if (!ms) return "";
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  const p = (x) => String(x).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return withDate ? `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}` : hm;
}

function totalTokens(e) {
  return asNum(e.input) + asNum(e.output) + asNum(e.reasoning) + asNum(e.cacheRead) + asNum(e.cacheWrite);
}

function normModel(s) {
  const tail = String(s || "").split("/").pop();
  return tail.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Per-agent speed overrides computed from raw logs where tokscale has no
// duration: OpenCode firstToken→completed, Antigravity step start→completion,
// CommandCode user-prompt→assistant-completion (tool continuation turns have no
// recorded start time and are left out).
const AGENT_SPEED_PY = `
import sqlite3, os, json, sys, datetime, re, glob
rng = sys.argv[1]
now = datetime.datetime.now()
today = datetime.datetime(now.year, now.month, now.day)
start = today if rng == "today" else (today - datetime.timedelta(days=6) if rng == "week" else datetime.datetime(now.year, now.month, 1))
since = int(start.timestamp() * 1000)
res = {}
def norm(s):
    tail = str(s or "").split("/")[-1]
    return re.sub(r"[^a-z0-9]", "", tail.lower())
def add(client, model, gen, ms):
    if gen <= 0 or ms <= 0:
        return
    k = client + "|" + norm(model)
    b = res.setdefault(k, {"gen": 0, "ms": 0})
    b["gen"] += int(gen)
    b["ms"] += ms

# OpenCode: exact first-token→completion window from the raw DB.
db = os.path.expanduser("~/.local/share/opencode/opencode.db")
if os.path.isfile(db):
    try:
        conn = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
        for (data,) in conn.execute("select data from session_message where type='assistant' and time_created>=? and data like ?", (since, '%"tokens"%')):
            try:
                o = json.loads(data)
            except Exception:
                continue
            tok = o.get("tokens") or {}
            t = o.get("time") or {}
            ft, co = t.get("firstToken"), t.get("completed")
            if not ft or not co or co <= ft:
                continue
            gen = int(tok.get("output") or 0) + int(tok.get("reasoning") or 0)
            add("opencode", (o.get("model") or {}).get("id", ""), gen, co - ft)
    except Exception:
        pass

# Antigravity: steps.metadata carries request start (#1) and completion (#6);
# gen_metadata carries model + total output (#3 = thinking #9 + response #10).
def varint(b, i):
    r = 0
    s = 0
    while i < len(b):
        x = b[i]
        i += 1
        r |= (x & 0x7f) << s
        if not (x & 0x80):
            return r, i
        s += 7
    raise ValueError("eof")
def fields(b):
    i = 0
    out = {}
    while i < len(b):
        tag, i = varint(b, i)
        num = tag >> 3
        wt = tag & 7
        if wt == 0:
            v, i = varint(b, i)
            out.setdefault(num, []).append(v)
        elif wt == 2:
            l, i = varint(b, i)
            out.setdefault(num, []).append(b[i:i + l])
            i += l
        elif wt == 5:
            out.setdefault(num, []).append(b[i:i + 4])
            i += 4
        elif wt == 1:
            out.setdefault(num, []).append(b[i:i + 8])
            i += 8
        else:
            break
    return out
def first(d, k):
    v = d.get(k)
    return v[0] if v else None
def ts_ms(blob):
    if not blob:
        return None
    f = fields(blob)
    sec = first(f, 1)
    ns = first(f, 2)
    if sec is None:
        return None
    return sec * 1000 + (ns or 0) / 1e6
def ag_scan(client, root):
    for db in glob.glob(root + "/*.db"):
        try:
            conn = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
        except Exception:
            continue
        timing = {}
        timing_resp = {}
        try:
            for (meta,) in conn.execute("select metadata from steps where step_type=15 and metadata is not null"):
                try:
                    sf = fields(bytes(meta))
                    t1 = ts_ms(first(sf, 1))
                    t6 = ts_ms(first(sf, 6))
                    if not t1 or not t6 or t6 <= t1:
                        continue
                    m20 = first(sf, 20)
                    if m20:
                        gi = first(fields(m20), 3)
                        if gi is not None:
                            timing.setdefault(int(gi), (t1, t6))
                    m9 = first(sf, 9)
                    if m9:
                        rid = first(fields(m9), 11)
                        if rid:
                            timing_resp[rid.decode("utf-8", "ignore").strip()] = (t1, t6)
                except Exception:
                    pass
        except Exception:
            pass
        try:
            rows = conn.execute("select idx, data from gen_metadata").fetchall()
        except Exception:
            rows = []
        for idx, data in rows:
            try:
                chat = first(fields(bytes(data)), 1)
                if not chat:
                    continue
                cf = fields(chat)
                usage = first(cf, 4)
                if not usage:
                    continue
                uf = fields(usage)
                total_out = first(uf, 3) or 0
                reasoning = first(uf, 9) or 0
                resp = first(uf, 10) or 0
                gen = (resp if resp > 0 else max(0, total_out - reasoning)) + reasoning
                if gen <= 0:
                    continue
                rid = first(uf, 11)
                rid = rid.decode("utf-8", "ignore").strip() if isinstance(rid, bytes) else None
                model = first(cf, 19) or first(cf, 21)
                model = model.decode("utf-8", "ignore").strip() if isinstance(model, bytes) else ""
                t = timing.get(int(idx)) or (timing_resp.get(rid) if rid else None)
                if not t or t[0] < since:
                    continue
                add(client, model, gen, t[1] - t[0])
            except Exception:
                continue
ag_scan("antigravity-cli", os.path.expanduser("~/.gemini/antigravity-cli/conversations"))
ag_scan("antigravity-extension", os.path.expanduser("~/.gemini/antigravity/conversations"))

# CommandCode: assistant meta.createdAt is completion; user meta.createdAt is
# prompt submission. Only turns directly following a user prompt have both ends.
seen = set()
for path in glob.glob(os.path.expanduser("~/.commandcode/projects/*/*.jsonl")):
    if path.endswith(".checkpoints.jsonl"):
        continue
    try:
        fh = open(path, encoding="utf-8", errors="ignore")
    except Exception:
        continue
    cur_model = None
    prev = None
    for line in fh:
        if '"type":"message"' not in line and '"type":"model_change"' not in line:
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        typ = o.get("type")
        if typ == "model_change":
            cur_model = o.get("model")
            continue
        if typ != "message":
            continue
        m = o.get("message") or {}
        meta = m.get("meta") or {}
        role = m.get("role")
        src = meta.get("source")
        if role == "assistant":
            u = o.get("usage") or m.get("usage") or {}
            out = int(u.get("outputTokens") or 0)
            ts = o.get("timestamp")
            comp = meta.get("createdAt")
            if out > 0 and ts and comp:
                key = (o.get("id"), ts)
                if key in seen:
                    prev = {"role": role, "src": src, "createdAt": comp}
                    continue
                seen.add(key)
                try:
                    dt = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().replace(tzinfo=None)
                    if dt >= start and prev and prev["role"] == "user" and prev["src"] == "user" and prev["createdAt"]:
                        dur = comp - prev["createdAt"]
                        if 0 < dur < 1800000:
                            add("commandcode", o.get("model") or cur_model, out, dur)
                except Exception:
                    pass
            prev = {"role": role, "src": src, "createdAt": comp}
        else:
            prev = {"role": role, "src": src, "createdAt": meta.get("createdAt")}
for k in list(res):
    if k.startswith("commandcode|") and res[k]["gen"] < 200:
        del res[k]

print(json.dumps(res))
`;

async function runAgentSpeeds(range) {
  try {
    const r = await exec("python3", ["-c", AGENT_SPEED_PY, range], { on: "wsl", timeout: 25000 });
    if (r?.code !== 0) return null;
    return JSON.parse(String(r?.stdout || ""));
  } catch {
    return null;
  }
}

function speedFrom(gen, ms) {
  if (!(ms > 0)) return null;
  const v = (gen * 1000) / ms;
  return v > 0 && v < 10000 ? v : null;
}

// Use raw-log timings per client+model where available; other clients fall
// back to tokscale's recorded duration (only agents whose logs carry one).
function speedForGroup(entries, speeds) {
  let gen = 0;
  let ms = 0;
  for (const e of entries) {
    const ov = speeds?.[`${e.client}|${normModel(e.model)}`];
    if (ov && asNum(ov.ms) > 0) {
      gen += asNum(ov.gen);
      ms += asNum(ov.ms);
      continue;
    }
    const p = e.performance || {};
    if (asNum(p.totalDurationMs) > 0 && asNum(p.sampleCount) > 0) {
      gen += asNum(e.output) + asNum(e.reasoning);
      ms += asNum(p.totalDurationMs);
    }
  }
  return speedFrom(gen, ms);
}

function summarize(entries, speeds) {
  let input = 0, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0, cost = 0, messages = 0;
  for (const e of entries) {
    input += asNum(e.input);
    output += asNum(e.output);
    reasoning += asNum(e.reasoning);
    cacheRead += asNum(e.cacheRead);
    cacheWrite += asNum(e.cacheWrite);
    cost += asNum(e.cost);
    messages += asNum(e.messageCount);
  }
  const gen = output + reasoning;
  const denom = input + cacheRead + cacheWrite;
  return {
    total: input + gen + cacheRead + cacheWrite,
    input,
    output: gen,
    reasoning,
    cacheRead, cacheWrite, cost, messages,
    cacheHit: denom > 0 ? (cacheRead / denom) * 100 : null,
    speed: speedForGroup(entries, speeds),
  };
}

function groupEntries(entries, keyOf, speeds) {
  const map = new Map();
  for (const e of entries) {
    const k = keyOf(e);
    if (!map.has(k)) map.set(k, { key: k, entries: [] });
    map.get(k).entries.push(e);
  }
  const rows = [...map.values()].map((g) => ({
    key: g.key,
    ...summarize(g.entries, speeds),
  }));
  rows.sort((a, b) => b.total - a.total);
  return rows;
}

function buildRangeData(models, sessions, speeds) {
  const entries = Array.isArray(models?.entries) ? models.entries : [];
  const summary = summarize(entries, speeds);
  const clients = groupEntries(entries, (e) => e.client || "unknown", speeds).map((r) => ({
    ...r,
    name: clientName(r.key),
  }));
  const modelsRows = groupEntries(entries, (e) => e.model || "unknown", speeds);
  const sess = (Array.isArray(sessions?.sessions) ? sessions.sessions : [])
    .map((s) => ({
      client: clientName(s.client),
      title: s.title || s.workspace || s.sessionId || "(untitled)",
      workspace: s.workspace || "",
      models: Array.isArray(s.models) ? s.models.join(", ") : "",
      total: totalTokens(s),
      output: asNum(s.output),
      cost: asNum(s.cost),
      messages: asNum(s.messageCount),
      lastActiveMs: asNum(s.lastActiveMs),
    }))
    .filter((s) => s.total > 0)
    .sort((a, b) => b.lastActiveMs - a.lastActiveMs)
    .slice(0, 12);
  return { summary, clients, models: modelsRows.slice(0, 14), sessions: sess };
}

function buildTrend(hourly) {
  const entries = Array.isArray(hourly?.entries) ? hourly.entries : [];
  const byDay = new Map();
  for (const e of entries) {
    const day = String(e.hour || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const cur = byDay.get(day) || { tokens: 0, cost: 0, messages: 0 };
    cur.tokens += totalTokens(e);
    cur.cost += asNum(e.cost);
    cur.messages += asNum(e.messageCount);
    byDay.set(day, cur);
  }
  const days = [];
  const now = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const v = byDay.get(key) || { tokens: 0, cost: 0, messages: 0 };
    days.push({ key, label: key.slice(5), ...v });
  }
  return days;
}

async function runTokscale(args) {
  const r = await exec("sh", ["-c", TOKSCALE_SH, "tokscale", ...args], { on: "wsl", timeout: 90000 });
  if (r?.code !== 0) {
    throw new Error(String(r?.stderr || r?.stdout || `tokscale failed (${r?.code})`).trim());
  }
  return JSON.parse(String(r?.stdout || ""));
}

export default class UsageStats extends View {
  init(_p, cx) {
    this.range = "today";
    this.data = null;
    this.updatedAt = 0;
    this.loading = false;
    this.error = null;
    this.trend = null;
    this.trendLoading = false;
    this.reqSeq = 0;
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.handle.focus();
    cx.timer.after(40, () => { if (!this.closed) this.handle.focus(); });

    const cached = shared("ide.usage.v3.range.today");
    if (cached?.data && Date.now() - (cached.at ?? 0) < 60000) {
      this.data = cached.data;
      this.updatedAt = cached.at;
      this.loadTrend(cx);
    } else {
      this.loadRange("today", false, cx);
    }
  }

  close() {
    this.closed = true;
    closeOverlay(props()?.overlay);
  }

  loadRange(range, force, cx) {
    const cached = shared(`ide.usage.v3.range.${range}`);
    if (!force && cached?.data && Date.now() - (cached.at ?? 0) < 60000) {
      this.data = cached.data;
      this.updatedAt = cached.at;
      this.loading = false;
      this.error = null;
      return;
    }
    const flag = RANGES.find((r) => r.key === range)?.flag || "--today";
    const seq = ++this.reqSeq;
    this.loading = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const [models, sessions, speeds] = await Promise.all([
          runTokscale(["models", "--json", flag, "--offline", "--no-spinner", "--group-by", "client,model"]),
          runTokscale(["sessions", "--json", flag, "--offline", "--no-spinner"]),
          runAgentSpeeds(range),
        ]);
        const data = buildRangeData(models, sessions, speeds);
        const at = Date.now();
        setShared(`ide.usage.v3.range.${range}`, { at, data });
        if (range === "today") setShared("ide.usage.v3.summary", { at, total: data.summary.total, cost: data.summary.cost });
        if (seq !== this.reqSeq) return;
        this.data = data;
        this.updatedAt = at;
        this.loading = false;
        this.error = null;
        cx2.notify();
      } catch (e) {
        if (seq !== this.reqSeq) return;
        this.loading = false;
        this.error = String(e?.message ?? e);
        cx2.notify();
      }
    });
    this.loadTrend(cx);
  }

  loadTrend(cx) {
    const cached = shared("ide.usage.v3.trend");
    if (cached?.data && Date.now() - (cached.at ?? 0) < 120000) {
      this.trend = cached.data;
      return;
    }
    if (this.trendLoading) return;
    this.trendLoading = true;
    cx.spawn(async (cx2) => {
      try {
        const hourly = await runTokscale(["hourly", "--json", "--week", "--offline", "--no-spinner"]);
        const trend = buildTrend(hourly);
        setShared("ide.usage.v3.trend", { at: Date.now(), data: trend });
        if (!this.closed) this.trend = trend;
      } catch {
        // The trend chart is optional; keep the main report usable.
      } finally {
        this.trendLoading = false;
        if (!this.closed) cx2.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    const vp = cx?.viewport_size?.();
    const vpH = vp?.height ?? 900;
    const popupH = Math.max(560, Math.round(vpH * 0.86) - 12);
    const bodyH = popupH - 14 * 2 - 34 - 30 - 10 * 2;

    const tabBtn = (r) => {
      const active = this.range === r.key;
      return div()
        .id(`usage-tab-${r.key}`)
        .px(12)
        .py(4)
        .rounded(6)
        .text_size(12)
        .cursor_pointer()
        .when(active, (el) => el.bg(t.accent).text_color("#ffffff").font_semibold())
        .when(!active, (el) => el.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx2) => {
          if (this.range === r.key && this.data) return;
          this.range = r.key;
          this.data = null;
          this.updatedAt = 0;
          this.loading = true;
          this.error = null;
          this.loadRange(r.key, false, cx2);
          cx2.notify();
        })
        .child(r.label);
    };

    const card = (label, value, sub) =>
      v_flex()
        .flex_1()
        .min_w(0)
        .p(10)
        .gap(3)
        .rounded(8)
        .border_1()
        .border_color(t.border)
        .bg(t.background)
        .child(div().text_size(10.5).text_color(t.dim).child(label))
        .child(div().text_size(17).font_semibold().text_color(t.foreground).truncate().child(value))
        .when(Boolean(sub), (el) => el.child(div().text_size(10).text_color(t.muted).truncate().child(sub)));

    const summaryEl = () => {
      const s = this.data?.summary;
      if (!s) return div().text_size(12).text_color(t.dim).child(this.loading ? "正在统计…" : "暂无数据");
      const cards = [
        card("总 Tokens", fmtTok(s.total), "输入 + 输出 + 缓存"),
        card("输入", fmtTok(s.input), `未命中缓存`),
        card("输出", fmtTok(s.output), s.reasoning > 0 ? `含推理 ${fmtTok(s.reasoning)}` : `${s.messages} 次请求`),
        card("缓存命中率", fmtPct(s.cacheHit), `读 ${fmtTok(s.cacheRead)} · 写 ${fmtTok(s.cacheWrite)}`),
        card("费用", fmtCost(s.cost), "tokscale 定价"),
        card("输出速度", fmtSpeed(s.speed), "按 agent 日志时间戳"),
      ];
      return h_flex().flex_none().w_full().gap(8).children(cards);
    };

    const tableHeader = (cols) =>
      h_flex()
        .w_full()
        .px(10)
        .py(4)
        .gap(8)
        .text_size(10.5)
        .text_color(t.dim)
        .children(cols.map(([label, w]) => div().w(w).flex_none().child(label)));

    const row = (id, cells, widths) =>
      h_flex()
        .id(id)
        .w_full()
        .px(10)
        .py(5)
        .gap(8)
        .items_center()
        .rounded(6)
        .hover((s) => s.bg(t.hover))
        .children(cells.map((cell, i) =>
          div().w(widths[i]).flex_none().min_w(0).truncate().text_size(11.5).text_color(i === 0 ? t.foreground : t.muted).child(cell),
        ));

    const tableSection = (title, top, headers, rows) =>
      v_flex()
        .flex_none()
        .w_full()
        .gap(0)
        .rounded(8)
        .border_1()
        .border_color(t.border)
        .bg(t.background)
        .overflow_hidden()
        .child(h_flex().px(10).py(7).items_center().child(div().text_size(12).font_semibold().text_color(t.foreground).child(title)).child(div().flex_1()).when(Boolean(top), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(top))))
        .child(div().h(1).w_full().bg(t.border))
        .child(tableHeader(headers))
        .when(rows.length === 0, (el) => el.child(div().px(10).py(10).text_size(11.5).text_color(t.dim).child(this.loading ? "加载中…" : "该时间段暂无记录")))
        .children(rows);

    const clientRows = () => {
      const rows = (this.data?.clients || []).slice(0, 10);
      const widths = [130, 86, 86, 80, 86, 78];
      return rows.map((r, i) =>
        row(`usage-client-${i}`, [
          r.name,
          fmtTok(r.total),
          fmtTok(r.output),
          fmtCost(r.cost),
          fmtSpeed(r.speed),
          fmtPct(r.cacheHit),
        ], widths),
      );
    };

    const modelRows = () => {
      const rows = (this.data?.models || []).slice(0, 12);
      const widths = [290, 96, 96, 88, 92];
      return rows.map((r, i) =>
        row(`usage-model-${i}`, [
          r.key,
          fmtTok(r.total),
          fmtTok(r.output),
          fmtCost(r.cost),
          fmtSpeed(r.speed),
        ], widths),
      );
    };

    const trendEl = () => {
      const days = this.trend || [];
      if (!days.length) return div().text_size(11.5).text_color(t.dim).child("暂无 7 天趋势");
      const max = Math.max(1, ...days.map((d) => d.tokens));
      return h_flex()
        .w_full()
        .h(92)
        .items_end()
        .justify_between()
        .gap(8)
        .px(8)
        .children(days.map((d) => {
          const h = d.tokens > 0 ? Math.max(4, Math.round((d.tokens / max) * 62)) : 2;
          return v_flex()
            .id(`usage-day-${d.key}`)
            .flex_1()
            .items_center()
            .gap(3)
            .tooltip(`${d.key} · ${fmtTok(d.tokens)} tokens · ${fmtCost(d.cost)} · ${d.messages} 次请求`)
            .child(div().text_size(9.5).text_color(t.dim).child(fmtTok(d.tokens)))
            .child(div().w(22).h(h).rounded(3).when(d.tokens > 0, (el) => el.bg(t.accent)).when(d.tokens === 0, (el) => el.bg(t.raised)))
            .child(div().text_size(9.5).text_color(t.muted).child(d.label));
        }));
    };

    const sessionRows = () => {
      const rows = this.data?.sessions || [];
      if (!rows.length) return [div().px(10).py(10).text_size(11.5).text_color(t.dim).child(this.loading ? "加载中…" : "该时间段暂无会话")];
      return rows.map((s, i) =>
        h_flex()
          .id(`usage-sess-${i}`)
          .w_full()
          .px(10)
          .py(5)
          .gap(8)
          .items_center()
          .rounded(6)
          .hover((st) => st.bg(t.hover))
          .child(div().w(76).flex_none().truncate().text_size(10.5).text_color(t.accent).child(s.client))
          .child(
            v_flex().flex_1().min_w(0).gap(1)
              .child(div().truncate().text_size(11.5).text_color(t.foreground).child(s.title))
              .when(Boolean(s.workspace || s.models), (el) =>
                el.child(div().truncate().text_size(10).text_color(t.dim).child([s.workspace, s.models].filter(Boolean).join(" · "))),
              ),
          )
          .child(div().w(78).flex_none().truncate().text_size(11).text_color(t.muted).child(fmtTok(s.total)))
          .child(div().w(70).flex_none().truncate().text_size(11).text_color(t.muted).child(fmtCost(s.cost)))
          .child(div().w(76).flex_none().truncate().text_size(10.5).text_color(t.dim).child(fmtClock(s.lastActiveMs, this.range !== "today"))),
      );
    };

    const body = v_flex()
      .absolute()
      .inset_0()
      .overflow_y_scroll()
      .gap(10)
      .child(summaryEl())
      .child(
        v_flex()
          .flex_none()
          .w_full()
          .gap(0)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .overflow_hidden()
          .child(h_flex().px(10).py(7).items_center().child(div().text_size(12).font_semibold().text_color(t.foreground).child("近 7 天趋势")).child(div().flex_1()).child(div().text_size(10.5).text_color(t.dim).child("按天汇总 · 全部 agent")))
          .child(div().h(1).w_full().bg(t.border))
          .child(div().pt(6).child(trendEl())),
      )
      .child(tableSection("按应用", this.data ? `${this.data.clients.length} 个来源` : "", [
        ["应用", 130], ["Tokens", 86], ["输出", 86], ["费用", 80], ["速度", 86], ["缓存命中", 78],
      ], clientRows()))
      .child(tableSection("按模型", this.data ? `Top ${Math.min(12, this.data.models.length)}` : "", [
        ["模型", 290], ["Tokens", 96], ["输出", 96], ["费用", 88], ["速度", 92],
      ], modelRows()))
      .child(
        v_flex()
          .flex_none()
          .w_full()
          .gap(0)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .overflow_hidden()
          .child(h_flex().px(10).py(7).items_center().child(div().text_size(12).font_semibold().text_color(t.foreground).child("最近会话")).child(div().flex_1()).child(div().text_size(10.5).text_color(t.dim).child(this.range === "today" ? "今日" : this.range === "week" ? "近 7 天" : "本月")))
          .child(div().h(1).w_full().bg(t.border))
          .children(sessionRows()),
      )
      .child(
        div()
          .flex_none()
          .w_full()
          .py(4)
          .text_size(10.5)
          .text_color(t.dim)
          .child("数据由 tokscale 本地读取 agent 原始日志现算 · 速度：OpenCode 首字→结束 · Antigravity 请求起止 · CommandCode 用户回合起止（工具续轮不计）· 其余用 tokscale 耗时"),
      );

    return v_flex()
      .id("usage-stats")
      .track_focus(this.handle)
      .w_full()
      .h(popupH)
      .p(14)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_key_down((e, cx2) => {
        if (e.key === "escape") {
          cx2.stop_propagation();
          this.close();
        }
      })
      .child(
        h_flex()
          .w_full()
          .h(34)
          .items_center()
          .gap(8)
          .child(svg("mods/workspace-chrome/search.svg").size(14).text_color(t.accent))
          .child(div().font_semibold().text_size(13.5).text_color(t.foreground).child("Token 用量统计"))
          .child(div().px(6).py(2).rounded(4).bg(t.hover).text_size(10.5).text_color(t.muted).child("tokscale · 本地日志"))
          .when(Boolean(this.updatedAt), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(`更新 ${fmtClock(this.updatedAt, false)}`)))
          .child(div().flex_1())
          .when(Boolean(this.error), (el) => el.child(div().max_w(360).truncate().text_size(10.5).text_color(t.blocked).tooltip(this.error).child(this.error)))
          .child(
            div()
              .id("usage-refresh")
              .px(8)
              .py(3)
              .rounded(5)
              .bg(t.raised)
              .text_size(11)
              .text_color(this.loading ? t.dim : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx2) => {
                if (this.loading) return;
                this.data = null;
                this.updatedAt = 0;
                this.error = null;
                this.loadRange(this.range, true, cx2);
                cx2.notify();
              })
              .child(this.loading ? "刷新中…" : "刷新"),
          )
          .child(
            div()
              .id("usage-esc")
              .px(7)
              .py(2)
              .rounded(5)
              .bg(t.raised)
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .h(30)
          .items_center()
          .gap(6)
          .children(RANGES.map(tabBtn))
          .child(div().flex_1())
          .when(Boolean(this.error) && String(this.error).includes("tokscale"), (el) =>
            el.child(div().text_size(11).text_color(t.blocked).child("未找到 tokscale，请在 WSL 执行 npm install -g tokscale@4.27.2")),
          ),
      )
      .child(
        div()
          .relative()
          .w_full()
          .h(bodyH)
          .child(body),
      );
  }
}
