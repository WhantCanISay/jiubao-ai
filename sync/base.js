// 底座：ST 状态 / 路径过滤 / 请求统计 / 重试退避 / 待传清单 / 冲突快照 / 状态栏
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { pendingUploadInfo } from './retry.js';
import { RETRY_AFTER_BASE_MS } from './retry.js';
import { BAD_ENTITIES_KEY } from './retry.js';
import { BAD_SKIP_AFTER } from './retry.js';
import { BAD_BACKOFF_BASE_MS } from './retry.js';
import { BAD_BACKOFF_MAX_MS } from './retry.js';
import { readBadEntities } from './retry.js';
import { writeBadEntities } from './retry.js';
import { noteEntityFailure } from './retry.js';
import { noteEntityOk } from './retry.js';
import { accountSyncBadEntities } from './retry.js';
import { RETRY_BACKOFF_CAP_MS } from './retry.js';
import { RETRY_AFTER_BUDGET_MS } from './retry.js';
import { RETRY_AFTER_MAX_ATTEMPTS } from './retry.js';
import { SYNC_RETRY_POLICY } from './retry.js';
import { retryStats } from './retry.js';
import { syncRetryStats } from './retry.js';
import { resetSyncRetryStats } from './retry.js';
import { syncRetryDisabled } from './retry.js';
import { syncRetryIgnoresStatus } from './retry.js';
import { sleep } from './retry.js';
import { retryScale } from './retry.js';
import { retryBudgetMs } from './retry.js';
import { retryCapMs } from './retry.js';
import { retryBaseMs } from './retry.js';
import { backoffSleep } from './retry.js';
import { syncInProgressOf } from './retry.js';
import { makeSyncInProgressError } from './retry.js';
import { makeUploadError } from './retry.js';
import { noteSyncInProgress } from './retry.js';
import { uploadWithBackoff } from './retry.js';
import { getCtx, OFAI, isUserBusy } from '../src/state.js';
import { accountLocalKey } from '../src/account-scope.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { perfStart } from '../src/perf.js';
import { addLog } from '../ui/log.js';
import { gzipIfWorthIt, gunzipBytesIfNeeded, isGzipName, withGzipName, withoutGzipName, GZIP_MIN_BYTES } from '../src/gzip.js';
import * as sessionMerge from '../src/merge-session.js';
import {
    bindWorkspaceFromSettings,
    deleteWorkspaceFile,
    dumpAllStores,
    // 只读键（不含正文）：按需索引要靠它剔除"记录已删、syncMeta 还留着"的孤儿行。
    // ⚠️ 这一条原本就在（`dumpStoreKeys` 是早就导入过的），别再往下面补第二份 ——
    // 重复的同名导入是 **SyntaxError**，会让整个模块图链不起来、插件直接不加载
    // （2026-11-29 就是这样把酒保整块弄挂的，悬浮球和设置面板一起消失）。
    dumpStoreKeys,
    scanStoreBatched,
    eagerHydrateEntityBodiesForStartup,
    entityRevOf,
    getConversation,
    getWorkspace,
    // 工作区整表读（只元数据）：按需索引里工作区不靠 syncMeta —— 那张表刻意不核对工作区。
    dumpWorkspaces,
    isPlaceholderRecord,
    isEntityDirtyNow,
    isTombstoned,
    listWorkspaceFiles,
    mergeTombstones,
    noteObservedSeq,
    persistSession,
    putPlaceholderRecord,
    // `putWorkspaceFileRecords` 只在这里用到（globalThis.OFAI_RECOVERY_FS.put）——
    // 少了它，applyPackToStores 里"把刚写好的恢复点补回库里"那一步会抛
    // "putWorkspaceFileRecords is not defined"，被旁边的 catch 吞掉，
    // 于是设置里的恢复点指针指向一个读不到的文件（被 harness_sync_loss 的 C4b/C4/C5 抓住）。
    putHydratedRecord,
    putWorkspaceFileRecords,
    peekWorkspaceFile,
    readSyncMeta,
    recordSyncMetaDigest,
    reconcileSyncMeta,
    replaceAllStores,
    saveSettings,
    syncMetaFingerprint,
    tombstoneEntries,
    tombstoneState,
    withPersistMute,
    writeWorkspaceFile,
} from '../src/persist.js';

import { manifestUrls, resolvedManifestUrl, sha1Hex, hashOne, hashOneAsync, packDigest, cachedChunkHashAsync, convHashKey, fileHashKey, rememberPublishedEntityCount, fetchManifestSharded } from './wire.js';
import { fetchManifest, rememberManifestSeen, pullEntityIfStale, pushAccountPack } from './sync.js';
import { FILE_KEY_SEP, entityFileName, localEntityIndex, entityNeedsUpload, manifestEntityList } from './auto.js';
import { applyPackToStores, reconcileAccount, pullAccountIfNewer } from './apply.js';

/**
 * 模块级可变状态，**故意集中在一个 const 对象里**。
 *
 * 同 persist.js 的理由：这些值拆开之后会被多个文件读和写，而 ESM 的导出绑定是只读的。
 * 放进对象后任何模块都能 `ST.xxx = …`，语义与拆之前完全一致。
 */
export const ST = {
    lastPublishedTombstoneSeq: 0,
    lastAppliedTombstoneSeq: 0,
    manifestReadFailed: false,
    // 最近一次写服务器清单的结果说明（空串 = 上次写成功或还没写过）。
    // 只在"没写成"时由 pushManifest 写入，给状态栏和日志一句实话，不再把失败说成成功。
    lastManifestPushError: '',
    // 最近一次读分片清单的结果：'' 还没读过 / 'ok' / 'absent'（根索引明确 404）/ 'failed'。
    // 'failed' 与 'absent' 必须分开：前者是"这次没读到"，后者才是"服务器上没有"。
    shardReadState: '',
    shardReadReason: '',
    syncInProgressSeenAt: 0,
    conflictSeen: {},
    pushTimer: null,
    pushChain: Promise.resolve(),
    lastPullAt: 0,
    lastPushedAt: 0,
    lastPushedRev: 0,
    lastAppliedRev: 0,
    lastPushedStoresFingerprint: '',
    lastPushedMetaFp: '',
    lastPublishedEntityCount: 0,
    lastPublishedSnapshot: null,
    lastManifestSeen: { revision: 0, digest: '', updatedAt: 0 },
    lastRevProbeBytes: 0,
    lastPushRetryWaits: [],
    lastAppliedDigest: '',
    wiredFocus: false,
    syncModeTransition: false,
    pulledThisLoad: false,
    jsonCacheChars: 0,
    shardManifestMemo: null,
    shardRootEtag: '',
    shardRootMemo: { at: 0, value: null },
    indexReadStats: { requests: 0, hits: 0, bytes: 0, lastAt: 0 },
    shardCacheDb: null,
    entityIndexMemo: { at: 0, value: null },
    pullInFlight: null,
    manualSyncDepth: 0,
    autoVerdictCache: null,
    autoPausedNoted: false,
};

// 正文压缩（计划 §3.1）：见 gzip.js 顶部。上传前压、按**文件名里的标记**决定解压，
// 服务端契约一个字都不改。压缩不可用时退回纯 JS 保底实现，功能不会坏。

