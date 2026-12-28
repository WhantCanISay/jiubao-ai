/**
 * 实时通道层（Luker 分支）—— 「别的设备正在生成，这台跟着显示」用的那一层。
 *
 * 三条真跨设备的通道，这一版**只做两条**（依据：docs/realtime-sync-recon.md 的实测）：
 *
 *   A · 发现：`GET /api/generation/active?avatar_url=…&file_name=…`
 *        只要知道「哪本聊天」，不用先拿到 job_id 就能发现有任务在跑，并拿到 job id + 当前全文。
 *        （实测 t+588ms 发现；空载 body 11 B。）
 *   S · 订阅：`GET /api/backends/chat-completions/jobs/events-stream?id=…&after_seq=N`
 *        镜像帧流。`status` 帧带**累积正文**（300ms 一跳），终态 `completed` 之后服务端**主动关连接** ——
 *        那个"关连接"是正常收尾，不是错误。断线可以用 `after_seq` 补齐。
 *   W · 投递：`/api/ws-delivery` —— **这一版故意不做**（票 30s 单次、70s 无 pong 被踢、补发要自己管）。
 *
 * 本模块的三条硬规矩（跟项目里其它模块一致）：
 *   1. **拿不到就说拿不到**。探测失败返回 `ok:false, active:null`（null = 不知道），绝不返回
 *      `active:false` 冒充"没有任务"；订阅失败一定回调 `onError`，绝不把"一帧没收到"说成成功。
 *   2. **终态关连接 = 正常结束**（onDone），断线/5xx = 可重连（指数退避 + 上限），4xx = 真错误（onError）。
 *   3. **不重不漏**：按 seq 去重、带 `after_seq` 续订、发现跳号就回头补齐；正文用累积帧整段替换，
 *      增量帧才追加，重复帧不让正文变长。
 *
 * ── 为什么自己读 SSE 流，而不用浏览器原生 `EventSource` ──────────────────────
 * `EventSource` 的重连是它自己发起的，**URL 不能改** —— 重连时带的还是当初那个 `after_seq`，
 * 于是要么从头重放（重复刷屏），要么丢帧，两条都不能接受。自己用 `fetch` + `ReadableStream`
 * 读流，才能在每次重连时把 `after_seq` 改成"我收到哪了"。代价是要自己解析 SSE 分帧（下面有）。
 * `stop()` 用 `AbortController` 真的把连接断开（测试台断言了这一点）。
 *
 * 本轮范围：**只做模块与测试，不接线**（不改任何既有文件、不动真机）。
 * 测试台：`harness_realtime.html`（本地假服务端 + `?break=` 反向控制）。
 */

import { getCtx } from './env.js';

/* ────────────────────────── 接口地址 ────────────────────────── */

export const ROUTES = {
    /** 用聊天标识发现"当前这条聊天有没有正在生成的任务"。 */
    active: '/api/generation/active',
    /** 上面那条的 POST 版本（Luker 也有；GET 404 时当后备入口）。 */
    activeJobs: '/api/backends/chat-completions/jobs/active',
    /** SSE 帧流。 */
    eventsStream: '/api/backends/chat-completions/jobs/events-stream',
};

/** 终态词表。实测只见过 `running` 与 `completed`；其余是按常见命名的**兜底**，见报告"未验证"一节。 */
export const TERMINAL = {
    ok: ['completed', 'complete', 'done', 'success', 'succeeded', 'finished'],
    err: ['error', 'failed', 'failure', 'errored'],
    neutral: ['cancelled', 'canceled', 'stopped', 'aborted', 'interrupted'],
};

/* ────────────────────────── 小工具 ────────────────────────── */

function numOr(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
}

function strOr(v, d = '') {
    return typeof v === 'string' ? v : d;
}

function lower(v) {
    return String(v == null ? '' : v).trim().toLowerCase();
}

function errText(e) {
    return (e && (e.message || e.name)) ? String(e.message || e.name) : String(e);
}

/**
 * 反向控制开关（**测试专用，生产里永不设置**）。
 * 跟项目里既有的做法一致（例如 persist 那条线的 `globalThis.__ofaiNoLivePersist`）：
 * 测试台用 `?break=xxx` 把某条保护关掉，那条断言必须 FAIL —— 证明断言不是空转。
 *
 * 两类：
 *   · 关保护（noDedup / noGapHeal / noAfterSeq / noTerminalDone / noStatusReplace /
 *     noRetry / noStop / noVisibility / noFailReport / noStart）—— 关掉一条**真保护**。
 *   · 变异档（mutXxx）—— 故意注入一个 bug（mutation testing：变异体活着就说明测试太弱）。
 *     只用来给"正常档必然为 0/无重复"这类**缺席型断言**提供失败证据。
 */
function brk(name) {
    try {
        const b = globalThis.__ofaiRealtimeBreak;
        if (!b) return false;
        return Array.isArray(b) ? b.indexOf(name) >= 0 : !!b[name];
    } catch { return false; }
}

function safeCtx(explicit) {
    if (explicit) return explicit;
    try { return getCtx(); } catch { return null; }
}

/** 统一带酒馆的请求头（里面有 csrf）。拿不到就给空对象 —— 同源请求往往也不需要它。 */
function defaultHeaders(ctx) {
    try {
        if (ctx && typeof ctx.getRequestHeaders === 'function') {
            const h = ctx.getRequestHeaders();
            if (h && typeof h === 'object') return h;
        }
    } catch { /* 拿不到就用空的 */ }
    return {};
}

/** base64 → 文本（Luker 的 wire 约定之一是 base64 的 chunk，见 recon §1.2）。 */
function b64ToText(b64) {
    const s = String(b64 == null ? '' : b64).replace(/\s+/g, '');
    if (!s) return '';
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
}

/** 像不像 base64（只是**标记**，不拿它当解码依据 —— 免得把纯英文正文解成乱码还静默）。 */
export function looksLikeBase64(s) {
    const t = String(s == null ? '' : s);
    if (t.length < 8 || t.length % 4 !== 0) return false;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return false;
    try {
        b64ToText(t);
        return true;
    } catch { return false; }
}

/** 把 SSE 里的 `data:` 行还原成 JSON 对象（拿不到 JSON 就原样交出去，不假装解析成功）。 */
function parsePayload(raw) {
    const t = String(raw == null ? '' : raw);
    if (!t) return { payload: null, parseError: '' };
    try {
        return { payload: JSON.parse(t), parseError: '' };
    } catch (e) {
        return { payload: null, parseError: errText(e) };
    }
}

/* ────────────────────────── ① 聊天标识 ────────────────────────── */

/**
 * 取"当前这条聊天"的标识：`{ avatar_url, file_name }`。
 *
 * 依据（不是猜的，是仓库里既有的取法 + recon 的实测请求）：
 *   · 角色头像 —— `ctx.characters[ctx.characterId].avatar`（env.js:419-420 同一取法；
 *     实测的 persist_target 就是 `avatar_url: 'ofai-probe-mirror.png'`）。
 *   · 聊天文件名 —— `ctx.getCurrentChatId()`，退回 `ctx.chatId`（env.js:421 / :508 同一取法），
 *     **必须剥掉 `.jsonl` 后缀**（select-insert.js:80-81 的注释写着"酒馆自己的聊天文件名带后缀"，而实测
 *     的 `file_name` 是不带后缀的那个名字）。
 *
 * 群聊 / 没有角色卡的场合取不到 avatar → 返回 `ok:false`，并说明缺什么。
 * **不编一个空标识去请求** —— 那会把"没法确定是哪本聊天"变成"这本聊天没有任务"。
 */
