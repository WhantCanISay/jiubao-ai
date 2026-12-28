// 单条实体推送（增量/冲突/分支都在这里）
import { REV_FILE, REV_KIND, ST, accountSyncEnabled, getClientId, tombstoneStateSafe, uploadWithBackoff } from './base.js';
import { KIND_OF_META, countEntitiesByKind, entityKeyOf, localEntityIndex } from './auto.js';
import { dumpWorkspaces, entityBaseDigest, getConversation, isRemoteTombstoned, peekWorkspaceFile, readSyncMeta, recordSyncMetaDigest, saveSettings } from '../src/persist.js';
import { chainOfEntry, chainOfRecord, compareWithEntry, packChain } from './chain.js';
import { preserveConflictCopy } from './conflict.js';
import { addLog } from '../ui/log.js';
import { LAST_UPLOADED, preserveConversationBranch, uploadConvDelta } from './branch.js';
import { entityJsonForUpload, uploadEntityFile } from './apply.js';
import { buildManifest, fetchRemoteTombstones, pushManifestSharded, readShardRoot, hashOne, shardFileName } from './wire.js';
import { entityFileName } from './auto.js';
import { OFAI } from '../src/state.js';
import { perfStart } from '../src/perf.js';
// sync.js 侧的名字（循环导入，只在函数体里取，模块初始化时不碰）
import { fetchRemoteEntityIndexCached, pullEntityIfStale, rememberManifestSeen, scheduleAccountPush } from './sync.js';
import { fetchOneShardEntities } from './pull-entity.js';

/* 同一条设备内部的**发布互斥**：pushEntityNow 这条路是"读远端 → 合并 → 写根"的读改写，
 * 两个调用方同时进来（每步回写的 250 ms 定时器 + 生成结束的 700 ms 兜底 + 界面上手动点刷新）
 * 就会互相覆盖 —— 现场：root 里写出去 714 条、读回来 713 条，我要推的那条目录项被另一个发布盖掉，
 * 正文传上去了、对端却看不到（`index-verify-failed`）。
 * 串行化保证同一台设备永远只有一次发布在飞；跨设备的覆盖靠发布后自检 + 重试（见 ⑤）。 */
let 推送链 = Promise.resolve();
const backgroundCoalesced = new Map();
/** 本机这条会话是否正由自己生成/落盘。同步的自动让位绝不能把本机自己的这一轮停掉。 */
async function localConversationBusy(id) {
    try {
        const R = await import('../src/runs.js');
        const rr = R.runForConv(String(id || ''));
        if (rr && (rr.status === 'running' || rr.status === 'saving')) return true;
    } catch { /* ignore */ }
    try {
        const RC = await import('../src/realtime-claim-send.js');
        return !!(typeof RC.hasHeldSendLease === 'function' && RC.hasHeldSendLease(String(id || '')));
    } catch { return false; }
}
export function pushEntityNow(kind, id, opts = {}) {
    if (opts && opts.coalesce === true) {
        const ck = String(kind || '') + '\u0000' + String(id == null ? '' : id);
        const old = backgroundCoalesced.get(ck);
        if (old) return old;
        const p = pushEntityNow(kind, id, Object.assign({}, opts, { coalesce: false }));
        backgroundCoalesced.set(ck, p);
        const clear = () => { if (backgroundCoalesced.get(ck) === p) backgroundCoalesced.delete(ck); };
        p.then(clear, clear);
        return p;
    }
    const run = () => pushEntityNowInner(kind, id, opts);
    const p = 推送链.then(run, run);
    推送链 = p.then(() => { }, () => { });
    return p.then((r) => {
        try { if (r && r.ok && String(kind) === 'file') armPostPublishWatch(kind, id, r, opts); } catch { /* 观察失败不影响本次结果 */ }
        return r;
    });
}

/* 发布后观察窗：单文件增量推送会碰到一个很窄的 TOCTOU ——
 * 另一台设备的整包发布在本机上传前读了旧索引、在本机写完之后才落地，于是又把旧 v1 写回来
 * （跨端同步/35：乙端 v2 在 t≈2.3s 上服务器，t≈4.7s 被旧 v1 盖回，而本机 v2 完好）。
 * 索引文件没有条件写，只能在写完后过一会儿再看一眼：如果服务器上不是我们刚传的那一版、
 * 而且服务器那一版的 updatedAt 比我们这份旧、本机正文仍是刚才上传的那一版，就再推一次。
 * 晚到的旧整包只可能来自读得比我们早的设备，重推我们更新的 v2 是正确方向；别的设备若写了
 * 更新的版本（remote.updatedAt 更大），这里绝不还手。最多观察 3 层，避免异常时无限重试。 */
const postWatchTimers = new Map();
function armPostPublishWatch(kind, id, result, opts) {
    const depth = Number(opts && opts.__watchDepth) || 0;
    if (depth >= 3 || !result || !result.digest) return;
    const key = String(result.entityId || id);
    for (const t of (postWatchTimers.get(key) || [])) { try { clearTimeout(t); } catch { /* ignore */ } }
    const delays = [1200, 3000, 5000, 8000, 12000, 16000];
    const timers = [];
    let conflictHandled = false;
    for (const ms of delays) {
        timers.push(setTimeout(async () => {
            try {
                if (!accountSyncEnabled()) return;
                if (typeof document !== 'undefined' && document && document.visibilityState === 'hidden') return;
                const targetKind = KIND_OF_META[kind] || kind;
                const wantedKey = entityKeyOf({ kind: targetKind, id: key });
                const idx = await fetchRemoteEntityIndexCached(0, { force: true });
                const fresh = ((idx && idx.entities) || []).find((e) => entityKeyOf(e) === wantedKey) || null;
                if (fresh && String(fresh.digest || '') === String(result.digest || '')) return; // 服务器还是我们这一版
                // 服务器被换成别的版本了：只在"本机仍是刚才上传的那一份"且"我们更新"时补推
                const at = key.indexOf('\u0000');
                if (at <= 0) return;
                const raw = await peekWorkspaceFile(key.slice(0, at), key.slice(at + 1));
                if (!raw || raw.bodyMissing === true || typeof raw.text !== 'string' && typeof raw.base64 !== 'string') return;
                const sentStamp = Number(result.updatedAt) || 0;
                if (!sentStamp || Number(raw.updatedAt) !== sentStamp) return;
                const remoteStamp = Number(fresh && fresh.updatedAt) || 0;
                if (fresh && sentStamp > remoteStamp) {
                    /* 服务器被更旧的版本盖回（迟到的旧整包）：本机仍是刚传的那一版且时间更新，补推是正确方向。 */
                    try { globalThis.__ofaiPostPublishRepush = { at: Date.now(), key: String(key).slice(-24), sentDigest: String(result.digest || '').slice(0, 12), serverDigest: String(fresh && fresh.digest || '').slice(0, 12), sentStamp, remoteStamp, depth: depth + 1 }; } catch { /* ignore */ }
                    try { addLog('账号同步：刚传上去的文件被另一台设备的旧整包盖回了，正在用本机较新的那一版补推一次', String(raw.path || '')); } catch { /* ignore */ }
                    await pushEntityNow('file', key, { ...opts, __watchDepth: depth + 1 });
                    return;
                }
                /* 另一台设备在我们之后写了更新（或同一毫秒写入）的版本，且服务器保留的是它：
                 * 按文件冲突口径「原路径服务器优先、两边内容都保留」——本机这一版仍是刚传的那份，
                 * 另存为冲突副本（它会作为新文件实体上传），再把服务器版本取回原路径。
                 * 以前这里直接 return，输掉的这一版只留在本机、对端和自己的副本都没有，实际就是丢改动。 */
                if (fresh && remoteStamp >= sentStamp && !conflictHandled) {
                    conflictHandled = true;
                    try { globalThis.__ofaiPostPublishConflict = { at: Date.now(), key: String(key).slice(-24), sentDigest: String(result.digest || '').slice(0, 12), serverDigest: String(fresh.digest || '').slice(0, 12), sentStamp, remoteStamp } ; } catch { /* ignore */ }
                    const saved = await preserveConflictCopy('file', key, { id: key, path: result.path || raw.path || '' }, '并发修改');
                    if (saved) {
                        try { addLog('账号同步：另一个设备后写了同一文件，本机这一版已保留为冲突副本', String(saved.path || '')); } catch { /* ignore */ }
                        await pullEntityIfStale('file', key, { force: true, 已留档: true }).catch(() => { });
                    }
                    return;
                }
            } catch { /* 下一拍或下一轮同步再试，不抛进定时器 */ }
        }, ms));
    }
    postWatchTimers.set(key, timers);
}

