/**
 * 索引发布的**唯一入口**：校验 → 分片 → 写 root → 自检。
 *
 * 从 wire.js 拆出来的原因：sync/wire.js 已经 1400+ 行，读的人分不清"传输"和"发布策略"。
 * 这一块是全部写路径的收敛点，标准拓扑里对应"commit + checkpoint"那一步：
 *   - 写前：缩水闸门、墓碑闸门、占位条目剔除、字段补齐（都在 buildPlan 段里）
 *   - 写中：只重写摘要变了的片
 *   - 写后：重读 root 比对片数与条目数，对不上就抛错（绝不当成功）
 */
import { OFAI } from '../src/state.js';
import { ST, uploadWithBackoff, getClientId } from './base.js';
import { isTombstoned, setSyncStatus } from '../src/persist.js';
import { readSyncMeta } from '../persist/core.js';
import { addLog } from '../ui/log.js';
import {
    INDEX_ROOT_FILE, manifestShardDigests, saveShardDigests, shardFileName,
    groupEntitiesByWorkspace, hashOne, readShardRoot, readShard, lastRootReadStatus,
} from './wire.js';

/**
 * 实体的唯一键。**只此一份**：以前这个函数在文件里有三个写法，
 * 其中一处写成 `'\\u0000'`（字面上的反斜杠 + u0000，六个字符），和别处的真 NUL 对不上，
 * 于是"按墓碑列表过滤分片"这段逻辑从来没匹配到过 —— 删了等于没删。
 */
const KSEP = '\u0000';
const entityKeyOf = (e) => String((e && e.kind) || '') + KSEP + String((e && (e.id != null ? e.id : e.path)) || '');

/**
 * 两条会话条目的消息链是不是**在中途分叉**（2026-12-18 两端同时发丢内容的正面对策）。
 *
 * 索引里只带链的尾巴（最多 CHAIN_TAIL=128 个哈希）＋总长度。判定：
 *   · 一样长：逐位比，任一位不同 = 分叉（两边从某个位置起各写各的）；
 *   · 一边更长：把短的与长的对应位置窗口比较，相同 = 只是接尾巴；不同 = 分叉。
 * 窗口凑不齐（差太远/老索引没链）→ 返回 false，按老路走（不误拦正常追加）。
 */
function chainsDivergeAtPublish(incoming, current) {
    const a = Array.isArray(incoming && incoming.chain) ? incoming.chain : null;
    const b = Array.isArray(current && current.chain) ? current.chain : null;
    if (!a || !b || !a.length || !b.length) return false;
    const alen = Number(incoming.chainLen) || a.length;
    const blen = Number(current.chainLen) || b.length;
    if (alen === blen) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return true;
        return false;
    }
    if (alen < blen) {
        // 本机来的这份更短：它在服务器那份里的起点
        const off = (alen - a.length) - (blen - b.length);
        if (off < 0 || off + a.length > b.length) return false;
        for (let i = 0; i < a.length; i += 1) if (b[off + i] !== a[i]) return true;
        return false;
    }
    const off = (blen - b.length) - (alen - a.length);
    if (off < 0 || off + b.length > a.length) return false;
    for (let i = 0; i < b.length; i += 1) if (a[off + i] !== b[i]) return true;
    return false;
}

/**
 * 墓碑（删除记录）在索引里的形态：`[{ kind, id, seq }]`。
 * CouchDB 的墓碑是 `_changes` 里的一种文档；这里没有 changes feed，就把它放在 root 上，
 * 否则"删掉的东西"只活在某台设备的 localStorage 里，别的设备一推送就把它补回来。
 */
const DELETIONS_KEEP = 2000;
function mergeDeletions(...lists) {
    const m = new Map();
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const d of list) {
            if (!d || !d.kind || d.id == null || String(d.id) === '') continue;
            const k = String(d.kind) + KSEP + String(d.id);
            const seq = Number(d.seq) || 0;
            if (!m.has(k) || Number(m.get(k).seq) < seq) m.set(k, { kind: String(d.kind), id: String(d.id), seq });
        }
    }
    const out = [...m.values()].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));
    return out.slice(0, DELETIONS_KEEP);
}

/**
 * 写完重读一遍 root，确认"服务器上的"就是"我刚写的"。
 * 除了分片数、条目总数、revision，还必须比整份 manifest 的 `digest`：
 * 两台设备同时发布时条目总数可能恰好相同（各自改了一条），只比计数会把
 * "自己的写入已被对方覆盖"误判成成功。digest 不同 = 现在服务器上不是刚写的那一份，
 * 明确抛 index-verify-failed 让调用方重读、合并、重试（或按冲突规则保留副本）。
 * 失败重试一次（0.3s、0.6s 退避），仍不一致就抛 —— 宁可这一轮报错，也不要静默半成品。
 */
