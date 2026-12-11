# Server management

TS6 Manager provides browser-based administration for TeamSpeak servers through WebQuery HTTP, with optional authenticated SSH Query for features that need it.

## Dashboard

The selected virtual server appears in the page header with its Online state and live-refresh status. The page groups operational information into **Server Status**, **Traffic**, and **Runtime & Capacity**, including:

- online users;
- channel count;
- uptime;
- ping;
- bandwidth history; and
- server capacity.

![Dashboard with populated server telemetry](dashboard.png)

## Virtual servers and channels

Administrators can:

- list virtual servers and start or stop them where supported;
- browse and reorder channels with drag-and-drop or the touch/keyboard move control;
- create, edit, and delete channels;
- move connected clients; and
- use server and channel groups.

### Channel icons

TeamSpeak stores icons on the virtual server itself and a channel refers to one by number. In a channel's **Edit** dialog, **Server icons** lists the icons already on the server with previews; click one to use it, or pick the crossed circle for no icon. An administrator can **Upload** a PNG, JPEG, GIF or SVG (at most 256 KB; TeamSpeak shows icons at 16×16) and delete icons that are no longer wanted. SVG previews are shown as images only, so scripts or links inside an SVG never run in the manager. Deleting an icon removes it from every channel and group still using it.

Icons travel over the server's SSH query connection and TeamSpeak's file-transfer port (30033 by default), so SSH credentials must be set on the connection and the manager must be able to reach that port. The query login needs TeamSpeak's icon management permission (`b_icon_manage`) to upload or delete.

### Hosted channel banners

TS6 channels can show a banner image. Instead of hosting the image elsewhere, an administrator can upload it in the channel's **Edit** dialog under **Hosted banners**. The manager stores the image (PNG, JPEG, GIF or WebP, at most 5 MB, up to 100 banners) in its data volume and fills **Banner image URL** with a public link such as `https://ts6.example.com/api/banners/<id>.png`. Saving the channel sends that link to TeamSpeak. One hosted banner can be used by any number of channels.

TeamSpeak clients download the image themselves, so the link must use an address they can reach. TeamSpeak client 6.0.0-beta5.2 loads remote images only over HTTPS, so use an `https://` public URL and an `https://` link when the image is hosted elsewhere. Set the public URL once in the picker (**Public URL of this manager**, asked for after the first upload), or with the `PUBLIC_URL` environment variable; the saved setting wins. Include a path prefix if the manager is served under one. It is the manager's own address, not an image link: to use an image hosted elsewhere, paste its link into **Banner image URL** instead. The `/api/banners/` route is public and serves only the uploaded images under their random names. Deleting a hosted banner breaks the banner on every channel still using it. See [Client 6.0.0-beta5.2](teamspeak-compatibility.md#client-600-beta52).

Human and bot counts exclude ServerQuery sessions by default. Administrators can persistently enable **Show Query clients** when diagnostics require them.

![Channel tree with connected clients](channels.png)

## Clients, permissions, and moderation

Management tools include:

- client list;
- kick, ban, move, and poke actions, with deliberate confirmation for destructive actions and success only after the server accepts a request;
- server-group and channel-group management;
- permission editing at server, channel, client, and group scope;
- ban management;
- privilege tokens;
- complaints; and
- offline messages.

![Sortable client list with status badges](clients.png)

![Server group members](server-groups.png)

Permission edits remain a single-entity workflow. Drafts are isolated by connection, virtual server, permission layer, and entity, and navigation warns before discarding them. **Set only** includes assigned permissions and staged changes. Labels can use the readable Simple mode or raw Technical names.

![Permission editor for a server group](permissions-editor.png)

Compare is read-only: select two to four entities from one permission layer, then use **Set on any**, **Differences only**, or search to inspect raw values, unset states, Skip, and Negate flags. Compare never writes permissions.

![Read-only Permissions Compare](permissions-compare.png)

## Appearance and responsive navigation

Settings → Appearance offers Light, Dark, and Black base themes with Cyan, Violet, Red, Blue, Emerald, and Amber accents. The choice is stored in the current browser.

The same page also has background presets (None, Grid, Dots, Glow, Aurora, and Noise), motion (System, Off, or On), and background intensity (Subtle, Normal, or Strong). System motion follows the browser `prefers-reduced-motion` setting. Intensity is hidden when the background is None. These settings stay in the current browser, and the default look is unchanged: Grid matches the background that previously shipped.

Sidebar sections remember their expanded state, while the mobile menu, dialogs, tables, and editor remain contained on narrow screens.

