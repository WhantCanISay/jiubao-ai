import { resolveContextWindow, windowKeysOf } from './context-window.js';
import { getCtx } from './env.js';
import { OFAI } from './state.js';
import { cloneJson, looksBrokenJson } from './util.js';
import { presetReadBody } from './preset-io.js';
import { RETRY_POLICY, backoffMs, classifyRequestError, normalizeUnexpectedAbort } from './request-errors.js';
// 采样参数越界要如实记日志（哪个字段、原值多少、被丢掉了）—— 只丢掉不说，
// 用户会以为"我设的参数生效了"，那是另一种误导。
import { addLog } from '../ui/log.js';

const GENERATE_URL = '/api/backends/chat-completions/generate';
// 工具结果截断的说明文案在 truncateToolContent() 里按工具名现拼（要说清被砍掉多少字）。
const DEFAULT_TOOL_CHARS = 12000;
const MIN_TOOL_CHARS = 1500;
// 子代理（task）结论在主对话请求里的可读窗口：对齐 DSH tool-result-pruner 默认的
// threshold 8192 / head 4096 / tail 1024。只改“这一份请求副本”，卡片、历史正文与可回查原文都不删。
export const TASK_RESULT_PREVIEW = Object.freeze({ thresholdChars: 8192, headChars: 4096, tailChars: 1024 });

