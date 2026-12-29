// manifest 读写与分片 / rev 状态 / 实体索引 / 拉取与推送（含并发闸）
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { getCtx, OFAI, isUserBusy } from '../src/state.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { perfStart } from '../src/perf.js';
import { safeBootMode } from '../src/low-memory.js';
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
    // 只有"以服务器为准、整条覆盖本机"这条路要用（forceRefreshEntity）
    clearEntityDirty,
    // 增量回写前的哈希校验要用：服务器上那一份是谁（本机改过也还留着）
    entityBaseDigest,
    isTombstoned,
    listWorkspaceFiles,
    mergeTombstones,
    noteObservedSeq,
    persistSession,
    putPlaceholderRecord,
    // 「服务端权威」落地时要用：把本机那一份另存成一条新会话（分支），再让远端覆盖本机。
    putConversation,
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

import { chainOfRecord, compareChains, compareWithEntry, chainOfEntry, forgetChain, packChain } from './chain.js';
import { ST, MANIFEST_FILE, REV_FILE, REV_KIND, LARGE_ENTITY_BYTES, isMachineLocalFileKey, syncRequestCounts, SHORT_READ_TIMEOUT_MS, MANIFEST_READ_TIMEOUT_MS, PULL_ROOT_TTL_MS, readAbortSignal, MAX_CONCURRENT_ENTITIES, SYNC_KIND, PUSH_DEBOUNCE_MS, GENERATING_PUSH_DELAY_MS, BAD_ENTITIES_KEY, BAD_SKIP_AFTER, readBadEntities, noteEntityFailure, noteEntityOk, SYNC_RETRY_POLICY, uploadWithBackoff, setSyncStatus, accountSyncEnabled, requestHeaders, getClientId, localClock, packDigestFromStores, tombstoneStateSafe } from './base.js';
import { manifestUrls, resolvedManifestUrl, hashOne, storesFingerprint, idsFromEntityIndex, buildManifest, publishedEntityCountNow, rememberPublishedEntityCount, publishedIndexForCheck, pushShrinkVerdict, entityUploadBytes, packEntitiesFromPack, manifestHasMoreThanLocal, fetchRemoteTombstones, pushTombstones, INDEX_ROOT_FILE, manifestShardDigests, shardEntityCache, shardFileName, readShardRoot, pushManifestSharded, shardCachePersist, shardCacheLoad, fetchManifestSharded } from './wire.js';
import { measureLibraryBytes, autoSyncMemoryVerdict, noteAutoSyncPaused, backupServerPath, deleteRemoteFile, FILE_KEY_SEP, fileEntityKey, entityJson, rememberEntityPathFix, unionRemoteEntityEntries, KIND_OF_META, entitiesFromMetaAndDirty, localEntityIndex, entityIdentity, entityKeyOf, entityDiff, entityNeedsUpload, countEntitiesByKind, markLocalSyncLayout, manifestEntityList } from './auto.js';
import { uploadEntityFile, fetchEntityBody, runLimited, entityJsonForUpload, entityJsonFromStoreAsync, dropStalePlaceholderFlags, applyPackToStores, reconcileAccount } from './apply.js';
import { accountScopedName } from '../src/account-scope.js';

export async function fetchManifest() {
    // 分片清单优先；没有（老用户还没升上来）就按旧路径读那份单文件。
    try {
        const sharded = await fetchManifestSharded({ full: true });
        if (sharded) return sharded;
        if (ST.shardReadState === 'failed') {
            // 分片清单存在、这次没读到（超时 / 少一片 / 5xx）。**这不是"服务器上没有清单"**：
            // 旧路径那份单文件在老用户升级后就再没人维护，找不到它（404）只说明"旧文件没在这里"，
            // 不等于"服务器上没有索引"。以前两条混在一起，推送上就把服务器当成空的：
            // 重传所有实体、拿本机那份覆盖清单 —— 一次网络抖动就够。
            ST.manifestReadFailed = true;
            addLog('账号清单：这次没读到分片清单', ST.shardReadReason || '读取失败/超时');
            return null;
        }
    } catch { /* 分片读不到不该挡住旧路径 */ }

    // 两个本地标记分开记，最后才下结论（不能边试边写：第一个地址 404、第二个地址 500
    // 的时候，结论必须是"读失败"而不是"服务器上没有"）。
    let sawMissing = false;      // 明确看到 404 = 服务器说这份文件不存在
    let sawFailure = false;      // 500 / 网络错 / 200 但不是自家形状 = 读失败
    for (const url of manifestUrls()) {
        syncRequestCounts.manifest++;
        const DM = (m) => { if (globalThis.__ofaiSyncDebug) globalThis.__ofaiSyncDebug.mget = (globalThis.__ofaiSyncDebug.mget || []).concat([m + '@' + (Date.now() % 100000)]); };
        DM('试 ' + url);
        try {
            // 短超时：清单是几十 KB 的自家索引。⚠️ 超时后必须**当成读失败**（走下面那个 catch），
            // 绝不能落进 404 那一支 —— 那会把"没读到"说成"服务器上没有清单"，推送侧就会
            // 认为"没有可缩的索引"照常写，正是把对端索引抹掉的那一步。
            const res = await fetch(url, { method: 'GET', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(MANIFEST_READ_TIMEOUT_MS) });
            // 404 = 这份清单在服务器上不存在（换服务器 / 用户删过备份 / 第一次用）。
            if (res.status === 404) { DM('404'); sawMissing = true; continue; }
            if (!res.ok) { DM('HTTP ' + res.status); sawFailure = true; continue; }
            const text = await res.text();
            const m = JSON.parse(text);
            if (m && m.magic === 'OFAI' && m.kind === 'account-manifest') {
                DM('读到清单 ' + text.length + ' 字节');
                OFAI.settings.accountSyncManifestUrl = resolvedManifestUrl(res, url);
                ST.manifestReadFailed = false;
                return m;
            }
            // 200 但不是自家形状（别的文件占了同名地址）：算"读到了但读不懂"= 读失败 ——
            // 硬护栏那边确实拿不到可比对的条目表。
            sawFailure = true;
        } catch { DM('读取出错或超时'); sawFailure = true; /* try next */ }
    }
    // 方向刻意保守：只要有**任何**一个地址是"读失败"，就按读失败算（多一道兜底判据，
    // 最坏是这一轮不写）；只有**全都明确 404** 才算"服务器上本来就没有"。
    ST.manifestReadFailed = sawFailure || !sawMissing;
    return null;
}

