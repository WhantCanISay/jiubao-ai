/**
 * 插件设置的跨端实时同步。
 *
 * 为什么不用酒馆设置那一条：酒馆把扩展设置存在服务端 settings.json 的一个字段里
 * （`/extension_settings/outfield-ai`），看着是共享的，但**整份 settings.json 是整文件写的**
 * —— 每台设备内存里都有一份它页面加载时的旧副本，任何一次保存（切会话、点个开关）
 * 都会把旧副本整袋写回服务器。实测（11-设置同步）：A 把 historyDepth 改成 7，B 只是
 * 保存了 `recentConversations`，服务器那份就变回 1，A 随后又把自己的 7 读回成 1。
 * 所以"靠 etag 去读那个字段"做不到（每次保存都在和别处的旧副本打架）。
 *
 * 这里改成**自己一个文件**（`user/files/ofai-acct-settings.json`，几 KB），内容：
 *   { v:1, at, stamp, keys: { <设置项>: <值> } }
 * 规则是"按设置项三方合并"：
 *   · base   = 上一次同步完之后/服务器上那份，本机记在 localStorage（跨刷新还在）；
 *   · dirty  = 本机这份和 base 不一样的键（＝这台设备刚刚改的）；
 *   · 远端和 base 不一样、又不是 dirty 的键 = 另一台设备改的 → 并进本机；
 *   · dirty 的键 → 推上去（同一项两边都改，本机这次赢；下一轮对端也会看到）。
 * 只有真改了设置才上传，且"把远端值并进本机"不触发任何保存 —— 不会来回写。
 *
 * 几个只在单台设备上有意义的键不参与同步（见 LOCAL_ONLY_KEYS）：`lastWorkspaceId` /
 * `lastConversationId`（这台设备在哪条会话）、`recentConversations`、侧栏/文件面板的
* 开合、宽度、浮动窗几何 —— 那是每台设备自己的界面状态，同步过去只会把另一台设备的
* 界面弄乱。新手引导是否完成、当前版模板提醒是否已经关掉，也属于每个浏览器档案自己的
* 阅读/确认记录：远端还没追上的旧 rev 不能把本机刚关掉的提醒重新变回未读，另一台已看过
* 也不能替这台设备跳过它尚未见过的告知。
 */
import { ST, accountSyncEnabled } from './base.js';
import { OFAI } from '../src/state.js';
import { addLog } from '../ui/log.js';

/** 存在服务端 `user/files/` 下的文件名（前面几个 ofai-acct-* 是同类的同步文件）。 */
export const SETTINGS_FILE = 'ofai-acct-settings.json';
/** 本机的"上次同步基线"（跨刷新保存，才有"本机改过什么"可言）。 */
const BASE_KEY = 'ofai_settings_sync_base_v1';
/** 本机改动后多久才推（把一次操作里的连续保存合成一次）。 */
export const SETTINGS_PUSH_DEBOUNCE_MS = 1200;

/** 只在单台设备上有意义的键：不参与合并。 */
const LOCAL_ONLY_KEYS = new Set([
    'lastWorkspaceId',
    'lastConversationId',
    'recentConversations',
    'lastSidebarOpen',
    'sidebarWidth',
    'chromeCollapsed',
    'filePanelCollapsed',
'fileTreeShowHidden',
'floatGeom',
'onboardingShownRev',
'ejsNoticeShownRev',
]);

function isLocalOnlyKey(k) {
    if (LOCAL_ONLY_KEYS.has(k)) return true;
    return k.startsWith('accountSync');
}

const SEC = {
    busy: false,
    ticks: 0,
    fetches: 0,
    pushes: 0,
    applied: 0,
    skipped: { off: 0, hidden: 0, generating: 0, busy: 0, early: 0 },
    base: null,
    baseLoaded: false,
    loadedAt: 0,
    lastAt: 0,
    lastReadAt: 0,
    lastPushAt: 0,
    lastAppliedAt: 0,
    lastDirtyAt: 0,
    lastStamp: '',
    lastError: '',
    lastResult: '',
    lastChanged: [],
    pushTimer: 0,
};

/** 测试台/自检读状态用。 */
export function settingsSyncStats() {
    return {
        ...SEC,
        base: SEC.base ? Object.keys(SEC.base).length : 0,
        skipped: { ...SEC.skipped },
        lastChanged: SEC.lastChanged.slice(),
    };
}

