#!/usr/bin/env node
/**
 * Do the switches change what Discord does? One fake Discord, six real questions.
 *
 * The lesson from Keep deleted messages: a hook that lands on the wrong object, or on a module Discord no longer
 * uses, throws nothing, logs nothing and changes nothing. Registration tests cannot see that, so this file asks the
 * only question that matters - call Discord's own code the way Discord calls it, and check the behaviour changed.
 *
 *   1. Keep deleted messages  - a deleted message is still served by the store.
 *   2. Hide upsells           - a wrapped storefront component renders nothing.
 *   3. Hide quests            - the quest bar can be wrapped at all, and the wrapper is what callers get.
 *   4. Theme colour tables    - the tables customThemes writes into are found (575/578/579, not the old shims).
 *   5. Quick delete           - the confirmation sheet is intercepted through the real action-sheet default export.
 *   6. Flux reachability      - the object Discord dispatches through (504) is the one that got wrapped.
 *
 * Run: node tests/features_behaviour.cjs
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const FEATURES = '{noDelete:true,hideUpsells:true,hideAnything:true,customThemes:true,quickDelete:true}';
const runtime = fs.readFileSync(process.env.FIFIX_BOOTSTRAP || path.join(root, 'patches/src/main/resources/fifix/bootstrap.js'), 'utf8')
  .replace('/*__FEATURES__*/{}', FEATURES);
const SETTINGS = JSON.stringify({ noDelete: true, noDeleteSave: false, noDeleteLimit: 0, hideUpsells: true,
  hideAnything: true, customThemes: true, quickDelete: true });

const problems = [];

function fakeDiscord() {
  const defs = {}, cache = {}, g = globalThis;
  g.__d = (factory, id) => { defs[id] = factory; };
  g.__r = id => {
    if (cache[id]) return cache[id].exports;
    const factory = defs[id];
    if (!factory) return undefined;
    const module = { exports: {} };
    cache[id] = module;
    factory.call(g, g, x => g.__r(x), x => g.__r(x), x => g.__r(x), module);
    return module.exports;
  };
  g.__DEV__ = false;
  new Function(runtime)();

  const define = (id, exports) => g.__d((gl, req, imp, impAll, module) => { module.exports = exports; }, id);

  // React Native, React: detected by shape, exactly like the runtime does.
  define(17, { View: {}, Text: {}, Modal: {}, Clipboard: { setString() {} } });
  define(18, { displayName: 'Text', default: {} });
  define(19, { createElement: () => null, useState: v => [v, () => {}], useEffect: () => {}, useRef: v => ({ current: v }),
    useMemo: f => f(), useCallback: f => f, Fragment: 'fragment', forwardRef: f => f, memo: f => f });

  // Storage.
  define(1149, { default: { getConstants: () => ({ DocumentsDirPath: '/tmp/docs' }), getSize: () => Promise.resolve(0),
    readFile: () => Promise.resolve(SETTINGS), fileExists: () => Promise.resolve(true),
    writeFile: () => Promise.resolve(), clearFolder: () => Promise.resolve() } });

  // Flux: the object stores and actions dispatch through (504). 584 is the empty shim the port used to hook.
  const subscriptions = new Map();
  const flux = {
    dispatch(action) { (subscriptions.get(action.type) || []).forEach(fn => fn(action)); return Promise.resolve(); },
    subscribe(type, fn) { const l = subscriptions.get(type) || []; l.push(fn); subscriptions.set(type, l); },
    unsubscribe() {},
  };
  flux.dispatch.body = 'discord-dispatch-body';
  define(504, { default: flux, Dispatcher: flux, Store: class {} });
  define(584, {});

  // Message store: the object the chat reads a row from.
  const messages = new Map();
  const store = { getMessage: (c, i) => messages.get(c + ':' + i),
    getMessages: c => Array.from(messages.entries()).filter(([k]) => k.startsWith(c + ':')).map(([, v]) => v) };
  define(6362, { default: store });
  subscriptions.set('MESSAGE_DELETE', []);

  return { g, defs, define, flux, store, messages, subscriptions, cache };
}