export async function pushManifest(manifest) {
    // 分片优先：只有它才能让"改一条会话"不必重写整份清单。
    let sharded = null;
    try {
        sharded = await pushManifestSharded(manifest);
    } catch (e) {
        if (e && e.syncInProgress) ST.syncInProgressSeenAt = Date.now();
        // 发布抛错 = 清单没写成。**不能**退回去写旧的单文件清单：那条路上没有发布闸门，
        // 退回去等于把刚拦住它的闸门绕开（而且对端读的是分片根，写旧文件根本没人看）。
        ST.lastManifestPushError = (e && e.message) || String(e);
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiShardPush = { ok: false, error: ST.lastManifestPushError };
        addLog('账号同步：服务器清单没有写', '发布出错：' + ST.lastManifestPushError);
        return null;
    }
    if (sharded && sharded.ok === false) {
        // 发布闸门拒绝了（会缩清单 / 根读不到 / 条目为空 …）。
        // 它返回的是一个**说明对象，不是地址**。这里只判 truthy 的话，拒绝对象会被
        // 当成"清单已写好"一路传下去：调用方照样写探针、记"已备份"，界面什么都不报，
        // 而服务器上的清单一个字都没变。下一次又从头比一遍 —— 就是"一直显示已备份、对方永远看不到"。
        const why = String(sharded.refused || 'unknown');
        ST.lastManifestPushError = '发布被拒绝：' + why + (sharded.reason ? '（' + sharded.reason + '）' : '');
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiShardPush = { ok: false, refused: why, detail: sharded };
        addLog('账号同步：服务器清单没有写', ST.lastManifestPushError + '。服务器上的索引与条目都没动。');
        return null;
    }
    if (sharded) {
        ST.lastManifestPushError = '';
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiShardPush = { ok: true, url: sharded, shards: manifestShardDigests.size };
        return sharded;
    }
    // sharded 为 null：调用方给的是"没有 entities 数组"的旧形状（迁移等老路径），走老办法。
    const json = JSON.stringify(manifest);
    try {
        const out = await uploadWithBackoff(MANIFEST_FILE, json);
        if (out.path) OFAI.settings.accountSyncManifestUrl = out.path;
        return out.path || ('/files/' + MANIFEST_FILE);
    } catch (e) {
        // 清单是可选的加速器，失败不影响主流程 —— 但**正在同步**要留痕：
        // pushAccountPack 靠它决定"这一轮不记成已推送"，否则下一轮会被指纹短路掉。
        ST.lastManifestPushError = (e && e.message) || String(e);
        if (e && e.syncInProgress) ST.syncInProgressSeenAt = Date.now();
        return null;
    }
}

/** 本机记的"这份清单我已有"三件套（清单 digest + 版本号 + 时间戳）。 */
export function localRevState() {
    return {
        revision: Number(OFAI.settings.accountSyncRevision) || 0,
        digest: String(OFAI.settings.accountSyncDigest || ''),
        updatedAt: Number(OFAI.settings.accountSyncUpdatedAt) || 0,
        // 本机"已经核到"的墓碑序号（探针短路也拿它比，见 sameRevState）。
        // 放在这里而不是新加一个设置字段：它就是"我这份清单里那句墓碑汇总"的一部分。
        tombstoneSeq: Math.max(Number(OFAI.settings.accountSyncTombstoneSeq) || 0, ST.lastAppliedTombstoneSeq || 0),
    };
}

export function sameRevState(rev, state) {
    if (!rev || !state) return false;
    if (String(rev.digest || '') !== String(state.digest || '')) return false;
    if (Number(rev.revision) !== Number(state.revision)) return false;
    if (Number(rev.updatedAt) !== Number(state.updatedAt)) return false;
    // ── 墓碑序号也要对得上（计划 §4）────────────────────────────────────────
    // 这一条**不能省**：删除不改实体内容，所以"清单指纹一样、却有新的删除"是可以同时成立的
    // （极端情况下指纹里那一项没算进去、或者老的清单里没有指纹）。只比指纹就短路 = 对端
    // 删掉的东西永远读不到 = "删掉的又复活"。
    // 老探针没有这个字段（读到 undefined）→ 报 0 → 与 state 的 0 相等，行为与改前一致。
    if ((Number(rev.tombstoneSeq) || 0) !== (Number(state.tombstoneSeq) || 0)) return false;
    return true;
}

/**
 * 探针说"这份本机已经有了"时，**跳不跳**。
 *
 * 只要"本机记的清单指纹非空"就算有可比依据（空指纹 = 老设置 / 刚清过站点数据，
 * 必须老实去读清单）。但指纹只说明"本机曾经应用过这份内容"，它是记在**酒馆账号设置**
 * （服务端）里的 —— 换浏览器 / 清了站点数据之后它还在，本机 IndexedDB 却可能是空的。
 * 所以这一条**只回答"版本对不对得上"**，"本机是不是真的有内容"由
 * probeEntitiesCoverLocal() 去核（两个都过才许短路）。
 */
export function probeMatchesLocal(rev) {
    const state = seenManifestState();
    if (!state.digest) return false;
    return sameRevState(rev, state);
}

/**
 * 探针里那份"实体分布"跟**本机实际条数**对不对得上。
 *
 * 这不是画蛇添足，它是"新设备显示已同步、其实本地什么都没有"那个坑在探针这条路上的修补点：
 * 探针只是"我记下的那份清单"的影子，它看不见本机库是不是真的还有东西。
 * 覆盖判据取"本机每一项都不多于探针记的"，方向刻意和 manifestHasMoreThanLocal 一致 ——
 * 探针记的比本机多 = 本机缺内容 = 必须去读清单（再走完整拉取），不能短路。
 *
 * 探针没有 counts 字段（老客户端写的探针）→ 返回 false，也就是照旧去读清单。
 */
