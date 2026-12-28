// 推送调度 / 手动同步闸 / 自动同步判定 / 备份管理 / 自检 / 实体 key 与差分
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { mergeById } from './entity-index.js';
import { entitiesFromMetaAndDirty } from './entity-index.js';
import { localEntityIndex } from './entity-index.js';
import { unionRemoteEntityEntries } from './entity-index.js';
import { backupServerPath } from './maintenance.js';
import { headFirstOk } from './maintenance.js';
import { deleteRemoteFile } from './maintenance.js';
import { remoteBackupInfo } from './maintenance.js';
import { deleteAccountBackup } from './maintenance.js';
import { selfCheckAccountSync } from './maintenance.js';
import { getCtx, OFAI, isUserBusy } from '../src/state.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { perfStart } from '../src/perf.js';
import { addLog } from '../ui/log.js';
import { timeIt } from '../src/perf.js';
import { gzipIfWorthIt, gunzipBytesIfNeeded, isGzipName, withGzipName, withoutGzipName, GZIP_MIN_BYTES } from '../src/gzip.js';
import * as sessionMerge from '../src/merge-session.js';
import { normalizeTitleSource } from '../src/conversation-meta.js';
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

import { ST, MANIFEST_FILE, digestShort, isMachineLocalPath, isMachineLocalFileKey, SHORT_READ_TIMEOUT_MS, readAbortSignal, ENTITY_PREFIX, deviceSyncEnabledRaw, writeDeviceSyncEnabled, RETRY_AFTER_MAX_ATTEMPTS, retryStats, syncRetryDisabled, retryBudgetMs, retryCapMs, retryBaseMs, backoffSleep, syncInProgressOf, noteSyncInProgress, pendingUploadInfo, setSyncStatus, accountSyncEnabled, requestHeaders, fileToWire, packDigestFromStores } from './base.js';
import { chainOfRecord, packChain } from './chain.js';
import { manifestUrls, hashOne, convHashKey, fileHashKey, cachedJson, cachedJsonAsync, buildManifest, pushShrinkVerdict, entityUploadBytes, entityWorkspaceTitle, entityConversationTitle, entityFilePathTitle, entityWorkspaceIdOf, fileWorkspaceIdField, packEntitiesFromPack, manifestHasMoreThanLocal } from './wire.js';
import { fetchManifest, fetchRemoteEntityIndex, verifyUrl, pullEntityPack, pushAccountPack, flushAccountPushNow, AUTO_SYNC_MAX_BYTES } from './sync.js';
import { fetchEntityBodyBytes, entityJsonForUpload, applyPackToStores } from './apply.js';

export async function withManualSync(fn) {
    ST.manualSyncDepth += 1;
    try { return await fn(); } finally { ST.manualSyncDepth -= 1; }
}

// 库大小的备忘：`{at, bytes}`。同步成功时会写一次真值（那时候本来就知道总字节数），
// 平时读数有 5 分钟保鲜期 —— 没必要每次聚焦都重新量一遍。
export const LIB_BYTES_KEY = 'ofai:acct-lib-bytes';
export function readLibBytesMemo() {
    try {
        const raw = localStorage.getItem(LIB_BYTES_KEY);
        const o = raw ? JSON.parse(raw) : null;
        return o && Number.isFinite(Number(o.bytes)) ? o : null;
    } catch { return null; }
}
/** 记下这份库的正文总字符数（推送成功时调；平时由量库那一步写）。 */
export function rememberLibraryBytes(bytes) {
    try { localStorage.setItem(LIB_BYTES_KEY, JSON.stringify({ at: Date.now(), bytes: Math.max(0, Number(bytes) || 0) })); } catch { /* 存不下不影响判断 */ }
}

/**
 * 量一下本机这份库有多大正文 —— **分批读、读完就丢**，而且一超上限就停。
 *
 * 为什么不用 `navigator.storage.estimate()`：酒馆多数是 http://内网IP:端口 打开的，
 * 那是**非安全上下文**，`navigator.storage` 根本不存在（实测返回 undefined），
 * 于是那道闸永远判"库很小"，等于没有。
 * 为什么不用 `dumpAllStores()`：那正是要避开的做法（整库同时在内存里）。
 */
export async function measureLibraryBytes({ capBytes = AUTO_SYNC_MAX_BYTES } = {}) {
    const memo = readLibBytesMemo();
    if (memo && (Date.now() - Number(memo.at || 0)) < 5 * 60000) return { bytes: Number(memo.bytes) || 0, measured: false };
    const persist = await import('../src/persist.js');
    let total = 0;
    let capped = false;
    for (const name of ['conversations', 'files', 'workspaces']) {
        if (capped) break;
        // eslint-disable-next-line no-await-in-loop
        await persist.scanStoreBatched(name, async (batch) => {
            for (const rec of batch) {
                if (capped) return;
                let n = 0;
                try { n = JSON.stringify(rec).length; } catch { n = Number(rec && rec.size) || 0; }
                total += n;
                if (total > capBytes) capped = true;
            }
        }, 3);
    }
    rememberLibraryBytes(total);
    return { bytes: total, measured: true, capped };
}