function safeHeadSlice(s, n) {
    let out = s.slice(0, Math.max(0, n));
    if (out.length && /[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
    return out;
}
function safeTailSlice(s, n) {
    const k = Math.max(0, n);
    let i = Math.max(0, s.length - k);
    if (i > 0 && i < s.length && /[\uDC00-\uDFFF]/.test(s[i])) i += 1;
    return s.slice(i);
}

const MODEL_KEYS = {
    openai: 'openai_model',
    claude: 'claude_model',
    makersuite: 'google_model',
    vertexai: 'vertexai_model',
    openrouter: 'openrouter_model',
    ai21: 'ai21_model',
    mistralai: 'mistralai_model',
    custom: 'custom_model',
    cohere: 'cohere_model',
    perplexity: 'perplexity_model',
    groq: 'groq_model',
    siliconflow: 'siliconflow_model',
    minimax: 'minimax_model',
    electronhub: 'electronhub_model',
    chutes: 'chutes_model',
    nanogpt: 'nanogpt_model',
    deepseek: 'deepseek_model',
    aimlapi: 'aimlapi_model',
    xai: 'xai_model',
    pollinations: 'pollinations_model',
    cometapi: 'cometapi_model',
    moonshot: 'moonshot_model',
    fireworks: 'fireworks_model',
    azure_openai: 'azure_openai_model',
    zai: 'zai_model',
    workers_ai: 'workers_ai_model',
};

function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function str(value) {
    return value == null ? '' : String(value);
}

/**
 * 采样参数的合法范围 —— 口径按各家 OpenAI 兼容接口的**通用约定**：
 *   temperature / temp_openai                    ∈ [0, 2]
 *   top_p                                        ∈ (0, 1]   ← **下界不含 0**（用户真机踩的就是它）
 *   frequency_penalty / presence_penalty         ∈ [-2, 2]
 *   max_tokens（以及被改名的 max_completion_tokens）必须是 ≥ 1 的整数
 *   top_k                                        必须是 ≥ 0 的整数（0 = 关掉；负数/小数不认）
 *   top_a / min_p                                ∈ [0, 1]
 *   repetition_penalty                           ∈ [0, 2]
 *
 * 越界怎么办：**不 clamp、不改数值，直接把字段从请求体里去掉**，让服务端用它自己的默认值。
 *   · 为什么不 clamp：这些值来自用户的酒馆设置（或连接配置），替他改成某个猜出来的数是在动
 *     他的参数；而原来的行为（原样发出去）会被服务端 400 打回、**整轮生成直接没了** ——
 *     那比"这次没带这个参数"严重得多。去掉字段至少还能跑。
 *   · 为什么不静默：只丢掉不说的话，看起来就像"我的 Top P 生效了"，用户根本不知道该改哪里。
 *     所以每丢掉一个都记一条日志，写清字段名、原值、合法范围。
 *   · 后三条（top_k / min_p / repetition_penalty / top_a）是"按来源不同才出现"的那一批，
 *     范围取**最保守**的口径：只丢明确非法的值（负数、超上界、非整数），不去发明新的下界
 *     （比如 repetition_penalty 的 0 在各家文档里含糊，那就留着不动），免得把合法值误杀。
 *
 * 只对**明确越界**的值动手：字段没设 / 不是数字时仍沿用各自默认值（与改动前逐字一致）。
 */
const SAMPLING_SPECS = {
    temperature: { min: 0, max: 2, range: '[0, 2]' },
    top_p: { min: 0, max: 1, exclusiveMin: true, range: '(0, 1]' },
    frequency_penalty: { min: -2, max: 2, range: '[-2, 2]' },
    presence_penalty: { min: -2, max: 2, range: '[-2, 2]' },
    max_tokens: { min: 1, integer: true, range: '≥1 的整数' },
    max_completion_tokens: { min: 1, integer: true, range: '≥1 的整数' },
    top_k: { min: 0, integer: true, range: '≥0 的整数' },
    top_a: { min: 0, max: 1, range: '[0, 1]' },
    min_p: { min: 0, max: 1, range: '[0, 1]' },
    repetition_penalty: { min: 0, max: 2, range: '[0, 2]' },
};

/** buildRequestBody 一开始就摆进 body 的那几个（不分来源都会出现）。 */
const BASE_SAMPLING_KEYS = ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'max_tokens'];
/** 由 applySourceFields 按来源补上的那几个（有的来源才有）。 */
const SOURCE_SAMPLING_KEYS = ['max_completion_tokens', 'top_k', 'top_a', 'min_p', 'repetition_penalty'];

/**
 * 把 body 里**明确越界**的采样参数删掉，返回被丢掉的那份清单
 * （`[{ field, value, range }]`，调用方拿去记日志）。
 *
 * ⚠️ 只处理"键存在且有值"的字段：undefined / null 直接跳过 —— 那种字段本来也不会进 JSON，
 * 删它只会让"没设这个参数"和"设了个非法值"看起来一样，反而说不清。
 */
function stripOutOfRangeSampling(body, keys) {
    const dropped = [];
    // 测试台的反向对照开关（**生产里永不设置**）：置真 = 整个校验关掉、原样发出去 ——
    // 用来证明"越界就不进请求体 / 一定记日志"这些断言真的在盯这件事（见 ?break=nosanitize）。
    if (globalThis.__ofaiNoSamplingSanitize === true) return dropped;
    for (const key of keys) {
        const spec = SAMPLING_SPECS[key];
        if (!spec) continue;
        const v = body[key];
        if (v === undefined || v === null) continue;
        const n = Number(v);
        // 摆进来的不是数字（比如快照被谁塞了个字符串）：也丢掉 —— 宁可这次不带这个参数，
        // 也不发一个我们猜出来的数。正常路径上这几个值都过了 num()，走不到这里。
        const bad = !Number.isFinite(n) ||
            (spec.integer === true && !Number.isInteger(n)) ||
            n < spec.min ||
            n > spec.max ||
            (spec.exclusiveMin === true && n <= spec.min);
        if (!bad) continue;
        delete body[key];
        dropped.push({ field: key, value: v, range: spec.range });
    }
    return dropped;
}

/** 把"丢掉了哪些采样参数"如实写进侧栏日志（字段名 + 原值 + 合法范围）。 */
function logDroppedSampling(dropped) {
    if (!dropped.length) return;
    addLog(
        '采样参数越界，已从这次请求里去掉：'
        + dropped.map((d) => d.field + '=' + str(d.value)).join('、')
        + '（不改数值：越界就不带这个参数，让服务端用它自己的默认值；要带上得把值改回范围内）',
        { dropped: dropped.map((d) => ({ field: d.field, value: d.value, validRange: d.range })) },
    );
}

function isOnlineStatus(status) {
    const s = str(status).trim();
    if (!s) return false;
    const low = s.toLowerCase();
    return low !== 'no_connection' && low !== 'offline' && low !== 'none' && low !== 'false' && low !== 'no';
}

function chatCompletionSettings(ctx) {
    const oai = ctx?.chatCompletionSettings;
    return oai && typeof oai === 'object' ? oai : {};
}

function activeConnectionProfile(ctx) {
    try {
        const list = ctx?.connectionProfiles?.list;
        const named = typeof list === 'function' ? list() : null;
        const cm = ctx?.extensionSettings?.connectionManager;
        const selectedId = cm?.selectedProfile;
        const profiles = Array.isArray(cm?.profiles) ? cm.profiles : (Array.isArray(named) ? named : []);
        if (selectedId) {
            const hit = profiles.find((p) => p && p.id === selectedId);
            if (hit) return hit;
        }
        if (Array.isArray(named) && named.length && selectedId) {
            const hit = named.find((p) => p && p.id === selectedId);
            if (hit) return hit;
        }
        return null;
    } catch {
        return null;
    }
}

function secretIdOf(profile) {
    if (!profile || typeof profile !== 'object') return '';
    return str(profile.secret_id || profile['secret-id'] || profile.secretId).trim();
}

export function modelOfSettings(oai) {
    const source = str(oai?.chat_completion_source);
    const key = MODEL_KEYS[source];
    if (key && oai && oai[key] != null && str(oai[key]).trim()) return str(oai[key]).trim();
    if (oai?.openai_model) return str(oai.openai_model).trim();
    return '';
}

/**
 * 在快照上盖模型名 / 输出长度。
 *
 * responseLength 会同时改 maxTokens 和 maxContext：packContext 算"给提示留多少预算"时
 * 用的是 maxContext - maxTokens，只改 maxTokens 会让预算虚高、提示被撑爆。
 */
export function snapshotWithOverrides(snapshot, { model, responseLength } = {}) {
    const snap = snapshot || readLiveApiSnapshot();
    const nextModel = str(model).trim();
    const len = num(responseLength, 0);
    const hasLen = Number.isFinite(len) && len > 0;
    if (!nextModel && !hasLen) return snap;
    const oai = snap.oai && typeof snap.oai === 'object' ? { ...snap.oai } : {};
    if (nextModel) {
        const key = MODEL_KEYS[snap.source];
        if (key) oai[key] = nextModel;
        if (!key || key === 'openai_model') oai.openai_model = nextModel;
    }
    if (hasLen) oai.openai_max_tokens = Math.floor(len);
    const maxTokens = hasLen ? Math.floor(len) : Math.max(1, Math.floor(num(snap.maxTokens, 300)));
    const maxContext = hasLen
        ? Math.max(maxTokens + 64, Math.floor(num(snap.maxContext, 8192)))
        : num(snap.maxContext, 8192);
    return {
        ...snap,
        model: nextModel || snap.model,
        maxTokens,
        maxContext,
        oai,
    };
}

export function readLiveApiSnapshot() {
    let ctx = null;
    try { ctx = getCtx(); } catch { ctx = null; }
    const oai = chatCompletionSettings(ctx);
    const source = str(oai.chat_completion_source);
    const mainApi = str(ctx?.mainApi || ctx?.main_api);
    const profile = ctx ? activeConnectionProfile(ctx) : null;
    const onlineStatus = ctx?.onlineStatus;
    const maxTokens = Math.max(1, Math.floor(num(oai.openai_max_tokens, 300)));
    const maxContext = Math.max(maxTokens + 64, Math.floor(num(oai.openai_max_context, 8192)));
    return {
        ctx,
        oai,
        mainApi,
        source,
        model: modelOfSettings(oai),
        onlineStatus: onlineStatus == null ? '' : onlineStatus,
        online: isOnlineStatus(onlineStatus),
        secretId: secretIdOf(profile),
        profileName: str(profile?.name),
        profileId: str(profile?.id),
        maxTokens,
        maxContext,
        streamPreset: !!oai.stream_openai,
        showThoughts: oai.show_thoughts !== false,
        available: isChatCompletionsSource(mainApi, source),
    };
}

function cloneOai(oai) {
    if (!oai || typeof oai !== 'object') return {};
    try { return cloneJson(oai); } catch { return { ...oai }; }
}

function snapshotFromOai(live, oai) {
    const next = oai && typeof oai === 'object' ? oai : {};
    const maxTokens = Math.max(1, Math.floor(num(next.openai_max_tokens, live.maxTokens || 300)));
    const maxContext = Math.max(maxTokens + 64, Math.floor(num(next.openai_max_context, live.maxContext || 8192)));
    return {
        ...live,
        oai: next,
        source: str(next.chat_completion_source) || live.source,
        model: modelOfSettings(next) || live.model,
        maxTokens,
        maxContext,
        streamPreset: next.stream_openai != null ? !!next.stream_openai : live.streamPreset,
        showThoughts: next.show_thoughts !== false,
        available: isChatCompletionsSource(live.mainApi, str(next.chat_completion_source) || live.source),
        secretId: live.secretId,
    };
}

function completionPresetBody(name) {
    const resolved = str(name).trim();
    if (!resolved) return null;
    // 两个分支各自怎么给预设，收在 preset-io.js 一处（Luker 的预设接口 / 官方主分支的通用预设管理器）。
    // 拿不到就返回 null —— 调用方据此走别的路，不编造预设内容。
    try {
        const got = presetReadBody(resolved);
        return got?.body && typeof got.body === 'object' ? cloneOai(got.body) : null;
    } catch {
        return null;
    }
}

/**
 * 按 id 或名字找一份连接配置，找不到返回 null。
 *
 * ⚠️ 为什么它得是**公开的**：`resolveMainApiSnapshot()` 在配置找不到时是**静默退回实时配置**
 * （`if (!profile) return live`），这是刻意的兜底（派遣不能因为一个坏 ID 就炸），但调用方
 * 因此分不清"解析到了这份配置"和"那份配置已经不在了 —— 我拿到的是当前页面的配置"。
 * 需要如实交代的时候（推荐子agent 卡上的地址栏、派代理时的地址覆盖）就必须自己先问一句。
 */
export function findConnectionProfileById(id) {
    const want = str(id).trim();
    if (!want) return null;
    try {
        const ctx = getCtx();
        const cm = ctx?.extensionSettings?.connectionManager;
        const profiles = Array.isArray(cm?.profiles) ? cm.profiles : [];
        let extra = [];
        try {
            const listed = ctx?.connectionProfiles?.list;
            extra = typeof listed === 'function' ? (listed() || []) : (Array.isArray(listed) ? listed : []);
        } catch { extra = []; }
        return [...profiles, ...extra].find((p) => p && (String(p.id) === want || String(p.name) === want)) || null;
    } catch {
        return null;
    }
}

function applyApiOverride(oai, override) {
    if (!override || typeof override !== 'object') return oai;
    Object.keys(override).forEach((key) => {
        if (key === 'secret_id') return;
        oai[key] = override[key];
    });
    return oai;
}

function applyConnectionProfileFallback(oai, profile, live) {
    const source = str(profile.api || profile.chat_completion_source || oai.chat_completion_source);
    if (source) oai.chat_completion_source = source;
    const model = str(profile.model || profile.openai_model || profile['openai-model']);
    if (model) {
        const key = MODEL_KEYS[source] || MODEL_KEYS[live.source] || 'openai_model';
        oai[key] = model;
        if (!key || key === 'openai_model') oai.openai_model = model;
    }
    const apiUrl = str(profile['api-url'] || profile.api_url);
    if (apiUrl) {
        if (source === 'custom') oai.custom_url = apiUrl;
        else if (source === 'vertexai') oai.vertexai_region = apiUrl;
        else if (source === 'zai') oai.zai_endpoint = apiUrl;
    }
    if (profile['base-url'] != null || profile.base_url != null) {
        oai.base_url = str(profile['base-url'] || profile.base_url);
    }
    return oai;
}

/**
 * 把"接口返回的整页 HTML"压成一行人话。
 *
 * 530 / 502 / 520 这类错误经常是网关或 Cloudflare 直接甩一整页 HTML 过来。原样塞进 Error，
 * 它就会顺着消息流进对话、再被复制进子 Agent 卡片 —— 用户看到的是满屏 `<!doctype html>`、
 * `<!--[if lt IE 7]>`，三张卡就铺满一屏（2026-11-29 用户截图）。
 *
 * 对用户真正有用的只有三件事：谁的错误页、多大、大概什么意思。原文留在 `err.rawBody` 里，
 * 需要的时候还能查，但默认不往界面上铺。
 */
function humanizeErrorBody(text) {
    const raw = String(text || '');
    const head = raw.slice(0, 4000);
    const looksHtml = /^\s*(<!doctype|<html|<\?xml|<head)/i.test(head) || /<html[\s>]/i.test(head);
    if (!looksHtml) return { html: false, text: raw.slice(0, 240) };
    const m = /<title[^>]*>([\s\S]{0,160}?)<\/title>/i.exec(head);
    const title = m ? String(m[1]).replace(/\s+/g, ' ').trim() : '';
    const who = /cloudflare/i.test(head) ? 'Cloudflare'
        : /nginx/i.test(head) ? 'nginx'
            : /<title[^>]*>\s*(5\d\d|4\d\d)/i.test(head) ? '网关' : '代理/网关';
    return {
        html: true,
        text: '返回的是 ' + who + ' 的 HTML 错误页'
            + (title ? '（' + title + '）' : '')
            + '，共 ' + (raw.length / 1024).toFixed(1) + ' KB，不是模型输出',
        raw: raw.slice(0, 8000),
    };
}

/** 主对话：'' = 酒馆 API 实时配置；否则按已保存连接配置盖渠道/模型/密钥，不改顶栏。 */
export function resolveMainApiSnapshot(presetId) {
    const live = readLiveApiSnapshot();
    let id = str(presetId).trim();
    if (id.startsWith('profile:')) id = id.slice('profile:'.length).trim();
    if (!id) return live;
    const profile = findConnectionProfileById(id);
    if (!profile) return live;
    const oai = cloneOai(live.oai);
    let override = null;
    let requestApi = live.mainApi;
    try {
        const ctx = live.ctx || getCtx();
        const resolve = ctx?.connectionProfiles?.resolve;
        if (typeof resolve === 'function') {
            const packed = resolve({
                profileName: str(profile.name),
                defaultSource: live.source,
                defaultApi: live.mainApi || 'openai',
            });
            override = packed && packed.apiSettingsOverride;
            if (packed && packed.requestApi) requestApi = packed.requestApi;
        }
    } catch { /* 手工合并 */ }
    if (override) applyApiOverride(oai, override);
    else applyConnectionProfileFallback(oai, profile, live);
    const snap = snapshotFromOai({ ...live, mainApi: requestApi }, oai);
    snap.secretId = str(override?.secret_id) || secretIdOf(profile) || live.secretId;
    snap.profileName = str(profile.name) || live.profileName;
    // 窗口是按"设置页那个下拉框"存的，键是连接配置 id；这里把 id 一起带上，
    // 免得下游只能拿显示名去查（查不到 → 设置页填的数静默失效）。
    snap.profileId = str(profile.id) || live.profileId;
    return snap;
}

/** 代理：在当前 API 连接上套对话补全预设的采样/模型。'' = 当前补全槽（即实时 oai）。 */
export function resolveWorkerCompletionSnapshot(presetName) {
    const live = readLiveApiSnapshot();
    const name = str(presetName).trim();
    if (!name || name.startsWith('profile:')) return live;
    const body = completionPresetBody(name);
    if (!body) return live;
    const oai = { ...cloneOai(live.oai), ...cloneOai(body) };
    oai.chat_completion_source = live.source || oai.chat_completion_source;
    if (live.oai) {
        if (live.oai.custom_url != null) oai.custom_url = live.oai.custom_url;
        if (live.oai.base_url != null) oai.base_url = live.oai.base_url;
        if (live.oai.reverse_proxy != null) oai.reverse_proxy = live.oai.reverse_proxy;
    }
    const snap = snapshotFromOai(live, oai);
    snap.secretId = live.secretId;
    snap.profileName = live.profileName;
    return snap;
}

/**
 * 代理：**连接配置**（connection profile）优先的快照。
 *
 * 和补全预设是两条轴：补全预设给"采样参数/模型"，连接配置给"渠道/密钥/模型"。
 * 两者都给时以连接配置为准（先套它，再由 resolveWorkerCompletionSnapshot 叠采样参数）。
 * 名字带前缀会被 resolveMainApiSnapshot 剥掉；空值 = 跟主对话当前连接。
 */
export function resolveWorkerApiSnapshot(name, presetName = '') {
    const clean = str(name).trim().replace(/^profile:/, '');
    const live = readLiveApiSnapshot();
    if (!clean) return resolveWorkerCompletionSnapshot(presetName);
    let base;
    try {
        base = resolveMainApiSnapshot(clean);
    } catch {
        base = live;
    }
    const preset = str(presetName).trim();
    if (!preset) return base;
    const body = completionPresetBody(preset);
    if (!body) return base;
    const oai = { ...cloneOai(base.oai), ...cloneOai(body) };
    oai.chat_completion_source = base.source || oai.chat_completion_source;
    const snap = snapshotFromOai(base, oai);
    snap.secretId = base.secretId;
    snap.profileName = base.profileName;
    return snap;
}

export function resolveGenerateSnapshot(presetName) {
    return resolveMainApiSnapshot(presetName);
}

function isChatCompletionsSource(mainApi, source) {
    if (!source) return false;
    if (mainApi && mainApi !== 'openai') return false;
    return true;
}

export function isOwnClientAvailable(snapshot) {
    const snap = snapshot || readLiveApiSnapshot();
    return !!(snap && snap.available && snap.source);
}

export function copyProtocolMessage(rm) {
    if (!rm || typeof rm !== 'object') return null;
    const role = str(rm.role) || 'user';
    const out = { role };
    if (role === 'assistant' && Array.isArray(rm.tool_calls) && rm.tool_calls.length) {
        out.content = rm.content == null ? null : rm.content;
        out.tool_calls = cloneJson(rm.tool_calls);
    } else if (role === 'tool') {
        out.content = rm.content == null ? '' : rm.content;
        if (rm.tool_call_id) out.tool_call_id = str(rm.tool_call_id);
        if (rm.name) out.name = str(rm.name);
    } else if (Array.isArray(rm.content)) {
        out.content = cloneJson(rm.content);
    } else {
        out.content = rm.content == null ? '' : rm.content;
    }
    if (typeof rm.reasoning === 'string') out.reasoning = rm.reasoning;
    if (typeof rm.reasoning_content === 'string') out.reasoning_content = rm.reasoning_content;
    if (Array.isArray(rm.reasoning_blocks) && rm.reasoning_blocks.length) out.reasoning_blocks = cloneJson(rm.reasoning_blocks);
    if (Array.isArray(rm.reasoning_details) && rm.reasoning_details.length) out.reasoning_details = cloneJson(rm.reasoning_details);
    if (rm.signature) out.signature = rm.signature;
    return out;
}

export function attachToolContinuation(msg, result) {
    if (!msg || !result || typeof result !== 'object') return msg;
    if (Array.isArray(result.reasoningDetails) && result.reasoningDetails.length) {
        msg.reasoning_details = cloneJson(result.reasoningDetails);
    }
    if (Array.isArray(result.reasoningBlocks) && result.reasoningBlocks.length) {
        msg.reasoning_blocks = cloneJson(result.reasoningBlocks);
    }
    if (result.signature) msg.signature = result.signature;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length && typeof result.reasoning === 'string' && result.reasoning) {
        msg.reasoning = result.reasoning;
        msg.reasoning_content = result.reasoning;
    }
    return msg;
}