export function probeEntitiesCoverLocal(rev, keys) {
    const c = (rev && rev.counts) || null;
    if (!c || !keys) return false;
    return Number(keys.workspaceCount || 0) <= Number(c.workspaces || 0)
        && (keys.conversationIds || []).length <= Number(c.conversations || 0)
        && (keys.fileKeys || []).length <= Number(c.files || 0);
}

/**
 * 把当前清单的版本信息记成**内存里本机已有的那份**（不做任何写设置的动作）。
 *
 * 为什么要它、而不是直接用 OFAI.settings 里的三个字段判：
 * 那三个字段是落在**酒馆账号设置**里的（服务端），本会话里可能还没被这次拉取刷新过。
 * 内存变量跟着"我这次真的读到/应用了哪份清单"走，才是这一轮真正可比的判据。
 */
export function rememberManifestSeen(man) {
    if (!man) return;
    const list = manifestEntityList(man);
    const next = {
        revision: Number(man.revision) || 0,
        digest: String(man.digest || ''),
        updatedAt: Number(man.updatedAt) || 0,
        // 墓碑汇总也记下来：探针短路要比它（见 sameRevState），
        // 不记的话"清单指纹一样但墓碑变了"这条会被判成"没变化"。
        tombstoneSeq: Number(man.tombstoneSeq) || 0,
    };
    // workspaceCount 只用来判断"我到底见没见过这份清单的条数"；清单里没有 entities 时
    // 明确记 0 —— 那种清单没有逐条索引，探针短路不该在它身上生效。
    next.workspaceCount = list ? countEntitiesByKind(list).workspaces : 0;
    ST.lastManifestSeen = next;
}

// 本会话里"我最近一次真的读到/应用/推送过的那份清单"的版本三件套：内存一份、设置一份。
// 两边一起变、一起读，才不会出现"指纹已被应用、版本号还停在上一份"的中间态
// （那会让探针永远判不等，每次聚焦都白读一次清单 —— 功能对，但白花）。
export function seenManifestState() {
    const set = localRevState();
    const mem = ST.lastManifestSeen || { revision: 0, digest: '', updatedAt: 0 };
    if (mem.digest && mem.digest === set.digest
        && Number(mem.revision) === Number(set.revision)
        && Number(mem.updatedAt) === Number(set.updatedAt)
        && (Number(mem.tombstoneSeq) || 0) === (Number(set.tombstoneSeq) || 0)) return mem;
    return set;
}

/** **仅供测试台**：把"本会话见过的那份清单"重置成设置里那份（模拟重新加载页面）。 */
export function resetManifestSeenForTest() {
    ST.lastManifestSeen = { revision: 0, digest: '', updatedAt: 0 };
}

/**
 * 每次推送成功后写探针。**和写清单同一步**（就在 pushManifest() 旁边被调用）。
 *
 * 为什么必须每次推送都写：探针的全部价值就是"清单变了它就得变"。
 * 少写一次，对端就会拿旧探针短路掉这次拉取 —— 那是**静默丢更新**，比慢更糟。
 * 所以这里宁可失败（catch 掉、只记日志）也不能跳过：写失败 = 退化成"下次老实读清单"。
 *
 * tombstoneSeq 这一轮恒为 0：墓碑文件还没做（那是计划的下一步）。
 * 字段先占位是有意的 —— 它的语义就是"删除记录里最高那个序号"，
 * 将来墓碑单独成文件时，探针靠它就能判断"删过东西、要去拉墓碑"。
 *
 * counts 是**可选**的加法（约 50 字节）：它让"探针没变时清单请求数为 0"这条短路
 * 也能守住"新设备上指纹还在、本地却是空的"那道保险（见 probeEntitiesCoverLocal）。
 * 老客户端读不懂就自动退回"每次读清单"，是安全的降级方向。
 */
export async function pushRevProbe(entities) {
    const state = localRevState();
    const c = countEntitiesByKind(entities || []);
    const tomb = tombstoneStateSafe();
    const rev = {
        magic: 'OFAI',
        kind: REV_KIND,
        revision: state.revision,
        digest: state.digest,
        // 墓碑序号：不读设置，**直接读本机墓碑表**。
        // 读设置（accountSyncTombstoneSeq）的话，同步刚记下墓碑、设置还没落盘时探针会写 0，
        // 对端就判"没删过东西"而跳过拉取 —— 那是静默丢删除。
        tombstoneSeq: Math.max(Number(OFAI.settings.accountSyncTombstoneSeq) || 0, tomb.seq || 0),
        updatedAt: state.updatedAt,
    };
    // 没有实体表可数时不写 counts：宁可让对端多读一次清单，也不写一个会是 0 的假条数
    // （那样对端会把"本机 8 条"判成"比探针多"，于是永远短路不掉 —— 或者更糟，
    //  反过来把"本机缺内容"判成不缺）。
    if (entities) rev.counts = { workspaces: c.workspaces, conversations: c.conversations, files: c.files };
    const json = JSON.stringify(rev);
    try {
        const out = await uploadWithBackoff(REV_FILE, json, { allowRetry: false });
        return { url: out.path || ('/files/' + REV_FILE), bytes: json.length, rev };
    } catch { /* 探针只是加速器：写不上就退化成"下次读取完整清单" */ }
    return null;
}

/**
 * 远端索引。返回 { manifest, entities, url } 或 null。
 *
 * 两种情况要分清：
 *   ① 远端有清单且带 entities —— 按索引逐实体增量同步；
 *   ② 没有可用索引（清单不存在 / 清单里没有 entities）→ null。
 *      这里**不负责**判断"远端是不是空的"：那件事由 fetchManifest 的 404/读失败区分，
 *      混进来就会把"读不到"当成"空"，从而拿本机覆盖对端。
 *
 * 返回 null 只表示"没有可用索引"，不表示"远端没有内容"。

 */
