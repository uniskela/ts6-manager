# TeamSpeak compatibility

The compatibility baseline pin is TeamSpeak Server **6.0.0-beta15**, official image:

~~~text
teamspeaksystems/teamspeak6-server:6.0.0-beta15
~~~

The compatibility workflow below starts that image. Older versions are not intentionally blocked, and manually provisioned WebQuery keys remain supported.

The TeamSpeak client 6.0.0-beta5 needs ts6-manager 1.11.2 or newer for viewers; see [Troubleshooting](troubleshooting.md#teamspeak-600-beta5-never-answers-a-stream). That client note is separate from the server pin above.

## Client 6.0.0-beta5.2

TeamSpeak client 6.0.0-beta5.2 loads remote images only over HTTPS. A channel banner, including one hosted here, needs an `https://` URL to appear in that client. See [Hosted channel banners](server-management.md#hosted-channel-banners).

A channel-file download from that client keeps an existing file of the same name. Office documents and applications are shown in their folder instead of opening. Upload and download stay in the TeamSpeak client. See [Files and logs](server-management.md#files-and-logs).

## Recommended Query settings

Configure these variables on the **TeamSpeak server/container**, not the TS6 Manager container:

~~~env
TSSERVER_QUERY_HTTP_ENABLED=1
TSSERVER_QUERY_HTTP_ALLOW_GUEST=0
TSSERVER_QUERY_SSH_ALLOW_GUEST=0
TSSERVER_QUERY_ADMIN_API_KEY=<secure-stable-key>
~~~

Since beta13, guest HTTP and SSH Query access is enabled by default. TS6 Manager does not need guest access; it requires authenticated WebQuery and uses authenticated SSH when configured.

Restrict Query ports to trusted management networks.

## Deterministic admin API key

On beta13 and later Docker deployments, `TSSERVER_QUERY_ADMIN_API_KEY` provides a deterministic built-in `serveradmin` management key.

Generate a strong value and keep it stable.

Changing this environment variable replaces the relevant built-in management API key. If it changes, update the saved TS6 Manager connection because the previously encrypted key will no longer authenticate.

## Manual API-key provisioning

Authenticated SSH Query can create a persistent management key:

~~~text
use 1
apikeyadd scope=manage lifetime=0 ip=0.0.0.0/0
~~~

`lifetime=0` makes the key non-expiring. Narrow the allowed source range where practical.

The environment-variable bootstrap and manual Query method are alternatives, not two required steps.

## Prometheus metrics

Since beta13, the server provides optional external Prometheus monitoring. The manager allow-list was captured from a beta13 exposition. The beta15 release notes are silent on the metrics exposition, so that fixture stays as captured.

- Metrics are disabled by default.
- The default metrics port is `9187`.
- The endpoint is unauthenticated.
- `TSSERVER_METRICS_IP` controls the bind address.
- `TSSERVER_METRICS_VOICE` enables per-packet voice diagnostics and adds overhead.

Keep the endpoint on a restricted interface/network — it is unauthenticated, so do **not** expose it on the public internet. When a connection enables metrics scrape, TS6 Manager fetches `/metrics` from the configured host/port (defaulting to the WebQuery host). The listener must be reachable from the **manager backend** (for example on a private Docker network). TeamSpeak’s default bind is often localhost-only; that works only when the manager shares that loopback.

## Log timezone

Server logs default to UTC. `TSSERVER_LOG_TIMEZONE` can select `utc` or `local`.

WebQuery `logview` does not report which zone produced a line. TS6 Manager therefore keeps the source timestamp text and shows a single page-level note that the zone is unknown, rather than repeating a per-row label or converting to browser local or UTC. Browser local / UTC presentation is reserved for timestamps whose source timezone is established. Raw source text remains visible on each row.

## File names on 6.0.0-beta14

TeamSpeak 6.0.0-beta14 and later treat file and folder names as UTF-8 on Linux and macOS. The official Docker image sets `LANG=C.UTF-8`. Compose files in this repository do not set `LANG` on the TeamSpeak service, so that image default applies. Do not set `LANG` to a locale that is not UTF-8. 6.0.0-beta15 keeps that behaviour and also rejects more file names, directory names, and S3 object keys. See [Changes in 6.0.0-beta15](#changes-in-600-beta15).

TS6 Manager sends file names over ServerQuery as UTF-8. Icon files and bot avatars use ASCII names. Channel files or folders that an older server stored while its process locale was not UTF-8 are no longer listed or transferred until they are renamed on the TeamSpeak server. The file browser cannot rename a file the server no longer returns.

## Changes in 6.0.0-beta15

TeamSpeak Server 6.0.0-beta15 updates its own database schema to version 67. A server older than beta15 cannot start on that database. Back up the TeamSpeak server database before upgrading the server image. TS6 Manager keeps its own database, `ts6webui.db`, on the current manager schema.

Replacing or appending to an existing channel file requires delete permission. A client can still resume its own unfinished upload. Channel file upload and download stay in the TeamSpeak client. This manager uploads icons and bot avatars with `overwrite=1`. Icon uploads use the SSH Query account, normally `serveradmin`. A music bot uploads its own avatar, so its server group needs file-delete permission to replace an avatar that is already stored. The first upload of a new file still needs upload permission. The refusal text in Bot settings still names file upload; see [Bot avatars](music-bots.md#bot-avatars).

The manager sends file names as UTF-8 and shows the server's error when a name is rejected. Icon and bot-avatar names stay ASCII.

Web Query refuses an expired API key. `lifetime=0` and `TSSERVER_QUERY_ADMIN_API_KEY` stay the non-expiring choices. HTTPS Web Query checks the certificate and private key when the server starts. The compose files in this repository use HTTP Web Query.

`TSSERVER_LICENSE_ACCEPTED` accepts only `accept`. The compose files already set that.

Packet-processing threads are shared by every virtual server. The command pool grows with the number of running virtual servers. `TSSERVER_COMMAND_THREADS` and the matching voice, ack, ping, and init variables are per-server concurrency caps (default `0`, which shares the pool). Command values may be as high as 255. Pool sizes are `TSSERVER_COMMAND_POOL_THREADS` and the matching voice, ack, ping, and init variables. Compose files in this repository leave those variables unset. A value in `tsserver.yaml` overrides the same option's environment variable, and the command line overrides the file.

Address options accept a comma-separated list. These compose files still set `TSSERVER_METRICS_IP` to a single address.

The beta15 notes leave the ServerQuery and WebQuery command set and the permission names unchanged. `serveredit`, `servercreate`, and Query commands that affect another virtual server are checked more strictly. This manager still loads the permission list live with `permissionlist`.

## Compatibility CI

The separate TeamSpeak compatibility workflow starts an isolated official 6.0.0-beta15 server with:

- an ephemeral admin key;
- guest Query disabled;
- readiness checks;
- rejection of unauthenticated HTTP access; and
- real WebQuery calls for `version`, `serverinfo`, `clientlist`, `channellist`, and `serverrequestconnectioninfo`.

It also performs a channel create/info/non-forced-delete round trip.

The workflow does not certify voice/video playback, public YouTube availability, SSH/file transfers, production networking, or every possible TeamSpeak configuration.
