// 从 sync/auto.js 按职责拆出来的：mergeById / entitiesFromMetaAndDirty / localEntityIndex / unionRemoteEntityEntries
import { dumpAllStores, entityRevOf, getConversation, isPlaceholderRecord, isTombstoned, peekWorkspaceFile, readSyncMeta, reconcileSyncMeta, recordSyncMetaDigest } from '../src/persist.js';
import { entityJsonForUpload } from './apply.js';
import { pullEntityPack, pushAccountPack } from './sync.js';
import { buildManifest, convHashKey, entityConversationTitle, entityFilePathTitle, entityUploadBytes, entityWorkspaceIdOf, entityWorkspaceTitle, fileHashKey, fileWorkspaceIdField, pushShrinkVerdict } from './wire.js';
import { chainOfRecord, packChain } from './chain.js';
import { fileToWire, isMachineLocalFileKey, isMachineLocalPath } from './base.js';
import { gzipIfWorthIt } from '../src/gzip.js';
import { recoveredConversationUpdatedAt } from '../src/conversation-meta.js';
/* 拆出来以后漏掉的两个（查漏导入.mjs 报的）：它们来自 persist.js 的再导出表，
 * 不是本模块所在目录的符号，所以早先的字典里没命中。 */
import { dumpStoreKeys, dumpWorkspaces } from '../src/persist.js';
// 源文件里自己导出的名字（循环导入，只在函数体里取）
import { KIND_OF_META, cachedEntityJson, cachedEntityJsonAsync, clearEntityPathFix, entityFileName, entityIdentity, entityKey, entityKeyOf, entityNeedsUpload, entityPathFixMap, fileEntityKey } from './auto.js';

export function mergeById(localList, remoteList, { onConflict, resolveSameId } = {}) {
    const out = [];
    const remoteById = new Map();
    (remoteList || []).forEach((r) => {
        if (r && r.id != null) remoteById.set(String(r.id), r);
    });
    const seen = new Set();
    (localList || []).forEach((l) => {
        if (!l || l.id == null) return;
        const key = String(l.id);
        seen.add(key);
        const r = remoteById.get(key);
        if (!r) { out.push(l); return; }               // 本地独有：保留
        const lt = Number(l.updatedAt) || 0;
        const rt = Number(r.updatedAt) || 0;
        const preferRemote = rt > lt;
        // 占位记录（正文还没取回来的目录项）不能进内容合并：它的 session 是 null，
        // 合并逻辑要读会话内部字段，一进去就抛 "reading 'updatedAt'"。
        // 占位遇到真记录时，直接让真记录赢（占位的 updatedAt 只是清单里的元数据）。
        if (isPlaceholderRecord(l) || isPlaceholderRecord(r)) {
            const winner = isPlaceholderRecord(l) ? r : l;
            out.push(winner);
            return;
        }
        if (resolveSameId) {
            const resolved = resolveSameId(l, r, key);
            if (resolved) {
                out.push(resolved);
                // 只有真的"按较新取舍"才算冲突。合并过了的不再记成冲突，
                // 否则日志会把合并成功的条目谎报成"已按较新一方保留"。
                if (onConflict && (resolved === l || resolved === r) && lt !== rt && lt > 0 && rt > 0) {
                    onConflict(key, resolved === r ? 'remote' : 'local');
                }
                return;
            }
        }
        if (preferRemote) {
            out.push(r);
            // 第三个参数 replaced=true：本机这一版被远端**整体换掉**了（不是合并、不是追加）。
            // 调用方据此留一份同步前的完整副本 —— 本机可能有还没推上去的内容，
            // 而"被换掉"和"按较新取舍"在后果上是一回事，得让上面看得见。
            // 走 onConflict 这个既有回调、不引入新标识符：本函数会被 probe 单独抽出来跑。
            if (onConflict) onConflict(key, 'remote', true);
        } else {
            out.push(l);
            if (onConflict && rt > 0 && lt > rt) onConflict(key, 'local');
        }
    });
    (remoteList || []).forEach((r) => {
        if (r && r.id != null && !seen.has(String(r.id))) out.push(r);  // 远端独有：并入
    });
    return out;
}

// ── 一个实体一个文件：编码 ───────────────────────────────────────────────
// 服务端每个实体一个文件，文件名必须由 (种类, id) 确定性地算出来，两端各算一遍
// 就能对上，不需要在清单里存"上次叫什么名"。
//
// 名字的形状是查过接口定下来的，不是猜的。POST /api/files/upload 会拿 request.body.name 过
// validateAssetFileName()，那个函数第一行就是
//   if (!/^[a-zA-Z0-9_\-.]+$/.test(inputFilename)) -> 400 "Illegal character in filename"
// 也就是说 **name 里不能有斜杠**，传 'a/b.json' 会被直接拒掉。所以只能用平铺名字。
//
// 实测（2026-10 在这台机器上跑的，不是推测）：
//   ① 把 sillytavern@1.19.0 的 src/endpoints/files.js 原文抽出来挂到一个最小 express 上，
//      直接调 validateAssetFileName()：平铺 .json 接受；带斜杠 / 带空格 / 带中文一律
//      "Illegal character in filename"；'.x.json' 被拒（Filename cannot start with '.'）；
//      '.js' 被拒（Forbidden file extension，UNSAFE_EXTENSIONS 里那一串同理）。
//   ② 同一套原文路由真发一次 multipart POST：'ofai-acct-c-cv1-...json' 返回 200 且
//      user/files 下确实落了文件；'ofai-entities/c/c1.json' 返回 400。
//   结论：平铺文件名，只由字母数字和 _ - . 组成，扩展名一律 .json。
//   （没能验证的：用户服务器上那份酒馆是哪个版本 —— 真机隧道当时不可达，只核了官方 1.19.0。）
//
// 名字里带一段内容哈希，是为了"同一个实体换了内容"时能直接覆盖同一个名字，
// 而同一个实体**同一个 id 永远映射到同一个文件名**（哈希取自身份键，不是内容）。

