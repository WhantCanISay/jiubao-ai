// wire 编码（base64/gzip）/ pack 构建解析 / 哈希缓存 / 分片索引 / 墓碑 / rev 探测
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { INDEX_ROOT_FILE } from './shard-io.js';
import { INDEX_SHARD_PREFIX } from './shard-io.js';
import { manifestShardDigests } from './shard-io.js';
import { loadShardDigests } from './shard-io.js';
import { saveShardDigests } from './shard-io.js';
import { shardEntityCache } from './shard-io.js';
import { shardFileName } from './shard-io.js';
import { groupEntitiesByWorkspace } from './shard-io.js';
import { ROOT_CKPT_KEY } from './shard-io.js';
import { ROOT_CKPT_TTL_MS } from './shard-io.js';
import { saveRootCheckpoint } from './shard-io.js';
import { loadRootCheckpoint } from './shard-io.js';
import { readShardRoot } from './shard-io.js';
import { lastRootReadStatus } from './shard-io.js';
import { indexReadSnapshot } from './shard-io.js';
import { slimIndexEntity } from './shard-io.js';
import { readShard } from './shard-io.js';
import { readIndex } from './shard-io.js';
import { pushManifestSharded } from './shard-io.js';
import { SHARD_CACHE_DB } from './shard-io.js';
import { openShardCacheDb } from './shard-io.js';
import { shardCachePersist } from './shard-io.js';
import { shardCacheLoad } from './shard-io.js';
import { fetchManifestSharded } from './shard-io.js';
import { getCtx, OFAI, isUserBusy } from '../src/state.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { perfStart } from '../src/perf.js';
import { addLog } from '../ui/log.js';
import { recoveredConversationUpdatedAt } from '../src/conversation-meta.js';
import { gzipIfWorthIt, gunzipBytesIfNeeded, isGzipName, withGzipName, withoutGzipName, GZIP_MIN_BYTES } from '../src/gzip.js';
import * as sessionMerge from '../src/merge-session.js';
import {
    bindWorkspaceFromSettings,
    deleteWorkspaceFile,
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
    recordTombstones,
    tombstoneState,
    withPersistMute,
    writeWorkspaceFile,
} from '../src/persist.js';

import { ST, MANIFEST_FILE, REV_FILE, REV_KIND, TOMBSTONE_FILE, TOMBSTONE_KIND, digestShort, isMachineLocalPath, isMachineLocalFileKey, syncRequestCounts, SHORT_READ_TIMEOUT_MS, SHARD_READ_CONCURRENCY, readAbortSignal, uploadWithBackoff, requestHeaders, getClientId, fileToWire, tombstoneStateSafe } from './base.js';
import { pushManifest, pullEntityIfStale, pullEntityPack, pullRemoteAny, pushAccountPack } from './sync.js';
import { mergeById, FILE_KEY_SEP, fileEntityKey, safeSegment, entityFileName, entityJson, cachedEntityJson, unionRemoteEntityEntries, localEntityIndex, entityIdentity, entityDiff, entityNeedsUpload, remoteManifestMissingLocal, manifestEntityList } from './auto.js';
import { applyPackToStores, pullAccountIfNewer } from './apply.js';

// 账号备份的线格式：清单（索引）+ 逐实体小文件。
// 这里不再有任何"一整包 JSON"的构建/解析函数，也没有其他候选地址 ——
// 备份只有这一种形态，读不到就是读不到，不存在"换一种文件再猜一次"。


// 旁路清单：约 1KB，只带 revision/updatedAt 和分块哈希。
// 目的是让"没有变化"的常见情况根本不去下载整个 pack（pack 里含所有文件正文，可能几十 MB），
// 否则每次窗口聚焦都会全量拉一遍，page load 会被严重拖慢。
export function manifestUrls() {
    const stored = OFAI.settings.accountSyncManifestUrl || '';
    const list = [];
    if (stored) list.push(stored);
    list.push('user/files/' + MANIFEST_FILE, '/files/' + MANIFEST_FILE, 'files/' + MANIFEST_FILE);
    return [...new Set(list)];
}

// 使用响应最终地址：/files/ 可能仅对清单做重定向，实体并不支持相同别名。
export function resolvedManifestUrl(response, requested) {
    const page = new URL(globalThis.location.href);
    const resolved = new URL(response.url || requested, globalThis.document?.baseURI || page.href);
    if (resolved.origin !== page.origin || !/^https?:$/.test(resolved.protocol)) {
        throw new Error('账号清单地址必须与当前页面同源');
    }
    return resolved.pathname + resolved.search;
}

export function sha1Hex(str) {
    // 轻量 32 位哈希：仅用于"变没变"的粗判断，不做安全用途。
    let h1 = 0x811c9dc5;
    let h2 = 0x1000193;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 16777619);
        h2 = Math.imul(h2 + c, 2246822519);
    }
    return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).padStart(16, '0');
}

export function hashOne(v) {
    try {
        // 典型输入是 entityJson() 已经序列化好的大字符串。JSON.stringify(string) 会再造一份
        // 几乎同样大的转义副本（换行/引号/中文正文里的反斜杠全要重写），随后哈希遍历一份丢一份。
        // 这里直接按 JSON 字符串的转义规则流式喂 sha1Hex，结果逐码元等同于 sha1Hex(JSON.stringify(v))，
        // 不分配第二份大字符串。对象输入仍走 JSON.stringify。
        if (typeof v === 'string') return sha1HexJsonString(v);
        return sha1Hex(JSON.stringify(v == null ? null : v));
    }
    catch { return ''; }
}

/** 与 sha1Hex(JSON.stringify(s)) 完全同值；按 ECMAScript JSON.stringify 的字符串转义规则流式消费。 */
function sha1HexJsonString(s) {
    let h1 = 0x811c9dc5, h2 = 0x1000193;
    // 热路径内联两条FNV更新；不能每字符调用闭包（实测会慢一倍，反而延长同步占帧）。
    h1 = Math.imul(h1 ^ 34, 16777619); h2 = Math.imul(h2 + 34, 2246822519);
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0x20 && c !== 34 && c !== 92 && (c < 0xd800 || c > 0xdfff)) {
            h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 + c, 2246822519); continue;
        }
        if (c === 34 || c === 92) {
            h1 = Math.imul(h1 ^ 92, 16777619); h2 = Math.imul(h2 + 92, 2246822519);
            h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 + c, 2246822519);
            continue;
        }
        if (c >= 0xd800 && c <= 0xdbff) {
            const d = s.charCodeAt(i + 1);
            if (d >= 0xdc00 && d <= 0xdfff) {
                h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 + c, 2246822519);
                h1 = Math.imul(h1 ^ d, 16777619); h2 = Math.imul(h2 + d, 2246822519);
                i++; continue;
            }
            const esc = '\\u' + c.toString(16).padStart(4, '0');
            for (let j = 0; j < esc.length; j++) { const e = esc.charCodeAt(j); h1 = Math.imul(h1 ^ e, 16777619); h2 = Math.imul(h2 + e, 2246822519); }
            continue;
        }
        if (c >= 0xdc00 && c <= 0xdfff) {
            const esc = '\\u' + c.toString(16).padStart(4, '0');
            for (let j = 0; j < esc.length; j++) { const e = esc.charCodeAt(j); h1 = Math.imul(h1 ^ e, 16777619); h2 = Math.imul(h2 + e, 2246822519); }
            continue;
        }
        let esc;
        if (c === 8) esc = '\\b'; else if (c === 9) esc = '\\t'; else if (c === 10) esc = '\\n';
        else if (c === 12) esc = '\\f'; else if (c === 13) esc = '\\r';
        else esc = '\\u00' + c.toString(16).padStart(2, '0');
        for (let j = 0; j < esc.length; j++) { const e = esc.charCodeAt(j); h1 = Math.imul(h1 ^ e, 16777619); h2 = Math.imul(h2 + e, 2246822519); }
    }
    h1 = Math.imul(h1 ^ 34, 16777619); h2 = Math.imul(h2 + 34, 2246822519);
    return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).padStart(16, '0');
}

