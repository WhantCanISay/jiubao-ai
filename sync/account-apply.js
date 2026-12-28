// 从 sync/apply.js 按职责拆出来的：ensureRemoteWorkspaceRecords / reconcileAccount / pullAccountIfNewer
import { fetchManifestSharded, fetchRevProbe, localIdsFromKeys, manifestHasMoreThanLocal, manifestMatchesLocal, readShardRoot } from './wire.js';
import { bindWorkspaceFromSettings, deleteWorkspace, dumpStoreKeys, dumpWorkspaces, eagerHydrateEntityBodiesForStartup, noteObservedSeq, persistSession, putPlaceholderRecord, saveSettings, withPersistMute } from '../src/persist.js';
import { PULL_THROTTLE_MS, ST, accountSyncEnabled, localHasRealData, setSyncStatus } from './base.js';
import { OFAI } from '../src/state.js';
import { countLocalRecords, fetchManifest, probeEntitiesCoverLocal, probeMatchesLocal, pullRemoteAny, pullRemoteAnyInner, pushAccountPack, rememberManifestSeen } from './sync.js';
import { describeManifestCounts, localEntityIndex, markLocalSyncLayout, remoteManifestMissingLocal, sameStatusText } from './auto.js';
import { addLog } from '../ui/log.js';
import { perfStart } from '../src/perf.js';
// 源文件里自己导出的名字（循环导入，只在函数体里取）
import { applyPackToStores } from './apply.js';

/**
 * 自愈：服务端索引里有、本机完全没有记录的工作区 → 建**占位记录**（只存 id/标题，不取正文）。
 * 为什么需要：pplyPackToStores 收的是打包好的 pack，而工作区在分片里是"一整块"，
 * 首次安装/换浏览器的设备经常只装进个位数工作区（实测 138 → 9），界面上表现为
 * "工作区列表少了一半、里面的会话一条都点不到"。占位记录进库之后，列表能列出表头，
 * 点开那一条时才按需取正文 —— 与"正文按需拉取"的既有设计一致。
 */