export function currentChatIdentity(ctxOpt) {
    const ctx = safeCtx(ctxOpt);
    if (!ctx) return { ok: false, reason: 'no_ctx', note: '未能获取酒馆上下文', avatar_url: '', file_name: '', kind: '' };
    // 变异档：把标识整个搞坏（不剥后缀、取错字段、直接说取不到）
    if (brk('mutIdentityRaw')) {
        return { ok: false, reason: 'mutant_raw', note: '(变异档：标识已损坏)', avatar_url: '', file_name: '', charName: '', groupId: '', kind: '' };
    }
    const chid = ctx.characterId != null ? ctx.characterId : ctx.this_chid;
    let ch = null;
    try { ch = chid != null && ctx.characters ? ctx.characters[chid] : null; } catch { ch = null; }
    const avatar_url = strOr(ch && ch.avatar);
    let file_name = '';
    try {
        file_name = String((typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : '') || ctx.chatId || '');
    } catch { file_name = ''; }
    file_name = file_name.replace(/\.jsonl$/i, '').trim();
    const charName = strOr(ch && (ch.name || (ch.data && ch.data.name))) || strOr(ctx.name2);
    const groupId = strOr(ctx.groupId != null ? ctx.groupId : ctx.selected_group);
    const missing = [];
    if (!avatar_url) missing.push(groupId ? '群聊没有角色卡 avatar' : '角色卡 avatar');
    if (!file_name) missing.push('聊天文件名（getCurrentChatId/chatId）');
    // 变异档：取不齐也硬说取齐了（"乐观"地把空标识当有效标识）
    if (brk('mutIdentityOptimistic')) {
        return { ok: true, reason: '', note: '', avatar_url, file_name, charName, groupId, kind: groupId ? 'group' : 'character' };
    }
    return {
        ok: missing.length === 0,
        reason: missing.length ? 'incomplete' : '',
        note: missing.length ? ('聊天标识不完整，缺少：' + missing.join('、')) : '',
        avatar_url,
        file_name,
        charName,
        groupId,
        kind: groupId ? 'group' : 'character',
    };
}

/** 拼成 `/api/generation/active` 要的查询串。 */
export function chatQuery(identity) {
    const id = identity || {};
    const p = new URLSearchParams();
    if (id.avatar_url) p.set('avatar_url', id.avatar_url);
    if (id.file_name) p.set('file_name', id.file_name);
    const s = p.toString();
    return s ? ('?' + s) : '';
}

/* ────────────────────── ② 发现：/api/generation/active ────────────────────── */

/**
 * 从一列 job 里挑"最值得关注"的那个。
 *
 * ⚠️ `excludeIds` 是**必须的**（实测踩过）：`/api/generation/active` 会把这个聊天里
 * **所有**活跃任务都列出来，**包括本机自己刚发起的那一个** —— 服务端不替我们区分
 * （`docs/realtime-sync-recon.md` §5.2 判据 B 明确写了"两台各自 uuid ⇒ 两个 job"）。
 * 不排除自己的话，本机一生成就会被自己判定成"别的设备正在生成（实时镜像中）"，
 * 而用户根本没有第二台设备 —— 这是纯属自己吓自己的假报警。
 */
function pickActiveJob(data, excludeIds) {
    const skip = excludeIds instanceof Set ? excludeIds : new Set(excludeIds || []);
    const idOf = (j) => String((j && (j.id || j.jobId || j.job_id)) || '');
    let list = [];
    if (Array.isArray(data)) list = data;
    else if (Array.isArray(data && data.jobs)) list = data.jobs;
    else if (data && typeof data === 'object' && (data.id || data.jobId || data.job_id || data.status)) list = [data];
    if (skip.size) list = list.filter((j) => !skip.has(idOf(j)));
    if (!list.length) return null;
    const running = list.filter((j) => {
        const s = lower(j && (j.status || j.state));
        return s && TERMINAL.ok.indexOf(s) < 0 && TERMINAL.err.indexOf(s) < 0 && TERMINAL.neutral.indexOf(s) < 0;
    });
    const pool = running.length ? running : list;
    let best = pool[0];
    let bestKey = -Infinity;
    for (const j of pool) {
        const k = numOr(j && (j.updatedAt || j.updated_at || j.lastUpdated || j.endedAt || j.startedAt), 0)
            + numOr(j && (j.last_seq != null ? j.last_seq : j.lastSeq), 0);
        if (k >= bestKey) { bestKey = k; best = j; }
    }
    return { job: best, total: list.length, running: running.length };
}

function normalizeJob(j) {
    const o = j && typeof j === 'object' ? j : {};
    const textField = typeof o.text === 'string' ? 'text'
        : (typeof o.content === 'string' ? 'content'
            : (typeof o.accumulated === 'string' ? 'accumulated' : ''));
    const updatedField = ['updatedAt', 'updated_at', 'lastUpdated', 'endedAt', 'startedAt', 'createdAt']
        .find((k) => Number.isFinite(Number(o[k])));
    return {
        jobId: String(o.id || o.jobId || o.job_id || ''),
        status: strOr(o.status || o.state),
        text: textField ? o[textField] : '',
        textField: textField || '(没有正文字段)',
        updatedAt: updatedField ? numOr(o[updatedField], 0) : 0,
        updatedAtField: updatedField || '(没有时间字段)',
        lastSeq: numOr(o.last_seq != null ? o.last_seq : o.lastSeq, 0),
        rawKeys: Object.keys(o).slice(0, 24),
    };
}

/** 探测结果的空形状。`active:null` = **不知道**（跟 `active:false` 是两回事）。 */
function unknownActive(extra) {
    const base = {
        ok: false,
        active: null,
        jobId: '',
        text: '',
        updatedAt: 0,
        status: '',
        lastSeq: 0,
        count: 0,
        unknown: true,
        via: '',
        error: '通道探测失败',
        chat: null,
    };
    const o = Object.assign(base, extra || {});
    // 反向控制：把"探不到"伪装成"没有任务"（正是本项目修过一轮的"无证据的成功"）。
    if (brk('noFailReport')) {
        return Object.assign({}, o, {
            ok: true, active: false, unknown: false,
            error: '(反向控制 noFailReport：将探测失败显示为「没有任务」)',
            genuineError: o.error,
        });
    }
    return o;
}

/**
 * 「当前这条聊天有没有正在生成的任务？」
 *
 * 返回 `{ ok, active, jobId, text, updatedAt, status, lastSeq, count, via, chat, error }`
 *   · ok=true  → active 是**实测**结果（true/false 都可信）
 *   · ok=false → **active 一定是 null**（不知道）。调用方不许把 null 当 false 用。
 *
 * opts: { ctx, fetch, identity, endpoint:'auto'|'get'|'post', timeoutMs, headers }
 */
