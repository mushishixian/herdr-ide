param([string]$WslDistro = "ubuntu")

$ErrorActionPreference = "Stop"
$herdrMods = "$env:USERPROFILE\.config\herdr-app\mods"
$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Deploy-Mod($name, $modJsonObj, $mainJsContent) {
  $dir = Join-Path $herdrMods $name
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $coreOld = Join-Path $dir "core.js"
  if (Test-Path $coreOld) { Remove-Item -Force $coreOld }
  if ($modJsonObj) {
    $json = $modJsonObj | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText((Join-Path $dir "mod.json"), $json, $utf8NoBom)
  }
  [System.IO.File]::WriteAllText((Join-Path $dir "main.js"), $mainJsContent, $utf8NoBom)
}

function Parse-HerdrImports($code) {
  $m = [regex]::Match($code, 'import\s+\{([^}]*)\}\s+from\s+"herdr";')
  if (-not $m.Success) { return @() }
  return $m.Groups[1].Value.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }
}

function Bundle-WithCommon($sourceRelPath) {
  $raw = [System.IO.File]::ReadAllText((Join-Path $repoRoot $sourceRelPath), $utf8NoBom)
  $commonRaw = [System.IO.File]::ReadAllText((Join-Path $repoRoot "src\common.js"), $utf8NoBom)

  $merged = [System.Collections.Generic.List[string]]::new()
  foreach ($id in (Parse-HerdrImports $raw) + (Parse-HerdrImports $commonRaw)) {
    if (-not $merged.Contains($id)) { $merged.Add($id) }
  }
  $herdrLine = "import { $($merged -join ', ') } from `"herdr`";"

  $rawNoHerdr = [regex]::Replace($raw, 'import\s+\{[^}]*\}\s+from\s+"herdr";\s*', '', 1)
  $commonBody = ([regex]::Replace($commonRaw, '^import\s+\{[^}]*\}\s+from\s+"herdr";\s*', '')).Trim()

  $rx = [regex]::new('(?s)^((?:import\s+.*?;\s*\r?\n)*)')
  return $rx.Replace($rawNoHerdr, { param($m) $m.Groups[1].Value + $herdrLine + "`n`n" + $commonBody + "`n`n" }, 1)
}

function Inline-DefaultMode($rawCode, $defaultPropsObjLiteral) {
  $replaced = $rawCode -replace "export default class (\w+) extends View", 'class $1 extends View'
  $cls = ([regex]::Match($rawCode, "export default class (\w+) extends View")).Groups[1].Value
  return @"
$replaced

export default class ModEntry extends $cls {
  init(p, cx) {
    super.init({ ...$defaultPropsObjLiteral, ...(p ?? {}) }, cx);
  }
}
"@
}

function Inline-ForcedMode($rawCode, $forcedPropsObjLiteral) {
  $replaced = $rawCode -replace "export default class (\w+) extends View", 'class $1 extends View'
  $cls = ([regex]::Match($rawCode, "export default class (\w+) extends View")).Groups[1].Value
  return @"
$replaced

export default class ModEntry extends $cls {
  init(p, cx) {
    super.init({ ...(p ?? {}), ...$forcedPropsObjLiteral }, cx);
  }
}
"@
}

# 1. Git Branch Popups (Switch / Merge / Rename / New)
$branchRaw = Bundle-WithCommon "src\core.js"
$branchModes = @(
  @{ name = "git-branch"; mode = "switch"; title = "Git Branch";    height = 0.72; defaultOnly = $true },
  @{ name = "git-merge";  mode = "merge";  title = "Merge Branch";  height = 0.72; defaultOnly = $false },
  @{ name = "git-rename"; mode = "rename"; title = "Rename Branch"; height = 0.45; defaultOnly = $false },
  @{ name = "git-new";    mode = "new";    title = "New Branch";    height = 0.45; defaultOnly = $false }
)
foreach ($m in $branchModes) {
  $code = if ($m.defaultOnly) {
    Inline-DefaultMode $branchRaw "{ mode: `"$($m.mode)`" }"
  } else {
    Inline-ForcedMode $branchRaw "{ mode: `"$($m.mode)`" }"
  }
  Deploy-Mod $m.name @{
    place = "none"; title = $m.title
    overlay = @{ kind = "window"; key = $m.name; width = 540; height = $m.height }
  } $code
}

# 2. Git Quick Actions (Pull / Push / Undo Commit / AI Commit)
$qaRaw = Bundle-WithCommon "src\git-quick-action.js"
$actions = @(
  @{ name = "git-pull";      action = "pull";      title = "Git Pull";         width = 480; height = 140 },
  @{ name = "git-push";      action = "push";      title = "Git Push";         width = 480; height = 140 },
  @{ name = "git-sync";      action = "sync";      title = "Git Sync";         width = 480; height = 140 },
  @{ name = "git-undo";      action = "undo";      title = "Undo Commit";      width = 480; height = 140 },
  @{ name = "git-ai-commit"; action = "ai-commit"; title = "AI Commit";       width = 660; height = 480 },
  @{ name = "git-ai-sync";   action = "ai-sync";   title = "AI Commit & Sync"; width = 660; height = 480 },
  @{ name = "git-ai-log";    action = "ai-log";    title = "AI Commit Log";   width = 660; height = 480 }
)
foreach ($a in $actions) {
  $code = Inline-ForcedMode $qaRaw "{ action: `"$($a.action)`" }"
  Deploy-Mod $a.name @{
    place = "none"; title = $a.title
    overlay = @{ kind = "window"; key = $a.name; width = $a.width; height = $a.height }
  } $code
}

