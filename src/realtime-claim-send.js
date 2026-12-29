/**
 * 「先到者赢」的**接线层**：把 `realtime-claim.js` 的判定接进本机的发送路径。
 *
 * ## 它插在哪一步（这是最要紧的决定）
 * 插在 `sendMessage()` **真正提交之前**（把用户消息写进对话之前）。
 * 赢了（或没有依据）就照常往下走；**输了就当场返回**：
 *   · 用户消息**不写进对话**；
 *   · **不发**生成请求；
 *   · 输入框里的字**原样留着** —— 这正是"你刚打的字还在，没有丢失"。
 * 如果插在提交之后，就得回滚一条已经进对话的消息，那是"删用户的东西"，风险高得多。
 *
 * ## 第二版：带心跳的会话级租约（2026-12-18）
 * 第一版是"两边各写一次、各读一次"。实测（跨端同步/26）同时发送 20 轮有 6 轮两边都赢：
 * 文件接口没有 CAS，只要一方的读发生在他方写之前，两边都会读到自己。
 * 现在赢家拿到锁之后**持续续约**（每 250ms 重写一次，beat 递增），输家写完等 700ms
 * 再读回：读到的会是赢家的心跳 → 明确让位。赢家生成结束（成功/失败/停止）都会放锁。
 * 详见 realtime-claim.js 末尾的租约说明。
 *
 * ## 绝不因为拿不到证据就挡住发送（这条是硬约束）
 * 只有**明确看到另一把仍然活着的锁**时才让位。以下情况一律**照常发送**：
 *   · 锁文件读不到 / 解不开（`no-evidence`）；
 *   · 写锁超时 / 任何异常；
 *   · 多端账号同步根本没开（单机发送不等、不写锁）。
 * 把"不知道"当成"我输了"会让用户在没人的时候也发不出去 —— 那比重复生成严重得多。
 *
 * ## 代价是诚实的
 * 每次发送多一次上传 + 等一个稳定窗（约 0.7s）+ 读回；生成期间每 250ms 重写一个小文件。
 * 设置里可关（`claimLeaseV2`），关闭后行为回到"两边都能发"。
 */
import { getCtx, OFAI, toast } from './state.js';
import { accountLocalKey } from './account-scope.js';
import { addLog } from '../ui/log.js';
import { withTimeout as withTimeoutShared } from './util.js';
import {
    claimWinnerId, leaseChanged, leasePath, leasePayload, parseLease,
    LEASE_HEARTBEAT_MS, LEASE_SETTLE_MS, LEASE_STALE_MS,
} from './realtime-claim.js';
import { accountSyncEnabled } from '../sync/base.js';
import { anyRunActive } from './runs.js';
import { acquireOperatorRight, releaseOperatorRight, operatorStats, hasOperatorRight } from './operator-right.js';

const RT = {
    lastClaim: null,        // 上一次判定的结果（含实测耗时）
    claims: 0,              // 一共做过几次判定
    yields: 0,              // 其中让位了几次
    lastError: '',
    leaseWrites: 0,         // 心跳续约成功写了多少次
    leaseErrors: 0,         // 续约失败次数
    releases: 0,            // 正常放锁次数
    lastReleaseError: '',
};

/** 当前这把锁（只在本页面内有效；同一页面同一时刻只持有一把）。 */
let ACTIVE = null;
/** 放锁/换锁的代次：防止上一把锁迟到的写入盖掉新锁的放锁标记。 */
let EPOCH = 0;

export function claimStats() {
    return {
        claims: RT.claims, yields: RT.yields, lastError: RT.lastError, lastClaim: RT.lastClaim,
        leaseActive: !!ACTIVE, leaseWrites: RT.leaseWrites, leaseErrors: RT.leaseErrors,
        releases: RT.releases, lastReleaseError: RT.lastReleaseError,
        leaseHeldMs: ACTIVE ? Date.now() - ACTIVE.acquiredAt : 0,
        operator: operatorStats(),
    };
}

export function resetClaimStateForTest() {
    RT.lastClaim = null;
    RT.claims = 0;
    RT.yields = 0;
    RT.lastError = '';
    RT.leaseWrites = 0;
    RT.leaseErrors = 0;
    RT.releases = 0;
    RT.lastReleaseError = '';
}

function brk(name) {
    try { return globalThis[name] === true; } catch { return false; }
}

function headers() {
    try {
        const ctx = getCtx();
        if (ctx && typeof ctx.getRequestHeaders === 'function') return ctx.getRequestHeaders();
    } catch { /* 拿不到就只要 JSON */ }
    return { 'Content-Type': 'application/json' };
}

