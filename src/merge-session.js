// 会话内楼层的双端合并。
//
// 为什么单独一个文件：
//  - 这里全是纯函数（不碰 OFAI / 存储 / DOM），可以单独跑测试。probe_merge.mjs 的测试台
//    是用源码抽取（extractFn）把 account-sync.js 里的函数抠出来塞进 AsyncFunction 跑的，
//    只喂了固定几个依赖。把合并逻辑放在这里，account-sync.js 就只需要 import 进来调用，
//    不会被抽取工具的花括号配对约定绑住（那个约定遇到嵌套的函数声明会截断外层函数）。
//  - 背景：convHistory 原本是扁平消息数组、消息没有稳定 id，所以同一个会话两端都改过时
//    只能整体取 updatedAt 较新的一份，较旧那一侧的会话内改动会永久丢失。
//    现在每条消息创建时都带 mid，于是可以按 mid 认楼层，做真正的双端合并。

/** 深拷贝：优先 structuredClone，退化到 JSON。 */
export function deepCopy(v) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(v);
    } catch { /* 退化到 JSON */ }
    try { return JSON.parse(JSON.stringify(v)); } catch { return v; }
}

/** 取出用于跨端匹配的 mid（只有字符串才算真正带 id）。 */
export function cidOf(msg) {
    return msg && typeof msg.mid === 'string' ? msg.mid : '';
}

/** 逐条 JSON 比较两条消息是否一致。 */
export function msgEqual(a, b) {
    try { return JSON.stringify(a) === JSON.stringify(b); }
    catch { return false; }
}

/** 这条消息是不是已经带有参与合并的稳定 id（字符串 mid）。 */
export function msgHasId(m) {
    return !!m && typeof m === 'object' && typeof m.mid === 'string';
}