/** 单条超大正文的协作版：同值哈希，每 64K UTF-16 码元让出一次，避免十几 MB 会话独占主线程。 */
export async function hashOneAsync(v, { budgetChars = 65536 } = {}) {
    if (typeof v !== 'string' || v.length < budgetChars) return hashOne(v);
    const s = v;
    let h1 = 0x811c9dc5, h2 = 0x1000193;
    h1 = Math.imul(h1 ^ 34, 16777619); h2 = Math.imul(h2 + 34, 2246822519);
    let i = 0;
    while (i < s.length) {
        const end = Math.min(s.length, i + budgetChars);
        for (; i < end; i++) {
            const c = s.charCodeAt(i);
            if (c >= 0x20 && c !== 34 && c !== 92 && (c < 0xd800 || c > 0xdfff)) {
                h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 + c, 2246822519); continue;
            }
            if (c === 34 || c === 92) {
                h1 = Math.imul(h1 ^ 92, 16777619); h2 = Math.imul(h2 + 92, 2246822519);
                h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 + c, 2246822519);
                continue;
            }
            if (c >= 0xd800 && c <= 0xdbff) {
                const d = s.charCodeAt(i + 1);
                if (d >= 0xdc00 && d <= 0xdfff) {
                    h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 + c, 2246822519);
                    h1 = Math.imul(h1 ^ d, 16777619); h2 = Math.imul(h2 + d, 2246822519);
                    i++; continue;
                }
                const esc = '\\u' + c.toString(16).padStart(4, '0');
                for (let j = 0; j < esc.length; j++) { const e = esc.charCodeAt(j); h1 = Math.imul(h1 ^ e, 16777619); h2 = Math.imul(h2 + e, 2246822519); }
                continue;
            }
            if (c >= 0xdc00 && c <= 0xdfff) {
                const esc = '\\u' + c.toString(16).padStart(4, '0');
                for (let j = 0; j < esc.length; j++) { const e = esc.charCodeAt(j); h1 = Math.imul(h1 ^ e, 16777619); h2 = Math.imul(h2 + e, 2246822519); }
                continue;
            }
            let esc;
            if (c === 8) esc = '\\b'; else if (c === 9) esc = '\\t'; else if (c === 10) esc = '\\n';
            else if (c === 12) esc = '\\f'; else if (c === 13) esc = '\\r';
            else esc = '\\u00' + c.toString(16).padStart(2, '0');
            for (let j = 0; j < esc.length; j++) { const e = esc.charCodeAt(j); h1 = Math.imul(h1 ^ e, 16777619); h2 = Math.imul(h2 + e, 2246822519); }
        }
        if (i < s.length) await new Promise((r) => setTimeout(r, 0));
    }
    h1 = Math.imul(h1 ^ 34, 16777619); h2 = Math.imul(h2 + 34, 2246822519);
    return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).padStart(16, '0');
}

/**
 * 分块哈希缓存：某一块的内容没变就不重新 JSON.stringify + 哈希。
 *
 * 为什么需要：一次推送原来要把**全部数据扫三遍**（整包指纹一遍、清单里逐会话/逐文件一遍、
 * 上传前 stringify 一遍）。几十 MB 的库就是几百毫秒起步的主线程卡顿，
 * 而触发点只是"AI 写了一个文件"。缓存键用元数据（updatedAt/大小/长度）——
 * 跟 buildManifest 一直在用的判据是同一套，写入方都会更新 updatedAt。
 * 上限 2000 块，超了先丢最早进来的，避免长期不关页面时无限涨。
 */
export const chunkHashCache = new Map();
export const CHUNK_HASH_CACHE_MAX = 2000;
// 两个缓存器**共用同一张 Map，键必须带不同前缀**。
// 它们算的是同一份内容的指纹、用的也是同一套元数据键，但缓存的形状不同
// （cachedChunkHash 存哈希字符串，cachedJson 存 {json,digest}）。
// 不加前缀就会互相覆盖：一边存对象、另一边存字符串，读出来形状对不上，
// 于是"同样的输入算出不同的 digest" —— 实测踩过这个坑（所有实体看起来"每次都变了"）。
export function cachedChunkHash(key, compute) {
    const k = 'chunk\u0000' + key;
    const hit = chunkHashCache.get(k);
    if (hit !== undefined) {
        // LRU：命中就挪到末尾
        chunkHashCache.delete(k);
        chunkHashCache.set(k, hit);
        return hit;
    }
    const value = compute();
    chunkHashCache.set(k, value);
    if (chunkHashCache.size > CHUNK_HASH_CACHE_MAX) {
        const oldest = chunkHashCache.keys().next().value;
        chunkHashCache.delete(oldest);
    }
    return value;
}

export async function cachedChunkHashAsync(key, computeAsync) {
    const k = 'chunk\u0000' + key;
    const hit = chunkHashCache.get(k);
    if (hit !== undefined) {
        chunkHashCache.delete(k); chunkHashCache.set(k, hit); return hit;
    }
    const value = await computeAsync();
    chunkHashCache.set(k, value);
    if (chunkHashCache.size > CHUNK_HASH_CACHE_MAX) chunkHashCache.delete(chunkHashCache.keys().next().value);
    return value;
}
/**
 * 一条会话的**内容指纹**（缓存键里那个"对内容敏感"的成分）。
 *
 * 为什么必须有它（这是一个真实的静默丢写）：
 * 缓存键原来只有 `id + updatedAt + 楼层数`。如果某次改动**只换了正文、没加楼层、也没动 updatedAt**，
 * 缓存就会命中 → 拿到旧的序列化结果 → 算出的 digest 不变 → 上游判"没有变化" → **那次改动永远传不上去**。
 * 全程没有任何外部症状（界面说"已同步"、请求计数为 0）。实测撞到过一次：
 * 库里明明是 1 层楼、清单里却记着 2 层（见 REPORT_tavern_memory_20261003.md §6）。
 *
 * ⚠️ **第一版只用了"正文字符数"，不够**：把 400 个 A 换成 400 个 B（同样长度）时它抓不到，
 * 实测 digest 一模一样、上传被跳过（`harness_sync_contentkey` ④ 就是这么红的）。
 * 所以这里必须算**内容本身的指纹**，不能只算长度。
 *
 * 成本：只遍历每层楼的 `content`/`image` 字符串做一次乘法哈希 —— **不做字符串拼接、不 stringify**，
 * 比"重新序列化整个 session"便宜得多。而 `buildManifest` 每次推送本来就在逐会话算 `hashOne(session)`，
 * 所以这点开销相对它可忽略。
 */
export function convContentSignature(c) {
    const hist = (c && c.session && Array.isArray(c.session.convHistory)) ? c.session.convHistory : null;
    if (!hist) return '0:0';
    let len = 0;
    // FNV-1a 变体。用两个累加器降低短内容撞车概率；这里**不做安全用途**，只用来判"变没变"。
    let h1 = 0x811c9dc5;
    let h2 = 0x1000193;
    const feed = (s) => {
        len += s.length;
        for (let i = 0; i < s.length; i++) {
            const ch = s.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 16777619);
            h2 = Math.imul(h2 + ch, 2246822519);
        }
    };
    for (const m of hist) {
        if (!m) continue;
        if (typeof m.content === 'string') feed(m.content);
        // 带附件/图片的楼层也要算进去，否则"只换了附件"会被漏掉
        if (typeof m.image === 'string') feed(m.image);
        if (Array.isArray(m.files)) feed('files:' + m.files.length);
    }
    return len + ':' + ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16));
}

