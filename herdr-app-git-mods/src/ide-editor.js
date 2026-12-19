import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Scrollbar, v_virtual_list, InputState, Input, TextView } from "gpui-base";
import { mkdir, writeFile, unlink, readdir, rmdir } from "fs/promises";
import { Buffer } from "buffer";
import {
  exec, readTextFile, writeTextFile, theme, settings, props,
  shared, setShared, notify, checking, window as win, run, closeOverlay, appHome,
} from "herdr";

// Remove a flat cache folder (PDF page renders); the runtime's fs has no recursive rm.
async function rmFlatDir(dir) {
  try {
    const sep = dir.includes("\\") ? "\\" : "/";
    for (const name of await readdir(dir)) await unlink(`${dir}${sep}${name}`).catch(() => {});
    await rmdir(dir);
  } catch (_e) {
    // Best effort.
  }
}

const IMG_RE = /\.(png|jpe?g|webp|gif|svg|bmp|ico)$/i;
const IMG_BG_MODES = ["checker", "dark", "light"];
const IMG_BG_LABEL = { checker: "▦", dark: "■", light: "□" };
const IMG_BG_COLOR = { dark: "#1b1b1b", light: "#f2f2f2" };
const CHECKER_FILES = { dark: "checker-dark.svg", light: "checker-light.svg" };
const checkerSvg = (a, b) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><defs><pattern id="c" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="16" height="16" fill="${a}"/><rect width="8" height="8" fill="${b}"/><rect x="8" y="8" width="8" height="8" fill="${b}"/></pattern></defs><rect width="512" height="512" fill="url(#c)"/></svg>`;
const isLightColor = (c) => {
  const m = /^#([0-9a-f]{6})/i.exec(String(c || ""));
  if (!m) return false;
  const n = parseInt(m[1], 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 128;
};
const imgBgMode = () => {
  try {
    const v = localStorage.getItem("ide.imgBg");
    return IMG_BG_MODES.includes(v) ? v : "checker";
  } catch (_e) {
    return "checker";
  }
};
const saveImgBg = (mode) => {
  try {
    localStorage.setItem("ide.imgBg", mode);
  } catch (_e) {
    // Persisting the background choice is best-effort.
  }
};
const clampImgScale = (v, fit) => Math.max(Math.min(0.05, fit), Math.min(32, v));

const IMG_LOAD_PY = `
import base64, json, os, re, shutil, struct, sys

p = sys.argv[1]
dst_win = sys.argv[2] if len(sys.argv) > 2 else ""
if not os.path.isfile(p):
    sys.exit(2)
sz = os.path.getsize(p)

dst_wsl = None
if dst_win and len(dst_win) >= 3 and dst_win[1] == ":" and dst_win[2] in ("\\\\", "/"):
    cand = "/mnt/" + dst_win[0].lower() + "/" + dst_win[3:].replace("\\\\", "/")
    if os.path.isdir("/mnt/" + dst_win[0].lower()):
        dst_wsl = cand

if not dst_wsl and sz > 5 * 1024 * 1024:
    print(json.dumps({"tooLarge": True, "size": sz, "limit": "5 MB"}))
    sys.exit(0)
if dst_wsl and sz > 50 * 1024 * 1024:
    print(json.dumps({"tooLarge": True, "size": sz, "limit": "50 MB"}))
    sys.exit(0)

with open(p, "rb") as f:
    head = f.read(65536)

w = h = 0
ext = os.path.splitext(p)[1].lower().lstrip(".")
try:
    if head[:8] == b"\\x89PNG\\r\\n\\x1a\\n" and len(head) >= 24:
        w, h = struct.unpack(">II", head[16:24])
    elif head[:6] in (b"GIF87a", b"GIF89a") and len(head) >= 10:
        w, h = struct.unpack("<HH", head[6:10])
    elif head[:2] == b"BM" and len(head) >= 26:
        w, h = struct.unpack("<ii", head[18:26])
        h = abs(h)
    elif head[:4] == b"RIFF" and head[8:12] == b"WEBP" and len(head) >= 30:
        chunk = head[12:16]
        if chunk == b"VP8 " and len(head) >= 30:
            w, h = struct.unpack("<HH", head[26:30])
            w &= 0x3FFF; h &= 0x3FFF
        elif chunk == b"VP8L" and len(head) >= 25:
            b0, b1, b2, b3 = head[21:25]
            w = 1 + (b0 | ((b1 & 0x3F) << 8))
            h = 1 + (((b1 & 0xC0) >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10))
        elif chunk == b"VP8X" and len(head) >= 30:
            w = 1 + int.from_bytes(head[24:27], "little")
            h = 1 + int.from_bytes(head[27:30], "little")
    elif head[:2] == b"\\xff\\xd8":
        with open(p, "rb") as jf:
            jdata = jf.read(min(sz, 524288))
        i = 2
        while i + 9 < len(jdata):
            if jdata[i] != 0xFF:
                i += 1; continue
            m = jdata[i + 1]
            if m in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                h, w = struct.unpack(">HH", jdata[i + 5:i + 9])
                break
            if m in (0xD8, 0xD9) or 0xD0 <= m <= 0xD7:
                i += 2; continue
            ln = struct.unpack(">H", jdata[i + 2:i + 4])[0]
            i += 2 + max(2, ln)
    elif head[:4] == b"\\x00\\x00\\x01\\x00" and len(head) >= 8:
        w = head[6] or 256
        h = head[7] or 256
    elif ext == "svg":
        txt = head[:16384].decode("utf-8", errors="ignore")
        mv = re.search(r'viewBox=["\\\']\\s*[0-9.eE+-]+\\s+[0-9.eE+-]+\\s+([0-9.eE+-]+)\\s+([0-9.eE+-]+)', txt, re.I)
        mw = re.search(r'<svg[^>]*\\bwidth=["\\\']([0-9.]+)(?:px)?["\\\']', txt, re.I)
        mh = re.search(r'<svg[^>]*\\bheight=["\\\']([0-9.]+)(?:px)?["\\\']', txt, re.I)
        if mw and mh:
            w, h = int(float(mw.group(1))), int(float(mh.group(1)))
        elif mv:
            w, h = int(float(mv.group(1))), int(float(mv.group(2)))
except Exception:
    pass

if dst_wsl:
    os.makedirs(os.path.dirname(dst_wsl), exist_ok=True)
    shutil.copy2(p, dst_wsl)
    print(json.dumps({"size": sz, "width": w, "height": h, "direct": True}))
else:
    with open(p, "rb") as f:
        b64 = base64.b64encode(f.read()).decode("ascii")
    print(json.dumps({"size": sz, "width": w, "height": h, "b64": b64}))