export async function fetchRemoteEntityIndex() {
    let man = null;
    try { man = await fetchManifest(); } catch { man = null; }
    if (!man) return null;
    const entities = manifestEntityList(man);
    if (!entities) return null;             // 清单里没有逐条索引 = 没有可用索引
    return { manifest: man, entities, url: OFAI.settings.accountSyncManifestUrl || ('/files/' + MANIFEST_FILE) };
}

/**
 * 远端清单的短期缓存。
 *
 * 打开会话要"校验一下远端有没有变"，而清单本身 245KB。每次切换会话都重新拉一遍
 * 显然不行，所以 60 秒内复用同一份。**失败不缓存**：读不到就是读不到，下一轮重试。
 */
/**
 * 数本机库里到底有多少条记录（含占位）。
 *
 * 为什么要单独写一个：dumpAllStores() 会把占位记录滤掉（作为"可写数据"它确实不该出现），
 * 但判断"本机是不是已经有全量目录"时必须把占位算进去 —— 少算了就会误判成"本机是空的"，
 * 懒加载于是永远不生效（实测 878 条只数出 123）。
 */
export async function countLocalRecords() {
    // ⚠️ 不能用 objectStore.count()：实测在同一个页面里，它给 conversations 数出 211
    // （真值 269）、给 files 数出 **1**（真值 510）。而按游标遍历数出来的数和外部探针一致。
    // 所以这里老老实实走 openKeyCursor 数一遍。启动时跑一次，780 条量级，几十毫秒。
    let scopedDbName = '';
    try { scopedDbName = await accountScopedName('ofai-workspaces'); } catch { return 0; }
    const walk = (store) => new Promise((res) => {
        let db = null;
        const done = (v) => { try { if (db) db.close(); } catch { /* 忽略 */ } res(v); };
        try {
            // 必须和 persist/core.js 打开同一个「当前账号」主库；固定旧库名会把别的账号
            // 遗留的条数当成当前人的全量目录，直接影响同步差集判断。
            const q = indexedDB.open(scopedDbName);
            q.onsuccess = () => {
                db = q.result;
                let n = 0;
                try {
                    const rq = db.transaction(store, 'readonly').objectStore(store).openKeyCursor();
                    rq.onsuccess = () => {
                        const c = rq.result;
                        if (!c) return done(n);
                        n += 1;
                        try { c.continue(); } catch { done(n); }
                    };
                    rq.onerror = () => done(n);
                } catch { done(0); }
            };
            q.onerror = () => done(0);
            q.onblocked = () => done(0);
        } catch { done(0); }
    });
    try {
        if (!globalThis.indexedDB) return 0;
        const c = await walk('conversations');
        const w = await walk('workspaces');
        const f = await walk('files');
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiCountDetail = { conversations: c, workspaces: w, files: f, sum: c + w + f };
        return c + w + f;
    } catch { return 0; }
}

export async function fetchRemoteEntityIndexCached(maxAgeMs = 60000, opts = {}) {
    // 懒加载读出来的那份只会覆盖当前工作区，不能拿去算差集（推送要完整清单）。
    const memoOk = ST.entityIndexMemo.value
        && !(opts.full && ST.entityIndexMemo.value.partial)
        && Date.now() - ST.entityIndexMemo.at < maxAgeMs;
    if (memoOk) return ST.entityIndexMemo.value;
    let v;
    if (opts.lazy) {
        // ⚠️ 结构必须跟 fetchRemoteEntityIndex() 一致：pullEntityPack 解构的是
        // { manifest, entities, url }。直接把清单本体丢进去，manifest 就是 undefined，
        // 于是在 pack.updatedAt 那一行抛 "reading 'updatedAt'"（实测踩过）。
        const m = await fetchManifestSharded({ lazy: true });
        v = m ? { manifest: m, entities: m.entities, url: 'user/files/' + INDEX_ROOT_FILE } : null;
    } else {
        v = await fetchRemoteEntityIndex();
    }
    if (v && !(v.manifest && v.manifest.partial)) ST.entityIndexMemo = { at: Date.now(), value: v };
    return v;
}

/**
 * 打开一条实体时的按需校验（计划「阶段 2」）。
 *
 * 判据只有一个：**本地索引里的摘要 vs 远端清单里这一条的摘要**。
 *   · 相同 → `{fresh:true}`，一个字节都不下载（含清单在内走 60 秒缓存）；
 *   · 不同 / 本机还没有摘要 → 只拉**这一条**，写回库，并把摘要记进索引。
 *
 * 失败一律不抛给调用方：打开会话不能因为同步失败而打不开。
 */
export async function peekLocalFile(id) {
    const raw = String(id == null ? '' : id);
    const at = raw.indexOf(FILE_KEY_SEP);
    if (at < 0) return null;
    const wsId = raw.slice(0, at);
    const path = raw.slice(at + 1);
    if (!wsId || !path) return null;
    try { return await peekWorkspaceFile(wsId, path); } catch { return null; }
}

import { pullEntityIfStale, fetchOneShardEntities } from './pull-entity.js';
export { pullEntityIfStale, fetchOneShardEntities } from './pull-entity.js';
export { preserveConversationBranch, mergeDeltaBodies, uploadConvDelta } from './branch.js';
import { pushEntityNow } from './push-entity.js';
export { pushEntityNow } from './push-entity.js';
/** 等着回写的会话（一次生成可能有多条会话同时跑完，必须按 id 逐个排，不能共用一个槽）。 */
const 生成后待回写 = new Set();
/**
 * 生成结束后增量回写。
 *
 * @param {string} [convId] 回写哪条会话；不给 = 界面正在看的那条（原来的行为）。
 *
 * 为什么要这个参数：路线 A 下后台轮跑完时界面看的是别的会话，照老写法会把**别人**的
 * 内容推上去（而且真正跑完的那条反而没同步）。所以调用方显式说回写谁。
 * 待回写的 id 记在集合里：两条会话几乎同时跑完时，后一次调用不会把前一次顶掉。
 */
