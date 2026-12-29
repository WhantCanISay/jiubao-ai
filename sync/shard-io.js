// 从 sync/wire.js 按职责拆出来的：INDEX_ROOT_FILE / INDEX_SHARD_PREFIX / manifestShardDigests / loadShardDigests / saveShardDigests / shardEntityCache / shardFileName / groupEntitiesByWorkspace / ROOT_CKPT_KEY / ROOT_CKPT_TTL_MS / saveRootCheckpoint / loadRootCheckpoint / readShardRoot / indexReadSnapshot / slimIndexEntity / readShard / readIndex / pushManifestSharded / SHARD_CACHE_DB / openShardCacheDb / shardCachePersist / shardCacheLoad / fetchManifestSharded
import { OFAI } from '../src/state.js';
import { SHARD_READ_CONCURRENCY, SHORT_READ_TIMEOUT_MS, MANIFEST_READ_TIMEOUT_MS, ST, digestShort, readAbortSignal, requestHeaders, syncRequestCounts } from './base.js';
import { safeSegment } from './auto.js';
import { pullEntityIfStale } from './sync.js';
import { recordTombstones } from '../src/persist.js';
import { applyPackToStores } from './apply.js';
import { addLog } from '../ui/log.js';
import { accountScopedName } from '../src/account-scope.js';
// 源文件里自己导出的名字（循环导入，只在函数体里取）
import { hashOne } from './wire.js';

export const INDEX_ROOT_FILE = 'ofai-account-index-root.json';

export const INDEX_SHARD_PREFIX = 'ofai-account-index-ws-';
/** 分片名 → 上次真的写上去那份的摘要（本轮页面生命周期内有效）。 */

/** 分片名 → 上次真的写上去那份的摘要（本轮页面生命周期内有效）。 */
export const manifestShardDigests = new Map();
// 摘要**落盘**：只放内存的话，每次刷新页面第一次推送都要把所有分片重传一遍
// （测试台 107 个工作区 = 107 个上传请求，比原来传 1 个整清单还糟）。

export function loadShardDigests() {
    const saved = OFAI.settings.accountSyncShardDigests;
    if (saved && typeof saved === 'object') {
        for (const k of Object.keys(saved)) manifestShardDigests.set(k, String(saved[k]));
    }
}

export function saveShardDigests() {
    try { OFAI.settings.accountSyncShardDigests = Object.fromEntries(manifestShardDigests); } catch { }
}
loadShardDigests();
/** 拼好的整份清单（内存），配合 ST.shardRootEtag 实现"没变就一个 HEAD 结束"。 */
/** 分片名 → { digest, list }：摘要对得上就不用重新下载那一片。 */

/** 分片名 → { digest, list }：摘要对得上就不用重新下载那一片。 */
export const shardEntityCache = new Map();


export function shardFileName(wsKey) {
    const key = String(wsKey);
    return INDEX_SHARD_PREFIX + safeSegment(key, 40) + '-' + digestShort(hashOne(key)) + '.json';
}

/** 条目按"归属哪个工作区"分组：会话看 workspaceId，文件看 id 里的 `wsId\0path`，工作区自己单独一组。 */

/** 条目按"归属哪个工作区"分组：会话看 workspaceId，文件看 id 里的 `wsId\0path`，工作区自己单独一组。 */
export function groupEntitiesByWorkspace(entities) {
    const groups = new Map();
    (entities || []).forEach((e) => {
        if (!e || !e.kind) return;
        let wsKey = '__root__';
        if (e.kind === 'conversation') wsKey = String(e.workspaceId || '__nows__');
        else if (e.kind === 'file') {
            const raw = String(e.id == null ? '' : e.id);
            const cut = raw.indexOf('\u0000');
            wsKey = cut > 0 ? raw.slice(0, cut) : '__nows__';
        }
        if (!groups.has(wsKey)) groups.set(wsKey, []);
        groups.get(wsKey).push(e);
    });
    return groups;
}

/** 写分片清单。返回 root 的地址；`null` = 走不了分片（交给旧的单文件路径）。 */
/**
 * 只读清单的 root（不拉任何分片）。
 *
 * 为什么需要它：判断"这一片要不要重写"必须拿**服务器上那份的真实摘要**比，
 * 不能拿本机记的。本机那份会漂（跨页面、跨逻辑、跨设备），而一次误判的代价是
 * 用户的改动永远传不上去 —— 测试台就是这样：新摘要明明算出来了，本地记忆却说"没变"。
 */
