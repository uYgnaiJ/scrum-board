$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('scrum-desktop-metrics-' + [guid]::NewGuid())
$data = Join-Path $temporary 'data'
$profile = Join-Path $temporary 'profile'
New-Item -ItemType Directory -Path $data -Force | Out-Null
$env:SCRUM_CANVAS_DATA_DIR = $data
$env:SCRUM_CANVAS_DESKTOP_PROFILE = $profile
Remove-Item Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ErrorAction SilentlyContinue
$application = $null
try {
    $application = Start-Process -FilePath (Join-Path $repo 'src-tauri/target/release/scrum-canvas-desktop.exe') -WorkingDirectory $repo -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 200
        $portFile = Join-Path $profile 'backend-port.txt'
        if (Test-Path $portFile) { $port = Get-Content -LiteralPath $portFile -Raw; break }
        if ($application.HasExited) { throw 'Desktop exited before startup' }
    } while ((Get-Date) -lt $deadline)
    if (-not $port) { throw 'Desktop startup timeout' }
    Start-Sleep -Seconds 5
    $all = Get-CimInstance Win32_Process
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add($application.Id)
    do {
        $previous = $ids.Count
        foreach ($entry in $all) { if ($ids.Contains([int]$entry.ParentProcessId)) { [void]$ids.Add([int]$entry.ProcessId) } }
    } while ($ids.Count -gt $previous)
    $before = (Get-Process -Id @($ids) -ErrorAction SilentlyContinue | Measure-Object CPU -Sum).Sum
    $sampleStart = Get-Date
    Start-Sleep -Seconds 3
    $processes = Get-Process -Id @($ids) -ErrorAction SilentlyContinue
    $seconds = ((Get-Date) - $sampleStart).TotalSeconds
    $after = ($processes | Measure-Object CPU -Sum).Sum
    $result = [pscustomobject]@{
        WorkingSetMiB = [math]::Round(($processes | Measure-Object WorkingSet64 -Sum).Sum / 1MB, 1)
        PrivateMiB = [math]::Round(($processes | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB, 1)
        IdleCpuPercent = [math]::Round(100 * ($after - $before) / $seconds / [Environment]::ProcessorCount, 2)
        ProcessCount = $processes.Count
    }
    $result | ConvertTo-Json
    # Exercise the actual native window-close handler without debug tooling.
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ScrumClose { [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }'
    $application.Refresh()
    if ($application.MainWindowHandle -eq 0) { throw 'Desktop has no native window' }
    [void][ScrumClose]::PostMessage($application.MainWindowHandle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
    if (-not $application.WaitForExit(15000)) { throw 'Native close did not stop the desktop app' }
    if ($application.ExitCode -ne 0) { throw "Desktop exited with code $($application.ExitCode)" }
    $alive = Get-Process -Id @($ids | Where-Object { $_ -ne $application.Id }) -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    $alive = Get-Process -Id @($ids | Where-Object { $_ -ne $application.Id }) -ErrorAction SilentlyContinue
    if ($alive | Where-Object { $_.ProcessName -eq 'node' }) { throw 'Backend survived native close' }
    Write-Output 'PASS: native window close stops the backend.'
} finally {
    if ($application -and -not $application.HasExited) { Stop-Process -Id $application.Id -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
    $resolved = [IO.Path]::GetFullPath($temporary)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected temporary directory' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
