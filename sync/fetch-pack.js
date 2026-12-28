// 按需拉取单条正文（分块下载 + 进度 + 校验）。从 sync/sync.js 拆出。
import { entityRevOf } from '../src/persist.js';
import { entityDiff, entityIdentity, entityKeyOf, fileEntityKey, rememberEntityPathFix } from './auto.js';
// 键级本地索引（不读正文）：替代原来的 dumpAllStores + localEntityIndex。
import { localEntityIndexLite } from './entity-index.js';
import { BAD_ENTITIES_KEY, BAD_SKIP_AFTER, MAX_CONCURRENT_ENTITIES, SYNC_KIND, noteEntityFailure, noteEntityOk, readBadEntities, setSyncStatus } from './base.js';
import { addLog } from '../ui/log.js';
import { OFAI } from '../src/state.js';
import { hashOne, packEntitiesFromPack } from './wire.js';
import { applyPackToStores, fetchEntityBody, reconcileAccount, runLimited } from './apply.js';
import { isGzipName, withGzipName } from '../src/gzip.js';
import { friendlyReadFail } from './sync.js';

/**
 * 旧版把「（恢复）…」占位记录当正文传上来的幽灵工作区、以及 __root__/__nows__ 这两个
 * 分片桶（本来就不是工作区）：它们不是真数据，不参与任何一轮"恢复"。
 * 服务端那批已在 t732 清掉；这里留一道防复发的闸 —— 只要它们还在清单里，
 * 每台设备一同步就会把它们建回工作区列表（现场 112 行工作区里 98 行是这么来的）。
 */
function 是幽灵工作区实体(e) {
    if (!e || String(e.kind) !== 'workspace') return false;
    const id = String(e.id || '');
    if (/^__/.test(id)) return true;
    return /^（恢复）[0-9a-z_]{4,8}$/i.test(String(e.title != null ? e.title : (e.name || '')));
}