export function pushAfterGeneration(convId) {
    if (!accountSyncEnabled()) return false;
    // 允许传 `{ conversationId }`：早先有个调用点就是这么传的，而 `String(obj)` 得到
    // "[object Object]" —— 推送去查一个不存在的实体，`skipped:'absent'`，整条兜底回写空转。
    // 调用点已经改成传字符串，这里再收一道，避免以后又静默打空。
    const 入参 = (convId && typeof convId === 'object') ? convId.conversationId : convId;
    const id = String(入参 || OFAI.currentConversationId || '');
    if (!id) return false;
    生成后待回写.add(id);
    if (ST.genPushTimer) clearTimeout(ST.genPushTimer);
    ST.genPushTimer = setTimeout(() => {
        ST.genPushTimer = 0;
        const ids = [...生成后待回写];
        生成后待回写.clear();
        ST.pushChain = ST.pushChain.then(async () => {
            for (const 目标 of ids) {
                try {
                    const r = await pushEntityNow('conv', 目标);
                    if (r && r.action === 'branched') {
                        addLog('账号同步：服务器上这条已经变过，本机这一份已另存为分支 ' + r.branchId,
                            '原会话按服务器那一版为准；本机改过的内容在分支里，随时能翻。');
                    }
                } catch (e) {
                    console.warn('[酒保] 增量回写失败', 目标, e && e.message);
                }
            }
        }).catch((e) => { console.warn('[酒保] 增量回写失败', e); });
    }, 700);
    return true;
}

/**
 * 单个工作区文件写完后的**增量回写**（"文件系统参考酒馆本身"：写一个文件就落一个文件）。
 * 同一个文件连续写多次只传最后一次（900ms 合并窗口）。
 */
// ── 「每步回写」的入口：本机每写一次会话就排一次（250 ms 合并）──────────────────────
// 和「生成结束回写」不是二选一：这里是**每一步**（用户发一句、AI 回一段、编辑、删除一条），
// 生成结束那一次只是最后兜底，防止最后一步正好卡在合并窗口里没发出去。
export function noteConversationWrite(id) {
    if (id == null) return;
    try {
        if (!accountSyncEnabled()) return;
        ST.entityWriteTimers = ST.entityWriteTimers || new Map();
        const key = 'conv:' + String(id);
        const old = ST.entityWriteTimers.get(key);
        if (old) clearTimeout(old);
        ST.entityWriteTimers.set(key, setTimeout(() => {
            ST.entityWriteTimers.delete(key);
            const run = () => pushEntityNow('conv', String(id)).catch(() => null);
            ST.pushChain = (ST.pushChain || Promise.resolve()).then(run, run);
        }, 250));
    } catch { /* 排不上就算了：生成结束那一次会兜底 */ }
}

/**
 * 工作区新建/改名也走单条快速回写。工作区记录只有名字和时间戳，没有会话正文；
 * 过去它只靠 afterMutate 的整账号备份，首次同步要先读大量脏会话正文、再遍历所有分片，
 * 实测新工作区要二三十秒才出现在另一端。这里只传这一条工作区，仍复用正常的
 * pushEntityNow → 发布闸门 → 写后点名自检，不绕过任何服务器权威校验。
 */
export function noteWorkspaceWrite(id) {
    if (id == null || id === '') return;
    try {
        if (!accountSyncEnabled()) return;
        ST.entityWriteTimers = ST.entityWriteTimers || new Map();
        const key = 'workspace:' + String(id);
        const old = ST.entityWriteTimers.get(key);
        if (old) clearTimeout(old);
        ST.entityWriteTimers.set(key, setTimeout(() => {
            ST.entityWriteTimers.delete(key);
            const run = async () => {
                const r = await pushEntityNow('workspace', String(id)).catch(() => null);
                // 快路只是省掉无谓的整库扫描，不是降低可靠性：传失败仍由原来的整包路径兜底重试。
                if (!r || r.ok !== true) { try { scheduleAccountPush(); } catch { /* 下一轮兜底 */ } }
                return r;
            };
            ST.pushChain = (ST.pushChain || Promise.resolve()).then(run, run);
        }, 200));
    } catch { /* 排不上时整账号备份仍会兜底 */ }
}

/** 服务端优先让位：撤掉这条会话尚未触发的增量回写定时器（已排进 pushChain 的那次会自行比对/让位）。 */
export function cancelConversationPush(id) {
    try {
        if (!ST.entityWriteTimers) return false;
        const key = 'conv:' + String(id);
        const t = ST.entityWriteTimers.get(key);
        if (t) { clearTimeout(t); ST.entityWriteTimers.delete(key); return true; }
    } catch { /* ignore */ }
    return false;
}

/** 取消尚未触发的工作区快速回写（例如还没发就走又被删掉）。已入队的单条推送会自行检查记录。 */
export function cancelWorkspacePush(id) {
    try {
        const key = 'workspace:' + String(id);
        const t = ST.entityWriteTimers && ST.entityWriteTimers.get(key);
        if (t) { clearTimeout(t); ST.entityWriteTimers.delete(key); return true; }
    } catch { /* ignore */ }
    return false;
}

// 落库侧（persist）写完后回调这里 —— 用 OFAI 当信箱，避免 persist ←→ sync 循环 import。
try { OFAI.onEntityWrite = (kind, id) => { if (kind === 'conv') noteConversationWrite(id); else if (kind === 'workspace') noteWorkspaceWrite(id); }; } catch { /* 注册失败不影响别处 */ }

export function pushFileAfterWrite(workspaceId, path) {
    if (!accountSyncEnabled()) return false;
    if (!workspaceId || !path) return false;
    let key = '';
    try { key = fileEntityKey(workspaceId, path); } catch { return false; }
    if (!ST.filePushTimers) ST.filePushTimers = new Map();
    const prev = ST.filePushTimers.get(key);
    if (prev) clearTimeout(prev);
    ST.filePushTimers.set(key, setTimeout(() => {
        ST.filePushTimers.delete(key);
        ST.pushChain = ST.pushChain.then(() => pushEntityNow('file', key)).catch(() => { });
    }, 900));
    return true;
}

