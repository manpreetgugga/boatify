import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasGames, hasBoards, gamesState, gamesEvent, onGamesChange, onShowFailed, cloudSave, cloudLoad, submitScore, showAchievements, unlockAchievements, revealAchievements, achievementsToSend, sumOf, gameScores, newScores, cloudChoice, cloudVerdict, noProgress, cloudDue, loadCloudMemo, storeCloudMemo, CLOUD_GAP, BOARDS } from '../web/src/platform/games.js';
import { loadSave } from '../web/src/platform/save.js';
import { backupCode, readBackup, summarize } from '../web/src/platform/backup.js';
import { toMeters } from '../web/src/physics/sailing.js';
import { MEDALS, isSealed } from '../web/src/data/medals.js';
import { LEVELS } from '../web/src/data/levels.js';
import { ACHIEVEMENTS } from '../web/src/data/achievements.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const KT = 'android/app/src/main/java/io/github/manpreetgugga/boatify/';

// A stand-in for the Android shell's BoatifyGames bridge.
function fakeShell(signedIn = true) {
  const calls = [];
  const store = {};
  globalThis.window = {
    BoatifyGames: {
      state: () => JSON.stringify({ signedIn, name: signedIn ? 'Skipper' : '' }),
      signInNow: () => calls.push(['signIn']),
      showLeaderboards: () => calls.push(['boards']),
      showAchievements: () => calls.push(['achievements']),
      submitScore: (b, s) => calls.push(['score', b, s]),
      unlockAchievements: (ids) => calls.push(['unlock', ids]),
      revealAchievements: (ids) => calls.push(['reveal', ids]),
      cloudSave: (code, about, expect) => calls.push(['save', code, about, expect]),
      cloudLoad: () => calls.push(['load']),
    },
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => (store[k] = String(v)) },
  };
  return calls;
}

test('without the shell, Play Games is off and asks nothing', async () => {
  delete globalThis.window;
  assert.equal(hasGames(), false);
  assert.deepEqual(gamesState(), { signedIn: false, name: '' });
  assert.deepEqual(await cloudSave('NP1.x.y', ''), { ok: false });
  assert.deepEqual(await cloudLoad(), { ok: false, code: '', sum: '' });
  submitScore('stars', 3); // nothing to call, nothing thrown
  unlockAchievements(['abc']);
  showAchievements();
  assert.deepEqual(loadCloudMemo(), { checked: false, last: 0, sum: '' }, 'no storage: a fresh note');
  assert.equal(hasBoards(), false);
});

test('Settings offers the leaderboards only once the build has their ids', () => {
  fakeShell();
  assert.equal(hasBoards(), false, 'no ids: no empty leaderboards screen');
  window.BoatifyGames.state = () => JSON.stringify({ signedIn: true, name: 'Skipper', boards: 'STARS,SEA' });
  assert.equal(hasBoards(), true);
  delete globalThis.window;
});

test('the scores on the leaderboards come from the save, and only better ones go up', () => {
  const save = loadSave();
  assert.deepEqual(gameScores(save), { stars: 0, sea: 0, streak: 0, wins: 0 });
  save.levels.a = { best: 40, stars: 3 };
  save.levels.b = { best: 50, stars: 2 };
  save.openSea.best = 5000;
  save.streak.best = 4;
  save.regatta.wins = 2;
  const scores = gameScores(save);
  assert.deepEqual(scores, { stars: 5, sea: Math.floor(toMeters(5000)), streak: 4, wins: 2 });
  assert.deepEqual(Object.keys(scores), BOARDS);
  assert.deepEqual(newScores({ stars: 5, sea: 0, streak: 4, wins: 2 }, {}), [['stars', 5], ['streak', 4], ['wins', 2]], 'nothing for an empty board');
  assert.deepEqual(newScores(scores, { stars: 5, sea: scores.sea, streak: 3, wins: 9 }), [['streak', 4]]);
});

