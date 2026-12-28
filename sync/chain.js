/**
 * 会话的**增量哈希链**。
 *
 * 一句话：一条会话里每多一条消息，就多一个哈希；第 i 个哈希 = sha1(第 i-1 个哈希 + 第 i 条消息)。
 * 这条链跟着索引一起走（每条约 16 字节），所以"服务器和本机到底哪里不一样"**不用下正文就能算**：
 * 从头一个个比，第一个不同的位置就是分歧点。
 *
 * 为什么要它：
 *   · 只比"整条摘要"只能知道"不一样"，不知道"哪里不一样"——于是只能整条覆盖或整条放弃；
 *   · 有了链就能分清两种情况：
 *       ① 一边是另一边**后面接了几条**（append）→ 这只是增量，接上就行，不需要分支；
 *       ② 中间某一条被改/被删/换了位置（diverge）→ 聊天记录已经不连贯了，只能分支，不能硬拼。
 *
 * 代价：算链要对每条消息做一次哈希。所以带缓存 —— 记录没变就直接返回上一次那条链，
 * 变了但只是"尾巴变长、开头还对得上"就只算新增那几条（每次生成通常只多 1-2 条）。
 */

import { hashOne } from './wire.js';

const cache = new Map();          // convId → { stamp, len, first, tail, chain }
const CHAIN_VERSION = 1;          // 改算法就 +1：老索引里那串数直接作废（当"没有链"处理）

/** 一条消息的稳定指纹：谁说的 + 时间 + 长度 + 正文摘要（正文改一个字，这里就变）。 */
export function messageKey(m) {
    if (!m) return '0||0|';
    const role = m.is_user ? 'u' : 'a';
    const text = String(m.mes == null ? '' : m.mes);
    // 短消息全文参与哈希；超长消息只取首尾各 512 字 —— 再长的正文，
    // 首尾都改到相同概率极低，而整段做哈希会让"每步回写"每次都多跑一遍长字符串。
    const sample = text.length <= 1024 ? text : (text.slice(0, 512) + '\u0000' + text.slice(-512));
    return role + '|' + (Number(m.send_date) || 0) + '|' + text.length + '|' + String(hashOne(sample) || '').slice(0, 16);
}

function listOf(rec) {
    const h = rec && rec.session && rec.session.convHistory;
    return Array.isArray(h) ? h : [];
}

/**
 * 算一条会话的链。
 * @param {object} rec 会话记录（要有 id + session.convHistory）
 * @returns {string[]} 每步一个 16 位十六进制
 */
export function chainOfRecord(rec) {
    const list = listOf(rec);
    const id = rec && rec.id != null ? String(rec.id) : '';
    const stamp = String((rec && rec.updatedAt) || '') + ':' + list.length;
    const prev = id ? cache.get(id) : null;
    if (prev && prev.version === CHAIN_VERSION && prev.stamp === stamp) return prev.chain;

    const keys = list.map(messageKey);
    let chain = null;
    let start = 0;
    if (prev && prev.version === CHAIN_VERSION && prev.len <= keys.length
        && (!keys.length || prev.first === keys[0])
        && (!prev.len || prev.tail === keys[prev.len - 1])) {
        // 前缀没被动过，只是后面多了几条：接着往下算
        chain = prev.chain.slice();
        start = prev.len;
    }
    if (!chain) { chain = []; start = 0; }
    let h = chain.length ? chain[chain.length - 1] : '';
    for (let i = start; i < keys.length; i++) {
        h = String(hashOne(h + '|' + keys[i]) || '').slice(0, 16);
        chain.push(h);
    }
    if (id) {
        cache.set(id, {
            version: CHAIN_VERSION, stamp, len: keys.length,
            first: keys[0] || '', tail: keys[keys.length - 1] || '', chain,
        });
    }
    return chain;
}

/**
 * 比两条链。
 * @returns {{mode:'same'|'append-local'|'append-remote'|'diverge', common:number, lengths:number[]}}
 *   same         两条一模一样
 *   append-local 本机是服务器的超集（服务器那份是本机的前缀）→ 本机多了尾巴，推上去即可
 *   append-remote 服务器是本机的超集 → 拉下来即可
 *   diverge      中间就分叉了（改过/删过/重排过）→ 记录已经不连贯，只能分支
 */
export function compareChains(local, remote) {
    const a = Array.isArray(local) ? local : [];
    const b = Array.isArray(remote) ? remote : [];
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[i] === b[i]) i++;
    if (i === n) {
        if (a.length === b.length) return { mode: 'same', common: i, lengths: [a.length, b.length] };
        return {
            mode: a.length > b.length ? 'append-local' : 'append-remote',
            common: i, lengths: [a.length, b.length],
        };
    }
    return { mode: 'diverge', common: i, lengths: [a.length, b.length] };
}

/** 索引条目里那一串链（老索引没有这个字段 → 返回 null，调用方退回摘要比对）。 */
export function chainOfEntry(entry) {
    const c = entry && entry.chain;
    return Array.isArray(c) && c.length ? c : null;
}

// ── 存进索引的那一份：只留尾巴，长度单独记 ───────────────────────────────────
// 为什么不留全链：一条 3000 条的会话，全链 48 KB；一个工作区片里有几十条会话，
// 片就变成上兆，每次回写都要重写这一片 —— 那是把"增量"又变回"整片"。
// 只留最后 128 个就够判：一样长 + 尾巴一样 = 一样；一边更长且尾巴对齐 = 接尾巴；
// 尾巴都对不上 = 中间动过（分歧点具体在第几条查不出来，但"要不要分支"这个决定不需要它）。
export const CHAIN_TAIL = 128;

export function packChain(full) {
    const arr = Array.isArray(full) ? full : [];
    return { chain: arr.slice(-CHAIN_TAIL), chainLen: arr.length };
}

/**
 * 本机全链 vs 索引条目（可能只有尾巴）。
 * @returns {{mode:'same'|'append-local'|'append-remote'|'diverge', common:number, lengths:number[]}|null}
 *          null = 条目里没有链（老索引），调用方自己退回摘要比对
 */
export function compareWithEntry(localFull, entry) {
    const arr = chainOfEntry(entry);
    if (!arr) return null;
    const local = Array.isArray(localFull) ? localFull : [];
    const rLen = Number(entry && entry.chainLen) || arr.length;
    // 远端也存的是全链 → 能精确报出分歧在第几条
    if (rLen === arr.length) return compareChains(local, arr);
    // 远端只有尾巴 → 按"尾巴对齐 + 长度"判
    const k = Math.min(CHAIN_TAIL, local.length, arr.length);
    let same = true;
    for (let i = 1; i <= k; i++) {
        if (local[local.length - i] !== arr[arr.length - i]) { same = false; break; }
    }
    if (!same) return { mode: 'diverge', common: -1, lengths: [local.length, rLen] };
    if (local.length === rLen) return { mode: 'same', common: rLen, lengths: [local.length, rLen] };
    return local.length > rLen
        ? { mode: 'append-local', common: rLen, lengths: [local.length, rLen] }
        : { mode: 'append-remote', common: local.length, lengths: [local.length, rLen] };
}

/** 本机正文被服务器那份覆盖过 → 链缓存必须作废，否则下一次比对还在用旧链。 */
export function forgetChain(id) {
    try { cache.delete(String(id)); } catch { /* 清不掉就等 stamp 变化时自然重算 */ }
}