/**
 * 和 `pullEntityIfStale` 的区别只有一条，但很要命：那条路看到本机有未上传的改动就整条跳过
 * （本机刚写的不能被远端冲掉，这规矩是对的）。可当**本机那一份就是坏的**——会话历史被一条
 * 消息顶掉、文件只写了一半——这条规矩会把坏数据永久锁在本机：点开几次都还是那副样子，
 * 服务器上好好的正文一次也拉不下来。用户在手机上遇到的就是这个：服务器 49 条，本机 1 条。
 *
 * 所以这条路明确地"丢本机、取远端"，三步缺一不可：
 *   ① 清掉脏标记（否则下一次按需校验又退回去）；
 *   ② 用远端正文覆盖本机记录（putHydratedRecord）；
 *   ③ 按**远端摘要**写 syncMeta —— 三方（清单/本机/syncMeta）口径一致，之后才不会反复重拉。
 *
 * 只有用户明确点了「从服务器重取」才会走到这里；自动同步永远不走。
 */
export async function forceRefreshEntity(kind, id) {
    const k = String(kind || '');
    if (!k || id == null || id === '') return { ok: false, error: 'no-id' };
    const targetKind = KIND_OF_META[k] || k;
    const matchEntry = (list) => (Array.isArray(list) ? list : [])
        .find((e) => e && String(e.kind) === targetKind && String(entityIdentity(e)) === String(id)) || null;
    // 清单必须重读：这一条刚被别的设备改过的话，缓存里那份 path 指向的是旧文件（旧实体名带内容哈希）
    let entry = null;
    try {
        const idx = await fetchRemoteEntityIndexCached(0, {});
        entry = matchEntry(idx && idx.entities);
    } catch { return { ok: false, error: 'manifest' }; }
    if (!entry) return { ok: false, error: 'absent' };

    const savedUrl = OFAI.settings.accountSyncManifestUrl || ('user/files/' + INDEX_ROOT_FILE);
    const fetchBodyOf = (en) => fetchEntityBody({ ...en, sourceManifestUrl: en.sourceManifestUrl || savedUrl });
    let text = '';
    try {
        text = await fetchBodyOf(entry);
    } catch (e) {
        // 和按需拉取一样：取不到就强制重读一次清单，按新 path 再来一遍
        let retried = null;
        try {
            const idx = await fetchRemoteEntityIndexCached(0, {});
            const fresh = matchEntry(idx && idx.entities);
            if (fresh && String(fresh.path || '') && String(fresh.path) !== String(entry.path || '')) retried = fresh;
        } catch { /* 刷新失败就按原错报 */ }
        if (!retried) return { ok: false, error: (e && e.message) || String(e) };
        try { text = await fetchBodyOf(retried); entry.path = retried.path; }
        catch (e2) { return { ok: false, error: (e2 && e2.message) || String(e2) }; }
    }

    let rec = null;
    try { rec = JSON.parse(text); } catch { return { ok: false, error: 'body-not-json' }; }
    try { clearEntityDirty(k, id); } catch { /* 清不掉也继续：下面按远端摘要写一遍 */ }
    try { forgetChain(id); } catch { /* 覆盖之后旧链必须作废 */ }
    try { await putHydratedRecord(targetKind, rec); }
    catch (e) { return { ok: false, error: 'write-failed', detail: (e && e.message) || String(e) }; }

    const digest = String(entry.digest || '') || hashOne(rec);
    try {
        await recordSyncMetaDigest(k, id, digest, {
            updatedAt: rec && rec.updatedAt, size: entry.size, path: entry.path,
        });
    } catch { /* 记不上不影响这次拉到的内容 */ }
    // 内存里那份清单也作废：否则 60 秒内再点一次又拿到旧条目
    try { ST.entityIndexMemo = { value: null, at: 0 }; } catch { /* 没有这个字段就算了 */ }
    return { ok: true, pulled: true, digest, bytes: text.length, path: entry.path };
}

export async function verifyUrl(url) {    try {
        const res = await fetch('api/files/verify', {
            method: 'POST',
            headers: requestHeaders(),
            body: JSON.stringify({ urls: [url] }),
        });
        if (!res.ok) return false;
        const data = await res.json();
        return !!(data && data[url]);
    } catch {
        return false;
    }
}

/**
 * 把底层英文报错翻成一句人话。
 * 只用于**界面上那一行状态**：具体是哪条、原始报错长什么样，一律走 addLog（日志面板才需要它）。
 */
export function friendlyReadFail(raw) {
    const t = String(raw || '');
    if (/timed out|timeout|AbortError/i.test(t)) return '部分请求超时';
    if (/\b404\b/.test(t)) return '服务器上缺少部分条目';
    if (/\b50[0234]\b|bad gateway|service unavailable/i.test(t)) return '服务器繁忙，读取失败';
    if (/Failed to fetch|NetworkError|network/i.test(t)) return '网络连接中断';
    return '部分条目读取失败';
}


/**
 * 拉取时**只取缺失/变化的实体**。
 *
 * 判据完全来自清单里的 digest：digest 一样的实体连一次 GET 都不会发出去。
 * 这里刻意不读文件正文来算哈希 —— 本地文件的 byte 级比对在浏览器里既慢又没必要，
 * 元数据键（updatedAt/size/长度）是写入方都会更新的判据（和 storesFingerprint 同一套）。
 *
 * 返回一份可以直接交给 applyPackToStores 的 pack（与推送侧同一个形状）。
 * 组装出来的 pack 用清单里的 digest/updatedAt，所以"这份内容我是不是已经有了"那套判断
 * 在上层不用改。
 */
import { pullEntityPack } from './fetch-pack.js';
export { pullEntityPack } from './fetch-pack.js';
export async function pullRemoteAny(opts = {}) {
    // 同一时刻只允许一轮拉取在跑。
    // 为什么：启动 reconciler、重新聚焦、设置面板里点同步、被别的设备的推送撞回来的重试，
    // 都可能同时调进来。两轮拉取并行 = 两份 pack + 两份正文同时在内存里（实测会并排出现两个
    // "正在读取账号备份（x/y）"的进度），这条路径本来就吃内存，直接翻倍。
    // 后来者拿同一份结果就行 —— 读的是同一个远端。
    if (ST.pullInFlight) return ST.pullInFlight;
    ST.pullInFlight = pullRemoteAnyInner(opts).finally(() => { ST.pullInFlight = null; });
    return ST.pullInFlight;
}

