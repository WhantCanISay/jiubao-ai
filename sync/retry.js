// 从 sync/base.js 按职责拆出来的：RETRY_AFTER_BASE_MS / BAD_ENTITIES_KEY / BAD_SKIP_AFTER / BAD_BACKOFF_BASE_MS / BAD_BACKOFF_MAX_MS / readBadEntities / writeBadEntities / noteEntityFailure / noteEntityOk / accountSyncBadEntities / RETRY_BACKOFF_CAP_MS / RETRY_AFTER_BUDGET_MS / RETRY_AFTER_MAX_ATTEMPTS / SYNC_RETRY_POLICY / retryStats / syncRetryStats / resetSyncRetryStats / syncRetryDisabled / syncRetryIgnoresStatus / sleep / retryScale / retryBudgetMs / retryCapMs / retryBaseMs / backoffSleep / syncInProgressOf / makeSyncInProgressError / makeUploadError / noteSyncInProgress / uploadWithBackoff
import { addLog } from '../ui/log.js';
import { OFAI } from '../src/state.js';
import { pushAccountPack } from './sync.js';
import { entityNeedsUpload, localEntityIndex } from './auto.js';
import { dumpAllStores } from '../src/persist.js';
// 源文件里自己导出的名字（循环导入，只在函数体里取）
import { ST, accountSyncEnabled, bytesToB64Async, pendingLocalEntities, probeRemoteManifestForPending, requestHeaders, setSyncStatus, textToBytesAsync } from './base.js';

export const RETRY_AFTER_BASE_MS = 1000;      // 服务端没给 Retry-After 时的第一档等待

// ── 个别条目"永远读不回来"的退避记录（只记在本机，不进账号设置）─────────────
// 服务器清单里可能留着一条实际上已经不在的文件。按原来的写法，一条失败就**整份 pack 都不应用**、
// 下一轮再从第一条开始全部重下一遍 —— 每次打开页面都要重下几百个正文、解压几百次，
// 手机上就是持续耗电发热、笔记本拔了电打字都卡。
// 现在：同一条连续失败 2 次以后进入退避（5 分钟起、翻倍、最长一天），退避期内它不参与"缺的清单"，
// 其余条目照常拉、照常应用；到点再试一次，能读到就把标记清掉。
// 数据安全：被跳过的条目**本机本来就没有**，跳过不删任何东西，也不影响两端其它条目。

export const BAD_ENTITIES_KEY = 'ofai:account-sync-bad-entities';

export const BAD_SKIP_AFTER = 2;

export const BAD_BACKOFF_BASE_MS = 5 * 60 * 1000;

export const BAD_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;


export function readBadEntities() {
    try {
        const v = JSON.parse(localStorage.getItem(BAD_ENTITIES_KEY) || '{}');
        return v && typeof v === 'object' ? v : {};
    } catch { return {}; }
}


export function writeBadEntities(map) {
    try {
        const keys = Object.keys(map);
        if (keys.length > 60) {
            keys.sort((a, b) => Number(map[a] && map[a].at) - Number(map[b] && map[b].at));
            keys.slice(0, keys.length - 60).forEach((k) => { delete map[k]; });
        }
        localStorage.setItem(BAD_ENTITIES_KEY, JSON.stringify(map));
    } catch { /* 记不上就退回"每轮都重试"的老行为，只是慢，不影响正确性 */ }
}


export function noteEntityFailure(path, why) {
    if (!path) return;
    const map = readBadEntities();
    const fails = (Number(map[path] && map[path].fails) || 0) + 1;
    const backoff = Math.min(BAD_BACKOFF_MAX_MS, BAD_BACKOFF_BASE_MS * Math.pow(2, Math.max(0, fails - BAD_SKIP_AFTER)));
    map[path] = { fails, at: Date.now(), until: Date.now() + backoff, why: String(why).slice(0, 80) };
    writeBadEntities(map);
}


export function noteEntityOk(path) {
    if (!path) return;
    const map = readBadEntities();
    if (map[path]) { delete map[path]; writeBadEntities(map); }
}

/** 当前记下的"读不回来"条目（给自检/日志看，不影响同步判断）。 */