/**
 * 清单根（index root，约 18KB，里面是各分片的摘要）。
 *
 * `maxAgeMs > 0` 时走内存缓存 —— 这条缓存是给**批量读场景**用的：
 * 搜一个目录要逐个文件校验，`pullEntityIfStale` 每次都要查一次这个根，
 * 不缓存的话 40 个文件就是 40 次 root 请求，串在隧道上一个目录能卡好几分钟。
 * 推送路径必须拿最新的根（要跟服务器上的分片摘要比），所以那边传 0 或干脆不传。
 */

/* ── 每设备 checkpoint（对应协议里的 `_local/<replication-id>`）───────────────
 * 根清单 + 它的 ETag 落在本机 localStorage：冷启动第一次读索引时先发 HEAD，
 * 服务端没变就直接用本地这份（一个字节正文都不用下）。这是"打开不再全量读索引"
 * 的前半段；后半段是按需读分片（`readIndex` 只读 `__root__`）。
 * 存 6 小时以内的才算数：太久不用就当不知道，老老实实 GET 一遍。 */

export const ROOT_CKPT_KEY = 'ofai_root_ckpt_v1';

export const ROOT_CKPT_TTL_MS = 6 * 60 * 60 * 1000;

export function saveRootCheckpoint(etag, root) {
    try {
        if (!etag || !root || !Array.isArray(root.shards)) return;
        localStorage.setItem(ROOT_CKPT_KEY, JSON.stringify({ etag, at: Date.now(), root }));
    } catch { /* 存不下（配额/隐私模式）就当没有 */ }
}

export function loadRootCheckpoint() {
    try {
        const raw = localStorage.getItem(ROOT_CKPT_KEY);
        if (!raw) return null;
        const o = JSON.parse(raw);
        if (!o || !o.etag || !o.root || !Array.isArray(o.root.shards)) return null;
        if (Date.now() - (Number(o.at) || 0) > ROOT_CKPT_TTL_MS) return null;
        return o;
    } catch { return null; }
}
// 冷启动：把 checkpoint 塞进内存，让下面走 HEAD 而不是 GET
try {
    const ck = loadRootCheckpoint();
    if (ck) {
        if (!ST.shardRootMemo.value) ST.shardRootMemo = { at: 0, value: ck.root };
        if (!ST.shardRootEtag) ST.shardRootEtag = ck.etag;
    }
} catch { /* ignore */ }


/* ── 上一次读根索引的**真实结果** ─────────────────────────────────────────────
 * 为什么要单独记：`readShardRoot()` 读不到一律返回 null，而 null 有两种截然不同的含义 ——
 *   · HTTP 404：服务器上**确实没有**这份索引（全新账号、换了账号、刚被清空）
 *   · 网络失败 / 5xx / 半截 JSON：不知道服务器上有什么（危险，必须 fail-closed）
 * 发布前那道"读不到根就不许写"的闸（publish.js 的 no-root）原来把两者当一件事，
 * 于是**全新账号第一次开漫游永远发不出去**：正文一个个都传上去了，索引一条都没写，
 * 换台设备看过去空空如也（2026-12-08 官方主分支 1.19.1 新账号实测，`refused:"no-root"`，
 * 服务器上 5 个实体文件 + rev 探针都在，就是没有 index-root）。
 */
const lastRootRead = { at: 0, status: 0, err: '' };
export function lastRootReadStatus() { return { ...lastRootRead }; }