export async function pullRemoteAnyInner(opts = {}) {
    let remoteIndex = null;
    try {
        // 懒加载：启动那一轮只读当前工作区那一片。完整读法留给推送侧
        // （推送要拿清单算差集，残清单会让它误判"服务器上没有"）。
        remoteIndex = opts.lazy
            ? await fetchRemoteEntityIndexCached(0, { lazy: true })
            : await fetchRemoteEntityIndex();
    } catch { remoteIndex = null; }
    if (remoteIndex) {
        try {
            const { pack, placeholders } = await pullEntityPack(remoteIndex);
            // ── 墓碑（计划 §4）：只在"远端序号比我吃到的更新"时才去取那个文件 ──────
            // 判据用 ST.lastAppliedTombstoneSeq（下行侧"真的应用过"的水位），不是
            // ST.lastPublishedTombstoneSeq（上行侧"写过"的水位）—— 合成一个会造出
            // "已经发布给服务端"被当成"本地已经删过"的静默错。
            const remoteTombSeq = Number(pack.tombstoneSeq) || 0;
            let tombstones = [];
            let tombFetched = 0;
            if (remoteTombSeq > 0 && remoteTombSeq > ST.lastAppliedTombstoneSeq) {
                const got = await fetchRemoteTombstones();
                if (got) {
                    tombstones = got.entries;
                    tombFetched = got.bytes;
                } else {
                    addLog('账号同步：读取删除记录失败，本次未应用删除',
                        '服务器清单中的删除记录序号为 ' + remoteTombSeq + '，但文件读不到；'
                        + '本次未应用删除。下次同步时重试。');
                }
            }
            // 应用墓碑的动作**不在这里**（这里只负责"把文件拿来"）：它必须在
            // applyPackToStores 把 pack 合并完之后做 —— 否则"对端把这条重新建了出来"
            // 这件事还没进本机，判据就只能看到旧的那一条。
            pack.tombstones = tombstones;
            pack.tombstoneFetchedBytes = tombFetched;
            return { pack, placeholders: placeholders || [], hasRemoteIndex: true, hadRemote: true, error: null };
        } catch (e) {
            if (globalThis.__ofaiSyncDebug) {
                globalThis.__ofaiLastError = {
                    where: 'pullRemoteAnyInner', message: String((e && e.message) || e),
                    stack: String((e && e.stack) || '').split('\n').slice(0, 10),
                };
            }
            addLog('账号同步：按索引拉取失败', (e && e.message) || String(e));
            return { pack: null, placeholders: [], hasRemoteIndex: true, hadRemote: true, error: e };
        }
    }
    // 没有实体索引 = 服务器上没有我们的备份（或清单读失败，两者必须分开）。
    // ⚠️ 这里**绝不能**把"读失败"当成"远端是空的"：上层拿到空远端 + 本机有内容就会去推送，
    // 那一步等于拿本机覆盖对端（历史事故就是这么发生的）。
    // `ST.manifestReadFailed` 由 fetchManifest() 维护：只有**所有候选地址都明确 404** 才是 false。
    if (ST.manifestReadFailed) {
        return { pack: null, placeholders: [], hasRemoteIndex: false, hadRemote: false, error: new Error('服务器清单读取失败，本轮不拉取') };
    }
    return { pack: null, placeholders: [], hasRemoteIndex: false, hadRemote: false, error: null };
}

/**
 * 清理历史实体文件。
 *
 * 为什么需要：实体文件名带内容哈希，会话每改一次就多一个文件，旧的没人删。
 * 实测这台测试服跑了几十轮之后：清单引用 1031 个，服务器上躺了 3511 个 —— 175 MB 里
 * 101 MB 是垃圾（占 58%）。
 *
 * 为什么不能简单枚举：酒馆的 files 接口没有"列出文件"，所以只能对比。
 * 对比的基准存 localStorage：每次跑完把"当前清单引用的 path"存一份，
 * 下次跑的时候拿它跟当时的清单比 —— 差集就是这一轮新产生的孤儿。
 *
 * 首次运行时基准是空的（不知道上一版有哪些），所以**一个都不删**，只把基准写进去。
 * 这样永远不会在"不知道旧状态"的情况下动手。
 */
import { pruneOrphanEntities } from './gc.js';
export { ENTITY_GC_KEY, pruneOrphanEntities } from './gc.js';
export async function pushAccountPack() {
    /* 诊断钩子统一升级成对象：它是给测试台用的开关，有人直接写 `__ofaiSyncDebug = true`。
     * 布尔上挂不了属性 —— 实测（20:15）推送会抛
     * `Cannot create property 'pushDone' on boolean 'true'`，把真正的失败原因盖掉，
     * 让人以为"推送坏了"。这里在入口处一次性归一，下游一律当对象用。 */
    if (globalThis.__ofaiSyncDebug && typeof globalThis.__ofaiSyncDebug !== 'object') globalThis.__ofaiSyncDebug = {};
    // 诊断钩子（生产里那个全局对象不存在）：记录"推送入口被进了几次 / 从哪进的"。
    if (globalThis.__ofaiSyncDebug) {
        try {
            const st = new Error().stack || '';
            globalThis.__ofaiSyncDebug.pushEntries = globalThis.__ofaiSyncDebug.pushEntries || [];
            globalThis.__ofaiSyncDebug.pushEntries.push({ at: Date.now(), stack: st.split('\n').slice(1, 4).join(' | ') });
        } catch { /* 诊断失败不影响正事 */ }
    }
    try {
        // 自动档的内存闸（手动同步时 ST.manualSyncDepth > 0，直接放行）：见 AUTO_SYNC_MAX_BYTES 那段。
        // ⚠️ 这道闸**不再在入口处直接返回**：它只在"这一轮必须把整库读进内存"时才成立。
        // 现在有一份按需索引（`entitiesFromMetaAndDirty`：摘要从 syncMeta 抄、只读脏的那几条正文），
        // 走那条路时内存峰值与库大小无关 —— 库 300 MB 也照样能自动备份。
        // 所以判据传进内层：能用按需索引就照常推，只有**必须整库 dump** 时才按闸跳过。
        // （原来在入口一刀切，结果是"库一大就永远不再自动备份"，本地无限攒"仅存于本机"。）
        const verdict = await autoSyncMemoryVerdict();
        const r = await pushAccountPackInner({ gate: verdict });
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiSyncDebug.pushDone = (globalThis.__ofaiSyncDebug.pushDone || 0) + 1;
        // 推送成功后顺手清历史实体文件（不等结果：清理失败绝不能影响"这一轮已经推成功了"）。
        if (r && r.ok) Promise.resolve().then(() => pruneOrphanEntities()).catch(() => {});
        return r;
    } catch (e) {
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiSyncDebug.pushThrow = (globalThis.__ofaiSyncDebug.pushThrow || 0) + 1;
        throw e;
    }
}