export async function autoSyncMemoryVerdict() {
    if (ST.manualSyncDepth > 0) return { blocked: false, usageMB: 0, text: '' };
    // ⚠️ 这里**曾经**有一条"用户勾了『库再大也自动备份』就无条件放行"的分支，2026-11-29 删掉。
    // 它在真实设备上造成的后果是：放行 → 按需路径没走通 → 落到整库 `getAll()`（255 MB）
    // → 渲染进程直接 Out of Memory，页面再也打不开（连清理工具都进不去）。
    // 教训：闸保护的不是"要不要传"，而是"要不要把整库同时放进内存"。这个决定不能交给一个开关，
    // 因为用户勾它的时候想的是"让我的内容传上去"，没人会想到它等于"把 255 MB 读进内存"。
    // 现在出路的安排是：按需路径照常传（不受闸影响）；按需路径没走通就先补 syncMeta 再试，
    // 补不上就本轮跳过并如实说原因 —— 永远不会再出现整库 dump。
    if (ST.autoVerdictCache && (Date.now() - ST.autoVerdictCache.at) < 60000) return ST.autoVerdictCache.verdict;
    let bytes = 0;
    let capped = false;
    try {
        const m = await measureLibraryBytes();
        bytes = m.bytes;
        capped = !!m.capped;
    } catch { bytes = 0; }
    const usageMB = Math.round(bytes / 1048576);
    const blocked = bytes > AUTO_SYNC_MAX_BYTES;
    const capMB = Math.round(AUTO_SYNC_MAX_BYTES / 1048576);
    // 口径：`measureLibraryBytes` **量到上限就停**，所以超限时那个数只是下界，
    // 必须在文案里说"至少"，不能让用户以为库刚好 96 MB（旧文案就是这么写的）。
    const sizeText = (capped || blocked ? '至少 ' : '') + usageMB + ' MB';
    const verdict = blocked
        ? {
            blocked: true,
            usageMB,
            capped,
            text: '自动备份暂停中：本机这份库' + sizeText + '，超过自动档上限 ' + capMB + ' MB。'
                + '自动备份已暂停，避免全量处理耗尽浏览器内存。'
                + '要备份就点「立即同步」。'
                + '（新版的按需同步不受这条限制：它只装目录项、点开才取正文。）',
        }
        : { blocked: false, usageMB, capped, text: '' };
    ST.autoVerdictCache = { at: Date.now(), verdict };
    return verdict;
}

export function noteAutoSyncPaused(verdict) {
    if (ST.autoPausedNoted) return;
    ST.autoPausedNoted = true;
    addLog('自动备份已暂停：本机数据超出自动备份上限',
        '本机库约 ' + verdict.usageMB + ' MB，自动备份上限为 96 MB。这不是报错，你的数据一个字节都没动：'
        + '点击「立即同步」手动备份。'
        + '自动备份暂停期间，改动仍保存在本机。');
}

/** 强制推一次，不等防抖定时器。打开备份开关 / 手动点"立即同步"时用。 */
export function pushAccountPackNow() {
    if (!accountSyncEnabled()) return ST.pushChain;
    if (ST.pushTimer) { clearTimeout(ST.pushTimer); ST.pushTimer = null; }
    ST.pushChain = ST.pushChain.then(() => withManualSync(() => pushAccountPack())).catch((e) => {
        console.warn('[酒保] 账号备份失败', e);
        setSyncStatus('err', e.message || e);
    });
    return ST.pushChain;
}

/**
 * 打开/关闭服务端备份。
 *
 * 注意这个值存在 OFAI.settings 里，而 OFAI.settings 是**酒馆账号级**的（服务端 settings.json），
 * 所以各端拿到的是同一个值：一端关掉，另一端刷新后也会关，做不成"一台开一台关"。
 * 打开时立刻推一次，别等用户下一次改动才见到备份。
 */
/**
 * 打开/关闭**这台设备**的备份开关（计划 §5）。
 *
 * 用户的四条要求（原话口径）：
 *   ① 这是**按设备**的 —— 所以写 localStorage，不写酒馆账号设置。
 *   ② **关掉时先把服务器上的全部内容拉下来**（"关掉备份"的语义是"以后不再自动传"，
 *      不是"把还没取回来的内容留在服务器上不管"）。
 *   ③ 服务器上**确实没有备份**时：如实告诉用户，**本机一个字节都不动**。
 *   ④ **重新打开时先推后拉**，任何情况下**不删本机内容**。
 *
 * 返回 `{ ok, enabled, pulled?, pushed?, reason?, error? }` —— 调用方（界面）按它如实显示，
 * 不许把"没拉成"说成"拉好了"。
 */
/** Strict read for mode changes: unavailable is never equivalent to empty. */
export async function pullForSyncModeChange() {
    const manifest = await fetchManifest();
    if (ST.manifestReadFailed) throw new Error('服务器清单读取失败，开关保持原状');
    const entities = manifest && manifestEntityList(manifest);
    if (entities) {
        const pulled = await pullEntityPack({ manifest, entities, url: OFAI.settings.accountSyncManifestUrl });
        if (!pulled || pulled.error || !pulled.pack) throw new Error('服务器内容没有完整取回');
        return { ...pulled, expected: entities };
    }
    // 没有逐条实体索引 = 服务器上没有我们的备份。
    // ⚠️ 只有"清单明确是 404"才允许得出这个结论：读失败在上面已经抛错了（ST.manifestReadFailed），
    // 绝不能再退化成"去猜某个文件在不在"——那样会把一次读失败说成"服务器上没有"。
    if (manifest) throw new Error('服务器清单没有条目索引，无法确认备份内容，开关保持原状');
    return { pack: null, placeholders: [], expected: [], empty: true };
}

