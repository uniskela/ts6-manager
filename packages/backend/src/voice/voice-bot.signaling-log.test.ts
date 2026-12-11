import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { VoiceBot } from './voice-bot.js';

function makeBot(): VoiceBot {
  return new VoiceBot({
    id: 7, serverConfigId: 1, name: 'test', serverHost: '127.0.0.1', serverPort: 9987, nickname: 'Bot', volume: 50,
  });
}

async function captureError(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await run();
  } finally {
    console.error = orig;
  }
  return lines;
}

describe('viewer signaling errors stay one log record', () => {
  const marker = 'ZZLOGSPLIT';
  const nasty = `bad\r\n${marker}\n\x1b`;

  it('quotes an ICE relay error', async () => {
    const bot = makeBot();
    (bot as any)._activeStreamId = "stream-current";
    (bot as any).sidecarHttp = {
      addIceCandidate: async () => { throw new Error(nasty); },
    };
    const lines = await captureError(() => (bot as any).handleSignalingMessage({
      type: 'ice_candidate', clid: 42, candidate: 'x', raw: '',
    }));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].includes('\n'), false);
    assert.equal(lines[0].includes('\r'), false);
    assert.equal(lines[0].includes('\x1b'), false);
    assert.match(lines[0], /clid=42/);
    assert.match(lines[0], /ZZLOGSPLIT/);
  });

  it('quotes an answer relay error and still accepts a later candidate', async () => {
    const bot = makeBot();
    (bot as any)._activeStreamId = "stream-current";
    let candidates = 0;
    (bot as any).sidecarHttp = {
      setAnswer: async () => { throw new Error(nasty); },
      addIceCandidate: async () => { candidates += 1; },
    };
    const answerLog = await captureError(() => (bot as any).handleSignalingMessage({
      type: 'answer', clid: 42, sdp: 'v=0', raw: '',
    }));
    assert.equal(answerLog.length, 1);
    assert.equal(answerLog[0].includes('\n'), false);
    assert.match(answerLog[0], /setAnswer error/);
    await (bot as any).handleSignalingMessage({
      type: 'ice_candidate', clid: 42, candidate: 'candidate:1 1 udp 1 192.0.2.10 9 typ host', raw: '',
    });
    assert.equal(candidates, 1);
  });
});


// TS6_GHOST_STREAM_REGRESSION_TESTS

describe('ghost stream signaling protection', () => {

  function fixture() {
    const bot = makeBot() as any;
    const calls: string[] = [];

    bot._activeStreamId = 'stream-current';
    bot._videoStreaming = true;

    bot.sidecarHttp = {
      setAnswer: async () => { calls.push('answer'); },
      addIceCandidate: async () => { calls.push('ice'); },
      closePeer: async () => { calls.push('close'); },
      createPeer: async () => {
        calls.push('create');
        return { sdp: 'v=0' };
      },
    };

    return { bot, calls };
  }

  it('accepts signaling for the current stream', async () => {
    const { bot, calls } = fixture();

    await bot.handleSignalingMessage({
      type: 'answer',
      streamId: 'stream-current',
      clid: 42,
      sdp: 'v=0',
      raw: '',
    });

    await bot.handleSignalingMessage({
      type: 'ice_candidate',
      streamId: 'stream-current',
      clid: 42,
      candidate: 'candidate:test',
      raw: '',
    });

    assert.deepEqual(calls, ['answer', 'ice']);
  });

  it('rejects ICE candidates belonging to an old stream', async () => {
    const { bot, calls } = fixture();

    await bot.handleSignalingMessage({
      type: 'ice_candidate',
      streamId: 'stream-old',
      clid: 42,
      candidate: 'candidate:old',
      raw: '',
    });

    assert.deepEqual(calls, []);
  });

  it('rejects SDP answers belonging to an old stream', async () => {
    const { bot, calls } = fixture();

    await bot.handleSignalingMessage({
      type: 'answer',
      streamId: 'stream-old',
      clid: 42,
      sdp: 'v=0',
      raw: '',
    });

    assert.deepEqual(calls, []);
  });

  it('ignores reconnect requests belonging to an old stream', async () => {
    const { bot, calls } = fixture();

    await bot.handleSignalingMessage({
      type: 'reconnect',
      streamId: 'stream-old',
      clid: 42,
      raw: '',
    });

    assert.deepEqual(calls, []);
  });

  it('rejects signaling without an active stream', async () => {
    const { bot, calls } = fixture();

    bot._activeStreamId = null;

    await bot.handleSignalingMessage({
      type: 'ice_candidate',
      clid: 42,
      candidate: 'candidate:test',
      raw: '',
    });

    assert.deepEqual(calls, []);
  });

  it('rejects signaling while the stream is stopping', async () => {
    const { bot, calls } = fixture();

    bot._videoStopping = true;

    await bot.handleSignalingMessage({
      type: 'answer',
      streamId: 'stream-current',
      clid: 42,
      sdp: 'v=0',
      raw: '',
    });

    assert.deepEqual(calls, []);
  });

  it('retains compatibility with signaling without a stream ID', async () => {
    const { bot, calls } = fixture();

    await bot.handleSignalingMessage({
      type: 'ice_candidate',
      clid: 42,
      candidate: 'candidate:test',
      raw: '',
    });

    assert.deepEqual(calls, ['ice']);
  });

});
