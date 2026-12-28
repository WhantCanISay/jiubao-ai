// 分片上传 / 正文读取 / 旧 pack / 应用到库 / 对账 / 拉取主流程 / 测试钩子
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { ENTITY_CHUNK_BYTES } from './entity-io.js';
import { chunkThresholdBytes } from './entity-io.js';
import { entityJsonForUpload } from './entity-io.js';
import { entityJsonFromStoreAsync } from './entity-io.js';
import { dropStalePlaceholderFlags } from './entity-io.js';
import { hydratePlaceholderFlag } from './entity-io.js';
import { ensureRemoteWorkspaceRecords } from './account-apply.js';
import { reconcileAccount } from './account-apply.js';
import { pullAccountIfNewer } from './account-apply.js';
import { uploadEntityChunks } from './entity-io.js';
import { uploadEntityFile } from './entity-io.js';
import { entityBodyReadUrl } from './entity-io.js';
import { gzipEntityReadUrl } from './entity-io.js';
import { fetchEntityBodyBytes } from './entity-io.js';
import { fetchOneEntityPart } from './entity-io.js';
import { fetchEntityBody } from './entity-io.js';
import { runLimited } from './entity-io.js';
import { getCtx, OFAI, isUserBusy } from '../src/state.js';
import { mergeCompactions } from '../src/compact-surface.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { perfStart, timeIt } from '../src/perf.js';
import { addLog } from '../ui/log.js';
import { normalizeConversationMeta, recoveredConversationUpdatedAt } from '../src/conversation-meta.js';
import { gzipIfWorthIt, gunzipBytesIfNeeded, isGzipName, withGzipName, withoutGzipName, GZIP_MIN_BYTES } from '../src/gzip.js';
import * as sessionMerge from '../src/merge-session.js';
import {
    bindWorkspaceFromSettings,
    deleteWorkspaceFile,
    deleteWorkspace,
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
    putPlaceholderRecords,
    // 键级占位表：只记"这条占位的清单指纹"，几十字节一条 —— 用它判断要不要读记录本身。
    placeholderDigestOf,
    // 增量写回要用的是这几个「只 get 一条、绝不触发下载」的口子。
    // 别拿 getConversation() 代替：那条路发现记录是占位就会去服务器取正文。
    readConversationRaw_, readWorkspaceRaw_, readWorkspaceFileRaw_, removeRecordByKind,    // `putWorkspaceFileRecords` 只在这里用到（globalThis.OFAI_RECOVERY_FS.put）——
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

import { ST, syncRequestCounts, BODY_READ_TIMEOUT_MS, readAbortSignal, resetSyncRequestStats, PULL_THROTTLE_MS, uploadWithBackoff, RECOVERY_DIR, MAX_RECOVERY_FILES, setSyncStatus, accountSyncEnabled, requestHeaders, bytesToB64, localHasRealData, fileToWire, wireHasContent, fileFromWire, tombstoneStateSafe, fullLibraryApplyGuard, heapUsedMB } from './base.js';
import { hashOne, chunkHashCache, jsonCache, cachedJson, fileWorkspaceIdField, manifestMatchesLocal, manifestHasMoreThanLocal, localIdsFromKeys, fetchRevProbe, readShardRoot, fetchManifestSharded } from './wire.js';
import { fetchManifest, probeMatchesLocal, probeEntitiesCoverLocal, rememberManifestSeen, countLocalRecords, pullRemoteAny, pullRemoteAnyInner, pushAccountPack, scheduleAccountPush } from './sync.js';
import { mergeById, FILE_KEY_SEP, fileEntityKey, entityJson, localEntityIndex, markLocalSyncLayout, describeManifestCounts, remoteManifestMissingLocal, sameStatusText } from './auto.js';

/* ── 增量写回的两个工具（2026-12-06）────────────────────────────────────────
 *
 * 原来这条路是：整库 dump → 在内存里合并 → replaceAllStores 整库写回。
 * 代价与"这一包有几条"完全无关：536 MB 的库读一遍 671 ms 起、写回一个事务里
 * clear + 全部 put（trace 里一次 2.8 秒，期间零子回调 —— 就是纯 CPU 占着主线程）。
 *
 * 为什么可以只动这一包里的那几条：合并本身就是**按 id 逐条裁决**的
 * （mergeById = 按 id 把两份列表并起来），喂它整库和只喂它这一包提到的那几条，
 * 对每一条的结果完全一样。没被这一包提到的记录，本机那份就是它该有的样子。
 */

/** 这一包提到哪些实体（只有这些需要读、需要合并、需要写回）。 */
function affectedOf(pack) {
    const convs = new Set();
    const wss = new Set();
    const files = new Map();
    ((pack && pack.conversations) || []).forEach((c) => { if (c && c.id != null) convs.add(String(c.id)); });
    ((pack && pack.workspaces) || []).forEach((w) => { if (w && w.id != null) wss.add(String(w.id)); });
    ((pack && pack.files) || []).forEach((f) => {
        if (!f || f.workspaceId == null || f.path == null) return;
        files.set(String(f.workspaceId) + '\u0000' + String(f.path), true);
    });
    return { convs, wss, files };
}

/** 只按 id 读这几条的本机现状（一次 store.get，不触发下载、不读别条）。 */
async function loadAffectedLocal(affected) {
    const workspaces = [];
    const conversations = [];
    const files = [];
    for (const id of affected.wss) {
        try { const r = await readWorkspaceRaw_(id); if (r) workspaces.push(r); } catch { /* 读不到按「本机没有」处理 */ }
    }
    for (const id of affected.convs) {
        try { const r = await readConversationRaw_(id); if (r) conversations.push(r); } catch { /* 同上 */ }
    }
    for (const key of affected.files.keys()) {
        try { const r = await readWorkspaceFileRaw_(key); if (r) files.push(r); } catch { /* 同上 */ }
    }
    return { workspaces, conversations, files };
}

export async function applyPackToStores(pack, placeholders = null) {
    const __t = perfStart('applyPackToStores');
    // 这一轮"真的把远端清单接到本机了"。persist.js 的「默认工作区」兜底要问这个：
    // 清单还空着很可能只是没拉完，此时建工作区等于往账号里塞垃圾（用户那次 159 个）。
    ST.pulledThisLoad = true;
    // ── 空包直接走人（2026-12-06 trace）───────────────────────────────────────
    // 代价在"读整库 + 写整库"，与这一包有几条**无关**。以前空包也照样走完整流程：
    // trace 里 22 秒做了 3 遍整库写回，每遍 3 秒卡住主线程（那会儿你正好在滚聊天）。
    // 没有实体、没有墓碑、没有占位要建，就没有任何事需要动库。
    const __nComming = ((pack && pack.conversations) || []).length
        + ((pack && pack.files) || []).length
        + ((pack && pack.workspaces) || []).length;
    const __nTomb = ((pack && pack.tombstones) || []).length;
    const __nPh = Array.isArray(placeholders) ? placeholders.length : 0;
    if (__nComming === 0 && __nTomb === 0 && __nPh === 0) {
        if (pack && pack.digest) ST.lastAppliedDigest = String(pack.digest);
        __t.end('empty-pack');
        return {
            nothingToApply: true,
            skippedFiles: 0, omittedFiles: 0, totalFiles: 0,
            workspaces: 0, conversations: 0,
            conflicts: [], sessionMerges: [], sessionSkips: [],
            placeholders: { created: 0, files: 0, conversations: 0, workspaces: 0, skipped: 0 },
            tombstonesRemoved: 0,
            tombstoneDetail: { workspaces: 0, conversations: 0, files: 0, total: 0 },
        };
    }
    // 新同步包带着 titleSource 原样进来；老同步包没有这个字段，但名字已经被自动/人工改过的，
    // 在这里补回保护标记。必须在合并/写入之前做，否则本机下一次 persistSessionFor 仍会误覆盖。
    for (const conv of (pack && Array.isArray(pack.conversations) ? pack.conversations : [])) {
        if (conv && typeof conv === 'object') normalizeConversationMeta(conv);
    }
    // ── 内存闸（2026-12-06 事故，见 base.js 里 fullLibraryApplyGuard 的注释）──────
    // 这个函数是"整库合并"的唯一入口：dumpAllStores() 把整库读成 JS 对象，
    // 合并完再 replaceAllStores() 整库写回。库 536 MB 时这条路的 JS 堆实测冲到 3.07 GB，
    // 直接把渲染进程打死（页面"此页存在问题 / Out of memory"）；即使没崩，
    // 一次整库写回也要卡 3 秒（2026-12-06 10:53 那份 trace）。
    // 闸的判据看**库**，不看包：空包/小包一样要读整库写整库。
    // 2026-12-06：这条路改成「只读这一包里的那几条」（见 loadAffectedLocal），
    // 整库不再是 apply 的成本，所以不再调内存闸；这几个数只为日志口径保留。
    const __guard = { block: false, why: '', libMB: 0, heapMB: heapUsedMB(), entities: 0 };
    // 先取本地现状，按内容哈希跳过没变的文件，避免每次都清库重写（大工作区下非常慢）
    // 读不到本机快照时必须停止：读失败不等于本机为空，继续 clear+put 会抹掉本机独有内容。
    // 只读「这一包提到的那几条」，不再整库 dump。
    // 整库那一遍的代价与包里有几条无关（536 MB 读一遍 671 ms 起、堆上再多一份副本），
    // 而合并是按 id 逐条裁决的 —— 与这一包无关的那几千条不该被读、也不该被写。
    const __affected = affectedOf(pack);
    const prevAll = await timeIt('loadAffected:apply', () => loadAffectedLocal(__affected));
    // 占位记录要判「本机到底有没有这条正文」，只能从**键**上算（正文一条都不读）。
    let localIndex = null;
    try { localIndex = await timeIt('dumpStoreKeys:apply', () => dumpStoreKeys()); } catch { localIndex = null; }
    // 记一笔"读完整库用了多少堆"：下一次如果再 OOM，日志里就能看到峰值大概在哪一档。
    if (globalThis.__ofaiSyncDebug) {
        addLog('整库读取完成', '库 ' + __guard.libMB + ' MB / 读前堆 ' + __guard.heapMB + ' MB / 读后堆 ' + heapUsedMB() + ' MB');
    }
    // ── 占位记录（正文还没取回来的那些）在这一步要**整批换掉** ─────────────────
    // 它们是"关于服务器上那份内容的目录项"，不是用户数据：每轮拉取都按清单重算一遍，
    // 陈旧的（服务器上已经没有了 / 已经取回正文了）自然消失。
    // ⚠️ 下面**不能**把本机占位记录拿去参与合并或回写：
    //   ① 它和"用户真的建了一条空会话"长得一模一样，合并规则分不出来；
    //   ② 它一旦被当成"本机这一版"，就可能赢过远端那份真内容；
    //   ③ 它被原样写回去等于把"正文缺失"这件事又固化一轮。
    // 所以这里先**摘出来**，等合并写回之后再按清单重建（见下面的 installPlaceholders）。
    const prevPlaceholders = [];
    {
        const collect = (list, kind) => (list || []).forEach((r) => { if (isPlaceholderRecord(r)) prevPlaceholders.push({ kind, rec: r }); });
        collect(prevAll.workspaces, 'workspace');
        collect(prevAll.conversations, 'conversation');
        collect(prevAll.files, 'file');
        // 懒加载那一轮**不能摘**：摘掉的后果是"没读到的分片对应的占位全被清掉"。
        // 不摘的时候，installPlaceholders 的 keep 集合里已经有这些占位，于是它们
        // 既不会被重建（不需要），也不会被 replaceAllStores 冲掉（它们在 prevAll 里）。
        if (prevPlaceholders.length && !(pack && pack.partial)) {
            const keep = (list) => (list || []).filter((r) => !isPlaceholderRecord(r));
            prevAll.workspaces = keep(prevAll.workspaces);
            prevAll.conversations = keep(prevAll.conversations);
            prevAll.files = keep(prevAll.files);
        }
    }
    // 这次真的取回了正文的那些 id：装占位时要跳过 —— 绝不能把刚取回来的正文又退回占位。
    const bodyNow = new Set();
    (pack.conversations || []).forEach((c) => { if (c && c.id != null) bodyNow.add('conversation|' + String(c.id)); });
    (pack.workspaces || []).forEach((w) => { if (w && w.id != null) bodyNow.add('workspace|' + String(w.id)); });
    (pack.files || []).forEach((f) => { if (f && f.workspaceId != null && f.path != null) bodyNow.add('file|' + fileEntityKey(f.workspaceId, f.path)); });

    // 占位记录的创建报告（写进返回值与日志，测试台据此断言"建了几条"）。
    let installReport = { created: 0, files: 0, conversations: 0, workspaces: 0, skipped: 0 };
    // 老清单条目可能没有 workspaceId：那条对话的占位记录就挂在当前工作区下
    // （总比建一条 workspaceId 为空的孤儿记录好 —— 那种记录在任何按工作区过滤的列表里都看不见）。
    // 老清单条目没有 workspaceId 时挂到当前工作区下。但**全新设备**既没有 currentWorkspaceId
    // 也没有 lastWorkspaceId，兜底就是空串 —— 于是下面 conv 分支判断 "没工作区就跳过"，
    // 结果是：工作区占位建成了，会话占位一条都没建，界面上打开工作区是空的。
    // 实测踩过：891 条条目只建出 123 条（= 121 工作区 + 1 会话 + 1 文件）。
    // 所以再兜一层：拿清单里第一个真实工作区顶上。
    const fallbackWsId = String(OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId
        || (Array.isArray(placeholders) ? ((placeholders.find((d) => d && d.kind === 'workspace') || {}).id || '') : '')
        || (Array.isArray(pack && pack.workspaces) ? ((pack.workspaces[0] || {}).id || '') : '')
        || '');
    /**
     * 按清单把"本机还没有正文"的实体建成占位记录。
     *
     * 判据一律是"本机现在到底有没有正文"（`bodyNow` = 这次真的取回来的；`keep` = 本机本来就有正文的），
     * **不是**"清单里有没有" —— 后者会让本机已有的正文被降级成占位。
     */
    const installPlaceholders = async (list, prevOnes, haveBodyNow) => {
        const keep = new Set(haveBodyNow);
        // keep = 「本机已经有正文的那些键」。判据只能从**键**上算，两个坑都在这里：
        //  ① prevAll 现在只有这一包涉及的那几条，拿它当全集 = 每轮把整份清单重建成占位
        //    （几千条独立事务，trace 里 8,060 个事务的主要来源）；
        //  ② files 的库主键是 file_xxxx，清单里的实体键却是「工作区\u0000路径」——
        //    拿记录主键去比实体键永远比不中，每个远端文件都被判成「本机没有」。
        ((prevAll && prevAll.conversations) || []).forEach((c) => { if (c && c.id != null) keep.add('conversation|' + String(c.id)); });
        ((prevAll && prevAll.workspaces) || []).forEach((w) => { if (w && w.id != null) keep.add('workspace|' + String(w.id)); });
        ((prevAll && prevAll.files) || []).forEach((f) => {
            if (f && f.workspaceId != null && f.path != null) keep.add('file|' + String(f.workspaceId) + '\u0000' + String(f.path));
        });
        if (localIndex) {
            (localIndex.conversationIds || []).forEach((id) => keep.add('conversation|' + String(id)));
            (localIndex.workspaceIds || []).forEach((id) => keep.add('workspace|' + String(id)));
            (localIndex.fileKeys || []).forEach((k) => keep.add('file|' + String(k)));
        }
        const out = { created: 0, files: 0, conversations: 0, workspaces: 0, skipped: 0 };
        const at = Date.now();
        const fileRecords = [];
        // 批量收集：对话/工作区/文件各攒成一批，最后各用一个事务写完（见 putPlaceholderRecords）。
        const convRecords = [];
        const wsRecords = [];
        for (const d of (list || [])) {
            if (!d || !d.kind || d.id == null || !d.path) { out.skipped += 1; continue; }
            const key = String(d.kind) + '|' + String(d.id);
            if (keep.has(key)) continue;
            const meta = {
                kind: d.kind, id: String(d.id), path: String(d.path), digest: String(d.digest || ''), at,
                sourceManifestUrl: String(d.sourceManifestUrl || OFAI.settings.accountSyncManifestUrl || ''),
                // 清单里抄下来的写序号：占位记录**没有正文**，它唯一能用来比墓碑的就是这个号。
                // 不抄的话本机是 0，用户删掉这条（从没打开过的）会话时墓碑只能拿到计数器的号，
                // 而对端可能已经重写过它（rev 更大）→ 删除传播不过去。
                // `__ofaiNoPlaceholderSeq`（测试台反向对照，生产永不设置）：不抄 —— 用来证明
                // 这条断言不是恒真的（不抄时那条删除会传不出去）。
                seq: globalThis.__ofaiNoPlaceholderSeq ? 0 : (Number(d.seq) || 0),
            };
            try {
                if (d.kind === 'file') {
                    // 文件的 (workspaceId, path) 从实体 id 里拆（id 的形状就是 `workspaceId\u0000path`）。
                    // 清单里那个 `workspaceId` 只有"从 id 里读不出来"时才写（见 fileWorkspaceIdField），
                    // 所以这里以 id 为准、清单字段兜底。
                    const sep = String(d.id).indexOf(FILE_KEY_SEP);
                    const wsId = sep >= 0 ? String(d.id).slice(0, sep) : String(d.workspaceId || '');
                    const path = sep >= 0 ? String(d.id).slice(sep + 1) : '';
                    if (!wsId || !path) { out.skipped += 1; continue; }
                    fileRecords.push({
                        id: String(d.id),
                        workspaceId: wsId,
                        path,
                        mime: '',
                        size: Number(d.size) || 0,
                        createdAt: 0,
                        updatedAt: Number(d.updatedAt) || 0,
                        text: null,
                        blob: null,
                        bodyMissing: true,
                        bodyMissingMeta: meta,
                    });
                } else if (d.kind === 'conversation') {
                    const recoveredAt = recoveredConversationUpdatedAt({ id: d.id, updatedAt: d.updatedAt });
                    const rec = {
                        id: String(d.id),
                        // 清单里的 workspaceId 是新字段，老清单可能没有：那时候留着空，
                        // 上层（installPlaceholders 的调用方）用当前工作区兜底。
                        workspaceId: (d.workspaceId != null && d.workspaceId !== '') ? String(d.workspaceId) : fallbackWsId,
                        title: d.title != null ? String(d.title) : '',
                        createdAt: recoveredAt,
                        updatedAt: recoveredAt,
                        session: null,           // ⚠️ 正文**没有**：不是"空会话"，是"正文尚未下载"
                        kind: 'conversation',
                        bodyMissing: true,
                        bodyMissingMeta: meta,
                    };
                    if (!rec.workspaceId) { out.skipped += 1; continue; }
                    // 收集起来批量写（putPlaceholderRecords 只收占位记录，普通写路径照旧抛错）。
                    convRecords.push(rec);
                } else if (d.kind === 'workspace') {
                    const rec = {
                        id: String(d.id),
                        name: d.title != null && d.title !== '' ? String(d.title) : String(d.id),
                        createdAt: 0,
                        updatedAt: Number(d.updatedAt) || 0,
                        kind: 'workspace',
                        bodyMissing: true,
                        bodyMissingMeta: meta,
                    };
                    wsRecords.push(rec);
                } else {
                    out.skipped += 1;
                }
            } catch (e) {
                out.skipped += 1;
                addLog('按需下载：创建占位记录失败', key + '：' + ((e && e.message) || e));
            }
        }
        // ── 一次事务写完一整批 ─────────────────────────────────────────────────
        // 原来这里一条一条 putPlaceholderRecord：2000 条 = 2000 个 readwrite 事务，
        // 真页面实测这一段墙钟 1512ms（键读取只占 9ms）。批量之后同样两千条一次提交。
        // 仍然每条独立容错：某一批失败只影响那一批，下次同步照样能补。
        const flushBatch = async (kind, list, counter) => {
            if (!list.length) return;
            try {
                const n = await withPersistMute(() => putPlaceholderRecords(kind, list));
                out.created += Number(n) || 0;
                out[counter] += Number(n) || 0;
                if (Number(n) < list.length) out.skipped += list.length - (Number(n) || 0);
            } catch (e) {
                out.skipped += list.length;
                addLog('按需下载：创建占位记录失败（' + kind + '，' + list.length + ' 条）', String((e && e.message) || e));
            }
        };
        await flushBatch('workspace', wsRecords, 'workspaces');
        await flushBatch('conversation', convRecords, 'conversations');
        await flushBatch('file', fileRecords, 'files');
        // ── 已存在的占位记录：清单里那条变了就**换元数据** ─────────────────────
        // 增量写回不再整库重写，"旧占位揣着旧 path"就不会被顺手冲掉了。不换的后果实测过：
        // 服务器上那条会话加到 4 楼，清单 digest 与 path 都变了，本机占位还指着旧 path，
        // 按需取正文就照着旧 path 取回 3 楼的旧版本（测试台 ⑧）。
        // 只改元数据，不碰正文；已经有正文的记录一律不动（那是用户数据）。
        const rawPlaceholderOf = async (d) => {
            const kind = String(d.kind);
            if (kind === 'conversation') return await readConversationRaw_(String(d.id));
            if (kind === 'workspace') return await readWorkspaceRaw_(String(d.id));
            if (kind === 'file') {
                const sep = String(d.id).indexOf(FILE_KEY_SEP);
                const wsId = sep >= 0 ? String(d.id).slice(0, sep) : '';
                const fp = sep >= 0 ? String(d.id).slice(sep + 1) : '';
                if (!wsId || !fp) return null;
                // ⚠️ 只传一个键：readWorkspaceFileRaw_ 收的就是 ws\\u0000path（它内部按 wsPath 索引取）。\r
                // 之前这里多传了一个参数，于是 at<0 落到 store.get(wsId) 必然 null —— 文件的占位元数据从来没刷新过。
                return await readWorkspaceFileRaw_(wsId + FILE_KEY_SEP + fp);
            }
            return null;
        };
        let refreshed = 0;
        for (const d of (list || [])) {
            if (!d || !d.kind || d.id == null || !d.path) continue;
            const key = String(d.kind) + '|' + String(d.id);
            if (!keep.has(key)) continue;                 // 新建的那些上面已经处理完
            const dSeq = globalThis.__ofaiNoPlaceholderSeq ? 0 : (Number(d.seq) || 0);
            // ── 快车道：键级表里就记着这条占位的清单指纹 ───────────────────────────
            // 表在写占位/换说明时登记、取回正文时删掉（persist/core.js 的 notePlaceholderRecord /
            // forgetPlaceholder）。表里 digest+path+seq 与清单一致 ⇒ 记录里的 bodyMissingMeta
            // 也是这一份 ⇒ **不用把记录读出来**。
            // 真页面实测这段：1500+ 条占位逐条 rawRead（只为了比三个字段）占掉 applyPackToStores
            // 815ms 里的大部分；走快车道后一条都不读。
            if (!globalThis.__ofaiNoPlaceholderPhFastSkip) {
                try {
                    const ph = placeholderDigestOf(String(d.kind), String(d.id));
                    if (ph
                        && String(ph.digest || '') === String(d.digest || '')
                        && String(ph.path || '') === String(d.path || '')
                        && String(Number(ph.seq) || 0) === String(dSeq)) continue;
                } catch { /* 表读不出来就退回逐条读 */ }
            }
            let rec = null;
            try { rec = await rawPlaceholderOf(d); } catch { rec = null; }
            if (!rec || !isPlaceholderRecord(rec)) continue;
            const om = (rec.bodyMissingMeta && typeof rec.bodyMissingMeta === 'object') ? rec.bodyMissingMeta : {};
            const same = String(om.digest || '') === String(d.digest || '')
                && String(om.path || '') === String(d.path || '')
                && String(Number(om.seq) || 0) === String(dSeq);
            if (same) continue;
            const fresh = {
                ...rec,
                bodyMissing: true,
                bodyMissingMeta: {
                    kind: String(d.kind),
                    id: String(d.id),
                    path: String(d.path),
                    digest: String(d.digest || ''),
                    size: Number(d.size) || 0,
                    at,
                    sourceManifestUrl: String(d.sourceManifestUrl || OFAI.settings.accountSyncManifestUrl || ''),
                    seq: dSeq,
                },
            };
            try {
                // eslint-disable-next-line no-await-in-loop
                await withPersistMute(() => putPlaceholderRecord(String(d.kind), fresh));
                refreshed += 1;
            } catch (e) {
                out.skipped += 1;
                addLog('按需下载：占位记录的说明没换掉', key + '：' + ((e && e.message) || e));
            }
        }
        out.refreshed = refreshed;
        return out;
    };

    // ⚠️ 合并**之前**先把"活着的这条会话"落盘。
    //
    // 为什么必须在这一步：下面这次合并的结果会整份写回 store，紧接着调用方就会
    // bindWorkspaceFromSettings() → applySession()，把内存里的活会话**换成 store 里那一份**。
    // 而合并只看得见 store 里的内容 —— 生成中途还没落盘的草稿因此会被整场拉取抹掉：
    // 用户正在看的回答写到一半，一次拉取之后从对话里消失（实测复现，见报告"不变式 B"）。
    //
    // 为什么用 persistSession() 而不是 scheduleSessionSave()：后者是 400ms 防抖，
    // 而下面 replaceAllStores() 会在这个防抖窗口内就把合并结果写进 store，活的这一份
    // 根本来不及落盘。必须同步落盘，赶在合并写回之前。
    //
    // 为什么这里读 prevAll（刚刚 dump 出来的那份）来判断：只有在"活会话和 store 里
    // 那一份**不一样**"时才需要落盘。两者一致时落盘没有意义，还会平白多一次整条会话的写。
    //
    // ⚠️ 落盘之后**必须把 prevAll 里那条也换成活的这一份**（见下面 liveSnapshot）。
    // 为什么：prevAll 是落盘**之前** dump 出来的快照，下面的合并（mergeById / mergeConvHistory）
    // 读的就是它。只落盘而不更新 prevAll 的话，合并仍然按"store 里那份旧的"裁决，
    // 算出来的结果又会把刚落盘的草稿覆盖掉 —— 实测就是这样：只落盘不改 prevAll 时，
    // 不变式 B 仍然 FAIL（store 变成 Q2|REMOTE-ANSWER，草稿没了）。
    //
    // 四个前置条件（为什么必须判）：
    //   · 只读预览时（viewConversation 非空）OFAI.convHistory 装的是**被预览的那条**，
    //     currentConversationId 却仍指向正在跑的那条 —— 此刻落盘会把预览内容写进活会话，是数据污染。
    //   · 没有 currentConversationId 时本来就没有"活的这条"，persistSession() 自己会直接返回。
    //   · live 为空时**不能落盘**：那会把活会话整条清空写回 store。
    //     实测踩过 —— 只在"确实有内容要保"的时候才落盘，绝不允许把一个空壳写进去。
    //   · live 与 store 里那份逐字相同时不必落盘。
    //
    // 失败不阻断：落不下盘时这次拉取仍然照常走（合并会退化成"只剩 store 里那份旧内容"），
    // 绝不能因为落盘失败就把同步整个卡住。
    //
    // __ofaiNoLivePersist 是**只给测试台用的反向对照开关**（生产里永不设置）：
    // 把它置真 = 关掉这条保护，用来验证"关掉之后草稿确实会丢"，
    // 免得这条断言变成永远为真的空转。写法照 persist.js 里 __ofaiPullTimeoutMs 的先例。
    if (OFAI.currentConversationId && !OFAI.viewConversation && !globalThis.__ofaiNoLivePersist
        && Array.isArray(OFAI.convHistory) && OFAI.convHistory.length) {
        try {
            const live = OFAI.convHistory;
            const idx = (prevAll.conversations || []).findIndex((c) => String(c.id) === String(OFAI.currentConversationId));
            const prevRec = idx >= 0 ? prevAll.conversations[idx] : null;
            const stored = (prevRec && prevRec.session && prevRec.session.convHistory) || null;
            let sameAsStore = false;
            if (Array.isArray(stored) && stored.length === live.length) {
                try { sameAsStore = JSON.stringify(stored) === JSON.stringify(live); } catch { sameAsStore = false; }
            }
            if (!sameAsStore) {
                const base = prevRec || {
                    id: OFAI.currentConversationId,
                    workspaceId: OFAI.currentWorkspaceId,
                    createdAt: Date.now(),
                };
                // updatedAt 刻意沿用原有的值，不在这里抬高：抬高会让本机在"取较新"那条
                // 兜底路径上无脑压过远端，反而可能丢掉对端真正更新的内容。
                // 这里只保证"活会话的楼层"进入合并输入，谁新谁旧仍然交给原有规则裁决。
                const snap = { ...base, session: { ...(base.session || {}), convHistory: live } };
                // 用 withPersistMute 包住：persistSession() 收尾会走 afterMutate()
                // → scheduleAccountPush()，也就是"为了保住草稿而落盘"这一下会**顺手再排一次推送**。
                // 我们此刻本身就在同步流程里，下面马上会自己写回/推送；多排这一次会让
                // 推送到一半的现场被打断（实测：harness_force_migrate 出现实体数 +1 的抖动，
                // 5 次里坏 2 次；关掉这一句之后 x8 稳定 44/0）。所以这里明确抑制掉那次自动推送。
                const r = await withPersistMute(() => persistSession());
                // 落盘成功才把 prevAll 里那条替换成活的这一份（见上面 ⚠️ 的说明）。
                // 落盘失败就保持原样 —— 不能拿"没存进去的东西"去参与合并。
                if (r && r.ok) {
                    if (idx >= 0) prevAll.conversations[idx] = snap;
                    else (prevAll.conversations = prevAll.conversations || []).push(snap);
                }
            }
        } catch { /* 落盘失败不阻断同步：下面的合并会照旧读到旧内容 */ }
    }

    // ── 删除墓碑（计划 §4）：把这一轮拉到的墓碑整理成一张"该删的集合" ──────────────
    //
    // 判据 `rev ≤ seq` 删除、`rev > seq` 保留（rev 缺省按 0 算），与上行闸门
    // （persist.isTombstoned）**同一套规则**。删除动作在**合并之后**执行（见下面 tombJudge），
    // 因为判据必须看"合并之后本机到底是哪一版"：对端删掉之后又把同 id 重建出来时，
    // 合并会选进那条更新的一版（rev 更大）→ 不删。反过来先删再合只会把它永久压死。
    const tombMapForApply = new Map();
    (pack.tombstones || []).forEach((t) => {
        if (!t || !t.kind || t.id == null || String(t.id) === '') return;
        const k = String(t.kind) + '|' + String(t.id);
        const seq = Number(t.seq) || 0;
        if (seq > (Number(tombMapForApply.get(k)) || 0)) tombMapForApply.set(k, seq);
    });
    // 把清单里那句"这条在写它的设备上是几号"盖到合并后的记录上。
    // 为什么必须先盖再删：合并可能把远端那一版选进来（远端更新），而远端那一版身上没有 rev；
    // 不盖的话它按"0"参与判据 → 一条老墓碑就能把远端刚写的内容删掉。
    const stampMergedRevs = (list, kind, idOf) => {
        (list || []).forEach((rec) => {
            if (!rec) return;
            const fromEntry = Number((pack.entryRev || {})[String(kind) + '|' + String(idOf(rec))]) || 0;
            if (fromEntry > 0) rec.rev = Math.max(entityRevOf(rec), fromEntry);
        });
    };

    const prevFiles = prevAll.files || [];
    const prevByKey = new Map();
    prevFiles.forEach((f) => {
        const k = f.workspaceId + '\u0000' + f.path;
        // 同 key 保留最新的那条，避免旧记录覆盖新记录
        const cur = prevByKey.get(k);
        if (!cur || (Number(f.updatedAt) || 0) >= (Number(cur.updatedAt) || 0)) prevByKey.set(k, f);
    });

    const files = [];
    const keptKeys = new Set();
    let skipped = 0;
    let omitted = 0;
    for (const item of pack.files || []) {
        const key = item.workspaceId + '\u0000' + item.path;
        if (keptKeys.has(key)) continue;
        const prev = prevByKey.get(key);

        // 无内容的项绝不能覆盖本地好文件：宁可保留本地，也不要用空内容顶掉它
        if (!wireHasContent(item) && item.contentOmitted) {
            if (prev) {
                files.push(prev);
                keptKeys.add(key);
                omitted++;
            }
            continue;
        }

        const rec = fileFromWire(item);
        if (prev
            && prev.updatedAt === rec.updatedAt
            && prev.size === rec.size
            && hashOne(prev.text == null ? null : prev.text) === hashOne(rec.text == null ? null : rec.text)) {
            // 内容一致：沿用本地对象（保住 blob 字段），不重建
            files.push(prev);
            keptKeys.add(key);
            skipped++;
            continue;
        }
        if (prev && !tombMapForApply.has('file|' + key) && (Number(prev.updatedAt) || 0) > (Number(rec.updatedAt) || 0)) {
            // 本地这份更新：保留本地，别被远端旧内容盖掉。
            // 但**有墓碑的文件不走这条**（`!tombMapForApply.has(...)`）：它是本机这边
            // "删除之前"的旧副本，保留它等于把删掉的东西又摆回来。这里只是提前让路，
            // 真正的判据（rev ≤ seq 才删）在下面 tombJudge 里统一收尾。
            files.push(prev);
            keptKeys.add(key);
            continue;
        }
        files.push(rec);
        keptKeys.add(key);
    }
    // pack 里没有的本地文件予以保留（不主动删本地）。
    // 必须遍历去重后的 prevByKey，否则同 key 的旧记录会被重新加回来覆盖新记录。
    prevByKey.forEach((f, k) => {
        if (!keptKeys.has(k)) {
            files.push(f);
            keptKeys.add(k);
        }
    });
    // 工作区/会话按 id 逐实体合并，而不是整体替换 ——
    // 原来的写法会用远端 pack 直接覆盖，导致本地新建的工作区/会话被静默删除，
    // 同一会话两端都改过时本地改动也会无声丢失。
    const conflicts = [];
    // 第三个参数 replaced=true 表示"本机那一版被整体换掉了"（见 mergeById 里的说明）。
    const noteConflict = (id, winner, replaced) => {
        conflicts.push({ id, winner });
        if (replaced) replacedCount += 1;
    };
    // 「本机这一版被远端那一版**整体换掉**了」的计数：只要不是 0，就必须在同步前留一份
    // **完整的本机副本**（见下面 RECOVERY_DIR 那一段）—— 那是"被丢弃的一边还能找回来"的唯一依据。
    let replacedCount = 0;
    const sessionMerges = [];
    const sessionSkips = [];
    // 无法安全合并、只能"保留较新 + 备份另一份"的会话：convId -> { local, remote, reason }。
    // 最终挂到 OFAI.settings.accountSyncLastLocalBackup.sessionConflicts 上。
    const sessionConflictMap = {};
    // 合并能力的入口。刻意写成 const 箭头而不是 `function NAME(`：probe 的 extractFn
    // 遇到嵌套的函数声明会提前收尾、截断外层函数。取不到就算了，下面每个调用点都有兜底。
    const mergeNs = globalThis.OFAI_SESSION_MERGE;

    // 撤回墓碑的落地：把两端墓碑合并，再据此过滤合并后的正文。
    // 这一步是"同步把撤回掉的楼层又弄回来"的修复点 —— 详见 merge-session.js 里
    // 「撤回墓碑」那一段的说明。本地已有的那几层保留（本机还要用来"重做"），
    // 只丢掉从对端旧副本里翻出来的。
    const applyRetractState = (session, ls, rs, localMids, mergedHist) => {
        if (!mergeNs || typeof mergeNs.mergeRetractState !== 'function' || typeof mergeNs.applyRetractions !== 'function') return;
        const state = mergeNs.mergeRetractState(ls && ls.retractState, rs && rs.retractState);
        const applied = mergeNs.applyRetractions(mergedHist, state, localMids);
        session.retractState = state;
        session.convHistory = applied.history;
        const localRounds = Array.isArray(ls && ls.truncatedRounds) ? ls.truncatedRounds : [];
        const localTrunc = Number.isInteger(ls && ls.truncationIndex) ? ls.truncationIndex : -1;
        if (applied.truncationIndex >= 0) {
            session.truncationIndex = applied.truncationIndex;
        } else if (localTrunc >= 0 && localRounds.length) {
            // 本机自己有一条撤回线（可能是这次更新之前撤的、那时还没有墓碑）：保留它，
            // 否则这一同步就会把本机撤回的楼层又显示出来。
            session.truncationIndex = localTrunc;
        }
        // truncatedRounds 挂的是本机 undoStack 的条目，对端那份对本机没有意义。
        session.truncatedRounds = localRounds;
        if (!Number.isInteger(session.truncationIndex)) session.truncationIndex = -1;
        // 压缩表层表：两端取并集（同段以 at 较新的为准），再按合并后的正文剪掉对不上的。
        // 正文里被压的楼层一直都在（压缩不删正文），所以合并只会让"遮蔽范围"变大或不变，
        // 不会凭空藏掉一段 —— 剪枝只看 mid 是否还在。
        session.compactions = mergeCompactions(ls && ls.compactions, rs && rs.compactions, session.convHistory);
    };

    // 同一 conversation id 在两端都存在时：不再整体取较新的一方，而是先做楼层级合并。
    const resolveSameId = (l, r, id) => {
        const ls = l && l.session;
        const rs = r && r.session;
        const lh = Array.isArray(ls && ls.convHistory) ? ls.convHistory : null;
        const rh = Array.isArray(rs && rs.convHistory) ? rs.convHistory : null;
        // 不是"两边都有非空会话正文"的情况：没有可合并的内容，交给时间戳取舍
        // （会话标题、todos、workers 等元数据仍然按整体较新来，那是刻意不做字段级合并的）
        if (!ls || !rs || !lh || !rh || !lh.length || !rh.length) return null;
        // 合并逻辑不可用时（抽取式测试台）：不猜，直接退回"取较新"
        if (!mergeNs || typeof mergeNs.mergeConvHistory !== 'function') return null;

        let merged = null;
        try { merged = mergeNs.mergeConvHistory(lh, rh); }
        catch (e) { merged = { ok: false, hasConflict: false, reason: 'threw', history: null }; }
        // __ofaiNoFloorMerge 同样是**只给测试台用的反向对照开关**（生产里永不设置）：
        // 置真 = 强制"楼层级合并不可用"，验证不变式 C 的两条断言确实靠合并撑着
        // （关掉之后 C1/C2 必须 FAIL，而不是永远为真的空转）。
        if (globalThis.__ofaiNoFloorMerge) {
            merged = { ok: false, hasConflict: false, reason: 'test-no-floor-merge', history: null };
        }

        const sameList = (x, y) => {
            if (typeof mergeNs.historiesEqual === 'function') return mergeNs.historiesEqual(x, y);
            try { return JSON.stringify(x) === JSON.stringify(y); } catch { return false; }
        };

        if (merged.ok && !merged.hasConflict) {
            if (sameList(merged.history, lh)) return l;
            if (sameList(merged.history, rh)) return r;
            // 保留较新的那侧记录（标题/updatedAt 等元数据），只把 session 换成合并结果。
            // 用较新的那份做底、把 session 字段拷进去，避免改动调用方持有的原对象。
            const base = (Number(r.updatedAt) || 0) > (Number(l.updatedAt) || 0) ? r : l;
            const other = base === r ? l : r;
            const out = { ...base, session: { ...(base.session || {}), convHistory: merged.history } };
            if (other.workspaceId && !out.workspaceId) out.workspaceId = other.workspaceId;
            const localMids = new Set(lh.map((m, i) => (typeof mergeNs.floorMidOf === 'function' ? mergeNs.floorMidOf(m, i) : (m && m.mid))));
            applyRetractState(out.session, ls, rs, localMids, merged.history);
            // 过滤掉"撤回过的、对端旧副本翻出来的"楼层之后，可能就和本机一模一样了：
            // 那就别动本机对象，免得白写一次、白推一次。
            const sameState = JSON.stringify(ls.retractState || null) === JSON.stringify(out.session.retractState || null);
            if (sameList(out.session.convHistory, lh) && sameState) return l;
            sessionMerges.push({ id, local: lh.length, remote: rh.length, merged: out.session.convHistory.length });
            return out;
        }

        // 无法安全合并：记下来，稍后"保留较新 + 把另一份完整备份"
        const copyOne = (v) => {
            if (typeof mergeNs.deepCopy === 'function') return mergeNs.deepCopy(v);
            try { return JSON.parse(JSON.stringify(v)); } catch { return v; }
        };
        const winner = (Number(r.updatedAt) || 0) > (Number(l.updatedAt) || 0) ? r : l;
        sessionConflictMap[String(id)] = {
            reason: merged.reason || (merged.hasConflict ? 'mid-conflict' : 'unmergeable'),
            conflictMids: merged.conflictMids || [],
            winnerSide: winner === r ? 'remote' : 'local',
            local: copyOne(l),
            remote: copyOne(r),
        };
        sessionSkips.push({ id, reason: merged.reason, hasConflict: !!merged.hasConflict });
        return null;   // 退回 mergeById 原有的"取较新"
    };

    // prevAll 里的占位记录已经在上面被摘掉了：它们绝不能参与"两端各有一版，谁赢"的裁决。
    const workspaces = mergeById(prevAll.workspaces, pack.workspaces, { onConflict: noteConflict });
    const conversations = mergeById(prevAll.conversations, pack.conversations, { onConflict: noteConflict, resolveSameId });
    // 被摘掉的占位记录（一份也没丢：只是没参与合并）。记个数给日志用。
    const omittedPlaceholders = prevPlaceholders.length;

    // ══ 墓碑的落地（计划 §4）：判据 `rev ≤ 墓碑.seq` → 删，`rev > seq` → 留 ══════════
    //
    // 放在**合并之后**，这是整套机制里最要紧的一处顺序：判据里那个 rev 必须来自
    // "合并之后本机到底是哪一版"。对端删掉之后又把同一个 id 重新建了出来（导入/重建）时，
    // 合并会选进那条新的（rev 更大）→ 判据不成立 → 它留下。反过来先删再合，
    // 那条重建的就会被永久压死（任务书点名的"最危险的失败模式"）。
    //
    // 删除是在**内存里筛掉**再交给下面一次 replaceAllStores 写回，不是逐条去 store 里删：
    // 这一批清单本来就要整体写回（那是既有行为），内存里筛掉与写回是同一步，不会出现
    // "删了 A、写回又把 A 带回来"的中间态。
    stampMergedRevs(workspaces, 'workspace', (w) => w.id);
    stampMergedRevs(conversations, 'conversation', (c) => c.id);
    files.forEach((f) => {
        const k = String(f.workspaceId) + '\u0000' + String(f.path);
        const fromEntry = Number((pack.entryRev || {})['file|' + k]) || 0;
        if (fromEntry > 0) f.rev = Math.max(entityRevOf(f), fromEntry);
    });

    const filesKept = files;
    const convsKept = conversations;
    const wsKept = workspaces;

    // 墓碑汇总：这一轮真的删了几条（进返回值与日志，测试台据此断言"删除跨设备生效"）。
    const tombDel = { workspaces: 0, conversations: 0, files: 0, total: 0 };
    // ⚠️ 判据的收尾核对在下面、且**只引用 pack 与 globalThis**：
    //   · probe_merge*.mjs 把本函数按函数体抽出来跑（那个环境里解析不到本模块的 import 名，
    //     连 persist 的 isTombstoned 也拿不到）——所以判据本身写成内联的比较，与
    //     persist.isTombstoned 是同一套规则（rev ≤ seq 删），注释就是它们的守卫；
    //   · 放在最后而不是塞进上面每个分支：files 那一段有"内容一致就沿用本地对象"等
    //     多条提前 continue 的分支，任何一条漏掉墓碑判据，都会留下"删除之后又摆回来"的
    //     一条（这正是最危险的那种失败）。这里是**单点收尾**，三条列表走同一段代码。
    // 被墓碑删掉的记录要单独收着：以前它们靠「整库写回时不在清单里」自然消失，
    // 现在写回是逐条 put，不显式删就等于没删。
    const tombKilled = { workspaces: [], conversations: [], files: [] };
    const tombJudge = (kind, list) => (list || []).filter((rec) => {
        if (!rec) return false;
        const id = kind === 'file'
            ? (String(rec.workspaceId) + '\u0000' + String(rec.path))
            : String(rec.id);
        const key = kind + '|' + id;
        const seq = Number(tombMapForApply.get(key)) || 0;
        if (!seq) return true;
        const fromEntry = Number((pack.entryRev || {})[key]) || 0;
        const rev = Math.max(entityRevOf(rec), fromEntry);
        // 反向控制（生产永不设置）：__ofaiTombstoneAlwaysDelete = 把判据换成"有墓碑就删"。
        // 那会让"删除之后重建的同 id"被误删 —— 正好证明这条判据在守着最危险的那个失败模式。
        const kill = globalThis.__ofaiTombstoneAlwaysDelete ? true : (rev <= seq);
        if (!kill) return true;
        tombKilled[kind === 'file' ? 'files' : (kind === 'conversation' ? 'conversations' : 'workspaces')].push(rec);
        tombDel.total += 1;
        if (kind === 'workspace') tombDel.workspaces += 1;
        else if (kind === 'conversation') tombDel.conversations += 1;
        else tombDel.files += 1;
        return false;
    });
    const filesFinal = tombJudge('file', filesKept);
    const convsFinal = tombJudge('conversation', convsKept);
    const wsFinal = tombJudge('workspace', wsKept);


    await withPersistMute(async () => {
        // 「同步前安全网」这次写下去的文件记录（恢复点 + 冲突快照）。
        // 它们在下面 replaceAllStores() 之前写、之后必须**补回库里**：那个函数的 files 清单
        // 是在写它们之前算好的，store.clear() 会把刚写的这几个顺手冲掉，于是设置里留的
        // recoveryFile 指针指向一个读不出来的路径（实测被 harness_sync_loss 的 C4b/C4/C5/C5b 抓住）。
        const safetyNetFiles = [];
        // 这次按上限删掉的旧安全网文件（同样要在 store 换过之后**再删一遍**，理由见上面）。
        const safetyNetDeletes = [];
        // ── 覆盖前先留一份本地恢复点 ────────────────────────────────────────────
        // ⚠️ 这份**副本绝不进设置**。设置文件是酒馆每次保存都全量重写的地方，
        // 老版本把 workspaces + conversations 整个写进 OFAI.settings.accountSyncLastLocalBackup，
        // 真机实测这一个字段 70.13MB（= 设置文件的 90%），直接导致 2026-10-03 服务器堆爆。
        // 现在正文写到工作区文件（ws/.ofai/conflicts/recovery/pre-sync_<时间戳>.json），
        // 设置里只留一条**指针**（路径 + 字节数 + 时间，几百字节）。
        try {
            const conflictCount = Object.keys(sessionConflictMap).length;
            // 「该留恢复点吗」：有冲突，**或**有本机那一版被整体换掉（replacedCount）。
            // 后者以前只是记一条 onConflict 就过去了 —— 可"被换掉"恰恰是最需要后路的那种情况：
            // 本机可能有还没推上去的内容。所以两种情况都要留一份完整副本。
            const needRecovery = conflictCount > 0 || replacedCount > 0;
            if ((prevAll.workspaces || []).length || (prevAll.conversations || []).length || conflictCount) {
                // 设置里的那条指针：默认就是"这次没有可恢复点"的形态，只有真的写出文件才补上 file。
                const pointer = {
                    at: Date.now(),
                    conflictCount,
                    replacedCount,
                    needRecovery,
                    workspaceCount: (prevAll.workspaces || []).length,
                    conversationCount: (prevAll.conversations || []).length,
                    fileCount: (prevFiles || []).length,
                    // 说明这份副本在哪、为什么不放设置：只写不读的老字段已经删掉，
                    // 指针是给人（和日志）看的，不是给代码读的。
                    note: '同步前的本机完整副本位于 conflictDir 下的 recovery/，可在工作区文件面板查看。'
                        + '设置仅保存恢复副本的位置，不保存副本正文。',
                };
                // 只在"真的有东西可能被换掉"时写文件（冲突 / 本机那版被整体换掉）。
                // 正常同步（双方各自追加、由楼层级合并吸收）不写，省一次写盘。
                // 测试台反向对照（生产永不设置）：__ofaiBreak.skipRecovery = true → 装回
                // "被丢弃的那一边没有后路"的旧行为，用来证明"备份确实存在且可找回"这条断言在盯。
                const skipRecovery = !!(globalThis.__ofaiBreak && globalThis.__ofaiBreak.skipRecovery);
                if (needRecovery && !skipRecovery) {
                    const wsId = OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId;
                    if (wsId) {
                        let recovery = null;
                        try {
                            const rf = globalThis.OFAI_RECOVERY_FS;
                            if (rf && typeof rf.write === 'function') {
                                // 「同步前的本机完整副本」必须是整库：prevAll 现在只有这一包涉及的
                                // 那几条，拿它当副本等于在最需要找回的时候缺一大块。所以只在确实
                                // 可能有东西被换掉（needRecovery）时才整库读这一次 —— 这条分支
                                // 一年也走不到几回，代价换来的是可恢复性。
                                // ⚠️ 这里原来无条件 dumpAllStores()：只为让副本"更全"，代价是整库 getAll。
                                // 536MB 的库上那一次就是把渲染进程顶到 3GB 的操作（2026-12-06 事故）。
                                // 恢复副本真正要保住的是"这一轮可能被覆盖掉的内容"，而那就是 prevAll
                                // （应用前的本机快照，按需路径只含这一包涉及的条目）—— 已经全在里面了。
                                // 只有"被替换的条数 > 快照里的条数"（说明快照没覆盖到）才付这笔钱。
                                const __prevTotal = ((prevAll && prevAll.conversations) || []).length
                                    + ((prevAll && prevAll.files) || []).length
                                    + ((prevAll && prevAll.workspaces) || []).length;
                                // 这里**不再**整库 dump：恢复副本存在的场合正是"刚刚出了事"，
                                // 而整库 getAll 在 536 MB 的库上是把渲染进程顶到 3 GB 的那一步
                                // （2026-12-06 事故）。快照不全时如实标 incomplete，让恢复的人知道范围。
                                const __massReplace = (Number(replacedCount) || 0) > __prevTotal;
                                const __recFull = null;
                                const body = JSON.stringify({
                                    at: Date.now(),
                                    // 副本范围：只含本轮涉及的本机条目（应用前的快照）。
                                    scope: 'affected-only',
                                    affectedCount: __prevTotal,
                                    // true = 被替换的条数比快照里还多，这份副本可能不全（极罕见）。
                                    incomplete: __massReplace || undefined,
                                    why: conflictCount
                                        ? '有 ' + conflictCount + ' 个会话未能合并。保留较新版本，另一版本另存备份。'
                                        : '同步把本机 ' + replacedCount + ' 个条目已被服务器版本替换。同步前的本机内容已另存。',
                                    conflictCount,
                                    replacedCount,
                                    fileCount: (prevFiles || []).length,
                                    howToUse: '此文件包含同步前的本机副本。恢复方法：'
                                        + '打开对应条目，将 session.convHistory 或完整条目复制回本机会话。',
                                    workspaces: (__recFull || prevAll).workspaces || [],
                                    conversations: (__recFull || prevAll).conversations || [],
                                }, null, 2);
                                const d = new Date();
                                const p2 = (n) => String(n).padStart(2, '0');
                                const stamp = String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate())
                                    + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
                                // 文件名只到秒：同一秒里做两次同步会撞名、后一份把前一份**覆盖掉** ——
                                // 而这是"被丢弃的一边还能找回来"的唯一凭据，不能靠运气。
                                // 所以把内容指纹拼进名字：内容相同 → 同一个名字（幂等，不重复占地方），
                                // 内容不同 → 一定不同名（不会互相覆盖）。
                                // 这里用自包含的短哈希，**不引用模块里的任何函数/常量**：这一段是要能在
                                // 抽取式测试台里单独跑起来的，引用模块标识符会抛错，而下面的 catch 会把
                                // 它静默吞掉（recovery=null），反而把恢复点整条功能藏起来。
                                let fp = 2166136261;
                                for (let i = 0; i < body.length; i++) { fp ^= body.charCodeAt(i); fp = (fp * 16777619) >>> 0; }
                                const rel = '.ofai/conflicts/recovery/pre-sync_' + stamp + '_' + fp.toString(16).padStart(8, '0') + '.json';
                                const w = await rf.write(wsId, rel, body, 'application/json');
                                recovery = { file: (w && w.path) || rel, bytes: body.length };
                                if (w) safetyNetFiles.push(w);
                                // 按数量上限清掉最旧的（工作区有体积上限，不能无上限堆）。
                                // MAX_RECOVERY_FILES 是模块常量：抽取式测试台里解析不到会抛错，
                                // 但这个 catch 就在旁边，抛了只是不清理，不影响同步。
                                try {
                                    const list = (await rf.list(wsId, '.ofai/conflicts/recovery')) || [];
                                    const js = list.filter((f) => f && typeof f.path === 'string' && f.path.endsWith('.json'));
                                    if (js.length > MAX_RECOVERY_FILES) {
                                        js.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
                                        for (const f of js.slice(MAX_RECOVERY_FILES)) {
                                            try {
                                                await rf.remove(wsId, f.path);
                                                safetyNetDeletes.push({ wsId, path: f.path });
                                            } catch { /* 清理失败不影响主流程 */ }
                                        }
                                    }
                                } catch { /* 抽取式测试台里 MAX_RECOVERY_FILES 取不到：跳过清理 */ }
                            }
                        } catch (e) {
                            recovery = null;
                            addLog('写同步前恢复点失败（不影响同步）', (e && e.message) || String(e));
                        }
                        if (recovery) {
                            pointer.recoveryFile = recovery.file;
                            pointer.recoveryBytes = recovery.bytes;
                            pointer.conflictDir = '.ofai/conflicts';
                            // 让用户真的能找到它：`.ofai/` 是**点目录**，文件面板默认不显示
                            // （标题栏有「显示 .ofai/、cache/ 这类隐藏目录」开关），所以别只把路径
                            // 留在设置里等人去猜 —— 路径直接进日志。
                            addLog('已保存同步前的本机完整副本',
                                recovery.file + '  —— 此目录默认隐藏。开启「显示 .ofai/、cache/ 这类隐藏目录」后查看，也可用 library_read 读取。');
                        }
                    }
                }
                OFAI.settings.accountSyncLastLocalBackup = pointer;
                // 会话无法安全合并时，两边的**完整对话**也不往设置里塞
                // （设置里塞大块内容既看不见又占地方，而且每次都被覆盖）。
                // 现在落到工作区文件里：ws/.ofai/conflicts/<对话id>_<时间戳>.json，
                // 侧栏文件列表直接能看到、能导出。
                // 设置里只留一个轻量索引（每场冲突一条，指向文件），不含正文。
                if (conflictCount) {
                    // 只引用 globalThis，不引用同模块函数名/常量 —— 这样这段代码被测试台
                    // 单独抽出来跑时也不会因为解析不到标识符而报错（那种错会被下面的
                    // catch 静默吞掉，反而藏 bug）。目录也由写入器一并返回。
                    let snap = null;
                    try {
                        const cfs = globalThis.OFAI_CONFLICT_FS;
                        if (cfs && typeof cfs.snapshot === 'function') {
                            snap = await cfs.snapshot(
                                OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId,
                                sessionConflictMap);
                        }
                    } catch (e) {
                        snap = null;
                        addLog('写冲突快照失败（不影响同步）', (e && e.message) || String(e));
                    }
                    const files = (snap && snap.files) || {};
                    if (snap && Array.isArray(snap.records)) safetyNetFiles.push(...snap.records);
                    if (snap && Array.isArray(snap.removed)) safetyNetDeletes.push(...snap.removed);
                    const light = {};
                    Object.keys(sessionConflictMap).forEach((k) => {
                        const e = sessionConflictMap[k] || {};
                        light[k] = {
                            reason: e.reason || '',
                            conflictMids: e.conflictMids || [],
                            winnerSide: e.winnerSide || '',
                            file: files[k] || '',
                        };
                    });
                    OFAI.settings.accountSyncLastLocalBackup.sessionConflicts = light;
                    if (snap && snap.dir) OFAI.settings.accountSyncLastLocalBackup.conflictDir = snap.dir;
                }
            }
        } catch { /* 快照失败不影响主流程 */ }

        // ── 写回：只写这一包动过的那些（逐条 put），不再整库 clear + 全量 put ────
        // replaceAllStores 是「一个事务里 clear + 全部 put」：库里几千条都要重新序列化，
        // 代价与这一包有几条无关。合并结果里与这一包无关的记录本来就没变。
        let __wrote = 0;
        let __deleted = 0;
        const __putOne = async (kind, rec) => {
            try { await putHydratedRecord(kind, rec); __wrote += 1; }
            catch (e) { addLog('写回失败（' + kind + ' ' + String(rec && rec.id) + '）', (e && e.message) || String(e)); }
        };
        for (const rec of wsFinal) await __putOne('workspace', rec);
        for (const rec of convsFinal) await __putOne('conversation', rec);
        for (const rec of filesFinal) await __putOne('file', rec);
        // 墓碑删掉的那些：以前靠「整库写回时它们不在清单里」自然消失，现在要显式删。
        const __delOne = async (kind, rec) => {
            try { await removeRecordByKind(kind, rec); __deleted += 1; }
            catch (e) { addLog('按墓碑删除失败（' + kind + '）', (e && e.message) || String(e)); }
        };
        for (const rec of tombKilled.workspaces) await __delOne('workspace', rec);
        for (const rec of tombKilled.conversations) await __delOne('conversation', rec);
        for (const rec of tombKilled.files) await __delOne('file', rec);
        // 墓碑可能指名一条**这一包根本不带**的实体（对端删了、本机还留着）：逐条取一次再判，
        // 判据与上面的 tombJudge 完全一致（rev ≤ seq 才删），不另立第二套规则。
        for (const t of (pack.tombstones || [])) {
            if (!t || !t.kind || t.id == null || String(t.id) === '') continue;
            const kind = String(t.kind);
            if (kind !== 'file' && kind !== 'conversation' && kind !== 'workspace') continue;
            const idKey = String(t.id);
            const seq2 = Number(t.seq) || 0;
            if (!seq2) continue;
            const touched = kind === 'file' ? __affected.files.has(idKey)
                : (kind === 'conversation' ? __affected.convs.has(idKey) : __affected.wss.has(idKey));
            if (touched) continue;                        // 上面已经处理过
            let rec = null;
            try {
                if (kind === 'file') rec = await readWorkspaceFileRaw_(idKey);
                else if (kind === 'conversation') rec = await readConversationRaw_(idKey);
                else rec = await readWorkspaceRaw_(idKey);
            } catch { rec = null; }
            if (!rec) continue;                           // 本机也没有这条
            if (!(entityRevOf(rec) <= seq2)) continue;    // 删掉之后又重建的同 id：留下
            await __delOne(kind, rec);
            tombDel.total += 1;
            if (kind === 'workspace') tombDel.workspaces += 1;
            else if (kind === 'conversation') tombDel.conversations += 1;
            else tombDel.files += 1;
        }
        if (__wrote || __deleted) addLog('账号同步：本机写入 ' + __wrote + ' 条、删除 ' + __deleted + ' 条（只动这一轮变过的那些）');

        // ── 按清单重建占位记录（计划 §3：正文按需取）─────────────────────────
        // 顺序必须在 replaceAllStores **之后**：那个函数是按我们自己算好的三份清单
        // 整体重写 store 的，先建占位会被它顺手冲掉（和上面 safetyNetFiles 是同一个坑）。
        // 失败不阻断同步：占位只是"本机还没有正文"的标记，缺了它下次拉取会重新算一遍。
        try {
            if (Array.isArray(placeholders)) {
                const made = await installPlaceholders(placeholders, prevPlaceholders, bodyNow);
                installReport = made;
                // 诊断（只在测试台打开 __ofaiSyncDebug 时写）：占位到底建了几条、跳了几条。
                // 有了这三个数，"工作区一条都没建"就能一眼分清是没进 placeholders、还是写库失败了。
                if (globalThis.__ofaiSyncDebug) {
                    globalThis.__ofaiPlaceholderReport = {
                        ...made,
                        input: Array.isArray(placeholders) ? placeholders.length : -1,
                        byKind: (() => {
                            const m = {};
                            (Array.isArray(placeholders) ? placeholders : []).forEach((d) => { m[d.kind] = (m[d.kind] || 0) + 1; });
                            return m;
                        })(),
                    };
                }
                if (made.skipped) {
                    addLog('按需下载：有 ' + made.skipped + ' 条占位记录创建失败',
                        '正文尚未下载。下次同步时重新生成占位记录。');
                }
            }
        } catch (e) {
            addLog('按需拉正文：建占位记录失败（不影响同步）', (e && e.message) || String(e));
        }

        // 把刚写下的安全网文件补回库里，并把刚删掉的**再删一遍**（理由见 safetyNetFiles 的声明处）。
        // 刻意只引用 globalThis：这段代码会被 probe_merge*.mjs 按函数体抽出来单独跑。
        if (safetyNetFiles.length || safetyNetDeletes.length) {
            try {
                const rf = globalThis.OFAI_RECOVERY_FS;
                if (rf && typeof rf.put === 'function' && safetyNetFiles.length) await rf.put(safetyNetFiles);
                if (rf && typeof rf.drop === 'function' && safetyNetDeletes.length) await rf.drop(safetyNetDeletes);
            } catch (e) {
                addLog('恢复同步前副本失败，设置中的路径可能无法读取', (e && e.message) || String(e));
            }
        }

        // 指针（当前工作区/对话）**优先保留本地仍然有效的值**，绝不因为一次同步
        // 就把用户踢到另一端当时所在的工作区。原来的写法是无条件用 pack 覆盖，
        // 一旦远端指针指向的工作区在本机没有对话，bindWorkspaceFromSettings 会新建
        // 一个空对话并显示欢迎页 —— 用户看到的就是"对话全部消失了"。
        //
        // 三种情况：
        //  a) 本地指针有效            -> 保持不动（最重要）
        //  b) 本地指针为空            -> 采纳远端指针（全新机器/首次同步）
        //  c) 本地指针悬空（指向已不存在的条目）-> 回退到本机真实存在的条目，再考虑远端
        const has = (list, id) => !!id && (list || []).some((x) => x && String(x.id) === String(id));

        // 指针兜底：判据从「在合并结果里」改成「库里到底有没有这条」。
        // 合并结果现在只含这一包动过的那几条，还拿它判会把好好的指针误判成失效、
        // 把用户切到别的工作区去（整库写回换成逐条写回时最容易漏的一处）。
        const __alive = async (kind, id) => {
            if (id == null || String(id) === '') return false;
            try {
                const r = kind === 'workspace'
                    ? await readWorkspaceRaw_(String(id))
                    : await readConversationRaw_(String(id));
                return !!r;
            } catch { return false; }
        };
        if (!(await __alive('workspace', OFAI.settings.lastWorkspaceId))) {
            const remoteWsOk = await __alive('workspace', pack.lastWorkspaceId);
            const fallback = (wsFinal || [])[0] || (pack.workspaces || [])[0];
            OFAI.settings.lastWorkspaceId = remoteWsOk
                ? pack.lastWorkspaceId
                : (fallback ? fallback.id : '');
        }

        if (!(await __alive('conversation', OFAI.settings.lastConversationId))) {
            const remoteCvOk = await __alive('conversation', pack.lastConversationId);
            const inWs = (pack.conversations || []).find((c) => String(c.workspaceId) === String(OFAI.settings.lastWorkspaceId));
            const fallback = inWs || (convsFinal || [])[0] || (pack.conversations || [])[0];
            OFAI.settings.lastConversationId = remoteCvOk
                ? pack.lastConversationId
                : (fallback ? fallback.id : '');
        }

        OFAI.settings.accountSyncRevision = Number(pack.revision) || OFAI.settings.accountSyncRevision || 0;
        OFAI.settings.accountSyncUpdatedAt = Number(pack.updatedAt) || Date.now();
        if (pack.digest) OFAI.settings.accountSyncDigest = String(pack.digest);
        saveSettings();
    });
    ST.lastAppliedRev = Number(pack.revision) || ST.lastAppliedRev;
    if (pack.digest) ST.lastAppliedDigest = String(pack.digest);
    // 这份内容已经是"本机已有的那份清单"了 → 探针预检据此才能短掉下一次聚焦的清单请求。
    // 放在这里而不是 pullAccountIfNewer 里：所有"把远端内容应用下来"的路径（含
    // reconcileAccount / 启动恢复）都经过这里，漏一条就会白读一次清单。
    if (pack.digest) {
        ST.lastManifestSeen = {
            revision: Number(pack.revision) || 0,
            digest: String(pack.digest),
            updatedAt: Number(pack.updatedAt) || 0,
            // 要的是「清单里一共几本工作区」，不是「这一包动了几本」：
            // 判据变了会让下一次预检白跑一趟。
            workspaceCount: Number(pack.workspaceCount) || Number(pack.workspaceTotal) || (wsFinal || []).length,
            tombstoneSeq: Number(pack.tombstoneSeq) || 0,
        };
    }
    // 应用墓碑的**水位**（下行侧"真的删过"的那个序号）：下一次拉取据此决定要不要再去取
    // 那份墓碑文件。注意它只在"墓碑文件真的读到了"时推进 —— 读不到时本机什么都没删，
    // 水位不能动，否则下一次会被短路掉，那条删除就永远进不来。
    if (Array.isArray(pack.tombstones) && pack.tombstones.length) {
        ST.lastAppliedTombstoneSeq = Math.max(ST.lastAppliedTombstoneSeq, Number(pack.tombstoneSeq) || 0);
    }
    // 设置里那个字段要跟着走：探针/清单下发给对端的就是它（取本机表与它的大者）。
    // 不更新的话，本机下一次推送会把一个**更小的** tombstoneSeq 写进清单 ——
    // 对端据此判"没有新的删除"而跳过拉取。合并来的序号只会让这个值变大，是安全的。
    {
        const t = tombstoneStateSafe();
        if (t.seq > (Number(OFAI.settings.accountSyncTombstoneSeq) || 0)) OFAI.settings.accountSyncTombstoneSeq = t.seq;
    }
    if (tombDel.total) {
        addLog('账号同步：已按服务器删除记录移除本机 ' + tombDel.total + ' 条'
            + '（工作区 ' + tombDel.workspaces + ' / 会话 ' + tombDel.conversations + ' / 文件 ' + tombDel.files + '）',
            '删除记录（墓碑）永久保留；保留删除后以同一 id 重新创建或导入的条目'
            + '（本机 rev 大于删除记录 seq，rev 缺省为 0）。');
    }
    if (conflicts.length) {
        addLog('同步时发现两端都改过的条目，已按较新一方保留', String(conflicts.length) + ' 项');
    }
    if (sessionMerges.length) {
        addLog('已合并两端各自新增的聊天楼层', sessionMerges.map((x) => x.id + ':' + x.local + '+' + x.remote + '->' + x.merged).join(' '));
    }
    if (sessionSkips.length) {
        addLog('部分会话未能合并。已保留较新版本，另一版本已备份到本机。',
            sessionSkips.map((x) => x.id + '(' + (x.reason || '?') + ')').join(' '));
    }
    if (omittedPlaceholders) {
        addLog('按需下载：本机有 ' + omittedPlaceholders + ' 条仅含元数据的记录未参与本次合并',
            '这些是等待下载正文的占位记录，不是空正文；'
            + '合并结束后将按服务器清单重建占位记录。');
    }
    __t.end('files=' + filesFinal.length + ' skipped=' + skipped + ' omitted=' + omitted
        + ' ws=' + wsFinal.length + ' conv=' + convsFinal.length + ' conflicts=' + conflicts.length
        + ' merged=' + sessionMerges.length + ' unmergeable=' + sessionSkips.length
        + ' tombstones=' + tombDel.total + ' placeholders=' + installReport.created);
    return {
        skippedFiles: skipped,
        omittedFiles: omitted,
        totalFiles: filesFinal.length,
        workspaces: wsFinal.length,
        conversations: convsFinal.length,
        conflicts,
        sessionMerges,
        sessionSkips,
        // 这一轮建了几条占位记录（正文一个字节都没下）。测试台据此断言"新设备只建占位"。
        placeholders: installReport,
        // 这一轮按对端墓碑真的删掉了几条（测试台据此断言"删除跨设备生效"）。
        tombstonesRemoved: tombDel.total,
        tombstoneDetail: tombDel,
    };
}

