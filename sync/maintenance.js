// 服务端备份 / 删除备份 / 自检 —— 从 sync/auto.js 按职责拆出来的：backupServerPath / headFirstOk / deleteRemoteFile / remoteBackupInfo / deleteAccountBackup / selfCheckAccountSync
import { MANIFEST_FILE, RETRY_AFTER_MAX_ATTEMPTS, SHORT_READ_TIMEOUT_MS, ST, backoffSleep, noteSyncInProgress, packDigestFromStores, readAbortSignal, requestHeaders, retryBaseMs, retryBudgetMs, retryCapMs, retryStats, setSyncStatus, syncInProgressOf, syncRetryDisabled } from './base.js';
import { entityUploadBytes, manifestUrls } from './wire.js';
import { fetchManifest, fetchRemoteEntityIndex } from './sync.js';
import { OFAI } from '../src/state.js';
import { dumpAllStores, replaceAllStores, saveSettings, withPersistMute } from '../src/persist.js';
import { applyPackToStores } from './apply.js';
import { perfStart } from '../src/perf.js';
import { addLog } from '../ui/log.js';
// 源文件里自己导出的名字（循环导入，只在函数体里取）
import { countEntitiesByKind, entityKeyOf, entityListDigest, localEntityIndex, localSyncLayout, manifestEntityList, remoteSyncLayout } from './auto.js';

export function backupServerPath(url, name) {
    const m = String(url || '').match(/files\/(.+)$/);
    const rel = m && m[1] ? m[1] : name;
    return 'user/files/' + rel.replace(/^\/+/, '');
}

/**
 * 按顺序 HEAD 几个候选地址，返回第一个 200 的 { url, bytes }（都拿不到就 null）。
 * 抽出来是因为"量备份大小"与自检里的 HEAD 都要用同一套逻辑，
 * 而且这几处都在设置面板的按需刷新路径上 —— 逻辑只有一份，才不会各写各的口径。
 */

/**
 * 按顺序 HEAD 几个候选地址，返回第一个 200 的 { url, bytes }（都拿不到就 null）。
 * 抽出来是因为"量备份大小"与自检里的 HEAD 都要用同一套逻辑，
 * 而且这几处都在设置面板的按需刷新路径上 —— 逻辑只有一份，才不会各写各的口径。
 */
export async function headFirstOk(urls) {
    for (const u of (urls || [])) {
        if (!u) continue;
        try {
            // 短超时：HEAD 只回一个 content-length，服务端不该为它多想一秒。
            // 超时算普通失败（continue 到下一个候选地址），返回 null = "都拿不到大小" ——
            // 界面按"量不出来"显示，不会把它当成"备份是 0 字节"而误判成"可以删"。
            const res = await fetch(u, { method: 'HEAD', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(SHORT_READ_TIMEOUT_MS) });
            if (!res.ok) continue;
            const len = Number(res.headers.get('content-length'));
            return { url: u, bytes: Number.isFinite(len) && len > 0 ? len : -1 };
        } catch { /* 试下一个地址 */ }
    }
    return null;
}

/**
 * 删一个远端文件（界面上的「删除服务端备份」走这里）。
 *
 * 计划 §6.1：`/api/files/delete` 同样在酒馆 LAN Sync 的写入闸门名单里，
 * 同步窗口内会回 **409 + Retry-After**。删除不像上传那样可以"下一轮再来"
 * （用户点了按钮在等结果），所以这里按建议值**真退避重试**；
 * 退避到上限仍被拒时如实报 `syncInProgress`，让界面说清是"服务端正在同步"。
 */

/**
 * 删一个远端文件（界面上的「删除服务端备份」走这里）。
 *
 * 计划 §6.1：`/api/files/delete` 同样在酒馆 LAN Sync 的写入闸门名单里，
 * 同步窗口内会回 **409 + Retry-After**。删除不像上传那样可以"下一轮再来"
 * （用户点了按钮在等结果），所以这里按建议值**真退避重试**；
 * 退避到上限仍被拒时如实报 `syncInProgress`，让界面说清是"服务端正在同步"。
 */