const IMAGE_PART_TOKENS = 800;

function isImagePart(p) {
    if (!p || typeof p !== 'object') return false;
    if (p.type === 'image_url' || p.type === 'image' || p.image_url) return true;
    return !!(p.source && (p.source.type === 'base64' || p.source.data));
}

export function contentTextOf(content) {
    return contentText(content);
}

function contentText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((p) => {
            if (typeof p === 'string') return p;
            if (p && typeof p.text === 'string') return p.text;
            if (isImagePart(p)) return '[image]';
            if (p && p.type === 'input_audio') return '[audio]';
            if (p && p.type === 'file') return '[file]';
            return '';
        }).join('');
    }
    return str(content);
}

function imagePartCount(content) {
    if (!Array.isArray(content)) return 0;
    return content.filter(isImagePart).length;
}

function stringifyMsg(msg) {
    const bits = [msg?.role || '', contentText(msg?.content)];
    if (msg?.tool_call_id) bits.push(str(msg.tool_call_id));
    if (Array.isArray(msg?.tool_calls)) {
        try { bits.push(JSON.stringify(msg.tool_calls)); } catch { /* ignore */ }
    }
    return bits.join('\n');
}

function estimateTokens(text, ctx) {
    const s = str(text);
    if (typeof ctx?.getTokenCount === 'function') {
        try {
            const n = ctx.getTokenCount(s);
            if (Number.isFinite(n) && n >= 0) return Math.max(1, Math.ceil(n));
        } catch { /* fall through */ }
    }
    // tokenizer 不可用时的估算不能把中文按英文四字符/token：那会把占用少报一半以上。
    // 与流式读数同一口径：CJK 0.6/字、ASCII 字母数字 0.25、空白 0.1、其它标点符号 0.5、emoji 约 1。
    // 这只是后备估算；有 Tavern tokenizer 或 provider usage 时仍以它们为准。
    let t = 0;
    for (const ch of s) {
        const c = ch.codePointAt(0);
        if ((c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x20000 && c <= 0x2ffff)) t += 0.6;
        else if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) t += 0.6;
        else if (c > 0xffff || (c >= 0x1f000 && c <= 0x1faff)) t += 1;
        else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) t += 0.25;
        else if (c <= 32) t += 0.1;
        else t += 0.5;
    }
    return Math.max(1, Math.ceil(t));
}

/**
 * 每条消息估出来的 token 数，按"拼出来的那段正文"记住。
 *
 * 为什么必须有这张表：`getTokenCount` 是**按字符过一遍**的，整份提示词的代价随会话线性涨。
 * 现场量到 124 条 / 17 万 token 一次 7.4 秒 —— 全砸在发送那一帧上，就是"点了发送、
 * AI 还没开口、整页先卡死半分钟"。而提示词每轮只多一两条，其余内容一模一样，
 * 记住每条的结果之后，第二轮起真的只剩新增那一条要算。
 *
 * 键用正文本身而不是消息对象：packContext 每次都给的是拷贝，对象身份变了、正文没变。
 * `ctx` 一换（换模型 / 换 tokenizer）就整表作废 —— 不同 tokenizer 的数字不能混用。
 */
let tokenMemoCtx = null;
const tokenMemo = new Map();
const TOKEN_MEMO_MAX = 8000;

function memoBind(ctx) {
    if (ctx !== tokenMemoCtx) {
        tokenMemo.clear();
        tokenMemoCtx = ctx;
    }
}

function tokensOfText(text, ctx) {
    memoBind(ctx);
    const hit = tokenMemo.get(text);
    if (hit != null) return hit;
    const n = estimateTokens(text, ctx);
    if (tokenMemo.size >= TOKEN_MEMO_MAX) tokenMemo.clear();
    tokenMemo.set(text, n);
    return n;
}

function memoPut(text, ctx, n) {
    memoBind(ctx);
    if (tokenMemo.size >= TOKEN_MEMO_MAX) tokenMemo.clear();
    tokenMemo.set(text, n);
}

/** 换了 tokenizer / 调了模型之后清表（外部会话恢复、切换预设时调）。 */
export function invalidateTokenMemo() {
    tokenMemo.clear();
    tokenMemoCtx = null;
}

function msgTokens(msg, ctx) {
    return tokensOfText(stringifyMsg(msg), ctx) + 6 + imagePartCount(msg?.content) * IMAGE_PART_TOKENS;
}

/**
 * 异步版的单条估算：能走酒馆的 `getTokenCountAsync` 就走它（跑在 worker 里）。
 *
 * 为什么非要异步的那一个：同步 `getTokenCount` 是逐字符在**主线程**上跑的，
 * 实测 5KB 一段 60ms、131 条消息的整份提示词 7.4 秒 —— 它没有分片余地，
 * 因为贵在**一次调用内部**，让出主线程也切不开。异步那版实测 3300 字 9.6ms、
 * 19800 字 15.3ms，而且主线程空着。数字两边一样（差 1 个 token 的口径误差）。
 */
async function msgTokensAsync(msg, ctx) {
    const text = stringifyMsg(msg);
    const memoHit = (() => { memoBind(ctx); return tokenMemo.get(text); })();
    const extra = 6 + imagePartCount(msg?.content) * IMAGE_PART_TOKENS;
    if (memoHit != null) return memoHit + extra;
    if (typeof ctx?.getTokenCountAsync === 'function') {
        try {
            const n = await ctx.getTokenCountAsync(text);
            if (Number.isFinite(n) && n >= 0) {
                const v = Math.max(1, Math.ceil(n));
                memoPut(text, ctx, v);
                return v + extra;
            }
        } catch { /* 掉回同步路径：算得慢，但不会算错 */ }
    }
    return msgTokens(msg, ctx);
}

function isToolPairStart(msg) {
    return !!(msg && msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length);
}

function latestToolPairStart(messages) {
    let i = messages.length - 1;
    while (i >= 0 && messages[i]?.role === 'tool') i -= 1;
    if (i >= 0 && isToolPairStart(messages[i])) return i;
    return -1;
}

function lastUserBefore(messages, beforeIdx) {
    const end = beforeIdx < 0 ? messages.length : beforeIdx;
    for (let j = end - 1; j >= 0; j--) {
        if (messages[j]?.role === 'user') return j;
    }
    return -1;
}

/**
 * 从 messages 里反查每条 tool 消息是**哪个工具**产出的。
 * 为什么需要：截断时要给"怎么拿回全文"的正确指引，而子代理（task）的返回
 * **只存在于那条消息里** —— 对它们说"用 library_read 再读"是错的话，
 * 会把模型带进一条死路（实测：模型照着提示试了几轮，才发现要绕道让代理写文件）。
 */
function toolNamesByCallId(messages) {
    const map = new Map();
    for (const m of (messages || [])) {
        if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
        for (const tc of m.tool_calls) {
            const id = tc && tc.id ? String(tc.id) : '';
            const nm = tc && tc.function && tc.function.name ? String(tc.function.name) : '';
            if (id && nm) map.set(id, nm);
        }
    }
    return map;
}

