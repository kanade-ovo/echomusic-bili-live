# Third-Party Notices & Disclaimer

EchoMusic · B站直播点歌 (`echomusic-bili-live`) v1.6.1

This is an unofficial community plugin for an independently installed **EchoMusic** desktop player.
EchoMusic itself, music files, user account credentials, private broadcaster identity codes, and fixed control tokens are **not** included or redistributed in this repository or its releases.

## Project License

- The plugin source (`src/`) and Go live helper source (`helper/`) are licensed under the **MIT License** (see [LICENSE](./LICENSE)).

## Design Attribution & Acknowledgements

- **OBS Song Widget (`/song`) Visual Design**: The three-panel rounded-card visual layout, proportions, and default color palette of `/song` (`src/song.html`, `src/song-client.js`) are directly modeled after **[Widdit/now-playing-service](https://github.com/Widdit/now-playing-service)** (MIT License). All HTML, CSS, and JavaScript implementation code in this plugin was independently rewritten from scratch to integrate natively with EchoMusic. Special thanks to Widdit for the original design.

## Bundled Helper Dependencies

When compiled into `bin/echo-live-helper.exe`, the Go helper links the following open-source libraries (license texts are included under `licenses/`):

- `github.com/gorilla/websocket` v1.5.3 — BSD-2-Clause (`licenses/gorilla-websocket-BSD.txt`)
- `github.com/andybalholm/brotli` v1.1.0 — MIT (`licenses/andybalholm-brotli-MIT.txt`)
- Go standard library & toolchain — BSD-3-Clause & Patent Grant (`licenses/Go-BSD.txt`, `licenses/Go-PATENTS.txt`)

## Optional System FFmpeg

This project does **not** bundle or redistribute `ffmpeg.exe`.
Bilibili BV / av / `b23.tv` requests prioritize native DASH audio streams (`audio/mp4`) via the local proxy without requiring FFmpeg. Only legacy videos that lack DASH audio streams fall back to remuxing via an independently installed `ffmpeg` executable on the user's system `PATH` (or manually placed beside the helper).

## Third-Party OpenBLive Compatible Relay Service Disclaimer

The default `connection.json` ships with a public compatible OpenBLive relay endpoint (`https://src-api.biliaudiobot.com:9443`, `appId: 1661006726438`, originally associated with the AynaLivePlayer / biliaudiobot ecosystem) solely for user convenience when connecting via Bilibili broadcaster identity code (主播身份码).

- This third-party service is **not** operated, owned, or guaranteed by `kanade-ovo` or this project.
- Availability, rate limits, and terms of service are controlled solely by its operator.
- Users may configure any compatible OpenBLive endpoint and App ID of their own, or use the built-in room-number direct connection mode.

## Security Model

- Each installation generates a cryptographically random 256-bit (64-hex) local control token on first launch and stores it in EchoMusic plugin storage.
- The local helper (`127.0.0.1:29637`) binds exclusively to IPv4 loopback, requires constant-time token validation on every endpoint, and restricts media proxying strictly to HTTPS Bilibili media CDN domains.
