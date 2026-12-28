// 未知实体文件的垃圾回收（默认关闭）。
// 从 sync/sync.js 拆出来：判据、风险、停用理由都在这一份里，不和推送逻辑混在一起。
import { addLog } from '../ui/log.js';
import { backupServerPath, deleteRemoteFile } from './auto.js';
import { fetchRemoteEntityIndex } from './sync.js';

export const ENTITY_GC_KEY = 'ofai-entity-gc-paths';
export async function pruneOrphanEntities() {
    const out = { ok: false, removed: 0, pending: 0, tracked: 0, first: false };
    /* ⚠️ 自动清理已停用（2026-12-03）。
     * 它的判据是"本机 localStorage 里上一轮的清单快照"对比"服务端当前清单"，
     * 凡是"上次有、这次没有"的实体文件就**物理删除**。而清单是整体重写的：
     * 只要有一次推送写得不全（写坏了、被旧设备覆盖、或手工修索引），
     * 下一轮别的设备一跑 GC 就会把正文真删掉 —— 现场 6.5 MB 的一条会话就是这么没的。
     * 垃圾回收不是不能做，但它得建立在一个**可信的**基准上（服务端单调递增的已删列表），
     * 而不是某台设备的本地快照。想手工跑：把 globalThis.__ofaiAllowPrune 置 true。 */
    if (globalThis.__ofaiAllowPrune !== true) {
        return { ...out, ok: false, skipped: true, reason: 'auto-prune-disabled' };
    }
    try {
        const idx = await fetchRemoteEntityIndex();
        if (!idx || !Array.isArray(idx.entities)) return out;
        const now = new Set();
        (idx.entities || []).forEach((e) => {
            if (!e) return;
            if (e.path) now.add(String(e.path));
            if (Array.isArray(e.chunks)) e.chunks.forEach((c) => { if (c) now.add(String(c)); });
        });
        let prev = [];
        try { prev = JSON.parse(globalThis.localStorage.getItem(ENTITY_GC_KEY) || '[]'); } catch { prev = []; }
        if (!Array.isArray(prev)) prev = [];
        if (!prev.length) {
            try { globalThis.localStorage.setItem(ENTITY_GC_KEY, JSON.stringify([...now])); } catch { /* 存不了就永远首次 */ }
            return { ...out, ok: true, first: true, tracked: now.size };
        }
        const orphans = prev.filter((p) => !now.has(p) && String(p).startsWith('ofai-acct-'));
        // 一轮最多删 300 个：万一基准出了问题，损失有上界；剩下的下一轮继续。
        const batch = orphans.slice(0, 300);
        for (const p of batch) {
            try {
                // eslint-disable-next-line no-await-in-loop
                // path 要跟别处一样经 backupServerPath 转成 user/files/xxx：
                // 直接传裸文件名，服务端返回 400，一个都删不掉（实测 removed=0）。
                const r = await deleteRemoteFile(backupServerPath('/files/' + p, p));
                if (r && (r.ok || r.status === 404)) out.removed += 1;
            } catch { /* 单个失败不影响其余 */ }
        }
        try { globalThis.localStorage.setItem(ENTITY_GC_KEY, JSON.stringify([...now])); } catch { /* 忽略 */ }
        out.ok = true;
        out.pending = Math.max(0, orphans.length - out.removed);
        out.tracked = now.size;
        if (out.removed) addLog('账号同步：清理了 ' + out.removed + ' 个历史实体文件');
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiGcReport = out;
        return out;
    } catch { return out; }
}