export function convHashKey(c) {
    // 反向控制 `__ofaiOldCacheKey`（**只有测试台会设置**，生产永不设置）：把缓存键退回旧口径
    // （只认 id + updatedAt + 楼层数）。用途是**复现那个静默丢写**，证明内容指纹这一条真的在起作用
    // —— 而不是碰巧内容没变所以看起来对。
    if (globalThis.__ofaiOldCacheKey === true) {
        const n = (c && c.session && Array.isArray(c.session.convHistory)) ? c.session.convHistory.length : 0;
        return 'conv\u0000' + c.id + '\u0000' + (c.updatedAt || 0) + '\u0000' + n;
    }
    return 'conv\u0000' + c.id + '\u0000' + (c.updatedAt || 0) + '\u0000'
        + ((c && c.session && Array.isArray(c.session.convHistory)) ? c.session.convHistory.length : 0)
        + '\u0000' + convContentSignature(c);
}

export function fileHashKey(f) {
    // 反向控制同上：退回"只看 size + updatedAt + text/base64 长度"的旧口径。
    // 注意旧口径**本来就带了 text.length**，所以文件那条能抓到的差异比会话小
    // —— 这也是为什么 ⑤ 那一条在 oldkey 档下未必会红：如实标注在测试台里。
    if (globalThis.__ofaiOldCacheKey === true) {
        return 'file\u0000' + f.workspaceId + '\u0000' + f.path + '\u0000' + (f.size || 0) + '\u0000' + (f.updatedAt || 0)
            + '\u0000' + (f.text ? f.text.length : (f.base64 ? f.base64.length : 0));
    }
    // 文件的正文长度：text/base64 直接量长度；二进制 blob 用 blob.size（也算内容敏感）。
    const contentLen = (f && typeof f.text === 'string') ? f.text.length
        : (f && typeof f.base64 === 'string') ? f.base64.length
            : (f && f.blob && Number(f.blob.size)) ? Number(f.blob.size)
                : 0;
    return 'file\u0000' + f.workspaceId + '\u0000' + f.path + '\u0000' + (f.size || 0) + '\u0000' + (f.updatedAt || 0)
        + '\u0000' + contentLen;
}

/**
 * 分块 JSON + 指纹缓存（键前缀 'json\u0000'）。
 *
 * 和 cachedChunkHash 的区别：这里连**序列化后的正文**一起缓存下来。
 * 账号拆分之后，"算指纹"和"上传正文"用的是同一个串（见 entityJson），
 * 缓存住就只 stringify 一次；不缓存的话每次推送都要把全部会话正文
 * stringify 两遍（一遍算哈希、一遍上传），大库上就是白白多几百毫秒主线程。
 *
 * ⚠️ 但"正文"不是"哈希"：一条会话正文可能是 15 MB。原来这张表按**条数**限（2000 条），
 * 于是 600 条实体就能把整库正文（实测服务器那份 174.8 MB）全钉在内存里，一钉就是一整轮
 * 甚至整个页面生命周期 —— 真机事故就是它：点会话管理器之后过一会儿渲染进程 Out of Memory，
 * 页面直接换成"此页存在问题"，性能录制跟着一起没（缓冲区在渲染进程里）。
 * 所以这张表现在按**字节**限：
 *   · 总共最多 JSON_CACHE_MAX_CHARS 个字符（约 48 MB 内存，UTF-16）；
 *   · 单条超过 JSON_CACHE_MAX_ENTRY_CHARS 的不进缓存（这种条目本来也不需要复用：
 *     它一次推送只被上传一次，留在内存里只会把别的条目挤出去）。
 * 命中时把它挪到末尾（LRU），超预算就从头淘汰。
 */
export const JSON_CACHE_MAX_CHARS = 8 * 1024 * 1024;
export const JSON_CACHE_MAX_ENTRY_CHARS = 256 * 1024;
export const jsonCache = new Map();

export function jsonCacheDrop(key) {
    const e = jsonCache.get(key);
    if (!e) return;
    jsonCache.delete(key);
    ST.jsonCacheChars -= e.json.length;
    if (ST.jsonCacheChars < 0) ST.jsonCacheChars = 0;
}

export function cachedJson(key, compute) {
    const k = 'json\u0000' + key;
    const hit = jsonCache.get(k);
    // 反向控制 `__ofaiAlwaysChanged`（**只有测试台会设置**，生产永不设置）：一律报告"变了"，
    // 让"内容没变就一个字节都不传"那条断言有东西可失败 —— 证明它真的在盯，而不是恒真。
    if (globalThis.__ofaiAlwaysChanged === true) {
        const json0 = compute();
        return { json: json0, digest: hashOne(json0 + '\u0000' + Math.random()) };
    }
    if (hit !== undefined && typeof hit === 'object' && hit !== null && typeof hit.json === 'string') {
        // LRU：命中就挪到末尾
        jsonCache.delete(k);
        jsonCache.set(k, hit);
        return hit;
    }
    const json = compute();
    const entry = { json, digest: hashOne(json) };
    if (json.length > JSON_CACHE_MAX_ENTRY_CHARS) return entry;   // 大的单个条目不缓存（见上面的说明）
    jsonCache.set(k, entry);
    ST.jsonCacheChars += json.length;
    while (ST.jsonCacheChars > JSON_CACHE_MAX_CHARS && jsonCache.size > 1) {
        jsonCacheDrop(jsonCache.keys().next().value);
    }
    return entry;
}

/** 与 cachedJson 同一个缓存/容量/反向开关，只是大正文的哈希分段让出事件循环。 */
export async function cachedJsonAsync(key, compute) {
    const k = 'json\u0000' + key;
    const hit = jsonCache.get(k);
    if (globalThis.__ofaiAlwaysChanged === true) {
        const json0 = compute();
        return { json: json0, digest: await hashOneAsync(json0 + '\u0000' + Math.random()) };
    }
    if (hit !== undefined && typeof hit === 'object' && hit !== null && typeof hit.json === 'string') {
        jsonCache.delete(k); jsonCache.set(k, hit); return hit;
    }
    const json = compute();
    const entry = { json, digest: await hashOneAsync(json) };
    if (json.length > JSON_CACHE_MAX_ENTRY_CHARS) return entry;
    const old = jsonCache.get(k);
    if (old) ST.jsonCacheChars -= old.json.length;
    jsonCache.set(k, entry);
    ST.jsonCacheChars += json.length;
    while (ST.jsonCacheChars > JSON_CACHE_MAX_CHARS && jsonCache.size > 1) jsonCacheDrop(jsonCache.keys().next().value);
    return entry;
}

/** 缓存现状（诊断/测试台用）：条数 + 占用字符数 + 上限。 */
export function jsonCacheStats() {
    return { entries: jsonCache.size, chars: ST.jsonCacheChars, maxChars: JSON_CACHE_MAX_CHARS, maxEntryChars: JSON_CACHE_MAX_ENTRY_CHARS };
}

/** 一份 stores 的**便宜**指纹：只读元数据，绝不碰文件正文/会话内容。用来挡掉"其实没变"的推送。 */
export function storesFingerprint(stores) {
    const parts = [];
    (stores && stores.workspaces || []).forEach((w) => parts.push('w' + w.id + ':' + (w.updatedAt || 0) + ':' + (w.name || '')));
    (stores && stores.conversations || []).forEach((c) => parts.push(convHashKey(c)));
    (stores && stores.files || []).forEach((f) => parts.push(fileHashKey(f)));
    parts.push('s' + (OFAI.currentWorkspaceId || '') + ':' + (OFAI.currentConversationId || ''));
    return parts.join('|');
}

/**
 * 一份 pack 的内容指纹。用途：判断"这份内容我是不是已经推过 / 已经应用过"。
 *
 * 为什么不能用 revision 判：revision 是各设备拿本机 settings 里的数字 +1 得到的，
 * 两台设备都停在 5 时，各自都会产出 6。于是电脑"已经应用过 rev 6"之后，
 * 手机推上来的那份**不同的** rev 6 会被当成"已应用"直接跳过 ——
 * 用户看到的现象就是"手机上的一部分聊天，电脑上看不到"。
 */