/** 上传一个小文件到 `user/files/`（酒馆官方接口，主分支也有）。 */
async function uploadText(name, text) {
    const body = JSON.stringify({
        name,
        data: btoa(unescape(encodeURIComponent(String(text == null ? '' : text)))),
    });
    const res = await fetch('api/files/upload', { method: 'POST', headers: headers(), body });
    if (!res.ok) throw new Error('claim 上传失败（HTTP ' + res.status + '）');
    return res.json().catch(() => ({}));
}

/**
 * 读回那个小文件。读不到返回空串（**不抛**，让上层按"没有依据"处理）。
 *
 * ⚠️ 实测踩过：酒馆把 `user/files/` 挂在 **`/user/files/<name>`**（server-storage.js 下载用的
 * 就是它）；`/files/<name>` 是 404。以前只试 `/files/`，于是每次读回来都是空串 →
 * `no-evidence:empty` → 两台都照常发，"先到者赢"永远不生效。这里先走官方路由，
 * 再兜底旧路径（不同分支路由不一致时不至于又失效）。
 */
async function fetchText(name) {
    try {
        for (const p of ['/user/files/' + encodeURIComponent(name), '/files/' + encodeURIComponent(name)]) {
            const res = await fetch(p, { method: 'GET', headers: headers(), cache: 'no-store' });
            if (res.ok) return await res.text();
        }
        return '';
    } catch { return ''; }
}

/**
 * 带超时的 promise（这里要的是"超时**抛错**，由调用方按'没有依据'处理"）。
 *
 * 竞速那段复用 util.js 的 `withTimeout`，只把 fallback 写成一个会抛的函数 —— 不再另写一份
 * 竞速代码（两份各自演化，迟早一份有 clearTimeout 一份没有）。util 那一份的语义正是这里要的：
 * promise **失败照原样抛**（不能把"上传失败 HTTP 500"吞成"超时"），只有真的等够了才走 fallback。
 */
