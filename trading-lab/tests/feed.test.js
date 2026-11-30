/**
 * Feed tests. The theme: a data problem must be loud. The old code produced
 * zero signals from a volume-less CSV and said nothing at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  syntheticCandles, parseCsv, normaliseInterval, TIMEFRAME_MINUTES, mulberry32, hashSeed,
} from '../engine/feed.js';

test('synthetic candles are reproducible for a seed', () => {
  // startTime is pinned: prices depend only on the seed, but timestamps anchor
  // to the wall clock unless you say otherwise, which is exactly what you want
  // for live replay and never what you want in a test.
  const pinned = 1700000000000;
  const a = syntheticCandles({ symbol: 'BTCUSDT', count: 100, seed: 1234, startTime: pinned });
  const b = syntheticCandles({ symbol: 'BTCUSDT', count: 100, seed: 1234, startTime: pinned });
  assert.deepEqual(a, b, 'the same seed must produce the same candles');
});

test('prices depend only on the seed, not on the clock', () => {
  const a = syntheticCandles({ symbol: 'BTCUSDT', count: 60, seed: 77, startTime: 1e12 });
  const b = syntheticCandles({ symbol: 'BTCUSDT', count: 60, seed: 77, startTime: 2e12 });
  assert.deepEqual(a.map(c => c.close), b.map(c => c.close));
});

test('different symbols produce different series', () => {
  const btc = syntheticCandles({ symbol: 'BTCUSDT', count: 100 });
  const eth = syntheticCandles({ symbol: 'ETHUSDT', count: 100 });
  assert.notDeepEqual(btc, eth);
});

test('synthetic candles have valid OHLC relationships', () => {
  const candles = syntheticCandles({ symbol: 'BTCUSDT', count: 500, seed: 9 });
  for (const candle of candles) {
    assert.ok(candle.high >= candle.low, 'high must be >= low');
    assert.ok(candle.high >= candle.close, 'high must cover close');
    assert.ok(candle.low <= candle.close, 'low must cover close');
    assert.ok(candle.volume > 0, 'volume must be positive');
    assert.ok(candle.close > 0);
  }
});

test('synthetic timestamps are evenly spaced', () => {
  const candles = syntheticCandles({ count: 50, timeframeMinutes: 5, seed: 3 });
  for (let index = 1; index < candles.length; index += 1) {
    assert.equal(candles[index].ts - candles[index - 1].ts, 5 * 60_000);
  }
});

test('the seeded PRNG is deterministic and in range', () => {
  const random = mulberry32(42);
  const values = Array.from({ length: 20 }, () => random());
  const again = mulberry32(42);
  assert.deepEqual(values, Array.from({ length: 20 }, () => again()));
  for (const value of values) {
    assert.ok(value >= 0 && value < 1);
  }
  assert.equal(hashSeed('BTCUSDT'), hashSeed('BTCUSDT'));
  assert.notEqual(hashSeed('BTCUSDT'), hashSeed('ETHUSDT'));
});

const HEADER = 'time,open,high,low,close,volume\n';
const ROWS = [
  '1700000000000,100,101,99,100.5,1200',
  '1700000060000,100.5,102,100,101.5,1500',
  '1700000120000,101.5,103,101,102.5,900',
].join('\n');

test('a plain CSV parses into candles', () => {
  const candles = parseCsv(HEADER + ROWS);
  assert.equal(candles.length, 3);
  assert.equal(candles[0].open, 100);
  assert.equal(candles[2].close, 102.5);
  assert.equal(candles[0].volume, 1200);
});

test('a missing volume column is an error, not a silent zero', () => {
  const noVolume = 'time,open,high,low,close\n1700000000000,100,101,99,100.5\n';
  assert.throws(() => parseCsv(noVolume), /no volume column/);
  // but it can be accepted explicitly when the caller knows what that means
  const accepted = parseCsv(noVolume, { allowMissingVolume: true });
  assert.equal(accepted[0].volume, 0);
});

test('TradingView date columns are accepted', () => {
  const csv = 'date,open,high,low,close,volume\n'
    + '2024-01-01 00:00:00,42000,42100,41900,42050,100\n'
    + '2024-01-01 00:01:00,42050,42200,42000,42150,120\n';
  const candles = parseCsv(csv);
  assert.equal(candles.length, 2);
  assert.ok(candles[0].ts > 0);
  assert.equal(candles[1].ts - candles[0].ts, 60_000);
});

test('short column names (o/h/l/c/v) work', () => {
  const csv = 'ts,o,h,l,c,v\n1700000000,1,2,0.5,1.5,10\n1700000060,1.5,2.5,1,2,20\n';
  const candles = parseCsv(csv);
  assert.equal(candles.length, 2);
  assert.equal(candles[0].close, 1.5);
  // seconds were converted to milliseconds
  assert.ok(candles[0].ts >= 1.7e12, `ts was ${candles[0].ts}`);
});

test('semicolon-delimited exports are detected', () => {
  const csv = 'time;open;high;low;close;volume\n1700000000;1;2;0.5;1.5;10\n';
  assert.equal(parseCsv(csv).length, 1);
});

test('rows are sorted by time even when the file is not', () => {
  const csv = HEADER
    + '1700000120000,101.5,103,101,102.5,900\n'
    + '1700000000000,100,101,99,100.5,1200\n'
    + '1700000060000,100.5,102,100,101.5,1500';
  const candles = parseCsv(csv);
  assert.deepEqual(candles.map(candle => candle.ts),
    [1700000000000, 1700000060000, 1700000120000]);
});

test('comment lines and blank lines are ignored', () => {
  const csv = `# exported from somewhere\n\n${HEADER}${ROWS}\n\n`;
  assert.equal(parseCsv(csv).length, 3);
});

test('a CSV without the required columns is rejected clearly', () => {
  assert.throws(() => parseCsv('foo,bar\n1,2\n'), /missing a ts column/);
  assert.throws(() => parseCsv(''), /empty/);
});

test('interval names map to exchange codes', () => {
  assert.equal(normaliseInterval('1m'), '1');
  assert.equal(normaliseInterval('1h'), '60');
  assert.equal(normaliseInterval('4h'), '240');
  assert.equal(normaliseInterval('1d'), 'D');
  assert.equal(normaliseInterval('15'), '15');
  // unknown input falls back to one minute rather than producing a bad request
  assert.equal(normaliseInterval('weird'), '1');
});

test('timeframe minutes stay in step with the interval map', () => {
  for (const [name, code] of [['1m', '1'], ['1h', '60'], ['4h', '240'], ['1d', 'D']]) {
    assert.ok(TIMEFRAME_MINUTES[code] > 0, `${name} -> ${code} has no minute value`);
  }
  assert.equal(TIMEFRAME_MINUTES['240'], 240);
});