/** Materialize every placeholder and verify committed records before going offline. */
export async function prepareSyncModeSnapshot(goingOffline = true) {
    // 只有"关闭同步=转为离线"才要求本机数据库：开启同步正是本机存不住时（无痕模式）的补救手段。
    if (goingOffline && !OFAI.idbAvailable) throw new Error('本机数据库不可用，无法保证离线保存，开关保持原状');
    if (OFAI.isGenerating || (OFAI.workers || []).some((w) => w && w.status === 'running')) {
        throw new Error('本轮生成结束后可切换同步模式');
    }
    if (OFAI.currentConversationId && OFAI.idbAvailable) {
        const saved = await persistSession();
        if (!saved || saved.ok !== true) throw new Error('当前会话尚未成功落盘，开关保持原状');
    }
    const pulled = await pullForSyncModeChange();
    if (pulled.pack) {
        // A mode change is not a deletion operation. Preserve local-only/offline work,
        // and never fetch/apply remote tombstones from this transition path.
        await applyPackToStores({ ...pulled.pack, tombstones: [] }, pulled.placeholders);
    }
    // 开启同步：服务器仍持有正文，占位记录按需再取即可，不必整库下载。
    if (!goingOffline) return { pulled: !!pulled.pack, empty: !!pulled.empty };
    const persist = await import('../src/persist.js');
    // 关同步之前必须把占位记录的正文全部取回来 —— 否则关掉之后，服务器上那份在本机
    // 就没有副本了。这里原来读两遍整库（一遍找占位、一遍复核），两次都能用键级数据答：
    //   哪几条是占位 → 占位键级表（localStorage）+ 内存占位表；
    //   还剩没剩     → 同上（取回正文后 forgetPlaceholder 会把它们摘掉）。
    // 整库读的代价见 apply.js 顶部那段（536 MB × 3 遍 → 渲染进程 OOM）。
    const phListNow = () => {
        const m = new Map();
        const push = (kind, id) => { if (kind && id) m.set(kind + '|' + id, { kind, id }); };
        try {
            (persist.placeholderIds ? persist.placeholderIds() : []).forEach((k) => {
                const at = String(k).indexOf('|');
                if (at > 0) push(String(k).slice(0, at), String(k).slice(at + 1));
            });
        } catch { /* 内存表坏了还有落盘那张 */ }
        try {
            const tbl = persist.placeholderDigestTable ? persist.placeholderDigestTable() : new Map();
            tbl.forEach((v, k) => {
                const at = String(k).indexOf('|');
                if (at > 0) push(String(k).slice(0, at), String(k).slice(at + 1));
            });
        } catch { /* 落盘表读不出来就只靠内存表 */ }
        return [...m.values()];
    };
    const phFirst = phListNow();
    for (const one of phFirst) {
        try {
            // eslint-disable-next-line no-await-in-loop
            await timeIt('ensureBody:auto', () => persist.ensureEntityBody(one.kind, one.id));
        } catch (e) {
            addLog('关闭同步：有一条正文没取下来', one.kind + ' ' + one.id + '：' + ((e && e.message) || e));
        }
    }
    const phLeft = phListNow();
    if (phLeft.length) {
        throw new Error('仍有未下载的正文，开关保持原状（' + phLeft.length + ' 条）');
    }
    const keysNow = await persist.dumpStoreKeys();
    const keys = new Set();
    (keysNow.workspaceIds || []).forEach((id) => keys.add('workspace|' + String(id)));
    (keysNow.conversationIds || []).forEach((id) => keys.add('conversation|' + String(id)));
    (keysNow.fileKeys || []).forEach((k) => keys.add('file|' + String(k)));
    const expected = pulled.expected || (pulled.pack ? [
        ...(pulled.pack.workspaces || []).map((r) => ({ kind: 'workspace', id: r.id })),
        ...(pulled.pack.conversations || []).map((r) => ({ kind: 'conversation', id: r.id })),
        ...(pulled.pack.files || []).map((r) => ({ kind: 'file', id: fileEntityKey(r.workspaceId, r.path) })),
    ] : []);
    if (expected.some((e) => !keys.has(e.kind + '|' + entityIdentity(e)))) {
        throw new Error('本机落盘条目不完整，开关保持原状');
    }
    return { pulled: !!pulled.pack, empty: !!pulled.empty };
}

