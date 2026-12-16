import { spawn, type ChildProcess } from "child_process";
import type { Readable } from "stream";
import OpusScript from "opusscript";
import { validateUrl, parseLocalHostAllowlist, type LocalHostAllowlist } from "../../utils/url-validator.js";
import { acquireMediaEgress, egressEnvironment, mediaEgressEnabled } from "../egress/media-egress.js";

export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;
export const FRAME_SIZE = 960; // 20ms at 48kHz
export const BYTES_PER_FRAME = FRAME_SIZE * CHANNELS * 2; // 16-bit = 2 bytes per sample
export const FRAME_MS = 20;
const BITRATE = 96000;

/**
 * Refuse a live stream URL ffmpeg must not open. Private addresses pass only
 * when listed in `localHosts` (the operator's radio allowlist); loopback,
 * link-local and metadata addresses never pass.
 */
export async function assertRadioStreamUrl(url: string, localHosts?: readonly string[]): Promise<void> {
  const localAllowlist: LocalHostAllowlist | undefined = localHosts?.length
    ? parseLocalHostAllowlist(localHosts).allowlist
    : undefined;
  const urlCheck = await validateUrl(url, { allowedProtocols: ['http:', 'https:'], localAllowlist });
  if (!urlCheck.valid) {
    throw new Error(`Stream URL blocked: ${urlCheck.error}`);
  }
}

export function isRemoteInput(input: string): boolean {
  return /^https?:\/\//i.test(input);
}

/**
 * Protocols ffmpeg may open for a resolved track URL: HTTP(S) to the media
 * egress proxy only, so a playlist or redirect cannot open anything else.
 */
const REMOTE_PROTOCOLS = "http,https,tls,tcp,httpproxy,crypto";

/**
 * Containers a resolved track may be in. Playlist formats (HLS, DASH, concat)
 * are refused, so ffmpeg never opens addresses named inside the response.
 */
const REMOTE_FORMATS = "matroska,webm,mov,mp4,m4a,mp3,ogg,aac,flac,wav";

/** Longest a resolved track may stream through one proxy token. */
const FILE_STREAM_EGRESS_TTL_MS = 12 * 60 * 60_000;

export function buildPcmFileArgs(input: string, startSeconds = 0): string[] {
  const args: string[] = [];
  if (startSeconds > 0) {
    args.push("-ss", startSeconds.toFixed(3));
  }
  if (isRemoteInput(input)) {
    args.push(
      "-protocol_whitelist", REMOTE_PROTOCOLS, "-format_whitelist", REMOTE_FORMATS,
      "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
    );
  }
  args.push(
    "-re",
    "-i", input,
    "-f", "s16le",
    "-acodec", "pcm_s16le",
    "-ar", String(SAMPLE_RATE),
    "-ac", String(CHANNELS),
    "-loglevel", "error",
    "pipe:1",
  );
  return args;
}

export class AudioPipeline {
  private encoder: OpusScript;
  private opusPeak = 0;
  private lastOpusPeakLog = 0;

  constructor() {
    this.encoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.AUDIO);
    this.encoder.setBitrate(BITRATE);
    // After this.encoder.setBitrate(BITRATE);

    const OPUS_SET_VBR = 4006;
    const OPUS_SET_VBR_CONSTRAINT = 4020;
    const OPUS_SET_SIGNAL = 4024;

    const OPUS_SIGNAL_MUSIC = 3002;

    // Hard CBR (reduces spikes)
    this.encoder.encoderCTL(OPUS_SET_VBR, 0);

    // (Optional; CBR ignores it, but harmless)
    this.encoder.encoderCTL(OPUS_SET_VBR_CONSTRAINT, 1);

