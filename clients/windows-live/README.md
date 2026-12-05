# TS6 Manager Live

Native Windows streaming client for TS6 Manager.

## Features

- Screen and window capture
- Windows Graphics Capture
- Process-specific audio capture
- Configurable resolution, frame rate and bitrate
- Hardware encoder selection
- Secure RTMPS publishing
- Device pairing and signed authentication
- Configurable server selection
- Portable single-executable packaging
- No OBS installation required

## Requirements

- Windows with compatible capture APIs and GPU drivers
- TS6 Manager with the optional live streaming backend
- Valid HTTPS server origin
- Authorized TeamSpeak streaming permissions

## Building from source

Install the .NET 8 SDK or a compatible newer SDK.

Provide a compatible FFmpeg executable supporting the
gfxcapture filter and its dup_frames option.

Verify the FFmpeg binary against a trusted expected SHA256.

    .\Build.ps1 -FFmpegPath "C:\ffmpeg\ffmpeg.exe" -FFmpegSha256 "EXPECTED_SHA256"

The portable executable is generated at:

    portable\TS6Live.exe

## Usage

1. Open TS6Live.exe.
2. Enter the configured HTTPS server origin.
3. Complete device pairing.
4. Select an authorized streaming bot.
5. Select a screen or window.
6. Configure streaming quality and audio.
7. Start streaming.

## Security

The server controls device authorization, bot access,
stream reservations, publisher grants and stream lifetime.

## Development status

Hardware compatibility and end-to-end integration
must be validated before production deployment.

## Third-party components

FFmpeg binaries are not included in the source repository.

FFmpeg, NAudio and the .NET runtime retain their
respective licenses and distribution requirements.

## Binary redistribution

This contribution contains source code and build scripts only.

The build script requires a separately obtained FFmpeg
executable and its trusted expected SHA256 checksum.

The portable build embeds FFmpeg, the capture worker and
the self-contained .NET runtime in its payload.

Before distributing any resulting executable:

- Establish the exact FFmpeg build provenance and source revision.
- Review its build configuration and enabled external libraries.
- Determine the applicable LGPL or GPL license requirements.
- Include required license texts and copyright notices.
- Provide corresponding source or other required source access
  under the applicable license terms.
- Preserve applicable NAudio and .NET dependency notices.
- Review any applicable codec patent obligations separately.

A matching SHA256 verifies binary integrity, not license
compliance or source provenance.

No prebuilt executable, FFmpeg binary or generated payload
is included in this contribution.

## Server setup

See ../../docs/public/native-live-streaming.md for the
server-side deployment and operational acceptance requirements.