export async function pullEntityPack(remoteIndex) {
    const { manifest, url: manifestUrl } = remoteIndex;
    // 幽灵工作区不进本轮拉取：既不会建占位，也不会被当成正文下载回来
    const entities = (remoteIndex.entities || []).filter((e) => !是幽灵工作区实体(e));
    // ── 本机现状（键级，不读正文）──────────────────────────────────────────────
    // 以前这里是 dumpAllStores()：3 遍 getAll 把整库正文读成 JS 对象，只为回答两个问题 ——
    // "本机有没有这一条"、"它是不是占位（正文还没取回来）"。两个都不需要正文：
    //   · 有没有 → dumpStoreKeys()（getAllKeys；files 走 wsPath 索引的键）；
    //   · 是不是占位 → 占位键级表（localStorage，一条几十字节）。
    // 事故背景见 apply.js 顶部：整库读 + 整库写回把渲染进程顶到 3 GB（2026-12-06）。
    // 内存闸（fullLibraryApplyGuard）就是为这一步设的；这一步不再是整库读，闸也就不用了。
    let localEntities = [];
    try {
        localEntities = await localEntityIndexLite();
    } catch { localEntities = []; }   // 读不到本地就按"全部缺失"处理：宁可多拉，不可漏拉
    const missingAll = entityDiff(entities, localEntities);
    // 见 BAD_ENTITIES_KEY 那段：连续失败过的条目先不拉，别让它一条拖累整份、每轮重下几百个。
    const badNow = readBadEntities();
    const badSkipped = [];
    const tNow = Date.now();
    // ── 一轮最多往内存里搬多少正文 ───────────────────────────────────────────
    // 拉取是"缺哪条取哪条"，但全新设备/清过站点数据之后"缺"的就是**整库**：服务器上那份
    // 实测 669 条、174.8 MB（最大单条 15.8 MB）。一条条读进内存拼成 pack 再应用，峰值是
    // 整库正文的若干倍 —— 真机事故就是这个：页面开一会儿渲染进程 Out of Memory，
    // 换成"此页存在问题"，性能录制跟着一起没（缓冲区在渲染进程里）。
    //
    // 所以按预算取：单条超过 PULL_BODY_MAX_PER_ENTITY、或这一轮已经取满 PULL_BODY_BUDGET，
    // 就**只装目录项（占位记录）不取正文**。用户真的打开那条对话/文件时由 ensureEntityBody()
    // 单独取那一条（峰值就只有那一条），这就是本来设计好的"按需拉正文"。
    const PULL_BODY_MAX_PER_ENTITY = 4 * 1024 * 1024;
    // 测试台的放大镜（生产不设）：一次拉满整库，用来量"本机库已是全量"时的启动内存。
    // 启动时**不主动下载正文**：默认预算 0，缺正文的实体一律只建目录项（占位记录），
    // 用户点开哪条才取哪条的正文（见 pullEntityIfStale）。
    //
    // 为什么原来给 32MB：那是给老用户迁移用的 —— 他们库里还没有占位记录，
    // 得把正文整体搬一次。代价是每次打开酒馆都真的去搬，实测 251 条会话
    // = 306 个正文请求 / 11 秒，而且用户压根没打开过其中绝大多数。
    // 现在占位机制已经齐了（列表靠元数据显示、点开才取正文），这个预算就没有理由再留着。
    // 测试台可以用 __ofaiPullBudgetMB 临时放大来量"全量下载"的对照数据。
    const PULL_BODY_BUDGET = Math.max(0, Number(globalThis.__ofaiPullBudgetMB) || 0) * 1024 * 1024;
    let bodyBudget = PULL_BODY_BUDGET;
    const deferredBodies = [];
    const missing = missingAll.filter((e) => {
        const sz = Math.max(0, Number(e && e.size) || 0);
        if (sz > PULL_BODY_MAX_PER_ENTITY || sz > bodyBudget) { deferredBodies.push(e); return false; }
        bodyBudget -= sz;
        return true;
    }).filter((e) => {
        const rec = badNow[String((e && e.path) || '')];
        if (rec && Number(rec.fails) >= BAD_SKIP_AFTER && tNow < (Number(rec.until) || 0)) { badSkipped.push(e); return false; }
        return true;
    });
    // 预算本来就是 0 时，"只装目录项"是正常状态，不该每次启动都当异常播报一条。
    if (deferredBodies.length && PULL_BODY_BUDGET > 0) {
        const mb = deferredBodies.reduce((n, e) => n + Math.max(0, Number(e && e.size) || 0), 0) / 1048576;
        addLog('账号备份：这次先按需取 ' + (missingAll.length - deferredBodies.length) + ' 条，另有 '
            + deferredBodies.length + ' 条（约 ' + mb.toFixed(1) + ' MB）只装了目录项',
            '一次加载所有正文可能耗尽浏览器内存（Out of Memory）。打开这些条目时会单独读取正文，'
            + '每次只读取当前条目。下一次同步会继续读取剩余条目。');
    }
    if (badSkipped.length) {
        addLog('账号备份：服务器上有 ' + badSkipped.length + ' 条这次先跳过（它们本机本来就没有，跳过不删任何东西）',
            '等待重试的条目：' + badSkipped.map((e) => String(e.path || '')).join('、')
            + '；其他条目照常读取，等待结束后重试。');
    }
    // 没进这次 pack 的实体（= 本机已经有正文、或本机有占位且 digest 一致）要建/保留占位记录。
    // 只建**本机确实没有正文**的那些：本机已经有正文的绝不能倒退成占位。
    // 判据来自键级索引（bodyMissing 来自占位键级表），不再整库 dump。
    const haveBody = new Set();
    localEntities.forEach((e) => {
        if (e && e.bodyMissing !== true) haveBody.add(entityKeyOf(e));
    });
    const placeholders = (entities || [])
        .filter((e) => e && e.kind && e.path && !haveBody.has(entityKeyOf(e)))
        .map((e) => ({
            kind: e.kind,
            id: entityIdentity(e),
            title: e.title != null ? String(e.title) : '',
            workspaceId: e.workspaceId != null ? String(e.workspaceId) : '',
            digest: String(e.digest || ''),
            size: Number(e.size) || 0,
            updatedAt: Number(e.updatedAt) || 0,
            path: String(e.path),
            // ⚠️ 分块数必须带过去。丢了它，这条会话在索引里就退化成"单文件"，
            // 而服务器上只有 `xxx.json.gz.p0 …`、基名根本不存在 → 以后谁点开都是 404。
            // 实测踩过：米米诺那条被镜像/占位条目顶掉 chunks，正文就读不出来了。
            chunks: Number(e.chunks) || 0,
            sourceManifestUrl: String(manifestUrl || ''),
            // ⚠️ 写序号必须**自己**带过去：`installPlaceholders` 读的是 `d.seq`。
            // 少了它占位记录里的 `bodyMissingMeta.seq` 永远是 0 —— 于是"用户删掉一条
            // 从没打开过的会话"时，墓碑拿不到那条记录的真实号，对端会判"它比墓碑新"而
            // **不删**（删除传不过去）。实测踩过：harness_sync_tombstone ⑧ 就是这么抓出来的。
            seq: Number(e.seq) || 0,
        }));
    // 测试台的**反向对照开关**（生产里永不设置）：置真 = 一条占位记录都不建
    // （等价于按需拉正文之前的行为：差集里"本机没有"的那些当场整份拉下来）。
    if (globalThis.__ofaiNoPlaceholders) placeholders.length = 0;

    const pack = {
        magic: 'OFAI',
        version: 2,
        kind: SYNC_KIND,
        updatedAt: Number(manifest.updatedAt) || Date.now(),
        revision: Number(manifest.revision) || 0,
        clientId: manifest.clientId || '',
        lastWorkspaceId: manifest.lastWorkspaceId || '',
        lastConversationId: manifest.lastConversationId || '',
        digest: manifest.digest || '',
        // 远端墓碑汇总（计划 §4）：调用方据此决定"要不要去取那份墓碑文件"。
        // 它只是**汇总**，条目在另一个文件里（entries 单独拉，见 pullRemoteAny）。
        tombstoneSeq: Number(manifest.tombstoneSeq) || 0,
        tombstoneCount: Number((manifest.tombstones && manifest.tombstones.count) || 0) || 0,
        workspaces: [],
        conversations: [],
        files: [],
    };

    // ── 每条实体的写序号（计划 §4 的墓碑判据）───────────────────────────────
    // 清单里的每一条都带 `seq`（= 这条在**写它的那台设备上**的写序号）。拉回来的正文要把它
    // 盖到本地记录上，否则本地记录是"0"，一条老墓碑（seq ≥ 1）就会把远端更新的内容删掉。
    // ⚠️ 两种载体都要给：
    //   · `entries`（kind|id → seq）挂在 pack 上，供 packEntitiesFromPack 算清单条目用；
    //   · `record.rev` 在 pullEntityPack 返回前盖到每条记录上，供 applyPackToStores 用。
    // 只给一种的话，"算清单"和"应用"会得出不同的 seq —— 那是静默的不一致。
    const entries = {};
    const revOfEntry = (e) => {
        const v = Number(e && e.seq);
        return Number.isFinite(v) && v > 0 ? v : 0;
    };
    (entities || []).forEach((e) => {
        if (!e || !e.kind) return;
        const id = entityIdentity(e);
        if (id === '') return;
        entries[String(e.kind) + '|' + id] = revOfEntry(e);
    });
    pack.entries = entries;

    // 把从服务器读回来的正文都盖上"写它的那台设备的序号"。
    // 为什么要在这一层（而不是 applyPackToStores 里）：这里 pack 的三种列表是一次性拼好的，
    // 盖一次就覆盖了全部来源（缺的 + 本机已有一致但被重新拉回来的），不会漏。
    const stampPackSeqs = () => {
        const put = (kind, rec, id) => {
            if (!rec) return;
            const seq = Number(entries[String(kind) + '|' + String(id)]) || 0;
            if (seq > 0) rec.rev = Math.max(entityRevOf(rec), seq);
        };
        (pack.workspaces || []).forEach((w) => put('workspace', w, w && w.id));
        (pack.conversations || []).forEach((c) => put('conversation', c, c && c.id));
        (pack.files || []).forEach((f) => put('file', f, f && fileEntityKey(f.workspaceId, f.path)));
    };

    if (missing.length) {
        const failures = [];
        const results = await runLimited(missing, MAX_CONCURRENT_ENTITIES, async (e) => {
            // 不从会被并发探针/设置保存改动的全局字段推导本轮地址。
            e = { ...e, sourceManifestUrl: manifestUrl };
            let text = await fetchEntityBody(e);
            // ── 名字找得到、但正文**不是清单说的那一份** ──────────────────────────
            // 现场实测 1 条：清单的指纹对应的是 `.json.gz` 里那份（4.9 MB），而 `path` 指着的
            // `.json` 是更早的 28.4 MB 旧内容。这种损坏 **404 回退抓不到**（文件在啊），
            // 而且本机算出来的 digest 跟清单一致 ⇒ 永远不会重传 ⇒ **自己好不了**。
            // 不核的话，新设备会静默拿到旧内容 —— 这是"看起来同步成功、其实数据是旧的"，
            // 比报错严重得多。
            // 只在这一条上多花一次请求：指纹对不上是强信号，不是每次都走。
            if (e && e.digest && !e.__ofaiPathFix && !isGzipName(String(e.path || ''))
                && hashOne(text) !== String(e.digest)
                && globalThis.__ofaiNoBodyVerify !== true) {
                const altPath = withGzipName(String(e.path));
                try {
                    const alt = await fetchEntityBody({
                        ...e,
                        path: altPath,
                        url: (e.url && String(e.url).includes(String(e.path)))
                            ? String(e.url).replace(String(e.path), altPath) : undefined,
                    });
                    if (hashOne(alt) === String(e.digest)) { text = alt; e.__ofaiPathFix = altPath; }
                    else {
                        addLog('账号同步：拉回来的正文跟清单对不上',
                            '实体 ' + e.path + '：清单指纹 ' + e.digest + '，这份是 ' + hashOne(text)
                            + '，`.gz` 那份也对不上。这次照旧应用，但这条内容**可能不是最新的**。');
                    }
                } catch { /* 拿不到 `.gz` 就照原样用，不改行为 */ }
            }
            // 走了上面任一条回退：把这条正文的真实名字记下来，下一轮写清单时改正。
            if (e && e.__ofaiPathFix) {
                try {
                    e.path = e.__ofaiPathFix;
                    rememberEntityPathFix(entityKeyOf(e), e.__ofaiPathFix);
                } catch { /* 记不下来只影响"下次同步时重试"，正文已经拿到了 */ }
            }
            try { return JSON.parse(text); }
            catch { throw new Error('实体 ' + e.path + ' 不是 JSON'); }
        }, (done, total) => {
            setSyncStatus('pull', '正在读取账号备份（' + done + '/' + total + '）');
        });
        results.forEach((r, i) => {
            const e = missing[i];
            if (!r || !r.ok) {
                const raw = (r && r.error && r.error.message) || (r && r.error) || '未知错误';
                // 内部文件名与英文报错**只进日志**：用户在设置面板里能做的只有"等下一轮"或"点重新同步"，
                // 给他一串 ofai-acct-f-ws_xxx__ofai_settings_json-481d….json.gz，他既不能改也不能删，
                // 只是把状态行变成乱码（用户原话："这些英文用户应该完全接触不到"）。
                addLog('账号备份：条目读取失败，下次同步时重试',
                    '实体 ' + e.path + '：' + String(raw).slice(0, 200));
                failures.push({ kind: e.kind, why: friendlyReadFail(raw) });
                noteEntityFailure(String(e.path || ''), raw);
                return;
            }
            noteEntityOk(String(e.path || ''));
            // 按 e.kind 归类：kind 是所有形状的清单（新旧、有无 id）都有、且从没变过的字段。
            if (e.kind === 'workspace') pack.workspaces.push(r.value);
            else if (e.kind === 'conversation') pack.conversations.push(r.value);
            else pack.files.push(r.value);
        });
        // 有实体没拉到就**不要把这份残缺的 pack 应用下去**：applyPackToStores 是按 id 合并的，
        // 缺了谁就只是"少合一条"，但上层"我已经有这份内容了"的指纹会被记下来，
        // 于是那份远程内容就永远拉不回来了。宁可整轮失败，下一轮再试。
        if (failures.length) {
            const KIND_CN = { workspace: '工作区', conversation: '对话', file: '文件' };
            const counts = new Map();
            failures.forEach((f) => { const k = KIND_CN[f.kind] || '其他'; counts.set(k, (counts.get(k) || 0) + 1); });
            const shape = [...counts].map(([k, n]) => k + ' ' + n + ' 项').join('、');
            const whys = [...new Set(failures.map((f) => f.why))].join('、');
            throw new Error('账号备份有 ' + failures.length + ' 项读取失败（' + shape + '）：' + whys
                + '。下次同步时重试。');
        }
    }
    // 读回来的正文盖上清单里的序号；另外把清单里**本机已经有**的那些条目的序号也带上
    // （它们不在 pack 里，但应用时要据此判"这条比墓碑新还是旧"）。
    stampPackSeqs();
    pack.entryRev = entries;
    return { pack, fetched: missing.length, total: entities.length, placeholders };
}

/**
 * 拉取入口。返回 { pack, placeholders, hasRemoteIndex, error, hadRemote }：
 *   - pack：读到的内容（按实体索引拼出来的）；读不到就是 null；
 *   - placeholders：远端清单里有、而本机**没有正文**的那些实体（元数据 + 清单里的 path）。
 *     上层拿它建"占位记录"，正文等被读到/被写入时再取（计划 §3 的按需拉正文）。
 *   - hasRemoteIndex：远端存在**新版索引**（"远端有东西"的直接证据）；
 *   - error：按索引拉取时中途失败（有索引、但实体没读全）。
 *
 * 为什么要返回这三个而不是直接返回 pack：**"远端什么都没有"和"远端有东西但我没读到"
 * 是两件完全不同的事**。前者可以安全地把本机内容推上去（这就是第一次备份）；
 * 后者推上去就会把对端的数据整份抹掉。只返回 null 的话上层分不出来 ——
 * 原来的 reconcileAccount 就会把"读失败"当成"远端是空的"然后去推（实测踩过）。
 */