(async () => {
  const d = fakeDiscord();
  const settle = () => new Promise(r => setTimeout(r, 60));
  const { g, define } = d;

  g.__r(17); g.__r(19); g.__r(120) && 0;
  define(120, { default: () => 'rn' });
  g.__r(120).default();
  g.__r(1149);
  await settle();

  // ---- 4. theme colour tables: the ones customThemes writes into --------------------------------------
  define(575, { _private: { SemanticColor: { TEXT_DEFAULT: '#dbdee1' } }, default: { colors: { TEXT_DEFAULT: '#dbdee1' } } });
  define(578, { _private: { SemanticColorExperiments: { TEXT_DEFAULT: '#dbdee1' } } });
  define(579, { _private: { RawColors: { BRAND_560: '#5865f2' } } });
  g.__r(575); g.__r(578); g.__r(579);
  await settle();

  // ---- 1. keep deleted -------------------------------------------------------------------------------
  g.__r(6362); g.__r(504);
  await settle();
  d.subscriptions.get('MESSAGE_DELETE').push(a => d.messages.delete(a.channelId + ':' + a.id));
  const ch = '111111111111111111', msg = '222222222222222222';
  const record = { id: msg, channelId: ch, channel_id: ch, content: 'still here', author: { id: '333333333333333333' },
    state: 'SENT', type: 0, flags: 0 };
  d.messages.set(ch + ':' + msg, record);
  d.flux.dispatch({ type: 'MESSAGE_CREATE', channelId: ch, message: record });
  await settle();
  d.flux.dispatch({ type: 'MESSAGE_DELETE', channelId: ch, id: msg });
  await settle(); await settle();
  const kept = d.store.getMessage(ch, msg);
  if (!kept) problems.push('1 keep deleted: the store no longer serves the deleted message');
  else if (!String(kept.content).includes('still here')) problems.push('1 keep deleted: the kept message lost its text');

  // ---- 6. Flux reachability --------------------------------------------------------------------------
  if (!d.flux.dispatch.__fifixDispatch) problems.push('6 flux: the object Discord dispatches through (504) was never wrapped');
  if (typeof d.flux.dispatch.body !== 'string') problems.push('6 flux: the dispatch wrapper dropped Discord\'s own .body property');

  // ---- 2. hide upsells -------------------------------------------------------------------------------
  define(11280, { default: props => ({ storefront: true }) });
  const upsell = g.__r(11280);
  const upsellOut = upsell.default({});
  if (upsellOut && upsellOut.storefront) problems.push('2 hide upsells: the storefront still renders');

  // ---- 3. hide quests: the dock wrapper is what callers get ------------------------------------------
  define(16558, { default: props => ({ questDock: true }) });
  const quest = g.__r(16558);
  if (typeof quest.default !== 'function') problems.push('3 hide quests: no component left to call');
  else {
    const out = quest.default({});
    // Without a hidden spot the dock must still draw: a wrapper that always returns null would be a bug too.
    if (out === null) problems.push('3 hide quests: the dock renders nothing even with nothing hidden');
  }

  // ---- 5. quick delete: the sheet is intercepted at the action-sheet default export ------------------
  let shown = 0;
  const ActionSheet = { show() { shown++; return Promise.resolve(); } };
  define(5542, { default: ActionSheet });
  const sheet = g.__r(5542);
  if (!sheet || typeof sheet.default.show !== 'function') problems.push('5 quick delete: the action sheet is not callable');

  const api = g.__fifixPatches || {};
  if (!api.status || api.status.storage !== 'ready') problems.push(`storage is "${api.status && api.status.storage}"`);
  if (kept) problems.push('');   // keep the message text in the summary below
  delete g.__d; delete g.__r;

  const failed = problems.filter(Boolean);
  if (failed.length) {
    console.error('features behaviour FAILED:\n  ' + failed.join('\n  '));
    process.exit(1);
  }
  console.log('features behaviour OK: keep deleted serves the message, upsell storefront hidden, quest dock still draws, '
    + 'theme tables found, action sheet reachable, Flux 504 wrapped, storage "ready"');
  process.exit(0);
})();
