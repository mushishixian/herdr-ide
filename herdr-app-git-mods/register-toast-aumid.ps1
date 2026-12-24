# Registers toast identity for AUMID "Herdr" so native toast notifications
# show as "Herdr" with its icon instead of "Windows PowerShell".
# Also registers the herdr-toast:// handler so clicking a toast raises the
# window and (when the toast names a terminal) focuses that agent.
# Run once per machine (install-on-new-pc.ps1 and deploy.ps1 call this too).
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
[void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($sc)
[void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
$sc = $null; $shell = $null
[GC]::Collect(); [GC]::WaitForPendingFinalizers()

# Unpackaged Win32 apps need AppUserModel.ID on the shortcut for protocol
# activation, and a stub ToastActivatorCLSID so Action Center keeps toasts.
if (-not ("HerdrToast.ShortcutProps" -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

namespace HerdrToast {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  class ShellLink { }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010b-0000-0000-C000-000000000046")]
  interface IPersistFile {
    void GetClassID(out Guid pClassID);
    [PreserveSig] int IsDirty();
    void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
    void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, [MarshalAs(UnmanagedType.Bool)] bool fRemember);
    void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
    void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string ppszFileName);
  }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
  interface IPropertyStore {
    void GetCount(out uint cProps);
    void GetAt(uint iProp, out PROPERTYKEY pkey);
    void GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    void SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
    void Commit();
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROPERTYKEY {
    public Guid fmtid;
    public uint pid;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROPVARIANT {
    public ushort vt;
    public ushort wReserved1;
    public ushort wReserved2;
    public ushort wReserved3;
    public IntPtr p1;
    public IntPtr p2;
  }

  public static class ShortcutProps {
    [DllImport("propsys.dll", ExactSpelling = true, PreserveSig = false)]
    static extern void InitPropVariantFromCLSID(ref Guid clsid, out PROPVARIANT ppropvar);
    [DllImport("ole32.dll", ExactSpelling = true, PreserveSig = false)]
    static extern void PropVariantClear(ref PROPVARIANT pvar);

    public static void SetToastIdentity(string lnkPath, string appId, string clsid) {
      var link = (IPersistFile)new ShellLink();
      link.Load(lnkPath, 2); // STGM_READWRITE: SetValue/Commit need write access
      var store = (IPropertyStore)link;
      var pkeyGuid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
      var keyId = new PROPERTYKEY { fmtid = pkeyGuid, pid = 5 };
      var pv = new PROPVARIANT();
      pv.vt = 31; // VT_LPWSTR
      pv.p1 = Marshal.StringToCoTaskMemUni(appId);
      store.SetValue(ref keyId, ref pv);
      PropVariantClear(ref pv);
      var keyClsid = new PROPERTYKEY { fmtid = pkeyGuid, pid = 26 };
      var g = new Guid(clsid);
      InitPropVariantFromCLSID(ref g, out pv);
      store.SetValue(ref keyClsid, ref pv);
      PropVariantClear(ref pv);
      store.Commit();
      link.Save(lnkPath, true);
    }
  }
}
"@
}
[HerdrToast.ShortcutProps]::SetToastIdentity($lnk, "Herdr", "{6D2F7A3C-1B4E-4F8A-9C5D-2E8B7A1F4C90}")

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

# Hidden launcher for herdr-toast:// clicks: raises the window, then focuses
# the terminal named by ?terminal=... (agent.focus shows its space/pane).
$vbs = "$cfgDir\herdr-toast.vbs"
$vbsContent = @'
Option Explicit
Dim sh, fso, exe, url, p, t, a
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
exe = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\herdr-app\herdr-app.exe")
If Not fso.FileExists(exe) Then WScript.Quit 0
sh.Run """" & exe & """", 1, False
url = ""
If WScript.Arguments.Count > 0 Then url = WScript.Arguments(0)
p = InStr(url, "terminal=")
If p > 0 Then
  t = Mid(url, p + 9)
  a = InStr(t, "&")
  If a > 0 Then t = Left(t, a - 1)
  If Len(t) > 0 Then
    WScript.Sleep 350
    sh.Run """" & exe & """ do agent.focus --terminal """ & t & """", 0, False
  End If
End If
'@
[System.IO.File]::WriteAllText($vbs, $vbsContent, [System.Text.Encoding]::ASCII)

# Protocol handler for ToastGeneric activationType="protocol".
$proto = "HKCU:\Software\Classes\herdr-toast"
New-Item -Path $proto -Force | Out-Null
Set-ItemProperty -Path $proto -Name "(Default)" -Value "URL:Herdr Toast"
Set-ItemProperty -Path $proto -Name "URL Protocol" -Value ""
$cmdKey = "$proto\shell\open\command"
New-Item -Path $cmdKey -Force | Out-Null
$wscript = "$env:WINDIR\System32\wscript.exe"
$cmd = '"' + $wscript + '" //B //Nologo "' + $vbs + '" "%1"'
Set-ItemProperty -Path $cmdKey -Name "(Default)" -Value $cmd

Write-Host "Toast identity registered: AUMID 'Herdr' (DisplayName + IconUri) + herdr-toast://"
