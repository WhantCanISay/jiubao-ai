// 底座：ST 状态 / IndexedDB / 键名 / 序号墓碑 / 占位记录 / syncMeta / 正文补拉
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { CHAT_STATE_NS, DEFAULT_SETTINGS, MODULE_NAME, OFAI, applySession, createEmptySession, getCtx, snapshotSession, toast, currentConversationTitle } from '../src/state.js';
import { normalizeConversationMeta, recoveredConversationUpdatedAt } from '../src/conversation-meta.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { gunzipBytesIfNeeded, isGzipName, withGzipName } from '../src/gzip.js';
import { getCapabilities, extensionSettingsBag } from '../src/env.js';
import { normalizeRecommendedAgents } from '../src/recommended-agents.js';
import { cloneJson, guessMime, isProbablyTextMime, uid } from '../src/util.js';
import { WS_POLICY_PATH, applyWsPolicyObject, resetWsPolicyToTemplate, formatWsPolicyFile, templateWsPolicy } from '../src/ws-policy.js';
import { accountLocalKey, accountScopedName } from '../src/account-scope.js';
import { addLog, setStatus } from '../ui/log.js';
import { degradeLegacyHeavyFields, formatVolume, guardSettingsBeforeSave, guardSettingsRegression, noteSettingsBaseline, noteSettingsVolume, settingsVolumeState, stripRecommendedAgentSnapshots } from '../src/settings-guard.js';

import { loadSettings, confirmSettingsStore, RECOVERY_PULL_TIMEOUT_MS, saveSettings, persistSession, listWorkspaces, getWorkspace, createWorkspace, renameWorkspace, getConversation } from './settings.js';
import { readWorkspaceFile, writeWorkspaceFile } from './files.js';
import { bindWorkspaceFromSettings, importOfaiObject } from './boot.js';

export const ST = {
    saveTimer: null,
    settingsWriteCount: 0,
    settingsStoreUnconfirmed: true,
    saveChain: Promise.resolve(),
    dbPromise: null,
    chromeSeedPending: false,
    bindPointerMissing: false,
    missingResumePointer: '',
    convScrollSaveHook: null,
    entityPulledHook: null,
    _tombstones: null,
    _tombNextSeq: null,
    dirtyMetaTimer: 0,
    bodyCheckChain: Promise.resolve(),
    lastBodyCheckAt: 0,
    persistMute: 0,
    recoveryPulledOnce: false,
    restoreConvScrollFn: null,
    lastWorkspaceHydrateFailSig: '',
    createdDefaultWorkspaceThisLoad: false,
    defaultWorkspaceFallbackArmed: false,
    defaultWorkspaceFallbackPassed: false,
};

// 日志面板 / 状态栏那一套。ui/log.js 只依赖 state.js 和 ui/dom.js，不反向依赖本模块，
// 所以静态引入不成环 —— 恢复流程必须能把"为什么没拉/拉成没拉成"写进用户的日志里。
// 设置体积闸（防回归）。它不 import 任何别的模块，所以这两边怎么引都不会成环。

/**
 * 状态栏那一格（"正在从服务器找…"这类）。**动态 import**：account-sync.js 静态依赖本模块，
 * 本模块静态依赖它就成了环；而且这个函数由 account-sync 提供（它才是同步状态的所有者）。
 */
export async function setSyncStatus(state, detail) {
    try {
        const mod = await import('../src/account-sync.js');
        mod.setSyncStatusForPersist(state, detail);
    } catch { /* 状态栏写不上不影响拉取本身 */ }
}

export const SAVE_DEBOUNCE_MS = 400;
export const OFAI_MAGIC = 'OFAI';
// 3：`workspace` 里开始带 `id`（导出再导入时按这个 id 恢复，模板/脚本里写死的 id 才活得下来）。
// 老文件（version 2，没有 id）**照旧能导入**，只是拿不到 id、只能新建一个 —— 见 importOfaiObject。
export const OFAI_VERSION = 3;
export const DB_NAME = 'ofai-workspaces';
export const DB_VERSION = 2;
// 滚动进度表**不进设置**，存在本插件自己的库（复用 files 这个 store，见 saveScrollMap 的说明）。
// 用 `ws::path` 这个既有键约定挂在一个合成工作区 id 下：
//   - files 的 keyPath 是 id、还有 wsPath 唯一索引，所以按 (workspaceId, path) 存取是它的正常用法；
//   - 合成工作区 id 以 `ofai-settings-` 开头，绝不可能和真工作区（uid('ws')）撞名；
//   - **不需要升 DB_VERSION**：升级事件在已有用户的浏览器里要跑一遍迁移，能不动就不动。
export const SCROLL_WS_ID = 'ofai-settings-scroll';
export const SCROLL_PATH = '.ofai/settings/conv-scroll.json';

// saveSettings() 的调用次数（诊断/测试台）。一个整数，不占地方。
// 还没确认过"酒馆到底有没有给这个扩展存过设置"。true 的时候：
//   · loadSettings() 不许现捏一份出厂值；
//   · saveSettings() 一律不写盘（写盘 = 拿出厂值覆盖用户真设置，2026-11-21 事故）。
// 由 confirmSettingsStore() 在启动几秒后收口。
// 「设置里记的那条对话在本机找不到」——由 bindWorkspaceFromSettings 每次绑定时重算。
// 注意它只是**观察值**（给诊断看的），判断用下面那个锁存下来的指针。
// 锁存"上次打开的那条对话"。
//
// 为什么必须锁存：`bindWorkspaceFromSettings()` 在本机找不到设置里那条时，会
// **把指针改成一条能找到的兜底对话并落盘**（这是它原本就有的行为，为了让插件能开起来）。
// 于是"找不到"这件事在存储里被这一改就抹掉了 —— 之后任何按 `settings.lastConversationId`
// 现查的逻辑都会看到一条**正常存在**的对话，得出"什么都没缺"的错误结论（实测踩过）。
// 所以在这里把改之前的值记下来；只有真正恢复了（那条对话又出现了）才清掉。
// 换对话前"先把上一条的滚动进度收下来"的钩子。由 ui/conversation.js 注册。
// 为什么用钩子而不是直接 import：ui/conversation.js 静态 import 了本模块，
// 本模块再静态 import 回去就成了环（ESM 能活，但会踩 TDZ，而且以后很容易埋雷）。
// 按需同步把某条实体从服务器拉回来之后调（ui 侧注册，用来重画当前对话）。
export const mem = {
    workspaces: new Map(),
    conversations: new Map(),
    files: new Map(),
};

// ── IndexedDB 读取黑匣子 ───────────────────────────────────────────────────
// 2026-12-06 的 trace 里，JS 堆冲到 3716 MB、最热的酒保帧是下面这个 onsuccess
// （7923 ms 自身耗时）。CPU profile **不记调用者**，所以"到底谁读了那一大坨"只能靠这里量。
// 只记"慢的/大的"，正常的小读取一点开销都不加（一次 performance.now + 一次数组长度比较）。
export const dbTrace = [];
const DB_TRACE_MAX = 40;
const DB_SLOW_MS = 120;
const DB_BIG_MB = 8;

function dbStack() {
    try {
        const lines = String(new Error().stack || '').split('\n');
        // 去掉 "Error" 与本函数自身那两行
        return lines.slice(2, 6)
            .map((s) => s.trim().replace(/^at\s+/, ''))
            .map((s) => s.replace(/^https?:\/\/[^/]+\//, ''))
            .join(' | ');
    } catch { return ''; }
}

function dbEstimate(res) {
    // 只估"可能是正文的"字段，别为了估大小去 JSON.stringify（那本身就是一次 O(n) 大分配）
    if (!res || typeof res !== 'object') return { count: 0, mb: 0 };
    if (Array.isArray(res)) {
        const n = res.length;
        const probe = res.slice(0, Math.min(40, n));
        let bytes = 0;
        for (const r of probe) {
            if (!r || typeof r !== 'object') { bytes += 32; continue; }
            if (typeof r.text === 'string') bytes += r.text.length * 2;
            if (typeof r.base64 === 'string') bytes += r.base64.length * 2;
            if (r.session && typeof r.session === 'object') {
                const h = r.session.convHistory;
                bytes += Array.isArray(h) ? h.length * 2048 : 4096;   // 按每楼 2KB 粗估
            }
            bytes += 200;
        }
        const scale = n > probe.length ? n / probe.length : 1;
        return { count: n, mb: Math.round(bytes * scale / 1048576 * 10) / 10 };
    }
    const o = res;
    let bytes = 200;
    if (typeof o.text === 'string') bytes += o.text.length * 2;
    if (typeof o.base64 === 'string') bytes += o.base64.length * 2;
    if (o.session && typeof o.session === 'object') {
        const h = o.session.convHistory;
        bytes += Array.isArray(h) ? h.length * 2048 : 4096;
    }
    return { count: 1, mb: Math.round(bytes / 1048576 * 10) / 10 };
}

const DB_PREV_KEY = 'ofai_dbtrace_prev_v1';
const DB_PREV_SKEY = 'ofai_dbtrace_sid_v1';

/**
 * 把一条记录写进 localStorage。
 * 为什么要这么做：20:00 那次塌方（堆 3750 MB）跑的就是带黑匣子的构建，但记录只在
 * **已经死掉的渲染进程**里 —— 用户点一下刷新（或者浏览器直接杀掉页面），证据就没了。
 * 同步写几十个字节，代价可以忽略；崩在下一秒也留得住。
 */
function dbTracePersist(rec) {
    try {
        const raw = localStorage.getItem(DB_PREV_KEY);
        const arr = raw ? (JSON.parse(raw) || []) : [];
        arr.push({ ...rec, sid: dbTraceSessionId() });
        while (arr.length > DB_TRACE_MAX) arr.shift();
        localStorage.setItem(DB_PREV_KEY, JSON.stringify(arr));
    } catch { /* 存不上就只在内存里，不影响读取 */ }
}

/** 本次页面加载的会话 id（用来区分"上一次崩掉的页面"和"这一次"）。 */
export function dbTraceSessionId() {
    try {
        const now = sessionStorage.getItem(DB_PREV_SKEY);
        if (now) return now;
        const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        sessionStorage.setItem(DB_PREV_SKEY, id);
        return id;
    } catch {
        return 'unknown';
    }
}

/**
 * 上一次页面（很可能是崩掉的那次）留下的大读取记录。
 * 只回放 **不是本次会话** 的那些 —— 同一次加载里已经 console.warn 过了，不重复刷屏。
 */
export function dbTracePrevious() {
    try {
        const arr = JSON.parse(localStorage.getItem(DB_PREV_KEY) || '[]') || [];
        const mine = dbTraceSessionId();
        return arr.filter((r) => r && r.sid !== mine);
    } catch { return []; }
}

/** 清掉落盘的记录（用户确认看过了再清）。 */
export function dbTracePrevClear() {
    try { localStorage.removeItem(DB_PREV_KEY); } catch { /* ignore */ }
}

/** 堆采样也落盘：塌方前那段曲线比峰值本身更有用。 */
export function heapSamplePersist(mb) {
    try {
        const key = 'ofai_heap_prev_v1';
        const arr = JSON.parse(localStorage.getItem(key) || '[]') || [];
        arr.push({ mb: Math.round(mb), at: Date.now(), sid: dbTraceSessionId() });
        while (arr.length > 80) arr.shift();
        localStorage.setItem(key, JSON.stringify(arr));
    } catch { /* ignore */ }
}

export function heapSamplesPrevious() {
    try {
        const arr = JSON.parse(localStorage.getItem('ofai_heap_prev_v1') || '[]') || [];
        const mine = dbTraceSessionId();
        return arr.filter((r) => r && r.sid !== mine);
    } catch { return []; }
}

export function idbRequest(req, label) {
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const stack = dbStack();
    return new Promise((resolve, reject) => {
        req.onsuccess = () => {
            try {
                const dt = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
                const est = dbEstimate(req.result);
                if (dt >= DB_SLOW_MS || est.mb >= DB_BIG_MB) {
                    const rec = { ms: Math.round(dt), count: est.count, mb: est.mb, label: label || '', stack, at: Date.now() };
                    dbTrace.push(rec);
                    if (dbTrace.length > DB_TRACE_MAX) dbTrace.shift();
                    dbTracePersist(rec);
                    try {
                        console.warn('[酒保][db] ' + rec.ms + 'ms  ' + rec.count + ' 条  ~' + rec.mb + 'MB  '
                            + (rec.label || '') + '\n    ' + rec.stack);
                    } catch { /* ignore */ }
                    try {
                        // 抄进插件日志（用户看得到、能截图）。只在真正大/慢时写，不会刷屏。
                        if (dt >= 400 || est.mb >= 40) {
                            import('../ui/log.js').then((m) => m.addLog(
                                '大读取：' + rec.ms + 'ms / ' + rec.count + ' 条 / ~' + rec.mb + 'MB',
                                rec.stack,
                            )).catch(() => { /* ignore */ });
                        }
                    } catch { /* ignore */ }
                }
            } catch { /* 量不出来不影响读取本身 */ }
            resolve(req.result);
        };
        req.onerror = () => reject(req.error || new Error('IndexedDB 失败'));
    });
}

export function openDb() {
    if (ST.dbPromise) return ST.dbPromise;
    ST.dbPromise = (async () => {
        // 先确定登录身份，再打开按账号命名的库。旧版无账号后缀的共享库不会自动
        // 归给任何一个先登录的人：否则无法证明旧缓存原本属于谁，反而会重演误归属。
        const dbName = await accountScopedName(DB_NAME);
        return await new Promise((resolve, reject) => {
            if (typeof indexedDB === 'undefined') {
                reject(new Error('IndexedDB 不可用'));
                return;
            }
            // ⚠️ open 有三种结局，老写法只认两种（success / error）。第三种是 **blocked**：
            // 上一个页面（刷新前那个）的连接还没关，升级事务卡住，这个请求既不会成功也不会失败 ——
            // 于是整个启动吊在这一个 await 上，界面永远停在「未选中工作区 · 0 条」。
            // 所以：blocked 记一条日志，整体加时限；超时就当"这次打不开"，退回内存模式继续能用。
            let settled = false;
            const req = indexedDB.open(dbName, DB_VERSION);
            const giveUp = setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new Error('打开本地数据库超时，可能被其他标签页占用'));
            }, 8000);
            req.onblocked = () => {
                try { addLog('本地数据库被占用，等待打开', '最长等 8 秒，等不到就先用内存顶上'); } catch { /* 日志写不上不影响流程 */ }
            };
            req.onupgradeneeded = () => {
                const db = req.result;
                const tx = req.transaction;
                // 老库升上来时这些 store 已经存在，索引必须建在**已有** store 上 —— 否则"升级"
                // 这条路径在已有用户身上什么都不做（v1 建库的人永远拿不到新索引）。
                const ensureIndex = (storeName, indexName, keyPath, opts) => {
                    if (!db.objectStoreNames.contains(storeName)) return;
                    const st = tx.objectStore(storeName);
                    if (!st.indexNames.contains(indexName)) st.createIndex(indexName, keyPath, opts || { unique: false });
                };
                if (!db.objectStoreNames.contains('workspaces')) db.createObjectStore('workspaces', { keyPath: 'id' });
                if (!db.objectStoreNames.contains('conversations')) {
                    const s = db.createObjectStore('conversations', { keyPath: 'id' });
                    s.createIndex('workspaceId', 'workspaceId', { unique: false });
                }
                if (!db.objectStoreNames.contains('files')) {
                    const s = db.createObjectStore('files', { keyPath: 'id' });
                    s.createIndex('workspaceId', 'workspaceId', { unique: false });
                    s.createIndex('wsPath', ['workspaceId', 'path'], { unique: true });
                }
                // ── v2 ────────────────────────────────────────────────────────────────
                // ① updatedAt 索引：同步要"按改动时间拿键"。getAll() 必须把每条记录的正文解码
                //    出来（真机库 174.8MB，单次实测 789ms）；索引游标只返回 (updatedAt, id)，
                //    一个字节的正文都不碰。
                ensureIndex('conversations', 'updatedAt', 'updatedAt');
                ensureIndex('files', 'updatedAt', 'updatedAt');
                // ② syncMeta：每条实体"上次算出的摘要 + 上次同步时的样子"。
                //    相当于 git 的 index（stat cache）—— 用它启动时只对真正变过的条目重算
                //    digest，而不是把整库读出来重算一遍。
                if (!db.objectStoreNames.contains('syncMeta')) {
                    const m = db.createObjectStore('syncMeta', { keyPath: 'id' });
                    m.createIndex('kind', 'kind', { unique: false });
                }
            };
            req.onsuccess = () => {
                if (settled) { try { req.result.close(); } catch { /* 已经关了 */ } return; }
                settled = true;
                clearTimeout(giveUp);
                const db = req.result;
                // 别的标签页要升级库时主动让开：占着不放正是上面那个 blocked 的来源。
                try { db.onversionchange = () => { try { db.close(); } catch { /* ignore */ } }; } catch { /* ignore */ }
                resolve(db);
            };
            req.onerror = () => {
                if (settled) return;
                settled = true;
                clearTimeout(giveUp);
                reject(req.error || new Error('无法打开 IndexedDB'));
            };
        });
    })().catch((e) => {
        ST.dbPromise = null;
        throw e;
    });
    return ST.dbPromise;
}