export function packDigest(pack) {
    if (!pack) return '';
    // 组合式指纹：每块用自己的元数据键缓存，内容没变就不再 stringify + 哈希。
    // 语义跟原来"整包哈希"一致（内容变 → 键变 → 重算；键没变 → 内容按写入约定也没变）。
    const convParts = (pack.conversations || []).map((c) => cachedChunkHash(convHashKey(c), () => hashOne(c.session)));
    const fileParts = (pack.files || []).map((f) => cachedChunkHash(fileHashKey(f), () => hashOne([f.size, f.updatedAt, f.text ? f.text.length : 0])));
    return hashOne([hashOne(pack.workspaces || []), ...convParts, ...fileParts]);
}

// 清单 = 索引。除了原来的 revision/updatedAt/digest/chunks，现在还带一份**实体表**：
// 每本对话、每个文件、每个工作区一条 { kind, id, name, digest, size, updatedAt, path }。
// 两件事因此变得"不用下载正文就能判断"：
//   ① 推送：digest 跟服务端索引一样的实体一个字节都不传；
//   ② 拉取：digest 一样的实体绝不去拉正文。
// 清单必须保持小（它就是拿来"不拉大东西就能判断"的），所以实体表里只放元数据 + 名字，
// 名字本身也是确定性算出来的，不含任何正文。
//
// 注意：pack 里的文件项是 wire 项（text/base64），合并时不需要再转一次，
// 所以这里能直接序列化，不需要再读一遍 IndexedDB。
/** 从实体索引做成 manifestHasMoreThanLocal 需要的形状（推送前用，不用再读一遍库）。 */
export function idsFromEntityIndex(list) {
    const conversationIds = new Set();
    const fileKeys = new Set();
    let workspaceCount = 0;
    (list || []).forEach((e) => {
        if (!e) return;
        if (e.kind === 'conversation') conversationIds.add(String(e.id));
        else if (e.kind === 'file') fileKeys.add(String(e.id));    // id 就是 workspaceId\u0000path，和 chunks.files 的键一致
        else if (e.kind === 'workspace') workspaceCount++;
    });
    return { conversationIds, fileKeys, workspaceCount, emptyWorkspacesHash: hashOne([]) };
}

export async function buildManifest(pack, entityList) {
    const conversations = {};
    (pack.conversations || []).forEach((c) => { conversations[c.id] = cachedChunkHash(convHashKey(c), () => hashOne(c.session)); });
    const files = {};
    (pack.files || []).forEach((f) => {
        files[fileEntityKey(f.workspaceId, f.path)] = cachedChunkHash(fileHashKey(f), () => hashOne([f.size, f.updatedAt, f.text ? f.text.length : 0]));
    });
    // ── 墓碑汇总（计划 §4）──────────────────────────────────────────────────
    // 高频清单里只留"最高序号 + 条数"，条目本身单独一个文件（见 TOMBSTONE_FILE）。
    // `tombstoneSeq` 的语义 = "本机知道的墓碑里最高那个序号"，探针里那个同名字段就是接在这里。
    // 老客户端不读这两个字段（多出来的字段它不认识也不会坏），chunks 那块照旧写。
    // 包里的值优先（推送侧明确传进来那一份），缺了才回退到本机墓碑表；抽出去跑的环境里报 0。
    const tst = tombstoneStateSafe();
    const tombSeq = Number(pack.tombstoneSeq) || tst.seq || 0;
    const tombCount = Number(pack.tombstoneCount) || tst.count || 0;
    // 清单条目的写序号统一叫 `seq`（读侧老清单里可能叫别的、或者根本没有）。
    // ⚠️ 这一步**不能省**：入库路径有两条 —— `localEntityIndex`（本机记录 → 条目）与
    // `packEntitiesFromPack`（pack → 条目）。两条各自写字段名，一旦漂移，清单里就会出现
    // "有些条目带 seq、有些不带"，而对端**只认清单里这个名字**：不带的那条永远被当成
    // 最旧的（rev 0），一条老墓碑就能把对端刚写的内容删掉（实测踩过：⑧ 的占比记录 seq=0）。
    // 所以在这里收口：两种输入都归一成 `seq`。
    const ents = (entityList || await packEntitiesFromPack(pack)).map((e) => {
        if (!e) return e;
        const v = Number(e.seq) || Number(e.rev) || 0;
        if (v > 0) e.seq = v;
        else delete e.seq;
        return e;
    });
    return {
        magic: 'OFAI',
        version: 2,
        kind: 'account-manifest',
        revision: pack.revision,
        updatedAt: pack.updatedAt,
        digest: pack.digest || packDigest(pack),
        clientId: pack.clientId,
        tombstoneSeq: tombSeq,
        tombstones: { count: tombCount },
        /* 删除清单随索引走（标准拓扑里墓碑是 feed 中的一种文档，这里没有 feed，就放 root 上）。
         * 只放最近 DELETIONS_KEEP 条：它只用来"别把删掉的补回来"，不是审计日志。 */
        deletions: (() => {
            try { return tombstoneEntries().slice(-2000); } catch { return []; }
        })(),
        // chunks 保留：老版本客户端读的就是它，删掉等于把"先比哈希再决定"那条路弄断。
        chunks: {
            workspaces: hashOne(pack.workspaces),
            conversations,
            files,
        },
        entities: ents,
    };
}

/**
 * 我们这一次**真的写上去**的清单里有几条条目。0 表示"没读出来"。
 *
 * 认两个来源：调用点上手里那份 manifest（首选，就是刚 pushManifest 写出去的那一份），
 * 读不到就退回本机设置里记的那个数字。返回 0 时**不参与**任何"清单被改小了"的判断
 * —— 宁可漏判一次（下一轮还会查），也不拿一个来路不明的数去拦推送。
 */
export function publishedEntityCountNow(manifest) {
    const list = manifestEntityList(manifest);
    if (list) return list.length;
    return Number(OFAI.settings.accountSyncPublishedEntities) || 0;
}

/** 记住这次写上去的条数 + 那批条目的身份（跨页面加载要用）。 */
export function rememberPublishedEntityCount(n, index) {
    const v = Number(n) || 0;
    if (!v) return;
    ST.lastPublishedEntityCount = v;
    ST.lastPublishedSnapshot = snapshotPublishedIndex(index);
    if (Number(OFAI.settings.accountSyncPublishedEntities) !== v) {
        OFAI.settings.accountSyncPublishedEntities = v;
        saveSettings();
    }
    // 顺手存下"这批条目是谁"（kind + id + 路径 + 摘要 + 大小）。
    // 为什么要存：**读不到服务器清单**的时候，硬护栏得说清"会少掉哪几条、从几条缩到几条"。
    // 只存一个总数的话，那种情况下只能报一句没头没脑的"可能变少"，用户没法判断该不该修。
    //
    // ⚠️ 这份快照**不进酒馆设置**（2026-12-15 改）。它几百条 × 不到 200 字节 ≈ 400 KB，
    // 占了插件设置袋的 98%：每次保存设置都要把它跟着 settings.json 一起序列化写盘，
    // 而且它本来就是"这台设备上次传了什么"的**本机**记录，同步到别的设备毫无意义。
    // 现在存 localStorage（本机、跨页面加载还在），设置袋里只留一个条数（见上）。
    // 老存档里那份由 publishedIndexForCheck 读出来之后就搬到 localStorage 并从设置里删掉。
    try {
        const snap = snapshotPublishedIndex(index);
        if (snap) writePublishedSnapshotLocal(snap);
    } catch { /* 快照只是给人看的判据，存不下不影响任何安全判断 */ }
}