function withTimeout(p, ms, label) {
    return withTimeoutShared(p, ms, () => { throw new Error(label + ' 超过 ' + ms + 'ms'); });
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

/** 身份：deviceId 尽量区分"这台机器 + 这个来源"，clientId 取"这个页面会话"。 */
export function claimIdentity() {
    let deviceId = '';
    try { deviceId = String(localStorage.getItem(accountLocalKey('ofai_client_id')) || ''); } catch { /* 拿不到就空 */ }
    // 把访问来源（origin）拼进去。为什么需要：**一台设备开两个标签（甚至两个地址）当两台客户端用**时，
    // 它们共用 localStorage，光看 client_id 会被当成同一台设备 —— 于是抢答判据认为"是我自己"
    // （同一 deviceId 的不同 clientId 走字典序），而实际是"两个客户端"。
    // 拼上 origin 后，不同地址打开就是不同 deviceId，与"服务端看到的两个客户端"一致。
    try {
        if (typeof location !== 'undefined' && location.origin) deviceId += '@' + location.origin;
    } catch { /* 没有 location 就不拼 */ }
    if (!deviceId) deviceId = 'dev_unknown';
    // 每次页面加载一个新 clientId（同源的两个标签 = 两个 clientId、同一个 deviceId）
    if (!claimIdentity._cli) {
        claimIdentity._cli = 'cli_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    }
    return { deviceId, clientId: claimIdentity._cli };
}

/** 写一次锁文件（beat 自增；released=true 是放锁标记）。 */
function writeLeaseBody(lease, released) {
    const up = lease.uploadOp || uploadText;
    return up(lease.name, leasePayload({
        clientId: lease.clientId,
        deviceId: lease.deviceId,
        conversationId: lease.conversationId,
        nonce: lease.nonce,
        beat: lease.beat++,
        released: released === true,
        sentAt: lease.sentAt,
        phase: lease.phase || 'generating',
    }));
}

/** 持锁期间的心跳：上一次写完才排下一次（不叠并发写），停了/放锁/换锁后自动退出。 */
function startHeartbeat(lease, epoch) {
    const tick = async () => {
        if (lease.stopped || ACTIVE !== lease || lease.epoch !== epoch) return;
        if (Date.now() - lease.acquiredAt > 2 * 60 * 60 * 1000) { lease.stopped = true; return; }
        // 兜底：拿到锁之后若在真正开跑前就异常退出（没走到生成轮的 finally），
        // 超过 5 秒仍没有任何活着的轮次就自动停心跳，别让一把没人用的锁一直被续命。
        if (lease.phase !== 'saving' && Date.now() - lease.acquiredAt > 5000) {
            let live = true;
            try { live = !!OFAI.isGenerating || anyRunActive(); } catch { live = true; }
            if (!live) { lease.stopped = true; return; }
        }
        lease.inflight = true;
        try {
            await withTimeout(writeLeaseBody(lease, false), 1500, 'claim-heartbeat');
            lease.lastBeatAt = Date.now();
            RT.leaseWrites += 1;
        } catch (e) {
            RT.leaseErrors += 1;
            lease.lastErr = String((e && e.message) || e);
        } finally {
            lease.inflight = false;
            if (!lease.stopped && ACTIVE === lease && lease.epoch === epoch) {
                lease.timer = setTimeout(tick, LEASE_HEARTBEAT_MS);
            }
        }
    };
    lease.timer = setTimeout(tick, LEASE_HEARTBEAT_MS);
}

/**
 * 放锁：停心跳 → 等进行中的那一次心跳写完 → 写 `released:true` 标记。
 * 生成结束（正常/失败/被停止）都要调；不调也不会永久卡住，最坏别人等一个 LEASE_STALE_MS 接管。
 * @param {object} [token] claimBeforeSend 返回的回执上的不透明句柄（优先于"当前 ACTIVE"）
 */
export async function releaseSendClaim(token) {
    const lease = token || ACTIVE;
    if (!lease || lease.released) return false;
    if (ACTIVE === lease) { ACTIVE = null; EPOCH += 1; }
    lease.stopped = true;
    if (lease.timer) { try { clearTimeout(lease.timer); } catch { /* ignore */ } lease.timer = 0; }
    const w0 = Date.now();
    while (lease.inflight && Date.now() - w0 < 600) await sleepMs(25);
    lease.released = true;
    try {
        await withTimeout(writeLeaseBody(lease, true), 1200, 'claim-release');
        RT.releases += 1;
        if (lease.__operatorToken) { try { await releaseOperatorRight(lease.__operatorToken); } catch { /* 最坏过期 */ } }
        return true;
    } catch (e) {
        RT.lastReleaseError = String((e && e.message) || e);
        if (lease.__operatorToken) { try { await releaseOperatorRight(lease.__operatorToken); } catch { /* ignore */ } }
        return false;
    }
}

/**
 * 生成结束、进入落盘/回写阶段：把租约标成 `saving` 并立刻续写一次。
 * 对端看到 saving 不会当"还在生成"让位，而是等放锁后接管；这样它刚发的消息不会撞上
 * 本机还没推上服务器的这一轮（33：放锁早于回写完成 → 两端各从 n=6 写 n=8，丢一轮）。
 */
export async function markSendClaimSaving(token) {
    const lease = token || ACTIVE;
    if (!lease || lease.released || lease.stopped) return false;
    lease.phase = 'saving';
    try {
        await withTimeout(writeLeaseBody(lease, false), 1500, 'claim-saving');
        lease.lastBeatAt = Date.now();
        RT.leaseWrites += 1;
        return true;
    } catch (e) {
        RT.leaseErrors += 1;
        lease.lastErr = String((e && e.message) || e);
        return false;
    }
}

/** 这一页是否已经替某条会话持着发送租约（生成中的工具续跑直接复用它，不再重复抢锁）。 */
export function hasHeldSendLease(conversationId) {
    const l = ACTIVE;
    return !!(l && !l.released && !l.stopped && String(l.conversationId) === String(conversationId || ''));
}

/**
 * 发送前的裁决（带心跳租约）。
 *
 * @returns {Promise<{ok:boolean, me:boolean, outcome:string, ms:number, winner:string, reason:string}>}
 *   `ok:true, me:true`   → 可以照常发送（本机持锁，生成结束要 releaseSendClaim）
 *   `ok:true, me:false`  → **让位**：不要发送、也不要动用户的消息
 *   `ok:false`           → 判定本身没做成（超时/异常/无证据）→ 调用方**照常发送**
 */
export async function claimBeforeSend(opts = {}) {
    const t0 = Date.now();
    const out = { ok: false, me: true, outcome: 'skipped', ms: 0, winner: '', reason: '' };
    const finishSkip = (outcome) => {
        out.ok = false; out.me = true; out.outcome = outcome; out.ms = Date.now() - t0;
        RT.lastClaim = out;
        return out;
    };
    const finishYield = (outcome, winner) => {
        out.ok = true; out.me = false; out.outcome = outcome; out.winner = String(winner || '');
        out.ms = Date.now() - t0;
        RT.claims += 1; RT.yields += 1; RT.lastClaim = out;
        if (brk('__ofaiClaimNoEvidenceLoses')) { out.ok = false; out.me = true; }
        if (out.ok === true) {
            addLog('两台设备同时发送，本机未发送此条消息',
                '判定=' + out.outcome + '，优先设备=' + out.winner + '，耗时 ' + out.ms + 'ms');
        }
        return out;
    };
    try {
        // 关掉时直接放行（用户选择）。
        if (opts.enabled === false) return finishSkip('disabled');
        // 反向控制 `__ofaiClaimAlwaysWin`（**只有测试台会设置**）：装回"从不裁决"的行为。
        if (brk('__ofaiClaimAlwaysWin')) { out.ok = true; out.me = true; out.outcome = 'mutant-always-win'; RT.lastClaim = out; return out; }
        // 单机 / 没开多端同步：没必要让每次发送都等一个稳定窗。
        if (!opts.force && !accountSyncEnabled()) return finishSkip('sync-off');
        const id = opts.identity || claimIdentity();
        if (!id.clientId) return finishSkip('no-identity');
        const conversationId = String(opts.conversationId || '');
        if (!conversationId) return finishSkip('no-conversation');
        const myWinner = claimWinnerId(id.deviceId, id.clientId);
        const sentAt = Number(opts.sentAt) || Date.now();
        const timeoutMs = Math.max(1500, Number(opts.timeoutMs) || 9000);
        const deadline = t0 + timeoutMs;
        const name = String(opts.leaseName || leasePath(conversationId));
        const uploadOp = opts.upload || uploadText;
        const fetchOp = opts.fetchText || fetchText;
        const lease = {
            name, nonce: 'lease_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
            conversationId, deviceId: id.deviceId, clientId: id.clientId, sentAt,
            beat: 0, stopped: true, inflight: false, timer: 0, released: false,
            phase: 'generating',
            acquiredAt: 0, epoch: 0, lastBeatAt: 0, lastErr: '', uploadOp,
        };
        const writeLease = async (released) => {
            await withTimeout(Promise.resolve(writeLeaseBodyWith(uploadOp, lease, released)), 1500, 'claim-write');
        };
        const readLease = async () => {
            let text = '';
            try { text = String(await withTimeout(Promise.resolve(fetchOp(name)), 1500, 'claim-read')); }
            catch { return { ok: false, reason: 'read-error', lease: null }; }
            return parseLease(text);
        };
        const isMine = (l) => !!l && String(l.winner) === myWinner;

        let acquired = false, yielded = false, winner = '', outcome = '';
        for (let attempt = 0; attempt < 8 && Date.now() < deadline; attempt += 1) {
            await writeLease(false);
            await sleepMs(Math.min(LEASE_SETTLE_MS, Math.max(0, deadline - Date.now())));
            const r = await readLease();
            if (!r.ok) { outcome = 'no-evidence:' + r.reason; break; }
            if (isMine(r.lease)) { acquired = true; outcome = 'lease-acquired'; break; }
            if (r.lease.released) { outcome = 'takeover-released'; continue; }
            // 看到别人的锁：盯着它看一会儿。还在变 = 对方在续约（真在生成）→ 让位；
            // 连续 LEASE_STALE_MS 没动 = 对方已经停了/崩了 → 下一轮接管。
            let last = r.lease;
            const watchStart = Date.now();
            let changed = false, mineNow = false, stale = false;
            while (Date.now() < deadline) {
                await sleepMs(160);
                const rr = await readLease();
                if (!rr.ok) continue;
                if (isMine(rr.lease)) { mineNow = true; break; }
                if (rr.lease.released) { stale = true; break; }
                // 对方已经生成完、只是还在落盘/推服务器：它马上会放锁，不该让用户这条白点一次。
                // 继续盯着（不把心跳节拍变化当成"对方正在生成"），直到 released 或超时。
                if (rr.lease.phase === 'saving') { last = rr.lease; continue; }
                if (leaseChanged(last, rr.lease)) { changed = true; last = rr.lease; break; }
                if (Date.now() - watchStart >= LEASE_STALE_MS) { stale = true; break; }
            }
            if (mineNow) { outcome = 'register-is-mine'; continue; }
            if (changed) { yielded = true; winner = last.winner; outcome = 'yield-active-other'; break; }
            if (stale) { outcome = 'takeover-stale'; continue; }
            yielded = true; winner = last.winner; outcome = 'yield-other-busy'; break;
        }
        if (!acquired) {
            if (yielded) return finishYield(outcome, winner);
            out.ms = Date.now() - t0;
            out.outcome = outcome || 'not-acquired';
            out.ok = false; out.me = true;
            RT.claims += 1; RT.lastClaim = out;
            if (/^no-evidence:/.test(out.outcome)) {
                // 反向控制 `__ofaiClaimNoEvidenceLoses`：故意让它看起来像输了，证明断言真在盯。
                if (brk('__ofaiClaimNoEvidenceLoses')) { out.ok = true; out.me = false; }
                addLog('未能确定两台设备的发送顺序，本机继续发送', out.outcome);
            }
            return out;
        }
        // 旧版会话锁只负责兼容“同时点发送”的先到先得；真正跨所有修改入口的操作权是账号级的这一把。
        // 例如另一台设备正在跑脚本/改原生资料，它持有账号操作权 → 这里必须让位，不能只拿会话锁就发。
        let operator = null;
        try { operator = await acquireOperatorRight({ reason: 'send', conversationId, keepAlive: false }); }
        catch (e) { operator = { granted: false, outcome: 'yield-operator-error:' + String((e && e.message) || e).slice(0, 80) }; }
        if (!operator || operator.granted !== true) {
            try { await releaseSendClaim(lease); } catch { /* ignore */ }
            return finishYield((operator && operator.outcome) || 'yield-operator-active', (operator && (operator.holder || operator.owner)) || winner);
        }
        lease.__operatorToken = operator.token || null;
        // 拿到锁：登记为当前 ACTIVE 并立刻开始续约。
        EPOCH += 1;
        const epoch = EPOCH;
        if (ACTIVE && ACTIVE !== lease) {
            ACTIVE.stopped = true;
            if (ACTIVE.timer) { try { clearTimeout(ACTIVE.timer); } catch { /* ignore */ } }
            ACTIVE = null;
        }
        lease.epoch = epoch;
        lease.stopped = false;
        lease.acquiredAt = Date.now();
        ACTIVE = lease;
        out.ok = true; out.me = true; out.outcome = outcome; out.winner = myWinner;
        out.ms = Date.now() - t0;
        try { Object.defineProperty(out, '_lease', { value: lease, enumerable: false }); } catch { out._lease = lease; }
        RT.claims += 1; RT.lastClaim = out;
        startHeartbeat(lease, epoch);
        return out;
    } catch (e) {
        // **判定失败绝不许挡住发送**：如实记下来，但 `ok:false / me:true` 让调用方照常发。
        RT.lastError = (e && e.message) || String(e);
        out.ok = false;
        out.me = true;
        if (brk('__ofaiClaimNoEvidenceLoses')) { out.ok = true; out.me = false; }
        out.outcome = 'error:' + RT.lastError;
        out.ms = Date.now() - t0;
        RT.lastClaim = out;
        addLog('未能确定两台设备的发送顺序，本机继续发送', RT.lastError);
        return out;
    }
}

/** 心跳/接管/放锁共用的正文写入（与 writeLeaseBody 同口径，但上传函数可由测试注入）。 */
function writeLeaseBodyWith(uploadOp, lease, released) {
    return uploadOp(lease.name, leasePayload({
        clientId: lease.clientId,
        deviceId: lease.deviceId,
        conversationId: lease.conversationId,
        nonce: lease.nonce,
        beat: lease.beat++,
        released: released === true,
        sentAt: lease.sentAt,
        phase: lease.phase || 'generating',
    }));
}

/** 让位之后要做什么：把状态说清楚 + 弹一句提示（输入框里的字原样还在）。 */
export function noteYielded(claimResult, opts = {}) {
    const opBusy = /operator/.test(String(claimResult && claimResult.outcome || ''));
    const msg = opBusy
        ? '另一台设备正在操作，这一轮没有执行；你输入的内容仍在输入框中。'
        : '另一台设备正在这条会话里发送，这条没有发出去；你输入的内容仍在输入框中。';
    try {
        const { setStatus } = opts;
        if (typeof setStatus === 'function') setStatus(msg, '#ff9800');
    } catch { /* 状态栏画不出来不影响主流程 */ }
    try { toast('info', msg); } catch { /* toast 不可用不影响主流程 */ }
    try {
        if (typeof opts.onYield === 'function') opts.onYield(claimResult);
    } catch { /* ignore */ }
}
