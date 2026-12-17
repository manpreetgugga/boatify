import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadSave } from '../web/src/platform/save.js';
import { createPurchases, stubProvider, installPurchases, purchases, adsRemoved, buyRemoveAds, PRODUCT_ID, CODE_OK, CODE_CANCELLED, CODE_ALREADY_OWNED, STUB_PRICES } from '../web/src/platform/purchases.js';
import { setAdsProvider, breakDue, takeBreak, BREAK } from '../web/src/platform/ads.js';
import { cleanParams } from '../web/src/platform/analytics.js';

// A stand-in for the app's BoatifyBilling: `kept` is its preferences file.
function standIn(kept = { owned: false }) {
  return {
    kept,
    startedWith: null,
    buys: 0,
    owned: () => kept.owned,
    start(id) {
      this.startedWith = id;
    },
    buy() {
      this.buys += 1;
    },
  };
}

function fresh(kept) {
  const p = standIn(kept);
  const s = createPurchases(p);
  const results = [];
  s.onEnded((r) => results.push(r));
  s.start();
  return { s, p, results };
}

// The app sends these (BillingBridge.kt); it keeps `owned` in its file first.
const product = (s, label) => s.receive({ type: 'product', label });
const owned = (s, p) => {
  p.kept.owned = true;
  s.receive({ type: 'owned' });
};
const ended = (s, code) => s.receive({ type: 'buy_ended', code });

test('first launch: nothing owned, and nothing offered until Google Play returns the product', () => {
  const { s, p } = fresh();
  assert.equal(p.startedWith, 'remove_ads');
  assert.equal(PRODUCT_ID, 'remove_ads');
  assert.equal(s.owned(), false);
  assert.equal(s.price(), '');
  assert.equal(s.isOffered(), false, 'row hidden until Play returns the product');
  assert.equal(s.buy(), false);
  assert.equal(p.buys, 0, 'no buy before Play returns the product');
  product(s, '₹99');
  assert.equal(s.isOffered(), true, "Play's price shows the row");
  assert.equal(s.price(), '₹99');
  assert.equal(p.kept.owned, false, 'nothing owned: nothing kept');
});

test('a buy that goes through: busy while Play is up, then owned for good', () => {
  const { s, p, results } = fresh();
  let changes = 0;
  s.onChange(() => (changes += 1));
  product(s, '$3.00');
  assert.equal(s.buy(), true);
  assert.equal(s.busy(), true, 'buy opens Play and marks busy');
  assert.equal(p.buys, 1);
  assert.equal(s.buy(), false, 'no second buy while the screen is up');
  assert.equal(p.buys, 1);
  // The app sends owned before buy_ended.
  owned(s, p);
  ended(s, CODE_OK);
  assert.equal(s.owned(), true);
  assert.equal(s.busy(), false);
  assert.deepEqual(results, ['bought']);
  assert.equal(p.kept.owned, true, 'owned kept by the app');
  assert.equal(s.buy(), false, 'no buy once owned');
  assert.equal(p.buys, 1);
  assert.equal(s.isOffered(), true, 'owned: the row stays, saying ads are removed');
  assert.ok(changes >= 4, 'Settings heard each change');
});

test('cancelled and failed buys leave nothing owned and can be tried again', () => {
  const { s, p, results } = fresh();
  product(s, '₹99');
  s.buy();
  ended(s, CODE_CANCELLED);
  assert.equal(s.owned(), false);
  assert.equal(s.busy(), false);
  assert.deepEqual(results, ['cancelled']);
  s.buy();
  ended(s, 4); // ITEM_UNAVAILABLE
  assert.deepEqual(results, ['cancelled', 'failed'], 'not available (4): failed');
  assert.equal(s.busy(), false);
  s.buy();
  ended(s, 6); // ERROR
  assert.equal(results.at(-1), 'failed', 'Play error (6): failed');
  assert.equal(s.buy(), true, 'a new try after a failure');
  assert.equal(p.buys, 4);
  ended(s, CODE_OK);
  assert.equal(results.at(-1), 'unknown', 'OK with no owned answer: unknown');
  assert.equal(s.owned(), false, 'not owned yet');
  owned(s, p);
  assert.equal(s.owned(), true, 'the owned answer that follows settles it');
});

test('already owned: said so, and restored by the purchases query that follows', () => {
  const { s, p, results } = fresh();
  product(s, '$3.00');
  s.buy();
  ended(s, CODE_ALREADY_OWNED);
  assert.deepEqual(results, ['owned']);
  assert.equal(s.busy(), false);
  owned(s, p);
  assert.equal(s.owned(), true);
});

test('owned is kept offline and is grant-only', () => {
  const { s, p } = fresh();
  owned(s, p);
  assert.equal(s.owned(), true);
  // Next launch, offline: Play never answers.
  const s2 = createPurchases(standIn(p.kept));
  assert.equal(s2.owned(), true, 'owned from the first frame, before any answer');
  assert.equal(s2.isOffered(), true);
  // Grant-only: no answer ever takes it away.
  let changes = 0;
  s2.onChange(() => (changes += 1));
  s2.receive({ type: 'owned' });
  s2.receive({ type: 'nothing' });
  s2.receive(null);
  s2.receive('owned');
  assert.equal(s2.owned(), true);
  assert.equal(changes, 0, 'a repeat or a stray answer changes nothing');
  assert.equal(createPurchases(standIn(p.kept)).owned(), true, 'still owned');
});