/** 当前记下的"读不回来"条目（给自检/日志看，不影响同步判断）。 */
export function accountSyncBadEntities() { return readBadEntities(); }

export const RETRY_BACKOFF_CAP_MS = 15000;    // 单次等待上限：服务端给一个离谱的大值也不照抄

export const RETRY_AFTER_BUDGET_MS = 30000;   // **每一次请求**在退避上花的总时长上限

export const RETRY_AFTER_MAX_ATTEMPTS = 6;    // 每一次请求的重试次数上限（含首发）
// 一次性给"退避策略"一个可核对的出口（测试台/诊断用）：判据、上限、当前那次等了多久。
// 为什么要在返回值里带它：光凭"最后成功了"没法区分"退避了 5 秒"和"退避了 0 毫秒"，
// 而这一轮最容易被写错的就是等待时长本身。

export const SYNC_RETRY_POLICY = {
    baseMs: RETRY_AFTER_BASE_MS,
    capMs: RETRY_BACKOFF_CAP_MS,
    budgetMs: RETRY_AFTER_BUDGET_MS,
    maxAttempts: RETRY_AFTER_MAX_ATTEMPTS,
};
/** 本会话最近一次退避的实测记账（测试台/诊断读它；不改行为）。 */

/** 本会话最近一次退避的实测记账（测试台/诊断读它；不改行为）。 */
export const retryStats = { sleeps: 0, waitedMs: 0, lastWaitMs: 0, lastAttempts: 0, gaveUp: 0, waits: [] };

export function syncRetryStats() { return { ...retryStats, waits: retryStats.waits.slice(), policy: SYNC_RETRY_POLICY }; }

export function resetSyncRetryStats() {
    retryStats.sleeps = 0; retryStats.waitedMs = 0; retryStats.lastWaitMs = 0;
    retryStats.lastAttempts = 0; retryStats.gaveUp = 0; retryStats.waits = [];
}
// 退避占满整个预算之后，后面每一条实体再各等 30 秒是没有意义的（一次推送上百条实体）。
// 所以一旦有一条"退避到上限仍被拒"，后续请求的退避预算直接压成 0：
// 它们只再试一次，失败就如实计入"仍待上传"，把状态如实报给用户，而不是吊着界面。
/** 仅供测试台的**反向对照**：把退避重试整个关掉 = 改之前"409 当场失败"的行为。 */

/** 仅供测试台的**反向对照**：把退避重试整个关掉 = 改之前"409 当场失败"的行为。 */
export function syncRetryDisabled() {
    return globalThis.__ofaiNo409Retry === true;
}
/** 仅供测试台的**反向对照**：把"409"这个判据关掉 = 只看 Retry-After（用来证明判据真的在起作用）。 */