/**
 * 工具返回过长时**截断并如实说明**。
 *
 * ⚠️ 这里原来只说一句「工具结果过长已截断。需要全文时请用 library_read / get_chat_floor 再读。」
 * 两个问题：
 *   ① 不说**被砍掉多少**，模型无从判断"缺的是不是关键部分"；
 *   ② 对 `task`（子代理返回）来说，那句指引是**错的** —— 子代理的结论不落在任何可再读的地方，
 *      模型只能干瞪眼（实测：它试了几轮以后才自己想到"让代理写进工作区文件"）。
 * 现在按工具名分开说，并把长度如实算出来。
 */
function truncateToolContent(msg, maxChars, toolName) {
    if (!msg || msg.role !== 'tool') return false;
    const raw = contentText(msg.content);
    // 子代理（task）长期完全不截断，导致“联网查找”几份长结论就能把主对话抬到五十多万 token，
    // 而且本轮新结论不在旧历史压缩范围里，越派越胀。现在对齐 DSH 的头尾窗口：只瘦身请求副本，
    // 完整结论仍保留在会话卡片/原历史，并可经 recall 分段取回；不是永久丢掉中段。
    if (String(toolName || '') === 'task') {
        const cfg = TASK_RESULT_PREVIEW;
        if (raw.length <= cfg.thresholdChars) return false;
        const head = safeHeadSlice(raw, cfg.headChars);
        const tail = safeTailSlice(raw, cfg.tailChars);
        const omitted = raw.length - head.length - tail.length;
        const note = '\n\n[子代理结论过长：本次模型输入只保留开头 ' + head.length + ' 字和结尾 ' + tail.length
            + ' 字，中间 ' + omitted + ' 字未送入。完整结论仍保存在本会话的子代理卡片/历史里；'
            + '需要中段时用 recall action="list" name="task" 找到对应记录，再 action="read" 分段读取。]\n\n';
        msg.content = head + note + tail;
        return true;
    }
    if (raw.length <= maxChars) return false;
    const total = raw.length;
    // 保留头部：模型看过开头才知道这是什么；但**必须说清**后面没了。
    const keep = Math.max(200, maxChars - 160);
    const cut = total - keep;
    // 其它工具：它们的产出通常能在资料树里重读，指引照旧成立，但把数字说清。
    const note = '\n\n[工具返回过长，已截断：全文 ' + total + ' 字，这里只有前 ' + keep + ' 字，'
        + '后面 ' + cut + ' 字没了。需要全文请用 library_read / get_chat_floor 再读'
        + '（或分段 offset/limit 读）。]';
    msg.content = raw.slice(0, keep) + note;
    return true;
}

function dropIndex(messages, index) {
    const msg = messages[index];
    if (!msg) return 1;
    if (isToolPairStart(msg)) {
        let n = 1;
        while (index + n < messages.length && messages[index + n]?.role === 'tool') n += 1;
        messages.splice(index, n);
        return n;
    }
    messages.splice(index, 1);
    return 1;
}

export function packContext(messages, snapshot) {
    const snap = snapshot || readLiveApiSnapshot();
    const ctx = snap.ctx || null;
    const src = Array.isArray(messages) ? messages.map(copyProtocolMessage).filter(Boolean) : [];
    if (!src.length) return src;

    let toolCap = DEFAULT_TOOL_CHARS;
    const toolNameOf = toolNamesByCallId(src);
    const nameFor = (m) => (m && m.tool_call_id ? toolNameOf.get(String(m.tool_call_id)) : '') || '';
    src.forEach((m) => truncateToolContent(m, toolCap, nameFor(m)));

    // 子代理结论不截断（见 truncateToolContent 的说明）⇒ **代价必须如实记一条**：
    // 它可能把这一轮顶过模型上下文。没有这条日志，用户只会看到"生成失败/上下文超了"，
    // 完全不知道是哪一条撑的。只在真超过默认上限时记，且每轮最多一条。
    src.forEach((m) => {
        if (!m || m.role !== 'tool' || nameFor(m) !== 'task') return;
        const n = contentText(m.content).length;
        if (n <= DEFAULT_TOOL_CHARS) return;
        try {
            addLog('子代理结论很长（' + n + ' 字，未截断）',
                '酒保不截断子代理的结论（截了就永久丢了）。如果这一轮报"上下文超了"、或酒馆开始丢历史，'
                + '就是它撑的 —— 让子代理把长内容写进工作区文件、结论里只给路径和要点。');
        } catch { /* 记日志失败不该影响打包 */ }
    });

    const budget = Math.max(256, (snap.maxContext || 8192) - (snap.maxTokens || 300) - 32);
    const tokensOf = (list) => list.reduce((n, m) => n + msgTokens(m, ctx), 0);
    if (tokensOf(src) <= budget) return src;

    const sysEnd = src.findIndex((m) => m.role !== 'system');
    const prefixLen = sysEnd < 0 ? src.length : sysEnd;

    for (let pass = 0; pass < 3 && tokensOf(src) > budget; pass++) {
        if (pass === 1) {
            toolCap = Math.max(MIN_TOOL_CHARS, Math.floor(toolCap / 2));
            src.forEach((m) => truncateToolContent(m, toolCap, nameFor(m)));
        }
        if (pass === 2) {
            src.forEach((m) => {
                if (m.role === 'tool') truncateToolContent(m, MIN_TOOL_CHARS, nameFor(m));
            });
        }
        let guard = 0;
        while (tokensOf(src) > budget && guard++ < src.length) {
            const pairStart = latestToolPairStart(src);
            const userIdx = lastUserBefore(src, pairStart >= 0 ? pairStart : src.length);
            const keepFrom = pairStart >= 0 ? pairStart : (userIdx >= 0 ? userIdx : src.length);
            let idx = prefixLen;
            if (idx === userIdx && userIdx >= 0 && userIdx < keepFrom) idx = userIdx + 1;
            if (idx >= keepFrom) break;
            if (src[idx]?.role === 'system') break;
            dropIndex(src, idx);
        }
    }
    if (tokensOf(src) > budget) {
        src.forEach((m) => {
            if (m.role === 'tool') truncateToolContent(m, MIN_TOOL_CHARS, nameFor(m));
        });
    }
    return src;
}

/**
 * `packContext` 的异步版：裁剪判断用的 token 数走 worker（`getTokenCountAsync`）。
 *
 * 为什么必须有这一版：同步 `getTokenCount` 是逐字符在**主线程**上跑的，整份提示词实测
 * 7.4 秒（131 条 / 17 万 token），而它贵在单次调用内部，让出主线程也切不开 ——
 * 表现就是"点了发送，AI 还没开口，整页先卡死"。异步那版在 worker 里，全量约 1 秒多，
 * 主线程一秒都不占，用户看到的是"生成中…"正常转圈。
 *
 * ⚠️ 逻辑与 `packContext` 完全一致，两处只差"怎么数 token"。
 *    改裁剪规则时两处一起改（`test/` 里有比对它们的用例）。
 */
export async function packContextAsync(messages, snapshot) {
    const snap = snapshot || readLiveApiSnapshot();
    const ctx = snap.ctx || null;
    const src = Array.isArray(messages) ? messages.map(copyProtocolMessage).filter(Boolean) : [];
    if (!src.length) return src;

    const toolCap = DEFAULT_TOOL_CHARS;
    const toolNameOf = toolNamesByCallId(src);
    const nameFor = (m) => (m && m.tool_call_id ? toolNameOf.get(String(m.tool_call_id)) : '') || '';
    src.forEach((m) => truncateToolContent(m, toolCap, nameFor(m)));

    const tokensOf = async (list) => {
        let n = 0;
        for (let i = 0; i < list.length; i++) n += await msgTokensAsync(list[i], ctx);
        return n;
    };
    const budget = Math.max(256, (snap.maxContext || 8192) - (snap.maxTokens || 300) - 32);
    if (await tokensOf(src) <= budget) return src;
    // 超预算（少见）：交给同步版做裁剪决定 —— 这一步本来就要精确，且只在超限时才走。
    return packContext(messages, snap);
}

function firstNum(...vals) {
    for (const v of vals) {
        if (v == null || v === '') continue;
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) return n;
    }
    return null;
}

export function pickUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const prompt = firstNum(u.prompt_tokens, u.input_tokens, u.promptTokenCount, u.inputTokenCount);
    const completion = firstNum(u.completion_tokens, u.output_tokens, u.candidatesTokenCount, u.outputTokenCount);
    const cached = firstNum(
        u.cached_tokens,
        u.prompt_cache_hit_tokens, // DeepSeek 原生 usage：命中缓存的输入 token 数
        u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens,
        u.cache_read_input_tokens,
        u.input_tokens_details && u.input_tokens_details.cached_tokens,
        u.prompt_tokens_details && u.prompt_tokens_details.cache_read_input_tokens,
        u.cacheReadInputTokens,
        u.cachedContentTokenCount,
        u.cache_read_tokens,
    );
    if (prompt == null && completion == null && cached == null) return null;
    return { prompt_tokens: prompt, completion_tokens: completion, cached_tokens: cached };
}

export function cacheHitPercent(usage) {
    if (!usage) return null;
    const prompt = usage.prompt_tokens;
    const cached = usage.cached_tokens;
    if (prompt == null || prompt <= 0 || cached == null) return null;
    return (cached / prompt) * 100;
}

export function usageFromResult(result) {
    if (!result || typeof result !== 'object') return null;
    return pickUsage(result.usage)
        || pickUsage(result.raw && result.raw.usage)
        || pickUsage(result.usageMetadata)
        || pickUsage(result.raw && result.raw.usageMetadata)
        || null;
}

export function fingerprintPrompt(messages) {
    return (Array.isArray(messages) ? messages : []).map((m) => {
        const extra = [];
        if (m?.tool_call_id) extra.push(str(m.tool_call_id));
        if (Array.isArray(m?.tool_calls)) extra.push('tools:' + m.tool_calls.length);
        return str(m?.role) + '\n' + contentText(m?.content) + (extra.length ? '\n' + extra.join('\n') : '');
    }).join('\n---\n');
}

