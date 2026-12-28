/**
 * 「先到者赢」的判定核心（计划 §6 / 依据 `docs/realtime-sync-recon.md` §5.2 判据 A）。
 *
 * ## 要解决什么
 * 两台设备**同时按了发送**。两边都会去 POST 生成请求，服务端会建**两个 job**
 * （`createGenerationJob` 用 job_id 当键，两台各自 uuid）——**服务端不替我们裁决，只提供证据**。
 * 结果就是同一段剧情被生成两遍、两条回答都要合并，用户看到的是"重复"。
 * 所以要有一个两边都能算出**同一个答案**的判据。
 *
 * ## 判据（为什么是这个）
 * **绝不能用墙钟**（两台设备时钟差超过 400ms 就会长期误判；代码里已经为这个踩过血案），
 * **也绝不能用自己的自增号**（两台都会产出同一个号，撞号后对端会把**不同的**内容当成"已应用"跳过）。
 *
 * 用的是**服务端的"先写后读"**：两台都往**同一个文件名**写自己的 claim，
 * 然后都**重新读一次**那个文件。物理基础是酒馆的 `/api/files/upload` 走
 * `writeFileSyncAtomic`（整文件原子替换）——所以"最后写进去的那份"是确定的、不会撕裂。
 * **判据里没有任何"设备本地时间"。**
 *
 * ## 为什么要两轮（不是一轮就够）
 * 一轮有一个真实的歧义窗口：A 自己的写**刚落地**、B 还没写的时候，A 读到自己那份（以为赢了），
 * 紧接着 B 读到自己那份（也以为赢了）——两边都以为自己赢。
 * 两轮之后不可能两边都读到自己的：第二轮两边看到的都是"第二轮最后落地的那份"。
 *
 * ## 平局怎么办（不能让"两边都赢"变成"两边都不赢"）
 * 第二轮读回来的赢家只有一个（就是那份文件的内容），于是**两边看到同一个赢家**。
 * 胜负规则是**对称的**、而且不依赖任何本地时间：
 *   · 那份文件里的赢家就是**我** → 我赢；
 *   · 是**别人** → 我让位；
 *   · 是同一个 deviceId 但我换了 clientId（同一台机器开了两个标签）→ 按**字典序**比 clientId
 *     （一个刻意任意的、**但两边算出来一样**的次序）。
 * 所以就"两边都不让"这种情况是不存在的：第二轮之后一定有一个赢家。
 *
 * ## 这一版刻意**不接线**
 * 这里只有判定核心（纯函数 + 一次上传、两次读取），**没有**任何"停掉本机生成/进入镜像"的动作。
 * 接进生成路径要动 `generate.js`，那是高风险区，必须单独一轮做（要能证明"输的那台真的停了、
 * 而且没有删掉用户刚打的字"）。先把判据本身钉死。
 */

/** claim 文件的文件名前缀。它进 `user/files/`（走酒馆官方的上传/下载接口）。 */
export const CLAIM_PREFIX = 'ofai-claim-';

/** claim 里记的格式版本。将来形状变了靠它分辨，不去猜。 */
export const CLAIM_MAGIC = 'OFAI-CLAIM';

/** 两轮。第二轮才是决定性的那一次。 */
export const CLAIM_ROUNDS = 2;

/**
 * claim 里的 winner 记成 `<deviceId>|<clientId>`。
 *
 * 为什么要把两个都带上：**同一台机器开两个标签**时，两个标签的 clientId 不同、但 deviceId 相同。
 * 光比 clientId 会得出"我读到别人的 claim、却因为我字典序更小而判自己赢" ——
 * 那等于**赢家自己把赢家覆盖掉了**（实测踩过：A 读到 B 的 claim，A 却报 `same-device-lexicographic-win`）。
 * 带 deviceId 之后才能区分"真的是另一台设备"和"同一台机器的另一个标签"。
 */
export function claimWinnerId(deviceId, clientId) {
    return String(deviceId || '') + '|' + String(clientId || '');
}