/** 仅供测试台的**反向对照**：把"409"这个判据关掉 = 只看 Retry-After（用来证明判据真的在起作用）。 */
export function syncRetryIgnoresStatus() {
    return globalThis.__ofai409IgnoresStatus === true;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

/**
 * 退避等待时长的**钟表标尺**（仅供测试台）。
 *
 * 生产：服务端给了 Retry-After 就照它（再逐次翻倍、封顶 15000），没给就用基准 1000ms。
 * 测试台注入 `__ofai409RetryScaleMs` 时，**变成了两件事**：
 *   ① 服务端没给建议值 → 用这个值当基准（仍然走"退避"这条路，不是"不退避"）；
 *   ② 服务端给了建议值 → 等待时长**照生产公式算出来**，但真正的 `setTimeout` 用这个标尺，
 *      这样"一直 409 到上限"的一档不用真等 50 秒。
 * 记账里 `lastWaitMs` 始终是**生产口径**的等待（不是睡下去的那个毫秒数）——
 * 测试台断言的就是"生产档会等多久"，而不是"测试台上等了多久"。
 */

/**
 * 退避等待时长的**钟表标尺**（仅供测试台）。
 *
 * 生产：服务端给了 Retry-After 就照它（再逐次翻倍、封顶 15000），没给就用基准 1000ms。
 * 测试台注入 `__ofai409RetryScaleMs` 时，**变成了两件事**：
 *   ① 服务端没给建议值 → 用这个值当基准（仍然走"退避"这条路，不是"不退避"）；
 *   ② 服务端给了建议值 → 等待时长**照生产公式算出来**，但真正的 `setTimeout` 用这个标尺，
 *      这样"一直 409 到上限"的一档不用真等 50 秒。
 * 记账里 `lastWaitMs` 始终是**生产口径**的等待（不是睡下去的那个毫秒数）——
 * 测试台断言的就是"生产档会等多久"，而不是"测试台上等了多久"。
 */
export function retryScale() {
    const s = Number(globalThis.__ofai409RetryScaleMs);
    return Number.isFinite(s) && s > 0 ? s : null;
}

export function retryBudgetMs() {
    const explicit = Number(globalThis.__ofai409BudgetMs);
    if (Number.isFinite(explicit) && explicit >= 0) return explicit;
    const s = retryScale();
    // 生产档就是 RETRY_AFTER_BUDGET_MS。注入了标尺时按"至少能走满次数上限"放宽，
    // 否则"一直 409"这一档会先撞预算、测不到次数上限那条判据。
    return s == null ? RETRY_AFTER_BUDGET_MS : Math.max(s * RETRY_AFTER_MAX_ATTEMPTS, RETRY_AFTER_BUDGET_MS);
}

export function retryCapMs() {
    return RETRY_BACKOFF_CAP_MS;
}

export function retryBaseMs() {
    const s = retryScale();
    return s == null ? RETRY_AFTER_BASE_MS : s;
}
/** 真正睡下去多久：生产 = 计划值；测试台 = 标尺（只为省时间，不改判据）。
 *  `rec`（可选）：这一次上传/删除**自己的**退避小账本 —— 并发时按条目分开记，
 *  免得几条链混进同一个数字里（测试台要断言"这条退了多久"）。 */

/** 真正睡下去多久：生产 = 计划值；测试台 = 标尺（只为省时间，不改判据）。
 *  `rec`（可选）：这一次上传/删除**自己的**退避小账本 —— 并发时按条目分开记，
 *  免得几条链混进同一个数字里（测试台要断言"这条退了多久"）。 */
export async function backoffSleep(plannedMs, rec) {
    const s = retryScale();
    const actual = s == null ? plannedMs : Math.min(plannedMs, s);
    retryStats.lastWaitMs = plannedMs;
    retryStats.lastAttempts += 1;
    retryStats.sleeps += 1;
    retryStats.waitedMs += plannedMs;
    retryStats.waits.push(plannedMs);
    if (rec && Array.isArray(rec.waits)) rec.waits.push(plannedMs);
    // 诊断用（生产里没人读）：把每一次退避的**生产口径毫秒**按顺序记在一个全局数组里。
    // 与 retryStats.waits 的区别：这个可以被测试台单独清零，用来量"就从这里开始数"。
    if (globalThis.__ofai409Trace) globalThis.__ofai409Trace.push(plannedMs);
    await sleep(actual);
}

/**
 * 这个响应是不是"服务端正在同步，请稍后"？
 * @returns {{hit:boolean, retryAfterMs:number|null, evidence:object}}
 */

/**
 * 这个响应是不是"服务端正在同步，请稍后"？
 * @returns {{hit:boolean, retryAfterMs:number|null, evidence:object}}
 */
export function syncInProgressOf(res) {
    if (!res) return { hit: false, retryAfterMs: null, evidence: {} };
    const status = Number(res.status) || 0;
    let raMs = null;
    if (res.headers && typeof res.headers.get === 'function') {
        const raw = res.headers.get('retry-after');
        const sec = Number(raw);
        // ⚠️ 必须判 `raw != null && raw !== ''`：`Number(null)` 和 `Number('')` 都是 **0**，
        // 而 0 是有限数 —— 不判的话"响应没带这个头"会被当成"建议等 0 秒"，
        // 于是退避变成 0 毫秒（实测踩过：⑦ 那一档量到的等待是 [0]）。
        // `Retry-After` 有两种合法形式（秒数 / HTTP 日期）。这里只认秒数：
        // 解析日期要处理时区，多出来的复杂度换不到正确性。服务端实测给的就是秒数（5）。
        if (raw != null && String(raw).trim() !== '' && Number.isFinite(sec) && sec >= 0) raMs = sec * 1000;
    }
    const statusHit = status === 409 && !syncRetryIgnoresStatus();
    // 有些网关/反代会把状态改写成 429/503 但留着 Retry-After —— 那也是同一个信号的另一种说法。
    const hit = statusHit || (raMs != null && (status === 409 || status === 429 || status === 503));
    return { hit, retryAfterMs: raMs, evidence: { status, retryAfterMs: raMs, statusHit } };
}


export function makeSyncInProgressError(name, attempts, waitedMs, evidence, retryCase) {
    const err = new Error('服务端说正在同步（HTTP ' + evidence.status
        + (evidence.retryAfterMs != null ? ' + Retry-After ' + Math.round(evidence.retryAfterMs / 1000) + ' 秒' : '')
        + '）：退避重试 ' + attempts + ' 次、共等了 ' + Math.round(waitedMs / 1000) + ' 秒后仍然被拒，'
        + '这一条**没有**传上去，下一轮会再试。');
    err.status = evidence.status;
    err.syncInProgress = true;
    err.attempts = attempts;
    err.waitedMs = Math.round(waitedMs);
    err.retryAfterMs = evidence.retryAfterMs;
    err.target = name;
    // 这一条自己的退避序列（生产口径毫秒）——"缺的那几条"各自等了多久要查得到
    if (retryCase && Array.isArray(retryCase.waits)) err.retryWaits = retryCase.waits.slice();
    return err;
}

export function makeUploadError(name, res, detail) {
    const err = new Error('上传 ' + name + ' 失败（HTTP ' + res.status + '）' + (detail ? '：' + detail : ''));
    err.status = res.status;
    return err;
}
/** 把一次 409 记进插件日志 + 状态栏（**界面不许在退避期间显示"已同步"**）。 */

/** 把一次 409 记进插件日志 + 状态栏（**界面不许在退避期间显示"已同步"**）。 */
export function noteSyncInProgress(name, attempt, waitMs, evidence) {
    ST.syncInProgressSeenAt = Date.now();
    try {
        addLog('账号同步：服务器正在同步， ' + Math.round(waitMs / 1000) + ' 秒后重试第 ' + (attempt + 1)
            + ' 次（' + name + '）', JSON.stringify(evidence));
    } catch { /* 日志写不上不能挡住重试 */ }
    setSyncStatus('push', '服务器正在同步， ' + Math.round(waitMs / 1000) + ' 秒后重试（第 ' + attempt
        + ' 次未成功：' + name + '），内容尚未上传');
}

/**
 * 带 409 退避重试的上传。**只对"服务端正在同步"这个信号重试**，别的失败一律原样抛出
 * （网络断了、名字非法、磁盘满 —— 那些重试再多次也是同样的结果，只会让用户多等）。
 *
 * @param {string} name          实体/清单/墓碑/探针的文件名
 * @param {string} body          **已经编码好的** JSON 串（重试时不再重新编码）
 * @param {object} [opts]        { budgetMs?:number, maxAttempts?:number, allowRetry?:boolean }
 * @returns {Promise<object>}    { path }
 */

/**
 * 带 409 退避重试的上传。**只对"服务端正在同步"这个信号重试**，别的失败一律原样抛出
 * （网络断了、名字非法、磁盘满 —— 那些重试再多次也是同样的结果，只会让用户多等）。
 *
 * @param {string} name          实体/清单/墓碑/探针的文件名
 * @param {string} body          **已经编码好的** JSON 串（重试时不再重新编码）
 * @param {object} [opts]        { budgetMs?:number, maxAttempts?:number, allowRetry?:boolean }
 * @returns {Promise<object>}    { path }
 */
export async function uploadWithBackoff(name, body, opts = {}) {
    // ⚠️ body 既可能是字符串（清单/探针/墓碑那些小文件），也可能是**字节**（压缩过的实体正文）。
    // 这里必须分开处理：`textToBytesAsync(new Uint8Array(...))` 会先 `String()` 它，
    // 把 gzip 字节变成 "31,139,8,0,…" 这种**十进制数字文本**（体积还涨到 2.5 倍）。
    // 实测踩过：21,941 字节的 gzip 传上去变成 78,561 字节，前 4 字节是 ASCII 的 "31,1"。
    const packedBytes = (body instanceof Uint8Array)
        ? body
        : await textToBytesAsync(body);
    const payload = JSON.stringify({ name, data: await bytesToB64Async(packedBytes) });
    const budgetMs = Number.isFinite(opts.budgetMs) ? Number(opts.budgetMs) : retryBudgetMs();
    // ⚠️ maxAttempts 与预算都必须**按调用当刻**读（不能在这行就展开成两个定值）：
    // 批量上传时"这一轮已经见过 409"是随着并发任务跑起来才知道的，
    // 早读一步就会让后面那些任务拿着旧预算各等 30 秒（pushAccountPack 的 uploadOpts 靠这个）。
    const maxAttemptsOf = () => (Number.isFinite(opts.maxAttempts) ? Number(opts.maxAttempts) : RETRY_AFTER_MAX_ATTEMPTS);
    const budgetOf = () => (Number.isFinite(opts.budgetMs) ? Number(opts.budgetMs) : retryBudgetMs());
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
        let res = null;
        try {
            res = await fetch('api/files/upload', { method: 'POST', headers: requestHeaders(), body: payload });
        } catch (e) {
            // 传输层失败不是"正在同步"：原样抛（调用方按既有方式如实报错）
            throw e;
        }
        if (res.ok) {
            const out = await res.json().catch(() => ({}));
            return { url: out.path || ('/files/' + name), path: out.path || '' };
        }
        let detail = '';
        try { detail = (await res.text()).slice(0, 200); } catch { /* 正文读不到就算了 */ }
        const sig = syncInProgressOf(res);
        if (!sig.hit || syncRetryDisabled() || opts.allowRetry === false) {
            // 非 409 的失败**不重试**：把它原样带出去（含正文），让上层如实报错。
            // 409 但被显式关掉重试时也一样（反向对照档走这条）。
            const err = makeUploadError(name, res, detail);
            if (sig.hit) { err.syncInProgress = true; err.retryAfterMs = sig.retryAfterMs; }
            if (opts.retryCase && Array.isArray(opts.retryCase.waits)) err.retryWaits = opts.retryCase.waits.slice();
            throw err;
        }
        const suggested = sig.retryAfterMs != null ? sig.retryAfterMs : retryBaseMs();
        // 服务端给了建议值就以它为准（它是"对面那把锁大概还有多久"的唯一证据），
        // 但**逐次翻倍**且不超上限：对面连续被拒说明窗口比它自己估的长。
        // ⚠️ wantMs 必须永远是个有限数：`Retry-After` 缺省时走 retryBaseMs()，
        // 解析失败也走它 —— 一次 NaN 就会让"预算比较"永远为 false（退化成无限重试）。
        const wantMs = Math.min(suggested * Math.pow(2, attempt - 1), retryCapMs());
        const evidence = { ...sig.evidence, retryAfterMs: sig.retryAfterMs, attempt, wantMs };
        if (attempt >= maxAttemptsOf() || waited + wantMs > budgetOf()) {
            retryStats.gaveUp += 1;
            throw makeSyncInProgressError(name, attempt - 1, waited, evidence, opts.retryCase);
        }
        noteSyncInProgress(name, attempt, wantMs, evidence);
        await backoffSleep(wantMs, opts.retryCase);
        waited += wantMs;
    }
}