// 请求成功不等于事务已落盘；只在回调与事务都成功后报告成功。
// 回调抛错（包括 put 的 DataCloneError）必须 abort，不能提交前面的 clear/put。
export async function withStoresCommit(storeNames, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, mode);
        let result;
        let callbackDone = false;
        let committed = false;
        const finish = () => { if (callbackDone && committed) resolve(result); };
        const fail = (error) => {
            try { tx.abort(); } catch { /* 事务可能已经结束 */ }
            reject(error);
        };
        tx.oncomplete = () => { committed = true; finish(); };
        // 出错时把"哪个库、什么模式、底层错误名"一起带出来。
        // 只写一句"事务失败"时，从调用方完全看不出是唯一约束、还是 store 不存在：
        // tx.error 常常已经是 null（error 事件走完就被清理），这时名字就只剩这句通用的。
        const why = () => {
            const e = tx.error;
            const tag = storeNames + '/' + mode;
            if (e) return new Error('事务失败[' + tag + '] ' + (e.name || '') + ': ' + (e.message || ''));
            return new Error('事务失败[' + tag + ']（底层错误已被回收）');
        };
        tx.onerror = () => fail(why());
        tx.onabort = () => reject(why());
        try {
            Promise.resolve(fn(tx)).then((value) => {
                result = value;
                callbackDone = true;
                finish();
            }, fail);
        } catch (e) {
            fail(e);
        }
    });
}

export function withStore(storeName, mode, fn) {
    return withStoresCommit(storeName, mode, (tx) => fn(tx.objectStore(storeName), tx));
}

export function memFileKey(wsId, path) {
    return wsId + '::' + path;
}

// ══ 按需拉正文的地基（计划 §3）════════════════════════════════════════════
//
// 背景：新设备/清过站点数据的设备启动时，本机什么都没有 —— 老行为是**一次把全部
// 对话正文与文件正文拉下来**（真机实测约 79.6MB / 133 个实体）。这一层要做的只有一件事：
// 启动时只建**占位记录**（元数据齐全、正文没有），正文在真正被读到/被写入时才取回来。
//
// ── 占位记录的唯一判据：`bodyMissing === true` ─────────────────────────────
// 它就是这句承诺的字面意思，而且**不进任何 digest 计算**（`entityJson` 不认这个字段），
// 所以它既不会被当成"内容变过"，也不会让两端算出不同指纹。
//
// 这里刻意**不**在 IndexedDB 里新开一张"占位表"（那要升 DB_VERSION，要在用户浏览器上跑迁移）。
// 占位记录就存在它本来该在的地方（conversations / files / workspaces store），只是少一个正文。
// 代价是"写路径可能把一个只剩元数据的记录写回去"，所以下面有两道闸：
//   ① 本节的 `ensureEntityBody()`：单一闸门，读路径与写路径都从这里过；
//   ② `__putRecord()` / `assertEntityWritable()`：**store 层的结构闸** ——
//      任何把 `bodyMissing: true` 的记录写进库的尝试一律抛错（见下面 storePut / storeDelete 的注释）。
// ② 存在的理由：①靠"每个调用点都记得调"，②靠"记录本身带着标记"，后者不依赖记性。
// 本任务书里点名的最危险失败模式就是"把还没取回来的正文当空的写回去"，所以这里宁可贵一点。

/** 读侧"这条正文还没从服务器取回来"的**统一错误**。绝不返回空内容冒充"它就是空的"。 */
export class EntityBodyMissingError extends Error {
    constructor(kind, id) {
        super('这条' + (kind === 'file' ? '文件' : '内容') + '还没从服务器取回来（正文按需拉取：'
            + '本机只有它的元数据）。'
            + '取回来之前**不能读也不能写** —— 把"还没取"当成"是空的"会把服务器上那份真内容覆盖掉。');
        this.name = 'EntityBodyMissingError';
        this.code = 'ofai_entity_body_missing';
        this.entityKind = kind;
        this.entityId = id;
    }
}

/** 这条记录是不是"只有元数据、正文还没取回来"的占位记录。 */
export function isPlaceholderRecord(rec) {
    // `__ofaiNoBodyMissingMark`（测试台反向对照，生产永不设置）：把标记整个关掉 ——
    // 那就是"把还没取回来的正文当成是空的"那种做法，用来证明下游断言真的在盯这件事。
    if (globalThis.__ofaiNoBodyMissingMark) return false;
    return !!(rec && rec.bodyMissing === true);
}

/**
 * 文件实体的身份键：`workspaceId\u0000path`。
 *
 * 口径必须与 account-sync.js 的 fileEntityKey() **逐字一致**（那边是同一个形状、同一套用法）。
 * 这里刻意不 import 它：account-sync.js 静态 import 本模块，反向再静态 import 回去就成环。
 * 单行、无分支、无版本差异 —— 抄一份的风险是"两边漂移"，所以这条注释就是它的守卫：
 * 改任何一边都必须同时改另一边（harness_sync_lazy 有一条断言直接钉这两个函数同值）。
 */
export function fileEntityKey(workspaceId, path) {
    return String(workspaceId) + '\u0000' + String(path);
}

// ══ 删除墓碑（计划 §4：删除跨设备生效）══════════════════════════════════════
//
// 问题：`applyPackToStores` 按 id 合并、**保留本机独有条目**（那是有意的数据安全设计）。
// 代价是"一端删除"永远不会传播：另一端没删过，下次同步还会把删掉的那条推回来 ——
// 用户看到的就是"删掉的对话又复活"。
//
// 做法：本机删除时记一条**墓碑**（{kind,id,seq}），墓碑永久保留、跟着账号备份走（单独一个文件，
// 见 account-sync.js 的 ofai-account-sync.tombstones.json）。另一台设备拉到墓碑后：
//   · 本机那条的 `rev ≤ 墓碑.seq` → 真的删掉（这条从来没被重新写过）；
//   · 本机那条的 `rev >  墓碑.seq` → 保留（删除之后它被重新创建/导入过，见下）。
//
// ── 序号为什么必须是**单调计数器**、而且必须在 persist 层统一分配 ──────────────
// 判据 `rev ≤ seq` 里两边必须是同一把尺子。所以：
//   · `ST._tombNextSeq` 是本机"下一次写实体用几号"，写任何会话/文件/工作区都 +1，
//     每记一条墓碑也 +1 —— 于是**删除之后重建的同 id，rev 一定严格大于那条墓碑的 seq**，
//     不会被永久压死（任务书里点名的最危险失败模式）。
//   · 任何一次同步（拉或推）看到远端更高的序号，都把它抬上来（noteTombstoneSeq），
//     这样本机分配的号不会落在对端已经用过的号后面。
//   · 绝不用墙钟：两台设备的时钟差可以任意大，而序号只需要单调整。
//   · 号只是"变没变/谁更新"，不是安全用途；数值大小没有别的含义。
//
// 持久化刻意用 localStorage（键都带 `ofai_tombstone_` / `ofai_entity_seq_` 前缀）：
//   · 它是**按设备**的（换浏览器就该归零重来，那正是"另一台设备"的语义）；
//   · 不进酒馆账号设置 —— 那份设置是**服务端**的，放进去就等于两台设备共用一把计数器。
export const TOMBSTONE_STORE_KEY = 'ofai_tombstone_v1';
export const ENTITY_SEQ_KEY = 'ofai_entity_seq_v1';

export function localStorageArea() {
    try {
        if (typeof localStorage === 'undefined' || !localStorage) return null;
        return localStorage;
    } catch { return null; }
}

export function readJsonArea(key) {
    const a = localStorageArea();
    if (!a) return null;
    try {
        const raw = a.getItem(accountLocalKey(key));
        if (!raw) return null;
        return JSON.parse(raw);
    } catch { return null; }
}

export function writeJsonArea(key, value) {
    const a = localStorageArea();
    if (!a) return;
    try { a.setItem(accountLocalKey(key), JSON.stringify(value)); } catch { /* 写不上就退化成"只在内存里" */ }
}

/** 身份键：墓碑与实体序号共用（`kind|id`；文件实体的 id 就是 `workspaceId\u0000path`）。 */
export function tombKey(kind, id) { return String(kind) + '|' + String(id); }

// 内存里那份墓碑表：`kind|id` -> seq。持久化是 localStorage，这里只是同一次页面加载的缓存。
// "下一次写实体用几号"。

export function ensureTombstonesLoaded() {
    if (ST._tombstones) return ST._tombstones;
    const raw = readJsonArea(TOMBSTONE_STORE_KEY);
    ST._tombstones = new Map();
    if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach((k) => {
            const v = Number(raw[k]) || 0;
            if (v > 0) ST._tombstones.set(String(k), v);
        });
    }
    // base：内存里最高的墓碑序号与持久化的"下一个实体号"取大者。
    let max = 0;
    ST._tombstones.forEach((v) => { if (v > max) max = v; });
    const persisted = Number(readJsonArea(ENTITY_SEQ_KEY)) || 0;
    if (!Number.isFinite(ST._tombNextSeq) || ST._tombNextSeq === null || ST._tombNextSeq < 1) ST._tombNextSeq = Math.max(max, persisted) + 1;
    return ST._tombstones;
}

export function persistTombstones() {
    const out = {};
    let max = 0;
    ST._tombstones.forEach((v, k) => { out[k] = v; if (v > max) max = v; });
    writeJsonArea(TOMBSTONE_STORE_KEY, out);
    writeJsonArea(ENTITY_SEQ_KEY, Math.max(max, (ST._tombNextSeq || 1) - 1));
}

/** 下一次可用的序号（预支一个号）。写实体、记墓碑都走这里。 */
export function takeSeq() {
    ensureTombstonesLoaded();
    const v = ST._tombNextSeq;
    ST._tombNextSeq += 1;
    writeJsonArea(ENTITY_SEQ_KEY, ST._tombNextSeq - 1);
    return v;
}

/**
 * **仅供测试台**：把"本设备"的墓碑表与序号计数器从 localStorage 里抹掉（只清自家前缀）。
 *
 * 测试台为什么需要它：墓碑表是**按设备**的，而所有测试台共用同一个来源
 * （127.0.0.1:8899）。一个测试台留下的墓碑会被下一个测试台读到 —— 于是它的清单里
 * **凭空多出一个墓碑文件**（实测踩过：harness_force_migrate 的"145 个实体文件"变成 146）。
 * 真机上不存在这个问题（一台设备一份存储），所以这只是让测试环境也符合那条前提。
 *
 * ⚠️ 刻意**不**在模块加载时自动做（那是生产代码，会在用户每次开页面时清掉他自己的墓碑表 ——
 * 删除记录一被清掉，对端就会把删掉的东西复活）。只有测试台显式调用它。
 */
export function clearTombstoneLocalStorageForTest() {
    const a = localStorageArea();
    if (!a) return 0;
    const drop = [];
    try {
        for (let i = 0; i < a.length; i++) {
            const k = a.key(i);
            if (k && ((k.indexOf('ofai_tombstone_') === 0 || k.indexOf('ofai_entity_seq_') === 0)
                || (k.indexOf(accountLocalKey('ofai_tombstone_')) === 0 || k.indexOf(accountLocalKey('ofai_entity_seq_')) === 0))) drop.push(k);
        }
        drop.forEach((k) => a.removeItem(k));
    } catch { /* 读不到就什么都不做 */ }
    return drop.length;
}

/** **仅供测试台**：把墓碑表与序号计数器清空（模拟"另一台设备"/重新加载页面）。 */
export function resetTombstoneStateForTest() {
    ST._tombstones = new Map();
    ST._tombNextSeq = 1;
    const a = localStorageArea();
    if (a) { try { a.removeItem(accountLocalKey(TOMBSTONE_STORE_KEY)); a.removeItem(accountLocalKey(ENTITY_SEQ_KEY)); } catch { /* ignore */ } }
}

/** 本机序号计数器现在的值（下一次会分配到的号）。测试台/诊断用。 */
export function entitySeqNow() {
    ensureTombstonesLoaded();
    return ST._tombNextSeq;
}

/**
 * **仅供测试台**：给一批记录盖序号戳，等价于"这些记录是走真实写入口写进本机的"。
 *
 * 为什么必须有它：`replaceAllStores()` 是**同步把远端内容写回**那条路（不盖序号，见它的注释），
 * 而测试台摆初始数据用的就是它。于是测试台手工摆出来的记录全都是 `rev` 缺省（= 0），
 * 遇到一条墓碑就会被删 —— 测出来的不是产品行为，而是"测试台没按真实入口造数据"。
 * 真机上本机的新建/导入都经 `storePut`（或 createWorkspace/renameWorkspace 里那一处），
 * 那些入口自己会盖章。这里只是把同一件事在测试台里补上。
 * 返回**最后一个分配到的号**（测试台要断言"这条的 rev > 墓碑 seq"时用它）。
 */
export function stampSeqsForTest(list) {
    let last = 0;
    (Array.isArray(list) ? list : []).forEach((rec) => {
        if (!rec) return;
        rec.rev = takeSeq();
        last = rec.rev;
    });
    return last;
}

/**
 * 把"见过的最大的号"抬上来（拉/推出同步时用：远端有更高的号，本机分配的号必须排在它后面）。
 * 单调：只增不减。返回抬完之后的计数器值。
 */
export function noteObservedSeq(n) {
    ensureTombstonesLoaded();
    const v = Number(n) || 0;
    if (v >= ST._tombNextSeq) {
        ST._tombNextSeq = v + 1;
        writeJsonArea(ENTITY_SEQ_KEY, v);
    }
    return ST._tombNextSeq;
}

/**
 * 一条实体记录在写入前的序号戳。
 * ⚠️ 这个字段**不进任何 digest**（account-sync 的 entityJson 是白名单序列化）：
 * 它只用于"这条比墓碑新还是旧"，把它算进内容哈希会让每次写入都被判成"内容变了"。
 */