export async function activeGeneration(opts = {}) {
    const fetchImpl = opts.fetch || ((...a) => globalThis.fetch(...a));
    const ctx = safeCtx(opts.ctx);
    const identity = opts.identity || currentChatIdentity(ctx);
    // 变异档："不许编"那几条断言的反向控制。
    if (brk('mutProbeLie')) {
        // 把"探不到"一律说成"有任务在跑"，并且不给错误信息 —— 正是本项目修过一轮的那种假成功。
        return {
            ok: true, active: true, jobId: 'mutant-job', text: '(变异档：模拟正文)', updatedAt: 1,
            status: 'running', lastSeq: 1, count: 1, runningCount: 1, unknown: false,
            via: ROUTES.active, chat: identity, tried: [], error: '',
        };
    }
    if (brk('mutProbePessimist')) {
        // 反过来：成功也说成"不知道"（假阴性）。
        return unknownActive({ reason: 'mutant_pessimist', error: '(变异档：始终返回未知状态)', chat: identity });
    }
    if (!brk('mutNoIdentityGuard') && !identity.ok && opts.identity === undefined) {
        // 标识取不齐就不发请求：发了也只能问出"某个空标识没有任务"，那是假结论。
        return unknownActive({ reason: 'no_identity', error: identity.note || '未能获取当前聊天的标识', chat: identity });
    }
    const headers = opts.headers || defaultHeaders(ctx);
    const timeoutMs = numOr(opts.timeoutMs, 8000);
    const mode = opts.endpoint || 'auto';
    const tried = [];

    const attempts = [];
    if (mode === 'auto' || mode === 'get') attempts.push({ kind: 'get', url: ROUTES.active + chatQuery(identity) });
    if (mode === 'auto' || mode === 'post') {
        if (mode === 'post' || !attempts.length) {
            attempts.push({
                kind: 'post',
                url: ROUTES.activeJobs,
                body: {
                    persist_target: {
                        kind: identity.kind === 'group' ? 'group' : 'character',
                        avatar_url: identity.avatar_url,
                        file_name: identity.file_name,
                        char_name: identity.charName || '',
                    },
                },
            });
        }
    }
    /** 走的是哪条路由（不带查询串，调用方拿它落日志/降级判断）。 */
    const routeOf = (at) => (at.kind === 'post' ? ROUTES.activeJobs : ROUTES.active);

    let lastError = '';
    for (const at of attempts) {
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
        let res = null;
        try {
            res = await fetchImpl(at.url, {
                method: at.kind === 'post' ? 'POST' : 'GET',
                headers: Object.assign({}, headers, at.kind === 'post' ? { 'Content-Type': 'application/json' } : {}),
                body: at.kind === 'post' ? JSON.stringify(at.body) : undefined,
                signal: ac ? ac.signal : undefined,
                cache: 'no-store',
            });
        } catch (e) {
            if (timer) clearTimeout(timer);
            lastError = (e && e.name === 'AbortError') ? ('超过 ' + Math.round(timeoutMs / 1000) + ' 秒仍未收到响应') : errText(e);
            tried.push({ via: at.url, error: lastError });
            continue; // 换下一个入口试（auto 时）
        }
        if (timer) clearTimeout(timer);
        let text = '';
        try { text = await res.text(); } catch (e) { lastError = '读响应体失败：' + errText(e); }
        tried.push({ via: at.url, status: res.status, bytes: text.length });

        if (!res.ok) {
            const routeMissing = /Cannot\s+(GET|POST|PUT|DELETE)\s/i.test(text);
            lastError = routeMissing
                ? ('当前酒馆未提供 ' + routeOf(at) + ' 接口（可能是上游官方分支或旧版本）')
                : (routeOf(at) + ' 返回 ' + res.status + '：' + String(text || '').slice(0, 200));
            // 4xx 里只有 404 值得换入口，其余直接如实上报（401/403 换入口也一样）
            if (res.status !== 404 && res.status !== 405) break;
            continue;
        }
        const { payload, parseError } = parsePayload(text);
        if (parseError) {
            return unknownActive({
                via: routeOf(at), reason: 'bad_json', error: '响应不是 JSON：' + parseError,
                chat: identity, tried,
            });
        }
        const picked = pickActiveJob(payload, opts.excludeJobIds);
        if (!picked) {
            return {
                ok: true, active: false, jobId: '', text: '', updatedAt: 0, status: '', lastSeq: 0,
                count: Array.isArray(payload && payload.jobs) ? payload.jobs.length : 0,
                unknown: false, via: routeOf(at), chat: identity, tried, error: '',
            };
        }
        const nj = normalizeJob(picked.job);
        return {
            ok: true,
            active: true,
            jobId: nj.jobId,
            text: nj.text,
            updatedAt: nj.updatedAt,
            status: nj.status,
            lastSeq: nj.lastSeq,
            count: picked.total,
            runningCount: picked.running,
            job: nj,
            unknown: false,
            via: routeOf(at),
            chat: identity,
            tried,
            error: '',
        };
    }

    return unknownActive({ reason: 'request_failed', error: lastError || '两个入口均调用失败', chat: identity, tried });
}

/* ────────────────────────── ③ 订阅：SSE 帧流 ────────────────────────── */

function resolveAfterSeq(opts) {
    if (opts.afterSeq != null) return Math.max(0, numOr(opts.afterSeq, 0));
    if (opts.fromSeq != null) return Math.max(0, numOr(opts.fromSeq, 1) - 1); // fromSeq 含头 → after_seq 排斥它
    return 0;
}

/** 增量正文的解码：**只认明确的字段/编码**，含糊的时候打标记，不静默猜。 */
function decodeDelta(payload, cfg, state) {
    // 变异档：无视帧里的编码标记，一律当纯文本读（用来给"base64 那一帧确实被解码了"提供失败证据）
    if (brk('mutIgnoreEncoding') && payload && typeof payload === 'object') {
        const raw = payload.data != null ? payload.data : (payload.text != null ? payload.text : '');
        return { delta: String(raw), field: 'data(变异：无视编码标记)', ambiguous: false, base64: false };
    }
    if (typeof payload === 'string') return { delta: payload, field: '(原始字符串)', ambiguous: false, base64: false };
    if (!payload || typeof payload !== 'object') return { delta: '', field: '', ambiguous: false, base64: false };
    for (const k of ['delta', 'text', 'content', 'chunk']) {
        if (typeof payload[k] === 'string') return { delta: payload[k], field: k, ambiguous: false, base64: false };
    }
    const d = payload.data;
    if (typeof d !== 'string') return { delta: '', field: '', ambiguous: false, base64: false };
    const enc = lower(payload.encoding || payload.enc);
    if (enc === 'base64' || payload.b64 === true || payload.base64 === true) {
        try { return { delta: b64ToText(d), field: 'data(base64)', ambiguous: false, base64: true }; }
        catch (e) { return { delta: '', field: 'data(base64)', ambiguous: false, base64: true, error: errText(e) }; }
    }
    if (enc === 'utf8' || enc === 'utf-8' || enc === 'text' || enc === 'plain') {
        return { delta: d, field: 'data(text)', ambiguous: false, base64: false };
    }
    // 没有标记：按 cfg.unmarkedData 读，并且**如实标记**这一帧是"读法靠默认值"来的。
    state.unmarkedData++;
    const looks = looksLikeBase64(d);
    if (looks) state.looksBase64++;
    if (cfg.unmarkedData === 'base64') {
        try { return { delta: b64ToText(d), field: 'data(unmarked→base64)', ambiguous: true, base64: true, looksBase64: looks }; }
        catch (e) { return { delta: d, field: 'data(unmarked→base64 解码失败，保留原文)', ambiguous: true, base64: false, looksBase64: looks, error: errText(e) }; }
    }
    return { delta: d, field: 'data(unmarked→text)', ambiguous: true, base64: false, looksBase64: looks };
}

