// 单条实体按需拉取（占位/过期/强制）
import { accountSyncEnabled, PULL_ROOT_TTL_MS, readAbortSignal, requestHeaders, SHORT_READ_TIMEOUT_MS, ST } from './base.js';
import { FILE_KEY_SEP, KIND_OF_META, entityIdentity, entityJson, fileEntityKey } from './auto.js';
import { getConversation, getWorkspace, isEntityDirtyNow, putHydratedRecord, readSyncMeta, recordSyncMetaDigest } from '../src/persist.js';
import { hashOne, INDEX_ROOT_FILE, readShardRoot, shardCacheLoad, shardCachePersist, shardEntityCache, shardFileName } from './wire.js';
import { chainOfEntry, chainOfRecord, compareWithEntry, forgetChain } from './chain.js';
import { mergeDeltaBodies, preserveConversationBranch, uploadConvDelta } from './branch.js';
import { addLog } from '../ui/log.js';
import { OFAI } from '../src/state.js';
import { fetchEntityBody } from './apply.js';
import { preserveConflictCopy } from './conflict.js';
// sync.js 侧的名字（循环导入，只在函数体里取）
import { fetchRemoteEntityIndexCached, isScheduledAccountPushRunning, peekLocalFile, scheduleAccountPush } from './sync.js';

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