/**
 * 本机此刻还有几条**没传上去**：走的就是上行集合本身（`localEntityIndex`，它已经带上了
 * §4 的"有墓碑的不传"闸门），再跟服务器清单逐条比 digest/size（`entityNeedsUpload`
 * ——与推送用的**同一套判据**，不抄第二份）。
 *
 * ⚠️ **本函数刻意不看 accountSyncEnabled**：关掉备份开关只是"不再自动传"，
 * 待上传的条数**不会因此变成 0**（那正是用户要看的"哪些还没备份"）。
 *
 * @returns {Promise<{known:boolean, count:number, total:number, text:string, invariant:string,
 *                    unreachableReason:string, checkedAt:number}>}
 */
/**
 * 本机全部实体（与 dumpAllStores + localEntityIndex 等价），但**逐批**做。
 *
 * 为什么需要：`pendingUploadInfo()` 每次都要把本机全部条目哈希一遍来算"几条待上传"，
 * 原来那行是 `localEntityIndex(await dumpAllStores(), …)` —— 一次 `getAll()` 把整库读进内存。
 * 本机 500+ 条、上百 MB 时，点一次「重新统计」就是一次 200 MB 级别的峰值；
 * 真机上这就是"点了没反应/页面卡死"的来源之一，和整库 dump 那条老路同一个毛病。
 *
 * 分批复用的前提：`localEntityIndex` 对 workspaces / conversations / files 是三个互不引用的循环，
 * 所以「按批调用再拼接」与「一次调用」结果逐项相同。
 */

