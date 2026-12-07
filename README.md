# PhoneDeck

Shows your PC's stats on an old phone, with media buttons. The phone uses its normal browser, so there's no app to install on it. The PC side runs on Node.js.

**Shows:** clock, CPU (total and per core), NVIDIA GPU (use, temperature, memory), RAM, network up/down speeds with a 1-minute graph, free disk space, the 5 busiest apps, and the laptop battery.
**Tiles:** Claude Code status and permission alerts, a focus timer, reminders, and Now playing with album art. Any tile can go full screen.
**Looks:** drag tiles into any order, compact or large size, five colour themes, and a night mode that dims the phone.
**Buttons:** previous / play-pause / next, volume down / mute / up, lock PC, keep screen on.

**The PC manages, the phone displays.** Open `http://localhost:8765/` on the PC to add reminders, run the focus timer and choose in **Settings** what the phone shows. The phone only shows things. On the phone you can hide an alert, and press the media keys if Settings allows it.

There are two ways to connect. Pick one.

## Option 1: USB (safest)

Nothing on your network can reach PhoneDeck. Only the phone plugged into the PC can see it.

One-time setup:
1. Install Android's adb tool (from Google) on the PC:
   ```powershell
   winget install Google.PlatformTools
   ```
   Then close and reopen any open terminal windows.
2. On the phone: Settings → About phone → tap **Build number** 7 times. Then go to Settings → Developer options and turn on **USB debugging**.

Every time:
1. Plug in the phone and double-click `start-usb.cmd`.
2. The first time, the phone asks "Allow USB debugging?". Tick **Always allow from this computer** and tap Allow.
3. When the window says "Phone connected by USB", open `http://127.0.0.1:8765/` in Chrome on the phone. Type the `http://` too. Wi-Fi does not matter in this mode.
4. Keep this window open. Closing it disconnects the phone.

The USB phone is forwarded to its own view-only port (8766) on the PC, so PhoneDeck can tell it apart from the PC itself. Both arrive as 127.0.0.1, but only the PC's port (8765) can change things.

You can unplug and replug the phone without restarting; it reconnects within a few seconds. On USB, the ☀ button can keep the phone's screen on.

## Option 2: Wi-Fi, with approval

Double-click `start.cmd`. The first time, Windows Firewall asks about Node.js: tick **Private networks** only and click Allow.

1. On the phone (same Wi-Fi), open the address shown in the window, for example `http://192.168.1.5:8765/`.
2. Type a name for the phone and tap **Ask to connect**. The phone shows a 4-digit code.
3. On the PC, open `http://localhost:8765/`. The **Devices** panel shows the request. Check the code matches the phone's, then click **Approve**.

The phone remembers its approval. In the Devices panel you can see which phones are connected now and click **Remove** to disconnect one. A removed phone has to ask again.

Shared networks such as school or office Wi-Fi often block devices from talking to each other. If the phone can't load the page there, use USB.

## Who can connect

- **USB mode:** only the plugged-in phone. Apps on that phone could also reach it.
- **Wi-Fi mode:** only phones you've approved. Each has its own secret key, which is stored only as a hash in `config.json`. Requests waiting for approval expire after 3 minutes. Up to 5 can wait at once, one per device.
- Approving and removing phones only works from the PC itself. The same goes for adding reminders, running the focus timer and changing Settings. The server enforces this, so a phone can't do it even by sending requests itself.
- A device that sends 10 wrong keys is blocked for 10 minutes.
- The buttons can only press media keys and lock the screen. Phones get them only if **Media keys** is ticked in Settings. Nothing can run programs or read your files.
- Wi-Fi mode uses plain http, so someone on the same network could watch the traffic. For anything sensitive, use USB.

## Claude Code alerts

When Claude Code stops to ask for your permission, PhoneDeck shows a flashing **Claude is waiting for you** banner with the tool Claude wants to use and the project name. The phone buzzes and beeps. Tap the screen once after opening the panel so the browser allows the sound.

The alert only tells you; it can't answer. Allow or deny on the PC or in the Claude app. The banner clears by itself once you answer, and **Hide** dismisses it.

How it works: hooks in your Claude Code user settings (`~/.claude/settings.json`) run `hooks/claude-alert.js`. That script sends a notice to PhoneDeck on this PC when a permission prompt appears, and a "clear" after the next tool runs, you send a message, or Claude stops. The hooks run in the background and do nothing when PhoneDeck isn't running.

To turn the alerts off, delete the hook entries that run `claude-alert.js` from `~/.claude/settings.json`. The settings from before they were added are saved as `~/.claude/settings.json.bak-phonedeck`. If you move the PhoneDeck folder, the paths in those entries must be updated.

## Claude Code status