/** Mode switches commit only after a complete durable local snapshot is available. */
export async function setAccountSyncEnabled(on) {
    const next = !!on;
    const had = deviceSyncEnabledRaw();
    if (ST.syncModeTransition) return { ok: false, enabled: had, error: '正在切换同步模式' };
    ST.syncModeTransition = true;
    if (ST.pushTimer) { clearTimeout(ST.pushTimer); ST.pushTimer = null; }
    let pulled;
    try {
        // Let this tab's already-enqueued push finish; no new automatic push may start.
        await ST.pushChain;
        setSyncStatus('pull', next ? '正在下载服务器备份并保留本机改动…' : '正在下载并核对离线副本，同步暂未关闭…');
        pulled = await withPersistMute(() => prepareSyncModeSnapshot(!next));
        if (!writeDeviceSyncEnabled(next)) throw new Error('本机开关保存失败，开关保持原状');
    } catch (e) {
        setSyncStatus('err', '同步模式未改变：' + ((e && e.message) || String(e)));
        return { ok: false, enabled: had, error: (e && e.message) || String(e) };
    } finally {
        ST.syncModeTransition = false;
    }
    if (!next) {
        setSyncStatus('idle', pulled.empty ? '已关闭同步：服务器无备份，本机副本已校验' : '同步已关闭：全部正文已保存到本机，可离线使用');
        // ── 设计 §2.1 写死的那一条：从"服务器权威（开）"切到"本机权威（关）"时 ──────────
        // 待上传队列里还没传上去的东西在服务器上**不存在**，本机就是唯一副本，
        // 数据性质从"可重建的缓存"变成"孤立的资产"。所以必须当场报出来。
        // 原来这里只说"全部正文已保存到本机"—— 听起来像"都已经备份好了"，正好说反。
        // 不 await：数这个数要读一次服务器清单，不能让它挡住"关开关"这个动作。
        // 数不出来时**不改文案**，绝不拿 0 冒充"都传上去了"。
        void (async () => {
            try {
                const info = await pendingUploadInfo();
                if (!info || info.known !== true) return;
                const n = Number(info.count) || 0;
                if (n <= 0) return;
                setSyncStatus('idle', '同步已关闭：其中 ' + n + ' 条**只在本机**（服务器上没有任何副本），'
                    + '清浏览器数据就真的没了；要备份就在设置里重新打开服务器备份。');
            } catch { /* 数不出来就不改文案 */ }
        })();
        return { ok: true, enabled: false, pulled, reason: pulled.empty ? 'remote-empty-local-untouched' : 'offline-snapshot-complete' };
    }
    // Still a merge-based bridge, not server-authoritative storage. Only publish
    // after the remote view is known and local-only edits have been preserved.
    try {
        // ⚠️ 这一次推送必须走**手动档**（withManualSync），不能是普通 pushAccountPack。
        // 原因：普通档受 AUTO_SYNC_MAX_BYTES（96 MB）那道内存闸约束，库一大就整段跳过，
        // 而"用户亲手点开备份开关"正是在承担这一次的内存峰值（见那句闸注释）。
        // 原来的写法没包这一层 → 库超限时会出现**开关显示已开启、实际上一条都没传上去**
        // 的假象：本机攒着几百条"仅存于本机"，界面上却只有一句"已开启"。
        const pushed = await withManualSync(() => pushAccountPack());
        if (pushed && (pushed.error || pushed.ok === false)) {
            return { ok: false, enabled: true, pulled, pushed, error: '同步已开启，但上传尚未成功；本机改动保留' };
        }
        return { ok: true, enabled: true, pulled, pushed };
    } catch (e) {
        setSyncStatus('err', '同步已开启，但上传失败；本机改动保留');
        return { ok: false, enabled: true, pulled, error: (e && e.message) || String(e) };
    }
}

// 切到后台/冻结前立刻推送（详见 bg-keepalive.js 顶部的说明）
onBgHide(flushAccountPushNow);

// ── 服务端备份的体检与删除 ──────────────────────────────────────────────
// 服务器要求删除路径必须落在 user/files 目录下，所以这里只取 URL 里 files/ 之后的部分，
// 自己拼成 user/files/<名字> —— 不信任设置里可能存在的任何绝对路径。
export const ENTITY_KIND_LETTER = { workspace: 'w', conversation: 'c', file: 'f' };
export const FILE_KEY_SEP = '\u0000';

/** 文件实体的身份键：`workspaceId\u0000path`。和清单里旧 chunks.files 的键是同一套。 */
export function fileEntityKey(workspaceId, path) {
    return String(workspaceId) + FILE_KEY_SEP + String(path);
}

/** 一个实体在清单里的身份键（kind + id），只用于清单内部比对。 */
export function entityKey(kind, id) {
    return String(kind) + '|' + String(id);
}

/** 安全名字段：只留 [A-Za-z0-9_-]，空的话给个兜底。 */
export function safeSegment(s, max = 48) {
    const out = String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+/, '');
    return (out || 'x').slice(0, max);
}

/**
 * 算一个实体的远端文件名。
 * 形状：ofai-acct-<w|c|f>-<可读id>-<24位哈希>.json
 *   - 可读那一段只是为了人肉排查（在 user/files 目录里一眼能认出来）；
 *   - 24 位哈希把"不同 id 归一化后撞名"的概率压到可以忽略
 *     （16 位是身份键哈希、8 位是 id 哈希，两个不同信息源）。
 *
 * `name` 这个参数是**老清单兼容**留下的：新版不再往索引里写 `name`（它恒等于 `id`），
 * 但老清单里两条都在、而且形状上 `name` 可能才是那个"有信息"的字段。所以这里保留
 * "id 为空时退回 name"的旧行为 —— 老清单读进来仍然能算出同一个文件名，不会因为
 * 我们停了写 name 就读不懂旧数据（读侧兼容是硬要求）。
 */
export function entityFileName(kind, id, name, contentDigest) {
    const ident = (id === undefined || id === null) ? name : id;
    // 内容寻址：正文的摘要接在名字最后。同一条的不同版本于是落成**不同文件**，
    // 两台设备同时改同一条会各写各的，谁都覆盖不掉谁。
    // 没有摘要（占位记录、还没算过）就退回旧名字 —— 读侧两种都认。
    const ctag = contentDigest ? ('-' + String(contentDigest).slice(0, 12)) : '';
    return ENTITY_PREFIX
        + (ENTITY_KIND_LETTER[kind] || 'x')
        + '-' + safeSegment(ident, 40)
        + '-' + digestShort(hashOne(String(kind) + '|' + String(ident)))
        + digestShort(hashOne(String(ident))).slice(0, 8)
        + ctag
        + '.json';
}

