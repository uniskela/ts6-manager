import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IngressBitrate,
  ingressLimitKbps
} from './ingress-bitrate.js';

test('Bitrate Protection V21', async t => {
  function measure(kbps: number) {
    const monitor = new IngressBitrate(10000);

    monitor.observe(0, 0);
    monitor.observe(kbps * 2000 / 8, 2000);
    monitor.observe(kbps * 4000 / 8, 4000);

    return monitor.observe(kbps * 6000 / 8, 6000);
  }

  await t.test('all signed profiles use 10000 limit', () => {
    for (let rate = 500; rate <= 8000; rate += 500) {
      assert.equal(ingressLimitKbps(rate), 10000);
    }
  });

  await t.test('previously rejected 6828 is accepted', () => {
    assert.equal(measure(6828).ok, true);
  });

  await t.test('8000 is accepted', () => {
    assert.equal(measure(8000).ok, true);
  });

  await t.test('8000 plus audio is accepted', () => {
    assert.equal(measure(8128).ok, true);
  });

  await t.test('9500 is accepted', () => {
    assert.equal(measure(9500).ok, true);
  });

  await t.test('10000 is accepted', () => {
    assert.equal(measure(10000).ok, true);
  });

  await t.test('10001 is rejected', () => {
    assert.equal(measure(10001).ok, false);
  });

  await t.test('15000 is rejected', () => {
    assert.equal(measure(15000).ok, false);
  });

  await t.test('invalid signed profiles remain rejected', () => {
    assert.throws(() => ingressLimitKbps(8500));
    assert.throws(() => ingressLimitKbps(499));
    assert.throws(() => ingressLimitKbps(NaN));
  });

  await t.test('counter reset remains rejected', () => {
    const monitor = new IngressBitrate(10000);
    monitor.observe(1000, 0);
    assert.equal(monitor.observe(500, 2000).ok, false);
  });

  await t.test('invalid counter remains rejected', () => {
    const monitor = new IngressBitrate(10000);
    assert.equal(monitor.observe(-1, 0).ok, false);
  });

  await t.test('invalid interval remains rejected', () => {
    const monitor = new IngressBitrate(10000);
    monitor.observe(0, 0);
    assert.equal(monitor.observe(1000, 11000).ok, false);
  });
});