/** 把 claim 里的 winner 拆回 { deviceId, clientId }。形状不对时按空处理（不猜）。 */
export function splitWinnerId(w) {
    const s = String(w == null ? '' : w);
    const at = s.indexOf('|');
    if (at < 0) return { deviceId: '', clientId: s };
    return { deviceId: s.slice(0, at), clientId: s.slice(at + 1) };
}

/**
 * 这个"抢答轮次"的 claim 文件名。
 *
 * ⚠️⚠️ **两台设备必须算出同一个名字**，否则它们写的是两个不同的文件、各自读到自己那份，
 * 「先到者」的裁决**根本不会发生**，两边都会继续生成（实测踩过：文件名里带了各自的 msgId，
 * 于是 A 读 `…-m_x.json`、B 读 `…-m_y.json`，两边都报"读回我自己"）。
 * 所以名字里**只能有双方都会算出的东西**：对话 id + 一个**双方都会落在同一格**的时间桶。
 *
 * 时间桶（`bucketId`）：两台设备的时钟可能差几秒，所以桶必须**粗**（默认 30 秒一格）。
 * 粗桶的代价是"同一格内前后两次发送会被当成同一次抢答" —— 但那本来就不是问题：
 * 同一格内两次发送本来就该按"先到者赢"处理。
 *
 * ⚠️ 名字还必须**只含** `[A-Za-z0-9_.-]`：酒馆的 `validateAssetFileName` 会拒掉别的字符
 * （实测：带斜杠直接 400）。
 */
export function claimPath(conversationId, bucketId) {
    const safe = String(conversationId == null ? '' : conversationId)
        .replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'x';
    const bucket = String(bucketId == null ? '' : bucketId)
        .replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24) || 'b0';
    return CLAIM_PREFIX + safe + '-' + bucket + '.json';
}

/**
 * 把一次发送时间折算成"双方都会落在同一格"的桶号。
 * 桶宽默认 30 秒：两台设备时钟差几秒时仍会落进同一格。
 */
export function bucketOf(sentAt, bucketMs = 30000) {
    const t = Number(sentAt) || 0;
    const w = Math.max(1000, Number(bucketMs) || 30000);
    return 'b' + Math.floor(t / w);
}

/** claim 的正文（要上传的字节就是它的 UTF-8 编码）。 */
export function claimPayload({ clientId, deviceId, conversationId, bucketId, roundId, msgId, sentAt }) {
    return JSON.stringify({
        magic: CLAIM_MAGIC,
        version: 1,
        winner: claimWinnerId(deviceId, clientId),
        conversationId: String(conversationId == null ? '' : conversationId),
        bucketId: String(bucketId == null ? '' : bucketId),
        roundId: String(roundId == null ? '' : roundId),
        msgId: String(msgId == null ? '' : msgId),
        sentAt: Number(sentAt) || 0,
    });
}

/**
 * 解析从服务器读回来的 claim 文件。
 *
 * **拿不到就说拿不到**（返回 `{ ok:false, reason }`），绝不返回一个"空赢家"冒充实数据 ——
 * 那会让调用方把"读失败"当成"没有别人在抢"，于是两边都继续生成（正是要防的那件事）。
 * 解析不出赢家的文件**一律当作"没有依据"**，不当成"我赢"。
 */
export function parseClaim(text) {
    const raw = String(text == null ? '' : text);
    if (!raw) return { ok: false, reason: 'empty', claim: null };
    let o = null;
    try { o = JSON.parse(raw); } catch (e) { return { ok: false, reason: 'not-json', claim: null }; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, reason: 'not-object', claim: null };
    if (String(o.magic || '') !== CLAIM_MAGIC) return { ok: false, reason: 'wrong-magic', claim: null };
    const winner = String(o.winner || '');
    if (!winner) return { ok: false, reason: 'no-winner', claim: null };
    return {
        ok: true,
        reason: '',
        claim: {
            winner,
            conversationId: String(o.conversationId || ''),
            bucketId: String(o.bucketId || ''),
            roundId: String(o.roundId || ''),
            msgId: String(o.msgId || ''),
            sentAt: Number(o.sentAt) || 0,
        },
    };
}

