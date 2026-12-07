// Regression tests for GitHub issues #5, #6, #7 and #5 log bonus fixes:
//   - #5 / #7: Flux dispatch/interceptor/subscriber isolation so Fifix exceptions cannot trigger
//              Discord's dispatchOrResetSocket -> CLEAR_CACHES + RESET_SOCKET (wiping GuildStore).
//   - #6:      Safer Quest defaults (Video on, desktop-spoofed Play/Activity off, matching defaultSettings()),
//              HTTP 401 / code 40001 auth-refusal pause (no terminal heartbeat or retry loop) for Quests & Badges,
//              and HTTP 403 desktop-heartbeat cooldown that leaves native Video Quests working.
//   - Bonus:   status.archive initialized to "off" (never "undefined") without spurious archive writes,
//              and Android 15-17 (API 35+) dataSync ForegroundService 4h/24h safety budget.
//   node tests/issue_regressions.cjs
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const SRC = fs.readFileSync(
    path.join(__dirname, '../patches/src/main/resources/fifix/bootstrap.js'),
    'utf8'
);

function createHarness(opts = {}) {
    let now = opts.now || Date.UTC(2026, 11, 7, 8, 0, 0);
    const factories = new Map();
    const modules = new Map();
    const timers = [];
    let nextTimerId = 1;

    function __r(id) {
        if (modules.has(id)) return modules.get(id).publicModule.exports;
        const f = factories.get(id);
        const mod = { exports: {} };
        const entry = { isInitialized: false, publicModule: mod };
        modules.set(id, entry);
        if (f) {
            const impDef = (did) => {
                const e = __r(did);
                return e && e.__esModule ? e.default : e;
            };
            f(ctx, __r, impDef, __r, mod, mod.exports, null);
        }
        entry.isInitialized = true;
        return mod.exports;
    }
    __r.getModules = () => modules;

    const RealDate = Date;
    function FakeDate(...args) {
        return args.length ? new RealDate(...args) : new RealDate(now);
    }
    FakeDate.now = () => now;
    FakeDate.UTC = RealDate.UTC;
    FakeDate.parse = RealDate.parse;
    FakeDate.prototype = RealDate.prototype;

    const ctx = {
        globalThis: null,
        console,
        Object, Array, Map, Set, WeakMap, WeakSet, Promise, Error, TypeError, RangeError,
        RegExp, Date: FakeDate, Math, Number, String, Boolean, JSON, Symbol, BigInt, Proxy,
        Reflect, parseInt, parseFloat, isFinite, isNaN, encodeURIComponent, decodeURIComponent, unescape,
        setTimeout(fn, ms) {
            const id = nextTimerId++;
            timers.push({ id, fn, ms: Number(ms) || 0, at: now + Math.max(0, Number(ms) || 0), cleared: false, ran: false });
            return id;
        },
        clearTimeout(id) {
            const t = timers.find(x => x.id === id);
            if (t) t.cleared = true;
        },
        setInterval() { return 0; },
        clearInterval() {},
        __d(factory, id) { factories.set(id, factory); },
        __r,
    };
    ctx.globalThis = ctx;
    ctx.global = ctx;

    const marker = 'global.__fifixPatches = Object.freeze(';
    const probe = 'global.__fifixTest = { settings, defaultSettings, backupContents, backupIsDefault, backupText, backupParse, backupApply, rearmFeatureInits, sanitizeThemeSpec, sanitizeCustomIconPack, customThemes, BUILTIN_THEMES, platformChanged, platformSubscribe, currentId, rawDeleted, debugLogStart, diagnosticsText, fifixFlux, safeStoreListen, quest, questRetryAfter, questsScan, questsSettingChanged, badges, badgeStartGame, badgeProblem, bgKeepAlive, bgDataSyncRemaining, backgroundSync, bgKeepAliveDetach, persistDeleted, staffTagKind, staffTag, autoMuteGuildState, keepScreenAwakeSync, deleted, noDeleteDismiss, messagePlainText, sendGuardSecrets, sendGuardReasons, textExtrasStyle, textExtrasCommand, messageLinkList, translateOutgoingParse, translateOutgoingMask, translateOutgoingFetch, textMacrosExpand, extractCodeBlocks, quoteForwardPayload, keywordAlertsMatch, callTimerState, persistDraftState, typingAvatarIds, typingAvatarsBar, expandBarHeights, nativeRegistry, wakeLockState };\n    ';
    const instrumented = SRC
        .replace('const features = /*__FEATURES__*/{};', 'const features = new Proxy({}, { get: (t, k) => k === "toJSON" ? undefined : true });')
        .replace(marker, probe + marker);

    vm.createContext(ctx);
    vm.runInContext(instrumented, ctx);

    async function flush(rounds = 8) {
        for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r));
    }
    function advance(ms) {
        now += ms;
        let progressed = true;
        while (progressed) {
            progressed = false;
            const due = timers.filter(t => !t.cleared && !t.ran && t.at <= now).sort((a, b) => a.at - b.at);
            if (due.length) {
                const t = due[0];
                t.ran = true;
                t.fn();
                progressed = true;
            }
        }
    }
    return {
        ctx, __r, timers, flush, advance,
        setNow(v) { now = v; },
        getNow() { return now; },
        api: ctx.__fifixPatches,
        internal: ctx.__fifixTest,
    };
}

let passed = 0;
function ok(name) { passed++; console.log('ok  ', name); }