The **Claude Code** tile lists your recent sessions by project folder:
- **Working** (pulsing): shows how long it has run and the last tool used. After 10 minutes with no activity it says how long it has been quiet.
- **Needs you:** waiting for a permission answer.
- **Done:** shows how long the task took.

When a task that ran for at least a minute finishes, the phone gives one short beep and buzz. The tile uses the same hooks as the alerts. Only the folder's name and the tool's name (such as Edit or Bash) reach PhoneDeck, never your prompts or commands. Finished sessions drop off after 2 hours. The tile starts empty after PhoneDeck restarts and fills in as Claude works.

## Focus timer

On the PC, pick **25 / 5**, **50 / 10** or **15 / 3**, or type your own focus and break minutes, then tap **Start focus**. PhoneDeck remembers the length. When the focus time ends, a purple card rings and the break starts by itself. When the break ends, the card rings again until you tap **Start focus** or **Done for now** on the PC. On the phone, the card has a single **OK**. The cards buzz and beep every 20 seconds for up to 10 minutes. The tile also has **Pause**, **Skip** and **Stop**, and counts the rounds done today. The PC runs the timer, so every screen shows the same countdown. A restart of PhoneDeck resets it.

## Reminders

On the PC, in the **Reminders** tile, write what to remember, pick a time (or tap +5m, +15m or +1h), and tap **Add**. A time that has already passed today means tomorrow. Tick **Every day** for a daily one. ✕ deletes it.

When one is due, every open panel shows a full-screen blue **Reminder** card. The phone buzzes and beeps every 20 seconds for up to 15 minutes, until you tap **Hide**, or **Snooze 10 min** on the PC. The PC keeps the list in `reminders.json`, so reminders ring even if the phone's browser was asleep when you set them. A reminder that came due while PhoneDeck was off rings once when it starts again. PhoneDeck has to be running for them to ring.

## Now playing

The **Now playing** tile shows what Windows is playing: Spotify, a browser tab (YouTube and others), Media Player, or any app that appears in the Windows media flyout. It shows the album art, title, artist, album, app and a progress bar. The ⏮ ⏯ ⏭ buttons in the tile press the PC's media keys. Phones get them only if **Media** is ticked in Settings. Some players don't report the track length or a picture; the tile then leaves those out. Nothing leaves the PC: the picture comes from Windows and is served only to approved screens.

## Phone look and night mode

In the PC's **Settings** tile:
- **Order:** on the PC page, drag any tile by its ⠿ handle (top right) to where you want it. You can also use ↑ ↓ in the Settings list. The phone gets the same order but can't be rearranged itself. Tick the tiles the phone should show.
- **Size:** **Compact** fits more on a small screen. **Large** is for reading from across the desk. Size only changes the phone.
- **Colour theme:** Default, OLED black, Ocean, Forest or Sunset. The theme applies to the PC page too, so you can see it.
- **Full screen:** tap **⤢** on any tile, on the PC or the phone, to make it fill that screen; tap **✕** (or press Esc on the PC) to go back. Each screen remembers its own choice. From the PC you can also send a tile full screen to the phones with **Full-screen tile on the phone** in Settings. A new choice there replaces what the phone had, and the phone can still close it.
- **Night mode:** dims the phone between two times you pick, for example 22:00 to 07:00, to a brightness you choose. It can also mute the beeps at night, so alerts only buzz. Alerts still show at full brightness. The phone uses its own clock, and night mode never dims the PC.

## Settings (`config.json`, created on first run)

| Setting | Default | Meaning |
|---|---|---|
| `port` | `8765` | Port the panel uses |
| `host` | `0.0.0.0` | `0.0.0.0` allows Wi-Fi phones; `127.0.0.1` keeps it to this PC (and USB) |
| `gpu` | `true` | Set to `false` to stop asking the NVIDIA card for stats, which lets it sleep and saves laptop battery |
| `token` | random | The PC's own admin key. Never leaves this PC. |
| `devices` | `[]` | Approved phones. Remove them in the Devices panel. |
| `ui` | all on | What phones show and in what order, size, theme, night mode, the alert sounds and the last focus length. Change it in the PC's **Settings** tile. |

Restart PhoneDeck after editing the file by hand. The Settings tile applies right away.

## Start with Windows (optional)

Press Win+R, type `shell:startup`, and put a shortcut to `start-usb.cmd` (or `start.cmd`) in that folder.

## Files

- `server.js`: the web server, stats collection, device approval and USB forwarding
- `public/index.html`: the panel, plus the phone's "Ask to connect" screen
- `workers/stats.ps1`: reads network, battery and busiest apps
- `workers/control.ps1`: presses the media keys
- `workers/media.ps1`: reads what Windows is playing, for the Now playing tile
- `hooks/claude-alert.js`: the Claude Code hook that reports permission prompts
- `reminders.json`: your reminders (created when you add one; not in git)
