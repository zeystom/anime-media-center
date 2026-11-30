import assert from 'node:assert/strict';
import {
  parseAniSkipResponse,
  parseIntroDbResponse,
} from '../electron/introdb.ts';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}: ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

console.log('Running skip-times unit tests...');

test('parseAniSkipResponse parses op/ed and mixed-op/mixed-ed with exact op/ed precedence', () => {
  const exactAndMixed = parseAniSkipResponse({
    found: true,
    results: [
      { skipType: 'mixed-op', interval: { startTime: 10, endTime: 100 } },
      { skipType: 'op', interval: { startTime: 45, endTime: 135 } },
      { skipType: 'mixed-ed', interval: { startTime: 1300, endTime: 1390 } },
    ],
  });
  assert.deepStrictEqual(exactAndMixed, {
    op: { start: 45, end: 135 },
    ed: { start: 1300, end: 1390 },
  });

  const mixedOnly = parseAniSkipResponse({
    found: true,
    results: [
      { skipType: 'mixed-op', interval: { startTime: 12.5, endTime: 102.5 } },
      { skipType: 'ed', interval: { startTime: 1320, endTime: 1410 } },
    ],
  });
  assert.deepStrictEqual(mixedOnly, {
    op: { start: 12.5, end: 102.5 },
    ed: { start: 1320, end: 1410 },
  });

  assert.strictEqual(parseAniSkipResponse({ found: false, results: [] }), null);
  assert.strictEqual(
    parseAniSkipResponse({
      found: true,
      results: [
        { skipType: 'op', interval: { startTime: -5, endTime: 85 } },
        { skipType: 'ed', interval: { startTime: 100, endTime: 100 } },
      ],
    }),
    null,
  );
});

test('parseIntroDbResponse handles intro/outro, no_intro, and duration bounds', () => {
  const full = parseIntroDbResponse(
    {
      imdb_id: 'tt43613803',
      season: 1,
      episode: 2,
      intro: { start_sec: 40.042, end_sec: 130.017 },
      outro: { start_sec: 1430.808, end_sec: 1520.808 },
      no_intro: false,
      no_outro: false,
    },
    1560,
  );
  assert.deepStrictEqual(full, {
    op: { start: 40.042, end: 130.017 },
    ed: { start: 1430.808, end: 1520.808 },
  });

  const outroOnly = parseIntroDbResponse(
    {
      imdb_id: 'tt43613803',
      season: 1,
      episode: 1,
      intro: null,
      outro: { start_sec: 1411.975, end_sec: 1579.12 },
      no_intro: true,
      no_outro: false,
    },
    1600,
  );
  assert.deepStrictEqual(outroOnly, {
    ed: { start: 1411.975, end: 1579.12 },
  });

  // Rejects too-short (<15s), too-long (>240s), and start >= episodeLength
  assert.strictEqual(
    parseIntroDbResponse(
      {
        intro: { start_sec: 10, end_sec: 20 },
        outro: { start_sec: 100, end_sec: 400 },
      },
      1500,
    ),
    null,
  );

  assert.strictEqual(
    parseIntroDbResponse(
      {
        intro: { start_sec: 1500, end_sec: 1590 },
        outro: null,
      },
      1400,
    ),
    null,
  );
});

console.log(`Skip-times unit tests: ${passed} passed, ${failed} failed.`);