    // Tell encoder it’s music (helps tuning)
    this.encoder.encoderCTL(OPUS_SET_SIGNAL, OPUS_SIGNAL_MUSIC);
  }

  /**
   * Decode a finite track (a local file, or a resolved YouTube audio URL) to
   * PCM incrementally at media speed.
   *
   * `-re` prevents ffmpeg from racing through a finite track faster than the
   * 20 ms playback clock, while stream pause/backpressure stops the pipe when
   * the user pauses. This keeps memory bounded for multi-hour tracks.
   */
  async toPcmFileStream(
    input: string,
    startSeconds = 0,
    options?: { direct?: boolean; localAllowlist?: LocalHostAllowlist },
  ): Promise<{ stdout: Readable; process: ChildProcess; kill: () => void }> {
    const remote = isRemoteInput(input);
    if (remote) {
      const urlCheck = await validateUrl(input, {
        allowedProtocols: ['http:', 'https:'],
        localAllowlist: options?.direct ? options.localAllowlist : undefined,
      });
      if (!urlCheck.valid) {
        throw new Error(`Stream URL blocked: ${urlCheck.error}`);
      }
    }
    // A resolved YouTube URL goes through the media egress proxy (ports 80 and 443).
    // An OpenSubsonic URL is built from the saved server and opened directly, the
    // way radio is: Navidrome's usual port is not 80 or 443, so the proxy cannot carry it.
    // `direct` is set only for that saved origin.
    const job = remote && !options?.direct && mediaEgressEnabled()
      ? await acquireMediaEgress(input, FILE_STREAM_EGRESS_TTL_MS)
      : null;
    // ffmpeg is found on PATH as before; the environment only replaces proxy variables.
    const ffmpeg = spawn("ffmpeg", buildPcmFileArgs(input, startSeconds), { // NOSONAR: same PATH lookup as the other ffmpeg spawns
      shell: false,
      env: job ? egressEnvironment(job.proxyUrl) : process.env,
    });
    ffmpeg.once("close", () => job?.release());
    ffmpeg.once("error", () => job?.release());
    return {
      stdout: ffmpeg.stdout,
      process: ffmpeg,
      kill: () => {
        try { ffmpeg.kill("SIGKILL"); } catch { }
      },
    };
  }

  /**
   * Encode a single PCM frame to Opus, applying volume scaling in real-time.
   */
  encodeFrame(pcmFrame: Buffer, volume: number): Buffer {
    let input = pcmFrame;
    if (volume !== 100) {
      const scaled = Buffer.alloc(pcmFrame.length);
      const factor = volume / 100;
      for (let i = 0; i < pcmFrame.length; i += 2) {
        const sample = pcmFrame.readInt16LE(i);
        const v = Math.round(sample * factor);
        scaled.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i);
      }
      input = scaled;
    }
    const encoded = this.encoder.encode(input, FRAME_SIZE);
    const opusFrame = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded);

    this.opusPeak = Math.max(this.opusPeak, opusFrame.length);

    //const now = Date.now();
    //if (now - this.lastOpusPeakLog > 1000) {
    //  console.log(`[voice] opus peak (1s): ${this.opusPeak} bytes`);
    //  this.opusPeak = 0;
    //  this.lastOpusPeakLog = now;
    //}

    return opusFrame;
  }

  /**
   * Stream audio from a URL to raw PCM (for live radio streams).
   * Returns a readable stdout stream + kill function. Does NOT buffer the entire stream.
   *
   * `localHosts` carries the operator-approved LAN hosts for radio stations
   * the admin configured. It is never set from a URL a user typed. A pending
   * load may be passed so callers can start ffmpeg without awaiting it first.
   */
  async toPcmStream(
    url: string,
    localHosts?: readonly string[] | PromiseLike<readonly string[]>,
  ): Promise<{ stdout: Readable; process: ChildProcess; kill: () => void }> {
    // C4: Validate URL before passing to ffmpeg
    await assertRadioStreamUrl(url, await localHosts);

    const args = [
      "-reconnect", "1",
      "-reconnect_streamed", "1",
      "-reconnect_delay_max", "5",
      "-i", url,
      "-f", "s16le",
      "-acodec", "pcm_s16le",
      "-ar", String(SAMPLE_RATE),
      "-ac", String(CHANNELS),
      "-loglevel", "error",
      "pipe:1",
    ];

    const ffmpeg = spawn("ffmpeg", args, { shell: false });
    return {
      stdout: ffmpeg.stdout,
      process: ffmpeg,
      kill: () => {
        try { ffmpeg.kill("SIGKILL"); } catch { }
      },
    };
  }
}
