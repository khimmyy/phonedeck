# Prints what Windows is playing, as one JSON line whenever it changes (and every 10 s anyway).
# Reads the same info as the Windows media flyout (Spotify, browsers, Media Player...). Read only:
# it never controls playback; the media keys do that.
#   {"title","artist","album","app","status","pos","dur"}  plus "art" (base64 JPEG/PNG) when the track changes
#   {"none":true} when nothing is playing
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-Op($op, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
    if (-not $task.Wait(3000)) { return $null }
    $task.Result
}

$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]
$mgr = Wait-Op ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) `
    ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
if (-not $mgr) { '{"none":true,"error":"media controls not available"}'; exit 1 }

# PowerShell sees the picture's stream as a bare COM object, so the .NET converter is called through
# reflection, which casts it properly.
$asStream = [System.IO.WindowsRuntimeStreamExtensions].GetMethod('AsStreamForRead', [Type[]]@([Windows.Storage.Streams.IInputStream]))
function Get-Art($ref) {
    if (-not $ref) { return $null }
    try {
        $stream = Wait-Op ($ref.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
        if (-not $stream) { return $null }
        $net = $asStream.Invoke($null, @($stream))
        $ms = New-Object System.IO.MemoryStream
        $buf = New-Object byte[] 65536
        while (($n = $net.Read($buf, 0, $buf.Length)) -gt 0) {
            $ms.Write($buf, 0, $n)
            if ($ms.Length -gt 2MB) { $net.Dispose(); return $null } # too big for a phone tile
        }
        $net.Dispose()
        if ($ms.Length -eq 0) { return $null }
        [Convert]::ToBase64String($ms.ToArray())
    } catch { $null }
}

$lastKey = ''; $lastLine = ''; $lastSent = [datetime]::MinValue
while ($true) {
    $s = $mgr.GetCurrentSession()
    if (-not $s) {
        $line = '{"none":true}'
        $lastKey = ''
    } else {
        $p = Wait-Op ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
        $info = $s.GetPlaybackInfo()
        $tl = $s.GetTimelineProperties()
        $o = [ordered]@{
            title  = "$($p.Title)"
            artist = "$($p.Artist)"
            album  = "$($p.AlbumTitle)"
            app    = "$($s.SourceAppUserModelId)"
            status = "$($info.PlaybackStatus)"   # Playing, Paused, Stopped...
            pos    = [math]::Round($tl.Position.TotalSeconds, 1)
            dur    = [math]::Round(($tl.EndTime - $tl.StartTime).TotalSeconds, 1)
            # Position is as of LastUpdatedTime, so send that and let the server work out "now"
            upd    = [int64]($tl.LastUpdatedTime.ToUnixTimeMilliseconds())
        }
        $key = "$($o.app)|$($o.title)|$($o.artist)|$($o.album)"
        if ($key -ne $lastKey) {
            $lastKey = $key
            $artTries = 0; $haveArt = $false
            $o.newTrack = $true
        }
        # Players often add the picture a moment after the track starts, so keep asking for a few seconds.
        if (-not $haveArt -and $artTries -lt 8) {
            $artTries++
            $art = Get-Art $p.Thumbnail
            if ($art) { $o.art = $art; $haveArt = $true }
        }
        $line = $o | ConvertTo-Json -Compress
    }
    $now = Get-Date
    if ($line -ne $lastLine -or ($now - $lastSent).TotalSeconds -ge 10) {
        $line
        [Console]::Out.Flush()
        $lastLine = $line; $lastSent = $now
    }
    Start-Sleep -Milliseconds 1500
}
