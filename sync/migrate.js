// 把旧格式实体整体迁移到按需索引（一次性运维动作）。从 sync/sync.js 拆出。
import { MAX_CONCURRENT_ENTITIES, ST, accountSyncEnabled, getClientId, localClock, packDigestFromStores, setSyncStatus, tombstoneStateSafe } from './base.js';
import { dumpAllStores, saveSettings } from '../src/persist.js';
import { addLog } from '../ui/log.js';
import { localEntityIndex } from './auto.js';
import { OFAI } from '../src/state.js';
import { buildManifest, pushTombstones, storesFingerprint } from './wire.js';
import { entityJsonFromStoreAsync, runLimited, uploadEntityFile } from './apply.js';
import { fetchRemoteEntityIndex, fetchManifest, pushManifest, rememberManifestSeen, pushRevProbe } from './sync.js';

export async function forceEntityMigration({ onProgress } = {}) {
    if (!accountSyncEnabled()) {
        return { ok: false, error: '开启「备份到当前酒馆账号」后再重传。' };
    }
    const report = (n, total, what) => {
        setSyncStatus('push', what + '（' + n + '/' + total + '）');
        if (typeof onProgress === 'function') { try { onProgress(n, total); } catch { /* 进度回调出错不影响迁移 */ } }
    };

    setSyncStatus('push', '正在读取本机数据…');
    const stores = await dumpAllStores();
    // 这次是"本机每一条实体都传一遍"，所以**必须**先把占位记录摘出去：
    // 它们的正文还没取回来，传上去就是拿空正文覆盖服务器上那份真的（任务书失败模式 B）。
    // 摘掉之后**如实告诉用户**有几条没传 —— 宁可少传，也不许用空内容顶掉真内容。
    const phCount = ((stores.conversations || []).filter((c) => c && c.bodyMissing === true).length)
        + ((stores.files || []).filter((f) => f && f.bodyMissing === true).length)
        + ((stores.workspaces || []).filter((w) => w && w.bodyMissing === true).length);
    if (phCount) {
        addLog('一次性迁移：有 ' + phCount + ' 条正文未下载，已跳过上传',
            '这些条目在本机只有索引。 '
            + '逐条打开并下载正文后，可再次执行「全部重传到服务器」。');
    }
    // 读远端现状：只要 revision（保证单调递增）和远端有没有索引。
    // 这里**故意不**因为"读到一半失败"就中止 —— 用户要的就是覆盖，
    // 但失败要如实记在结果里，不能装作远端是空的。
    //
    // ⚠️ 这一步**必须在 localEntityIndex 之前**：下面要用远端清单里已经记着的路径
    // （大对话是 `.json.gz`，重算回 `.json` 会让清单指向一个不存在的文件）。
    let remoteIndex = null;
    let remoteManifest = null;
    let remoteError = '';
    try {
        remoteIndex = await fetchRemoteEntityIndex();
        remoteManifest = remoteIndex ? remoteIndex.manifest : await fetchManifest();
    } catch (e) { remoteError = (e && e.message) || String(e); }

    const localEntities = (await localEntityIndex(stores, {
        withFileBodies: false,
        remoteEntities: (remoteIndex && remoteIndex.entities) || (remoteManifest && remoteManifest.entities) || null,
    }))
        .filter((e) => !(e && e.bodyMissing === true));
    report(0, localEntities.length, '正在写入全部条目');
    const remoteRev = Math.max(
        Number(remoteManifest && remoteManifest.revision) || 0,
    );
    const localRev = Number(OFAI.settings.accountSyncRevision) || 0;
    const nextRevision = Math.max(localRev, remoteRev) + 1;

    // 并发保护：读本机数据是异步的，这期间别的客户端可能刚好写进来。
    // 检测到了只警告，不中止（用户要覆盖），但必须让他在日志里看到。
    let movedDuringRead = false;
    try {
        const recheck = await fetchRemoteEntityIndex();
        if (recheck) {
            const rev2 = Number(recheck.manifest.revision) || 0;
            if (rev2 > (Number(remoteManifest && remoteManifest.revision) || 0) && rev2 !== remoteRev) movedDuringRead = true;
        }
    } catch { /* 复查失败就算了：这是尽力而为的保护 */ }

    const tombMig = tombstoneStateSafe();
    const manifestPack = {
        revision: nextRevision,
        updatedAt: Math.max(Date.now(), localClock(stores || {})),
        clientId: getClientId(),
        lastWorkspaceId: OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId || '',
        lastConversationId: OFAI.currentConversationId || OFAI.settings.lastConversationId || '',
        digest: packDigestFromStores(stores || {}),
        // 墓碑汇总跟着清单走（计划 §4）：迁移不碰墓碑文件，但清单里这个汇总**不能退化成 0**，
        // 否则对端判"没有新的删除"而跳过拉取。
        tombstoneSeq: Math.max(tombMig.seq, Number(remoteManifest && remoteManifest.tombstoneSeq) || 0),
        tombstoneCount: tombMig.count,
    };
    const manifest = await buildManifest(manifestPack, localEntities);

    const overrideNote = '强制覆盖：本次重传不检查本机是否缺少服务器条目。'
        + '本机内容将替换其他设备上传的服务器备份。'
        + (remoteIndex ? ('迁移前远端索引 ' + (remoteIndex.entities.length) + ' 条实体、revision ' + (Number(remoteManifest.revision) || 0)) : '重传前服务器无新版索引')
    addLog('账号同步：开始强制重传（旧版迁移）', overrideNote);
    if (remoteError) addLog('账号同步：读取服务器信息失败，继续强制重传', remoteError);
    if (movedDuringRead) addLog('账号同步：重传期间服务器 revision 已变更', '可能有其他设备正在上传；本次仍按本机内容覆盖。');

    // 全量上传（不跟远端比 digest）。
    // 每条的退避预算按"这一轮到现在为止见没见过 409"来定（理由与 pushAccountPack 同一处）：
    // 见过之后压成 0，否则一次迁移里每一条都要各等 30 秒。
    let uploaded = 0;
    let uploadedBytes = 0;
    let uploadedRawBytes = 0;
    let compressedCount = 0;
    const failed = [];
    const migSyncSeenAt = ST.syncInProgressSeenAt;
    const results = await runLimited(localEntities, MAX_CONCURRENT_ENTITIES, async (e) => {
        const body = await entityJsonFromStoreAsync(e, stores);
        const up = await uploadEntityFile(e.path, body, ST.syncInProgressSeenAt > migSyncSeenAt ? { budgetMs: 0 } : {});
        // 同 pushAccountPack：压缩过的正文名字变了，必须写回实体（清单里那条 path 就是它）。
        e.path = up.name;
        return up;
    }, (done, total) => report(done, total, '正在写入全部条目'));
    results.forEach((r, i) => {
        if (r && r.ok) {
            uploaded++;
            uploadedBytes += r.value.bytes;
            uploadedRawBytes += r.value.rawBytes;
            if (r.value.compressed) compressedCount++;
        } else {
            failed.push((localEntities[i] && localEntities[i].path) + '：' + ((r && r.error && r.error.message) || (r && r.error) || '未知错误'));
        }
    });

    let manifestUrl = null;
    if (!failed.length) {
        report(localEntities.length, localEntities.length, '正在写索引');
        manifestUrl = await pushManifest(manifest);
    }

    // 记账：迁完之后本机就是"这份内容我有了"，别让下一轮聚焦再整份拉一遍。
    if (!failed.length && manifestUrl) {
        ST.lastPushedAt = manifestPack.updatedAt;
        ST.lastPushedRev = manifestPack.revision;
        ST.lastPushedStoresFingerprint = storesFingerprint(stores);
        ST.lastAppliedDigest = manifestPack.digest || ST.lastAppliedDigest;
        OFAI.settings.accountSyncRevision = manifestPack.revision;
        OFAI.settings.accountSyncUpdatedAt = manifestPack.updatedAt;
        OFAI.settings.accountSyncDigest = manifestPack.digest || '';
        OFAI.settings.accountSyncManifestUrl = manifestUrl;
        if (!OFAI.settings.accountSyncUrl || /ofai-account-sync\.json$/.test(String(OFAI.settings.accountSyncUrl))) {
            OFAI.settings.accountSyncUrl = manifestUrl;
        }
        saveSettings();
        // 和 pushAccountPack 一样：清单写成功之后再写探针（顺序反了会造出
        // "探针指向一份还不存在的清单"的窗口）。
        rememberManifestSeen(manifest);
        try { await pushRevProbe(localEntities); } catch { /* 探针写不上 = 退化成"下次老实读清单" */ }
        // 墓碑文件也要跟上：迁移是"本机覆盖远端"，本机那些删除记录必须一起生效，
        // 否则对端会把本机删掉的东西当成"服务器上还有"而重新拉回来。
        try { await pushTombstones(Number(remoteManifest && remoteManifest.tombstoneSeq) || 0); }
        catch { /* 写不上 = 下一轮普通推送再写（本机删除已经生效） */ }
        setSyncStatus('ok', '重传完成：' + uploaded + ' 个条目已上传'
            + (compressedCount > 0 ? ('（' + compressedCount + ' 条压缩后上传，实际传 '
                + Math.round(uploadedBytes / 1024) + ' KB / 正文 ' + Math.round(uploadedRawBytes / 1024) + ' KB）') : ''));
    } else {
        setSyncStatus('err', '重传失败： ' + failed.length + ' 个条目未上传，清单未写入。再次执行「全部重传到服务器」。');
    }

    return {
        ok: !failed.length && !!manifestUrl,
        uploaded,
        uploadedBytes,
        uploadedRawBytes,
        compressed: compressedCount,
        entities: localEntities.length,
        failed: failed.length,
        failedNames: failed.slice(0, 5),
        revision: manifestPack.revision,
        manifestUrl: manifestUrl || '',
        overrideRemote: true,
        remoteHadIndex: !!remoteIndex,
        remoteEntities: remoteIndex ? remoteIndex.entities.length : 0,
        remoteReadError: remoteError,
        movedDuringRead,
    };
}