export async function deleteRemoteFile(path) {
    if (syncRetryDisabled()) {
        // 反向对照档：装回"409 当场失败"的旧行为
        try {
            const res = await fetch('api/files/delete', {
                method: 'POST', headers: requestHeaders(), body: JSON.stringify({ path }),
            });
            return { ok: res.ok || res.status === 404, status: res.status };
        } catch (e) {
            return { ok: false, status: 0, error: String((e && e.message) || e) };
        }
    }
    const budgetMs = retryBudgetMs();
    let waited = 0;
    const myCase = { waits: [] };
    for (let attempt = 1; ; attempt++) {
        let res = null;
        try {
            res = await fetch('api/files/delete', {
                method: 'POST',
                headers: requestHeaders(),
                body: JSON.stringify({ path }),
            });
        } catch (e) {
            return { ok: false, status: 0, error: String((e && e.message) || e), retryWaits: myCase.waits.slice() };
        }
        // 404 当作成功：本来就没有这个文件，目标状态已经达成
        if (res.ok || res.status === 404) return { ok: true, status: res.status, retryWaits: myCase.waits.slice() };
        let detail = '';
        try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
        const sig = syncInProgressOf(res);
        if (!sig.hit) return { ok: false, status: res.status, detail, retryWaits: myCase.waits.slice() };
        const suggested = sig.retryAfterMs != null ? sig.retryAfterMs : retryBaseMs();
        const wantMs = Math.min(suggested * Math.pow(2, attempt - 1), retryCapMs());
        const evidence = { ...sig.evidence, retryAfterMs: sig.retryAfterMs };
        if (attempt >= RETRY_AFTER_MAX_ATTEMPTS || waited + wantMs > budgetMs) {
            retryStats.gaveUp += 1;
            noteSyncInProgress(path, attempt, 0, evidence);
            // `waited` 与"小账本里那几次等待之和"必须一致 —— 直接用小账本算，
            // 免得两个记法漂移（一个是累加变量，一个是数组）。
            const waitedTotal = myCase.waits.reduce((a, b) => a + b, 0);
            return {
                ok: false, status: res.status, syncInProgress: true,
                attempts: attempt - 1, waitedMs: waitedTotal, retryAfterMs: sig.retryAfterMs,
                detail: detail || 'SYNC_IN_PROGRESS', retryWaits: myCase.waits.slice(),
            };
        }
        noteSyncInProgress(path, attempt, wantMs, evidence);
        await backoffSleep(wantMs, myCase);
        waited += wantMs;
    }
}

/**
 * 服务端备份现在到底有没有、多大、哪个版本。
 *
 * 口径就一条：**只认实体布局**（清单 + 逐实体小文件）。
 * `entityCount` / `entityBytes` 来自清单里每条实体的 size 之和 —— 一条实体的 size 是它那个 JSON 串的
 * 字符串长度（**不是字节数**，见 entityUploadBytes 的口径说明）。
 *
 * ⚠️ 口径只有一条：条数与占用全部来自清单里的逐条索引，不掺任何别的文件长度。
 * 掺进来过一次，界面就写成"已占用 79.1 MB，133 个条目"（79.1MB 与 133 来自两个不同来源）。
 */

/**
 * 服务端备份现在到底有没有、多大、哪个版本。
 *
 * 口径就一条：**只认实体布局**（清单 + 逐实体小文件）。
 * `entityCount` / `entityBytes` 来自清单里每条实体的 size 之和 —— 一条实体的 size 是它那个 JSON 串的
 * 字符串长度（**不是字节数**，见 entityUploadBytes 的口径说明）。
 *
 * ⚠️ 口径只有一条：条数与占用全部来自清单里的逐条索引，不掺任何别的文件长度。
 * 掺进来过一次，界面就写成"已占用 79.1 MB，133 个条目"（79.1MB 与 133 来自两个不同来源）。
 */