test('a new phone asks before the cloud has more, and keeps its own otherwise', () => {
  const here = { stars: 10, voyages: 4, medals: 2, coins: 50 };
  assert.equal(cloudChoice(null, here), 'none');
  assert.equal(cloudChoice({ stars: 10, voyages: 4, medals: 2, coins: 900 }, here), 'keep', 'coins alone are no reason to ask');
  assert.equal(cloudChoice({ stars: 3, voyages: 1, medals: 0 }, here), 'keep');
  assert.equal(cloudChoice({ stars: 3, voyages: 9, medals: 0 }, here), 'ask');
  assert.equal(cloudChoice({ stars: 0, voyages: 0, medals: 3 }, { stars: 0, voyages: 0, medals: 0 }), 'ask');
});

test('the cloud is written only once the phone has looked, and not too often', () => {
  const now = 10 * CLOUD_GAP;
  assert.equal(cloudDue({ checked: false, last: 0 }, now, true), false, 'never before looking, even when asked');
  assert.equal(cloudDue({ checked: true, last: 0 }, now), true);
  assert.equal(cloudDue({ checked: true, last: now - CLOUD_GAP / 2 }, now), false);
  assert.equal(cloudDue({ checked: true, last: now - CLOUD_GAP / 2 }, now, true), true, 'leaving the app writes at once');
});

test('the shell signs in, saves and loads through the bridge', async () => {
  const calls = fakeShell(true);
  try {
    assert.equal(hasGames(), true);
    gamesEvent({ kind: 'signin', ok: false });
    assert.equal(gamesState().signedIn, false);
    let told = null;
    const stop = onGamesChange((s) => (told = s));
    gamesEvent({ kind: 'signin', ok: true, name: 'Skipper' });
    assert.deepEqual([told.signedIn, told.name], [true, 'Skipper']);
    stop();

    const saved = cloudSave('NP1.abc.0123abcd', '★ 3', 'feedf00d');
    const again = cloudSave('NP1.abc.0123abcd', '★ 3', 'feedf00d');
    assert.equal(calls.filter((c) => c[0] === 'save').length, 1, 'one write at a time');
    assert.deepEqual(calls.find((c) => c[0] === 'save'), ['save', 'NP1.abc.0123abcd', '★ 3', 'feedf00d'], 'the copy last written goes with it');
    gamesEvent({ kind: 'saved', ok: true });
    assert.deepEqual([await saved, await again], [{ ok: true }, { ok: true }]);

    // Another phone wrote since: its copy comes back instead.
    const held = cloudSave('NP1.abc.0123abcd', '★ 3');
    assert.equal(calls.at(-1)[3], '', 'no copy written yet: an empty check');
    gamesEvent({ kind: 'saved', ok: false, changed: true, code: 'NP1.xyz.99990000', sum: '99990000' });
    assert.deepEqual(await held, { ok: false, changed: true, code: 'NP1.xyz.99990000', sum: '99990000' });
    const lost = cloudSave('NP1.abc.0123abcd', '★ 3');
    gamesEvent({ kind: 'saved', ok: false, changed: true });
    assert.deepEqual(await lost, { ok: false }, 'a change with no copy is just a failure');

    const loaded = cloudLoad();
    gamesEvent({ kind: 'loaded', ok: true, code: 'NP1.abc.0123abcd', sum: '0123abcd' });
    assert.deepEqual(await loaded, { ok: true, code: 'NP1.abc.0123abcd', sum: '0123abcd' });
    const empty = cloudLoad();
    gamesEvent({ kind: 'loaded', ok: true, code: '' });
    assert.deepEqual(await empty, { ok: true, code: '', sum: '' });
    const none = cloudLoad();
    gamesEvent({ kind: 'loaded', ok: false, code: 'ignored' });
    assert.deepEqual(await none, { ok: false, code: '', sum: '' });

    // Achievements go up as one call each, and a screen that can't open is heard.
    unlockAchievements(['CgkIa', 'CgkIb']);
    revealAchievements([]);
    showAchievements();
    assert.deepEqual(calls.slice(-2), [['unlock', 'CgkIa,CgkIb'], ['achievements']], 'nothing sent for an empty list');
    let unshown = null;
    const quiet = onShowFailed((what) => (unshown = what));
    gamesEvent({ kind: 'show', ok: false, what: 'achievements' });
    assert.equal(unshown, 'achievements');
    quiet();

    storeCloudMemo({ checked: true, last: 5, sum: 'abc' });
    assert.deepEqual(loadCloudMemo(), { checked: true, last: 5, sum: 'abc' });
    gamesEvent(null);
    gamesEvent({ kind: 'nonsense' });
  } finally {
    delete globalThis.window;
  }
});