export function accountPromptCache(messages) {
    const fp = fingerprintPrompt(messages);
    let h = 2166136261;
    for (let i = 0; i < fp.length; i++) {
        h ^= fp.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    const hash = (h >>> 0).toString(16);
    const prev = str(OFAI.promptPrefixHash);
    const changed = !prev || prev !== hash;
    OFAI.promptPrefixHash = hash;
    return { hash, changed };
}

export function invalidatePromptCache() {
    OFAI.promptPrefixHash = '';
    OFAI.promptCacheEpoch = (OFAI.promptCacheEpoch || 0) + 1;
}

/**
 * 状态栏那个"分母"：设置里给这份接口配的窗口优先，没配才退回酒馆记的那个值。
 *
 * 为什么不是直接用 snap.maxContext：那是酒馆"最大上下文"那一栏的数字，默认 8192 ——
 * 跟真实接口差一个数量级。压缩阈值与占用显示必须看同一个数，否则用户会看到
 * "占用 12 万 / 8 千"这种自相矛盾的读数，而压缩永远不触发。
 *
 * 查窗口用的三个键（下拉框值 / 连接配置 id / 显示名）跟 `context-compact.js` 用的是同一套，
 * 见 `windowKeysOf`。**这一处和压缩阈值必须是同一个函数**，否则状态栏和触发点会各说各的。
 */
export function effectiveContextWindow(snap) {
    try {
        const { window } = resolveContextWindow(windowKeysOf(snap, OFAI.settings && OFAI.settings.mainApiPreset));
        if (window) return window;
    } catch { /* 读不到设置就退回酒馆的值 */ }
    return (snap && snap.maxContext) || 0;
}

export function contextUsageOf(messages, snapshot) {
    const snap = snapshot || readLiveApiSnapshot();
    const packed = packContext(messages, snap);
    const ctx = snap.ctx || null;
    let used = 0;
    for (let i = 0; i < packed.length; i++) used += msgTokens(packed[i], ctx);
    lastUsage = { used, max: effectiveContextWindow(snap), exact: false };
    return lastUsage;
}

/**
 * 状态栏用的"立即答案"：上一次算出来的数字。
 *
 * 发送路径上要的是"马上有个数"，不是"这个数现在绝对准"。整份提示词的 token 实测能到 7.4 秒，
 * 那种代价只该出现在后台。所以先拿旧值顶上去，真值由 `contextUsageCooperative` 算完再刷新。
 */
let lastUsage = null;
export function lastContextUsage() {
    return lastUsage ? { ...lastUsage } : null;
}

/**
 * provider 在响应里报的真实 prompt_tokens 比本地估算准：它含 chat template、工具定义与缓存命中部分。
 * 记作后续参考，并让仍在后台跑的本地估算知道它不是当前最新读数（exact 区分“真实用量”与“估算”）。
 */
export function noteProviderContextUsage(promptTokens, snapshot) {
    const used = Number(promptTokens);
    if (!Number.isFinite(used) || used < 0) return null;
    const max = effectiveContextWindow(snapshot);
    lastUsage = { used, max, exact: true };
    return { ...lastUsage };
}

/**
 * 后台版的上下文占用：逐条等 `getTokenCountAsync`，主线程一秒都不占。
 *
 * 为什么不是"同步算、中间让一让"：贵的部分是**单次调用内部**（一段 5KB 正文 60ms），
 * 让出主线程切不开它，切出来只会得到一串 60ms 的长任务。异步那版在 worker 里跑，
 * 一条 10~15ms 且主线程空着；131 条全部算完约 1 秒多，只影响状态栏那个数字什么时候出现。
 *
 * 结果写进 `lastUsage`：下一次发送先用它，用户看到的数字就一直有值。
 */
export async function contextUsageCooperative(messages, snapshot, opts = {}) {
    const snap = snapshot || readLiveApiSnapshot();
    const ctx = snap.ctx || null;
    const signal = opts.signal || null;
    const packed = await packContextAsync(messages, snap);
    let used = 0;
    for (let i = 0; i < packed.length; i++) {
        used += await msgTokensAsync(packed[i], ctx);
        if (signal && signal.aborted) return null;
        // 异步版每轮都已经让出过主线程，这里只在"同一帧里连算很多条"时补一次，
        // 免得把绘制挤到后面（同一条正文命中记忆表时不走 await，靠这行让出去）。
        if ((i & 15) === 15) await new Promise((r) => setTimeout(r, 0));
    }
    // tools 不走 messages，却是请求体里实打实占输入 token 的另一栏；只算 messages 会把占用少报。
    if (Array.isArray(opts.tools) && opts.tools.length) {
        try { used += await msgTokensAsync({ role: 'tools', content: JSON.stringify(opts.tools) }, ctx); } catch { /* 估算工具定义失败不拦发送 */ }
    }
    lastUsage = { used, max: effectiveContextWindow(snap), exact: false };
    return { ...lastUsage };
}

function mergeUsageState(prev, incoming) {
    const u = pickUsage(incoming);
    if (!u) return prev;
    if (!prev) return u;
    return {
        prompt_tokens: u.prompt_tokens != null ? u.prompt_tokens : prev.prompt_tokens,
        completion_tokens: u.completion_tokens != null ? u.completion_tokens : prev.completion_tokens,
        cached_tokens: u.cached_tokens != null ? u.cached_tokens : prev.cached_tokens,
    };
}

function ingestUsage(parsed, state) {
    if (!parsed || typeof parsed !== 'object' || !state) return;
    const cand = parsed.usage
        || parsed.usageMetadata
        || parsed.message && parsed.message.usage
        || (Array.isArray(parsed.choices) && parsed.choices[0] && parsed.choices[0].usage);
    if (cand) state.usage = mergeUsageState(state.usage, cand);
}

/**
 * 这个请求到底是发给谁（是不是 DeepSeek 系）。
 *
 * 连接配置常把「DeepSeek 官方地址」记成 `api: custom` + `api-url: https://api.deepseek.com`
 * （酒馆的连接配置就是这么存的），所以不能只看 `chat_completion_source`。
 */
function isDeepSeekTarget(snapshot) {
    if (!snapshot) return false;
    if (str(snapshot.source) === 'deepseek') return true;
    const oai = snapshot.oai || {};
    const urls = [oai.custom_url, oai.base_url, oai.reverse_proxy].map((v) => str(v)).join(' ');
    if (/deepseek/i.test(urls)) return true;
    return /^deepseek/i.test(str(snapshot.model));
}

/**
 * 推理强度：**按"这个请求实际用的来源"取**，不是按酒馆界面上当前选中的来源取。
 *
 * 为什么必须这样：酒馆把推理强度存了两份 —— 顶层的 `reasoning_effort`（= 界面当前那个来源的值）
 * 和 `reasoning_effort_by_source`（每个来源各一份）。酒保用连接配置改掉了来源/模型，
 * 顶层那份却还停在**界面来源**上。实测现场的 settings.json：
 *
 *     chat_completion_source        = "custom"
 *     reasoning_effort              = "off"      ← 顶层，属于 custom 这一档
 *     reasoning_effort_by_source    = { custom: "off", deepseek: "high", ... }
 *
 * 于是「DeepSeek（1）」这条通道（连接配置 api=custom + api.deepseek.com）每轮都带着
 * `reasoning_effort: "off"` 发出去，后端 `passthroughReasoningEffort('off')` 翻成 `none`，
 * DeepSeek 就以"不思考"作答；而且这个值是从设置里读的，**整段会话都不会自己变回来**。
 * 酒馆自己聊天时走的是 `reasoning_effort_by_source[source]`，所以那边看起来是正常的。
 */
function reasoningEffortOf(oai, source, snapshot) {
    const by = oai?.reasoning_effort_by_source;
    const pickBySource = (key) => {
        if (!key || !by || typeof by !== 'object') return '';
        if (!Object.prototype.hasOwnProperty.call(by, key)) return '';
        return str(by[key]).trim();
    };
    let raw = pickBySource(source) || str(oai?.reasoning_effort).trim();
    // 发给 DeepSeek 的时候，别让**别的来源**那一档的"关闭"把它的思考一起关掉：
    // 这种情况换成酒馆里给 deepseek 单独设的强度（没有这一档就保持原样）。
    if (isDeepSeekTarget(snapshot) && raw === 'off') {
        const dsEffort = pickBySource('deepseek');
        if (dsEffort && dsEffort !== 'off' && dsEffort !== 'auto') raw = dsEffort;
    }
    if (!raw || raw === 'auto') return undefined;
    return raw;
}

function applySourceFields(body, oai, source, model) {
    const setIf = (key, value) => {
        if (value === undefined || value === null || value === '') return;
        body[key] = value;
    };

    if (oai.reverse_proxy) body.reverse_proxy = oai.reverse_proxy;
    if (oai.proxy_password) body.proxy_password = oai.proxy_password;
    if (oai.base_url) body.base_url = oai.base_url;

    if (source === 'azure_openai') {
        setIf('azure_base_url', oai.azure_base_url);
        setIf('azure_deployment_name', oai.azure_deployment_name);
        setIf('azure_api_version', oai.azure_api_version);
        if (/^gpt-[34]/.test(model)) delete body.reasoning_effort;
    }
    if (source === 'custom') setIf('custom_url', oai.custom_url);
    if (source === 'custom' || source === 'deepseek' || source === 'claude') {
        setIf('custom_include_body', oai.custom_include_body);
        setIf('custom_exclude_body', oai.custom_exclude_body);
        setIf('custom_include_headers', oai.custom_include_headers);
    }
    if (source === 'claude') {
        body.top_k = num(oai.top_k_openai, 0);
        body.use_sysprompt = !!oai.use_sysprompt;
        body.claude_enable_system_prompt_cache = !!oai.claude_enable_system_prompt_cache;
        body.claude_extended_ttl = !!oai.claude_extended_ttl;
        body.claude_caching_at_depth = Number.isInteger(Number(oai.claude_caching_at_depth))
            ? Number(oai.claude_caching_at_depth)
            : -1;
    }
    if (source === 'openrouter') {
        body.top_k = num(oai.top_k_openai, 0);
        body.min_p = num(oai.min_p_openai, 0);
        body.repetition_penalty = num(oai.repetition_penalty_openai, 1);
        body.top_a = num(oai.top_a_openai, 0);
        body.use_fallback = !!oai.openrouter_use_fallback;
        body.provider = oai.openrouter_providers;
        body.quantizations = oai.openrouter_quantizations;
        body.allow_fallbacks = oai.openrouter_allow_fallbacks !== false;
        body.middleout = oai.openrouter_middleout;
        body.claude_enable_system_prompt_cache = !!oai.claude_enable_system_prompt_cache;
        body.claude_extended_ttl = !!oai.claude_extended_ttl;
        body.claude_caching_at_depth = Number.isInteger(Number(oai.claude_caching_at_depth))
            ? Number(oai.claude_caching_at_depth)
            : -1;
        body.gemini_enable_system_prompt_cache = !!oai.gemini_enable_system_prompt_cache;
    }
    if (source === 'makersuite' || source === 'vertexai') {
        body.top_k = num(oai.top_k_openai, 0);
        body.use_sysprompt = !!oai.use_sysprompt;
        if (source === 'vertexai') {
            setIf('vertexai_auth_mode', oai.vertexai_auth_mode);
            setIf('vertexai_region', oai.vertexai_region);
            setIf('vertexai_express_project_id', oai.vertexai_express_project_id);
        }
    }
    if (source === 'cohere') {
        body.top_p = Math.min(Math.max(num(body.top_p, 1), 0.01), 0.99);
        body.top_k = num(oai.top_k_openai, 0);
        body.frequency_penalty = Math.min(Math.max(num(body.frequency_penalty, 0), 0), 1);
        body.presence_penalty = Math.min(Math.max(num(body.presence_penalty, 0), 0), 1);
    }
    if (source === 'deepseek') {
        body.top_p = body.top_p || Number.EPSILON;
        if (body.reasoning_effort) delete body.tool_choice;
        setIf('custom_include_body', oai.custom_include_body);
        setIf('custom_exclude_body', oai.custom_exclude_body);
        setIf('custom_include_headers', oai.custom_include_headers);
    }
    if (source === 'xai') {
        if (model.includes('grok-3-mini')) {
            delete body.presence_penalty;
            delete body.frequency_penalty;
        } else {
            delete body.reasoning_effort;
        }
        if (model.includes('grok-4') || model.includes('grok-code')) {
            delete body.presence_penalty;
            delete body.frequency_penalty;
        }
    }
    if (source === 'nanogpt') {
        setIf('nanogpt_provider', oai.nanogpt_provider);
        body.nanogpt_payg_override = !!oai.nanogpt_payg_override;
        body.top_k = num(oai.top_k_openai, 0);
        body.min_p = num(oai.min_p_openai, 0);
        body.repetition_penalty = num(oai.repetition_penalty_openai, 1);
        body.top_a = num(oai.top_a_openai, 0);
    }
    if (source === 'chutes') {
        body.min_p = num(oai.min_p_openai, 0);
        body.top_k = num(oai.top_k_openai, 0) > 0 ? num(oai.top_k_openai, 0) : undefined;
        body.repetition_penalty = num(oai.repetition_penalty_openai, 1);
    }
    if (source === 'zai') {
        body.top_p = body.top_p || 0.01;
        body.zai_endpoint = oai.zai_endpoint || 'common';
        delete body.presence_penalty;
        delete body.frequency_penalty;
    }
    if (source === 'siliconflow') {
        body.siliconflow_endpoint = oai.siliconflow_endpoint || 'global';
    }
    if (source === 'minimax') {
        body.minimax_endpoint = oai.minimax_endpoint || 'global';
        if (Number.isFinite(Number(body.temperature))) {
            const t = Number(body.temperature);
            body.temperature = Math.min(1, Math.max(Number.EPSILON, t));
        }
    }
    if (source === 'workers_ai') {
        setIf('workers_ai_account_id', oai.workers_ai_account_id);
        body.top_k = num(oai.top_k_openai, 0) > 0 ? Math.min(num(oai.top_k_openai, 0), 50) : undefined;
        body.repetition_penalty = num(oai.repetition_penalty_openai, 1);
        body.top_p = Math.max(num(body.top_p, 1), 0.001);
        if (num(oai.seed, -1) >= 1) body.seed = num(oai.seed, 1);
    }
    if (source === 'moonshot' && /kimi-k2\.5/.test(model)) {
        delete body.temperature;
        delete body.top_p;
        delete body.frequency_penalty;
        delete body.presence_penalty;
    }
    if (num(oai.seed, -1) >= 0 && !['workers_ai'].includes(source)) {
        const seedSources = ['openai', 'azure_openai', 'openrouter', 'mistralai', 'custom', 'cohere', 'groq', 'electronhub', 'nanogpt', 'xai', 'pollinations', 'aimlapi', 'vertexai', 'makersuite', 'chutes'];
        if (seedSources.includes(source)) body.seed = num(oai.seed, 0);
    }

    const oaiLike = source === 'openai' || source === 'azure_openai' || source === 'openrouter';
    if (oaiLike && /^(openai\/)?(o1|o3|o4)/.test(model)) {
        body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
        delete body.temperature;
        delete body.top_p;
        delete body.frequency_penalty;
        delete body.presence_penalty;
        if (/^(openai\/)?o1/.test(model)) {
            (body.messages || []).forEach((m) => {
                if (m.role === 'system') m.role = 'user';
            });
            delete body.tools;
            delete body.tool_choice;
        }
    }
    if (oaiLike && /gpt-5/.test(model)) {
        body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
        if (!/gpt-5-chat-latest/.test(model) && !/gpt-5\.(1|2|3|4)/.test(model)) {
            delete body.temperature;
            delete body.top_p;
            delete body.frequency_penalty;
            delete body.presence_penalty;
        }
        if (/gpt-5-chat-latest/.test(model)) {
            delete body.tools;
            delete body.tool_choice;
        }
    }
}

function buildRequestBody({ snapshot, messages, tools, stream }) {
    const oai = snapshot.oai || {};
    const source = snapshot.source;
    const model = snapshot.model;
    const ctx = snapshot.ctx;
    const body = {
        messages,
        model,
        temperature: num(oai.temp_openai, 1),
        frequency_penalty: num(oai.freq_pen_openai, 0),
        presence_penalty: num(oai.pres_pen_openai, 0),
        top_p: num(oai.top_p_openai, 1),
        max_tokens: snapshot.maxTokens,
        stream: !!stream,
        chat_completion_source: source,
        include_reasoning: !!snapshot.showThoughts,
    };
    const effort = reasoningEffortOf(oai, source, snapshot);
    if (effort) body.reasoning_effort = effort;
    if (ctx?.name1) body.user_name = ctx.name1;
    if (ctx?.name2) body.char_name = ctx.name2;
    if (Array.isArray(tools) && tools.length) {
        body.tools = cloneJson(tools);
        body.tool_choice = 'auto';
    }
    if (snapshot.secretId) body.secret_id = snapshot.secretId;
    // ① 先把上面这几个基础采样参数按范围过一遍：**明确越界的当场从 body 里拿掉**（口径见 SAMPLING_SPECS）。
    //    这一步必须在 applySourceFields **之前** —— 那几个"来源专属"的分支会把 top_p 这类字段
    //    按自己的规则补一个默认值（deepseek: `body.top_p = body.top_p || Number.EPSILON`），
    //    放在之后做的话，用户设的 0 会被换成 EPSILON 发出去，等于校验白做。
    const droppedSampling = stripOutOfRangeSampling(body, BASE_SAMPLING_KEYS);
    applySourceFields(body, oai, source, model);
    // ② applySourceFields 里还有几处会**把刚丢掉的字段又放回来**：deepseek 的 top_p 兜底、
    //    cohere / zai / workers_ai 的 clamp、以及 o1·gpt-5 把 max_tokens 改名成 max_completion_tokens。
    //    已经判定非法的字段不许被任何来源分支复活（那等于绕过校验），所以这里再抹一次。
    for (const d of droppedSampling) delete body[d.field];
    // ③ 来源专属的那几个（top_k / top_a / min_p / repetition_penalty / max_completion_tokens）
    //    按来源不同才出现，同样校验一遍：越界的一起丢、一起记日志。
    for (const d of stripOutOfRangeSampling(body, SOURCE_SAMPLING_KEYS)) droppedSampling.push(d);
    logDroppedSampling(droppedSampling);
    return body;
}

function requestHeaders(ctx) {
    if (typeof ctx?.getRequestHeaders === 'function') {
        try { return ctx.getRequestHeaders(); } catch { /* fall through */ }
    }
    return { 'Content-Type': 'application/json' };
}

function mergeDelta(target, delta) {
    if (!delta || typeof delta !== 'object') return target;
    for (const key of Object.keys(delta)) {
        if (key === '__proto__' || key === 'constructor') continue;
        const dv = delta[key];
        const tv = target[key];
        if (dv == null) {
            if (!tv) target[key] = dv;
            continue;
        }
        if (typeof dv === 'string') {
            target[key] = typeof tv === 'string' ? tv + dv : dv;
        } else if (typeof dv === 'object' && !Array.isArray(dv)) {
            if (!tv || typeof tv !== 'object' || Array.isArray(tv)) target[key] = {};
            mergeDelta(target[key], dv);
        } else {
            target[key] = dv;
        }
    }
    return target;
}

function ensureToolSlot(list, index) {
    if (!list[index]) list[index] = { id: '', type: 'function', function: { name: '', arguments: '' } };
    const tc = list[index];
    if (!tc.function || typeof tc.function !== 'object') tc.function = { name: '', arguments: '' };
    if (typeof tc.function.arguments !== 'string') tc.function.arguments = str(tc.function.arguments || '');
    if (typeof tc.function.name !== 'string') tc.function.name = str(tc.function.name || '');
    return tc;
}

function ingestOpenAiToolDeltas(toolCalls, deltas) {
    if (!Array.isArray(deltas)) return;
    for (const delta of deltas) {
        const idx = Number.isInteger(delta?.index) ? delta.index : toolCalls.length;
        const tc = ensureToolSlot(toolCalls, idx);
        mergeDelta(tc, delta);
        if (tc.type === 'tool_use') tc.type = 'function';
        if (!tc.function || typeof tc.function !== 'object') tc.function = { name: '', arguments: '' };
        if (delta?.function?.name && !tc.function.name) tc.function.name = delta.function.name;
        if (!tc.id && delta?.id) tc.id = delta.id;
    }
}

function ingestClaudeTools(toolCalls, parsed) {
    if (parsed?.content_block?.type === 'tool_use') {
        const idx = Number.isInteger(parsed.index) ? parsed.index : toolCalls.length;
        const tc = ensureToolSlot(toolCalls, idx);
        if (parsed.content_block.id) tc.id = parsed.content_block.id;
        tc.type = 'function';
        if (parsed.content_block.name) tc.function.name = str(parsed.content_block.name);
        if (parsed.content_block.input && typeof parsed.content_block.input === 'object' && Object.keys(parsed.content_block.input).length) {
            try { tc.function.arguments = JSON.stringify(parsed.content_block.input); } catch { /* ignore */ }
        }
    }
    if (parsed?.delta?.type === 'input_json_delta') {
        const idx = Number.isInteger(parsed.index) ? parsed.index : 0;
        const tc = toolCalls[idx] || ensureToolSlot(toolCalls, idx);
        tc.function.arguments += str(parsed.delta.partial_json || '');
    }
}

function ingestGeminiTools(toolCalls, parsed) {
    const parts = parsed?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
        if (!part?.functionCall) continue;
        const tc = ensureToolSlot(toolCalls, toolCalls.length);
        const fc = part.functionCall;
        if (fc.name) tc.function.name = str(fc.name);
        if (fc.args && typeof fc.args === 'object') {
            try { tc.function.arguments = JSON.stringify(fc.args); } catch { tc.function.arguments = ''; }
        } else if (typeof fc.args === 'string') {
            tc.function.arguments = fc.args;
        }
        if (!tc.id) tc.id = 'call_' + Math.random().toString(36).slice(2, 12);
        if (part.thoughtSignature) tc.thoughtSignature = part.thoughtSignature;
    }
}