/** 测试台：清状态（不影响本机已保存的基线文件）。 */
export function resetSettingsSyncForTest() {
    SEC.ticks = 0;
    SEC.fetches = 0;
    SEC.pushes = 0;
    SEC.applied = 0;
    SEC.skipped = { off: 0, hidden: 0, generating: 0, busy: 0, early: 0 };
    SEC.lastAt = 0;
    SEC.lastReadAt = 0;
    SEC.lastPushAt = 0;
    SEC.lastAppliedAt = 0;
    SEC.lastDirtyAt = 0;
    SEC.lastStamp = '';
    SEC.lastError = '';
    SEC.lastResult = '';
    SEC.lastChanged = [];
    if (SEC.pushTimer) { clearTimeout(SEC.pushTimer); SEC.pushTimer = 0; }
}

/** 把一袋设置摘成"参与跨端同步的那些键"。 */
function userPart(bag) {
    const out = {};
    if (!bag || typeof bag !== 'object') return out;
    for (const k of Object.keys(bag)) {
        if (isLocalOnlyKey(k)) continue;
        out[k] = bag[k];
    }
    return out;
}

/** 键序无关的稳定序列化（键序不同不算"变了"）。 */
function stable(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    const keys = Object.keys(v).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
}

function clone(v) {
    try { return structuredClone(v); } catch { /* 老环境没有 structuredClone */
        try { return JSON.parse(JSON.stringify(v)); } catch { return v; }
    }
}

function loadBase() {
    if (SEC.baseLoaded) return;
    SEC.baseLoaded = true;
    try {
        const raw = localStorage.getItem(BASE_KEY);
        if (!raw) return;
        const obj = JSON.parse(raw);
        // 旧基线可能存过现已列为本机专用的确认版本；读入时也剥掉，避免被当成“本机删了”制造无效 dirty。
        if (obj && typeof obj === 'object') SEC.base = userPart(obj);
    } catch { /* 没有基线就按"第一次同步"处理 */ }
}

function saveBase(base) {
    SEC.base = userPart(base);
    try { localStorage.setItem(BASE_KEY, JSON.stringify(userPart(base))); } catch { /* 存不下就只在这次页面里记着 */ }
}