const PUB_SNAP_KEY = 'ofai_account_published_index_v1';
/** 把老存档里那份 400 KB 的快照从设置袋搬到 localStorage。幂等，便宜（一次属性读）。 */
export function migratePublishedSnapshotOutOfSettings() {
    try {
        const legacy = OFAI.settings && OFAI.settings.accountSyncPublishedIndex;
        if (!legacy || typeof legacy !== 'object') return false;
        if (Array.isArray(legacy.entries) && !readPublishedSnapshotLocal()) writePublishedSnapshotLocal(legacy);
        delete OFAI.settings.accountSyncPublishedIndex;
        return true;
    } catch { return false; }
}
/** 本机快照（localStorage）。读不出来就当没有 —— 调用方本来就要处理"没有快照"。 */
function readPublishedSnapshotLocal() {
    try {
        const raw = localStorage.getItem(PUB_SNAP_KEY);
        if (!raw) return null;
        const snap = JSON.parse(raw);
        if (!snap || !Array.isArray(snap.entries)) return null;
        return snap;
    } catch { return null; }
}
function writePublishedSnapshotLocal(snap) {
    if (!snap) return;
    try {
        localStorage.setItem(PUB_SNAP_KEY, JSON.stringify(snap));
        ST.publishedSnapLocal = snap;
    } catch { /* 配额满了就少一份判据，安全判断不受影响 */ }
}

/**
 * 把一份实体索引摘成"够用就好"的快照：身份 + 路径 + 摘要 + 大小。
 * 上限 4000 条（真机量级是 196 条）：超了就**不存**——存半份比不存更误导。
 */
export function snapshotPublishedIndex(index) {
    const list = manifestEntityList(index);
    if (!list || !list.length || list.length > 4000) return null;
    return {
        at: Date.now(),
        revision: Number(index && index.revision) || 0,
        entries: list.map((e) => ({
            kind: String(e.kind || ''),
            id: entityIdentity(e),
            path: String(e.path || ''),
            digest: String(e.digest || ''),
            size: Number(e.size) || 0,
        })),
    };
}

/**
 * 本会话里"上一次真的写上去的那份清单"：内存优先，没有就用设置里存的那份快照。
 * 返回 `{ total, entries }`；**两边都没有**时 entries 是 null、total 为 0。
 */
export function publishedIndexForCheck() {
    const snap = (ST.lastPublishedSnapshot && Array.isArray(ST.lastPublishedSnapshot.entries)) ? ST.lastPublishedSnapshot : null;
    // 本机快照（localStorage）。老存档可能还把它放在设置袋里（400 KB 那条），读到时搬过来。
    const legacyInSettings = OFAI.settings.accountSyncPublishedIndex
        && Array.isArray(OFAI.settings.accountSyncPublishedIndex.entries) ? OFAI.settings.accountSyncPublishedIndex : null;
    let local = ST.publishedSnapLocal || readPublishedSnapshotLocal();
    if (!local && legacyInSettings) {
        writePublishedSnapshotLocal(legacyInSettings);
        local = legacyInSettings;
    }
    if (legacyInSettings) {
        // 迁移：从设置袋里删掉（不主动 saveSettings —— 这里可能在任何读路径上被调用；
        // 下一次保存设置时自然把它带出服务器那份）。
        try { delete OFAI.settings.accountSyncPublishedIndex; } catch { /* ignore */ }
    }
    const use = snap || (local && Array.isArray(local.entries) ? local : null);
    if (use) return { total: use.entries.length, entries: use.entries, at: Number(use.at) || 0 };
    const n = Number(OFAI.settings.accountSyncPublishedEntities) || ST.lastPublishedEntityCount || 0;
    return { total: n, entries: null, at: 0 };
}

/**
 * 这道闸门守的到底是哪件事 ────────────────────────────────────────────────
 *
 * 闸门要拦的不是"用户真的删了东西"——那种收缩是**合法**的，删除靠墓碑传播，
 * 而且墓碑压着的条目**根本不会被 unionRemoteEntityEntries 补回来**（见那里的判据），
 * 所以合法删除不会被这里挡住。
 *
 * 它拦的是另一种收缩：**本机没有正文、也没有墓碑，却要把服务器那一条从索引里删掉**。
 * 那种"少"不是用户的决定，是"本机没读过这条"的副产品 —— 而被删掉的索引条目意味着
 * 别的设备从此看不到那份内容（真机事故：196 条被推成 7 条）。
 *
 * 口径**只有一条**，而且是逐条判的：这次写出去的清单里**没有**、而服务器清单里**有**的
 * 条目，**每一条都要有解释**。解释只有一种：本机有那条的墓碑（`isTombstoned`，与
 * `unionRemoteEntityEntries` / `localEntityIndex` 严格同一套判据）—— 那是用户自己删的，
 * 清单就该少那几条，属于**合法收缩**，放行。
 *
 * 反过来，只要有一条"没有墓碑解释"的条目会掉，就拒绝写入并如实报数。
 * 这就是原来那两条粗口径（"覆盖不到一半" / "缺 8 条以上"）被换掉的原因：
 * 阈值判的是**总量**，而"用户删掉了大半"与"本机没读出来"在总量上长得一模一样 ——
 * 实测就是这么打架的：删一个工作区会连它的会话与文件一起消失（3 条墓碑），
 * 清单从 6 条变 3 条，覆盖率判据当场判"覆盖不到一半"把一次**完全合法**的删除拦住了。
 * 逐条按墓碑解释没有这个问题：删 1 条还是删 100 条，只要都有墓碑就都放行；
 * 而没有墓碑的那一条，哪怕只有一条，也拦。
 *
 * 调用方传进来的 `remoteMissing` 是**没有墓碑解释的那部分条数**（不是掉的总数）：
 * "掉了几条"和"其中几条没解释"是两个数，报数时两个都要说得出来（见调用点）。
 */
export function pushShrinkVerdict(localCovered, remoteTotal, remoteMissing) {
    // 服务器上本来就没有清单（这一轮明确读到 404）：没有可缩的索引，谈不上"缩小"。
    if (!(remoteTotal > 0)) return { refuse: false };
    // 一条都没有"没解释的掉条"：放行（掉了的那些要么本来就在、要么有墓碑解释）。
    if (!(remoteMissing > 0)) return { refuse: false };
    return { refuse: true, why: 'unexplained-shrink' };
}

/**
 * 一个实体在清单里记的**字符数**（fileToWire 之后那个 JSON 串的 length）。
 *
 * 为什么必须给三种实体都填真值：清单里的 size 是"服务器上这份有多大"的**唯一**来源
 * （新版布局没有一个总大小文件），谁拿它加总谁就得对。曾经工作区和会话都填 0、
 * 文件填的是**明文正文长度**，于是真机上"4 工作区 + 22 会话 + 107 文件"的合计只有 8.53MB，
 * 而实体真实合计约 79MB —— 差了 68MB，界面上看着像数据没了。
 *
 * ── 口径：**这不是字节数，是 JavaScript 字符串长度（UTF-16 码元个数）** ──────────────
 * `json.length` 数的是字符，不是字节。中文按 UTF-8 落盘会更大：真机上 133 个实体
 * **实际占盘 83,489,331 字节（约 79.6 MB）**，而这个口径给出 50,127,552。
 *
 * 不要"顺手修正"成真字节数（TextEncoder / Blob.size 之类）。理由：
 * 服务器清单里**已经存着**这个口径的数字，本机和服务器两边都用它算、所以两边可比、
 * 自检的"一致/不一致"才有意义。改成真字节数以后本机算出 83.5MB、服务器清单还是 50.1MB，
 * 两边立刻对不上，会逼用户把全部数据重推一遍。要改口径就得连服务器清单一起重算，
 * 那是另一件事。用户可见的措辞同理：一律说"字符数"，不说"字节"（见 ui/settings.js 的自检报告）。
 * 文件那条仍然按 base64 的膨胀比估上界 —— 那是"估计上传体积"，也和字节无关。
 */
export function entityUploadBytes(kind, rec, json) {
    if (typeof json === 'string') return json.length;
    if (kind === 'file') {
        // 只有 blob 且这一轮没读正文时才会走到这里：按 base64 的膨胀比估一个上界。
        const declared = Number(rec && rec.size) || 0;
        return declared > 0 ? (Math.ceil(declared / 3) * 4 + 256) : 0;
    }
    return 0;
}