export async function ensureRemoteWorkspaceRecords({ blocking = true } = {}) {
    /* 只读根清单 + __root__ 分片（两三个请求）：真标题就写在 __root__ 的实体里，一次拿全。
     * 既不逐片读（57 片 → 7.2 秒），也不再"先按分片建占位名、后台慢慢补真标题"。
     * ⚠️ 权威名单只有一份：__root__ 里 kind==='workspace' 的实体；绝不按 root.shards 建 ——
     * 分片里混着桶分片、删后孤片、旧版占位上传的「（恢复）xxx」幽灵。
     */
    const now = Date.now();
    if (now - (ensureRemoteWorkspaceRecords.__at || 0) < 30000) return { added: 0, skipped: true };
    ensureRemoteWorkspaceRecords.__at = now;
    const grab = async (p) => {
        try {
            const r = await fetch('user/files/' + p, { cache: 'no-store' });
            if (!r.ok) return null;
            return await r.json();
        } catch { return null; }
    };
    /* 走带 checkpoint 的那条路（readShardRoot）：根清单没变时只发 HEAD、不下正文。
     * 这里原来自己 fetch 一次，于是"第二次打开"永远是 GET+HEAD 两个请求而不是一个 HEAD。 */
    const root = await readShardRoot(0).catch(() => null);
    if (!root || !Array.isArray(root.shards)) return { added: 0, reason: 'no-root' };
    /* ── 先拿"服务端的工作区实体"这份权威名单 ────────────────────────────────
     * 根清单里的 shards 是**分片清单**，不是工作区清单：里面混着
     *   · 桶分片 __root__ / __nows__（孤儿会话、文件，不是工作区）
     *   · 已删工作区留下的孤儿分片（没有工作区实体，只有会话）
     *   · 旧版把占位记录当正文传上来的幽灵（标题是「（恢复）+ id 尾 6 位」）
     * 只按 shards 建占位，这些都会被当成"需要恢复的工作区"。现场 2026-12-15：
     * 112 行工作区里 98 行「（恢复）xxx」就是这么来的（86 行是 12-09 一次回归
     * 直接写进账号的）。判据只能是 __root__ 分片里 kind==='workspace' 的实体，
     * 且名字不是占位名。真标题也在这一份里，顺带一次拿到，省掉"先占位名、后台再补"。 */
    let 真 = null;
    try {
        const rootShard = root.shards.find((s) => String((s && s.wsId) || '') === '__root__');
        if (rootShard && rootShard.path) {
            const j = await grab(rootShard.path);
            const arr = (j && (Array.isArray(j.entities) ? j.entities : j.list)) || [];
            真 = new Map();
            for (const e of arr) {
                if (!e || String(e.kind) !== 'workspace') continue;
                const id = String(e.id || '');
                if (!id || /^__/.test(id)) continue;
                const t = String(e.title || '');
                if (/^（恢复）[0-9a-z_]{4,8}$/i.test(t)) continue;   // 旧版占位上传的幽灵
                真.set(id, t);
            }
        }
    } catch { 真 = null; }
    // 没读出权威名单：这一轮不造占位（下一轮再试），绝不能退回"按 shards 建"的老口径。
    if (!真) return { added: 0, reason: 'no-root-shard' };
    let have = new Set();
    try { have = new Set((await dumpWorkspaces() || []).map((w) => String(w && w.id))); } catch { have = new Set(); }
    const 缺 = [];
    for (const s of root.shards) {
        const id = String((s && s.wsId) || '');
        if (!id || have.has(id)) continue;
        if (/^__/.test(id)) continue;
        if (!真.has(id)) continue;        // 桶 / 孤儿分片 / 幽灵：不是真工作区，不恢复
        const cnt = Number(s && s.convCount) || Number(s && s.count) || 0;
        // 0 条会话的分片不建占位：那多半是删剩的空壳引用，建了就是幽灵工作区（现场 12 行 vs 8 行）
        if (cnt <= 0) continue;
        缺.push({ id, count: cnt, title: 真.get(id) || '' });
        have.add(id);
    }
    let added = 0;
    for (const it of 缺) {
        const at = Date.now();
        const name = it.title || ('（恢复）' + it.id.slice(-6));
        try {
            await withPersistMute(() => putPlaceholderRecord('workspace', {
                id: it.id, title: name, name,
                /* 占位记录的 updatedAt 用 now：它本来就不参与上传（见 bodyMissing 过滤），
                 * 就把服务端上工作区的真标题顶掉了（现场：终末地/默认工作区 全变成「（恢复）70impi」）。
                 * 占位只解决"界面上有这一行"，绝不允许在时间上赢过任何一条真记录。 */
                createdAt: at, updatedAt: at, bodyMissing: true, convCount: it.count,
            }));
            added++;
        } catch { /* 单条写失败不影响其它条 */ }
    }
    /* ── 反向清理：本机那些"索引里已经没有了"的占位工作区 ──────────────────
     * 以前这段只增不减：每跑一次就多几行「（恢复）xxxx」，服务器上早没这些工作区了，
     * 它们却永远留在本机（实测 24 条占位 vs 界面 9 行）。判据只认"占位且索引里没有"，
     * 有正文的、索引里还在的一概不动 —— 真数据不能因为这段清理受影响。 */
    try {
        // "索引内"只认权威名单（真工作区实体），不认 shards：桶与孤儿分片以前让幽灵永远清不掉
        const 索引内 = new Set(真.keys());
        const 本机 = await dumpWorkspaces().catch(() => []);
        /* 判据放宽到"名字是（恢复）开头"：早期的占位记录没带 bodyMissing 字段，
         * 只认 bodyMissing 的话那批永远清不掉（实测本机 24 条占位 vs 界面 9 行）。
         * 两个条件都必须满足：**索引里没有它** + **名字是占位名**，真工作区一个都不会碰。 */
        const 是占位 = (w) => w && (w.bodyMissing === true || /^（恢复）/.test(String(w.name || w.title || '')));
        const 幽灵 = (本机 || []).filter((w) => 是占位(w) && !索引内.has(String(w.id)));
        for (const w of 幽灵) {
            let 有会话 = 0;
            try { 有会话 = (await listConversations(String(w.id)).catch(() => [])).length; } catch { 有会话 = 0; }
            if (有会话) continue;                     // 还有会话挂着就不动，宁可留一行也不误删
            try { await deleteWorkspace(String(w.id)); } catch { /* 删不掉就留着 */ }
        }
        try { globalThis.__ofaiGhostWs = 幽灵.length; } catch { /* ignore */ }
    } catch { /* 清理失败不影响打开 */ }
    return { added };
}

