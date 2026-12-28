// 整份账号推送（原来塞在 sync.js 里 805 行的那个）
import { LARGE_ENTITY_BYTES, MANIFEST_FILE, MAX_CONCURRENT_ENTITIES, ST, SYNC_RETRY_POLICY, accountSyncEnabled, getClientId, isMachineLocalFileKey, localClock, packDigestFromStoresCooperative, setSyncStatus, tombstoneStateSafe } from './base.js';
import { countEntitiesByKind, entitiesFromMetaAndDirty, entityIdentity, entityKeyOf, entityNeedsUpload, localEntityIndex, localEntityIndexStreamed, manifestEntityList, markLocalSyncLayout, measureLibraryBytes, noteAutoSyncPaused, unionRemoteEntityEntries } from './auto.js';
import { dropStalePlaceholderFlags, entityJsonForUpload, runLimited, uploadEntityFile } from './apply.js';
import { entityBaseDigest, isRemoteTombstoned, isTombstoned, noteObservedSeq, readSyncMeta, reconcileSyncMeta, recordSyncMetaDigest, saveSettings, syncMetaFingerprint } from '../src/persist.js';
import { buildManifest, entityUploadBytes, fetchRemoteTombstones, hashOne, idsFromEntityIndex, manifestHasMoreThanLocal, publishedEntityCountNow, publishedIndexForCheck, pushShrinkVerdict, pushTombstones, rememberPublishedEntityCount, storesFingerprint } from './wire.js';
import { entityFileName } from './auto.js';
import { addLog } from '../ui/log.js';
// 埋点用（t564 加 timeIt(...) 时漏了这行 import —— 那会让整份账号推送直接抛 ReferenceError）
import { timeIt } from '../src/perf.js';
import { OFAI } from '../src/state.js';
import { forceEntityMigration } from './migrate.js';
// sync.js 里自己导出的几个名字（循环导入，只在函数体内用，不会在模块初始化时取值）
import { AUTO_SYNC_MAX_BYTES, fetchManifest, fetchRemoteEntityIndex, pushAccountPack, pushManifest, pushRevProbe, rememberManifestSeen, scheduleAccountPush } from './sync.js';
import { preserveConversationBranch } from './branch.js';
import { chainOfRecord, compareWithEntry, packChain } from './chain.js';
import { getConversation } from '../src/persist.js';

/** 本机是否正在这条会话里生成/落盘，或正替它持有发送租约。整包同步在后台跑时不能把这类会话判成“让位”并中止。 */
async function localConversationBusy(id) {
    const cid = String(id || '');
    if (!cid) return false;
    try {
        const R = await import('../src/runs.js');
        const rr = typeof R.runForConv === 'function' ? R.runForConv(cid) : null;
        if (rr && (rr.status === 'running' || rr.status === 'saving')) return true;
    } catch { /* 拿不到运行态不据此拦截 */ }
    try {
        const RC = await import('../src/realtime-claim-send.js');
        if (typeof RC.hasHeldSendLease === 'function' && RC.hasHeldSendLease(cid)) return true;
    } catch { /* 租约模块不可用不影响 */ }
    return false;
}

/**
 * 撞上"本机内容不足以代表整个账号"的闸门时，自动补一次：**拉一次 → 再排一次推送**。
 *
 * 三个闸门（清单缺 entities、本机覆盖不到一半、本机一条都没有）语义完全一样：
 * 这台设备还没把账号备份拉下来，此刻推会抹掉对端内容。拒绝是对的，但以前拒绝之后就
 * 只剩一句状态文字，用户看到的是"网恢复了、东西却没上去"（M6 实测服务端 10→10）。
 * 这里把"拉取合并"这步自动化，并且只补一次（`__ofaiShrinkRetry` 打标），
 * 推成功后由 pushAccountPackInner 清标，下次断网重连还能再补一次。
 */
function schedulePullThenRetryPush(where) {
    if (globalThis.__ofaiShrinkRetry === true) return;
    globalThis.__ofaiShrinkRetry = true;
    setTimeout(async () => {
        try {
            const mod = await import('./sync.js');
            if (typeof mod.pullRemoteAny === 'function') await mod.pullRemoteAny({ force: true });
            addLog('账号同步：' + where + '，已自动拉取一次，随后再推');
            if (typeof mod.scheduleAccountPush === 'function') mod.scheduleAccountPush();
        } catch (e) {
            addLog('账号同步：自动拉取没成功（' + String((e && e.message) || e).slice(0, 80) + '），等下一次触发');
        }
    }, 1500);
}