export async function remoteBackupInfo() {
    const info = { exists: false, url: "", bytes: -1, revision: 0, updatedAt: 0, checkedAt: Date.now(), error: "" };
    const ent = { count: 0, bytes: 0, layout: "entities" };
    try {
        const idx = await fetchRemoteEntityIndex();
        if (idx) {
            ent.count = idx.entities.length;
            ent.bytes = idx.entities.reduce((a, e) => a + (Number(e.size) || 0), 0);
            info.revision = Number(idx.manifest.revision) || 0;
            info.updatedAt = Number(idx.manifest.updatedAt) || 0;
            info.exists = true;
            info.url = OFAI.settings.accountSyncManifestUrl || ("/files/" + MANIFEST_FILE);
            info.bytes = ent.bytes;
        } else {
            // 清单在、但解析不出逐条索引（例如被别的东西占了同名地址）：只能报"有个清单"。
            // 这条分支只处理"清单在、但解析不出逐条索引"，不代表任何别的备份形态。
            const man = await fetchManifest();
            if (man) {
                info.revision = Number(man.revision) || 0;
                info.updatedAt = Number(man.updatedAt) || 0;
                info.exists = true;
                info.url = OFAI.settings.accountSyncManifestUrl || ("/files/" + MANIFEST_FILE);
                info.bytes = 0;
            }
        }
    } catch { /* 清单只是加速器，取不到不影响判断 */ }
    info.entityCount = ent.count;
    info.entityBytes = ent.bytes;
    info.layout = "entities";
    OFAI.remoteBackup = info;
    return info;
}

/**
 * 删除服务端备份（清单 + 每一个实体文件）。**只删服务端**，本机数据一个字节不动。
 *
 * 删完必须把本机记的 revision/digest 一起清掉：文件都不在了，还留着
 * "我已经推过 rev N / 内容指纹是 X"只会让下一次改动被指纹挡掉、永远传不上去。
 * 也就是说：同步还开着的话，下一次有改动会重新上传一份（界面上要提前说清楚）。
 */

/**
 * 删除服务端备份（清单 + 每一个实体文件）。**只删服务端**，本机数据一个字节不动。
 *
 * 删完必须把本机记的 revision/digest 一起清掉：文件都不在了，还留着
 * "我已经推过 rev N / 内容指纹是 X"只会让下一次改动被指纹挡掉、永远传不上去。
 * 也就是说：同步还开着的话，下一次有改动会重新上传一份（界面上要提前说清楚）。
 */
export async function deleteAccountBackup() {
    await remoteBackupInfo();
    const manUrl = OFAI.settings.accountSyncManifestUrl || manifestUrls()[0] || ("/files/" + MANIFEST_FILE);
    const targets = [{ name: MANIFEST_FILE, path: backupServerPath(manUrl, MANIFEST_FILE) }];
    // 实体文件按**索引里记的名字**删，不猜名字：索引就是权威。
    // 删清单之前先把它读出来，删完就再也拿不到这些名字了。
    let entityPaths = [];
    try {
        const idx = await fetchRemoteEntityIndex();
        if (idx) entityPaths = idx.entities.map((e) => e.path);
    } catch { /* 读不到索引就只删清单 */ }
    entityPaths.forEach((p) => targets.push({ name: p, path: backupServerPath("/files/" + p, p) }));
    const results = [];
    for (const t of targets) {
        // eslint-disable-next-line no-await-in-loop
        const r = await deleteRemoteFile(t.path);
        results.push({ name: t.name, path: t.path, ...r });
    }
    OFAI.settings.accountSyncRevision = 0;
    OFAI.settings.accountSyncUpdatedAt = 0;
    OFAI.settings.accountSyncDigest = "";
    OFAI.settings.accountSyncUrl = "";
    OFAI.settings.accountSyncManifestUrl = "";
    saveSettings();
    ST.lastPushedStoresFingerprint = "";
    ST.lastPushedRev = 0;
    ST.lastPushedAt = 0;
    ST.lastAppliedDigest = "";
    const ok = results.every((r) => r.ok);
    setSyncStatus(ok ? "idle" : "err", ok ? "服务端备份已删除（本机数据还在）" : "部分备份未删除");
    await remoteBackupInfo();
    return { ok, results, info: OFAI.remoteBackup, entityFiles: entityPaths.length };
}