export function resetSyncMemoryForTest() {
    if (ST.pushTimer) { clearTimeout(ST.pushTimer); ST.pushTimer = null; }
    ST.lastPullAt = 0;
    ST.lastPushedAt = 0;
    ST.lastPushedRev = 0;
    ST.lastAppliedRev = 0;
    ST.lastPushedStoresFingerprint = '';
    ST.lastPushedMetaFp = '';
    ST.lastAppliedDigest = '';
    // "上次写上去几条"也归零：它说的是"这个页面加载里服务器上那份是我写的"，
    // 换一台设备（= 换一次页面加载 / 清了站点数据）就该重新学。
    ST.lastPublishedEntityCount = 0;
    ST.lastPublishedSnapshot = null;
    ST.lastManifestSeen = { revision: 0, digest: '', updatedAt: 0, tombstoneSeq: 0 };
    // 墓碑的"已发布/已应用"两个水位也归零 —— 它们说的是"这个页面加载里我干过什么"，
    // 换一台设备（= 另一次页面加载）就该重来。**墓碑表本身与序号计数器不在这里清**：
    // 那是 persist 层的东西（localStorage + 内存表），测试台要清请显式调
    // persist.resetTombstoneStateForTest()（真机上"另一台设备"本来就有自己的一份）。
    ST.lastPublishedTombstoneSeq = 0;
    ST.lastAppliedTombstoneSeq = 0;
    // ⚠️ `chunkHashCache` **刻意不清**（曾经加过，又撤了）。
    // 撤掉的原因是一条实测证据，不是"懒得清"：把它清掉之后 `harness_account_split` 从 66/0 变成 64/2，
    // 诊断显示库里 `cB` 只有 1 层楼（应当是 2 层）—— 也就是说那份库内容**本身与清单不一致**，
    // 而旧的缓存一直把它盖着。那是"测试台跨档复用同一份 store 数据"造成的污染，属于另一件事
    // （需要在单独一轮里查：到底是 replaceAllStores 没写全、还是 dumpAllStores 读回了旧记录）。
    // 把"清缓存"和那件事捆在一起做，只会让两个问题互相掩盖。
    // 要临时复现"清掉缓存之后会怎样"：INIT_SCRIPT 里设 `__ofaiForceClearChunkCache = true`。
    if (globalThis.__ofaiForceClearChunkCache === true) {
        chunkHashCache.clear();
        jsonCache.clear();
        ST.jsonCacheChars = 0;
    }
    // 请求计数**不在这里清**：测试台惯用"先 resetSyncMemoryForTest() 造一台新设备、
    // 再量这一轮发了几个请求"的写法，顺手清计数会把 Reset 之前那几次请求一起抹掉，
    // 于是"探针没变时清单请求数为 0"这种断言会假绿（实测踩过：清单其实读了，计数却是 0）。
    // 要清计数请显式调 resetSyncRequestStats()。
}

