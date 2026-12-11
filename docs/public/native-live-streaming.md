# Native Windows Live Streaming

TS6 Manager Live is an optional native Windows client for
streaming screen or window content through a TeamSpeak media bot.

OBS is not required.

## Development status

This feature is an integration candidate.

The backend, frontend and Windows client have been built,
and automated regression tests have been exercised.

A complete end-to-end deployment and security validation is
required before production activation.

Live streaming is disabled by default.

## Architecture

    Windows client
        HTTPS -> trusted reverse proxy -> TS6 Manager backend
        RTMPS -> restricted host TCP proxy -> MediaMTX
                                             |
                                             v
                                      Media sidecar
                                             |
                                             v
                                        TeamSpeak

The backend controls device pairing, authorization,
reservations, publisher grants and stream lifetime.

The current implementation supports one native live streaming
publisher per backend instance.

## Server requirements

The supplied deployment templates target a Linux host with:

- Docker and Docker Compose
- systemd
- Nginx
- UFW with IPv4 and IPv6 firewall support
- nftables
- Python 3
- OpenSSL
- A valid TLS certificate for the configured streaming hostname

Other firewall and reverse proxy configurations require
independent adaptation and validation.

The deployment templates must not be installed blindly on
an existing production host.

## Configuration files

- .env.live.example
- docker-compose.live.yml
- docker-compose.live-build.yml
- deploy/live-streaming/mediamtx.yml.example
- deploy/live-streaming/nginx.conf.example
- deploy/live-streaming/infrastructure.env.example
- deploy/live-streaming/firewall.nft
- deploy/live-streaming/scripts/
- deploy/live-streaming/systemd/

Use these files as deployment templates, not as preconfigured
production credentials.

## Backend configuration

Keep TS6_LIVE_ENABLED=0 during preparation.

Configure:

| Variable | Purpose |
|---|---|
| TS6_LIVE_PUBLIC_URL | Public HTTPS origin |
| TS6_LIVE_SERVER_CONFIG_ID | Authorized manager server configuration |
| TS6_LIVE_VIRTUAL_SERVER_ID | Authorized TeamSpeak virtual server |
| TS6_LIVE_ALLOWED_GROUP_IDS | Comma-separated authorized server group IDs |
| TS6_LIVE_ALLOWED_BOT_IDS | Comma-separated authorized bot IDs |
| TS6_LIVE_INGEST_API_PASS | Independent random control API secret |
| TS6_LIVE_INGEST_CALLBACK_SECRET | Independent random callback secret |
| TS6_LIVE_PROXY_SECRET_FILE | File containing the trusted proxy secret |
| TS6_LIVE_MEDIAMTX_CONFIG | Host path to MediaMTX configuration |
| TS6_LIVE_TLS_DIR | Host directory containing TLS certificate and key |
| TS6_LIVE_PASSTHROUGH | Optional compatible H.264 passthrough |

Generate three independent 256-bit secrets using:

    openssl rand -hex 32

Never reuse these secrets or include them in Git.

The configured proxy secret, callback secret and API secret
must be provisioned consistently across their corresponding
services.

## Network requirements

| Port | Purpose | Exposure |
|---|---|---|
| TCP 443 | HTTPS authentication and control | Public HTTPS endpoint |
| TCP 1936 | RTMPS publishing | Restricted by the host ingress gate |
| TCP 1935 | Internal RTMP | Private Docker network only |
| TCP 8888 | Internal HLS | Private Docker network only |
| TCP 9997 | MediaMTX control API | Private Docker network only |
| TCP 3001 | Manager backend | Host loopback / private network |
| TCP 9800 | Media sidecar API | Private Docker network only |

MediaMTX must not publish Docker host ports.

The host proxy provides the restricted RTMPS entry point.
The current infrastructure templates use TCP port 1936.

## Reverse proxy

Review the supplied Nginx template.

Only explicitly supported live API endpoints should be exposed.

The reverse proxy must overwrite the authenticated client-IP
and proxy-secret headers. Client-supplied forwarding headers
must not become trusted authorization data.

The internal MediaMTX authentication callback must not be
reachable through the public HTTPS endpoint.

Keep the backend directly accessible only through trusted
local or private interfaces.

If another proxy or CDN is placed in front of Nginx, validate
the client address trust model before enabling streaming.

Check the complete Nginx configuration for conflicting
location rules.

## Host ingress gate

The supplied nftables configuration uses expiring IPv4 and
IPv6 allowlists and a dedicated packet mark.

The reserved mark is:

    0x5453364c

The administrator must verify that this mark does not conflict
with existing routing, QoS or firewall rules.

The supplied firewall gate expects the following logic before
the normal UFW established-connection acceptance rules:

1. Accept marked non-loopback TCP traffic to port 1936.
2. Drop remaining non-loopback TCP traffic to port 1936.

Both IPv4 and IPv6 chains must implement this ordering.

Do not add an unconditional public allow rule for port 1936.

The firewall synchronization service consumes short-lived
publisher authorization snapshots from the backend.

The ingest guard monitors service identity, container state
and backend watchdog freshness.

The intended behavior is fail-closed when authorization or
control-plane state becomes unavailable.

This behavior must be verified on a dedicated test host,
including service crashes and firewall reloads.

## Infrastructure installation review

Before installing the provided scripts and systemd units:

- Review every privileged script.
- Configure the actual backend and MediaMTX container names.
- Configure the actual Compose network name.
- Confirm that MediaMTX has no published host ports.
- Provision the TLS certificate and private key securely.
- Confirm firewall compatibility for IPv4 and IPv6.
- Confirm the Nginx proxy header trust model.
- Check existing port assignments and systemd unit names.
- Verify that disabling or stopping the services closes ingress.

The TLS synchronization template assumes an appropriate
certificate renewal setup. Review its assumptions before
enabling the timer.

Keep the feature disabled until all checks pass.

## Windows client

See clients/windows-live/README.md for the source build
requirements and client usage.

The client requires a compatible FFmpeg build, Windows capture
APIs and appropriate GPU drivers.

The repository does not distribute a prebuilt Windows client
or an FFmpeg executable.

Device pairing is scoped to the configured HTTPS server origin.
A newly configured server requires its own device registration.

## Operational acceptance tests

Before production activation, verify:

- Authorized and unauthorized TeamSpeak group membership.
- Device pairing and revoked-device rejection.
- Missing, incorrect and malformed proxy credentials.
- Challenge expiration and replay protection.
- Rejection of unauthorized publishers.
- Single-use publisher tokens.
- Rejection of simultaneous unauthorized publishers.
- Bitrate enforcement.
- IPv4 and IPv6 ingress filtering.
- Backend restart and watchdog failure handling.
- Firewall reload and stale authorization handling.
- Certificate renewal and controlled recovery.
- Screen, window and process-audio capture.
- Start, stop and reconnect behavior.
- Normal manager operation without the optional feature.

## Rollback

Disable live streaming before removing its infrastructure.

Stop the dedicated ingress services, confirm that port 1936
is closed and remove only the dedicated feature configuration.

Restore the standard deployment using the established
backup and rollback procedure.

Do not remove the primary manager database, shared media
volumes or unrelated firewall rules.

## Licensing

See the repository LICENSE and the Windows client README.

FFmpeg, NAudio, MediaMTX and the .NET runtime retain their
own applicable license terms.

Binary redistribution requires a separate compliance review.