/**
 * 这份 claim 是不是"同一个 clientId" —— 同 clientId 视为同一台设备（同一个浏览器会话）。
 * 不同 clientId 但同 deviceId（同一台机器开两个标签）要靠下面的字典序决出胜负。
 */
export function sameClient(a, b) {
    const x = String(a == null ? '' : a);
    const y = String(b == null ? '' : b);
    return !!x && x === y;
}

/**
 * 同一台设备（同 deviceId）开两个标签时的决胜：**按 clientId 字典序**。
 *
 * 为什么需要一个"任意的"次序：第二轮读回来的只有一个赢家，两边看到的**是同一份内容**，
 * 所以任何**确定性的**比较都能让两边得出同一个结论。字典序的确定性不依赖时间，
 * 这正是这个方案要的（不能引入设备本地时间）。
 */
export function clientIdWins(mine, theirs) {
    return String(mine == null ? '' : mine) < String(theirs == null ? '' : theirs);
}

/**
 * 从"我读到的 claim"推出结论。**纯函数**（不发请求、不看时钟），所以可以被测试台逐条钉死。
 *
 * 规则（按优先级，两条都**不依赖任何本地时间**）：
 *   1. 读回来的 winner 就是**我自己**（deviceId + clientId 都相同）→ 我赢。
 *   2. winner 是**另一台设备**（deviceId 不同）→ **我让位**。
 *      这里刻意**不用字典序**：我读到的是别人的 claim，说明**别人是最后写进去的那一方**，
 *      那就是"先到者赢"的结论本身。（曾经用字典序，结果是"赢家把赢家覆盖掉"——实测踩过。）
 *   3. winner 与我是**同一个 deviceId、不同 clientId**（同一台机器的两个标签）→ 这时没有
 *      "谁是最后写的"可言（两个标签共享同一个浏览器存储，本来就是同一个人），
 *      用 **clientId 字典序**决出一个 **deterministic 且两边一致** 的赢家。
 *
 * @returns {{me:boolean, winner:string, reason:string}}
 *   `me:true` = 我赢（可以继续生成）；`me:false` = 我让位。
 */
export function decideFromClaim(claim, { clientId, deviceId }) {
    const myDev = String(deviceId == null ? '' : deviceId);
    const myCli = String(clientId == null ? '' : clientId);
    const w = claim && claim.winner ? String(claim.winner) : '';
    if (!w) return { me: false, winner: '', reason: 'no-claim' };
    const other = splitWinnerId(w);
    if (other.deviceId === myDev && other.clientId === myCli) {
        return { me: true, winner: w, reason: 'read-back-mine' };
    }
    if (other.deviceId !== myDev) {
        return { me: false, winner: w, reason: 'other-device' };
    }
    // 同一个 deviceId、不同 clientId：字典序决胜（两边算出来一样）
    return (myCli < other.clientId)
        ? { me: true, winner: w, reason: 'same-device-lexicographic-win' }
        : { me: false, winner: w, reason: 'same-device-lexicographic-loss' };
}

/**
 * 跑完整个判定：上传自己的 claim → 读回来 → 决定。
 *
 * 两轮的职责：
 *   · 第一轮**只是为了把两份 claim 都推上服务器**（它的结论故意不算数）；
 *   · 第二轮结束后的那次读取**才是判据**（那一份是"最后落地的"）。
 *
 * @param {object} opts
 *   - upload(name, text)  上传（返回 Promise）—— 走 `/api/files/upload`
 *   - fetchText(name)     读取（返回 Promise<string>，读不到应抛或返回空）
 *   - clientId / deviceId / conversationId / msgId / sentAt
 *   - rounds              默认 CLAIM_ROUNDS
 *   - brk                 (name)=>boolean，可选，反向控制
 * @returns {Promise<{me:boolean, winner:string, outcome:string, rounds:number, seen:Array, error:string}>}
 */