/**
 * 按需版的上行实体索引：算清单不再需要把整库读进内存。
 *
 * 原理：**没变**的条目，正文摘要和远端文件名在上次上传成功时已经记在 syncMeta 里
 * （见 recordSyncMetaDigest 的 extra 参数）；只有 `digest` 为空的条目才是真的需要重算。
 * 所以这一步只读**脏的那几条**正文，其余从索引里抄。脏条目仍然交给 localEntityIndex 算，
 * 保证与老路径逐字节同一个 digest（不算第三套）。
 *
 * 两种情况退回整库（返回 ok:false）：
 *   ① syncMeta 与 updatedAt 索引对不上 —— 索引不可信时不敢拿它生成清单，
 *      清单写错会把别的设备的数据从索引里挤出去（真机丢过 189 条那条路）。
 *   ② syncMeta 一条都没有（全新安装 / 升级后第一次）—— 那时没有可抄的摘要。
 *
 * 曾经还有一条"files 有脏条目就整库退回"，理由是"文件实体的 id 是工作区+路径的复合键，
 * 光凭 id 取正文容易取错"。这条已经去掉：复合键里**本来就带着工作区与路径**，
 * 用 `peekWorkspaceFile(工作区, 路径)`（同一个函数，按 wsPath 唯一索引取）取正文不可能取错。
 * 而 AI 每次写文件都会制造一条脏文件实体 —— 留着这条判据等于让按需路径**永远退回整库**，
 * 也就是库一大就再也不自动备份（正是"本地攒着几百条只在本机"的成因）。
 */
