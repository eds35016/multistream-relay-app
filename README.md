# <img src="build/icon.png" alt="" width="40" height="40" align="top"> Multistream Relay

Stream once from OBS (or any RTMP encoder) and go live on Twitch, Kick, YouTube, Facebook, X, TikTok and any custom RTMP/RTMPS server at the same time.

```
                       ┌─────────────────────────┐   rtmp   ──▶ Twitch
OBS ── rtmp ──────────▶│   Multistream Relay     │── rtmps ──▶ Kick
 (this PC, your LAN,   │  local RTMP server :1935│── rtmps ──▶ YouTube
  or over the internet)└─────────────────────────┘   ...    ──▶ any RTMP(S) server
```

The relay runs an RTMP server on your computer. Point OBS at it, and it forwards the stream unchanged to every destination you have enabled. Nothing is re-encoded, so it uses almost no CPU, and each platform receives exactly what OBS produced.

Windows, macOS and Linux are supported. The core is plain Node.js with no runtime dependencies, and the desktop UI is Electron.

## Features

- **Local RTMP ingest.** OBS streams to `rtmp://127.0.0.1:1935/live` with a generated stream key.
- **Any number of destinations.** Includes presets for Twitch, Kick, YouTube, Facebook, X and TikTok, and supports RTMP and RTMPS (TLS). Each destination can be switched on or off while you are live.
- **Independent reconnects.** If one platform drops, only that destination reconnects (exponential backoff, up to 30 s between attempts). The others are untouched. Every reconnect starts cleanly on a keyframe, with timestamps rebased to zero.
- **Encoder drop protection.** If the encoder disconnects unexpectedly, destinations stay connected for a configurable grace period (30 s by default), so a brief network blip does not end your broadcasts. A normal *Stop Streaming* in OBS ends them immediately.
- **Congestion handling.** If your upload can't keep up with a destination, whole GOPs are dropped for that destination only, so delay doesn't keep growing. Stalled connections are detected and reset.
- **Remote ingest.** Optionally accept streams from another PC on your network or from anywhere on the internet. See [Remote streaming](#streaming-from-another-computer-or-over-the-internet).
- **Stream keys are encrypted at rest** with the OS credential store (Windows DPAPI, macOS Keychain, Linux libsecret/KWallet).
- **Live stats.** Incoming bitrate, fps, resolution, codecs and encoder; per-destination status, outgoing bitrate, uptime, queued data and dropped frames; plus an activity log.
- **Enhanced RTMP passthrough.** HEVC, AV1 and Opus are forwarded as-is, provided the destination accepts them.
- **Chat & Alerts tab.** Merged chat from Twitch, Kick, YouTube and TikTok, and one alerts feed (follows, subs, memberships, gifts, bits, Kicks, Super Chats, tips, raids), optionally taken from your StreamElements account, which also adds YouTube subscribers and X alerts. Shows Twitch, Kick, YouTube and 7TV emotes. See [Chat & Alerts](#chat--alerts).

## Screenshots

**Relay tab:** OBS input stats, with three destinations live.

![The Relay tab: OBS input stats and three destinations live](docs/images/relay.png)

**Chat & Alerts tab:** Twitch, Kick, YouTube and TikTok chat in one feed, with alerts beside it.

![The Chat & Alerts tab: Twitch, Kick, YouTube and TikTok chat in one feed, with alerts beside it](docs/images/chat.png)

## Quick start

> **On Windows?** Follow the step-by-step [Windows setup guide](docs/windows-setup.md). It covers OBS settings, each platform, firewall, two-PC and internet setups, and troubleshooting.

### Run a build

Download the build for your OS from the [latest release](https://github.com/eds35016/multistream-relay-app/releases/latest), or build it yourself (see [Building](#building)):

| OS      | File                                                                 |
| ------- | -------------------------------------------------------------------- |
| Windows | `MultistreamRelay-<ver>-win-portable.exe` (no install) or `-win-setup.exe` |
| macOS   | `MultistreamRelay-<ver>-mac-<arch>.zip` / `.dmg`                      |
| Linux   | `MultistreamRelay-<ver>-linux-x86_64.AppImage` (portable) or `.tar.gz` |

### Run from source

```bash
npm install
npm start
```

### Set up OBS

1. In Multistream Relay, copy the **Server** and **Stream key** from the *Input from your encoder* panel.
2. In OBS, open **Settings → Stream**, set **Service** to **Custom…**, and paste both values.
3. In Multistream Relay, click **+ Add destination** for each platform. Pick the platform, then paste that platform's server URL and stream key.
4. In OBS, click **Start Streaming**. Every enabled destination goes live. **Stop Streaming** ends them all.

Recommended OBS output settings (**Settings → Output → Streaming**):

- **Rate control: CBR**, **Keyframe interval: 2 s.** Most platforms require this.
- **Bitrate** must be acceptable to *every* destination, because they all get the same encode. 6000 kbps at 1080p30 / 720p60 is safe almost everywhere.
- Your upload bandwidth needs to be roughly **bitrate × number of destinations**, plus headroom. The relay shows the total upload in the top bar.

## Platform notes

The app doesn't fill in server URLs, because platforms change their ingest servers from time to time. Copy the URL from your own dashboard:

| Platform | Where to find the server URL and stream key |
| --- | --- |
| Twitch | Server: pick one from Twitch's [recommended ingest servers](https://help.twitch.tv/s/twitch-ingest-recommendation). Key: Creator Dashboard → Settings → Stream. |
| Kick | Creator Dashboard → Settings → Stream URL & Key |
| YouTube | YouTube Studio → Go live → Stream |
| Facebook | Live Producer → Streaming software |
| X, TikTok | X Media Studio Producer / TikTok LIVE Center. The URL and key are region or session specific. |

## Chat & Alerts

The **Chat & Alerts** tab shows the chat of several channels merged into one feed, with alerts in a separate column. Open **Chat sources** to add channels. Chat sources are separate from relay destinations, so you can follow a channel you don't relay to, and relay to a platform without showing its chat.

- **Twitch:** read anonymously, so no login or token is needed. Shows chat (badges, replies, first-time chatters, highlighted messages, announcements), plus alerts for subs, resubs, gifted subs (a gift bomb is one alert), bits and raids. Messages that moderators delete, and timed-out users' messages, are struck through. Follows aren't part of Twitch chat; add StreamElements to get them.
- **Kick:** read as a guest over the same realtime connection kick.com's own player uses, so no login is needed. Shows chat (badges, replies, Kick emotes) and alerts for subs, gifted subs, hosts, Kicks and reward redemptions. Kick doesn't send follows to guests. Kick blocks apps from looking up channels, so when you add a Kick channel, the dialog has an **Open channel info** link: open it in your browser, select everything, copy it, and paste it into the **Channel info** box. You only do this once per channel.
- **YouTube:** read through the same internal web API that youtube.com's own chat window uses, so no login or API key is needed. Shows chat (owner, moderator, member and verified badges, channel emotes) and alerts for Super Chats, Super Stickers, new members, membership milestones, gifted memberships (one alert per gift) and gifts. Removed messages are struck through. It finds your channel's public live stream by itself, connects while you are live, and checks again every minute while you aren't (a small request). For an unlisted stream, add the stream's link instead of your channel. New subscribers aren't part of YouTube chat; add StreamElements to get them.
- **TikTok:** uses the community [TikTok-Live-Connector](https://github.com/zerodytrash/TikTok-Live-Connector) library, because TikTok has no public API for LIVE chat. Shows chat, gifts (a gift streak is one alert with the total), follows and subscriptions. It connects while you are live and checks again every minute while you aren't. The library signs connections through the Euler Stream service; if you hit its rate limit, add a free [Euler Stream](https://www.eulerstream.com) API key to the source.
- **StreamElements:** an alerts-only source that reads your StreamElements activity feed through StreamElements' [official realtime API](https://docs.streamelements.com/websockets): the same feed your StreamElements overlays use, including follows and tips. For the platforms it covers, the subs, gifts, bits, Super Chats, raids and follows from the chat connections are hidden, so nothing shows twice. It works for Twitch, Kick, YouTube and X, so it also adds YouTube subscribers, and X alerts (X has no chat source). See [Alerts from StreamElements](#alerts-from-streamelements).
- **7TV:** each channel's 7TV emotes and the global set are shown in chat for Twitch, Kick and YouTube, including zero-width emotes layered on the emote before them. Turn this off in **Chat sources**. Emote sets refresh every 10 minutes.

Each source has an **Edit** button. Leave a token or channel-info box empty to keep what is saved.

### Alerts from StreamElements

StreamElements can be linked to Twitch, Kick, YouTube and X. Each channel in StreamElements (your Twitch one, your Kick one, and so on) has its own token, so you add one StreamElements source per channel:

| Source | Token from | Tick | Alerts it provides |
|---|---|---|---|
| StreamElements Twitch | your Twitch channel in StreamElements | Twitch | follows, subs, gifted subs, bits, raids, tips |
| StreamElements Kick | your Kick channel in StreamElements | Kick | follows, subs, gifted subs |
| StreamElements YouTube | your YouTube channel in StreamElements | YouTube | subscribers, memberships, gifted memberships, Super Chats, tips |
| StreamElements X | your X account in StreamElements | X | the X activities StreamElements reports, such as follows |

1. **Twitch:** on streamelements.com, open your Twitch channel, click your avatar → **Account** → **Channels** → **Show secrets**, and copy the **JWT token**. In the app, open **Chat sources**, pick **StreamElements**, paste the token, tick only **Twitch**, and click **Add**.
2. **Kick, YouTube or X:** sign in to streamelements.com with that account (or add it from the channel switcher under your avatar) and allow access. Switch to that channel under your avatar, copy *its* **JWT token** the same way, and add another StreamElements source in the app with only that platform ticked.
3. Keep your **Kick** and **YouTube** chat sources switched on. They still provide the chat, and the alerts StreamElements doesn't replace (Kicks, hosts and reward redemptions on Kick; gifts on YouTube).
4. Test each one with **Emulate** on the StreamElements dashboard. The alert should appear in the app's **Alerts** column.

YouTube alerts only arrive while your stream is **public**: StreamElements can't read private or unlisted streams. A YouTube "subscriber" (a free channel subscription) shows as a follow, and a paid membership as a sub. Tips made on your StreamElements tipping page, and merch orders, appear under the source's platform.

Tick a platform only on the source whose token belongs to that platform's channel. Otherwise the app hides that platform's alerts from its chat connection and they never arrive from StreamElements. Tokens are stored encrypted like stream keys. Treat them like passwords. The [Windows setup guide](docs/windows-setup.md#watch-chat-and-alerts) has the same steps.

The app keeps the last 300 messages and 100 alerts while it runs. **Clear view** only clears what's on screen.

## Streaming from another computer or over the internet

Open **Settings → Who can send a stream to this relay?** and choose **Other computers and the internet**. The relay then listens on all network interfaces, and the input panel shows the addresses to use (this computer, your LAN IPs, and a template for your public address).

- **Same network (two-PC setup):** use the *Local network* address in OBS on the other PC. Allow the app through your OS firewall when prompted.
- **Over the internet:** forward TCP port 1935 (or whichever port you chose) on your router to this computer. Then use `rtmp://<your public IP or dynamic-DNS name>:1935/live` in OBS. A tunnel service that forwards raw TCP (such as playit.gg or ngrok TCP) also works.

Protections when the port is exposed:

- A **stream key is mandatory**. One is generated for you (`relay_` + 32 random characters, about 190 bits), and keys shorter than 16 characters are refused. Keys are compared in constant time.
- **Brute-force blocking:** 5 wrong keys from one IP within 10 minutes block that IP for 15 minutes.
- Connections that don't authenticate within 15 s are dropped. Until a valid key is presented, the server accepts only small messages (64 KB) and a handful of chunk streams. Total connections and connections per IP are capped.
- Only one encoder can publish at a time, and playback requests are refused, so nobody can watch your feed through the relay.
- **RTMPS ingest (optional):** plain RTMP sends the stream key unencrypted. If you have a TLS certificate for a domain that points at your relay (for example from Let's Encrypt), enable **Accept RTMPS** in Settings, select the PEM certificate and key, and use `rtmps://your.domain:1935/live` in OBS. OBS only trusts certificates from public certificate authorities.

> Connections arriving from `127.0.0.1` (for example a local tunnel agent) are never blocked. Otherwise one attacker could lock out everyone using the tunnel. The long random key still protects them.

## How it works

- `src/core/` is a dependency-free RTMP implementation in Node.js:
  - `session.js`, `chunk.js`, `amf0.js`: handshake, chunk stream (de)multiplexing, AMF0, protocol control, acknowledgements and pings.
  - `server.js`: the hardened ingest server (single publisher, auth, limits, bans, optional TLS).
  - `client.js`: the publisher. It connects to platforms the way OBS does (`connect → releaseStream → FCPublish → createStream → publish`) over TCP or TLS.
  - `relay-target.js`: one destination, covering reconnect/backoff, keyframe-aligned starts, timestamp rebasing, congestion dropping and stall detection.
  - `relay-manager.js`: wires the ingest to the destinations, caches metadata and sequence headers for late joiners, handles the grace period, and produces stats.
- `src/chat/` is the Chat & Alerts back end:
  - `twitch.js`: anonymous Twitch IRC over WebSocket, with the IRC parser, conversion of messages and notices into chat and alert events, reconnects and keepalive.
  - `kick.js`: Kick's realtime (Centrifugo) socket with a guest token, token refresh, keepalive, and conversion of Kick events.
  - `youtube.js`: YouTube live chat through YouTube's internal web API (InnerTube): finds the live stream with one small request, then polls the chat in Live chat mode.
  - `tiktok.js`: TikTok LIVE through the `tiktok-live-connector` library, with offline polling and gift-streak handling.
  - `streamelements.js`: the StreamElements Astro activity feed, with resume after server restarts.
  - `platforms.js`: the list of chat platforms, their form fields and validation.
  - `seventv.js`: 7TV emote sets from 7TV's public API, cached, and swapped into message text.
  - `chat-manager.js`: one connector per chat source, merged and batched for the UI, with recent history, moderator deletions, and StreamElements replacing duplicate alerts.
- `src/main/` is the Electron main process: window, tray, IPC, and encrypted config storage.
- `src/renderer/` is the UI: plain HTML/CSS/JS, a strict Content-Security-Policy, and no Node access. Chat text is never parsed as HTML. Images load only from the Twitch, Kick, YouTube, TikTok and 7TV emote CDNs.

Settings are stored in `config.json` in the app data folder:

- Windows: `%APPDATA%\Multistream Relay\`
- macOS: `~/Library/Application Support/Multistream Relay/`
- Linux: `~/.config/Multistream Relay/`

The **Windows portable** build keeps settings next to the `.exe`, in `MultistreamRelay-data\`. Stream keys are encrypted for the current OS user. If you move the portable folder to another PC, the app asks you to re-enter destination keys, and it keeps the originals so they still work on the first PC.

## Development

```bash
npm install          # Electron, electron-builder, ffmpeg-static (for the e2e test)
npm start            # run the app
npm test             # unit + integration tests (protocol, relay, ingest security, config, chat)
npm run test:e2e     # FFmpeg encoder -> relay -> FFmpeg RTMP server, then decode-checks the recording
npm run icons        # regenerate icons (scripts/make-icons.js, no image libraries)
```

`RELAY_USER_DATA=<dir>` makes the app use a throwaway settings folder.

## Building

electron-builder builds for the OS it runs on:

```bash
npm run dist:win     # Windows: portable .exe + NSIS installer   (on Windows)
npm run dist:mac     # macOS: .dmg + .zip for x64 and arm64       (on macOS)
npm run dist:linux   # Linux: AppImage + tar.gz                   (on Linux)
```

`.github/workflows/build.yml` runs the tests and builds all three platforms on GitHub Actions for every push and pull request. Each run keeps its builds as *Artifacts*. Pushing a version tag (such as `v0.2.0`) also publishes a GitHub Release with the builds attached.

Builds are **unsigned**:

- **Windows:** SmartScreen may warn. Click *More info → Run anyway*.
- **macOS:** right-click the app and choose *Open* the first time, or run `xattr -dr com.apple.quarantine "Multistream Relay.app"`.
- **Linux:** the AppImage needs FUSE 2 (`libfuse2`) on some distributions. Mark it executable with `chmod +x`.

## Limitations

- No transcoding. Every destination gets the same video, so choose settings that all of them accept.
- Twitch *Enhanced Broadcasting* (multitrack) is configured by OBS through Twitch's own service settings and doesn't apply to a custom server. Use a single track.
- When OBS streams to the relay, OBS's *dynamic bitrate* only reacts to the link between OBS and the relay. When the relay runs on the same PC, that link never congests. The relay handles slow uploads per destination by dropping frames.
- Kick, YouTube and TikTok chat are read through the same unofficial connections those platforms' own websites and apps use (TikTok through the community TikTok-Live-Connector library), because their official APIs don't offer this without a developer account. If a platform changes them, that chat source can stop working until the app is updated. Twitch chat and StreamElements alerts use official interfaces.

## License

Multistream Relay is released under the [MIT License](LICENSE). Copyright (c) 2026 the Multistream Relay contributors.

Bundled third-party software keeps its own license:

- [Electron](https://www.electronjs.org/) (MIT), with Chromium's licenses in the app folder (`LICENSES.chromium.html`).
- [FFmpeg](https://ffmpeg.org/), through [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) (GPL-3.0-or-later). The relay runs it as a separate program.
- [TikTok-Live-Connector](https://github.com/zerodytrash/TikTok-Live-Connector) and its [Protobuf bindings](https://github.com/isaackogan/TikTok-Webcast-Protobuf) (AGPL-3.0, source at those links). Their licenses add a permission to use them in other apps without those apps becoming AGPL, as long as they don't power a closed-source hosted service.
