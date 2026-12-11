@echo off
rem Finish a launcher update on a machine where the version was selected from the
rem table by an old launcher, which moved the pointer and skipped the postinstall.
rem Double-tap it with the launcher OPEN. Safe to run twice. Touches only the
rem launcher's own folder: not the core, not the working directory.
powershell -NoProfile -STA -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create(((Get-Content -Raw -Encoding UTF8 -LiteralPath '%~f0') -split ('#'+'PSBODY#'),2)[1]))"
exit /b %ERRORLEVEL%
#PSBODY#
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
function Done($text, $icon) {
  Write-Host $text
  if (-not $env:INSP_FIX_QUIET) { [void][Windows.Forms.MessageBox]::Show($text, '更新啟動器', 'OK', $icon) }
  exit $(if ($icon -eq 'Information') { 0 } else { 1 })
}
try {
  # A finished icon swap leaves the running process on the .old.exe name.
  $exe = Get-Process 'Xception INSP*' -ErrorAction SilentlyContinue | Where-Object { $_.Path } |
         Select-Object -First 1 -ExpandProperty Path
  if (-not $exe) { Done '請先打開啟動器,讓它開著,再執行一次這個工具。' 'Warning' }
  $exe = $exe -replace '\.old\.exe$', '.exe'
  $target = Join-Path (Split-Path $exe) 'resources\app'

  $cfgFile = Join-Path $env:APPDATA 'Xception INSP\launcher.json'
  $appRoot = ([IO.File]::ReadAllText($cfgFile) | ConvertFrom-Json).appRoot
  if (-not $appRoot) { $appRoot = Join-Path $env:APPDATA 'Xception INSP\apps' }
  $ver = ([IO.File]::ReadAllText((Join-Path $appRoot 'current.json')) | ConvertFrom-Json).version
  $dir = Join-Path $appRoot $ver
  $script = Join-Path $dir 'scripts\postinstall.js'
  if (-not (Test-Path (Join-Path $dir 'launcher\icon\icon.ico'))) {
    Done "現行版本是 $ver,裡面沒有新的啟動器。`n請先把 2.0.0-rc25 或更新的版本設為現行。" 'Warning'
  }

  $p = New-Object Diagnostics.ProcessStartInfo
  $p.FileName = $exe; $p.Arguments = '"' + $script + '"'; $p.WorkingDirectory = $dir
  $p.UseShellExecute = $false; $p.CreateNoWindow = $true
  $p.RedirectStandardOutput = $true; $p.RedirectStandardError = $true
  $p.StandardOutputEncoding = [Text.Encoding]::UTF8; $p.StandardErrorEncoding = [Text.Encoding]::UTF8
  $p.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
  $p.EnvironmentVariables['INSP_APP_DIR'] = $dir
  $p.EnvironmentVariables['INSP_APP_VERSION'] = $ver
  $p.EnvironmentVariables['INSP_LAUNCHER_APP_DIR'] = $target
  Write-Host "$ver -> $target"
  $r = [Diagnostics.Process]::Start($p)
  $errTask = $r.StandardError.ReadToEndAsync()
  $out = $r.StandardOutput.ReadToEnd().Trim(); $r.WaitForExit()
  $out = ($out + "`n" + $errTask.Result).Trim()
  Write-Host $out
  if ($r.ExitCode -ne 0) { Done "沒有完成,請拍下這個畫面:`n`n$out" 'Error' }
  if ($out -notmatch 'icon: (updated|already current)') {
    Done "啟動器已更新,但圖示沒有換成。`n請關掉啟動器再打開。`n`n$out" 'Warning'
  }
  Done "完成($ver)。`n`n請關掉啟動器再打開,新的啟動器和圖示就會生效。`n桌面圖示如果沒變,重新開機即可。" 'Information'
} catch {
  Done "沒有完成,請拍下這個畫面:`n`n$($_.Exception.Message)" 'Error'
}