export async function entitiesFromMetaAndDirty(remoteEntities) {
    // ⚠️ 这里曾经是「reconcile 报 missing/stale 就直接放弃」—— 但它报的是**这次补了几条**，
    // 而不是「现在还是不是缺」。`reconcileSyncMeta()` 末尾已经 await flushDirtyMeta() 落盘，
    // 也就是说它返回的那一刻索引已经补齐了。旧写法等于「我刚修好 → 所以我不干」。
    // 真机后果：按需路径第一次必然失败 → 落到整库 dumpAllStores()（210 MB）→ 渲染进程 OOM，
    // 页面再也打不开；用户看到的是「待上传 187 条」怎么点都不动。
    // 现在的口径：补过就再核一遍，核过就继续；只有真补不上才放弃。
    const rec = await reconcileSyncMeta();
    if (rec.missing > 0 || rec.stale > 0) {
        const rec2 = await reconcileSyncMeta();   // 第二轮：上一轮补的已经落盘，这轮应该全 0
        if (rec2.missing > 0 || rec2.stale > 0) {
            return { ok: false, reason: 'meta-incomplete', detail: { first: rec, second: rec2 } };
        }
    }
    const meta = await readSyncMeta();
    if (!meta.length) return { ok: false, reason: 'meta-empty' };
    // ── 安全前提：没有服务器清单就没有"可抄的稳定条目" ────────────────────────
    // 按需路径的整个立足点是"**未变的**条目（digest 与服务器那份一模一样）不必读正文"。
    // 没有清单就无从判断哪条没变，于是退回整库（那边本来就逐条算过分了）。
    const remoteList = Array.isArray(remoteEntities) ? remoteEntities : null;
    if (!remoteList) return { ok: false, reason: 'no-remote-index' };
    const remoteDigestByKey = new Map();
    remoteList.forEach((r) => { if (r && r.kind) remoteDigestByKey.set(entityKeyOf(r), String(r.digest || '')); });

    /**
     * 是不是"未变"条目 —— 判据只有一条：**syncMeta 里记的摘要与服务器清单那一条完全一致**。
     *
     * 为什么必须是"摘要相等"而不是"syncMeta 里有摘要"：未变条目**不会带正文**进这一轮
     * （`light` 里没有它），而上传阶段 `entityJsonForUpload` 要拿正文序列化。
     * 一旦它的摘要和服务器对不上，它就会被判成"要上传"→ 去序列化一条**没有正文的记录**
     * → 拿空内容把服务器上的真内容覆盖掉（任务书失败模式 B，最严重的那种）。
     * 摘要相等 ⇒ `entityNeedsUpload` 永远不会选它 ⇒ 永远不会去取它的正文 ⇒ 结构上不可能发生。
     */
    const isStable = (m) => {
        const kind = KIND_OF_META[m.kind];
        if (!kind || !m.digest) return false;
        return remoteDigestByKey.get(entityKey(kind, m.entityId)) === String(m.digest);
    };
    const dirty = meta.filter((m) => m.kind !== 'ws' && !isStable(m));

    const light = { workspaces: [], conversations: [], files: [] };
    // 工作区**一律整表读**（记录里只有名字和目录表，没有正文，几百条也就几十 KB）：
    // `reconcileSyncMeta()` 刻意跳过工作区，所以"本机有工作区、syncMeta 里却没有它那一行"
    // 是正常状态（老库 / 从没走过 storePut）。只信 syncMeta 的话，那些工作区会被漏出清单。
    try { light.workspaces = await dumpWorkspaces(); } catch { light.workspaces = []; }
    // ── 本机**确实还有**这条记录吗（只读键、不读正文）────────────────────────
    // syncMeta 里会留下"记录已经删掉、那一行还在"的孤儿行。照孤儿行生成稳定条目，
    // 等于把一条已经删掉的实体重新写回清单 —— 对端按清单去拉会得到 404，
    // 看起来就像"数据丢了"。所以稳定条目的成立条件里必须加一句"本机还找得到这个键"。
    let localKeys = null;
    try { localKeys = await dumpStoreKeys(); } catch { localKeys = null; }
    if (!localKeys) return { ok: false, reason: 'keys-unreadable' };
    const convKeySet = new Set((localKeys.conversationIds || []).map(String));
    const fileKeySet = new Set((localKeys.fileKeys || []).map(String));
    const stillLocal = (kind, id) => (kind === 'conversation' ? convKeySet.has(String(id))
        : (kind === 'file' ? fileKeySet.has(String(id)) : true));
    let readFailed = 0;
    for (let i = 0; i < dirty.length; i += 4) {
        await Promise.all(dirty.slice(i, i + 4).map(async (m) => {
            try {
                if (m.kind === 'conv') {
                    const c = await getConversation(m.entityId);
                    if (c) light.conversations.push(c); else readFailed += 1;
                } else if (m.kind === 'file') {
                    // 文件实体的身份就是 `工作区\u0000路径` —— 拆开就能按 wsPath 唯一索引精确取那一条。
                    const k = String(m.entityId == null ? '' : m.entityId);
                    const at = k.indexOf('\u0000');
                    const wsId = at >= 0 ? k.slice(0, at) : '';
                    const path = at >= 0 ? k.slice(at + 1) : '';
                    const f = path ? await peekWorkspaceFile(wsId, path) : null;
                    if (f) light.files.push(f); else readFailed += 1;
                }
            } catch { readFailed += 1; }
        }));
    }
    const dirtyEntries = await localEntityIndex(light, { withFileBodies: false, remoteEntities });
    /* ── 块数补齐（dirty / 占位条目）─────────────────────────────────────────
     * `localEntityIndex()` 是按本机记录现算的，它不知道"这条正文在服务器上分了几块"；
     * 而 syncMeta 知道（读侧探出块数后落的盘，见 persist/core.js stampEntityChunks）。
     * 不补这一步的后果：这条会话每次都走 dirty 分支，清单里永远没有 `chunks`，
     * 于是每台设备每次打开它都要探 `.p0…pN`，越界必然 404 ——
     * 线上实测 695 条里只有 12 条带 chunks，而 7.4 MB 那条大会话压根没有，
     * 点击矩阵那 7 个「坏点」全是这种探测 404（一条页面报错都没有）。 */
    if (dirtyEntries.length) {
        const 块数 = new Map();
        for (const m of meta) {
            const n = Number(m && m.chunks) || 0;
            const kind = m && KIND_OF_META[m.kind];
            if (n > 1 && kind) 块数.set(entityKey(kind, m.entityId), n);
        }
        if (块数.size) {
            for (const e of dirtyEntries) {
                if (e && !e.chunks) {
                    const n = 块数.get(entityKeyOf(e));
                    if (n) e.chunks = n;
                }
            }
        }
    }
    const dirtyKeys = new Set(dirtyEntries.map((e) => entityKeyOf(e)));

    // 远端清单里已经记着的文件名**优先**：压缩过的正文叫 `...json.gz`，
    // 光靠 entityFileName() 重算会算回未压缩的名字，清单就指向一个不存在的文件。
    const remotePathByKey = new Map();
    (Array.isArray(remoteEntities) ? remoteEntities : []).forEach((r) => {
        if (r && r.kind && typeof r.path === 'string' && r.path) remotePathByKey.set(entityKeyOf(r), r.path);
    });
    // 未变条目的 title / workspaceId / seq 也从服务器清单那一条抄。
    // ⚠️ 必须抄：syncMeta 里只有 digest/path/size/updatedAt，不含这三个字段。
    // 早先这里是 `title: ''`、也没有 seq/workspaceId —— 一旦按需路径真的跑起来（本轮之前它
    // 几乎永远被 dirty-file 挡回整库，所以这个洞没露出来过），写出去的清单就会丢掉标题、
    // 文件和会话也挂不回工作区。未变条目 = 服务器上本来就有它，那三个字段正是服务器那份的。
    const remoteEntryByKey = new Map();
    (Array.isArray(remoteEntities) ? remoteEntities : []).forEach((r) => {
        if (r && r.kind) remoteEntryByKey.set(entityKeyOf(r), r);
    });

    const stable = [];
    for (const m of meta) {
        // 工作区一律由上面的整表读负责（syncMeta 那一行可能压根不存在），这里跳过，免得重复。
        if (m.kind === 'ws') continue;
        if (!isStable(m)) continue;
        const kind = KIND_OF_META[m.kind];
        if (!kind) continue;
        // 记录已经被删掉、只剩 syncMeta 那一行：不许拿它生成条目（见 stillLocal 那段说明）。
        if (!stillLocal(kind, m.entityId)) continue;
        const key = entityKey(kind, m.entityId);
        if (dirtyKeys.has(key)) continue;
        const rem = remoteEntryByKey.get(key) || null;
        const wsField = rem && rem.workspaceId != null && rem.workspaceId !== ''
            ? { workspaceId: String(rem.workspaceId) }
            : {};
        const seq = rem ? (Number(rem.seq) || 0) : 0;
        // 本机有墓碑 ⇒ 这条已经被用户删掉：不许再出现在要写上去的清单里（否则删除会被自己推回来）。
        // 判据与上行闸门同一套（`isTombstoned(kind, id, rev)`），这里 rev 用服务器那条的 seq。
        if (isTombstoned(kind, String(m.entityId), seq)) continue;
        stable.push({
            kind,
            id: m.entityId,
            title: rem && rem.title != null ? String(rem.title) : '',
            ...wsField,
            path: String(remotePathByKey.get(key) || m.path || entityFileName(kind, m.entityId, undefined, m.digest)),
            digest: String(m.digest),
            size: Number(m.size) || 0,
            updatedAt: Number(m.updatedAt) || (kind === 'conversation' ? recoveredConversationUpdatedAt({ id: m.entityId }) : 0),
            // `seq` 是墓碑判据用的序号（上行侧要拿它跟本机墓碑比大小）。抄服务器那份。
            seq,
            ...(Number(m.chunks) > 1 ? { chunks: Number(m.chunks) } : {}),
            /* ⚠️ **链和增量块也要抄**（这一行是 2026-12-08 定位到的真 bug）。
             * "未变条目"的意思是"这一条在服务器上什么样，就是现在这样"——那么服务器那条身上的
             * `chain`（消息链尾巴）、`chainLen`（总条数）、`deltas`（增量块目录）当然也是它的现状。
             * 原来这里只抄了 title/path/digest/size/updatedAt/seq，把链和块丢了，后果是：
             *   · 任何一台设备做一次整包推送，就会把被别的设备增量更新过的那条**打回"无链无块"**；
             *   · 之后所有设备都比不出"是接尾巴还是中间分叉"，只能退回整条摘要判冲突；
             *   · 更狠的是 `deltas` 一丢，**服务器上那些增量块就成了没人引用的孤儿文件**，
             *     别的设备再也看不到那几条追加的消息（正文还在盘上，但索引不指向它）。
             * 实测现场：B 看到的条目键是 `kind,id,title,workspaceId,path,digest,size,updatedAt,seq`
             * —— 正好就是这里少抄四样，于是 B 把甲端追加的那句覆盖掉了。
             * 判据：只要服务器那条有，就原样带过去；没有才不写（保持清单紧凑）。 */
            ...(rem && Array.isArray(rem.chain) && rem.chain.length
                ? { chain: rem.chain.slice(), chainLen: Number(rem.chainLen) || rem.chain.length }
                : {}),
            ...(rem && Array.isArray(rem.deltas) && rem.deltas.length ? { deltas: rem.deltas.map((d) => ({ ...d })) } : {}),
        });
    }
    return { ok: true, stores: light, entities: [...stable, ...dirtyEntries], dirtyCount: dirty.length, readFailed };
}