/* 从 base.js 搬来的：pendingUploadInfo —— 估「还有几条待上传」，含一次远端探测。 */

export async function pendingUploadInfo() {
    const total0 = await (async () => {
        try { return await pendingLocalEntities(); }
        catch { return null; }
    })();
    // 反向对照（生产永不设置）：把"算不出来"硬写成 0 —— 正是任务书点名不许做的那件事
    // （拿 0 冒充"都备份好了"）。用来证明"算不出来 ≠ 0"这条断言真的在盯。
    if (globalThis.__ofaiPendingCountZero === true && total0) {
        const n = total0.length;
        return {
            known: true, count: 0, total: n,
            text: '待上传：0 条 —— 本机 ' + n + ' 条与服务器清单逐条一致（digest 与 size 都比过了）',
            invariant: 'clear', unreachableReason: '', checkedAt: Date.now(),
        };
    }
    const unknown = (why, detail) => ({
        known: false, count: -1, total: total0 ? total0.length : -1,
        text: '待上传条数未知（' + why + '）' + (detail ? '。' + detail : ''),
        invariant: 'unknown', unreachableReason: String(why || detail || '读取服务器清单失败'), checkedAt: Date.now(),
    });
    if (!total0) return unknown('读取本机条目列表失败', '');

    const probe = await probeRemoteManifestForPending();
    if (probe.kind === 'unreadable') {
        return unknown(probe.why, probe.detail);
    }
    if (probe.kind === 'no-index') {
        // 清单里没有逐条索引：逐条比对正是这里的判据，所以**如实说算不出来**，
        // 不许拿 0 冒充"都备份好了"。
        return unknown('服务器清单里没有条目索引',
            '无法逐条核对。执行「全部重传到服务器」后，可重新统计待上传条目。');
    }
    if (probe.kind === 'none' && !String(OFAI.settings.accountSyncManifestUrl || '')) {
        // 服务器上确实没有清单（404），而且本机**连同步地址都没配过**。这时两件事一句都别说满：
        // 既不能说"本机全部待上传"（用户可能压根没开同步），更不能说 0。
        // 如实说"没有配置同步地址 → 算不出来"才是这一格的正确台词。
        return unknown('未配置同步地址', '尚未关联服务器备份');
    }
    const remoteEntities = probe.kind === 'entities' ? probe.entities : [];
    const pending = entityNeedsUpload(total0, remoteEntities);
    const count = pending.length;
    const text = count > 0
        ? ('待上传：本机有 **' + count + '** 条尚未备份（共 ' + total0.length + ' 条，已备份 '
            + (total0.length - count) + ' 条）')
        : ('待上传：0 条 —— 本机 ' + total0.length + ' 条与服务器清单逐条一致（digest 与 size 都比过了）');
    return {
        known: true, count, total: total0.length, text,
        invariant: count > 0 ? 'pending' : 'clear',
        unreachableReason: '', checkedAt: Date.now(),
    };
}

/**
 * 待上传的 UI 数据（数量 + 文案），并把结果落到 `OFAI.settings.pendingSync`。
 * 界面只读这一份，不自己去算 —— 判据只有一处，才不会出现"两处各说一个数"。
 *
 * `force=false` 时 2 秒内复用上一次结果：这个函数要把本机全部实体哈希一遍，
 * 而它挂在设置面板的按需刷新上（打开面板、点开关都会触发）。
 * ⚠️ 复用只影响**读数的新鲜度**，不影响口径 —— 算不出来时从不复用出一个 0。
 */