/**
 * ══ 同步自检 ══════════════════════════════════════════════════════════
 *
 * 这个函数的产出**不是"我做了同步"，而是"我核对了什么、两边各有多少"**。
 *
 * 为什么要有它：用户遇到过"新设备显示已同步、实际本地啥也没有"，从那以后不再相信任何
 * "已同步"的字样。所以这里只做**可核对**的事，并且每条结论都带上判据：
 *   · 本机三项（工作区/会话/文件）条数、字符数合计、本机内容指纹 —— 都是从本机库现读的；
 *   · 服务器三项（从清单读）、字符数合计、指纹 —— 都是这一次现读的，不是缓存；
 *   · 逐类写成「本机 N ↔ 服务器 M」并各自给 一致/不一致；
 *   · 结论带 verdict：'ok'（一致）/ 'mismatch'（不一致，列出差在哪）/ 'unreadable'（没读到）
 *     / 'no-remote'（服务器上没有）/ 'unknown'（说不上来，比如清单里没有条目索引）；
 *   · 两边各自是什么布局，**显式**写出来（本机读设置里记的那个字段，不靠隐含信号）。
 *
 * 判据的来源会一并放进 evidence 数组里，界面/日志直接念出来。
 * 只读：不写本机、不写服务端、不动任何指纹。
 */

/**
 * ══ 同步自检 ══════════════════════════════════════════════════════════
 *
 * 这个函数的产出**不是"我做了同步"，而是"我核对了什么、两边各有多少"**。
 *
 * 为什么要有它：用户遇到过"新设备显示已同步、实际本地啥也没有"，从那以后不再相信任何
 * "已同步"的字样。所以这里只做**可核对**的事，并且每条结论都带上判据：
 *   · 本机三项（工作区/会话/文件）条数、字符数合计、本机内容指纹 —— 都是从本机库现读的；
 *   · 服务器三项（从清单读）、字符数合计、指纹 —— 都是这一次现读的，不是缓存；
 *   · 逐类写成「本机 N ↔ 服务器 M」并各自给 一致/不一致；
 *   · 结论带 verdict：'ok'（一致）/ 'mismatch'（不一致，列出差在哪）/ 'unreadable'（没读到）
 *     / 'no-remote'（服务器上没有）/ 'unknown'（说不上来，比如清单里没有条目索引）；
 *   · 两边各自是什么布局，**显式**写出来（本机读设置里记的那个字段，不靠隐含信号）。
 *
 * 判据的来源会一并放进 evidence 数组里，界面/日志直接念出来。
 * 只读：不写本机、不写服务端、不动任何指纹。
 */