/**
 * 键级本地索引：判"本机有没有这一条 / 有没有正文"，**一个字节的正文都不读**。
 *
 * 数据来源三样，都是小东西：
 *   · dumpStoreKeys()          —— 键（getAllKeys，不取记录；files 走 wsPath 索引的键）；
 *   · readSyncMeta()           —— 每条几十字节的元数据（digest/size/updatedAt）；
 *   · placeholderDigestTable() —— 占位记录的键级表（localStorage）。
 *
 * digest 口径：占位 → 清单里抄下来的那份（占位记录是"服务器上那份的目录项"，不能现算）；
 * 有正文 → syncMeta 里记的那份。本机刚改过的那几条 syncMeta 的 digest 是空串 ——
 * 空串一定不等于远端，于是它们会被算成"变了"，宁可多拉一次也不漏。
 *
 * ⚠️ 只给**拉取侧的差集比对**（fetch-pack）用。不能拿去当上行集合：
 * 占位记录没有正文，传上去就是用空覆盖服务器上的真内容。
 */
export async function localEntityIndexLite() {
    const p = await import('../src/persist.js');
    const keys = await p.dumpStoreKeys();
    const meta = await p.readSyncMeta().catch(() => []);
    const ph = (typeof p.placeholderDigestTable === 'function') ? p.placeholderDigestTable() : new Map();
    const metaKeyOf = (kind, id) => (kind === 'conversation' ? 'conv' : (kind === 'workspace' ? 'ws' : 'file')) + ':' + String(id);
    const metaBy = new Map();
    for (const m of (meta || [])) {
        if (!m || m.kind == null || m.entityId == null) continue;
        metaBy.set(String(m.kind) + ':' + String(m.entityId), m);
    }
    const list = [];
    const add = (kind, id, extra) => {
        const idS = String(id);
        const phMeta = ph.get(kind + '|' + idS) || null;
        const m = metaBy.get(metaKeyOf(kind, idS)) || null;
        list.push(Object.assign({ kind, id: idS }, extra || {}, {
            digest: phMeta ? String(phMeta.digest || '') : (m ? String(m.digest || '') : ''),
            size: phMeta ? 0 : (m ? Number(m.size) || 0 : 0),
            updatedAt: m ? Number(m.updatedAt) || (kind === 'conversation' ? recoveredConversationUpdatedAt({ id: idS }) : 0) : (kind === 'conversation' ? recoveredConversationUpdatedAt({ id: idS }) : 0),
            bodyMissing: phMeta ? true : undefined,
        }));
    };
    ((keys && keys.workspaceIds) || []).forEach((id) => add('workspace', id));
    ((keys && keys.conversationIds) || []).forEach((id) => add('conversation', id));
    ((keys && keys.fileKeys) || []).forEach((k) => add('file', k));
    return list;
}