test("the cloud's copy is a backup code that reads back to the same progress", async () => {
  const save = loadSave();
  save.levels.a = { best: 40, stars: 3 };
  save.medals.first = '2026-10-30';
  const r = await readBackup(await backupCode(save));
  assert.ok(r.ok);
  assert.deepEqual(r.summary, summarize(save));
  assert.equal(cloudChoice(r.summary, summarize(loadSave())), 'ask', 'a blank phone is offered it');
  assert.equal(cloudChoice(r.summary, summarize(save)), 'keep', 'the same phone keeps its own');
});

test('most progress wins: keep, bring unasked, ask, replace or hold', async () => {
  const blank = summarize(loadSave());
  const save = loadSave();
  save.levels.a = { best: 40, stars: 3 };
  save.medals['cast-off'] = '2026-11-30';
  const more = await readBackup(await backupCode(save));
  const here = summarize(save);
  assert.equal(noProgress(blank), true);
  assert.equal(noProgress(here), false);
  assert.equal(cloudVerdict(more, here, true), 'keep', 'the same progress: this phone writes over it');
  assert.equal(cloudVerdict(more, { ...here, stars: 9 }, true), 'keep', 'this phone has more');
  assert.equal(cloudVerdict(more, blank, false), 'bring', 'a new phone with nothing takes it unasked');
  assert.equal(cloudVerdict(more, blank, true), 'ask', 'a phone that has looked before (a reset, say) is asked');
  assert.equal(cloudVerdict(more, { ...here, stars: 1 }, false), 'ask', 'some progress here: asked, even the first time');
  assert.equal(cloudVerdict(await readBackup('NP1.abc.00000000'), here, true), 'replace', 'a garbled copy');
  assert.equal(cloudVerdict(await readBackup('NP9.abc.00000000'), here, true), 'hold', "a newer game's copy is never written over");
  assert.equal(cloudVerdict({ ok: false, reason: 'unsupported' }, here, true), 'hold');
  assert.equal(sumOf(' NP1.abc.0123abcd\n'), '0123abcd');
  assert.equal(sumOf(''), '');
});

test('every earned medal unlocks its achievement, and a secret one is revealed when its seal breaks', () => {
  const ids = Object.fromEntries(MEDALS.map((m, i) => [m.id, `ach${i}`]));
  const save = loadSave();
  const sealed = MEDALS.filter((m) => m.seal);
  assert.ok(sealed.length > 0);
  // A new save: nothing earned, and every secret still sealed.
  const first = achievementsToSend(save, LEVELS, ids);
  assert.deepEqual(first.unlock, []);
  assert.deepEqual(first.reveal, sealed.filter((m) => !isSealed(m, save, LEVELS)).map((m) => ids[m.id]));
  const secret = sealed.find((m) => isSealed(m, save, LEVELS));
  save.medals['cast-off'] = '2026-11-30';
  save.medals[secret.id] = '2026-11-30';
  const next = achievementsToSend(save, LEVELS, ids);
  assert.ok(next.unlock.includes(ids['cast-off']));
  assert.ok(next.unlock.includes(ids[secret.id]), 'an earned secret is unlocked (which reveals it)');
  assert.ok(!next.reveal.includes(ids[secret.id]));
  // Already sent this run: not again.
  const sent = new Set(next.unlock.map((id) => `u:${id}`));
  assert.deepEqual(achievementsToSend(save, LEVELS, ids, sent).unlock, []);
  // A medal with no achievement id is skipped.
  assert.deepEqual(achievementsToSend(save, LEVELS, {}).unlock, []);
});