/**
 * 订阅一次生成。
 *
 * `handlers = { onFrame, onStatus, onDone, onError }`
 *   · onFrame(frame)  —— **增量正文**帧（SSE 的 `event:` 那一类）
 *   · onStatus(info)  —— **状态/心跳**帧（`status:` 那一类；带累积正文的也是它；SSE 注释心跳算 kind:'heartbeat'）
 *   · onDone(result)  —— **正常结束**：终态 status（`completed` 等）+ 服务端关连接；或收到 `end` 帧
 *   · onError(err)    —— 真错误：4xx/接口不存在/JSON 解不开/重连次数用尽
 *
 * frame 形状（增量帧）：
 *   `{ kind:'chunk', seq, delta, field, ambiguous, base64, text, lastSeq, replay, gapJump, raw }`
 *   `text` = 应用这一帧**之后**的累积正文（方便调用方整段渲染；status 帧的 text 是权威累积值，整段替换）。
 *
 * `opts`
 *   · `afterSeq`（排斥）/ `fromSeq`（含头）—— 断线回来补齐用；默认 0（从头发）
 *   · `maxRetries`（默认 6）/ `baseMs`（500）/ `capMs`（8000）/ `maxTotalRetries`（默认 30）
 *   · `healGaps`（默认 true）—— 发现 seq 跳号时回头用 after_seq 补
 *   · `unmarkedData`（默认 'text'）—— `payload.data` 没有 encoding 标记时按什么读
 *   · `fetch` / `ctx` / `headers` / `decodeDelta`
 *
 * 返回值：一个**可调用**的句柄
 *   `h()` 或 `h.stop()` —— 停止：其后**不再有任何回调**，并且连接真的被 abort 掉
 *   `h.state()` / `h.stats()` —— 诊断数字（stopped/done/retries/duplicates/gaps/appliedSeqs…）
 */