export function stampSeq(rec) {
    // 墓碑/占位一类"不是用户内容"的记录不参与（占位记录没有正文，它的号由清单那边带）。
    if (globalThis.__ofaiNoEntitySeqStamp) return;
    if (!rec || rec.bodyMissing === true) return;
    if (globalThis.__ofaiTombstoneOnWrite) {
        // 反向控制（生产永不设置）：把"每一次写实体"也当成一次删除 —— 于是重建的同 id
        // 拿到的号与墓碑同值（`rev ≤ seq`）→ 会被删掉。用来证明"重建保留"那条断言不是恒真。
        try { recordTombstones([{ kind: String(rec.kind || 'conversation'), id: String(rec.id) }]); } catch { /* ignore */ }
    }
    // ── 取回正文（占位 → 有正文）这一下也要排在"服务器上那条的号"之后 ──────────────
    // 为什么：占位记录身上带着从清单抄来的 `bodyMissingMeta.seq`（= 服务器上那份是谁写的、
    // 几号）。把这条取回来之后它就是本机真实的一版了，它的 `rev` 必须 **≥** 那个号 ——
    // 否则用户接着删掉它时，墓碑的号会低于服务器清单里那条的号，对端会判"它比墓碑新"
    // 而**不删**，删除就传不过去（实测被 harness_sync_tombstone ⑧b 抓住）。
    // 抬计数器是单调的（只增不减），所以不会把别的号压小。
    const phSeq = Number(rec.bodyMissingMeta && rec.bodyMissingMeta.seq) || 0;
    if (phSeq > 0) noteObservedSeq(phSeq);
    rec.rev = takeSeq();
}

/** 从一条本机记录上读它的序号（老记录没有这个字段 → 0）。 */
export function entityRevOf(rec) {
    const v = Number(rec && rec.rev);
    return Number.isFinite(v) && v > 0 ? v : 0;
}

/** 墓碑表快照：`{ seq, count }`（seq = 最高序号，写进清单/探针的就是它）。 */
export function tombstoneState() {
    const m = ensureTombstonesLoaded();
    let max = 0;
    m.forEach((v) => { if (v > max) max = v; });
    return { seq: max, count: m.size };
}

/**
 * **不抛的**墓碑汇总：给"会被测试台按函数体抽出来单独跑"的那几个函数用
 * （probe_merge*.mjs / probe_sync_guard.mjs 把 buildManifest 抽进 AsyncFunction，
 * 那种环境里解析不到本模块的标识符，直接引用会 ReferenceError 把整条路打断）。
 * 抽出去的环境里拿不到 → 报 0，"墓碑汇总"这一项退化成"没有墓碑"，其它行为一个字不变。
 */
export function tombstoneStateSafe() {
    try { return tombstoneState(); } catch { return { seq: 0, count: 0 }; }
}

/**
 * 这条实体"还被墓碑压着"吗（= 上行侧不许再推它，否则会把删除推回来）。
 *
 * 判据与"应用墓碑"严格同一套：`rev ≤ 墓碑.seq` → 压着（删除之后没被重写过）；
 * `rev > 墓碑.seq` → 不压（删除之后重建/导入过，要放行）。
 */
/**
 * 这条实体是不是被**别的设备**删掉的（墓碑来自服务器）。
 * 上行侧用它挡"复活"：本机还在往里写，但那条已经被另一端删了 —— 不再推上去。
 * 本机自己的删除不走这条（重建同 id 仍然能上去）。
 */
export function isRemoteTombstoned(kind, id) {
    try {
        if (globalThis.__ofaiTombstoneGateOff) return false;
        const s = globalThis.__ofaiRemoteTombstones;
        return !!(s && s.has && s.has(tombKey(kind, id)));
    } catch { return false; }
}
export function isTombstoned(kind, id, rev) {
    if (globalThis.__ofaiTombstoneGateOff) return false;
    const seq = Number(ensureTombstonesLoaded().get(tombKey(kind, id))) || 0;
    if (!seq) return false;
    const r = Number(rev);
    return (Number.isFinite(r) && r > 0 ? r : 0) <= seq;
}

/**
 * 记若干条墓碑（删除路径调用）。一条一条按最大序号合并 —— 同一条被删两次取大的那个。
 *
 * ⚠️ 序号取"这条实体当前的 rev 与本机计数器"的较大者：
 *   · 本机见过它（rev 有值）→ 墓碑的号必须 ≥ 它的 rev，否则下次同步判"rev > seq"保留它，删除就白删了；
 *   · 本机只有占位记录（从没读过正文、rev 是清单里抄来的）→ 同样按清单的号抬上去；
 *   · 完全没有的（老数据 rev=0）→ 用计数器当下的号，恒 > 0，老记录照旧会被删。
 * 只调**一次** takeSeq()：一次删除动作算一个号，于是同一次删掉的工作区与它下面所有文件
 * 排在同一个号上 —— 重建工作区时它们会一起被放行（不会出现"工作区回来了、文件却被压死"）。
 */
export function recordTombstones(list, opts) {
    const items = (Array.isArray(list) ? list : []).filter((x) => x && x.kind && x.id != null && String(x.id) !== '');
    if (!items.length) return 0;
    /* 本次会话**真的按了删除**的那些键。发布侧只对这批键应用墓碑（`sync/publish.js`），
     * 历史墓碑不再有资格把服务器上还活着的条目摘掉 —— 墓碑是历史，分片是现状。
     * 现场：线上「默认工作区」被 12-04 一条清理墓碑压着，任何设备一发布就整片消失。 */
    try {
        /* `opts.seed` = 从服务器清单抄进来的历史墓碑（`sync/shard-io.js` 读根时调的），
         * 它们**不算本次会话的删除意图**，不进这个集合 —— 否则抄一次，以后每次发布
         * 都拿它把服务器上还活着的条目摘掉（19:30 实测：工作区 10 → 8 正是这条路）。 */
        if (!(opts && opts.seed)) {
            if (!(globalThis.__ofaiSessionTombstones instanceof Set)) globalThis.__ofaiSessionTombstones = new Set();
            for (const it of items) globalThis.__ofaiSessionTombstones.add(tombKey(it.kind, it.id));
        }
    } catch { /* 记不住就退回老路 */ }
    const m = ensureTombstonesLoaded();
    // 这次删除动作独占一个号（= takeSeq() 的返回值），而且要把计数器**推进到它之后**：
    // 下一次写实体（= 重建同一个 id）拿到的号严格更大 → `rev > seq` → 不会被永久压死。
    //
    // ⚠️ `opts.seed`（从服务器清单抄进来的历史墓碑，sync/shard-io.js 每次读根都调）**绝不能**
    // 预支新号：那样每次读一遍清单，墓碑表里所有历史条目的号都会被抬到"现在"，
    // 于是本机觉得"有我方新删除"→ 写墓碑文件 → 对端看到墓碑序号变了 → 又整份拉取 → 又读根
    // → 又抬号…… 两台设备之间就成了每几秒一次的死循环（2026-12-15 测试台实测：
    // 每 4 秒左右墓碑文件被重写一次，entries 全是同一个新号）。抄来的条目保留它自己的号即可。
    const seeded = !!(opts && opts.seed);
    const baseline = seeded ? 0 : takeSeq();
    let stamped = 0;
    let maxStamped = 0;
    items.forEach((it) => {
        const k = tombKey(it.kind, it.id);
        const need = Math.max(baseline, Number(it.rev) || 0, Number(it.seq) || 0);
        if (!need) return;
        if ((Number(m.get(k)) || 0) >= need) return;
        m.set(k, need);
        if (need > maxStamped) maxStamped = need;
        stamped += 1;
    });
    if (stamped) {
        noteObservedSeq(Math.max(baseline, maxStamped));
        persistTombstones();
    }
    return stamped;
}

/** 远端墓碑并进本机表（只增不减：同一条取较大的号）。返回 { added, updated, seq, count }。 */
export function mergeTombstones(entries) {
    const m = ensureTombstonesLoaded();
    let added = 0;
    let updated = 0;
    let maxSeq = 0;
    (Array.isArray(entries) ? entries : []).forEach((e) => {
        if (!e || !e.kind || e.id == null || String(e.id) === '') return;
        const seq = Number(e.seq) || 0;
        if (seq > maxSeq) maxSeq = seq;
        if (!seq) return;
        const k = tombKey(e.kind, e.id);
        /* 记一下"这条墓碑是从服务器抄来的"（= 另一台设备按下的删除）。
         * 为什么要分来源：本机自己删掉再重建（同 id）是合法操作，`isTombstoned` 的
         * `rev > seq` 已经放过它；但**别的设备删掉之后本机还在往里写**（生成中）就不该
         * 再把它推上去 —— 那是把用户已经删掉的东西复活（实测 117 T2）。
         * 所以上行侧对"远端墓碑"另开一道硬闸（`isRemoteTombstoned`）。 */
        try {
            if (!(globalThis.__ofaiRemoteTombstones instanceof Set)) globalThis.__ofaiRemoteTombstones = new Set();
            globalThis.__ofaiRemoteTombstones.add(k);
        } catch { /* 记不住就退回老路 */ }
        const cur = Number(m.get(k)) || 0;
        if (cur === 0) { m.set(k, seq); added += 1; }
        else if (seq > cur) { m.set(k, seq); updated += 1; }
    });
    if (added || updated || maxSeq) {
        noteObservedSeq(maxSeq);
        persistTombstones();
    }
    const st = tombstoneState();
    return { added, updated, seq: st.seq, count: st.count };
}

/** 本机墓碑表导出成墓碑文件的 entries（按 id 排序，输出稳定）。 */
export function tombstoneEntries() {
    const m = ensureTombstonesLoaded();
    const out = [];
    m.forEach((seq, k) => {
        const at = k.indexOf('|');
        out.push({ kind: k.slice(0, at), id: k.slice(at + 1), seq });
    });
    out.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
    return out;
}

/**
 * 应用远端墓碑：本机有该 id 时 —— `rev ≤ seq` 删除、`rev > seq` 保留。
 *
 * ⚠️ 只在**本机读到墓碑文件**时调用（调用方负责把远端文件并进本机表）。
 * 判据与 isTombstoned 是同一套，不抄第二份：两边漂移的后果是"推送侧不推、拉取侧却删"
 * 或者反过来（删除不生效 / 删掉重建的），都是静默错。
 *
 * 返回值只报实际发生的事（任务书 §8.3 的口径：执行态一律按真实结果报）。
 */
export async function applyTombstones(entries) {
    const list = (Array.isArray(entries) ? entries : []).filter((x) => x && x.kind && x.id != null);
    const out = { removed: 0, keptNewer: 0, missing: 0, byKind: { workspace: 0, conversation: 0, file: 0 } };
    if (!list.length) return out;
    // 本机现状：**按 id 取**，不再整库 dump。
    // 墓碑是"对端删过的那几条"，通常个位数；而原来那句 `dumpAllStores()` 会把整库正文
    // 读成 JS 对象（真机 536 MB → 堆 3 GB，2026-12-06 的 OOM 现场之一）。
    const localOf = async (t) => {
        const kind = String(t.kind);
        const id = String(t.id);
        if (kind === 'file') {
            // files 的键就是 `workspaceId\u0000path`（与 fileEntityKey 同形），直接 get。
            if (OFAI.idbAvailable) {
                const hit = await withStore('files', 'readonly', (store) => idbRequest(store.get(id))).catch(() => null);
                return hit || null;
            }
            const sep = id.indexOf('\u0000');
            const wsId = sep >= 0 ? id.slice(0, sep) : '';
            const path = sep >= 0 ? id.slice(sep + 1) : '';
            return mem.files.get(memFileKey(wsId, path)) || null;
        }
        const storeName = kind === 'conversation' ? 'conversations' : 'workspaces';
        if (OFAI.idbAvailable) {
            const hit = await withStore(storeName, 'readonly', (store) => idbRequest(store.get(id))).catch(() => null);
            return hit || null;
        }
        const src = kind === 'conversation' ? mem.conversations : mem.workspaces;
        return src.get(id) || null;
    };

    for (const t of list) {
        const kind = String(t.kind);
        const id = String(t.id);
        const seq = Number(t.seq) || 0;
        if (!seq) continue;
        // eslint-disable-next-line no-await-in-loop
        const rec = await localOf(t);
        if (!rec) { out.missing += 1; continue; }
        if (isTombstoned(kind, id, entityRevOf(rec))) {
            // eslint-disable-next-line no-await-in-loop
            await removeRecordByKind(kind, rec);
            out.removed += 1;
            out.byKind[kind] = (out.byKind[kind] || 0) + 1;
        } else {
            out.keptNewer += 1;
        }
    }
    return out;
}

/** 按种类把一条记录从库里删掉（墓碑的落地动作；与各 delete 函数同一套写入方式）。 */
export async function removeRecordByKind(kind, rec) {
    if (kind === 'workspace') {
        if (OFAI.idbAvailable) await withStore('workspaces', 'readwrite', (store) => { store.delete(rec.id); });
        mem.workspaces.delete(rec.id);
        return;
    }
    if (kind === 'conversation') {
        if (OFAI.idbAvailable) await withStore('conversations', 'readwrite', (store) => { store.delete(rec.id); });
        mem.conversations.delete(rec.id);
        OFAI.queuedSends = (OFAI.queuedSends || []).filter((q) => q && q.conversationId !== rec.id);
        return;
    }
    if (OFAI.idbAvailable) await withStore('files', 'readwrite', (store) => { store.delete(rec.id); });
    mem.files.delete(memFileKey(rec.workspaceId, rec.path));
}

/** 读取占位记录上记的那些元数据（取正文时要用）。 */
export function placeholderMetaOf(rec) {
    if (!isPlaceholderRecord(rec)) return null;
    const m = rec.bodyMissingMeta && typeof rec.bodyMissingMeta === 'object' ? rec.bodyMissingMeta : {};
    return { path: String(m.path || ''), kind: String(m.kind || rec.kind || ''), at: Number(m.at) || 0 };
}

// 取正文请求计数（"只取被读到的那几条"这件事的唯一实测口径）。
// 为什么必须有：这一轮的承诺是"启动时实体 GET = 0、读一条才 GET 一次"——
// 没有计数就只能靠"结果对不对"间接猜，而结果对有很多种原因（正好是假绿的温床）。
export const lazyBodyCounts = { fetch: 0, fail: 0, bytes: 0, byKind: { conversation: 0, file: 0, workspace: 0 } };
/** 取正文的请求计数快照（测试台/诊断用）。按种类分开数 —— 白名单会**故意**取权限文件。 */
export function lazyBodyStats() {
    return { ...lazyBodyCounts, byKind: { ...lazyBodyCounts.byKind } };
}
/** **仅供测试台**：把计数清零，建立"从这里开始数"的基线。 */
export function resetLazyBodyStats() {
    lazyBodyCounts.fetch = 0;
    lazyBodyCounts.fail = 0;
    lazyBodyCounts.bytes = 0;
    lazyBodyCounts.byKind = { conversation: 0, file: 0, workspace: 0 };
}

// 同一条实体被并发读到（列表渲染 + 预览 + 同步轮询）时只发一次请求：
// 记录 -> Promise。没有它，同一轮里可能对同一条发 2~3 次 GET（数字就不干净了）。
export const inflightBodies = new Map();

// ── 写路径的结构闸 ───────────────────────────────────────────────────────
// 记录 -> 该 id 目前是"占位"这件事。**只是加速与诊断**：判据永远是记录自己的 bodyMissing
// （见 assertEntityWritable），所以这张表漏更新也不会放过一次危险的写。
export const placeholderIndex = new Map();
export function placeholderKey(kind, id) { return String(kind) + '|' + String(id); }