/**
 * 一个实体的规范化正文（要上传的字节就是它的 UTF-8 编码）。
 * 哈希和上传用的是同一个串，所以清单里的 digest 说的就是"这个文件的正文指纹"。
 */
export function entityJson(kind, rec) {
    if (kind === 'workspace') {
        return JSON.stringify({
            id: rec.id,
            name: rec.name,
            createdAt: rec.createdAt || 0,
            updatedAt: rec.updatedAt || 0,
        });
    }
    if (kind === 'conversation') {
        const wire = {
            id: rec.id,
            workspaceId: rec.workspaceId,
            title: rec.title,
        };
        // 自动/模型/人工起过的名字必须把“这个名字是有意保留的”一起带到另一端；
        // 否则对端下一次普通存盘会把它当老记录，用第一楼前36字盖回去。
        // 只有存在合法来源时才写这个键，老记录/默认名的旧线格式保持不变。
        const titleSource = normalizeTitleSource(rec.titleSource);
        if (titleSource) wire.titleSource = titleSource;
        return JSON.stringify({
            ...wire,
            createdAt: rec.createdAt || 0,
            updatedAt: rec.updatedAt || 0,
            session: rec.session || null,
        });
    }
    // 文件实体：正文单独存，元数据也在同一个文件里（少一次请求即可还原一条记录）。
    // contentOmitted 是"本轮没拿到正文"的标记，**它不参与 digest** ——
    // 内容是空的那种 wire 项在另一端会被当成"缺失"，所以绝不能因为丢了正文
    // 就让两端算出同一个 digest（那样对端会跳过拉取，等于静默丢文件）。
    return JSON.stringify({
        id: rec.id,
        workspaceId: rec.workspaceId,
        path: rec.path,
        mime: rec.mime,
        size: Number(rec.size) || 0,
        createdAt: rec.createdAt || 0,
        updatedAt: rec.updatedAt || 0,
        text: typeof rec.text === 'string' ? rec.text : null,
        base64: typeof rec.base64 === 'string' ? rec.base64 : null,
        contentOmitted: rec.contentOmitted === true ? true : undefined,
    });
}

/** 某个实体的本地内容指纹 + 它的正文（同一个串，上传时直接复用，不重新 stringify）。 */
export function cachedEntityJson(kind, rec, cacheKey) {
    return cachedJson(cacheKey, () => entityJson(kind, rec));
}

export async function cachedEntityJsonAsync(kind, rec, cacheKey) {
    return cachedJsonAsync(cacheKey, () => entityJson(kind, rec));
}

/**
 * 本地 index：每个实体一条 { kind, id, title, workspaceId, digest, size, updatedAt, path }。
 * 只读元数据 + 哈希（哈希走缓存），**不做 base64 编码** —— 所以它比"整包"便宜得多。
 *
 * 形状与 packEntitiesFromPack() 逐字段对齐（两条路径必须能互算出同一个 digest，
 * 也必须能互认彼此的条目）。`name` 字段这一轮去掉了：它恒等于 `id`，纯冗余。
 *
 * 机器内部文件（`ws/.ofai/conflicts/**`、`ws/.ofai/settings/conv-scroll.json`）
 * 在这里被排除 —— 这是**两个方向共用的唯一入口**：推送侧的实体集就是它算出来的，
 * 所以"不推它们"是在这里生效的；拉取侧靠按路径判（见 manifestEntityList 的注释）。
 *
 * 参数 withFileBodies：文件是不是需要先读一遍 blob。就算传 false，**带 blob 的记录也一定会被
 * 转成 wire 形状再哈希** —— 这一点是必须的：同一个文件，"从 stores 算"和"从 pack（wire）算"
 * 必须得到同一个 digest，否则每次推送都会认为"全都变了"，拆分出来的增量就白做了（实测踩过：
 * stores 记录里 text 是 null、wire 项里 text 是正文，两边 digest 不同）。
 *
 * 导出是给测试台用的：它要断言这两条路径算出来的 digest 完全一致。
 */