export function subscribeGeneration(jobId, handlers = {}, opts = {}) {
    const id = String(jobId == null ? '' : jobId).trim();
    const h = {
        onFrame: typeof handlers.onFrame === 'function' ? handlers.onFrame : null,
        onStatus: typeof handlers.onStatus === 'function' ? handlers.onStatus : null,
        onDone: typeof handlers.onDone === 'function' ? handlers.onDone : null,
        onError: typeof handlers.onError === 'function' ? handlers.onError : null,
    };
    const cfg = {
        fetchImpl: opts.fetch || ((...a) => globalThis.fetch(...a)),
        ctx: opts.ctx || null,
        headers: opts.headers || null,
        afterSeq: resolveAfterSeq(opts),
        maxRetries: numOr(opts.maxRetries, 6),
        maxTotalRetries: numOr(opts.maxTotalRetries, 30),
        baseMs: numOr(opts.baseMs, 500),
        capMs: numOr(opts.capMs, 8000),
        healGaps: opts.healGaps !== false,
        maxResyncs: numOr(opts.maxResyncs, 8),
        unmarkedData: opts.unmarkedData === 'base64' ? 'base64' : 'text',
        decodeDelta: typeof opts.decodeDelta === 'function' ? opts.decodeDelta : null,
    };

    /**
     * seq 的三种口径，别混：
     *   · `afterSeq0`  —— 本次订阅的起点（`after_seq` 的原值）。`contiguous` 的初值就是它，
     *                     所以"从 101 开始订阅"不会被误判成"1..100 全部丢了"。
     *   · `contiguous` —— **连续应用到的那个 seq**：保证 (afterSeq0, contiguous] 一个不漏。
     *                     重连/补齐一律带它当 `after_seq`（排斥语义），这样洞才补得上。
     *   · `highestSeq` —— 见过的最大 seq（诊断用；不拿去续订，否则洞会被跳过）。
     */
    const state = {
        chunkFrames: 0,
        statusFrames: 0,
        heartbeats: 0,
        duplicates: 0,
        buffered: 0,
        bufferedTotal: 0,
        debuffered: 0,
        gaps: 0,
        gapJumps: 0,
        resyncs: 0,
        retries: 0,
        connects: 0,
        unsequenced: 0,
        unmarkedData: 0,
        looksBase64: 0,
        staleStatus: 0,
        laggingStatus: 0,
        text: '',
        contiguous: 0,
        highestSeq: 0,
        status: '',
        done: false,
        stopped: false,
        lastError: '',
        seqs: [],
        frameLog: [],
        notes: [],
    };
    let stopped = false;
    let finished = false;
    let attempt = 0;
    let totalRetries = 0;
    let controller = null;
    let reader = null;
    let retryTimer = null;
    let live = false;
    /** 上一次连接是被我们**故意**掐断的（补齐用），它的收尾不该再排一次重连。 */
    let superseded = false;

    state.contiguous = cfg.afterSeq;
    state.highestSeq = cfg.afterSeq;

    /** 跳号时先扣住"未来"的帧，等洞补齐了再按顺序放出来（宁可等一下，也不要顺序乱）。 */
    const pending = new Map();

    function logNote(s) {
        if (state.notes.length < 40) state.notes.push(String(s));
    }

    function snapshotStatus() {
        return {
            chunkFrames: state.chunkFrames,
            statusFrames: state.statusFrames,
            heartbeats: state.heartbeats,
            duplicates: state.duplicates,
            buffered: state.buffered,
            bufferedTotal: state.bufferedTotal,
            debuffered: state.debuffered,
            gaps: state.gaps,
            gapJumps: state.gapJumps,
            resyncs: state.resyncs,
            retries: state.retries,
            connects: state.connects,
            unsequenced: state.unsequenced,
            unmarkedData: state.unmarkedData,
            looksBase64: state.looksBase64,
            staleStatus: state.staleStatus,
            laggingStatus: state.laggingStatus,
            textLen: state.text.length,
            text: state.text,
            contiguous: state.contiguous,
            highestSeq: state.highestSeq,
            afterSeq0: cfg.afterSeq,
            status: state.status,
            done: finished,
            stopped,
            live,
            lastError: state.lastError,
            appliedSeqs: state.seqs.slice(0, 4096),
            notes: state.notes.slice(),
        };
    }

    function emitFrame(frame) {
        if (stopped || finished) return;
        state.frameLog.push({ kind: frame.kind, seq: frame.seq, len: (frame.delta || '').length, status: frame.status || '' });
        if (state.frameLog.length > 200) state.frameLog.shift();
        if (h.onFrame) { try { h.onFrame(frame); } catch (e) { logNote('onFrame 回调出错：' + errText(e)); } }
    }

    function emitStatus(info) {
        if (stopped || finished) return;
        if (h.onStatus) { try { h.onStatus(info); } catch (e) { logNote('onStatus 回调出错：' + errText(e)); } }
    }

    function finish(result) {
        if (finished || stopped) return;
        finished = true;
        state.done = true;
        state.status = result.reason || state.status;
        stopReader();
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        state.notes.push('正常结束：' + (result.reason || '(未返回结束原因)'));
        if (h.onDone) { try { h.onDone(result); } catch (e) { logNote('onDone 回调出错：' + errText(e)); } }
    }

    function fail(message, extra) {
        if (finished || stopped) return;
        // 失败之前先把扣住的帧放出来：它们是真的收到过的数据，不该陪着错误一起被丢掉。
        if (pending.size) {
            logNote('失败前已从缓冲区交付 ' + pending.size + ' 帧（序列可能不连续）');
            flushPending();
        }
        if (finished || stopped) return;
        finished = true;
        state.done = true;
        state.lastError = String(message || '未知错误');
        stopReader();
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        state.notes.push('失败：' + state.lastError);
        if (h.onError) {
            try { h.onError(Object.assign({ message: state.lastError, terminal: true }, extra || {})); }
            catch (e) { logNote('onError 回调出错：' + errText(e)); }
        }
    }

    function stopReader() {
        const r = reader;
        reader = null;
        if (!r) return;
        // 变异档：不接住 cancel() 的拒绝（本轮真的踩过这个 bug：会变成没人处理的 unhandledrejection）
        if (brk('mutUnhandledCancel')) { try { r.cancel(); } catch { /* ignore */ } return; }
        // cancel() 在"流已经出错"时会给一个**被拒绝的 promise**：同步 try/catch 抓不到它，
        // 必须显式吃掉，否则会变成一个没人处理的 unhandledrejection（实测踩到过）。
        try {
            const p = r.cancel();
            if (p && typeof p.catch === 'function') p.catch(() => { /* 流已经坏了，没什么可取消的 */ });
        } catch { /* 已经关了 */ }
    }

    function closeConnection() {
        const c = controller;
        controller = null;
        if (c) { try { c.abort(); } catch { /* ignore */ } }
    }

    /** 重连：指数退避 + 上限；重连时带"我收到哪了"。 */
    function scheduleRetry(why) {
        if (stopped || finished) return;
        if (brk('noRetry')) { fail('（反向控制 noRetry）已跳过重连：' + why, { reason: 'break_no_retry' }); return; }
        totalRetries++;
        state.retries = totalRetries;
        if (attempt >= cfg.maxRetries || totalRetries > cfg.maxTotalRetries) {
            fail('已尝试重连 ' + totalRetries + ' 次，仍未连上：' + why, { reason: 'retries_exhausted' });
            return;
        }
        attempt++;
        const delay = Math.min(cfg.capMs, cfg.baseMs * Math.pow(2, attempt - 1));
        logNote('第 ' + attempt + ' 次重连（' + delay + 'ms 后，after_seq=' + state.contiguous + '）：' + why);
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
    }

    /** 发现洞就立刻回头补：从"连续应用到的那个 seq"续订（排斥语义，所以洞会被重新发过来）。 */
    function requestResync(why) {
        if (stopped || finished) return;
        if (state.resyncs >= cfg.maxResyncs) {
            // 补不动了：把扣住的帧按 seq 顺序放出来，并且**如实记下**这里有洞。
            logNote('补齐次数用尽（' + cfg.maxResyncs + '），将缓冲区中的 ' + pending.size + ' 帧按序交付（序列仍有缺帧）');
            flushPending();
            return;
        }
        state.resyncs++;
        logNote('正在补取缺失帧（' + why + '）：after_seq=' + state.contiguous);
        // 这次是我们**故意**掐断的，别让它被当成掉线又排一次重连（否则会多出一条连接）。
        superseded = true;
        stopReader();
        closeConnection();
        if (retryTimer) clearTimeout(retryTimer);
        attempt = 0;
        retryTimer = setTimeout(() => { retryTimer = null; connect(); }, 0);
    }

    /** 把一个增量帧真正应用掉（追加正文 + 回调）。到这里它的顺序已经是确定的。 */
    function applyChunk(payload, raw, seq, gapJump) {
        state.chunkFrames++;
        const p = payload && typeof payload === 'object' ? payload : null;
        const deltaInfo = cfg.decodeDelta ? cfg.decodeDelta(p, raw) : decodeDelta(payload, cfg, state);
        const delta = strOr(deltaInfo.delta);
        if (delta) state.text += delta;
        // 变异档：正文再拼一遍（"同一帧应用了两次"这个经典 bug）
        if (delta && brk('mutDoubleApply')) { state.text += delta; state.duplicates++; }
        // 变异档：同一个 seq 也往"已应用"表里塞两遍（"去过重表自己重复了"）
        if (seq != null && brk('mutDoubleApply') && state.seqs.length < 4096) state.seqs.push(seq);
        // 变异档：每帧都打 base64 标记（"标记开始乱喊"这个 bug）
        if (brk('mutBase64Flag')) state.looksBase64++;
        // 变异档：每帧都喊一次"跳号"（"没事就回头补齐"这个 bug）
        if (brk('mutGapNoise')) state.gaps++;
        if (seq != null) {
            if (seq > state.highestSeq) state.highestSeq = seq;
            if (seq > state.contiguous) state.contiguous = seq;
            if (state.seqs.length < 4096) state.seqs.push(seq);
        } else {
            state.unsequenced++;
        }
        const frame = {
            kind: 'chunk',
            seq,
            delta,
            field: deltaInfo.field || '',
            ambiguous: !!deltaInfo.ambiguous,
            base64: !!deltaInfo.base64,
            decodeError: deltaInfo.error || '',
            text: state.text,
            lastSeq: state.highestSeq,
            replay: state.connects > 1,
            gapJump: !!gapJump,
            status: '',
            raw: p,
        };
        emitFrame(frame);
        if (brk('mutDoubleApply')) emitFrame(frame);
    }

    /** 把扣住的帧里"现在接得上的"按 seq 顺序放出来。 */
    function drainPending() {
        if (brk('mutNeverDrain')) return;   // 变异档：补齐了也不放行（扣住的帧烂在手里）
        for (;;) {
            const n = state.contiguous + 1;
            if (!pending.has(n)) return;
            const f = pending.get(n);
            pending.delete(n);
            state.buffered = Math.max(0, state.buffered - 1);
            state.debuffered++;
            applyChunk(f.payload, f.raw, n, false);
            if (stopped || finished) return;
        }
    }

    /** 补齐失败时的兜底：按 seq 从小到大把扣住的帧放掉（序里有洞是事实，不假装连续）。 */
    function flushPending() {
        const keys = [...pending.keys()].sort((a, b) => a - b);
        for (const k of keys) {
            const f = pending.get(k);
            pending.delete(k);
            state.buffered = Math.max(0, state.buffered - 1);
            state.gapJumps++;
            applyChunk(f.payload, f.raw, k, true);
            if (stopped || finished) return;
        }
    }

    function applyFrame(kind, payload, raw, sseId) {
        if (stopped || finished) return;
        const p = payload && typeof payload === 'object' ? payload : null;
        let seq = p ? numOr(p.seq, null) : null;
        if (seq == null && sseId !== '' && Number.isFinite(Number(sseId))) seq = Number(sseId);
        const statusWord = lower(p && (p.status || p.state || p.phase));

        if (kind !== 'chunk') { applyNonChunk(kind, p, raw, seq, statusWord); return; }

        /* ── 增量帧：只有它参与定序 ── */
        if (seq == null) { applyChunk(payload, raw, null, false); return; }   // 没有 seq，无从定序（如实计数）
        if (brk('noDedup')) { applyChunk(payload, raw, seq, false); return; } // 反向控制：关掉去重

        if (seq <= state.contiguous) { state.duplicates++; return; }          // 已经连续应用过 → 重复帧
        if (pending.has(seq)) {
            // 洞还没补上，这帧已经在手里了 —— 服务端没有按 after_seq 重发洞里的帧时会出现这种情况。
            state.duplicates++;
            if (state.resyncs >= cfg.maxResyncs) flushPending();
            return;
        }
        if (seq === state.contiguous + 1) { applyChunk(payload, raw, seq, false); drainPending(); return; }

        /* ── 跳号：扣住这一帧，回头把洞补上（不猜"服务端总会重发"） ── */
        state.gaps++;
        logNote('检测到序号跳跃：最后一个连续帧的 seq=' + state.contiguous + '，新到帧的 seq=' + seq);
        if (cfg.healGaps && !brk('noGapHeal')) {
            pending.set(seq, { payload, raw });
            state.buffered++;
            state.bufferedTotal++;
            requestResync('序号跳跃 ' + state.contiguous + '→' + seq);
            return;
        }
        // 关掉补齐（或调用方主动要求不补）：只能跳着应用 —— 序列里就此留洞，如实记下来。
        state.gapJumps++;
        applyChunk(payload, raw, seq, true);
        drainPending();
    }

    /** 状态/心跳/收尾帧：**不参与定序**（它带的是权威累积正文，早到晚到都该立刻生效）。 */
    function applyNonChunk(kind, p, raw, seq, statusWord) {
        if (brk('mutHeartbeatNoise')) state.heartbeats++;   // 变异档：每个状态帧也算一次心跳
        if (kind === 'heartbeat') {
            state.heartbeats++;
            emitStatus({ kind: 'heartbeat', seq, lastSeq: state.highestSeq, status: statusWord, raw: raw });
            return;
        }
        state.statusFrames++;
        if (seq != null && seq > state.highestSeq) state.highestSeq = seq;
        const cum = p && typeof p.text === 'string' ? p.text : null;
        const lastSeqField = p && p.last_seq != null ? numOr(p.last_seq, state.highestSeq) : null;
        if (lastSeqField != null) {
            if (lastSeqField > state.highestSeq) state.highestSeq = lastSeqField;
            // last_seq 是"服务端走到哪了"的元数据，**不当这一帧自己的 seq 用**（否则会被误判成跳号）。
            if (lastSeqField > state.contiguous + 1) state.laggingStatus++;
        }
        if (cum != null) {
            if (brk('noStatusReplace')) {
                state.text += cum; // 反向控制：把累积正文当增量拼接（正文必然重复膨胀）
            } else if (cum.length >= state.text.length) {
                state.text = cum;
            } else {
                state.staleStatus++;
                logNote('收到的累积正文短于本机（' + cum.length + ' < ' + state.text.length + '），已保留较长版本');
            }
        }
        if (statusWord) state.status = statusWord;
        emitStatus({
            kind: kind === 'end' ? 'end' : 'status',
            seq,
            status: statusWord,
            text: state.text,
            cumulative: cum,
            lastSeq: lastSeqField != null ? lastSeqField : state.highestSeq,
            contiguous: state.contiguous,
            raw: p,
        });

        /* ── 终态判定 ── */
        if (brk('noTerminalDone')) return; // 反向控制：把终态当普通 status（关连接就会被当成掉线）
        if (kind === 'end') { finish({ reason: statusWord || 'end_frame', text: state.text, lastSeq: state.contiguous }); return; }
        if (!statusWord) return;
        if (TERMINAL.ok.indexOf(statusWord) >= 0) {
            // 终态之后服务端会主动关连接 —— 那是**正常收尾**，绝不能报成错误。
            finish({ reason: statusWord, text: state.text, lastSeq: state.contiguous });
        } else if (TERMINAL.err.indexOf(statusWord) >= 0) {
            fail('服务端报告任务失败：' + statusWord, { reason: 'job_' + statusWord, status: statusWord, text: state.text });
        } else if (TERMINAL.neutral.indexOf(statusWord) >= 0) {
            // 被取消/中止：连接被服务端正常收尾，算正常结束（不是传输错误）。
            finish({ reason: statusWord, text: state.text, lastSeq: state.contiguous, cancelled: true });
        }
    }

    function handleBlock(block) {
        const lines = String(block).split('\n');
        let name = '';
        let sseId = '';
        const dataLines = [];
        for (const ln of lines) {
            if (!ln) continue;
            if (ln.charAt(0) === ':') { applyFrame('heartbeat', null, ln.slice(1).trim(), ''); continue; }
            const i = ln.indexOf(':');
            const field = i < 0 ? ln : ln.slice(0, i);
            let v = i < 0 ? '' : ln.slice(i + 1);
            if (v.charAt(0) === ' ') v = v.slice(1);
            if (field === 'event') name = lower(v);
            else if (field === 'data') dataLines.push(v);
            else if (field === 'id') sseId = v;
        }
        if (!dataLines.length && !name) return;
        const raw = dataLines.join('\n');
        const { payload, parseError } = parsePayload(raw);
        if (parseError) {
            logNote('某帧的 data 不是 JSON（' + parseError + '），已原样传给 onStatus');
            emitStatus({ kind: 'other', seq: null, parseError, raw: raw.slice(0, 400), lastSeq: state.highestSeq });
            return;
        }
        if (name === 'error') {
            const msg = strOr(payload && (payload.message || payload.error)) || '服务端返回 error 帧';
            const code = strOr(payload && payload.code);
            fail('帧流出错：' + msg + (code ? ('（code=' + code + '）') : ''), { reason: 'error_frame', code, frame: payload });
            return;
        }
        if (name === 'end' || name === 'done' || name === 'complete') { applyFrame('end', payload, raw, sseId); return; }
        if (name === 'status' || name === 'progress' || name === 'state') { applyFrame('status', payload, raw, sseId); return; }
        if (name === 'ping' || name === 'heartbeat') { applyFrame('heartbeat', payload, raw, sseId); return; }
        if (name === 'event' || name === 'chunk' || name === 'message' || name === '') { applyFrame('chunk', payload, raw, sseId); return; }
        // 没见过的帧名：**不丢**，按 status 交出去，并如实记下原名，让调用方自己决定。
        logNote('未知帧名「' + name + '」，已按 status 处理（raw 保留原始内容）');
        applyFrame('status', payload, raw, sseId);
    }

    function streamUrl(after) {
        const p = new URLSearchParams();
        p.set('id', id);
        p.set('after_seq', String(after));
        return ROUTES.eventsStream + '?' + p.toString();
    }

    async function pump(body) {
        const decoder = new TextDecoder();
        let buf = '';
        const r = body.getReader();
        reader = r;
        // 注意：每次循环都拿**局部**的 r，并用 `reader !== r` 判断"这条连接已经被别人关掉了"
        // （stop() / 补齐时会把模块级 reader 置空并 cancel 掉 —— 那条路的收尾是 'stop'，不是错误）。
        const doneHere = () => (stopped || finished || reader !== r);
        const bail = () => {
            try {
                const p = r.cancel();
                if (p && typeof p.catch === 'function') p.catch(() => { /* 已经坏了 */ });
            } catch { /* 已经关了 */ }
            return 'stop';
        };
        for (;;) {
            if (doneHere()) return bail();
            let step;
            try {
                step = await r.read();
            } catch (e) {
                if (doneHere()) return bail();
                return 'error:' + errText(e);
            }
            if (step.done) { if (reader === r) reader = null; return 'closed'; }
            buf += decoder.decode(step.value, { stream: true });
            if (buf.indexOf('\r') >= 0) buf = buf.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
                const block = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                handleBlock(block);
                if (doneHere()) return bail();
            }
        }
    }

    async function connect() {
        if (stopped || finished) return;
        if (!id) { fail('订阅请求缺少 job id', { reason: 'no_job_id' }); return; }
        state.connects++;
        // 续订一律带"连续应用到的那个 seq"（排斥语义）：这样洞补得上，重复的会被去重掉。
        const after = brk('noAfterSeq') ? 0 : state.contiguous;
        const url = streamUrl(after);
        live = true;
        controller = new AbortController();
        const headers = cfg.headers || defaultHeaders(safeCtx(cfg.ctx));
        let res;
        try {
            res = await cfg.fetchImpl(url, {
                method: 'GET',
                headers: Object.assign({ Accept: 'text/event-stream' }, headers),
                signal: controller.signal,
                cache: 'no-store',
            });
        } catch (e) {
            live = false;
            if (stopped || finished) return;
            scheduleRetry('连接失败：' + errText(e));
            return;
        }
        if (stopped || finished) { closeConnection(); return; }

        if (!res || !res.ok) {
            live = false;
            const status = res ? res.status : 0;
            let body = '';
            try { body = await res.text(); } catch { body = ''; }
            if (stopped || finished) return;
            const routeMissing = /Cannot\s+(GET|POST)\s/i.test(body);
            const retryable = status === 408 || status === 425 || status === 429 || status >= 500;
            if (routeMissing) { fail('这台酒馆没有 ' + ROUTES.eventsStream + ' 这个接口（大概是上游官方分支或旧版本）', { reason: 'no_route', status }); return; }
            if (status === 404) { fail('服务端找不到此任务，可能已结束并被清理', { reason: 'job_not_found', jobId: id, status, body: body.slice(0, 300) }); return; }
            if (retryable) { scheduleRetry('HTTP ' + status + '：' + body.slice(0, 160)); return; }
            fail('订阅被拒绝：HTTP ' + status + ' ' + body.slice(0, 200), { reason: 'http_' + status, status });
            return;
        }

        const ctype = (res.headers && typeof res.headers.get === 'function') ? String(res.headers.get('content-type') || '') : '';
        if (ctype && !/text\/event-stream/i.test(ctype)) {
            live = false;
            let body = '';
            try { body = await res.text(); } catch { body = ''; }
            if (stopped || finished) return;
            let hint = '';
            const { payload } = parsePayload(body);
            if (payload && typeof payload === 'object') hint = strOr(payload.error || payload.message);
            fail('此地址未返回帧流（content-type=' + ctype + '）'
                + (hint ? ('：' + hint) : ('：' + body.slice(0, 160))), { reason: 'not_a_stream', status: res.status });
            return;
        }
        if (!res.body || typeof res.body.getReader !== 'function') {
            live = false;
            fail('响应不含可读流，当前浏览器或本次响应可能不支持流式读取', { reason: 'no_body_stream' });
            return;
        }

        // 接上以后把退避重置（有进展就不该继续翻倍惩罚），但总次数上限仍然管着。
        attempt = 0;
        let outcome;
        try {
            outcome = await pump(res.body);
        } catch (e) {
            outcome = 'error:' + errText(e);
        }
        live = false;
        if (stopped || finished) return;
        if (superseded) { superseded = false; return; }   // 补齐时自己掐的，不排重连
        if (outcome === 'stop') return;
        if (outcome === 'closed') {
            // 服务端主动关连接 —— 但**没看到终态**。生成中掉线了，带 after_seq 续订。
            scheduleRetry('连接已关闭，未收到任务结束状态');
            return;
        }
        scheduleRetry('读取帧流出错：' + String(outcome).replace(/^error:/, ''));
    }

    function stop() {
        if (stopped) return snapshotStatus();
        if (brk('noStop')) return snapshotStatus(); // 反向控制：假装停了，其实什么都没做
        stopped = true;
        state.stopped = true;
        live = false;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        stopReader();
        closeConnection();
        return snapshotStatus();
    }

    // 立刻开第一条连接（微任务里开，保证 subscribeGeneration 的返回值先交到调用方手里）。
    Promise.resolve().then(() => {
        if (brk('noStart')) return;
        if (stopped || finished) return;
        return connect();
    }).catch((e) => {
        // 兜底：绝不让一次未捕获的拒绝把整个订阅悄悄弄死（宁可如实报错）。
        fail('订阅时发生意外错误：' + errText(e), { reason: 'unexpected' });
    });

    stop.stop = stop;
    stop.state = snapshotStatus;
    stop.stats = snapshotStatus;
    stop.jobId = id;
    return stop;
}