/** FNV-1a/32，纯整数，跨设备/浏览器/Node 结果一致（和 util.js 的 stableHash32 同一套）。 */
export function midHash32(str) {
    let h = 2166136261;
    const s = String(str ?? '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 为一条没有 mid 的旧消息派生确定性 id（和 util.js 的 deriveMessageId 同一套规则）。
 * 幂等：只读 role/kind/content + index，不写任何持久化字段；同一条旧消息在任意设备上
 * 重复派生结果永远相同，所以两端的旧消息能被认成同一条。
 */
export function deriveMid(m, index) {
    const role = String((m && m.role) || '');
    const kind = String((m && m.kind) || '');
    const content = String((m && m.content) ?? '');
    return 'm.n_' + midHash32(String(index | 0) + '\u0000' + role + '\u0000' + kind + '\u0000' + content);
}

/**
 * 一条消息的 mid 是否可安全用于跨端匹配。
 *  - 字符串 mid：新数据（uid 生成）或旧数据补 id 的结果（deriveMid 带 'm.n_' 前缀）。
 *  - 数组 mid：'m.0' / 'm.1' 形式，是更早某一版实现留下的、用**数组下标**当 id 的旧格式；
 *    同一条消息在两端可能被编到不同下标，拿它对匹配会串楼层。当作"没有可靠身份"。
 *  - 其它（数字、对象、空串）：一律不可靠。
 */
export function midIsReliable(m) {
    if (!m || typeof m !== 'object') return false;
    const v = m.mid;
    if (typeof v === 'string') return v !== '';
    return !Array.isArray(v);
}

/**
 * 取消息内容里能代表"是哪一条"的部分。
 * 刻意不取时间戳类字段（createdAt / startedAt / durationMs / _foldScrollTop）：
 * 它们在两端会差几毫秒，用它们做匹配键会让本该匹配的同一楼层匹配不上。
 */
export function msgContentKey(m) {
    if (!m || typeof m !== 'object') return JSON.stringify(m ?? null);
    const o = {};
    Object.keys(m).forEach((k) => {
        if (k === 'mid') return;
        if (/^(createdAt|updatedAt|startedAt|endedAt|finishedAt|durationMs|undoCount|_foldScrollTop)$/.test(k)) return;
        o[k] = m[k];
    });
    return JSON.stringify(o);
}

/** 两个列表是不是完全一致（逐条 JSON 比较）。 */
export function historiesEqual(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!msgEqual(a[i], b[i])) return false;
    return true;
}

/**
 * 楼层级合并两个 convHistory。
 *
 * 策略（选它是因为它不会产生交错错乱的对话）：
 *  1. 逐位求**公共前缀**：同 key 且内容完全相同才算公共。
 *     同 key 但内容不同 = 同一条楼层两端各改了一份 = 真冲突 → 停手，不猜。
 *  2. 在**前缀之后**的区间里求最长的逐条相同**公共后缀**。
 *     纯追加场景下（一端把另一端当成了前缀），窗口会收缩到空。
 *  3. 结果 = 公共前缀 + 本地窗口 + 远端窗口 + 公共后缀。
 *     两段窗口各自**整体**保留、内部顺序原样不动，所以不会出现两条消息被交叉编织
 *     （A B' A' B）。代价是并发写入的两块谁先谁后按"本地在前"定 ——
 *     这一点是明说、可预期的，比错乱安全。
 *  4. 安全网：结果里出现重复 mid、比任何一侧都短、或任何一侧有消息不在结果里，
 *     一律放弃合并（ok=false），由调用方退回"取较新 + 备份另一份"。
 *     **宁可保留两份，也不产生错乱或丢消息的对话。**
 *
 * 严格拒绝合并的输入：
 *  - 一侧每条都有可靠 mid、另一侧有缺失（mixed-mid-format）：
 *    缺失侧的 mid 要按 index 派生，而两端 index 必然对不上，会把共同楼层判成"各自独有"，
 *    拼出重复对话。
 *  - 同一侧同一个 mid 出现两次（duplicate-mid）：身份歧义。
 *  - 元素不是对象（malformed）。
 *
 * 真冲突（同 mid 内容不同）时 hasConflict=true、history=null；调用方保留较新那份，
 * 并把**另一份完整**存进 OFAI.settings.accountSyncLastLocalBackup。
 *
 * 返回 { ok, hasConflict, reason, history, conflictMids }
 */
export function mergeConvHistory(localHist, remoteHist) {
    const localIn = Array.isArray(localHist) ? localHist : [];
    const remoteIn = Array.isArray(remoteHist) ? remoteHist : [];
    if (localIn === remoteIn) return { ok: true, hasConflict: false, reason: 'same-ref', history: localIn, conflictMids: [] };
    if (!localIn.length) return { ok: true, hasConflict: false, reason: 'local-empty', history: remoteIn.slice(), conflictMids: [] };
    if (!remoteIn.length) return { ok: true, hasConflict: false, reason: 'remote-empty', history: localIn.slice(), conflictMids: [] };
    // 非对象元素（极端脏数据）：不猜，交给时间戳取舍
    if (localIn.some((m) => !m || typeof m !== 'object') || remoteIn.some((m) => !m || typeof m !== 'object')) {
        return { ok: false, hasConflict: false, reason: 'malformed', history: null, conflictMids: [] };
    }

    // 一侧每条消息都有可靠 mid、另一侧有缺失的：**不合并**，退回"取较新 + 备份"。
    // 理由：缺失那一侧的 mid 是按 index 派生的，而两端 index 一定对不上（另一端多/少了楼层），
    // 于是同一批共同楼层在两边拿到不同 key，会被当成"各自独有"，拼出来就是同一段对话出现两遍
    // （实测：A|OLD-B|OLD-C|A|NEW-B|NEW-C）。这种错乱比丢数据更糟，所以宁可退回。
    // 两侧都缺 mid 时反而可以合并：两侧派生规则相同、index 从 0 起对齐，能正确配对（见下）。
    const reliableLocal = localIn.every((m) => msgHasId(m) && midIsReliable(m));
    const reliableRemote = remoteIn.every((m) => msgHasId(m) && midIsReliable(m));
    if (reliableLocal !== reliableRemote) {
        return { ok: false, hasConflict: false, reason: 'mixed-mid-format', history: null, conflictMids: [] };
    }

    // 归一化身份：每条消息都用 keyOf 定一个跨端稳定的 id。
    // 关键点是**两边的 key 都要按各自原始 index 算好再比较**，不能等到拼结果时才现算 ——
    // 否则同一条旧楼层在本地窗口和远端窗口里会按不同 index 派生出不同 key，判不出"是同一条"。
    // 已经是字符串 mid 的保持原样（含 'm.n_' 派生值），数组型/数字型一律重新派生。
    //
    // positional=true 表示这个 key 是**按下标派生**的（旧存档没有真 mid）。
    // 下标派生出来的 id 只说明"两端都有一条位于该位置的楼层"，**不证明是同一条**：
    // 同一位置被编辑过时，两端内容不同却共享 index。所以这种身份必须配合内容一起判定，
    // 否则一次编辑会被误当成"两端各新增了一条"，拼出重复楼层。
    const normalize = (list) => list.map((m, i) => {
        if (msgHasId(m) && midIsReliable(m)) return { m, k: String(m.mid), positional: false };
        const k = deriveMid(m, i);
        return { m: { ...m, mid: k }, k, positional: true };
    });
    const L = normalize(localIn);
    const R = normalize(remoteIn);

    // 同一个 key 在**同一侧**出现两次：身份歧义，退回。
    // 两侧都有同一个 key 是正常的：那就是两端同一条楼层。
    const dupIn = (arr) => {
        const seen = new Set();
        for (const x of arr) {
            if (seen.has(x.k)) return true;
            seen.add(x.k);
        }
        return false;
    };
    if (dupIn(L) || dupIn(R)) {
        return { ok: false, hasConflict: false, reason: 'duplicate-mid', history: null, conflictMids: [] };
    }

    // ① 公共前缀：逐位配对，同 key 且内容完全相同才算公共。
    //    同 key 但内容不同 = 同一条楼层两端各改了一份 = 真冲突，立刻停手。
    //    还有一种更隐蔽的情况：两端都是旧存档（按下标派生 id），
    //    此时"同一下标"只代表位置相同。内容一致才是同一条楼层；内容不同说明
    //    该位置被编辑过，属于真冲突 —— 不能当成"两端各新增一条"而拼接。
    const limit = Math.min(L.length, R.length);
    const prefix = [];
    const conflictMids = [];
    for (let i = 0; i < limit; i++) {
        const bothPositional = L[i].positional && R[i].positional;
        const sameKey = L[i].k === R[i].k;
        if (!sameKey && !bothPositional) break;    // 身份分歧点：交给下面的尾巴
        if (!msgEqual(L[i].m, R[i].m)) {
            // 真冲突：同一条楼层两端内容不同（含"同下标但旧存档 id 不同"的编辑场景）
            conflictMids.push(sameKey ? L[i].k : ('index:' + i));
            break;
        }
        prefix.push(L[i]);
    }
    if (conflictMids.length) {
        return { ok: false, hasConflict: true, reason: 'mid-conflict', history: null, conflictMids: conflictMids };
    }

    // ② 公共后缀：在**前缀之后**的区间里找最长的逐条相同尾巴。
    //    要求 key 也相同（两端都无 mid 时 key 是下标派生的，位置对不上就不算同一条），
    //    避免在错位的地方把"内容偶然相同"的两条判成公共尾巴。
    //    两端各自在末尾追加了不同消息时，这段会是空的 —— 那正是第 ③ 步要处理的。
    const endL = L.length;
    const endR = R.length;
    let s = 0;
    while (endL - 1 - s >= prefix.length && endR - 1 - s >= prefix.length
        && L[endL - 1 - s].k === R[endR - 1 - s].k
        && msgEqual(L[endL - 1 - s].m, R[endR - 1 - s].m)) s++;
    const suffixStartL = endL - s;
    const suffixStartR = endR - s;

    // ③ 分歧窗口之外的楼层直接接上。
    //    排布：公共前缀 → 本地窗口 → 远端窗口 → 公共后缀。
    //    两段窗口各自**整体**保留、内部顺序不动，所以不会出现两条消息被交叉编织。
    //    代价是并发写入的两块谁先谁后按"本地在前"定 —— 这是明的、可预期的，比错乱安全。
    //
    //    去重：同一个 key 再次出现时，只有内容完全一致才跳过（旧存档按 index 派生 key 时，
    //    同一批共同楼层可能在两端被编到不同位置）。内容不一致 = 两条不同楼层撞了 key，
    //    不能悄悄丢，抛出去交给安全网退回。
    const out = [];
    const seenById = new Map();
    const emit = (arr, i) => {
        const x = arr[i];
        const bucket = seenById.get(x.k);
        if (bucket) {
            if (bucket.has(msgContentKey(x.m))) return;   // 同一楼层、内容一致：只留一份
            throw new Error('mid collision with different content: ' + x.k);
        }
        seenById.set(x.k, new Set([msgContentKey(x.m)]));
        out.push(x.m);
    };
    try {
        for (const x of prefix) out.push(x.m);
        for (let i = prefix.length; i < suffixStartL; i++) emit(L, i);
        for (let i = prefix.length; i < suffixStartR; i++) emit(R, i);
        for (let i = suffixStartL; i < endL; i++) emit(L, i);
    } catch (e) {
        return { ok: false, hasConflict: false, reason: 'mid-collision', history: null, conflictMids: [] };
    }

    // ④ 安全网：宁可退回"取较新 + 备份"，也不交出可能错乱/丢消息的结果。
    //    - 同一 mid 出现两次 → 可能是错乱，退回
    //    - 比任何一侧都短 → 一定丢了消息，退回
    //    - 任何一侧的某条消息在结果里找不到 → 一定丢了消息，退回
    const counts = new Map();
    for (const m of out) {
        const k = cidOf(m);
        if (!k) continue;   // 没带 mid 的（不该出现）不参与重复判定
        counts.set(k, (counts.get(k) || 0) + 1);
    }
    for (const k of counts.keys()) {
        if (counts.get(k) > 1) return { ok: false, hasConflict: false, reason: 'merge-would-duplicate', history: null, conflictMids: [] };
    }
    if (out.length < Math.max(L.length, R.length)) {
        return { ok: false, hasConflict: false, reason: 'merge-loses-messages', history: null, conflictMids: [] };
    }
    const present = new Set();
    for (const m of out) present.add(msgContentKey(m));
    for (const x of L) if (!present.has(msgContentKey(x.m))) return { ok: false, hasConflict: false, reason: 'merge-loses-messages', history: null, conflictMids: [] };
    for (const x of R) if (!present.has(msgContentKey(x.m))) return { ok: false, hasConflict: false, reason: 'merge-loses-messages', history: null, conflictMids: [] };

    return { ok: true, hasConflict: false, reason: 'merged', history: out, conflictMids: [] };
}

// ── 撤回墓碑 ────────────────────────────────────────────────────────────
// 为什么需要它（这是"同步把撤回掉的楼层又弄回来"的根因）：
//   撤回（✂）在本机做的事是"把这一层连同之后的内容从这次会话里去掉"，但这件事只发生在
//   本机。对端并不知道，它那份旧副本里这些楼层还在；下一次同步按"你有我没有 = 你新增的"
//   把它们合并回来，用户就看到"我撤回掉的楼层又冒出来了，还压在正在生成的那层上面"。
//   只比对楼层内容分不清"这层是新加的"还是"这层被对面删了"，所以必须留一个墓碑：
//   记住"这些楼层被撤回过"，并让它跟着会话一起同步。
//
// 墓碑按 mid（跨端稳定）记，**不按下标**（两端下标本来就不同）。
//   op='r' 撤回过；op='u' 之后又恢复了（重做）。同一条取 seq 大的那次动作。
//   seq 是会话级单调计数，合并时两端取 max —— 和 revision 的合并方式一致。
//   两边独立计数所以不能直接比大小，只有同一会话同步过之后计数才会对齐，
//   而撤回/恢复都发生在同步之后，所以这个比较是安全的。

const MAX_RETRACT_FLOORS = 200;

export function emptyRetractState() {
    return { seq: 0, floors: {} };
}

/** 把任意来路的数据收拾成合法的墓碑结构（旧存档没有这个字段 → 空墓碑）。 */
export function normalizeRetractState(raw) {
    const out = emptyRetractState();
    if (!raw || typeof raw !== 'object') return out;
    out.seq = Math.max(0, Number(raw.seq) || 0);
    const floors = raw.floors && typeof raw.floors === 'object' ? raw.floors : null;
    if (!floors) return out;
    for (const mid of Object.keys(floors)) {
        const e = floors[mid];
        if (!mid || !e || typeof e !== 'object') continue;
        if (e.op !== 'r' && e.op !== 'u') continue;
        const seq = Number(e.seq);
        if (!Number.isFinite(seq) || seq < 0) continue;
        out.floors[mid] = { op: e.op, seq };
    }
    return out;
}

/** 一层楼用于跨端比较的 id：有可靠 mid 就用它，否则按（原下标 + 内容）派生。 */
export function floorMidOf(m, index) {
    if (msgHasId(m) && midIsReliable(m)) return String(m.mid);
    return deriveMid(m, index);
}

/** 这一层是不是被撤回过（最后一次动作是"撤回"）。 */
export function isFloorRetracted(state, mid) {
    const e = state && state.floors ? state.floors[mid] : null;
    return !!e && e.op === 'r';
}

/** 两端的墓碑合并：同一条取 seq 大的那次动作。 */
export function mergeRetractState(a, b) {
    const out = normalizeRetractState(a);
    const other = normalizeRetractState(b);
    out.seq = Math.max(out.seq, other.seq);
    for (const mid of Object.keys(other.floors)) {
        const e = other.floors[mid];
        const cur = out.floors[mid];
        if (!cur || e.seq > cur.seq) out.floors[mid] = { op: e.op, seq: e.seq };
    }
    return capRetractState(out);
}

/** 只留最近（seq 最大）的若干条，避免这个表无限长大、把同步包撑肥。 */
export function capRetractState(state) {
    const keys = Object.keys(state.floors);
    if (keys.length <= MAX_RETRACT_FLOORS) return state;
    keys.sort((x, y) => (state.floors[y].seq || 0) - (state.floors[x].seq || 0));
    for (const k of keys.slice(MAX_RETRACT_FLOORS)) delete state.floors[k];
    return state;
}

/** 记一次"这些楼层被撤回了"。一次动作里的所有楼层共用一个 seq。 */
export function markFloorsRetracted(state, mids) {
    const next = normalizeRetractState(state);
    const list = (Array.isArray(mids) ? mids : []).filter((m) => typeof m === 'string' && m);
    if (!list.length) return next;
    next.seq += 1;
    for (const mid of list) next.floors[mid] = { op: 'r', seq: next.seq };
    return capRetractState(next);
}

/** 记一次"这些楼层恢复了"（重做）。 */
export function markFloorsRestored(state, mids) {
    const next = normalizeRetractState(state);
    const list = (Array.isArray(mids) ? mids : []).filter((m) => typeof m === 'string' && m);
    if (!list.length) return next;
    next.seq += 1;
    for (const mid of list) next.floors[mid] = { op: 'u', seq: next.seq };
    return capRetractState(next);
}

/**
 * 合并完之后处理撤回，返回 { history, truncationIndex }。
 *
 * 规则：被撤回过的楼层只保留「**末尾连续的那一段** 且 **本机本来就有**」的部分，
 * 其余一律丢掉 —— 它们是从对端旧副本里翻出来的，不该再出现在这次会话里。
 *
 * 为什么保留末尾那一段：撤回之后、下一条消息发出之前如果正好发生同步，本机还要能"重做"，
 * 那几层得留在 convHistory 里（由截断线挡住不显示）。truncationIndex 就是它们的起点，
 * -1 表示没有可挡的。
 * 判断"本机本来就有"靠 localMids（本机正文的楼层 id 集合）；不传就退回只看末尾连续段。
 */
export function applyRetractions(history, state, localMids) {
    const list = Array.isArray(history) ? history : [];
    const inLocal = localMids instanceof Set ? localMids : null;
    let tail = list.length;
    while (tail > 0 && isFloorRetracted(state, floorMidOf(list[tail - 1], tail - 1))) tail--;
    const keep = [];
    let truncationIndex = -1;
    for (let i = 0; i < list.length; i++) {
        const mid = floorMidOf(list[i], i);
        if (!isFloorRetracted(state, mid)) {
            keep.push(list[i]);
            continue;
        }
        if (i < tail) continue;                       // 末尾连续段之外的：丢掉
        if (inLocal && !inLocal.has(mid)) continue;    // 对端旧副本翻出来的：丢掉
        if (truncationIndex < 0) truncationIndex = keep.length;
        keep.push(list[i]);
    }
    return { history: keep, truncationIndex };
}