// 清单本身就是索引。刻意**沿用老文件名**：老版本客户端也会去拉这个地址，
// 它认得 kind==='account-manifest'，换名字等于把老客户端那条"先比哈希再决定"的路弄断。
export const MANIFEST_FILE = 'ofai-account-sync.manifest.json';
// ── 版本探针（"按需同步"的前置）──────────────────────────────────────────
// 一个只有几百字节的小文件，内容 = "服务器上现在这份清单是谁、什么版本"。
// 焦点/回前台时**先取它**：跟本机记的一致就直接返回，清单（几十 KB）一个字节都不取。
// 它只是**加速器**：读不到、或字段对不上，都必须退回"老实取整份清单"那条老路，
// 绝不能把"探针读不到"当成"远端没变化"（那会让对端的更新永远进不来）。
export const REV_FILE = 'ofai-account-sync.rev.json';
export const REV_KIND = 'account-rev';
// ── 删除墓碑文件（计划 §4）───────────────────────────────────────────────
// 形状：`{ magic:'OFAI', kind:'account-tombstones', baseSeq, entries:[{kind,id,seq}] }`
// 为什么**单独一个文件**（而不是塞进清单）：计划 §一 的账已经算过 —— 清单是每次轮询都要
// 读的东西，永久保留的墓碑会让它一直涨；墓碑只在"序号变了"时才拉一次。
// 高频清单里因此只留一个汇总：`tombstoneSeq`（最高序号）+ `tombstones:{count}`。
export const TOMBSTONE_FILE = 'ofai-account-sync.tombstones.json';
export const TOMBSTONE_KIND = 'account-tombstones';
// ── 单条正文的"该提醒了"阈值（整改报告 §3.3）────────────────────────────
// 一条正文非常大的时候要**说出来**，不许静默。
// 为什么是 8 MB 而不是"硬上限直接拒传"：服务端 `bodyParser.json({limit:'500mb'})`、
// `/api/files/upload` 也照单全收，所以大正文**传得上去**（压缩后更小）；真正的问题在
// 内存与等待时间。拒传反而把用户置于更危险的境地 —— 他会以为"备份好了"，其实服务器上
// 没有这条。所以做法是：照常传，但在状态里如实点名"哪几条很大、多大"。
export const LARGE_ENTITY_BYTES = 8 * 1024 * 1024;
// 本会话里"我已经应用/推送过的墓碑序号"。
// 它只回答"还要不要去取那份墓碑文件"：远端序号 ≤ 它 → 本机已经见过，一个字节都不拉。
// 与 ST.lastManifestSeen 同一个套路：内存变量跟着"我这次真的读到/应用了哪一份"走。
// 上一次**真的应用过**的墓碑序号（applyTombstones 收尾时更新）。
// 刻意与 ST.lastPublishedTombstoneSeq 分开：那个管"上行侧有没有写过"，这个管"下行侧吃到哪了"。
// 合成一个变量会造出"'已经发布给服务端'被当成'本地已经删过'"这种静默错。
// 探针的体积目标：**几百字节**（实测 175 B；对照真机清单 46,492 B ≈ 1/265）。
// 刻意**不**在产品代码里断言这个数字：一个"目标体积"被代码自己检查，只会在某天探针长大时
// 静默改变行为；断言放在测试台里（harness_sync_rev 会量真实字节数并卡 512 B 上限）。

// ── 索引条目的 digest 口径 ──────────────────────────────────────────────
// 16 位十六进制（sha1Hex 输出的长度）。它只用来判断"变没变"，不是安全用途。
// ⚠️ 本机算的 digest 和写进清单的 digest **必须是同一个函数、同一个截断长度**，
// 否则每轮都会把"其实没变"的实体判成变过 → 反复重传（实测踩过：缓存里存了两种形状）。
export const DIGEST_HEX_LEN = 16;
/** 统一的截断点：全模块只有这一处决定 digest 有多长。 */
export function digestShort(hex) {
    return String(hex == null ? '' : hex).slice(0, DIGEST_HEX_LEN);
}

/**
 * ── 机器内部文件（不进同步）────────────────────────────────────────────
 * 这些路径下的东西是**设备本地的安全网/界面状态**，语义上属于"这台机器"，不属于"这个账号"：
 *   · `ws/.ofai/conflicts/**` —— 冲突快照 + 同步前恢复点（一份最大约 433KB、最多 10 份）。
 *     它是**本机**同步出问题时的捞回手段；推给对方设备只会让对方多出一堆看不懂的副本，
 *     而且每次本机同步都写新文件 → 对方反复拉。
 *   · `ws/.ofai/settings/conv-scroll.json` —— 滚动进度。切一次对话就变，
 *     同步它等于"每切一次对话就通知对方设备重拉一遍"。
 * **保留** `ws/.ofai/settings.json`（工作区权限）照旧同步 —— 它是账号级的配置。
 *
 * 这是**单一判据**：上传侧（localEntityIndex）与读取侧（清单里的条目、dumpStoreKeys）
 * 都调它。两边用同一套判据，才不会出现"本机不算它、远端算它"从而永远对不上账。
 */
export const SYNC_EXCLUDED_FILE_PATHS = ['.ofai/settings/conv-scroll.json'];
export const SYNC_EXCLUDED_DIRS = ['.ofai/conflicts'];

/** 归一化成工作区相对路径（去掉 ws/ 前缀、开头的 ./ 与 /），再判是不是机器内部文件。 */
export function isMachineLocalPath(rawPath) {
    // 测试台的**反向对照开关**（生产里永不设置，写法照 persist.js 的 __ofaiPullTimeoutMs /
    // __ofaiBreak 先例）：置真 = 把"排除机器内部文件"这条规则整个关掉。
    // 为什么必须能关：不然"上传集合里没有它们"这条断言无法排除"本来就选不出它们"这种解释。
    if (globalThis.__ofaiSyncExcludeOff) return false;
    let p = String(rawPath == null ? '' : rawPath).replace(/\\/g, '/').trim();
    p = p.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    p = p.replace(/^(ws|files)\//i, '');
    p = p.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    if (!p) return false;
    if (SYNC_EXCLUDED_FILE_PATHS.includes(p)) return true;
    return SYNC_EXCLUDED_DIRS.some((d) => p === d || p.startsWith(d + '/'));
}

/** 工作区文件记录（id 形如 `workspaceId\u0000path`）是不是机器内部文件。 */
export function isMachineLocalFileKey(id) {
    const s = String(id == null ? '' : id);
    const at = s.indexOf(FILE_KEY_SEP);
    return isMachineLocalPath(at >= 0 ? s.slice(at + 1) : s);
}



/**
 * 请求计数器（本机"真的发了几次请求"的实测口径）。
 * 为什么要有它：这一轮的核心承诺是"探针没变时清单请求数为 0"——
 * 没有计数就只能靠"结果没变"间接猜，而结果没变有太多种原因（正好也是假绿的温床）。
 */
export const syncRequestCounts = { rev: 0, manifest: 0, entity: 0, tombstones: 0 };

// ── 读取超时（本模块所有 GET/HEAD 共用一套口径）─────────────────────────────
// 为什么必须有：`fetch` **本身没有超时**（persist.js 里已经为同一条坑写过两段注释：
// RECOVERY_PULL_TIMEOUT_MS 与 entityFetchSignal）。它的失败模式不是"报错"而是"永远不 settle"——
// 上游挂住时 `await` 一直挂着，`try/catch` 一个字都拦不住（catch 只挡抛错，不挡不 settle）。
// 本模块这几处读取全在同步/待上传计数这两条路上，挂住的后果是"整轮同步卡死"。
//
// 为什么分三档而不用一个数（"小文件"与"可能读到正文"的预算本来就该不一样）：
//   · 探针/清单/墓碑：都是几百字节到几十 KB 的自家小文件，给短预算，
//     超了快速按"这轮读失败"处理，上层本来就有重试/降级的路；
//   · 实体正文 / 清单：可能几 MB，慢网络上"慢但会成功"是正常的 —— 给宽预算，
//     宁可多等，也不把一次正常读取误杀成失败（误杀会变成"少同步一条"，比多等更贵）。
// 取值的量级刻意与 persist.js 现有两处对齐（正文 8000ms / 恢复拉取 15000ms），
// 不另立一套：同一个仓库里同类读取的等待预算应当长得差不多。
export const SHORT_READ_TIMEOUT_MS = 5000;
// 清单根 / 清单分片单次读取的预算。原来是 5 秒（跟探针共用），手机上十个分片并发、
// 或中间走一段中继时，一次慢就把整份清单判成"没读到"—— 于是这一轮把服务器当成空的，
// 上传风暴和"回执写成功、清单没写"全从这儿开始。清单是同步的命门，给宽一点：
// 15 秒只影响"读不到"时的等待，读得到时该多快还是多快。
export const MANIFEST_READ_TIMEOUT_MS = 15000;

// 按需校验（pullEntityIfStale）复用清单根的时长。
// 批量读一个目录时每个文件都会查一次根，40 个文件就是 40 次 18KB 请求；
// 8 秒窗口把这一批折成 1 次，又不会让"对端刚改完"拖太久。
export const PULL_ROOT_TTL_MS = 8000;
/** 同时读几个分片。见 fetchManifestSharded 里那段说明。 */
export const SHARD_READ_CONCURRENCY = 10;
export const BODY_READ_TIMEOUT_MS = 8000;

/**
 * 与 persist.js 的 entityFetchSignal 同一套做法：优先 `AbortSignal.timeout`
 * （Chrome 103+ / Safari 16+），不支持就退回 AbortController + setTimeout，
 * 连 AbortController 都没有（极老运行时）就返回 undefined —— 那时行为与改动前一致（没有超时），
 * 而不是让这一次读取直接抛错。
 *
 * ⚠️ 返回的 signal 必须直接交给 `fetch`（**不要**再套一层 `Promise.race`）：fetch 收到 signal 后
 * 超时是以 AbortError 失败，调用方各个 `try/catch` 按普通失败处理 —— "读不到"照旧走它自己那条路。
 * 全模块只有这一处决定"怎么超时"，其余读取点只决定"给多少毫秒"。
 */
export function readAbortSignal(timeoutMs) {
    // 测试台反向对照（生产里永不设置，写法照 persist.js 的 __ofaiPullTimeoutMs 先例）：
    // 置真 = 把超时整个去掉，装回"没有超时"的旧行为，用来证明"超时后继续走"这条断言不是恒真的。
    // 返回 undefined 而不是别的东西：旧行为就是"不传 signal"，这样反向档是**忠实的**旧行为。
    if (globalThis.__ofaiSyncReadTimeoutOff === true) return undefined;
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : SHORT_READ_TIMEOUT_MS;
    try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            return AbortSignal.timeout(budget);
        }
    } catch { /* 往下退 */ }
    try {
        const ac = new AbortController();
        setTimeout(() => { try { ac.abort(); } catch { /* 请求已经结束 */ } }, budget);
        return ac.signal;
    } catch {
        return undefined;
    }
}