export async function reconcileAccount() {
    // 诊断钩子归一到对象（见 sync.js pushAccountPack 里的说明）。
    if (globalThis.__ofaiSyncDebug && typeof globalThis.__ofaiSyncDebug !== 'object') globalThis.__ofaiSyncDebug = {};
    // 诊断钩子（生产里那个全局对象不存在，所以这里恒等于不执行）：记录"这一轮是谁在第几次调进来的"，
    // 用来分清"一次调用跑得慢"与"被反复调了很多次"。
    const DBG = globalThis.__ofaiSyncDebug;
    if (DBG) {
        try {
            const st = new Error().stack || '';
            DBG.entries = DBG.entries || [];
            DBG.entries.push({ at: Date.now(), stack: st.split('\n').slice(1, 4).join(' | ') });
        } catch { /* 诊断失败不影响正事 */ }
    }
    if (!accountSyncEnabled()) {
        setSyncStatus('idle', '已关闭账号备份');
        return { skipped: true };
    }
    // ── 这里**不再有**"本机库多大"的闸门 ───────────────────────────────────
    // 现场（2026-12-03）：这道闸原来按"本机这份库多大"判定，而这条路径拉的是实体索引：
    // 缺的条目一律只建**目录项（占位记录）**，正文等用户点开那一条时才单独取。
    // 也就是说内存峰值与"库多大"无关，库 300 MB 也照样能拉。
    // 旧写法把两者绑在一起：库一旦超过 96 MB 就**永远不拉** —— 用户看到的就是
    // "同步不动 / 无法同步"，而服务器上 2019 个实体一直没装进来。
    // 闸门现在只留在"整库 dump / 全量快照"那条路上（它们才是真的把整库读进内存）。
    setSyncStatus('pull', '正在读取账号备份');
    if (DBG) DBG.state0 = { manifestUrl: OFAI.settings.accountSyncManifestUrl, revision: OFAI.settings.accountSyncRevision, digest: OFAI.settings.accountSyncDigest, at: Date.now() };
    let pulled = { pack: null, hasRemoteIndex: false, hadRemote: false, error: null };
    try {
        // ⚠️ 懒加载暂时**不启用**（机制保留在 fetchManifestSharded / pullRemoteAny 的 opts 里）。
        // 实测两个问题还没解决：
        //   ① 全新设备本机没有任何占位，只读当前工作区的分片 → 其它工作区在界面上完全不可见；
        //   ② partial 路径上会抛 "Cannot read properties of undefined (reading 'updatedAt')"。
        // 启用前必须先加"本机已有占位才偷懒"的判据（拿 root 里的条目数当分母），并把 ② 定位掉。
        // ── 什么时候允许"只读当前工作区" ──────────────────────────────────────
        // 前提是本机已经有足够的目录项：缺的分片按本机那份保留，什么都看得见。
        // 全新设备（或换了浏览器）没有这些记录，偷懒的后果是界面上一片空白 ——
        // 所以判据是"本机已同步条目数 >= 服务器条目数的一半"，达不到就老老实实读全部。
        // 分片不多的库（几十个以内）也不偷懒：省下的那点时间不值一套分支。
        let lazyOk = false;
        try {
            const root = await readShardRoot();
            const total = ((root && root.shards) || []).reduce((n, x) => n + (Number(x.count) || 0), 0);
            // 数的是**库里的记录条数**，不是 syncMeta 的条数：占位记录不写 meta，
            // 拿 meta 当分母会永远偏小（实测 887 条记录只数出 30），判据等于恒假。
            // 直接数库（含占位）。dumpAllStores / localEntityIndex 都会把占位滤掉，
            // 数出来的数偏小到判据恒假 —— 那等于这条路径从来没生效过。
            const localCount = await countLocalRecords();
            // 八成才算"本机已经是全的"：宁可多读一轮，也不要出现"工作区列表少了一半"。
            // ⛔ 硬开关：判据的**度量**还没验准（本机 878 条只数出 123，因为 dumpAllStores
            // 把占位记录滤掉了，下游 localEntityIndex 也看不到）。度量不准时如果碰巧达标，
            // 就会在"本机其实没有全部占位"的设备上偷懒 → 工作区列表少一半。
            // 所以：这条路径在度量验准之前一律不启用。验准之后把 LAZY_ENABLE 改 true。
            // ⛔ 保持关闭。实测：打开后第二次进入页面，会话占位 262 → 11、文件 510 → 2。
            // 关着时同样的两遍流程零丢失（262/121/510 全部保留）。
            // 关闭原因写在这里，避免下次又"看着机制挺完整"就打开。
            // ⛔ 保持关闭。实测打开后第二次进入页面：
            //   conv 264 → 11、files 510 → 2（丢 763 条），且判据里数出的是常数 133
            //   （同一时刻外部 snap 数到 894）。关着时同样两遍流程零丢失。
            // 结论：lazy 路径与"占位整批重写"之间的交互有问题，没定位之前不许开。
            const LAZY_ENABLE = false;
            lazyOk = LAZY_ENABLE && total > 40 && localCount >= total * 0.8;
            if (globalThis.__ofaiSyncDebug) {
                globalThis.__ofaiLazyDecision = { total, local: localCount, lazy: lazyOk };
            }
        } catch { lazyOk = false; }
        // ⚠️ 懒加载仍未启用：判据已经对了（新设备 local=0 → 完整读；老设备 local=878 → 偷懒），
        // 实测耗时 3393 ms → 1261 ms，但 partial 路径上还有一个未定位的异常
        // （"Cannot read properties of undefined (reading 'updatedAt')"，
        //  在 pullRemoteAnyInner 内部被捕获后进 pulled.error，不在 reconcileAccount 的 catch 里）。
        // 定位它要再打一轮点，而带着未知异常改数据合并逻辑风险太大。
        // 判据与机制都留着：定位之后把这一行换成 pullRemoteAny(lazyOk ? { lazy: true } : {}) 即可。
        pulled = await pullRemoteAny(lazyOk ? { lazy: true } : {});
    } catch (e) {
        if (globalThis.__ofaiSyncDebug) {
            globalThis.__ofaiLastError = { where: 'pullRemoteAny', message: String((e && e.message) || e), stack: String((e && e.stack) || '').split('\n').slice(0, 8) };
        }
        console.warn('[酒保] 下载账号备份失败', e);
        setSyncStatus('err', e.message || e);
        return { error: e.message || String(e) };
    }
    if (DBG) DBG.state1 = { pack: !!pulled.pack, error: pulled.error ? String(pulled.error.message || pulled.error) : '', manifestReadFailed: ST.manifestReadFailed, at: Date.now() };
    // 远端明明有东西（新版索引在），但这次没读全：绝不能再往下走。
    // 往下走会得出"远端是空的"，然后拿本机内容去推 —— 那正是把对端数据抹掉的那一步。
    if (pulled.error) {
        const msg = (pulled.error && pulled.error.message) || String(pulled.error);
        setSyncStatus('err', msg);
        return { error: msg };
    }
    const remote = pulled.pack;
    // pack 一般自带清单里的 digest；万一没有（清单里没写），就从服务端补读一次清单，
    // 把本机记的指纹补上：不补的话 manifestMatchesLocal() 永远为假，下一次聚焦会再整份拉一遍。
    // 不补的话 manifestMatchesLocal() 永远为假，下一次聚焦会再整份拉一遍。
    if (remote && !remote.digest) {
        try {
            const man = await fetchManifest();
            if (man && man.digest) remote.digest = String(man.digest);
        } catch { /* 清单取不到就按老行为走 */ }
    }
    // ⚠️ 这里原来是 `dumpAllStores()` —— 同步的**必经路径**（不管走不走按需索引）
    // 每轮都要把整库 `getAll()` 进内存。真机 210 MB 的记录一次读进来，就是渲染进程
    // Out of Memory、页面再也打不开的直接来源，比推送分支里那处更致命。
    // 而它下面只要两样东西：本机有没有真内容、三类各几条 —— 只读键就够，零正文。
    const keyInfo = await dumpStoreKeys().catch(() => null);
    const localCounts = {
        workspaces: Number((keyInfo && keyInfo.workspaceCount) || 0),
        conversations: ((keyInfo && keyInfo.conversationIds) || []).length,
        files: ((keyInfo && keyInfo.fileKeys) || []).length,
    };
    localCounts.total = localCounts.workspaces + localCounts.conversations + localCounts.files;
    // 判定口径比 localHasRealData() 宽一点点：占位记录也算"有条目"。
    // 代价最多是排一次基本空的推送（占位记录本来就被上行闸门挡掉），
    // 收益是这条必经路径再也不碰正文 —— 拿内存换这一点精度不值得。
    const hasLocal = localCounts.workspaces > 0
        && (localCounts.workspaces > 1 || localCounts.conversations > 1 || localCounts.files > 0);
    if (!remote) {
        if (hasLocal) {
            try { await pushAccountPack(); return { pushed: true }; }
            catch (e) { return { error: e.message || String(e) }; }
        }
        setSyncStatus('ok', '条，服务器无备份，无内容可同步 ' + localCounts.total + ' 条、服务器上没有备份：两边都空，没什么可同步的');
        return { empty: true };
    }
    const remoteAt = Number(remote.updatedAt) || 0;
    // 这里原来用墙钟判断"谁更新"：`remoteAt > localAt + 400` 才应用远端，
    // `localAt > remoteAt + 400` 就把本机的东西推上去覆盖远端。
    // 两台设备时钟差超过 400ms 时，时钟慢的那台（比如手机）推上来的东西
    // 不但进不来，还会被电脑这份**覆盖掉** —— 这是比"看不到"更严重的一档。
    // 现在只按内容指纹判断：远端内容不是我已有的，就先合并（applyPackToStores
    // 按 id 合并、保留双方独有条目、逐条取较新），合并完再考虑把本机状态推上去。
    const remoteDigest = String(remote.digest || '');
    let alreadyHaveRemote = !!remoteDigest && remoteDigest === ST.lastAppliedDigest;
    // ⚠️ 这里必须再拿**本机实际内容**核一遍，不能只信指纹。
    // 用户真实遇到过：指纹记在酒馆账号设置里（服务端），换浏览器 / 清了站点数据之后它还在，
    // 本机 IndexedDB 却是空的 —— 光看指纹就会得出"已同步"，而本地啥也没有。
    // 所以：指纹说"我有"时，再用服务器清单里的条数核一遍本机的条数；对不上就照常去拉。
    if (alreadyHaveRemote && remoteManifestMissingLocal(remote, localCounts)) {
        alreadyHaveRemote = false;
        addLog('账号同步：指纹一致，但条目数不同，改为完整下载',
            '本机 工作区 ' + localCounts.workspaces + ' / 会话 ' + localCounts.conversations + ' / 文件 ' + localCounts.files
            + '，与服务器清单的条目数不同。将下载缺少的条目。');
    }
    if (!hasLocal || !alreadyHaveRemote) {
        await applyPackToStores(remote, pulled.placeholders);      // 先合，永远不整份覆盖掉对端的独有内容
        // 再把"服务端有、本机没有"的工作区补成占位记录（见 ensureRemoteWorkspaceRecords 的注释）
        try {
            const wsFix = await ensureRemoteWorkspaceRecords();
            if (wsFix && wsFix.added) addLog('账号同步：补齐工作区占位 ' + wsFix.added + ' 个', '本机原来没有这些工作区，已建成占位记录（正文按需取）。');
        } catch (e) { addLog('账号同步：补齐工作区占位失败', (e && e.message) || String(e)); }
        // ── 白名单：这些实体启动时就要立刻取回正文（计划 §3 硬要求）──────────
        // 刚建的占位记录里，**接下来马上会被写的那些**不能等"被读到"：
        // 当前/正在生成的那条会话（persistSession 会整体写回）、工作区权限文件。
        // 它们本身就会在下面 bindWorkspaceFromSettings() 里被读出来用，
        // 这里只是把顺序写死：先取正文，再交给上层用。
        try { await eagerHydrateEntityBodiesForStartup(); }
        catch (e) { addLog('启动时下载正文失败', (e && e.message) || String(e)); }
        if (OFAI.persistMode === 'indexedDB') OFAI.persistMode = 'indexedDB+account';
        if (!hasLocal) {
            setSyncStatus('ok', '已从账号恢复：服务器上有 ' + describeManifestCounts(remote) + '，已保存到本机');
            return { pulled: true };
        }
        // 合并后再推：把两端合出来的结果回写，让对端也能收敛
        try { await pushAccountPack(); return { pulled: true, pushed: true }; }
        catch (e) { return { pulled: true, error: e.message || String(e) }; }
    }
    ST.lastPushedAt = remoteAt;
    ST.lastPushedRev = Number(remote.revision) || ST.lastPushedRev;
    markLocalSyncLayout();
    setSyncStatus('ok', sameStatusText(localCounts, remote, '一致'));
    if (OFAI.persistMode === 'indexedDB') OFAI.persistMode = 'indexedDB+account';
    return { ok: true };
}