/**
 * 兜底索引：syncMeta 不可用时（全新安装 / 索引被清 / 读不出来）算"本机有哪些实体、各自摘要"。
 *
 * 与 `dumpAllStores() + localEntityIndex()` 的**唯一**区别是内存形态：那边一次把整库正文
 * 读成一个数组（536 MB 的库直接把渲染进程顶到 3 GB，2026-12-06 事故），这边一次只读**一条**，
 * 算完就丢，内存峰值 = 最大那一条（几 MB）。代价是同一条路要读 N 次库，但这条路本来就是
 * "索引坏了"的罕见分支，宁可慢也不能把页面弄死。
 *
 * 占位记录不进来：它没有正文，后面"把服务器有、本机没正文的条目补成目录项"那一步会
 * 从远端清单里把它补回清单（口径与按需路径完全一致）。
 */
export async function localEntityIndexStreamed(remoteEntities) {
    const keys = await dumpStoreKeys();
    const workspaces = await dumpWorkspaces().catch(() => []);
    const out = [];
    const take = async (light) => {
        const got = await localEntityIndex(light, { withFileBodies: false, remoteEntities });
        for (const e of got || []) out.push(e);
    };
    // 工作区：整表读（记录里只有名字和目录表，没有正文），一次算完。
    if (workspaces.length) await take({ workspaces, conversations: [], files: [] });
    const convIds = (keys && keys.conversationIds) || [];
    const fileKeys = (keys && keys.fileKeys) || [];
    const jobs = [];
    convIds.forEach((id) => jobs.push(async () => {
        const rec = await getConversation(String(id)).catch(() => null);
        if (!rec) return;
        await take({ workspaces: [], conversations: [rec], files: [] });
    }));
    fileKeys.forEach((k) => jobs.push(async () => {
        const s = String(k);
        const at = s.indexOf('\u0000');
        if (at < 0) return;
        const rec = await peekWorkspaceFile(s.slice(0, at), s.slice(at + 1)).catch(() => null);
        if (!rec) return;
        await take({ workspaces: [], conversations: [], files: [rec] });
    }));
    // 4 条并发（与 entitiesFromMetaAndDirty 读脏条目同口径）：再多只会把峰值抬回去。
    for (let i = 0; i < jobs.length; i += 4) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(jobs.slice(i, i + 4).map((f) => f().catch(() => { /* 单条读失败不影响其它 */ })));
    }
    return { ok: true, entities: out, stores: { workspaces, conversations: [], files: [] } };
}