test('no billing in this build: nothing offered and no buy', () => {
  const s = createPurchases(null);
  s.start();
  assert.equal(s.hasProvider(), false);
  assert.equal(s.owned(), false);
  assert.equal(s.isOffered(), false);
  assert.equal(s.buy(), false);
  s.receive({ type: 'product', label: '₹99' });
  assert.equal(s.buy(), false, 'no buy without the app, even with a price');
});

test('a bridge that throws never leaves the row busy', () => {
  const broken = {
    owned() {
      throw new Error('gone');
    },
    start() {
      throw new Error('gone');
    },
    buy() {
      throw new Error('gone');
    },
  };
  const s = createPurchases(broken);
  const results = [];
  s.onEnded((r) => results.push(r));
  s.start();
  assert.equal(s.owned(), false);
  s.receive({ type: 'product', label: '$3.00' });
  assert.equal(s.buy(), true);
  assert.equal(s.busy(), false);
  assert.deepEqual(results, ['failed']);
});

test('the app bridge is used when there is one; the stand-in only on a local server', () => {
  const bridge = standIn({ owned: true });
  bridge.buy = () => {};
  const s = installPurchases({ BoatifyBilling: bridge });
  assert.equal(purchases(), s);
  assert.equal(bridge.startedWith, 'remove_ads');
  assert.equal(adsRemoved(), true);
  // A browser: nothing, unless a local dev server asks for the stand-in.
  installPurchases({ location: { hostname: 'manpreetgugga.github.io', search: '?shopstub=inr' } });
  assert.equal(purchases().hasProvider(), false, 'never on the public site');
  installPurchases({ location: { hostname: 'localhost', search: '' } });
  assert.equal(purchases().hasProvider(), false);
  installPurchases({ location: { hostname: 'localhost', search: '?shopstub=inr' } });
  assert.equal(purchases().hasProvider(), true);
  assert.equal(adsRemoved(), false);
  installPurchases({});
  assert.equal(adsRemoved(), false);
});

test('the desktop stand-in shows a price, buys at once, and can be owned or not offered', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const run = async (how) => {
    const p = stubProvider(how);
    const s = createPurchases(p);
    p.bind(s);
    s.start();
    await tick();
    return s;
  };
  assert.equal((await run('inr')).price(), STUB_PRICES.inr);
  assert.equal((await run('')).price(), STUB_PRICES.usd);
  assert.equal((await run('none')).isOffered(), false);
  assert.equal((await run('owned')).owned(), true);
  const s = await run('');
  const results = [];
  s.onEnded((r) => results.push(r));
  assert.equal(s.buy(), true);
  await tick();
  assert.equal(s.owned(), true);
  assert.deepEqual(results, ['bought']);
});

test('buying from the Settings row goes through the session', () => {
  const bridge = standIn();
  installPurchases({ BoatifyBilling: bridge });
  assert.equal(buyRemoveAds(), false, 'nothing to buy before the price');
  purchases().receive({ type: 'product', label: '₹99' });
  assert.equal(buyRemoveAds(), true);
  assert.equal(bridge.buys, 1);
  installPurchases({});
});

test('Remove ads ends the ad between voyages, checked at the break', async () => {
  const save = loadSave();
  save.wallet.ads.since = BREAK.every;
  const t = 10 * 60 * 1000;
  assert.equal(breakDue(save, BREAK.hooked + 1, t, false), true, 'due for a player who has not bought it');
  assert.equal(breakDue(save, BREAK.hooked + 1, t, true), false, 'never once bought');
  // One loaded before the purchase never plays.
  const calls = [];
  setAdsProvider({ breakReady: () => true, interstitial: async (id) => (calls.push(id), { ok: true }) });
  assert.deepEqual(await takeBreak(save, t, true), { ok: false, reason: 'removed' });
  assert.deepEqual(calls, []);
  assert.equal(save.wallet.ads.since, BREAK.every, 'the count is left alone');
  assert.deepEqual(await takeBreak(save, t, false), { ok: true });
  assert.deepEqual(calls, [BREAK.id]);
  // Bought through the app: the default reads the session.
  const later = t + BREAK.gap;
  installPurchases({ BoatifyBilling: standIn({ owned: true }) });
  save.wallet.ads.since = BREAK.every;
  assert.equal(breakDue(save, BREAK.hooked + 1, later), false);
  installPurchases({});
  assert.equal(breakDue(save, BREAK.hooked + 1, later), true);
  setAdsProvider(null);
});

test('the purchase events carry only their result', () => {
  assert.deepEqual(cleanParams('remove_ads_tap', { price: '₹99' }), {});
  assert.deepEqual(cleanParams('remove_ads_end', { reason: 'bought', price: '₹99' }), { reason: 'bought' });
});