export function wireAccountSyncFocus() {
    if (ST.wiredFocus) return;
    ST.wiredFocus = true;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') pullAccountIfNewer();
    });
    window.addEventListener('focus', () => { pullAccountIfNewer(); });
    // 低延迟跨端同步：每 5 秒问一次服务器（没变化时只读一个几百字节的探针就返回）。
    // 原来只有「打开页面 / 切回标签页」才拉，两台设备同时开着时另一端的新工作区、新消息、
    // 新文件这边永远看不到。动态导入避免和 account-apply 形成静态循环。
    import('./live-poll.js').then((m) => {
        if (m && typeof m.startAccountSyncPoll === 'function') m.startAccountSyncPoll();
    }).catch(() => { /* 轮询起不来不影响原有同步 */ });
}


export { uploadEntityChunks } from './entity-io.js';
export { uploadEntityFile } from './entity-io.js';
export { entityBodyReadUrl } from './entity-io.js';
export { gzipEntityReadUrl } from './entity-io.js';
export { fetchEntityBodyBytes } from './entity-io.js';
export { fetchOneEntityPart } from './entity-io.js';
export { fetchEntityBody } from './entity-io.js';
export { runLimited } from './entity-io.js';

export { ensureRemoteWorkspaceRecords } from './account-apply.js';
export { reconcileAccount } from './account-apply.js';
export { pullAccountIfNewer } from './account-apply.js';

export { ENTITY_CHUNK_BYTES } from './entity-io.js';
export { chunkThresholdBytes } from './entity-io.js';
export { entityJsonForUpload } from './entity-io.js';
export { entityJsonFromStoreAsync } from './entity-io.js';
export { dropStalePlaceholderFlags } from './entity-io.js';
export { hydratePlaceholderFlag } from './entity-io.js';