// ══ 占位记录的键级表（localStorage）══════════════════════════════════════════
// 拉取侧要回答"本机这条有没有正文"。判据长在记录上（bodyMissing），而读它就得把正文
// 一起 getAll 出来 —— 2026-12-06 那场 OOM 正是整库读出来的（536 MB × 3 遍）。
// 所以另存一张小表：{ 'kind|id': { digest, path, seq, at } }，一条几十字节。
//   · 写占位 → notePlaceholderRecord 里记；
//   · 正文取回来 → forgetPlaceholder 里删；
//   · 整库 dump 时 → refreshPlaceholderIndexFromStores 顺手校准。
// 它只是**加速表**：拿它做决定的地方必须再核对记录自己的 bodyMissing（漏了只多读一次，
// 不会把占位误判成"有正文"；反过来"把有正文的当成占位"才危险，所以核对不能省）。
export const PH_DIGEST_KEY = 'ofai_ph_digests_v1';
let phDigestMap = null;
let phDigestTimer = 0;
function phDigestAll() {
    if (phDigestMap) return phDigestMap;
    let obj = null;
    try { obj = readJsonArea(PH_DIGEST_KEY); } catch { obj = null; }
    phDigestMap = new Map(Object.entries(obj && typeof obj === 'object' ? obj : {}));
    return phDigestMap;
}
function phDigestFlushSoon() {
    if (phDigestTimer) return;
    // 200ms 合并写：建占位是成批的（一次几百条），一条一写 localStorage 会卡住主线程。
    phDigestTimer = setTimeout(() => {
        phDigestTimer = 0;
        try { writeJsonArea(PH_DIGEST_KEY, Object.fromEntries(phDigestAll())); } catch { /* 写不上就只在内存里 */ }
    }, 200);
    if (phDigestTimer && typeof phDigestTimer.unref === 'function') phDigestTimer.unref();
}
/** 记下"这条是占位 + 清单里那份的指纹"。meta 就是 bodyMissingMeta。 */
export function notePlaceholderDigest(kind, id, meta) {
    try {
        if (id == null) return false;
        const m = (meta && typeof meta === 'object') ? meta : {};
        phDigestAll().set(placeholderKey(kind, id), {
            digest: String(m.digest || ''),
            path: String(m.path || ''),
            seq: Number(m.seq) || 0,
            at: Number(m.at) || Date.now(),
        });
        phDigestFlushSoon();
        return true;
    } catch { return false; }
}
/** 正文已经取回来（或这条被删了）：从表里摘掉。 */
export function forgetPlaceholderDigest(kind, id) {
    try {
        if (phDigestAll().delete(placeholderKey(kind, id))) phDigestFlushSoon();
    } catch { /* ignore */ }
}
/** 查一条占位记录的指纹（不是占位 → null）。 */
export function placeholderDigestOf(kind, id) {
    const e = phDigestAll().get(placeholderKey(kind, id));
    return e ? { ...e } : null;
}
/** 整张表的只读快照（键形如 'kind|id'）。 */
export function placeholderDigestTable() {
    return new Map(phDigestAll());
}
/** 这条 id 现在是不是占位（测试台/诊断用）。 */
export function placeholderIds(kind) {
    const pre = kind ? String(kind) + '|' : '';
    const out = [];
    placeholderIndex.forEach((v, k) => { if (!pre || k.startsWith(pre)) out.push(k.slice(pre.length)); });
    return out;
}

/**
 * 写一条记录之前问一句："它的正文取回来了吗？"
 *
 * 为什么每个写路径都要过这一道（而不是只在"看起来危险"的那几条上过）：
 * 占位记录长得和一条**空**会话/空文件一模一样，任何"整体写回"的路径都会把那份元数据
 * 连着"没有正文"一起写下去 —— 对同步来说那就是"本机把这条改成了空"，轻则白推一次，
 * 重则用空正文覆盖服务器上那份真内容。所以判据放在这里、由记录自己带着，不靠调用点记性。
 *
 * 允许"已经是占位就再写一次占位"（幂等）：创建占位记录这条路本身要能走通。
 */
export function assertEntityWritable(rec, { allowPlaceholder = false } = {}) {
    if (!isPlaceholderRecord(rec)) return;
    if (allowPlaceholder) return;
    throw new EntityBodyMissingError(String(rec.kind || 'conversation'), String(rec.id || ''));
}

/** 供 account-sync 在"刚建出来的占位记录"上用：把它登记进占位表。 */
export function notePlaceholderRecord(rec) {
    if (!isPlaceholderRecord(rec)) return false;
    const k = rec.kind || 'conversation';
    placeholderIndex.set(placeholderKey(k, rec.id), true);
    // 键级表一起记：刷新页面后"这条是占位"仍答得出来（不靠整库读）。
    try { notePlaceholderDigest(k, rec.id, rec.bodyMissingMeta || {}); } catch { /* 表漏了只多读一次 */ }
    return true;
}

/** 供 account-sync 在换掉/删掉占位记录后用：把它从占位表里摘掉。 */
export function forgetPlaceholder(kind, id) {
    placeholderIndex.delete(placeholderKey(kind, id));
    try { forgetPlaceholderDigest(kind, id); } catch { /* ignore */ }
}

/** store.put 的统一入口：先过写闸，再盖序号戳，再写。宁可抛错，也不写半个字节。 */
// ── 同步索引 syncMeta（v2）───────────────────────────────────────────────────
// 这一层就是 git 的 index（stat cache）：记住每条实体"上次算出的摘要 + 当时的 updatedAt"。
// 有它，启动同步只需要 (a) 拿 updatedAt 索引里的键、(b) 跟这张表比、(c) 只对变过的条目
// 读正文算 digest —— 而不是每次把 174.8MB 整库 getAll() 出来重算一遍（实测单次 789ms）。
//
// 一致性策略：**允许偷懒，但必须能自愈**。
//   · 写入路径（storePut）标脏是异步批量的，极端情况下可能丢一拍；
//   · reconcileSyncMeta() 用 updatedAt 索引反向核对，把"索引里有了、表里没有/对不上"的
//     条目重新标脏。所以漏标不会变成"改了的东西传不上去"。
export const SYNC_META_KIND = { conversations: 'conv', files: 'file', workspaces: 'ws' };
export const syncMetaKey = (kind, id) => kind + ':' + id;
export const dirtyMeta = new Map();
// 每条实体**服务器上那一份**的摘要（= 上次同步成功时的 digest）。
// 为什么要单独一张：本机一改，syncMeta 里的 digest 就被清空（那是"还没算过"的意思），
// 可"增量回写前先核对历史文件哈希"要的正是**改之前**那个值 —— 它不能被清掉。
// 内存一份，同时抄进 syncMeta 的 base 字段（刷新页面后还能读回来）。
export const entityBase = new Map();
export function entityBaseDigest(kind, id) {
    try { return String(entityBase.get(syncMetaKey(String(kind || ''), id)) || ''); } catch { return ''; }
}

export function queueDirtyMeta(storeName, rec) {
    const kind = SYNC_META_KIND[storeName];
    if (!kind || !rec || rec.id == null) return;
    // ── 这里的 entityId 必须是**同步侧认识的那个身份**，不能直接用库主键 ──────────
    // 会话和工作区的主键就是 id，两边一致；文件不一样：库里这条记录的主键是 `file_xxxx`，
    // 而清单、ensureEntityBody、pullEntityIfStale 全用 `workspaceId\u0000path` 说话。
    // 早先这里存的是 `file_xxxx`，于是"本地这条改过没有"这件事在按路径问到的时候永远查不到 ——
    // 表现出来就是：AI 写完文件立刻读回来核对，校验侧看不到脏标记，只好按旧摘要判"和远端一样"。
    // 现在统一成 fileEntityKey 的形状，两种查询（主键 / 路径）都能落到同一条记录上。
    const entityId = (storeName === 'files' && rec.workspaceId != null && rec.path)
        ? fileEntityKey(rec.workspaceId, rec.path)
        : rec.id;
    const id = syncMetaKey(kind, entityId);
    const entry = {
        id, kind, entityId,
        updatedAt: Number(rec.updatedAt) || Date.now(),
        // size 也记上：算"整库有没有变"的指纹要用它，而那个指纹必须能在**不读正文**的
        // 前提下算出来（见 syncMetaFingerprint）。
        size: Number(rec.size) || 0,
        seenAt: Date.now(),
        // digest 置空 = "这一条的摘要不再可信"。同步侧看到空 digest 就重算。
        digest: '', digestAt: 0,
        // 服务器上那一份的摘要跟着记录一起存：刷新页面后仍能判断"远端到底动过没有"
        base: entityBase.get(id) || '',
    };
    // 块数（读侧探出来的）跟着行一起存：这行是整行覆盖写，不带上就等于每次重写都把它抹掉。
    if (Number(rec.chunks) > 1) entry.chunks = Number(rec.chunks);
    dirtyMeta.set(id, entry);
    // 文件再挂一个按库主键的键：反向核对（reconcileSyncMeta）拿的是记录 id，也要能问得到。
    if (entityId !== rec.id) {
        dirtyMeta.set(syncMetaKey(kind, rec.id), entry);
    }
    if (ST.dirtyMetaTimer) return;
    ST.dirtyMetaTimer = setTimeout(() => { ST.dirtyMetaTimer = 0; flushDirtyMeta().catch(() => { }); }, 200);
    if (ST.dirtyMetaTimer && typeof ST.dirtyMetaTimer.unref === 'function') ST.dirtyMetaTimer.unref();
}

export async function flushDirtyMeta() {
    if (!dirtyMeta.size) return 0;
    // 同一个文件会以两个键挂进来（主键 + 工作区路径），落库只能写一份 ——
    // 按 entry 对象去重，带路径前缀的那份 key 不是同步侧认识的身份。
    const seen = new Set();
    const batch = [];
    for (const e of dirtyMeta.values()) {
        if (!e || seen.has(e)) continue;
        seen.add(e);
        batch.push(e);
    }
    dirtyMeta.clear();
    if (!OFAI.idbAvailable) return 0;
    try {
        await withStore('syncMeta', 'readwrite', (store) => {
            /* 整行覆盖写，但**块数必须留住**：`chunks` 只有读侧才知道（探出 .p0…pN 之后落的盘），
             * 而这一批 entry 是"标脏"那一刻拍下来的，里面没有它。直接 put 就等于每次标脏都把块数抹掉 ——
             * 现场：刚补上 chunks=3，200 ms 后一次 flush 又变回空，推送时清单里仍然没有块数，
             * 对端每读一次都要探 .p2/.p3 换 404（点击矩阵那 7 个「坏点」全是它）。
             * 所以先读旧行，把 chunks 合并进去再写。 */
            for (const e of batch) {
                try {
                    const rq = store.get(e.id);
                    rq.onsuccess = () => {
                        const cur = rq.result;
                        const keep = Number(cur && cur.chunks) || 0;
                        const mine = Number(e && e.chunks) || 0;
                        if (keep > 1 && mine < 2) store.put(Object.assign({}, e, { chunks: keep }));
                        else store.put(e);
                    };
                    rq.onerror = () => { try { store.put(e); } catch { /* 这一条放弃，reconcile 会再来一次 */ } };
                } catch { /* 同上 */ }
            }
        });
        return batch.length;
    } catch {
        // 写不进这张表不影响数据正确性：reconcile 会重新发现它们。
        return 0;
    }
}

/** 读出整张 syncMeta（每条几十字节，几千条也就几百 KB 的字符串量级）。 */
export async function readSyncMeta() {
    if (!OFAI.idbAvailable) return [];
    try { return (await withStore('syncMeta', 'readonly', (s) => idbRequest(s.getAll()))) || []; }
    catch { return []; }
}

/**
 * 这一条**刚刚被本机写过、还没推上去**吗？——只查内存里那张未落盘的脏表，同步返回。
 *
 * 为什么必须要这一个：`queueDirtyMeta` 落库是 200ms 的异步批量，而"按需校验"可能就在
 * 写完之后的下一个 tick 发生（AI 写文件 → 立刻读回来核对）。只看库里的 syncMeta 时，
 * 那条脏记录还没写进去，于是校验侧会拿**旧的摘要**去和远端比 —— 远端要是恰好也变了，
 * 就会判定"本地该被覆盖"，把用户刚写的内容冲掉。
 * 同步查这张内存表，把这个 200ms 的窗口堵上。
 */
export function isEntityDirtyNow(kind, entityId) {
    try {
        // queueDirtyMeta 对文件会同时挂上"同步侧身份"和"库主键"两个键，
        // 所以无论调用方拿哪一种身份来问，都是直接命中。
        return dirtyMeta.has(syncMetaKey(String(kind || ''), entityId));
    } catch { return false; }
}

/**
 * 把"这一条本机改过"的标脏清掉 —— **只在"以服务器为准"这条路上用**。
 *
 * 为什么要它：`pullEntityIfStale` 看到脏标记就整条跳过（那条路是对的：本机刚写的东西不能被远端冲掉）。
 * 可一旦本机就是坏的那一份（会话历史被覆盖、文件写半个），这条规矩就把坏数据永远锁在本机 ——
 * 用户点开几次都还是那副样子，服务器上好好的正文一次也拉不下来。
 * 所以"强制重取"必须先清脏，再写正文，最后按远端摘要记 syncMeta，三方口径才一致。
 */
export function clearEntityDirty(kind, entityId) {
    try {
        const k = String(kind || '');
        const target = String(entityId);
        dirtyMeta.delete(syncMetaKey(k, target));
        // 文件的脏记录会同时挂两个键（同步侧身份 + 库主键），按 entry 再扫一遍兜底
        for (const key of [...dirtyMeta.keys()]) {
            const e = dirtyMeta.get(key);
            if (e && String(e.kind) === k && String(e.entityId) === target) dirtyMeta.delete(key);
        }
    } catch { /* 清不掉也不抛：外面还有"覆盖后重算摘要"这一步兜着 */ }
}

/** 把"摘要算好了"记回去（同步侧算完 digest 后调用）。 */
export async function recordSyncMetaDigest(kind, entityId, digest, extra) {
    // 记摘要 = "服务器上现在是这一份"（上传成功 / 拉取覆盖完都走这里）→ base 跟着更新。
    // 这一行必须放在 idbAvailable 判断**之前**：内存库里没有 syncMeta 表，
    // 可"远端那一份是谁"这件事仍然要知道（无头/无 IndexedDB 的环境一样要判冲突）。
    try { if (digest) entityBase.set(syncMetaKey(String(kind || ''), entityId), String(digest)); } catch { /* 缓存失败不影响落库 */ }
    if (!OFAI.idbAvailable) return;
    const id = syncMetaKey(kind, entityId);
    try {
        await withStore('syncMeta', 'readwrite', (store) => {
            store.put(Object.assign({
                id, kind, entityId,
                digest: String(digest || ''),
                digestAt: Date.now(),
                updatedAt: Number((extra && extra.updatedAt) || 0) || Date.now(),
            }, extra || {}));
        });
    } catch { /* 记不上不影响本轮同步，下次重算 */ }
}

/**
 * 把「这条正文其实是分块的、分了几块」补进 syncMeta。
 *
 * 为什么必须落库：读侧探出块数后只改了内存里那份索引条目（entity-io 里的 `entity.chunks`），
 * 一刷新就没了；而写出去的清单条目是从 syncMeta 抄的（entity-index.js 里 `m.chunks`）。
 * 不落库 → 下一轮推送又把 `chunks` 丢掉 → 对端每读一次都要重新探 `.p2`、`.p3`，越界必然 404。
 * 线上实测（21:12）：695 条实体里带 `chunks` 的只有 12 条，而 7.4 MB 那条大会话压根没有 ——
 * 点击矩阵那 7 个「坏点」全是这种探测 404，一条也不是页面报错。
 *
 * 只补块数（>=2）一个字段，不碰 digest / updatedAt / base，因此不会影响"这条变了没有"的判定。
 */
export async function stampEntityChunks(kind, entityId, chunks) {
    const n = Number(chunks) || 0;
    if (!OFAI.idbAvailable || n < 2 || entityId == null) return false;
    const mk = (kind === 'conversation' || kind === 'conv') ? 'conv' : (kind === 'file' ? 'file' : 'ws');
    const id = syncMetaKey(mk, entityId);
    try {
        const cur = await withStore('syncMeta', 'readonly', (store) => idbRequest(store.get(id)));
        if (!cur) return false;
        if (Number(cur.chunks) === n) return false;
        await withStore('syncMeta', 'readwrite', (store) => idbRequest(store.put(Object.assign({}, cur, { chunks: n }))));
        return true;
    } catch { return false; }
}

