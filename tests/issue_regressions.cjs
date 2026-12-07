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
    const probe = 'global.__fifixTest = { settings, defaultSettings, backupContents, backupIsDefault, backupText, backupParse, backupApply, rearmFeatureInits, sanitizeThemeSpec, sanitizeCustomIconPack, customThemes, BUILTIN_THEMES, platformChanged, platformSubscribe, currentId, rawDeleted, debugLogStart, diagnosticsText, fifixFlux, quest, questsScan, questsSettingChanged, badges, badgeStartGame, badgeProblem, bgKeepAlive, backgroundSync, bgKeepAliveDetach, persistDeleted };\n    ';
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

    console.log(`\nissue regressions OK: ${passed}/${passed} passed`);
    process.exit(0);
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