/* 只读一个分片里的实体（带 digest 记忆），原来是 sync.js 里的私有函数，跟着调用方一起搬过来。 */
export async function fetchOneShardEntities(shardMeta) {
    if (!shardMeta || !shardMeta.path) return null;
    const memo = shardEntityCache.get(shardMeta.path);
    if (memo && String(memo.digest) === String(shardMeta.digest || '')) return memo.list;
    const disk = await shardCacheLoad(shardMeta.path, shardMeta.digest || '');
    if (disk) { shardEntityCache.set(shardMeta.path, { digest: String(shardMeta.digest || ''), list: disk }); return disk; }
    try {
        const res = await fetch('user/files/' + shardMeta.path, {
            cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const obj = await res.json();
        const list = Array.isArray(obj && obj.entities) ? obj.entities : [];
        shardEntityCache.set(shardMeta.path, { digest: String(shardMeta.digest || ''), list });
        void shardCachePersist(shardMeta.path, String(shardMeta.digest || ''), list);
        return list;
    } catch { return null; }
}

/**
 * 把文件实体的 id（`workspaceId\u0000path`）拆开，只读本机那一条记录，**不发任何请求**。
 *
 * 为什么不能用 readWorkspaceFile()：那条路走 ensureEntityBody 闸门，占位记录会被立刻
 * 拉正文。而这里要回答的问题恰恰是"本机到底有没有正文"，用它会先把要省的那次请求花掉。
 */

export async function pullEntityIfStale(kind, id, opts = {}) {
    const k = String(kind || '');
    if (!k || id == null || id === '') return { ok: true, skipped: 'no-id' };
    if (!accountSyncEnabled()) return { ok: true, skipped: 'disabled' };
    // ── 定位：先直奔"它所在的那一片" ────────────────────────────────────
    // 用户点开一条会话、或 AI 要读一个工作区文件时，本机已经有它的占位记录
    // （列表就是靠占位显示的），里面带着 workspaceId —— 拿它就能算出属于哪个分片。
    // 这样一次打开 = 读 root（1 个小文件）+ 读那一片，而不是把整份清单
    // （上千条会话时是上百个分片 / 600KB+）整个拉一遍。
    // 算不出来（本机真没有这条、或没有 workspaceId）才退回全量清单。
    const targetKind = KIND_OF_META[k] || k;
    const matchEntry = (list) => (Array.isArray(list) ? list : [])
        .find((e) => e && String(e.kind) === targetKind && String(entityIdentity(e)) === String(id)) || null;
    let entry = null;
    // 顺序很重要：① 已经读过整份清单（60 秒内）→ 直接用，一个请求都不发；
    // ② 否则能算出属于哪一片 → 只读那一片；③ 都不行才拉整份。
    // 少了 ① 这一步，点开一条会话会退化成"每次都读 root + 分片"——比原来更差。
    // force = 打开会话这一路：不许吃 60 秒索引缓存（缓存里没有刚建/刚改的那条，会判成"远端没有"）
    if (!opts.force && ST.entityIndexMemo && ST.entityIndexMemo.value && (Date.now() - Number(ST.entityIndexMemo.at) || 0) < 60000) {
        entry = matchEntry(ST.entityIndexMemo.value.entities);
    }
    if (!entry) {
        let wsKey = '';
        if (k === 'conv') {
            try {
                const rec = await getConversation(id);
                wsKey = (rec && rec.workspaceId != null) ? String(rec.workspaceId) : '';
            } catch { /* 读不到就退回全量 */ }
        } else if (k === 'file') {
            // 文件实体的 id 本身就是 `workspaceId\u0000path`（见 FILE_KEY_SEP / fileEntityKey），
            // 直接切一刀就得到工作区，**不用读库、更不触发 ensureEntityBody 那条闸门**。
            const at = String(id == null ? '' : id).indexOf(FILE_KEY_SEP);
            wsKey = at >= 0 ? String(id).slice(0, at) : '';
        }
        if (wsKey) {
            try {
                // 走缓存：搜索一类操作会逐个文件调到这里，每次都重新拉一次 18KB 的根
                // 会把这批读串成几十次往返（隧道上尤其慢）。
                const root = await readShardRoot(PULL_ROOT_TTL_MS);
                const shardMeta = root && (root.shards || []).find((x) => x && x.path === shardFileName(wsKey));
                if (shardMeta) entry = matchEntry(await fetchOneShardEntities(shardMeta));
            } catch { /* 退回全量 */ }
        }
    }
    if (!entry) {
        /* "索引里没有"有两种：这条件真不存在，或者**本机手里的索引是旧的**。
         * 后者很常见：另一台刚推上去一条，这台设备的索引缓存还有 60 秒保质期，
         * 于是"刚建的会话这台看不到"，而它又不会自己重试（`skipped:'absent'` 一路静默）。
         * 现场：双端测试里 B 拉 A 刚推的会话，直接 absent（121 能拉到是因为它刚启动、没有旧缓存）。
         * 所以这里强制重读一次索引再判一次 —— 代价是 60 秒才用上一次的额外根请求。 */
        let 重读了 = false;
        try {
            const idx2 = await fetchRemoteEntityIndexCached(0, { force: true });
            if (idx2 && Array.isArray(idx2.entities)) { entry = matchEntry(idx2.entities); 重读了 = true; }
        } catch { /* 重读失败就按 absent 处理 */ }
        if (!重读了) {
            try {
                let idx = null;
                try { idx = await fetchRemoteEntityIndexCached(); } catch { return { ok: false, error: 'manifest' }; }
                if (!idx) return { ok: true, skipped: 'no-remote' };
                entry = matchEntry(idx.entities);
            } catch { /* ignore */ }
        }
    }
    if (!entry) return { ok: true, skipped: 'absent' };
    const remoteDigest = String(entry.digest || '');
    // 增量条目的 `digest` 指向的是**基准正文**，不是拼完增量后的整条内容。
    // 本地若也停在同一基准，下面“重算出的本地 digest === remoteDigest 就算 fresh”的短路
    // 会把别人的增量块当成不存在（多端：乙端追加的回复永远拉不过来）。增量条目只认上面的
    // 链比较：链一致已在前面返回 fresh；链不同/比不了必须继续走“下载基准 + 合并增量块”。
    const hasDeltaBlocks = k === 'conv' && Array.isArray(entry.deltas) && entry.deltas.length > 0;

    // ── 带增量块的条目：整份摘要必然对不上（它指的还是服务器那份基准正文）─────────
    // 所以先拿**链**判：本机链和索引链一致 = 消息一条不少，不用下正文。
    // 少了这一段会变成每次打开都判"不一致"→ 反复下载（基准换了、块还在的情形会来回拉）。
    if (k === 'conv' && Array.isArray(entry.deltas) && entry.deltas.length) {
        try {
            const localRec = await getConversation(id);
            if (localRec && localRec.bodyMissing !== true) {
                const cmp = compareWithEntry(chainOfRecord(localRec), entry);
                if (cmp && cmp.mode === 'same') {
                    await recordSyncMetaDigest(k, id, remoteDigest, {
                        updatedAt: localRec.updatedAt, size: entry.size, path: entry.path,
                        verifiedLocal: Number(localRec.updatedAt) || 0,
                    });
                    return { ok: true, fresh: true, verified: 'chain' };
                }
            }
        } catch { /* 算不出来就照常走下面的摘要校验 */ }
    }
    const meta = await readSyncMeta();
    const m = meta.find((x) => x.kind === k && String(x.entityId) === String(id));

    // ── 本地有未上传的改动：先把它写回服务端，这一轮**绝不拿远端覆盖本地** ─────
    // 判据只有一条：内存脏表里这一条挂着（= 刚刚被本机写过、还没推上去）。
    // ⚠️ 不能拿"摘要为空"当判据：**全新占位记录的摘要天生就是空的**（本机从来没有过正文，
    // 自然没算出过摘要）。那样判的话，每一条从没打开过的条目都会被当成"本地改过"，
    // 于是永远不去拉正文 —— 按需拉取整条路等于失效（实测就是这样：B 设备读到 local-dirty）。
    // 摘要为空但有正文的那种，在下面"重算摘要"那一段里按内容判，那里才看得见谁是真的。
    /* ⚠️ 占位记录不算"本地改过"（2026-12-08 实测 T1：B 拉 A 刚推的会话，回执 ok、本机 0 条）。
     * 占位记录 = 只有目录项、没有正文（`bodyMissing:true`），它是靠索引填出来的，
     * 写它的时候 storePut 会顺手标脏 —— 于是这里判成 `local-dirty` 直接 return，
     * **正文永远下不来**：这台设备上那条会话一直是空的，用户接着发一句话就成了
     * "本机 2 条盖掉服务器 2 条"，另一端刚说的话当场没了（乙端丢失就是这么来的）。
     * 判据很简单：占位身上的脏不是用户的变更，一律照常往下走（该拉的拉）。 */
    let 本机是占位 = false;
    let 本机记录 = null;
    let 已落库的未推送改动 = false;
    try {
        if (k === 'conv') 本机记录 = await getConversation(id);
        else if (k === 'file') 本机记录 = await peekLocalFile(id);
        else if (k === 'ws') 本机记录 = await getWorkspace(id);
        本机是占位 = !!(本机记录 && 本机记录.bodyMissing === true);
        /* 2026-12-18 第二次实测（跨端同步/35）：只查内存脏表不够。writeWorkspaceFile 把
         * 文件改成 v2 后 queueDirtyMeta 先标脏，200 ms 后 flushDirtyMeta 把行写进 IndexedDB
         * 并**清空内存脏表**；真正的文件推送安排在 900 ms 后。这个空档里 liveSync 的拉取
         * 看到内存不脏，就把服务器上仍是 v1 的正文整条盖回本机 —— v2 在发出前就没了。
         * 落库后的未推送改动有一个明确特征：syncMeta 行摘要为空、且本机记录已不是占位。
         * 这同样是"本机改过还没推"，必须按 local-dirty 处理（推本地，不许远端覆盖）。 */
        if (m && !String(m.digest || '').trim() && 本机记录 && !本机是占位) 已落库的未推送改动 = true;
    } catch { /* 读不到就按"不是占位"处理（保守：宁可少覆盖） */ }
    if ((isEntityDirtyNow(k, id) || 已落库的未推送改动) && !本机是占位) {
        // 出口只有一个：**两边都改了**才算。判据是本机记的"上次同步摘要"（m.digest）
        // 和远端现在的摘要对不上 —— 说明别的设备在这条上写过。这时按**服务端权威**走：
        // 本机这一份**先另存成一条会话分支**（绝不丢聊天记录），然后照常往下把远端正文写进来。
        const baseDigest = m && m.digest ? String(m.digest) : '';
        // ── 先用**增量链**判"到底哪里不一样" ────────────────────────────────────
        // 链比整条摘要细：它直接指出分歧在第几条。
        //   append-local  → 本机只是多了几条尾巴 → 推上去就行，不用下正文；
        //   append-remote → 服务器只是多了几条尾巴 → 拉下来（服务器权威）；
        //   diverge       → 中间被改/删/重排 → 记录已经不连贯 → 只能分支。
        let cmp = null;
        if (k === 'conv') {
            try {
                const remoteChain = chainOfEntry(entry);
                if (remoteChain) cmp = compareWithEntry(chainOfRecord(await getConversation(id)), entry);
            } catch { cmp = null; }
        }
        const bothChanged = cmp
            ? (cmp.mode === 'diverge' || cmp.mode === 'append-remote')
            : !!(remoteDigest && baseDigest && remoteDigest !== baseDigest);
        if (!bothChanged) {
            // 空闲心跳只负责发现远端变化，不能把“本机摘要为空/尚未落账”当成一次新写入：
            // 每次 put/同步元数据修复都可能留下这种行，而一次整包推送要重算整个库。
            // 以前这里排整包，5 秒心跳会反复续排，即使上一轮还没推完。真正写入有自己的
            // 单条/整包调度；后台只读核对不在用户没操作时制造上传风暴。
            if (opts.background === true) {
                // 真正的未上传改动仍需自动补推（断网恢复后不能等人再编辑一次）。只补这一条，
                // 且同一实体同时最多一笔；整包正在跑时交给它收尾，不再叠加第二条上传链。
                let queued = false;
                if (!OFAI.isGenerating && !isScheduledAccountPushRunning()) {
                    try {
                        queued = true;
                        import('./push-entity.js').then((m) => m.pushEntityNow(k, id, { coalesce: true })).catch(() => {});
                    } catch { queued = false; }
                }
                return { ok: true, skipped: 'local-dirty', background: true, pushQueued: queued, singleOnly: true, chainMode: cmp ? cmp.mode : '' };
            }
            try { scheduleAccountPush(); } catch { /* 推不上去也不能挡住读 */ }
            return { ok: true, skipped: 'local-dirty', pushQueued: true, chainMode: cmp ? cmp.mode : '' };
        }
        /* 2026-12-18 用户定稿：默认单账号单人；真发生两人同时写同一条会话时**后写者/服务器优先**。
         * 不再另存分支。会话两边都变过：本机若在生成，先停生成/工具/撤销本轮编辑，再把本机这条
         * 直接换成服务器当前版本。所有端最后看到同一条会话、同一份内容。 */
        if (k === 'conv') {
            // 本机自己正在生成/落盘：不能为了“同步”把自己的这一轮停掉。保留内存里的新一轮内容，
            // 等收尾统一回写；到那时若真有别端更新，再让服务器版胜出。后台整包已有同样的护栏。
            if (await localConversationBusy(id)) {
                return { ok: false, skipped: 'local-active-run', serverWins: true, retry: true, conflictDeferred: true };
            }
            let prep = { ok: true, stopped: false, undone: null };
            try {
                const SW = await import('./server-wins.js');
                prep = await SW.ensureConversationIdleForServer(id);
            } catch { /* 协调器不可用就按已有脏标记直接覆盖 */ }
            if (!prep.ok) return { ok: false, skipped: prep.skipped || 'stopping', serverWins: true, retry: true };
            try {
                globalThis.__ofaiServerWinsPulls = globalThis.__ofaiServerWinsPulls || [];
                globalThis.__ofaiServerWinsPulls.push({ at: Date.now(), id: String(id), mode: cmp ? cmp.mode : 'digest', stopped: !!prep.stopped, undone: prep.undone && { ok: prep.undone.ok, count: prep.undone.count } });
            } catch { /* ignore */ }
            addLog('账号同步：这一条两边都改过，按服务端为准：放弃本机分歧版本' + (prep.stopped ? '（已停止本机这一轮生成）' : '') + '，直接拉服务器那一版覆盖同一条会话。');
        } else {
            addLog('账号同步：本机这一条和服务器都改过，按服务端为准拉取。');
        }
    }
    /* ── 本机这份比服务器那份更新（2026-12-18 跨端同步/35 第三次实测）────────────────
     * 乙端把文件改成 v2 并成功推上服务器后，另一台设备的晚到旧整包又把服务器写成 v1。
     * 乙端此时 syncMeta 摘要是 v2、内存也不脏（确实已经推成功了），旧的脏检查放行，
     * 随后 liveSync 把服务器上的旧 v1 拉回来盖掉本机 v2 —— 刚改好的内容两秒内消失。
     * 判据：本机是真实正文（非占位），updatedAt 比索引里那条更新，内容摘要又对不上。
     * 这不是"要拉"而是"服务器上我们刚写的那版被旧快照盖了"：本机不动，立刻补推本机这份；
     * 补推仍走 publish 的单调闸，若服务器上真有比我们更新的版本，它不会让我们盖回去。 */
    if (k !== 'conv' && 本机记录 && !本机是占位 && remoteDigest) {
        try {
            const lu = Number(本机记录.updatedAt) || 0;
            const ru = Number(entry.updatedAt) || 0;
            if (lu > 0 && ru > 0 && lu > ru) {
                try { globalThis.__ofaiPullKeptNewer = { at: Date.now(), kind: k, id: String(id).slice(-30), localUpd: lu, remoteUpd: ru }; } catch { /* ignore */ }
                setTimeout(() => {
                    import('./push-entity.js').then((PE) => PE.pushEntityNow(k, id)).catch(() => { });
                }, 60);
                try { scheduleAccountPush(); } catch { /* 单条补推已经排上 */ }
                return { ok: true, skipped: 'local-newer', localUpd: lu, remoteUpd: ru, pushQueued: true };
            }
        } catch { /* 比不了就照旧走校验 */ }
    }

    // ⚠️ 这里原来有一条"摘要一样就当 fresh"的短路，已经删掉。
    // 它是"信一个存下来的值"而不是"校验"：本机正文被改坏、摘要却没更新时，
    // 它会毫不犹豫地判 fresh，把坏正文当好的用（最早那次丢消息就是这条路）。
    // 现在一律走下面的校验块：先看"本地正文 + 索引条目都动过没"（便宜），
    // 动过就重算整份摘要（等价于 DSH 的 readSession 重放校验），对不上才拉。

    // ── 摘要丢了，但本机正文还在：重算摘要，不要重拉 ────────────────────────────
    // 摘要会被"保存这条"这条正常路径顺手清掉（storePut → 标脏）。
    // 没有这一步的话，用户每次点开自己刚编辑过的会话、或 AI 每次读一个自己刚写过的文件，
    // 都要把正文从服务器上再搬一遍 —— 内容明明本机就有，而且往往和服务器一模一样。
    // 重算的口径与上传完全一致（entityJson + hashOne），所以算出来的值可以直接和清单比。
    if (remoteDigest && !hasDeltaBlocks) {
        try {
            const localRec = (k === 'conv') ? await getConversation(id)
                : (k === 'ws' ? await getWorkspace(id)
                    : (k === 'file' ? await peekLocalFile(id) : null));
            if (localRec && localRec.bodyMissing !== true) {
                // ── 每次读正文都验一遍（对齐 DSH 的 readSession：整份重放做校验）──────
                // 试过用 updatedAt 当 stat 做跳过：挡不住"内容坏了但时间戳没变"，
                // 而那种情况正是要抓的（实测：改坏正文、保留时间戳，短路会判 fresh）。
                // 所以读一次就整份算一次，宁可慢几十毫秒。
                const localStamp = Number(localRec.updatedAt) || 0;
                const localDigest = hashOne(entityJson(targetKind, localRec));
                if (String(localDigest) === remoteDigest) {
                    await recordSyncMetaDigest(k, id, localDigest, {
                        updatedAt: localRec.updatedAt, size: entry.size, path: entry.path,
                        verifiedLocal: localStamp,
                    });
                    return { ok: true, fresh: true, recounted: true, verified: 'digest' };
                }
            }
        } catch { /* 重算失败就照常重拉（宁可多花一次请求） */ }
    }

    // 就算设置里没填清单地址，也要给读正文一个正确的基准目录（分片清单就在那儿）。
    const savedUrl = OFAI.settings.accountSyncManifestUrl || ('user/files/' + INDEX_ROOT_FILE);

    const fetchBodyOf = async (en) => {
        const baseText = await fetchEntityBody({ ...en, sourceManifestUrl: en.sourceManifestUrl || savedUrl });
        if (!Array.isArray(en.deltas) || !en.deltas.length) return baseText;
        // 基准 + 依次拼块：拼出来的就是"本机那一份"，长度/摘要才对得上
        return await mergeDeltaBodies(baseText, en, (p) => fetchEntityBody({ path: p, chunks: 0, sourceManifestUrl: en.sourceManifestUrl || savedUrl }));
    };
    let text = '';
    try {
        text = await fetchBodyOf(entry);
    } catch (e) {
        // ── 取不到就刷新清单再试一次 ────────────────────────────────────────────
        // 典型场景：清单（或本机那份缓存）记的 path 指向一个**已经被清理掉的旧实体文件**。
        // 实体文件名带内容哈希，每改一次就换一个名字；对端下次同步时旧文件会被回收，
        // 于是"拿缓存里那份 path 去取"必然 404。
        // 这里不把失败直接抛给读路径：先强制重读清单（maxAge=0，绕开 60 秒缓存），
        // 按新的 path 再取一次。还是取不到才如实报错。
        let retried = null;
        try {
            const idx = await fetchRemoteEntityIndexCached(0, {});
            if (idx && Array.isArray(idx.entities)) {
                const fresh = matchEntry(idx.entities);
                if (fresh && String(fresh.path || '') && String(fresh.path) !== String(entry.path || '')) retried = fresh;
            }
        } catch { /* 刷新失败就按原错报 */ }
        if (!retried) return { ok: false, error: (e && e.message) || String(e) };
        try {
            text = await fetchBodyOf(retried);
            entry.path = retried.path;
        } catch (e2) {
            return { ok: false, error: (e2 && e2.message) || String(e2) };
        }
    }
    let rec = null;
    try { rec = JSON.parse(text); } catch { return { ok: false, error: 'body-not-json' }; }
    try { forgetChain(id); } catch { /* 清不掉还有 stamp 兜着 */ }
    try { await putHydratedRecord(KIND_OF_META[k] || k, rec); } catch (e) { return { ok: false, error: 'write-failed', detail: (e && e.message) || String(e) }; }
    try {
        await recordSyncMetaDigest(k, id, remoteDigest || hashOne(rec), {            updatedAt: rec && rec.updatedAt, size: entry.size, path: entry.path,
        });
    } catch { /* 记不上不影响这次拉到的内容 */ }
    return { ok: true, pulled: true, digest: remoteDigest, bytes: text.length };
}
