import assert from 'node:assert/strict';
import {
  cleanTvMazeSynopsis,
  isTvMazeCandidateMatch,
  normalizeTvMazeTitle,
  selectTvMazeSeasonEpisodes,
} from '../electron/tvmaze.ts';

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

console.log('Running TVMaze unit tests...');

test('normalizeTvMazeTitle trims valid titles and rejects CJK and placeholders', () => {
  assert.strictEqual(normalizeTvMazeTitle('  Red Spider Lily  '), 'Red Spider Lily');
  assert.strictEqual(normalizeTvMazeTitle(''), null);
  assert.strictEqual(normalizeTvMazeTitle('   '), null);
  assert.strictEqual(normalizeTvMazeTitle(null), null);
  assert.strictEqual(normalizeTvMazeTitle('彼岸花'), null);
  assert.strictEqual(normalizeTvMazeTitle('フールナイト'), null);
  assert.strictEqual(normalizeTvMazeTitle('Episode 1'), null);
  assert.strictEqual(normalizeTvMazeTitle('episode 12'), null);
  assert.strictEqual(normalizeTvMazeTitle('TBA'), null);
  assert.strictEqual(normalizeTvMazeTitle('tbd'), null);
});

test('cleanTvMazeSynopsis strips HTML tags and normalizes whitespace', () => {
  assert.strictEqual(
    cleanTvMazeSynopsis('<p>A   botanical <b>dystopia</b> story.</p>\n<p>Second line.</p>'),
    'A botanical dystopia story. Second line.',
  );
  assert.strictEqual(cleanTvMazeSynopsis('<p>   </p>'), null);
  assert.strictEqual(cleanTvMazeSynopsis(null), null);
});

test('isTvMazeCandidateMatch accepts anime and rejects live-action or wrong premiere dates', () => {
  const start = Date.UTC(2026, 10, 26);
  assert.strictEqual(
    isTvMazeCandidateMatch(
      {
        name: 'Fool Night',
        type: 'Animation',
        language: 'Japanese',
        genres: ['Anime', 'Mystery'],
        premiered: '2026-11-26',
      },
      { titles: ['Fool Night', 'フールナイト'], season: null, seasonStartAt: start },
    ),
    true,
  );

  // Live-action show with identical title must be rejected
  assert.strictEqual(
    isTvMazeCandidateMatch(
      {
        name: 'Fool Night',
        type: 'Scripted',
        language: 'English',
        genres: ['Drama'],
        premiered: '2026-11-26',
      },
      { titles: ['Fool Night'], season: null, seasonStartAt: start },
    ),
    false,
  );

  // Premiere more than 90 days after season 1 start must be rejected
  assert.strictEqual(
    isTvMazeCandidateMatch(
      {
        name: 'Fool Night',
        type: 'Animation',
        language: 'Japanese',
        genres: ['Anime'],
        premiered: '2027-06-01',
      },
      { titles: ['Fool Night'], season: 1, seasonStartAt: start },
    ),
    false,
  );

  // Title with trailing Season/Part suffix matches base TVMaze show name
  assert.strictEqual(
    isTvMazeCandidateMatch(
      {
        name: "Frieren: Beyond Journey's End",
        type: 'Animation',
        language: 'Japanese',
        genres: ['Anime'],
        premiered: '2023-09-29',
      },
      {
        titles: ["Frieren: Beyond Journey's End Season 2"],
        season: 2,
        seasonStartAt: Date.UTC(2026, 0, 16),
      },
    ),
    true,
  );
});

test('selectTvMazeSeasonEpisodes handles single-season shows without seasonStartAt', () => {
  const raw = [
    {
      season: 1,
      number: 2,
      type: 'regular',
      name: 'Sapphire Berry',
      airdate: '2026-11-26',
      runtime: 26,
      image: { original: 'https://img/2.jpg' },
      summary: '<p>Ep 2</p>',
    },
    {
      season: 1,
      number: 1,
      type: 'regular',
      name: 'Red Spider Lily',
      airdate: '2026-11-26',
      runtime: 26,
      image: { medium: 'https://img/1.jpg' },
      summary: '<p>Ep 1</p>',
    },
    {
      season: 1,
      number: 1,
      type: 'significant_special',
      name: 'Recap Special',
      airdate: '2026-11-27',
    },
  ];
  const eps = selectTvMazeSeasonEpisodes(raw, {
    episodeCount: 12,
    season: null,
    seasonStartAt: null,
  });
  assert.deepStrictEqual(
    eps.map((e) => ({ number: e.number, title: e.title, thumb: e.thumbnailUrl, synopsis: e.synopsis })),
    [
      { number: 1, title: 'Red Spider Lily', thumb: 'https://img/1.jpg', synopsis: 'Ep 1' },
      { number: 2, title: 'Sapphire Berry', thumb: 'https://img/2.jpg', synopsis: 'Ep 2' },
    ],
  );
});

