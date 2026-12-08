# Registers toast identity for AUMID "Herdr" so native toast notifications
# show as "Herdr" with its icon instead of "Windows PowerShell".
# Run once per machine (install-on-new-pc.ps1 calls this too).
$ErrorActionPreference = "Stop"

$exe = "$env:LOCALAPPDATA\Programs\herdr-app\herdr-app.exe"
if (-not (Test-Path $exe)) { throw "herdr-app.exe not found at $exe" }

# Start Menu shortcut: keeps "Herdr" visible as an app identity for toasts.
$lnk = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Herdr.lnk"
$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnk)
$sc.TargetPath = $exe
$sc.IconLocation = "$exe,0"
$sc.Description = "Herdr Desktop"
$sc.Save()

# Extract the app icon once; the toast banner shows it next to the name.
$cfgDir = "$env:USERPROFILE\.config\herdr-app"
New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
$png = "$cfgDir\herdr-toast.png"
Add-Type -AssemblyName System.Drawing
$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($exe)
$icon.ToBitmap().Save($png, [System.Drawing.Imaging.ImageFormat]::Png)

# Registry identity: the toast banner reads DisplayName / IconUri from here.
$key = "HKCU:\Software\Classes\AppUserModelId\Herdr"
New-Item -Path $key -Force | Out-Null
Set-ItemProperty -Path $key -Name DisplayName -Value "Herdr" -Type String
Set-ItemProperty -Path $key -Name IconUri -Value $png -Type String

Write-Host "Toast identity registered: AUMID 'Herdr' (DisplayName + IconUri)"