// ── 索引条目里那三个"给人看"的字段 ──────────────────────────────────────
// 目的只有一个：不下载正文的前提下，侧栏能列出"有哪些对话、叫什么名字"。
// 它们都是**从已有字段派生**的，不是新事实来源（所以也不增加正文体积）。
//
// ⚠️ 它们**不进 entityJson**（也就是不进 digest）。这不是省事，是必须的：
// digest 的口径一改，老客户端（它按自己的形状算 digest）和新客户端之间就会
// 互判"这个实体变过"，然后两边反复重传。索引只是目录，正文才是事实（见 sync-plan §四）。

/** 工作区的"标题" = 用户看得见的工作区名。 */
export function entityWorkspaceTitle(w) {
    return String((w && w.name) || '').trim();
}

/**
 * 会话的"标题" = 用户看得见的对话名。
 * 真机上它是**由第一楼可见的用户消息算出来的**（state.js 的 currentConversationTitle），
 * 存在 `session.title` 里；老记录可能没有这个字段，那就从会话正文里现推一遍
 * —— 这本机是做得到的（正文就在手上），而且推出来的名字跟用户在界面上看到的一致。
 */
export function entityConversationTitle(c) {
    const direct = String((c && (c.title || (c.session && c.session.title))) || '').trim();
    if (direct) return direct;
    const hist = (c && c.session && c.session.convHistory) || [];
    for (const m of hist) {
        if (!m || m.role !== 'user') continue;
        if (m.hidden || m.kind === 'worker_followup' || m.kind === 'subagent_card') continue;
        const raw = String(m.content || '').replace(/\s+/g, ' ').trim();
        if (raw) return raw.slice(0, 36);
    }
    return '';
}

/** 文件的"标题" = 工作区内的相对路径（用户在侧栏/文件面板看到的就是它）。 */
export function entityFilePathTitle(p) {
    return String(p == null ? '' : p).replace(/\\/g, '/');
}

/** workspaceId 一律按字符串写，避免同一台机器上两种类型（number/string）都被写进清单。 */
export function entityWorkspaceIdOf(id) {
    return id == null ? '' : String(id);
}

/**
 * 文件条目的 workspaceId **只在它不是从 id 里直接读得出来的时候才写**。
 *
 * 为什么不一律写：文件实体的 id 就是 `workspaceId\u0000path`，再写一个 `workspaceId`
 * 是**纯冗余**（和 `name` 恒等于 `id` 是同一类浪费）。真机 154 条里有 127 个文件条目，
 * 每一条多写一个 56 字符的 uuid 就是白多几 KB —— 而这一轮的整个目的就是把索引压小。
 * 但**读侧依旧认它**（老清单里有就取），并且 id 里读不出 workspaceId 的怪记录仍然会补上。
 */
export function fileWorkspaceIdField(id, workspaceId) {
    const at = String(id == null ? '' : id).indexOf(FILE_KEY_SEP);
    if (at >= 0 && String(id).slice(0, at) === String(workspaceId)) return {};
    return { workspaceId: entityWorkspaceIdOf(workspaceId) };
}

/**
 * 从一份 pack 推出实体表。digest 和上传的正文用的是同一个串（entityJson），
 * 所以远端算出来的 digest 和这边算的天然可比。
 *
 * 文件一律先过 fileToWire：pack 里的文件项本来就是 wire 形状，这一步是幂等的（实测同一份
 * pack 过一遍和过两遍得到的 digest 一样）；而"从 stores 算"那条路径（localEntityIndex）
 * 也是过 fileToWire 之后才算，两条路径因此必然算出同一个 digest。
 *
 * ── 索引条目形状（这一轮改过的）────────────────────────────────────────
 *   { kind, id, title, workspaceId, digest, size, updatedAt, path }
 * 改前是 `{ kind, id, name, digest, size, updatedAt, path }`，其中 `name` 恒等于 `id`
 * （纯冗余，真机 154 条里它占 12.9KB）—— 现在**不再写** `name`。
 * 读侧（manifestEntityList / entityFileName / entityDiff / entityNeedsUpload）仍然照旧认
 * 老清单里的 `name`（见 entityFileName 的注释）。
 * 加字段是**刻意不动 version 的**：version 2 的老客户端只靠 kind/id/path/digest/size/updatedAt
 * 工作，多出来的字段它不读也不会坏；而 chunks 那块照旧写（老客户端读的就是它）。
 */
export async function packEntitiesFromPack(pack) {
    const list = [];
    for (const w of (pack.workspaces || [])) {
        if (!w || w.id == null) continue;
        const id = String(w.id);
        const rec = cachedEntityJson('workspace', w, 'ws\u0000' + id + '\u0000' + (w.updatedAt || 0) + '\u0000' + (w.name || ''));
        list.push({ kind: 'workspace', id, title: entityWorkspaceTitle(w), digest: rec.digest, size: entityUploadBytes('workspace', w, rec.json), updatedAt: Number(w.updatedAt) || 0 });
    }
    for (const c of (pack.conversations || [])) {
        if (!c || c.id == null) continue;
        const id = String(c.id);
        const rec = cachedEntityJson('conversation', c, convHashKey(c));
        list.push({ kind: 'conversation', id, title: entityConversationTitle(c), workspaceId: entityWorkspaceIdOf(c.workspaceId), digest: rec.digest, size: entityUploadBytes('conversation', c, rec.json), updatedAt: recoveredConversationUpdatedAt(c) });
    }
    const wireFiles = await Promise.all((pack.files || []).map((raw) => fileToWire(raw)));
    for (const f of wireFiles) {
        if (!f || f.workspaceId == null || f.path == null) continue;
        if (isMachineLocalPath(f.path)) continue;      // 机器内部文件不进索引（见 isMachineLocalPath）
        const id = fileEntityKey(f.workspaceId, f.path);
        const rec = cachedEntityJson('file', f, fileHashKey(f));
        list.push({ kind: 'file', id, title: entityFilePathTitle(f.path), ...fileWorkspaceIdField(id, f.workspaceId), digest: rec.digest, size: entityUploadBytes('file', f, rec.json), updatedAt: Number(f.updatedAt) || 0 });
    }
    list.forEach((e) => { e.path = entityFileName(e.kind, e.id, undefined, e.digest); });
    stampEntrySeq(list, pack);
    return list;
}

/**
 * 给一份实体索引补上 `seq`（= 这条实体的"写序号"，计划 §4 的墓碑判据）。
 *
 * 值的来源分两种，**同一个来源必须在两条路径上给同一个值**（否则对端会在
 * "这条比墓碑新"上得出不同结论）：
 *   · 从本机 stores 算出来的索引（localEntityIndex）→ 记录自己身上的 `rev`；
 *   · 从一份 frame/pack 算出来的索引（packEntitiesFromPack）→ 壳记录上带的 `rev`
 *     （拉回来的 pack 由 pullEntityPack 从清单里抄好了，见那里的 entryRev）。
 *
 * ⚠️ 它**不进 digest**（entityJson 是白名单序列化），只进清单条目的元数据。
 */
export function stampEntrySeq(list, pack) {
    const entries = (pack && pack.entries) || null;
    (list || []).forEach((e) => {
        const src = e.kind === 'workspace'
            ? (pack.workspaces || []).find((w) => w && String(w.id) === String(e.id))
            : e.kind === 'conversation'
                ? (pack.conversations || []).find((c) => c && String(c.id) === String(e.id))
                : (pack.files || []).find((f) => f && fileEntityKey(f.workspaceId, f.path) === String(e.id));
        const fromRec = entityRevOf(src);
        const fromEntry = Number((entries && (entries[String(e.kind) + '|' + String(e.id)])) || 0) || 0;
        e.seq = Math.max(fromRec, fromEntry) || undefined;
        if (!e.seq) delete e.seq;
    });
}