`;

const IMG_LOAD_NODE = `
const fs = require("fs");
const path = require("path");
const src = process.argv[1], dst = process.argv[2];
const st = fs.statSync(src);
if (st.size > 25 * 1024 * 1024) { console.log(JSON.stringify({ tooLarge: true, size: st.size })); process.exit(0); }
const data = fs.readFileSync(src);
fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.writeFileSync(dst, data);
let w = 0, h = 0;
const ext = path.extname(src).toLowerCase().slice(1);
if (data[0]===0x89 && data[1]===0x50 && data.length>=24) { w = data.readUInt32BE(16); h = data.readUInt32BE(20); }
else if (data.slice(0,3).toString()==="GIF" && data.length>=10) { w = data.readUInt16LE(6); h = data.readUInt16LE(8); }
else if (data.slice(0,2).toString()==="BM" && data.length>=26) { w = Math.abs(data.readInt32LE(18)); h = Math.abs(data.readInt32LE(22)); }
else if (data.slice(0,4).toString()==="RIFF" && data.slice(8,12).toString()==="WEBP" && data.length>=30) {
  const ch = data.slice(12,16).toString();
  if (ch==="VP8 ") { w = data.readUInt16LE(26)&0x3fff; h = data.readUInt16LE(28)&0x3fff; }
  else if (ch==="VP8L") { const b0=data[21],b1=data[22],b2=data[23],b3=data[24]; w=1+(b0|((b1&0x3f)<<8)); h=1+(((b1&0xc0)>>6)|(b2<<2)|((b3&0x0f)<<10)); }
  else if (ch==="VP8X") { w=1+(data[24]|(data[25]<<8)|(data[26]<<16)); h=1+(data[27]|(data[28]<<8)|(data[29]<<16)); }
} else if (data[0]===0xff && data[1]===0xd8) {
  let i=2; while (i+9<data.length) { if (data[i]!==0xff){i++;continue;} const m=data[i+1]; if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(m)) { h=data.readUInt16BE(i+5); w=data.readUInt16BE(i+7); break; } if (m===0xd8||m===0xd9||(m>=0xd0&&m<=0xd7)){i+=2;continue;} i+=2+Math.max(2,data.readUInt16BE(i+2)); }
} else if (data[0]===0&&data[1]===0&&data[2]===1&&data[3]===0&&data.length>=8) { w=data[6]||256; h=data[7]||256; }
else if (ext==="svg") {
  const txt = data.slice(0,16384).toString("utf8");
  const mv = /viewBox=["']\\s*[0-9.eE+-]+\\s+[0-9.eE+-]+\\s+([0-9.eE+-]+)\\s+([0-9.eE+-]+)/i.exec(txt);
  const mw = /<svg[^>]*\\bwidth=["']([0-9.]+)(?:px)?["']/i.exec(txt), mh = /<svg[^>]*\\bheight=["']([0-9.]+)(?:px)?["']/i.exec(txt);
  if (mw&&mh) { w=Math.round(+mw[1]); h=Math.round(+mh[1]); } else if (mv) { w=Math.round(+mv[1]); h=Math.round(+mv[2]); }
}
console.log(JSON.stringify({ size: st.size, width: w, height: h }));
`;

// Renders PDF pages with Windows' built-in PDF engine (Windows.Data.Pdf). Runs locally on Windows via powershell.
const PDF_RENDER_PS = [
  'param([string]$Src, [string]$OutDir, [int]$Page = 0, [int]$Count = 1, [int]$Width = 1400)',
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Runtime.WindowsRuntime",
  "$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]",
  "$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]",
  "$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]",
  "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\x601' })[0]",
  "$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]",
  "function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(); $task.Result }",
  "function AwaitAction($op) { $task = $asTaskAction.Invoke($null, @($op)); $task.Wait() }",
  "$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Src)) ([Windows.Storage.StorageFile])",
  "$doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])",
  "$n = $doc.PageCount",
  "$last = [Math]::Min($Page + $Count, $n) - 1",
  "$renders = @()",
  "for ($i = $Page; $i -le $last; $i++) {",
  "  $pg = $doc.GetPage([uint32]$i)",
  "  $opt = New-Object Windows.Data.Pdf.PdfPageRenderOptions",
  "  $opt.DestinationWidth = [uint32]$Width",
  "  $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream",
  "  AwaitAction ($pg.RenderToStreamAsync($stream, $opt))",
  '  $out = Join-Path $OutDir ("page-" + $i + ".png")',
  "  $net = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream.GetInputStreamAt(0))",
  "  $fs = [IO.File]::Create($out); $net.CopyTo($fs); $fs.Close(); $net.Close()",
  "  $stream.Dispose()",
  "  $sz = $pg.Size",
  "  $renders += @{ page = $i; out = $out; w = $sz.Width; h = $sz.Height }",
  "}",
  "@{ pages = $n; renders = $renders } | ConvertTo-Json -Compress -Depth 4",
].join("\n");

function editorFilePath(tab) {
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(tab.file)) return tab.file;
  const sep = !tab.on && win()?.platform === "windows" ? "\\" : "/";
  return `${tab.root}${sep}${tab.file}`;
}

function formatBytes(b) {
  if (!b && b !== 0) return "";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export default class IdeEditor extends View {
  init(p, cx) {
    this.overlayId = p?.overlay ?? props()?.overlay;
    this.isOverlay = Boolean(this.overlayId);
    this.imageWindow = this.isOverlay && ["image", "pdf", "markdown"].includes(p?.kind ?? props()?.kind);
    this.overlayKey = this.imageWindow ? "ide.image.overlay" : "ide.diff.overlay";
    this.requestKey = this.imageWindow ? "ide.image.open" : "ide.editor.open";
    this.tabs = []; // [{ key, kind: "file"|"diff"|"image", ... }]
    this.activeKey = null;
    this.reviewInput = InputState.new({ placeholder: "Comment for the agent… (Enter to add)" });
    this.reviewInput.on("submit", (_e, cx) => this.addReviewComment(cx));
    this.editing = true;
    this.code = null;
    this.error = null;
    this.loadingDiff = false;
    this.loadingImage = false;
    this.wrapLines = true;
    this.diffBoxW = 0;
    this.imgBoxW = 0;
    this.imgBoxH = 0;
    this.imgSeq = 0;
    this.imgBg = imgBgMode();
    this.imgDrag = null;
    this.checkerReady = false;
    this.lastSeq = 0;
    this.lastDeletedSeq = shared("ide.editor.deletedFiles")?.seq ?? 0;
    this.handle = cx.focus_handle();

    if (checking()) return;
    if (this.imageWindow) this.writeCheckerTiles(cx);

    if (this.isOverlay) {
      setShared(this.overlayKey, this.overlayId);
      this.handle.focus();
      if (!this.imageWindow) cx.timer.after(300, () => this.handle.focus());
    }

    const req = shared(this.requestKey);
    const initReq = req?.root && (req?.file || req?.ref) ? req : p;
    if (req?.seq) this.lastSeq = req.seq;
    if (initReq?.root && (initReq?.file || initReq?.ref)) {
      this.openRequest(initReq, cx);
    }
    cx.timer.every(80, (cx2) => this.pollOpenRequest(cx2));
    if (this.imageWindow) cx.timer.every(1500, (cx2) => this.pollMarkdown(cx2));
  }

  async close(_cx) {
    if (!this.isOverlay || this.closed) return;
    this.closed = true;
    for (const tb of this.tabs) {
      if (tb.imgCacheAbs) unlink(tb.imgCacheAbs).catch(() => {});
      for (const d of tb.pdfDirs ?? []) rmFlatDir(d);
    }
    if (shared(this.overlayKey) === this.overlayId) setShared(this.overlayKey, null);
    closeOverlay(this.overlayId);
  }

  pollOpenRequest(cx) {
    const req = shared(this.requestKey);
    if (req?.seq && req.seq !== this.lastSeq && req.root && (req.file || req.ref)) {
      this.lastSeq = req.seq;
      this.openRequest(req, cx);
    }
    // An image window owns a cached snapshot until the user dismisses it.
    if (this.imageWindow) return;
    const del = shared("ide.editor.deletedFiles");
    if (del?.seq && del.seq !== this.lastDeletedSeq) {
      this.lastDeletedSeq = del.seq;
      this.closeDeletedFiles(del.paths ?? [], cx);
    }
  }

  // Files deleted in the Files pane (notifyFilesDeleted in common.js): close
  // their tabs now instead of leaving a stale view of a gone file on screen.
  closeDeletedFiles(paths, cx) {
    if (!paths?.length || !this.tabs.length) return;
    const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const dead = paths.map(norm).filter(Boolean);
    if (!dead.length) return;
    const hit = (tb) => {
      if (!tb.file || !tb.root) return false;
      const abs = norm(editorFilePath(tb));
      return dead.some((d) => abs === d || abs.startsWith(`${d}/`));
    };
    const keys = this.tabs.filter(hit).map((tb) => tb.key);
    if (!keys.length) return;
    // Close the active tab last so activating its successor doesn't briefly
    // load another tab that is itself being deleted.
    keys.sort((a, b) => (a === this.activeKey ? 1 : 0) - (b === this.activeKey ? 1 : 0));
    for (const k of keys) this.closeTab(k, cx);
  }

  tabKey(req) {
    if (req.kind === "diff") {
      return `diff:${req.on ?? "local"}:${req.root}:${req.ref || (req.untracked ? "Q" : req.staged ? "S" : "U")}:${req.file || ""}`;
    }
    if (req.kind === "image") {
      return `image:${req.on ?? "local"}:${req.root}/${req.file}`;
    }
    if (req.kind === "pdf") return `pdf:${req.on ?? "local"}:${req.root}/${req.file}`;
    if (req.kind === "markdown") return `md:${req.on ?? "local"}:${req.root}/${req.file}`;
    return `file:${req.on ?? "local"}:${req.root}/${req.file}`;
  }

  openRequest(req, cx) {
    const kind = req.kind === "diff" ? "diff" : ["image", "pdf", "markdown"].includes(req.kind) ? req.kind : "file";
    const key = this.tabKey({ ...req, kind });
    let tab = this.tabs.find((t) => t.key === key);
    if (!tab) {
      tab = {
        key,
        kind,
        title: req.title || (kind === "diff" ? `Diff: ${(req.file || req.ref || "").split("/").pop()}` : (req.file || "").split(/[\\/]/).pop()),
        file: req.file ?? null,
        staged: Boolean(req.staged),
        untracked: Boolean(req.untracked),
        ref: req.ref ?? null,
        isStash: Boolean(req.isStash),
        root: req.root,
        on: req.on ?? null,
        raw: "",
        dirty: false,
        line: req.line ?? 1,
        diffLines: [],
        diffWidth: 400,
        diffStats: { add: 0, del: 0 },
        imgRelPath: null,
        imgCacheAbs: null,
        imgWidth: 0,
        imgHeight: 0,
        imgSize: 0,
        imgZoom: null, // null = Fit to window, else number (1 = 100%)
        imgPanX: 0, // offset of the image from the canvas center (px)
        imgPanY: 0,
        sibDir: null, // folder whose images are listed in siblings
        siblings: null, // image file names in that folder, sorted
        pdfPage: 0, // 0-based page shown
        pdfPages: 0, // total page count
        pdfCache: {}, // page -> { rel, w, h } rendered PNG under appHome
        pdfDirs: [], // render output folders to delete on close
        pdfGen: 0, // bumped on forced re-render (new folder name)
        pdfSrcWin: null, // Windows path of the PDF copy (machine workspaces)
        pdfShown: null, // page currently displayed
        pdfBusy: false, // a render is in flight for this tab
        mdText: null, // markdown source text
      };
      this.tabs.push(tab);
    } else if (req.line) {
      tab.line = req.line;
    }
    this.activeKey = key;
    this.error = null;
    this.loadTab(tab, cx);
  }

  loadTab(tab, cx) {
    if (tab.kind === "diff") return this.loadDiffTab(tab, cx);
    if (tab.kind === "image") return this.loadImageTab(tab, cx);
    if (tab.kind === "pdf") return this.loadPdfTab(tab, cx);
    if (tab.kind === "markdown") return this.loadMarkdownTab(tab, cx);
    const abs = editorFilePath(tab);
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(abs, { on: tab.on });
        if (this.activeKey !== tab.key) return;
        this.code?.release();
        if (text === null) {
          this.code = null;
          this.error = `File not found: ${tab.file}`;
          cx.notify();
          return;
        }
        if (text.includes("\0")) {
          this.code = null;
          this.error = `Binary file · no text editor (${tab.file})`;
          cx.notify();
          return;
        }
        tab.raw = text;
        tab.dirty = false;
        const t = theme();
        const ext = tab.file.includes(".") ? tab.file.split(".").pop() : "txt";
        this.code = EditorState.new({
          language: LANG[ext] ?? ext,
          readonly: !this.editing,
          value: text.length > 400000 ? text.slice(0, 400000) : text,
          font_family: settings().font_family,
          font_size: 12.5,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
        });
        this.code.on?.("change", () => {
          if (this.code && tab.key === this.activeKey) {
            tab.dirty = this.code.value() !== tab.raw;
          }
        });
        if (tab.line > 1 && this.code.set_cursor) {
          this.code.set_cursor({ line: tab.line - 1, column: 0 });
        }
        this.error = null;
        cx.notify();
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  loadImageTab(tab, cx) {
    this.code?.release();
    this.code = null;
    this.error = null;
    if (tab.imgRelPath) {
      this.loadingImage = false;
      cx.notify();
      return;
    }
    this.reloadImageTab(tab, cx);
  }

  reloadImageTab(tab, cx) {
    this.code?.release();
    this.code = null;
    this.error = null;
    this.loadingImage = true;
    cx.notify();
    const prevCache = tab.imgCacheAbs;
    const seq = ++this.imgSeq;
    const ext = (String(tab.file || "").split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
    const relDir = "cache/img-preview";
    const relPath = `${relDir}/${shortHash(tab.key)}-${seq}.${ext}`;
    const homeRoot = String(appHome() || "").replace(/[\\/]+$/, "");
    const winSep = win()?.platform === "windows" ? "\\" : "/";
    const cacheDirAbs = `${homeRoot}${winSep}cache${winSep}img-preview`;
    const cacheAbs = `${cacheDirAbs}${winSep}${shortHash(tab.key)}-${seq}.${ext}`;
    const srcSep = !tab.on && win()?.platform === "windows" ? "\\" : "/";
    const isAbs = tab.file?.startsWith("/") || /^[A-Za-z]:[\\/]/.test(tab.file || "");
    const absPath = isAbs ? tab.file : `${String(tab.root || "").replace(/[\\/]+$/, "")}${srcSep}${tab.file}`;

    cx.spawn(async (cx2) => {
      try {
        let meta = null;
        if (tab.on !== null || win()?.platform !== "windows") {
          const r = await exec("python3", ["-c", IMG_LOAD_PY, absPath, cacheAbs], { on: tab.on, timeout: 10000 });
          if (r.code !== 0 || !r.stdout) throw new Error(r.stderr?.trim() || `Cannot read image: ${tab.file}`);
          meta = JSON.parse(r.stdout);
          if (meta.tooLarge) throw new Error(`Image too large (${formatBytes(meta.size)}, limit ${meta.limit || "25 MB"})`);
          if (!meta.direct) {
            await mkdir(cacheDirAbs, { recursive: true });
            await writeFile(cacheAbs, Buffer.from(meta.b64, "base64"));
          }
        } else {
          const r = await exec("node", ["-e", IMG_LOAD_NODE, absPath, cacheAbs], { on: null, timeout: 10000 });
          if (r.code !== 0 || !r.stdout) throw new Error(r.stderr?.trim() || `Cannot read image: ${tab.file}`);
          meta = JSON.parse(r.stdout);
          if (meta.tooLarge) throw new Error(`Image too large (${formatBytes(meta.size)}, limit 25 MB)`);
        }
        if (prevCache && prevCache !== cacheAbs) unlink(prevCache).catch(() => {});
        tab.imgRelPath = relPath;
        tab.imgCacheAbs = cacheAbs;
        tab.imgWidth = Number(meta.width) || 0;
        tab.imgHeight = Number(meta.height) || 0;
        tab.imgSize = Number(meta.size) || 0;
        const imgDir = this.imgSourceDir(tab);
        if (tab.sibDir !== imgDir) this.listSiblingImages(tab, imgDir, cx2);
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loadingImage = false;
        cx2.notify();
      }
    });
  }

  pdfWinHome() {
    return String(appHome() || "").replace(/[\\/]+$/, "");
  }

  // Local Windows path of the PDF to render. Machine workspaces are copied into the Windows preview cache first.
  async pdfSource(tab, force) {
    if (!tab.on && win()?.platform === "windows") return editorFilePath(tab);
    if (!force && tab.pdfSrcWin) return tab.pdfSrcWin;
    const isAbs = tab.file?.startsWith("/") || /^[A-Za-z]:[\\/]/.test(tab.file || "");
    const cacheWin = `${this.pdfWinHome()}\\cache\\img-preview`;
    const name = `${shortHash(tab.key)}.pdf`;
    await mkdir(cacheWin, { recursive: true });
    const r1 = await exec("wslpath", ["-u", cacheWin], { on: tab.on, timeout: 10000 });
    const cacheLinux = String(r1.stdout || "").trim();
    if (r1.code !== 0 || !cacheLinux) throw new Error("Cannot map preview cache to a machine path");
    const absSrc = isAbs ? tab.file : `${String(tab.root || "").replace(/[\\/]+$/, "")}/${tab.file}`;
    const r2 = await exec("cp", ["--", absSrc, `${cacheLinux}/${name}`], { on: tab.on, timeout: 60000 });
    if (r2.code !== 0) throw new Error(`Cannot copy PDF${r2.stderr?.trim() ? `: ${r2.stderr.trim()}` : ""}`);
    tab.pdfSrcWin = `${cacheWin}\\${name}`;
    return tab.pdfSrcWin;
  }

  // Render page..page+2 to PNG (Windows PDF engine). Renders are cached per tab; force re-copies and starts a new folder.
  renderPdf(tab, page, cx, force) {
    this.loadingImage = true;
    this.error = null;
    cx.notify();
    if (tab.pdfBusy) return;
    tab.pdfBusy = true;
    if (force) {
      tab.pdfGen = (tab.pdfGen || 0) + 1;
      tab.pdfCache = {};
      tab.pdfSrcWin = null;
    }
    const gen = tab.pdfGen || 0;
    const hash = shortHash(tab.key);
    const cacheWin = `${this.pdfWinHome()}\\cache\\img-preview`;
    const dirName = `pdf-${hash}-${gen}`;
    const outDir = `${cacheWin}\\${dirName}`;
    const scriptWin = `${cacheWin}\\pdf-render.ps1`;
    const key = tab.key;
    cx.spawn(async (cx2) => {
      try {
        const src = await this.pdfSource(tab, force);
        await mkdir(outDir, { recursive: true });
        await writeFile(scriptWin, PDF_RENDER_PS);
        if (!tab.pdfDirs.includes(outDir)) tab.pdfDirs.push(outDir);
        const r = await exec(
          "powershell",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptWin, "-Src", src, "-OutDir", outDir, "-Page", String(page), "-Count", "3", "-Width", "1600"],
          { timeout: 60000 },
        );
        if (r.code !== 0 || !r.stdout) throw new Error(r.stderr?.trim() || `exit ${r.code}`);
        const j = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop());
        const list = Array.isArray(j.renders) ? j.renders : [j.renders];
        tab.pdfPages = Number(j.pages) || 0;
        for (const it of list) {
          if (!it) continue;
          tab.pdfCache[it.page] = { rel: `cache/img-preview/${dirName}/page-${it.page}.png`, w: Number(it.w) || 1, h: Number(it.h) || 1 };
        }
        if (force) {
          // Drop folders from earlier generations now that the new one is complete.
          const old = tab.pdfDirs.filter((d) => d !== outDir);
          tab.pdfDirs = tab.pdfDirs.filter((d) => d === outDir);
          for (const d of old) rmFlatDir(d);
        }
        if (this.activeKey === key) this.showPdfPage(tab, page, cx2);
      } catch (e) {
        if (this.activeKey === key) {
          this.error = `Cannot render PDF (${String(e?.message ?? e)}) — open it externally with the ↗ button`;
        }
      } finally {
        tab.pdfBusy = false;
        if (this.activeKey === key) this.loadingImage = false;
        cx2.notify();
      }
    });
  }

  loadPdfTab(tab, cx) {
    this.code?.release();
    this.code = null;
    this.error = null;
    if (tab.pdfCache[tab.pdfPage]) return this.showPdfPage(tab, tab.pdfPage, cx);
    this.renderPdf(tab, tab.pdfPage, cx, false);
  }

  // Show a rendered page through the image canvas (no re-render).
  showPdfPage(tab, page, cx) {
    const c = tab.pdfCache[page];
    if (!c) {
      this.error = `Page ${page + 1} is not available`;
      this.loadingImage = false;
      cx.notify();
      return;
    }
    if (tab.pdfShown !== page) {
      tab.imgZoom = null;
      tab.imgPanX = 0;
      tab.imgPanY = 0;
    }
    tab.imgRelPath = c.rel;
    tab.imgCacheAbs = null;
    tab.imgWidth = 1600;
    tab.imgHeight = Math.round((1600 * c.h) / c.w);
    tab.pdfPage = page;
    tab.pdfShown = page;
    this.loadingImage = false;
    cx.notify();
  }

  gotoPdfPage(tab, p, cx) {
    if (!tab.pdfPages || this.loadingImage) return;
    const page = Math.max(0, Math.min(tab.pdfPages - 1, p));
    if (page === tab.pdfPage && tab.pdfShown === page) return;
    tab.pdfPage = page;
    if (tab.pdfCache[page]) return this.showPdfPage(tab, page, cx);
    this.renderPdf(tab, page, cx, false);
  }

  // Open the PDF in its default app (Windows Explorer).
  openPdfExternal(tab, cx) {
    const p = !tab.on && win()?.platform === "windows" ? editorFilePath(tab) : tab.pdfSrcWin;
    if (!p) return;
    cx.spawn(async () => {
      try {
        await exec("explorer.exe", [p], {});
      } catch (_e) {
        // Explorer often exits non-zero even when the file opened.
      }
    });
  }

  loadMarkdownTab(tab, cx) {
    this.code?.release();
    this.code = null;
    this.error = null;
    cx.spawn(async (cx2) => {
      try {
        const text = await readTextFile(editorFilePath(tab), { on: tab.on });
        if (this.activeKey !== tab.key) return;
        if (text === null) {
          tab.mdText = null;
          this.error = `File not found: ${tab.file}`;
        } else {
          tab.mdText = text;
          this.error = null;
        }
      } catch (e) {
        if (this.activeKey === tab.key) this.error = String(e?.message ?? e);
      } finally {
        cx2.notify();
      }
    });
  }

  // Live reload: re-read the shown markdown file when its text changes on disk.
  pollMarkdown(cx) {
    const tab = this.tabs.find((t) => t.key === this.activeKey);
    if (!tab || tab.kind !== "markdown" || this.mdReading) return;
    this.mdReading = true;
    cx.spawn(async (cx2) => {
      try {
        const text = await readTextFile(editorFilePath(tab), { on: tab.on });
        if (text !== null && text !== tab.mdText && this.activeKey === tab.key) {
          tab.mdText = text;
          cx2.notify();
        }
      } catch (_e) {
        // Ignore transient read errors; the next tick retries.
      } finally {
        this.mdReading = false;
      }
    });
  }

  // Folder that holds the source image (absolute path minus its last segment).
  imgSourceDir(tab) {
    const srcSep = !tab.on && win()?.platform === "windows" ? "\\" : "/";
    const isAbs = tab.file?.startsWith("/") || /^[A-Za-z]:[\\/]/.test(tab.file || "");
    const abs = isAbs ? tab.file : `${String(tab.root || "").replace(/[\\/]+$/, "")}${srcSep}${tab.file}`;
    const idx = Math.max(abs.lastIndexOf("/"), abs.lastIndexOf("\\"));
    if (idx <= 0 || (idx === 2 && abs[1] === ":")) return abs.slice(0, idx + 1);
    return abs.slice(0, idx);
  }

  // Canvas size and fit scale for an image tab (shared by render, wheel, keys, buttons).
  imgGeom(tab, cx) {
    const vpW = cx?.viewport_size?.()?.width ?? 1600;
    const vpH = cx?.viewport_size?.()?.height ?? 900;
    const bw = Math.max(1, this.imgBoxW > 80 ? this.imgBoxW : Math.round(vpW * 0.72) - 16);
    const bh = Math.max(1, this.imgBoxH > 80 ? this.imgBoxH : Math.round(vpH * 0.80) - 70);
    const iw = tab.imgWidth || 400;
    const ih = tab.imgHeight || 300;
    const maxFit = String(tab.file || "").toLowerCase().endsWith(".svg") && iw < 128 && ih < 128 ? 6 : 1;
    const fit = Math.max(0.01, Math.min(maxFit, bw / iw, bh / ih));
    return { bw, bh, iw, ih, fit };
  }

  // Set the zoom to newScale while keeping the point (mx, my) — an offset from the canvas center — fixed.
  imgZoomTo(tab, newScale, mx, my, fit) {
    const r = newScale / (tab.imgZoom ?? fit);
    tab.imgPanX = mx - (mx - (tab.imgPanX || 0)) * r;
    tab.imgPanY = my - (my - (tab.imgPanY || 0)) * r;
    tab.imgZoom = newScale;
  }

  // Two checkerboard SVG tiles, written once per window open into the preview cache.
  writeCheckerTiles(cx) {
    const homeRoot = String(appHome() || "").replace(/[\\/]+$/, "");
    const winSep = win()?.platform === "windows" ? "\\" : "/";
    const dirAbs = `${homeRoot}${winSep}cache${winSep}img-preview`;
    cx.spawn(async (cx2) => {
      try {
        await mkdir(dirAbs, { recursive: true });
        await writeFile(`${dirAbs}${winSep}${CHECKER_FILES.dark}`, checkerSvg("#2b2b2b", "#3a3a3a"));
        await writeFile(`${dirAbs}${winSep}${CHECKER_FILES.light}`, checkerSvg("#ffffff", "#dedede"));
        this.checkerReady = true;
      } catch (_e) {
        this.checkerReady = false;
      } finally {
        cx2.notify();
      }
    });
  }

  // List the image files next to the current image (for ← / →).
  async listSiblingImages(tab, dir, cx) {
    tab.sibDir = dir;
    let names = [];
    try {
      if (!tab.on && win()?.platform === "windows") {
        const r = await exec("node", ["-e", "console.log(JSON.stringify(require('fs').readdirSync(process.argv[1])))", dir], { on: null, timeout: 8000 });
        if (r.code !== 0 || !r.stdout) throw new Error(r.stderr || "list failed");
        names = JSON.parse(r.stdout);
      } else {
        const r = await exec("sh", ["-c", 'ls -1A -- "$1"', "ls", dir], { on: tab.on, timeout: 8000 });
        if (r.code !== 0) throw new Error(r.stderr || "list failed");
        names = String(r.stdout || "").split("\n").map((n) => n.replace(/\r$/, ""));
      }
      names = names
        .map(String)
        .filter((n) => IMG_RE.test(n))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
    } catch (_e) {
      names = [];
    }
    if (tab.sibDir !== dir) return;
    tab.siblings = names;
    cx?.notify?.();
  }

  // Move to the previous/next image in the same folder (wraps around).
  stepImage(tab, delta, cx) {
    const list = tab.siblings;
    if (!list || list.length < 2 || !tab.file) return;
    const sepIdx = Math.max(tab.file.lastIndexOf("/"), tab.file.lastIndexOf("\\"));
    const cur = tab.file.slice(sepIdx + 1);
    const n = list.length;
    const idx = list.indexOf(cur);
    const next = list[((((idx < 0 ? 0 : idx) + delta) % n) + n) % n];
    const file = `${tab.file.slice(0, sepIdx + 1)}${next}`;
    const key = this.tabKey({ ...tab, kind: "image", file });
    const other = this.tabs.find((tb) => tb.key === key);
    if (other) {
      this.activeKey = key;
      this.loadTab(other, cx);
      return;
    }
    if (tab.imgCacheAbs) unlink(tab.imgCacheAbs).catch(() => {});
    tab.imgCacheAbs = null;
    tab.file = file;
    tab.title = next;
    tab.key = key;
    this.activeKey = key;
    tab.imgRelPath = null;
    tab.imgZoom = null;
    tab.imgPanX = 0;
    tab.imgPanY = 0;
    this.reloadImageTab(tab, cx);
  }

  cycleImgBg(cx) {
    const i = IMG_BG_MODES.indexOf(this.imgBg);
    this.imgBg = IMG_BG_MODES[(i + 1) % IMG_BG_MODES.length];
    saveImgBg(this.imgBg);
    cx.notify();
  }

  loadDiffTab(tab, cx) {
    this.code?.release();
    this.code = null;
    this.error = null;
    if (!tab.diffLines?.length) this.loadingDiff = true;
    cx.notify();
    const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
    cx.spawn(async (cx) => {
      try {
        let rawLines = [];
        if (tab.ref) {
          const args = tab.isStash
            ? ["stash", "show", "-p", "--no-color", tab.ref]
            : ["show", "--no-color", tab.ref];
          const r = await exec("git", [...READ, ...args], { cwd: tab.root, on: tab.on });
          if (r.code !== 0 && r.stderr) throw new Error(r.stderr.trim());
          rawLines = (r.stdout ?? "").split("\n").slice(0, 4000);
        } else if (tab.untracked && tab.file) {
          const sep = !tab.on && win()?.platform === "windows" ? "\\" : "/";
          const text = await readTextFile(`${tab.root}${sep}${tab.file}`, { on: tab.on });
          if (text === null) throw new Error(`File not found: ${tab.file}`);
          if (text.includes("\0")) {
            rawLines = ["Binary file (untracked)"];
          } else {
            const fileLines = text.split("\n");
            rawLines = [`@@ -0,0 +1,${fileLines.length} @@ ${tab.file} (untracked)`];
            for (const l of fileLines.slice(0, 4000)) rawLines.push(`+${l}`);
          }
        } else if (tab.file) {
          const args = tab.staged
            ? ["diff", "--cached", "--no-color", "--", tab.file]
            : ["diff", "--no-color", "--", tab.file];
          const r = await exec("git", [...READ, ...args], { cwd: tab.root, on: tab.on });
          if (r.code !== 0 && r.stderr) throw new Error(r.stderr.trim());
          rawLines = (r.stdout ?? "").split("\n").slice(0, 4000);
          if (!rawLines.some(Boolean)) {
            const altArgs = tab.staged
              ? ["diff", "--no-color", "--", tab.file]
              : ["diff", "--cached", "--no-color", "--", tab.file];
            const r2 = await exec("git", [...READ, ...altArgs], { cwd: tab.root, on: tab.on });
            if ((r2.stdout ?? "").trim()) rawLines = r2.stdout.split("\n").slice(0, 4000);
          }
        }
        if (this.activeKey !== tab.key) return;
        const cleanLines = rawLines.map((l) => l.replace(/\r$/, ""));
        const rows = diffRows(cleanLines);
        let curPath = tab.file || "";
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          if (row.kind === "file") curPath = row.filePath;
          row.idx = i;
          row.path = curPath;
        }
        let add = 0, del = 0;
        for (const r of rows) {
          if (r.kind === "+") add++;
          else if (r.kind === "-") del++;
        }
        tab.diffLines = rows;
        tab.reviewSel = null;
        tab.diffStats = { add, del };
        tab.diffWidth = Math.max(400, ...rows.map((row) => (row.text.length + 1) * 7.5 + 84));
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loadingDiff = false;
        cx.notify();
      }
    });
  }

  // Range text for a review comment, e.g. "12-15", "12", "old 12-15". null if nothing to anchor.
  reviewRangeLabel(lines) {
    const nums = lines.filter((l) => l.kind !== "-").map((l) => l.number).filter((n) => n != null);
    if (nums.length) {
      const lo = Math.min(...nums), hi = Math.max(...nums);
      return lo === hi ? `${lo}` : `${lo}-${hi}`;
    }
    const olds = lines.map((l) => l.number).filter((n) => n != null);
    if (!olds.length) return null;
    const lo = Math.min(...olds), hi = Math.max(...olds);
    return lo === hi ? `old ${lo}` : `old ${lo}-${hi}`;
  }

  selectReviewRow(tab, row, extend, cx) {
    if (extend && tab.reviewSel && tab.reviewSel.path === row.path) {
      const a = tab.reviewSel.anchor;
      tab.reviewSel = { path: row.path, anchor: a, from: Math.min(a, row.idx), to: Math.max(a, row.idx) };
    } else {
      tab.reviewSel = { path: row.path, anchor: row.idx, from: row.idx, to: row.idx };
    }
    this.reviewInput.focus();
    cx.notify();
  }

  addReviewComment(cx) {
    const tab = this.tabs.find((tb) => tb.key === this.activeKey);
    const sel = tab?.reviewSel;
    const text = (this.reviewInput.value() ?? "").trim();
    if (!tab || !sel || !text) return;
    const lines = (tab.diffLines ?? [])
      .filter((r) => r.path === sel.path && r.idx >= sel.from && r.idx <= sel.to && (r.kind === "+" || r.kind === "-" || r.kind === " "))
      .map((r) => ({ kind: r.kind, number: r.number, text: r.text }));
    const range = this.reviewRangeLabel(lines);
    if (!range) return;
    tab.reviewComments ??= [];
    tab.reviewComments.push({ path: sel.path, from: sel.from, to: sel.to, range, lines, text });
    tab.reviewSel = null;
    this.reviewInput.set_value("");
    cx.notify();
  }

  async sendReviewToAgent(cx) {
    const tab = this.tabs.find((tb) => tb.key === this.activeKey);
    const list = tab?.reviewComments ?? [];
    if (!list.length) return;
    const tabLabel = tab.ref
      ? "commit " + tab.ref
      : `${tab.file} (${tab.untracked ? "untracked" : tab.staged ? "staged" : "working tree"})`;
    const parts = list.map((c, i) => {
      const body = c.lines.map((l) => l.kind + l.text).join("\n");
      return `${i + 1}. ${c.path}:${c.range}\n\`\`\`diff\n${body}\n\`\`\`\nComment: ${c.text}`;
    });
    const msg = `Please address these review comments on the diff (${tabLabel}):\n\n` + parts.join("\n\n") + "\n";
    const ok = await pasteTextToAgent(msg, `${list.length} review comment(s)`, cx);
    if (ok) tab.reviewComments = [];
    cx.notify();
  }

  closeTab(key, cx) {
    const idx = this.tabs.findIndex((t) => t.key === key);
    if (idx < 0) return;
    const [removed] = this.tabs.splice(idx, 1);
    if (removed?.imgCacheAbs) unlink(removed.imgCacheAbs).catch(() => {});
    for (const d of removed?.pdfDirs ?? []) rmFlatDir(d);
    if (this.tabs.length === 0) {
      this.code?.release();
      this.code = null;
      this.activeKey = null;
      if (this.isOverlay) this.close(cx);
      else run("pane.close");
      return;
    }
    if (this.activeKey === key) {
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
      this.activeKey = next.key;
      if (next.kind === "file" && next.file && next.root) {
        publishActiveFile(next.file, next.root, next.on ?? null);
      }
      this.loadTab(next, cx);
    } else {
      cx.notify();
    }
  }

  saveActive(cx) {
    const tab = this.tabs.find((t) => t.key === this.activeKey);
    if (!tab || !this.code || !this.editing) return;
    const next = this.code.value();
    const abs = editorFilePath(tab);
    cx.spawn(async (cx) => {
      try {
        await saveText(abs, next, tab.raw, tab.on);
        tab.raw = next;
        tab.dirty = false;
        notify({ title: "Saved", body: tab.file, level: "success" });
        cx.notify();
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  toggleMode(cx) {
    this.editing = !this.editing;
    const tab = this.tabs.find((t) => t.key === this.activeKey);
    if (tab) this.loadTab(tab, cx);
    else cx.notify();
  }

  openLineHistory(cx) {
    const now = Date.now();
    if (this._lastHistoryAt && now - this._lastHistoryAt < 800) return; // guard a double key-down
    this._lastHistoryAt = now;
    const tab = this.tabs.find((tb) => tb.key === this.activeKey);
    if (!tab || !tab.file || tab.kind !== "file" || !this.code) return;
    const range = this.code.selected_range?.();
    const text = this.code.value();
    if (!range) return;
    const lineAt = (off) => text.slice(0, Math.max(0, Math.min(off, text.length))).split("\n").length;
    let start = lineAt(range.start);
    let end = lineAt(range.end);
    // A selection ending at column 0 of the next line excludes that line.
    if (range.end > range.start && range.end <= text.length && text[range.end - 1] === "\n") end -= 1;
    if (end < start) [start, end] = [end, start];
    if (start < 1) start = 1;
    if (end < start) end = start;
    // The popup reads this shared request (mod.json places it top-centre);
    // while it is already open a new seq refreshes it in place.
    setShared("ide.glh.request", {
      root: tab.root,
      file: tab.file,
      on: tab.on ?? null,
      start,
      end,
      title: tab.title || tab.file.split("/").pop(),
      seq: (shared("ide.glh.request")?.seq ?? 0) + 1,
    });
    if (!shared("ide.glh.open")) run("mod.open", { name: "git-line-history" });
  }

  render(cx) {
    const t = theme();
    const active = this.tabs.find((tb) => tb.key === this.activeKey);
    const isDiff = active?.kind === "diff";
    const isImage = active?.kind === "image";
    const isPdf = active?.kind === "pdf";
    const isMd = active?.kind === "markdown";
    const isVisual = isImage || isPdf; // zoomable canvas (image and rendered PDF pages)
    const vpH = cx?.viewport_size?.()?.height ?? 900;
    const overlayH = Math.max(460, Math.round(vpH * 0.88) - 12);

    // Buttons and keys zoom around the canvas center.
    const stepImgZoom = (factor, cx2) => {
      if (!active || !isVisual) return;
      const g = this.imgGeom(active, cx2);
      const cur = active.imgZoom ?? g.fit;
      this.imgZoomTo(active, clampImgScale(cur * factor, g.fit), 0, 0, g.fit);
      cx2.notify();
    };

    const btn = (id, label, accent, onClick) =>
      div()
        .id(id)
        .px(8)
        .py(3)
        .rounded(5)
        .text_size(11.5)
        .cursor_pointer()
        .when(accent, (el) => el.bg(t.accent).text_color("#ffffff").font_semibold())
        .when(!accent, (el) => el.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click(onClick)
        .child(label);

    return v_flex()
      .id("ide-editor-pane")
      .track_focus(this.handle)
      .w_full()
      .when(this.isOverlay && !this.imageWindow, (el) => el.h(overlayH))
      .when(!this.isOverlay || this.imageWindow, (el) => el.size_full().min_h(0))
      .when(this.imageWindow, (el) => el
        .on_mouse_down_out((_e, cx) => this.close(cx))
        .on_mouse_down("left", (e, cx) => {
          this.handle.focus();
          if ((e?.local_position?.y ?? 0) > 34) cx.stop_propagation();
        }))
      .bg(t.background)
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (isDiff && e.key === "escape" && active?.reviewSel) {
          active.reviewSel = null;
          cx.notify();
          cx.stop_propagation();
        } else if (this.isOverlay && e.key === "escape") {
          this.close(cx);
          cx.stop_propagation();
        } else if (isVisual && (e.key === "=" || e.key === "+")) {
          stepImgZoom(1.25, cx);
          cx.stop_propagation();
        } else if (isVisual && (e.key === "-" || e.key === "_")) {
          stepImgZoom(0.8, cx);
          cx.stop_propagation();
        } else if (isVisual && e.key === "0") {
          active.imgZoom = null;
          active.imgPanX = 0;
          active.imgPanY = 0;
          cx.notify();
          cx.stop_propagation();
        } else if (isVisual && e.key === "1") {
          active.imgZoom = 1;
          active.imgPanX = 0;
          active.imgPanY = 0;
          cx.notify();
          cx.stop_propagation();
        } else if (isImage && (e.key === "left" || e.key === "pageup")) {
          this.stepImage(active, -1, cx);
          cx.stop_propagation();
        } else if (isImage && (e.key === "right" || e.key === "pagedown")) {
          this.stepImage(active, 1, cx);
          cx.stop_propagation();
        } else if (isPdf && (e.key === "left" || e.key === "pageup")) {
          this.gotoPdfPage(active, (active.pdfPage || 0) - 1, cx);
          cx.stop_propagation();
        } else if (isPdf && (e.key === "right" || e.key === "pagedown")) {
          this.gotoPdfPage(active, (active.pdfPage || 0) + 1, cx);
          cx.stop_propagation();
        } else if (isImage && e.key === "b") {
          this.cycleImgBg(cx);
          cx.stop_propagation();
        } else if (e.key === "s" && e.modifiers.control && !isDiff && !isVisual && !isMd) {
          this.saveActive(cx);
          cx.stop_propagation();
        } else if (e.key === "o" && e.modifiers.control && e.modifiers.alt && !isDiff && !isVisual && !isMd) {
          this.openLineHistory(cx);
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .h(34)
          .flex_none()
          .px(8)
          .gap(4)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(4)
              .overflow_hidden()
              .children(
                this.tabs.map((tb, idx) => {
                  const isAct = tb.key === this.activeKey;
                  const label = tb.title || (tb.file ? tb.file.split("/").pop() : tb.ref || "Untitled");
                  return h_flex()
                    .id(`ed-tab-${idx}`)
                    .h(26)
                    .px(8)
                    .gap(6)
                    .items_center()
                    .rounded(6)
                    .cursor_pointer()
                    .when(isAct, (el) => el.bg(t.background).text_color(t.foreground).font_semibold())
                    .when(!isAct, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .on_click((_e, cx) => {
                      this.activeKey = tb.key;
                      if (tb.kind === "file" && tb.file && tb.root) {
                        publishActiveFile(tb.file, tb.root, tb.on ?? null);
                      }
                      this.loadTab(tb, cx);
                    })
                    .when(tb.kind === "diff", (el) => el.child(div().text_size(10.5).text_color(t.accent).child("±")))
                    .when(tb.kind === "image", (el) => el.child(div().text_size(10.5).text_color(t.ansi1).child("▣")))
                    .when(tb.kind === "pdf", (el) => el.child(div().text_size(10.5).text_color(t.ansi1).child("▤")))
                    .when(tb.kind === "markdown", (el) => el.child(div().text_size(10.5).text_color(t.accent).child("¶")))
                    .child(div().max_w(180).truncate().text_size(12).child((tb.dirty ? "● " : "") + label))
                    .child(
                      div()
                        .id(`ed-close-${idx}`)
                        .px(3)
                        .rounded(4)
                        .text_size(11)
                        .text_color(t.dim)
                        .hover((s) => s.bg(t.raised).text_color(t.foreground))
                        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                        .on_click((_e, cx) => this.closeTab(tb.key, cx))
                        .child("×"),
                    );
                }),
              ),
          )
          .when(Boolean(active?.on), (el) =>
            el.child(div().px(6).py(2).rounded(4).bg(t.hover).text_size(10.5).text_color(t.muted).child(active.on)),
          )
          .when(Boolean(active && isDiff), (el) =>
            el
              .child(btn("ed-wrap", this.wrapLines ? "换行: 开" : "换行: 关", false, (_e, cx) => {
                this.wrapLines = !this.wrapLines;
                cx.notify();
              }).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .when(Boolean(active.file && isImageFile(active.file)), (el2) =>
                el2.child(btn("ed-view-img", "View Image", true, (_e, cx) => {
                  openInCenterEditor({ file: active.file, root: active.root, on: active.on, line: 1, direct: true }, cx);
                }).on_mouse_down("left", (_e, cx) => cx.stop_propagation())),
              )
              .when(Boolean(active.file && !isImageFile(active.file)), (el2) =>
                el2.child(btn("ed-open-src", "Edit File", true, (_e, cx) => {
                  const wasOverlay = this.isOverlay;
                  if (wasOverlay) this.close(cx);
                  openInCenterEditor({ file: active.file, root: active.root, on: active.on, line: 1, direct: !wasOverlay }, cx);
                }).on_mouse_down("left", (_e, cx) => cx.stop_propagation())),
              )
              .child(btn("ed-diff-ref", "↻ Refresh", false, (_e, cx) => this.loadDiffTab(active, cx)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())),
          )
          .when(Boolean(active && isVisual), (el) => {
            const g = this.imgGeom(active, cx);
            const pct = Math.round((active.imgZoom ?? g.fit) * 100);
            const n = active.siblings?.length ?? 0;
            const curName = String(active.file || "").split(/[\\/]/).pop();
            const idx = n > 0 ? active.siblings.indexOf(curName) : -1;
            return el
              .child(btn("ed-img-out", "−", false, (_e, cx2) => stepImgZoom(0.8, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .child(div().px(6).text_size(11.5).text_color(t.muted).child(`${pct}%`))
              .child(btn("ed-img-in", "+", false, (_e, cx2) => stepImgZoom(1.25, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .child(btn("ed-img-fit", "Fit", active.imgZoom === null, (_e, cx2) => {
                active.imgZoom = null;
                active.imgPanX = 0;
                active.imgPanY = 0;
                cx2.notify();
              }).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .child(btn("ed-img-100", "1:1", active.imgZoom === 1, (_e, cx2) => {
                active.imgZoom = 1;
                active.imgPanX = 0;
                active.imgPanY = 0;
                cx2.notify();
              }).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .child(btn("ed-img-ref", "↻", false, (_e, cx2) => (isPdf ? this.renderPdf(active, active.pdfPage || 0, cx2, true) : this.reloadImageTab(active, cx2))).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .when(isPdf, (el2) =>
                el2
                  .child(btn("ed-pdf-prev", "‹", false, (_e, cx2) => this.gotoPdfPage(active, (active.pdfPage || 0) - 1, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
                  .child(div().px(4).text_size(11.5).text_color(t.muted).child(`Page ${(active.pdfPage || 0) + 1} / ${active.pdfPages || "–"}`))
                  .child(btn("ed-pdf-next", "›", false, (_e, cx2) => this.gotoPdfPage(active, (active.pdfPage || 0) + 1, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
                  .child(btn("ed-pdf-open", "↗", false, (_e, cx2) => this.openPdfExternal(active, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())),
              )
              .when(!isPdf, (el2) =>
                el2
                  .child(btn("ed-img-prev", "‹", false, (_e, cx2) => this.stepImage(active, -1, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
                  .child(div().px(4).text_size(11.5).text_color(t.muted).child(idx >= 0 ? `${idx + 1} / ${n}` : "–"))
                  .child(btn("ed-img-next", "›", false, (_e, cx2) => this.stepImage(active, 1, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
                  .child(btn("ed-img-bg", IMG_BG_LABEL[this.imgBg] ?? "▦", false, (_e, cx2) => this.cycleImgBg(cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())),
              );
          })
          .when(Boolean(active && isMd), (el) =>
            el
              .child(btn("ed-md-ref", "↻", false, (_e, cx2) => this.loadMarkdownTab(active, cx2)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .child(btn("ed-md-edit", "Edit", true, (_e, cx2) => {
                openInCenterEditor({ file: active.file, root: active.root, on: active.on, line: 1, direct: true }, cx2);
              }).on_mouse_down("left", (_e, cx) => cx.stop_propagation())),
          )
          .when(this.isOverlay, (el) => el.child(btn("ed-esc", "Esc", false, (_e, cx) => this.close(cx)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())))
          .when(Boolean(active && !isDiff && !isVisual && !isMd), (el) =>
            el
              .child(btn("ed-mode", this.editing ? "Editing" : "Read-Only", false, (_e, cx) => this.toggleMode(cx)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
              .when(this.editing, (el2) => el2.child(btn("ed-save", "Save (Ctrl+S)", true, (_e, cx) => this.saveActive(cx)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()))),
          ),
      )
      .when(Boolean(active), (el) =>
        el.child(
          h_flex()
            .h(24)
            .flex_none()
            .px(10)
            .gap(8)
            .items_center()
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .text_size(11)
            .text_color(t.dim)
            .child(
              div()
                .flex_1()
                .truncate()
                .child(
                  isDiff
                    ? (active.ref
                        ? `${active.isStash ? "Stash" : "Commit"} ${active.ref}`
                        : `${active.file} (${active.untracked ? "Untracked" : active.staged ? "Staged" : "Working Tree"})`)
                    : isImage
                      ? active.file
                      : active.file + (active.line > 1 ? `:${active.line}` : ""),
                ),
            )
            .when(isImage && (active.imgWidth > 0 || active.imgSize > 0), (el2) => {
              const ext = (String(active.file || "").split(".").pop() || "").toUpperCase();
              const info = [
                active.imgWidth > 0 && active.imgHeight > 0 ? `${active.imgWidth} × ${active.imgHeight}` : "",
                ext,
                active.imgSize > 0 ? formatBytes(active.imgSize) : "",
              ].filter(Boolean).join(" · ");
              return el2.child(div().flex_none().text_color(t.muted).child(info));
            })
            .when(isDiff && Boolean(active.diffStats), (el2) =>
              el2
                .child(div().px(6).py(1).rounded(4).bg(t.ansi2 + "28").font_semibold().text_color(t.ansi2).child(`+${active.diffStats.add}`))
                .child(div().px(6).py(1).rounded(4).bg(t.ansi1 + "28").font_semibold().text_color(t.ansi1).child(`−${active.diffStats.del}`)),
            ),
        ),
      )
      .when(Boolean(this.error), (el) => el.child(div().p(16).text_color(t.blocked).child(this.error)))
      .when(!this.error && isDiff, (el) => {
        if (this.loadingDiff) return el.child(div().p(20).text_color(t.dim).child("Loading git diff…"));
        if (!active.diffLines?.length) return el.child(div().p(20).text_color(t.dim).child("No diff hunks for this item."));
        const vpW = cx?.viewport_size?.()?.width ?? 1600;
        const estW = this.isOverlay ? Math.round(vpW * 0.90) - 24 : Math.max(460, Math.round((vpW - 560) * 0.5));
        const effW = this.diffBoxW > 120 ? this.diffBoxW : estW;
        const maxCols = Math.max(42, Math.floor((effW - 96) / 7.6));
        const rows = this.wrapLines ? wrapDiffRows(active.diffLines, maxCols) : active.diffLines;
        const wrapRow = (row, i) => {
          const code = Boolean(row) && (row.kind === "+" || row.kind === "-" || row.kind === " ");
          const rs = active.reviewSel;
          const sel = code && rs && row.path === rs.path && row.idx >= rs.from && row.idx <= rs.to;
          const commented = code && (active.reviewComments ?? []).some((c) => c.path === row.path && row.idx >= c.from && row.idx <= c.to);
          return div()
            .relative()
            .w_full()
            .h(20)
            .when(code, (el2) => el2.cursor_pointer())
            .child(renderDiffLine(div, h_flex, row, t, { h: 20, numW: 36, prefixW: 16, gap: 8 }))
            .when(Boolean(sel), (el2) => el2.child(div().absolute().inset_0().bg(t.accent + "30")))
            .when(commented, (el2) => el2.child(div().absolute().left(0).top(0).h(20).w(3).bg(t.accent)));
        };
        // Rows of a virtual list can't carry handlers: one on_item_click per list,
        // with Shift read from the container's mouse-down (it fires before the click).
        const onDiffItemClick = (key, cx2) => {
          const row = rows[Number(key)];
          if (!row || !(row.kind === "+" || row.kind === "-" || row.kind === " ")) return;
          this.selectReviewRow(active, row, Boolean(this.diffShiftDown), cx2);
        };
        // Composer: shown while a range of code rows is selected.
        const rs = active.reviewSel;
        const selRows = rs
          ? active.diffLines.filter((r) => r.path === rs.path && r.idx >= rs.from && r.idx <= rs.to && (r.kind === "+" || r.kind === "-" || r.kind === " "))
          : [];
        const selRange = selRows.length ? this.reviewRangeLabel(selRows) : null;
        const composer = selRange
          ? h_flex()
              .h(30)
              .flex_none()
              .px(10)
              .gap(6)
              .items_center()
              .bg(t.surface)
              .border_b(1)
              .border_color(t.border)
              .child(div().flex_none().text_size(11).text_color(t.dim).child(`${rs.path || active.file}:${selRange}`))
              .child(
                div().flex_1().h(24).px(8).rounded(6).border_1().border_color(t.accent).child(Input.new(this.reviewInput).h_full().text_size(12)),
              )
              .child(btn("ed-review-add", "Add", true, (_e, cx2) => this.addReviewComment(cx2)))
              .child(btn("ed-review-cancel", "×", false, (_e, cx2) => { active.reviewSel = null; cx2.notify(); }))
          : null;
        // Comments panel: listed at the bottom of the diff area.
        const cmts = active.reviewComments ?? [];
        const panel = v_flex()
          .flex_none()
          .bg(t.surface)
          .border_b(1)
          .border_color(t.border)
          .px(10)
          .py(4)
          .child(
            div()
              .h(Math.min(140, cmts.length * 22))
              .overflow_y_scroll()
              .children(
                cmts.map((c, ci) =>
                  h_flex()
                    .h(22)
                    .items_center()
                    .gap(6)
                    .child(div().flex_1().truncate().text_size(11).child(`${c.path}:${c.range} — ${c.text}`))
                    .child(btn(`ed-review-del-${ci}`, "×", false, (_e, cx2) => { active.reviewComments.splice(ci, 1); cx2.notify(); })),
                ),
              ),
          )
          .child(
            h_flex()
              .h(28)
              .items_center()
              .gap(6)
              .pt(4)
              .child(btn("ed-review-send", `Send ${cmts.length} to Agent`, true, (_e, cx2) => cx2.spawn(async (cx3) => this.sendReviewToAgent(cx3))))
              .child(btn("ed-review-clear", "Clear", false, (_e, cx2) => { active.reviewComments = []; cx2.notify(); })),
          );
        return el.when(Boolean(composer), (el2) => el2.child(composer)).child(
          div()
            .id("ed-diff-wrap")
            .flex_1()
            .min_h(0)
            .relative()
            .on_mouse_down("left", (e) => { this.diffShiftDown = Boolean(e?.modifiers?.shift); })
            .font_family(settings().font_family ?? "JetBrains Mono")
            .text_size(12)
            .on_size_change((sz, cx2) => {
              if (sz?.width > 120 && Math.abs(sz.width - this.diffBoxW) > 10) {
                this.diffBoxW = sz.width;
                cx2.notify();
              }
            })
            .child(
              this.wrapLines
                ? v_virtual_list("ed-diff-list", rows.length, 20, (i) => String(i), (range) =>
                    rows.slice(range.start, range.end).map((row, i) => wrapRow(row, range.start + i)),
                  ).on_item_click(onDiffItemClick).size_full()
                : div()
                    .id("ed-diff-x")
                    .size_full()
                    .overflow_x_scrollbar()
                    .child(
                      div()
                        .w_full()
                        .min_w(active.diffWidth)
                        .h_full()
                        .child(
                          v_virtual_list("ed-diff-list", rows.length, 20, (i) => String(i), (range) =>
                            rows.slice(range.start, range.end).map((row, i) => wrapRow(row, range.start + i)),
                          ).on_item_click(onDiffItemClick).size_full(),
                        ),
                    ),
            )
            .child(Scrollbar.vertical("ed-diff-list").viewport_from_layout().absolute().inset_0()),
        ).when(cmts.length > 0, (el2) => el2.child(panel));
      })
      .when(!this.error && isVisual, (el) => {
        if (this.loadingImage) return el.child(div().p(20).text_color(t.dim).child(isPdf ? "Rendering PDF…" : "Loading image…"));
        if (!active.imgRelPath) return el.child(div().p(20).text_color(t.dim).child(isPdf ? "No PDF page available." : "No image preview available."));
        // PDF pages are paper: always on the light background.
        const mode = isPdf ? "light" : this.imgBg;
        const { bw, bh, iw, ih, fit } = this.imgGeom(active, cx);
        const scale = active.imgZoom ?? fit;
        const drawW = Math.max(1, Math.round(iw * scale));
        const drawH = Math.max(1, Math.round(ih * scale));
        // Pan is clamped only on axes where the image overflows the canvas; otherwise it stays centered.
        const maxX = Math.max(0, (drawW - bw) / 2);
        const maxY = Math.max(0, (drawH - bh) / 2);
        active.imgPanX = Math.max(-maxX, Math.min(maxX, active.imgPanX || 0));
        active.imgPanY = Math.max(-maxY, Math.min(maxY, active.imgPanY || 0));
        const L = Math.round((bw - drawW) / 2 + active.imgPanX);
        const T = Math.round((bh - drawH) / 2 + active.imgPanY);
        const canvasBg = mode === "checker" ? t.background : IMG_BG_COLOR[mode];
        // Checker tiles only for the part of the image box that is on screen.
        const tiles = [];
        if (mode === "checker" && this.checkerReady) {
          const file = CHECKER_FILES[isLightColor(t.background) ? "light" : "dark"];
          const x0 = Math.max(0, -L), x1 = Math.min(drawW, bw - L);
          const y0 = Math.max(0, -T), y1 = Math.min(drawH, bh - T);
          for (let j = Math.floor(y0 / 512); x1 > x0 && y1 > y0 && j * 512 < y1; j++) {
            for (let i = Math.floor(x0 / 512); i * 512 < x1; i++) {
              tiles.push(image(`cache/img-preview/${file}`).absolute().left(i * 512).top(j * 512).w(512).h(512));
            }
          }
        }
        return el.child(
          div()
            .id("ed-img-canvas")
            .flex_1()
            .min_h(0)
            .w_full()
            .relative()
            .overflow_hidden()
            .bg(canvasBg)
            .on_size_change((sz, cx2) => {
              if (sz?.width > 80 && sz?.height > 80 && (Math.abs(sz.width - this.imgBoxW) > 6 || Math.abs(sz.height - this.imgBoxH) > 6)) {
                this.imgBoxW = sz.width;
                this.imgBoxH = sz.height;
                cx2.notify();
              }
            })
            .on_mouse_down("left", (e, cx2) => {
              cx2.stop_propagation();
              this.handle.focus();
              const mx = (e.local_position?.x ?? bw / 2) - bw / 2;
              const my = (e.local_position?.y ?? bh / 2) - bh / 2;
              if (e.click_count === 2) {
                // Double-click toggles Fit <-> 100%, keeping the clicked point under the cursor.
                if (active.imgZoom === null) this.imgZoomTo(active, 1, mx, my, fit);
                else {
                  active.imgZoom = null;
                  active.imgPanX = 0;
                  active.imgPanY = 0;
                }
                this.imgDrag = null;
              } else {
                this.imgDrag = { tab: active, x: e.position.x, y: e.position.y, px: active.imgPanX, py: active.imgPanY };
              }
              cx2.notify();
            })
            .on_window_mouse_move((e, cx2) => {
              const d = this.imgDrag;
              if (!d) return;
              if (e.pressed_button !== "left") {
                this.imgDrag = null;
                return;
              }
              d.tab.imgPanX = d.px + (e.position.x - d.x);
              d.tab.imgPanY = d.py + (e.position.y - d.y);
              cx2.notify();
            })
            .on_window_mouse_up("left", () => {
              this.imgDrag = null;
            })
            .on_scroll_wheel((e, cx2) => {
              cx2.stop_propagation();
              const dy = e.delta_lines?.y ? e.delta_lines.y * 40 : (e.delta?.y ?? 0);
              if (!dy) return;
              const cur = active.imgZoom ?? fit;
              const next = clampImgScale(cur * Math.exp(dy * 0.0015), fit);
              const mx = (e.local_position?.x ?? bw / 2) - bw / 2;
              const my = (e.local_position?.y ?? bh / 2) - bh / 2;
              this.imgZoomTo(active, next, mx, my, fit);
              cx2.notify();
            })
            .child(
              div()
                .absolute()
                .left(L)
                .top(T)
                .w(drawW)
                .h(drawH)
                .overflow_hidden()
                .children(tiles)
                .child(image(active.imgRelPath).absolute().left(0).top(0).w(drawW).h(drawH)),
            ),
        );
      })
      .when(!this.error && isMd && typeof active.mdText === "string", (el) =>
        el.child(
          div()
            .relative()
            .flex_1()
            .min_h(0)
            .w_full()
            .child(
              div()
                .id("ed-md-scroll")
                .absolute()
                .inset_0()
                .overflow_y_scroll()
                .child(
                  h_flex()
                    .w_full()
                    .justify_center()
                    .child(
                      div()
                        .w_full()
                        .max_w(920)
                        .px(28)
                        .py(20)
                        .text_size(14)
                        .child(TextView.markdown(`ed-md-${shortHash(active.key)}`, active.mdText)),
                    ),
                ),
            ),
        ),
      )
      .when(!this.error && isMd && typeof active.mdText !== "string", (el) =>
        el.child(div().p(20).text_color(t.dim).child("Loading…")),
      )
      .when(!this.error && !isDiff && !isVisual && !isMd && Boolean(this.code), (el) => el.child(Editor.new(this.code).flex_1().min_h(0)))
      .when(!this.error && !isDiff && !isVisual && !isMd && !this.code, (el) =>
        el.child(div().p(20).text_color(t.dim).child(active ? "Loading file…" : "Select a file from Files / Ctrl+Q to open here.")),
      );
  }
}
