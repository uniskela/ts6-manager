# Credits

This fork builds on the original [clusterzx/ts6-manager](https://github.com/clusterzx/ts6-manager) project and community reports.

> When a fork PR directly adapts an external patch, finding, or implementation, that PR should update this file so attribution lands with the code that depends on it.

For source-revision evidence, provenance categories, and the maintainer policy for future external work, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Upstream project

- **Author / maintainer:** [@clusterzx](https://github.com/clusterzx) and contributors to `clusterzx/ts6-manager`
- **License:** MIT (see [LICENSE](LICENSE))

## Community issues and pull requests reflected in this fork

Ideas, bug reports, and patches from the upstream tracker that informed or were adapted into this continued version:

| Upstream | Reporter / author | What we took |
|----------|-------------------|--------------|
| [Issue #30](https://github.com/clusterzx/ts6-manager/issues/30) / [PR #39](https://github.com/clusterzx/ts6-manager/pull/39) | [@dbillai](https://github.com/dbillai), [@s3bul](https://github.com/s3bul) | Strip TS3 `[URL]` BBCode from music `!play` / queue args |
| [Issue #37](https://github.com/clusterzx/ts6-manager/issues/37) / [PR #62](https://github.com/clusterzx/ts6-manager/pull/62) | [@Albirew](https://github.com/Albirew), [@BalconyJH](https://github.com/BalconyJH) | WebQuery connection test returns real errors / version |
| [Issue #54](https://github.com/clusterzx/ts6-manager/issues/54) / [PR #56](https://github.com/clusterzx/ts6-manager/pull/56) | [@BehaveDude](https://github.com/BehaveDude) | Tolerate unknown voice-protocol escape sequences (e.g. `\H`) |
| [Issue #49](https://github.com/clusterzx/ts6-manager/issues/49) / [Issue #75](https://github.com/clusterzx/ts6-manager/issues/75) | [@pimushkin](https://github.com/pimushkin), [@crtnbr](https://github.com/crtnbr) | Auto-rank online-time persistence |
| [Issue #78](https://github.com/clusterzx/ts6-manager/issues/78) | [@StEnDi78](https://github.com/StEnDi78) | SSH settings applied on connection edit + reconnect |
| [Issue #47](https://github.com/clusterzx/ts6-manager/issues/47) | [@LennBoedd](https://github.com/LennBoedd) | Music bot delete / lifecycle cleanup |
| [Issue #57](https://github.com/clusterzx/ts6-manager/issues/57) | [@Vman1194](https://github.com/Vman1194) | Clear queue also stops current playback |
| [Issue #67](https://github.com/clusterzx/ts6-manager/issues/67) | [@Lordeisenhelm](https://github.com/Lordeisenhelm) | Password UI aligned with backend 8+ policy |
| [Issue #80](https://github.com/clusterzx/ts6-manager/issues/80) | [@bufanda](https://github.com/bufanda) | Dependency / Trivy-driven upgrades |
| [Issue #79](https://github.com/clusterzx/ts6-manager/issues/79) | [@meauxh](https://github.com/meauxh) | Music library filesystem scan |
| [PR #66](https://github.com/clusterzx/ts6-manager/pull/66) | [@ValiOff8](https://github.com/ValiOff8) | Show bot ID on music bot cards |
| [Issue #77](https://github.com/clusterzx/ts6-manager/issues/77) | [@StEnDi78](https://github.com/StEnDi78) | Add/remove clients from server groups in UI |
| [Issue #63](https://github.com/clusterzx/ts6-manager/issues/63) | [@Slipi089](https://github.com/Slipi089) | AFK mover exempt channel IDs |
| [Issue #31](https://github.com/clusterzx/ts6-manager/issues/31) / [Issue #38](https://github.com/clusterzx/ts6-manager/issues/38) | [@D3nnis3n](https://github.com/D3nnis3n), [@Albirew](https://github.com/Albirew) | Offline client permissions + “modified only” filter |
| [Issue #44](https://github.com/clusterzx/ts6-manager/issues/44) / [PR #70](https://github.com/clusterzx/ts6-manager/pull/70) | [@vinookie](https://github.com/vinookie) | Spotify link → YouTube resolve (no native Spotify playback) |
| [Issue #46](https://github.com/clusterzx/ts6-manager/issues/46) | [@TheMaxik](https://github.com/TheMaxik) | `command_args_list` for flow chat commands |
| [Issue #68](https://github.com/clusterzx/ts6-manager/issues/68) / [Issue #59](https://github.com/clusterzx/ts6-manager/issues/59) | [@UIP88](https://github.com/UIP88), [@liqinghan2000](https://github.com/liqinghan2000) | Metadata / non-UTF8 tag handling helpers |
| [Issue #58](https://github.com/clusterzx/ts6-manager/issues/58) | [@KorppuJauho](https://github.com/KorppuJauho) | Radio station ID compact / reset |
| [Issue #42](https://github.com/clusterzx/ts6-manager/issues/42) | [@vinookie](https://github.com/vinookie) | Temp-channel safety report; persistent per-flow ownership cleanup and non-forced deletion |
| [Issue #36](https://github.com/clusterzx/ts6-manager/issues/36) | [@vinookie](https://github.com/vinookie) | yt-dlp freshness concern; build-time updates and immutable runtime diagnostics |
| [PR #72](https://github.com/clusterzx/ts6-manager/pull/72) / [PR #76](https://github.com/clusterzx/ts6-manager/pull/76) (reliability subset only) | [@coom](https://github.com/coom) | Connection-pool refresh / self-heal ideas (no Discord/SSO/i18n absorption) |
| [PR #64](https://github.com/clusterzx/ts6-manager/pull/64) | [@joaobosconff](https://github.com/joaobosconff) | All-in-one Docker image (nginx + backend + sidecar) + first-run login → setup redirect |
| [Issue #86](https://github.com/clusterzx/ts6-manager/issues/86) | [@youmanwhole](https://github.com/youmanwhole) | Idempotent voice-client `cleanup()` so a second teardown does not re-emit `disconnected` |
| [Issue #87](https://github.com/clusterzx/ts6-manager/issues/87) | [@youmanwhole](https://github.com/youmanwhole) | Reconnect attempt inflation during grace period (already addressed via `inFlight` / `reconnectAttemptBusy`) |

## Fork contributions

Ideas and patches adapted or cherry-picked from community forks. Where source code was directly adapted, [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) records the licence/provenance evidence observed for the source revision used. That historical record should not be read as a claim about the current licensing of every external repository. See [CHANGELOG.md](CHANGELOG.md) for release notes.

### Reports and verification on this fork

Issue reports and operator follow-up on `uniskela/ts6-manager` that shaped shipped fixes (distinct from upstream `clusterzx` tracker rows above):

| Report | Reporter | What we shipped |
|--------|----------|-----------------|
| [Issue #184](https://github.com/uniskela/ts6-manager/issues/184) / [PR #187](https://github.com/uniskela/ts6-manager/pull/187) | [@D3nnis3n](https://github.com/D3nnis3n) | Ship pinned Deno for yt-dlp YouTube EJS / `n` challenge solving; confirmed Deno + playback path |
| [Issue #185](https://github.com/uniskela/ts6-manager/issues/185) / [PR #190](https://github.com/uniskela/ts6-manager/pull/190) | [@D3nnis3n](https://github.com/D3nnis3n) | Clearer native-metrics provenance when scrape fails; Docker ↔ native TeamSpeak metrics reachability guidance; confirmed **WebQuery + native metrics** after bridge bind + `host.docker.internal` |
| [Issue #150](https://github.com/uniskela/ts6-manager/issues/150) / [PR #192](https://github.com/uniskela/ts6-manager/pull/192) | [@KorppuJauho](https://github.com/KorppuJauho) | Streaming reshape: no-viewer auto-stop, Auto quality (through 2160p / no upscale), VAAPI encoder registry with Constrained High H.264; production notes informed the Uniskela rewrite |
| [Issue #202](https://github.com/uniskela/ts6-manager/issues/202) / [PR #222](https://github.com/uniskela/ts6-manager/pull/222) / [PR #224](https://github.com/uniskela/ts6-manager/pull/224) | [@D3nnis3n](https://github.com/D3nnis3n) | Browser preview ICE: stale `webui-preview` peer reuse fix; browser-side troubleshooting (Trickle ICE test, per-browser settings, fresh-profile tip) from his webrtc-internals dump and testing |
| [Issue #215](https://github.com/uniskela/ts6-manager/issues/215) / [PR #225](https://github.com/uniskela/ts6-manager/pull/225) | [@D3nnis3n](https://github.com/D3nnis3n), [@KorppuJauho](https://github.com/KorppuJauho) | Watched video streams no longer stopped by the channel-empty auto-stop; `BOT_AUTO_STOP_EMPTY_SECONDS=0` honoured for UI-created bots. Reported by D3nnis3n, root cause traced by KorppuJauho |

Shipped with **v1.8.5** (#184 / #185), **v1.9.0** (#150 / #192) and **v1.9.2** (#202 / #215).

### Shipped scout findings

Fixes from the 2026 ecosystem scout (index [issue #508](https://github.com/uniskela/ts6-manager/issues/508)) that are already in this tree. The author is the person who originated the finding.

| Finding | Original author | What shipped |
|---------|-----------------|--------------|
| [F44](https://github.com/uniskela/ts6-manager/issues/693) — Raise the sidecar Go floor past GO-2026-6859 (net/http). Source: [pol4rfuchs/ts6-manager@854bf21](https://github.com/pol4rfuchs/ts6-manager/commit/854bf21) | [@pol4rfuchs](https://github.com/pol4rfuchs) | Sidecar modules and release images build with Go 1.26.11 or newer ([PR #712](https://github.com/uniskela/ts6-manager/pull/712)) |
| [F45](https://github.com/uniskela/ts6-manager/issues/689) — Viewers can read admin-only server data. Source: [3oD/ts6-manager@0b4cb6e](https://github.com/3oD/ts6-manager/commit/0b4cb6e) | [@3oD](https://github.com/3oD) | Viewer accounts are limited to servers and reads they are allowed to see ([PR #711](https://github.com/uniskela/ts6-manager/pull/711)) |

Shipped in **v1.12.0**.

### Community forks

| Fork | Author | Commits / area | Adopted in uniskela |
|------|--------|----------------|---------------------|
| [KorppuJauho/ts6-manager](https://github.com/KorppuJauho/ts6-manager) | [@KorppuJauho](https://github.com/KorppuJauho) | VAAPI/software encoder registry, Auto quality / 4K presets, no-viewer auto-stop; production findings in [`docs/fork-changes.md`](https://github.com/KorppuJauho/ts6-manager/blob/main/docs/fork-changes.md) (bitrate ceiling, libvpx `-minrate`, stream signaling leak) | Used as reference for the rewrite in [PR #192](https://github.com/uniskela/ts6-manager/pull/192) / v1.9.0 ([issue #150](https://github.com/uniskela/ts6-manager/issues/150)); not merged as-is. [`6b8bd28`](https://github.com/KorppuJauho/ts6-manager/commit/6b8bd28) (prefer SDR VP9 over AV1 for YouTube) adapted in [PR #226](https://github.com/uniskela/ts6-manager/pull/226) |
| [LgnRorooo/ts6-manager](https://github.com/LgnRorooo/ts6-manager) | [@LgnRorooo](https://github.com/LgnRorooo) | [`4c734a6`](https://github.com/LgnRorooo/ts6-manager/commit/4c734a62ec65f28a96b134ff56e24bb2b091e773): playlist/repeat/seek/remove chat controls and real download progress | Selectively adapted with server/user scoping, ambiguity handling, bounded jobs and existing playback primitives for v1.6.0 |
| [coom/ts6-manager](https://github.com/coom/ts6-manager) | [@coom](https://github.com/coom) | Auth refresh single-flight, WebQuery boolean fixes, YouTube playlist import, Aug 2026 security review (RBAC, yt-dlp `--`, WebSocket scoping), playlist-import edge-case fixes, `!lyrics` | Phases 1–2, 4, v1.3.9 |
| [uniplayer1/ts6-manager](https://github.com/uniplayer1/ts6-manager) | [@uniplayer1](https://github.com/uniplayer1) | Auto-stop when channel empty, TS3 2568 not fatal, video download-then-stream, volume slider, max duration UI, bot-flow docs | Phases 1, 3, 5 |
| [kytos22/ts6-manager](https://github.com/kytos22/ts6-manager) | [@kytos22](https://github.com/kytos22) | Client avatars + voice-state icons in Channels, per-channel file storage summary | v1.3.9 |
| mqh9007/ts6-manager (historical source; currently unavailable) | [@mqh9007](https://github.com/mqh9007) | Music bot status auto-refresh, client IP/status visibility, Settings About build version | v1.3.9; provenance retained from PR #28, with current verification limits documented in THIRD_PARTY_NOTICES |
| [simardwtf/ts6-manager](https://github.com/simardwtf/ts6-manager) | [@simardwtf](https://github.com/simardwtf) | IPTV / M3U streaming (`!tv`, `!channels`) | v1.3.9 |
| [prankroker/ts6-manager](https://github.com/prankroker/ts6-manager) | [@prankroker](https://github.com/prankroker) | YouTube audio stream-without-download (stream-first `!play`) | v1.3.9 |
| [DomeNinchen/ts6forkmanager](https://github.com/DomeNinchen/ts6forkmanager) | [@DomeNinchen](https://github.com/DomeNinchen) | Condition-expression injection fix, shared music volume for sidecar, non-looping on-demand video + auto-stop, A/V sync clamp, multi-thread VP8 encode tuning, awaited SSH teardown / connect race guards, ServerQuery clients in Channels, preview mute toggle, stream API timeouts | v1.4.0 |
| [bro-network/ts6-manager](https://github.com/bro-network/ts6-manager) | [@bro-network](https://github.com/bro-network) | `11bb242`: incremental local/downloaded music playback and reconnect-state ideas, adapted here with bounded buffering, FFmpeg `-re` pacing, and fork-specific safeguards | PR #42 |
| [bro-network/ts6-manager](https://github.com/bro-network/ts6-manager) | [@bro-network](https://github.com/bro-network) | `49abef5`: resolve the TeamSpeak UDP target once per connection to avoid per-packet DNS resolution | PR #41 |
| [pol4rfuchs/ts6-manager](https://github.com/pol4rfuchs/ts6-manager) | [@pol4rfuchs](https://github.com/pol4rfuchs) | OpenSubsonic/Navidrome search and playback: [`8ff6163`](https://github.com/pol4rfuchs/ts6-manager/commit/8ff6163), [`8d86ff2`](https://github.com/pol4rfuchs/ts6-manager/commit/8d86ff2), [`b964b1a`](https://github.com/pol4rfuchs/ts6-manager/commit/b964b1a), [`793ee0a`](https://github.com/pol4rfuchs/ts6-manager/commit/793ee0a). MIT. Adapted here as a per-server library source (stream or mounted folder) for local playlists and Auto-DJ, with this repository's address checks. | Draft [PR #769](https://github.com/uniskela/ts6-manager/pull/769), issue #679 |

[joshii-h/ts6-manager](https://github.com/joshii-h/ts6-manager) shares the same author line as coom — credit @coom once; SAML work and that tree’s Discord implementation are intentionally not absorbed.

Earlier upstream merges that remain in this tree (already present on `main` before the fork work) also credit community contributors such as [@GingerFury6](https://github.com/GingerFury6), [@LemDog](https://github.com/LemDog), and others via the original git history.

## Not absorbed (intentionally)

Large product expansions from [PR #76](https://github.com/clusterzx/ts6-manager/pull/76) (that PR’s Discord implementation, SAML SSO/MFA suite, full multi-language UI) are not imported. This fork specifies its own optional Discord voice bridge (disabled by default) in [docs/internal/discord-voice-bridge.md](docs/internal/discord-voice-bridge.md). SSO and full i18n remain out of scope. See [docs/internal/plans/opinionated-fork-roadmap.md](docs/internal/plans/opinionated-fork-roadmap.md).