export async function pushAccountPackInner({ gate = null } = {}) {
    // 诊断钩子（生产里那个全局对象不存在）：只记标记，用来把"卡在哪一步"钉出来。
    const D = (m) => {
        if (!globalThis.__ofaiSyncDebug) return;
        const d = globalThis.__ofaiSyncDebug;
        d.phase = m;
        d.phases = d.phases || [];
        d.phases.push(m + '@' + (Date.now() % 100000));
    };
    D('push:enter');
    if (!accountSyncEnabled()) return { ok: false, skipped: true };
    setSyncStatus('push', '正在写入账号备份');
    // ── 上行之前：把"正文还没取回来"的占位记录挡住（任务书失败模式 B）───────────
    // 上行判据是"digest 不同就传"。占位记录**没有正文**，它算出来的 digest 只会是
    // "空内容"的那一个 —— 一旦参与比较就会把一份空正文推上去，等于用空覆盖服务器上的真内容。
    // 两道闸（都不依赖调用点记性）：
    //   ① localEntityIndex 默认**不收**占位记录（见它的 withPlaceholders 注释）；
    //   ② entityNeedsUpload 再滤一次（防"有人手滑把它传进来"）。
    // 这里额外做一件事：**已经取回正文**的占位记录（bodyMissing 还在、但正文其实有了）
    // 顺手把标记摘掉，免得它一直被挡在上行之外。
    let placeholdersSkippedUp = 0;
    try { placeholdersSkippedUp = await dropStalePlaceholderFlags(); }
    catch { placeholdersSkippedUp = 0; }
    // 先花很便宜的一步（只读元数据）判断"到底变没变"。没变就直接走人：
    // 一次工具调用可能连着触发好几次 afterMutate，原来每一次都要把几十 MB 重建一遍。
    // ── 便宜预检（不读正文）────────────────────────────────────────────────────
    // 原来这里第一件事就是 dumpAllStores()：真机 174.8MB，单次实测 671ms 外加一次 MajorGC。
    // 可"到底变没变"根本不需要正文 —— syncMeta 里的 id / updatedAt / size 已经够了。
    // 只要索引与 meta 完全对得上（missing=0、stale=0），这个指纹就与 storesFingerprint 同义。
    const tombBeforePush = tombstoneStateSafe();
    let metaFp = '';
    let metaTotal = 0;
    let metaNonWs = 0;
    let rec = null;
    try {
        rec = await reconcileSyncMeta();     // 只走 updatedAt 索引游标
        const meta = await readSyncMeta();
        metaTotal = meta.length;
        metaNonWs = meta.filter((m) => m.kind !== 'ws').length;
        if (rec.missing === 0 && rec.stale === 0) metaFp = await syncMetaFingerprint();
    } catch { metaFp = ''; }
    // 「服务器清单被改小了」这道判据要**同口径**比较：清单 entries 里 workspace 也算一条，
    // 但 syncMeta 的 ws 条目只有在工作区走过 storePut 时才存在（老库没有）。
    // 拿 meta.length 直接比 entries.length 会让老库永远判成"serverLookWrong"，
    // 于是便宜预检一次都命不中 —— 这个坑是实测出来的（第二次推送仍然读了整库，473ms）。
    if (globalThis.__ofaiDbgPrecheck === true) {
        globalThis.__ofaiPrecheckDbg = {
            metaFpLen: String(metaFp).length,
            metaFpHead: String(metaFp).slice(0, 32),
            lastLen: String(ST.lastPushedMetaFp).length,
            lastHead: String(ST.lastPushedMetaFp).slice(0, 32),
            same: String(metaFp) === String(ST.lastPushedMetaFp),
            metaTotal, metaNonWs,
            rec0: (typeof rec !== 'undefined' && rec) ? rec : null,
            tombSeq: tombBeforePush.seq, lastTomb: ST.lastPublishedTombstoneSeq,
        };
    }
    const publishedForMeta = publishedIndexForCheck();
    let serverLookWrongMeta = false;
    if (publishedForMeta.entries) {
        const pubNonWs = publishedForMeta.entries.filter((e) => e && e.kind !== 'workspace').length;
        // metaNonWs === 0 不算"清单被改小"：那是"本机还没拉下来"（新设备 / 清过站点数据），
        // 该交给下面的数据安全闸门处理 —— 让它把便宜预检永久禁掉是错的（实测：空库第二次
        // 推送仍然读整库，365ms）。
        serverLookWrongMeta = !!pubNonWs && metaNonWs > 0 && metaNonWs !== pubNonWs;
    }
    if (metaFp && metaFp === ST.lastPushedMetaFp && tombBeforePush.seq <= ST.lastPublishedTombstoneSeq && !serverLookWrongMeta) {
        setSyncStatus('ok', '跳过本次备份：本机 ' + metaTotal + ' 条（其中会话/文件 ' + metaNonWs + ' 条）与上次上传时逐条一致，无需上传');
        return { ok: true, skipped: true, reason: 'nothing-changed' };
    }

    // 整库读取**延后**：见下面 localEntities 的选择。只有按需路径走不通时才付这笔钱。
    let stores = null;
    // 墓碑变了也是"有东西要传"（删除不改实体内容，所以指纹看不出来）。
    // 少了这一条，B 在离线时删掉一条、之后本机内容没别的变化 → 这里直接跳过，
    // 那条墓碑永远传不出去（对端就会把删掉的复活）。
    // （tombBeforePush 上面便宜预检那一步已经读好了，这里不再重复读。）
    if (stores) {
        const fp = await timeIt('storesFingerprint', () => storesFingerprint(stores));
        // ── 预检多一个判据：**服务器上的清单是不是被改小了** ─────────────────────
        // 只看本机指纹是不够的。真机事故：手机推了一次，把电脑那 196 条清单缩成 7 条；
        // 而电脑本机内容一个字节都没变 —— 指纹相同 ⇒ 预检永远跳过 ⇒ 电脑**再也不会**
        // 去重写清单，用户于是没有自救手段（"在电脑端点一次同步"也会被这里静默跳过）。
        // 所以：本机条数 ≠ 上次成功写上去的条数时，一律不跳过，老老实实往下走一遍
        // （那一遍本来就会重建清单；实体该传几条由 digest 比对决定，不会白传）。
        // `ST.lastPublishedEntityCount` 只在**真的写成功**之后才记（见 anyFailed 收尾），
        // 所以"上次推失败了"不会被这里误判成"服务器被改小了"。
        // 这里刻意走 publishedEntityCountNow(null)：它会退回**设置里**那份（跨页面加载还在），
        // 因为"服务器清单被别的设备改小"这件事往往是在**上一次页面加载**里发生的 ——
        // 只看本会话的内存变量会漏掉它（用户重开页面之后点同步，那时内存里是空的）。
        const localCountNow = countEntitiesByKind(await timeIt('localEntityIndex:precheck', () => localEntityIndex(stores, { withFileBodies: false })));
        const localTotalNow = localCountNow.total;
        const publishedBefore = publishedIndexForCheck().total;
        const serverLookWrong = !!publishedBefore && localTotalNow !== publishedBefore;
        if (fp === ST.lastPushedStoresFingerprint && tombBeforePush.seq <= ST.lastPublishedTombstoneSeq && !serverLookWrong) {
            // 状态文案要带**判据**，不能只说一句"跳过"：用户被"显示已同步其实什么都没有"坑过，
            // 所以这里把"凭什么跳过"写出来（本机条数 + 与上次成功推送时逐条一致）。
            setSyncStatus('ok', '跳过本次备份：本机 ' + localTotalNow + ' 条（工作区 ' + localCountNow.workspaces
                + ' / 会话 ' + localCountNow.conversations + ' / 文件 ' + localCountNow.files + '）与上次上传的元数据指纹一致，无需上传');
            return { ok: true, skipped: true, reason: 'nothing-changed' };
        }
        if (serverLookWrong) {
            addLog('账号同步：本机条目数与上次上传的清单不一致，将重建清单',
                '本机 ' + localTotalNow + ' 条，上次上传的清单有 ' + publishedBefore
                + ' 条 —— 服务器上那份可能被别的设备改小了，这一次要按"本机 ∪ 服务器"重建清单。');
        }
    }
    // 推之前先看远端版本号，保证 revision 跨设备单调递增（撞号会让对端漏掉这一份）。
    let remoteRev = 0;
    let remoteManifest = null;
    let remoteIndex = null;
    try {
        D('push：读取服务器索引');
        remoteIndex = await fetchRemoteEntityIndex();
        D('push：读取服务器清单');
        remoteManifest = remoteIndex ? remoteIndex.manifest : await fetchManifest();
        remoteRev = Number(remoteManifest && remoteManifest.revision) || 0;
        D('push：已读取服务器版本');
    } catch { /* 取不到就退回本地 +1，行为与旧版一致 */ }

    // 服务器清单读不到（超时 / 少一片 / 5xx）= 不知道服务器上已经有什么。
    // 这时候往下走，"本机 ∪ 服务器"里那个"服务器"是空的：清单会被算成"只有本机这些"，
    // 结果要么被发布闸门整份拒绝（用户只看到"似乎没同步"），要么真的把对端条目挤出索引。
    // 这一次就不推 —— 服务器上的索引与条目一个字节都不动，下一轮读到再推。
    if (!remoteIndex && ST.manifestReadFailed) {
        addLog('账号同步：这次没推（读不到服务器索引）', ST.shardReadReason || '清单读取失败/超时。服务器上的内容没被改动，下一轮同步会再试。');
        setSyncStatus('err', '这次没有备份：读不到服务器索引（不是服务器上没有）。服务器上的内容没被改动，下一轮同步会再试。');
        return { ok: false, skipped: true, reason: 'remote-index-unreadable' };
    }

    // ── 墓碑：先把远端的并进来，再决定要不要写上去（计划 §4）───────────────────
    // 顺序不能反：本机要写的是"合并后的全集"，先写后并会把对端的墓碑覆盖掉
    // （覆盖 = 对端那条删除永久丢失 = 删掉的会复活）。合并之后本机序号 ≥ 远端序号，
    // pushTombstones 才会真的写（它自己再判一次，不靠这里）。
    let remoteTombSeq = Number(remoteManifest && remoteManifest.tombstoneSeq) || 0;
    // 本机序号也要抬到"见过的最大的号"之后：否则本机接下来分配的号可能落在对端已用过的号后面，
    // 新建的东西会被对端一条老墓碑删掉。
    noteObservedSeq(Math.max(remoteTombSeq, remoteRev));
    if (remoteTombSeq > (ST.lastAppliedTombstoneSeq || 0) && remoteTombSeq > 0) {
        try {
            const got = await fetchRemoteTombstones();
            if (got) remoteTombSeq = Math.max(remoteTombSeq, Number(got.merged && got.merged.seq) || 0);
        } catch { /* 并不上就按本机那份写（pushTombstones 会自己再判一次序号） */ }
    }


    const localRev = Number(OFAI.settings.accountSyncRevision) || 0;
    const nextRevision = Math.max(localRev, remoteRev) + 1;
    // 清单（索引）只需要元数据 + 逐实体正文，不需要"整包 JSON"。
    // 远端已经有索引时**完全不必把全部文件转 base64**（那是拆分之前每次推送都要付的大头）。
    // `remoteEntities`：服务器清单里已经记着的路径**优先**（见 localEntityIndex 里那段说明）。
    // 必须带上它，否则大对话的 `.json.gz` 会被重算回 `.json`，清单就指向一个不存在的文件。
    const remoteEntitiesForIndex = (remoteIndex && remoteIndex.entities) || (remoteManifest && remoteManifest.entities) || null;
    let localEntities = null;
    let fastIndex = null;
    try { fastIndex = await entitiesFromMetaAndDirty(remoteEntitiesForIndex); } catch { fastIndex = null; }
    if (fastIndex && fastIndex.ok) {
        // 按需路径：只读了脏的那几条正文，其余摘要从 syncMeta 抄。
        stores = fastIndex.stores;
        localEntities = fastIndex.entities;
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiFastIndex = { dirty: fastIndex.dirtyCount, readFailed: fastIndex.readFailed, total: localEntities.length };
    } else {
        // 按需路径没走通。**先补索引再试一次**，别急着整库 dump：
        // `reconcileSyncMeta()` 只走索引游标、不读正文，代价与"把 255 MB 读进内存"差三个数量级。
        // 2026-11-29 真实事故：这里直接落到 dumpAllStores()，真机 255 MB → 渲染进程 OOM，
        // 页面从此打不开。补索引能救回来的场景（syncMeta 有洞）本来是绝大多数。
        let retried = null;
        try {
            await reconcileSyncMeta();
            retried = await entitiesFromMetaAndDirty(remoteEntitiesForIndex);
        } catch { retried = null; }
        if (retried && retried.ok) {
            stores = retried.stores;
            localEntities = retried.entities;
            if (globalThis.__ofaiSyncDebug) {
                globalThis.__ofaiFastIndex = { retriedAfterReconcile: true, dirty: retried.dirtyCount, total: localEntities.length };
            }
        } else {
            // 兜底：**分条**算索引，一次只读一条正文（localEntityIndexStreamed）。
            // 原来这里是 dumpAllStores() + localEntityIndex 全量算 digest：字面意义上的
            // "整库读"，真机 255 MB → 渲染进程 OOM（2026-11-29 事故）。分条之后内存峰值
            // 只有最大那一条，所以这里也不再需要"库太大就干脆不同步"那道闸 ——
            // 那道闸的代价是用户在大库上永远备份不上去。
            try {
                const lite = await timeIt('localEntityIndex:streamed', () => localEntityIndexStreamed(remoteEntitiesForIndex));
                localEntities = (lite && lite.entities) || null;
                stores = (lite && lite.stores) || null;
            } catch { localEntities = null; }
            if (globalThis.__ofaiSyncDebug) globalThis.__ofaiFastIndex = { streamed: !!(localEntities && localEntities.length), fellBack: fastIndex ? fastIndex.reason : 'threw' };
            if (!localEntities || !localEntities.length) {
                setSyncStatus('err', '本机索引读不出来，这次先不推送（没有改动服务器上的清单）');
                return { ok: false, skipped: true, reason: 'local-index-unreadable' };
            }
        }
    }
    // ── 推送写清单前：把"服务器有、本机没正文"的条目补成目录项（只增不删的那一半）──
    // 这一步**只在这条路径上做**（理由见 localEntityIndex 收口处的注释）。
    // 只要这一轮读到了服务器清单（`remoteManifest.entities` 是数组），就照抄进来：
    // 补完写出去的清单 = 本机 ∪ 服务器，索引因此**永远不会因为"本机没读过"而缩**。
    // 这是本台设备能做出的最安全的选择 —— 它不需要"本机内容够不够多"这种额外前提，
    // 因为并集本身就把"服务器上有什么"一字不改地带走了。
    // （`__ofaiDropRemoteOnlyEntries`：测试台反向对照，生产永不设置。）
    //
    // ⚠️ `localOnlyList` 是**并集之前**那一份（本机自己算出来的）。下面有两道判据必须用这个
    // 口径，用并集之后那份会算错：
    //   · "本机一条实体都没有"那道边界闸门（并集之后那个数包含照抄服务器的条目，永远 > 0）；
    //   · 它的报数（"本机 0 条（工作区 0 / 会话 0 / 文件 0）"），拿并集之后那份会说成
    //     "本机 133 条少于服务器清单里的 133 条"——数字自相矛盾，用户看了一头雾水。
    // 浅拷贝就够了：并集只往 localEntities 里 push 新对象，不会改已有的那些。
    const localOnlyList = localEntities.slice();
    const remoteListForUnion = remoteManifest ? manifestEntityList(remoteManifest) : null;
    const unionAllowed = !globalThis.__ofaiDropRemoteOnlyEntries && Array.isArray(remoteListForUnion);
    /* ⚠️ 并集（unionRemoteEntityEntries）**放到下面两处"剔除"之后**再补。
     * 顺序很要紧（2026-12-15 查"账号同步：本次上传会移除服务器条目，已取消写入"才确认的）：
     * 下面有两段会把 localEntities 里的会话剔掉（已经拆过分支的原 id、别的设备删过的）——
     * 它们的本意都是"这一轮别写这一条、索引里保留服务器那一版"。并集若跑在剔除之前，
     * 服务器那一版因为"本机已经有同键条目"不会被补进来，剔掉之后就真的从清单里少了，
     * 硬护栏随即按"没有墓碑解释的条目会掉"把整次推送拦下 —— 只要这台设备拆过一次分支，
     * 之后每一次整包推送都被自己拦住，建了的工作区/会话就永远到不了服务器
     * （用户现场：电脑上「工作区111」手机上看不见，就是这一条）。
     * 放到剔除之后：服务器上还有的那几条会被原样补成目录项（镜像），清单一条不少；
     * 本机有墓碑的（用户真的删了）并集自己会跳过，合法收缩仍然放行。 */
    // ── 这一份要写上去的清单，是"本机 ∪ 服务器"合出来的 ────────────────────────
    // 三个口径（它们的差就是这道改动在守的东西）：
    //   listTotal  —— 这次要写进清单的**条目总数**（本机有正文的 + 本机没正文但服务器有的目录项）
    //   bodyCount  —— 其中**本机真的有正文**的（只有这些可能被传上去）
    //   mirrored   —— 其中**照抄服务器那份**、只是为了让索引不变小的目录项
    // 正常情况下 mirrored > 0 是**预期**的（按需拉正文的设备本来就只持有清单里一小部分正文），
    // 它不代表"本机数据少"，代表"本机没读过那些内容但知道它们存在"。
    //
    // ⚠️ `mirrored` 必须只数"这一步刚补进来的目录项"（unionRemoteEntityEntries 打的 __mirrorOf
    // 标记），**不能**把"本机库里本来就有的占位记录"也算进来：两者都带 bodyMissing，
    // 但占位记录是**本机自己拥有的目录项**（索引里本来就该有它），把它算成"照抄来的"
    // 会让下面的硬护栏把"本机已有的条目"误判成"服务器有、本机没有"，正常推送被自己误拦
    // （写这段时实测踩过：乙机推 3 条正文 + 10 条照抄，护栏却报"覆盖不足一半"）。
    const isMirrorEntry = (e) => !!(e && e.__mirrorOf === 'remote-manifest');
    let listTotal = localEntities.length;
    let bodyCount = localEntities.filter((e) => e && e.bodyMissing !== true).length;
    let mirrored = localEntities.filter(isMirrorEntry).length;
    const tombNow = tombstoneStateSafe();
    const manifestPack = {
        revision: nextRevision,
        updatedAt: Math.max(Date.now(), localClock(stores || {})),
        clientId: getClientId(),
        lastWorkspaceId: OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId || '',
        lastConversationId: OFAI.currentConversationId || OFAI.settings.lastConversationId || '',
        digest: await packDigestFromStoresCooperative(stores || {}),
        // 汇总进清单（计划 §4）：条目在单独的墓碑文件里，清单只留"最高序号 + 条数"。
        // `tombstoneSeq` 同时也是对端"要不要去拉墓碑文件"的判据（探针里那个同名字段就是它）。
        tombstoneSeq: Math.max(tombNow.seq, remoteTombSeq),
        tombstoneCount: tombNow.count,
    };
    /* ── 分叉判决（整包这条路原来**完全没有**，2026-12-08 实测事故）──────────────────
     * 现场：甲端在会话尾部追加一句（服务器 3 条），乙端改中间那句（本机 2 条）。
     * 乙端的手动推送走 `pushEntityNow`，判出 diverge、走分支 —— 正确。
     * 但乙端**编辑那次触发的整包推送**只看摘要：`entityNeedsUpload` 说"变了"，
     * base 又恰好等于远端摘要（它拉过基线），于是判"没有冲突"，把我们这份 2 条的正文
     * 整份传上去 —— 甲端刚追加的那句在服务器上消失（⑤ 原会话变成乙版）。
     * 整包这条路也必须做和 `pushEntityNow` 同一套判决：链比分叉 = 两边都改过，
     * 本机那份另存成一条**独立会话**（分支）上传，原 id 这一轮一个字都不写。
     * 与 push-entity 共用同一张去重表（`ofai_branch_dedupe_v1`），否则同一次改动
     * 会被两条路各分一次叉，一小时攒出几百条「（分支 …）」。 */
    const 分叉记录 = [];
    const 让步记录 = [];
    /* ── 已经分过叉的会话：原 id 一律不写（2026-12-08 实测 T1）────────────────────
     * 现场：乙端把自己那份另存成分支推上去之后，**紧接着的整包推送**又把原 id 写了一遍
     * —— 写的是本机那条（摘要按本机正文算），可那份正文这一轮根本没上传（原 id 的正文
     * 留在服务器上没动），于是索引里出现"指向不存在文件"的条目：另一端打开这条会话
     * 读到 404，等于把甲端刚说的话连锅端走（判词"服务器 0 条 / 甲丢了"就是这么来的）。
     * 判据用拆分支时留下的那张表（`ofai_branch_dedupe_v2`，键是 `会话 id | 本机正文摘要`）：
     * 只要这个 id 曾经被拆成过分支，本机这份就已经有归属了，不该再写进原 id。
     * 只碰表里出现过的 id，不做全库摘要计算（700 条会话逐条算一遍太贵）。 */
    try {
        let 分过 = null;
        try { 分过 = JSON.parse(localStorage.getItem('ofai_branch_dedupe_v2') || '{}'); } catch { 分过 = null; }
        const 分过的id = new Set(Object.keys(分过 && typeof 分过 === 'object' ? 分过 : {}).map((k) => String(k).split('|')[0]));
        if (分过的id.size) {
            const 剔掉 = [];
            for (let i = localEntities.length - 1; i >= 0; i -= 1) {
                const e = localEntities[i];
                if (!e || e.kind !== 'conversation' || e.id == null) continue;
                if (!分过的id.has(String(e.id))) continue;
                剔掉.push(String(e.id));
                localEntities.splice(i, 1);
            }
            if (剔掉.length) {
                try { globalThis.__ofaiBranchSkip = { at: Date.now(), 条数: 剔掉.length, 例: 剔掉.slice(0, 5) }; } catch { /* ignore */ }
            }
        }
    } catch { /* 判不了就按老路走 */ }

    /* ── 不许复活（与 `pushEntityNow` 同一道闸，2026-12-08 实测 T2）────────────
     * 别的设备按过删除的会话，本机这份还在（生成刚跑完）→ 整包这条路原来照样把它写进清单，
     * 服务器上那条就复活了。这里直接把它从"这一轮要写的条目"里剔除：
     * 本机记录不删（用户数据不动），只是不再同步上去。 */
    const 被删记录 = [];
    try {
        const 远端集 = new Set(((remoteEntitiesForIndex || [])).map((e) => entityKeyOf(e)));
        for (let i = localEntities.length - 1; i >= 0; i -= 1) {
            const e = localEntities[i];
            if (!e || e.kind !== 'conversation' || e.id == null) continue;
            if (远端集.has(entityKeyOf(e))) continue;
            if (!isRemoteTombstoned('conversation', e.id)) continue;
            被删记录.push(String(e.id));
            localEntities.splice(i, 1);
        }
        if (被删记录.length) {
            try { globalThis.__ofaiDeleteGuard = { at: Date.now(), 动作: 'pack-skip-deleted', 条数: 被删记录.length, 例: 被删记录.slice(0, 5) }; } catch { /* ignore */ }
            addLog('账号同步：这些会话已被别的设备删掉，本轮不再推回去（本机记录保留）', 被删记录.slice(0, 5).join('，'));
        }
    } catch { /* 判不了就按老路走 */ }

    // ── 并集（照抄服务器上"本机没有"的条目）：放在两处剔除之后（原因见上面那段注释）──
    if (unionAllowed) {
        unionRemoteEntityEntries(localEntities, remoteListForUnion).forEach((e) => localEntities.push(e));
        // 并集是在上面三个数算完之后才补的 —— 这里重算一遍，后面的报数与护栏用的是
        // "这次真要写出去的清单"（含镜像目录项）。
        listTotal = localEntities.length;
        bodyCount = localEntities.filter((e) => e && e.bodyMissing !== true).length;
        mirrored = localEntities.filter((e) => !!(e && e.__mirrorOf === 'remote-manifest')).length;
    }
    if (globalThis.__ofaiPushDiag === true && typeof globalThis.__ofaiPushDiagSink === 'function') {
        const pubForDiag = publishedIndexForCheck();
        const d = '[推送诊断] remoteIndex=' + (remoteIndex ? remoteIndex.entities.length + ' 条' : 'null')
            + '；remoteManifest.entities=' + (remoteListForUnion ? remoteListForUnion.length + ' 条' : 'null')
            + '；ST.manifestReadFailed=' + String(ST.manifestReadFailed)
            + '；remoteManifest=' + (remoteManifest ? ('有(字段 ' + Object.keys(remoteManifest).join('/') + ')') : 'null')
            + '；上次快照 total=' + pubForDiag.total + ' entries=' + (pubForDiag.entries ? pubForDiag.entries.length : 'null')
            + '；unionAllowed=' + String(unionAllowed)
            + '；localEntities=' + localEntities.length + ' 条（其中没正文的 '
            + localEntities.filter((e) => e && e.bodyMissing === true).length + ' 条）';
        try { globalThis.__ofaiPushDiagSink(d); } catch { /* 诊断不影响主流程 */ }
    }

    try {
        const 远端表 = new Map(((remoteEntitiesForIndex || [])).map((e) => [entityKeyOf(e), e]));
        const DEDUPE_KEY2 = 'ofai_branch_dedupe_v1';
        let 见过 = null;
        try { 见过 = JSON.parse(localStorage.getItem(DEDUPE_KEY2) || '{}'); } catch { 见过 = null; }
        if (!见过 || typeof 见过 !== 'object') 见过 = {};
        let 见过脏 = false;
        for (let i = localEntities.length - 1; i >= 0; i -= 1) {
            const e = localEntities[i];
            if (!e || e.kind !== 'conversation' || e.bodyMissing === true) continue;
            const r = 远端表.get(entityKeyOf(e));
            if (!r || !Array.isArray(r.chain) || r.chain.length < 2) continue;
            let rec = null;
            try { rec = await getConversation(e.id); } catch { rec = null; }
            if (!rec || !rec.session) continue;
            let cmp = null;
            try { cmp = compareWithEntry(chainOfRecord(rec), r); } catch { cmp = null; }
            if (!cmp || cmp.mode !== 'diverge') continue;
            /* 服务端优先（2026-12-18）：不再另存分支。放弃本机这条、从 localEntities 摘掉让服务器版留下。 */
            if (await localConversationBusy(e.id)) {
                让步记录.push({ from: String(e.id), mode: cmp.mode, ok: false, skipped: 'local-active-run' });
                /* 只是“这一轮不碰、不中止本机生成”，但这一条也必须从本轮整包清单摘掉：
                 * 本机正文是在拉的增量上合并出来的整份，服务器上并没有同摘要的整份文件。
                 * 留在清单里又不上传 → 发出去就是一个指向不存在正文的条目（404 死指针）。 */
                localEntities.splice(i, 1);
                continue;
            }
            try {
                const SW = await import('./server-wins.js');
                const cw = await SW.convergeConversationToServer(e.id, 'full-push-precheck');
                让步记录.push({ from: String(e.id), mode: cmp.mode, ok: !!(cw && cw.ok), stopped: !!(cw && cw.stopped) });
            } catch (eSW) { 让步记录.push({ from: String(e.id), ok: false, err: String((eSW && eSW.message) || eSW).slice(0, 80) }); }
            localEntities.splice(i, 1);
            continue;
            /* 去重键必须和 `pushEntityNow` 那边**一模一样**（`id|远端摘要`）。
             * 用别的键（我第一版用了 id|chainLen|摘要前缀）会导致同一次分叉被两条路各拆一次：
             * 实测一轮下来服务器上出现两条内容相同的「（分支 …）」。 */
            const dk = String(e.id) + '|' + String(r.digest || '');
            if (见过[dk]) continue;
            const bid = await preserveConversationBranch(e.id, '两边都改过');
            if (!bid) continue;
            见过[dk] = Date.now();
            见过脏 = true;
            const 分支条数 = ((rec.session && rec.session.convHistory) || []).length;
            分叉记录.push({ from: String(e.id), to: bid, 条数: 分支条数 });
            localEntities.splice(i, 1);   // 原 id 这一轮不写，索引里保留服务器那一版
            /* ⚠️ 分支本身必须**这次就带上正文**（实测：不带会出现"索引里有这条、文件 404"）。
             * 清单在下面由 `localEntities` 建，所以把分支条目塞进去，上传循环自然会把它传上去；
             * 摘要按正文算，path 按摘要生成 —— 与上行字节严格一致。 */
            try {
                const body2 = await entityJsonForUpload({ kind: 'conversation', id: bid });
                /* ⚠️ 正文读不出来时**绝不能**写条目（2026-12-09 查线上 429 条死指针时确认的坑）：
                 * `entityJsonForUpload` 读不到正文返回的是 `null`，不是抛错。照旧往下算摘要，
                 * `hashOne(null)` 会得到一个"看起来合法"的摘要，path 也照摘要生成 ——
                 * 于是索引里有这条、服务器上永远没有那个文件，另一台设备打开就是 404。
                 * 线上那批 `正文指空` 的条目就是这么来的。没有正文就不写条目，本轮跳过。 */
                if (!body2 || typeof body2 !== 'string') {
                    try { globalThis.__ofaiPackBranchErr = '分支正文读不出来，这一条不写条目: ' + String(bid); } catch { /* ignore */ }
                    continue;
                }
                const 摘要2 = hashOne(body2);
                localEntities.push({
                    kind: 'conversation', id: bid,
                    workspaceId: rec.workspaceId || '', title: (rec.title || '') + '（分支）',
                    digest: 摘要2, size: new TextEncoder().encode(body2).length,
                    updatedAt: Date.now(), chainLen: 分支条数,
                    path: entityFileName('conversation', bid, undefined, 摘要2),
                });
            } catch (e2) {
                try { globalThis.__ofaiPackBranchErr = '分支正文没带上: ' + String((e2 && e2.message) || e2); } catch { /* ignore */ }
            }
        }
        if (见过脏) {
            try { localStorage.setItem(DEDUPE_KEY2, JSON.stringify(见过)); } catch { /* 存不下就少去重一次 */ }
        }
        if (让步记录.length) {
            try { globalThis.__ofaiPackServerWins = 让步记录; } catch { /* ignore */ }
            addLog('账号同步：整包里发现 ' + 让步记录.length + ' 条会话两端都改过，按服务器当前版本为准（放弃本机分歧，不另存分支）', 让步记录.map((x) => x.from).join('、'));
        }
        if (分叉记录.length) {
            try { globalThis.__ofaiPackBranch = 分叉记录; } catch { /* ignore */ }
            try { setSyncStatus('ok', '本机有 ' + 分叉记录.length + ' 条会话两边都改过：已各自另存为独立会话，原会话按服务器那版'); } catch { /* ignore */ }
            addLog('两边都改过：另存为独立会话', 分叉记录.map((x) => x.from + ' → ' + x.to).join('，'));
        }
    } catch (e) {
        try { globalThis.__ofaiPackBranchErr = String((e && (e.stack || e.message)) || e).slice(0, 300); } catch { /* ignore */ }
    }
    const manifest = await buildManifest(manifestPack, localEntities);
    /* 诊断闸门：整包发布这条路上，"我这次要改的那几条"到底有没有进清单。
     * 现场（2026-12-08）：生成结束后 syncMeta 记了新摘要、正文也传了，但服务器清单里
     * 这条还是上一版 —— 只有把"传了什么"和"清单里写了什么"并排看，才能分清是哪一边的问题。 */
    try {
        if (globalThis.__ofaiTracePublish) {
            const 清单 = new Map((manifest.entities || []).map((e) => [String(e.kind) + '\u0000' + String(e.id != null ? e.id : e.path), e]));
            try { globalThis.__ofaiPackMap = new Map([...清单.entries()].map(([k, e]) => [k, String((e && e.digest) || '')])); } catch { /* ignore */ }
            globalThis.__ofaiPackTrace = {
                at: Date.now(), 清单条数: (manifest.entities || []).length, 本机条数: localEntities.length,
                会话条数: (manifest.entities || []).filter((e) => e && e.kind === 'conversation').length,
                有链的会话: (manifest.entities || []).filter((e) => e && e.kind === 'conversation' && Array.isArray(e.chain) && e.chain.length).length,
                有增量的会话: (manifest.entities || []).filter((e) => e && e.kind === 'conversation' && Array.isArray(e.deltas) && e.deltas.length).length,
            };
        }
    } catch { /* 诊断不参与逻辑 */ }

    let uploadedBytes = 0;
    // 实际传上去的字节（压缩后）与正文原本多大，两个都要记：
    // 界面/自检要说"压缩省了多少"必须有这两个口径，拿一个冒充另一个就是假话。
    let uploadedRawBytes = 0;
    let compressedCount = 0;
    let uploadedCount = 0;
    // 这一轮里"正文很大"的那几条（见 LARGE_ENTITY_BYTES 的说明）。只用来**如实报告**，
    // 不用来拦传 —— 拦传会让用户以为备份好了，反而更危险。
    const largeEntities = [];
    ST.lastPushRetryWaits = [];          // 每次推送都重新记（别让上一轮的退避数字留在这里）
    const failedNames = [];
    // 失败账目的三个口径（计划 §7 第 3 条：失败/部分失败要保留并说清缺哪几条）：
    //   failedCount      —— 到底几条没传上去（不截断）
    //   failedEntityNames—— **具体哪几条**（截断到前 8 个写进状态文案，全量给返回值）
    //   failedReasons    —— 去重后的原因（"服务端正在同步"与"HTTP 500"是两句不同的话）
    let failedCount = 0;
    const failedEntityNames = [];
    const failedReasons = new Set();
    // 硬护栏那一段算出来的"这次会掉几条"（正常应当 missing=0）。只用来**如实报**与给测试台断言。
    let pushShrinkReport = null;

    // ── 数据安全闸门 ──────────────────────────────────────────────────
    // 账号备份里有本机没有的会话/文件时，**绝不允许写上去** —— 那会把对端的东西整份抹掉。
    // 新设备上"自动建默认工作区"这种本地改动就会排一次推送，如果它比拉取先到，
    // 一个几乎空的包就会覆盖掉几十 MB 的备份（曾经真实存在这个竞态）。
    // 照 Chromium Sync 的原则：先把远端的东西拉下来合并，合并之后再推才是安全的。
    // （要刻意覆盖远端时走 forceEntityMigration()，它明确绕开这道闸门并记日志。）
    // `__ofaiForcePush`（测试台反向对照，生产永不设置）：只用来测"占位记录会不会被传上去"
    // ——不绕开这道闸门的话，推送会被这里挡掉，那个用例就测的是闸门而不是占位了。
    //
    // ⚠️ 这段注释说的"本机少于账号备份"对**新版清单**已经不再由这里拦了，原因：
    // 写清单那一步现在会把"服务器有、本机没正文"的条目**原样补进清单**
    // （见下面的 unionRemoteEntityEntries）。补完写出去的索引**一条都不会少** ——
    // 一台本机只有 7 条正文、服务器上 196 条的设备，写出去的仍是完整的 196 条
    // （它自己的 7 条 + 照抄的 189 条），对端的内容不会被抹掉，那就不是这里要防的那类危险。
    // 真正还要拦的是**补不回来**的情况（这一轮读不到服务器清单），那道判据在下面的硬护栏里。
    // 清单里没有 entities 时没有并集可用，所以这条闸门对它仍然照旧生效。
    const remoteListForGate = remoteManifest ? manifestEntityList(remoteManifest) : null;
    if (!globalThis.__ofaiForcePush && remoteManifest && !Array.isArray(remoteListForGate)
        && manifestHasMoreThanLocal(remoteManifest, idsFromEntityIndex(localEntities))) {
        const rc = countEntitiesByKind(manifestEntityList(remoteManifest) || []);
        const lc0 = countEntitiesByKind(localEntities);
        const why = '本机 ' + lc0.total + ' 条（工作区 ' + lc0.workspaces + ' / 会话 ' + lc0.conversations + ' / 文件 ' + lc0.files
            + '）少于服务器清单里的 ' + rc.total + ' 条（工作区 ' + rc.workspaces + ' / 会话 ' + rc.conversations + ' / 文件 ' + rc.files
            + '），清单里有本机没有的条目';
        addLog('账号同步：本机缺少部分服务器条目，本次未写入', why);
        setSyncStatus('ok', '跳过写入：' + why + '；待服务器条目合并后再上传。要用本机内容覆盖服务器备份，选择「全部重传到服务器」。');
        schedulePullThenRetryPush('本机缺少服务器清单里的条目');
        return { ok: false, skipped: true, reason: 'local-smaller-than-remote' };
    }

    // ── 硬护栏：这次推送会让清单缩小、而且缩得**没有解释**吗 ────────────────────
    // 判据只有一个方向：**服务器清单里有、而这次要写出去的清单里没有**的条目，**逐条**问一句
    // "它为什么掉了"。为什么不是"本机有几条正文"：按需拉正文的设备本来就只持有少量正文，
    // 只要 union 把服务器那些条目原样补进清单，写出去的索引就一条都不少 —— 那种情况不该拦。
    // 会掉条目且**解释得通**的只有两种：
    //   ① 本机有那条的墓碑 —— 用户在删东西，清单本来就该少那几条（合法收缩，放行）；
    //   ② 机器内部文件 —— 本机有意不持有，从来不在同步范围内（放行）。
    // 其余情形（本机没读过、又没墓碑，union 因此补不回来）才是可能的数据丢失：
    // 命中了就**什么都不写**并如实报出来（判据与理由见 pushShrinkVerdict 的注释）。
    {
        let remoteList = remoteManifest ? manifestEntityList(remoteManifest) : null;
        let remoteTotal = remoteList ? remoteList.length : 0;
        let remoteSource = remoteList ? '本次读取的服务器清单' : '';
        if (!remoteList) {
            // ── 两种情况在这里必须分开，这是本轮修掉的那个"误拒"──
            // ① **读失败**（500/网络错/形状不对，见 ST.manifestReadFailed 的注释）：清单很可能
            //    还在，只是这一轮没读到。这种情况必须兜底 —— 用**本机记的"上次写上去那份清单"**
            //    当参照物：它虽然可能过期，但足够回答"这次会比上次少多少"。再兜一层
            //    `remoteRev < published.revision`：连条目快照都没有时，只要服务器上的版本号比
            //    本机记的**低**，就说明它被改过（且是往回改）。
            // ② **服务器上本来就没有清单**（明确 404）：没有任何索引可缩。这次写出去的就是唯一
            //    那份索引；盘上那些没有索引指着的实体文件本来就已经谁也看不到。拿"本机记的上一份
            //    快照"当参照物在这里是错的 —— 那份快照说的是**另一台服务器/另一批数据**
            //    （真机踩过：换服务器、或者测试台里"换一台设备"就是清空假服务端，
            //    于是一次完全正常的推送被自己拦下，清单与实体一个字节都没写上去）。
            if (ST.manifestReadFailed) {
                const pub = publishedIndexForCheck();
                if (pub.entries) {
                    remoteList = pub.entries;
                    remoteTotal = pub.entries.length;
                    remoteSource = '上次上传的清单快照（本次未读取到服务器清单）';
                } else {
                    const lostFallback = Number(remoteManifest && remoteManifest.revision) || 0;
                    if (pub.total > 0 && lostFallback > 0 && lostFallback < pub.total) {
                        remoteTotal = pub.total;
                        remoteSource = '上次上传的条目数（本次未读取到服务器清单）';
                    }
                }
            } else {
                remoteSource = '服务器返回 404，暂无清单';
            }
        }
        const remoteKeys = new Set((remoteList || []).map((e) => entityKeyOf(e)));
        const localKeys = new Set(localEntities.map((e) => entityKeyOf(e)));
        // ── 口径一："这次会掉几条" ───────────────────────────────────────────────
        // **服务器清单里、而这次要写出去的清单里没有**的条目。为什么不是"本机有几条正文"：
        // 按需拉正文的设备本来就只持有少量正文，只要 union 把服务器那些条目原样补进清单，
        // 写出去的索引就一条都不少 —— 补进来了就不算掉。
        // ── 口径二：其中几条**没有解释** ─────────────────────────────────────────
        // 每条掉了的条目都要能解释得通，解释只有两种，都从**现成的判据**来，不另立一套：
        //   · 本机有这条的墓碑（`isTombstoned`，第三个参数用**服务器那条的 seq**，
        //     与 unionRemoteEntityEntries 里那道判据一字不差）⇒ 用户自己删的，合法收缩；
        //   · 机器内部文件（`isMachineLocalFileKey`）⇒ 本机**有意**不持有，union 同样明确不补，
        //     它从来就不在同步范围内，谈不上"从索引里掉出去"。
        // 剩下的就是"没有墓碑解释的缩小"—— 那才是这道硬护栏要拦的东西（可能的数据丢失）。
        let droppedTotal = 0;
        let unexplained = 0;
        let explainedTombstone = 0;
        const unexplainedSample = [];
        if (remoteList) {
            remoteList.forEach((r) => {
                const k = entityKeyOf(r);
                if (localKeys.has(k)) return;                       // 还在清单里：没掉
                droppedTotal++;
                if (r.kind === 'file' && isMachineLocalFileKey(entityIdentity(r))) return;
                if (isTombstoned(r.kind, entityIdentity(r), Number(r.seq) || 0)) { explainedTombstone++; return; }
                unexplained++;
                if (unexplainedSample.length < 8) unexplainedSample.push(r.kind + ':' + entityIdentity(r));
            });
        } else {
            // 没有清单可比（这一轮读不到服务器清单，只能按"上次写上去那份"的**条数**兜底）：
            // 条数差就是会掉的那些，而且这种兜底下**解释不了任何一条** —— 要按墓碑解释，
            // 得知道服务器那条的 id 与 seq，而这些这一轮根本没读到。方向保守（宁可拒绝）。
            droppedTotal = Math.max(0, remoteTotal - listTotal);
            unexplained = droppedTotal;
        }
        const covered = Math.max(0, listTotal - droppedTotal);
        // ⚠️ 传给判据的是**没有解释的那部分**（`unexplained`），不是掉的总数：
        // "用户删掉了 5 条"与"本机没读出来 5 条"在总数上完全一样，只有逐条问墓碑才分得开。
        const verdict = pushShrinkVerdict(covered, remoteTotal, unexplained);
        const dropped = droppedTotal;
        if (globalThis.__ofaiPushDiag === true && typeof globalThis.__ofaiPushDiagSink === 'function') {
            const d = '[护栏诊断] remoteTotal=' + remoteTotal + ' listTotal=' + listTotal + ' bodyCount=' + bodyCount + ' mirrored=' + mirrored
                + ' dropped=' + dropped + '（有墓碑解释 ' + explainedTombstone + ' / 没解释 ' + unexplained + '）'
                + ' covered=' + covered
                + ' refuse=' + verdict.refuse + ' why=' + verdict.why;
            try { globalThis.__ofaiPushDiagSink(d); } catch { /* 诊断不影响主流程 */ }
        }
        if (verdict.refuse) {
            // ── 两种情况分开报，因为用户该做的事不一样 ──────────────────────────
            // ① 本机手里的东西**明显少于**服务器那份（覆盖不到一半）：这不是"服务器被改小了"，
            //    而是"这台设备还没把账号备份拉下来"。与 pushAccountPack 开头那道数据安全闸门
            //    同一个语义，所以复用同一个 reason —— 状态文案/调用方不必学新词。
            // ② 其他情况（本机够多，但服务器清单读不到、补不回来）：报"这次会缩"，并明确
            //    "没有写入"。
            const isLocalSmall = covered < Math.floor(remoteTotal / 2);
            if (isLocalSmall) {
                const why0 = '本机只有 ' + bodyCount + ' 条正文（覆盖 ' + covered + '/' + remoteTotal
                    + ' 条服务器条目），明显少于账号备份';
                addLog('账号同步：本机内容少于账号备份，已跳过这次写入（避免把对端内容抹掉）', why0
                    + '；判据：' + (remoteSource || '这一轮现读的服务器清单'));
                setSyncStatus('ok', '跳过写入：' + why0
                    + '；等拉取合并完成后再推才是安全的（要强行以本机为准请用「一次性迁移到新版」）');
                schedulePullThenRetryPush('本机内容少于账号备份');
                return {
                    ok: false, refused: true, skipped: true, reason: 'local-smaller-than-remote',
                    shrink: { remoteTotal, listTotal, covered, missing: dropped, unexplained, why: verdict.why, source: remoteSource },
                };
            }
            // 报数必须把两个数都说出来：掉了多少条（含被墓碑解释的），其中多少条**没解释**。
            // 只说"会掉 N 条"会把一次合法删除也算进去，用户分不清该不该慌。
            let sample = unexplainedSample.length
                ? ('；没有墓碑解释的那几条：' + unexplainedSample.join('、') + (unexplained > unexplainedSample.length ? ' 等' : ''))
                : '';
            if (explainedTombstone) sample += '；另有 ' + explainedTombstone + ' 条有本机删除记录';
            const why = '本次上传将使服务器清单从 ' + remoteTotal + ' 条减少到 ' + listTotal + ' 条（减少 '
                + dropped + ' 条，其中 ' + unexplained + ' 条没有对应的删除记录' + sample + '）。'
                + '判据：' + remoteSource + '；本机能覆盖 ' + covered + ' 条。'
                + '为免别的设备从此看不到那些内容，这次**没有写入**（服务器上一个字节都没动）。';
            addLog('账号同步：本次上传会移除服务器条目，已取消写入', why);
            setSyncStatus('err', '未写入服务器备份：' + why
                + ' 服务器可用时，点击「立即同步」合并缺少的条目后再上传；'
                + '要用本机内容覆盖服务器清单，选择「全部重传到服务器」。');
            return {
                ok: false, refused: true, reason: 'push-would-shrink-manifest',
                shrink: { remoteTotal, listTotal, covered, missing: dropped, unexplained, why: verdict.why, source: remoteSource },
            };
        }
        // 没命中也要把"少了几条"如实留在返回值里（正常档应当恒为 0）。非 0 只可能是
        // **有墓碑解释的合法删除**（用户在删东西，清单本来就该少那几条）—— 所以两个数都记：
        // missing（掉的总数）与 unexplained（其中没解释的，正常恒为 0）。
        pushShrinkReport = { remoteTotal, listTotal, covered, missing: dropped, unexplained, explainedByTombstone: explainedTombstone, remoteSource };
    }

    // ── 边界闸门：**本机一条实体都没有**（工作区/会话/文件全 0）时不许写 ──────────
    // 这是原来那道"本机内容少于账号备份 ⇒ 跳过写入"的粗闸门**唯一还留着**的那一半
    // （另一半"比服务器少就拦"已经被并集取代：并集之后清单不会变小，那种拦截是误拦）。
    //
    // 为什么并集之后还必须留这一条：并集能保证"清单不变小"，但它证明不了"这台设备真的
    // 读过自己的库"。本机 0 条最常见的成因是 IndexedDB 还没就绪 / 全新设备还没拉过 ——
    // 那时正确的动作是**先拉取合并再推**（照 Chromium Sync 的原则），而不是拿一份"什么都
    // 没有"的本机视角去写清单。真机事故（手机把电脑那 196 条推成 7 条）就是这一档。
    //
    // ⚠️ 判据必须同时满足两条，缺一不可：
    //   · 用**并集之前**的本机条目数（`localOnlyList`）—— 并集之后那个数含照抄服务器的条目，
    //     永远 > 0，拿它判这道闸门等于没判；
    //   · 本机**一条墓碑都没有** —— 否则"用户把东西删光了"也会被判成"没读出来"，
    //     而那是一次合法的删除传播（清单本来就该缩小），拦住它 = 删掉的东西在别的设备上复活。
    // 满足两条时这个 0 无法由"用户删了东西"解释，只能由"没读出来"解释，于是拒绝写入。
    // 位置放在硬护栏**之后**：读不到清单（有墓碑也补不回来）时，先让硬护栏用更细的口径
    // 报数（它会带上"从几条缩到几条"和具体缺哪些），用户看到的证据更足。
    if (!globalThis.__ofaiForcePush && remoteManifest
        && localOnlyList.length === 0 && tombNow.count === 0
        && manifestHasMoreThanLocal(remoteManifest, idsFromEntityIndex(localOnlyList))) {
        const rc = countEntitiesByKind(manifestEntityList(remoteManifest) || []);
        const lc = countEntitiesByKind(localOnlyList);
        const why = '本机 ' + lc.total + ' 条（工作区 ' + lc.workspaces + ' / 会话 ' + lc.conversations + ' / 文件 ' + lc.files
            + '）少于服务器清单里的 ' + rc.total + ' 条（工作区 ' + rc.workspaces + ' / 会话 ' + rc.conversations + ' / 文件 ' + rc.files
            + '），清单里有本机没有的条目';
        addLog('账号同步：本机内容少于账号备份，已跳过这次写入（避免把对端内容抹掉）', why
            + '；本机也未找到删除记录。');
        setSyncStatus('ok', '跳过写入：' + why + '；等拉取合并完成后再推才是安全的（要强行以本机为准请用「一次性迁移到新版」）');
        schedulePullThenRetryPush('本机一条实体都没有');
        return { ok: false, skipped: true, reason: 'local-smaller-than-remote' };
    }

    // 推送只传变化的部分：digest 跟远端索引一样的实体一个字节都不传。
    // 远端没有索引时 changed 就是全部实体 —— 也就是"第一次推送把新版结构写全"，这是预期的。
    //
    // 推送只写实体布局：清单 + 逐实体小文件。
    //
    // 推送只写这一种形态：清单 + 逐实体小文件，没有旁路再写别的文件。
    // 远端没有索引时 changed 就是全部实体 —— 也就是"第一次推送把新版结构写全"，这是预期的。
    // 占位记录不会出现在这里（localEntityIndex 默认不收它们），但**再滤一次**：
    // 这条闸门守的是"绝不拿空正文覆盖服务器上的真内容"，值得多写一行。
    // ── 「有墓碑的实体一律不上传」那一道在 localEntityIndex 里 ────────────────────
    // 上行的真正来源就是 `localEntityIndex()`，所以"删除不被自己的同步推回去"是在那里拦的
    // （判据与"应用墓碑"严格同一套：`rev ≤ 墓碑.seq`，见 persist.isTombstoned）。
    // 这里刻意**不再重复一遍**：两条判据写两处，迟早会漂移，而漂移的后果正好是
    // "一边不推、另一边也不删"（删除停在中间状态）或者反过来把重建的东西删掉。
    /* 本机正在生成/落盘/刚发完还持有发送租约的会话，整包推送一律先摘出去：
     * 整包拿的是旧库快照，跟它并行上传只会把旧一轮写上去或触发自己中止自己（33 两轮实测）。
     * 这些会话由生成收尾时那条 `pushEntityNow('conv')` 负责；整包不带它，发布侧会从服务器
     * 分片合并保留已有条目。等 Run 真正 release（store 已落盘、索引已回写）之后，整包才重新看它。 */
    try {
        const busyConvIds = new Set();
        for (const e0 of (localEntities || [])) {
            if (e0 && e0.kind === 'conversation' && await localConversationBusy(e0.id)) busyConvIds.add(String(e0.id));
        }
        if (busyConvIds.size) {
            localEntities = (localEntities || []).filter((e0) => !(e0 && e0.kind === 'conversation' && busyConvIds.has(String(e0.id))));
            D('push：本机正在写的会话暂不让整包碰=' + [...busyConvIds].join(','));
        }
    } catch { /* 判断不了就按原路走；发布侧守卫仍拦旧短链覆盖 */ }
    const changedRaw = (remoteIndex ? entityNeedsUpload(localEntities, remoteIndex.entities) : localEntities)
        .filter((e) => !(e && e.bodyMissing === true) || !!globalThis.__ofaiAllowPlaceholderUpload);
    // ── 上传前的**哈希校验**（这一条是"历史文件哈希校验失败"那道闸）─────────────────
    // `entityNeedsUpload` 只回答"本机摘要和远端摘要一样吗"，它**不回答**
    // "我们这份是基于远端哪个版本改的"。少了后一半，两台设备同时改同一条时，
    // 谁后推谁赢，前一份只能靠实体文件留着（索引已经不指向它了）。
    // 这里补上：`base` = 上次同步成功时**服务器上那份**的摘要。
    //   · base 为空      → 没有基准（新条目/刚刷新过页面）→ 照旧上传；
    //   · base = 远端摘要 → 我们就是基于现在这一版改的 → 增量覆盖，安全；
    //   · base ≠ 远端摘要 → **远端被别人改过** → 这条这次不传（不覆盖别人的），
    //                       会话先另存成分支（本机内容一个字不丢），分支下一次推送带上去。
    const remoteDigestByKey = new Map();
    ((remoteIndex && remoteIndex.entities) || []).forEach((r) => { if (r && r.kind) remoteDigestByKey.set(entityKeyOf(r), String(r.digest || '')); });
    const changed = [];
    /* 这一轮"正文读不出来、所以没上传"的实体键：发布前要把它们从清单里摘掉。
     * 留着就等于发一个指向不存在文件的条目（另一端 404，见上传循环里那段注释）。 */
    const 没正文的 = new Set();
    const hashConflicts = [];
    for (const e of changedRaw) {
        const mk = e.kind === 'conversation' ? 'conv' : (e.kind === 'file' ? 'file' : 'ws');
        let base = '';
        try { base = entityBaseDigest(mk, e.id) || ''; } catch { base = ''; }
        const remoteDig = remoteDigestByKey.get(entityKeyOf(e)) || '';
        if (base && remoteDig && base !== remoteDig && String(e.digest || '') !== remoteDig) {
            hashConflicts.push({ ent: e, base, remoteDig });
            continue;
        }
        changed.push(e);
    }
    // 冲突的会话：先把本机这份另存成一条分支（下次推送会作为新条目上去），原 id 让给服务器。
    if (hashConflicts.length) {
        const branchedIds = [];
        // ── 去重（关键）：同一条实体 × 同一个远端摘要，只另存一次 ────────────────
        // 为什么必须有：冲突的这条**这一轮不会上传**（下面 continue 掉了），所以它的 base
        // 永远追不上远端摘要 → 下一个同步周期会再判成同一个冲突 → 再复制一份 → 无限循环。
        // 2026-12-06 真机就是这样：每分钟两条，一个小时攒了 580 条「（本机副本 …）」。
        // 记在 localStorage 里，刷新页面之后仍然有效（否则每次开页面又复制一轮）。
        const DEDUPE_KEY = 'ofai_branch_dedupe_v1';
        const DEDUPE_MAX = 400;
        let seen = null;
        try { seen = JSON.parse(localStorage.getItem(DEDUPE_KEY) || '{}'); } catch { seen = null; }
        if (!seen || typeof seen !== 'object') seen = {};
        let seenDirty = false;
        let dupSkipped = 0;
        for (const c of hashConflicts) {
            if (c.ent.kind !== 'conversation') continue;
            /* 服务端优先：本机哈希基准已落后的会话不再另存，本机直接让位、拉服务器版覆盖。 */
            /* ⚠️ 但是本机若正在这条会话里生成（或替它持有发送租约），这个“分叉”很可能只是
             * 后台整包推送拿的是生成开始前的旧库快照；这时调 convergeConversationToServer
             * 会 ensureConversationIdleForServer → 把本机自己正在跑的这一轮停掉、丢弃草稿。
             * 实测（33）：首轮赢家刚拿锁开始生成，自己刚才写入触发的自动整包推送回看服务器
             * 已是新条目，判 hash conflict 后把赢家自己的 run 以 server-wins 中止——输入清空、
             * 没有回复、本机停在 n=2，随后输家也等不到结果。正在写的会话交给这一轮收尾的
             * 单条回写；整包这里不碰它，更不许停本机自己的生成。 */
            const localActive = await localConversationBusy(c.ent.id);
            if (localActive) {
                让步记录.push({ from: String(c.ent.id), mode: 'hash-conflict', ok: false, skipped: 'local-active-run' });
                /* 同上：不上传就必须同时从本轮清单摘掉，发布侧 merge-back 会保留服务器那一版；
                 * 否则整包会拿本机合并后的摘要写一个从未上传过的 path，造出正文 404。 */
                localEntities = (localEntities || []).filter((e) => !(e && e.kind === 'conversation' && String(e.id) === String(c.ent.id)));
                continue;
            }
            try {
                const SW = await import('./server-wins.js');
                const cw = await SW.convergeConversationToServer(c.ent.id, 'full-push-hash-conflict');
                让步记录.push({ from: String(c.ent.id), mode: 'hash-conflict', ok: !!(cw && cw.ok), stopped: !!(cw && cw.stopped) });
            } catch (eSW) { 让步记录.push({ from: String(c.ent.id), ok: false, err: String((eSW && eSW.message) || eSW).slice(0, 80) }); }
            localEntities = (localEntities || []).filter((e) => !(e && e.kind === 'conversation' && String(e.id) === String(c.ent.id)));
            continue;
            const dk = String(c.ent.id) + '|' + String(c.remoteDig || '');
            if (seen[dk]) { dupSkipped += 1; continue; }
            const bid = await preserveConversationBranch(c.ent.id, '服务器也改过');
            if (bid) {
                branchedIds.push(bid);
                seen[dk] = Date.now();
                seenDirty = true;
            }
        }
        if (seenDirty) {
            try {
                // 只留最近的若干条，别让这张表本身无限长大
                const keys = Object.keys(seen);
                if (keys.length > DEDUPE_MAX) {
                    keys.sort((a, b) => (Number(seen[a]) || 0) - (Number(seen[b]) || 0))
                        .slice(0, keys.length - DEDUPE_MAX)
                        .forEach((k) => { delete seen[k]; });
                }
                localStorage.setItem(DEDUPE_KEY, JSON.stringify(seen));
            } catch { /* 存不上就只在本次会话内去重 */ }
        }
        addLog('账号同步：' + hashConflicts.length + ' 条在服务器上已经变过，这次没有覆盖它们',
            (让步记录.length ? '会话按服务器当前版本为准、本机已让位；' : '')
            + (branchedIds.length
                ? '本机这几条另存为分支：' + branchedIds.join('、')
                : '这几条之前已经另存过副本，这轮不再重复复制')
            + (dupSkipped ? '（跳过重复副本 ' + dupSkipped + ' 条）' : '')
            + '；远端版本保持不变，稍后会把分支推上去。');
        D('push：哈希校验拦下=' + hashConflicts.length + '，另存分支=' + branchedIds.length + '，跳过重复=' + dupSkipped);
        if (branchedIds.length) { try { scheduleAccountPush(); } catch { /* 下一轮会带上 */ } }
    }
    D('push：已统计本机条目=' + localEntities.length + '，待上传=' + changed.length);
    // ── 从这里开始不再要整库快照 ────────────────────────────────────────────
    // 判据（指纹、索引、要传哪几条）已经全部算完了，剩下的上传阶段只需要"当前这一条的正文"。
    // 原来那份 `stores` 是整库正文的克隆，一直抱着传到上传结束（几十秒）：用户库服务器那份
    // 正文 174.8 MB、最大单条会话 15.8 MB，一份快照在 JS 里就是几百 MB 常驻，再加上
    // 缓存里的正文串 —— 真机事故就是这样：页面开一会儿渲染进程 Out of Memory，
    // 直接换成"此页存在问题"，连性能录制都一起没（录制缓冲在渲染进程里）。
    // 指纹先算好留着（"下次能不能跳过"要用），然后立刻松手。
    const fingerprintAfterThisPush = stores ? await timeIt('storesFingerprint:after', () => storesFingerprint(stores)) : '';
    stores = null;
    // 每一条实体自己的退避预算，按"这一轮到现在为止见没见过 409"来定（见 ST.syncInProgressSeenAt）。
    // 见过了就压成 0：那些请求只再试一次，失败立刻如实报"仍待上传"，不再各等 30 秒。
    const syncSeenAtBeforeBatch = ST.syncInProgressSeenAt;
    const uploadOpts = () => (ST.syncInProgressSeenAt > syncSeenAtBeforeBatch ? { budgetMs: 0 } : {});
    if (changed.length) {
        setSyncStatus('push', '正在写入 ' + changed.length + ' 个变化的条目（0/' + changed.length + '）');
        const retryWaits = [];
        // 记下"这条实体各自退避了几次、每次多久"（生产口径毫秒）。
        // 为什么按条目分开记：并发 4 条会同时往同一个记账里写，只留一个全局值的话，
        // 测试台量到的"这条等了多久"其实是几条链混在一起的数（第一版就是这么错的：
        // `slice(全局下标)` 在并发下会把同一段记进好几个条目里）。
        // 收口方式：每个条目带自己的 `__retryCase`，记完就摘（同一个对象反复重试也只读一次）。
        const results = await runLimited(changed, MAX_CONCURRENT_ENTITIES, async (e) => {
            const body = await entityJsonForUpload(e);
            try {
                if (globalThis.__ofaiTracePublish) {
                    const 键 = String(e.kind) + '\u0000' + String(e.id != null ? e.id : e.path);
                    const 清单摘要 = (globalThis.__ofaiPackMap && globalThis.__ofaiPackMap.get(键)) || '(清单里没有)';
                    (globalThis.__ofaiUploadTrace = globalThis.__ofaiUploadTrace || []).push({
                        at: Date.now(), 键, 条目摘要: String(e.digest || ''), 清单摘要,
                        路径: String(e.path || ''), 有正文: !!body,
                        正文条数: (() => { try { const j = JSON.parse(body); return (j && j.session && j.session.convHistory || []).length; } catch { return -1; } })(),
                    });
                    if (globalThis.__ofaiUploadTrace.length > 12) globalThis.__ofaiUploadTrace.shift();
                }
            } catch { /* ignore */ }
            /* 空壳不上行：正文读不出来（记录读失败/还是占位）就跳过这一条，
             * 让它的目录项继续指向服务器上那份，而不是拿空内容覆盖（2026-12-08 事故）。 */
            if (!body) {
                /* ⚠️ 光"跳过上传"还不够：这条实体**还在清单里**，清单会被原样发布出去，
                 * 于是索引里出现一个"正文根本没传上去"的条目 —— 另一端打开就是 404。
                 * 线上那 429 条 `正文指空` 就是这条路攒出来的（2026-12-09 体检确认）。
                 * 所以这里记下键，发布前把条目从清单里摘掉：服务器那一版原样留着。 */
                try { 没正文的.add(entityKeyOf(e)); } catch { /* 记不下就只跳过上传 */ }
                return { skipped: true, entityId: String(e && e.id), why: 'body-unreadable' };
            }
            const myCase = { waits: [] };
            e.__retryCase = myCase;
            try {
                /* ⚠️ 条目里的摘要必须是**这次真正上传的正文**的摘要（2026-12-08 事故）。
                 * 清单是按 `localEntities` 里那些条目建的，而条目的 digest 可能来自"没变条目"
                 * 那条路（syncMeta 摘要 == 服务器摘要）或哈希缓存 —— 生成刚结束、脏标记还没落盘的
                 * 那一刻，清单里写的会是**上一版**摘要，正文却是这一版。别的设备按摘要判"没变"
                 * 永远不来读，本机下一轮也判"没变化" ⇒ 这次改动静默丢失
                 * （现场：正文 985 字节传上去了，索引里那条还是 chainLen 1 的老版本）。
                 * 按正文重算一次，摘要/大小/文件名三者永远和上行的字节一致。 */
                try {
                    if (e && e.kind === 'conversation' && typeof body === 'string') {
                        const 真摘要 = hashOne(body);
                        if (真摘要 && 真摘要 !== String(e.digest || '')) {
                            e.digest = 真摘要;
                            e.size = new TextEncoder().encode(body).length;
                            e.path = entityFileName('conversation', e.id, undefined, 真摘要);
                        }
                    }
                } catch { /* 算不出来按原摘要走 */ }
                const up = await uploadEntityFile(e.path, body, { ...uploadOpts(), retryCase: myCase });
                // ⚠️ 这次上传**实际用的文件名**必须写回实体本身：压缩过的正文叫 `...json.gz`，
                // 而 `manifest.entities` 里的条目和这里的 `e` 是**同一批对象**
                // （buildManifest 用的就是 localEntities 的引用），所以改这里就等于改清单里那条 path。
                // 不写回的话，清单会指着一个**不存在的未压缩文件名**，对端拉它得到 404。
                e.path = up.name;
                // 块数也要跟着走：清单里没有它，对端就只会去读 .p0 那一块（内容少一半）。
                if (up.chunks > 1) e.chunks = up.chunks; else delete e.chunks;
                return up;
            } finally {
                delete e.__retryCase;
            }
        }, (done, total) => {
            setSyncStatus('push', '正在写入变化的条目（' + done + '/' + total + '）');
        });
        results.forEach((r) => { if (r && r.ok && r.value && r.value.retryWaits) r.value.retryWaits.forEach((ms) => retryWaits.push(ms)); });
        results.forEach((r, i) => {
            // 正文读不出来、这一轮没上传的那几条既不算"传上去了"，也不进清单
            if (r && r.ok && r.value && r.value.skipped) return;
            // 界面上要说"省了多少"就得有这两个数，不许拿其中一个冒充另一个。
            if (r && r.ok) {
                uploadedCount++;
                uploadedBytes += r.value.bytes;
                uploadedRawBytes += r.value.rawBytes;
                if (r.value.compressed) compressedCount++;
                // ── 同步索引：把"这一条已经传上去了"的摘要与远端文件名记下来 ──────────
                // 这是按需路径的立足点：下一轮算清单时，未变条目的 digest/path 直接从
                // syncMeta 抄，不再为了"确认它没变"去读正文。
                // 不 await：写索引失败不影响这一轮已经成功的上传，reconcile 会重新发现它。
                try {
                    const ent = changed[i];
                    if (ent && ent.kind && ent.id != null && ent.digest) {
                        void (async () => {
                            /* 整包上传也是异步的：上传/发布期间本机可能又写了一条新记录（或正在生成
                             * 的新一轮已落盘）。旧快照的实体 digest 只代表刚上传的旧版本；拿它去记账
                             * 会把新记录刚标上的脏摘要覆盖成“已同步”，下一拍 live-poll 就把新内容
                             * 当未改覆盖回服务器旧版（与 push-entity 同一条陈旧回执保护）。 */
                            if (ent.kind === 'conversation') {
                                try {
                                    const cur = await getConversation(ent.id);
                                    if (!cur || cur.bodyMissing === true) return;
                                    const bodyNow = await entityJsonForUpload({ kind: 'conversation', id: ent.id });
                                    if (!bodyNow || hashOne(bodyNow) !== String(ent.digest || '')) return;
                                } catch { return; }
                            }
                            const mk = ent.kind === 'conversation' ? 'conv' : (ent.kind === 'file' ? 'file' : 'ws');
                            await recordSyncMetaDigest(mk, ent.id, ent.digest, {
                                updatedAt: ent.updatedAt, size: ent.size, path: ent.path,
                                ...(ent.chunks > 1 ? { chunks: ent.chunks } : {}),
                            });
                        })().catch(() => { /* 索引记不上就下一轮重算 */ });
                    }
                } catch { /* 索引记不上就下一轮重算 */ }
                // 大正文如实点名（只记前几条，状态栏不能变成一堵墙）
                if (Number(r.value.rawBytes) >= LARGE_ENTITY_BYTES && largeEntities.length < 5) {
                    largeEntities.push({ path: r.value.name, bytes: Number(r.value.rawBytes), compressed: !!r.value.compressed });
                }
                return;
            }
            failedCount++;
            const e = r && r.error;
            failedEntityNames.push(changed[i] && changed[i].path ? changed[i].path : ('#' + i));
            failedReasons.add(e && e.syncInProgress ? '服务器正在同步，重试后仍未上传' : ((e && e.message) || String(e)));
            if (failedNames.length < 3) failedNames.push(e ? (e.message || String(e)) : '未知错误');
            // 失败的那一条也要记上它自己退避了多久（不然"缺的那几条"就没账可查）
            if (e && Array.isArray(e.retryWaits)) e.retryWaits.forEach((ms) => retryWaits.push(ms));
        });
        ST.lastPushRetryWaits = retryWaits.slice();
    }

    // ── 这一轮有没有条目没传上去 ─────────────────────────────────────────────
    // ⚠️ 有失败时**一步都不许往前走**（计划 §7 第 3 条）：
    // 实体的账是部分成功的，如果照旧把"这次推送成功"记进本机（指纹 / revision / 清单 / 探针），
    // 下一轮就会被"什么都没变"那道便宜预检短路掉 → **那几条永远补不上**（静默丢写）。
    // 所以下面这段收尾整体放进 `if (!anyFailed)` 里，失败路径只如实报错。
    const anyFailed = failedCount > 0;
    /* ── 没正文的条目：发布前从清单里摘掉（2026-12-09）─────────────────────────
     * 只跳过上传、不摘清单，发布出去就是"索引里有、文件没有"的死指针：另一端打开 404，
     * 用户看到的是空会话。线上 1288 条会话里有 429 条就是这么攒下来的（`134` 体检）。
     * 摘掉之后发布侧的合并回写会把服务器上那一版补进来 —— 本机这一份只是读不到，
     * 不代表服务器上没有（"不知道 ≠ 删了"）。 */
    if (没正文的.size && manifest && Array.isArray(manifest.entities)) {
        const 前 = manifest.entities.length;
        manifest.entities = manifest.entities.filter((x) => {
            try { return !没正文的.has(entityKeyOf(x)); } catch { return true; }
        });
        try {
            globalThis.__ofaiBodySkipped = {
                at: Date.now(), 条数: 没正文的.size, 清单前: 前, 清单后: manifest.entities.length,
                例: [...没正文的].slice(0, 5),
            };
        } catch { /* ignore */ }
    }
    D('push：条目上传批次结束，失败=' + failedCount);
    const anySyncConflict = [...failedReasons].some((r) => r.indexOf('服务端正在同步') === 0);
    // 反向对照（生产永不设置 `__ofaiHonestMsgOff`）：不按真实原因说 ——
    // 装回"只报一句笼统的同步失败"的行为，用来说明"如实报原因"这条断言真的在盯。
    const honestOff = globalThis.__ofaiHonestMsgOff === true;
    // "Failed to fetch" 是浏览器在网络层就失败时的说法，用户看了不知道发生了什么。
    // 实测最常见的原因是**中间的反向代理不肯收这么大的请求体**（nginx 的
    // client_max_body_size 比我们的块还小），表现是连接被重置 —— fetch 抛的就是这句，
    // 拿不到 413 状态码。所以在这里把可能性说出来，省得用户以为是自己网络坏了。
    const anyNetFail = [...failedReasons].some((r) => /Failed to fetch|NetworkError|ERR_CONNECTION/i.test(r));
    const netHint = anyNetFail && !honestOff
        ? '（"Failed to fetch"多半是中间的反向代理体积限制：'
        + '它不肯收这么大的请求体，连接直接被重置。把反代的 client_max_body_size 调大一些再试。）'
        : '';
    const failSummary = anyFailed
        ? (honestOff ? '同步失败'
            : ((anySyncConflict ? '服务器正在同步，重试后仍未上传：' : '')
                + '有 ' + failedCount + ' 条未上传：' + [...failedReasons].join('；')
                + '；具体是 ' + failedEntityNames.slice(0, 8).join('、')
                + (failedEntityNames.length > 8 ? ' 等 ' + failedEntityNames.length + ' 条' : '')
                + '。下次同步时重试。' + netHint))
        : '';
    if (!anyFailed) {
        // ── 写索引（清单）─────────────────────────────────────────────────
        // 顺序刻意放在实体之后：清单是"远端有什么"的唯一权威，先写清单再传实体的话，
        // 中间断网就会留下"索引里有、文件却不在"的状态，对端会按索引去拉一个 404。
        // （"这一轮推成功了吗"的记账挪到清单真的写成功之后，见本节末尾那段。）
        let manifestUrl = null;
        let revUrl = null;
        let tombUrl = null;
        let tombBytes = 0;
        // 反向控制 `__ofaiPushShrinks`（**只有测试台会设置**，生产永不设置）：
        // 在**真的要写出去的那一刻**把清单装回旧行为 —— "只写本机那一份"，把
        // unionRemoteEntityEntries 补进来的目录项一条不留地剔掉。
        // 位置刻意放在这里（而不是 buildManifest 之后）：这样"硬护栏"看到的仍是正常那一份，
        // 于是这一档证明的是**最后写出去的那一步**在偷偷缩清单，而不是在绕开别的闸门。
        if (globalThis.__ofaiPushShrinks === true) {
            manifest.entities = manifest.entities.filter((e) => !isMirrorEntry(e));
        }
        try {
            D('push：写入清单');
            manifestUrl = await pushManifest(manifest);
            D('push：清单已写入');
            /* ── 写完点名自检（2026-12-08 多设备同时在线时丢条目）────────────────────
             * 两台设备同时发布时，后落地的那个会拿自己那份合并结果覆盖前一个 ——
             * 现场就是"正文传上去了、索引里没有它"，另一台读出来是空的（117 T0/T1）。
             * 这里像 `pushEntityNow` 那样点名：这次真正上传过的那几条，读回来的清单里
             * 必须还在、摘要必须一致；不一致就重读远端、重新合并、再发一次（最多一次）。
             * 只校验"这次传上去的"（`changed`），不校验全部 —— 别的设备拥有的条目
             * 本来就可能不在我们这份清单里，那不是我们该管的事。 */
            /* 2026-12-18 强化：① 会话条目不能只比 digest（增量条目的 digest 是基准摘要，
             * 对方同时追加时两边 digest 相同、链不同）；② 写回时才发现被并发盖掉的会话，
             * 不再"把本机那份再钉回原 id"（那只会互相覆盖），而是把本机这份另存成独立分支
             * 上传，原 id 保留服务器那份。与 push-entity 的写后分支同一口径。 */
            const 条目签名 = (e) => {
                try {
                    if (!e) return '';
                    const chain = Array.isArray(e.chain) ? e.chain : [];
                    return [String(e.digest || ''), String(Number(e.chainLen) || chain.length), JSON.stringify(chain)].join('|');
                } catch { return ''; }
            };
            const 要核的 = (Array.isArray(changed) ? changed : [])
                .filter((e) => e && e.kind && e.id != null && e.digest)
                .slice(0, 200)
                .map((e) => ({ k: String(e.kind) + '\u0000' + String(e.id), d: String(e.digest), kind: String(e.kind), sig: (Array.isArray(e.chain) && e.chain.length) ? 条目签名(e) : '' }));
            // 发布时守卫拦下的分叉会话也要核（它们可能不在 changed 里，但这一轮确实想写）
            try {
                const cc = globalThis.__ofaiPublishConvConflict;
                if (cc && Array.isArray(cc.list)) {
                    for (const x of cc.list) {
                        const k = 'conversation\u0000' + String(x.id);
                        if (!要核的.some((y) => y.k === k)) 要核的.push({ k, d: String(x.incomingDigest || ''), kind: 'conversation', sig: '' });
                    }
                }
            } catch { /* ignore */ }
            if (要核的.length) {
                const 重试诊断 = [];
                try { globalThis.__ofaiPackRetryDebug = 重试诊断; } catch { /* ignore */ }
                for (let 试 = 0; 试 < 2; 试 += 1) {
                    let 读回 = null;
                    try { 读回 = await fetchRemoteEntityIndex(0); } catch { 读回 = null; }
                    const 现有表 = new Map((((读回 && 读回.entities) || [])).map((x) => [String(x.kind) + '\u0000' + String(x.id), x]));
                    const 丢了 = 要核的.filter((x) => {
                        const got = 现有表.get(x.k);
                        if (!got) return true;
                        if (String(got.digest || '') !== x.d) return true;
                        if (x.kind === 'conversation' && x.sig && 条目签名(got) !== x.sig) return true;
                        return false;
                    });
                    if (!丢了.length) break;
                    try { globalThis.__ofaiPackVerify = { at: Date.now(), 缺: 丢了.length, 例: 丢了.slice(0, 5).map((x) => x.k) }; } catch { /* ignore */ }
                    if (试 === 1) break;
                    // 重读远端后重新合并再发一次；并发分叉的会话改为另存分支后上传
                    try {
                        const 重读 = await fetchRemoteEntityIndex(0);
                        const 远端表 = new Map((((重读 && 重读.entities) || [])).map((x) => [String(x.kind) + '\u0000' + String(x.id), x]));
                        let 改过 = false;
                        const 已分支 = [];
                        for (const x of 丢了) {
                            const 本机 = (Array.isArray(changed) ? changed : []).find((e) => e && String(e.kind) + '\u0000' + String(e.id) === x.k);
                            const 远端 = 远端表.get(x.k) || null;
                            const dbg = { 试, k: x.k, hasLocal: !!本机, localKeys: 本机 ? Object.keys(本机).slice(0, 20) : [], localChainLen: 本机 && Array.isArray(本机.chain) ? 本机.chain.length : -1, hasRemote: !!远端, remoteChainLen: 远端 && Array.isArray(远端.chain) ? 远端.chain.length : -1, mode: '' };
                            重试诊断.push(dbg);
                            if (x.kind === 'conversation' && 远端) {
                                let mode = '';
                                let rec = null;
                                try { rec = await getConversation(String(远端.id)); } catch { rec = null; }
                                try { if (rec) mode = compareWithEntry(chainOfRecord(rec), 远端).mode; } catch (e) { mode = ''; dbg.compareErr = String((e && e.message) || e); }
                                dbg.mode = mode; dbg.recN = rec && rec.session && rec.session.convHistory ? rec.session.convHistory.length : -1;
                                if (rec && mode === 'same') continue; // 服务器已经是本机这一版，不用动
                                if (rec && (mode === 'diverge' || mode === 'append-remote' || !本机)) {
                                    /* 服务端优先：不再另存分支；本机让位，清单这一格直接用服务器条目，正文稍后覆盖。 */
                                    if (await localConversationBusy(String(远端.id))) {
                                        /* 本机这一轮还在写：整包不能在这时 converge（那会停掉自己的生成）。
                                         * 清单这一格先保持服务器条目；等本轮收尾的单条回写自己接上。 */
                                        dbg.mode = String(mode) + ':local-active-skip';
                                        const 位替忙 = manifest.entities.findIndex((e) => e && String(e.kind) + '\u0000' + String(e.id) === x.k);
                                        if (位替忙 >= 0) manifest.entities[位替忙] = 远端; else manifest.entities.push(远端);
                                        改过 = true;
                                        continue;
                                    }
                                    let cw = null;
                                    try { cw = await (await import('./server-wins.js')).convergeConversationToServer(String(远端.id), 'full-push-verify'); }
                                    catch (eSW) { cw = { ok: false, error: String((eSW && eSW.message) || eSW) }; }
                                    让步记录.push({ from: String(远端.id), mode: mode || 'missing-local', ok: !!(cw && cw.ok), stopped: !!(cw && cw.stopped) });
                                    const 位替 = manifest.entities.findIndex((e) => e && String(e.kind) + '\u0000' + String(e.id) === x.k);
                                    if (位替 >= 0) manifest.entities[位替] = 远端; else manifest.entities.push(远端);
                                    改过 = true;
                                    if (cw && cw.ok) { try { await (await import('./pull-entity.js')).pullEntityIfStale('conv', String(远端.id), { force: true, serverWins: true }); } catch { /* ignore */ } }
                                    continue;
                                    const bid = await preserveConversationBranch(String(远端.id), '两边都改过');
                                    dbg.bid = bid;
                                    if (bid) {
                                        let okBranch = false;
                                        try {
                                            const brec = await getConversation(bid);
                                            const body = await entityJsonForUpload({ kind: 'conversation', id: bid });
                                            if (brec && typeof body === 'string' && body) {
                                                const dg = hashOne(body);
                                                const sz = new TextEncoder().encode(body).length;
                                                const up = await uploadEntityFile(entityFileName('conversation', bid, undefined, dg), body, {});
                                                const bent = {
                                                    kind: 'conversation', id: bid, workspaceId: brec.workspaceId || '', title: (brec.title || '') + '（分支）',
                                                    digest: dg, size: sz, updatedAt: Date.now(),
                                                    ...packChain(chainOfRecord(brec)), path: up.name || entityFileName('conversation', bid, undefined, dg),
                                                };
                                                if (up.chunks > 1) bent.chunks = up.chunks;
                                                manifest.entities = manifest.entities.filter((e) => !(e && e.kind === 'conversation' && String(e.id) === String(bid)));
                                                manifest.entities.push(bent);
                                                已分支.push(bid);
                                                okBranch = true;
                                                try { await recordSyncMetaDigest('conv', bid, dg, { updatedAt: bent.updatedAt, size: sz, path: bent.path, ...(up.chunks > 1 ? { chunks: up.chunks } : {}) }); } catch { /* ignore */ }
                                            }
                                        } catch (e) { try { globalThis.__ofaiPackBranchErr = String((e && e.message) || e); } catch { /* ignore */ } }
                                        if (okBranch) {
                                            // 原 id 用服务器那份（不再把本机的旧快照钉回去）
                                            const 位0 = manifest.entities.findIndex((e) => e && String(e.kind) + '\u0000' + String(e.id) === x.k);
                                            if (位0 >= 0) manifest.entities[位0] = 远端; else manifest.entities.push(远端);
                                            改过 = true;
                                            try { await (await import('./pull-entity.js')).pullEntityIfStale('conv', String(远端.id), { force: true, 已留档: true }); } catch { /* 下一拍拉取也行 */ }
                                            continue;
                                        }
                                    }
                                }
                            }
                            if (!本机) continue;
                            const 位 = manifest.entities.findIndex((e) => e && String(e.kind) + '\u0000' + String(e.id) === x.k);
                            if (位 >= 0) manifest.entities[位] = 本机; else manifest.entities.push(本机);
                            改过 = true;
                        }
                        if (已分支.length) addLog('账号同步：整包写回时发现 ' + 已分支.length + ' 条会话服务器上也被改过，本机这份已另存为分支', 已分支.join('、'));
                        if (!改过) { 重试诊断.push({ 试, break: 'no-change' }); break; }
                        manifest.revision = Math.max(Number(manifest.revision) || 0, Number((重读 && 重读.manifest && 重读.manifest.revision) || 0)) + 1;
                        await pushManifest(manifest);
                    } catch (e) { try { globalThis.__ofaiPackRetryErr = String((e && (e.stack || e.message)) || e).slice(0, 500); } catch { /* ignore */ } break; }
                }
            }
            saveSettings();
        } catch { /* 清单失败不影响主备份 */ }
        if (!manifestUrl) {
            /* 清单没写成 = 这一轮没有备份成功。以前这里照样往下走：写墓碑、写探针、记
             * "已备份"，界面一片绿，服务器上的索引却一个字没变（对方设备永远看不到）。
             * 所以这里直接收手，并且把原因说出来；本机指纹 / 版本号一个新值都不记，
             * 下一轮不会被预检当成"已经推过了"而跳过。 */
            const 因 = String(ST.lastManifestPushError || '服务器没有收下这份清单');
            addLog('账号同步：这次没有备份成功（清单没写成）', 因 + '。服务器上的索引与条目没有被改动，下一轮同步会再试。');
            setSyncStatus('err', '这次没有备份成功：' + 因 + '。服务器上的内容没有被改动，下一轮同步会再试。');
            OFAI.accountSync = { state: 'err', at: Date.now(), detail: '这次没有备份成功：' + 因 };
            return { ok: false, skipped: false, reason: 'manifest-not-written', error: 因 };
        }
        // ── 只有清单真的写成功，才记成"这一轮推好了" ──────────────────────────
        // 本机指纹记早了，下一轮预检就会因为"指纹与上次上传的一致"整轮跳过，
        // 那份没写成的清单于是永远补不上；设置里的版本号 / 摘要也会指向服务器上
        // 并不存在的一份清单（对端拿探针一比就以为已经同步过了）。
        ST.lastPushedAt = manifestPack.updatedAt;
        ST.lastPushedRev = manifestPack.revision;
        ST.lastPushedStoresFingerprint = fingerprintAfterThisPush;
        try { ST.lastPushedMetaFp = await syncMetaFingerprint(); } catch { ST.lastPushedMetaFp = ''; }
        ST.lastAppliedDigest = manifestPack.digest || ST.lastAppliedDigest;
        OFAI.settings.accountSyncRevision = manifestPack.revision;
        OFAI.settings.accountSyncUpdatedAt = manifestPack.updatedAt;
        OFAI.settings.accountSyncDigest = manifestPack.digest || '';
        saveSettings();
        // 清单写成功之后才记"这次写上去几条"。它是下一次推送预检里"服务器那份是不是被
        // 别的设备改小了"的本地判据（见 pushAccountPack 开头那段）——**只有真写成功才记**，
        // 写失败时保持旧值，免得把"上次推失败了"误判成"服务器被改小了"。
        rememberPublishedEntityCount(publishedEntityCountNow(manifest), manifest);
        // ── 墓碑文件：**在清单之前**的那一份内容必须先就位 ───────────────────────
        // 顺序：实体 → 墓碑 → 清单 → 探针。
        // 为什么墓碑要在清单之前：清单里的 `tombstoneSeq` 是对端"去拉墓碑文件"的判据。
        // 先写清单再写墓碑会留下一个窗口 —— 对端读到"序号 7"、去拉却拿到旧文件（或 404），
        // 它这次就不应用删除；虽然下一轮序号还在、会重试，但那个窗口里的行为是不一致的。
        // 反过来（墓碑先、清单后）最坏只是"墓碑文件比清单新"，对端下一轮才看得到，没有任何误删风险。
        try {
            const tp = await pushTombstones(remoteTombSeq);
            if (tp) { tombUrl = tp.url; tombBytes = tp.bytes; }
        } catch { /* 墓碑写不上 = 这次删除传不出去，下一轮再试（本机删除已经生效，不会回退） */ }
        // 探针**只在清单真的写成功之后**写。顺序反过来（先探针后清单）会造出一个
        // "探针指向一份还不存在的清单"的窗口：对端会拿它短路掉拉取，然后一直看不到这次的内容。
        if (manifestUrl) {
            // 记下"本会话已经见过这份清单"，否则本机自己下一轮聚焦会去读一次自己的清单。
            rememberManifestSeen(manifest);
            try {
                const rv = await pushRevProbe(localEntities);
                if (rv) { revUrl = rv.url; ST.lastRevProbeBytes = rv.bytes; }
            } catch { /* 探针写不上 = 退化成"下次老实读清单"，不影响主流程 */ }
        }
        // 只有清单真的写成功了才敢记"这台设备在用实体布局"。
        if (manifestUrl) markLocalSyncLayout();
        // accountSyncUrl 就是"备份所在地址"，只写清单地址这一种。


        const url = OFAI.settings.accountSyncManifestUrl || manifestUrl || ('/files/' + MANIFEST_FILE);
        const lc = countEntitiesByKind(localEntities);
        // 传了多少字节要说**实际数**，压缩省下的部分单独一句（拿省前的数当"传了多少"是假话）。
        const sizeNote = (compressedCount > 0 && uploadedRawBytes > uploadedBytes)
            ? ('；正文原本 ' + Math.round(uploadedRawBytes / 1024) + ' KB，压缩后实际传上去 '
                + Math.round(uploadedBytes / 1024) + ' KB（' + compressedCount + ' 条走了压缩，省 '
                + Math.round((1 - uploadedBytes / uploadedRawBytes) * 100) + '%）')
            : (uploadedCount > 0 ? ('；实际上传 ' + Math.round(uploadedBytes / 1024) + ' KB') : '');
        // 大正文提醒：**点名**说清是哪几条、多大。含混地说"有内容很大"等于没说。
        // ⚠️ 体积一律用**字节**，并明说是字节：判断"要传多少、服务端要占多少内存"的是字节，
        // 而中文一个字在 UTF-8 下是 **3 个字节** —— 9.4 M 个汉字就是 28 MB。清单里那个
        // `size` 字段走的是**字符数**口径（见 entityUploadBytes），两个口径刻意不同，
        // 所以这里必须把"字节"写出来，否则用户按字符数一算会以为我们在夸大（实测踩过）。
        const largeNote = largeEntities.length
            ? ('；注意：有 ' + largeEntities.length + ' 条正文很大（'
                + largeEntities.map((x) => (x.path || '(无名)') + ' ' + (x.bytes / 1048576).toFixed(1) + ' MB（字节）'
                    + (x.compressed ? '，压缩后已传' : '')).join('、')
                + '）。大条目上传较慢，酒馆服务端接收时也会占用较多内存。'
                + '可新建会话或拆分长回复。')
            : '';
        OFAI.accountSync = {
            state: 'ok', at: Date.now(), url,
            // 状态这一行用户是要"扫一眼看懂"的：结论在前、细节另起一行。
            // 以前把条数、指纹、布局、字节全用分号串成一句，读起来像日志。
            detail: '已备份 · 本机共 ' + lc.total + ' 条（工作区 ' + lc.workspaces + ' / 会话 '
                + lc.conversations + ' / 文件 ' + lc.files + '）。'
                + '\n这次 ' + changed.length + ' 条有改动、已写入；其余 ' + (localEntities.length - changed.length)
                + ' 条未改动，无需重传'
                // 按需索引的实测口径：这一轮到底读了几条正文进内存。
                // 它同时回答"库几 MB 也能自动备份"是不是真的（只读脏的，不是整库）。
                + (fastIndex && fastIndex.ok ? '（按需索引：只读了 ' + Number(fastIndex.dirtyCount) + ' 条正文）' : '')
                + sizeNote + largeNote,
        };
        // 推成功 = 这一轮的"内容不足"状态结束了，把自愈标记清掉，下次断网重连还能再补一次。
        globalThis.__ofaiShrinkRetry = false;
        return {
            ok: true,
            url,
            updatedAt: manifestPack.updatedAt,
            revision: manifestPack.revision,
            // 探针的实测体积（0 = 这次没写成）。它是"焦点预检只剩几百字节"那个承诺的实测口径。
            revProbeBytes: ST.lastRevProbeBytes,
            revProbeUrl: revUrl || '',
            // 下面这几个数字就是"拆成小文件之后到底传了多少"的实测口径（测试台也在断言它们）。
            uploaded: uploadedCount,
            uploadedBytes,
            // 压缩口径：`uploadedRawBytes` 是这些条目的正文原本合计多大（不压缩时会等于 uploadedBytes），
            // `compressedCount` 是其中真正走了压缩的有几条（0 = 都没超阈值，或环境不支持）。
            uploadedRawBytes,
            compressed: compressedCount,
            // 正文很大、已在状态里点名的那几条（只报告，不拦传；判据见 LARGE_ENTITY_BYTES）
            largeEntities,
            entities: localEntities.length,
            // 其中**本机真的有正文**的有几条（只有这些可能被上传）；其余是"照抄服务器那份"的
            // 目录项 —— 它们让清单不变小，但一个字节都不传，所以"清单条数 > 本机正文条数"
            // 在按需拉正文的机器上是**正常状态**，不是数据缺失（见 localEntityIndex 的 union 注释）。
            entitiesWithBody: bodyCount,
            entitiesMirrored: mirrored,
            // 硬护栏的实测结果：`missing` 应当恒为 0（清单一条都没掉）。非 0 说明有合法删除
            // （本机墓碑压着的条目）或者读不到服务器清单 —— 两种都要能在日志里看到。
            shrinkReport: pushShrinkReport,
            skippedEntities: localEntities.length - changed.length,
            // 这一轮写上去的墓碑文件（0 = 没写：本机没有墓碑，或远端那份已经不比本机旧）。
            tombstoneUrl: tombUrl || '',
            tombstoneBytes: tombBytes,
            tombstoneSeq: tombstoneStateSafe().seq,
            tombstoneCount: tombstoneStateSafe().count,
            // 这一轮每条实体各自退避了多久（生产口径毫秒；空数组 = 一次都没被拒）。
            retryWaits: ST.lastPushRetryWaits.slice(),
            retryPolicy: SYNC_RETRY_POLICY,
            // 布局只有实体这一种。
            layout: 'entities',
        };
    }   // ← anyFailed 的收尾：失败路径一步都不往前走
    // ── 失败路径：如实报，绝不静默 ────────────────────────────────────────────
    // 走到这里 = 实体至少有一条没传上去。三种说法刻意分开（用户被"显示已同步其实没传"坑过）：
    //   · 正在同步（409）—— 服务端说的，不是网络坏；
    //   · 别的失败 —— 原样带出 HTTP 状态与正文；
    //   · 都没传上去 / 传了一部分 —— 数量如实。
    setSyncStatus('err', failSummary);
    const err = new Error(failSummary);
    err.failedCount = failedCount;
    err.failedEntities = failedEntityNames.slice();
    err.failedReasons = [...failedReasons];
    err.syncInProgress = anySyncConflict;
    err.uploaded = uploadedCount;
    err.uploadedBytes = uploadedBytes;
    err.uploadedRawBytes = uploadedRawBytes;
    err.compressed = compressedCount;
    err.changed = changed.length;
    err.retryWaits = ST.lastPushRetryWaits.slice();
    err.retryPolicy = SYNC_RETRY_POLICY;
    throw err;
}