export function manifestMatchesLocal(manifest) {
    if (!manifest) return false;
    // 有指纹就按指纹比：revision 会跨设备撞号，单独用它判断"没变化"会误判成
    // "远端没变"从而整份跳过拉取 —— 远端的新会话就永远进不来。
    if (manifest.digest) {
        return String(manifest.digest) === String(OFAI.settings.accountSyncDigest || '');
    }
    // 老清单没有指纹：退回原来的版本号 + 时间戳判断
    const rev = Number(OFAI.settings.accountSyncRevision) || 0;
    const at = Number(OFAI.settings.accountSyncUpdatedAt) || 0;
    return Number(manifest.revision) === rev && Number(manifest.updatedAt) === at;
}

/**
 * 远端清单里有没有**本机没有的**东西。
 *
 * 这个判断是两处数据安全修复的核心（照 Chromium Sync 的做法：判断依据必须是本地真实内容，
 * 不是"我记下来的指纹"；而"我比远端少"时绝不能往远端写）：
 *   ① 拉取预检：指纹记在酒馆账号设置里（服务端），换浏览器/隐私窗口/清了站点数据时它还在，
 *      本地却可能是空的。只看指纹就会跳过拉取 → 新设备永远拿不到数据。
 *   ② 推送闸门：本地比账号备份少的时候推上去，会把对端的内容整份抹掉。
 *
 * local 需要 { conversationIds:Set, fileKeys:Set, workspaceCount, emptyWorkspacesHash }；
 * 清单里 workspaces 只有整块哈希，所以用"空列表的哈希"来判断远端到底有没有工作区。
 */
export function manifestHasMoreThanLocal(manifest, local) {
    if (!manifest || !local) return false;
    // ── 新版清单（一个实体一个文件）：判据必须是 `entities`，不能是 chunks ──────────
    // 这是真机上"清单被一台只有 7 条正文的设备推成 7 条"的直接成因。
    // 拆分之后 `buildManifest()` 拿到的 pack 只带 revision/updatedAt/摘要那几个字段
    // （见 pushAccountPack 里的 manifestPack），`pack.conversations` / `pack.files` 根本不存在，
    // 于是写出去的 `chunks.conversations` / `chunks.files` 是 **hashOne([]) 或 undefined**
    // ——永远空。而这道闸门原来只看 chunks：空对象 ⇒ 一个键都没有 ⇒ 直接返回 false。
    // 结果：服务器清单上明明有 196 条实体、本机只有 7 条，闸门也判"服务器没有本机缺的东西"，
    // 推送照走，清单被改写成 7 条。chunks 只在"清单里没有 entities 的老形状"里出现（那时它记着逐会话/逐文件哈希），
    // 新版布局下它已经退化成"本机这一份 pack 的分块"，跟"服务器上有什么"无关。
    // 所以：有逐条索引时一律按逐条索引判（判据与 remoteManifestMissingLocal 同一套，
    // 也和 entityDiff 一样按 kind|id 比对，而不是只比总数）。
    const list = Array.isArray(manifest.entities) ? manifestEntityList(manifest) : null;
    if (list) {
        for (const e of list) {
            const kind = String(e.kind || '');
            const id = entityIdentity(e);
            if (!id) continue;
            if (kind === 'conversation') {
                if (!local.conversationIds || !local.conversationIds.has(id)) return true;
            } else if (kind === 'file') {
                // 机器内部文件不算"远端有本机没有的东西"（理由与下面 chunks 那段一致）。
                if (isMachineLocalFileKey(id)) continue;
                if (!local.fileKeys || !local.fileKeys.has(id)) return true;
            } else if (kind === 'workspace') {
                if (!(Number(local.workspaceCount) > 0)) return true;
            }
        }
        return false;
    }
    if (!manifest.chunks) return false;
    const convs = manifest.chunks.conversations || {};
    for (const id of Object.keys(convs)) {
        if (!local.conversationIds || !local.conversationIds.has(String(id))) return true;
    }
    const files = manifest.chunks.files || {};
    for (const key of Object.keys(files)) {
        // 机器内部文件不算"远端有本机没有的东西"：本机**有意**不持有它们
        // （`.ofai/conflicts/**` 是本机安全网、`conv-scroll.json` 是界面状态）。
        // 不跳过的话，升级后第一轮推送就会判成"服务器上还有 10 个我没读到的实体"
        // 而把推送闸门永久关死 —— 那比误推一次还糟（用户会一直看到"跳过写入"）。
        if (isMachineLocalFileKey(key)) continue;
        if (!local.fileKeys || !local.fileKeys.has(String(key))) return true;
    }
    const wsHash = manifest.chunks.workspaces;
    if (wsHash && local.emptyWorkspacesHash && wsHash !== local.emptyWorkspacesHash
        && !(Number(local.workspaceCount) > 0)) return true;
    return false;
}

/** 从本地 dumpStoreKeys() 的结果做成 manifestHasMoreThanLocal 需要的形状。 */
export function localIdsFromKeys(keys) {
    return {
        conversationIds: new Set((keys && keys.conversationIds) || []),
        fileKeys: new Set((keys && keys.fileKeys) || []),
        workspaceCount: Number((keys && keys.workspaceCount) || 0),
        emptyWorkspacesHash: hashOne([]),
    };
}

/** 从一份本地 pack 做成同样的形状（推送前用，此时 pack 已经建好了，不用再读一遍库）。 */
export function localIdsFromPack(pack) {
    return {
        conversationIds: new Set(((pack && pack.conversations) || []).map((c) => String(c.id))),
        fileKeys: new Set(((pack && pack.files) || []).map((f) => fileEntityKey(f.workspaceId, f.path))),
        workspaceCount: ((pack && pack.workspaces) || []).length,
        emptyWorkspacesHash: hashOne([]),
    };
}

// 旁路探针：几百字节，只带"清单是谁、什么版本"。地址不单独存设置 ——
// 它跟清单永远在同一个目录（都是 /api/files/upload 传上去的 user/files 平铺文件），
// 所以由清单的地址**推**出来即可，不必多存一个可能过期的设置字段。
export function revUrls() {
    const stored = String(OFAI.settings.accountSyncManifestUrl || '');
    const dir = stored.replace(/[^/]*$/, '');
    const list = [];
    if (dir) list.push(dir + REV_FILE);
    list.push('user/files/' + REV_FILE, '/files/' + REV_FILE, 'files/' + REV_FILE);
    return [...new Set(list)];
}

/**
 * 读版本探针。返回 { rev, url } 或 null。
 *
 * ⚠️ 返回 null 的含义是"探针读不到"，**不是**"远端没变化"。
 * 调用方必须退回"老实取整份清单"（见 pullAccountIfNewer 的 rev 预检）：
 * 老客户端 / 老服务器上根本没有这个文件，把它当成"没变化"会让对端的更新永远进不来。
 */
export async function fetchRevProbe() {
    for (const url of revUrls()) {
        syncRequestCounts.rev++;
        try {
            // 短超时：探针只有几百字节。超时后返回 null = "探针读不到"，调用方会退回老实取整份清单
            // （绝不把"读不到"当成"远端没变化"）—— 所以这里的超时是**安全**的，只是少了一次加速。
            const res = await fetch(url, { method: 'GET', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS) });
            if (!res.ok) continue;
            const text = await res.text();
            const r = JSON.parse(text);
            // 只认自家形状。老清单/别的东西回 200 时不能被当成探针。
            // ⚠️ `tombstoneSeq` 一并带出去（**只是把已经读到的字段原样交出去，判据一个字不改**）：
            // 调用方靠它决定"要不要为墓碑再走一次完整拉取"。少了它这条判据在"拿探针短路"那一支
            // 就看不到墓碑序号，只能等下一次完整拉取才处理删除（用户看到的是"删掉的过一会儿才同步"）。
            if (r && r.magic === 'OFAI' && r.kind === REV_KIND) {
                return { rev: r, url, bytes: text.length, tombstoneSeq: Number(r.tombstoneSeq) || 0 };
            }
            return null;
        } catch { /* try next */ }
    }
    return null;
}