export async function localEntityIndex(stores, { withFileBodies = false, withPlaceholders = false, remoteEntities = null } = {}) {    const list = [];
    // 一个同步循环连续序列化几百条正文会把输入/渲染一起冻住。每片约 6ms 主动让出一个宏任务；
    // 单个超大正文的 stringify 仍是原子的（另有流式哈希降低二次开销），但不会积成数秒长任务。
    let sliceAt = performance.now();
    const breathe = async () => {
        if (performance.now() - sliceAt < 6) return;
        await new Promise((r) => {
            // 可见时把下一帧真的还给绘制/输入；定时器0在持续索引时可能连续占满帧。
            if (typeof document !== 'undefined' && !document.hidden && typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(r, 0));
            else setTimeout(r, 0);
        });
        sliceAt = performance.now();
    };
    // ── 占位记录（正文还没取回来）────────────────────────────────────────────
    // 默认**不收**：这个列表就是"上行集合"，而占位记录没有正文 —— 一旦传上去就是用空覆盖
    // 服务器上的真内容（任务书失败模式 B）。
    //
    // `withPlaceholders: true` 只给**拉取侧的差集比对**用（pullEntityPack）：那里的语义是
    // "这条我已经有了（只是正文还没取回来）"，于是远端没变就一次都不拉 —— 这正是"按需拉正文"
    // 能成立的地方。**任何上行路径都不许传 true。**
    //
    // ⚠️ 占位记录的 digest **不能现算**（这里踩过，第一版就是这么错的）：
    // 现算必然把"正文缺失"这一事实算进哈希里（会话是 `session:null`，文件是 `text:null`），
    // 于是永远和清单里那份对不上 → 每次启动都判成"本机没有" → 又整份拉一遍，
    // 按需拉正文完全失效（而且看起来一切正常，只有请求计数会露馅）。
    // 所以占位记录的 digest/size **一律用建它时从清单里抄下来的那一份**（digest 是"那份正文的
    // 指纹"，不是"这条本地记录目前的指纹"）—— 这正是占位记录存在的意义：它是对服务器上那份
    // 内容的**目录项**。等正文取回来之后 bodyMissing 被摘掉，就恢复成现算（上面那条注释说的
    // 不变式：两条路径必须算出同一个 digest）。
    const phOf = (r) => (r && r.bodyMissing === true ? (r.bodyMissingMeta || {}) : null);
    const phFilter = (r) => (withPlaceholders || !!globalThis.__ofaiAllowPlaceholderUpload) || !(r && r.bodyMissing === true);
    /**
     * 这条实体**还被墓碑压着**吗（计划 §4 的上行侧闸门）。
     *
     * 为什么必须在这里拦：一个被删掉的条目如果在推送上行的集合里，它就会被重新传上去 ——
     * 服务端那份"删除"于是被复活，另一台设备下次同步又把它拿回来。
     * 判据与"应用墓碑"严格同一套（`rev ≤ 墓碑.seq`，见 persist.isTombstoned），不抄第二份。
     * 占位记录的 rev 是清单里抄来的号，同样参与比较 —— 这一点是刻意的：
     * 用户删掉一条本机从没打开过的会话时，墓碑的号就是照着那个号抬上去的。
     */
    const tombFilter = (kind, id, rev) => !isTombstoned(kind, id, rev);
    for (const w of (stores.workspaces || [])) {
        if (!w || w.id == null) continue;
        if (!phFilter(w)) continue;
        const id = String(w.id);
        const ph = phOf(w);
        if (!tombFilter('workspace', id, ph ? Number(ph.seq) || 0 : entityRevOf(w))) continue;
        const rec = ph ? null : await cachedEntityJsonAsync('workspace', w, 'ws\u0000' + id + '\u0000' + (w.updatedAt || 0) + '\u0000' + (w.name || ''));
        list.push({
            kind: 'workspace', id, title: entityWorkspaceTitle(w),
            // `rev`：这条记录**在本机**的写序号（墓碑判据；上行闸门读它）。
            // 占位记录没有自己的 rev（正文都没取回来），用清单抄来的 seq 顶 —— 它的语义就是
            // "本机知道的、这条最新的号"，判据要的正是这个。
            rev: ph ? (Number(ph.seq) || 0) : entityRevOf(w),
            // 上传成功之后 buildManifest 收尾会把 `rev` 规范成 `seq`（清单里那个字段名）。
            seq: ph ? (Number(ph.seq) || 0) : entityRevOf(w),
            digest: ph ? String(ph.digest || '') : rec.digest,
            size: ph ? (Number(ph.size) || 0) : entityUploadBytes('workspace', w, rec.json),
            updatedAt: Number(w.updatedAt) || 0,
            // 占位记录 = 本机**没有正文**：向上标出来，上行侧两道过滤（entityNeedsUpload、
            // pushAccountPack 里那个 filter）都靠它把这条挡在上传之外。判据长在条目自己身上，
            // 就不依赖"调用点记不记得它是不是占位"（与 entityNeedsUpload 的原注释同一理由）。
            bodyMissing: ph ? true : undefined,
        });
        await breathe();
    }
    for (const c of (stores.conversations || [])) {
        if (!c || c.id == null) continue;
        if (!phFilter(c)) continue;
        const id = String(c.id);
        const ph = phOf(c);
        if (!tombFilter('conversation', id, ph ? Number(ph.seq) || 0 : entityRevOf(c))) continue;
        const rec = ph ? null : await cachedEntityJsonAsync('conversation', c, convHashKey(c));
        list.push({
            kind: 'conversation', id, title: entityConversationTitle(c), workspaceId: entityWorkspaceIdOf(c.workspaceId),
            rev: ph ? (Number(ph.seq) || 0) : entityRevOf(c),
            seq: ph ? (Number(ph.seq) || 0) : entityRevOf(c),
            digest: ph ? String(ph.digest || '') : rec.digest,
            size: ph ? (Number(ph.size) || 0) : entityUploadBytes('conversation', c, rec.json),
            // 会话的 0/缺失不是“1970 年修改”，是旧版本写坏的元数据；用 createdAt 等确定性回退，
            // 让索引仍带真实修改时间。其它实体保持原口径，不凭空造时间。
            updatedAt: recoveredConversationUpdatedAt(c),
            bodyMissing: ph ? true : undefined,
            // 增量哈希链：每步一个 16 位十六进制，跟着索引走。对端不下正文就能知道
            // "差在第几条、是接尾巴还是中间分叉"。占位记录没有正文 → 不写。
            // 只存**尾巴**（CHAIN_TAIL 个）+ 总长度：全链会把工作区片撑到上兆。
            ...(ph ? {} : packChain(chainOfRecord(c))),
        });
        await breathe();
    }
    const rawFiles = stores.files || [];
    // 只有带 blob 的记录需要异步转一次；纯文本记录 fileToWire 是同步且等价的，直接哈希。
    const wireByIndex = new Map();
    await Promise.all(rawFiles.map(async (rec, i) => {
        if (!rec || !phFilter(rec)) return;
        if (rec.bodyMissing === true) return;              // 占位：不读正文、不哈希（见上面的说明）
        if (withFileBodies || rec.blob) wireByIndex.set(i, await fileToWire(rec));
    }));
    for (let i = 0; i < rawFiles.length; i++) {
        const f = wireByIndex.get(i) || rawFiles[i];
        if (!f || f.workspaceId == null || f.path == null) continue;
        if (!phFilter(f)) continue;
        if (isMachineLocalPath(f.path)) continue;      // 机器内部文件不进同步（两个方向一致）
        const id = fileEntityKey(f.workspaceId, f.path);
        const ph = phOf(f);
        if (!tombFilter('file', id, ph ? Number(ph.seq) || 0 : entityRevOf(f))) continue;
        // 文件占位记录里哪些字段是"抄来的元数据"：bodyMissingMeta.size 是**实体文件的字符数**
        // （跟清单里的 size 同口径），**不是**文件正文字节数（记录自己的 f.size 才是那个）。
        // 拿 f.size 去比会永远对不上（"明文长度 vs 实体 JSON 长度"），又变成每次都拉。
        const rec = ph ? null : await cachedEntityJsonAsync('file', f, fileHashKey(f));
        list.push({
            kind: 'file', id, title: entityFilePathTitle(f.path), ...fileWorkspaceIdField(id, f.workspaceId),
            rev: ph ? (Number(ph.seq) || 0) : entityRevOf(f),
            seq: ph ? (Number(ph.seq) || 0) : entityRevOf(f),
            digest: ph ? String(ph.digest || '') : rec.digest,
            size: ph ? (Number(ph.size) || 0) : entityUploadBytes('file', f, rec.json),
            updatedAt: Number(f.updatedAt) || 0,
            bodyMissing: ph ? true : undefined,
        });
        await breathe();
    }
    // ── 路径：**服务器清单里已经记着的那份优先** ────────────────────────────
    // 为什么不能无条件用 entityFileName() 重算（这是一个真实的破坏性 bug）：
    // 正文超过阈值时上传用的是 `.json.gz`（见 gzipIfWorthIt），而 `.json` 那个文件**从来没被创建过**。
    // 原来这里每次重算都把 path 重置回 `.json`，于是：
    //   · 第一次推一条大对话 → 上传 `.gz` → 上传后写回 `.gz` → 清单记 `.gz` ✅
    //   · 下一次推（哪怕只改了别的东西）→ 重算把那条的 path 又变回 `.json` → **清单指向一个不存在的文件** ❌
    // 后果是硬伤：新设备（或清了站点数据之后）按清单去拉，那两个文件 **404**，恢复不出来。
    // 实测现场：磁盘 246 个实体文件、清单只引用 188 个（60 个孤儿 / 20.1 MB），
    // 另有 2 条清单指着磁盘上不存在的 `.json`。
    //
    // `remoteEntities` 传进来时（= 我们刚读过服务器清单），就按 (kind,id) 取那份清单记的路径。
    // 没有它（例如首装时服务器上还没有清单）才退回默认名 —— 那种情况下本来也还没有 `.gz`。
    const remotePathOf = new Map();
    (Array.isArray(remoteEntities) ? remoteEntities : []).forEach((r) => {
        if (r && r.kind && (r.id != null || r.name != null) && typeof r.path === 'string' && r.path) {
            remotePathOf.set(entityKeyOf(r), r.path);
        }
    });
    const remoteDigestOf = new Map();
    (Array.isArray(remoteEntities) ? remoteEntities : []).forEach((r) => {
        if (r && r.kind && (r.id != null || r.name != null)) remoteDigestOf.set(entityKeyOf(r), String(r.digest || ''));
    });
    const fixes = entityPathFixMap();
    list.forEach((e) => {
        // 反向控制 `__ofaiForceResetPath`（**只有测试台会设置**，生产永不设置）：
        // 把"路径一律重算"的旧行为装回去。用来证明下面那条断言真的在盯
        // ——旧行为会让 `.json.gz` 被重算回 `.json`，清单指向一个不存在的文件。
        if (globalThis.__ofaiForceResetPath === true) { e.path = entityFileName(e.kind, e.id); return; }
        const key = entityKeyOf(e);
        const fixed = fixes[key];
        const remote = remotePathOf.get(key);
        // 远端清单已经跟修正表一致 ⇒ 这条修正已经落进清单了，便签可以撕掉。
        if (fixed && remote === fixed) clearEntityPathFix(key);
        // 修正表记的是"磁盘上真实存在的文件"，最优先。
        if (fixed) { e.path = fixed; return; }
        const remoteDigest = remoteDigestOf.get(key) || '';
        // 这条的正文和服务器上那份**不是同一份** ⇒ 换一个带新摘要的文件名去写。
        // 不换的话就是同名覆盖：真机事故里"清单指纹说的是 .gz 那份、同名 .json 是更早的旧内容"
        // 正是这么来的 —— 对端读到哪个版本全看谁后写。
        if (e.digest && remoteDigest && String(e.digest) !== remoteDigest) {
            e.path = entityFileName(e.kind, e.id, undefined, e.digest);
            return;
        }
        e.path = remote || entityFileName(e.kind, e.id, undefined, e.digest);
    });
    // ── 收口：这里**不再**自动把服务器条目补进来 ─────────────────────────────
    // 补这一步（unionRemoteEntityEntries）只由**推送写清单**那条路径显式调用
    // （见 pushAccountPack），而且要先过覆盖率判据。理由：
    //   · 下拉路径/自检路径要的是"本机**真的有**什么"，补进来会让"本机 1 条 ↔ 服务器 5 条"
    //     这种事实被抹平成"看起来一样全"（harness_sync_guard ① 就是拿它守的）；
    //   · 只有"写清单"那一步的语义是"这份索引要包含谁"，那才是该做并集的地方。
    // 反向控制 `__ofaiDropRemoteOnlyEntries` 仍然留着：见 pushAccountPack 里对它的判断。
    return list;
}