async function readSettingsFile() {
    SEC.fetches += 1;
    const res = await fetch('user/files/' + SETTINGS_FILE, { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (res.status === 404) return { missing: true };
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    if (!text) return { missing: true };
    let json = null;
    try { json = JSON.parse(text); } catch { return { bad: '不是 JSON' }; }
    const keys = (json && typeof json.keys === 'object' && json.keys) || {};
    return {
        stamp: String((json && json.stamp) || ''),
        at: Number((json && json.at) || 0),
        keys,
    };
}

async function uploadSettingsFile(payload) {
    const text = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };
    try {
        // 酒馆自己的会话请求头（含 CSRF token）—— 上传接口要它。
        const { getCtx } = await import('../src/env.js');
        const ctx = getCtx();
        if (ctx && typeof ctx.getRequestHeaders === 'function') Object.assign(headers, ctx.getRequestHeaders());
    } catch { /* 拿不到就按只有 Content-Type 试一次 */ }
    const data = btoa(unescape(encodeURIComponent(text)));
    const res = await fetch('api/files/upload', {
        method: 'POST', headers, cache: 'no-store', body: JSON.stringify({ name: SETTINGS_FILE, data }),
    });
    if (!res.ok) throw new Error('upload HTTP ' + res.status);
}

/** 本机有哪些键和基线不一样。 */
function dirtyKeysOf(local, base) {
    const out = [];
    const keys = new Set([...Object.keys(local), ...Object.keys(base || {})]);
    for (const k of keys) {
        if (isLocalOnlyKey(k)) continue;
        const a = local[k];
        const b = base ? base[k] : undefined;
        if (stable(a) === stable(b)) continue;
        // 基线里没有、本机有：是新加的键。远端没有它，也照样推上去（新版本的设置项）。
        out.push(k);
    }
    return out;
}

/** 把远端那几项并进本机（不调 saveSettings，免得又写回服务器形成来回写）。 */
function adoptKeys(remoteKeys) {
    const changed = [];
    for (const k of Object.keys(remoteKeys)) {
        if (isLocalOnlyKey(k)) continue;
        if (stable(OFAI.settings[k]) === stable(remoteKeys[k])) continue;
        OFAI.settings[k] = clone(remoteKeys[k]);
        changed.push(k);
    }
    if (!changed.length) return changed;
    // 酒馆内存里那份也跟上（这样它下次因别的原因保存设置时写的是新值）。
    try {
        // 这个分支里全局对象叫 Luker（兼容名 SillyTavern），跟 env.js 里 getCtx() 同一套顺序。
        const ctx = (globalThis.Luker && typeof globalThis.Luker.getContext === 'function')
            ? globalThis.Luker.getContext()
            : (globalThis.SillyTavern && typeof globalThis.SillyTavern.getContext === 'function'
                ? globalThis.SillyTavern.getContext() : null);
        if (ctx && ctx.extensionSettings) {
            ctx.extensionSettings['outfield-ai'] = {
                ...OFAI.settings,
                lastWorkspaceId: OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId || '',
                lastConversationId: OFAI.currentConversationId || OFAI.settings.lastConversationId || '',
            };
        }
    } catch { /* 只影响酒馆下一次保存的值 */ }
    return changed;
}

/** 合并之后让界面跟上。 */
async function refreshUi(changed) {
    try {
        const P = await import('../src/persist.js');
        if (P && typeof P.applyChromePrefsFromSettings === 'function') P.applyChromePrefsFromSettings();
    } catch { /* ignore */ }
    try {
        const dom = await import('../ui/dom.js');
        if (dom && typeof dom.applyDarkMode === 'function') dom.applyDarkMode();
    } catch { /* ignore */ }
    // 不要为了刷新设置面板而把它整块拆掉重建：那会丢当前二级页/滚动位置/正在进行的触摸，
    // 还会在手指下方闪一次骨架（实测一次重建 40~70ms）。打开着的设置页保留现场；
    // 下一次打开自然读到新值，主题等即时项由上面的 applyChromePrefsFromSettings/applyDarkMode 更新。
    try {
        if (typeof document !== 'undefined') {
            document.dispatchEvent(new CustomEvent('ofai-settings-applied', { detail: { at: Date.now(), changed } }));
        }
    } catch { /* ignore */ }
}

/**
 * 把本机改过的键合并上去。返回是否真传了。
 * `force` = 不检查防抖（测试台/立刻要）。
 */
export async function pushSettingsNow(opts = {}) {
    const local = userPart(OFAI.settings);
    const base = SEC.base || {};
    const dirty = dirtyKeysOf(local, base);
    if (!dirty.length && !opts.force) return { pushed: false, dirty: 0 };
    if (!opts.force && Date.now() - (SEC.lastDirtyAt || 0) < SETTINGS_PUSH_DEBOUNCE_MS) {
        return { pushed: false, dirty: dirty.length, debounce: true };
    }
    const remote = await readSettingsFile().catch(() => ({ missing: true }));
    const remoteUser = (!remote || remote.missing || remote.bad) ? {} : userPart(remote.keys);
    // 合并：先取远端（里面的键是别处最新写的），再让本机的键盖上去。
    const merged = Object.assign({}, base, remoteUser);
    for (const k of Object.keys(local)) merged[k] = local[k];
    for (const k of Object.keys(base)) if (!(k in local)) merged[k] = base[k];
    // 远端有、两边都没有的（比如另一台设备新加的键）已经在 merged 里。
    const stamp = 'st_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    const payload = { v: 1, at: Date.now(), stamp, keys: merged };
    await uploadSettingsFile(payload);
    SEC.pushes += 1;
    SEC.lastPushAt = Date.now();
    SEC.lastStamp = stamp;
    saveBase(merged);
    SEC.lastDirtyAt = 0;
    SEC.lastResult = 'pushed';
    // 合并结果与本机不同的（远端有别的设备新改的键）→ 并进本机。
    const changed = adoptKeys(merged);
    if (changed.length) {
        SEC.lastChanged = changed.slice(0, 20);
        await refreshUi(changed);
    }
    return { pushed: true, dirty: dirty.length, stamp, changed: changed.length };
}

/**
 * 一次设置同步检查（由 live-poll 的 5 秒 tick 调）。
 */
export async function settingsSyncTick(opts = {}) {
    SEC.ticks += 1;
    SEC.lastAt = Date.now();
    if (!accountSyncEnabled()) { SEC.skipped.off += 1; return { skipped: 'off' }; }
    if (!opts.force) {
        if (typeof document !== 'undefined' && document && document.visibilityState !== 'visible') {
            SEC.skipped.hidden += 1; return { skipped: 'hidden' };
        }
        if (OFAI.isGenerating) { SEC.skipped.generating += 1; return { skipped: 'generating' }; }
    }
    if (SEC.busy) { SEC.skipped.busy += 1; return { skipped: 'busy' }; }
    SEC.busy = true;
    try {
        if (ST.settingsStoreUnconfirmed || OFAI.settingsPending) { SEC.skipped.early += 1; return { skipped: 'early' }; }
        loadBase();
        const local = userPart(OFAI.settings);
        let remote = null;
        try { remote = await readSettingsFile(); } catch (e) {
            SEC.lastError = String((e && e.message) || e);
            SEC.lastResult = 'error';
            return { error: SEC.lastError };
        }
        SEC.lastReadAt = Date.now();
        if (remote.bad) { SEC.lastResult = 'bad'; return { bad: remote.bad }; }

        if (remote.missing) {
            // 服务器上还没有这个文件：拿本机这份去建（只建一次；之后另算）。
            SEC.lastResult = 'seed';
            const r = await pushSettingsNow({ force: true });
            return { seed: true, ...r };
        }
        SEC.lastStamp = remote.stamp;

        if (SEC.base == null) {
            // 第一次同步（刷新后基线丢了）：服务器那份为准 —— 本机这份是从酒馆设置读的，
            // 未必新。之后本机的改动才由"和 baseline 比"来认。
            const remoteUser = userPart(remote.keys);
            const changed = adoptKeys(remoteUser);
            saveBase(Object.assign({}, remoteUser, userPart(OFAI.settings)));
            SEC.applied += 1;
            SEC.lastAppliedAt = Date.now();
            SEC.lastResult = 'adopted';
            if (changed.length) { SEC.lastChanged = changed.slice(0, 20); await refreshUi(changed); }
            return { adopted: changed.length };
        }

        const base = SEC.base;
        const dirty = dirtyKeysOf(local, base);
        if (dirty.length) {
            if (!SEC.lastDirtyAt) SEC.lastDirtyAt = Date.now();
            // 先看远端有没有别的设备改了别的键（那些照样并进来）。
            const remoteUser = userPart(remote.keys);
            const incoming = {};
            for (const k of Object.keys(remoteUser)) {
                if (dirty.includes(k)) continue;                  // 同一项这边改过：这次本机赢
                if (stable(remoteUser[k]) === stable(base[k])) continue;
                incoming[k] = remoteUser[k];
            }
            let changed = [];
            if (Object.keys(incoming).length) {
                changed = adoptKeys(incoming);
                Object.assign(base, incoming);
                saveBase(base);
                SEC.applied += 1;
                SEC.lastAppliedAt = Date.now();
            }
            if (changed.length) { SEC.lastChanged = changed.slice(0, 20); await refreshUi(changed); }
            // 本机改动：等一小会儿（防抖）再推，把一次操作里的连续保存合成一次上传。
            if (opts.force) {
                const pr = await pushSettingsNow({ force: true });
                return { dirty: dirty.length, incoming: changed.length, ...pr };
            }
            if (!SEC.pushTimer) {
                // 让定时器到点后的那次 push 通过防抖判断（不然它会再等一轮）。
                SEC.lastDirtyAt = Date.now() - SETTINGS_PUSH_DEBOUNCE_MS;
                SEC.pushTimer = setTimeout(() => {
                    SEC.pushTimer = 0;
                    pushSettingsNow().catch((e) => { SEC.lastError = String((e && e.message) || e); });
                }, SETTINGS_PUSH_DEBOUNCE_MS);
            }
            SEC.lastResult = 'dirty';
            return { dirty: dirty.length, incoming: changed.length, scheduled: true };
        }

        // 本机没有改动：远端变了就是另一台设备改的 → 并进来。
        const remoteUser = userPart(remote.keys);
        const incoming = {};
        for (const k of Object.keys(remoteUser)) {
            if (stable(remoteUser[k]) === stable(base[k])) continue;
            incoming[k] = remoteUser[k];
        }
        if (!Object.keys(incoming).length) { SEC.lastResult = 'same'; return { same: true }; }
        const changed = adoptKeys(incoming);
        const nextBase = Object.assign({}, base, incoming);
        saveBase(nextBase);
        SEC.applied += 1;
        SEC.lastAppliedAt = Date.now();
        SEC.lastResult = 'adopted';
        SEC.lastChanged = changed.slice(0, 20);
        await refreshUi(changed);
        if (changed.length) {
            try { addLog('设置同步：已采用另一台设备的设置（' + changed.length + ' 项）', changed.slice(0, 8).join('、')); } catch { /* ignore */ }
        }
        return { adopted: changed.length, items: changed.slice(0, 10) };
    } catch (e) {
        SEC.lastError = String((e && e.message) || e);
        SEC.lastResult = 'error';
        return { error: SEC.lastError };
    } finally {
        SEC.busy = false;
    }
}