export async function readShardRoot(maxAgeMs = 0) {
    if (maxAgeMs > 0 && ST.shardRootMemo.value && (Date.now() - ST.shardRootMemo.at) < maxAgeMs) {
        return ST.shardRootMemo.value;
    }
    /* 内存那份被清过（发布会把 memo 置空，见 publish.js 末尾）也要能用 checkpoint：
     * 否则"冷启动只发 HEAD"这件事只在页面第一次加载时成立，一发布就退回去了。 */
    if (!ST.shardRootMemo.value) {
        try {
            const ck = loadRootCheckpoint();
            if (ck) {
                ST.shardRootMemo = { at: 0, value: ck.root };
                if (!ST.shardRootEtag) ST.shardRootEtag = ck.etag;
            }
        } catch { /* 没有 checkpoint 就老实 GET */ }
    }
    /* ── 先问一句"变了没有" ──────────────────────────────────────────────────
     * 根目录本身 22 KB、150 多个分片条目。只要有一台设备改过一个名字，这份就变；
     * 但绝大多数时候它没变。所以：
     *
     *   ① 手里已经有上次那份 → 先发 HEAD 比 ETag（只看响应头，几十字节）
     *   ② ETag 一样     → 直接用手里那份，22 KB 一个字节都不下载
     *   ③ ETag 不一样   → 才 GET
     *
     * 这一步就是"索引本身也过一遍哈希比较"。少了它，每次打开都是一次 22 KB 的下载 ——
     * 局域网里看不出来，走隧道就明显了。
     */
    if (ST.shardRootMemo.value) {
        try {
            syncRequestCounts.manifest++;
            const head = await fetch('user/files/' + INDEX_ROOT_FILE, {
                method: 'HEAD', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS),
            });
            const et = (head && head.ok) ? String(head.headers.get('etag') || '') : '';
            if (et && ST.shardRootEtag && et === ST.shardRootEtag) {
                ST.shardRootMemo = { at: Date.now(), value: ST.shardRootMemo.value };
                // 顺带把删除清单灌进墓碑表：这次没下载正文，但"谁被删了"必须照样认
                try {
                    const cur = ST.shardRootMemo.value;
                    if (cur && Array.isArray(cur.deletions) && cur.deletions.length) recordTombstones(cur.deletions, { seed: true });
                } catch { /* ignore */ }
                saveRootCheckpoint(et, ST.shardRootMemo.value);
                return ST.shardRootMemo.value;
            }
        } catch { /* 问不到就走下面的 GET */ }
    }
    try {
        syncRequestCounts.manifest++;
        const res = await fetch('user/files/' + INDEX_ROOT_FILE, {
            cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS),
        });
        // 记下这一次到底是"没有"还是"读不到"（发布闸要用，见 lastRootReadStatus）
        lastRootRead.at = Date.now();
        lastRootRead.status = Number(res && res.status) || 0;
        lastRootRead.err = '';
        if (!res.ok) return null;
        // 不能直接 res.json()：隧道上偶发拿到空 body / 半截 JSON，`Unexpected end of input`
        // 会一路抛到发布流程里，整次回写就废（现场：写后自检根本没跑到）。
        const text = await res.text();
        if (!text) { lastRootRead.err = 'empty-body'; return null; }
        let obj = null;
        try { obj = JSON.parse(text); } catch { lastRootRead.err = 'bad-json'; return null; }
        const ok = obj && Array.isArray(obj.shards) ? obj : null;
        if (!ok) { lastRootRead.err = 'bad-shape'; return null; }
        if (ok) {
            ST.shardRootMemo = { at: Date.now(), value: ok };
            ST.shardRootEtag = String(res.headers.get('etag') || '');
            saveRootCheckpoint(ST.shardRootEtag, ok);
            /* 删除清单随根一起回来：别的设备删掉的东西，这一台必须也认，
             * 否则它下一次推送就会按"清单里没有 → 从旧分片补回来"把删掉的复活。 */
            try {
                if (Array.isArray(ok.deletions) && ok.deletions.length) recordTombstones(ok.deletions, { seed: true });
            } catch { /* 墓碑写失败不该让读索引失败 */ }
        }
        return ok;
    } catch (e) {
        lastRootRead.at = Date.now();
        lastRootRead.status = 0;
        lastRootRead.err = String((e && (e.name || e.message)) || e || 'fetch-threw');
        return null;
    }
}

/* ── 索引读取：界面列清单只走这一条 ────────────────────────────────────────────
 *
 * 服务器上的分片索引本来就是「目录 + 每片的摘要」，天然适合按需读：
 *
 *   根 index-root（约 22 KB）      列出 154 个分片，每片带 path + digest + count
 *     └ __root__ 片（约 35 KB）    全部工作区的名字
 *          └ 每个工作区一片         该工作区下的会话名 + 文件名
 *
 * 所以列工作区只要「根 + __root__」两个请求，展开某个工作区再读那一份。
 * 以前界面是反过来做的：读本地 IndexedDB，一个工作区一次查询（真机 83 次）。
 *
 * **哈希比较在这条路上是硬要求**：根带 ETag，每片带 digest。拿服务器给的摘要跟
 * 本地缓存里的比，一样就直接用本地那份，一个字节都不下载 —— 刷新页面第二次打开，
 * 通常就是「1 个 HEAD + 内存命中」的事。
 *
 * 正文一律不在这里取。这里返回的每一条都只有 id / 名字 / 归属 / 摘要 / 大小 / 时间，
 * 够画列表；用户真点开某一条时才走 pullEntityIfStale 去取正文。
 */