/**
 * 最近一次读服务器清单，是**读失败**还是**服务器上本来就没有**。
 *
 * 这两种情况 `fetchManifest()` 都返回 null，但它们的含义完全不同，而推送侧那道硬护栏
 * 必须分得清（否则会把"换了一台服务器/刚清过服务端"误判成"清单被改小了"）：
 *   · 服务器上本来就没有清单（HTTP 404）——**没有可缩的索引**。这次写出去的就是唯一那份
 *     索引，历史上那些孤立实体文件本来也没有任何索引指着它们，所以不存在"清单一缩，
 *     别的设备就看不到"这回事。硬护栏不该在这里拦（真机踩过：测试台里"换一台设备"
 *     就是把假服务端清空，于是本地记的上一份快照成了参照物，一次正常推送被误拒）。
 *   · 读失败（500 / 网络错 / 200 但形状不对）——**清单很可能还在**，只是这一轮没读到。
 *     这种情况必须按"本机记的上次写上去那份清单"兜底：真机上用户那 196 条被推成 7 条
 *     就是这一类（读到一半失败、然后拿本机那几条去覆盖）。
 * 每次 `fetchManifest()` 开头重置，所以它描述的永远是"这一轮最后一次读清单"的结果。
 */

/** 取计数（测试台/诊断用）。返回的是快照，改它不影响内部计数。 */
export function syncRequestStats() {
    return { ...syncRequestCounts };
}
/** **仅供测试台**：把计数清零，用来在一段操作前建立"从这里开始数"的基线。 */
export function resetSyncRequestStats() {
    syncRequestCounts.rev = 0;
    syncRequestCounts.manifest = 0;
    syncRequestCounts.entity = 0;
    syncRequestCounts.tombstones = 0;
}
// 一个实体一个文件的文件名前缀。见 entityFileName() 上面的说明。
export const ENTITY_PREFIX = 'ofai-acct-';
// 推送/拉取实体时的并发上限。
// 为什么是 4：每个实体是一次独立的 HTTP 请求，服务端（express）是单进程，
// 并发开大只是把内存里的 base64 同时堆高；4 已经能把"几百个小文件"的总耗时压到接近
// 单个来回的若干倍，同时不至于让几十 MB 的正文同时驻留内存。
export const MAX_CONCURRENT_ENTITIES = 4;
export const SYNC_KIND = 'account-sync';
export const PUSH_DEBOUNCE_MS = 1800;
// 生成中把推送往后推（每 6 秒再看一眼，还在生成就继续等）——别让几十 MB 的重建打断流式输出
export const GENERATING_PUSH_DELAY_MS = 6000;
export const PULL_THROTTLE_MS = 12000;
export const CLIENT_KEY = 'ofai_client_id';
// ── 备份开关**按设备**（计划 §5 第 2–5 条决定）─────────────────────────────
// 为什么落 localStorage 而不是 `OFAI.settings`：那个设置存的是**酒馆账号**的设置，
// 各端是同一个值 —— 于是"手机开、电脑关"根本做不到（一端关掉，另一端刷新后也变成关）。
// 用户明确要的是**按设备**：这台机器要不要自动备份，是这台机器的事。
//
// 存储键带 `v1` 后缀：将来语义变了可以换键，不会把老值误读成新语义。
export const DEVICE_SYNC_KEY = 'ofai_sync_enabled_v1';

// 仅本次页面生命周期暂停服务器漫游：用户明确选“本次关闭”时置真，不落盘。
// 刷新/下次打开页面模块重新初始化即恢复；不改变用户原来的本机设备开关。
let ROAMING_PAUSED_THIS_PAGE = false;
export function pauseRoamingForThisPage() { ROAMING_PAUSED_THIS_PAGE = true; }
export function resumeRoamingForThisPage() { ROAMING_PAUSED_THIS_PAGE = false; }
export function roamingPausedForThisPage() { return ROAMING_PAUSED_THIS_PAGE === true; }

/**
 * 读这台设备的备份开关。
 *
 * ⚠️ **迁移**：老版本把开关存在 `OFAI.settings.accountSyncEnabled`（账号级）。
 * localStorage 里**没有**值时，回退读那个老字段 —— 这样升级上来的用户不会突然被打开备份
 * （他可能特意关过），也不会被静默关掉。一旦在这台设备上写过一次，就以本机为准。
 */
export function deviceSyncEnabledRaw() {
    try {
        const v = localStorage.getItem(accountLocalKey(DEVICE_SYNC_KEY));
        if (v === '1') return true;
        if (v === '0') return false;
    } catch { /* 读不到 localStorage 就按默认关闭 */ }
    // ── 默认关闭 ────────────────────────────────────────────────────────────────
    // 同步要用户**主动**打开：单端 127.0.0.1 用户根本不需要它，默认开着等于每次启动
    // 都去 user/files 里翻一遍（实测：只要远端有历史文件，一次启动就是上百个 GET）。
    // 云酒馆与手机流量下这是实打实的浪费，对单端用户则是纯打扰。
    // 老字段只在**显式写过 true** 时才生效（`!== false` 会把"没设过"当成开启，这里不能那么判）。
    return OFAI.settings.accountSyncEnabled === true;
}