/**
 * 只读 syncMeta 算出的内容指纹（不碰任何正文）。
 *
 * 语义跟 account-sync 里的 storesFingerprint(stores) 一致：条目集合或任一条目变了，指纹就变。
 * 为什么要有它：那个函数要先把整库 getAll() 出来（真机 174.8MB、单次 671ms + 一次 MajorGC），
 * 而"变了没有"这件事根本不需要正文 —— meta 里有 id / updatedAt / size 就够了。
 */
export async function syncMetaFingerprint() {
    const meta = await readSyncMeta();
    const parts = meta
        .map((m) => m.kind + ':' + m.entityId + ':' + (Number(m.updatedAt) || 0) + ':' + (Number(m.size) || 0))
        .sort();
    parts.push('s' + (OFAI.currentWorkspaceId || '') + ':' + (OFAI.currentConversationId || ''));
    return parts.join('|');
}

/** 只拿 (updatedAt, id)：走索引游标，一个字节的正文都不解码。 */
export async function collectUpdatedKeys(storeName) {
    const db = await openDb();
    const out = [];
    await new Promise((resolve, reject) => {
        let st;
        try { st = db.transaction(storeName, 'readonly').objectStore(storeName); }
        catch (e) { reject(e); return; }
        if (!st.indexNames.contains('updatedAt')) { resolve(); return; }
        const req = st.index('updatedAt').openKeyCursor();
        req.onsuccess = () => {
            const cur = req.result;
            if (!cur) { resolve(); return; }
            out.push({ id: cur.primaryKey, updatedAt: Number(cur.key) || 0 });
            try { cur.continue(); } catch { resolve(); }
        };
        req.onerror = () => reject(req.error || new Error('读 updatedAt 索引失败'));
    });
    return out;
}

/**
 * 自愈：拿 updatedAt 索引跟 syncMeta 对一遍，不一致的重新标脏。
 * 返回 { checked, stale, missing } —— 三个数都能在测试台上断言。
 */
export async function reconcileSyncMeta() {
    if (!OFAI.idbAvailable) return { checked: 0, stale: 0, missing: 0, pendingDigest: 0 };
    const meta = new Map((await readSyncMeta()).map((m) => [m.id, m]));
    let checked = 0, stale = 0, missing = 0, pendingDigest = 0;
    for (const [storeName, kind] of Object.entries(SYNC_META_KIND)) {
        if (storeName === 'workspaces') continue;   // 工作区就几条，不值当单独建索引
        let keys = [];
        try { keys = await collectUpdatedKeys(storeName); } catch { continue; }
        for (const k of keys) {
            checked += 1;
            const m = meta.get(syncMetaKey(kind, k.id));
            if (!m) { missing += 1; queueDirtyMeta(storeName, { id: k.id, updatedAt: k.updatedAt }); continue; }
            if (Number(m.updatedAt) !== k.updatedAt) {
                // 索引说它改过，表里记的是改之前 —— 这才是真的"漏标"。
                stale += 1;
                // ⚠️ 必须把已有的块数带过去：这是**整行重写**，不带就等于把 chunks 抹掉。
                // 现场：读侧刚补上 chunks=3，紧接着一次 reconcile 判"过期"重写这行，
                // 块数当场没了 → 推送时清单里没有它 → 对端每次都要探 .p2/.p3 换 404。
                queueDirtyMeta(storeName, { id: k.id, updatedAt: k.updatedAt, chunks: m.chunks });
                continue;
            }
            // updatedAt 对得上、但摘要还没算过：待算，不是不一致（不重复标脏）。
            if (!m.digest) pendingDigest += 1;
        }
    }
    await flushDirtyMeta();
    return { checked, stale, missing, pendingDigest };
}

export async function storePut(store, rec) {
    assertEntityWritable(rec);
    // 序号戳：这条记录"上一次被本机写过"的号（计划 §4 的墓碑判据）。
    // 接在这里而不是各个调用点：storePut 是**所有**会话/工作区/文件写的必经地，
    // 漏一条的后果是"重建的同 id 号太小 → 被旧墓碑压死"（正好是最危险的那种失败）。
    // 同步把远端内容写回时（replaceAllStores / putPlaceholderRecord / putHydratedRecord）
    // 不走这里，所以不会把本机计数器抬到无意义的高度。
    stampSeq(rec);
    store.put(rec);
    // 标脏：所有会话/工作区/文件的普通写都经过这里（见上面那段注释）。
    // 只是往内存 Map 记一笔，真正的落盘 200ms 后批量做，不给写入路径加任何等待。
    try { queueDirtyMeta(store.name, rec); } catch { /* 标脏失败由 reconcileSyncMeta() 兜回来 */ }
    return rec;
}

/**
 * **建**一条占位记录（"正文还没取回来"的元数据记录）。
 *
 * 这是唯一允许把 `bodyMissing: true` 写进库的口子，所以它只做这一件事：
 * 拒绝非占位记录（防止被顺手拿来当普通写口子）、写库、登记占位表。
 * 账号拉取侧用它建占位；**任何"改一条已有记录"的路径都不许走这里**（那些走 storePut，
 * 那里遇到 bodyMissing 一律抛错）。
 */
/**
 * **批量**建占位记录：一个事务写完一批。
 *
 * 为什么要有它：`installPlaceholders` 原来一条一条调 putPlaceholderRecord —— 2000 条就是
 * 2000 个 readwrite 事务。真页面实测 applyPackToStores 墙钟 1512ms，其中键读取只占 9ms，
 * 剩下的全是"开事务 → 提交 → 再开下一个"。一批一个事务之后同样两千条只要一次提交。
 *
 * 语义与单条版**完全一致**：
 *   · 只接受占位记录（bodyMissing: true），别的记录一律跳过（普通写走 storePut）；
 *   · 文件那一路仍在**同一个事务内**按 wsPath 索引查"这个路径上有没有正文记录"，
 *     有正文就跳过 —— 占位绝不能把正文顶掉；
 *   · 写完照样登记内存占位表 + 键级表（刷新页面后仍能答"这条是占位"）。
 * 返回真正写进去的条数。单条失败不影响整批（put 抛错只跳过那一条；唯一索引冲突才会
 * 让整个事务失败 —— 所以文件的查重必须留在同一个事务里，见上）。
 */
export async function putPlaceholderRecords(kind, recs) {
    const k = String(kind || '');
    const list = (recs || []).filter((r) => r && r.id != null && isPlaceholderRecord(r));
    if (!list.length) return 0;
    const storeName = k === 'file' ? 'files' : (k === 'workspace' ? 'workspaces' : 'conversations');
    let wrote = 0;
    if (OFAI.idbAvailable) {
        try {
            wrote = await withStore(storeName, 'readwrite', (store) => new Promise((resolve) => {
                let n = 0;
                if (k !== 'file') {
                    for (const rec of list) {
                        try { store.put(rec); n += 1; } catch { /* 这一条跳过 */ }
                    }
                    resolve(n);
                    return;
                }
                // 文件：同一个事务内先查 wsPath，再决定写不写（查与写之间不能出让事务）。
                let pending = list.length;
                const done = () => { pending -= 1; if (pending <= 0) resolve(n); };
                let idx = null;
                try { idx = store.index('wsPath'); } catch { idx = null; }
                if (!idx) { resolve(0); return; }
                for (const rec of list) {
                    try {
                        const rq = idx.get([rec.workspaceId, rec.path]);
                        rq.onsuccess = () => {
                            const exist = rq.result;
                            // 没有同路径记录，或那条本身就是这个 id 的占位 → 可以写。
                            if (!exist || (isPlaceholderRecord(exist) && String(exist.id) === String(rec.id))) {
                                try { store.put(rec); n += 1; } catch { /* 跳过 */ }
                            }
                            done();
                        };
                        rq.onerror = () => { done(); };
                    } catch { done(); }
                }
                if (pending <= 0) resolve(n);
            }));
        } catch { wrote = 0; }
    }
    // 内存镜像（无 IndexedDB 的环境全靠它）
    for (const rec of list) {
        try {
            if (k === 'file') mem.files.set(memFileKey(rec.workspaceId, rec.path), rec);
            else if (k === 'workspace') mem.workspaces.set(rec.id, rec);
            else mem.conversations.set(rec.id, rec);
        } catch { /* ignore */ }
    }
    // 登记占位表（内存 + 键级表）。很便宜：Map 写入 + 一次防抖落盘。
    for (const rec of list) {
        try { notePlaceholderRecord(rec); } catch { /* 表漏了只多读一次 */ }
    }
    return wrote;
}

export async function putPlaceholderRecord(kind, rec) {
    if (!rec || rec.id == null) return false;
    if (!isPlaceholderRecord(rec)) {
        throw new Error('putPlaceholderRecord 只接受占位记录（bodyMissing: true）');
    }
    const k = String(kind || rec.kind || '');
    if (k === 'file') {
        if (OFAI.idbAvailable) {
            // 和 putHydratedRecord 那边同一个道理：`files` 上 (workspaceId, path) 是唯一索引，
            // 而占位记录的主键（`工作区\u0000路径`）和正文记录的主键（`file_xxxx`）不是同一个，
            // 直接 put 会撞唯一索引，整个事务失败。
            // 这条路上撞到的情形是"本机已经有这个文件的正文，同步又想把占位写进去" ——
            // 而占位是用来表示"正文还没取回来"的，本机既然已经有正文，就不该退回占位。
            // 所以这里遇到同路径的正文记录直接跳过写入，让正文留在原地。
            const existing = await withStore('files', 'readonly', (store) => new Promise((res) => {
                const rq = store.index('wsPath').get([rec.workspaceId, rec.path]);
                rq.onsuccess = () => res(rq.result || null);
                rq.onerror = () => res(null);
            })).catch(() => null);
            if (existing && !isPlaceholderRecord(existing) && String(existing.id) !== String(rec.id)) {
                // 本机有正文：不退回占位（正文比占位新，占位只会把内容挡掉）。
                return false;
            }
            if (existing && String(existing.id) !== String(rec.id)) {
                await withStore('files', 'readwrite', (store) => new Promise((res, rej) => {
                    const del = store.delete(String(existing.id));
                    del.onsuccess = () => res(null);
                    del.onerror = () => rej(del.error);
                })).catch(() => { });
            }
            await withStore('files', 'readwrite', (store) => { store.put(rec); });
        }
        mem.files.set(memFileKey(rec.workspaceId, rec.path), rec);
    } else if (k === 'workspace') {
        if (OFAI.idbAvailable) await withStore('workspaces', 'readwrite', (store) => { store.put(rec); });
        mem.workspaces.set(rec.id, rec);
    } else {
        if (OFAI.idbAvailable) await withStore('conversations', 'readwrite', (store) => { store.put(rec); });
        mem.conversations.set(rec.id, rec);
    }
    notePlaceholderRecord({ ...rec, kind: k });
    return true;
}

/** 从一条**已经取回正文**的记录上生成可写副本：把占位标记摘掉。 */
export function hydratedRecord(rec, patch) {
    const out = { ...rec, ...(patch || {}) };
    delete out.bodyMissing;
    delete out.bodyMissingMeta;
    return out;
}

/**
 * 把一条**已经有正文**、却还带着 bodyMissing 标记的记录写回库（只摘标记，不动正文）。
 *
 * 存在的理由：上行侧的判据是"这条是不是占位"，标记一旦留下那条实体就永远传不上去了。
 * 这里对**非占位记录**也拒绝（正文都没有，摘标记就成了"把没取回来的正文当有正文"）。
 */
export async function putHydratedRecord(kind, rec) {
    if (!rec || rec.id == null) return false;
    assertEntityWritable(rec);          // 还带 bodyMissing 一律拒写
    const k = String(kind || rec.kind || '');
    if (k === 'file') {
        if (typeof rec.text !== 'string' && typeof rec.base64 !== 'string') {
            throw new EntityBodyMissingError('file', rec.id);
        }
        if (OFAI.idbAvailable) {
            const writeFile = () => withStore('files', 'readwrite', (store) => {
                // 先把同一个 (工作区, 路径) 的旧记录清掉，再写新的。
                //
                // 为什么必须先清：占位记录的主键是同步侧身份 `工作区\u0000路径`，而服务器上
                // 那条正文记录自带它原本的库主键 `file_xxxx` —— 两个键不一样，直接在同一个
                // (workspaceId, path) 上 put 就会撞上 `wsPath` 唯一索引，整个事务失败
                // （对外只看到一句"事务失败"，看不出是唯一约束）。
                // 清掉的只是同路径那一条，别的记录不受影响。
                const idx = store.index('wsPath');
                const rq = idx.openCursor([rec.workspaceId, rec.path]);
                rq.onsuccess = () => {
                    const c = rq.result;
                    if (!c) {
                        const memKey = memFileKey(rec.workspaceId, rec.path);
                        const stale = mem.files.get(memKey);
                        if (stale && String(stale.id) !== String(rec.id)) mem.files.delete(memKey);
                        store.put(rec);
                        return;
                    }
                    if (String(c.primaryKey) !== String(rec.id)) {
                        // 占位表里那条也要跟着退休，否则后面还会以为"正文没取回来"。
                        try { forgetPlaceholder('file', String(c.primaryKey)); } catch { /* ignore */ }
                        c.delete();
                    }
                    c.continue();
                };
            });
            try {
                await writeFile();
            } catch (e) {
                // 同步刚建完占位记录时，同一个 store 上往往还有一个事务正在收尾，
                // 这一下撞上就白丢一次正文（对外只看到"事务失败"）。
                // 让一拍再试一次：库层面没有需要"修"的东西，只是时序。
                await new Promise((r) => setTimeout(r, 180));
                try {
                    await writeFile();
                } catch (e2) {
                    throw new Error('写文件正文失败：' + ((e2 && e2.message) || String(e2)) + '（首次：' + ((e && e.message) || String(e)) + '）');
                }
            }
        }
        mem.files.set(memFileKey(rec.workspaceId, rec.path), rec);
    } else if (k === 'workspace') {
        if (OFAI.idbAvailable) await withStore('workspaces', 'readwrite', (store) => { store.put(rec); });
        mem.workspaces.set(rec.id, rec);
    } else {
        if (!rec.session || typeof rec.session !== 'object') throw new EntityBodyMissingError('conversation', rec.id);
        if (OFAI.idbAvailable) await withStore('conversations', 'readwrite', (store) => { store.put(rec); });
        mem.conversations.set(rec.id, rec);
    }
    forgetPlaceholder(k, rec.id);
    return true;
}

/**
 * 「本地当缓存」的那一步：本机**已经有正文**时，再去问一次服务端这一条有没有变。
 *
 * 为什么需要：`ensureEntityBody` 原本只在"占位记录"时才去服务器取正文。本机一旦有了正文，
 * 服务端的更新就再也进不来了 —— 而按「服务端是唯一真相、本地只是缓存」这个模型，
 * 每次要用的实体都应该先比一次哈希，不一致才把远端覆盖到本地。
 *
 * 代价控制（否则每个读路径都会多一次网络往返）：
 *   · 同一条实体 30 秒内只问一次（`bodyCheckedAt`）；
 *   · 清单本身有 60 秒缓存（account-sync 的 entityIndexMemo），所以"问一次"通常是
 *     零网络请求，只是拿缓存里的 digest 比一下；
 *   · 任何失败都返回 false，读路径照常拿到本机内容 —— 同步不该让读失败。
 *
 * 返回 true 表示**本机这条已被远端覆盖**，调用方要重新读一次记录。
 */
export const bodyCheckedAt = new Map();
export const BODY_CHECK_TTL_MS = 30000;
export const BODY_CHECK_MAX_ENTRIES = 4000;

/**
 * 同步开关的**廉价前置判断**，只为了让没开同步的用户完全不付这个成本：
 * 不这么做的话，每个读路径都会去 `import('../src/account-sync.js')` —— 那是个 400KB+ 的模块，
 * 单端用户（127.0.0.1，从不需要同步）每次启动都会白白加载它。
 * 判据与 account-sync.js 的 `deviceSyncEnabledRaw()` 保持一致：
 * 本机开关优先，没写过才回退到老的账号级字段。
 */
