// Google Play Games: sign-in, achievements, leaderboards and a copy of the
// progress in the cloud. Android only, and only once the app is built with a
// Play Games app id (docs/PLAY_STORE.md): the shell adds window.BoatifyGames
// then, and without it everything here is off and Settings shows none of it.
// The shell answers through window.BoatifyNative.onGames(event), passed to
// gamesEvent.
//
// The cloud copy is a backup code (platform/backup.js). A phone only writes
// it once it has looked at what is already there, so a new phone never
// writes its empty save over the progress made on another. Every write also
// names the copy this phone last wrote (its check, `expect`): if another
// phone has written since, the shell sends that copy back instead of writing.

import { totalStars } from './save.js';
import { toMeters } from '../physics/sailing.js';
import { MEDALS, isEarned, isSealed } from '../data/medals.js';

const bridge = () => (typeof window !== 'undefined' ? window.BoatifyGames : undefined);

export function hasGames() {
  return !!bridge();
}

let state = { signedIn: false, name: '' };
const listeners = new Set();
const waiting = { saved: [], loaded: [] };
// How long an answer from Play Games may take before it counts as none.
const PATIENCE = 30000;

function call(name, ...args) {
  try {
    const b = bridge();
    if (b && b[name]) return b[name](...args);
  } catch {
    // Play Games is optional.
  }
  return undefined;
}

// { signedIn, name }, read from the shell the first time.
export function gamesState() {
  if (!hasGames()) return { signedIn: false, name: '' };
  if (!state.read) {
    try {
      const s = JSON.parse(call('state') || '{}');
      state = { signedIn: !!s.signedIn, name: String(s.name || ''), read: true };
    } catch {
      state = { ...state, read: true };
    }
  }
  return state;
}

// Whether the shell has any leaderboard ids. None are set up yet, and Google's
// leaderboards screen is empty without them.
export function hasBoards() {
  try {
    return !!JSON.parse(call('state') || '{}').boards;
  } catch {
    return false;
  }
}

// fn(state) whenever signing in changes.
export function onGamesChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// fn(what) when a Play Games screen ('achievements', 'leaderboards') couldn't open.
const unshown = new Set();
export function onShowFailed(fn) {
  unshown.add(fn);
  return () => unshown.delete(fn);
}

// An answer from the shell: { kind: 'signin', ok, name }; { kind: 'saved', ok }
// or, when the cloud holds another phone's copy, { kind: 'saved', ok: false,
// changed: true, code, sum }; { kind: 'loaded', ok, code, sum }; or
// { kind: 'show', ok: false, what }.
export function gamesEvent(e) {
  if (!e || typeof e !== 'object') return;
  if (e.kind === 'signin') {
    state = { signedIn: !!e.ok, name: e.ok ? String(e.name || '') : '', read: true };
    for (const fn of listeners) fn(state);
  } else if (e.kind === 'saved' || e.kind === 'loaded') {
    const list = waiting[e.kind].splice(0);
    const code = String(e.code || '');
    const sum = typeof e.sum === 'string' ? e.sum : sumOf(code);
    const answer =
      e.kind === 'saved'
        ? e.ok
          ? { ok: true }
          : e.changed && code
            ? { ok: false, changed: true, code, sum }
            : { ok: false }
        : e.ok
          ? { ok: true, code, sum: code ? sum : '' }
          : { ok: false, code: '', sum: '' };
    for (const done of list) done(answer);
  } else if (e.kind === 'show' && !e.ok) {
    for (const fn of unshown) fn(String(e.what || ''));
  }
}

// The check a backup code ends with: what tells one copy from another.
export function sumOf(code) {
  const text = String(code || '').trim();
  return text ? text.slice(text.lastIndexOf('.') + 1) : '';
}

function ask(kind, start, none) {
  return new Promise((resolve) => {
    const done = (answer) => {
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      const i = waiting[kind].indexOf(done);
      if (i >= 0) waiting[kind].splice(i, 1);
      resolve(none);
    }, PATIENCE);
    waiting[kind].push(done);
    if (waiting[kind].length === 1) start();
  });
}

export function signIn() {
  call('signInNow');
}

export function showLeaderboards() {
  call('showLeaderboards');
}

export function showAchievements() {
  call('showAchievements');
}

export function submitScore(board, score) {
  call('submitScore', board, score);
}

export function unlockAchievements(ids) {
  if (ids.length) call('unlockAchievements', ids.join(','));
}

export function revealAchievements(ids) {
  if (ids.length) call('revealAchievements', ids.join(','));
}

