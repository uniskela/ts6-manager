// Total RTMP ingress, not the declared video-only bitrate.
// Fixed 10000 kbit/s total ceiling with a six-second rolling window.
export function ingressLimitKbps(videoKbps:number):number {
  if (!Number.isSafeInteger(videoKbps) || videoKbps<500 || videoKbps>8000) throw new Error('Invalid signed bitrate');
  // TS6_LIVE_BITRATE_V21
  // Fixed total ingress ceiling, including audio and protocol overhead.
  return 10_000;
}
type Sample={bytes:number; ms:number};
type Result={ok:true; kbps?:number}|{ok:false;reason:'invalid_counter'|'counter_reset'|'invalid_interval'|'rate_exceeded';kbps?:number};
export class IngressBitrate {
  private samples:Sample[]=[];
  constructor(public readonly limitKbps:number) {
    if (!Number.isFinite(limitKbps) || limitKbps<=0) throw new Error('Invalid ingress limit');
  }
  observe(bytes:unknown,ms:number):Result {
    if (typeof bytes!=='number' || !Number.isSafeInteger(bytes) || bytes<0 || !Number.isFinite(ms) || ms<0) return {ok:false,reason:'invalid_counter'};
    const last=this.samples[this.samples.length-1];
    if (last) {
      if (bytes<last.bytes) return {ok:false,reason:'counter_reset'};
      if (ms<=last.ms || ms-last.ms>10000) return {ok:false,reason:'invalid_interval'};
    }
    this.samples.push({bytes,ms});
    // Keep the most recent baseline at least 6 seconds old, plus newer samples.
    while (this.samples.length>1 && ms-this.samples[1].ms>=6000) this.samples.shift();
    // The production watchdog polls every 2s; also bound memory if called too fast.
    if (this.samples.length>32) return {ok:false,reason:'invalid_interval'};
    const base=this.samples[0];
    const dt=ms-base.ms;
    if (dt<6000) return {ok:true};
    const kbps=(bytes-base.bytes)*8/dt;
    if (kbps>this.limitKbps) return {ok:false,reason:'rate_exceeded',kbps:Math.round(kbps)};
    return {ok:true,kbps:Math.round(kbps)};
  }
}