/** 写这台设备的备份开关。写成功才算数（localStorage 失败时返回 false，调用方要如实报）。 */
export function writeDeviceSyncEnabled(on) {
    // 用户在设置里重新打开漫游 = 明确结束本次暂停；关闭持久开关不额外改暂停标记。
    if (on) ROAMING_PAUSED_THIS_PAGE = false;
    // 反向控制 `__ofaiTogStoreInAccount`（**只有测试台会设置**，生产永不设置）：
    // 把开关写回酒馆**账号设置**（旧行为）。用来证明"开关存本机、不存账号"这条断言真的在盯
    // —— 而不是碰巧那个字段恰好没被写。
    if (globalThis.__ofaiTogStoreInAccount === true) {
        try { OFAI.settings.accountSyncEnabled = !!on; saveSettings(); } catch { /* ignore */ }
        return true;
    }
    try {
        localStorage.setItem(accountLocalKey(DEVICE_SYNC_KEY), on ? '1' : '0');
        return true;
    } catch {
        return false;
    }
}


// ── 服务端"正在同步，请稍后"（计划 §6.1）────────────────────────────────────
// 酒馆自己的局域网同步（Luker LAN Sync）在整段 runPull 期间会挡住用户发起的写入：
// `/api/files/(upload|delete)` 直接回 **409 + `Retry-After: 5`**（实测见
// docs/luker-sync-conflict.md 的 A5/in-progress-gate.js:82-100、:225-231）。
// 我们这个插件写 `user/files/**` 走的正是这两条路径，所以同步窗口里上传/删除会**被拒**。
//
// 为什么必须退避重试而不是当场失败：被拒 ≠ 数据坏了，那是"这一秒别写"。当场失败的话
// 一次删除要等用户下次手动点同步才补上，而清单里没有它 → 对端一直以为删除没发生。
// 同一个信号还有第二个来源：**同一个账号在两个标签页里同时写**（服务端权威文件的写闸）。
//
// 判据只用两样东西，不猜：**HTTP 409**，以及**响应带不带 `Retry-After`**。
// 不看正文里那串 `SYNC_IN_PROGRESS` 也能成立（正文读了就记进日志，当证据用）。
export async function pendingLocalEntities() {
    const out = [];
    const BATCH = 8;
    for (const store of ['conversations', 'files']) {
        let buf = [];
        const flush = async () => {
            if (!buf.length) return;
            const part = buf;
            buf = [];
            const stores = store === 'conversations'
                ? { workspaces: [], conversations: part, files: [] }
                : { workspaces: [], conversations: [], files: part };
            out.push(...await localEntityIndex(stores, { withFileBodies: false }));
        };
        // eslint-disable-next-line no-await-in-loop
        await scanStoreBatched(store, async (batch) => {
            buf.push(...batch);
            if (buf.length >= BATCH) await flush();
        }, BATCH);
        await flush();
    }
    // 工作区整表读：记录里只有名字和目录表，几百条也就几十 KB
    const ws = await dumpWorkspaces().catch(() => []);
    out.push(...await localEntityIndex({ workspaces: ws, conversations: [], files: [] }, { withFileBodies: false }));
    return out;
}

export async function pendingUploadSnapshot({ force = false } = {}) {
    const prev = OFAI.settings.pendingSync || {};
    const now = Date.now();
    if (!force && prev.known === true && prev.count >= 0 && (now - Number(prev.checkedAt || 0)) < 2000) {
        return { ...prev, cached: true };
    }
    let info;
    try {
        info = await pendingUploadInfo();
    } catch (e) {
        info = {
            known: false, count: -1, total: -1,
            text: '待上传条数未知（读取本机条目列表失败：' + ((e && e.message) || e) + '）—— **这不等于"已经备份好了"**',
            invariant: 'unknown', unreachableReason: String((e && e.message) || e), checkedAt: Date.now(),
        };
    }
    // 测试台**可选**的记账钩子（生产里永不设置 __ofaiPendingCapture）：
    // 有了它，测试台能直接断言"这个函数到底返回了什么"，而不是拿界面文案去反推内部值
    // （那是"拿被测的口径证明被测"）。它只读不改，关掉开关就完全不存在。
    if (globalThis.__ofaiPendingCapture) {
        try { (globalThis.__ofaiPendingLog = globalThis.__ofaiPendingLog || []).push({ ...info, at: Date.now() }); }
        catch { /* 记账失败不能影响正事 */ }
    }
    OFAI.settings.pendingSync = {
        known: info.known === true,
        count: Number(info.count),
        total: Number(info.total),
        text: String(info.text || ''),
        invariant: String(info.invariant || ''),
        unreachableReason: String(info.unreachableReason || ''),
        checkedAt: Number(info.checkedAt) || Date.now(),
    };
    return { ...OFAI.settings.pendingSync, cached: false };
}

/**
 * 只为待上传条数服务的清单探针。**与拉取侧刻意分开**：
 * `fetchManifest()` 在拉取路径上返回 null 的含义是"远端没有/读不到，交给别的分支判"，
 * 而这里必须分清三件事，一件都不能混：
 *   · `no-index`  服务器上有清单但**没有逐条索引** → 逐条比对做不了 → 算不出来
 *   · `unreadable` 读不到（没配地址 / 网络失败 / 5xx）→ 算不出来（**绝不是 0**）
 *   · `entities`  有清单也有逐条索引 → 可以逐条比对
 */
export async function probeRemoteManifestForPending() {
    const asked = manifestUrls();
    if (!asked.length) return { kind: 'unreadable', why: '没有配置同步地址', detail: '没有配置同步地址' };
    let lastErr = '';
    for (const url of asked) {
        syncRequestCounts.manifest++;
        let res = null;
        try {
            // 短超时：这一处只读清单自己（小文件），读不到时必须尽快返回 unreadable ——
            // 界面在等这一步算"待上传条数"，而它按普通失败处理后仍有重试/如实说"算不出来"两条路。
            res = await fetch(url, { method: 'GET', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS) });
        } catch (e) {
            lastErr = (e && e.message) || String(e);
            continue;
        }
        if (res.status === 404) continue;              // 这个地址上确实没有清单
        if (!res.ok) { lastErr = 'HTTP ' + res.status; continue; }
        let m = null;
        let raw = '';
        try { raw = await res.text(); m = JSON.parse(raw); } catch (e) { lastErr = '清单不是合法 JSON'; continue; }
        if (!(m && m.magic === 'OFAI' && m.kind === 'account-manifest')) { lastErr = '该地址未返回账号备份清单'; continue; }
        OFAI.settings.accountSyncManifestUrl = resolvedManifestUrl(res, url);
        const entities = manifestEntityList(m);
        if (!entities) return { kind: 'no-index', manifest: m };
        return { kind: 'entities', manifest: m, entities };
    }
    // 所有候选地址都试过了：404 是"远端确实没有"，别的错误是"读不到"。
    if (!lastErr) return { kind: 'none' };
    return { kind: 'unreadable', why: '服务器清单读不到', detail: lastErr };
}

// ── 冲突快照 ────────────────────────────────────────────────────────────
// 两端改了同一层楼时插件拒绝猜，会把**两边的完整对话**留下来。
// 以前这些内容塞在设置里的一个字段里：只写不读，数据在但用户看不见、也点不了恢复，
// 而且每次同步都覆盖，等于没有。
//
// 现在照酒馆自己的做法（它把聊天备份写成 backups/chat_<名>_<时间戳>.jsonl、
// 按数量上限清理）改成写**工作区文件**：带时间戳、放在固定目录、只留最近 N 份。
// 好处是不用另做界面 —— 它直接出现在侧栏的文件列表里，能看、能导出。
export const CONFLICT_DIR = '.ofai/conflicts';
export const MAX_CONFLICT_FILES = 20;
// 合并判断有误时的"本机同步前完整快照"目录。**同一个目录也按数量上限清理**：
// 它是工作区文件（进 IndexedDB + 服务端备份），不是设置，所以多一点也不会让酒馆写设置时变慢，
// 但无上限地堆下去会顶到工作区体积上限（maxWorkspaceBytes）。
export const RECOVERY_DIR = '.ofai/conflicts/recovery';
export const MAX_RECOVERY_FILES = 10;
// 同一场冲突在同一个设备上只写一次（指纹去重），避免每次聚焦同步都多出一个文件。
// 「设置里发现老版本写入的大块内容」的自证记录：由 persist.js 在 loadSettings 里调用
// 抽到 globalThis 上是因为下面那段代码要能被测试台单独调用（导出面已冻结，不再加新导出）。
// 按函数体单独抽出来跑，抽出来的环境里解析不到同模块的 import 名。
try {
    globalThis.OFAI_LEGACY_HEAVY_HOOK = (removed) => {
        const list = Array.isArray(removed) ? removed : [removed];
        const total = list.reduce((n, r) => n + (Number(r && r.bytes) || 0), 0);
        addLog('设置中已移除旧版写入的大块内容（' + list.length + ' 个字段，共 '
            + (total / 1048576).toFixed(1) + 'MB）',
            '设置仅保留索引，不保存正文。字段：' + list.map((r) => r && r.key).join('、'));
    };
} catch { /* 非浏览器环境忽略 */ }