export async function claimGeneration(opts = {}) {
    const clientId = String(opts.clientId || '');
    const deviceId = String(opts.deviceId || '');
    const conversationId = String(opts.conversationId || '');
    const msgId = String(opts.msgId || '');
    const sentAt = Number(opts.sentAt) || 0;
    const rounds = Math.max(1, Number(opts.rounds) || CLAIM_ROUNDS);
    // ⚠️ 文件名里的桶必须**双方都会算出同一个**（见 claimPath 的说明）：
    // 绝不能带自己的 msgId —— 那会让两台写两个不同的文件，裁决根本不发生。
    const bucketId = String(opts.bucketId || bucketOf(sentAt, opts.bucketMs));
    const name = claimPath(conversationId, bucketId);
    const body = claimPayload({ clientId, deviceId, conversationId, bucketId, roundId: msgId, msgId, sentAt });
    const seen = [];

    if (!clientId) {
        // 没有身份就没法裁决：如实说"没依据"，让调用方按"没有裁决"处理（不猜）。
        return { me: false, winner: '', outcome: 'no-identity', rounds: 0, seen, error: '未能获取本机 clientId' };
    }

    try {
        for (let i = 0; i < rounds; i++) {
            await opts.upload(name, body);
            let text = '';
            try { text = await opts.fetchText(name); } catch { text = ''; }
            const p = parseClaim(text);
            seen.push({ round: i + 1, ok: p.ok, reason: p.reason, winner: p.ok ? p.claim.winner : '' });
            if (i === rounds - 1) {
                // 最后一轮：这一份是判据。
                if (!p.ok) {
                    // 读不到 / 解析不出赢家 = **没有依据**，不当成"我赢"、也不当成"我输"的确定结论，
                    // 但也不能继续生成（那正是要防的"两边都生成"）—— 如实报 outcome 交给上层决定。
                    return { me: false, winner: '', outcome: 'no-evidence:' + p.reason, rounds: i + 1, seen, error: '' };
                }
                const d = decideFromClaim(p.claim, { clientId, deviceId });
                return { me: d.me, winner: d.winner, outcome: d.reason, rounds: i + 1, seen, error: '' };
            }
        }
        // 走不到这里（rounds>=1 时最后一轮一定 return）
        return { me: false, winner: '', outcome: 'no-rounds', rounds, seen, error: '' };
    } catch (e) {
        // ⚠️ **传输层失败要抛出去，不能吞掉当成一个正常结果**。
        // 原来这里 `return { me:false, outcome:'error' }` —— 而 `me:false` 的含义是"我输了、该让位"！
        // 于是"上传/读取失败"会一路被读成"让位"，用户就发不出去了（实测踩过：
        // 上传抛错时调用方拿到 `ok:true, me:false`，判成让位）。
        // 契约（见函数头注释）：`me/outcome` 只表达**裁决结果**；**没做成**要用抛出来表达。
        // 调用方（realtime-claim-send）的最外层 catch 会把"判定没做成"如实归到"照常发送"。
        throw new Error('未能确定发送顺序：' + ((e && e.message) || String(e)));
    }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 第二版：**带心跳的会话级租约**（2026-12-18）
 *
 * 第一版（上面的 claimGeneration）为什么不够：两边各写一次、各自读回，只要错开几十毫秒
 * 就能各读到各的（实测 20 轮同时发有 6 轮两边都生成）；30 秒时间桶还让"隔 2 秒再发"
 * 撞进同一格。文件接口只有原子的"整文件覆盖"，没有 compare-and-swap，所以不能靠一次写定输赢。
 *
 * 租约的做法（仍然只用上传 + 读回这两个官方接口）：
 *   1. 想发的设备先把自己的名字写进**这条会话唯一的锁文件**（不带时间桶，避免跨格漏判）；
 *   2. 等一个稳定窗（SETTLE，长于心跳间隔），让同时在写的另一方也有机会落盘；
 *   3. 读回：写的是自己 → 拿到锁，立刻开始按 HEARTBEAT 间隔续写（beat 递增，内容在变）；
 *      写的是别人 → 盯着看一小会：内容在变 = 对方正在续约（真的在生成）→ 让位；
 *      连续 STALE 毫秒纹丝不动或对方标了 released = 上一轮已经结束/崩了 → 可以接管。
 *   4. 谁先读完并开始续约，谁就持续覆盖后来者的那次写入；后来者等到稳定窗结束读回时
 *      看到的是别人的心跳 → 让位。**同时读回时看到的是同一份最终落盘的内容**，只会有一个赢家。
 *   5. 生成结束（成功/失败/停止）调 releaseSendClaim：停心跳并写 released 标记，
 *      下一轮发送不用等 STALE 就能直接接管。页面直接关掉没来得及标 → 最坏等一个 STALE。
 *
 * 它仍然不是服务端互斥锁（文件接口给不了 CAS）：网络整个断掉、上传超时这类"读不到证据"
 * 的情况，按原有契约照常发送（宁可极少数情况下重复，也不能让用户发不出去）。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 租约心跳间隔：持锁者每隔这么久重写一次锁文件（beat+1）。 */
export const LEASE_HEARTBEAT_MS = 250;
/** 写入后等多久再读回：必须明显长于心跳间隔，后来者才会读到持锁者的心跳而不是它自己的那一次写入。 */
export const LEASE_SETTLE_MS = 700;
/** 别人的锁连续多久没变化才算过期（正常持锁者每 250ms 就变一次）。 */
export const LEASE_STALE_MS = 2200;

/** 这条会话的锁文件名（固定一个，不带时间桶）。 */
export function leasePath(conversationId) {
    return claimPath(conversationId, 'lease');
}

/** 租约正文。`beat` 单调递增让对端能分辨"还在续约"与"停住了"；`released` 表示持锁者已正常放锁。
 *  `phase`：`generating` = 正在生成，别抢；`saving` = 本轮已生成完，正在落盘并回写服务器，
 *  此时来的消息应该**等它放锁**再接着发，不该当"对面还在生成"直接让位（输入会被留着但没发出去）。 */
export function leasePayload({ clientId, deviceId, conversationId, nonce, beat = 0, released = false, sentAt = 0, phase = 'generating' }) {
    return JSON.stringify({
        magic: CLAIM_MAGIC,
        version: 2,
        lease: true,
        winner: claimWinnerId(deviceId, clientId),
        conversationId: String(conversationId == null ? '' : conversationId),
        bucketId: 'lease',
        roundId: String(nonce == null ? '' : nonce),
        msgId: '',
        beat: Math.max(0, Number(beat) || 0),
        released: released === true,
        sentAt: Number(sentAt) || 0,
        phase: String(phase || 'generating'),
    });
}

/** 解析锁文件。读不到/不是租约格式 → ok:false（调用方按"没有依据"处理，不猜）。 */
export function parseLease(text) {
    const p = parseClaim(text);
    if (!p.ok) return { ok: false, reason: p.reason, lease: null };
    let o = null;
    try { o = JSON.parse(String(text)); } catch { return { ok: false, reason: 'not-json', lease: null }; }
    if (!o || o.lease !== true || Number(o.version) < 2) return { ok: false, reason: 'not-a-lease', lease: null };
    return {
        ok: true,
        reason: '',
        lease: {
            winner: p.claim.winner,
            conversationId: p.claim.conversationId,
            nonce: String(p.claim.roundId || ''),
            beat: Math.max(0, Number(o.beat) || 0),
            released: o.released === true,
            sentAt: Number(o.sentAt) || 0,
            phase: o.phase === 'saving' ? 'saving' : 'generating',
        },
    };
}

/** 两份租约是不是"不同的状态"：持锁者换了、换了锁、续约节拍走了、或放锁了。 */
export function leaseChanged(a, b) {
    if (!a || !b) return true;
    return String(a.winner) !== String(b.winner)
        || String(a.nonce) !== String(b.nonce)
        || Number(a.beat) !== Number(b.beat)
        || String(a.phase || '') !== String(b.phase || '')
        || (a.released === true) !== (b.released === true);
}