// ── 实体路径修正表 ────────────────────────────────────────────────────────────
// 只为一件事存在：治好"清单指着服务器上一个不存在的文件"这种**历史损坏**。
//
// 成因（真机实测）：旧版本每次推送都把实体路径无条件重算成 `.json`，而大正文上传时
// 用的名字是 `.json.gz`、那个 `.json` **从来没被创建过**。于是清单里留下 2 条指向虚空
// 的条目 —— 后果不是"少一条"，而是**新设备整轮拉取永久失败**：pullEntityPack 里
// "有实体没拉到就整轮抛错、下一轮再试"（那是刻意的，避免把残缺 pack 应用下去），
// 那 2 条 404 会让这一轮永远失败，新设备一台都恢复不出来。
//
// 治法（见 fetchEntityBodyBytes 与 localEntityIndex）：读到 404 就补一次 `.gz`；
// 补上了就把"这条实体的正文实际叫什么名字"记在这里，下一次写清单时改正过来。
// 修正一旦被远端清单确认（remotePathOf 与它一致）**立刻删掉** —— 它不是长期状态，
// 只是"还没写回清单"那几轮的临时便签。
export const PATH_FIX_MAX = 100;
/** 当前记着的修正（键是 entityKeyOf()：`kind|id`）。导出给测试台断言用。 */
export function entityPathFixMap() {
    const m = OFAI.settings && OFAI.settings.accountSyncPathFix;
    return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
}
export function writeEntityPathFixMap(next) {
    try {
        if (Object.keys(next).length) OFAI.settings.accountSyncPathFix = next;
        else delete OFAI.settings.accountSyncPathFix;
        saveSettings();
    } catch { /* 存不下只影响"下次同步须再次收到 404 才能确认"，不影响这一轮读到的正文 */ }
}
export function rememberEntityPathFix(key, path) {
    if (!key || !path) return;
    const cur = { ...entityPathFixMap() };
    if (cur[key] === path) return;
    cur[key] = path;
    const keys = Object.keys(cur);
    // 上限存在的理由：这张表只该有几条。涨到上百条说明别的地方出了问题，
    // 那时丢掉最老的几条（下次读到 404 会重新记上），好过让它无限长。
    if (keys.length > PATH_FIX_MAX) {
        for (const k of keys) { if (k !== key) { delete cur[k]; break; } }
    }
    writeEntityPathFixMap(cur);
}
export function clearEntityPathFix(key) {
    const cur = { ...entityPathFixMap() };
    if (!(key in cur)) return;
    delete cur[key];
    writeEntityPathFixMap(cur);
}

export const KIND_OF_META = { conv: 'conversation', file: 'file', ws: 'workspace' };

export function unionWouldCoverRemote(localList, remoteEntities) {
    const remoteKeys = new Set((remoteEntities || []).map((e) => entityKeyOf(e)));
    if (!remoteKeys.size) return true;                 // 服务器清单是空的：没什么可覆盖的
    const localKeys = new Set((localList || []).map((e) => entityKeyOf(e)));
    let covered = 0;
    remoteKeys.forEach((k) => { if (localKeys.has(k)) covered++; });
    return !pushShrinkVerdict(covered, remoteKeys.size, remoteKeys.size - covered).refuse;
}

/**
 * 实体条目的身份键（只用于清单内部比对）：kind + id。
 *
 * `name` 参与进来纯粹是**老清单兼容**：新版索引不再写 name（它等于 id，见 localEntityIndex），
 * 但老清单里 name 可能在、id 也可能被省略。所以身份键取"id 优先、为空退回 name"，
 * 两种形状都能算出一个稳定的键 —— 否则老清单读进来会因为 id 缺失被整体丢掉。
 */
export function entityIdentity(e) {
    if (!e) return '';
    if (e.id !== undefined && e.id !== null && e.id !== '') return String(e.id);
    return String(e.name == null ? '' : e.name);
}

export function entityKeyOf(e) {
    return entityKey(e && e.kind, entityIdentity(e));
}

/** digest 不同的实体（含义上就是"这一端多出来的 / 变过的"）。 */
export function entityDiff(localList, remoteList) {
    const remote = new Map();
    (remoteList || []).forEach((r) => {
        if (r && r.kind && (r.id != null || r.name != null)) remote.set(entityKeyOf(r), r);
    });
    const out = [];
    for (const l of (localList || [])) {
        const r = remote.get(entityKeyOf(l));
        if (!r || String(r.digest || '') !== String(l.digest || '')) out.push(l);
    }
    return out;
}

/**
 * 推送侧"这条要不要传"：digest 不同**或清单里记的 size 跟本机不一致**。
 *
 * 为什么 size 也要算进去：老版本写进清单的 size 是错的（工作区/会话填 0、文件填的是**明文**
 * 长度而不是上传后实体的长度），于是服务器上那份清单的"占用合计"严重偏小
 * （真机实测：只有 8.53MB，而实体真实合计约 79MB）。光比 digest 永远修不掉这些陈旧数字 ——
 * 内容没变、digest 就不会变，那一条永远不会被重传。
 *
 * 为什么不会死循环：size 是**由内容决定的确定值**（本地这条 >= 远端那条就说明远端记的偏小/过期），
 * 重传一次之后远端就记上了正确值，下一轮就一致了；而内容真变了时 digest 本来就会变。
 *
 * 老清单兼容：远端那条的 id 缺失时按 name 认（见 entityIdentity）—— 于是"老形状的记录"
 * 不会被误判成"本机多出来的"而**全量重传**（这正是这一轮必须守住的不回归）。
 */
export function entityNeedsUpload(localList, remoteIndexList) {
    const remote = new Map();
    (remoteIndexList || []).forEach((r) => {
        if (r && r.kind && (r.id != null || r.name != null)) remote.set(entityKeyOf(r), r);
    });
    const out = [];
    for (const l of (localList || [])) {
        // 占位记录（正文还没取回来）**一律不上行**：这是任务书失败模式 B 的最后一道闸。
        // 上面的 localEntityIndex 默认已经不收它们了，这里再判一次是因为"这条实体被挡在上行
        // 之外"这件事比"少传一条"重要得多 —— 判据就在记录自己身上（bodyMissing），不靠调用点。
        if (l && l.bodyMissing === true && !globalThis.__ofaiAllowPlaceholderUpload) continue;
        const r = remote.get(entityKeyOf(l));
        if (!r) { out.push(l); continue; }
        if (String(r.digest || '') !== String(l.digest || '')) { out.push(l); continue; }
        if (Number(l.size) > Number(r.size) || Number(l.size) < 0) out.push(l);
    }
    return out;
}