/* ────────────────── ④ 手机策略：前台实时、后台断开、回前台补齐 ────────────────── */

/**
 * 可见性策略下的镜像（用户定的手机策略）：**前台实时；切后台断开；回前台一次性补齐**。
 *
 * 为什么后台要断开而不是挂着：手机后台可能被冻结/回收，连接会静默死掉；而且挂着也白耗电。
 * 断开时记下"我收到哪了"，回前台用 `after_seq` 续订 —— 服务端有帧缓冲，缺的那段一次补齐。
 *
 * `opts.doc` 可以换一个"像 document 的对象"（测试台用它造可见性），需要 `visibilityState`/`hidden`
 * 和 `addEventListener('visibilitychange')`。
 * 返回值句柄：`h()` / `h.stop()` / `h.state()`。
 */
export function mirrorWhileVisible(jobId, handlers = {}, opts = {}) {
    const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    const h = {
        onFrame: typeof handlers.onFrame === 'function' ? handlers.onFrame : null,
        onStatus: typeof handlers.onStatus === 'function' ? handlers.onStatus : null,
        onDone: typeof handlers.onDone === 'function' ? handlers.onDone : null,
        onError: typeof handlers.onError === 'function' ? handlers.onError : null,
    };
    const m = {
        hides: 0,
        shows: 0,
        catchUps: 0,
        opens: 0,
        skippedHidden: 0,
        resumeFrom: [],
        lastSeqAtHide: 0,
        hidden: false,
        live: false,
        done: false,
        stopped: false,
    };
    let sub = null;
    let stopped = false;
    // 隐藏期间冻结时，浏览器可能连回调都不给；这里用 "隐藏时记下的最高 seq" 当补齐起点。
    let lastSeq = numOr(resolveAfterSeq(opts), 0);

    function isHidden() {
        try {
            if (!doc) return false;
            if (typeof doc.visibilityState === 'string') return doc.visibilityState === 'hidden';
            if (typeof doc.hidden === 'boolean') return doc.hidden;
        } catch { /* 拿不到就当可见 */ }
        return false;
    }

    function open(resume) {
        if (stopped || m.done) return;
        const from = resume ? lastSeq : numOr(resolveAfterSeq(opts), 0);
        m.opens++;
        if (resume) { m.catchUps++; m.resumeFrom.push(from); }
        m.live = true;
        sub = subscribeGeneration(jobId, {
            onFrame: (f) => {
                if (f.seq != null && f.seq > lastSeq) lastSeq = f.seq;
                if (h.onFrame) h.onFrame(f);
            },
            onStatus: (s) => {
                if (s.lastSeq != null && s.lastSeq > lastSeq) lastSeq = s.lastSeq;
                if (h.onStatus) h.onStatus(s);
            },
            onDone: (r) => {
                m.done = true;
                m.live = false;
                if (h.onDone) h.onDone(r);
            },
            onError: (e) => {
                m.live = false;
                if (h.onError) h.onError(e);
            },
        }, Object.assign({}, opts, { afterSeq: from }));
    }

    function close() {
        if (sub) { try { sub.stop(); } catch { /* ignore */ } sub = null; }
        m.live = false;
    }

    function onChange() {
        if (stopped) return;
        const hidden = isHidden();
        if (hidden && !m.hidden) {
            m.hidden = true;
            m.hides++;
            if (sub) {
                try {
                    const st = sub.state();
                    if (st && st.highestSeq > lastSeq) lastSeq = st.highestSeq;
                } catch { /* 拿不到就用回调里记的那个 */ }
            }
            m.lastSeqAtHide = lastSeq;
            if (brk('noVisibility')) return; // 反向控制：假装没看见"标签页切到后台"
            close();
            return;
        }
        if (!hidden && m.hidden) {
            m.hidden = false;
            m.shows++;
            if (brk('noVisibility')) return;
            if (!m.done) open(true);
        }
    }

    if (!brk('noVisibility')) {
        if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onChange);
        try { m.hidden = isHidden(); } catch { m.hidden = false; }
    } else {
        try { m.hidden = false; } catch { /* ignore */ }
    }

    if (!brk('noVisibility') && m.hidden) m.skippedHidden++;
    else open(false);

    function stop() {
        if (stopped) return state();
        stopped = true;
        m.stopped = true;
        close();
        if (!brk('mutKeepListener') && doc && typeof doc.removeEventListener === 'function') {
            try { doc.removeEventListener('visibilitychange', onChange); } catch { /* ignore */ }
        }
        return state();
    }

    function state() {
        let inner = null;
        try { inner = sub ? sub.state() : null; } catch { inner = null; }
        return {
            hides: m.hides, shows: m.shows, catchUps: m.catchUps, opens: m.opens,
            skippedHidden: m.skippedHidden, resumeFrom: m.resumeFrom.slice(),
            lastSeqAtHide: m.lastSeqAtHide, hidden: m.hidden, live: m.live,
            done: m.done, stopped: m.stopped, lastSeq, inner,
        };
    }

    stop.stop = stop;
    stop.state = state;
    stop.stats = state;
    stop.jobId = String(jobId == null ? '' : jobId);
    return stop;
}