# 3. 3-Way Merge Editor
$meCode = Bundle-WithCommon "src\merge-editor.js"
Deploy-Mod "merge-editor" @{
  place = "none"; title = "3-Way Merge Editor"
  overlay = @{ kind = "popup"; at = "top"; offset = 24; width = 0.76; height = 0.90 }
} $meCode

# 4. Search / Navigation Popups (Quick Open / Content Search / Replace / Symbol Search)
$spRaw = Bundle-WithCommon "src\search-popups.js"
$searches = @(
  @{ name = "quick-open";     mode = "files";   title = "Quick Open" },
  @{ name = "content-search"; mode = "search";  title = "Search in Files" },
  @{ name = "replace-popup";  mode = "replace"; title = "Replace in Files" },
  @{ name = "symbol-search";  mode = "symbols"; title = "Go to Symbol" }
)
foreach ($s in $searches) {
  $code = Inline-ForcedMode $spRaw "{ mode: `"$($s.mode)`" }"
  Deploy-Mod $s.name @{
    place = "none"; title = $s.title
    overlay = @{ kind = "popup"; at = "top"; offset = 32; width = 940; height = 0.80 }
  } $code
}

# 5. Unified IDE Sidebar (Explorer / Search / Source Control / Settings + Terminal link handler)
$sbCode = Bundle-WithCommon "src\ide-sidebar.js"
Deploy-Mod "ide-sidebar" @{
  place = "none"; title = "IDE Sidebar"
  link_handlers = @(@{ kind = "file"; pattern = ".*" })
} $sbCode
$linkCode = Bundle-WithCommon "src\ide-link.js"
[System.IO.File]::WriteAllText((Join-Path $herdrMods "ide-sidebar\link.js"), $linkCode, $utf8NoBom)

# 6. Center File Editor Pane (Built-in fallback & center Diff viewer)
$edCode = Bundle-WithCommon "src\ide-editor.js"
Deploy-Mod "ide-editor" @{
  place = "none"; title = "Editor"
} $edCode

$floatHeader = [System.IO.File]::ReadAllText((Join-Path $repoRoot "src\ide-floating-header.js"), $utf8NoBom)
Deploy-Mod "ide-floating-header" @{ place = "none"; title = "Floating Editor" } $floatHeader

# 7. Context Menu Popup for Files & Git
$menuCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "src\ide-menu.js"), $utf8NoBom)
Deploy-Mod "ide-menu" @{
  place = "none"; title = "Menu"
} $menuCode

# 7b. Terminal right-click menu (layout root "terminal_menu"): Fresh items + herdr pane items
$tmCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "src\ide-term-menu.js"), $utf8NoBom)
Deploy-Mod "ide-term-menu" @{
  place = "none"; title = "Terminal Menu"
  overlay = @{ width = 260; height = 520 }
} $tmCode

# 8. Top bar for terminals-git layout & larger Toast notifications
$tbCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "src\terminals-bar-git.js"), $utf8NoBom)
Deploy-Mod "terminals-bar-git" $null $tbCode

$toastCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "src\ide-toast.js"), $utf8NoBom)
Deploy-Mod "ide-toast" @{ place = "none" } $toastCode
# Keep the Windows toast identity and herdr-toast:// click handler registered.
try { & (Join-Path $repoRoot "register-toast-aumid.ps1") | Out-Null } catch { Write-Warning "Toast activation registration failed: $_" }

# Startup splash (full-window loading screen; opened by terminals-bar-git / git-status at startup)
$splashCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "src\startup-splash.js"), $utf8NoBom)
Deploy-Mod "startup-splash" @{ place = "none"; title = "Startup"; overlay = @{ kind = "dialog"; modal = $true; frame = "none"; width = 1; height = 1 } } $splashCode

# Git history popups: selected-line history (opened by ide-editor Ctrl+Alt+O or
# relayed from Fresh via ide-sidebar) and repository commit history (Ctrl+Alt+H).
$glhRaw = Bundle-WithCommon "src\git-line-history.js"
$glhLineCode = Inline-ForcedMode $glhRaw '{ mode: "line" }'
Deploy-Mod "git-line-history" @{
  place = "none"; title = "Line History"
  overlay = @{ kind = "popup"; at = "top"; offset = 24; width = 0.90; height = 0.88 }
} $glhLineCode

$glhRepoCode = Inline-ForcedMode $glhRaw '{ mode: "repo" }'
Deploy-Mod "git-history" @{
  place = "none"; title = "Commit History"
  overlay = @{ kind = "popup"; at = "top"; offset = 24; width = 0.90; height = 0.88 }
} $glhRepoCode

# Recent-files list popup (ide-sidebar opens it on ctrl-tab)
$rcCode = Bundle-WithCommon "src\ide-recent.js"
Deploy-Mod "ide-recent" @{
  place = "none"; title = "Recent Files"
  overlay = @{ kind = "popup"; at = "top"; offset = 32; width = 560; height = 420 }
} $rcCode

# Open-file-on-screen picker (terminal menu / Ctrl+Alt+F)
$sfCode = Bundle-WithCommon "src\screen-files.js"
Deploy-Mod "screen-files" @{
  place = "none"; title = "Open File on Screen"
  overlay = @{ kind = "window"; key = "screen-files"; width = 620; height = 460 }
} $sfCode

# Space/session switcher popup (Ctrl+Alt+E)
$ssCode = Bundle-WithCommon "src\space-session.js"
Deploy-Mod "space-session" @{
  place = "none"; title = "Switch Space / Session"
  overlay = @{ kind = "popup"; at = "top"; offset = 32; width = 560; height = 720 }
} $ssCode

# 9. Git status bar (embedded by layoutside.json; mod.json keeps it from docking on its own)
$gsCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "mods\git-status\main.js"), $utf8NoBom)
Deploy-Mod "git-status" @{ place = "none"; title = "Git Status" } $gsCode

# 10. Spaces rail (hand-written mod: agent status probing lives here)
$spCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "assets\spaces-ide\main.js"), $utf8NoBom)
Deploy-Mod "spaces-ide" $null $spCode

# 11. Pane header with a per-agent icon (replaces the shipped terminals-pane)
$phCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "mods\ide-pane-header\main.js"), $utf8NoBom)
Deploy-Mod "ide-pane-header" @{ place = "none"; title = "Pane Header" } $phCode

# 11b. Custom Space context menu (closes a space without confirmation popup)
$smCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "mods\ide-space-menu\main.js"), $utf8NoBom)
Deploy-Mod "ide-space-menu" @{ place = "none" } $smCode

# 11c. Recent projects popup (opened from a machine row in spaces-ide)
$rpCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "mods\recent-projects\main.js"), $utf8NoBom)
Deploy-Mod "recent-projects" @{ place = "none"; title = "Recent Projects" } $rpCode

# 11d. Token usage stats popup (our own UI over local tokscale JSON; opened from topbar "用量")
$usCode = [System.IO.File]::ReadAllText((Join-Path $repoRoot "mods\usage-stats\main.js"), $utf8NoBom)
Deploy-Mod "usage-stats" @{
  place = "none"; title = "Token Usage"
  overlay = @{ kind = "popup"; at = "top"; offset = 32; width = 980; height = 0.86 }
} $usCode

# 11e. File icons (material SVG theme) -> %USERPROFILE%\.config\herdr-app\file-icons\material
$fileIconsSrc = Join-Path $repoRoot "assets\file-icons\material"
$fileIconsDst = "$env:USERPROFILE\.config\herdr-app\file-icons\material"
if (Test-Path $fileIconsSrc) {
  New-Item -ItemType Directory -Force -Path $fileIconsDst | Out-Null
  robocopy "$fileIconsSrc" "$fileIconsDst" /MIR /NJH /NJS /NFL /NDL /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "file-icons copy failed" }
  $global:LASTEXITCODE = 0
  Write-Host "File icons: $fileIconsDst"
}

# 12. Layout root keys ("terminal_menu", "link_handlers") (text edit, idempotent; no JSON rewrite)
function Set-LayoutRootKey($path, $key, $jsonLiteral) {
  if (-not (Test-Path $path)) { return }
  $text = [System.IO.File]::ReadAllText($path, $utf8NoBom)
  if ($text -match "`"$key`"\s*:") { Write-Host "$key already set: $path"; return }
  $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  $rx = [regex]'(?m)^([ \t]*)"id": "root",(?=\r?$)'
  if (-not $rx.IsMatch($text)) { Write-Warning "no root id line in $path"; return }
  $new = $rx.Replace($text, { param($m) $m.Value + $nl + $m.Groups[1].Value + "`"$key`": $jsonLiteral," }, 1)
  [System.IO.File]::WriteAllText($path, $new, $utf8NoBom)
  Write-Host "Added $key to $path"
}
$appHome = "$env:USERPROFILE\.config\herdr-app"
# herdr-app hot-reloads a changed layout file and rebuilds its panes (closing running
# terminals), so only edit layouts while the app is closed.
$layoutPaths = @("terminals-git.json", "ide.json") | ForEach-Object { Join-Path $appHome "layouts\$_" } | Where-Object { Test-Path $_ }
$layoutsNeedingMenu = $layoutPaths | Where-Object { -not ([System.IO.File]::ReadAllText($_) -match '"terminal_menu"\s*:') }
$layoutsNeedingLinks = $layoutPaths | Where-Object { -not ([System.IO.File]::ReadAllText($_) -match '"link_handlers"\s*:') }
if (($layoutsNeedingMenu -or $layoutsNeedingLinks) -and (Get-Process herdr-app -ErrorAction SilentlyContinue)) {
  Write-Warning "herdr-app is running: layout keys not added (editing them would rebuild open panes). Close herdr-app and run deploy.ps1 again."
} else {
  foreach ($path in $layoutsNeedingMenu) { Set-LayoutRootKey $path "terminal_menu" '"ide-term-menu"' }
  foreach ($path in $layoutsNeedingLinks) { Set-LayoutRootKey $path "link_handlers" '["ide-sidebar"]' }
}

# 13. Fresh plugins into WSL ~/.config/fresh/plugins (every assets\fresh-plugins\*.ts)
$freshDir = Join-Path $repoRoot "assets\fresh-plugins"
if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
  Write-Host "wsl.exe not found: Fresh plugins not copied (copy assets\fresh-plugins\*.ts to ~/.config/fresh/plugins/ in WSL)."
} else {
  $OutputEncoding = New-Object System.Text.UTF8Encoding $false  # pipe to wsl.exe as UTF-8, not ASCII
  # lib\*.ts first: references_view.ts imports them, so it must never load without them.
  $libCmd = 'd=$HOME/.config/fresh/plugins/lib; f=$d/$1; t=$d/.$1.tmp; mkdir -p $d && { [ -L $f ] && echo skip symlink $f >&2 || { cat > $t && mv -f $t $f; }; }'
  foreach ($lib in Get-ChildItem -Path (Join-Path $freshDir "lib") -Filter *.ts -File -ErrorAction SilentlyContinue) {
    Get-Content -Raw -Encoding UTF8 $lib.FullName | wsl.exe -d $WslDistro -e sh -c $libCmd sh $lib.Name
    Write-Host "Fresh plugin lib: $($lib.Name)"
  }
  foreach ($plugin in Get-ChildItem -Path $freshDir -Filter *.ts -File -ErrorAction SilentlyContinue) {
    # A symlink with the same name is someone's dotfiles link: leave it alone.
    # No double quotes in the script: Windows PowerShell 5.1 mangles them in native args.
    # Written to a temp file, then renamed: context_menu.ts hot-reloads on change and must never see half a file.
    $cmd = 'd=$HOME/.config/fresh/plugins; f=$d/$1; t=$d/.$1.tmp; mkdir -p $d && { [ -L $f ] && echo skip symlink $f >&2 || { cat > $t && mv -f $t $f; }; }'
    Get-Content -Raw -Encoding UTF8 $plugin.FullName | wsl.exe -d $WslDistro -e sh -c $cmd sh $plugin.Name
    Write-Host "Fresh plugin: $($plugin.Name)"
  }
  # Ensure the Fresh config binds Esc to herdr_float_escape (floating editor
  # close); inserts it only when missing, so local settings/comments stay.
  $freshCfgSync = Join-Path $repoRoot "tools\sync-fresh-config.py"
  if (Test-Path $freshCfgSync) {
    $freshCfgOut = Get-Content -Raw -Encoding UTF8 $freshCfgSync | wsl.exe -d $WslDistro -e python3 -
    if ($LASTEXITCODE -ne 0) { Write-Warning "Fresh config sync failed (python3 missing in $WslDistro?)" }
    else { $freshCfgOut | ForEach-Object { Write-Host $_ } }
  }
  # Usage stats engine: pinned local-only tokscale CLI; install once if missing.
  $tsSh = 'for d in $HOME/.local/bin $HOME/.bun/bin $HOME/.local/lib/node-*/bin; do [ -x $d/tokscale ] && exec $d/tokscale --version; done; for n in $HOME/.local/bin/npm $HOME/.local/lib/node-*/bin/npm /usr/bin/npm; do [ -x $n ] && { $n install -g tokscale@4.27.2 --no-audit --no-fund >/dev/null 2>&1; break; }; done; for d in $HOME/.local/bin $HOME/.bun/bin $HOME/.local/lib/node-*/bin; do [ -x $d/tokscale ] && exec $d/tokscale --version; done; echo missing >&2; exit 1'
  $tsOut = & wsl.exe -d $WslDistro -e sh -c $tsSh 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Warning "tokscale not available in WSL: $tsOut" } else { Write-Host "tokscale: $tsOut" }
}