/**
 * 同步前的"撤销点"：把**这一次会被替换掉的本机内容**存成工作区文件。
 *
 * 为什么不能放设置：设置文件是酒馆**每次保存都全量重写**的地方。老版本把这整份副本
 * （workspaces + conversations）写进 `OFAI.settings.accountSyncLastLocalBackup`，
 * 真机实测这一个字段 70.13MB = 整个设置文件的 90%，而滚动进度每 500ms 就让酒馆重写一次
 * 77MB 的设置文件 —— 2026-10-03 服务器堆 4.0GB 爆掉就是这么来的。
 *
 * 为什么还要写：合并逻辑万一判断有误，用户得有个能捞回来的地方。所以写，但写进
 * **工作区文件**（`ws/.ofai/conflicts/recovery/`）：不参与设置文件的全量重写，
 * 也能被 library_read 读到。⚠️ 注意 `.ofai/` 是**点目录**：文件面板默认**不显示**，
 * 要看它得开标题栏那个「显示 .ofai/、cache/ 这类隐藏目录」开关 —— 所以写入时会
 * 把完整路径打进日志（别让用户凭猜）。按数量上限只留最近 MAX_RECOVERY_FILES 份。
 *
 * ⚠️ 真正的写入动作**内联在下面的调用点里**，只引用 globalThis（理由同 OFAI_CONFLICT_FS）：
 * applyPackToStores 会被 probe_merge*.mjs 按函数体抽出来塞进 AsyncFunction 跑，
 * 那样抽出来的环境里解析不到本模块的函数/import 名，而且**嵌套的函数声明会把抽取截断**。
 * 这里只留常量。
 */

// 同 OFAI_CONFLICT_FS：把写/列/删/补/再删五个口子挂到 globalThis 上，供上面那段被抽取执行的代码调用。
// put / drop 是给"刚写好的安全网文件"用的：下面的 replaceAllStores() 会把 files store 整个清掉
// 再写回它自己那份清单，而那份清单算在**动这些文件之前** —— 不补这一步：
//   · 刚写的 recovery/冲突快照会被顺手冲掉，设置里的指针指向一个读不出来的路径
//     （实测被 harness_sync_loss 的 C4b/C4/C5/C5b 抓住）；
//   · 刚按数量上限删掉的旧文件会被那份清单**变回来**，上限等于没生效
//     （实测：连做 12 轮同步，recovery 目录从应有的 10 份涨到 13 份）。
try {
    globalThis.OFAI_RECOVERY_FS = {
        write: (wsId, rel, body, mime) => writeWorkspaceFile(wsId, rel, body, mime),
        list: (wsId, rel) => listWorkspaceFiles(wsId, rel),
        remove: (wsId, rel) => deleteWorkspaceFile(wsId, rel),
        put: (records) => putWorkspaceFileRecords(records),
        drop: (items) => Promise.all((Array.isArray(items) ? items : []).map(async (it) => {
            if (!it || !it.path) return null;
            try { return await deleteWorkspaceFile(it.wsId || OFAI.currentWorkspaceId, it.path); }
            catch { return null; }
        })),
    };
} catch { /* 非浏览器环境忽略 */ }

export function conflictStamp(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate())
        + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

export function conflictFingerprint(id, entry) {
    return [
        String(id),
        entry && entry.winnerSide,
        ((entry && entry.conflictMids) || []).join(','),
        Number(entry && entry.local && entry.local.updatedAt) || 0,
        Number(entry && entry.remote && entry.remote.updatedAt) || 0,
    ].join('|');
}

/**
 * 把冲突写成工作区文件，并按数量上限清掉最旧的。
 * 返回 { dir, files: { 对话id: 相对路径 } }（写失败的没有条目）。
 * 任何失败都只记日志，绝不影响合并本身。
 */
export async function writeConflictSnapshots(wsId, conflictMap) {
    const written = {};
    // 写下去的文件记录（writeWorkspaceFile 的返回值）。上层要把它们**补回库里**：
    // 紧跟其后的 replaceAllStores() 会清空 files store，把刚写的这几个顺手冲掉。
    const records = [];
    // 这一轮按数量上限**删掉**的旧文件。同样要报给上层：replaceAllStores() 的 files 清单
    // 是它自己进函数时那份快照，里面还有这些被删的文件 —— store.clear() 之后再写回，
    // 等于把刚删的又变回来（实测：连做 12 轮同步，recovery 目录从应有的 10 份涨到 13 份）。
    const removed = [];
    const result = { dir: CONFLICT_DIR, files: written, records, removed };
    if (!wsId || !conflictMap) return result;
    const ids = Object.keys(conflictMap);
    if (!ids.length) return result;
    const now = Date.now();
    for (const id of ids) {
        const entry = conflictMap[id] || {};
        const fp = conflictFingerprint(id, entry);
        if (ST.conflictSeen[id] === fp) continue;          // 同一场冲突不重复写
        const safe = String(id).replace(/[^\w-]/g, '_').slice(0, 60) || 'conv';
        // 文件名里带上指纹短哈希：同一秒内出现两场不同冲突时不会撞名互相覆盖
        // （撞名会让后者覆盖前者，等于悄悄丢一份）。
        let tag = '';
        try { tag = '_' + hashOne(fp).slice(0, 6); } catch { tag = ''; }
        const rel = CONFLICT_DIR + '/' + safe + '_' + conflictStamp(now) + tag + '.json';
        const body = JSON.stringify({
            at: now,
            conversationId: id,
            title: entry.title || '',
            reason: entry.reason || '',
            winnerSide: entry.winnerSide || '',
            conflictMids: entry.conflictMids || [],
            howToUse: '两台设备修改了同一聊天楼层。未自动合并，已保留两边的完整对话：'
                + '选定要保留的版本后，用该版本的 session.convHistory 替换原对话内容。',
            winner: entry.winnerSide === 'remote' ? (entry.remote || null) : (entry.local || null),
            local: entry.local || null,
            remote: entry.remote || null,
        }, null, 2);
        try {
            // writeWorkspaceFile 返回的就是落库的那条记录，原样交给上层"换过 store 之后补回去"
            const rec = await writeWorkspaceFile(wsId, rel, body, 'application/json');
            ST.conflictSeen[id] = fp;
            written[id] = rel;
            if (rec) records.push(rec);
        } catch (e) {
            addLog('写冲突快照失败（不影响同步）', (e && e.message) || String(e));
        }
    }
    // 清理：按**修改时间**倒序保留最新 MAX_CONFLICT_FILES 份。
    // 不能按文件名排序 —— 文件名以对话 id 开头，按名字排等于按 id 排，
    // 会把"刚写的这份"当成最旧的删掉。
    try {
        const files = await listWorkspaceFiles(wsId, CONFLICT_DIR);
        const list = (files || []).filter((f) => f && typeof f.path === 'string' && f.path.endsWith('.json'));
        if (list.length > MAX_CONFLICT_FILES) {
            list.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
            for (const f of list.slice(MAX_CONFLICT_FILES)) {
                try { await deleteWorkspaceFile(wsId, f.path); removed.push({ wsId, path: f.path }); } catch { /* 清理失败不影响主流程 */ }
            }
        }
    } catch { /* 清理失败不影响主流程 */ }
    return result;
}