export function syncProbablyEnabled() {
    try {
        const v = localStorage.getItem(accountLocalKey('ofai_sync_enabled_v1'));
        if (v === '1') return true;
        if (v === '0') return false;
    } catch { /* 读不到就按老字段判 */ }
    return OFAI.settings.accountSyncEnabled === true;
}

/**
 * 全局校验闸门。
 *
 * `bodyCheckedAt` 是**按实体**记的，挡不住"一次读很多条"的场景：搜索一个世界书目录要
 * 逐个文件 grep，40 个文件就是 40 次校验，每次都要读清单根 + 读分片 + 读全量索引表 ——
 * 串在 WireGuard 隧道上能把一次搜索拖到好几分钟（实测 AI 工具卡在"进行中 4 分36秒"）。
 *
 * 这里加两道**全局**约束：
 *   · 同一时刻只跑一个校验（`chain`），避免几十个并发把连接池占满；
 *   · 两次校验之间至少隔 BODY_CHECK_GAP_MS，这一批读里后面的条目直接用本机内容。
 *
 * 为什么这样不会读到旧内容：清单变了是**整份**变，一次校验就会把分片根和索引表刷新，
 * 后续文件在同一次读序列里不会再被改一次。真要保证每次最新，那是另一种代价。
 */
export const BODY_CHECK_GAP_MS = 2000;

export async function maybeRefreshBody(kind, id) {
    const k = String(kind || '');
    if (k !== 'conv' && k !== 'ws' && k !== 'file') return false;
    if (!syncProbablyEnabled()) return false;
    // 生成期间一律用本机内容。
    // 流式输出时每一次工具调用都要读文件，若这里再去服务器校验，请求会跟流式渲染
    // 抢主线程和连接（用户看到的就是"token/s 被压到 150 以下"）。
    // 生成期间读到稍旧的内容是可接受的：真要最新，生成结束后的下一次读会补上。
    if (OFAI.isGenerating) return false;
    const ck = k + '\u0000' + String(id == null ? '' : id);
    const at = Number(bodyCheckedAt.get(ck)) || 0;
    if (Date.now() - at < BODY_CHECK_TTL_MS) return false;
    // 全局闸门：这一批读刚刚校验过，直接用本机内容。
    if (Date.now() - ST.lastBodyCheckAt < BODY_CHECK_GAP_MS) return false;
    // 先占位再问：并发读同一条时只发一轮请求。
    bodyCheckedAt.set(ck, Date.now());
    if (bodyCheckedAt.size > BODY_CHECK_MAX_ENTRIES) {
        // 只留最近的一半，避免长会话里这张表无限长。
        const keep = new Map();
        let i = 0;
        for (const [k2, v2] of bodyCheckedAt) {
            if (i++ >= BODY_CHECK_MAX_ENTRIES / 2) keep.set(k2, v2);
        }
        bodyCheckedAt.clear();
        for (const [k2, v2] of keep) bodyCheckedAt.set(k2, v2);
    }
    // 串行化：挂在链条尾巴上，同一时刻只有一个校验在跑。
    const run = ST.bodyCheckChain.then(async () => {
        ST.lastBodyCheckAt = Date.now();
        try {
            // 动态 import：persist.js 与 account-sync.js 互相引用，静态 import 会成环。
            const m = await import('../src/account-sync.js');
            if (typeof m.pullEntityIfStale !== 'function') return false;
            const r = await m.pullEntityIfStale(k, id);
            return !!(r && r.pulled);
        } catch {
            // 校验失败不能影响读：本机内容还在，下次再问。
            bodyCheckedAt.delete(ck);
            return false;
        }
    });
    ST.bodyCheckChain = run.catch(() => false);
    return run;
}

/**
 * ══ 单一闸门：`ensureEntityBody(kind, id)` ═══════════════════════════════
 *
 * 两件事：
 *   ① 本机没有正文（占位记录）→ 用清单里缓存的 `path` 取回该实体文件、替换记录、返回；
 *   ② 本机有正文 → 先按需校验一次哈希（见 maybeRefreshBody）；服务端那份不一样就用它覆盖本机。
 *
 * 这正是「服务端是唯一真相、本地只是缓存」的落点：所有读路径都从这里过，所以 AI 调工具、
 * 脚本读文件、用户点开会话，拿到的都是跟服务端对齐过的内容。
 *
 * 为什么放在 persist.js：它是**所有读路径的必经地**（getConversation / readWorkspaceFile /
 * listWorkspaces / 写库那一层），接在这里就不必去改几十个调用点，也不会漏。
 *
 * 失败时**抛错**（EntityBodyMissingError / 网络错误），绝不返回空记录：
 * 读路径要如实说"这条还没从服务器取回来"，写路径要**拒绝写**。
 */
export async function ensureEntityBody(kind, id) {
    const k = String(kind || '');
    const key = String(id == null ? '' : id);
    if (!key) return null;
    const readOnce = async () => (k === 'workspace'
        ? await readWorkspaceRaw_(key)
        : k === 'file'
            ? await readWorkspaceFileRaw_(key)
            : await readConversationRaw_(key));
    const loaded = await readOnce();
    if (!loaded) return null;
    // 测试台的**反向对照开关**（生产里永不设置）：置真 = 关掉整个闸门（等价于"没有按需拉正文
    // 这件事"）—— 读路径就会拿到"没有正文"的占位记录，用来证明上面那些断言不是恒真。
    if (globalThis.__ofaiLazyGateOff) return loaded;
    if (!isPlaceholderRecord(loaded)) {
        if (await maybeRefreshBody(k, key)) {
            const fresh = await readOnce();
            if (fresh) return fresh;
        }
        return loaded;
    }

    const meta = placeholderMetaOf(loaded);
    const relPath = meta.path;
    if (!relPath) {
        // 占位记录没带 path（老数据，或清单里这一条本来就没有 path）。
        // 这里不再直接抛错：按需校验那条路自己能从清单里定位到这一条、把正文取回来，
        // 它比"占位里存的那份 path"更可信。取回来就继续用，取不到才如实报"还没取回来"。
        //
        // 取不到时把校验侧的原话带上：一句话"还没取回来"看不出是清单里没这条、
        // 还是本地刚改过在等推送、还是取正文那一步 404。
        let why = '';
        try {
            const m = await import('../src/account-sync.js');
            if (typeof m.pullEntityIfStale === 'function') {
                const r = await m.pullEntityIfStale(k, key);
                if (r && r.pulled) {
                    const again = await readOnce();
                    if (again && !isPlaceholderRecord(again)) return again;
                }
                why = r ? JSON.stringify(r) : '（校验没有返回结果）';
            } else {
                why = '（同步模块没导出校验接口）';
            }
        } catch (e) {
            why = '（校验抛错：' + ((e && e.message) || String(e)) + '）';
        }
        const err = new EntityBodyMissingError(k, key);
        err.detail = '占位记录里没有 path；按需校验结果：' + why;
        throw err;
    }
    const memoKey = k + '\u0000' + key + '\u0000' + relPath;
    let p = inflightBodies.get(memoKey);
    if (!p) {
        p = fetchPlaceholderBody(k, key, loaded, relPath);
        inflightBodies.set(memoKey, p);
    }
    try {
        return await p;
    } finally {
        inflightBodies.delete(memoKey);
    }
}

/** 实体文件在服务器上的候选地址（平铺在 user/files 下，和清单里的 path 同名）。 */
export function entityBodyUrls(relPath, rec) {
    // 优先用占位记录自己记下的清单来源（安装时的真实目录），不受之后全局设置漂移影响。
    const meta = rec && rec.bodyMissingMeta && typeof rec.bodyMissingMeta === 'object' ? rec.bodyMissingMeta : {};
    const dirOf = (u) => String(u || '').split(/[?#]/)[0].replace(/[^/]*$/, '');
    const list = [];
    for (const dir of [dirOf(meta.sourceManifestUrl), dirOf(OFAI.settings.accountSyncManifestUrl)]) {
        if (dir) list.push(dir + relPath);
    }
    list.push('user/files/' + relPath, '/files/' + relPath, 'files/' + relPath);
    return [...new Set(list)];
}

/**
 * 取实体正文那次 fetch 的超时（宽一点：8 秒）。
 *
 * 为什么必须有：fetch **本身没有超时**（同一个坑在上面 RECOVERY_PULL_TIMEOUT_MS 那条注释里
 * 已经记过一次）。这里这一路是 `ensureEntityBody()` 的取正文，调用方遍及所有读路径与写路径 ——
 * 其中就包括 generate.js 每轮开头读协作偏好那一次。卡住时 await 会一直挂着（不是快速失败），
 * 调用方就永远走不到下一步：生成路径上表现出来就是"整轮停在半路、发送按钮卡在停止"。
 *
 * 为什么取 8 秒这么宽：这条路**不能把"慢但会成功"的正常读取误杀成失败** —— 会话正文可能有
 * 几 MB，慢网络上本来就要几秒。所以宁可给它宽裕的预算；真超了也算普通失败：
 *   · 读路径拿到 EntityBodyMissingError（调用方本来就在处理"这条还没从服务器取回来"）；
 *   · 写路径**拒绝写**（绝不把"没取回来的正文"当成空的写回去）；
 *   · `inflightBodies` 里的在途记录会被清掉，下一次调用（或用户重试）还能重新取。
 * 也就是说超时的后果是"这一次没取到、可以重试"，而不是数据损坏 —— 这正是它敢做超时的前提。
 */
export const ENTITY_BODY_FETCH_TIMEOUT_MS = 8000;

/**
 * 给实体读取那次 fetch 用的超时 signal。
 * 优先 `AbortSignal.timeout`（Chrome 103+ / Safari 16+），不支持就退回 AbortController + setTimeout，
 * 两条路语义一样：到点让这次 fetch 以 AbortError 失败，调用方按普通失败处理。
 * 连 AbortController 都没有（极老的运行时）就返回 undefined —— 那时行为与改动前一致（没有超时），
 * 而不是让整个读取直接抛错。
 */
export function entityFetchSignal() {
    try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            return AbortSignal.timeout(ENTITY_BODY_FETCH_TIMEOUT_MS);
        }
    } catch { /* 往下退 */ }
    try {
        const ac = new AbortController();
        setTimeout(() => { try { ac.abort(); } catch { /* 请求已经结束 */ } }, ENTITY_BODY_FETCH_TIMEOUT_MS);
        return ac.signal;
    } catch {
        return undefined;
    }
}

/**
 * 记下"服务器上确实没有这份正文（404 确认过）"。
 *
 * 为什么要记（缺陷 #25，2026-12-09 线上查出 429 条会话 + 若干文件实体"条目在、正文 404"）：
 * 这种条目**永远不会**取到正文，但每读一次就会把基名、.p0、候选前缀全打一遍 —— 侧栏一渲染
 * 就是连串 404，日志一片红，还拖慢打开速度。而调用方无法区分"服务器上说没有"和"网络这次
 * 没成功"，所以也没法自己决定别再试。
 *
 * 这里只做三件事：把 404 结论写回这条占位记录（`bodyMissingMeta.gone404At`）、带上原文、
 * 记住当时的 rev。**不删记录**：删了就真丢了"服务器上曾有过这条"的线索，而 404 只说明
 * "此刻没有" —— 别台设备补传之后 rev 会变，闸门按 rev 变化重新试（见 fetchPlaceholderBody 开头）。
 *
 * 写不进去只影响"下次还得再探一遍"，不影响这次读的结论，所以吞掉异常。
 */
async function stampGone404(kind, key, detail) {
    try {
        const rec = kind === 'file'
            ? await readWorkspaceFileRaw_(key)
            : kind === 'workspace'
                ? await readWorkspaceRaw_(key)
                : await readConversationRaw_(key);
        if (!rec || !isPlaceholderRecord(rec)) return;
        const meta = Object.assign({}, rec.bodyMissingMeta && typeof rec.bodyMissingMeta === 'object' ? rec.bodyMissingMeta : {}, {
            gone404At: Date.now(),
            gone404Detail: String(detail || '').slice(0, 300),
            gone404Rev: rec.rev == null ? null : rec.rev,
        });
        const 新版 = Object.assign({}, rec, { bodyMissingMeta: meta });
        // 走 putPlaceholderRecord 而不是 storePut：storePut 的写闸专门拒绝占位记录
        // （"没取回来的正文不许当空的写回去"），而这里写的只是那条占位自己的元数据。
        // putPlaceholderRecord 还顺手处理了 files 上 (workspaceId, path) 的唯一索引冲突。
        const ok = await putPlaceholderRecord(kind || rec.kind || 'conversation', 新版);
        if (!ok) {
            // 内存模式 / 主键形状不同时的兜底：尽力把结论记下来。
            const m = kind === 'file' ? mem.files : kind === 'workspace' ? mem.workspaces : mem.conversations;
            try { m.set(rec.id, 新版); } catch { /* 记不下只影响"下次还得再探一次" */ }
        }
    } catch { /* 见上：不影响这次读的结论 */ }
}

/** 404 结论的有效期：这段时间内不再重复打网络，过期或 rev 变了就重新试一次。 */
export const GONE404_TTL_MS = 10 * 60 * 1000;

