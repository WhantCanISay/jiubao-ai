/**
 * 压缩的**表层投影** —— 照 DSH（`@deepseek-ai/dsh-compaction`）的做法：
 *
 *   · DSH 里压缩只改「表层（surface）」，也就是**发给模型的那份消息**；
 *     原始事件仍然留在会话日志里，所以「回放会话能确定性地重现同一份压缩后的对话」，
 *     也能随时把被压的一段拿回来。
 *   · 我们这边对应两份东西：
 *       正文   OFAI.convHistory      —— 会话日志，**只追加，压缩永不删它**
 *       装饰   OFAI.compactions[]    —— 压缩表：{ id, startMid, endMid, spanCount, summary, at }
 *     发给模型时用 projectHistory() 把 [startMid … endMid] 换成一条检查点消息。
 *
 * 这一层就是"压缩不再烧掉历史"的全部机关：正文里楼层还在，只是**模型看不到**，用户看得到。
 *
 * 关于 DSH 的原文对照（一字不改地抄了这两段）：
 *   COMPACT_PREAMBLE   = dsh-compaction-basic/lib/index.js 的 CHECKPOINT_PREAMBLE
 *   SUMMARY_OPEN/CLOSE = 同文件的 SUMMARY_OPEN_TAG / SUMMARY_CLOSE_TAG
 */

/** 检查点前导（与 DSH `CHECKPOINT_PREAMBLE` 逐字一致）。 */
export const COMPACT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.';

export const SUMMARY_OPEN_TAG = '<compacted-summary>';
export const SUMMARY_CLOSE_TAG = '</compacted-summary>';

/** 一条压缩记录归一化；不合法（缺 mid / 缺摘要）就丢掉，不留半截记录。 */
function normalizeOne(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const startMid = String(raw.startMid || '');
    const endMid = String(raw.endMid || '');
    const summary = String(raw.summary || '').trim();
    if (!startMid || !endMid || !summary) return null;
    return {
        id: String(raw.id || ('cp_' + endMid)),
        startMid,
        endMid,
        spanCount: Math.max(0, parseInt(raw.spanCount, 10) || 0),
        spanTokens: Math.max(0, parseInt(raw.spanTokens, 10) || 0),
        summary,
        at: Number(raw.at) || 0,
    };
}

export function normalizeCompactions(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
        const one = normalizeOne(item);
        if (!one) continue;
        const key = one.startMid + '\u0000' + one.endMid;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(one);
    }
    return out;
}

/** 检查点消息：正文 = 前导 + <compacted-summary> 包住摘要（与 DSH 落盘形状一致）。 */
export function checkpointMessage(rec) {
    const summary = String(rec && rec.summary ? rec.summary : '').trim();
    return {
        mid: 'm_cp_' + String((rec && rec.id) || '0'),
        role: 'user',
        kind: 'checkpoint',
        hidden: false,
        content: COMPACT_PREAMBLE + '\n\n' + SUMMARY_OPEN_TAG + '\n' + summary + '\n' + SUMMARY_CLOSE_TAG,
        summary,
        spanCount: Number(rec && rec.spanCount) || 0,
        spanTokens: Number(rec && rec.spanTokens) || 0,
        scope: 'main',
        at: Number(rec && rec.at) || 0,
        projected: true,
    };
}

/**
 * 正文 + 压缩表 → 发给模型的那份消息。
 *
 * 覆盖不到的压缩记录（startMid/endMid 不在正文里，例如从别处合并来的旧记录）直接跳过 ——
 * 跳过等于"这一段没被压"，宁可多发一点，也不会把还在的内容藏掉。
 */