/**
 * 实体表的**顺序无关**总指纹：(种类|id|digest) 排序后哈希。
 *
 * 用途：自检时要能给出"两边这份列表是不是同一份"的**单一数字** ——
 * 两边各自算一次再比，比逐个字段念一遍更让人信得过（用户要的就是"判据"）。
 */
export function entityListDigest(list) {
    const parts = (list || [])
        .map((e) => String(e.kind) + '|' + entityIdentity(e) + '|' + String(e.digest))
        .sort();
    return hashOne(parts);
}

/** 按种类数一数、并汇总**字符数**（自检报告里"本机三项"用这个；口径见 entityUploadBytes）。 */
export function countEntitiesByKind(list) {
    const out = { workspaces: 0, conversations: 0, files: 0, bytes: 0, total: 0 };
    (list || []).forEach((e) => {
        if (!e) return;
        out.total++;
        out.bytes += (Number(e.size) || 0);
        if (e.kind === 'workspace') out.workspaces++;
        else if (e.kind === 'conversation') out.conversations++;
        else if (e.kind === 'file') out.files++;
    });
    return out;
}

/**
 * **这台设备*在用什么布局***：显式读设置里记的那个值，不靠"有没有条目数"之类的隐含信号。
 * '' 表示还没有成功同步过（老设置里也是空的，因为旧版从来不记这个字段）。
 */
export function localSyncLayout() {
    const v = String(OFAI.settings.accountSyncLocalLayout || '');
    if (v === 'entities') return { code: 'entities', text: '新版：一个条目一个文件' };
    return { code: v || 'unknown', text: v ? v : '未知（本机尚未成功同步）' };
}

export function markLocalSyncLayout() {
    if (OFAI.settings.accountSyncLocalLayout !== 'entities') {
        OFAI.settings.accountSyncLocalLayout = 'entities';
        saveSettings();
    }
}

/** 服务器上是哪种布局（从清单形状判断）。 */
export function remoteSyncLayout(manifest) {
    if (!manifest) return { code: 'none', text: '没有' };
    if (Array.isArray(manifest.entities)) return { code: 'entities', text: '新版：一个条目一个文件（清单里带 ' + manifest.entities.length + ' 条索引）' };
    return { code: 'no-index', text: '清单里没有条目索引（无法逐条核对）' };
}

/** 把一份清单里的条数念成人话，用于状态文案的"服务器 N 条"那一半。 */
export function describeManifestCounts(man) {
    if (!man) return '（读取失败）';
    const list = Array.isArray(man.entities) ? man.entities : null;
    if (list) {
        const c = countEntitiesByKind(list);
        return c.total + ' 条（工作区 ' + c.workspaces + ' / 会话 ' + c.conversations + ' / 文件 ' + c.files + '）';
    }
    const chunks = man.chunks || null;
    if (chunks) {
        const convs = Object.keys(chunks.conversations || {}).length;
        const files = Object.keys(chunks.files || {}).length;
        return (convs + files) + ' 条（清单里只有会话 ' + convs + ' / 文件 ' + files + ' 的键数，没有工作区条数）';
    }
    // 清单里既没有 entities 也没有 chunks：条数不可知，不猜。
    return '条数未知（这份清单没有条目索引）';
}

/**
 * 指纹说"这份我已经有了"，但**本机实际条数**跟服务器清单对不上 → 返回 true。
 *
 * 这是"新设备显示已同步、其实本地什么都没有"那个坑的直接修补点：
 * 指纹存在酒馆账号设置里（服务端），换浏览器 / 清站点数据后它还在，而本机库是空的。
 * 只认带逐条索引的清单（那样条数才可比）；清单里没有索引时只对会话/文件两个数。
 */
export function remoteManifestMissingLocal(remote, localCounts) {
    if (!remote || !localCounts) return false;
    const list = Array.isArray(remote.entities) ? remote.entities : null;
    if (list) {
        // 走 manifestEntityList：它会把"机器内部文件"从远端那一侧滤掉。
        // 这一步是**必须**的 —— 本机**有意**不持有那些文件，不滤就会把
        // "本机条数和服务器清单对不上"永远判成真，于是每次聚焦都走完整拉取
        // （而且拉回来还会被 applyPackToStores 按路径跳过，白跑一趟）。
        const want = countEntitiesByKind(manifestEntityList(remote) || []);
        return want.workspaces !== Number(localCounts.workspaces)
            || want.conversations !== Number(localCounts.conversations)
            || want.files !== Number(localCounts.files);
    }
    // 清单里只有会话/文件的键数（工作区数看不到，就别拿它当判据）
    const chunks = remote.chunks || null;
    if (chunks) {
        const convs = Object.keys(chunks.conversations || {}).length;
        const files = Object.keys(chunks.files || {}).filter((k) => !isMachineLocalFileKey(k)).length;
        return convs !== Number(localCounts.conversations) || files !== Number(localCounts.files);
    }
    return false;
}

/**
 * "一致"状态文案的统一构造：**必须带判据**，不能只写一句"已同步"。
 *
 * 形如：已同步：本机 133 条（工作区 4 / 会话 22 / 文件 107）↔ 服务器 133 条（…），
 *       依据：三类计数逐项相同 + 服务器清单 133 条索引 + 清单指纹 2bd7d9e8…
 *
 * 导出是为了让测试台能**直接钉住这句话里有没有数字和判据** ——
 * 用户被"显示已同步、其实本地什么都没有"坑过，这句话本身就是承诺，必须能被测。
 */