export async function fetchPlaceholderBody(kind, id, rec, relPath) {
    // ── 先看这条是不是"已经被服务器用 404 确认过没有正文" ──────────────
    // 命中就快速失败：结论与第一次完全一样，只是不再花两三次请求去重新证明它。
    // rev 一变（别台设备补传、清单刷新）立刻失效重试，所以压着不试不会漏掉真数据。
    {
        const meta0 = rec && rec.bodyMissingMeta && typeof rec.bodyMissingMeta === 'object' ? rec.bodyMissingMeta : {};
        const at = Number(meta0.gone404At) || 0;
        const 同一版 = String(meta0.gone404Rev == null ? '' : meta0.gone404Rev) === String(rec && rec.rev == null ? '' : rec.rev);
        if (at > 0 && 同一版 && Date.now() - at < GONE404_TTL_MS) {
            const err = new EntityBodyMissingError(kind, id);
            err.status = 404;
            const 多久 = Date.now() - at;
            err.detail = '服务器上确实没有这份正文（' + (meta0.gone404Detail || '404') + '）；'
                + (多久 < 60000 ? '刚刚' : Math.round(多久 / 60000) + ' 分钟前') + '确认过，这段时间内不重复请求。';
            lazyBodyCounts.fail += 1;
            throw err;
        }
    }
    // ── 分块实体 ────────────────────────────────────────────────────────
    // 写入端会把超过阈值（account-sync.js 的 ENTITY_CHUNK_BYTES，360KB）的对象
    // 切成 <base>.p0、<base>.p1 …。服务器上**没有基名那个文件**，只请求基名必然 404。
    //
    // 麻烦在于：清单和本地记录**都没存 chunks 数量**（buildManifest 里 path 是纯算出来的
    // 基名，上传发生在构造清单之后，切块数从来没回填；本地记录同理）。
    // 所以这里不能指望 rec.chunks —— 有就用，没有就**自己探**：
    //   先请求基名 → 200 就是单文件（正常路径，零额外开销）
    //                → 404 就改为请求 .p0、.p1 … 直到拿到 404 为止
    // 探测只在"基名 404"时发生，正常小对象一次请求都不多花。
    const LIMIT_CHUNKS = 64;          // 360KB × 64 ≈ 23MB，再大就不该走这条路了
    const declared = Math.max(0, Number(rec && rec.chunks) || 0);

    // 取一个"文件名"的全部字节；404 时返回 null（区分于其他错误）。
    const grab = async (onePath) => {
        for (const url of entityBodyUrls(onePath, rec)) {
            lazyBodyCounts.fetch += 1;
            lazyBodyCounts.byKind[kind] = (lazyBodyCounts.byKind[kind] || 0) + 1;
            try {
                const r = await fetch(url, { method: 'GET', cache: 'no-store', signal: entityFetchSignal() });
                if (!r.ok) {
                    // 把状态码挂在错误上：调用方要靠它区分"服务器上就是没有（404）"和
                    // "这次网络没成（超时/500）"。没有这个字段时两者都是一句 message，
                    // 于是"该停止重试的"和"该再试一次的"分不开（缺陷 #25）。
                    lastErr = Object.assign(new Error('HTTP ' + r.status + ' @ ' + url), { status: r.status, url });
                    // 404 = 这个文件在服务器上就是没有。剩下的候选只是同一个文件的
                    // 不同前缀写法（user/files、/files、files），404 一个必然全 404。
                    if (r.status === 404) return { missing: true };
                    continue;
                }
                // .gz 是二进制，先 text() 会不可逆地破坏字节；与账号同步共用解压门。
                // 分块时每块只是压缩流的一段，**不能逐块解压**，要拼完再解。
                const bytes = typeof r.arrayBuffer === 'function'
                    ? new Uint8Array(await r.arrayBuffer())
                    : new TextEncoder().encode(await r.text());
                return { bytes };
            } catch (e) {
                lastErr = e;
            }
        }
        return { missing: false };
    };

    let lastErr = null;
    const parts = [];
    // 旧分片可能把正文记成逻辑名 `.json`，服务器上的实存名却是 `.json.gz`
    // 或 `.json.gz.p0...`。HTTP(404) 时只对“同一文件补 .gz”做一次回退；
    // 不修改索引、不把真正的缺失吞掉（补出来的字节仍走 gzip 魔数/文件名解压）。
    const gzRelPath = isGzipName(relPath) ? '' : withGzipName(relPath);

    if (declared > 1) {
        // 清单明确说了几块：按序取全部
        let chunkBase = relPath;
        let got0 = await grab(chunkBase + '.p0');
        if (!got0.bytes && got0.missing && gzRelPath) {
            const gotGz0 = await grab(gzRelPath + '.p0');
            if (gotGz0.bytes) { chunkBase = gzRelPath; got0 = gotGz0; }
        }
        if (!got0.bytes) {
            lazyBodyCounts.fail += 1;
            const err = new EntityBodyMissingError(kind, id);
            err.cause = lastErr;
            err.detail = (lastErr && lastErr.message) || '缺少第 0 块';
            if (lastErr && lastErr.status === 404) { err.status = 404; await stampGone404(kind, id, err.detail); }
            throw err;
        }
        parts.push(got0.bytes);
        for (let i = 0; i < Math.min(declared, LIMIT_CHUNKS); i++) {
            if (i === 0) continue;
            const got = await grab(chunkBase + '.p' + i);
            if (!got.bytes) {
                lazyBodyCounts.fail += 1;
                const err = new EntityBodyMissingError(kind, id);
                err.cause = lastErr;
                err.detail = (lastErr && lastErr.message) || ('缺少第 ' + i + ' 块');
                // 404 是真结论：这块在服务器上就是没有。记下来，别每次读都重探一遍（缺陷 #25）。
                if (lastErr && lastErr.status === 404) {
                    err.status = 404;
                    await stampGone404(kind, id, err.detail);
                }
                throw err;
            }
            parts.push(got.bytes);
        }
    } else {
        // 先按单文件取
        let whole = await grab(relPath);
        if (!whole.bytes && whole.missing && gzRelPath) whole = await grab(gzRelPath);
        if (whole.bytes) {
            parts.push(whole.bytes);
        } else if (whole.missing) {
            // 基名没有 → 探分块
            for (let i = 0; i < LIMIT_CHUNKS; i++) {
                const got = await grab(relPath + '.p' + i);
                if (!got.bytes) break;          // 连续不下去就是到头了
                parts.push(got.bytes);
            }
            if (!parts.length && gzRelPath) {
                for (let i = 0; i < LIMIT_CHUNKS; i++) {
                    const got = await grab(gzRelPath + '.p' + i);
                    if (!got.bytes) break;
                    parts.push(got.bytes);
                }
            }
            if (!parts.length) {
                lazyBodyCounts.fail += 1;
                const err = new EntityBodyMissingError(kind, id);
                err.cause = lastErr;
                // 说清楚两种都试过了，省得排查时以为是路径写错
                err.detail = ((lastErr && lastErr.message) || '读不到') + '（基名与 .p0 分块都不存在）';
                // 基名和分块都 404 = 服务器上确实没有这份正文。记下结论 + rev，
                // 这一段 TTL 内直接快速失败（见 fetchPlaceholderBody 开头）。
                if (lastErr && lastErr.status === 404) {
                    err.status = 404;
                    await stampGone404(kind, id, err.detail);
                }
                throw err;
            }
        } else {
            lazyBodyCounts.fail += 1;
            const err = new EntityBodyMissingError(kind, id);
            err.cause = lastErr;
            err.detail = (lastErr && lastErr.message) || '读不到';
            throw err;
        }
    }

    let text = '';
    try {
        let bytes = parts[0];
        if (parts.length > 1) {
            let total = 0;
            for (const p of parts) total += p.length;
            bytes = new Uint8Array(total);
            let off = 0;
            for (const p of parts) { bytes.set(p, off); off += p.length; }
        }
        const raw = await gunzipBytesIfNeeded(bytes, relPath);
        text = new TextDecoder().decode(raw);
    } catch (e) {
        lazyBodyCounts.fail += 1;
        const err = new EntityBodyMissingError(kind, id);
        err.cause = e;
        throw err;
    }
    lazyBodyCounts.bytes += text.length;
    let wire = null;
    try { wire = JSON.parse(text); } catch {
        lazyBodyCounts.fail += 1;
        const err = new EntityBodyMissingError(kind, id);
        err.detail = '服务器返回的内容不是 JSON';
        throw err;
    }
    return installFetchedBody(kind, id, rec, wire);
}

/** 把取回来的正文装进本机记录（**保留**占位时记下的 workspaceId/path/size 等等）。 */
export async function installFetchedBody(kind, id, rec, wire) {
    // ── 写回前重新看一眼本机现在是哪一版（2026-12-18 实测：旧正文回来把新改动盖掉）──
    // 现场：乙端刚把工作区文件从 v1 改成 v2（updatedAt 更新），几秒后本机又变回 v1，
    // 再被整包推送写回服务器，第三台设备永远读到 v1。原因是占位记录触发的取正文在途时，
    // 用户/脚本已经把这条写成了新版本；取回来的旧正文回来时无条件 putHydratedRecord，
    // 把刚写的记录盖掉了。这里在落库**之前**重新读一次当前记录：
    //   · 当前已经不是占位（有真正文了）→ 说明这一轮取正文已经过时，直接返回当前这份，不写；
    //   · 当前被删了（读不到）→ 不复活，返回 null。
    // 注意：只在"占位取正文"这条路上有资格这么判 —— 调用方传进来的 rec 必须是占位快照。
    let __cur = null;
    try {
        if (kind === 'file') {
            __cur = await readWorkspaceFileRaw_(String(rec.workspaceId) + '\u0000' + String(rec.path));
        } else if (kind === 'workspace') {
            __cur = await readWorkspaceRaw_(String(id));
        } else {
            __cur = await readConversationRaw_(String(id));
        }
    } catch { __cur = rec; /* 读不到就当没变，按旧行为走 */ }
    if (!__cur) return null;
    if (!isPlaceholderRecord(__cur)) return __cur;
    rec = __cur;
    // ── 先记住"服务器上那份是谁写的（几号）" ─────────────────────────────────
    // 下面 hydratedRecord() 会把 bodyMissingMeta 摘掉，那时就再也看不到这个号了。
    // 为什么必须记住：取回正文之后这条记录就是本机真实的一版，它的 `rev` 必须 ≥ 这个号，
    // 否则用户接下来删掉它时墓碑的号会低于服务器清单里那条的号 —— 对端判"它比墓碑新"
    // 而**不删**，删除就传不出去（实测被 harness_sync_tombstone ⑧b 抓住）。
    const phSeq = Number((rec && rec.bodyMissingMeta && rec.bodyMissingMeta.seq)) || 0;
    if (phSeq > 0) noteObservedSeq(phSeq);
    if (kind === 'file') {
        const next = hydratedRecord(rec, {
            id: wire.id != null ? wire.id : rec.id,
            workspaceId: wire.workspaceId != null ? wire.workspaceId : rec.workspaceId,
            path: wire.path != null ? wire.path : rec.path,
            mime: wire.mime != null ? wire.mime : rec.mime,
            size: Number(wire.size) || Number(rec.size) || 0,
            createdAt: Number(wire.createdAt) || Number(rec.createdAt) || 0,
            updatedAt: Number(wire.updatedAt) || Number(rec.updatedAt) || 0,
            text: typeof wire.text === 'string' ? wire.text : null,
            base64: typeof wire.base64 === 'string' ? wire.base64 : null,
            blob: null,
        });
        if (typeof next.text !== 'string' && typeof next.base64 !== 'string') {
            throw new EntityBodyMissingError(kind, id);
        }
        // 走 putHydratedRecord 而不是直接 storePut：那条路上会先把同一个 (工作区, 路径)
        // 的占位记录清掉。直接用 storePut 的话，`next.id` 是服务器记录的原始主键
        // （`file_xxxx`），而占位记录的主键是 `工作区\u0000路径` —— 两个不同主键落在同一个
        // `wsPath` 唯一索引上，事务直接失败（对外只看到"事务失败"）。
        // 这条正是"按需取回正文"的落点，坏了等于整条按需路径不工作。
        await putHydratedRecord('file', next);
        mem.files.set(memFileKey(next.workspaceId, next.path), next);
        forgetPlaceholder('file', id);
        return next;
    }
    const next = hydratedRecord(rec, {
        id: wire.id != null ? wire.id : rec.id,
        workspaceId: wire.workspaceId != null ? wire.workspaceId : rec.workspaceId,
        title: wire.title != null ? wire.title : rec.title,
        titleSource: wire.titleSource != null ? wire.titleSource : rec.titleSource,
        createdAt: Number(wire.createdAt) || Number(rec.createdAt) || 0,
        updatedAt: Number(wire.updatedAt) || Number(rec.updatedAt) || 0,
        session: wire.session || null,
    });
    let repairedMeta = false;
    if (kind === 'conversation') {
        // 占位记录的 updatedAt 可能只是按 id 暂算的回退值；正文到了以后，正文里的
        // createdAt / session.updatedAt 才是实证，不能被那个较粗的占位值挡住。
        const wireAt = recoveredConversationUpdatedAt({
            id: next.id, updatedAt: wire.updatedAt, session: wire.session || {},
            createdAt: Number(wire.createdAt) || Number(rec.createdAt) || 0,
        });
        if (!(Number(wire.updatedAt) > 0) && wireAt > 0) {
            repairedMeta = true;
            next.updatedAt = wireAt;
        }
        repairedMeta = normalizeConversationMeta(next) || repairedMeta;
    }
    if (kind === 'workspace') {
        if (OFAI.idbAvailable) await withStore('workspaces', 'readwrite', (store) => storePut(store, next));
        mem.workspaces.set(next.id, next);
    } else {
        if (OFAI.idbAvailable) await withStore('conversations', 'readwrite', (store) => storePut(store, next));
        mem.conversations.set(next.id, next);
    }
    forgetPlaceholder(kind, id);
    // 远端来的是旧版残记录：上面已把恢复后的时间/标题写进本机。通知同步侧正常增量回写，
    // 否则摘要缓存还停在旧版本，服务器目录里的 updatedAt:0 永远不会被修好。
    if (repairedMeta) {
        // 启动早期 sync.js 可能尚未注册 OFAI.onEntityWrite；这条修复不能因此丢掉回写。
        // 直接取单条推送（其入口仍会检查漫游是否开启），正常等待原有发布闸门与点名自检。
        const pushRepaired = (attempt) => {
            import('../sync/push-entity.js').then((m) => m.pushEntityNow('conv', String(next.id))).then((r) => {
                // 账号恢复可能早于漫游开关载入：还没初始化完的 off 不是“用户关闭”，稍后再试。
                if (r && r.skipped === 'off' && attempt < 15) setTimeout(() => pushRepaired(attempt + 1), 1000);
            }).catch(() => {});
        };
        setTimeout(() => pushRepaired(0), 300);
    }
    return next;
}

// 直接读 store（**不**过闸门，避免 ensureEntityBody ↔ getConversation 互相递归）
export async function readConversationRaw_(id) {
    if (OFAI.idbAvailable) {
        return withStore('conversations', 'readonly', (store) => idbRequest(store.get(id)));
    }
    return mem.conversations.get(id) || null;
}
/**
 * ⚠️ 工作区也有自己的一路。**这一路漏掉过一次**（被 harness_files 抓出来）：
 * `getWorkspace()` 走 `ensureEntityBody('workspace', id)`，而那个闸门原先只分
 * `file` 与"其余"两路 —— 于是工作区被拿去**会话**库里查，永远查不到、返回 null，
 * 连带 `getWorkspace(...).dirs` 这类调用直接报 "Cannot read properties of null"。
 * 工作区记录的主键就是工作区 id，`store.get(id)` 就是它的正常用法。
 */
export async function readWorkspaceRaw_(id) {
    if (OFAI.idbAvailable) {
        return withStore('workspaces', 'readonly', (store) => idbRequest(store.get(id)));
    }
    return mem.workspaces.get(id) || null;
}
/**
 * ⚠️ 文件必须用 **wsPath 索引** 找，不能拿 `ensureEntityBody` 传进来的那个键去 `store.get()`。
 *
 * 为什么（这是**本轮改出来的回归**，被 harness_sync_loss 的 C4b/C4/C5 抓住）：
 *   · `ensureEntityBody('file', id)` 的 id 是 `fileEntityKey(wsId, path)` = `wsId\u0000path`；
 *   · 而库里那条记录的**主键**是 `writeWorkspaceFile` 生成的 `file_xxxx`（老记录的键就是这个形状）。
 *   用 `wsId\u0000path` 去 `store.get()` 必然读到 null —— 而已经存在的文件全是老形状，
 *   于是"读工作区文件"整条路对老文件全废（恢复点、冲突快照都读不回来）。
 *   files 的主键就是 'id'、另有 wsPath 唯一索引，按 (workspaceId, path) 取才是它的正常用法。
 */
export async function readWorkspaceFileRaw_(key) {
    const raw = String(key == null ? '' : key);
    const at = raw.indexOf('\u0000');
    const wsId = at >= 0 ? raw.slice(0, at) : '';
    const p = at >= 0 ? raw.slice(at + 1) : '';
    if (OFAI.idbAvailable) {
        let rec = null;
        if (at >= 0) {
            try {
                rec = await withStore('files', 'readonly', (store) => {
                    const idx = store.index('wsPath');
                    return idbRequest(idx.get([wsId, p]));
                });
            } catch { rec = null; }
        }
        if (!rec) rec = await withStore('files', 'readonly', (store) => idbRequest(store.get(raw)));
        return rec || null;
    }
    for (const rec of mem.files.values()) {
        if (at >= 0 ? (String(rec.workspaceId) === wsId && String(rec.path) === p) : String(rec.id) === raw) return rec;
    }
    return null;
}

/**
 * 启动时的**白名单**：这些实体必须**立刻**取回正文，不能等"被读到"。
 *
 * 名单只有一条判据：**它接下来会被写**，或者用户已经站在它上面。
 *   · 设置里记着的那条对话（= 马上要被 open/续跑的那条，persistSession 会整体写回）；
 *   · 正在生成的那条 / 后台代理正在跑的那些；
 *   · 当前工作区的**权限文件** `ws/.ofai/settings.json`（读不到就会被当成"没有权限文件"，
 *     退回出厂模板 = 静默放宽/收紧权限）；
 *   · 正在跑的那一轮会写的所有工作区文件（跑着的那条对话的 workspace）。
 *
 * 为什么宁可在这里多花几次请求：上面每一条都是"接下来就要写"的东西。
 * 让"还没取回来"的状态活到写那一刻，就只剩两条路 —— 要么写空（危险），要么写时报错（打断用户）。
 * 启动时多取几条，换的是"写路径永远不会遇到占位记录"。
 *
 * 失败**不阻断启动**：取不到就记一条日志，真的读到/写到它时，闸门会如实报错（响亮，不静默）。
 */