// applyPackToStores 是被测试台按名字抽取出来单独跑的（见 probe_merge.mjs 的说明），
// 它不能直接引用同模块的 import 名，否则在测试环境里会解析不到。
// 所以照 OFAI_SESSION_MERGE 的老办法，通过 globalThis 传进去。
try {
    globalThis.OFAI_CONFLICT_FS = { snapshot: writeConflictSnapshots };
} catch { /* 非浏览器环境忽略 */ }

// 楼层级合并的纯函数。applyPackToStores 里通过一个**带命名空间的全局键**取用它：
// 既有测试 probe_merge.mjs 把 applyPackToStores 抽出来塞进 AsyncFunction 跑，只喂了
// 固定几个依赖，同模块的 import 名在那种环境下取不到；而 globalThis 在两种环境下都可用，
// 于是生产路径和被测路径是同一条代码路径。用一个短的局部别名赋值，避免 import 名被同名
// 形参遮蔽（`globalThis.sessionMerge = sessionMerge` 这种写法会踩这个坑）。
export const sessionMergeNs = sessionMerge;
globalThis.OFAI_SESSION_MERGE = sessionMergeNs;

// 内容指纹。revision 是"各设备自己 +1"的计数，跨设备会撞号，
// 所以"这份是不是我已经推过/应用过的同一份内容"只能靠指纹判断。
// 上一次**成功推上去**的 stores 便宜指纹：用来挡掉"根本没变"的重复推送（见 pushAccountPack）
// 同一件事的"便宜版本"：只由 syncMeta（id/updatedAt/size）算出来的指纹。
// 有它就能在**不读正文**的前提下判断"本机内容与上次成功推送时是否逐条一致"。
// 最近一次**真的成功写上去**的清单里有多少条目（跨页面加载持久化，落在酒馆账号设置里）。
//
// 为什么必须记它：推送前那道"什么都没变就直接走人"的便宜预检只比**本机 stores 指纹**
// ——内容没动就跳过。可是服务器上的清单可能已经被**另一台设备**改小了（真机事故：
// 手机推了一次，把电脑那 196 条缩成 7 条）。这时候电脑本机内容一个字节都没变，
// 预检就永远跳过它，**它再也不会去重写清单**——用户于是没有自救手段。
// 记下"上次我写上去的是几条"之后，预检多一个判据：本机条数 ≠ 上次写上去的条数 ⇒ 不跳过。
// 这只是本地整数比较，不额外发任何请求（预检的"便宜"性质不变）。
// 上一次真的写上去的那批条目的身份快照（见 rememberPublishedEntityCount）。
// 用途只有一个：**读不到服务器清单**时，硬护栏还能说清"会少掉哪几条"。
// 本会话里"我最近一次真的读到/应用/推送过的那份清单"的版本三件套。
// 探针短路用它判，而不是用设置里的三个字段（理由见 rememberManifestSeen）。
// 最近一次写上去的探针有多大（给测试台/自检报"实测字节数"用，不参与任何判断）。
// 最近一次推送里**每一条各自**退避了多久（生产口径毫秒，按条目分开记）。
// 给测试台断言"退避序列 = [5000,10000,…]"用；不参与任何判断。

export function setSyncStatus(state, detail) {
    OFAI.accountSync = OFAI.accountSync || { state: 'idle', at: 0, detail: '', url: '' };
    OFAI.accountSync.state = state;
    OFAI.accountSync.at = Date.now();
    if (detail != null) OFAI.accountSync.detail = String(detail);
}

/**
 * 给 persist.js 的"恢复上次位置"用的状态栏入口。
 *
 * 为什么单独开一个导出：这块状态栏（OFAI.accountSync）的所有者是本模块，
 * 而 persist.js **不能静态 import 本模块**（本模块静态依赖它，会成环），只能动态 import。
 * 内网的 setSyncStatus 刻意不导出（不想让它变成到处都能调的公共 API），
 * 所以这里窄窄地开一个口子：只允许"设一句话 + 一个状态"。
 */
export function setSyncStatusForPersist(state, detail) {
    setSyncStatus(state, detail);
}

/**
 * 这台设备的备份开关是不是开着。
 *
 * **按设备**（计划 §5）：读本机 localStorage，读不到才回退到老字段（账号级）做迁移。
 * 用户口径：一端关掉不该影响另一端 —— 所以这个函数**绝不**去写/读酒馆账号设置里的那个开关。
 */

// 这一轮页面有没有真的把远端清单接到本机（persist.js 的「默认工作区」兜底要问它）。

/** 「默认工作区」的兜底判据：同步开着但还没拉过，就别急着建。 */
export function accountSyncPulledThisLoad() {
    return ST.pulledThisLoad;
}

export function accountSyncEnabled() {
    // 模式切换期间只允许显式拉取/落盘，自动推送与聚焦同步不能插队。
    // 仅本次关闭服务器漫游时，整个自动同步层按“已关闭”处理（不写坏持久开关）。
    return !ROAMING_PAUSED_THIS_PAGE && !ST.syncModeTransition && deviceSyncEnabledRaw();
}

export function requestHeaders() {
    const ctx = getCtx();
    if (typeof ctx.getRequestHeaders === 'function') return ctx.getRequestHeaders();
    return { 'Content-Type': 'application/json' };
}

export function getClientId() {
    try {
        let id = localStorage.getItem(accountLocalKey(CLIENT_KEY));
        if (!id) {
            id = 'c_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
            localStorage.setItem(accountLocalKey(CLIENT_KEY), id);
        }
        return id;
    } catch {
        return 'c_mem';
    }
}

export function bytesToB64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

/**
 * 分块编码 + 让出主线程。
 *
 * 为什么必须这么做：账号备份几十 MB 时，"字符串 → 字节 → base64 → 再套一层 JSON" 是一条
 * 几百毫秒到几秒的连续主线程占用（实测 15MB 就要 591ms，51MB 约 3 秒），
 * 这段时间用户点哪儿都没反应。改成每 512KB 让一次事件循环：
 * 总时间几乎不变，但被切成一个个小任务，输入/滚动/打字都能插进来。
 */
export async function bytesToB64Async(bytes, onProgress) {
    const CHUNK = 0x8000;         // 每次 fromCharCode 的量
    const YIELD_EVERY = 16;       // 每 16 块（512KB）让一次
    const parts = [];
    for (let i = 0, n = 0; i < bytes.length; i += CHUNK, n++) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
        if (n % YIELD_EVERY === YIELD_EVERY - 1) {
            if (typeof onProgress === 'function') onProgress(i + CHUNK, bytes.length);
            await new Promise((r) => setTimeout(r, 0));
        }
    }
    // btoa 本身也有成本，但这一段已经在字符串上了；再让一次再算，别和上面的拼接叠成一个长任务
    await new Promise((r) => setTimeout(r, 0));
    return btoa(parts.join(''));
}