For installation, safe-area behavior, updates, and offline limits, see [Install TS6 Manager as an app](pwa.md).

## Files and logs

Authenticated SSH Query is used for features that require file-transfer or event access.

On TeamSpeak 6.0.0-beta14 and later, channel file names are UTF-8. Files an older server stored under a non-UTF-8 locale stay hidden in this browser until they are renamed on that server. 6.0.0-beta15 also requires delete permission to replace or append a file, and it checks file and directory names more strictly. See [file names](teamspeak-compatibility.md#file-names-on-600-beta14) and [6.0.0-beta15](teamspeak-compatibility.md#changes-in-600-beta15).

The UI includes:

- channel file browsing (create/delete via SSH Query; upload/download still use the TeamSpeak client). From TeamSpeak client 6.0.0-beta5.2, a download keeps an existing file of the same name, and office documents and applications are shown in their folder instead of opening;
- action-local warnings that browsing a folder does **not** confirm permission to create or delete files;
- demand-driven **storage summaries** via **manual Refresh** only (not on Files page entry — a multi-channel `ftgetfilelist` burst trips Query flood and drops SSH browse; also not after PWA recovery, file mutations, or channel-list changes alone); at most 256 channels are scanned per pass, with remaining channels labelled **Not scanned.**; channels show **Not checked.** until Refresh;
- file create/delete actions bound to the connection, virtual server, channel, and path captured when the dialog opened — switching servers cannot redirect a pending confirmation;
- **Server Logs 2.0** (admin-only): bounded TeamSpeak `logview` pages with Previous/Older cursor paging, Refresh back to the newest page, connection / virtual-server / instance scope labels, page-local search and level filters, and source timestamps with a single page-level note that TeamSpeak does not report timezone (no per-row “timezone unknown”); and
- instance-level settings.

![Server Logs with level badges and paging](server-logs.png)

Log filters never silently fetch the entire history. Instance logfile mode is labeled separately from the selected virtual server so instance-wide rows are not attributed to that VS. Log fetches wait until the selected virtual server is confirmed (same context gate as Clients / Channels). Failed refreshes keep the last successful page but label updates as interrupted — never as “up to date.” If TeamSpeak returns logfile I/O error 2052, the UI shows **TeamSpeak log file unavailable** with a single manual Retry (see [troubleshooting](troubleshooting.md#server-logs-teamspeak-log-file-unavailable-error-2052)).

## Activity journal and administrative audit

Admin-only **Activity Journal** records opt-in TeamSpeak join/leave history for the selected connection and virtual server (column headers: date/time, event, user, type, identity). History auto-refreshes (and the **Live** badge) only while capture status is **Capturing** on the newest page — **Connecting** / **Interrupted** poll status for recovery but do not claim Live. Shared Query/SSH drops (for example a Files listing flood) mark capture **Interrupted** and retry with backoff until the session re-registers. Capture status also distinguishes **Unknown** (not yet loaded), **stale** last-known values after a failed status refresh, and current states — it does not default missing data to Disabled. Connection/SID changes reset journal pagination immediately so an older cursor cannot be reused under the new scope.

**Administrative Audit** lists Manager-initiated admin mutations (not TeamSpeak client activity). Rows show date/time, action, actor, target, connection/SID context, and outcome/result. The newest page live-refreshes about every 10 seconds; older pages stay frozen while paging. A failed refresh keeps prior rows with an interrupted label and hides the Live badge.

## Widgets

Public server widgets can expose selected server status without application login using a dedicated widget token.

Available output includes live HTML, SVG, and PNG. Widget configuration can control whether channel and client information is shown. Footers brand as **ts6-manager** and link to the public GitHub repository. The HTML/iframe embed link is always clickable; the SVG footer link works when the SVG is opened as a document (for example via the direct `.svg` URL), but not when the file is embedded as an `<img>`.

Treat widget tokens as public-access capabilities and expose only the information you intend to publish.

## Access control

The application has administrator and viewer roles plus per-server access control. Sensitive configuration, automation, and server-management operations remain administrator-only.

Viewers see only their assigned servers in the server list and in server details. Requesting a server that is not assigned returns an authorization error. Assigned viewers can still browse that server's channels and connected clients. These reads are administrator-only, including on an assigned server:

- complaints and messages;
- instance information;
- permissions;
- file listings and storage summaries;
- server and channel groups, including their members, permissions, and a connected client's group membership; and
- bans, privilege tokens, and the client database.

See [Security](security.md) for the controls around stored credentials, outbound requests, WebSockets, and automation.