function mapFinishReason(raw) {
    const v = str(raw).toLowerCase();
    if (!v) return '';
    if (v === 'end_turn' || v === 'stop') return 'stop';
    if (v === 'max_tokens' || v === 'length' || v === 'maxtokens') return 'length';
    if (v === 'tool_use' || v === 'tool_calls' || v === 'function_call') return 'tool_calls';
    if (v === 'content_filter' || v === 'safety') return 'content_filter';
    if (['abort', 'error'].includes(v)) return v;
    return v;
}

function ingestFrame(parsed, state, { source, showThoughts }) {
    const toolArgsDeltas = [];
    if (!parsed || typeof parsed !== 'object') return { textDelta: '', reasoningDelta: '', toolArgsDeltas };
    if (parsed.luker && typeof parsed.luker === 'object' && !parsed.choices) {
        return { textDelta: '', reasoningDelta: '', toolArgsDeltas };
    }
    if (parsed.error) {
        const msg = parsed.error.message || parsed.error || 'API error';
        throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }

    ingestUsage(parsed, state);

    let textDelta = '';
    let reasoningDelta = '';
    // 在累积前记住每个工具参数已有的长度/内容；任何 provider 的增量经各自 ingest 后，
    // 只需比较字符串增长就能还原原始 partial JSON 片（不要求它一定是 OpenAI 形状）。
    const beforeTools = state.toolCalls.map((tc) => ({
        name: String(tc?.function?.name || ''),
        args: String(tc?.function?.arguments || ''),
    }));

    if (source === 'claude' || parsed.type === 'content_block_start' || parsed.type === 'content_block_delta' || parsed.type === 'message_delta') {
        if (parsed.type === 'content_block_start' && parsed.content_block && Number.isInteger(parsed.index)) {
            const block = parsed.content_block;
            if (block.type === 'thinking') {
                state.reasoningBlocks[parsed.index] = { type: 'thinking', thinking: str(block.thinking || '') };
            } else if (block.type === 'redacted_thinking') {
                state.reasoningBlocks[parsed.index] = { type: 'redacted_thinking', data: str(block.data || '') };
            }
        } else if (parsed.type === 'content_block_delta' && parsed.delta && Number.isInteger(parsed.index)) {
            const existing = state.reasoningBlocks[parsed.index];
            if (existing) {
                if (parsed.delta.type === 'thinking_delta' && existing.type === 'thinking') {
                    existing.thinking += str(parsed.delta.thinking || '');
                } else if (parsed.delta.type === 'signature_delta' && existing.type === 'thinking') {
                    existing.signature = (existing.signature || '') + str(parsed.delta.signature || '');
                }
            }
        }
        if (showThoughts && parsed?.delta?.thinking) {
            reasoningDelta += parsed.delta.thinking;
        }
        if (parsed?.delta?.text) textDelta += parsed.delta.text;
        ingestClaudeTools(state.toolCalls, parsed);
        const stop = parsed?.delta?.stop_reason || parsed?.stop_reason;
        if (stop) state.finishReason = mapFinishReason(stop);
    }

    if (Array.isArray(parsed?.candidates)) {
        const parts = parsed.candidates[0]?.content?.parts || [];
        if (showThoughts) {
            const thought = parts.filter((p) => p.thought).map((p) => p.text || '').join('');
            if (thought) reasoningDelta += thought;
        }
        const visible = parts.filter((p) => !p.thought && !p.functionCall).map((p) => p.text || '').join('');
        if (visible) textDelta += visible;
        parts.forEach((part) => {
            if (part.thoughtSignature && typeof part.text === 'string') state.signature = part.thoughtSignature;
        });
        ingestGeminiTools(state.toolCalls, parsed);
        const fr = parsed.candidates[0]?.finishReason || parsed.candidates[0]?.finish_reason;
        if (fr) state.finishReason = mapFinishReason(fr);
    }

    if (parsed?.delta?.message?.content?.text) textDelta += parsed.delta.message.content.text;
    if (parsed?.delta?.message?.tool_plan) textDelta += parsed.delta.message.tool_plan;

    const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : null;
    if (choice) {
        const delta = choice.delta || {};
        const msg = choice.message || {};
        const piece = delta.content ?? msg.content ?? choice.text ?? '';
        if (typeof piece === 'string' && piece) textDelta += piece;
        else if (piece) textDelta += contentText(piece);

        if (showThoughts) {
            const r = delta.reasoning_content ?? delta.reasoning
                ?? msg.reasoning_content ?? msg.reasoning ?? '';
            if (typeof r === 'string' && r) reasoningDelta += r;
        }
        const details = [...(delta.reasoning_details || []), ...(msg.reasoning_details || [])];
        details.forEach((d) => {
            if (d && typeof d === 'object') state.reasoningDetails.push({ ...d });
        });
        ingestOpenAiToolDeltas(state.toolCalls, delta.tool_calls);
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length && !state.toolCalls.length) {
            msg.tool_calls.forEach((tc, i) => { state.toolCalls[i] = cloneJson(tc); });
        }
        const fr = choice.finish_reason || choice.finishReason || delta.finish_reason;
        if (fr) state.finishReason = mapFinishReason(fr);
    }

    if (reasoningDelta) state.reasoning += reasoningDelta;
    if (textDelta) state.text += textDelta;
    state.toolCalls.forEach((tc, index) => {
        const args = String(tc?.function?.arguments || '');
        const prev = beforeTools[index]?.args || '';
        const prevName = beforeTools[index]?.name || '';
        const name = String(tc?.function?.name || prevName || '');
        if (args.length > prev.length && args.startsWith(prev)) {
            const argsDelta = args.slice(prev.length);
            if (argsDelta) toolArgsDeltas.push({ index, name, argsDelta, fresh: !beforeTools[index] });
        } else if (name && name !== prevName && args.length === prev.length) {
            // 有的模型/网关先单独发 function.name，下一帧才发第一个参数字节。
            // 名字本身就是“AI开始调用哪个工具”的第一个信号，不能等 argsDelta 才通知界面；
            // 用空 argsDelta 走同一条 tool_args 通道，由流式层立刻挂出“正在编辑中/正在读取中”活行。
            // 若同一帧既有新名字又有参数，上面的分支已经带着 name 发出，不重复通知。
            toolArgsDeltas.push({ index, name, argsDelta: '', fresh: !beforeTools[index] });
        }
    });
    return { textDelta, reasoningDelta, toolArgsDeltas };
}

