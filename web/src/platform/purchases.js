// "Remove ads", the game's one purchase: a one-time product on Google Play
// (PRODUCT_ID), never consumed, kept for good on every phone with the same
// Google account. Bought, there is no ad between voyages; the videos for
// rewards stay, and play only when the player taps Watch (platform/ads.js).
//
// The Android app sells it through Google Play Billing (BillingBridge.kt, a
// port of Scanaria's BillingManager, which sells on Google Play) and exposes
// it to the page as `window.BoatifyBilling`:
//   owned()    whether the phone has it (kept by the app, so it holds from
//              the first frame and offline)
//   start(id)  once per launch: connect to Google Play, look the product up
//   buy()      Google Play's purchase screen
// and answers through window.BoatifyNative.onPurchase(json):
//   { type: 'product', label }   Play's own formatted price for the button
//   { type: 'owned' }            the account owns it (never sent for "not
//                                owned": an absent purchase never takes it away)
//   { type: 'buy_ended', code }  Play's response code for a buy (0 OK,
//                                1 cancelled, 7 already owned, others failed;
//                                the app has shown the buyer a toast)
//
// As in Scanaria, owning it is grant-only: nothing here ever clears it. The
// offer shows only once Google Play returns the product (its price arrives),
// so nothing is offered before it is active in Play Console, and
// deactivating it there takes the offer away.
//
// Anywhere else (the browser, the tests) there is no purchase and nothing is
// offered. On a local dev server, `?shopstub` puts an in-memory stand-in in
// its place, to see the Settings row: `?shopstub` ($3.00), `?shopstub=inr`
// (₹99), `?shopstub=owned`, `?shopstub=none` (product not active). The
// stand-in buys at once.

import { track } from './analytics.js';

export const PRODUCT_ID = 'remove_ads';

// Play's response codes the game tells apart (BillingResponseCode).
export const CODE_OK = 0;
export const CODE_CANCELLED = 1;
export const CODE_ALREADY_OWNED = 7;

export const STUB_PRICES = { inr: '₹99', usd: '$3.00' };

// A purchase session over a provider (the bridge, a stand-in, or null: no
// purchase in this build). `onEnded(result)` hears each buy's end: 'bought',
// 'owned' (it already was), 'cancelled', 'failed', or 'unknown' (Play said OK
// but not yet that it is owned; its next answer settles it).
export function createPurchases(provider = null) {
  let owned = false;
  let price = '';
  let busy = false;
  const changed = new Set();
  const ended = new Set();
  try {
    owned = !!(provider && provider.owned && provider.owned());
  } catch {
    owned = false;
  }
  const tell = () => changed.forEach((fn) => fn());

  const session = {
    hasProvider: () => !!provider,
    owned: () => owned,
    price: () => price,
    busy: () => busy,
    // Settings shows the row: Play offers the product, or it is owned.
    isOffered: () => owned || price !== '',
    onChange(fn) {
      changed.add(fn);
      return () => changed.delete(fn);
    },
    onEnded(fn) {
      ended.add(fn);
      return () => ended.delete(fn);
    },
    start() {
      if (!provider) return;
      try {
        provider.start(PRODUCT_ID);
      } catch {
        // No purchase this launch.
      }
    },
    // Google Play's purchase screen. False when it can't go ahead.
    buy() {
      if (!provider || busy || owned || price === '') return false;
      busy = true;
      tell();
      try {
        provider.buy();
      } catch {
        session.receive({ type: 'buy_ended', code: -1 });
      }
      return true;
    },
    // An answer from the app (or the stand-in).
    receive(event) {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'product') {
        const label = typeof event.label === 'string' ? event.label : '';
        if (label === price) return;
        price = label;
        tell();
      } else if (event.type === 'owned') {
        if (owned) return;
        owned = true;
        tell();
      } else if (event.type === 'buy_ended') {
        busy = false;
        const code = Number(event.code);
        let result;
        if (code === CODE_OK) result = owned ? 'bought' : 'unknown';
        else if (code === CODE_CANCELLED) result = 'cancelled';
        else if (code === CODE_ALREADY_OWNED) result = 'owned';
        else result = 'failed';
        tell();
        ended.forEach((fn) => fn(result));
      }
    },
  };
  return session;
}

// Desktop stand-in for the app (`?shopstub`): answers at once, never leaves
// this page load.
export function stubProvider(how = '') {
  let session = null;
  const later = (event) => setTimeout(() => session && session.receive(event), 0);
  return {
    bind(s) {
      session = s;
    },
    owned: () => false,
    start() {
      if (how !== 'none') later({ type: 'product', label: how === 'inr' ? STUB_PRICES.inr : STUB_PRICES.usd });
      if (how === 'owned') later({ type: 'owned' });
    },
    buy() {
      later({ type: 'owned' });
      later({ type: 'buy_ended', code: CODE_OK });
    },
  };
}

let current = createPurchases(null);

export function purchases() {
  return current;
}

// No ad between voyages.
export function adsRemoved() {
  return current.owned();
}

// Use the app's billing if it has it, else the stand-in on a local dev
// server when asked for. Returns the session, already started.
export function installPurchases(host = globalThis) {
  let provider = null;
  const bridge = host.BoatifyBilling;
  if (bridge && typeof bridge.buy === 'function' && typeof bridge.start === 'function') {
    provider = bridge;
  } else {
    const how = stubWanted(host);
    if (how !== null) provider = stubProvider(how);
  }
  current = createPurchases(provider);
  if (provider && provider.bind) provider.bind(current);
  current.onEnded((result) => track('remove_ads_end', { reason: result }));
  current.start();
  return current;
}

// Google Play's purchase screen, from the Settings row.
export function buyRemoveAds() {
  if (!current.buy()) return false;
  track('remove_ads_tap', {});
  return true;
}

function stubWanted(host) {
  try {
    const loc = host.location;
    if (!loc || !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(loc.hostname)) return null;
    const params = new URLSearchParams(loc.search);
    if (!params.has('shopstub')) return null;
    return params.get('shopstub') || '';
  } catch {
    return null;
  }
}
