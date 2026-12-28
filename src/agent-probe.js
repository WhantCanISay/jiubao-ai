/**
 * 推荐子agent 的两个"按一下会真的发请求"的按钮：连接（取模型列表）、测试（跑一次）。
 *
 * 单独一个模块的理由：这两件事会**花用户的额度和钱**，所以它们的失败、超时、以及
 * "这台酒馆没有那个接口"都必须能被单独测到 —— 塞进 settings.js 就只能靠手点。
 * 这里不碰 DOM：返回结果，由设置面板决定怎么显示。
 */
import { findConnectionProfileById, postChatCompletion, resolveWorkerApiSnapshot } from './api.js';
import { assistantTextOf } from './stream.js';
import { getCtx } from './state.js';
import {
    applyAgentUrl, newAgentId, normalizeRecommendedAgent, upstreamUrlForSource,
} from './recommended-agents.js';

/** 酒馆的"列出模型"接口（实测存在于 src/endpoints/backends/chat-completions.js:551）。 */
export const MODEL_LIST_URL = '/api/backends/chat-completions/status';

function str(v) {
    return v == null ? '' : String(v);
}

/**
 * 发请求用的头。
 *
 * ⚠️ **必须用当前页面的实时 ctx，不能用快照里的。** 实测踩过：快照在入库时会把 `ctx`
 * 剔掉（它带 DOM/循环引用，留着会把设置写坏，见 recommended-agents.js 的 persistableSnapshot），
 * 于是这里退回了最小集 —— 而酒馆要 `X-CSRF-Token`，缺了就是
 * `403 ForbiddenError: Invalid CSRF token`（用户点「连接」看到的就是这个）。
 * 两件事都得成立：**存的时候不能带 ctx，发的时候必须用实时 ctx。**
 * （顺带一提：快照现在已经不存了，这条依然是"发请求时用实时 ctx"的理由。）
 */
function requestHeadersFor(snapshot) {
    // 反向控制 `__ofaiSnapshotHeaders`（**只有测试台会设置**，生产永不设置）：
    // 装回"从快照里取 ctx"的旧行为 —— 而快照入库时 ctx 已经被剔掉，于是头里没有 CSRF，
    // 用来证明上面那条"必须用实时 ctx"的断言真的在盯。
    if (globalThis.__ofaiSnapshotHeaders === true) {
        const c = snapshot && snapshot.ctx;
        if (c && typeof c.getRequestHeaders === 'function') {
            try { return c.getRequestHeaders(); } catch { /* fallthrough */ }
        }
        return { 'Content-Type': 'application/json' };
    }
    try {
        const ctx = getCtx();
        if (ctx && typeof ctx.getRequestHeaders === 'function') return ctx.getRequestHeaders();
    } catch { /* 退回最小集 */ }
    return { 'Content-Type': 'application/json' };
}

/**
 * 从快照里挑出"这个接口是谁"那几个字段。
 * 刻意只抄这些：`/status` 那个 handler 只读这几个（见上面那行注释里的位置），
 * 多抄 body 反而可能把不该发的字段（比如 include_body 模板）发过去。
 */
export function apiFieldsOf(snapshot) {
    const oai = (snapshot && snapshot.oai) || {};
    const body = { chat_completion_source: str((snapshot && snapshot.source) || oai.chat_completion_source) };
    if (oai.reverse_proxy) body.reverse_proxy = oai.reverse_proxy;
    if (oai.proxy_password) body.proxy_password = oai.proxy_password;
    if (oai.base_url) body.base_url = oai.base_url;
    if (oai.custom_url) body.custom_url = oai.custom_url;
    if (oai.custom_include_headers) body.custom_include_headers = oai.custom_include_headers;
    if (snapshot && snapshot.secretId) body.secret_id = snapshot.secretId;
    return body;
}

/** 模型列表里的每一条，尽量取成人看得懂的字符串数组。 */
function modelsFromPayload(payload) {
    if (!payload) return [];
    const arr = Array.isArray(payload) ? payload
        : (Array.isArray(payload.data) ? payload.data
            : (Array.isArray(payload.models) ? payload.models : null));
    if (!arr) return [];
    const out = [];
    for (const it of arr) {
        const id = (it && typeof it === 'object')
            ? str(it.id || it.name || it.model || it.slug || '')
            : str(it);
        if (id) out.push(id);
    }
    return [...new Set(out)];
}