function finalizeToolCalls(rawList) {
    return (rawList || [])
        .filter((tc) => tc && typeof tc === 'object')
        .map((tc, i) => {
            const name = str(tc.function?.name || tc.name || '');
            if (!name) return null;
            let argsStr = tc.function?.arguments ?? tc.input ?? tc.args ?? '';
            if (argsStr && typeof argsStr === 'object') {
                try { argsStr = JSON.stringify(argsStr); } catch { argsStr = ''; }
            }
            argsStr = str(argsStr);
            let args = {};
            let broken = false;
            if (argsStr) {
                try { args = JSON.parse(argsStr); } catch {
                    broken = looksBrokenJson(argsStr);
                    args = {};
                }
            }
            const raw = {
                id: str(tc.id || ('call_' + i)),
                type: 'function',
                function: { name, arguments: argsStr },
            };
            if (tc.thoughtSignature) raw.thoughtSignature = tc.thoughtSignature;
            if (tc.signature) raw.signature = tc.signature;
            return { name, args, raw, id: raw.id, broken };
        })
        .filter(Boolean);
}

function emptyState() {
    return {
        text: '',
        reasoning: '',
        toolCalls: [],
        finishReason: '',
        reasoningBlocks: [],
        reasoningDetails: [],
        signature: '',
        usage: null,
    };
}

function resultFromState(state, extra) {
    const toolCalls = finalizeToolCalls(state.toolCalls);
    const finishReason = mapFinishReason(state.finishReason) || (toolCalls.length ? 'tool_calls' : 'stop');
    const truncated = finishReason === 'length' || toolCalls.some((c) => c.broken);
    return {
        assistantText: state.text || '',
        toolCalls,
        reasoning: state.reasoning || '',
        finishReason,
        truncated,
        reasoningBlocks: state.reasoningBlocks.filter(Boolean),
        reasoningDetails: state.reasoningDetails.filter(Boolean),
        signature: state.signature || '',
        backend: 'ofaiOwnClient',
        ...(extra || {}),
        usage: state.usage || extra?.usage || null,
    };
}

