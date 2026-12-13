$ErrorActionPreference = 'Stop'
function Install-Canvas {
    $p = Start-Process 'dist\release\CGER-Canvas-Windows-Setup.exe' -ArgumentList '/S' -PassThru -Wait
    if ($p.ExitCode -ne 0) { throw 'Install failed' }
}
Install-Canvas
$base = Join-Path $env:LOCALAPPDATA 'CGER-Canvas'
$exe = Join-Path $base 'desktop\CGER-Canvas.exe'
$dir = Join-Path $base 'desktop\resources\app'
if (!(Test-Path $exe) -or !(Test-Path "$base\CGER-Canvas.html")) { throw 'Missing entry' }
# WScript.Shell may lose non-ANSI characters in the .lnk name on English hosts.
# Check the actual installed files, including their targets under ASCII aliases.
$appName = ((Get-Content 'scripts/cger/windows.nsi' -Encoding UTF8 | Where-Object { $_ -like '!define APP *' }) -split '"')[1]
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$menu = [Environment]::GetFolderPath('Programs')
$shortcut = Join-Path $desktop "$appName.lnk"
$menuLink = Join-Path $menu "$appName.lnk"
$wsh = New-Object -ComObject WScript.Shell
$probe = Join-Path ([IO.Path]::GetTempPath()) ("canvas-" + [guid]::NewGuid().ToString() + ".lnk")
function Assert-Shortcut($file, $target) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) {
        Get-ChildItem -LiteralPath (Split-Path $file) -Force -Filter 'CGER*.lnk' | Select-Object Name,Length
        throw "Missing shortcut $file"
    }
    Copy-Item -LiteralPath $file -Destination $probe
    try {
        $actual = $wsh.CreateShortcut($probe).TargetPath
        Write-Host "Shortcut $file -> $actual (expected $target)"
        if (!$actual -or (Get-Item -LiteralPath $actual).FullName -ne (Get-Item -LiteralPath $target).FullName) {
            throw 'Unexpected Windows shortcut destination'
        }
    } finally { Remove-Item -LiteralPath $probe }
}
Assert-Shortcut $shortcut $exe
Assert-Shortcut $menuLink $exe
Write-Output 'PASS clean Windows desktop and Start menu shortcuts point to the native executable'
if ($env:GITHUB_ACTIONS -eq 'true' -and $env:CGER_VERIFY_WINDOWS_UPGRADE -eq '1') {
    # Recreate only the old HTML link in the disposable VM, then exercise the upgrade.
    $old = $wsh.CreateShortcut($probe)
    $old.TargetPath = Join-Path $base 'CGER-Canvas.html'
    $old.Save()
    Copy-Item -LiteralPath $probe -Destination $shortcut -Force
    Remove-Item -LiteralPath $probe
    Assert-Shortcut $shortcut (Join-Path $base 'CGER-Canvas.html')
    Install-Canvas
    Assert-Shortcut $shortcut $exe
    Assert-Shortcut $menuLink $exe
    Write-Output 'PASS Windows upgrade replaces v1.3 HTML shortcut'
}
$expected = (Get-FileHash 'dist\release\CGER-Canvas.html').Hash
if ($expected -ne (Get-FileHash "$dir\canvas.html").Hash -or $expected -ne (Get-FileHash "$base\CGER-Canvas.html").Hash) { throw 'HTML mismatch' }
Write-Output 'PASS Windows installer and both HTML entries'
node verification/portable.cjs $dir
if ($LASTEXITCODE) { throw 'Portable runtime failed' }
$env:CGER_TEST_APP = $exe
node verification/win.mjs
if ($LASTEXITCODE) { throw 'Window validation failed' }
if ($env:GITHUB_ACTIONS -eq 'true' -and $env:CGER_VERIFY_WINDOWS_UPGRADE -eq '1') {
    $launch = New-Object System.Diagnostics.ProcessStartInfo
    $launch.FileName = $shortcut
    $launch.UseShellExecute = $true
    $clicked = [Diagnostics.Process]::Start($launch)
    if (!$clicked) { throw 'Could not start Windows desktop shortcut' }
    try {
        $running = $clicked.MainModule.FileName
        Write-Host "Desktop shortcut started $running"
        if ($running -ne $exe) { throw 'Unexpected shortcut process' }
        if (!$clicked.WaitForInputIdle(40000) -or $clicked.HasExited) { throw 'Desktop shortcut did not open the app' }
        Write-Output 'PASS desktop shortcut actually launched the installed Windows app'
    } finally {
        if (!$clicked.HasExited -and $running -eq $exe) { $clicked.Kill() }
        $clicked.Dispose()
    }
}