/**
 * 取这个配置能用的模型列表。返回 { ok, models, error }。
 *
 * ⚠️ 失败就说清楚是哪一步失败的（HTTP 码 / 不是 JSON / 空列表），
 * 不要笼统地报"连接失败"——用户要据此决定是改 URL、改 key，还是干脆手填模型名。
 */
export async function fetchModelList(snapshot, { timeoutMs = 20000 } = {}) {
    const fields = apiFieldsOf(snapshot);
    if (!fields.chat_completion_source) {
        return { ok: false, models: [], error: '此配置未指定 API 来源。先在上方选择连接配置，再点击连接。' };
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1000, Number(timeoutMs) || 20000));
    try {
        const res = await fetch(MODEL_LIST_URL, {
            method: 'POST',
            headers: requestHeadersFor(snapshot),
            body: JSON.stringify(fields),
            signal: ac.signal,
        });
        const text = await res.text();
        if (!res.ok) {
            return { ok: false, models: [], error: '获取模型列表失败（HTTP ' + res.status + '）：' + text.slice(0, 160) };
        }
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { return { ok: false, models: [], error: '模型列表响应不是 JSON：' + text.slice(0, 160) }; }
        const models = modelsFromPayload(parsed);
        if (!models.length) {
            // 有的渠道这个接口就是不给列表（返回空）。这时候要如实说"接口在、但没给"，
            // 而不是让人以为"连不上" —— 两者的下一步动作完全不同。
            return { ok: false, models: [], error: '酒馆接口已响应，但未返回模型列表。可手动输入模型名称。' };
        }
        return { ok: true, models, error: '' };
    } catch (e) {
        const msg = (e && e.name === 'AbortError') ? ('超过 ' + timeoutMs + ' 毫秒仍未收到响应') : ((e && e.message) || String(e));
        return { ok: false, models: [], error: '获取模型列表失败：' + msg };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 一条推荐配置**现在**的连接信息。设置里不再存快照，所以每次要用的时候都按 `profileId` 现解析。
 *
 * 返回 `{ ok, snapshot, missing, message }`：
 *   · `ok` —— 拿到了一份能用的快照；
 *   · `missing` —— 这一行写着来源，但那份连接配置**已经不在了**（用户删了）。
 *     这时 `snapshot` 是 null，**不是**"退回当前配置的那一份"。
 *
 * ⚠️ 为什么 missing 必须单独表达：`resolveWorkerApiSnapshot()` 在配置找不到时是**静默退回
 * 当前 API 配置**的（api.js 里 `if (!profile) return live`），这是派遣侧刻意的兜底。
 * 但界面上不能跟着一起兜：那样地址栏会显示**当前那份配置的地址**，而用户以为它是这一行的
 * —— 他会照着它去改，改的却是别的东西。所以这里先问一句"那份配置还在吗"，不在就如实说。
 *
 * `profileId` 为空 = 「当前 API 配置」这一档（用户明明选的就是"当前"，那解析实时配置是**事实**，不是兜底）。
 */
export function agentConnectionSnapshot(agent) {
    const a = agent || {};
    // 这一行上**还带着快照**时就直接用它。正常档走不到这里（normalizeRecommendedAgent 不产出
    // 这个键）—— 它服务的是反向控制 `__ofaiKeepSnapshot`（`?break=keepsnapshot`，装回
    // "快照就存在设置里"的旧世界）和测试台手造的条。留着它，那一档才是忠实的旧行为，
    // 而不是"反向档把派遣也顺带弄坏"。
    if (a.snapshot && typeof a.snapshot === 'object' && !Array.isArray(a.snapshot)) {
        return { ok: true, snapshot: a.snapshot, missing: false, message: '' };
    }
    const profileId = str(a.profileId).trim();
    const presetName = str(a.llmPresetName).trim();
    if (profileId && !findConnectionProfileById(profileId)) {
        return {
            ok: false,
            snapshot: null,
            missing: true,
            // 措辞只陈述事实（哪份配置没了、因此解析不出什么），不说"界面那一栏现在是什么样"——
            // 界面上那一栏还有没有你自己填的地址，只有调用方知道（见 settings-agents.js）。
            message: '找不到连接配置「' + profileId + '」，来源可能已被删除，'
                + '因此无法读取连接信息。重新选择一个连接配置并加载为 agent。',
        };
    }
    let snapshot = null;
    try {
        snapshot = resolveWorkerApiSnapshot(profileId, presetName);
    } catch { snapshot = null; }
    if (!snapshot || typeof snapshot !== 'object') {
        return {
            ok: false,
            snapshot: null,
            missing: true,
            message: '未能从此推荐配置读取连接信息'
                + (profileId ? '（来源「' + profileId + '」）' : '（来源是当前 API 配置）')
                + ' 。缺失的连接信息不会自动补全。',
        };
    }
    return { ok: true, snapshot, missing: false, message: '' };
}

/**
 * 真的调一次这个配置，用来验证"填的东西能不能用"。返回 { ok, text, model, error, ms }。
 *
 * 刻意**不带工具、不要流式**：这一下的目的是验证连通与模型名，越简单越能定位问题；
 * 带上工具或流式会把失败原因搅在一起。也刻意只发一句话，省额度。
 *
 * ⚠️ **必须把当前页面的实时 ctx 贴回快照上。** `postChatCompletion()` 是从
 * `snapshot.ctx` 里取请求头的（`api.js` 的 `requestHeaders(snap.ctx)`），而快照入库时
 * `ctx` 被剔掉了（它带 DOM / 循环引用，留着会把设置写坏）—— 不贴回来就是
 * `403 ForbiddenError: Invalid CSRF token`。用户点「测试」看到的就是这个。
 * 同一个坑在这一轮里踩了两次（先「连接」、后「测试」）：**存的时候不能带 ctx，
 * 每次发请求的时候都必须用实时 ctx** —— 两个发请求的入口都要各自贴一遍，没有共用的地方能兜住。
 * （快照现在已经不存了，这条依然是"发请求时用实时 ctx"的理由。）
 */
export async function testAgentCall(agent, { timeoutMs = 60000 } = {}) {
    const conn = agentConnectionSnapshot(agent);
    if (!conn.ok) {
        return { ok: false, text: '', model: '', error: conn.message, ms: 0 };
    }
    const stored = applyAgentUrl(conn.snapshot, agent && agent.url);
    if (!stored) {
        return { ok: false, text: '', model: '', error: '此配置缺少连接信息。在上方选择连接配置，再点击「加载api预设为agent」。', ms: 0 };
    }
    // 反向控制 `__ofaiNoLiveCtx`（**只有测试台会设置**，生产永不设置）：不贴实时 ctx，
    // 把"拿光秃秃的快照去请求"的旧行为装回去 —— 用来证明下面那条 CSRF 断言真的在盯。
    let liveCtx = null;
    try { liveCtx = getCtx(); } catch { liveCtx = null; }
    const snapshot = (globalThis.__ofaiNoLiveCtx === true || !liveCtx)
        ? stored
        : { ...stored, ctx: liveCtx };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(5000, Number(timeoutMs) || 60000));
    const started = Date.now();
    try {
        const result = await postChatCompletion({
            messages: [
                { role: 'system', content: '这是一次连通性测试。' },
                { role: 'user', content: '只回复两个字：可用' },
            ],
            tools: null,
            // 不传 onDelta ⇒ 非流式（api.js 里 wantStream 要求它是个函数）。
            snapshot: { ...snapshot, model: str(agent && agent.model).trim() || snapshot.model },
            abortSignal: ac.signal,
        });
        const text = assistantTextOf(result);
        return { ok: true, text: str(text).slice(0, 400), model: str((snapshot && snapshot.model) || ''), error: '', ms: Date.now() - started };
    } catch (e) {
        const msg = (e && e.name === 'AbortError') ? ('超过 ' + timeoutMs + ' 毫秒没回来') : ((e && e.message) || String(e));
        return { ok: false, text: '', model: '', error: msg, ms: Date.now() - started };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 这份配置"自己的地址"该显示什么。
 *
 * ⚠️ 不能直接拿 `oai.reverse_proxy`。真机实测踩过：`resolveMainApiSnapshot()` 是
 * `cloneOai(live.oai)` 起手再叠连接配置的 override —— 配置里没写 `reverse_proxy` 时，
 * **页面上当前那个值会原样留下来**。于是用户选了一个 deepseek 配置，地址栏却显示出
 * 另一个渠道遗留的代理地址，看起来"完全不对"，而且它还会被真的发出去。
 *
 * 判据：
 *   · `custom` 源：`custom_url` 就是这份配置的地址，直接用；
 *   · 其它源：只有当它**跟当前 API 面板里的值不一样**时，才说明是这份配置带来的；
 *     一样就说明那个值不是它的 —— 这时**不留空**，改显示这个来源在酒馆里的内置上游地址
 *     （见 recommended-agents.js 的 SOURCE_UPSTREAM_URLS）。
 *
 * ⚠️ 留空是错的（用户原话：「聊天补全来源使用非自定义模式时应做到兼容而不是没有就不填，
 * 例如选DeepSeek后url这栏就是空的」）。空栏位的实际后果是用户以为这份配置坏掉了，
 * 而它其实完全能用 —— 酒馆对每个渠道都写死了上游地址。显示出来他才看得见、也才知道能不能改。
 * 显示出来的这串**不是**要发的覆盖：applyAgentUrl 会把"正好等于内置地址"的那种当没填。
 */
export function urlForSnapshot(snapshot) {
    const oai = (snapshot && snapshot.oai) || {};
    const source = str((snapshot && snapshot.source) || oai.chat_completion_source);
    if (source === 'custom') return str(oai.custom_url);
    const own = str(oai.reverse_proxy);
    if (own) {
        let liveUrl = '';
        try {
            const live = resolveWorkerApiSnapshot('');
            liveUrl = str(((live && live.oai) || {}).reverse_proxy);
        } catch { liveUrl = ''; }
        if (own !== liveUrl) return own;      // 确实是这份配置带来的 ⇒ 照实显示
    }
    // 到这里说明"这份配置自己没有代理地址"（没有，或者那个值只是页面上残留的别人的）。
    // 反向控制 `__ofaiNoSourceUrl`（**只有测试台会设置**，生产永不设置）：
    // 装回"非自定义来源就留空"的旧行为 —— 用来证明"地址栏不是空的"那组断言真的在盯。
    if (globalThis.__ofaiNoSourceUrl === true) return '';
    return upstreamUrlForSource(source);
}

/**
 * 「加载api预设为agent」：按连接配置 id + 补全预设名**现解析一次**，装成一条新的推荐配置。
 *
 * 现解析只为两件事：把模型名和地址**记成这一行自己的两个小字段**（用户要能直接改它们，
 * 那是画在图上的）。设置里**不存快照**（见 recommended-agents.js）—— 连接本身按 profileId
 * 现解析，所以用户回头改酒馆那边的连接配置，这一行跟着变（这正是"来源"该有的语义）。
 *
 * 快照仍然递给 normalizeRecommendedAgent：正常路径它会丢掉（设置里不存），
 * 只有反向控制 `__ofaiKeepSnapshot`（`?break=keepsnapshot`）那一档才会被存下来。
 * 这么写不是为了美化代码，而是让那一档撬动的正是**用户按按钮这条真路**，不是测试台自己造的数据。
 */
export function agentFromProfile(profileId, presetName = '', displayName = '') {
    let snapshot = null;
    try {
        snapshot = resolveWorkerApiSnapshot(profileId, presetName);
    } catch { snapshot = null; }
    const model = snapshot ? str(snapshot.model) : '';
    const url = urlForSnapshot(snapshot);
    return normalizeRecommendedAgent({
        id: newAgentId(),
        name: displayName || (model ? model.slice(0, 24) : '新建 agent'),
        profileId: str(profileId),
        model,
        url,
        llmPresetName: str(presetName),
        snapshot,
    });
}