export async function selfCheckAccountSync() {
    const at = Date.now();
    const localLayout = localSyncLayout();

    // ── 本机：现读一遍库，算条数 + 逐实体 digest ──────────────────────
    let localEntities = null;
    let localReadError = '';
    const stores = await dumpAllStores();
    try {
        localEntities = await localEntityIndex(stores, { withFileBodies: true });
    } catch (e) {
        localReadError = (e && e.message) || String(e);
        localEntities = [];
    }
    const lc = countEntitiesByKind(localEntities);
    const localDigest = packDigestFromStores(stores || {});
    const local = {
        layout: localLayout,
        workspaces: lc.workspaces,
        conversations: lc.conversations,
        files: lc.files,
        total: lc.total,
        bytes: lc.bytes,
        digest: localDigest,
        entitiesDigest: entityListDigest(localEntities),
        readError: localReadError,
    };

    // ── 服务器：现读清单 ──────────────────────────────────────────────
    let manifest = null;
    let manifestError = '';
    try { manifest = await fetchManifest(); } catch (e) { manifestError = (e && e.message) || String(e); }
    const remoteLayout = remoteSyncLayout(manifest);

    let remote = {
        layout: remoteLayout,
        workspaces: 0, conversations: 0, files: 0, total: 0, bytes: 0,
        digest: '', entitiesDigest: '', revision: 0, updatedAt: 0,
        entityIndexAvailable: false, readError: '',
    };
    if (manifest) {
        const list = manifestEntityList(manifest);
        remote.revision = Number(manifest.revision) || 0;
        remote.updatedAt = Number(manifest.updatedAt) || 0;
        remote.digest = String(manifest.digest || '');
        if (list) {
            remote.entityIndexAvailable = true;
            const rc = countEntitiesByKind(list);
            remote.workspaces = rc.workspaces;
            remote.conversations = rc.conversations;
            remote.files = rc.files;
            remote.total = rc.total;
            remote.bytes = rc.bytes;
            remote.entitiesDigest = entityListDigest(list);
        } else {
            // 清单里没有 entities 字段：这份清单缺逐条索引，对不了条目级的账。
            // 这条分支只处理"清单里没有 entries"这种缺索引的情况，不代表任何别的备份形态。
            const chunks = manifest.chunks || {};
            const convs = Object.keys(chunks.conversations || {}).length;
            const files = Object.keys(chunks.files || {}).length;
            remote.conversations = convs;
            remote.files = files;
            remote.total = convs + files;
            remote.note = "清单里没有 entities 字段（缺逐条索引），只能统计分块键数。";
        }
    }
    remote.readError = manifestError;

    // ── 逐类对比 ──────────────────────────────────────────────────────
    const cmp = (label, l, r, unit) => ({ label, local: l, remote: r, unit, same: l === r });
    const compare = [
        cmp('工作区', local.workspaces, remote.workspaces, '个'),
        cmp('会话', local.conversations, remote.conversations, '个'),
        cmp('文件', local.files, remote.files, '个'),
    ];

    // ── 判据 + 结论 ───────────────────────────────────────────────────
    const evidence = [];
    let verdict = 'unknown';
    let verdictText = '';
    let diffDetail = { missing: [], extra: [], differing: [] };

    if (!manifest) {
        verdict = manifestError ? 'unreadable' : 'no-remote';
        if (manifestError) {
            verdictText = '服务器没读到：读清单时报错。**这不能当成"一致"**。';
            evidence.push('读服务器清单失败：' + manifestError);
        } else {
            verdictText = '服务器上现在没有备份（清单不存在）。本机 ' + local.total + ' 条只在本地。';
            evidence.push('服务器清单不存在');
        }
    } else if (!remote.entityIndexAvailable) {
        // 清单里没有逐条索引：对不了条目级的账，就诚实说对不了。
        verdict = 'unknown';
        verdictText = '服务器清单里没有条目索引，无法按条目核对。'
            + '只能统计清单里记的分块键数。要逐条核对，先执行「全部重传到服务器」。';
        evidence.push('服务器清单 kind=' + String(manifest.kind) + '，没有 entities 字段');
        evidence.push('清单里 chunks.conversations=' + remote.conversations + ' 键、chunks.files=' + remote.files + ' 键'
            + '；本机 会话 ' + local.conversations + ' / 文件 ' + local.files);
    } else {
        // 新布局：按条目对账
        //
        // ⚠️ fetchRemoteEntityIndex() 读不到时是**返回 null**（不是抛错），它的语义是
        // "清单里没有可用索引"。而走到这里时 `manifest.entities` 明明是数组 ——
        // 也就是说"索引本来应该在，这次却没读到"。**绝不能**把这种情况当成"服务器 0 条"
        // （那会得出"本机多了 133 条"这种荒唐结论，还会把一次读失败报成内容不一致）。
        let remoteList = null;
        let remoteListError = '';
        try {
            const idx = await fetchRemoteEntityIndex();
            remoteList = idx ? idx.entities : null;
        } catch (e) {
            remoteListError = (e && e.message) || String(e);
        }
        if (!remoteList && !remoteListError) {
            remoteListError = '服务器清单包含 entities 字段，本次未读取到条目。';
        }
        if (remoteListError) {
            verdict = 'unreadable';
            verdictText = '服务器清单存在，条目索引读取失败（' + remoteListError + '）。**这不能当成"一致"**。';
            evidence.push('读服务器条目索引失败：' + remoteListError);
            evidence.push('清单预计包含 ' + (Array.isArray(manifest.entities) ? manifest.entities.length : '?') + ' 条索引；'
                + '本机现有 ' + local.total + ' 条（工作区 ' + local.workspaces + ' / 会话 ' + local.conversations + ' / 文件 ' + local.files + '）'
                + ' —— 这次的数字**没有**跟服务器对上账，别当成通过');
        } else {
            // 身份键统一走 entityKeyOf()：它认"id 优先、为空退回 name"的老清单形状。
            // 直接写 String(e.id) 的话，老清单里 id 缺失的条目会全部变成 "kind|undefined"
            // 并被挤成一条 —— 自检会得出"本机多了 133 条"这种荒唐结论。
            const localKeys = new Set(localEntities.map((e) => entityKeyOf(e)));
            const remoteKeys = new Set(remoteList.map((e) => entityKeyOf(e)));
            const localById = new Map(localEntities.map((e) => [entityKeyOf(e), e]));
            const remoteById = new Map(remoteList.map((e) => [entityKeyOf(e), e]));

            const missing = [];   // 服务器有、本机没有
            const extra = [];     // 本机有、服务器没有
            const differing = []; // 两边都有但 digest 不同
            remoteKeys.forEach((k) => { if (!localKeys.has(k)) missing.push(remoteById.get(k)); });
            localKeys.forEach((k) => { if (!remoteKeys.has(k)) extra.push(localById.get(k)); });
            localKeys.forEach((k) => {
                if (!remoteKeys.has(k)) return;
                const a = localById.get(k), b = remoteById.get(k);
                if (String(a.digest || '') !== String(b.digest || '')) {
                    differing.push({ kind: a.kind, id: a.id, localDigest: a.digest, remoteDigest: b.digest });
                }
            });
            const nameOf = (e) => (e ? e.kind + ':' + e.id : '?');
            const brief = (arr, n = 10) => arr.slice(0, n).map(nameOf).join('、') + (arr.length > n ? ' …共 ' + arr.length + ' 条' : '');

            evidence.push('按类别计数：' + compare.map((c) => c.label + ' ↔ 服务器 ' + c.local + ' ↔ 服务器 ' + c.remote).join('；'));
            evidence.push('条目集合：服务器 ' + remoteList.length + ' 条、本机 ' + localEntities.length + ' 条；'
                + '仅服务器存在 ' + missing.length + ' 条、仅本机存在 ' + extra.length + ' 条、两端都有但内容不同 ' + differing.length + ' 条');
            evidence.push('总指纹（(种类|id|digest) 排序后哈希）：本机 ' + local.entitiesDigest + ' ↔ 服务器 ' + remote.entitiesDigest);
            evidence.push('本机内容指纹（整库，含会话正文）：' + local.digest + '；服务器清单里记的指纹：' + (remote.digest || '(空)'));

            const allSame = missing.length === 0 && extra.length === 0 && differing.length === 0
                && compare.every((c) => c.same)
                && local.entitiesDigest === remote.entitiesDigest;
            if (allSame) {
                verdict = 'ok';
                verdictText = '一致：本机 ' + local.total + ' 条 ↔ 服务器 ' + remote.total + ' 条，内容指纹相同。';
            } else {
                verdict = 'mismatch';
                const parts = [];
                if (local.total === 0 && remote.total > 0) parts.push('本机没有条目；服务器有 ' + remote.total + ' 条');
                if (missing.length) parts.push('仅服务器存在 ' + missing.length + ' 条（' + brief(missing) + '）');
                if (extra.length) parts.push('仅本机存在 ' + extra.length + ' 条（' + brief(extra) + '）');
                if (differing.length) parts.push('两端都有但内容不同 ' + differing.length + ' 条（' + differing.slice(0, 10).map(nameOf).join('、') + '）');
                const countMismatch = compare.filter((c) => !c.same);
                if (countMismatch.length) parts.push('计数不一致：' + countMismatch.map((c) => c.label + ' 本机 ' + c.local + ' ↔ 服务器 ' + c.remote).join('；'));
                verdictText = '**不一致**：' + parts.join('；') + '。';
            }
            diffDetail = {
                missing: missing.slice(0, 50).map(nameOf),
                extra: extra.slice(0, 50).map(nameOf),
                differing: differing.slice(0, 50).map((d) => d.kind + ':' + d.id),
            };
        }
    }

    // 证据收口：把布局和"数是从哪来的"写清楚，让人看得出是拿什么核出来的
    evidence.push('本机布局：' + localLayout.text + '；服务器布局：' + remoteLayout.text);
    evidence.push('本机依据：工作区、会话、文件记录及逐条指纹；服务器依据：本次读取的服务器清单' + (manifest ? '（revision ' + remote.revision + '）' : ''));
    if (remote.entityIndexAvailable) evidence.push('服务器新版条目字符数合计 ' + remote.bytes + '（清单里每条 size 相加；size = 该实体 JSON 的字符串长度，不是字节数）');
    if (local.readError) evidence.push('读取本机数据失败：' + local.readError);

    const report = {
        at,
        verdict,
        verdictText,
        evidence,
        compare,
        local,
        remote: { ...remote, _list: undefined },
        diff: diffDetail,
    };

    setSyncStatus(verdict === 'ok' ? 'ok' : (verdict === 'mismatch' || verdict === 'unreadable' ? 'err' : 'idle'),
        '自检：' + verdictText.replace(/\*\*/g, ''));
    OFAI.lastSelfCheck = report;
    return report;
}