/** 这一轮索引读取的账：发了几个请求、命中几次本地、下载了多少字节。 */

/** 这一轮索引读取的账：发了几个请求、命中几次本地、下载了多少字节。 */
export function indexReadSnapshot() { return { ...indexReadStats }; }

/** 只保留界面上真正要用的字段。清单里那些 bodyMissing / __mirrorOf / seq 不进列表。 */

/** 只保留界面上真正要用的字段。清单里那些 bodyMissing / __mirrorOf / seq 不进列表。 */
export function slimIndexEntity(e) {
    if (!e || !e.kind) return null;
    const out = { kind: e.kind, id: e.id != null ? e.id : e.name, title: e.title == null ? '' : String(e.title) };
    if (e.kind === 'conversation' || e.kind === 'file') {
        let ws = e.workspaceId;
        if (ws == null && e.kind === 'file') {
            const raw = String(e.id == null ? '' : e.id);
            const cut = raw.indexOf('\u0000');
            ws = cut > 0 ? raw.slice(0, cut) : '';
        }
        out.workspaceId = ws == null ? '' : String(ws);
    }
    if (e.digest) out.digest = String(e.digest);
    if (e.size != null) out.size = Number(e.size) || 0;
    if (e.updatedAt != null) out.updatedAt = Number(e.updatedAt) || 0;
    return out;
}

/**
 * 读一份分片的条目列表，摘要对得上就不下载。
 * 返回 `{ list, hit }`；`list === null` 表示这份没读到（网络错 / 404）。
 */

/**
 * 读一份分片的条目列表，摘要对得上就不下载。
 * 返回 `{ list, hit }`；`list === null` 表示这份没读到（网络错 / 404）。
 */
export async function readShard(path, digest) {
    const memo = shardEntityCache.get(path);
    if (memo && String(memo.digest) === String(digest)) {
        ST.indexReadStats.hits += 1;
        return { list: memo.list, hit: true };
    }
    const disk = await shardCacheLoad(path, digest);
    if (disk) {
        shardEntityCache.set(path, { digest, list: disk });
        ST.indexReadStats.hits += 1;
        return { list: disk, hit: true };
    }
    try {
        ST.indexReadStats.requests += 1;
        const r = await fetch('user/files/' + path, { cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS) });
        if (!r.ok) return { list: null, hit: false };
        const text = await r.text();
        ST.indexReadStats.bytes += text.length;
        const obj = JSON.parse(text);
        const list = Array.isArray(obj.entities) ? obj.entities : [];
        shardEntityCache.set(path, { digest, list });
        void shardCachePersist(path, digest, list);
        return { list, hit: false };
    } catch { return { list: null, hit: false }; }
}

/**
 * 按需读索引。**界面列清单只该走这里。**
 *
 * @param {object} opts
 * @param {string[]} [opts.wsIds]     要读哪些工作区的片（不传就只读工作区那一层）
 * @param {boolean}  [opts.withRoot]  要不要读 `__root__` 片（= 全部工作区的名字），默认 true
 * @param {number}   [opts.maxAgeMs]  根目录的内存缓存时长；0 = 每次都比 ETag
 * @returns {Promise<{
 *   ok: boolean, partial: boolean,
 *   workspaces: Array,                 // 工作区索引：{ kind, id, title, digest, size, updatedAt }
 *   convs: Map<string, Array>,         // wsId → 会话索引
 *   files: Map<string, Array>,         // wsId → 文件索引
 *   missing: string[],                 // 没读到的工作区片
 *   requests: number, hits: number, bytes: number,
 * }>}
 */

/**
 * 按需读索引。**界面列清单只该走这里。**
 *
 * @param {object} opts
 * @param {string[]} [opts.wsIds]     要读哪些工作区的片（不传就只读工作区那一层）
 * @param {boolean}  [opts.withRoot]  要不要读 `__root__` 片（= 全部工作区的名字），默认 true
 * @param {number}   [opts.maxAgeMs]  根目录的内存缓存时长；0 = 每次都比 ETag
 * @returns {Promise<{
 *   ok: boolean, partial: boolean,
 *   workspaces: Array,                 // 工作区索引：{ kind, id, title, digest, size, updatedAt }
 *   convs: Map<string, Array>,         // wsId → 会话索引
 *   files: Map<string, Array>,         // wsId → 文件索引
 *   missing: string[],                 // 没读到的工作区片
 *   requests: number, hits: number, bytes: number,
 * }>}
 */