test('selectTvMazeSeasonEpisodes selects matching season on multi-season shows by seasonStartAt', () => {
  const raw = [
    { season: 1, number: 1, name: 'S1 Ep1', airdate: '2023-04-01', image: { original: 'https://img/s1-1.jpg' } },
    { season: 1, number: 2, name: 'S1 Ep2', airdate: '2023-04-08', image: { original: 'https://img/s1-2.jpg' } },
    { season: 2, number: 1, name: 'S2 Ep1', airdate: '2026-01-10', image: { original: 'https://img/s2-1.jpg' } },
    { season: 2, number: 2, name: 'S2 Ep2', airdate: '2026-01-17', image: { original: 'https://img/s2-2.jpg' } },
  ];
  const eps = selectTvMazeSeasonEpisodes(raw, {
    episodeCount: 2,
    season: null,
    seasonStartAt: Date.UTC(2026, 0, 12),
  });
  assert.deepStrictEqual(eps.map((e) => e.title), ['S2 Ep1', 'S2 Ep2']);

  // Multi-season without season or seasonStartAt must not guess
  assert.deepStrictEqual(
    selectTvMazeSeasonEpisodes(raw, { episodeCount: 2, season: null, seasonStartAt: null }),
    [],
  );

  // Off-date seasonStartAt must reject and return []
  assert.deepStrictEqual(
    selectTvMazeSeasonEpisodes(raw, { episodeCount: 2, season: 2, seasonStartAt: Date.UTC(2020, 0, 1) }),
    [],
  );
});

test('selectTvMazeSeasonEpisodes slices and renumbers split-cour inside a TVMaze season', () => {
  const raw = Array.from({ length: 24 }, (_, idx) => {
    const epNum = idx + 1;
    const baseMs = epNum <= 12
      ? Date.UTC(2025, 0, 1) + (epNum - 1) * 7 * 86400_000
      : Date.UTC(2025, 6, 5) + (epNum - 13) * 7 * 86400_000;
    return {
      season: 1,
      number: epNum,
      name: `Cour Ep ${epNum}`,
      airdate: new Date(baseMs).toISOString().slice(0, 10),
      image: { original: `https://img/${epNum}.jpg` },
    };
  });

  const cour2 = selectTvMazeSeasonEpisodes(raw, {
    episodeCount: 12,
    season: 2,
    seasonStartAt: Date.UTC(2025, 6, 5),
  });
  assert.strictEqual(cour2.length, 12);
  assert.strictEqual(cour2[0].number, 1);
  assert.strictEqual(cour2[0].title, 'Cour Ep 13');
  assert.strictEqual(cour2[11].number, 12);
  assert.strictEqual(cour2[11].title, 'Cour Ep 24');
});

test('selectTvMazeSeasonEpisodes filters placeholders/future blanks and caps to episodeCount', () => {
  const raw = [
    { season: 1, number: 1, name: 'Real Ep 1', airdate: '2026-01-01', image: { original: 'https://img/1.jpg' } },
    { season: 1, number: 2, name: 'TBA', airdate: '2026-01-08', image: { original: 'https://img/2.jpg' } },
    { season: 1, number: 3, name: 'Episode 3', airdate: '2099-01-01', image: null },
    { season: 1, number: 4, name: 'Extra Ep 4', airdate: '2026-01-22', image: { original: 'https://img/4.jpg' } },
  ];
  const eps = selectTvMazeSeasonEpisodes(raw, {
    episodeCount: 3,
    season: 1,
    seasonStartAt: Date.UTC(2026, 0, 1),
  });
  assert.deepStrictEqual(
    eps.map((e) => ({ number: e.number, title: e.title })),
    [
      { number: 1, title: 'Real Ep 1' },
      { number: 2, title: null },
    ],
  );
});

console.log(`TVMaze unit tests: ${passed} passed, ${failed} failed.`);
