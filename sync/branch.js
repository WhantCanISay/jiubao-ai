// 冲突分支落盘：两边都改过时把本机那份另存成新会话，别丢。从 sync/sync.js 拆出。
import { getConversation } from '../src/persist.js';
import { addLog } from '../ui/log.js';
import { chainOfEntry } from './chain.js';
import { OFAI } from '../src/state.js';
import { hashOne } from './wire.js';
import { entityJson } from './auto.js';
import { uploadEntityFile } from './apply.js';
import { pushAccountPack } from './sync.js';
import { putConversation } from '../src/persist.js';

/**
 * 把本机这一份**拆成一条新的会话**。
 *
 * 定位（用户口径，两句一起看）：
 *   ① "开了服务器漫游，服务器文件就是唯一真源，本机只是加载加速的缓存，优先级永远低一等"
 *      → 同一个 id 上，服务器那份说了算，本机这份永远不许盖上去；
 *   ② "双方用了同一会话、产生了两个分支且都必须保留时，两个分支作为两个**独立的会话**
 *      上传到服务器"
 *      → 真分叉（两边都改过、谁覆盖谁都会丢用户的字）时不是"藏在本机"，而是**拆成两条会话、
 *        都活在服务器上**：原 id 保留服务器那一版，本机这一版换一个新 id 独立上传。
 *
 * 所以这条"分支"是最后的兜底手段，不是日常路径：日常就是服务器那份为准，
 * 只有真分叉（链在第 k 条就对不上）才会走到这里。
 */
export async function preserveConversationBranch(id, why) {
    try {
        const rec = await getConversation(id);
        if (!rec || !rec.session) return '';
        /* ── 同一条会话、同一份本机内容只留档一次（2026-12-08 实测）──────────────────
         * 一条会话会同时被两条推送路径看到：`pushEntityNow`（生成/编辑后的增量回写）和
         * `pushAccountPack`（整包）。两条路各自判"两边都改过"，就各拆一条分支 ——
         * 实测一轮下来服务器上出现两条内容一模一样的「（分支 …）」。
         * 去重表放在这里（而不是各调用点各存一份）：键是 `会话 id | 本机这份正文的摘要`，
         * 两条路看到的本机内容必然相同，所以第二次调用会拿回第一次那条分支的 id，
         * 既不会重复拆分，也不会让调用方以为"没有分支"而继续覆盖原会话。
         * 存在 localStorage 里：刷新页面之后仍然有效。 */
        const 去重键 = 'ofai_branch_dedupe_v2';
        let 去过 = null;
        try { 去过 = JSON.parse(localStorage.getItem(去重键) || '{}'); } catch { 去过 = null; }
        if (!去过 || typeof 去过 !== 'object') 去过 = {};
        const 本机摘要 = hashOne(entityJson('conversation', rec));
        const dk = String(id) + '|' + 本机摘要;
        if (去过[dk]) {
            try { globalThis.__ofaiBranchDup = { at: Date.now(), from: String(id), 已有: 去过[dk] }; } catch { /* ignore */ }
            return String(去过[dk]);
        }
        const stamp = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const tag = pad(stamp.getMonth() + 1) + '-' + pad(stamp.getDate()) + ' ' + pad(stamp.getHours()) + ':' + pad(stamp.getMinutes());
        // 深拷贝：下面要改 id/title，不能动到调用方手上那份对象（它马上还要被远端正文覆盖）。
        const copy = JSON.parse(JSON.stringify(rec));
        copy.id = 'cv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        copy.title = (rec.title || '会话') + '（分支 ' + tag + (why ? '·' + why : '') + '）';
        copy.createdAt = Number(rec.createdAt) || Date.now();
        copy.updatedAt = Date.now();
        // 诊断用（不进 digest）：这条分支是从哪条会话、因为什么拆出来的
        copy.branchOf = String(id);
        copy.branchWhy = String(why || '');
        await putConversation(copy);
        try { 去过[dk] = copy.id; localStorage.setItem(去重键, JSON.stringify(去过)); } catch { /* 存不下就少去重一次 */ }
        try { globalThis.__ofaiLastBranch = { at: Date.now(), from: String(id), id: copy.id, 条数: (copy.session.convHistory || []).length }; } catch { /* ignore */ }
        return copy.id;
    } catch (e) {
        // 诊断口：分支没落盘时，"为什么"要能从外面看到（回归脚本读 __ofaiBranchErr）
        try { globalThis.__ofaiBranchErr = String((e && (e.stack || e.message)) || e).slice(0, 400); } catch { /* ignore */ }
        addLog('另存本机会话分支失败', (e && e.message) || String(e));
        return '';
    }
}

/**
 * **增量回写一条**：只传变化的那一条实体 + 它所在的那一片索引 + 根。
 *
 * 为什么要它（用户口径：打开"服务端漫游"之后，每次生成内容都该增量回写）：
 * 原来每次触发都是 `pushAccountPack()` —— 整库过一遍（指纹、索引、应用各一趟，
 * 真机 175 MB 库实测单次 671 ms + 一次 MajorGC，峰值 2.7 GB）。生成一轮就推一次，
 * 手机上根本撑不住，于是实际表现成"推不动 / 推一半 / 干脆不推"。
 * 这条路只碰一条：算摘要（脏的那条才读正文）→ 传正文（压缩、按需分块）→ 写它那一片 → 写根。
 *
 * 冲突（"历史文件的哈希校验失败"）时不硬覆盖：
 *   本机记的上次同步摘要 base 与远端现在的摘要对不上 = 这条被别的设备改过。
 *   此时**不做增量覆盖**，而是把本机这一份另存成一条分支（新 id）→ 分支**分块全量上传** →
 *   更新索引 → 再按服务端最新索引回拉一次。原 id 的内容仍归服务器，用户那份也没丢。
 *
 * 返回：{ok, action:'uploaded'|'branched'|'unchanged', bytes, chunks, branchId}
 */
