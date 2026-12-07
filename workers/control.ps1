# Reads one action per line from the server and presses the matching media key.
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -Namespace PhoneDeck -Name Keys -MemberDefinition @'
[DllImport("user32.dll")]
public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
'@

function Send-MediaKey([byte]$vk) {
    [PhoneDeck.Keys]::keybd_event($vk, 0, 1, [UIntPtr]::Zero)   # key down (extended key)
    [PhoneDeck.Keys]::keybd_event($vk, 0, 3, [UIntPtr]::Zero)   # key up
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
    switch ($line.Trim()) {
        'playpause' { Send-MediaKey 0xB3 }
        'next'      { Send-MediaKey 0xB0 }
        'prev'      { Send-MediaKey 0xB1 }
        'mute'      { Send-MediaKey 0xAD }
        'voldown'   { Send-MediaKey 0xAE }
        'volup'     { Send-MediaKey 0xAF }
        'lock'      { rundll32.exe user32.dll,LockWorkStation }
    }
}