/**
 * 这次推送会不会把服务器清单**明显缩小**（`pushShrinkVerdict` 的判据，单独抽出来是为了
 * 让"要不要并集"和"要不要拦"用**同一把尺子**，不会互相拆台）。
 *
 * 现在它的调用点只有一个：**读不到服务器清单**那一段（下面是硬护栏）。
 * 反过来说：只要这一轮读到了服务器清单，并集就已经把索引保住了，本函数不会被用到。
 */

/**
 * 把"服务器清单里已经记着、而本机这次索引里没有"的条目**原样补进来**。
 *
 * ── 为什么必须有这一步（这是真机上丢过 189 条索引的那个 bug）────────────────────
 * `localEntityIndex()` 产出的是**上行集合**：它只收本机有正文的记录，占位记录默认被剔除
 * （见 withPlaceholders 那段"任何上行路径都不许传 true"）。而推送写清单用的是
 * `buildManifest(manifestPack, localEntities)` —— `entities` 数组**就是这个列表本身**。
 * 于是"本机只有 7 条正文、服务器上有 196 条"的机器一推，清单就被改写成 7 条：
 * 服务器上那 196 个实体文件的**字节一个都没少**，但它们**从索引里掉出去了**，
 * 别的设备读清单时就再也看不到它们（用户看到的是"备份里只剩 7 条"）。
 *
 * 所以推送写清单时的正确口径是：**清单 = 本机这次带的 ∪ 服务器上已有而本机没带的**。
 * 补进来的那条是**纯目录项**：path / digest / size / updatedAt / seq 一律照抄服务器那份，
 * 正文一个字节都不动（也不参与上传，见 pushAccountPack 里对 `bodyMissing` 的过滤）。
 * 推送于是只能**增/改**条目，绝不允许因为"本机没有"就把索引条目删掉。
 *
 * 不许补回来的一种情况：**本机有这条的墓碑**。那种"少一条"是用户自己删的，
 * 是合法收缩（删除靠墓碑传播），补回来等于把删除复活。判据与 localEntityIndex 里
 * 那道 tombFilter 严格同一套（`isTombstoned(kind, id, rev)`），只是这里 rev 取服务器那条的序号。
 */