test('every medal has its own Play Games achievement', () => {
  const medalIds = new Set(MEDALS.map((m) => m.id));
  for (const m of MEDALS) assert.ok(ACHIEVEMENTS[m.id], `${m.id} has an achievement id`);
  assert.equal(Object.keys(ACHIEVEMENTS).length, MEDALS.length, 'one achievement per medal');
  for (const [medal, id] of Object.entries(ACHIEVEMENTS)) {
    assert.ok(medalIds.has(medal), `${medal} is a medal`);
    assert.match(id, /^[A-Za-z0-9_-]{4,64}$/, `${medal}'s id looks like a Play Games id`);
  }
  assert.equal(new Set(Object.values(ACHIEVEMENTS)).size, Object.keys(ACHIEVEMENTS).length, 'no id used twice');
});

test('the app only starts Play Games with an app id, and the build never needs one', () => {
  const gradle = read('android/app/build.gradle.kts');
  assert.match(gradle, /setting\("PLAY_GAMES_APP_ID"\)\.orEmpty\(\)/);
  assert.match(gradle, /resValue\("string", "play_games_app_id", playGamesAppId\)/);
  assert.match(gradle, /play-services-games-v2:/);
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /com\.google\.android\.gms\.games\.APP_ID"\s+android:value="@string\/play_games_app_id"/);
  const main = read(`${KT}MainActivity.kt`);
  assert.match(main, /if \(BuildConfig\.PLAY_GAMES_APP_ID\.isNotEmpty\(\)\) \{\s+games = GamesBridge/);
  assert.match(main, /try \{\s+games\?\.start\(\)/);
  const bridge = read(`${KT}GamesBridge.kt`);
  assert.equal((bridge.match(/PlayGamesSdk\.initialize/g) || []).length, 1, 'initialised in one place, start()');
  for (const name of ['state', 'signInNow', 'showLeaderboards', 'showAchievements', 'unlockAchievements', 'revealAchievements', 'submitScore', 'cloudSave', 'cloudLoad']) {
    assert.match(bridge, new RegExp(`@JavascriptInterface\\s+fun ${name}\\(`), `the page can call ${name}`);
  }
  // The page passes the copy it last wrote; conflicts are settled by hand, never by "latest wins".
  assert.match(bridge, /fun cloudSave\(code: String, about: String, expect: String\)/);
  assert.match(bridge, /RESOLUTION_POLICY_MANUAL/);
  assert.doesNotMatch(bridge, /RESOLUTION_POLICY_(MOST_RECENTLY_MODIFIED|LONGEST_PLAYTIME|HIGHEST_PROGRESS|LAST_KNOWN_GOOD)/);
  assert.doesNotMatch(bridge, /Log\.\w\([^)]*\b(code|player)\b\)/, 'never logs the progress or the player');
  // Only the Play bundle gets the app id: a sideloaded APK isn't signed with the key Play Games knows.
  const ci = read('.github/workflows/build.yml');
  const apk = ci.slice(ci.indexOf('- name: Build release APK'), ci.indexOf('- name: Unpack the upload key'));
  const bundle = ci.slice(ci.indexOf('- name: Build release bundle'), ci.indexOf('- name: Name the APK'));
  assert.doesNotMatch(apk, /PLAY_GAMES/);
  assert.match(bundle, /PLAY_GAMES_APP_ID: \$\{\{ secrets\.PLAY_GAMES_APP_ID/);
});