// ── 墓碑文件的读写（计划 §4）───────────────────────────────────────────────
// 地址口径与探针一致：跟清单永远在同一个目录里，由清单的地址**推**出来，不另存一个设置字段
// （多一个字段就多一个可能过期的东西）。
export function tombstoneUrls() {
    const stored = String(OFAI.settings.accountSyncManifestUrl || '');
    const dir = stored.replace(/[^/]*$/, '');
    const list = [];
    if (dir) list.push(dir + TOMBSTONE_FILE);
    list.push('user/files/' + TOMBSTONE_FILE, '/files/' + TOMBSTONE_FILE, 'files/' + TOMBSTONE_FILE);
    return [...new Set(list)];
}

/**
 * 取远端墓碑文件并**并进本机表**。返回 { entries, files, merged, seq, error } 或 null。
 *
 * 返回 null 的含义是"远端没有这份文件 / 没读到"——**不是**"远端没有删除"。
 * 调用方（pullRemoteAny）必须把它当成"这次不应用墓碑"，而不是"墓碑是空的"：
 * 空数组会让 applyTombstones 什么都不做（安全），但如果顺手把本机墓碑表也清掉就危险了。
 * 失败时本机表**一个字节都不动**。
 *
 * 为什么要回传 entries 而不是让调用方自己查本机表：本机表里可能有**这一次刚并进来**的条目，
 * 而这些条目对应的本机记录正是要删的那些 —— 直接拿合并后的 entries 去应用，口径只有一处。
 */
export async function fetchRemoteTombstones() {
    for (const url of tombstoneUrls()) {
        syncRequestCounts.tombstones++;
        try {
            // 短超时：墓碑文件很小（一条只有 {kind,id,seq}）。超时后返回 null = "这次不应用墓碑"，
            // 本机墓碑表一个字节都不动（绝不是"墓碑是空的"）—— 所以给短预算是安全的。
            const res = await fetch(url, { method: 'GET', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS) });
            if (!res.ok) continue;
            const text = await res.text();
            const parsed = JSON.parse(text);
            // 只认自家形状（老客户端/别的文件回 200 时不能被当成墓碑）。
            if (!parsed || parsed.magic !== 'OFAI' || parsed.kind !== TOMBSTONE_KIND || !Array.isArray(parsed.entries)) continue;
            const merged = mergeTombstones(parsed.entries);
            OFAI.settings.accountSyncTombstoneSeq = merged.seq;
            ST.lastPublishedTombstoneSeq = Math.max(ST.lastPublishedTombstoneSeq, merged.seq);
            return { entries: parsed.entries, bytes: text.length, merged };
        } catch { /* try next */ }
    }
    return null;
}

/**
 * 把本机墓碑表写上去（**合并后的全集**，不是增量）。
 *
 * 为什么写全集：墓碑是永久保留的，文件本身很小（一条 `{kind,id,seq}`，真机量级一年也就几百条）；
 * 而"写增量"要在服务端做合并 —— 服务端只是一个静态文件接口，没有这个能力，
 * 而"谁后写谁赢"的整份覆盖会丢掉别人的墓碑（删除就被复活了）。所以本地合并、整份覆盖。
 *
 * 只有"本机序号 ≥ 远端序号"时才写 —— 否则会把对端更新的墓碑覆盖掉。
 */
export async function pushTombstones(remoteSeq) {
    const local = tombstoneState();
    if (!local.count) return null;
    if (local.seq <= Number(remoteSeq || 0)) return null;
    /* 只写**最近 N 条**，和 publish.js 里 root.deletions 的保留期同一口径。
     * 本机墓碑表只增不减，一旦被灌进上千条（2026-12-04 现场 1601 条），这个文件就会
     * 一直是 1600+ —— 每台设备打开抄一遍、再原样写回，删除记录永远不缩，索引被反复
     * "删了又补回来"。retention 是还没有 peer checkpoint 之前的兜底：丢掉的只是
     * "很久以前删过什么"的记忆，不丢任何实体。 */
    const 墓碑上限 = Number(globalThis.__ofaiDelRetention || 200);
    const 写出条目 = tombstoneEntries()
        .sort((a, b) => (Number(b && b.seq) || 0) - (Number(a && a.seq) || 0))
        .slice(0, 墓碑上限);
    globalThis.__ofaiTombPush = { 表里: local.count, 写出: 写出条目.length };
    const body = JSON.stringify({
        magic: 'OFAI',
        kind: TOMBSTONE_KIND,
        baseSeq: local.seq,
        entries: 写出条目,
    });
    try {
        // ⚠️ 墓碑文件**不跟着退避**（allowRetry: false）。为什么与实体区别对待：
        // 一次删除已经在本机生效、墓碑也留在本机表里，下一轮推送会再写一次；
        // 而墓碑文件写失败时**清单绝不能先写上去**（顺序在 pushAccountPack 里守着），
        // 所以这一条不值得让用户多等 30 秒 —— 宁可这轮不写，下一轮再来。
        const out = await uploadWithBackoff(TOMBSTONE_FILE, body, { allowRetry: false });
        ST.lastPublishedTombstoneSeq = Math.max(ST.lastPublishedTombstoneSeq, local.seq);
        return { url: out.path || ('/files/' + TOMBSTONE_FILE), bytes: body.length, seq: local.seq, count: local.count };
    } catch (e) {
        // 墓碑写不上 = 这次删除传不出去，下一轮再试（删除在本机已经生效，不会回退）。
        // 唯一的例外是"正在同步"：它必须留痕（见 ST.syncInProgressSeenAt 的用法），
        // 否则上层会把这次跳过当成"写过了"，从而敢把清单写上去。
        if (e && e.syncInProgress) ST.syncInProgressSeenAt = Date.now();
    }
    return null;
}

// ── 清单分片（计划「阶段 3」）──────────────────────────────────────────────────
// 为什么必须分：单清单按每条约 950 字节算，一万条会话就是 ~9.5MB 的一个 JSON。
// 那时候**改一条会话就要重写这 9.5MB**，启动读它也是 9.5MB —— 两头都崩。
// 分片之后：改一条只重写它所属工作区那一片（几十 KB），启动时清单没变就只花一个 HEAD。
//
// 文件名只能平铺（SillyTavern 的文件名校验不允许斜杠），所以用前缀而不是目录。
// 工作区 id 先过 safeSegment 再挂摘要后缀：safeSegment 会丢字符，光靠它不同 id 可能撞名。

export { INDEX_ROOT_FILE } from './shard-io.js';
export { INDEX_SHARD_PREFIX } from './shard-io.js';
export { manifestShardDigests } from './shard-io.js';
export { loadShardDigests } from './shard-io.js';
export { saveShardDigests } from './shard-io.js';
export { shardEntityCache } from './shard-io.js';
export { shardFileName } from './shard-io.js';
export { groupEntitiesByWorkspace } from './shard-io.js';
export { ROOT_CKPT_KEY } from './shard-io.js';
export { ROOT_CKPT_TTL_MS } from './shard-io.js';
export { saveRootCheckpoint } from './shard-io.js';
export { loadRootCheckpoint } from './shard-io.js';
export { readShardRoot } from './shard-io.js';
export { lastRootReadStatus } from './shard-io.js';
export { indexReadSnapshot } from './shard-io.js';
export { slimIndexEntity } from './shard-io.js';
export { readShard } from './shard-io.js';
export { readIndex } from './shard-io.js';
export { pushManifestSharded } from './shard-io.js';
export { SHARD_CACHE_DB } from './shard-io.js';
export { openShardCacheDb } from './shard-io.js';
export { shardCachePersist } from './shard-io.js';
export { shardCacheLoad } from './shard-io.js';
export { fetchManifestSharded } from './shard-io.js';