export function unionRemoteEntityEntries(index, remoteEntities) {
    const have = new Set((index || []).map((e) => entityKeyOf(e)));
    const mirrored = [];
    (Array.isArray(remoteEntities) ? remoteEntities : []).forEach((r) => {
        if (!r || !r.kind || (r.id == null && r.name == null)) return;
        if (typeof r.path !== 'string' || !r.path) return;
        // 机器内部文件本机**有意**不持有（见 isMachineLocalFileKey）：不该由这一步补回来。
        if (r.kind === 'file' && isMachineLocalFileKey(entityIdentity(r))) return;
        const key = entityKeyOf(r);
        if (!key || have.has(key)) return;
        const seq = Number(r.seq) || 0;
        // 本机有墓碑 ⇒ 这是用户删掉的，不许补（补 = 删除被自己推回来）。
        if (isTombstoned(r.kind, entityIdentity(r), seq)) return;
        have.add(key);
        mirrored.push({
            kind: r.kind,
            id: entityIdentity(r),
            title: r.title != null ? String(r.title) : '',
            ...(r.workspaceId != null && r.workspaceId !== '' ? { workspaceId: String(r.workspaceId) } : {}),
            // 一律照抄服务器那份元数据：这一条的存在意义就是"服务器上有它"。
            path: String(r.path),
            digest: String(r.digest || ''),
            size: Number(r.size) || 0,
            updatedAt: Number(r.updatedAt) || 0,
            seq,
            // 标记：这条没有本机正文。上行过滤靠它（entityNeedsUpload 与 changed 那道 filter 都认它）。
            bodyMissing: true,
            // 只是给人看的出处，不进 digest、也不影响任何判据。
            __mirrorOf: 'remote-manifest',
        });
    });
    return mirrored;
}
