# Local Media Playback

Local media playback allows TS6 Manager to search and stream
video files from an administrator-configured filesystem.

The feature does not require the native Windows streaming
client or the RTMPS ingest infrastructure.

## Requirements

- TS6 Manager built from a revision containing this feature.
- Docker Compose.
- A readable media directory on the host.
- A separate directory for the generated media index.
- Bash, GNU findutils, coreutils and Python 3 for index generation.

The existing published container images may not yet contain
this feature. Use the supplied local build override when
evaluating the feature before an official release.

## Supported file extensions

- MKV
- MP4
- AVI
- MOV
- WebM
- M4V

Actual playback compatibility depends on the codecs supported
by the media sidecar and FFmpeg.

## Configuration

Example host directories:

    /srv/media
    /srv/media-index

Set the following variables in your deployment environment:

    TS6_LOCAL_MEDIA_DIR=/srv/media
    TS6_LOCAL_MEDIA_INDEX_DIR=/srv/media-index

The media directory is mounted read-only into the backend
and media sidecar at /media.

The index directory is mounted read-only into the backend
at /media-index.

## Generate the media index

Run the following command on the host from the repository root:

    WATCH_MEDIA_HOST_ROOT=/srv/media \
    WATCH_MEDIA_INDEX_PREFIX=/media \
    WATCH_MEDIA_INDEX_FILE=/srv/media-index/media-index.txt \
    bash scripts/refresh-local-media-index.sh

The index is replaced atomically after successful generation.

By default, an empty result does not replace an existing index.
This protects against accidental index replacement when the
underlying storage is unavailable.

Set WATCH_MEDIA_MIN_FILES to a suitable minimum for larger
libraries. Use 0 only when an empty index is intentional.

The generated index must be readable by the backend container.
The media files must be readable by both backend and sidecar.

## Docker Compose

For an isolated development or evaluation deployment, use:

    docker compose \
      -f docker-compose.yml \
      -f docker-compose.local-media.yml \
      -f docker-compose.live-build.yml \
      config

After reviewing the configuration, build the candidate images
using the same Compose files and the build command.

Only start the resulting deployment on a dedicated test host
or after reviewing conflicts with existing container names,
ports, volumes and services.

Do not run a second copy of this configuration alongside an
existing installation without resolving those conflicts.

## Media organization

Recognized movie folders include Movies, Films and Filme.

Recognized series folders include Series, TV Shows, TV Series
and Serien.

Other supported media files remain available in the
Other category.

## Usage

Open the Local Media page in TS6 Manager or use the supported
watch commands to search for media and select a playback bot.

Refresh the index after adding, renaming or deleting files.

## Security considerations

- Use a dedicated media directory.
- Never mount the entire host filesystem.
- Keep media mounts read-only.
- Restrict write access to the underlying media storage.
- Do not expose the media index publicly.
- Only stream media you are authorized to distribute.
- Do not commit generated indexes or private media filenames.

Local media path resolution and file preparation include
containment and readiness checks. These are not a substitute
for appropriate filesystem permissions.

## Validation status

Filesystem index generation, path validation and readiness
regression tests have been exercised with synthetic fixtures.

Full playback validation on the target deployment is required
before production use.