function ingestNonStreamJson(data, { source, showThoughts }) {
    const state = emptyState();
    if (data?.error) {
        const msg = data.error.message || data.error || 'API error';
        throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    ingestUsage(data, state);
    const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
    if (choice?.message) {
        state.text = contentText(choice.message.content);
        if (showThoughts) {
            state.reasoning = str(choice.message.reasoning_content || choice.message.reasoning || '');
        }
        if (Array.isArray(choice.message.tool_calls)) {
            choice.message.tool_calls.forEach((tc, i) => { state.toolCalls[i] = cloneJson(tc); });
        }
        if (Array.isArray(choice.message.reasoning_blocks)) state.reasoningBlocks = cloneJson(choice.message.reasoning_blocks);
        if (Array.isArray(choice.message.reasoning_details)) state.reasoningDetails = cloneJson(choice.message.reasoning_details);
        if (choice.message.signature) state.signature = choice.message.signature;
        state.finishReason = choice.finish_reason || choice.finishReason || '';
        return resultFromState(state, { raw: data });
    }
    ingestFrame(data, state, { source, showThoughts });
    if (!state.text && Array.isArray(data?.content)) {
        state.text = data.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
        if (showThoughts) {
            state.reasoning = data.content.filter((b) => b?.type === 'thinking').map((b) => b.thinking || '').join('\n');
        }
        data.content.filter((b) => b?.type === 'tool_use').forEach((b, i) => {
            const tc = ensureToolSlot(state.toolCalls, i);
            tc.id = b.id || tc.id;
            tc.function.name = b.name || '';
            try { tc.function.arguments = typeof b.input === 'string' ? b.input : JSON.stringify(b.input || {}); } catch { tc.function.arguments = ''; }
        });
        state.finishReason = data.stop_reason || '';
    }
    return resultFromState(state, { raw: data });
}

async function* readSseData(response, abortSignal) {
    if (!response.body || typeof response.body.getReader !== 'function') {
        const text = await response.text();
        if (text) yield text;
        return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    try {
        while (true) {
            if (abortSignal?.aborted) {
                try { await reader.cancel(); } catch { /* ignore */ }
                break;
            }
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            buf = buf.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
            let sep;
            while ((sep = buf.indexOf('\n\n')) >= 0) {
                const chunk = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                const data = chunk.split('\n')
                    .filter((l) => l.startsWith('data:'))
                    .map((l) => l.slice(5).replace(/^ /, ''))
                    .join('\n');
                if (!data) continue;
                if (data === '[DONE]') return;
                yield data;
            }
        }
        if (buf.trim()) {
            const data = buf.split('\n')
                .filter((l) => l.startsWith('data:'))
                .map((l) => l.slice(5).replace(/^ /, ''))
                .join('\n');
            if (data && data !== '[DONE]') yield data;
        }
    } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
    }
}

export function ownClientUnavailableError(message) {
    const err = new Error(message || 'Chat Completions 不可用');
    err.code = 'ofai_own_client_unavailable';
    return err;
}

export function shouldFallbackFromOwnClient(error) {
    if (!error) return false;
    if (error.code === 'ofai_own_client_unavailable') return true;
    if (error.status === 404) return true;
    const msg = str(error.message);
    return /own_client_unavailable|Chat Completions 不可用/i.test(msg);
}

export async function postChatCompletion({
    messages = [],
    tools = null,
    abortSignal,
    onDelta,
    snapshot,
    packed = false,
    onRetry,
    onRetryTick,
    onAttemptStart,
} = {}) {
    const snap = snapshot || readLiveApiSnapshot();
    if (!isOwnClientAvailable(snap)) {
        throw ownClientUnavailableError('当前主 API 不是 Chat Completions，无法自管请求。');
    }
    const packedMsgs = packed
        ? (Array.isArray(messages) ? cloneJson(messages) : [])
        : packContext(messages, snap);
    const wantStream = !!snap.streamPreset && !!OFAI.settings.streaming && typeof onDelta === 'function';
    const body = buildRequestBody({
        snapshot: snap,
        messages: packedMsgs,
        tools: Array.isArray(tools) && tools.length ? tools : null,
        stream: wantStream,
    });
    const headers = requestHeaders(snap.ctx);

    // 这一次请求里有没有真的吐出过字。**重试的边界就是它**：
    // 一个字都还没到，重发是安全的；已经开始流了再重发，等于把同一段话写两遍。
    let emitted = false;
    const sinkDelta = (delta, channel) => {
        if (delta) emitted = true;
        onDelta(delta, channel);
    };

    /** 发一次（含流式读到底）。失败原样抛出，由下面的重试循环判断值不值得再来一次。 */
    const attemptOnce = async () => {
        let response;
        try {
            response = await fetch(GENERATE_URL, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: abortSignal,
                cache: 'no-cache',
            });
        } catch (e) {
            if (abortSignal?.aborted || e?.name === 'AbortError') throw e;
            throw e;
        }
        if (!response.ok) {
            const errText = await response.text().catch(() => '');
            // 整页 HTML 不往界面上铺：压成一行人话，原文挂到 err.rawBody 备查。
            // 不这么做的话，530 那种网关错误页会顺着消息流进对话和子 Agent 卡片，一屏全是 doctype。
            const human = humanizeErrorBody(errText);
            const err = new Error('Chat Completions HTTP ' + response.status + (human.text ? ': ' + human.text : ''));
            err.status = response.status;
            if (human.html) err.rawBody = human.raw;
            // 服务端让我们等多久就等多久（限流窗口是它定的，不是我们算的）。
            const retryAfter = response.headers.get('retry-after');
            if (retryAfter) err.retryAfter = retryAfter;
            throw err;
        }

        const ctype = str(response.headers.get('content-type'));
        const asStream = wantStream || /text\/event-stream/i.test(ctype);

        if (asStream) {
            const state = emptyState();
            const opts = { source: snap.source, showThoughts: snap.showThoughts };
            for await (const data of readSseData(response, abortSignal)) {
                if (abortSignal?.aborted) break;
                let parsed;
                try { parsed = JSON.parse(data); } catch {
                    continue;
                }
                const { textDelta, reasoningDelta, toolArgsDeltas } = ingestFrame(parsed, state, opts);
                if (onDelta && textDelta) {
                    try { sinkDelta(textDelta, 'text'); } catch { /* 侧栏刷新不得打断流 */ }
                }
                if (onDelta && reasoningDelta) {
                    try { sinkDelta(reasoningDelta, 'reasoning'); } catch { /* ignore */ }
                }
                if (onDelta && Array.isArray(toolArgsDeltas) && toolArgsDeltas.length) {
                    for (const part of toolArgsDeltas) {
                        try { sinkDelta(JSON.stringify(part), 'tool_args'); } catch { /* 工具参数预览失败不得打断正式请求 */ }
                    }
                }
            }
            if (abortSignal?.aborted) {
                const err = new Error('已停止');
                err.name = 'AbortError';
                throw err;
            }
            return resultFromState(state);
        }

        const data = await response.json();
        const out = ingestNonStreamJson(data, { source: snap.source, showThoughts: snap.showThoughts });
        if (onDelta && out.reasoning) {
            try { sinkDelta(out.reasoning, 'reasoning'); } catch { /* ignore */ }
        }
        if (onDelta && out.assistantText) {
            try { sinkDelta(out.assistantText, 'text'); } catch { /* ignore */ }
        }
        return out;
    };

    /**
     * 重试循环。
     *
     * 只有"再试一次可能就好了"的失败才重试（限流、服务端 5xx、网络断、超时），
     * 密钥/额度/参数这类重试只会让人白等。等待过程分片报秒数，界面上就能显示倒计时，
     * 而不是让人对着一个不动的"生成中"猜它是不是死了。
     */
    let retry = 0;
    for (;;) {
        try {
            // 退避结束、真正准备再发请求了：先通知上层收掉“重试等待”标签，
            // 再进入这一次尝试。首次也报一次，上层可据此重置本轮等待首字的起点。
            try { onAttemptStart && onAttemptStart({ attempt: retry + 1, retry, max: RETRY_POLICY.max }); } catch { /* 状态刷新不得左右请求 */ }
            return await attemptOnce();
        } catch (e) {
            // 只有本轮的 abortSignal 真被叫停，AbortError 才是“已停止”。
            // 浏览器/代理自己抛的同名错误是断流：归一成可重试的网络错误，不能当作用户按了停止。
            const error = (abortSignal && abortSignal.aborted) ? e : normalizeUnexpectedAbort(e);
            if (error !== e) {
                try { addLog('模型响应流被非用户原因中断，按网络断流处理', { original: String(e && e.name || ''), retry: retry + 1, emitted }); } catch { /* 日志不得左右请求 */ }
            }
            const failure = classifyRequestError(error);
            const canRetry = !!failure && failure.retryable && !emitted && retry < RETRY_POLICY.max
                && !(abortSignal && abortSignal.aborted);
            if (!canRetry) {
                if (failure) error.ofaiFailure = failure;
                throw error;
            }
            retry += 1;
            const delayMs = failure.retryAfterMs || backoffMs(retry);
            try {
                onRetry && onRetry({
                    retry,
                    max: RETRY_POLICY.max,
                    delayMs,
                    failure: { code: failure.code, message: failure.message },
                });
            } catch { /* 界面刷新不得左右重试 */ }
            const ok = await waitRetryDelay(delayMs, abortSignal, (leftMs) => {
                try { onRetryTick && onRetryTick({ seconds: Math.max(1, Math.ceil(leftMs / 1000)) }); } catch { /* ignore */ }
            });
            if (!ok) {
                const err = new Error('已停止');
                err.name = 'AbortError';
                throw err;
            }
        }
    }
}

/** 可被叫停的等待：按秒回调剩余时间，叫停时立刻返回 false。 */
function waitRetryDelay(delayMs, abortSignal, onTick) {
    if (abortSignal && abortSignal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
        const startedAt = Date.now();
        let ticker = 0;
        let timeout = 0;
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            if (ticker) clearInterval(ticker);
            if (timeout) clearTimeout(timeout);
            try { abortSignal && abortSignal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
            resolve(ok);
        };
        const onAbort = () => finish(false);
        try { abortSignal && abortSignal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ }
        // 每 250ms 量一次真实剩余，界面按秒显示；用真实时间而不是累加，避免定时器被节流后倒计时说谎。
        ticker = setInterval(() => {
            const left = delayMs - (Date.now() - startedAt);
            if (onTick) { try { onTick(Math.max(0, left)); } catch { /* ignore */ } }
        }, 250);
        timeout = setTimeout(() => finish(true), delayMs);
    });
}
