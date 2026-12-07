# Prints one JSON line every 2 seconds: network byte counters, battery, top processes by CPU.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$cores = [Environment]::ProcessorCount
$prev = @{}
$prevTime = Get-Date

while ($true) {
    $now = Get-Date
    $dt = [math]::Max(0.1, ($now - $prevTime).TotalSeconds)
    $prevTime = $now

    # Network: physical adapters that are up; fall back to every adapter that is up.
    $rx = [int64]0; $tx = [int64]0
    $adapters = @(Get-NetAdapter -Physical | Where-Object Status -eq 'Up')
    if ($adapters.Count -eq 0) { $adapters = @(Get-NetAdapter | Where-Object Status -eq 'Up') }
    $adapters | Get-NetAdapterStatistics | ForEach-Object { $rx += $_.ReceivedBytes; $tx += $_.SentBytes }

    # Top processes by CPU over the last interval, grouped by name.
    $cur = @{}; $agg = @{}
    foreach ($p in Get-Process) {
        $c = $p.CPU
        if ($null -eq $c -or $p.Id -eq 0) { continue }
        $cur[$p.Id] = $c
        if ($prev.ContainsKey($p.Id)) {
            $d = $c - $prev[$p.Id]
            if ($d -gt 0) { $agg[$p.ProcessName] = $agg[$p.ProcessName] + $d }
        }
    }
    $prev = $cur
    $top = @($agg.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 5 | ForEach-Object {
        @{ n = $_.Key; c = [math]::Round($_.Value / $dt / $cores * 100, 1) }
    })

    $obj = @{ ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); rx = $rx; tx = $tx; procs = $top }

    $bat = Get-CimInstance Win32_Battery | Select-Object -First 1
    if ($bat) {
        $obj.bat = [int]$bat.EstimatedChargeRemaining
        $obj.ac = ($bat.BatteryStatus -ne 1)   # 1 = running on battery
    }

    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4))
    [Console]::Out.Flush()
    Start-Sleep -Seconds 2
}