/* ────────────────────────── ⑤ 通道探测 ────────────────────────── */

async function readVersionBrief(fetchImpl, headers, timeoutMs) {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
        const res = await fetchImpl('/version', { method: 'GET', headers, signal: ac ? ac.signal : undefined, cache: 'no-store' });
        if (!res || !res.ok) return { ok: false, status: res ? res.status : 0, fork: '', version: '', revision: '' };
        const data = await res.json();
        const agent = String((data && data.agent) || '');
        return {
            ok: true,
            status: res.status,
            agent,
            fork: agent.split(':')[0] || '',
            // 同 channels.js：rc.3 之后 Luker 版本在 lukerVersion，pkgVersion 是酒馆版本
            version: String((data && (data.lukerVersion || agent.split(':')[1])) || (data && data.pkgVersion) || ''),
            revision: String((data && data.gitRevision) || ''),
        };
    } catch (e) {
        return { ok: false, status: 0, fork: '', version: '', revision: '', error: errText(e) };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * 这台酒馆有没有那两条通道？
 *
 * 三档，如实上报：`'yes'`（探到了）/ `'no'`（明确探到没有）/ `'unknown'`（没探出来 —— 网络错、超时、
 * 或者回了个看不懂的状态码）。**unknown 不许当 no 用**：降级到轮询那一级的判断要由调用方按
 * "yes 才走实时"来做。
 *
 * `opts`: { ctx, fetch, headers, identity, timeoutMs（默认 6000）, probe（false = 只认分支名，不发请求） }
 */
export async function channelSupport(opts = {}) {
    const fetchImpl = opts.fetch || ((...a) => globalThis.fetch(...a));
    const ctx = safeCtx(opts.ctx);
    const headers = opts.headers || defaultHeaders(ctx);
    const timeoutMs = numOr(opts.timeoutMs, 6000);
    const identity = opts.identity || currentChatIdentity(ctx);
    const out = {
        ok: true,
        fork: '',
        version: '',
        revision: '',
        isLuker: false,
        active: { state: 'unknown', status: 0, note: '' },
        sse: { state: 'unknown', status: 0, note: '' },
        identity: { ok: identity.ok, avatar_url: identity.avatar_url, file_name: identity.file_name, note: identity.note || '' },
        probedAt: Date.now(),
        notes: [],
    };

    const v = await readVersionBrief(fetchImpl, headers, timeoutMs);
    out.fork = v.fork;
    out.version = v.version;
    out.revision = v.revision;
    out.isLuker = v.fork === 'Luker';
    if (brk('mutForkUnknown')) { out.fork = ''; out.isLuker = false; }   // 变异档：读不出分支
    if (brk('mutForceLuker')) { out.isLuker = true; }                    // 变异档：一律说"检测到 Luker 分支"
    if (!v.ok) out.notes.push('未能读取 /version：' + (v.error || ('HTTP ' + v.status)) + '（分支未知）');
    if (v.fork && !out.isLuker) out.notes.push('分支是 ' + v.fork + '：这两条通道仅在 Luker 中提供，实时镜像可能不可用。');

    if (brk('mutProbeLie')) {   // 变异档：不探就敢说"有"
        out.active.state = 'yes'; out.active.note = '(变异档：未探测即标记为可用)';
        out.sse.state = 'yes'; out.sse.note = '(变异档：没探就说有)';
        return out;
    }
    if (brk('mutProbePessimist')) {   // 变异档：一律说不知道
        out.active.state = 'unknown'; out.active.note = '(变异档：始终标记为未知)';
        out.sse.state = 'unknown'; out.sse.note = '(变异档：一律不知道)';
        return out;
    }

    if (opts.probe === false) {
        out.notes.push('按调用方要求跳过探测（probe:false），两条通道均标记为 unknown');
        return out;
    }

    /* 通道 A：/api/generation/active */
    {
        const url = ROUTES.active + (identity.ok ? chatQuery(identity) : '');
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
        try {
            const res = await fetchImpl(url, { method: 'GET', headers, signal: ac ? ac.signal : undefined, cache: 'no-store' });
            const status = res ? res.status : 0;
            let body = '';
            try { body = await res.text(); } catch { body = ''; }
            out.active.status = status;
            if (res && res.ok) {
                const looksJson = (() => { try { JSON.parse(body); return true; } catch { return false; } })();
                out.active.state = looksJson ? 'yes' : 'unknown';
                out.active.note = looksJson ? '' : 'HTTP 200，但响应不是 JSON';
            } else if (status === 404) {
                out.active.state = /Cannot\s+GET/i.test(body) ? 'no' : 'unknown';
                out.active.note = out.active.state === 'no' ? '路由不存在（express 默认 404）' : '404，但不是"路由不存在"那句';
            } else if (status === 400 || status === 422) {
                out.active.state = 'yes';
                out.active.note = '路由存在（' + status + ' = 请求缺少参数）';
            } else if (status === 401 || status === 403) {
                out.active.state = 'yes';
                out.active.note = '接口存在，但需要登录或相应权限（HTTP ' + status + '）';
            } else {
                out.active.state = 'unknown';
                out.active.note = 'HTTP ' + status + '：' + body.slice(0, 120);
            }
        } catch (e) {
            out.active.note = (e && e.name === 'AbortError') ? ('ms 未收到响应 ' + timeoutMs + 'ms 没回') : errText(e);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /* 通道 S：/api/backends/chat-completions/jobs/events-stream（不带 id 只探"路由在不在"） */
    {
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), Math.min(timeoutMs, 2500)) : null;
        try {
            const res = await fetchImpl(ROUTES.eventsStream, { method: 'GET', headers, signal: ac ? ac.signal : undefined, cache: 'no-store' });
            const status = res ? res.status : 0;
            const ctype = (res && res.headers && typeof res.headers.get === 'function') ? String(res.headers.get('content-type') || '') : '';
            out.sse.status = status;
            if (res && res.ok && /text\/event-stream/i.test(ctype)) {
                out.sse.state = 'yes';
                out.sse.note = '未提供 id，仍收到帧流（content-type=' + ctype + '）';
            } else if (status === 400 || status === 422) {
                out.sse.state = 'yes';
                out.sse.note = '= 缺 id 参数）' + status + ' = 缺 id 参数）';
            } else if (status === 401 || status === 403) {
                out.sse.state = 'yes';
                out.sse.note = '接口在，但要登录/权限（HTTP ' + status + '）';
            } else if (status === 404) {
                let body = '';
                try { body = await res.text(); } catch { body = ''; }
                out.sse.state = /Cannot\s+GET/i.test(body) ? 'no' : 'unknown';
                out.sse.note = out.sse.state === 'no' ? '返回 404，但响应未表明路由不存在：' : '404，但不是"路由不存在"那句：' + body.slice(0, 120);
            } else if (res && res.ok) {
                out.sse.state = 'unknown';
                out.sse.note = 'HTTP 200 但 content-type=' + (ctype || '(空)') + '，不是帧流';
            } else {
                out.sse.state = 'unknown';
                out.sse.note = 'HTTP ' + status;
            }
        } catch (e) {
            out.sse.state = 'unknown';
            out.sse.note = (e && e.name === 'AbortError') ? '探测超时（未提供 id，服务端可能仍在等待）' : errText(e);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    return out;
}

/** 给设置界面/排障用的一句话总结（不夸大：unknown 就写 unknown）。 */
export function describeChannelSupport(s) {
    if (!s) return '尚未探测通道';
    const word = (v) => (v === 'yes' ? '有' : (v === 'no' ? '没有' : '未能确定'));
    return '酒馆分支 ' + (s.fork || '未知')
        + '：发现通道 ' + word(s.active && s.active.state)
        + '、帧流通道 ' + word(s.sse && s.sse.state);
}