/** 分块 encode（TextEncoder 一次性做几十 MB 也是一次长任务），同样定期让出。 */
export async function textToBytesAsync(text, onProgress) {
    const s = String(text ?? '');
    const CHUNK = 1 << 20;        // 1MB 字符
    const enc = new TextEncoder();
    const parts = [];
    for (let i = 0; i < s.length; i += CHUNK) {
        parts.push(enc.encode(s.slice(i, i + CHUNK)));
        if (typeof onProgress === 'function') onProgress(Math.min(i + CHUNK, s.length), s.length);
        await new Promise((r) => setTimeout(r, 0));
    }
    const total = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

export function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

export async function blobToB64(blob) {
    const buf = await blob.arrayBuffer();
    return bytesToB64(new Uint8Array(buf));
}

export function localClock(stores) {
    let max = 0;
    const bump = (n) => { const v = Number(n) || 0; if (v > max) max = v; };
    (stores.workspaces || []).forEach((w) => bump(w.updatedAt));
    (stores.conversations || []).forEach((c) => bump(c.updatedAt));
    (stores.files || []).forEach((f) => bump(f.updatedAt));
    // 最后一次拉取/推送过的账号备份时钟也算本机时钟。
    // 否则 pack.updatedAt 是推送时刻（≥ 记录时间戳，还含推送防抖），
    // 会比本机记录时钟永远"新 400ms 以上"，导致每次聚焦都重复拉取并弹提示。
    bump(OFAI.settings?.accountSyncUpdatedAt);
    return max;
}

export function localHasRealData(stores) {
    if ((stores.workspaces || []).length === 0) return false;
    const convs = stores.conversations || [];
    const files = stores.files || [];
    // 第三种**不算"本机有内容"**：正文还没取回来的**占位记录**（计划 §3）。
    // 它们只是清单的目录项（元数据 + 空壳），本机一个字节正文都没有。
    // 拿它们当"有东西可推"，一台只建了占位的新设备就会排一次基本空的推送 ——
    // 那正是闸门要防的那类事（何况占位记录本来就被挡在上行之外）。
    //   · `.ofai/settings.json` —— 工作区权限，本机自动建工作区时就会有，不算用户数据；
    //   · 机器内部文件（`.ofai/conflicts/**`、`.ofai/settings/conv-scroll.json`）——
    //     它们被**有意排除出同步**，如果拿它们当"本机有真实内容"，一台只剩安全网的机器
    //     就会被判成"有东西可推"，把一次基本空的推送排上队（正是闸门要防的那类事）。
    if (files.some((f) => f && f.bodyMissing !== true && f.path && !isMachineLocalPath(f.path) && f.path !== '.ofai/settings.json')) return true;
    if (convs.some((c) => c && c.bodyMissing !== true && Array.isArray(c.session?.convHistory) && c.session.convHistory.length)) return true;
    if ((stores.workspaces || []).filter((w) => w && w.bodyMissing !== true).length > 1) return true;
    if (convs.filter((c) => c && c.bodyMissing !== true).length > 1) return true;
    return (stores.workspaces || []).some((w) => w && w.bodyMissing !== true && w.name && w.name !== '默认工作区');
}

export async function fileToWire(rec) {
    const item = {
        id: rec.id,
        workspaceId: rec.workspaceId,
        path: rec.path,
        mime: rec.mime,
        size: rec.size,
        updatedAt: rec.updatedAt,
        createdAt: rec.createdAt,
    };
    if (typeof rec.text === 'string') {
        item.text = rec.text;
        return item;
    }
    if (rec.blob) {
        try {
            item.base64 = await blobToB64(rec.blob);
            return item;
        } catch {
            // 编码失败时必须显式标记，否则会产出一个"看起来正常但没内容"的 wire 项，
            // 拉到另一端后覆盖掉那边的好文件（静默数据丢失）。
            item.contentOmitted = true;
            return item;
        }
    }
    // 既无 text 也无 blob：只有 size>0 才算异常，否则就是真正的空文件
    if (Number(rec.size) > 0) item.contentOmitted = true;
    return item;
}

export function wireHasContent(item) {
    return typeof item?.text === 'string' || typeof item?.base64 === 'string';
}

export function fileFromWire(item) {
    const rec = {
        id: item.id,
        workspaceId: item.workspaceId,
        path: item.path,
        mime: item.mime,
        size: item.size || 0,
        updatedAt: item.updatedAt || Date.now(),
        createdAt: item.createdAt || item.updatedAt || Date.now(),
        text: typeof item.text === 'string' ? item.text : null,
        blob: null,
    };
    if (item.base64 && rec.text == null) {
        const bytes = b64ToBytes(item.base64);
        rec.blob = new Blob([bytes], { type: rec.mime || 'application/octet-stream' });
        rec.size = rec.size || bytes.length;
    }
    return rec;
}

/**
 * 造出**与推送同一个 pack 形状**的快照，但**不把文件转成 base64** —— 只取它们的大小/时间戳。
 *
 * 用途：清单（索引）和整包指纹只需要"文件多大、多新、正文长度"，不需要正文本身。
 * 拆分之前每次推送都必须把全部文件编码一遍才能算出清单和指纹；现在远端已经有索引时
 * 完全不需要这个重量级步骤（这是"降低同步时的加载延迟和开销"里最大的一块）。
 *
 * 为什么得到的 digest 和整包一样：packDigest 对文件只用 [size, updatedAt, 正文长度]
 * 这三样，而大小/长度在 stores 记录里本来就有。会话和工作区用的是同一批对象。
 */
export function packDigestFromStores(stores) {
    // 只取 fileToWire 会填的那几个字段（size/updatedAt/正文长度），不碰正文。
    // 空文件（size=0、没有正文）也是合法状态，照实记 0，不能拿别的数字顶替。
    const files = (stores.files || []).map((rec) => ({
        workspaceId: rec.workspaceId,
        path: rec.path,
        size: Number(rec.size) || (rec.blob && rec.blob.size) || (typeof rec.text === 'string' ? rec.text.length : 0),
        updatedAt: rec.updatedAt,
        text: typeof rec.text === 'string' ? rec.text : null,
        base64: (!rec.text && rec.blob) ? 'blob' : null,
    }));
    const convs = (stores.conversations || []).map((c) => ({ id: c.id, updatedAt: c.updatedAt, session: c.session || null }));
    const base = packDigest({ workspaces: stores.workspaces || [], conversations: convs, files });
    // ── 墓碑序号必须一起进"内容指纹"（计划 §4）─────────────────────────────
    // 为什么：清单指纹是各设备判断"服务器那份我是不是已经应用过了"的**唯一**判据
    // （pullAccountIfNewer / reconcileAccount 都拿它短路）。删除**不改任何实体内容**，
    // 只改墓碑序号 —— 不混进来的话，删除传播到对端时那份清单的 digest 跟上次一模一样，
    // 对端会判"这份我已经有了"直接跳过，墓碑永远读不到，删除就不生效了。
    // 单独哈希一次再拼：内容变、墓碑变都会让 digest 变，而两边的口径完全一致（同一个函数）。
    const seq = tombstoneStateSafe().seq;
    return seq > 0 ? (base + '-' + digestShort(hashOne('tombstones\u0000' + seq))) : base;
}

/**
 * 推送专用的协作版整包指纹：逐条计算，每 ~8ms 主动让出一次主线程。
 * 结果与 packDigestFromStores 逐字符一致（只多了 await，不改变键、哈希或墓碑后缀）。
 * 大库第一次建指纹时，旧同步版会把数百条会话连续 stringify，哪怕每一条都走缓存也要
 * 在一个宏任务里跑完，用户打字/滚动整段冻结。后台备份没有“必须独占一帧”的理由。
 */
export async function packDigestFromStoresCooperative(stores, { budgetMs = 8 } = {}) {
    let sliceAt = performance.now();
    const breathe = async () => {
        if (performance.now() - sliceAt < budgetMs) return;
        await new Promise((r) => {
            if (typeof document !== 'undefined' && !document.hidden && typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(r, 0));
            else setTimeout(r, 0);
        });
        sliceAt = performance.now();
    };
    const wsHash = hashOne(stores.workspaces || []);
    await breathe();
    const convParts = [];
    for (const c of (stores.conversations || [])) {
        convParts.push(await cachedChunkHashAsync(convHashKey(c), async () => hashOneAsync(JSON.stringify(c.session))));
        await breathe();
    }
    const fileParts = [];
    for (const rec of (stores.files || [])) {
        const f = {
            workspaceId: rec.workspaceId, path: rec.path,
            size: Number(rec.size) || (rec.blob && rec.blob.size) || (typeof rec.text === 'string' ? rec.text.length : 0),
            updatedAt: rec.updatedAt, text: typeof rec.text === 'string' ? rec.text : null,
            base64: (!rec.text && rec.blob) ? 'blob' : null,
        };
        fileParts.push(await cachedChunkHashAsync(fileHashKey(f), async () => hashOne([f.size, f.updatedAt, f.text ? f.text.length : 0])));
        await breathe();
    }
    const base = hashOne([wsHash, ...convParts, ...fileParts]);
    const seq = tombstoneStateSafe().seq;
    return seq > 0 ? (base + '-' + digestShort(hashOne('tombstones\u0000' + seq))) : base;
}

/** 同 packDigestFromStores 里那一段：抽出去跑的环境里拿不到就报 0（见 persist 里的说明）。 */
export function tombstoneStateSafe() {
    try { return tombstoneState(); } catch { return { seq: 0, count: 0 }; }
}

/* ── 整库合并的内存闸（2026-12-06 事故）───────────────────────────────────
 *
 * 事故：本机库 536 MB（Edge 的 IndexedDB 里 227 个外部 blob，最大的单条 44 MB），
 * 自动同步每轮都走 `dumpAllStores()`（三张表各一次 `getAll()`，整库进 JS 对象）→
 * 合并出三份新清单 → `replaceAllStores()`（三表 clear+put，整库写回）。
 * 实测 JS 堆 1.2 GB → 3.07 GB（11 秒内），随后 V8 直接
 * `FatalProcessOutOfMemory`（v8_oom.cc:49, CALL_AND_RETRY_LAST），渲染进程被杀，
 * 页面变成"此页存在问题 / 错误码: Out of Memory"，而且进程一死，
 * DevTools 的性能分析也一起没了 —— 用户每次崩溃都拿不到证据。
 *
 * 所以给"整库合并"这条路加一道闸：库太大、或堆已经很高时**不做**整库合并。
 * 判据刻意做得便宜（只读 localStorage 里记着的库大小 + performance.memory），
 * 因为量库本身也要读记录，不能在闸上先崩一次。
 *
 * 注意：这里不 import `sync/auto.js` / `sync/sync.js`（它们都 import 本文件，会成环），
 * 下面两个常量的值与它们那边的必须一致。
 */

/** 与 auto.js 的 LIB_BYTES_KEY 同值：那头写，这头读。 */
const LIB_BYTES_MEMO_KEY = 'ofai:acct-lib-bytes';

/** 与 sync.js 的 AUTO_SYNC_MAX_BYTES 同值（96 MB）。 */
const FULL_APPLY_MAX_BYTES = 96 * 1024 * 1024;

/** 堆超过这个数就认为"这轮没余量再读一整库了"。 */
const FULL_APPLY_MAX_HEAP_MB = 900;

/** 记录条数超过这个数，即使不知道库有多少字节，也按"大库"处理（整库读写的代价跟条数成正比）。 */
const FULL_APPLY_MAX_RECORDS = 2000;

/** 读 auto.js 记下的库大小（5 分钟内有效；没有记忆返回 0 = 未知）。 */
export function libraryBytesMemo() {
    try {
        const raw = localStorage.getItem(LIB_BYTES_MEMO_KEY);
        const o = raw ? JSON.parse(raw) : null;
        return o && Number.isFinite(Number(o.bytes)) ? Math.max(0, Number(o.bytes)) : 0;
    } catch { return 0; }
}

/** 当前 JS 堆（MB）。非 Chromium / 没开 precise-memory 时返回 0。 */
export function heapUsedMB() {
    try {
        const m = performance && performance.memory;
        return m && m.usedJSHeapSize ? Math.round(m.usedJSHeapSize / 1048576) : 0;
    } catch { return 0; }
}

/**
 * 这一轮该不该做"整库合并"。
 *
 * 只在**库大或堆高**、并且这一包是整包/大批量时才拦。日常那种"改一条、拉一条"
 * 的小包照常走 —— 否则同步等于被关掉。
 *
 * @param {object} pack 这一轮要应用的包
 * @returns {{block:boolean, why:string, libMB:number, heapMB:number, entities:number}}
 */
export async function fullLibraryApplyGuard(pack) {
    let libBytes = libraryBytesMemo();
    const heapMB = heapUsedMB();
    // 两种传法都支持：`{conversations,files,workspaces}`（要应用的包）
    // 和 `{entities:[…]}`（远端清单条目）。
    const entities = Array.isArray(pack && pack.entities)
        ? pack.entities.length
        : (((pack && pack.conversations) || []).length
            + ((pack && pack.files) || []).length
            + ((pack && pack.workspaces) || []).length);
    const reasons = [];
    // ── 判据一：库大小 ────────────────────────────────────────────────────
    // 库大小优先用 auto.js 记下的备忘录；**备忘录不一定在**（5 分钟过期、还没量过、
    // 或者刚重启）。而"整库合并"的代价跟这一包有几条无关 —— 空包也要把整库读出来、
    // 再整库写回。所以备忘录缺失时不能当作"库很小"：用按键计数换算（dumpStoreKeys 只读键，
    // 真机 1 万条键约 75 ms），超过 2000 条就按"大库"处理。
    let recordCount = 0;
    if (!libBytes) {
        try {
            const keys = await dumpStoreKeys();
            recordCount = (keys ? (Number(keys.workspaceCount) || 0) : 0)
                + (keys && keys.conversationIds ? keys.conversationIds.length : 0)
                + (keys && keys.fileKeys ? keys.fileKeys.length : 0);
            if (recordCount > FULL_APPLY_MAX_RECORDS) {
                reasons.push('本机有 ' + recordCount + ' 条记录（超过整库合并上限 ' + FULL_APPLY_MAX_RECORDS + ' 条）');
            }
        } catch { /* 数不出来就不按这一条判，交给下面堆用量那条 */ }
    }
    const libMB = Math.round(libBytes / 1048576);
    if (libBytes > FULL_APPLY_MAX_BYTES) reasons.push('本机库约 ' + libMB + ' MB，超过整库合并上限 ' + Math.round(FULL_APPLY_MAX_BYTES / 1048576) + ' MB');
    // ── 判据二：堆已经没有余量 ────────────────────────────────────────────
    if (heapMB > FULL_APPLY_MAX_HEAP_MB) reasons.push('JS 堆已用 ' + heapMB + ' MB');
    // 判据成立就拦。原来还要求"这一包 > 8 条"，那是错的：代价在库上，不在包上，
    // 空包一样会整库读 + 整库写（2026-12-06 的 trace 里 22 秒做了 3 遍，每遍 3 秒）。
    if (reasons.length) {
        return { block: true, why: reasons.join('；') + '；本包 ' + entities + ' 条', libMB, heapMB, entities, recordCount };
    }
    return { block: false, why: '', libMB, heapMB, entities, recordCount };
}


export { RETRY_AFTER_BASE_MS } from './retry.js';
export { BAD_ENTITIES_KEY } from './retry.js';
export { BAD_SKIP_AFTER } from './retry.js';
export { BAD_BACKOFF_BASE_MS } from './retry.js';
export { BAD_BACKOFF_MAX_MS } from './retry.js';
export { readBadEntities } from './retry.js';
export { writeBadEntities } from './retry.js';
export { noteEntityFailure } from './retry.js';
export { noteEntityOk } from './retry.js';
export { accountSyncBadEntities } from './retry.js';
export { RETRY_BACKOFF_CAP_MS } from './retry.js';
export { RETRY_AFTER_BUDGET_MS } from './retry.js';
export { RETRY_AFTER_MAX_ATTEMPTS } from './retry.js';
export { SYNC_RETRY_POLICY } from './retry.js';
export { retryStats } from './retry.js';
export { syncRetryStats } from './retry.js';
export { resetSyncRetryStats } from './retry.js';
export { syncRetryDisabled } from './retry.js';
export { syncRetryIgnoresStatus } from './retry.js';
export { sleep } from './retry.js';
export { retryScale } from './retry.js';
export { retryBudgetMs } from './retry.js';
export { retryCapMs } from './retry.js';
export { retryBaseMs } from './retry.js';
export { backoffSleep } from './retry.js';
export { syncInProgressOf } from './retry.js';
export { makeSyncInProgressError } from './retry.js';
export { makeUploadError } from './retry.js';
export { noteSyncInProgress } from './retry.js';
export { uploadWithBackoff } from './retry.js';

export { pendingUploadInfo } from './retry.js';