export async function readIndex(opts = {}) {
    const startedAt = Date.now();
    ST.indexReadStats = { requests: 0, hits: 0, bytes: 0, lastAt: 0 };
    const root = await readShardRoot(Number(opts.maxAgeMs) || 0);
    if (!root || !Array.isArray(root.shards)) {
        return { ok: false, partial: false, workspaces: [], convs: new Map(), files: new Map(), missing: [], requests: ST.indexReadStats.requests, hits: ST.indexReadStats.hits, bytes: ST.indexReadStats.bytes, ms: Date.now() - startedAt };
    }
    const byWsId = new Map();
    for (const sh of root.shards) {
        if (sh && sh.path) byWsId.set(String(sh.wsId || ''), sh);
    }

    const workspaces = [];
    const convs = new Map();
    const files = new Map();
    const missing = [];
    const jobs = [];

    if (opts.withRoot !== false) {
        const rootShard = byWsId.get('__root__');
        if (rootShard) {
            jobs.push(readShard(String(rootShard.path), String(rootShard.digest || '')).then((r) => {
                if (!r.list) { missing.push('__root__'); return; }
                for (const e of r.list) {
                    const s = slimIndexEntity(e);
                    if (s && s.kind === 'workspace') {
                        // 条数取自**根索引的分片元信息**，不是分片正文 ——
                        // 这样"读根"一次就能给全部工作区报数，不必逐个打开分片。
                        const meta = byWsId.get(String(s.id));
                        if (meta) {
                            if (meta.convCount != null) s.convCount = Number(meta.convCount) || 0;
                            if (meta.count != null) s.entityCount = Number(meta.count) || 0;
                        }
                        workspaces.push(s);
                    }
                }
            }));
        }
    }

    const want = Array.isArray(opts.wsIds) ? opts.wsIds.map(String) : [];
    for (const wsId of want) {
        const sh = byWsId.get(wsId);
        if (!sh) { missing.push(wsId); continue; }
        jobs.push(readShard(String(sh.path), String(sh.digest || '')).then((r) => {
            if (!r.list) { missing.push(wsId); return; }
            const cs = [];
            const fs = [];
            for (const e of r.list) {
                const s = slimIndexEntity(e);
                if (!s) continue;
                if (s.kind === 'conversation') cs.push(s);
                else if (s.kind === 'file') fs.push(s);
                else if (s.kind === 'workspace' && !workspaces.some((w) => w.id === s.id)) workspaces.push(s);
            }
            cs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            fs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            convs.set(wsId, cs);
            files.set(wsId, fs);
        }));
    }

    await Promise.all(jobs);
    ST.indexReadStats.lastAt = Date.now();
    // wsId -> { count, convCount }：给"分片里有、但没有工作区实体"的那些工作区用
    // （它们进不了 workspaces 列表，却仍然要显示条数）。
    const shardStats = new Map();
    for (const sh of root.shards) {
        if (!sh || !sh.wsId) continue;
        shardStats.set(String(sh.wsId), {
            count: Number(sh.count) || 0,
            convCount: sh.convCount == null ? null : Number(sh.convCount) || 0,
        });
    }
    return {
        ok: true,
        partial: missing.length > 0,
        workspaces,
        shardStats,
        convs,
        files,
        missing,
        requests: ST.indexReadStats.requests,
        hits: ST.indexReadStats.hits,
        bytes: ST.indexReadStats.bytes,
        ms: Date.now() - startedAt,
    };
}


export async function pushManifestSharded(manifest) {
    // 真正干活的是 sync/publish.js（索引写入的唯一入口：校验 → 写 → 自检）。
    // 这里只做转发：wire.js 负责"传输"，发布策略不在这份文件里。
    const m = await import('./publish.js');
    return m.publishIndex(manifest);
}

/**
 * 读分片清单，拼回**旧的单清单形状**（下游一行都不用改）。
 *
 * 没变的情况走 `HEAD` 比 ETag：一个几十字节的响应就结束，这是"只比不传"的正解
 * （浏览器侧拿不到 304，HEAD + ETag 能做到同一件事）。
 */