// Write the code unless the cloud holds a copy other than `expect` (the check
// of the copy this phone last wrote or chose to keep its own over). Resolves
// to { ok: true }, { ok: false, changed: true, code, sum } with the copy
// found instead, or { ok: false } when Play Games couldn't be reached.
export function cloudSave(code, about, expect = '') {
  if (!gamesState().signedIn) return Promise.resolve({ ok: false });
  return ask('saved', () => call('cloudSave', code, about, String(expect || '')), { ok: false });
}

// Resolves to { ok, code, sum }: ok false when Play Games couldn't be asked
// (or only had an out-of-date list), code '' when there's nothing in the cloud.
export function cloudLoad() {
  if (!gamesState().signedIn) return Promise.resolve({ ok: false, code: '', sum: '' });
  return ask('loaded', () => call('cloudLoad'), { ok: false, code: '', sum: '' });
}

// --- What goes up -----------------------------------------------------------

// The leaderboards, by the names the shell knows them by.
export const BOARDS = ['stars', 'sea', 'streak', 'wins'];

export function gameScores(save) {
  const n = (v) => Math.max(0, Math.floor(Number(v) || 0));
  return {
    stars: totalStars(save),
    sea: n(toMeters(Number(save.openSea.best) || 0)), // metres east on the Open Sea
    streak: n(save.streak.best), // days in a row on the daily voyage
    wins: n(save.regatta.wins),
  };
}

// The scores worth sending: some, and better than the ones sent before.
export function newScores(scores, sent) {
  return BOARDS.filter((b) => scores[b] > 0 && scores[b] > (sent[b] || 0)).map((b) => [b, scores[b]]);
}

// Each medal's achievement: unlocked once the medal is earned, and a secret
// medal's achievement revealed once its seal breaks. `ids` maps medal ids to
// achievement ids (data/achievements.js); `sent` holds what already went this
// run. Returns { unlock, reveal }, lists of achievement ids.
export function achievementsToSend(save, levels, ids, sent = new Set()) {
  const unlock = [];
  const reveal = [];
  for (const m of MEDALS) {
    const id = ids[m.id];
    if (!id) continue;
    if (isEarned(save, m.id)) {
      if (!sent.has(`u:${id}`)) unlock.push(id);
    } else if (m.seal && !isSealed(m, save, levels) && !sent.has(`r:${id}`)) {
      reveal.push(id);
    }
  }
  return { unlock, reveal };
}

// After signing in on this phone, what to do with the progress found in the
// cloud: 'none' when there's none (or it can't be read), 'keep' when it has
// no more than this phone, 'ask' when it has more of something.
export function cloudChoice(cloud, here) {
  if (!cloud) return 'none';
  const more = ['stars', 'voyages', 'medals'].some((k) => (cloud[k] || 0) > (here[k] || 0));
  return more ? 'ask' : 'keep';
}

// A save with nothing won yet: a new phone, or one whose data was cleared.
export function noProgress(summary) {
  return !summary.stars && !summary.voyages && !summary.medals;
}

// A copy in the cloud this phone didn't write, read with readBackup, against
// the progress here (summarize). Most progress wins:
//  'keep'    the cloud has no more: this phone's copy goes up over it;
//  'bring'   a phone that has never looked and has nothing won takes it unasked;
//  'ask'     the cloud has more: the player chooses;
//  'replace' the copy is garbled: this phone's goes up over it;
//  'hold'    a copy this version can't read (a newer game's): never written over.
export function cloudVerdict(found, here, checked) {
  if (!found || !found.ok) return found && found.reason === 'damaged' ? 'replace' : 'hold';
  if (cloudChoice(found.summary, here) !== 'ask') return 'keep';
  return !checked && noProgress(here) ? 'bring' : 'ask';
}

// The phone's own note of the cloud copy, kept apart from the save so a
// backup code never carries it: whether it has looked at the cloud yet, when
// it last wrote there and the check of the code it wrote.
const MEMO_KEY = 'boatify.cloud.v1';
// Copies after a voyage are this far apart at the least; leaving the app or
// tapping Save writes one at once.
export const CLOUD_GAP = 3 * 60 * 1000;

export function loadCloudMemo() {
  try {
    const m = JSON.parse(window.localStorage.getItem(MEMO_KEY) || 'null');
    if (m && typeof m === 'object') return { checked: !!m.checked, last: Number(m.last) || 0, sum: String(m.sum || '') };
  } catch {
    // A fresh note, then.
  }
  return { checked: false, last: 0, sum: '' };
}

export function storeCloudMemo(memo) {
  try {
    window.localStorage.setItem(MEMO_KEY, JSON.stringify(memo));
  } catch {
    // Kept in memory for this run.
  }
}

export function cloudDue(memo, now, force = false) {
  return memo.checked && (force || now - memo.last >= CLOUD_GAP);
}