import { pushAccountPackInner } from './full-push.js';
export { pushAccountPackInner } from './full-push.js';
export { forceEntityMigration } from './migrate.js';
let scheduledPushRunning = false;
let scheduledPushAgain = false;

/** 后台只读核对用来避让已经在跑的整包；不启动、不续排整包。 */
export function isScheduledAccountPushRunning() { return scheduledPushRunning; }

export function scheduleAccountPush() {
    if (!accountSyncEnabled()) return;
    if (globalThis.__ofaiSyncDebug) {
        try {
            globalThis.__ofaiSyncDebug.scheduleEntries = globalThis.__ofaiSyncDebug.scheduleEntries || [];
            if (globalThis.__ofaiSyncDebug.scheduleEntries.length < 80) {
                globalThis.__ofaiSyncDebug.scheduleEntries.push({ at: Date.now(), stack: (new Error().stack || '').split('\n').slice(1, 6).join(' | ') });
            }
        } catch { /* 诊断不参与调度 */ }
    }
    // 极简启动（手机上连续崩过，或用户在设置里打开）：这一轮不自动上传。
    // 上传要把会话正文整份读进内存再打包，是启动后最重的一步；手机上先把"能打开"保住。
    if (safeBootMode()) { try { addLog('极简启动：本次不自动上传', '等确认能正常打开后，去 设置 → 通用 → 性能 点「恢复常规启动」'); } catch { /* ignore */ } return; }
    // 一次整包可能跨多次 IndexedDB 读取/压缩，期间每 5 秒心跳、每次写入都还会来排队。
    // 以前只对“还没开始的定时器”防抖：已经开始后每拍都往 pushChain 再接一轮，队列越推越长。
    // 现在整个执行期只允许一个调度中的整包；期间再来请求只记一个“结束后再核对一次”的位。
    if (scheduledPushRunning) { scheduledPushAgain = true; return; }
    if (ST.pushTimer) clearTimeout(ST.pushTimer);
    // 生成中就别抢主线程了：这时候用户在盯着流式输出，一次几十 MB 的重建会让他卡住。
    // 等在跑的那一轮结束后再推（下面的再判断会自己续上）。
    const delay = OFAI.isGenerating ? GENERATING_PUSH_DELAY_MS : PUSH_DEBOUNCE_MS;
    ST.pushTimer = setTimeout(() => {
        ST.pushTimer = null;
        if (OFAI.isGenerating) { scheduleAccountPush(); return; }
        // 用户正打字 / 正拖着悬浮球 / 正划选的时候，别推。
        // 一次推要 dumpAllStores() 把整库 getAll 出来（trace 里单次 671ms + MajorGC），
        // 砸在键盘上就是"敲一下卡半秒"。停下 1.2 秒后再来（下面的防抖会自己续上）。
        if (isUserBusy(1200)) { scheduleAccountPush(); return; }
        scheduledPushRunning = true;
        ST.pushChain = ST.pushChain.then(() => pushAccountPack()).catch((e) => {
            console.warn('[酒保] 账号备份失败', e);
            setSyncStatus('err', e.message || e);
        }).finally(() => {
            scheduledPushRunning = false;
            if (scheduledPushAgain) { scheduledPushAgain = false; scheduleAccountPush(); }
        });
    }, delay);
}

/**
 * 立刻把"待推但还没推"的账号备份推掉。
 * 切到后台/冻结前调：防抖定时器在隐藏标签页里可能被压到 1 次/分钟甚至完全不跑，
 * 那这一轮改动就一直只在内存里。没有待推内容时什么都不做（不会平白多传一次）。
 */
export function flushAccountPushNow() {
    if (!accountSyncEnabled()) return false;
    if (!ST.pushTimer) return false;
    clearTimeout(ST.pushTimer);
    ST.pushTimer = null;
    ST.pushChain = ST.pushChain.then(() => pushAccountPack()).catch((e) => {
        console.warn('[酒保] 账号备份失败', e);
        setSyncStatus('err', e.message || e);
    });
    return true;
}

// ── 自动档的内存闸 ────────────────────────────────────────────────────────
//
// 现场：库约 175 MB（82 个工作区 / 198 条会话 / 443 个文件，最大的单条会话 15.8 MB）。
// 账号备份这条路一次要把**整库**过一遍（算索引一遍、算指纹一遍、应用一遍），
// 每一遍都把正文变 JS 对象（膨胀好几倍）。实测（本机库是全量时）：
//     页面刚加载完 1229 MB，推一次峰值 2735 MB
// 浏览器给一个页面的预算就那么大，于是"打开页面一会儿就崩溃、错误代码 Out of Memory"，
// 而且性能录制也一起没了（录制缓冲在渲染进程里）。
//
// 所以自动档加一道闸：本机这份库超过 AUTO_SYNC_MAX_BYTES，就**不再自动整库跑**，
// 状态栏如实说清楚，用户在设置里点「立即同步」时照旧执行（他点了，就是在自己承担这一次的峰值）。
// 判据用浏览器自己报的 IndexedDB 占用 —— 酒保的库就存在那儿，比任何自报数字都准，
// 而且读它不花内存（不是 getAll）。
export const AUTO_SYNC_MAX_BYTES = 96 * 1024 * 1024;

/** 手动同步期间关掉自动档的闸（设置面板里的「立即同步」包一层）。 */