/**
 * 分片索引的本地持久缓存。
 *
 * 为什么要有它：分片索引只存在内存（shardEntityCache）时，每次打开酒馆都得把
 * 服务器上所有分片重新读一遍 —— 工作区越多越慢，而其中绝大多数分片一个字节都没变。
 * 有了它，清单没变的情形就是「一个 HEAD 比 ETag」结束，重启也一样。
 *
 * 单独开一个库，不动主库（主库版本升级要走迁移，为一个纯缓存不值当）。
 * digest 对不上就整条丢掉重读 —— 缓存永远不能成为「用了旧内容」的来源。
 */

/**
 * 分片索引的本地持久缓存。
 *
 * 为什么要有它：分片索引只存在内存（shardEntityCache）时，每次打开酒馆都得把
 * 服务器上所有分片重新读一遍 —— 工作区越多越慢，而其中绝大多数分片一个字节都没变。
 * 有了它，清单没变的情形就是「一个 HEAD 比 ETag」结束，重启也一样。
 *
 * 单独开一个库，不动主库（主库版本升级要走迁移，为一个纯缓存不值当）。
 * digest 对不上就整条丢掉重读 —— 缓存永远不能成为「用了旧内容」的来源。
 */
export const SHARD_CACHE_DB = 'ofai-shard-cache';

export async function openShardCacheDb() {
    if (ST.shardCacheDb) return ST.shardCacheDb;
    if (!ST._shardCacheOpening) {
        ST._shardCacheOpening = (async () => {
            // 索引缓存含工作区/会话标题、键名和分片摘要，也属于账号资料。
            // 用与主库相同的认证账号分区，不能把上一位登录者的索引交给下一位。
            const dbName = await accountScopedName(SHARD_CACHE_DB);
            return await new Promise((resolve, reject) => {
                if (!globalThis.indexedDB) { reject(new Error('no-idb')); return; }
                const req = indexedDB.open(dbName, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('shards')) db.createObjectStore('shards', { keyPath: 'path' });
                };
                req.onsuccess = () => { ST.shardCacheDb = req.result; resolve(ST.shardCacheDb); };
                req.onerror = () => reject(req.error || new Error('open-failed'));
            });
        })().finally(() => { ST._shardCacheOpening = null; });
    }
    return ST._shardCacheOpening;
}

export async function shardCachePersist(path, digest, list) {
    try {
        const db = await openShardCacheDb();
        await new Promise((res) => {
            const tx = db.transaction('shards', 'readwrite');
            tx.objectStore('shards').put({ path, digest, list, at: Date.now() });
            tx.oncomplete = () => res(); tx.onerror = () => res(); tx.onabort = () => res();
        });
    } catch { /* 缓存写不进去不影响正事 */ }
}

export async function shardCacheLoad(path, digest) {
    try {
        const db = await openShardCacheDb();
        const rec = await new Promise((res) => {
            const tx = db.transaction('shards', 'readonly');
            const rq = tx.objectStore('shards').get(path);
            rq.onsuccess = () => res(rq.result || null);
            rq.onerror = () => res(null);
        });
        if (rec && String(rec.digest) === String(digest) && Array.isArray(rec.list)) return rec.list;
    } catch { /* 读不到就当没缓存 */ }
    return null;
}


