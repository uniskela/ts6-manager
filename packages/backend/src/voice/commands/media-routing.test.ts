import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseMediaCommandBot,
  type ChannelBot
} from './targeting.js';

const video: ChannelBot = {
  id: 2,
  names: ['Moviebot'],
  active: true,
  musicActive: false,
  videoActive: true,
};

const idle: ChannelBot = {
  id: 6,
  names: ['Musicbot'],
  active: false,
  musicActive: false,
  videoActive: false,
};

const music: ChannelBot = {
  id: 6,
  names: ['Musicbot'],
  active: true,
  musicActive: true,
  videoActive: false,
};

test('Media Routing Isolation V1', async t => {
  await t.test('play bypasses active video bot', () => {
    assert.equal(
      chooseMediaCommandBot([video, idle], null, 'play'),
      6
    );
  });

  await t.test('radio bypasses active video bot', () => {
    assert.equal(
      chooseMediaCommandBot([video, idle], null, 'radio'),
      6
    );
  });

  await t.test('play targets active music bot', () => {
    assert.equal(
      chooseMediaCommandBot([video, music], null, 'play'),
      6
    );
  });

  await t.test('tv targets active video bot', () => {
    assert.equal(
      chooseMediaCommandBot([video, music], null, 'tv'),
      2
    );
  });

  await t.test('watch targets active video bot', () => {
    assert.equal(
      chooseMediaCommandBot([music, video], null, 'watch'),
      2
    );
  });

  await t.test('stop targets active music bot', () => {
    assert.equal(
      chooseMediaCommandBot([video, music], null, 'stop'),
      6
    );
  });

  await t.test('stopstream targets video bot', () => {
    assert.equal(
      chooseMediaCommandBot([music, video], null, 'stopstream'),
      2
    );
  });

  await t.test('skip targets music bot', () => {
    assert.equal(
      chooseMediaCommandBot([video, music], null, 'skip'),
      6
    );
  });

  await t.test('explicit targeting takes precedence', () => {
    assert.equal(
      chooseMediaCommandBot([video, idle], 2, 'play'),
      2
    );
  });

  await t.test('selection is independent of receiver order', () => {
    assert.equal(
      chooseMediaCommandBot([idle, video], null, 'play'),
      chooseMediaCommandBot([video, idle], null, 'play')
    );
  });

  await t.test('single bot remains compatible', () => {
    assert.equal(
      chooseMediaCommandBot([video], null, 'play'),
      2
    );
  });

  await t.test('empty bot list returns null', () => {
    assert.equal(
      chooseMediaCommandBot([], null, 'play'),
      null
    );
  });
});