async function verifyPublishedRoot(expected, meta = {}) {
    const wantShards = (expected.shards || []).length;
    const wantCount = (expected.shards || []).reduce((n, x) => n + (Number(x.count) || 0), 0);
    let got = null;
    let lastErr = null;
    for (let i = 0; i < 2; i++) {
        try {
            const back = await readShardRoot(0);
            if (back) {
                got = {
                    shards: (back.shards || []).length,
                    count: (back.shards || []).reduce((n, x) => n + (Number(x.count) || 0), 0),
                    rev: Number(back.revision) || 0,
                    digest: String(back.digest || ''),
                };
                const digestOk = !expected.digest || got.digest === String(expected.digest);
                if (got.shards === wantShards && got.count === wantCount && digestOk) break;
            }
        } catch (e) { lastErr = e; }
        await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
    const digestOk = !expected.digest || !!(got && got.digest === String(expected.digest));
    const ok = !!(got && got.shards === wantShards && got.count === wantCount && digestOk);
    try { globalThis.__ofaiPublishVerify = { wantShards, wantCount, wantDigest: String(expected.digest || ''), got, digestOk, ok, meta, at: Date.now() }; } catch { /* ignore */ }
    if (!ok) {
        const e = new Error('index-verify-failed');
        e.detail = { wantShards, wantCount, wantDigest: String(expected.digest || ''), got, digestOk, meta, err: lastErr && String(lastErr.message || lastErr).slice(0, 120) };
        throw e;
    }
    return true;
}

/* 任何"这次没写"的拒绝都留痕：调用方常常只看 ok/action，拒绝会变成"报成功但没落地"。 */
function 记拒(why, out) {    try { (globalThis.__ofaiPubLog || (globalThis.__ofaiPubLog = [])).push({ ev: "拒绝", why, at: Date.now() }); } catch { }
    try { globalThis.__ofaiPublishRefused = { why: String(why), at: Date.now(), out }; } catch { /* ignore */ }
    return out;
}

export async function publishIndex(manifest) {    const raw = Array.isArray(manifest.entities) ? manifest.entities : null;
    /* 每次发布都记一笔（谁调的、带几条、删几条）—— 索引缩水时必须能倒查是哪个调用干的。 */
    try {
        const 栈 = String(new Error().stack || "").split("\n").slice(1, 4).map((s) => s.trim()).join(" | ");
        const 日志 = globalThis.__ofaiPubLog || (globalThis.__ofaiPubLog = []);
        日志.push({ ev: "call", n: raw ? raw.length : -1, del: ((manifest && manifest.deletions) || []).length, 栈: 栈.slice(0, 300), at: Date.now() });
        if (日志.length > 60) 日志.splice(0, 日志.length - 60);
    } catch { }
    if (!raw) return null;
    /* ── 删除清单（墓碑）──────────────────────────────────────────────────
     * 以前删东西唯一的依据是本机 localStorage 里的墓碑表：换台设备一推送，"补回远端条目"
     * 那段就把它从旧分片里读回来 —— 现场清了 6 个测试工作区，发布后服务器上还是 14 个。
     * 现在墓碑随索引走：root.deletions = [{kind,id,seq}]，本轮删除和服务器上已有的合并后再写回。 */
    const rootTop = await readShardRoot(0).catch(() => null);
    let delList = mergeDeletions(rootTop && rootTop.deletions, manifest && manifest.deletions);
    /* ── 墓碑资格：只有"这次会话真的按过删除"的键，以及服务器上确实已经不在的键 ────
     * 起因（隔离台 2026-12-04 19:19 的实测）：root.deletions 里那 9 条历史墓碑摘掉以后，
     * 发布**照样**把「默认工作区」整片摘掉 —— 因为各设备的墓碑表早就把 root.deletions
     * 抄了一份存在本地（`recordTombstones`），抄进去的那份不会因为服务器上清掉就消失。
     * 于是"任何一台用过旧版本的设备"都能把别人的工作区从索引里抹掉一次，永远循环。
     * 规矩改成：**分片说它还在 → 它在**；只有本机这次会话按过删除（`__ofaiSessionTombstones`）
     * 才允许按墓碑摘。代价是长期离线设备可能把别人删过的东西推回来（多一条，不丢数据），
     * 这正是用户定的口径。 */
    const 会话墓碑 = (globalThis.__ofaiSessionTombstones instanceof Set) ? globalThis.__ofaiSessionTombstones : new Set();
    const 服务器还活着的 = new Set();
    try {
        for (const s of (rootTop && rootTop.shards) || []) {
            try {
                const rr = await readShard(String(s.path), String(s.digest || ''));
                let j = (rr && rr.json) || rr;
                if (typeof j === 'string') j = JSON.parse(j);
                const arr = Array.isArray(j && j.entities) ? j.entities : (Array.isArray(j && j.list) ? j.list : null);
                if (arr) for (const e of arr) 服务器还活着的.add(String(e.kind) + KSEP + String(e.id != null ? e.id : e.path));
            } catch { /* 读不到这片：按"不知道"处理，不因此复活它 */ }
        }
    } catch { /* 读不到 root：按老路走 */ }
    /* ⚠️ 键的分隔符有两套：`persist/core.js` 的 `tombKey()` 用 `kind|id`，
     * 这里发布的键用 `kind\u0000id`（KSEP）。不转一手，`会话墓碑.has(k)` 永远 false ——
     * 实测（19:44）：删掉的会话墓碑明明记下了，发布侧却认为"这条墓碑无效"，
     * 于是分片缩水闸判定"本片删除数=0"，整片原样保留，删除永远落不了地。 */
    const 会话墓碑K = new Set();
    try {
        for (const s of 会话墓碑) {
            const str = String(s);
            const i = str.indexOf('|');
            if (i < 0) { 会话墓碑K.add(str); continue; }
            会话墓碑K.add(str.slice(0, i) + KSEP + str.slice(i + 1));
        }
    } catch { /* 转不了就按空集算（退回保守：不摘） */ }
    const 墓碑有效 = (d) => {
        if (!d) return false;
        const k = String(d.kind) + KSEP + String(d.id);
        return 会话墓碑K.has(k) || !服务器还活着的.has(k);
    };
    if (服务器还活着的.size) {
        const 前 = delList.length;
        const 丢掉的 = [];
        delList = delList.filter((d) => { const ok = 墓碑有效(d); if (!ok && 丢掉的.length < 40) 丢掉的.push(String(d.kind) + KSEP + String(d.id)); return ok; });
        if (delList.length !== 前) {
            try { globalThis.__ofaiTombIgnored = { dropped: 前 - delList.length, keys: 丢掉的, at: Date.now() }; } catch { /* ignore */ }
        }
    }
    /* ⚠️ 过滤实体时**只认本机这一次的删除意图**（manifest.deletions），不认 root.deletions。
     * 理由（连着踩了两次的事故）：
     *   · root.deletions 是只增不减的并集，一旦某条历史墓碑指向的实体后来被恢复过，
     *     而恢复没把 rev/updatedAt 顶上去，之后**任何一台设备**发布时都会把这条再删一次；
     *   · 各设备还会把 root.deletions 抄进自己的墓碑表（recordTombstones），
     *     于是"历史墓碑"会自己繁殖，谁都拦不住。
     * 代价：一台长期离线的设备重新上线，可能把别人删掉的东西推回来（多一条，不丢数据）。
     * 彻底解法是按 peer 记 checkpoint、确认所有 peer 都看到过才回收墓碑（目标 ③ 的延伸）。 */
    const delKeys = new Set((Array.isArray(manifest && manifest.deletions) ? manifest.deletions : [])
        .filter((d) => d && 墓碑有效(d))
        .map((d) => String(d.kind) + KSEP + String(d.id)));
    /* ── 复活规则：实体比墓碑新，墓碑作废 ──────────────────────────────────
     * 墓碑是**只增不减**的并集（本机墓碑表 ∪ root.deletions）。2026-12-03 那次清理往本机
     * 表里塞了 1650 条，其中就包含真实工作区的 id —— 之后每一次普通回写都把这些历史墓碑
     * 一起推上去，服务端那 3 个真实工作区直接从索引里消失（分片文件还在盘上，但没人再读）。
     * 现场：root 分片 9 → 6，__root__ 里工作区实体 8 → 5，deletions 74 → 1711。
     * 判据只比时间：entity.updatedAt > tombstone.seq 就是"后来又被建回来了"。 */
    const 复活 = new Set();
    try {
        const 实体时间 = new Map();
        for (const e of (Array.isArray(manifest && manifest.entities) ? manifest.entities : [])) {
            const k = String((e && e.kind) || '') + KSEP + String((e && (e.id != null ? e.id : e.path)) || '');
            实体时间.set(k, Number((e && e.updatedAt) || 0));
        }
        for (let i = delList.length - 1; i >= 0; i--) {
            const d = delList[i];
            if (!d) continue;
            const k = String(d.kind) + KSEP + String(d.id);
            const eu = 实体时间.get(k);
            if (eu != null && eu > (Number(d.seq) || 0)) { 复活.add(k); delList.splice(i, 1); }
        }
        for (const k of 复活) delKeys.delete(k);
        if (复活.size) globalThis.__ofaiRevived = [...复活].slice(0, 20);
    } catch { /* 算不出来就按原样发布 */ }
    /* ── 墓碑保留期（retention）────────────────────────────────────────────
     * 墓碑是只增不减的并集，而且**每台设备都会把 root.deletions 抄进本机墓碑表**，
     * 于是一旦某次事故灌进来 1600 条，之后每次发布都原样带上：
     * 2026-12-04 现场 = 服务端 tombstones 文件 1601 条 → root.deletions 1563 条 →
     * 索引在 8 片 / 52 片之间来回跳，T4/T5 间歇性红。
     * CouchDB 的做法是"所有 peer 都确认看到过"之后才回收墓碑；我们还没有每设备 checkpoint
     * （目标 ③ 的延伸），先按**定长保留**兜底：只留最近 N 条（默认 200）。
     * 代价与上面的复活规则一样 —— 长期离线设备可能把很早删掉的东西推回来（多一条，不丢数据）。 */
    try {
        const 墓碑上限 = Number(globalThis.__ofaiDelRetention || 200);
        const 去重 = new Map();
        for (const d of delList) {
            if (!d) continue;
            const k = String(d.kind) + KSEP + String(d.id);
            const prev = 去重.get(k);
            if (!prev || (Number(d.seq) || 0) >= (Number(prev.seq) || 0)) 去重.set(k, d);
        }
        const 排好 = [...去重.values()].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));
        globalThis.__ofaiDelPruned = Math.max(0, 排好.length - 墓碑上限);
        delList = 排好.slice(0, 墓碑上限);
    } catch { /* 算不出来就按原样发布 */ }
    /* 服务器上"读不出来"的分片：wsId → 它原有的条数。写的时候如果本机这份更少，
     * 就整片原样留着 —— 读不到 ≠ 是空的（2026-12-03：267 条被写成 2 条）。 */
    const unreadable = new Map();
    /* 删工作区 = 连它的子项一起删（CouchDB 里没有级联，但我们的 id 是 `wsId\0path`、
     * 会话带 workspaceId，所以判"这条属于被删的工作区"是一行的事）。
     * 少了这一步，发布时"补回远端条目"会把子项从旧分片里读回来，分片永远清不掉 ——
     * 现场：清了 4 个测试工作区，管理器里 8 行但 root 里还挂着它们的 2 片。 */
    /* ⚠️ 只认**这次真的删了**（manifest.deletions，本机这次的删除动作），不认 delList（并了
     * root.deletions 的历史墓碑）。按历史墓碑算 deadWs 的后果和上面 delKeys 那条一模一样：
     * 线上「默认工作区」ws_mtkxd1v7_1q7oqs 身上压着一条 12-04 清理墓碑（seq 1796373643130），
     * 于是**任何一台设备**一开页发布就把它的分片整片摘掉（实测隔离台 12 片 → 9 片、工作区 10 → 7）。
     * 真删除照样生效：删除动作本身会带 manifest.deletions，那一次就把它连同子项一起摘掉。 */
    /* 用**过滤过的** delList（墓碑有效 = 本次会话删过、或服务器上确实已经不在），不是原始 manifest.deletions */
    const 死工作区源 = delList;
    const deadWs = new Set(死工作区源.filter((d) => String(d.kind) === 'workspace').map((d) => String(d.id)));
    const underDeadWs = (e) => {
        if (!e || !deadWs.size) return false;
        const ws = String((e && e.workspaceId) || '');
        if (ws && deadWs.has(ws)) return true;
        const id = String((e && e.id) || '');
        const cut = id.indexOf(KSEP);
        return cut > 0 && deadWs.has(id.slice(0, cut));
    };
    // ── 硬闸（fail-closed）：读不到远端、或条目数明显变少，一律不许发布 ──────
    // 合并那一段是"尽力而为"：远端分片读不到就静默跳过，于是"缩水推送"照样能过。
    // 事故复现两次（138 工作区 → 9），所以这里再加一道**不依赖读分片**的判定：
    // 根分片自带每片 count，加起来就是服务端条目总数；这次要推的条目数比它少一大截，
    // 又没有对应墓碑，就直接拒绝发布。
    try {
        let rootForGuard = rootTop || await readShardRoot(0).catch(() => null);
        if (!rootForGuard) {
            /* 读不到根 = 不知道服务器上现在有什么。凭本机这份硬写就是"新设备把整库换掉"那类事故，
             * 所以宁可这一次不回写（下一次触发时会重试），也不许覆盖。
             *
             * ⚠️ 但"读不到"必须分两种，旧代码把两者当一件事，代价是**全新账号第一次漫游永远起不来**：
             *   · HTTP 404 —— 服务器上就是没有这份索引（新账号/换账号/刚清空）。这时候拒绝写，
             *     结果是正文全传上去了、索引一条都没有，换台设备看过去空空如也，而且下次、
             *     下下次还是 404，永远卡在这道闸上（2026-12-08 官方 1.19.1 新账号实测：
             *     `refused:"no-root"`，服务器上 ofai-acct-*.json 和 rev 探针都在，就是没有 index-root）。
             *     这种情形按"空盘"放行 —— 第一次写入本来就是从零开始建索引。
             *   · 网络失败 / 5xx / 半截 JSON —— 真的不知道，继续 fail-closed。 */
            const 读况 = (typeof lastRootReadStatus === 'function') ? lastRootReadStatus() : null;
            if (读况 && Number(读况.status) === 404 && raw.length > 0) {
                rootForGuard = { shards: [], deletions: [] };
                try {
                    (globalThis.__ofaiFirstRoot ||= []).push({ at: Date.now(), incoming: raw.length });
                } catch { /* 诊断用，失败无所谓 */ }
            } else {
                globalThis.__ofaiNoRootRefused = { at: Date.now(), 读况 };
                return 记拒('no-root', { ok: false, refused: 'no-root', 读况 });
            }
        }
        const remoteTotal = ((rootForGuard && rootForGuard.shards) || []).reduce((n, x) => n + (Number(x.count) || 0), 0);
        // ⚠️ 必须是 raw（本函数的入参）。早先写成 ents.length —— 作用域里没有 ents，
        // 抛 ReferenceError 被下面那个 catch 吞掉，闸门等于从来没生效过（事故复现两次的根因）。
        const incoming = raw.length;
        /* 空推送永远不是合法状态：服务器上就算只有一条会话，也不该被"0 条"覆盖。
         * 2026-12-04：T8 第二遍清扫算出 0 条实体并发布，根索引当场只剩 0 片。
         * 读盘读不到东西 ≠ 盘是空的 —— 这条和 no-root 是同一类，必须 fail-closed。 */
        if (!incoming && !globalThis.__ofaiAllowShrink) {
            return 记拒('empty', { ok: false, refused: 'empty', remoteTotal: ((rootForGuard && rootForGuard.shards) || []).reduce((n2, x2) => n2 + (Number(x2.count) || 0), 0) });
        }
        const tombCount = delList.length;
        /* 缩水闸的逃生口：只有**明确知道自己在清什么**的运维脚本才该打开它。
         * （现场：一次"重建过头"补进 619 条索引，收拾时必须整份缩回去，闸门按设计会拦。） */
        /* 闸门只看"我要写的实体条数"，**不把墓碑算进来**。
         * 2026-12-04 的现场：T8 清理带着 123 条墓碑，incoming 只有 13 —— 
         * 13 + 123 > 135 于是判"没缩水"放行，索引当场从 13 片掉到 1 片（8 个工作区全丢）。
         * 墓碑多不等于实体多，这两件事不能相加。 */
        if (!globalThis.__ofaiAllowShrink && remoteTotal > 20 && incoming < remoteTotal * 0.9) {
            globalThis.__ofaiShrinkRefused = { remoteTotal, incoming, tombCount, at: Date.now() };
            try { const st = globalThis.__ofaiSetSyncStatus; if (typeof st === 'function') st('err', '已拦下一次缩水推送：本机只带 ' + incoming + ' 条，服务器有 ' + remoteTotal + ' 条'); } catch { }
            return { ok: false, refused: 'shrink', remoteTotal, incoming, tombCount };
        }
    } catch { /* 读不到根就放行：真正的合并逻辑在下面，别把回写整条堵死 */ }
    /* ── 大批量删除刹车（2026-12-03 的教训）────────────────────────────────
     * 前一天清"空壳分片"时，工具脚本把"分片读失败"当成"分片是空的"，于是给 447 条实体
     * 一次性写了删除记录 —— 索引里 8 个工作区、387 条会话瞬间消失（正文还在盘上，
     * 靠分片文件名逐个读回来才恢复）。删除动作必须比写入更保守：
     *   · 一次删掉 >200 条，或删掉的比例 >60%，默认拒绝，除非显式放开开关。
     * 正常清理（几十条测试数据）不受影响。 */
    try {
        const prevTotal = ((rootTop && rootTop.shards) || []).reduce((n, x) => n + (Number(x.count) || 0), 0);

        /* 刹车的判据必须是「这一推**真的会让索引少几条**」，不是"删除清单有多长"。
         * 删除清单是并集（本机历史墓碑 ∪ 服务器已删），本机攒了 1650 条历史墓碑时，
         * 任何按长度算的口径都会把正常回写判成"要删 1575 条"——现场就是这么被拒的。 */
        const newDel = Math.max(0, prevTotal - incoming);
        const ratio = prevTotal > 0 ? newDel / prevTotal : 0;
        if (!globalThis.__ofaiAllowMassDelete && (newDel > 200 || ratio > 0.6)) {
            globalThis.__ofaiMassDeleteRefused = { prevTotal, newDel, ratio: Math.round(ratio * 100) / 100, at: Date.now() };
            try { const st = globalThis.__ofaiSetSyncStatus; if (typeof st === 'function') st('err', '已拦下一次大批量删除：这次要删 ' + newDel + ' 条（共 ' + prevTotal + ' 条）'); } catch { }
            return 记拒('mass-delete', { ok: false, refused: 'mass-delete', prevTotal, newDel });
        }
    } catch { /* 算不出来就放行，别把回写堵死 */ }    // ── 不许"缩水推送"（线上事故 §58）────────────────────────────────
    // 一台新设备（本机只有 7 个测试工作区）整库推一次，就把服务端的 7 个真实工作区
    // 条目换成了它自己的 —— 547 条会话的 workspaceId 全部指空，界面看起来"会话没了"。
    // 闸门：把服务端已有、这次没带的条目原样补回去；想真删只能走墓碑。
    // 合并那一段要用到的两样东西，提到 try 外面：下面的**单调闸**也要看服务端那份是谁。
    const keyOf = (e) => String((e && e.kind) || '') + '\u0000' + String((e && (e.id != null ? e.id : e.path)) || '');
    /* 占位/镜像条目 = "只知道服务器上有这条、本机没有正文"的反射记录。
     * ⚠️ 它们**不能算进 `have`**：算进去的话，服务端那条**真正文条目**会被当成
     * "本机已经带了"而跳过合并；紧接着下面的过滤又把占位扔掉 —— 这条就从索引里消失。
     * 现场（隔离台 2026-12-04 19:09）：新设备空库一开页，静置 33 秒自动推一次，
     * 695 条掉到 690 条、12 片掉到 11 片，被丢的全是 `bodyMissing:true` 的镜像，
     * 而它们的正文在服务器上一个都没少。 */
    const 是占位 = (e) => !!e && (e.bodyMissing === true || e.__mirrorOf);
    const remoteByKey = new Map();
    try {
        const have = new Set(raw.filter((e) => !是占位(e)).map(keyOf));
        const dead = new Set((Array.isArray(manifest.tombstones) ? manifest.tombstones : []).map(keyOf));
        const root0 = await readShardRoot(0);
        let added = 0;
        for (const s of (root0 && root0.shards) || []) {
            let j = null;
            try {
                const rr = await readShard(String(s.path), String(s.digest || ''));
                j = (rr && rr.json) || rr;
                if (typeof j === 'string') j = JSON.parse(j);
            } catch {
                /* 这一片读不出来：**别当它是空的**（2026-12-03 事故就是这么把 267 条抹成 2 条的）。
                 * 记下它原来的条数，下面写的时候如果本机这份更少，就整片原样保留。 */
                if (Number(s && s.count) > 0) unreadable.set(String((s && s.wsId) || ''), Number(s.count));
                continue;
            }
            // ⚠️ readShard 返回的形状是 { list, hit }，不是 { entities }。
            // 之前只认 entities → 这里永远空转 → "补回被抹掉的条目/字段"和"拦缩水"都形同虚设。
            const arr = Array.isArray(j && j.entities) ? j.entities : (Array.isArray(j && j.list) ? j.list : null);
            if (!arr) {
                // 读到 null / 形状不对 = 这一片这次没读成，**不许当空片**
                if (Number(s && s.count) > 0) unreadable.set(String((s && s.wsId) || ''), Number(s.count));
                continue;
            }
            for (const e of arr) {
                const k = keyOf(e);
                if (!k) continue;
                remoteByKey.set(k, e);
                if (have.has(k) || dead.has(k) || delKeys.has(k)) continue;
                /* 清单里的 `tombstones` 只是个计数（`{count}`），拿不到"哪几条被删了"，
                 * 于是闸门会把**刚删掉的东西原地补回来** —— 现场：清了 44 条测试数据，
                 * 推上去只少了 1 条，其余 40 条又冒出来。真判据在本机墓碑表里。 */
                /* ⚠️ 只认**带真 rev** 的条目。`isTombstoned(kind,id,rev)` 的语义是 `rev <= seq`，
                 * 而 rev 缺失/为 0 的老记录（工作区实体从来就是 rev:0，早期会话也是）在这条
                 * 规则下**恒为真** —— 一条 12-04 的历史清理墓碑就能让它们在合并阶段永远补不回来：
                 * 现场（20:16）：本机 11 个工作区，其中 2 个是本机占位记录（bodyMissing），
                 * 占位被过滤掉、服务端那份真条目又在这里被历史墓碑挡掉 → 这一片只剩 9 条，
                 * 缩水闸判"缩水"，整片原样保留 → **新建的工作区永远落不了库**（连续三次实测）。
                 * 真删除照样生效：删除动作带的墓碑在本机墓碑表里、实体的 rev 也早就 > 0。 */
                /* ⚠️ 这里**不再看历史墓碑**，只看"这一轮有没有删它"（2026-12-08）。
                 * 原来用 `isTombstoned(kind,id,rev)`：`rev <= seq` 就算删过。可 12-03/12-04 那批
                 * 1650 条清理墓碑把**真实存在的条目**也判成删过（rev 小而 seq 大），
                 * 于是每次合并都少补几条回来 —— 本机这份天然比服务器少，
                 * 下面的缩水闸每轮都判"丢数据"、整片原样保留，本机的改动永远进不了索引
                 * （现场：一片 33 条，本机只算得出 31 条，`why:'shrink'`）。
                 * 用户定的口径是"分片说它还在 → 它在"：墓碑是历史事实，分片是当前事实，
                 * 两者打架时听分片的。真删除由 `delKeys`（本机这一轮按过删除）负责，
                 * 它已经在上面的过滤里生效，这里再拦一次等于把删掉的东西补回来 —— 也不会错。
                 * 所以：只有"本次会话删过这条"才跳过。 */
                if (会话墓碑K.has(k)) continue;
                if (underDeadWs(e)) continue;      // 工作区已删 → 子项一起算死，不许补回
                raw.push(e);
                have.add(k);
                added++;
            }
        }
        // 同一条目字段补齐：本机这份没带 chunks/size（不同版本算出来的条目形状不一样），
        // 而服务端那份有、且 digest 相同 —— 就是同一个正文，字段照抄回来。
        // 米米诺那条的 chunks=8 就是这么一次次被抹掉的，读侧只能靠探 .p0 兜底。
        let patched = 0;
        /* 块数补第一优先：本机 syncMeta 记着"这条正文其实分了 N 块"（读侧探出来之后落的盘）。
         * 为什么不指望远端那份：远端自己就没有 `chunks` —— 它当初也是从一台没有 `chunks` 的
         * 机器写上去的，于是"谁都不知道、谁都不写"，每台设备每读一次都要探 `.p2`、`.p3`，
         * 越界必然 404（线上实测 7 个「坏点」全是这种探测，一条页面报错都没有）。
         * 这里补上之后，分片条目里就有了块数，读侧一次都不用探。 */
        const 块数 = new Map();
        try {
            const 类名 = { conv: 'conversation', file: 'file', ws: 'workspace' };
            for (const m of await readSyncMeta()) {
                const n = Number(m && m.chunks) || 0;
                if (n > 1 && 类名[m.kind]) 块数.set(String(类名[m.kind]) + '\u0000' + String(m.entityId), n);
            }
        } catch { /* 读不到就只按远端那份来 */ }
        for (const e of raw) {
            const k = keyOf(e);
            if (!e.chunks && 块数.has(k)) e.chunks = 块数.get(k);
            const r = remoteByKey.get(k);
            if (!r) continue;
            if (!e.chunks && r.chunks) { e.chunks = r.chunks; patched++; }
            if (!e.size && r.size) e.size = r.size;
            if (!e.digest && r.digest) e.digest = r.digest;
        }
        try { globalThis.__ofaiChunksPatch = { 表里: 块数.size, 补上: 块数补, raw: raw.length, at: Date.now() }; } catch { }
        if (added || patched) {
            manifest.entities = raw;
            globalThis.__ofaiShrinkGuard = { added, patched, total: raw.length, at: Date.now() };
        }
    } catch (e) { try { globalThis.__ofaiMergeErr = String((e && (e.stack || e.message)) || e).slice(0, 400); } catch { } /* 合并失败照原样推：宁可少拦一次，也别卡住整次回写 */ }
    // 占位/镜像条目**一律不许上行**。它们只是"服务器上有这条"的反射（没有正文），
    // 写上去会把真正的正文条目顶掉 —— 线上踩过：米米诺那条会话的条目被镜像条目覆盖，
    // chunks 丢失、还带上 bodyMissing:true，客户端读基名 404，屏幕上永远只有旧正文。
    let ents = raw.filter((e) => !(e && (e.bodyMissing === true || e.__mirrorOf)));
    /* ── 块数补齐（就在写分片之前，唯一必经之地）───────────────────────────────
     * 为什么放这里：上面那块"合并"是带条件的、而且历史上静默失败过一次（`__ofaiMergeErr`
     * 连 catch 都没进）；而这一行往前是 `raw`，往后就是逐片写盘，绕不过去。
     * 账本来自 syncMeta —— 读侧探出"这条分了 N 块"之后落的盘（persist/core.js stampEntityChunks）。
     * 不补的后果：每台设备每次打开大会话都要探 `.p0…pN`，越界必然 404；
     * 线上 695 条里只有 12 条带 chunks，7.4 MB 那条根本没有 —— 点击矩阵 7 个「坏点」全是它。
     * 只往条目上补 `chunks`，不动 digest / path / size，因此不影响"这条变没变"的判定。 */
    try {
        const 块数 = new Map();
        const 类名 = { conv: 'conversation', file: 'file', ws: 'workspace' };
        for (const m of await readSyncMeta()) {
            const n = Number(m && m.chunks) || 0;
            if (n > 1 && 类名[m.kind]) 块数.set(String(类名[m.kind]) + '\u0000' + String(m.entityId), n);
        }
        let 补 = 0;
        if (块数.size) {
            for (const e of ents) {
                if (e && !e.chunks) {
                    const n = 块数.get(keyOf(e));
                    if (n) { e.chunks = n; 补 += 1; }
                }
            }
        }
        try { globalThis.__ofaiChunksPatch = { 表里: 块数.size, 补上: 补, ents: ents.length, at: Date.now() }; } catch { }
    } catch (e) {
        try { globalThis.__ofaiChunksPatchErr = String((e && e.message) || e).slice(0, 200); } catch { }
    }
    /* ── 删除必须落到分片上：把"墓碑有效"的条目从这次要写的清单里剔掉 ──────────────
     * 不加这一步的话，删一条会话只会写进 root.deletions，而分片仍按 `raw` 原样重写
     * （`raw` 里那份可能是从索引反射回来的占位记录），于是"删了但索引里还在"。
     * 实测（2026-12-04 19:40）：删掉 cv_mtkxd1v8_ytpgmp 后推送成功、墓碑 +3，
     * 但索引里会话数还是 392 —— 分片没改。
     * 注意用的必须是**已过滤过资格**的 delKeys（只含本次会话真删过、或服务器上确实没有的），
     * 否则历史墓碑会在这里把活着的条目剔掉（19:19 那次事故就是这么回潮的）。 */
    if (delKeys.size) {
        const 前条数 = ents.length;
        const 被删的 = [];
        ents = ents.filter((e) => { const k = keyOf(e); const 留 = !delKeys.has(k); if (!留 && 被删的.length < 40) 被删的.push(k); return 留; });
        if (ents.length !== 前条数) {
            try { globalThis.__ofaiDelApplied = { dropped: 前条数 - ents.length, keys: 被删的, at: Date.now() }; } catch { /* ignore */ }
        }
    }
    if (ents.length !== raw.length) {
        try { (globalThis.__ofaiFilterDbg = globalThis.__ofaiFilterDbg || []).push({ dropped: raw.length - ents.length, at: Date.now() }); } catch { }
    }
    /* ── 单调闸：不许用**更旧的快照**覆盖服务端那一份（2026-12-04 12:25 事故）────────
     * 现场：终末地里一条会话的索引指针被 11-29 的旧正文顶掉，手机上只剩 3 条。
     * 成因不在合并、也不在冲突规则，就在**发布这一步**：本机这份 updatedAt 更旧，
     * 但整片仍按本机内容重写 —— 服务端那条更新的条目就此消失（正文文件还在，只是没人指它）。
     * 规则：本机 updatedAt 比服务端旧**超过 5 分钟**（时钟偏差容忍）→ 这一条改用服务端那份。
     *   只认"服务端那条是真正文条目"（不是占位/镜像），否则宁可留本机这份；
     *   updatedAt 缺失（0）的那一侧不比，按老路走。
     *   为什么留 5 分钟：两台设备的钟难免差几十秒到几分钟，差得不多就是正常来回；
     *   真事故那次差 5 天。差 5 分钟以上基本只有一种解释——这份内容比服务器上的旧。
     * 逃生口：`globalThis.__ofaiAllowStale`（恢复旧版本的运维脚本要显式打开它）、
     *         `globalThis.__ofaiStaleSkewMs`（调容忍窗口）。 */
    // 2026-12-18：容忍窗从 5 分钟收紧到 0（任何"服务端这份比我要写的更新"都保留服务端）。
    // 实测（跨端同步/32）：乙端把已有文件从 v1 改成 v2 之后，本机被一条迟到的旧占位取正文
    // 回退成 v1；随后整包推送在几十秒内把服务器索引写回 v1 —— 旧快照只比服务器"旧 1 分多钟"，
    // 落在原来 5 分钟的容忍窗里，这道闸没拦住。改成 0 之后，只要服务端那份 updatedAt 更新
    // 就保留服务端那份，不再拿更旧的快照覆盖。确实需要旧钟容忍的运维脚本可显式设
    // `globalThis.__ofaiStaleSkewMs`；`__ofaiAllowStale` 仍然整道关掉。
    const STALE_SKEW_MS = Math.max(0, Number(globalThis.__ofaiStaleSkewMs) || 0);
    let staleDropped = 0;
    const staleSeen = [];
    if (!globalThis.__ofaiAllowStale && remoteByKey.size) {
        ents = ents.map((e) => {
            const r = remoteByKey.get(keyOf(e));
            if (!r || r.bodyMissing === true || r.__mirrorOf) return e;
            const lu = Number(e && e.updatedAt) || 0;
            const ru = Number(r && r.updatedAt) || 0;
            if (!lu || !ru || (ru - lu) <= STALE_SKEW_MS) return e;
            staleDropped += 1;
            if (staleSeen.length < 20) staleSeen.push({ kind: String(e.kind || ''), id: String(e.id != null ? e.id : e.path), local: lu, remote: ru });
            return r;
        });
        if (staleDropped) {
            try { globalThis.__ofaiStaleGuard = { dropped: staleDropped, sample: staleSeen, at: Date.now() }; } catch { }
            try { setSyncStatus('ok', '拦下 ' + staleDropped + ' 条"比服务器旧"的条目，保留服务器那份'); } catch { /* 状态栏画不出来不影响发布 */ }
        }
    }
    /* ── 会话分叉的**发布时**守卫（2026-12-18）─────────────────────────────────
     * 现场（跨端同步/26、31）：两端在同一个基线上同时各说一句、各回一句。两边的增量推送
     * 几乎同时读到"服务器还是基线 4 条" → 都判成"本机只是接尾巴" → 各自把带自己那条链的
     * 条目写上去。索引发布是读改写、没有条件写，后落地的把先落地的条目整个盖掉 ——
     * 于是服务器只剩一端的版本，另一端的正文文件虽然传上去了，却没有任何条目指向它。
     * 更隐蔽的是：增量条目的 digest 仍是**基准正文的摘要**（两边都是同一个 D4），
     * 原来的写后自检只比 digest，两边都以为"写进去了"。
     *
     * 所以在这里、唯一写入口上拦：拟写入的会话条目与服务器此刻那条的链**中途分叉**时，
     * 保留服务器那条，不覆盖；把被拦的键记进 __ofaiPublishConvConflict 供调用方查。
     * 调用方（push-entity / full-push）在写后自检发现"我要写的条目没在/链不是我这条"后，
     * 会把本机这份另存成新会话分支并独立上传，原 id 留给服务器 —— 两端内容都留在服务器上。
     * 只是接尾巴（一边是另一边的前缀）不算分叉，照常放行。
     * 反向对照（只给测试台）：`__ofaiAllowConvOverwrite = true` 关掉这道守卫。
     */
    const convConflict = [];
    const guardSeen = [];
    if (!globalThis.__ofaiAllowConvOverwrite && remoteByKey && remoteByKey.size) {
        try {
            ents = ents.map((e) => {
                if (!e || e.kind !== 'conversation') return e;
                const r = remoteByKey.get(keyOf(e));
                if (!r || r.bodyMissing === true || r.__mirrorOf) return e;
                const div = chainsDivergeAtPublish(e, r);
                /* 服务端那份比这次要写的**严格更长**，且两条链是前缀关系：
                 * 这是旧快照/迟到的整包推送，不是新改动（新改动会带来新链或分叉）。
                 * 以前这里只拦“分叉”，前缀更短的旧版本能借着自己较晚的 updatedAt 通过
                 * 单调闸，把服务器上更长的会话覆盖回去（33：乙端旧 n4 整包把甲端 n6 盖掉）。
                 * 会话只增不减，整包发布会话时服务端更长就永远保留服务端那份。 */
                const chIn = Array.isArray(e.chain) ? e.chain : [];
                const chSv = Array.isArray(r.chain) ? r.chain : [];
                const lenIn = Number(e.chainLen) || chIn.length;
                const lenSv = Number(r.chainLen) || chSv.length;
                const serverLonger = chIn.length > 0 && chSv.length > 0 && lenSv > lenIn && !div;
                if (serverLonger) guardSeen.push({ id: String(e.id), staleAncestor: true, eLen: lenIn, rLen: lenSv });
                if ((div || String(e.digest || '') !== String(r.digest || '')) && guardSeen.length < 12) guardSeen.push({ id: String(e.id), eDigest: String(e.digest || '').slice(0, 14), eLen: lenIn, eTail: chIn.slice(-3), rDigest: String(r.digest || '').slice(0, 14), rLen: lenSv, rTail: chSv.slice(-3), div, serverLonger });
                if (!div && !serverLonger) return e;
                convConflict.push({
                    id: String(e.id), incomingDigest: String(e.digest || ''), incomingChainLen: Number(e.chainLen) || 0,
                    serverDigest: String(r.digest || ''), serverChainLen: Number(r.chainLen) || 0,
                    incomingPath: String(e.path || ''), serverPath: String(r.path || ''),
                    reason: serverLonger ? 'server-longer' : 'diverge',
                });
                return r; // 保留服务器那一版；本机这一版交给调用方另存分支
            });
            if (convConflict.length) {
                try { globalThis.__ofaiPublishConvConflict = { at: Date.now(), list: convConflict.slice(0, 20), count: convConflict.length }; } catch { /* ignore */ }
                try { addLog('账号同步：' + convConflict.length + ' 条会话与服务器上的版本分叉了，这次不覆盖服务器那一版', convConflict.map((x) => x.id).slice(0, 4).join('、')); } catch { /* ignore */ }
            }
        } catch (e) { try { globalThis.__ofaiPublishConvConflictErr = String((e && e.message) || e); } catch { /* ignore */ } }
    }
    try { globalThis.__ofaiPubGuardDebug = { at: Date.now(), remoteSize: remoteByKey ? remoteByKey.size : -1, seen: guardSeen, conflicts: convConflict.length }; } catch { /* ignore */ }
    /* ── 条目数地板（2026-12-04 16:23 事故的正面防线）─────────────────────────
     * 那次根索引从 12 片 657 条被打成 2 片 3 条，所有闸门都没拦住。原因不是闸门判据错，
     * 而是**判据的基准被污染**：下面拿 `ST.shardManifestMemo` 当"服务器上原来那份"，
     * 而那份内存清单可能早就过期/残缺（这轮已经修好，改成每次真读）。
     * 光修基准还不够 —— 基准本身也可能是坏的，所以再加一条**不依赖服务器**的地板：
     * 本机记住"这个账号历史上最多见过多少条实体"，这次要写的比它少 30% 以上就拒绝。
     * 这样即使服务器上的根已经被打小，也不会照着小的那份继续往下写。
     * 逃生口：`globalThis.__ofaiAllowShrink`（清理/重建脚本显式打开）。 */
    try {
        const KEY = 'ofai_root_floor';
        const seen = Number(localStorage.getItem(KEY) || 0) || 0;
        const incomingNow = ents.length;
        if (!globalThis.__ofaiAllowShrink && seen > 40 && incomingNow < seen * 0.7) {
            globalThis.__ofaiFloorRefused = { seen, incoming: incomingNow, at: Date.now() };
            try { setSyncStatus('err', '已拦下一次"条目数远少于历史最高"的推送：这次 ' + incomingNow + ' 条，历史最高 ' + seen + ' 条'); } catch { }
            return 记拒('floor', { ok: false, refused: 'floor', seen, incoming: incomingNow });
        }
        if (incomingNow > seen) localStorage.setItem(KEY, String(incomingNow));
    } catch { /* 读不到 localStorage 就跳过这道闸 */ }
    /* 拿服务器上每片现在的摘要：**每次都真读**（以前优先用 ST.shardManifestMemo，
     * 那份可能过期/残缺，于是"旧片存在吗、旧片多少条"全判错，缩水闸跟着失效）。 */
    const prevRoot = await readShardRoot(0).catch(() => null);
    const serverShardDigest = new Map(
        ((prevRoot && prevRoot.shards) || []).map((x) => [String(x.path || ''), String(x.digest || '')]),
    );
    /* 排查用的小环形记录：到底是谁、带着什么会话条目来发布（只记当前工作区的会话）。
     * 不参与任何同步决策；真机出问题时可从控制台/诊断脚本看到写入序列。 */
    try {
        const _myWs = String((OFAI && OFAI.currentWorkspaceId) || '');
        const _conv = (ents || []).filter((e) => e && e.kind === 'conversation' && (!_myWs || String(e.workspaceId || '') === _myWs))
            .map((e) => ({ id: String(e.id), digest: String(e.digest || ''), updatedAt: Number(e.updatedAt) || 0, chainLen: Number(e.chainLen) || (Array.isArray(e.chain) ? e.chain.length : 0), deltas: Array.isArray(e.deltas) ? e.deltas.length : 0, path: String(e.path || '') }));
        const _ev = globalThis.__ofaiPublishEvents || (globalThis.__ofaiPublishEvents = []);
        _ev.push({ at: Date.now(), client: String(getClientId() || '').slice(-8), count: (ents || []).length, conv: _conv });
        if (_ev.length > 40) _ev.splice(0, _ev.length - 40);
    } catch { /* ignore */ }
    const groups = groupEntitiesByWorkspace(ents);
    const shards = [];
    let written = 0;
    let skipped = 0;
    if (globalThis.__ofaiSyncDebug) {
        // 诊断：清单里到底带着什么（条目数 + 被测那条的摘要 + 每片摘要首 8 位）
        const probeId = globalThis.__ofaiProbeEntityId || '';
        const hit = ents.find((e) => String(e.id) === String(probeId));
        globalThis.__ofaiShardDiag = {
            ents: ents.length,
            groups: groups.size,
            probe: hit ? { kind: hit.kind, digest: String(hit.digest || ''), path: String(hit.path || '') } : null,
        };
    }
    /* 整个分片"没进这一推"的情况：这片刚才读不出来 → 合并那一步一条都没补回来 →
     * 下面按 groups 循环时根本轮不到它 → 旧分片从根里消失，整片 25 条一起没了。
     * （现场：回归第 1 次，want 9 片 161 条，写出来只有 8 片 136 条，丢的正是读失败的那片。）
     * 读不到就**原样保留服务器那份**，一个字节都不动。 */
    try {
        for (const k of unreadable.keys()) {
            const key = String(k || '');
            if (!key || groups.has(key)) continue;
            const 旧 = ((prevRoot && prevRoot.shards) || []).find((x) => String(x.wsId) === key);
            if (!旧) continue;
            shards.push(旧);
            skipped += 1;
            try { (globalThis.__ofaiShardKept = globalThis.__ofaiShardKept || []).push({ ws: key, had: Number(旧.count) || 0, now: 0, why: 'unreadable' }); } catch { }
        }
    } catch { /* 保不住就照常写：宁可少拦一次，也别卡住整次回写 */ }

    for (const [wsKey, list] of groups) {
        const name = shardFileName(wsKey);
        /* 这一片服务器上刚才没读出来，而本机这份条数更少 → 原样保留服务器那一份。
         * 少的那部分不是"被删了"，是"没读到"，写下去就是丢数据。 */
        const 旧片 = ((prevRoot && prevRoot.shards) || []).find((x) => String(x.wsId) === String(wsKey));
        if (unreadable.has(String(wsKey)) && list.length < Number(unreadable.get(String(wsKey)) || 0) && 旧片) {
            shards.push(旧片);
            skipped += 1;
            try { (globalThis.__ofaiShardKept = globalThis.__ofaiShardKept || []).push({ ws: String(wsKey), had: unreadable.get(String(wsKey)), now: list.length }); } catch { }
            continue;
        }
        {
            const 旧count = Number(旧片 && 旧片.count) || 0;
            // 根里的 count 是上一次发布写下的元数据，可能和历史分片正文不一致（旧版本/失败重试会留下）。
            // 读到旧片正文后下面用实际条数替代它；读不到才继续信 count 做保守估算。
            let 旧片实际条数 = 0;
            /* ── 分片缩水必须有"墓碑"解释（2026-12-04 事故的最后一道闸）─────────────
             * 判据不能再用"这一轮带了多少条删除"——客户端的墓碑表是**只增不减的并集**
             * （root.deletions 200 条起步），按那个数算，"允许缩"永远等于整片条数，
             * 等于没有闸门。现场就是：一个空库的新页面每跑一次回归，真实工作区的
             * 文件条目就少一批（ws_mtvginx 87→79、ws_mtvginj0 26→24、ws_mtkxd1v8 18→16）。
             *
             * 正确判据：**这一片里到底有几条被删了**。
             *   · 读旧片，数一下它里面有多少条实体的键在墓碑名单里 → 本片删除数；
             *   · 新列表比「旧条数 − 本片删除数」还少，就是"丢了"，整片原样保留。 */
            if (旧片 && 旧count > list.length && !globalThis.__ofaiAllowShrink) {
                let 本片删除数 = 0;
                let 读到了 = false;
                let 旧片条目 = null;
                try {
                    const rr0 = await readShard(String(旧片.path), String(旧片.digest || ''));
                    let j0 = (rr0 && rr0.json) || rr0;
                    if (typeof j0 === 'string') j0 = JSON.parse(j0);
                    const arr0 = Array.isArray(j0 && j0.entities) ? j0.entities : (Array.isArray(j0 && j0.list) ? j0.list : null);
                    if (arr0) {
                        读到了 = true;
                        旧片条目 = arr0;
                        旧片实际条数 = arr0.length;
                        本片删除数 = arr0.filter((e) => delKeys.has(entityKeyOf(e))).length;
                    }
                } catch { /* 读不到旧片 → 按"一条都没删"算，最保守 */ }
                const 应该至少有 = 读到了 ? Math.max(0, 旧片实际条数 - 本片删除数) : 旧count;
                if (list.length < 应该至少有) {
                    /* ── 先补回来，再谈"整片保留"（2026-12-08 事故的正面修复）───────────────
                     * 现场：生成结束后本机把 3 条正文传上去了、清单里这条也写着新摘要，
                     * 发布却把**整片旧分片**原样留下（`why:'shrink'`，had 33 / now 31）——
                     * 于是这次改动一个字节都没进索引，服务器上那条永远是上一版（1 条正文）。
                     * 少的那 2 条不是"被删了"，是这台设备**不认识**它们：合并那一步被
                     * 历史墓碑挡住了（12-03/12-04 那 1650 条清理墓碑的后遗症），
                     * 于是本机这份天然比服务器少几条，缩水闸每次都判"丢数据"，整片一去不回。
                     * 正确做法：**补**而不是**退**。服务器分片是"当前事实"，本机没见过的条目
                     * 不代表它被删了；只要这一轮没有删它的意图（delKeys）就把旧条目搬进新列表，
                     * 再写出去 —— 服务器上一条不少，本机的改动也落得下去。
                     * 只有"补完仍然比应有的少"才退回整片保留（那是真丢，宁可不动）。 */
                    let 补回 = 0;
                    if (读到了 && Array.isArray(旧片条目)) {
                        const 本机有 = new Set(list.map((e) => entityKeyOf(e)));
                        for (const e of 旧片条目) {
                            const k = entityKeyOf(e);
                            if (!k || 本机有.has(k) || delKeys.has(k) || underDeadWs(e)) continue;
                            list.push(e);
                            本机有.add(k);
                            补回 += 1;
                        }
                    }
                    if (补回) {
                        try { (globalThis.__ofaiShardFilled = globalThis.__ofaiShardFilled || []).push({ ws: String(wsKey), had: 旧count, now: list.length, 补回 }); } catch { }
                    }
                }
                if (list.length < 应该至少有) {
                    shards.push(旧片);
                    skipped += 1;
                    try { (globalThis.__ofaiShardKept = globalThis.__ofaiShardKept || []).push({ ws: String(wsKey), had: 旧count, now: list.length, del: 本片删除数, why: 'shrink' }); } catch { }
                    continue;
                }
            }
            /* 兜底口径（读不到旧片内容时用）：这次发布**带着删除**时，缩水是预期的：
             * 把删除条数算进"应该有"的量里再比。 */
            const 基准旧条数 = 旧片实际条数 || 旧count;
            const 允许缩 = 基准旧条数 - Math.min(基准旧条数, delList.length);
            if (基准旧条数 >= 5 && list.length < 允许缩 * 0.8 && !deadWs.has(String(wsKey))) {
                shards.push(旧片);
                skipped += 1;
                try { (globalThis.__ofaiShardKept = globalThis.__ofaiShardKept || []).push({ ws: String(wsKey), had: 旧count, now: list.length, why: 'shrink' }); } catch { }
                continue;
            }
        }
        const digest = hashOne(list);
        // count  = 这个工作区的实体总数（会话 + 文件 + 工作区本身）
        // convCount = 其中会话有几条 —— 会话管理器显示"N 条"要的是这个数。
        // 把它写进索引而不是让界面去数：索引是跨设备的那一份，
        // 换台机器打开，看到的工作区名和条数必须是同一份数字。
        shards.push({
            wsId: wsKey,
            path: name,
            digest,
            count: list.length,
            convCount: list.reduce((k, e) => k + (e && e.kind === 'conversation' ? 1 : 0), 0),
        });
        // 与服务器上那份比：相同 = 这一片真的没变，一个字节都不重写。
        if (serverShardDigest.get(name) === digest) { skipped += 1; continue; }
        const body = JSON.stringify({
            magic: 'OFAI', version: 2, kind: 'account-manifest-shard',
            wsId: wsKey, revision: manifest.revision, updatedAt: manifest.updatedAt,
            // 这份分片是基于服务器上哪个版本改出来的，以及是谁写的。
            // 出问题时能一眼看出"谁覆盖了谁"，不用靠猜。
            parent: Number((prevRoot && prevRoot.revision) || 0),
            writer: getClientId(),
            entities: list,
        });
        await uploadWithBackoff(name, body);
        manifestShardDigests.set(name, digest);
        written += 1;
    }
    saveShardDigests();
    // ── root 里的分片列表 = 本次写的 + 服务器上已有但这次没涉及的 ────────────────
    // 只写"本次写的那些"看着更干净，但一旦某次拿到的是**不完整的实体列表**
    // （懒加载、只读到部分分片、某个工作区这次没进内存），写回 root 就等于
    // 把其它工作区的分片**从清单里抹掉** —— 文件还在服务器上，但没有任何设备会再去读，
    // 等同静默丢失。保留引用没有副作用：多出来的那份分片读回来就是它自己的内容。
    const covered = new Set(shards.map((x) => String(x.wsId)));
    /* 清单里**真实存在**的工作区 id：以本次要发布的这份实体列表为准。
     * 旧分片只有在"它的工作区还活着"时才有保留价值；工作区实体都没了的分片继续挂在
     * root 里，就是幽灵工作区的来源（现场：root 16 片 vs 8 个工作区）。判据用 raw
     * （合并后的全量实体），不是分片自己的内容 —— 分片里有孤儿会话不代表那个工作区还该存在。 */
    const liveWs = new Set(raw.filter((e) => e && String(e.kind) === 'workspace').map((e) => String(e.id)));
    /* 被保留下来的旧分片也要过一遍墓碑：删掉一个工作区以后，它那片里的会话如果全是删掉的，
     * 这一片就没人"覆盖"（分组里已经空了），于是原样保留在清单里 —— 删了等于没删。
     * 现场：清测试数据 44 条，服务端只少了 19 个工作区，22 条会话一直挂着。
     * 只有真带墓碑列表时才去读旧分片（平时一个字节都不多读）。 */
    const kOf = entityKeyOf;
    const deadKeys = new Set([...(Array.isArray(manifest.tombstones) ? manifest.tombstones : []).map(kOf), ...delKeys]);
    const keptShards = [];
    let keptPruned = 0;
    for (const x of ((prevRoot && prevRoot.shards) || [])) {
        if (covered.has(String(x.wsId))) continue;
        /* 工作区本身已被删（留有墓碑）：它那片就不该继续挂在清单里。
         * 现场：清掉 125 个空壳工作区后，root 里仍留着它们的分片，于是新设备打开管理器
         * 会照着分片的 wsId 建出一堆"（恢复）xxxx"幽灵工作区（22 行 vs 实际的 8 行）。
         *
         * ⚠️ 但这道闸原来 rev 传的是 0 —— 等于"只要有墓碑就摘整片"，判不出"删完又被重建"。
         * 墓碑是**历史事实**，分片是**当前事实**；两者打架时按用户规矩（不许丢记录）听分片的。
         * 现场（隔离台 2026-12-04 19:14）：`ws_mtkxd1v7_1q7oqs` 明明还在分片里（一次修复把它
         * 补回来的），只因为线上还留着 12-04 那条清理墓碑（seq 1796373643130），空库新设备
         * 一开页就把整片摘掉，工作区 10 → 8。
         * 现在改成：**不按墓碑剪整片**，交给下面逐条判 —— 那里带真 rev，墓碑之后重建过的会放行，
         * 真删掉的照样被剔掉；整片都被剔空时自然从 root 摘掉（下面 `if (!kept.length) continue`）。 */
        try {
            void 0; // 占位：墓碑不再剪整片（见上面的说明），逐条判定在下面统一做
        } catch { /* 判不了就按老路走 */ }
        // 工作区在这份清单的删除名单里：整片不再挂到 root（子项已在上面按 underDeadWs 剔掉）
        if (deadWs.has(String(x.wsId))) { keptPruned += 1; try { (globalThis.__ofaiPruneWhy = globalThis.__ofaiPruneWhy || []).push({ ws: String(x.wsId), why: 'deadWs' }); } catch { } continue; }
        /* ⚠️ 这里原来还有一条「工作区 id 不在本机这份 raw 里 → 这一片也摘掉」。
         * 那条**必须去掉**：`raw` 是本机内存里那份实体列表，新设备/刚装扩展的页面
         * 只装得下它自己加载过的几个工作区。按它剪枝，等于"我没见过的工作区，
         * 从所有人的索引里消失"。
         * 现场（隔离台 2026-12-04 19:07）：空库新页面静置 50 秒，root 从 12 片 695 条
         * 变成 10 片 687 条，工作区 10 → 7，`__ofaiKeptPruned` 记着 2 片被摘掉 ——
         * 而那两个工作区的分片文件一直好好躺在服务器上，只是再没有任何设备会去读它。
         * 想摘幽灵分片，判据只能是**这一片自己**有没有内容（下面的空壳判定）+ 墓碑。 */
        /* 还有一种：工作区实体早就不在清单里了（删的时候没留墓碑，或者压根是占位）。
         * 判据取"这一片自己的内容"——片里既没有 id 等于 wsId 的工作区实体、也没有任何
         * 会话/文件挂在这个 wsId 下，那它就是个空壳引用；留在 root 里只会让新设备
         * 照着 wsId 建出幽灵工作区（现场：root 27 片 vs 实际 8 个工作区 → 表头 12 行）。 */
        try {
            const rr0 = await readShard(String(x.path), String(x.digest || ''));
            let j0 = (rr0 && rr0.json) || rr0;
            if (typeof j0 === 'string') j0 = JSON.parse(j0);
            const a0 = Array.isArray(j0 && j0.entities) ? j0.entities : (Array.isArray(j0 && j0.list) ? j0.list : null);
            if (Array.isArray(a0)) {
                /* ⚠️ 两类片**永远不算空壳**：
                 *  1) 根仓片（wsId 是 `__root__` 这类非 ws_ 的 id）——里面装的是"有哪些工作区"
                 *     本身，它的实体 id 当然不等于 wsId，工作区实体的 workspaceId 也不是它。
                 *     按下面两个判据，它百分百被判成空壳。现场（2026-12-04 19:11）：新设备
                 *     静置一推，`__root__` 那片被摘掉，工作区 10 → 8，索引里直接少了两个工作区。
                 *  2) 片里只要有**任何**工作区实体，这一片就承载着"工作区还在"这件事，不许摘。 */
                const 是根仓片 = !/^ws_/.test(String(x.wsId));
                if (是根仓片) { /* 根仓片一律保留 */ } else {
                    const hasWs = a0.some((e) => e && String(e.kind) === 'workspace');
                    /* 子项判据要认两种写法：`workspaceId` 字段，以及文件实体的 `id` 前缀
                     * （`<wsId>\0.ofai/collab.md`）。只认字段的话，一个"只装着 2 个文件、
                     * 工作区实体放在 __root__ 片里"的老工作区会被判成空壳，整片摘掉 ——
                     * 实测（2026-12-04 19:33）：ws_mtkxd1v7_1q7oqs 的 2 个文件就这么从索引里消失。 */
                    const hasChild = a0.some((e) => e && String(e.kind) !== 'workspace'
                        && (String(e.workspaceId || '') === String(x.wsId) || String(e.id || '').startsWith(String(x.wsId))));
                    if (!hasWs && !hasChild) { keptPruned += 1; try { (globalThis.__ofaiPruneWhy = globalThis.__ofaiPruneWhy || []).push({ ws: String(x.wsId), why: 'empty-shell' }); } catch { } continue; }
                }
            }
        } catch { /* 读不到就按老路保留 */ }
        if (!deadKeys.size) { keptShards.push(x); continue; }
        let j = null, arr = null;
        try {
            const rr = await readShard(String(x.path), String(x.digest || ''));
            j = (rr && rr.json) || rr;
            if (typeof j === 'string') j = JSON.parse(j);
            arr = Array.isArray(j && j.entities) ? j.entities : (Array.isArray(j && j.list) ? j.list : null);
        } catch { /* 读不到就原样保留 */ }
        if (!arr) { keptShards.push(x); continue; }
        /* 只按"这次真的删了"（delKeys，来自本机的删除动作）剔条，**不再按历史墓碑剔**。
         * 理由：墓碑是历史事实，分片是当前事实。工作区实体不带 rev（一律 0），
         * 于是 `isTombstoned(kind, id, 0)` 恒等式 = "有墓碑就删"，删过一次就永远回不来 ——
         * 线上现役的「默认工作区」正是这么被压着的（墓碑 seq 1796373643130，rev 0）。
         * 真删除仍然生效：执行删除的那一次发布会带 delKeys；别的设备想拿旧缓存复活它，
         * 上面的合并闸（dead / delKeys / isTombstoned）会拦住。 */
        const kept = arr.filter((e) => !deadKeys.has(kOf(e)));
        if (kept.length === arr.length) { keptShards.push(x); continue; }
        keptPruned += 1;
        if (!kept.length) continue;            // 整片都是删掉的 → 从清单摘掉
        const name = shardFileName(String(x.wsId));
        const dg = hashOne(kept);
        try {
            await uploadWithBackoff(name, JSON.stringify({
                magic: 'OFAI', version: 2, kind: 'account-manifest-shard',
                wsId: x.wsId, revision: manifest.revision, updatedAt: manifest.updatedAt,
                parent: Number((prevRoot && prevRoot.revision) || 0), writer: getClientId(),
                entities: kept,
            }));
            keptShards.push({ ...x, path: name, digest: dg, count: kept.length, convCount: kept.filter((e) => e && e.kind === 'conversation').length });
        } catch { keptShards.push(x); }
    }
    try { globalThis.__ofaiKeptPruned = keptPruned; } catch { /* ignore */ }
    if (keptShards.length && globalThis.__ofaiSyncDebug) {
        globalThis.__ofaiKeptShards = keptShards.length;
    }
    const root = { ...manifest, kind: 'account-manifest-root', shards: [...shards, ...keptShards], deletions: delList };
    delete root.entities;
    const out = await uploadWithBackoff(INDEX_ROOT_FILE, JSON.stringify(root));
    // ── 写后自检（标准拓扑第 7 步：写完要验，不许"发出去就当成功"）─────────
    // 以前这里写完就返回。分片写坏/被并发覆盖/写了一半断网，调用方只会看到"成功"，
    // 下一个人读到的却是残缺索引 —— 现场两次（工作区 138→9 那一类）。
    await verifyPublishedRoot(root, { written, skipped, kept: keptShards.length });
    if (out.path) OFAI.settings.accountSyncManifestUrl = out.path;
    // 写完作废自己那份内存清单：下一轮读到的必须是服务器上新的那一份。
    // root 缓存同理：刚写上去的 root 就是最新的，留着旧的会让接下来的按需校验
    // 拿过期摘要去比，白白多拉一次正文。
    ST.shardRootMemo = { at: 0, value: null };
    ST.shardManifestMemo = null;
    ST.shardRootEtag = '';
    if (globalThis.__ofaiSyncDebug) globalThis.__ofaiShardStats = { written, skipped, total: shards.length };
    return out.path || ('/files/' + INDEX_ROOT_FILE);
}