export async function fetchManifestSharded(opts = {}) {
    const base = 'user/files/' + INDEX_ROOT_FILE;
    const 记 = (state, reason) => { ST.shardReadState = state; ST.shardReadReason = reason || ''; };
    let head = null;
    try {
        head = await fetch(base, { method: 'HEAD', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS) });
    } catch (e) { 记('failed', '根索引 HEAD 失败/超时：' + ((e && e.message) || e)); return null; }
    if (!head || !head.ok) {
        // 只有明确的 404 才等于"服务器上没有分片清单"——那是第一次用、该交给旧路径。
        // 5xx/403 是读失败：拿它当"没有清单"去推，就会把服务器当成空的。
        if (head && head.status === 404) { 记('absent', '根索引 404'); return null; }
        记('failed', '根索引 HEAD HTTP ' + (head && head.status));
        return null;
    }
    const etag = String(head.headers.get('etag') || '');
    // 懒加载读出来的那份带 partial 标记，不能当成"完整清单"交给推送侧
    // —— 推送要拿它算差集，漏掉的实体会被判成"服务器上没有"，后果是重传或误删。
    const memoUsable = ST.shardManifestMemo && !(opts.full && ST.shardManifestMemo.partial);
    if (memoUsable && etag && etag === ST.shardRootEtag) { 记('ok', '命中内存缓存'); return ST.shardManifestMemo; }
    let root = null;
    try {
        const res = await fetch(base, { cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(MANIFEST_READ_TIMEOUT_MS) });
        if (!res.ok) { 记('failed', '根索引 GET HTTP ' + res.status); return null; }
        root = await res.json();
    } catch (e) { 记('failed', '根索引 GET 失败/超时：' + ((e && e.message) || e)); return null; }
    if (!root || !Array.isArray(root.shards)) { 记('failed', '根索引形状不对'); return null; }
    // 分片并行读。原来是逐个 await：工作区一多就是串行的几十上百轮，
    // 整份清单的读取时间被拖成"分片数 × 单个往返"。
    // 10 路已经足够把局域网这段压到一次往返的量级，又不会把酒馆打出一片排队
    // （静态文件由同一个 node 进程发，并发开太大反而是自己挤自己）。
    // ── 懒加载：启动时只读"当前工作区 + 全局片" ────────────────────────────────
    // 上百个工作区时，把全部分片读一遍要一秒多，而其中绝大多数跟当前这次打开毫无关系。
    // 只读当前工作区不会丢东西：没读到的分片对应的工作区，本机本来就有占位记录，
    // 合并时按本机那一份保留（见 applyPackToStores 的合并口径）。
    // ⚠️ 走这条路读出来的清单一定带 partial: true，推送侧会据此强制重读完整清单。
    let lazySkipped = 0;
    let shardList = root.shards.filter((sh) => sh && sh.path);
    if (opts.lazy) {
        let want = '';
        try { want = String(shardFileName(OFAI.currentWorkspaceId || '__nows__')); } catch { want = ''; }
        shardList = shardList.filter((sh) => {
            const id = String(sh.wsId || '');
            if (id === '__root__' || id === '__nows__' || String(sh.path) === want) return true;
            lazySkipped += 1;
            return false;
        });
    }
    const parts = new Array(shardList.length);
    let missingShard = 0;
    let cursor = 0;
    const workers = Math.max(1, Math.min(SHARD_READ_CONCURRENCY, shardList.length));
    await Promise.all(Array.from({ length: workers }, async () => {
        for (;;) {
            const i = cursor++;
            if (i >= shardList.length) return;
            const sh = shardList[i];
            const hit = shardEntityCache.get(sh.path);
            if (hit && hit.digest === sh.digest) { parts[i] = hit.list; continue; }
            // 内存没有就翻本地缓存：重启之后这一层才是"清单没变 = 零请求"的关键。
            const disk = await shardCacheLoad(sh.path, sh.digest);
            if (disk) { shardEntityCache.set(sh.path, { digest: sh.digest, list: disk }); parts[i] = disk; continue; }
            try {
                const r = await fetch('user/files/' + sh.path, { cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(MANIFEST_READ_TIMEOUT_MS) });
                if (!r.ok) { missingShard += 1; continue; }
                const obj = await r.json();
                const list = Array.isArray(obj.entities) ? obj.entities : [];
                shardEntityCache.set(sh.path, { digest: sh.digest, list });
                void shardCachePersist(sh.path, sh.digest, list);
                parts[i] = list;
            } catch { missingShard += 1; }
        }
    }));
    const entities = [];
    for (const part of parts) if (part) entities.push(...part);
    if (missingShard) {
        // 少一片就宁可整份当"读失败"：拿残缺的清单去推，会把缺的那一片从索引里挤掉。
        记('failed', '有 ' + missingShard + ' 个分片没读到');
        addLog('账号清单：有 ' + missingShard + ' 个工作区的分片没读到', '这一轮按"清单读失败"处理，不写清单，下次再试。');
        return null;
    }
    const merged = { ...root, kind: 'account-manifest', entities };
    记('ok', '');
    if (lazySkipped) {
        merged.partial = true;
        merged.unreadShards = lazySkipped;
        // 估算没读到的条目数，给日志和诊断用
        merged.unreadEntities = (root.shards || []).reduce((n, x) => n
            + (shardList.some((y) => String(y.path) === String(x.path)) ? 0 : (Number(x.count) || 0)), 0);
    }
    ST.shardManifestMemo = merged;
    ST.shardRootEtag = etag;
    return merged;
}