// ── session floor-level merge ───────────────────────────────────────────
// 纯合并逻辑在 ./merge-session.js（不依赖任何模块，可单独测试）。
// 这里只负责三件事：什么时候调用合并、合并结果怎么落库、合并不了怎么备份。
//
// 为什么 applyPackToStores 里用 globalThis.OFAI_SESSION_MERGE 而不是直接调 mergeConvHistory：
// probe_merge.mjs（既有测试，必须保持全绿）是把 account-sync.js 里的函数按名字抽出来塞进
// AsyncFunction 跑的，只喂了固定几个依赖（OFAI / dumpAllStores / replaceAllStores /
// withPersistMute / saveSettings / perfStart / addLog），import 语句不会被抽走。
// 被抽取的函数若引用同模块的 import 名，会解析成 TDZ 绑定直接抛错；若引用排在它后面的顶层
// helper，也解析不到。globalThis 在浏览器和测试台里都可用，于是两边走的是同一条代码路径，
// 且合并能力缺失时能安全退化成"取较新"（不猜）。
//
// 按 id 合并两个实体列表：同一 id 取 updatedAt 较新的一方，
// 各自独有的实体都保留。不做字段级合并（那需要 CRDT），
// 但能保证"不因为一端较新就整体丢掉另一端的实体"。
// resolveSameId 是一个可选的"同一 id 处理钩子"：调用方可以在这里做字段级合并
// （例如会话的 convHistory 楼层级合并），返回自己算出来的记录；
// 不传、或返回 null，就退回原来的"取较新"。