/**
 * 一个会话条目在索引里的"身份"：摘要 + 链 + 增量块序号。
 * 增量条目的 digest 仍是基准正文摘要（两边同时从同一基线追加时是同一个值），
 * 只看 digest 会把别人的链当成自己的 —— 写后自检必须比到这里。
 */
function entryContentSig(e) {
    try {
        if (!e) return '';
        const chain = Array.isArray(e.chain) ? e.chain : [];
        const deltas = Array.isArray(e.deltas) ? e.deltas.map((d) => String((d && d.d) || '')).join(',') : '';
        return [String(e.digest || ''), String(Number(e.chainLen) || chain.length), JSON.stringify(chain), deltas].join('|');
    } catch { return ''; }
}

async function pushEntityNowInner(kind, id, opts = {}) {
    if (!accountSyncEnabled()) return { ok: false, skipped: 'off' };
    const k = String(kind || '');
    if (!k || id == null || id === '') return { ok: false, error: 'no-id' };
    const targetKind = KIND_OF_META[k] || k;
    const wantedKey = entityKeyOf({ kind: targetKind, id });
    // ① 远端索引（必须新读：增量回写的立足点就是"远端现在是什么"）
    let remote = null;
    try { remote = await fetchRemoteEntityIndexCached(0, {}); }
    catch { return { ok: false, error: 'manifest' }; }
    const remoteBaseDigest = String((remote && remote.manifest && remote.manifest.digest) || '');
    let remoteList = (remote && remote.entities) || [];
    let remoteEntry = remoteList.find((e) => entityKeyOf(e) === wantedKey) || null;
    // 第一次推一条**刚建出来**的会话时，索引缓存里当然还没有它（缓存 60 秒）。
    // 这时不能当成"远端没有"就整份传：第二次、第三次回写都会因为同一个缓存而永远看不到
    // 远端那条 —— 增量判定（链、基准摘要、增量块）全部失效，退化成"每次都整份重传"。
    // 所以找不到就**强制重读一次索引**，拿服务器上真实的那条。
    if (!remoteEntry) {
        try {
            const idx2 = await fetchRemoteEntityIndexCached(0, { force: true });
            if (idx2 && Array.isArray(idx2.entities)) {
                remoteList = idx2.entities;
                remoteEntry = remoteList.find((e) => entityKeyOf(e) === wantedKey) || null;
            }            // 还是没有（新会话第一次，或缓存就是没刷出来）→ 拿"我们上次传的那份"当远端条目。
            // 这不是猜：path/digest/每步链都是我们亲手写上去的，且每个增量块都带 base，
            // 读侧会校验 base 与索引一致才拼 —— 别人换了基准时这些块会被自动忽略。
            if (!remoteEntry) {
                const mem = LAST_UPLOADED.get(wantedKey);
                if (mem && mem.digest && mem.path) {
                    remoteEntry = {
                        kind: targetKind, id, digest: String(mem.digest), path: String(mem.path),
                        chunks: Number(mem.chunks) || 0, size: Number(mem.size) || 0,
                        chainLen: Number(mem.chainLen) || 0, deltas: Array.isArray(mem.deltas) ? mem.deltas : [],
                        title: '', workspaceId: '', updatedAt: 0,
                    };
                }
            }
        } catch { /* 读不到就按"远端没有"处理（整份传，不会丢东西） */ }
    }

    // ② 本机这一条现在长什么样：单条推送只读这一条。
    // 以前这里先跑 entitiesFromMetaAndDirty(remoteList) 再找一条——它会同步整个 syncMeta 表、
    // 校验全部条目，实测空账号也要 ~16 秒才开始上传（35 复测：wsPushMs=18537ms），
    // 期间文件正文还没传，看起来就像"索引延迟"。单条推送根本不需要其它条目。
    // 现在只按复合键取这一条：会话 getConversation(id)，文件 peekWorkspaceFile(工作区, 路径)，
    // 工作区整表读（只有名字/目录元数据），再走同一个 localEntityIndex 口径，不另写哈希算法。
    let ent = null;
    try {
        const __pt = perfStart('readOne:pushEntity');
        const bucket = targetKind === 'file' ? 'files' : (targetKind === 'workspace' ? 'workspaces' : 'conversations');
        const light = { workspaces: [], conversations: [], files: [] };
        if (bucket === 'files') {
            const s = String(id);
            const at = s.indexOf('\u0000');
            const rec = at >= 0 ? await peekWorkspaceFile(s.slice(0, at), s.slice(at + 1)) : null;
            if (rec) light.files.push(rec);
        } else if (bucket === 'workspaces') {
            const all = await dumpWorkspaces();
            light.workspaces = (all || []).filter((w) => String(w && w.id) === String(id));
        } else {
            const rec = await getConversation(String(id));
            if (rec) light.conversations.push(rec);
        }
        const list = await localEntityIndex(light, { remoteEntities: remoteList });
        __pt.end();
        ent = list.find((e) => entityKeyOf(e) === wantedKey) || null;
    } catch (e) {
        scheduleAccountPush();
        return { ok: false, skipped: 'index', detail: (e && e.message) || String(e) };
    }
    if (!ent) return { ok: false, skipped: 'absent' };

    const localDigest = String(ent.digest || '');
    // “本机算出的摘要 == 服务器摘要”也是完成了一次校验，不只是空操作。
    // 不落 syncMeta 的话 digest 永远为空：后台每5秒认定为未上传，反复重读/重算同一条大正文。
    // 只在两端摘要确实相等的出口记账；增量基准摘要不等价于整条摘要，仍走原增量记账路径。
    const rememberUnchangedDigest = async (digest) => {
        try {
            await recordSyncMetaDigest(k, ent.id === id ? id : ent.id, String(digest || localDigest), {
                updatedAt: ent.updatedAt, size: ent.size, path: ent.path,
                ...(ent.chunks > 1 ? { chunks: ent.chunks } : {}),
            });
        } catch { /* 记录失败最多下一轮再核，不影响读取结果 */ }
    };
    if (remoteEntry && String(remoteEntry.digest || '') === localDigest) {
        await rememberUnchangedDigest(localDigest);
        return { ok: true, action: 'unchanged', digest: localDigest };
    }

    /* ⚠️ **写这一侧不许吃索引缓存**。
     * 上面那一步读的是 60 秒缓存的清单；缓存里那条的链/增量块可能是上一轮的
     * （实测：B 看到 chainLen 2、deltas 0，服务器上其实已经是 chainLen 3、1 个增量块）。
     * 拿陈旧的链去比对，最坏的后果不是"少推一条"，而是**判成不冲突然后整份覆盖** ——
     * 另一台设备刚追加的消息就被盖掉了（123 实测：甲端追加的那句在服务器上消失）。
     * 所以只要"本机摘要 ≠ 缓存里那份摘要"（= 这次真的要写），就先强制读一次服务器清单，
     * 用服务器此刻那一版来判断冲突。读侧（打开会话）照旧吃缓存，不受影响。 */
    if (remoteEntry) {
        try {
            /* ⚠️ 写这一侧不许吃索引缓存，但**也不重读整份清单**。
             * 缓存里那条的链/增量块可能是上一轮的（实测：B 看到 chainLen 2、deltas 0，
             * 服务器上其实已经是 chainLen 3、1 个增量块）。拿陈旧的链去判，最坏不是"少推一条"，
             * 而是判成不冲突、整份覆盖 —— 另一台设备刚追加的那句就没了（123 实测）。
             * 但整份清单是 12 片 700+ 条，一次 force 读要十几趟往返（隧道上 2–5 秒），
             * 生成后的回写就被拖到探针都以为"没写"。
             * 判决只关心这一条的链，所以只重读**它所在的那一片**：root（1 个小文件）+ 那一片。 */
            let freshEntry = null;
            try {
                const wsId = String((ent && ent.workspaceId)
                    || (await getConversation(id).then((r) => (r && r.workspaceId) || '').catch(() => '')) || '');
                const root = await readShardRoot(0);
                const shardMeta = root && (Array.isArray(root.shards) ? root.shards : [])
                    .find((x) => x && String(x.path || '') === shardFileName(wsId));
                if (shardMeta) {
                    const list = await fetchOneShardEntities(shardMeta);
                    if (Array.isArray(list)) freshEntry = list.find((e) => entityKeyOf(e) === wantedKey) || null;
                }
            } catch { freshEntry = null; }
            try {
                globalThis.__ofaiPushTrace = {
                    at: Date.now(), id: String(id),
                    缓存: { digest: String(remoteEntry.digest || ''), chainLen: Number(remoteEntry.chainLen) || 0, 键: Object.keys(remoteEntry).join(',') },
                    新读: freshEntry ? { digest: String(freshEntry.digest || ''), chainLen: Number(freshEntry.chainLen) || 0, 链: Array.isArray(freshEntry.chain) ? freshEntry.chain.length : 0, 块: (freshEntry.deltas || []).length, 键: Object.keys(freshEntry).join(',') } : '(分片里没有这条)',
                };
            } catch { /* 诊断不参与逻辑 */ }
            if (freshEntry) {
                remoteEntry = freshEntry;
                remoteList = remoteList.map((e) => (entityKeyOf(e) === wantedKey ? freshEntry : e));
                if (String(remoteEntry.digest || '') === localDigest) {
                    await rememberUnchangedDigest(localDigest);
                    return { ok: true, action: 'unchanged', digest: localDigest, fresh: true };
                }
            }
        } catch (e) {
            try { globalThis.__ofaiPushTrace = { at: Date.now(), id: String(id), 新读失败: String((e && e.message) || e) }; } catch { /* ignore */ }
        }
    }
    /* ── 不许复活：别的设备已经删掉它，本机还在写（生成中）──（2026-12-08 实测 T2）
     * 现场：A 删掉会话，B 的生成正在跑；B 跑完照常回写 → 服务器上那条又活过来了。
     * 用户的口径是"服务器权威、不丢聊天记录"，但**删掉的东西不许被另一端推回来**：
     * 那条会话已经是用户明确按过删除的，B 本机这份只是它自己的缓存，留在本机不删，
     * 只是不再往上同步（下一次清理/拉取时按墓碑把它摘掉）。
     * 判据只认"远端墓碑"（`isRemoteTombstoned`）：本机自己删了又重建（同 id）依旧放行。 */
    if (!remoteEntry) {
        try {
            let 被远端删过 = isRemoteTombstoned(targetKind, id);
            if (!被远端删过) {
                // 本机表里没有这条的墓碑：去服务器拿一份（墓碑文件很小，只在"要新建"时才问）
                const got = await fetchRemoteTombstones().catch(() => null);
                if (got && got.merged) 被远端删过 = isRemoteTombstoned(targetKind, id);
            }
            if (被远端删过) {
                try { globalThis.__ofaiDeleteGuard = { at: Date.now(), id: String(id), 动作: 'skipped-deleted' }; } catch { /* ignore */ }
                return { ok: true, action: 'skipped-deleted', deleted: true };
            }
        } catch { /* 判不了就按老路走（宁可多推一次，也不能把正常写入卡死） */ }
    }

    // ③ 哈希校验：先比**增量链**，比不出来再退回整条摘要
    // 链比摘要细：它直接指出"差在第一条"还是"接了几条尾巴"。
    //   · 本机只是多几条（append-local）→ 增量，直接传；
    //   · 服务器只是多几条（append-remote）→ 本机落后，别传，拉下来；
    //   · 中间分叉（diverge）→ 聊天记录已经不连贯，只能分支，不能硬拼。
    let chainMode = '';
    let chainCommon = -1;
    try {
        const remoteChain = chainOfEntry(remoteEntry);
        if (k === 'conv' && remoteChain) {
            const localRec0 = await getConversation(id);
            const cmp = compareWithEntry(chainOfRecord(localRec0), remoteEntry);
            chainMode = cmp.mode;
            chainCommon = cmp.common;
        }
    } catch { chainMode = ''; }

    // 链完全一致 = 服务器上已经是同一串消息。
    // 典型是刚发过增量块：索引里的 digest 指的还是**基准正文**，整份摘要必然对不上，
    // 不在这里拦一下就会每次回写都整份重传（增量的意义当场归零）。
    if (chainMode === 'same') {
        const remoteDigest0 = String(remoteEntry && remoteEntry.digest || '');
        const localDigest0 = String(ent && ent.digest || '');
        const remoteHasDeltas = !!(remoteEntry && Array.isArray(remoteEntry.deltas) && remoteEntry.deltas.length);
        if (remoteDigest0 === localDigest0) {
            await rememberUnchangedDigest(localDigest0);
            return { ok: true, action: 'unchanged', chainSame: true, digest: localDigest0 };
        }
        // 链只覆盖消息正文。旧版本留下的残元数据（updatedAt:0、title 缺失）在正文取回后
        // 被确定性恢复：消息链完全没变，但整条摘要因元数据修正而不同。若远端还没有增量块，
        // 这个差异只能是正文外字段，必须正常回写，不能拿“消息一样”把修复吞掉。
        // 远端有增量块时仍按原优化返回 unchanged（此时远端 digest 是基准摘要，不是当前整条）。
        if (!remoteHasDeltas) {
            try { globalThis.__ofaiMetaRepairUpload = { id: String(id), at: Date.now(), remoteDigest: remoteDigest0, localDigest: localDigest0 }; } catch { /* ignore */ }
        } else {
            return { ok: true, action: 'unchanged', chainSame: true, digest: String(ent.digest || '') };
        }
    }

    let base = '';
    try { base = entityBaseDigest(k, id) || ''; } catch { base = ''; }
    try {
        const meta = await readSyncMeta();
        const row = meta.find((x) => x && x.kind === k && String(x.entityId) === String(id));
        if (!base && row) base = String(row.base || row.digest || '');
    } catch { /* 读不到 base 就当"没有基准"，按新条目处理 */ }
    // 链能判就用链；判不了（老索引没链 / 本机没有这条）才退回摘要基准
    const conflict = chainMode
        ? chainMode === 'diverge'
        : !!(remoteEntry && base && String(remoteEntry.digest || '') !== base);
    if (chainMode === 'append-remote') {
        // 服务器比本机新：本机这次"传上去"会把服务器多的那几条挤掉 —— 不传，改成拉。
        await pullEntityIfStale(k, id, { force: true }).catch(() => { });
        return { ok: true, action: 'pulled', skipped: 'server-ahead', chainMode, chainCommon };
    }
    /* 最后一道护栏：**服务器上这条比本机长，就永远不许整份覆盖**。
     * 判不了链的时候（老条目没链、分片缓存缺字段…）冲突判定会退回摘要，那种情况下
     * "本机短、服务器长"仍然是一个确定的事实：本机落后，只能拉，不能写。
     * 没有这一条，一次误判就等于把对方刚说的话抹掉（123 里就是这么丢的）。 */
    if (k === 'conv' && !conflict) {
        const 本机条数 = Array.isArray(ent.chain) ? ent.chain.length : (Number(ent.chainLen) || 0);
        const 远端条数 = Number(remoteEntry && remoteEntry.chainLen) || (chainOfEntry(remoteEntry) || []).length || 0;
        if (远端条数 > 本机条数 && 远端条数 > 0) {
            await pullEntityIfStale(k, id, { force: true }).catch(() => { });
            return { ok: true, action: 'pulled', skipped: 'server-longer', chainMode, chainCommon, 本机条数, 远端条数 };
        }
    }

    let action = 'uploaded';
    let branchId = '';
    // 走了分支的实体：原 id 的目录项保留服务器那份（见 ⑤ 里的说明）
    const skipLocalKeys = new Set();
    if (conflict) {
        /* ── 冲突：同一个 id 上服务器永远优先，但两条内容都得活下来 ──────────────
         * 用户口径两句一起看：
         *   ① "服务器是唯一真源，本机只是加载加速的缓存，优先级永远低一等"
         *      → 本机这一份**不许**盖掉服务器那条；
         *   ② "两个分支且都必须保留时，两个分支作为两个独立的会话上传到服务器"
         *      → 本机这一份换个新 id 变成**另一条会话**，照样传上去。
         * 结果：服务器上最终是两条独立会话 —— 原 id = 服务器那一版，新 id = 本机这一版，
         * 谁的字都没丢，也不会出现"只藏在本机、别的设备看不到"的半吊子状态。
         * 只有真分叉（链对不上、谁覆盖谁都会丢内容）才会走到这里。 */
        if (k !== 'conv') {
            /* 文件 / 工作区没有"会话分支"这个概念，道理一样：本机这份另存成副本，
             * 由去抖推送当成**一条新实体**传上去，服务器那份原封不动。 */
            const 留档 = await preserveConflictCopy(k, id, ent, '两边都改过');
            addLog(
                '账号同步：这条服务器上已经变过，本机这份另存成副本一起同步',
                kind + ' ' + String(id) + (留档 ? ('：' + 留档.path) : '：留档失败（' + String(globalThis.__ofaiConflictErr || '未知') + '）'),
            );
            await pullEntityIfStale(k, id, { force: true, 已留档: true }).catch(() => { });
            return { ok: false, skipped: 'conflict', serverWins: true, kept: 留档 };
        }
        // 自己正在写这条：后台增量/整包回看会短暂把“刚推的中间版本”误认成分歧。
        // 此刻绝不 converge（那会调用 ensureConversationIdleForServer 停掉本机生成并留下“已停止”）。
        // 不覆盖远端，等本轮收尾的统一回写按正常链比较/让位。
        if (await localConversationBusy(id)) {
            return { ok: false, skipped: 'local-active-run', retry: true, serverWins: false, conflictDeferred: true };
        }
        /* 服务端（后写者）优先：不另存分支，也不再上传本机这份分歧正文。停下本机生成后直接拉服务器版覆盖同一条会话。 */
        let cw = null;
        try { cw = await (await import('./server-wins.js')).convergeConversationToServer(id, 'push-precheck'); }
        catch (e) { cw = { ok: false, error: String((e && e.message) || e) }; }
        try { globalThis.__ofaiPushServerWins = { at: Date.now(), id: String(id), chainMode, cw: cw && { ok: cw.ok, pulled: cw.pulled, skipped: cw.skipped || '', stopped: cw.stopped } }; } catch { /* ignore */ }
        if (cw && cw.ok) return { ok: true, action: 'pulled', skipped: 'conflict-server-wins', serverWins: true, chainMode, chainCommon, pulled: cw.pulled, digest: cw.digest || '', stopped: cw.stopped };
        return { ok: false, skipped: cw && cw.skipped === 'stopping' ? 'server-wins-stopping' : 'server-wins-pull-failed', error: (cw && cw.error) || '', serverWins: true, retry: true };
    }

    // 诊断（测试台打开 __ofaiDeltaDbg 才记）：为什么这次走/没走增量
    if (globalThis.__ofaiDeltaDbg) {
        try {
            globalThis.__ofaiDeltaDbg.push({
                id: String(id), hasRemote: !!remoteEntry, remoteDigest: String((remoteEntry && remoteEntry.digest) || ''),
                chainMode, conflict, remoteChainLen: Number(remoteEntry && remoteEntry.chainLen) || 0,
                remoteDeltas: ((remoteEntry && remoteEntry.deltas) || []).length,
                localDigest: String(ent.digest || ''), action,
                hasMem: LAST_UPLOADED.has(wantedKey), memKeys: LAST_UPLOADED.size,
                remoteCount: remoteList.length, wantedKey: String(wantedKey),
            });
        } catch { /* 诊断不参与逻辑 */ }
    }
    // ③.5 消息级增量：本机只是"接了几条尾巴"时，只传那几条，整份正文留在服务器上不动
    let deltaUp = null;
    if (k === 'conv' && chainMode === 'append-local' && !conflict && remoteEntry && remoteEntry.path) {
        try {
            deltaUp = await uploadConvDelta(id, await getConversation(id), remoteEntry);
        } catch (e) {
            deltaUp = null;
            addLog('账号同步：增量块没传上去，这一轮改传整份', (e && e.message) || String(e));
        }
        if (deltaUp) {
            // 目录项：正文仍是服务器那份整份（digest/path/chunks 原样保留），只追加块 + 新的链
            Object.assign(ent, {
                digest: String(remoteEntry.digest || ''),
                path: String(remoteEntry.path || ''),
                updatedAt: Number(deltaUp.updatedAt) || Date.now(),
                deltas: [...(Array.isArray(remoteEntry.deltas) ? remoteEntry.deltas : []), deltaUp.block],
            });
            /* 链也要跟着长 —— 少了这一行，索引里那条链永远停在上一次整份传的长度：
             *   · 下一次回写会一直判成「本机接尾巴」，于是把同一句再追加一遍（重复块）；
             *   · 两边都改过时也判不出分歧，永不分支（回归 T5 就是这么红的）。
             * 现场：p1 整份传（链 1）→ p2 增量（链没更新，还是 1）→ p3 改最后一句，判成接尾巴。 */
            try { Object.assign(ent, packChain(chainOfRecord(await getConversation(id)))); } catch { /* 拿不到正文就退回摘要比对 */ }
            if (Number(remoteEntry.chunks) > 1) ent.chunks = Number(remoteEntry.chunks); else delete ent.chunks;
            // 这一条的目录项就是上面这份（不能让 built3 拿本机那条整份条目顶掉它）
            skipLocalKeys.add(entityKeyOf({ kind: 'conversation', id }));
            try {
                LAST_UPLOADED.set(wantedKey, {
                    digest: String(ent.digest || ''), path: String(ent.path || ''),
                    chunks: Number(ent.chunks) || 0, chainLen: Number(ent.chainLen) || 0,
                    deltas: ent.deltas.slice(), size: Number(remoteEntry.size) || 0,
                });
            } catch { /* 记不上最多下一次整份传 */ }
            action = 'appended';
        }
    }

    // ④ 传正文（压缩、超阈值自动分块全量上传）—— 走了增量这一步就跳过
    let up = deltaUp
        ? { name: String(remoteEntry.path || ''), bytes: deltaUp.bytes, chunks: Number(remoteEntry.chunks) || 0 }
        : null;
    if (!up) try {
        const body = await entityJsonForUpload(ent);
        /* 空壳不许上行：正文读不出来（记录读失败/还是占位）就这一轮不传，保留服务器那份。
         * 拿 `session: null` 的空正文覆盖服务器，等于把用户整段对话抹掉（2026-12-08 事故）。 */
        if (!body) {
            return { ok: false, error: 'body-unreadable', detail: String(globalThis.__ofaiUploadBodyErr || ''), entityId: String(ent.id) };
        }
        /* ⚠️ 目录里的摘要必须由**这次真正上传的正文**算出来（2026-12-08 事故）。
         * 原来的摘要来自 `localEntityIndex`，它会走"未变条目"那条路（syncMeta 摘要 == 服务器摘要），
         * 也可能命中哈希缓存 —— 于是生成刚结束、脏标记还没落盘的那一刻，摘要是**上一版**的，
         * 而正文是这一版的：索引写着旧摘要、文件放着新内容，别的设备按摘要判"没变"永远不来读，
         * 本机下轮又拿旧摘要去比、判"没变化"，这次改动就这么静默丢了（T0「服务器 0 条」）。
         * 这里按正文重算一次：摘要/大小/文件名三者永远和上行的字节一致。 */
        if (k === 'conv' && ent && ent.kind === 'conversation' && typeof body === 'string') {
            try {
                const 真摘要 = hashOne(body);
                if (真摘要 && 真摘要 !== String(ent.digest || '')) {
                    ent.digest = 真摘要;
                    ent.size = new TextEncoder().encode(body).length;
                    ent.path = entityFileName('conversation', ent.id, undefined, 真摘要);
                }
            } catch { /* 算不出来就按原摘要走，至少不会更差 */ }
        }
        up = await uploadEntityFile(ent.path, body, opts.upload || {});
        ent.path = up.name;
        if (up.chunks > 1) ent.chunks = up.chunks; else delete ent.chunks;
        // 整份传完 = 新的基准：旧的增量块一笔勾销（索引里那条条目也会跟着清空 deltas）
        delete ent.deltas;
        try {
            LAST_UPLOADED.set(wantedKey, {
                digest: String(ent.digest || ''), path: String(up.name || ''),
                chunks: Number(ent.chunks) || 0, chainLen: Number(ent.chainLen) || 0,
                deltas: [], size: Number(up.bytes) || 0,
            });
        } catch { /* 同上 */ }
    } catch (e) {
        return { ok: false, error: (e && e.message) || String(e), branchId };
    }
    /* ⚠️ 这里的"记账"必须放在**发布成功之后**（见下面 ⑤ 的收尾）。
     * 原来是先记 digest 再发布：一旦发布被并发覆盖（index-verify-failed），本机就把这条当成
     * "已经同步过了"，脏标记不会回来 —— 于是这一次内容永远不重试，服务器上那条一直停在老正文。
     * 现场：两台设备同时发消息，A 的正文传上去了、索引被别人盖掉 → A 本机看起来正常，
     * 服务器上那条会话永远是空的（T1 实测）。 */

    // ⑤ 更新索引：以服务器那份为底（远端条目一条都不删），把本机这条换上去
    const 发布一次 = async () => {
        // revision 必须从**根索引**读：`fetchRemoteEntityIndexCached` 返回的是拼回来的实体表，
        // 里面没有 revision 字段。早先拿它算 `+1`，写出来的根就是 revision=1 —— 把服务器
        // 上 6488 的版本号一次踩回个位数（改动是"写小"的，别的设备再也判不出"远端更新了"）。
        let rootRev = 0;
        try { const rt = await readShardRoot(0); rootRev = Number(rt && rt.revision) || 0; } catch { /* 读不到就用 0，下面取 max 兜着 */ }
        const merged = new Map();
        remoteList.forEach((e) => merged.set(entityKeyOf(e), e));
        // 这条（或它的分支）放进去；分支是新 key，等于新增一条目录项
        merged.set(entityKeyOf(ent), ent);
        /* ⚠️ 走了分支的这一轮，原 id 的目录项**必须原样照抄服务器那份**（2026-12-08 实测）。
         * 光靠下面 `skipLocalKeys` 挡 `built3` 还不够：本机那份"原 session"就是用户改过的那一版，
         * 只要有任何一条路径把它塞进 merged，发布出去就等于"原 id 被本机覆盖"——
         * 实测 ⑤：原会话读出来变成乙端那一版（2 条），甲端刚追加的那句在服务器上没了。
         * 用户定的口径是"两个分支作为两个独立会话上传"：原 id 归服务器、新 id 归本机，互不覆盖。
         * 所以这里显式钉一次：分支场景下原 id 用决策时读到的那份远端条目。 */
        if (action === 'branched') {
            /* 分支场景：原 id **这一轮完全不写**（2026-12-08 实测结论）。
             * 试过"照抄决策时读到的远端条目"，结果把原 id 写成了一个指向不存在文件的条目
             * （⑤ 原会话 `读不到: …098a10aa…json`）—— 远端条目自己带着过期 path，
             * 照抄等于把坏指针又写一遍。
             * 正确做法是**不碰它**：发布侧合并时发现清单里没有这个键，会从服务器自己那片
             * 把真条目补回来（publish.js 的 merge-back 就是干这个的），甲端那版一个字不动。
             * 新内容走新 id（分支），原 id 留服务器那版 —— 这正是用户定的口径。 */
            merged.delete(wantedKey);
        }
        /* ⚠️ **不要**再把 `entitiesFromMetaAndDirty(remoteList)` 里的其它脏条目一起塞进 merged。
         * 以前这里写着「本机其它实体的目录项也带上（不含正文）」：只推一个工作区或一条会话时，
         * 会把刚写但正文还没上传的文件条目也写进服务器索引（digest、path 都指向不存在的正文）。
         * 之后那个文件的单条推送读到远端 digest 已经等于本地，直接返回 unchanged —— 正文永远不传。
         * 35 回归里「A v1 未上服务器」的根因就是这个：根里已经有 真值.txt，取正文 404。
         * 单条推送的权限边界是：只改自己传完正文的那一条；其它本机脏条目各自上传完再各自写索引。
         * 其余远端已有条目继续由 remoteList + publishIndex 的服务端合并兜着，不会丢。 */
        const tombNow = tombstoneStateSafe();
        const pack = {
            revision: rootRev + 1,
            updatedAt: Date.now(),
            clientId: getClientId(),
            lastWorkspaceId: OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId || '',
            lastConversationId: OFAI.currentConversationId || OFAI.settings.lastConversationId || '',
            digest: '',
            tombstoneSeq: Number(tombNow.seq) || 0,
            tombstoneCount: Number(tombNow.count) || 0,
        };
        // 目录项里缺链的会话补上链。为什么要在**写清单之前**补：
        // 实体条目有两个来源 —— 本机实体（带 chain）与 syncMeta 摘要拼出来的目录项
        // （只有 seq/digest/path，没有 chain）。分支走的是后者，于是索引里那条永远没有链，
        // 以后比对只能退回整条摘要（粒度白丢）。只补这两条（本体 + 分支），不扫全库。
        for (const [, e] of merged) {
            if (!e || e.kind !== 'conversation' || Array.isArray(e.chain) || e.bodyMissing) continue;
            if (String(e.id) !== String(ent.id) && String(e.id) !== String(id)) continue;
            try { Object.assign(e, packChain(chainOfRecord(await getConversation(e.id)))); } catch { /* 拿不到正文就保持无链 */ }
        }
        const manifest = await buildManifest(pack, [...merged.values()]);
        /* 诊断闸门（2026-12-08）：T0 出现过"回执 uploaded、服务器清单里没有这条"。
         * 判两件事：① 我要推的这条到底在不在**即将发布的清单**里；
         * ② 在的话，它的目录项长什么样（bodyMissing 会被发布侧当占位过滤掉）。*/
        try {
            if (globalThis.__ofaiTracePublish) {
                globalThis.__ofaiPublishTrace = {
                    at: Date.now(), 要推的键: String(wantedKey),
                    清单条数: [...merged.values()].length,
                    在清单里: [...merged.values()].some((e) => entityKeyOf(e) === wantedKey),
                    条目: (() => { const e = merged.get(wantedKey); return e ? { 键: Object.keys(e).join(','), digest: e.digest, bodyMissing: !!e.bodyMissing, chainLen: e.chainLen || 0 } : '(清单里没有)'; })(),
                    远端原本条数: remoteList.length,
                };
            }
        } catch { /* 诊断不参与逻辑 */ }
        const 发布回执 = await pushManifestSharded(manifest);
        /* ── 自检：**我这条到底写进去了没有**（2026-12-08 事故的正面对策）──────────────
         * 原来的自检只比"条数对不对"（wantCount / got.count）。可并发覆盖的典型形态是
         * **一条换一条**：总数一模一样，换进来的却是我这条之外的另一份旧目录项。
         * 于是回执报"成功"，服务器上没有我这条，本机还按成功记了账 → 这次改动永远不会再推。
         * 现场：生成结束后 syncMeta 记了新摘要、正文也传了，服务器清单里那条还是上一版
         * （正文 1 条、chainLen 1），另一台设备读出来就是空的。
         * 所以自检改成**点名**：读回来的清单里必须有我这一条，且摘要与我写的一致。
         * 不一致就当"被并发覆盖"处理 → 外层重试（重读远端、重新合并、再发一次）。 */
        try {
            const 读回 = await fetchRemoteEntityIndexCached(0, { force: true });
            const 命中 = ((读回 && 读回.entities) || []).find((e) => entityKeyOf(e) === entityKeyOf(ent)) || null;
            const 要的摘要 = String(ent.digest || '');
            const 我现在 = 命中 ? String(命中.digest || '') : '(没有这条)';
            try {
                if (globalThis.__ofaiTracePublish) {
                    globalThis.__ofaiVerifyTrace = { at: Date.now(), 键: entityKeyOf(ent), 要的摘要, 读回: 我现在, 通过: 要的摘要 === 我现在 };
                }
            } catch { /* ignore */ }
            // ⚠️ 只比 digest 不够：增量条目的 digest 是**基准正文**的摘要，两个设备同时
            // 从同一基线各自追加时 digest 相同、链和增量块不同。那样"读回来的是对方的链"
            // 会被当成自己写成功了（2026-12-18 实测两端同时发只剩一端）。所以这里比完整身份。
            const 身份不符 = !!要的摘要 && entryContentSig(命中) !== entryContentSig(ent);
            if (要的摘要 && 要的摘要 !== 我现在) {
                const err = new Error('index-verify-failed');
                err.detail = { 要的摘要, 读回: 我现在 };
                throw err;
            }
            if (身份不符) {
                const err = new Error('index-verify-failed');
                err.detail = { 要的摘要, 读回: 我现在, why: 'chain-or-deltas-differ' };
                throw err;
            }
        } catch (e) {
            if (e && e.message === 'index-verify-failed') throw e;
            /* 读不回来不算失败（网络抖动）：条数自检已经由 pushManifestSharded 做过一遍 */
        }
        /* 拒绝必须报出来。以前这里不看回执，于是"被刹车拒了"和"写成功"在调用方眼里一样 ——
         * 界面上写着"已同步"，服务器上压根没动。 */
        if (发布回执 && 发布回执.ok === false) {
            return {
                ok: false, error: 'publish-refused', refused: 发布回执.refused || 发布回执.error || 'unknown',
                detail: 发布回执, bytes: up.bytes, branchId,
            };
        }
        // 探针（rev.json）也要跟着走：别的设备先读它决定"要不要拉清单"。
        // 不写的话，增量回写推到 root 里的新 revision 对它们是隐形的
        // （实测踩过：root 已经是 6490，探针还停在 2，对端据此判定"没变化"）。
        try {
            const cc = countEntitiesByKind([...merged.values()]);
            await uploadWithBackoff(REV_FILE, JSON.stringify({
                magic: 'OFAI', kind: REV_KIND,
                revision: rootRev + 1,
                digest: manifest.digest || ST.lastAppliedDigest || '',
                tombstoneSeq: Number(tombNow.seq) || 0,
                updatedAt: pack.updatedAt,
                counts: { workspaces: cc.workspaces, conversations: cc.conversations, files: cc.files },
            }), { allowRetry: false });
        } catch { /* 探针只是加速器：写不上最多让对端多读一次清单 */ }
    };
    /* 发布这一步是"读远端 → 合并 → 写根"的读改写：**没有条件写**（HTTP 层给不了 If-Match），
     * 所以两台设备（甚至同一台的两次推送）同时发布时，后落地的那个会把前一个的目录项盖掉 ——
     * 现场表现是 `index-verify-failed`：写出去的根说 714 条，读回来 713 条，少的那条就是我这条。
     * 之前这里直接报错返回，于是"内容传上去了、索引里没有它"，对端看到的还是空的。
     * 现在的口径：自检失败 = 明确知道被并发覆盖了 → 重读远端、重新合并、再发一次（最多两次）。
     * 其它错误（网络、4xx）不重试，原样报上去。 */
    let 发布好了 = false;
    let 发布失败 = null;
    for (let 试 = 0; 试 < 2 && !发布好了; 试 += 1) {
        try {
            const 拒 = await 发布一次();
            if (拒) return 拒;          // 被刹车/闸门拒了：不重试，如实上报
            发布好了 = true;
        } catch (e) {
            const msg = (e && e.message) || String(e);
            发布失败 = e;
            if (msg !== 'index-verify-failed' || 试 === 1) break;
            try {
                /* ⚠️ 重试前必须把**重读到的清单**换进来。原来只是一句 force 读、结果丢掉，
                 * 于是第二次发布还是拿同一份陈旧清单重新合并 —— 重试等于原地抄一遍，永远好不了。
                 * 事故现场（2026-12-08）：生成后的回写显示 index-verify-failed 重试成功，
                 * 服务器上那条却还是上一版，就是这里拿到新清单又扔了。 */
                const 重读 = await fetchRemoteEntityIndexCached(0, { force: true });
                if (重读 && Array.isArray(重读.entities)) remoteList = 重读.entities;
                /* 文件并发：两边都从 v1 同时写，上传正文时都看到 v1，发布时才发现对方已经写赢。
                 * 这时**不能**拿本机这一版再盖回去（否则两台设备互相重试、最后一版吃掉另一版）。
                 * 按文件冲突口径：原路径保留服务器（已经在索引里的那份），本机这一版另存冲突副本。 */
                if (k === 'file') {
                    const fresh = remoteList.find((e) => entityKeyOf(e) === wantedKey) || null;
                    if (fresh && ent && ent.digest && String(fresh.digest || '') !== String(ent.digest || '')) {
                        const saved = await preserveConflictCopy('file', id, ent, '并发修改');
                        if (saved) {
                            try { await pullEntityIfStale('file', id, { force: true, 已留档: true }); } catch { /* 下一轮会拉到服务器版本 */ }
                            try { scheduleAccountPush(); } catch { /* ignore */ }
                            try { globalThis.__ofaiLateFileConflict = { at: Date.now(), id: String(id), kept: saved.path, loserDigest: String(ent.digest || '').slice(0, 12), winnerDigest: String(fresh.digest || '').slice(0, 12) }; } catch { /* ignore */ }
                            return { ok: false, skipped: 'conflict', serverWins: true, kept: saved, late: true, digest: String(ent.digest || '') };
                        }
                    }
                }
                /* ── 写后才发现被并发盖掉：别硬重写，先把本机这份另存为分支（2026-12-18）────────
                 * 两端同时从同一基线发：都判成"接尾巴"、都没走上面的 conflict 分支；
                 * 发布时守卫保留了先到者的条目，后到者在这里读回时发现索引里是**对方的链**。
                 * 这时再拿本机条目重发一遍只会互相覆盖、来回翻。正确做法和事前判出 diverge 一样：
                 * 本机这份另存新 id（preserveConversationBranch）→ 作为独立会话上传 →
                 * 原 id 拉回服务器那一版。这样服务器上原会话 + 分支两条都在，谁的字都没丢。
                 * 只有会话这么做；文件/工作区的并发副本由各自留档路径处理。 */
                if (k === 'conv' && String(id) === String(ent.id) && (Number(opts.__branchDepth) || 0) < 1) {
                    const fresh = remoteList.find((e) => entityKeyOf(e) === wantedKey) || null;
                    if (fresh && entryContentSig(fresh) !== entryContentSig(ent)) {
                        let lateMode = '';
                        try { lateMode = compareWithEntry(chainOfRecord(await getConversation(id)), fresh).mode; } catch { lateMode = ''; }
                        if (lateMode === 'diverge' || lateMode === 'append-remote') {
                            // 发布读回撞见远端不同：若本机仍在生成，先不抢、不中止；收尾后下一轮再按权威收敛。
                            if (await localConversationBusy(id)) return { ok: false, skipped: 'local-active-run', retry: true, late: true, conflictDeferred: true };
                            /* 写回时才发现另一端已经保存：本机这一版也放弃，不再另存分支；直接拉服务器覆盖。 */
                            let cw = null;
                            try { cw = await (await import('./server-wins.js')).convergeConversationToServer(id, 'late-overwrite'); }
                            catch (e) { cw = { ok: false, error: String((e && e.message) || e) }; }
                            try { globalThis.__ofaiLateServerWins = { at: Date.now(), id: String(id), mode: lateMode, freshDigest: String(fresh.digest || ''), cw: cw && { ok: cw.ok, pulled: cw.pulled, skipped: cw.skipped || '', stopped: cw.stopped } }; } catch { /* ignore */ }
                            if (cw && cw.ok) return { ok: true, action: 'pulled', skipped: 'late-server-wins', serverWins: true, late: true, pulled: cw.pulled, digest: cw.digest || '', stopped: cw.stopped };
                            return { ok: false, skipped: cw && cw.skipped === 'stopping' ? 'server-wins-stopping' : 'server-wins-pull-failed', serverWins: true, retry: true, error: (cw && cw.error) || '' };
                        }
                    }
                }
            } catch { /* 读不到就照原样再发一次 */ }
            await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 250)));
        }
    }
    if (!发布好了) {
        /* 发布没成 = **索引里没有这次的新正文**。这时候绝不能把"已同步"记到本机账上，
         * 否则这条再也不会重试。留一个空 digest（脏），下一轮触发（每步回写/生成兜底/下次操作）
         * 会自己再推一次；正文已经在服务器上了，重推只是把目录项补上。 */
        try {
            const C = await import('../persist/core.js');
            if (typeof C.queueDirtyMeta === 'function') {
                C.queueDirtyMeta('conversations', { id: String(id), updatedAt: ent.updatedAt, size: ent.size });
            }
        } catch { /* 标脏失败也不影响报错 */ }
        return {
            ok: false, error: 'index-write-failed', detail: (发布失败 && 发布失败.message) || String(发布失败),
            bytes: up.bytes, branchId, retried: true, dirtyKept: true,
        };
    }
    /* 发布成功之后才记账：这一刻"服务器上有这条、摘要就是这个"才成立。
     * ⚠️ 但只在**本机当前记录仍是刚推上去的那一版**时才记。推送是异步的：上传/发布期间
     * 用户或本机生成可能又写了一条新记录；如果还用旧 ent.digest 去 recordSyncMetaDigest，
     * 会把新记录刚标上的脏摘要覆盖成“已同步”，随后 live-poll 把服务器旧版拉回来把新内容
     * 抹掉（33 实测：首次推 conv 与写入底稿并发，旧回执把 n2 底稿的脏标记清掉，live tick 用
     * 服务器 n0 空正文覆盖本机，赢家整轮只从空历史生成了自己的两句话）。
     * 本机已经往前走了就绝不记旧账：脏标记留着，下一轮照常把新版本推上去。 */
    let 还能记这笔账 = true;
    if (k === 'conv' && ent.id === id) {
        try {
            const 现在 = await getConversation(id);
            if (!现在 || 现在.bodyMissing === true) 还能记这笔账 = false;
            else if (action === 'appended') {
                const cmpNow = compareWithEntry(chainOfRecord(现在), ent);
                if (!cmpNow || cmpNow.mode !== 'same') 还能记这笔账 = false;
            } else if (action === 'uploaded') {
                const 现在正文 = await entityJsonForUpload({ kind: 'conversation', id });
                if (!现在正文 || hashOne(现在正文) !== String(ent.digest || '')) 还能记这笔账 = false;
            }
        } catch { 还能记这笔账 = false; }
    }
    if (还能记这笔账) try {
        await recordSyncMetaDigest(k, ent.id === id ? id : ent.id, ent.digest, {
            updatedAt: ent.updatedAt, size: ent.size, path: ent.path,
            ...(ent.chunks > 1 ? { chunks: ent.chunks } : {}),
        });
    } catch { /* 记不上不影响这次已经传成功的内容 */ }
    else try { globalThis.__ofaiStaleAckGuard = { at: Date.now(), kind: k, id: String(id), digest: String(ent.digest || '').slice(0, 16), action }; } catch { /* ignore */ }

    /* 分支那条已经作为独立会话传上去了，现在把**服务器那一版**取回原 id：
     * 服务器优先 —— 这条会话在别的设备上就是服务器那一版，这台设备看到的也该是同一份；
     * 本机原来那份内容活在分支里（它自己也是一条服务器上的会话），没有丢。
     * 不取回来的话，本机这条会一直"比服务器多一条尾巴"，下一轮回写又会被判成冲突。 */
    if (action === 'branched' && branchId) {
        await pullEntityIfStale('conv', id, { force: true, 已留档: true }).catch(() => { });
    }

    // ⑥ 再把服务器最新索引拉一次（下一步的判断必须基于它，而不是我们自己算的）
    let freshAfter = null;
    try { freshAfter = await fetchRemoteEntityIndexCached(0, { force: true }); } catch { /* 拉不动就下一轮再说 */ }

    /* ⑦ 把自己刚发布的这一版记成"本机已经知道"，和整包推送收尾的 lastAppliedDigest 同一口径。
     * 单条推送漏了这笔账：发布→探针变→下一拍 live-poll 把**自己的写入**当远端新版本再应用，
     * 应用过程回写设置/文件又触发整包备份，白扫整库且状态栏长时间显示正在推送。
     * 只有发布前服务器那份本来就是本机已应用的那一版（没有未拉取的他端更新）才认领；
     * 若远端本来更新，保持旧水位，让正常拉取流程处理，绝不跳过别人的改动。 */
    try {
        const fm = freshAfter && freshAfter.manifest;
        const actionNow = action || '';
        const appliedBefore = String(ST.lastAppliedDigest || '');
        const canAck = !!(fm && fm.digest && remoteBaseDigest
            && remoteBaseDigest === appliedBefore
            && actionNow !== 'branched');
        if (canAck) {
            ST.lastAppliedDigest = String(fm.digest);
            ST.lastAppliedRev = Math.max(Number(ST.lastAppliedRev) || 0, Number(fm.revision) || 0);
            OFAI.settings.accountSyncRevision = Number(fm.revision) || OFAI.settings.accountSyncRevision || 0;
            OFAI.settings.accountSyncUpdatedAt = Number(fm.updatedAt) || OFAI.settings.accountSyncUpdatedAt || 0;
            OFAI.settings.accountSyncDigest = String(fm.digest);
            OFAI.settings.accountSyncTombstoneSeq = Math.max(Number(OFAI.settings.accountSyncTombstoneSeq) || 0, Number(fm.tombstoneSeq) || 0);
            rememberManifestSeen(fm);
            saveSettings();
        }
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiOwnPushAck = {
            at: Date.now(), kind: k, id: String(id), action: actionNow,
            baseDigest: remoteBaseDigest.slice(0, 16), appliedBefore: appliedBefore.slice(0, 16),
            freshDigest: String((fm && fm.digest) || '').slice(0, 16), canAck,
            reason: canAck ? 'acknowledged-own-publish' : (!fm ? 'no-fresh-manifest' : (!remoteBaseDigest ? 'no-base-digest' : (actionNow === 'branched' ? 'branched' : 'remote-had-unapplied-change'))),
        };
    } catch { /* 记账失败只退化成多拉一次，不影响这次已发布的内容 */ }

    return {
        ok: true, action, bytes: up.bytes, rawBytes: up.rawBytes,
        compressed: !!up.compressed, chunks: up.chunks || 1, branchId,
        digest: ent.digest, entityId: ent.id, updatedAt: ent.updatedAt, size: ent.size,
    };
}

/**
 * 生成结束后的**增量回写**（漫游开着时）：只把当前这条会话传上去，不整库推。
 * 手机上连聊十轮 = 十次小上传，而不是十次"整库重建 + 峰值 2.7 GB"。
 * 700ms 防抖是给"这一轮最后几条工具消息陆续落库"留的合并窗口。
 */