export function sameStatusText(localCounts, remote, tail) {
    const lc = localCounts || { workspaces: 0, conversations: 0, files: 0, total: 0 };
    const server = describeManifestCounts(remote);
    const dig = remote && remote.digest ? String(remote.digest).slice(0, 12) + '…' : '（清单无指纹）';
    const how = (remote && Array.isArray(remote.entities))
        ? '依据：三类计数逐项相同 + 服务器清单 ' + remote.entities.length + ' 条索引 + 清单指纹 ' + dig
        : '依据：清单指纹 ' + dig + '（清单里没有逐条索引，只能核到指纹这一级）';
    return '已同步' + (tail ? '（' + tail + '）' : '') + '：本机 ' + lc.total + ' 条（工作区 ' + lc.workspaces + ' / 会话 '
        + lc.conversations + ' ）↔ 服务器 ' + lc.files + '）↔ 服务器 ' + server + '，' + how;
}

/** 从清单里取实体索引；清单里没有 entities 字段时返回 null（调用方据此说"没有索引"）。 */
export function manifestEntityList(manifest) {
    if (!manifest || !Array.isArray(manifest.entities)) return null;
    return manifest.entities.filter((e) => {
        // 身份字段：id 优先、为空退回 name（老清单两种形状都见过）。
        // 只认 id 的话，一条 id 缺失的老条目会被静默丢掉 —— 而"丢掉"在下游看起来
        // 和"服务器上没有它"一模一样，于是本机那份会被当成"多余"（自检里就是这个坑）。
        if (!e || !e.kind || typeof e.path !== 'string') return false;
        if (e.id == null && e.name == null) return false;
        // 机器内部文件从**远端那一侧**也滤掉：老清单可能还留着排除之前的条目
        // （例如上一次推送写进去的 `.ofai/conflicts/recovery/*.json`）。
        // 不滤的话它一边永远算"服务器有、本机没有"，把对账和推送闸门全带偏
        // （见 manifestHasMoreThanLocal / remoteManifestMissingLocal 的注释）。
        if (e.kind === 'file' && isMachineLocalFileKey(entityIdentity(e))) return false;
        return true;
    });
}

/** 清单里 `chunks.files` 的键是不是机器内部文件（键的形状和 file 实体的 id 一样）。 */
export function isExcludedChunkFileKey(key) {
    return isMachineLocalFileKey(key);
}

/**
 * 上传一个实体文件。返回 `{ url, name, bytes, rawBytes, compressed }`。
 *
 * 失败时会把 HTTP 正文带出来：服务端对非法名字是 400 + 一句
 * "Illegal character in filename; ..."，把它吞掉的话，用户看到的只有一句
 * "上传失败"，没法知道是名字问题还是网络问题。
 *
 * ── 正文压缩（计划 §3.1）──────────────────────────────────────────────────
 * 正文超过 `GZIP_MIN_BYTES` 时先 gzip 再 base64。**为什么必须做**：服务端
 * `/api/files/upload` 是 `writeFileSyncAtomic(path, request.body.data, 'base64')`，
 * 那条 base64 字符串必须整条留在 V8 堆里；真机最大的对话正文 25.25 MB ⇒ 33 MB 的
 * 大字符串，连续几十条就把堆撑爆（崩溃报告 `large_object_space` 3.34 GB）。
 *
 * ⚠️ 压缩后**文件名要一起换**（`.json` → `.json.gz`），而且调用方必须把返回的 `name`
 * 写回实体 —— 清单里的 `path` 就是"别的设备去哪里取、取到要不要解压"的唯一判据。
 * 只在数据里留标记、不改文件名，或者反过来，都会让对端读到一个解不开的文件。
 */
/**
 * 单个对象的体积上限。
 *
 * ⚠️ 这个数字是**原始字节**的上限，不是请求体的上限 —— 两者差 33%。
 *
 * 上传走的是 `{name, data: base64}` 的 JSON，base64 会让体积涨到 4/3。
 * 所以"512KB 一块"实际发出去是 683KB 的请求体。反代要是卡 512KB，
 * 每一块都会 413 —— 而且报错长这样：
 *     上传 xxx.json.gz.p0 失败（HTTP 413）：too large
 * 看起来像"切块没生效"，其实是切了、但每块还是太大。
 * （2026-11-26 用本地 512KB 反代模拟器实测踩到，改前 removed 不了、改后通过。）
 *
 * 取 360KB：base64 后约 480KB，给 JSON 包装和请求头留 32KB 余量。
 * 这样反代卡 512KB 能过；卡 1MB 更是绰绰有余。
 * 测试台可以用 globalThis.__ofaiChunkBytes 调小来强制触发这条路。
 */


export { backupServerPath } from './maintenance.js';
export { headFirstOk } from './maintenance.js';
export { deleteRemoteFile } from './maintenance.js';
export { remoteBackupInfo } from './maintenance.js';
export { deleteAccountBackup } from './maintenance.js';
export { selfCheckAccountSync } from './maintenance.js';

export { mergeById } from './entity-index.js';
export { entitiesFromMetaAndDirty } from './entity-index.js';
export { localEntityIndex } from './entity-index.js';
export { localEntityIndexStreamed } from './entity-index.js';
export { unionRemoteEntityEntries } from './entity-index.js';