export function projectHistory(history, compactions) {
    const list = Array.isArray(history) ? history : [];
    const 表 = normalizeCompactions(compactions);
    if (!表.length || !list.length) return list;
    const 位置 = new Map();
    list.forEach((m, i) => {
        if (m && m.mid) 位置.set(String(m.mid), i);
    });
    const 段 = [];
    for (const rec of 表) {
        const a = 位置.get(rec.startMid);
        const b = 位置.get(rec.endMid);
        if (a == null || b == null || b < a) continue;
        段.push({ a, b, rec });
    }
    if (!段.length) return list;
    段.sort((x, y) => x.a - y.a);
    const out = [];
    let i = 0;
    for (const s of 段) {
        if (s.a < i) continue; // 重叠的旧记录：保留靠前那条，后来的忽略
        for (let k = i; k < s.a; k++) out.push(list[k]);
        out.push(checkpointMessage(s.rec));
        i = s.b + 1;
    }
    for (let k = i; k < list.length; k++) out.push(list[k]);
    return out;
}

/** 加一条压缩记录（同段已有就替换，重叠的旧记录丢掉）。 */
export function addCompaction(compactions, rec) {
    const one = normalizeOne(rec);
    const list = normalizeCompactions(compactions);
    if (!one) return list;
    const 位置 = new Map();
    list.forEach((c, i) => {
        位置.set(c.startMid, i);
    });
    // 同起点=同一段被重压：替换成新的（新的摘要更全）。
    const kept = list.filter((c) => c.startMid !== one.startMid);
    kept.push(one);
    return kept;
}

/** 撤掉一条压缩（「展开原文」用）：正文本来就没动，删掉记录即恢复。 */
export function dropCompaction(compactions, id) {
    const key = String(id || '');
    return normalizeCompactions(compactions).filter((c) => c.id !== key);
}

/**
 * 渲染用的视图索引：哪些楼层被遮住了（covers）、每个被压段的起点是哪条记录（starts）。
 *
 * 一条 memo：历史数组和压缩表都没变（同一对象、同一长度）就直接返回上次的。
 * 对话区每帧都会按楼层问一次"这条被压了吗"，不缓存就是 O(楼层 × 压缩条数)。
 */
let 视图memo = { hist: null, histLen: -1, comp: null, compLen: -1, view: null };

export function compactionView(history, compactions) {
    const hist = Array.isArray(history) ? history : [];
    const comp = normalizeCompactions(compactions);
    if (视图memo.hist === hist && 视图memo.histLen === hist.length
        && 视图memo.comp === compactions && 视图memo.compLen === comp.length && 视图memo.view) {
        return 视图memo.view;
    }
    const 位置 = new Map();
    hist.forEach((m, i) => { if (m && m.mid) 位置.set(String(m.mid), i); });
    const covers = new Set();
    const starts = new Map();
    for (const rec of comp) {
        const a = 位置.get(rec.startMid);
        const b = 位置.get(rec.endMid);
        if (a == null || b == null || b < a) continue;
        starts.set(rec.startMid, rec);
        for (let i = a; i <= b; i++) {
            const m = hist[i];
            if (m && m.mid) covers.add(String(m.mid));
        }
    }
    const view = { covers, starts };
    视图memo = { hist, histLen: hist.length, comp: compactions, compLen: comp.length, view };
    return view;
}

/**
 * 两端的压缩表合并：取并集（按 startMid 去重，保留 at 较新的那份），
 * 再按合并后的正文剪掉对不上的记录。
 */
export function mergeCompactions(localList, remoteList, mergedHistory) {
    const 本 = normalizeCompactions(localList);
    const 远 = normalizeCompactions(remoteList);
    const 表 = new Map();
    for (const c of [...本, ...远]) {
        const old = 表.get(c.startMid);
        if (!old || (Number(c.at) || 0) >= (Number(old.at) || 0)) 表.set(c.startMid, c);
    }
    const 正文 = Array.isArray(mergedHistory) ? mergedHistory : null;
    let out = [...表.values()];
    if (正文) {
        const mids = new Set();
        正文.forEach((m) => { if (m && m.mid) mids.add(String(m.mid)); });
        out = out.filter((c) => mids.has(c.startMid) && mids.has(c.endMid));
    }
    return out.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
}
