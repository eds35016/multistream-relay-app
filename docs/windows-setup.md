# Windows setup guide

This guide takes you from nothing to live on several platforms at once, using OBS on Windows 10 or 11. Sections 1–6 cover the usual case, with OBS on the same PC as the relay. Section 8 covers streaming from another PC or over the internet.

- [1. What you need](#1-what-you-need)
- [2. Get the app](#2-get-the-app)
- [3. First launch](#3-first-launch)
- [4. Set up OBS](#4-set-up-obs)
- [5. Add your destinations](#5-add-your-destinations)
- [6. Go live and check](#6-go-live-and-check)
- [7. Keep it running](#7-keep-it-running)
- [8. Streaming from another PC or over the internet](#8-streaming-from-another-pc-or-over-the-internet)
- [9. Update, move or reset](#9-update-move-or-reset)
- [10. Troubleshooting](#10-troubleshooting)

---

## 1. What you need

- **Windows 10 or 11, 64-bit.**
- **OBS Studio** (any recent version), installed from <https://obsproject.com>.
- **Enough upload bandwidth.** Every destination gets its own copy of your stream, so you need roughly:

  > upload ≥ (video bitrate + audio bitrate) × number of destinations × 1.2

  | Destinations | At 6000 + 160 kbps | At 4500 + 160 kbps |
  | --- | --- | --- |
  | 2 | ≈ 15 Mbps | ≈ 11 Mbps |
  | 3 | ≈ 22 Mbps | ≈ 17 Mbps |
  | 4 | ≈ 30 Mbps | ≈ 22 Mbps |

  Run a speed test and look at **upload**, not download. A wired Ethernet connection is strongly recommended over Wi-Fi.
- **A stream key from each platform** you want to stream to (see [section 5](#5-add-your-destinations)).

## 2. Get the app

Pick **one** of these.

### Option A: portable `.exe` (recommended, nothing to install)

1. Download `MultistreamRelay-<version>-win-portable.exe` from the [latest release](https://github.com/eds35016/multistream-relay-app/releases/latest). If you build the app yourself (Option C), it's in the `dist\` folder.
2. Create a folder **you can write to**, for example `C:\Users\<you>\Apps\MultistreamRelay\` or `D:\Streaming\MultistreamRelay\`, and move the `.exe` there.
   - Don't use `C:\Program Files`. The app saves its settings in a `MultistreamRelay-data` folder next to the `.exe`, and Program Files isn't writable without admin rights.
3. Double-click it. The first window takes about 5–10 seconds to appear, because the portable `.exe` unpacks itself to a temporary folder on every launch.

### Option B: installer

1. Download `MultistreamRelay-<version>-win-setup.exe` from the [latest release](https://github.com/eds35016/multistream-relay-app/releases/latest) and run it.
2. Choose **Only for me** (no admin needed) or **Anyone who uses this computer** (needs admin), then keep or change the install folder.
3. Start it from the Start menu: **Multistream Relay**.
4. To uninstall: **Settings → Apps → Installed apps → Multistream Relay → Uninstall**.

Settings live in `%APPDATA%\Multistream Relay\`.

### Option C: run from source

1. Install Node.js (version 20 or newer) and Git, either from their websites or in PowerShell:

   ```powershell
   winget install OpenJS.NodeJS.LTS
   ```

   ```powershell
   winget install Git.Git
   ```

   Close and reopen PowerShell after installing so the new commands are found.
2. Install the app's dependencies and start it:

   ```powershell
   cd C:\GitHub\multistream-relay-app\multistream-relay-app
   ```

   ```powershell
   npm install
   ```

   ```powershell
   npm start
   ```

3. To produce the portable `.exe` and installer yourself:

   ```powershell
   npm run dist:win
   ```

   The files appear in the `dist\` folder.

> If PowerShell says *"running scripts is disabled on this system"* when you type `npm`, either use `npm.cmd` instead (for example `npm.cmd start`), or allow local scripts for your user once:
>
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
> ```

### "Windows protected your PC"

The app isn't code-signed. Files you **built on this PC** run without a warning. A copy you **downloaded** (for example from the Releases page) triggers SmartScreen. Click **More info → Run anyway**. Alternatively, right-click the file → **Properties** → tick **Unblock** → **OK** before running it.

## 3. First launch

The window has three panels:

- **Input from your encoder** shows the **Server** (`rtmp://127.0.0.1:1935/live`) and a generated **Stream key** (`relay_…`). You'll paste both into OBS.
- **Destinations** starts empty.
- **Activity** is a log. Expand it whenever something doesn't work.

The status pill in the top bar says **Waiting for encoder**.

You won't get a Windows Firewall prompt in this mode. The relay only listens on `127.0.0.1`, which other computers can't reach.

> If a red banner says **"Port 1935 is already in use"**, another program (often another RTMP server) is using the port. See [Troubleshooting](#10-troubleshooting), or pick a different port in **Settings** (for example `1936`) and use that port in OBS.

## 4. Set up OBS

### 4.1 Point OBS at the relay

1. In OBS, open **File → Settings → Stream**.
2. Set **Service** to **Custom…**.
3. **Server:** in Multistream Relay, click **Copy** next to the Server and paste it here (`rtmp://127.0.0.1:1935/live`).
4. **Stream Key:** click **Copy** next to the Stream key in Multistream Relay and paste it here.
5. Leave **Use authentication** unticked, then click **Apply**.

### 4.2 Output settings that work on every platform

All destinations receive the **same** encoded video, so it has to satisfy the strictest one.

1. Go to **Settings → Output**, set **Output Mode** to **Advanced**, and open the **Streaming** tab:

   | Setting | Value | Why |
   | --- | --- | --- |
   | Video Encoder | An **H.264** encoder: *NVIDIA NVENC H.264*, *AMD HW H.264 (AVC)*, *QuickSync H.264*, or *x264* | Twitch and Kick need H.264. Choose HEVC or AV1 only if **every** destination supports it. |
   | Rate Control | **CBR** | Platforms expect a constant bitrate. |
   | Bitrate | **6000 Kbps** (or lower if your upload is limited, see [section 1](#1-what-you-need)) | Safe on Twitch, Kick, YouTube and Facebook. |
   | Keyframe Interval | **2 s** | Required by Twitch and Kick. A value of 0 (auto) is *not* the same. |
   | Profile | **high** | |

2. On the **Audio** tab, set **Track 1 Audio Bitrate** to **160**.
3. Under **Settings → Video**, use **Output (Scaled) Resolution** 1920×1080 or 1280×720, at 30 or 60 FPS. 6000 Kbps suits 1080p30 or 720p60. 1080p60 looks better with a higher bitrate, but not every platform accepts more.

### 4.3 Auto-reconnect

Under **Settings → Advanced → Automatically Reconnect**, keep **Enable** ticked and set **Retry Delay** to a few seconds. If OBS's connection to the relay drops, the relay keeps your destinations connected for 30 seconds (adjustable in its Settings), so OBS has time to reconnect without your streams ending.

## 5. Add your destinations

In Multistream Relay, click **+ Add destination** once per platform. Pick the platform, paste the **Server URL** and the **Stream key** from that platform's dashboard, and click **Save**. The app doesn't fill in server URLs, because platforms change them from time to time. The URL your own dashboard shows is always the right one.

> **Never share or show your stream keys.** Anyone who has one can stream to your channel. Reset a key in the platform's dashboard if it may have leaked.

### Twitch

1. Open the Twitch **Creator Dashboard → Settings → Stream** and copy the **Primary Stream Key**.
2. Twitch's dashboard doesn't show a server URL. Pick a server near you from Twitch's [recommended ingest servers](https://help.twitch.tv/s/twitch-ingest-recommendation) page and paste it as the Server URL.

**Dry run without going live:** add `?bandwidthtest=true` to the end of your Twitch key, for example `live_123456_abcdef?bandwidthtest=true`. Twitch receives the stream but doesn't broadcast it. Remove the suffix (edit the destination) before your real stream.

### Kick

1. Open the Kick **Creator Dashboard → Settings → Stream URL & Key**.
2. Copy **both** the Stream URL and the Stream Key. The URL can differ per account.
3. The URL must start with `rtmps://`.

### YouTube

1. Open **YouTube Studio → Create → Go live → Stream** (the Live Control Room).
2. Copy the **Stream URL** and the **Stream key**. If YouTube offers an RTMPS (encrypted) URL, prefer it.
3. Check that **Enable Auto-start** is on in the stream settings. Otherwise YouTube receives the stream, but you have to click **Go live** in Studio.

### Facebook, X, TikTok, others

Copy both the server URL and the stream key from the platform's live producer page. X and TikTok give a different URL per region or session, so always paste theirs.

Each destination has an on/off switch. Only switched-on destinations go live, and you can flip them while you're streaming.

## 6. Go live and check

1. In OBS, click **Start Streaming**.
2. In Multistream Relay:
   - The top pill turns **LIVE · 3 of 3 destinations**. It's amber if any destination isn't live yet.
   - The input panel shows bitrate, frame rate, resolution and codecs coming from OBS.
   - Each destination shows **Live** with its outgoing bitrate and uptime. **Upload** in the top bar is the total you're sending.
3. Open each platform's dashboard preview (Twitch Stream Manager, Kick dashboard, YouTube Live Control Room) and confirm video and audio.
4. When you're done, click **Stop Streaming** in OBS. All destinations end their broadcasts immediately.

What the destination states mean:

| State | Meaning |
| --- | --- |
| **Standby** | Enabled; goes live when OBS starts streaming. |
| **Connecting…** | Connecting to the platform. |
| **Live** | Sending video. |
| **Live · upload struggling** | Your upload can't keep up, so frames are being dropped for this destination only. Lower the bitrate or use fewer destinations. |
| **Retrying in Ns** | The platform refused or dropped the connection. The reason appears underneath, and the relay keeps retrying (up to every 30 s). |
| **Error** | The destination itself is invalid, for example a malformed server URL. Click **Edit** and fix it. |
| **Re-enter stream key** | The saved key can't be decrypted, usually after moving to another PC (see [section 9](#9-update-move-or-reset)). |
| **Off** | Switched off. |

### Watch chat and alerts

The **Chat & Alerts** tab (next to **Relay** at the top) shows chat from Twitch, Kick, YouTube and TikTok merged into one feed, with follows, subs, memberships, gifts, bits, Kicks, Super Chats, tips and raids in the **Alerts** column.

Chat sources are separate from relay destinations. Adding a channel here doesn't stream to it, and removing one doesn't touch your relay. Each source has an on/off switch, an **Edit** button and a **Remove** button. Open **Chat & Alerts → Chat sources**, pick a platform under **Add a source**, fill in the boxes and click **Add**.

**Twitch**

1. Pick **Twitch** and type your channel name (or paste your `twitch.tv/...` link).
2. It shows **Connected** once the chat is joined. No login is needed.

**Kick**

Kick blocks apps from looking up a channel, so you copy the channel's details from your browser once:

1. Pick **Kick** and type your channel name.
2. Click **Open channel info ↗**. Your browser opens `kick.com/api/v2/channels/yourname`, a page of text.
   - If Kick shows a security check instead, complete it and wait for the text page.
   - In Firefox, click **Raw Data** at the top first.
3. Press **Ctrl+A**, then **Ctrl+C**, and paste with **Ctrl+V** into the **Channel info** box.
4. Click **Add**. The source shows **Connected** within a few seconds.

Kick chat is read as a guest. It includes subs, gifted subs, hosts, Kicks and reward redemptions, but not follows (Kick doesn't send those to guests; see StreamElements below).

**YouTube**

1. Pick **YouTube** and type your handle (`@yourname`) or paste your channel link.
2. While you aren't live it shows **Not live · checking in 60s**. It finds your live stream by itself within a minute of you going live, and goes back to waiting when the stream ends.

The app finds **public** streams. For an **unlisted** stream, add the stream's link (`youtube.com/live/...` or `youtu.be/...`) as the source instead of your channel. YouTube chat includes Super Chats, Super Stickers, memberships, gifted memberships and gifts, but not new subscribers (see StreamElements below).

**TikTok**

1. Pick **TikTok** and type your username (`@yourname`).
2. While you aren't live it shows **Not live · checking in 60s**. It connects by itself within a minute of you going live, and goes back to waiting when the LIVE ends.

TikTok has no public API for LIVE chat, so this uses the community TikTok-Live-Connector library. If the source keeps showing a rate-limit error, create a free account at eulerstream.com and paste its API key into **Euler Stream API key** (Edit the source).

**StreamElements (alerts)**

If you use StreamElements for your on-screen alerts, the app can show the same alerts, including follows and tips:

1. On streamelements.com, click your avatar (top right) → **Account** → **Channels** → **Show secrets**, and copy the **JWT token**. Treat it like a password: anyone with it can act as your StreamElements account.
2. In the app, pick **StreamElements**, paste the token, and tick the platforms whose alerts should come from StreamElements (for example **Twitch**).
3. Click **Add**.

To get Kick follows the same way:

1. On streamelements.com, sign in with your **Kick** account (or add Kick from the channel switcher under your avatar), and allow StreamElements to access it.
2. Switch to your Kick channel under your avatar, then copy that channel's **JWT token** (avatar → **Account** → **Channels** → **Show secrets**). Each StreamElements channel has its own token.
3. In the app, add a second **StreamElements** source with that token and tick only **Kick**. It is named *StreamElements Kick*.
4. To test, use **Emulate** on the StreamElements dashboard (or have someone follow). The alert should appear in the app's **Alerts** column.

YouTube and X work the same way: link the account in StreamElements, switch to that channel, copy its token, and add a StreamElements source with only **YouTube** or **X** ticked. For YouTube this adds new subscribers, which YouTube chat doesn't include; for X it is the only source of alerts, because X has no chat source in the app. YouTube alerts only arrive while the stream is **public**.

For the ticked platforms, the subs, gifts, bits, Super Chats, raids and follows from the chat connections are hidden, so each alert shows once. Keep your Kick and YouTube chat sources switched on: they still show the chat, plus Kicks, hosts and reward redemptions on Kick and gifts on YouTube. Tick a platform only on the source whose token belongs to that platform's channel, or that platform's alerts won't show at all. The token is stored encrypted. If you reset it on StreamElements, the source shows *"StreamElements rejected the token"*; click **Edit** and paste the new one.

**Tips**

- **7TV emotes** show automatically for Twitch, Kick and YouTube channels that use 7TV. Untick **Show 7TV emotes** in **Chat sources** to turn them off.
- If you scroll up in the chat, it stops following new messages. Click **New messages ↓** to jump back down.
- Messages that moderators delete are struck through.
- When you're on the **Relay** tab, a number on the **Chat & Alerts** tab counts the alerts you haven't seen.
- If a Twitch channel stays on **Reconnecting** with *"Twitch didn't confirm the channel"*, the name is probably misspelled, or the channel was renamed or suspended.
- Hover over a source chip at the top of the tab to see its status or error.

## 7. Keep it running

- **Closing the window while live** asks what to do. Choose **Keep relaying in the background** to hide the app in the notification area (system tray, possibly under the **^** overflow arrow). Choose **Stop all streams and quit** to end every broadcast. Click the tray icon to bring the window back. Closing while **not** live simply quits.
- **Sleep:** the app stops Windows from going to sleep while you're live. Closing a laptop lid or pressing the power button still sleeps the PC. For a dedicated streaming PC, set **Settings → System → Power & battery → Screen and sleep → "When plugged in, put my device to sleep after" → Never**.
- **Start with Windows (optional):**
  1. Press **Win + R**, type `shell:startup` and press Enter.
  2. In that folder, right-click → **New → Shortcut** and browse to the portable `.exe` (or the installed app).

## 8. Streaming from another PC or over the internet

The relay can receive the stream from a different computer. For example, a gaming PC runs OBS and a second PC with a better connection does the relaying, or someone streams to your relay from another location.

### 8.1 Turn on remote access

1. In Multistream Relay, open **Settings → Other computers and the internet**, then click **Save**.
   - A strong stream key is required in this mode, and one is generated automatically if needed.
2. Windows may show **"Windows Defender Firewall has blocked some features of this app"**. Tick **Private networks**, untick **Public networks**, and click **Allow access**.
   - If you clicked **Cancel**, Windows created a rule that *blocks* the app. Fix it with step 3 and the block-rule cleanup under [Troubleshooting](#10-troubleshooting).
3. **Recommended:** add a firewall rule for the **port** instead of relying on the prompt. The portable `.exe` runs from a folder whose name changes with every new build, so a program-based rule stops matching after you update. Run in **PowerShell as administrator**:

   ```powershell
   New-NetFirewallRule -DisplayName "Multistream Relay (RTMP 1935)" -Direction Inbound -Protocol TCP -LocalPort 1935 -Action Allow -Profile Private
   ```

   Change `1935` if you use another port.
4. Make sure your network is marked **Private**: **Settings → Network & internet → Ethernet** (or **Wi-Fi → your network**) **→ Network profile type → Private network**. To check from PowerShell:

   ```powershell
   Get-NetConnectionProfile
   ```

The input panel now shows a **Local network** address (for example `rtmp://192.168.1.50:1935/live`) and a template for the **Internet** address.

### 8.2 Same network (two-PC setup)

1. On the **OBS PC**, set **Server** to the relay's *Local network* address and use the relay's stream key.
2. If OBS can't connect, test the path from the OBS PC in PowerShell. Use the relay PC's address:

   ```powershell
   Test-NetConnection 192.168.1.50 -Port 1935
   ```

   `TcpTestSucceeded : True` means the network and firewall are fine. If it's `False`, recheck steps 2–4 of 8.1.
3. Optional: in your router, give the relay PC a fixed address (a "DHCP reservation") so the URL never changes.

### 8.3 Over the internet, without opening ports: Tailscale (easiest and safest)

Tailscale creates a private, encrypted network between your devices, with no router changes and nothing exposed to the internet.

1. Install Tailscale (<https://tailscale.com>) on **both** PCs and sign in to the same account on each.
2. On the relay PC, find its Tailscale address (starts with `100.`) in the Tailscale tray menu.
3. In OBS on the remote PC, use `rtmp://100.x.y.z:1935/live` and the relay's stream key.
4. If it doesn't connect, allow the port for Tailscale addresses on the relay PC (PowerShell as administrator):

   ```powershell
   New-NetFirewallRule -DisplayName "Multistream Relay (Tailscale)" -Direction Inbound -Protocol TCP -LocalPort 1935 -RemoteAddress 100.64.0.0/10 -Action Allow -Profile Any
   ```

Tailscale encrypts the traffic, so plain RTMP is fine over it.

### 8.4 Over the internet with port forwarding

1. Do 8.1 and the DHCP reservation from 8.2 first.
2. In your router's admin page, add a **port forward**: external TCP **1935** → the relay PC's LAN address, port **1935**.
3. Find your **public IP**: your router's status page shows it as the *WAN* or *Internet* address.
   - If the router's WAN address starts with `10.`, `192.168.`, `172.16–31.` or `100.64–127.`, or doesn't match what a "what is my IP" website shows, you're behind **CGNAT or double NAT**. Port forwarding won't work, so use Tailscale (8.3) instead.
4. If your public IP changes from time to time, set up a free dynamic-DNS name (for example DuckDNS or No-IP, or your router's built-in DDNS). Then use that name instead of the IP.
5. In OBS on the remote PC: `rtmp://<public IP or DDNS name>:1935/live` plus the relay's stream key.
6. Test it **from outside your network**, for example a laptop on a phone hotspot. Many routers can't reach their own public IP from inside.

Protections that are always on while the relay is exposed:
- The stream key is mandatory.
- 5 wrong keys from one address within 10 minutes block it for 15 minutes.
- Connections that don't authenticate within 15 seconds are dropped.
- Connection counts are capped.
- Only one encoder can stream at a time.
- Nobody can watch your feed through the relay.

### 8.5 Optional: encrypted ingest (RTMPS)

Plain RTMP sends your relay's stream key unencrypted. To encrypt it when streaming over the open internet (not needed with Tailscale), you need:

- A domain name pointing at your public IP (a DDNS name works).
- A certificate for that name from a public authority. On Windows, **win-acme** (<https://www.win-acme.com>) can get a free Let's Encrypt certificate and save it as **PEM files**.

Then:
1. In Multistream Relay **Settings**, tick **Accept RTMPS (TLS) connections**. Browse to the certificate PEM (full chain) and the private-key PEM, and click **Save**.
2. In OBS, use `rtmps://your.domain:1935/live`.
3. Certificates renew every few months. **Restart Multistream Relay after a renewal** so it loads the new files.

## 9. Update, move or reset

- **Update (portable):** close the app and replace the `.exe` with the new one **in the same folder**. Keep the `MultistreamRelay-data` folder, which holds your settings.
- **Update (installer):** run the new setup `.exe`. Settings in `%APPDATA%\Multistream Relay\` are kept.
- **Move to another PC or Windows user:** stream keys are encrypted for the current Windows user, so after a move:
  - Each destination shows **Re-enter stream key**. Edit each one and paste its key again.
  - A **new relay stream key** is generated, so copy it into OBS again.

  The original keys stay in the file, so the folder still works unchanged on the first PC.
- **Open the settings folder:** **Settings → Open data folder**.
- **Reset everything:** close the app, delete `config.json` in the data folder, and start the app again.

## 10. Troubleshooting

Open the **Activity** panel first. Most problems are explained there.

| Symptom | What to do |
| --- | --- |
| OBS: **"Failed to connect to server"** | Check that Multistream Relay is running and shows **Waiting for encoder**, not a red error. The server in OBS must match the app exactly, including the port. |
| OBS: **"Could not access the specified channel or stream key"** | The key in OBS doesn't match. Click **Copy** next to the Stream key in the app and paste it into OBS again. The Activity log shows *Rejected encoder … Invalid stream key*. |
| Red banner: **"Port 1935 is already in use"** | Find the program using it (command below). Close that program, or set another port in Settings and in OBS. |
| A destination stays on **Retrying**, with *Invalid stream key*, *Connection reset by the server* or *closed … check the stream key* | The platform rejected the key or URL. Copy both again from the platform's dashboard. Kick needs the URL from **your** dashboard. Twitch keys must not have spaces. |
| **"Server name could not be resolved"** | There's a typo in the server URL, or the PC has no internet or DNS. |
| **"Live · upload struggling"**, *dropping frames* in the log | Your upload is too slow for bitrate × destinations. Lower the OBS bitrate, turn off a destination, or use Ethernet. |
| Picture on a platform stutters or buffers, but the relay shows Live | Check OBS: **CBR**, **Keyframe Interval 2 s**, and a sensible bitrate (section 4.2). |
| Remote OBS can't connect | Work through section 8 in order: firewall rule, Private network profile, `Test-NetConnection` from the LAN, port forward, CGNAT check, and test from outside your network. |
| Remote OBS was working, then gets refused | After 5 wrong keys, that address is blocked for 15 minutes. Fix the key in OBS, then wait or restart Multistream Relay, which clears blocks. |
| Firewall still blocks after you add an allow rule | A **block** rule from a cancelled prompt wins over allow rules. Remove it with the commands below. |
| `npm` → *running scripts is disabled* | Use `npm.cmd`, or run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` (section 2, option C). |

**Which program is using port 1935** (PowerShell):

```powershell
Get-NetTCPConnection -LocalPort 1935 -State Listen | ForEach-Object { Get-Process -Id $_.OwningProcess }
```

**List firewall rules that block the app** (PowerShell):

```powershell
Get-NetFirewallRule -Direction Inbound -Action Block | Where-Object DisplayName -like "*Multistream*"
```

**Remove them** (PowerShell as administrator):

```powershell
Get-NetFirewallRule -Direction Inbound -Action Block | Where-Object DisplayName -like "*Multistream*" | Remove-NetFirewallRule
```
