Stream once from OBS (or any RTMP encoder) and go live on Twitch, Kick, YouTube, Facebook and any other RTMP/RTMPS service at the same time. The stream is relayed unchanged, so nothing is re-encoded.

## Downloads

| OS | File |
| --- | --- |
| **Windows** | `MultistreamRelay-{{VERSION}}-win-portable.exe`: no install, keeps its settings in a folder next to the `.exe` |
|  | `MultistreamRelay-{{VERSION}}-win-setup.exe`: installer |
| **macOS** (Apple Silicon) | `MultistreamRelay-{{VERSION}}-mac-arm64.dmg` (or `.zip`) |
| **macOS** (Intel) | `MultistreamRelay-{{VERSION}}-mac-x64.dmg` (or `.zip`) |
| **Linux** (x64) | `MultistreamRelay-{{VERSION}}-linux-x86_64.AppImage` (portable) or `MultistreamRelay-{{VERSION}}-linux-x64.tar.gz` |

## First launch

These builds are not code-signed yet:

- **Windows:** if SmartScreen says *"Windows protected your PC"*, click **More info → Run anyway**.
- **macOS:** right-click the app and choose **Open** the first time, or run `xattr -dr com.apple.quarantine "/Applications/Multistream Relay.app"`.
- **Linux:** make the AppImage executable (`chmod +x`). Some distributions also need `libfuse2`.

## Getting started

- [README](https://github.com/{{REPO}}/blob/{{TAG}}/README.md): overview, platform notes, remote streaming
- [Windows setup guide](https://github.com/{{REPO}}/blob/{{TAG}}/docs/windows-setup.md): step by step, including the OBS settings, firewall and troubleshooting

## License and source code

Multistream Relay is open source under the [MIT License](https://github.com/{{REPO}}/blob/{{TAG}}/LICENSE). The source code for exactly this release is in the **Source code** downloads below.
