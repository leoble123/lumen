# Installs Lumen for Spotify on Windows (for this user, no admin rights needed).
# Run in PowerShell:   irm https://raw.githubusercontent.com/leoble123/lumen/main/mod/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$base = 'https://raw.githubusercontent.com/leoble123/lumen/main/'
Write-Host 'Lumen: downloading...'
$m = Invoke-RestMethod ($base + 'mod/runtime/version.json?t=' + [DateTimeOffset]::Now.ToUnixTimeSeconds())
$f = $m.launcher.files.'windows-amd64'
$tmp = Join-Path $env:TEMP 'lumen-setup.exe'
Invoke-WebRequest ($base + $f.path) -OutFile $tmp -UseBasicParsing
$hash = (Get-FileHash $tmp -Algorithm SHA256).Hash.ToLower()
if ($hash -ne $f.sha256) { Remove-Item $tmp; throw 'The download did not pass its integrity check. Please try again.' }
Start-Process -FilePath $tmp -ArgumentList '--install' -Wait
Write-Host "Lumen $($m.launcher.version) is installed. Spotify opens with Lumen now, and from the 'Lumen' shortcut on your desktop or Start menu."