export async function eagerHydrateEntityBodiesForStartup() {
    const out = { tried: [], ok: [], failed: [], skipped: 0 };
    // 测试台的**反向对照开关**（生产里永不设置）：两条白名单都关掉 ——
    // "当前会话在启动时就被取回"那几条断言必须 FAIL。
    if (globalThis.__ofaiNoEagerHydrate) return out;
    const tryOne = async (kind, id) => {
        if (!id) return null;
        out.tried.push(kind + '|' + id);
        try {
            const rec = await ensureEntityBody(kind, id);
            if (rec && !isPlaceholderRecord(rec)) out.ok.push(kind + '|' + id);
            else out.skipped += 1;
            return rec;
        } catch (e) {
            out.failed.push(kind + '|' + id + '：' + ((e && e.message) || e));
            try { addLog('启动时没能取回正文（这条会在真正读/写时报错）', kind + ' ' + id + '：' + ((e && e.message) || e)); } catch { /* 日志写不上不影响启动 */ }
            return null;
        }
    };
    try {
        // ① 当前那条（设置里的指针优先）
        const cur = OFAI.currentConversationId || OFAI.settings.lastConversationId || '';
        await tryOne('conversation', cur);
    } catch { /* 单条失败不阻断 */ }
    try {
        // ② 正在生成 / 后台代理正在跑的那几条
        const running = new Set();
        if (OFAI.currentConversationId) running.add(String(OFAI.currentConversationId));
        (OFAI.workers || []).forEach((w) => { if (w && w.status === 'running' && w.conversationId) running.add(String(w.conversationId)); });
        (OFAI.queuedSends || []).forEach((q) => { if (q && q.conversationId) running.add(String(q.conversationId)); });
        for (const id of running) {
            // eslint-disable-next-line no-await-in-loop
            await tryOne('conversation', id);
        }
    } catch { /* ignore */ }
    try {
        // ③ 工作区权限文件（当前工作区 + 正在跑的那条对话所属的工作区）
        // `__ofaiSkipPolicyEagerHydrate`（测试台反向对照，生产永不设置）：把这一条单独摘出去，
        // 好让"启动到底下了哪些用户正文"这个数字干净（权限文件是工作区内部文件，不是用户正文）。
        if (globalThis.__ofaiSkipPolicyEagerHydrate) return out;
        const wsIds = new Set();
        if (OFAI.currentWorkspaceId) wsIds.add(String(OFAI.currentWorkspaceId));
        if (OFAI.settings.lastWorkspaceId) wsIds.add(String(OFAI.settings.lastWorkspaceId));
        try {
            // ⚠️ 这里原来是一句 `dumpAllStores()`，只为从两条会话 id 上读出 workspaceId。
            // 那是**启动路径**：库 536 MB 时光为了读两个字段就把整库正文读成 JS 对象，
            // 渲染进程直接顶到 3 GB（2026-12-06 事故）。改成按 id 只取那两条记录。
            for (const id of new Set([OFAI.currentConversationId, OFAI.settings.lastConversationId].filter(Boolean).map(String))) {
                // eslint-disable-next-line no-await-in-loop
                const c = await withStore('conversations', 'readonly', (s) => idbRequest(s.get(id))).catch(() => null);
                if (c && c.workspaceId) wsIds.add(String(c.workspaceId));
            }
        } catch { /* 读不到就只按当前工作区来 */ }
        for (const wsId of wsIds) {
            // eslint-disable-next-line no-await-in-loop
            const rec = await readWorkspaceFile(wsId, WS_POLICY_PATH).catch((e) => {
                out.failed.push('policy|' + wsId + '：' + ((e && e.message) || e));
                return null;
            });
            if (rec) { out.tried.push('policy|' + wsId); out.ok.push('policy|' + wsId); }
        }
    } catch { /* ignore */ }
    return out;
}

/**
 * 只取键、不取正文的轻量读取。给账号同步的预检用：
 * 判断"远端清单里的这些会话/文件我本地到底有没有"。
 * 必须避免把几十 MB 的会话正文和文件正文读进内存 —— 所以 files 走 wsPath 索引只取键。
 * 返回 { conversationIds, fileKeys, workspaceCount }，fileKeys 的格式和清单里的键一致
 * （`workspaceId\u0000path`）。
 *
 * ⚠️ **机器内部文件不在这里返回**（`.ofai/conflicts/**`、`.ofai/settings/conv-scroll.json`）。
 * 判据只有一份，在 account-sync.js 的 isMachineLocalPath() 里 —— 所以这里**动态 import** 它，
 * 而不是在本模块再抄一遍：抄两份迟早会漂移，而漂移的后果是"上传侧排除了、读取侧没排除"，
 * 于是每次预检都判成"本机缺内容"，永远走完整拉取。
 * （动态 import 不会和 account-sync.js 形成顶层循环依赖：那边对 persist.js 是顶层 import，
 *   这边只在被调用时才去取，加载顺序上一定是对方先初始化完。读不到就退化成"不过滤"= 老行为。）
 */
export async function dumpStoreKeys() {
    // workspaceIds 也要：占位记录的 keep 判据要问「本机有没有这本工作区」，
    // 只给 count 就只能靠猜 —— 猜的结果是每轮把工作区占位重建一遍。
    const out = { conversationIds: [], fileKeys: [], workspaceCount: 0, workspaceIds: [] };
    let keepPath = null;
    try {
        const m = await import('../src/account-sync.js');
        if (m && typeof m.isMachineLocalPath === 'function') keepPath = (p) => !m.isMachineLocalPath(p);
    } catch { keepPath = null; }
    const filterKeys = (keys) => (keepPath ? keys.filter((k) => {
        const s = String(k == null ? '' : k);
        const at = s.indexOf('\u0000');
        return keepPath(at >= 0 ? s.slice(at + 1) : s);
    }) : keys);
    if (OFAI.idbAvailable) {
        try {
            const wsIds = await withStore('workspaces', 'readonly', (s) => idbRequest(s.getAllKeys()));
            const convIds = await withStore('conversations', 'readonly', (s) => idbRequest(s.getAllKeys()));
            // ⚠️ files 的键必须从 wsPath 索引的**键**上取，不能取主键。
            // files 的 keyPath 是 'id'（形如 file_mur858ut_4z7iad），而 wsPath 是
            // `['workspaceId','path']` 复合索引 —— 实证：`index('wsPath').getAllKeys()`
            // 在 Chromium 上返回的仍然是**主键**（store.getAllKeys() 的语义），本测试台实测
            // 拿到的就是 ["file_mur858ut_4z7iad", …]，于是"文件键"完全对不上清单里的
            // `workspaceId\u0000path`，manifestHasMoreThanLocal 会把每一个远端文件都判成
            // "本机没有"（推送闸门被永久关死）。正确取法是开 keyCursor 拿复合键。
            const pairs = await withStore('files', 'readonly', (s) => new Promise((resolve, reject) => {
                const out = [];
                const req = s.index('wsPath').openKeyCursor();
                req.onsuccess = () => {
                    const cur = req.result;
                    if (!cur) { resolve(out); return; }
                    out.push(cur.key);
                    cur.continue();
                };
                req.onerror = () => reject(req.error || new Error('wsPath 索引读取失败'));
            }));
            out.workspaceCount = (wsIds || []).length;
            out.workspaceIds = (wsIds || []).map(String);
            out.conversationIds = (convIds || []).map(String);
            out.fileKeys = filterKeys((pairs || []).map((p) => (Array.isArray(p)
                ? String(p[0]) + '\u0000' + String(p[1])
                : String(p))));
        } catch { /* 读不到就当"什么都没有"，宁可多拉一次也不误判成"我已有了" */ }
        return out;
    }
    out.workspaceCount = mem.workspaces.size;
    out.workspaceIds = [...mem.workspaces.keys()].map(String);
    out.conversationIds = [...mem.conversations.keys()].map(String);
    out.fileKeys = filterKeys([...mem.files.values()].map((rec) => String(rec.workspaceId) + '\u0000' + String(rec.path)));
    return out;
}


export async function withPersistMute(fn) {
    ST.persistMute += 1;
    try { return await fn(); }
    finally { ST.persistMute -= 1; }
}

export function afterMutate() {
    if (ST.persistMute > 0) return;
    import('../src/account-sync.js').then((m) => m.scheduleAccountPush()).catch(() => {});
}

/**
 * 工作区新建/改名只改一条很小的记录：优先交给单条回写，不触发整账号重扫。
 * 单条回写自己会按失败结果重新排整包兜底；这里若同步模块尚未注册钩子，则退回原来的整包调度。
 */
export function afterWorkspaceMutate(id) {
    if (ST.persistMute > 0) return;
    if (typeof OFAI.onEntityWrite === 'function') { OFAI.onEntityWrite('workspace', String(id || '')); return; }
    import('../src/account-sync.js').then((m) => {
        if (typeof OFAI.onEntityWrite === 'function') OFAI.onEntityWrite('workspace', String(id || ''));
        else m.scheduleAccountPush();
    }).catch(() => {});
}

export function withStoreCommit(storeName, mode, fn) {
    return withStore(storeName, mode, fn);
}

/**
 * 分批扫一张表：`onBatch(records)` 拿到一小批记录，返回后这批就随它被回收。
 *
 * 为什么需要它：`dumpAllStores()` 是 `getAll()`，**一次把整表读成一个数组** ——
 * 等于整库正文同时在内存里。真机上库只有 174.8 MB（最大的单条会话 15.8 MB），
 * 但正文变 JS 对象要膨胀好几倍，而账号备份在启动时要把整库过两遍（算索引一遍、算指纹一遍），
 * 页面开一会儿渲染进程 Out of Memory，直接换成"此页存在问题"。
 *
 * 这里先取键（只有键，很小），再按批 `get()`：同时在内存里的正文最多 batch 条。
 * 注意**不能用 IDB 游标 + await**：在 onsuccess 里 await 会让事务结束，游标就死了。
 */
export async function scanStoreBatched(storeName, onBatch, batchSize = 6) {
    const size = Math.max(1, Number(batchSize) || 6);
    if (!OFAI.idbAvailable) {
        const src = storeName === 'workspaces' ? mem.workspaces : (storeName === 'conversations' ? mem.conversations : mem.files);
        const all = [...src.keys()];
        for (let i = 0; i < all.length; i += size) {
            await onBatch(all.slice(i, i + size).map((k) => src.get(k)));
        }
        return;
    }
    const keys = (await withStore(storeName, 'readonly', (store) => idbRequest(store.getAllKeys()))) || [];
    for (let i = 0; i < keys.length; i += size) {
        const slice = keys.slice(i, i + size);
        // eslint-disable-next-line no-await-in-loop
        const recs = await withStore(storeName, 'readonly', (store) => Promise.all(slice.map((k) => idbRequest(store.get(k)).catch(() => null))));
        await onBatch(recs.filter(Boolean));
    }
}

export async function dumpAllStores() {
    let out;
    if (OFAI.idbAvailable) {
        const workspaces = (await withStore('workspaces', 'readonly', (store) => idbRequest(store.getAll()))) || [];
        const conversations = (await withStore('conversations', 'readonly', (store) => idbRequest(store.getAll()))) || [];
        const files = (await withStore('files', 'readonly', (store) => idbRequest(store.getAll()))) || [];
        out = { workspaces, conversations, files };
    } else {
        out = {
            workspaces: [...mem.workspaces.values()],
            conversations: [...mem.conversations.values()],
            files: [...mem.files.values()],
        };
    }
    // 顺手把"哪些 id 现在是占位"这张表刷新一遍（只是加速与诊断；判据永远是记录自己的
    // bodyMissing，见 assertEntityWritable）。一次全量 dump 已经把记录都读到手上了，
    // 这里重建几乎是免费的，却能让"页面重新加载后立刻写入"这条路径也带上结构闸。
    refreshPlaceholderIndexFromStores(out);
    return out;
}

/** 从一份 stores 快照重建占位表（dumpAllStores 与 account-sync 装完占位后都调它）。 */
export function refreshPlaceholderIndexFromStores(stores) {
    placeholderIndex.clear();
    const add = (kind, rec) => { if (isPlaceholderRecord(rec) && rec.id != null) placeholderIndex.set(placeholderKey(kind, rec.id), true); };
    ((stores && stores.workspaces) || []).forEach((r) => add('workspace', r));
    ((stores && stores.conversations) || []).forEach((r) => add('conversation', r));
    ((stores && stores.files) || []).forEach((r) => add('file', r));
    return placeholderIndex.size;
}

export async function replaceAllStores({ workspaces, conversations, files }) {
    const ws = Array.isArray(workspaces) ? workspaces : [];
    const convs = Array.isArray(conversations) ? conversations : [];
    const fls = Array.isArray(files) ? files : [];
    if (OFAI.idbAvailable) {
        // 同步替换必须三表一起提交：任一记录写入失败，全部回滚。
        await withStoresCommit(['workspaces', 'conversations', 'files'], 'readwrite', (tx) => {
            for (const [name, records] of [['workspaces', ws], ['conversations', convs], ['files', fls]]) {
                const store = tx.objectStore(name);
                store.clear();
                records.forEach((record) => store.put(record));
            }
        });
    }
    mem.workspaces.clear();
    ws.forEach((w) => mem.workspaces.set(w.id, w));
    mem.conversations.clear();
    convs.forEach((c) => mem.conversations.set(c.id, c));
    mem.files.clear();
    fls.forEach((f) => mem.files.set(memFileKey(f.workspaceId, f.path), f));
}

// 老存档里"大块内容"的降级（真正的实现在 settings-guard.js，那里不依赖任何别的模块，
// 所以能同时被 persist.js 和测试台单独引用）。这里只负责把结果写进插件日志。
export const legacyHeavyLog = [];
export function degradeLegacyLargeFields(settings) {
    let removed = [];
    try { removed = degradeLegacyHeavyFields(settings); } catch { removed = []; }
    // 推荐子agent 行里那份"连接快照"：同样的性质（老版本写进去的大块内容），同样在
    // "设置进内存的第一步"摘掉。见 settings-guard.js 的 stripRecommendedAgentSnapshots ——
    // 只删 snapshot 这一个键，同一行别的字段一个都不动（用户填的 model / url 必须原样留着）。
    let agentSnaps = [];
    try { agentSnaps = stripRecommendedAgentSnapshots(settings); } catch { agentSnaps = []; }
    removed = [...removed, ...agentSnaps];
    if (!removed.length) return removed;
    legacyHeavyLog.push(...removed);
    for (const r of removed) {
        try {
            if (r.kind === 'agentSnapshot') {
                addLog('推荐子agent 里存过的连接快照已摘掉（每行 ' + Math.max(0, r.bytes) + ' 字节，'
                    + '共 ' + agentSnaps.length + ' 行）',
                '快照是"随用户操作增长"的东西：加一行就多存一份完整 API 设置，'
                + '而设置每次保存都全量重写、还会跟着账号同步走。这一行只留"来源 + 模型 + 地址"三个小字段，'
                + '连接在用的那一刻按来源现解析。');
                continue;
            }
            addLog('设置中已移除旧版写入的大块内容（字段 ' + r.key + '，' + (r.bytes / 1048576).toFixed(1) + 'MB）',
                '只保留一条指针。设置文件是每次保存都全量重写的地方，正文不该放这里。');
        } catch { /* 日志写不上不影响启动 */ }
    }
    return removed;
}

/** 最近一次"摘掉了什么"（测试台/诊断用）。 */
export function legacyHeavyFieldsRemoved() {
    return legacyHeavyLog.map((r) => ({ ...r }));
}