export async function pullAccountIfNewer() {
    // 诊断钩子归一到对象（有人会把它设成 true，布尔上挂属性会抛，见 sync.js pushAccountPack 里的说明）。
    if (globalThis.__ofaiSyncDebug && typeof globalThis.__ofaiSyncDebug !== 'object') globalThis.__ofaiSyncDebug = {};
    // 诊断钩子（生产里那个全局对象不存在）：记录"聚焦拉取入口被进了几次 / 从哪进的"。
    if (globalThis.__ofaiSyncDebug) {
        try {
            const st = new Error().stack || '';
            globalThis.__ofaiSyncDebug.pullEntries = globalThis.__ofaiSyncDebug.pullEntries || [];
            globalThis.__ofaiSyncDebug.pullEntries.push({ at: Date.now(), stack: st.split('\n').slice(1, 4).join(' | ') });
        } catch { /* 诊断失败不影响正事 */ }
    }
    if (!accountSyncEnabled()) return;
    if (OFAI.isGenerating) return;
    const now = Date.now();
    if (now - ST.lastPullAt < PULL_THROTTLE_MS) return;
    ST.lastPullAt = now;
    const __t = perfStart('accountPullIfNewer');

    // ── 预检（按需同步的入口）────────────────────────────────────────────
    // 先取**探针**（几百字节）：跟本机记的那份清单一致 → 直接返回，
    // **整份清单一个字节都不取**（清单几十 KB，而这是每次回前台都会走的路）。
    //
    // 探针读不到（老客户端/老服务器根本没有这个文件）或对不上 → **降级**走原来的清单路径。
    // 这一条是硬约束：把"读不到"当成"没变化"会让对端的更新永远进不来，那是静默丢数据。
    let probe = null;
    try { probe = await fetchRevProbe(); } catch { probe = null; }
    // ── 探针说"删除记录有变化"⇒ 不许短路（计划 §4 的判据，与下面读清单那一支**同一套**）──
    // 为什么这一条必须也放在这里：删除不改任何实体内容，所以"探针与本机一致"与"对端多了几条删除"
    // 可以同时成立。探针里本来就带着 `tombstoneSeq`，只是先前这一支没用它 —— 于是"探针命中"
    // 会把一次删除挡到下一次完整拉取（用户看到的是"我删了，另一台要过很久才消失"）。
    // 判据与 `ST.lastAppliedTombstoneSeq` 的比较完全一致，不另立一套。
    const probeTombSeq = Number(probe && probe.tombstoneSeq) || 0;
    // 只在"远端序号比本机吃到的那条更新"时才算待核对：相等 = 已吃到；远端的号比本机还小
    // （换服务器 / 旧清单）时也不能反复触发完整核对 —— 否则每轮轮询都会白拉一份清单。
    const probeTombPending = !!(probe && probeTombSeq > 0 && probeTombSeq > Number(ST.lastAppliedTombstoneSeq || 0));
    if (probeTombPending) {
        addLog('账号同步：服务器删除记录已变更，改为完整核对',
            '服务器删除记录序号 ' + probeTombSeq + '，本机已核对至 ' + ST.lastAppliedTombstoneSeq + '。');
    }
    // 测试台的反向对照开关（生产里永不设置）：置真 = 装回"每次聚焦都老实读清单"的旧行为，
    // 用来证明"清单请求数为 0"确实是探针短路做到的，而不是碰巧什么都没发生。
    const ignoreProbe = !!(globalThis.__ofaiIgnoreRevProbe);
    if (!ignoreProbe && !probeTombPending && probe && probeMatchesLocal(probe.rev)) {
        // 指纹说"这份本机已经有了"时，再用**本机真实内容**核一遍才敢短路：
        // 指纹记在酒馆账号设置（服务端）里，换浏览器/清了站点数据之后它还在、本机却是空的。
        // 判据：本机实际的条数不得超过探针里记的那份清单的条数（方向与 manifestHasMoreThanLocal 一致）。
        let probeKeys = null;
        try { probeKeys = await dumpStoreKeys(); } catch { /* 读不到就不短路 */ }
        if (probeKeys && probeEntitiesCoverLocal(probe.rev, probeKeys)) {
            __t.end('rev=skip');
            return;
        }
    }

    // 预检：清单只有几十 KB。清单说没变就完全跳过 pack 下载，
    // 避免每次聚焦都把含全部文件正文的大 pack 拉一遍。
    const manifest = await fetchManifest();
    if (manifest) rememberManifestSeen(manifest);
    // 见到远端更高的序号就抬本机计数器：本机接下来新写的东西必须排在它之后，
    // 否则对端一条老墓碑（seq 更大）会把刚建的那条删掉。
    if (manifest) noteObservedSeq(Math.max(Number(manifest.tombstoneSeq) || 0, Number(manifest.revision) || 0));
    // ── 墓碑变了就必须走完整拉取（计划 §4）──────────────────────────────────
    // 这条**不能省**：删除不改任何实体内容，所以"内容指纹一样"与"有新的删除"可以同时成立。
    // 只靠指纹短路的话，对端删掉一条、本机下一轮聚焦会判"这份我已经有了"直接返回，
    // 墓碑永远读不到 —— 用户看到的就是"删掉的又复活了"。
    let tombstonePending = false;
    if (manifest) {
        const mSeq = Number(manifest.tombstoneSeq) || 0;
        if (mSeq > 0 && mSeq > Number(ST.lastAppliedTombstoneSeq || 0)) {
            tombstonePending = true;
            addLog('账号同步：服务器删除记录已变更，开始核对',
                '服务器墓碑序号 ' + mSeq + '，本机已核到 ' + ST.lastAppliedTombstoneSeq + '。');
        }
    }
    if (!tombstonePending && manifestMatchesLocal(manifest)) {
        // 指纹只说明"本机曾经应用过这份内容"，而它是记在酒馆账号设置里（服务端）的：
        // 换浏览器、开隐私窗口、清了站点数据之后它还在，本地 IndexedDB 却可能是空的。
        // 所以再用**本地真实内容**确认一遍：清单里的会话/文件我是不是真的有。
        // 少了就照常走完整拉取，否则新设备永远拿不到自己的数据。
        let localIds = null;
        try { localIds = localIdsFromKeys(await dumpStoreKeys()); } catch { /* 读不到就走完整拉取 */ }
        if (localIds && !manifestHasMoreThanLocal(manifest, localIds)) { __t.end('manifest=skip'); return; }
        if (localIds) addLog('账号同步：本机缺少备份条目，开始完整下载', '指纹相同，但本机缺少清单中的条目。');
    }

    let pulled = { pack: null, hasRemoteIndex: false, hadRemote: false, error: null };
    try { pulled = await pullRemoteAny(); }
    catch (e) {
        console.warn('[酒保] 后台下载失败', e);
        __t.end('error');
        return;
    }
    // 远端有索引但这次没读全：当作"什么都没发生"退出（下一次聚焦/手动同步再试），
    // **不做任何本机 -> 远端的写入**。理由见 pullRemoteAny 的注释。
    if (pulled.error) {
        setSyncStatus('err', (pulled.error && pulled.error.message) || String(pulled.error));
        __t.end('pull-error');
        return;
    }
    const remote = pulled.pack;
    if (!remote) { __t.end('no-remote'); return; }

    // 只按"内容指纹"判断要不要跳过：指纹一样才说明这份内容本机已经有了。
    //
    // 这里原本有两道用**版本号/墙钟**做判断的闸，都会静默丢掉另一端的更新：
    //  ① `remoteRev === ST.lastAppliedRev` —— revision 跨设备会撞号，电脑应用过自己的
    //     rev 6 之后，手机推上来的另一份 rev 6 会被判成"已应用"跳过。
    //  ② `remoteAt <= localAt + 400` —— 拿两台设备的墙钟比谁新。手机时钟慢哪怕
    //     超过 400ms，电脑就会永远认为"本地更新"，手机上的改动一份都进不来。
    // 现在整份按指纹判断；真要比新旧，交给下面 applyPackToStores 的按 id、按
    // updatedAt 逐条裁决（它保留本地独有条目，所以应用一份"看起来旧"的包不会删东西）。
    const remoteRev = Number(remote.revision) || 0;
    const remoteDigest = String(remote.digest || '');
    // 和 reconcileAccount 一样：指纹说"我有"，也要用**本机实际条数**核一遍再决定跳过。
    // ⚠️ 这里只要"本机有几条"，**不要正文**：原来那句是 `dumpAllStores()`，
    // 它走三张表各一次 `getAll()`，等于把整库正文读成 JS 对象 —— 536 MB 库在真机上
    // 光这一步就能把渲染进程顶到 3 GB 直接 OOM（2026-12-06 事故的现场之一）。
    // `dumpStoreKeys()` 走 getAllKeys/键游标，只有键，几十毫秒。
    const keys0 = await dumpStoreKeys();
    const localCounts0 = {
        workspaces: keys0 ? Number(keys0.workspaceCount) || 0 : 0,
        conversations: keys0 && keys0.conversationIds ? keys0.conversationIds.length : 0,
        files: keys0 && keys0.fileKeys ? keys0.fileKeys.length : 0,
    };
    localCounts0.total = localCounts0.workspaces + localCounts0.conversations + localCounts0.files;
    const missingSoFar = remoteManifestMissingLocal(remote, localCounts0);
    // 删除记录有变化时必须走完整应用：只比内容指纹会把"只删了东西"的那一轮挡在门口，
    // 删除记录（墓碑）永远进不来，下一轮探针又报"删除记录有变更" —— 每轮白拉一次清单。
    if (!tombstonePending && !missingSoFar && remoteDigest && remoteDigest === ST.lastAppliedDigest) {
        setSyncStatus('ok', sameStatusText(localCounts0, remote, '本机与服务器均无变更'));
        __t.end('digest-same');
        return;
    }
    if (!tombstonePending && !missingSoFar && !remoteDigest && remoteRev && remoteRev === ST.lastAppliedRev) {
        setSyncStatus('ok', '跳过：服务器那份备份没有指纹（旧格式），但它与本机记下的版本号同为 ' + remoteRev
            + '；本机现有 ' + localCounts0.total + ' 条（工作区 ' + localCounts0.workspaces + ' / 会话 '
            + localCounts0.conversations + ' / 文件 ' + localCounts0.files + '）');
        __t.end('already-applied');
        return;
    }
    if (missingSoFar) {
        addLog('账号同步：指纹说"已同步"，但本机内容对不上，改为完整拉取',
            '本机 工作区 ' + localCounts0.workspaces + ' / 会话 ' + localCounts0.conversations + ' / 文件 ' + localCounts0.files
            + '，与服务器清单里的条数不一致 —— 不看指纹了，按缺的拉一遍。');
    }
    await applyPackToStores(remote, pulled.placeholders);
    // 白名单：当前/正在生成的那条会话 + 工作区权限文件在启动时立刻取回正文
    // （理由见 reconcileAccount 里同一处的注释）。
    try { await eagerHydrateEntityBodiesForStartup(); }
    catch (e) { addLog('启动时取回正文失败（读/写它会如实报错）', (e && e.message) || String(e)); }
    // 收尾：把"应用过的这一份内容"记成本机指纹。
    // 拉实体拼出来的 pack 一般已带清单 digest；没有就再读一次清单补上 ——
    // 不补的话 manifestMatchesLocal() 永远为假，下一次聚焦会再整份拉一遍。
    if (!remote.digest) {
        try {
            const man = await fetchManifest();
            if (man && man.digest) {
                remote.digest = String(man.digest);
                ST.lastAppliedDigest = String(man.digest);
                OFAI.settings.accountSyncDigest = String(man.digest);
                saveSettings();
            }
        } catch { /* 清单取不到就按老行为走 */ }
    }
    await bindWorkspaceFromSettings();
    try {
        const { refreshSidebarSession } = await import('../ui/sidebar.js');
        refreshSidebarSession();
    } catch { /* 侧栏未开 */ }
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* ignore */ }
    // 同上：这里也只是"应用完再核一遍条数"，同样不需要正文（原 `dumpAllStores()` 是整库读取）。
    const keysAfter = await dumpStoreKeys();
    markLocalSyncLayout();
    setSyncStatus('ok', sameStatusText({
        workspaces: keysAfter ? Number(keysAfter.workspaceCount) || 0 : 0,
        conversations: keysAfter && keysAfter.conversationIds ? keysAfter.conversationIds.length : 0,
        files: keysAfter && keysAfter.fileKeys ? keysAfter.fileKeys.length : 0,
        total: (keysAfter ? Number(keysAfter.workspaceCount) || 0 : 0)
            + (keysAfter && keysAfter.conversationIds ? keysAfter.conversationIds.length : 0)
            + (keysAfter && keysAfter.fileKeys ? keysAfter.fileKeys.length : 0),
    }, remote, '已应用服务器更新并核对本机条目数'));
    // ── 这里不弹提示 ────────────────────────────────────────────────────────
    // 这一轮是**后台自动**跑的（打开页面 / 窗口重新获得焦点），不是用户点的按钮。
    // 用户没主动做的事，就不该弹成功窗。
    //
    // 顺带也纠正了原来的假话：默认 `PULL_BODY_BUDGET = 0`，本轮只应用清单
    // （建占位记录、改元数据、应用删除），正文一个字节都没下到本机 ——
    // 那句「已从账号同步工作区」根本不成立。
    // 状态栏那行已经带判据（「已同步：本机 N 条（工作区 x / 会话 y / 文件 z）↔ 服务器 M 条」），
    // 需要核对时看状态栏或插件日志即可。
    __t.end('applied rev=' + remoteRev);
}

/**
 * **仅供测试台**：把本模块里的内存状态清干净，用来在同一个页面里模拟"另一台设备"。
 *
 * 为什么必须提供它：ST.lastAppliedDigest / ST.lastPushedStoresFingerprint / ST.lastAppliedRev
 * 都是模块级变量，而浏览器里模块是单例 —— 测试台清空了 IndexedDB、清空了设置里的指纹，
 * 这几个内存值还在，于是"远端被别人改了"会被误判成"这份我已经有了"，测出来的是假失败
 * （实测踩过：harness_account_split 的拉取合并那一条就是这么假挂的）。
 * 真机上不存在这个问题（一次页面加载就是一台设备），所以这只是给测试用的钩子。
 */