// ── 会话正文的**消息级增量** ────────────────────────────────────────────────
// 传输单位本来是"整条会话"：一条 12.6 MB 的会话说一句就要上行 ~2.9 MB。
// 这里把它拆成"基准正文 + 追加块"：
//   · 基准正文 = 上一次整份传上去的那份，永远可独立读出（服务器上任何时刻都能重建）；
//   · 追加块   = 只装新增的那几条消息 + 变了的元数据，几十 KB；
//   · 攒到 MAX_DELTAS 块就整份重传一次（收口），deltas 随之清空。
// 不变量：块只是追加。读的时候基准 + 依次拼接；块读不到就抛错，绝不静默少几条消息。
const MAX_DELTAS = 24;

/**
 * 把"新增的那几条 + 变了的元数据"打成增量块传上去。
 * @returns {Promise<null|{block:{p:string,from:number,to:number,d:string}, bytes:number, updatedAt:number}>}
 *          null = 这次不适合增量（没有基准正文 / 没有真正新增 / 块攒够了）→ 调用方整份传。
 */
export async function uploadConvDelta(id, rec, remoteEntry) {
    // 增量为什么没走：诊断口（回归脚本读 __ofaiDeltaWhy，别靠猜）
    const 不走 = (why) => { try { globalThis.__ofaiDeltaWhy = why; } catch { /* ignore */ } return null; };
    if (!remoteEntry || !remoteEntry.path || !remoteEntry.digest) return 不走('no-remote-entry');
    const existing = Array.isArray(remoteEntry.deltas) ? remoteEntry.deltas : [];
    if (existing.length >= MAX_DELTAS) return 不走('too-many-deltas');
    const hist = (rec && rec.session && Array.isArray(rec.session.convHistory)) ? rec.session.convHistory : null;
    if (!hist) return 不走('no-history');
    const prevLen = Number(remoteEntry.chainLen) || (chainOfEntry(remoteEntry) || []).length || 0;
    if (hist.length <= prevLen) return 不走('no-new-msgs:' + hist.length + '<=' + prevLen);
    const msgs = hist.slice(prevLen);
    const patch = {};
    for (const [kk, vv] of Object.entries(rec)) if (kk !== 'session') patch[kk] = vv;
    const sessPatch = {};
    for (const [kk, vv] of Object.entries(rec.session || {})) {
        if (kk === 'convHistory') continue;
        sessPatch[kk] = vv;
    }
    let sessOk = true;
    try { if (JSON.stringify(sessPatch).length > 65536) sessOk = false; } catch { sessOk = false; }
    const json = JSON.stringify({
        magic: 'OFAI', v: 1, kind: 'conv-delta', id,
        base: String(remoteEntry.digest || ''),
        from: prevLen, to: hist.length,
        patch, sessPatch: sessOk ? sessPatch : undefined,
        msgs,
    });
    const name = 'ofai-delta-' + String(id) + '-' + String(remoteEntry.digest || '').slice(0, 12)
        + '-' + prevLen + '-' + hist.length + '-' + hashOne(json).slice(0, 8) + '.json';
    const up = await uploadEntityFile(name, json, {});
    return {
        block: { p: String(up.name), from: prevLen, to: hist.length, d: hashOne(json), base: String(remoteEntry.digest || '') },
        bytes: Number(up.bytes) || json.length,
        updatedAt: Number(rec.updatedAt) || Date.now(),
    };
}

/** 读侧：基准正文 + 依次拼上增量块。任何一块读不到就抛（宁可报错，也不写一份少几条的正文回去）。 */
export async function mergeDeltaBodies(baseText, entry, fetchPart) {
    const rec = JSON.parse(baseText);
    if (!rec || typeof rec !== 'object') return baseText;
    rec.session = (rec.session && typeof rec.session === 'object') ? rec.session : {};
    const hist = Array.isArray(rec.session.convHistory) ? rec.session.convHistory : [];
    const seen = new Set();
    for (const d of entry.deltas || []) {
        if (!d || !d.p || seen.has(String(d.p))) continue;
        seen.add(String(d.p));
        // 块里记的 base 必须和索引当前基准一致，否则说明服务器那份整份正文被别人换过，
        // 这些块是挂在旧基准上的，拼上去就是错的 —— 直接跳过（少了消息会被链校验抓到）。
        if (d.base && String(d.base) !== String(entry.digest || '')) continue;
        const dj = JSON.parse(await fetchPart(String(d.p)));
        if (dj && dj.patch && typeof dj.patch === 'object') Object.assign(rec, dj.patch);
        if (dj && dj.sessPatch && typeof dj.sessPatch === 'object') Object.assign(rec.session, dj.sessPatch);
        if (dj && Array.isArray(dj.msgs)) hist.push(...dj.msgs);
    }
    rec.session.convHistory = hist;
    return JSON.stringify(rec);
}

// 上一次**我们**把这条实体传成什么样（整份或增量块之后都记）。
// 索引缓存有 60 秒 TTL：刚建出来的会话在缓存里查不到，若把"查不到"当成"远端没有"，
// 之后每次回写都会整份重传 —— 增量判定（链/基准摘要/块）全废。
// 这里留一份自己刚写上去的东西当兜底；块本身还带 base，读侧会校验，陈旧也安全。
export const LAST_UPLOADED = new Map();