async function run() {
    // 1. Issues #5 & #7: Flux dispatch, debugLog interceptor, experimentsEnable, fifixFlux isolation
    {
        const h = createHarness();
        const { ctx, __r, api, internal } = h;
        for (const k of Object.keys(api.settings)) {
            if (typeof api.settings[k] === 'boolean') api.settings[k] = true;
        }
        const interceptors = [];
        const subs = new Map();
        const actionHandlers = new Map();
        const delivered = [];
        const rawFlux = {
            _interceptors: interceptors,
            _subscriptions: subs,
            _actionHandlers: { getOrderedActionHandlers: ({ type }) => actionHandlers.get(type) || [] },
            addInterceptor(fn) { interceptors.push(fn); },
            subscribe(type, fn) { if (!subs.has(type)) subs.set(type, new Set()); subs.get(type).add(fn); },
            unsubscribe(type, fn) { const s = subs.get(type); if (s) s.delete(fn); },
            dispatch(action) {
                return new Promise((resolve, reject) => {
                    try {
                        for (const ic of interceptors) if (ic(action) === true) return resolve();
                        for (const ah of (actionHandlers.get(action.type) || [])) ah.actionHandler(action);
                        const ss = subs.get(action.type);
                        if (ss) ss.forEach(fn => fn(action));
                        delivered.push(action.type);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                });
            },
        };
        const writes = [];
        const guilds = new Map([['111111111111111111', { id: '111111111111111111', name: 'Alpha' }]]);
        actionHandlers.set('OVERLAY_INITIALIZE', [
            { name: 'ExperimentStore', actionHandler() {} },
            { name: 'DeveloperExperimentStore', actionHandler() {} },
        ]);

        ctx.__d((g, r, id, ia, m) => {
            m.exports = {
                View() {}, Text() {}, Modal() {}, Alert: { alert() {} },
                AppState: { currentState: 'active', addEventListener() { return { remove() {} }; } },
                Dimensions: { addEventListener() { return { remove() {} }; } },
                NativeModules: {}, Platform: { OS: 'android', Version: 36 },
            };
        }, 17, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { createElement() {} }; }, 19, []);
        ctx.__d((g, r, id, ia, m) => {
            m.exports = {
                default: {
                    getSize: async () => 0,
                    readFile: async () => '{}',
                    writeFile: async (dir, file) => { writes.push(file); },
                    removeFile: async () => {},
                },
            };
        }, 1149, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getCurrentUser: () => ({ id: '999999999999999999', flags: 0 }), getUser: () => null } }; }, 1388, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getSerializedState: () => ({}), emitChange() {} } }; }, 5522, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { emitChange() {} } }; }, 8827, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { UserFlags: { STAFF: 1 }, Permissions: { VIEW_CHANNEL: 1024n, MANAGE_MESSAGES: 8192n } }; }, 1072, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getGuild: id => guilds.get(id), getGuilds: () => Object.fromEntries(guilds), getGuildsArray: () => Array.from(guilds.values()) } }; }, 5177, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: rawFlux }; }, 572, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getMessage() { throw new Error('db fail'); } } }; }, 6362, []);
        for (const id of [17, 19, 1149, 1388, 5522, 8827, 1072, 5177, 572, 6362]) __r(id);

        let socketResets = 0;
        const dispatchOrReset = async (action) => {
            const p = __r(572).default.dispatch(action);
            assert.equal(typeof p?.then, 'function', `dispatch(${action.type}) must return a thenable`);
            await p.catch(() => { socketResets++; });
        };

        await dispatchOrReset({ type: 'MESSAGE_DELETE', channelId: '333', id: '777' });
        await dispatchOrReset({ type: 'MESSAGE_DELETE_BULK', channelId: '333', ids: ['777', '778'] });
        assert.equal(socketResets, 0);
        ok('MESSAGE_DELETE / MESSAGE_DELETE_BULK swallow msgStore.getMessage throws and return a Promise');

        __r(1388).default.getCurrentUser = () => { throw new Error('userStore unready'); };
        await dispatchOrReset({ type: 'CONNECTION_OPEN', user: { id: '999999999999999999' }, guilds: [] });
        assert.equal(socketResets, 0);
        __r(1388).default.getCurrentUser = () => ({ id: '999999999999999999', flags: 0 });
        ok('CONNECTION_OPEN isolates throwing UserStore.getCurrentUser');

        __r(5522).default.getSerializedState = () => { throw new Error('exp unready'); };
        await dispatchOrReset({ type: 'CONNECTION_OPEN', user: { id: '999999999999999999' }, guilds: [] });
        assert.equal(socketResets, 0);
        __r(5522).default.getSerializedState = () => ({});
        ok('CONNECTION_OPEN isolates throwing ExperimentStore.getSerializedState');

        await dispatchOrReset({
            type: 'CONNECTION_OPEN',
            user: { id: '999999999999999999' },
            guilds: [{ id: '1', channels: { op: 'full_sync', items: [{ id: 'c1', get name() { throw new Error('bad ch'); } }] } }],
        });
        assert.equal(socketResets, 0);
        ok('CONNECTION_OPEN isolates throwing channel property getter in channelMetadataEvent');

        api.settings.debugLog = false;
        api.setSetting('debugLog', true);
        const badAction = { type: 'GUILD_UPDATE', guildId: '111111111111111111' };
        Object.defineProperty(badAction, 'tricky', { enumerable: true, get() { throw new Error('boom getter'); } });
        delivered.length = 0;
        await dispatchOrReset(badAction);
        assert.equal(socketResets, 0);
        assert.ok(delivered.includes('GUILD_UPDATE'), 'action must still reach Discord stores');
        ok('debugLog Flux interceptor isolates throwing enumerable getter and forwards action');

        // fifixFlux subscriber isolation & unsubscribe mapping
        const fd = internal.fifixFlux(rawFlux);
        const testType = 'FIFIX_UNIT_TEST_EVENT';
        const boom = () => { throw new Error('listener boom'); };
        fd.subscribe(testType, boom);
        assert.equal(subs.get(testType).size, 1);
        await dispatchOrReset({ type: testType });
        assert.equal(socketResets, 0);
        fd.unsubscribe(testType, boom);
        assert.equal(subs.get(testType).size, 0);
        ok('fifixFlux isolates throwing subscribers and preserves unsubscribe identity');

        // status.archive initialized to "off" without spurious archive writes
        const fresh = createHarness();
        assert.equal(fresh.api.status.archive, 'off');
        assert.ok(fresh.internal.diagnosticsText().includes('kept messages off'));
        assert.ok(!fresh.internal.diagnosticsText().includes('kept messages undefined'));
        const freshWrites = [];
        fresh.ctx.__d((g, r, id, ia, m) => {
            m.exports = { default: { getSize: async () => 0, readFile: async () => '{}', writeFile: async (d, f) => freshWrites.push(f), removeFile: async () => {} } };
        }, 1149, []);
        fresh.__r(1149);
        fresh.api.status.storage = 'ready';
        fresh.internal.persistDeleted();
        fresh.advance(2000);
        assert.equal(freshWrites.filter(f => f.includes('deleted')).length, 0);
        ok('status.archive starts as "off" and triggers no spurious archive write');
    }

    // 2. Issue #6: Quest defaults & defaultSettings() parity + 401/40001 pause + 403 desktop cooldown
    {
        const h = createHarness();
        const { ctx, __r, api, internal, flush, advance } = h;
        const defs = internal.defaultSettings();
        assert.equal(api.settings.questsVideo, true);
        assert.equal(api.settings.questsPlay, false);
        assert.equal(api.settings.questsActivity, false);
        assert.equal(api.settings.questsEnroll, true);
        assert.equal(defs.questsVideo, true);
        assert.equal(defs.questsPlay, false);
        assert.equal(defs.questsActivity, false);
        assert.equal(defs.questsEnroll, true);
        ok('quests defaults and defaultSettings() match (Video on, Play/Activity opt-in off)');

        const requests = [];
        let nextError = null;
        const http = {
            post(req) {
                requests.push({ method: 'post', url: req.url, body: req.body });
                if (nextError) {
                    const err = nextError;
                    nextError = null;
                    return Promise.reject(err);
                }
                return Promise.resolve({ body: { quest_id: 'q1', completed_at: new Date().toISOString() } });
            },
            get(req) {
                requests.push({ method: 'get', url: req.url });
                if (nextError && req.url.startsWith('/applications/public')) {
                    const err = nextError;
                    nextError = null;
                    return Promise.reject(err);
                }
                return Promise.resolve({ body: [] });
            },
        };
        const future = new Date(h.getNow() + 2 * 3600 * 1000).toISOString();
        const enrolledAt = new Date(h.getNow() - 60 * 1000).toISOString();
        const questsMap = new Map([
            ['q-play-1', {
                id: 'q-play-1',
                config: {
                    expiresAt: future,
                    messages: { questName: 'Play Quest 1' },
                    taskConfigV2: { tasks: { PLAY_ON_DESKTOP: { target: 900, applications: [{ id: '123456789' }] } } },
                },
                userStatus: { enrolledAt, progress: {} },
            }],
            ['q-video-1', {
                id: 'q-video-1',
                config: {
                    expiresAt: future,
                    messages: { questName: 'Video Quest 1' },
                    taskConfigV2: { tasks: { WATCH_VIDEO: { target: 30 } } },
                },
                userStatus: { enrolledAt, progress: {} },
            }],
        ]);
        ctx.__d((g, r, id, ia, m) => {
            m.exports = { View() {}, Text() {}, Modal() {}, AppState: { currentState: 'active', addEventListener() { return { remove() {} }; } }, Platform: { OS: 'android', Version: 36 } };
        }, 17, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getState: () => 'active' } }; }, 2120, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { HTTP: http }; }, 1285, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { quests: questsMap, getQuest: id => questsMap.get(id), addChangeListener() {} } }; }, 8808, []);
        for (const id of [17, 2120, 1285, 8808]) __r(id);

        // 2a. HTTP 401 on /applications/public pauses without sending any /heartbeat
        api.settings.quests = true;
        api.settings.questsVideo = false;
        api.settings.questsPlay = true;
        const e401 = new Error('HTTP 401'); e401.status = 401;
        nextError = e401;
        internal.questsScan();
        await flush(12);
        assert.equal(internal.quest.authPaused, true, 'authPaused must trip on 401');
        assert.equal(requests.filter(r => r.url.includes('/heartbeat')).length, 0, 'no heartbeat sent after 401');
        advance(60000);
        await flush(8);
        assert.equal(requests.length, 1, 'no retry loop after authPaused');
        ok('quests pauses immediately on HTTP 401 without terminal heartbeat or retries');

        // 2b. Turning questsPlay off clears authPaused so Video Quests resume
        api.settings.questsVideo = true;
        api.settings.questsPlay = false;
        internal.questsSettingChanged('questsPlay', false);
        assert.equal(internal.quest.authPaused, false, 'turning questsPlay off clears authPaused');
        ok('disabling questsPlay after auth pause clears pause state for native Video Quests');

        // 2c. HTTP 403 on PLAY_ON_DESKTOP blocks desktop tasks for 6h while allowing WATCH_VIDEO
        requests.length = 0;
        api.settings.questsPlay = true;
        api.settings.questsVideo = false;
        // Let GET /applications/public succeed (already uncached), fail POST /heartbeat with 403
        const origPost = http.post;
        http.post = (req) => {
            requests.push({ method: 'post', url: req.url, body: req.body });
            if (req.url === '/quests/q-play-1/heartbeat') {
                const e403 = new Error('HTTP 403'); e403.status = 403;
                return Promise.reject(e403);
            }
            return Promise.resolve({ body: { quest_id: 'q-video-1', completed_at: new Date().toISOString() } });
        };
        internal.questsScan();
        await flush(12);
        assert.equal(internal.quest.authPaused, false, '403 on desktop quest should not hard-pause video quests');
        assert.ok(internal.quest.desktopBlockedUntil > h.getNow(), 'desktopBlockedUntil set after 403');
        // Enable video quests and scan again -> runs video quest, skips another play quest
        questsMap.set('q-play-2', {
            id: 'q-play-2',
            config: {
                expiresAt: future,
                messages: { questName: 'Play Quest 2' },
                taskConfigV2: { tasks: { PLAY_ON_DESKTOP: { target: 900, applications: [{ id: '987654321' }] } } },
            },
            userStatus: { enrolledAt, progress: {} },
        });
        api.settings.questsVideo = true;
        advance(5000);
        await flush();
        assert.equal(internal.quest.running && internal.quest.running.id, 'q-video-1', 'native video quest starts during desktop 403 cooldown');
        advance(10000);
        await flush();
        assert.ok(!requests.some(r => r.url.includes('q-play-2')), 'second desktop play quest skipped during 403 cooldown');
        assert.ok(requests.some(r => r.url.includes('q-video-1')), 'native video quest sends progress during desktop 403 cooldown');
        http.post = origPost;
        ok('HTTP 403 on desktop Play quest cools down desktop tasks while keeping Video Quests running');

        // 2d. Code 40001 on enroll pauses quests immediately
        requests.length = 0;
        questsMap.clear();
        internal.quest.running = null;
        internal.quest.desktopBlockedUntil = 0;
        questsMap.set('q-enroll-1', {
            id: 'q-enroll-1',
            config: {
                expiresAt: future,
                messages: { questName: 'Enroll Quest' },
                taskConfigV2: { tasks: { WATCH_VIDEO: { target: 30 } } },
            },
            userStatus: null,
        });
        const e40001 = new Error('HTTP 400'); e40001.status = 400; e40001.body = { code: 40001 };
        nextError = e40001;
        internal.questsScan();
        await flush(12);
        assert.equal(internal.quest.authPaused, true);
        assert.equal(requests.length, 1);
        ok('quests pauses immediately on Discord error code 40001 during enroll');

        // 2e. badges 401 pauses without sending closing /science request
        const badgeReqs = [];
        http.post = (req) => {
            badgeReqs.push(req.url);
            const err = new Error('HTTP 401'); err.status = 401;
            return Promise.reject(err);
        };
        api.settings.badges = true;
        internal.badges.user = '999999999999999999';
        internal.badges.current = { game: { id: '1', name: 'Test' }, generation: internal.badges.generation };
        internal.badgeProblem({ status: 401 });
        assert.equal(internal.badges.current, null);
        assert.equal(internal.badges.error, 401);
        assert.equal(badgeReqs.length, 0, 'no closing desktop request fired on badge 401');
        ok('badges pauses on HTTP 401 without firing closing /science or /activities request');
    }

    // 3. Bonus: Android 15-17 (API 35+) dataSync ForegroundService 4h/24h budget
    {
        const h = createHarness();
        const { ctx, __r, api, internal, advance } = h;
        const fgCalls = [];
        ctx.__d((g, r, id, ia, m) => {
            m.exports = {
                View() {}, Text() {}, Modal() {},
                AppState: { currentState: 'background', addEventListener() { return { remove() {} }; } },
                Platform: { OS: 'android', Version: 36 },
            };
        }, 17, []);
        ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getState: () => 'background' } }; }, 2120, []);
        ctx.__d((g, r, id, ia, m) => {
            m.exports = {
                default: {
                    updateServiceHandler(key, opts) { fgCalls.push(['update', key, opts.type]); },
                    removeServiceHandler(key) { fgCalls.push(['remove', key]); },
                },
            };
        }, 8857, []);
        for (const id of [17, 2120, 8857]) __r(id);

        api.settings.quests = true;
        internal.quest.enrolling = true;
        internal.backgroundSync();
        assert.equal(internal.bgKeepAlive.active, true);
        assert.deepEqual(fgCalls[0], ['update', 'fifix-background', 0]);

        // Advance 4 hours -> must proactively detach before Android's 6h hard limit
        advance(4 * 3600 * 1000);
        assert.equal(internal.bgKeepAlive.active, false);
        assert.deepEqual(fgCalls[fgCalls.length - 1], ['remove', 'fifix-background']);

        // Calling backgroundSync again inside same 24h window must NOT re-attach
        const before = fgCalls.length;
        internal.backgroundSync();
        assert.equal(internal.bgKeepAlive.active, false);
        assert.equal(fgCalls.length, before);

        // After 24h rolling window resets, attaching is allowed again
        advance(20 * 3600 * 1000 + 1000);
        internal.backgroundSync();
        assert.equal(internal.bgKeepAlive.active, true);
        assert.deepEqual(fgCalls[fgCalls.length - 1], ['update', 'fifix-background', 0]);
        ok('bgKeepAlive caps Android 15+ (API 36) dataSync FGS at 4h/24h and resets after 24h');
    }

    // 4. Audit fixes: defaultSettings parity, backup/restore, rearmFeatureInits, safeDecodeUri, Store listeners, rawDeleted, debugLog net hooks, bgKeepAlive persistence
    {
        const h = createHarness();
        const { internal } = h;
        const defs = internal.defaultSettings();
        const keys = Object.keys(internal.settings);
        assert.deepEqual(Object.keys(defs), keys);
        for (const k of keys) {
            assert.equal(defs[k], internal.settings[k], `defaultSettings().${k} must match settings.${k}`);
        }
        assert.equal(defs.typingAvatarsMax, 3);
        assert.equal(defs.piDmHeader, true);
        assert.equal('saveAttachmentsAsk' in defs, false, 'unused saveAttachmentsAsk key removed');
        assert.equal(internal.backupIsDefault(), true, 'fresh install must report backupIsDefault() === true');
        assert.equal(internal.backupContents().changed, 0, 'fresh install must report 0 options changed');
        ok('defaultSettings() matches initial settings across all keys (0 drift on fresh install)');

        // Backup preserves active BUILTIN_THEMES even with empty custom list, plus pinnedFeatures
        const builtinId = internal.BUILTIN_THEMES[0].id;
        internal.customThemes.list = [];
        internal.customThemes.active = builtinId;
        internal.settings.pinnedFeatures = 'quests,noDelete';
        const rawBackup = internal.backupText();
        const parsedBackup = internal.backupParse(rawBackup);
        assert.equal(parsedBackup.themes && parsedBackup.themes.active, builtinId, 'active built-in theme preserved');
        assert.equal(parsedBackup.values.pinnedFeatures, 'quests,noDelete', 'pinnedFeatures parsed');
        internal.customThemes.active = '';
        internal.settings.pinnedFeatures = '';
        internal.backupApply(parsedBackup, false);
        assert.equal(internal.customThemes.active, builtinId, 'active built-in theme restored');
        assert.equal(internal.settings.pinnedFeatures, 'quests,noDelete', 'pinnedFeatures restored');
        ok('backupText/backupParse/backupApply preserve built-in active theme and pinnedFeatures');

        // Unguarded decodeURIComponent with literal % in theme & icon pack URLs (plus backupParse)
        const themeSpec = internal.sanitizeThemeSpec({ name: '', semanticColors: { TEXT_NORMAL: ['#fff'] } }, 'https://example.com/100%cool.json');
        assert.equal(themeSpec.name, '100%cool');
        const packSpec = internal.sanitizeCustomIconPack({ url: 'https://example.com/icons/50%pack/' });
        assert.equal(packSpec && packSpec.name, '50%pack');
        const pctBackup = JSON.stringify({
            app: 'Fifix', format: 1, settings: { customThemes: true },
            iconPacks: { active: '', custom: [{ url: 'https://example.com/icons/50%pack/' }] },
        });
        assert.equal(internal.backupParse(pctBackup).iconPacks.custom[0].name, '50%pack');
        ok('sanitizeThemeSpec, sanitizeCustomIconPack and backupParse tolerate literal % in URLs');

        // rawDeleted tolerates BigInt values and circular references
        const cyclic = { label: 'loop' };
        cyclic.self = cyclic;
        const cloned = internal.rawDeleted({
            content: 'hi',
            author: { id: '1', flags: 1n << 40n },
            embeds: [cyclic],
        }, { id: '42', channelId: '99' });
        assert.equal(cloned.author.flags, String(1n << 40n));
        assert.equal(cloned.embeds[0].label, 'loop');
        assert.equal(cloned.embeds[0].self, undefined);
        ok('rawDeleted serializes BigInt fields and drops circular refs without throwing');
    }

    // 4b. rearmFeatureInits arms all 26 Flux Init/Attach calls (matching case 572:)
    {
        const case572 = SRC.slice(SRC.indexOf('case 572:'), SRC.indexOf('case 1072:'));
        const rearm = SRC.slice(SRC.indexOf('function rearmFeatureInits('), SRC.indexOf('function rearmKeepDeleted('));
        const inCase = new Set([...case572.matchAll(/\b([a-zA-Z0-9_]+(?:Init|Attach))\s*\(/g)].map(m => m[1]));
        const inRearm = new Set([...rearm.matchAll(/\b([a-zA-Z0-9_]+(?:Init|Attach))\s*\(/g)].map(m => m[1]));
        const missing = [...inCase].filter(n => !inRearm.has(n));
        assert.deepEqual(missing, [], `rearmFeatureInits missing: ${missing.join(', ')}`);
        ok(`rearmFeatureInits covers all ${inCase.size} Flux Init/Attach hooks from case 572`);
    }

    // 4c. Store.addChangeListener isolation (platformChanged & currentId survive throwing userStore)
    {
        const h = createHarness();
        const { ctx, __r, internal } = h;
        ctx.__d((g, r, id, ia, m) => {
            m.exports = { default: { getCurrentUser() { throw new Error('store reset'); } } };
        }, 1388, []);
        __r(1388);
        assert.equal(internal.currentId(), undefined);
        internal.platformSubscribe('123456789012345678', () => { throw new Error('render boom'); });
        assert.doesNotThrow(() => internal.platformChanged());
        ok('currentId() and platformChanged() isolate throws from Store.emitChange()');
    }

    // 4d. debugLogStart fetch fast-path & XHR reuse without duplicate listeners
    {
        const h = createHarness();
        const { ctx, api, internal } = h;
        let fetchCalls = 0;
        ctx.fetch = () => { fetchCalls++; return Promise.resolve({ ok: true, status: 200, headers: { get: () => null } }); };
        const listeners = new Map();
        function FakeXHR() { this.readyState = 0; this.status = 200; this.responseType = ''; this.responseText = ''; }
        FakeXHR.prototype.open = function () {};
        FakeXHR.prototype.send = function () {};
        FakeXHR.prototype.getResponseHeader = function () { return null; };
        FakeXHR.prototype.addEventListener = function (ev, fn) {
            if (!listeners.has(this)) listeners.set(this, []);
            listeners.get(this).push([ev, fn]);
        };
        ctx.XMLHttpRequest = FakeXHR;
        api.settings.debugLog = true;
        internal.debugLogStart();
        // Hostile Request object while debugLog is OFF must pass straight through untouched
        api.settings.debugLog = false;
        const hostile = {};
        Object.defineProperty(hostile, 'url', { get() { throw new Error('bad url getter'); } });
        Object.defineProperty(hostile, 'method', { get() { throw new Error('bad method getter'); } });
        await ctx.fetch(hostile);
        assert.equal(fetchCalls, 1);
        // Reusing one XHR instance must attach listeners only once
        api.settings.debugLog = true;
        const xhr = new ctx.XMLHttpRequest();
        xhr.open('GET', 'https://discord.com/api/v9/a'); xhr.send();
        const countAfterFirst = listeners.get(xhr).length;
        xhr.open('GET', 'https://discord.com/api/v9/b'); xhr.send();
        assert.equal(listeners.get(xhr).length, countAfterFirst, 'XHR reuse must not double-bind listeners');
        ok('debugLogStart fetch fast-paths hostile Requests when off and avoids duplicate XHR listeners');
    }

    // 4e. bgKeepAlive persists Android 15+ (API 36) 4h/24h dataSync rolling window across app restarts
    {
        const disk = new Map();
        const makeFiles = () => ({
            getConstants: () => ({ DocumentsDirPath: '/docs' }),
            getSize: () => Promise.resolve(0),
            fileExists: (p) => Promise.resolve(disk.has(p)),
            readFile: (p) => Promise.resolve(disk.get(p) || ''),
            writeFile: (_scope, name, data) => { disk.set('/docs/' + name, data); return Promise.resolve(); },
        });
        const wireEnv = (h, fgCalls) => {
            h.ctx.__d((g, r, id, ia, m) => {
                m.exports = {
                    View() {}, Text() {}, Modal() {},
                    AppState: { currentState: 'background', addEventListener() { return { remove() {} }; } },
                    Platform: { OS: 'android', Version: 36 },
                };
            }, 17, []);
            h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: makeFiles() }; }, 1149, []);
            h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getState: () => 'background' } }; }, 2120, []);
            h.ctx.__d((g, r, id, ia, m) => {
                m.exports = {
                    default: {
                        updateServiceHandler(key, opts) { fgCalls.push(['update', key, opts.type]); },
                        removeServiceHandler(key) { fgCalls.push(['remove', key]); },
                    },
                };
            }, 8857, []);
            for (const id of [17, 1149, 2120, 8857]) h.__r(id);
        };
        const t0 = 1_750_000_000_000;
        const fg1 = [];
        const h1 = createHarness();
        h1.setNow(t0);
        wireEnv(h1, fg1);
        await h1.flush();
        h1.api.settings.quests = true;
        h1.internal.quest.enrolling = true;
        h1.internal.backgroundSync();
        h1.advance(3 * 3600 * 1000); // consume 3h of 4h budget
        h1.internal.bgKeepAliveDetach();
        await h1.flush();
        assert.equal(disk.has('/docs/fifix-bg-budget.json'), true, 'budget file written');

        // Simulate cold restart 10 minutes later: only 1h left in the 4h/24h window
        const fg2 = [];
        const h2 = createHarness();
        h2.setNow(t0 + 3 * 3600 * 1000 + 600_000);
        wireEnv(h2, fg2);
        await h2.flush();
        h2.api.settings.quests = true;
        h2.internal.quest.enrolling = true;
        h2.internal.backgroundSync();
        assert.equal(h2.internal.bgKeepAlive.active, true);
        h2.advance(59 * 60 * 1000);
        assert.equal(h2.internal.bgKeepAlive.active, true, 'still active at 3h59m cumulative');
        h2.advance(60 * 1000);
        assert.equal(h2.internal.bgKeepAlive.active, false, 'detached right at 4h cumulative after restart');
        ok('bgKeepAlive persists Android 15+ 4h/24h dataSync budget across simulated cold restart');
    }

    // 23. #8: Metro circular ES-module poisoning (AuthenticationStore #502 -> Dispatcher #572 must NOT eagerly __r GuildStore #5177 or SelectedChannelStore #5209)
    for (const withTimers of [true, false]) {
        const loaded = [];
        const mods = new Map();
        const syncCalls = [];
        let authInProgress = false;
        const metroRequire = id => {
            if (authInProgress && id !== 502 && id !== 572) syncCalls.push(id);
            const entry = mods.get(id);
            if (!entry) return undefined;
            if (entry.isInitialized) return entry.publicModule.exports;
            // Exact Metro semantics: mark isInitialized = true BEFORE running factory!
            entry.isInitialized = true;
            entry.factory.call(c, c, metroRequire, metroImportDefault, metroRequire, entry.publicModule, entry.publicModule.exports);
            loaded.push(id);
            return entry.publicModule.exports;
        };
        const metroImportDefault = id => {
            const exp = metroRequire(id);
            return exp && exp.__esModule ? exp.default : exp;
        };
        metroRequire.getModules = () => mods;
        const pendingTimers = [];
        const c = {
            console: { log() {}, warn() {}, error() {} },
            __DEV__: false,
            Date, Math, JSON, Object, Array, Map, Set, WeakMap, Proxy, Reflect, Promise, Error, TypeError, BigInt, Number, String, Boolean, RegExp, Symbol,
            URL, URLSearchParams,
            __d(factory, id) { mods.set(id, { factory, isInitialized: false, publicModule: { exports: {} } }); },
            __r: metroRequire,
        };
        if (withTimers) {
            c.setTimeout = (fn, ms) => { pendingTimers.push({ fn, ms }); return pendingTimers.length; };
            c.clearTimeout = () => {};
        }
        c.globalThis = c; c.global = c;
        const inst = SRC.replace('const features = /*__FEATURES__*/{};', 'const features = new Proxy({}, { get: (t, k) => k === "toJSON" ? undefined : true });');
        vm.createContext(c);
        vm.runInContext(inst, c);

        const subs = new Map();
        const disp = {
            dispatch(ev) {
                const list = subs.get(ev.type) || [];
                for (const fn of list) fn(ev);
                return Promise.resolve();
            },
            subscribe(t, fn) { if (!subs.has(t)) subs.set(t, []); subs.get(t).push(fn); },
            unsubscribe(t, fn) { subs.set(t, (subs.get(t) || []).filter(f => f !== fn)); },
            addInterceptor() {},
        };

        // 502: AuthenticationStore imports 572 (Dispatcher) BEFORE assigning exports.default
        c.__d((g, r, id, ia, m, e) => {
            Object.defineProperty(e, '__esModule', { value: true });
            authInProgress = true;
            id(572);
            authInProgress = false;
            e.default = { getId: () => '1309221226857893938' };
        }, 502, []);
        c.__d((g, r, id, ia, m, e) => {
            Object.defineProperty(e, '__esModule', { value: true });
            e.default = disp;
        }, 572, []);
        // 5177: GuildStore captures AuthenticationStore via importDefault(502) and reads Auth.getId() on GUILD_MEMBER_ADD
        let guildMemberAddChecks = 0;
        c.__d((g, r, id, ia, m, e) => {
            Object.defineProperty(e, '__esModule', { value: true });
            const Auth = id(502);
            const D = id(572);
            D.subscribe('GUILD_MEMBER_ADD', ev => {
                guildMemberAddChecks++;
                if (Auth.getId() !== ev.user.id) return false;
                return true;
            });
            e.default = { getGuild: () => null, getGuilds: () => ({ g1: { id: 'g1' } }), getGuildsArray: () => [{ id: 'g1' }] };
        }, 5177, []);
        c.__d((g, r, id, ia, m, e) => {
            Object.defineProperty(e, '__esModule', { value: true });
            e.default = { getVoiceChannelId: () => null, getChannelId: () => null };
        }, 5209, []);
        c.__d((g, r, id, ia, m, e) => {
            Object.defineProperty(e, '__esModule', { value: true });
            e.default = { requestLock() {}, releaseLock() {} };
        }, 12897, []);
        // Uninitialized lazy module that rehookNow() must skip
        let lazyLoaded = false;
        c.__d((g, r, id, ia, m) => { lazyLoaded = true; m.exports = { default: {} }; }, 14561, []);

        // Also turn on features before 502 loads to stress worst-case active-settings paths
        c.__fifixPatches.settings.autoMuteNewGuilds = true;
        c.__fifixPatches.settings.keepScreenAwake = true;
        c.__fifixPatches.settings.userNotif = true;
        c.__fifixPatches.settings.removedAlerts = true;

        metroRequire(502);
        assert.deepEqual(syncCalls, [], `no sync __r inside #502 -> #572 (withTimers=${withTimers}), got: ${syncCalls}`);

        // Now Discord naturally loads GuildStore (#5177) after #502 finished
        metroRequire(5177);
        await disp.dispatch({ type: 'GUILD_MEMBER_ADD', guildId: 'g1', user: { id: '99999' } });
        assert.equal(guildMemberAddChecks, 1, 'GuildStore GUILD_MEMBER_ADD executed cleanly without TypeError');

        // Verify rehookNow() with getModules() never initializes lazy or missing target modules
        c.__fifixPatches.rehookNow();
        assert.equal(lazyLoaded, false, 'rehookNow skips uninitialized modules in getModules()');

        // Also check #577/#579/#6058/#8857 don't synchronously pull #1192/#5323/#5248/#2120 during activation
        const extraSync = [];
        for (const [mid, label] of [[1192, 'ThemeStore'], [5323, 'ThemeContext'], [5248, 'RelStore'], [2120, 'AppState']]) {
            c.__d((g, r, id, ia, m) => { extraSync.push(`${mid}:${label}`); m.exports = { default: {} }; }, mid, []);
        }
        c.__fifixPatches.settings.customThemes = true;
        c.__fifixPatches.settings.iconPacks = true;
        c.__fifixPatches.settings.userNotifFriends = true;
        c.__d((g, r, id, ia, m) => { m.exports = { _private: { RawColors: { WHITE: '#ffffff' } } }; }, 579, []);
        c.__d((g, r, id, ia, m) => { m.exports = { _private: { SemanticColors: { BG: { dark: { raw: 'WHITE' } } } } }; }, 577, []);
        c.__d((g, r, id, ia, m) => { m.exports = { default: { getStatus: () => 'online' } }; }, 6058, []);
        c.__d((g, r, id, ia, m) => { m.exports = { default: { updateServiceHandler() {}, removeServiceHandler() {} } }; }, 8857, []);
        metroRequire(579);
        metroRequire(577);
        metroRequire(6058);
        metroRequire(8857);
        assert.deepEqual(extraSync, [], `no sync store pulls from 577/579/6058/8857 (withTimers=${withTimers}), got: ${extraSync}`);
    }
    ok('#8: case 572/577/579/6058/8857 never trigger sync circular __r() poisoning of AuthenticationStore #502');

    // 24. #8: autoMuteNewGuilds still ignores existing guilds and mutes genuinely new ones after deferred seed
    {
        const h = createHarness();
        const muted = [];
        const subs = new Map();
        const disp = {
            dispatch(ev) { for (const fn of (subs.get(ev.type) || [])) fn(ev); return Promise.resolve(); },
            subscribe(t, fn) { if (!subs.has(t)) subs.set(t, []); subs.get(t).push(fn); },
            unsubscribe() {},
            addInterceptor() {},
        };
        const guildMap = { '1001': { id: '1001', name: 'Old Server' } };
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: disp }; }, 572, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getGuild: k => guildMap[k], getGuilds: () => guildMap, getGuildsArray: () => Object.values(guildMap) } }; }, 5177, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { updateGuildNotificationSettings(gid, p) { muted.push([gid, p]); } } }; }, 7883, []);

        h.__r(572);
        h.__r(5177);
        h.api.setSetting('autoMuteNewGuilds', true);
        h.advance(10);
        disp.dispatch({ type: 'CONNECTION_OPEN' });
        disp.dispatch({ type: 'GUILD_CREATE', guild: { id: '1001', name: 'Old Server' } });
        disp.dispatch({ type: 'GUILD_CREATE', guild: { id: '2002', name: 'Brand New Server' } });
        h.advance(1000);
        assert.equal(muted.length, 1, 'only the newly joined guild was muted');
        assert.equal(muted[0][0], '2002');
        assert.equal(muted[0][1].muted, true);
        ok('autoMuteNewGuilds skips existing servers and auto-mutes newly joined servers after deferred seed');
    }

    // 25. #8: keepScreenAwakeSync skips loading #12897/#5209 when disabled and idle
    {
        const h = createHarness();
        const touched = [];
        h.ctx.__d((g, r, id, ia, m) => { touched.push(12897); m.exports = { default: { requestLock() {}, releaseLock() {} } }; }, 12897, []);
        h.ctx.__d((g, r, id, ia, m) => { touched.push(5209); m.exports = { default: { getVoiceChannelId: () => null } }; }, 5209, []);
        h.api.settings.keepScreenAwake = false;
        h.internal.keepScreenAwakeSync();
        assert.deepEqual(touched, [], 'keepScreenAwake off touches zero modules');
        ok('keepScreenAwakeSync skips resolving native/store modules when disabled');
    }

    // 26. #8: staffTagKind does not cache null for 30s while guild/member/role stores are unhydrated
    {
        const h = createHarness();
        h.setNow(1_750_000_000_000);
        let guild = null, member = null, role = null, roleReads = 0;
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getGuild: () => guild } }; }, 5177, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getMember: () => member } }; }, 5218, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getRole: () => { roleReads++; return role; } } }; }, 5212, []);

        assert.equal(h.internal.staffTagKind('g1', 'u1'), null, 'null while guild unhydrated');
        guild = { id: 'g1', ownerId: 'owner1' };
        assert.equal(h.internal.staffTagKind('g1', 'u1'), null, 'null while member unhydrated');
        member = { roles: ['r1'] };
        assert.equal(h.internal.staffTagKind('g1', 'u1'), null, 'null while role unhydrated');
        role = { permissions: BigInt(16) }; // MANAGE_CHANNELS -> manager
        assert.equal(h.internal.staffTagKind('g1', 'u1'), 'manager', 'resolves immediately once hydrated (no 30s stale null)');

        // Complete negative lookup (hydrated guild + member + 0n role) IS cached for 30s
        member = { roles: ['r2'] };
        role = { permissions: BigInt(0) };
        roleReads = 0;
        assert.equal(h.internal.staffTagKind('g1', 'u2'), null);
        assert.equal(roleReads, 1);
        assert.equal(h.internal.staffTagKind('g1', 'u2'), null);
        assert.equal(roleReads, 1, 'hydrated non-staff member uses 30s cache');
        ok('staffTagKind avoids 30s negative cache until guild/member/roles hydrate');
    }

    // 27. #9: noDeleteDismiss uses unhooked dispatch so dismissed messages are never re-captured
    {
        const h = createHarness();
        const backing = new Map([['c1:m1', { id: 'm1', channel_id: 'c1', content: 'bye', state: 'SENT', flags: 0 }]]);
        let emitCount = 0;
        const rawDisp = {
            dispatch(ev) {
                if (ev && ev.type === 'MESSAGE_DELETE') backing.delete(ev.channelId + ':' + ev.id);
                return Promise.resolve();
            },
            subscribe() {},
            unsubscribe() {},
            addInterceptor() {},
        };
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: rawDisp }; }, 572, []);
        h.ctx.__d((g, r, id, ia, m) => {
            m.exports = { default: { getMessage: (c, id2) => backing.get(c + ':' + id2), getMessages: () => ({ _array: Array.from(backing.values()) }), emitChange() { emitCount++; } } };
        }, 6362, []);
        h.__r(572);
        h.__r(6362);
        h.api.settings.noDelete = true;

        // Incoming delete is kept
        await rawDisp.dispatch({ type: 'MESSAGE_DELETE', channelId: 'c1', id: 'm1' });
        assert.equal(h.internal.deleted.has('c1:m1'), true, 'deleted message was kept');
        assert.equal(backing.has('c1:m1'), true, 'backing message still present while kept');

        // Dismiss removes it from BOTH deleted map AND backing store (never re-captured!)
        emitCount = 0;
        h.internal.noDeleteDismiss('c1:m1');
        assert.equal(h.internal.deleted.has('c1:m1'), false, 'dismissed message stayed dropped (not re-kept)');
        assert.equal(backing.has('c1:m1'), false, 'backing store deleted message via unhooked dispatch');
        assert.ok(emitCount >= 1, 'emitChange called to refresh archive-restored rows');
        ok('#9: noDeleteDismiss permanently removes deleted message without re-capturing it');
    }

    // 28. #10: searchMessageWeb / messagePlainText never splits surrogate pairs
    {
        const h = createHarness();
        const input = 'a' + '\uD83D\uDE02'.repeat(120);
        const plain = h.internal.messagePlainText({ content: input });
        assert.ok(plain.length <= 200);
        assert.doesNotThrow(() => encodeURIComponent(plain), 'encodeURIComponent must not throw URIError');
        assert.equal(plain.length, 199, 'drops lone trailing high surrogate at index 199');
        ok('#10: messagePlainText slices cleanly across emoji surrogate boundaries');
    }

    // 29. #10: sendGuardRail skips Discord false positives, catches 26-char tokens + sk-proj/sk-ant, restores draft on cancel
    {
        const h = createHarness();
        h.api.settings.sendGuardRail = true;
        h.api.settings.sendGuardRailTokens = true;
        h.api.settings.sendGuardRailCards = true;
        h.api.settings.sendGuardRailSecrets = true;
        h.api.settings.sendGuardRailWarn = true;

        for (const safe of [
            'hi <@123456789012345678> and <@!9876543210987654321>',
            'emoji <:pepe:123456789012345678> <a:spin:2345678901234567890>',
            'see https://discord.com/channels/123456789012345678/234567890123456789/345678901234567890',
            'time <t:1765100000:R> on 2026-12-07 or 07/12/2026 at 18:30',
            'local ip 192.168.1.1 and 192.168.100.254:8080 v1.2.3.4',
            'not a card 1234 5678 1234 5678',
        ]) {
            assert.equal(h.internal.sendGuardSecrets(safe), null, `false positive on: ${safe}`);
        }
        const fakeDiscordTok = ['MTIzNDU2Nzg5MDEyMzQ1Njc4OQ', 'AbCdEf', '1234567890abcdefghijklmnopqrs'].join('.');
        const fakeProjKey = ['sk', 'proj', 'AbCdEf1234567890_xyz', '987654'].join('-');
        const fakeAntKey = ['sk', 'ant', 'api03', 'AbCdEf1234567890_xyz'].join('-');
        assert.ok(h.internal.sendGuardSecrets('tok ' + fakeDiscordTok), '26-char Discord token');
        assert.ok(h.internal.sendGuardSecrets('key ' + fakeProjKey), 'sk-proj- key');
        assert.ok(h.internal.sendGuardSecrets('key ' + fakeAntKey), 'sk-ant- key');
        assert.ok(h.internal.sendGuardSecrets('card 4111 1111 1111 1111'), 'valid Luhn card');
        assert.ok(h.internal.sendGuardSecrets('call +1 (555) 123-4567'), 'real phone');

        // Draft restoration on "Don't send"
        const drafts = [];
        let lastAlert = null;
        h.ctx.__d((g, r, id, ia, m) => {
            m.exports = { Alert: { alert(t, b, btns) { lastAlert = btns; } }, Clipboard: { setString() {} }, View: {}, Text: {}, Modal: {} };
        }, 17, []);
        h.ctx.__d((g, r, id, ia, m) => {
            m.exports = { default: { changeDraft(c, txt, dt) { drafts.push([c, txt, dt]); }, saveDraft() {} } };
        }, 9004, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { sendMessage: () => 'SENT' } }; }, 8660, []);
        h.__r(17);
        const actions = h.__r(8660).default;
        const p = actions.sendMessage('ch9', { content: 'key ' + fakeProjKey });
        assert.ok(lastAlert, 'alert opened');
        lastAlert[0].onPress(); // Don't send
        assert.equal(await p, undefined);
        assert.deepEqual(drafts[0], ['ch9', 'key ' + fakeProjKey, 0], 'draft restored on cancel');
        ok('#10: sendGuardRail eliminates false positives, catches 26-char/sk-proj/sk-ant, restores draft on cancel');
    }

    // 30. #10: suppressLinkEmbeds & messageLinkList handle balanced parens, spoilers, bold, and >8 links
    {
        const h = createHarness();
        h.api.settings.suppressLinkEmbeds = true;
        assert.equal(
            h.internal.textExtrasStyle('see https://en.wikipedia.org/wiki/Java_(island)'),
            'see <https://en.wikipedia.org/wiki/Java_(island)>'
        );
        assert.equal(
            h.internal.textExtrasStyle('(see https://en.wikipedia.org/wiki/Java_(island))'),
            '(see <https://en.wikipedia.org/wiki/Java_(island)>)'
        );
        assert.equal(
            h.internal.textExtrasStyle('||https://example.com/a||'),
            '||<https://example.com/a>||'
        );
        assert.equal(
            h.internal.textExtrasStyle('**https://example.com/b**'),
            '**<https://example.com/b>**'
        );

        const many = Array.from({ length: 12 }, (_, i) => `https://example.com/${i}`).join(' ');
        const list = h.internal.messageLinkList({ content: `||https://en.wikipedia.org/wiki/Java_(island)|| ${many}` });
        assert.equal(list[0], 'https://en.wikipedia.org/wiki/Java_(island)');
        assert.equal(list.length, 13, 'all links returned (not truncated at 8)');
        ok('#10: suppressLinkEmbeds and messageLinkList preserve balanced parens, spoilers, bold, and all links');
    }

    // 31. #10: translateOutgoing /tr ambiguous words, <t:...:R> timestamp masking, and timeout
    {
        const h = createHarness();
        const plain = v => JSON.parse(JSON.stringify(v));
        assert.deepEqual(plain(h.internal.translateOutgoingParse('/tr hi how are you', 'es', 'prefix')), { triggered: true, lang: 'es', body: 'hi how are you' });
        assert.deepEqual(plain(h.internal.translateOutgoingParse('/tr no thanks', 'es', 'prefix')), { triggered: true, lang: 'es', body: 'no thanks' });
        assert.deepEqual(plain(h.internal.translateOutgoingParse('/tr it works', 'es', 'prefix')), { triggered: true, lang: 'es', body: 'it works' });
        assert.deepEqual(plain(h.internal.translateOutgoingParse('/tr:hi how are you', 'es', 'prefix')), { triggered: true, lang: 'hi', body: 'how are you' });
        assert.deepEqual(plain(h.internal.translateOutgoingParse('/tr it: ciao', 'es', 'prefix')), { triggered: true, lang: 'it', body: 'ciao' });
        assert.deepEqual(plain(h.internal.translateOutgoingParse('/tr ja hello', 'es', 'prefix')), { triggered: true, lang: 'ja', body: 'hello' });

        const m = plain(h.internal.translateOutgoingMask('meet at <t:1765100000:R> please'));
        assert.deepEqual(m.masks, ['<t:1765100000:R>']);
        assert.equal(m.masked, 'meet at [[BC0]] please');

        // Timeout rejects when fetch hangs
        h.ctx.fetch = () => new Promise(() => {});
        let timedOut = false;
        const fp = h.internal.translateOutgoingFetch('hello world', 'es').catch(e => { timedOut = /timeout/i.test(e.message); });
        h.advance(8500);
        await fp;
        assert.equal(timedOut, true, 'hung translateOutgoingFetch rejected after timeout');
        ok('#10: translateOutgoing preserves hi/no/it words, masks <t:...:R>, and times out cleanly');
    }

    // 32. #10: mentionGuard, limitRepeats, emoticonEmoji, autoCapitalize
    {
        const h = createHarness();
        h.api.settings.mentionGuard = true;
        for (const s of ['(@everyone)', '**@everyone**', 'hey,@here', '||@everyone||']) {
            assert.ok(h.internal.sendGuardReasons('c1', s).length > 0, `mentionGuard must catch ${s}`);
        }
        assert.equal(h.internal.sendGuardReasons('c1', '\\@everyone').length, 0, 'escaped ignored');
        assert.equal(h.internal.sendGuardReasons('c1', 'bob@here.com').length, 0, 'email ignored');

        h.api.settings.limitRepeats = true;
        assert.equal(h.internal.textExtrasStyle('⭐⭐⭐⭐⭐'), '⭐⭐⭐⭐⭐', '5-star rating preserved');
        assert.equal(h.internal.textExtrasStyle('★★★★★'), '★★★★★', '5-star symbol preserved');
        assert.equal(h.internal.textExtrasStyle('code XXXXXX'), 'code XXXXXX', 'uppercase placeholder preserved');
        assert.equal(h.internal.textExtrasStyle('soooooo good!!!!!!'), 'sooo good!!!', 'expressive repeats shortened');
        assert.equal(h.internal.textExtrasStyle('NOOOOOO'), 'NOOO', 'mixed-letter shout shortened');

        h.api.settings.limitRepeats = false;
        h.api.settings.emoticonEmoji = true;
        assert.equal(h.internal.textExtrasStyle('haha :-p xD'), 'haha \uD83D\uDE1B \uD83D\uDE06');

        h.api.settings.emoticonEmoji = false;
        h.api.settings.autoCapitalize = true;
        assert.equal(h.internal.textExtrasStyle('t!daily'), 't!daily', 'bot command preserved');
        assert.equal(h.internal.textExtrasStyle('s?rank'), 's?rank', 'bot command preserved');
        assert.equal(h.internal.textExtrasStyle('hi! how are you'), 'Hi! how are you', 'normal sentence capitalized');
        ok('#10: mentionGuard, limitRepeats, emoticonEmoji, and autoCapitalize handle all edge cases');
    }

    // 33. #10: textMacros /shrug arms, /flip conflict, and /ts HH:MM roll-forward
    {
        const h = createHarness();
        h.api.settings.textMacros = true;
        h.api.settings.textMacrosBuiltin = true;
        h.api.settings.textMacrosTimestamps = true;
        assert.equal(h.internal.textMacrosExpand('/shrug'), '\u00af\\\\\\_(\u30c4)\\_/\u00af', '3 backslashes preserve left arm + shoulders');

        h.api.settings.randomTools = true;
        assert.equal(h.internal.textMacrosExpand('/flip'), '/flip', 'textMacros yields /flip when randomTools is ON');
        assert.match(h.internal.textExtrasCommand('/flip'), /^🪙 (Heads|Tails)$/);
        assert.match(h.internal.textExtrasCommand('/coin'), /^🪙 (Heads|Tails)$/);
        assert.equal(h.internal.textMacrosExpand('/tableflip'), '(\u256f\u00b0\u25a1\u00b0)\u256f\ufe35 \u253b\u2501\u253b');
        assert.equal(h.internal.textMacrosExpand('/tflip'), '(\u256f\u00b0\u25a1\u00b0)\u256f\ufe35 \u253b\u2501\u253b');
        h.api.settings.randomTools = false;
        assert.equal(h.internal.textMacrosExpand('/flip'), '(\u256f\u00b0\u25a1\u00b0)\u256f\ufe35 \u253b\u2501\u253b', '/flip table-flips when randomTools OFF');

        // /ts HH:MM matches /at HH:MM when time already passed today
        h.api.settings.timestampShortcuts = true;
        const dPast = new h.ctx.Date();
        const pastH = (dPast.getHours() + 23) % 24;
        const spec = String(pastH).padStart(2, '0') + ':00';
        const tsOut = h.internal.textMacrosExpand('/ts ' + spec);
        const atOut = h.internal.textExtrasCommand('/at ' + spec);
        assert.equal(tsOut, atOut, '/ts HH:MM rolls forward to tomorrow matching /at HH:MM');
        ok('#10: /shrug escaping, /flip vs randomTools, and /ts vs /at roll-forward all work');
    }

    // 34. #10: extractCodeBlocks handles one-line & one-word blocks without eating first word
    {
        const h = createHarness();
        const plain = v => JSON.parse(JSON.stringify(v));
        assert.deepEqual(plain(h.internal.extractCodeBlocks('```npm install```')), [{ lang: 'text', code: 'npm install' }]);
        assert.deepEqual(plain(h.internal.extractCodeBlocks('```hello```')), [{ lang: 'text', code: 'hello' }]);
        assert.deepEqual(plain(h.internal.extractCodeBlocks('```js\nconst x = 1;\n```')), [{ lang: 'js', code: 'const x = 1;' }]);
        ok('#10: extractCodeBlocks preserves one-line and one-word fenced code blocks');
    }

    // 35. #10: bypassSlowmode queue sends sequentially instead of all at once
    {
        const h = createHarness();
        let cooldown = 2000;
        const sentAt = [];
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getChannel: () => ({ rateLimitPerUser: 5 }) } }; }, 5155, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getSlowmodeCooldownGuess: () => cooldown, isChannelOnCooldown: () => cooldown > 0 } }; }, 8792, []);
        h.ctx.__d((g, r, id, ia, m) => {
            m.exports = { default: { sendMessage(cid, msg) { sentAt.push([msg.content, h.ctx.Date.now()]); cooldown = 0; return Promise.resolve('ok'); } } };
        }, 8660, []);
        h.__r(5155); h.__r(8792);
        const acts = h.__r(8660).default;
        h.api.settings.bypassSlowmode = true;
        h.api.settings.bypassSlowmodeQueue = true;

        const p1 = acts.sendMessage('c1', { content: 'first' });
        const p2 = acts.sendMessage('c1', { content: 'second' });
        await h.flush();
        cooldown = 0; // initial cooldown elapsed
        h.advance(2500);
        await h.flush();
        assert.equal(sentAt.length, 1, 'only first message sent after initial cooldown');
        assert.equal(sentAt[0][0], 'first');
        h.advance(6000);
        await h.flush();
        await Promise.all([p1, p2]);
        assert.equal(sentAt.length, 2, 'second message sent sequentially after slowmode gap');
        assert.equal(sentAt[1][0], 'second');
        assert.ok(sentAt[1][1] - sentAt[0][1] >= 5000, `expected >=5000ms gap, got ${sentAt[1][1] - sentAt[0][1]}`);
        ok('#10: bypassSlowmode queue dispatches queued messages sequentially');
    }

    // 36. #10: quoteForward dedupes embed URLs, keywordAlerts uses word boundaries, autoMute ignores outages
    {
        const h = createHarness();
        const payload = h.internal.quoteForwardPayload({
            author: { username: 'alice' },
            content: 'check https://example.com/post',
            embeds: [{ url: 'https://example.com/post' }, { url: 'https://other.example/img' }],
            attachments: [],
        }, 'Unknown');
        assert.equal((payload.match(/https:\/\/example\.com\/post/g) || []).length, 1, 'preview link not duplicated');
        assert.equal((payload.match(/https:\/\/other\.example\/img/g) || []).length, 1, 'distinct embed kept');

        h.api.settings.keywordAlertsWords = 'art, drop';
        assert.equal(h.internal.keywordAlertsMatch({ content: 'welcome to the party!' }), '', 'art must not match party');
        assert.equal(h.internal.keywordAlertsMatch({ content: 'nice art!' }), 'art', 'exact word matches');

        // autoMuteNewGuilds ignores outage recovery (GUILD_DELETE unavailable: true) & historical joined_at
        const muted = [];
        const subs = new Map();
        const disp = {
            dispatch(ev) { for (const fn of (subs.get(ev.type) || [])) fn(ev); return Promise.resolve(); },
            subscribe(t, fn) { if (!subs.has(t)) subs.set(t, []); subs.get(t).push(fn); },
            unsubscribe() {}, addInterceptor() {},
        };
        const gmap = { '10': { id: '10', name: 'Existing' } };
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: disp }; }, 572, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getGuilds: () => gmap } }; }, 5177, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { updateGuildNotificationSettings(gid) { muted.push(gid); } } }; }, 7883, []);
        h.__r(572); h.__r(5177);
        h.api.setSetting('autoMuteNewGuilds', true);
        h.advance(10);
        disp.dispatch({ type: 'CONNECTION_OPEN', guilds: [{ id: '10' }], unavailableGuilds: ['20'] });
        disp.dispatch({ type: 'GUILD_DELETE', guild: { id: '10', unavailable: true } });
        disp.dispatch({ type: 'GUILD_CREATE', guild: { id: '10', name: 'Existing Back' } });
        disp.dispatch({ type: 'GUILD_CREATE', guild: { id: '20', name: 'Was Unavailable' } });
        disp.dispatch({ type: 'GUILD_CREATE', guild: { id: '30', name: 'Old Joined', joined_at: '2025-01-01T00:00:00Z' } });
        disp.dispatch({ type: 'GUILD_CREATE', guild: { id: '40', name: 'Actually New' } });
        h.advance(1000);
        assert.deepEqual(muted, ['40'], 'only genuinely new server muted');
        ok('#10: quoteForward dedupe, keywordAlerts word boundary, and autoMute outage protection work');
    }

    // 37. #10: keepScreenAwake video-only mode ignores audio-only calls
    {
        const h = createHarness();
        let locked = 0, unlocked = 0, hasVideo = false;
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { requestLock() { locked++; }, releaseLock() { unlocked++; } } }; }, 12897, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getVoiceChannelId: () => 'vc1' } }; }, 5209, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { isVideoEnabled: () => hasVideo } }; }, 2133, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getCurrentUserActiveStream: () => null, getAllActiveStreams: () => [] } }; }, 6810, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getVoiceStatesForChannel: () => ({}) } }; }, 5971, []);
        h.api.settings.keepScreenAwake = true;
        h.api.settings.keepScreenAwakeVoice = false;
        h.api.settings.keepScreenAwakeVideo = true;
        h.internal.keepScreenAwakeSync();
        assert.equal(locked, 0, 'audio-only call does not trigger video-only wake lock');
        hasVideo = true;
        h.internal.keepScreenAwakeSync();
        assert.equal(locked, 1, 'video active triggers wake lock');
        hasVideo = false;
        h.internal.keepScreenAwakeSync();
        assert.equal(unlocked, 1, 'releasing video releases wake lock');
        ok('#10: keepScreenAwake video-only skips audio-only voice calls and locks when video starts');
    }

    // 38. #10: RTC stream context filter, persistentDrafts LOGOUT clear, typingAvatars single insert, Avatar #16619 memo(forwardRef), expandBar fallback
    {
        const h = createHarness();
        const subs = new Map();
        const disp = {
            dispatch(ev) { for (const fn of (subs.get(ev.type) || [])) fn(ev); return Promise.resolve(); },
            subscribe(t, fn) { if (!subs.has(t)) subs.set(t, []); subs.get(t).push(fn); },
            unsubscribe() {}, addInterceptor() {},
        };
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: disp }; }, 572, []);
        h.__r(572);

        // callTimer ignores stream context events
        disp.dispatch({ type: 'RTC_CONNECTION_STATE', state: 'RTC_CONNECTED', channelId: 'vc1', context: 'default' });
        const started = h.internal.callTimerState.startedAt;
        assert.ok(started > 0);
        disp.dispatch({ type: 'RTC_CONNECTION_STATE', state: 'DISCONNECTED', channelId: 'vc1', context: 'stream' });
        assert.equal(h.internal.callTimerState.startedAt, started, 'closing stream must not reset voice call timer');

        // persistentDrafts clears on LOGOUT
        h.api.settings.persistentDrafts = true;
        disp.dispatch({ type: 'DRAFT_CHANGE', channelId: 'c1', draft: 'secret draft', draftType: 0 });
        assert.equal(h.internal.persistDraftState.map['c1'], 'secret draft');
        disp.dispatch({ type: 'LOGOUT' });
        assert.deepEqual(JSON.parse(JSON.stringify(h.internal.persistDraftState.map)), {}, 'drafts cleared on LOGOUT');

        // Avatar #16619 memo(forwardRef) component object hook
        const MEMO = Symbol.for('react.memo'), FWD = Symbol.for('react.forward_ref');
        let seenMobile = null;
        const avatarComp = { $$typeof: MEMO, type: { $$typeof: FWD, render: (props) => { seenMobile = props.isMobileOnline; return props; } } };
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: avatarComp, AvatarSizes: {} }; }, 16619, []);
        h.api.settings.platformIndicators = true;
        h.api.settings.piHideMobile = true;
        const hookedAvatar = h.__r(16619).default;
        hookedAvatar.type.render({ isMobileOnline: true });
        assert.equal(seenMobile, false, 'memo(forwardRef) Avatar strips isMobileOnline');

        // typingAvatarsBar inserts strip exactly once across nested arrays
        h.ctx.__d((g, r, id, ia, m) => {
            m.exports = {
                createElement: (type, props, ...children) => ({ type, key: props && props.key, props: Object.assign({}, props, { children }) }),
                cloneElement: (el, props) => ({ type: el.type, key: el.key, props: Object.assign({}, el.props, props) }),
                useState: v => [v, () => {}],
            };
        }, 19, []);
        h.__r(19);
        h.api.settings.typingAvatars = true;
        const nestedTree = {
            type: 'View', $$typeof: Symbol.for('react.element'),
            props: { children: [{ type: 'View', $$typeof: Symbol.for('react.element'), props: { children: ['a', 'b'] } }, 'c'] }
        };
        const outTree = h.internal.typingAvatarsBar(() => nestedTree, null, [{ userIds: ['1', '2'] }]);
        let stripCount = 0;
        const countStrips = n => {
            if (!n || typeof n !== 'object') return;
            if (n.key === 'fifix-typing-avatars') stripCount++;
            const ch = n.props && n.props.children;
            if (Array.isArray(ch)) ch.forEach(countStrips);
        };
        countStrips(outTree);
        assert.equal(stripCount, 1, 'typingAvatars strip inserted once (not duplicated)');
        assert.deepEqual(
            JSON.parse(JSON.stringify(h.internal.typingAvatarIds({ userIds: ['1', 1, '2', '1', '3'] }))),
            ['1', '2', '3'],
            'typingAvatarIds deduplicates user IDs across string/number'
        );

        // expandBarHeights recovers via initialized 355.10 modules when closure names changed
        const kbW = Object.assign(() => ({ keyboardType: 0, keyboardHeight: 0, customKeyboardHeight: 0 }), { __workletHash: 1 });
        const winW = Object.assign(() => ({ height: 800 }), { __workletHash: 2 });
        const wtW = Object.assign((v, cfg) => ({ v, cfg }), { __workletHash: 3 });
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { makeMutable: v => ({ _v: v, get() { return this._v; }, set(x) { this._v = x; } }), withTiming: wtW, Easing: { linear: x => x } }; }, 1655, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { getKeyboardStateWorklet: kbW }; }, 13810, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { getWindowDimensionsWorklet: winW }; }, 13811, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { KeyboardTypes: { SYSTEM: 0 } }; }, 1628, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { timingFastDuration: 150 }; }, 5541, []);
        h.__r(1655); h.__r(13810); h.__r(13811); h.__r(1628); h.__r(5541);
        const origMax = Object.assign(() => 120, { __workletHash: 10, __closure: {} });
        const origTiming = Object.assign(() => ({ v: 120 }), { __workletHash: 11, __closure: {} });
        const patched13809 = h.internal.expandBarHeights({ getChatInputMaxHeightWorklet: origMax, getChatInputHeightAnimationTimingWorklet: origTiming, getChatInputMinHeight: () => 44 });
        assert.notEqual(patched13809.getChatInputMaxHeightWorklet, origMax, 'expandBarHeights hooked via module fallback');
        assert.equal(patched13809.getChatInputMaxHeightWorklet(), 120, 'collapsed delegates to origMax');
        ok('#10: RTC stream filter, draft logout clear, Avatar memo hook, single typingAvatars, and expandBar fallback');

        // 39. #11: Reanimated valueUnpacker evaluates __initData.code directly without wrapping parens
        const maxW = patched13809.getChatInputMaxHeightWorklet;
        const timingW = patched13809.getChatInputHeightAnimationTimingWorklet;
        for (const [label, wk] of [['fifixExpandMax', maxW], ['fifixExpandTiming', timingW]]) {
            assert.equal(typeof wk.__initData.code, 'string', `${label} has __initData.code`);
            const unpacked = vm.runInNewContext(wk.__initData.code);
            assert.equal(typeof unpacked, 'function', `${label} __initData.code must eval to a function without extra parens`);
            assert.equal(typeof unpacked.bind({ __closure: wk.__closure }), 'function', `${label} .bind() succeeds`);
        }
        const runMax = vm.runInNewContext(maxW.__initData.code).bind({ __closure: maxW.__closure });
        assert.equal(runMax(), 120, 'unpacked max worklet delegates to origMax when collapsed');
        maxW.__closure.shared.set(200);
        assert.equal(runMax(), 584, 'unpacked max worklet computes expanded height (800 - 0 - 16 - 200)');
        const runTiming = vm.runInNewContext(timingW.__initData.code).bind({
            __closure: Object.assign({}, timingW.__closure, { max: runMax }),
        });
        assert.equal(runTiming(44, 44).v, 584, 'unpacked timing worklet animates to expanded cap');
        assert.deepEqual(Object.keys(timingW.__closure.Easing), ['linear'], 'timing closure narrows Easing to { linear }');
        // Null-safety when keyboard/window worklets return null on UI thread
        const runMaxNull = vm.runInNewContext(maxW.__initData.code).bind({
            __closure: Object.assign({}, maxW.__closure, {
                getKeyboardStateWorklet: () => null,
                getWindowDimensionsWorklet: () => null,
            }),
        });
        assert.equal(runMaxNull(), 120, 'unpacked max worklet falls back to origMax when window dimensions are null');
        // Static guard: no bare "function ..." in any __initData code literal across bootstrap.js
        assert.equal(/__initData\s*=\s*\{\s*code\s*:\s*["']function\b/.test(SRC), false, 'every worklet __initData.code in bootstrap.js must be parenthesized');
        ok('#11: expandBar worklet __initData.code unpacks cleanly under bare eval().bind()');
    }

    // 40. fifixFlux().addInterceptor and safeStoreListen isolate throws and preserve unsubscribe
    {
        const h = createHarness();
        const interceptors = [];
        const rawFlux = {
            subscribe() {},
            unsubscribe() {},
            addInterceptor(fn) { interceptors.push(fn); },
            dispatch(action) {
                for (const fn of interceptors) {
                    if (fn(action) === true) return 'BLOCKED';
                }
                return 'DISPATCHED';
            },
        };
        const fd = h.internal.fifixFlux(rawFlux);
        fd.addInterceptor(() => { throw new Error('boom-interceptor'); });
        let secondSaw = null;
        fd.addInterceptor(a => { secondSaw = a.type; return false; });
        assert.equal(rawFlux.dispatch({ type: 'TEST_ACTION' }), 'DISPATCHED', 'throwing interceptor must not abort dispatch');
        assert.equal(secondSaw, 'TEST_ACTION', 'subsequent interceptors still run');

        const listeners = new Set();
        const fakeStore = {
            addChangeListener(fn) { listeners.add(fn); },
            removeChangeListener(fn) { listeners.delete(fn); },
            emit() { for (const fn of Array.from(listeners)) fn(); },
        };
        let healthyCalls = 0;
        const unsubBad = h.internal.safeStoreListen(fakeStore, () => { throw new Error('boom-store'); }, 'badTest');
        const unsubGood = h.internal.safeStoreListen(fakeStore, () => { healthyCalls++; }, 'goodTest');
        assert.equal(listeners.size, 2);
        fakeStore.emit();
        assert.equal(healthyCalls, 1, 'throwing store listener must not block healthy listeners');
        unsubBad();
        unsubGood();
        assert.equal(listeners.size, 0, 'safeStoreListen unsubscribe removes exact wrapped listener');
        ok('fifixFlux().addInterceptor and safeStoreListen isolate throws and unsubscribe cleanly');
    }

    // 41. DEFAULT_SETTINGS contains only primitives and stays immutable when settings mutate
    {
        const h = createHarness();
        const defs = h.internal.defaultSettings();
        assert.equal(Object.isFrozen(defs), true, 'DEFAULT_SETTINGS is frozen');
        for (const [k, v] of Object.entries(defs)) {
            const t = typeof v;
            assert.ok(t === 'boolean' || t === 'number' || t === 'string', `DEFAULT_SETTINGS.${k} must be primitive, got ${t}`);
        }
        const origLang = defs.language;
        const origMax = defs.typingAvatarsMax;
        h.internal.settings.language = 'ja';
        h.internal.settings.typingAvatarsMax = 99;
        assert.equal(h.internal.defaultSettings().language, origLang, 'mutating settings.language must not change defaultSettings()');
        assert.equal(h.internal.defaultSettings().typingAvatarsMax, origMax, 'mutating settings.typingAvatarsMax must not change defaultSettings()');
        ok('defaultSettings() holds only primitives and resists runtime mutations to settings');
    }

    // 42. bgKeepAlive resists ±6h wall-clock jumps via monotonic clock & preserves usedMs on backward fallback
    {
        const h = createHarness();
        let mono = 1000;
        h.ctx.performance = { now: () => mono };
        const fgCalls = [];
        h.ctx.__d((g, r, id, ia, m) => {
            m.exports = {
                View() {}, Text() {}, Modal() {},
                AppState: { currentState: 'background', addEventListener() { return { remove() {} }; } },
                Platform: { OS: 'android', Version: 36 },
            };
        }, 17, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getState: () => 'background' } }; }, 2120, []);
        h.ctx.__d((g, r, id, ia, m) => { m.exports = { default: { getVoiceChannelId: () => null } }; }, 5209, []);
        h.ctx.__d((g, r, id, ia, m) => {
            m.exports = {
                default: {
                    updateServiceHandler(k, o) { fgCalls.push(['update', k, o.type]); },
                    removeServiceHandler(k) { fgCalls.push(['remove', k]); },
                },
            };
        }, 8857, []);
        h.__r(17); h.__r(2120); h.__r(5209); h.__r(8857);
        h.api.settings.quests = true;
        h.internal.quest.running = { name: 'Video Quest' };
        h.internal.backgroundSync();
        assert.equal(h.internal.bgKeepAlive.active, true);

        // Advance monotonic time by only 10 min while jumping wall clock +6h forward
        mono += 10 * 60 * 1000;
        h.setNow(h.getNow() + 6 * 3600 * 1000);
        const remForward = h.internal.bgDataSyncRemaining(h.getNow());
        assert.equal(remForward, (4 * 60 - 10) * 60 * 1000, '+6h wall-clock jump must not exhaust 4h monotonic budget');

        // Jump wall clock -12h backward (net -6h from start) while monotonic advances another 5 min
        mono += 5 * 60 * 1000;
        h.setNow(h.getNow() - 12 * 3600 * 1000);
        const remBackward = h.internal.bgDataSyncRemaining(h.getNow());
        assert.equal(remBackward, (4 * 60 - 15) * 60 * 1000, '-6h wall-clock jump must not reset or lock monotonic budget');

        h.internal.bgKeepAliveDetach();
        assert.equal(h.internal.bgKeepAlive.usedMs, 15 * 60 * 1000, 'detach accumulates monotonic elapsed (15 min)');

        // Without performance.now(), backward clock jump re-anchors windowStart without wiping usedMs
        delete h.ctx.performance;
        h.internal.bgKeepAlive.windowMono = null;
        h.internal.bgKeepAlive.windowStart = h.getNow();
        h.setNow(h.getNow() - 6 * 3600 * 1000);
        const remFallback = h.internal.bgDataSyncRemaining(h.getNow());
        assert.equal(remFallback, (4 * 60 - 15) * 60 * 1000, 'fallback backward jump preserves usedMs');
        assert.equal(h.internal.bgKeepAlive.windowStart, h.getNow(), 'fallback backward jump re-anchors windowStart');
        ok('bgKeepAlive resists +6h/-6h wall-clock jumps and preserves usedMs on fallback');
    }

    // 43. questRetryAfter honors Retry-After response headers alongside body.retry_after
    {
        const h = createHarness();
        assert.equal(h.internal.questRetryAfter({ headers: { 'retry-after': '12' } }), 12000);
        assert.equal(h.internal.questRetryAfter({ headers: { 'Retry-After': '30' } }), 30000);
        assert.equal(h.internal.questRetryAfter({ headers: { get: k => (k === 'retry-after' ? '45' : null) } }), 45000);
        assert.equal(h.internal.questRetryAfter({ body: { retry_after: 5 }, headers: { 'retry-after': '99' } }), 5000);
        assert.equal(h.internal.questRetryAfter({ status: 429 }), 60000);
        ok('questRetryAfter reads Retry-After headers and keeps body.retry_after priority');
    }

    console.log(`\nissue regressions OK: ${passed}/${passed} passed`);
    process.exit(0);
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
