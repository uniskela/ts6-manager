import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { VoiceBot } from './voice-bot.js';

function fixture() {
  const bot = new VoiceBot({
    id: 7,
    serverConfigId: 1,
    name: 'test',
    serverHost: '127.0.0.1',
    serverPort: 9987,
    nickname: 'Bot',
    volume: 50,
  }) as any;

  bot._status = 'connected';
  bot._streamRegistrationUncertain = true;

  return bot;
}

describe('ghost stream registration protection', () => {

  it('blocks an uncertain registration before claiming a session', async () => {
    const bot = fixture();

    await assert.rejects(
      bot.startVideoStream('/test.mkv'),
      /registration is uncertain/i,
    );

    assert.equal(bot._videoStarting, false);
    assert.equal(bot._videoSessionId, null);
  });

  it('preserves the retained late-cleanup listener', async () => {
    const bot = fixture();

    let disposed = 0;
    const cleanup = () => { disposed++; };

    bot._heldSignalingDispose = cleanup;

    await assert.rejects(
      bot.startVideoStream('/test.mkv'),
      /registration is uncertain/i,
    );

    assert.equal(disposed, 0);
    assert.equal(bot._heldSignalingDispose, cleanup);
  });

  it('does not prepare a sidecar for a blocked start', async () => {
    const bot = fixture();

    let starts = 0;

    bot.startVideoStreamClaimed = async () => {
      starts++;
    };

    await assert.rejects(
      bot.startVideoStream('/test.mkv'),
      /registration is uncertain/i,
    );

    assert.equal(starts, 0);
  });

  it('blocks a TS6Live claim on an uncertain registration', () => {
    const bot = fixture();

    assert.throws(
      () => bot.claimLiveInternalVideo({
        preset: '720p',
        framerate: 30,
        bitrateKbps: 2500,
      }),
      /Bot unavailable/,
    );

    assert.equal(bot._videoStarting, false);
    assert.equal(bot._videoSessionId, null);
  });

  it('allows normal start processing after the registration lock is cleared', async () => {
    const bot = fixture();

    bot._streamRegistrationUncertain = false;

    let starts = 0;

    bot.startVideoStreamClaimed = async () => {
      starts++;
    };

    const result = await bot.startVideoStream('/test.mkv');

    assert.equal(starts, 1);
    assert.equal(result.alreadyRunning, false);
    assert.equal(bot._videoStarting, false);
  });

});
