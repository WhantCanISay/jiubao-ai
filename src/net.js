import { getCtx } from './env.js';
import { ofaiSaveLocal } from './export-intercept.js';
import { OFAI, checkConfirmToken } from './state.js';
import { getDeepSeekKey } from './deepseek-key.js';
import { dsFetch, dsSearch, formatSearchForModel } from './deepseek-app.js';
import { citeWsPath, loadWsPolicy, writeWorkspaceFile } from './persist.js';
import { clip, stripSecrets, uid, SECRET_KEY_RE, redactSecretText } from './util.js';
import { canPageAccess, canUseNativeScripts, currentWsPolicyId, getWsPolicy, isStrictSandbox } from './ws-policy.js';
import { addLog } from '../ui/log.js';
import { requestUserAnswers } from '../ui/ask.js';
import { fetchInspectorDetail, fetchInspectorItems, inspectorGetText, inspectorListText, probeInspector } from './inspector.js';
import { wasmLanguageOf, runWasmScript } from './wasm.js';
import { vmLanguageOf, runVmScript } from './vm.js';

function headersOf(ctx) {
    try {
        return typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
    } catch {
        return {};
    }
}

function applyTemplate(tpl, vars) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(String(vars[k] ?? '')));
}

async function tryFetch(url, opts) {
    const res = await fetch(url, opts);
    const text = await res.text();
    return { ok: res.ok, status: res.status, headers: Object.fromEntries(res.headers.entries()), text, url: res.url || url };
}

/* ── 一次抓取/搜索的时限：**每一次请求都要有头** ────────────────────────────────
 * 浏览器自己的 fetch 没有超时：TCP 卡在半开、对方回了 200 却不再发字节，这条 await
 * 可以挂几分钟甚至更久（手机网络切换、墙、对端限速都会这样）。挂住的后果不是"慢"：
 * 一个工具卡在那儿，后面的工具全部排队，用户点了停止也没用 —— 那条链根本不认 signal。
 * 所以每个网络请求都带两样东西：父信号（用户按停止）+ 自己的时限（到点按失败返回）。
 * 时限只作用在**这一次请求**上：一轮里试了几条抓取线路，就各算各的 30 秒。 */
const TOOL_HTTP_TIMEOUT_MS = 30000;
const TOOL_HTTP_TIMEOUT_SHORT_MS = 20000;

/** 用户的停止键 + 这一次请求的时限，谁先到就断谁。 */
export function toolAbortSignal(parent, ms) {
    const budget = Number(ms) > 0 ? Number(ms) : TOOL_HTTP_TIMEOUT_MS;
    try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            const t = AbortSignal.timeout(budget);
            if (!parent) return t;
            if (typeof AbortSignal.any === 'function') return AbortSignal.any([parent, t]);
        }
    } catch { /* 往下退到手工实现 */ }
    try {
        const ac = new AbortController();
        if (parent) {
            if (parent.aborted) { ac.abort(); return ac.signal; }
            try { parent.addEventListener('abort', () => { try { ac.abort(); } catch { /* 已断 */ } }, { once: true }); } catch { /* 老运行时 */ }
        }
        setTimeout(() => { try { ac.abort(); } catch { /* 已断 */ } }, budget);
        return ac.signal;
    } catch {
        return parent || undefined;
    }
}

/** 用户按了停止（不是超时）。消息用「已停止」，工具卡片据此显示"已停止"而不是"失败"。 */
export function stoppedToolError() {
    const e = new Error('已停止');
    e.name = 'AbortError';
    e.ofaiStopped = true;
    return e;
}

function isStopped(signal) {
    return !!(signal && signal.aborted);
}

// 用户自己配置的线路。浏览器不能指定网卡，所以"多条线路"就是这里的多行：
// 按顺序试，谁先成功用谁。要真正按网卡走，就把某一行的地址填成本机小助手
// （例如 http://127.0.0.1:8080/fetch?url={url}），由那个小助手决定绑哪张网卡。
export function configuredFetchRoutes() {
    const list = [];
    const arr = Array.isArray(OFAI.settings.fetchRoutes) ? OFAI.settings.fetchRoutes : [];
    arr.forEach((r) => {
        const tpl = String((r && r.template) || '').trim();
        if (!tpl) return;
        list.push({ name: String((r && r.name) || '').trim() || '自定义线路', template: tpl });
    });
    if (!list.length) {
        const legacy = String(OFAI.settings.fetchProxyTemplate || '').trim();
        if (legacy) list.push({ name: '自定义线路', template: legacy });
    }
    return list;
}

// 只对同站地址带酒馆的登录凭据；发到第三方线路等于把用户自己的登录凭证送出去。
function isSameOriginTarget(target) {
    try {
        if (target.startsWith('/')) return true;
        const here = (typeof location !== 'undefined' && location.origin) ? location.origin : '';
        return !!here && new URL(target, here).origin === here;
    } catch {
        return false;
    }
}

/**
 * 酒馆自带的搜索/读网页后端。
 *
 * 就是酒馆右上角那个「搜索工具」扩展用的同一套接口（`/api/search/*`）：
 * 请求由**酒馆服务器**发出，所以不受浏览器跨站限制 —— 这是浏览器插件唯一能"真的读到网页"的路。
 *
 * 安全性：读网页那个接口自带守卫（只允许 http/https、**域名**、不许带端口），
 * 所以它不会变成"拿机主的服务器去探机主自己的内网"。机主自己在酒馆里也是用这个接口的，
 * 我们并不是新开一个口子。
 */
export const TAVERN_SEARCH_SETTINGS_KEY = 'search_tools';

/** 读酒馆「搜索工具」扩展里用户已经配好的源（省得在酒保再配一遍）。 */
export function tavernSearchSettings() {
    const ctx = getCtx();
    const bag = (ctx && ctx.extensionSettings) || {};
    const raw = bag[TAVERN_SEARCH_SETTINGS_KEY];
    const s = raw && typeof raw === 'object' ? raw : {};
    const providers = s.providers && typeof s.providers === 'object' ? s.providers : {};
    // 注意：'ddg' 是 Luker 分支自己加的搜索源，官方酒馆没有这一项。
    // 所以酒保自己的兜底值用官方也有的 searxng；用户若在酒馆里明确选了别的，就尊重用户的选择。
    const source = String(s.provider || '').trim().toLowerCase();
    const per = providers[source] && typeof providers[source] === 'object' ? providers[source] : {};
    return {
        // 酒馆里到底有没有「搜索工具」这份配置。官方分支**没有**这个扩展 ——
        // 那边这里永远是 false，此时酒保不该假装"酒馆选了 searxng"，而应该
        // 让用户看到"酒馆没配过源"这个事实。
        configured: !!(raw && typeof raw === 'object'),
        // sourcePicked 为空 = 用户根本没在酒馆里选过源，下面这个 searxng 是**酒保自己的兜底**。
        // 两者必须区分开：否则工具返回会写着"当前：searxng"，让模型以为那是用户的选择。
        sourcePicked: source,
        source: source || 'searxng',
        searxngBaseUrl: String((providers.searxng && providers.searxng.baseUrl) || '').trim(),
        safeSearch: String(per.safeSearch || s.safeSearch || 'moderate'),
        maxResults: Math.max(1, Math.min(20, Math.floor(Number(s.maxResults) || 8))),
    };
}

/**
 * DeepSeek 应用 API 的 key（用户填在酒保设置里那份）。
 *
 * 为什么酒保要自己留一份：那几条接口（搜索 / 抓网页 / OCR / 语音）是**浏览器直连**
 * api.deepseek.com 的，酒馆的密钥库前端读不到明文（allowKeysExposure 默认关）。
 * 实测 api.deepseek.com 允许跨站读取（CORS 放行），所以这条路在**官方分支同样可用**，
 * 不依赖任何分支专有接口 —— 这也是酒保在官方酒馆上最稳的联网能力。
 */
function dsKey() {
    return getDeepSeekKey();
}

function jsonHeaders(ctx) {
    return { ...headersOf(ctx), 'Content-Type': 'application/json' };
}

// 酒馆对写接口有 CSRF 防护：光带登录 cookie 不够，还必须带令牌，否则一律 403。
// 令牌存在 ctx.getRequestHeaders() 里；取不到就自己去 /csrf-token 要一个（页面同源，拿得到）。
// 缓存起来，令牌过期（403）时再刷新一次重试。
let csrfToken = null;

async function readCsrfToken(force) {
    if (csrfToken && !force) return csrfToken;
    const ctx = getCtx();
    try {
        if (typeof ctx.getRequestHeaders === 'function') {
            const h = ctx.getRequestHeaders() || {};
            const t = h['X-CSRF-Token'] || h['x-csrf-token'];
            if (t) { csrfToken = t; return csrfToken; }
        }
    } catch { /* 拿不到就往下走，自己去要 */ }
    try {
        const r = await fetch('/csrf-token', { credentials: 'same-origin' });
        if (r.ok) {
            const j = await r.json().catch(() => null);
            if (j && j.token) { csrfToken = j.token; return csrfToken; }
        }
    } catch { /* 老版本酒馆可能没有这个地址 */ }
    return null;
}

async function tavernSearchPostOnce(path, body, token, signal) {
    const headers = jsonHeaders(getCtx());
    if (token) headers['X-CSRF-Token'] = token;
    const res = await fetch(path, {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify(body),
        signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_MS),
    });
    const text = await res.text();
    return { res, text };
}

async function tavernSearchPost(path, body, { signal } = {}) {
    let token = await readCsrfToken(false);
    let { res, text } = await tavernSearchPostOnce(path, body, token, signal);
    // 403 多半是令牌没带上或过期了。刷新一次再试，别让用户看到莫名其妙的 403。
    if (res.status === 403) {
        token = await readCsrfToken(true);
        if (token) ({ res, text } = await tavernSearchPostOnce(path, body, token, signal));
    }
    if (!res.ok) {
        const hint = res.status === 403 ? '（酒馆拒绝了这次请求，页面可能未处于正常登录状态。）' : '';
        const err = new Error('酒馆的搜索后端 ' + path + ' 返回 HTTP ' + res.status + hint
            + '：' + clip(String(text || '').trim(), 240));
        // 状态码要带出去：调用方靠它区分"这条路不存在（404）"和"这次请求失败了"。
        err.status = res.status;
        throw err;
    }
    return { ok: true, status: res.status, headers: Object.fromEntries(res.headers.entries()), text, url: path };
}

/**
 * 酒馆的搜索后端有两代接口，得两边都能用：
 *
 *   · 通用路由 `/api/search/query` —— body 里带 provider。**Luker 分支有**，
 *     而且只有它认识 ddg / brave / exa / deepseek 这几个新增的源；
 *   · 逐源路由 `/api/search/<源名>` —— **官方分支只有这几个**：
 *     serpapi / searxng / tavily / koboldcpp / serper / zai。
 *
 * 官方分支没有 /query（打过去是 404），而 Luker 的逐源路由里又没有 deepseek。
 * 所以顺序是：先打通用路由，**只有 404**（= 这条路不存在）才退回逐源路由。
 * 其它错误（400 未知源 / 403 / 500）原样抛出去 —— 那是真的失败了，不该悄悄换路。
 */
const OFFICIAL_SEARCH_ROUTES = new Set(['serpapi', 'searxng', 'tavily', 'koboldcpp', 'serper', 'zai']);

async function tavernSearchByProvider(src, body, opts = {}) {
    try {
        return await tavernSearchPost('/api/search/query', { provider: src, ...body }, opts);
    } catch (e) {
        if (!e || e.status !== 404) throw e;
    }
    if (OFFICIAL_SEARCH_ROUTES.has(src)) {
        return tavernSearchPost('/api/search/' + src, body, opts);
    }
    throw new Error('这套酒馆后端没有「' + src + '」这个搜索源：通用接口 /api/search/query 不存在，逐源接口里只有 '
        + [...OFFICIAL_SEARCH_ROUTES].join(' / ') + '。');
}

/**
 * 用酒馆自带的搜索后端搜一次。
 * source 缺省时用用户在酒馆「搜索工具」里选的那个源；用户没选过就用 searxng（酒保兜底）。
 * 官方分支的源：serpapi / searxng / tavily / koboldcpp / serper / zai；
 * ddg / brave / exa / deepseek 是 Luker 分支新增的（官方分支上会得到 404）。
 */
export async function tavernWebSearch(query, { source, maxResults, signal } = {}) {
    const cfg = tavernSearchSettings();
    const src = String(source || cfg.source || 'searxng').toLowerCase();
    const body = {
        query,
        max_results: Math.max(1, Math.min(20, Math.floor(Number(maxResults) || cfg.maxResults))),
        safe_search: cfg.safeSearch,
        time_range: '',
        region: '',
    };
    if (src === 'searxng') {
        if (!cfg.searxngBaseUrl) {
            // 只报事实：当前源是什么、缺的是哪个值。不写"去某个菜单点某个东西"的指路。
            throw new Error('酒馆当前选的搜索源是 searxng，但酒馆搜索设置里 searxng 的实例地址（baseUrl）是空的，'
                + '所以这次请求没有发出去。');
        }
        body.baseUrl = cfg.searxngBaseUrl;
    }
    return tavernSearchByProvider(src, body, { signal });
}

/**
 * 让酒馆服务器替我们抓一个网址。
 * html:false 表示"原样返回上游内容"（HTML / JSON / 文本都行），不经过任何第三方阅读器。
 */
export async function tavernVisit(url, { signal } = {}) {
    return tavernSearchPost('/api/search/visit', { url, html: false }, { signal });
}

function serverFetchAllowed() {
    return OFAI.settings.allowServerFetch !== false;
}

export function parseFetchRoutes(text) {
    const out = [];
    String(text || '').split('\n').forEach((line) => {
        const raw = line.trim();
        if (!raw || raw.startsWith('#')) return;
        const cut = raw.indexOf('|');
        const name = cut >= 0 ? raw.slice(0, cut).trim() : '';
        const template = cut >= 0 ? raw.slice(cut + 1).trim() : raw;
        if (!template) return;
        out.push({ name: name || '自定义线路', template });
    });
    return out;
}

export function formatFetchRoutes(list) {
    return (Array.isArray(list) ? list : [])
        .map((r) => ((r && r.name ? r.name + ' | ' : '') + String((r && r.template) || '')))
        .join('\n');
}

/**
 * 网址的"人看的版本"。
 *
 * 模型经常把中文网址写成 %E4%BD%A9%E4%B8%BD%E5%8D%A1 这种形式，界面和日志里全是乱码似的
 * 百分号，用户根本认不出这是哪个页面；更糟的是模型自己也会被这一串骗到，以为自己抓的是别的页。
 * 这里把能还原的 UTF-8 百分号编码还原成原文（还原失败就原样返回），请求也用它 ——
 * fetch 自己会做合法编码，中文直接传没问题。
 */
export function readableUrl(input) {
    const s = String(input || '').trim();
    if (!s || !/%[0-9A-Fa-f]{2}/.test(s)) return s;
    try {
        const out = decodeURI(s);
        // 只接受"还原后没有控制字符、也没有变得更怪"的结果
        return /[\u0000-\u001f]/.test(out) ? s : out;
    } catch {
        return s;
    }
}

/**
/**
 * 「空壳页」判定：HTML 里只有骨架、正文要等浏览器脚本跑起来才有。
 *
 * 判据：去掉标签后几乎没字，同时身上带着前端框架的痕迹（Next / Nuxt / Angular / React 根节点、
 * 骨架屏、"正在载入"这类占位文案）。判宽一点没坏处 —— 最坏结果是多提示一句，不会误删内容。
 */
export function looksLikeShell(text, mime) {
    const raw = String(text || '');
    if (!raw) return false;
    const head = String(mime || '');
    // 已经是 markdown / 纯文本（比如 DeepSeek 抓取回来的）就不按 HTML 判；
    // 但如果它短得可疑、又带着占位文案，仍然算壳。
    const isHtml = !head || /html|xml/i.test(head) || /<html|<body|<div|<script/i.test(raw.slice(0, 2000));
    const plain = raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const marks = [
        '_next/static', '__NEXT_DATA__', '__next_f', '_nuxt/', '__NUXT__',
        'ng-version', 'data-reactroot', 'skeleton', '正在载入', '正在加载', '加载中',
        'Loading...', 'id="root"', 'id="app"',
    ];
    const hits = marks.filter((m) => raw.includes(m)).length;
    if (!isHtml) return hits >= 1 && plain.length < 400;
    if (plain.length > 1500) return false;
    return hits >= 2 || (hits >= 1 && plain.length < 400);
}

/**
 * 抓一个网址。
 *
 * 只用浏览器自己发请求：先直连，再按顺序试用户自己配置的线路。
 *
 * 绝不走酒馆服务端的 /proxy/。以前这条路会让机主的服务器替用户去访问任意网址——
 * 在公开酒馆上，等于把机主自己的内网（本机端口、云厂商的密钥页面等）
 * 交给任何一个使用者去探，而且使用者本人可能完全不知道发生了什么。
 * 改成客户端直连之后，请求始终发自用户自己的机器：
 * 打到 127.0.0.1 打的是用户自己的本机，不再是机主的服务器。
 */
export async function fetchUrl(args, { signal } = {}) {
    const rawUrl = String(args.url || args.href || '').trim();
    if (!rawUrl) throw new Error('缺少 url');
    // 还原中文：模型给的地址常被写成 %E4%BD%A9…，用户看不懂，模型自己也容易被骗。
    const url = readableUrl(rawUrl);
    if (!/^https?:\/\//i.test(url)) {
        throw new Error('fetch_url 只接受 http/https 网址，收到：' + clip(url, 80));
    }
    const ctx = getCtx();
    const errors = [];
    let last = null;
    const hasKey = !!dsKey();
    // 地址被还原过的话，把"原始写法"也带上，方便事后对照
    const urlExtra = url !== rawUrl ? { url_as_given: rawUrl } : null;

    /**
     * 收下一个抓到的结果。
     *
     * 只做一件事：这页正文要等脚本跑起来才有、我们只拿到空壳时，在结果里标
     * shell_page / readable 两个事实位；怎么处理由模型按场景判断，不夹带建议文案。
     */
    const deliver = (res, via, titleHint) => {
        const shell = looksLikeShell(res.text, res.headers && res.headers['content-type']);
        let extra = shell
            ? { shell_page: true, readable: false }
            : null;
        if (shell) addLog('fetch_url', { url, via, note: '未取得正文：页面需脚本渲染' });
        if (urlExtra) extra = { ...(extra || {}), ...urlExtra };
        return cacheFetchResult(url, res, via, titleHint, extra);
    };

    // 0) 填了 DeepSeek key：先让 DeepSeek 服务器去抓。
    //    为什么排第一：浏览器直连几乎一定被跨站策略挡（下面第 1 步失败是常态），
    //    而这条路是 DeepSeek 那边发请求，没有跨站限制，回来的是已经提干净的正文
    //    （实测 example.com 183ms / 916 字，真站点 3~4 秒）。
    //    重要：它会自己把页面渲染一遍 —— 实测 fz.wiki 这种 Next.js 站能拿回 11,324 字真正文，
    //    而只取 HTML 的四条老路只有 88 KB 的空壳。所以「要不要填 key」不是可选项，是能不能读的关键。
    //    代价是把网址告诉了 DeepSeek —— 用户填了 key 就是在用他的 DeepSeek 额度，
    //    这一条写进结果里的 via 字段，事后能查。
    if (hasKey) {
        try {
            const r = await dsFetch(dsKey(), { url, signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_MS) });
            if (r && r.content) {
                return deliver({
                    ok: true,
                    status: 200,
                    headers: { 'content-type': 'text/markdown' },
                    text: r.content,
                    url,
                }, 'DeepSeek 抓取', r.title);
            }
            errors.push('DeepSeek 抓取返回了空正文');
        } catch (e) {
            if (isStopped(signal)) throw stoppedToolError();
            errors.push('DeepSeek 抓取失败： ' + clip(String((e && e.message) || e), 160));
        }
    }

    // 1) 浏览器直连。跨站被 CORS 挡掉是常态，不是错误配置。
    try {
        last = await tryFetch(url, { signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_SHORT_MS) });
        if (last.ok) return deliver(last, '直连');
        errors.push('直连 HTTP ' + last.status);
    } catch (e) {
        if (isStopped(signal)) throw stoppedToolError();
        errors.push('浏览器直连失败： ' + e.message);
    }

    // 2) 用户自己配置的线路，按顺序试。
    for (const route of configuredFetchRoutes()) {
        let target = '';
        try {
            target = applyTemplate(route.template, { url, query: url });
        } catch (e) {
            errors.push(route.name + '：抓取线路模板格式错误（' + e.message + '）');
            continue;
        }
        if (!/^https?:\/\//i.test(target) && !target.startsWith('/')) {
            errors.push(route.name + '：模板生成的地址必须为 http/https');
            continue;
        }
        try {
            last = await tryFetch(target, { headers: isSameOriginTarget(target) ? headersOf(ctx) : {}, signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_SHORT_MS) });
            if (last.ok) return deliver(last, route.name);
            errors.push(route.name + ' HTTP ' + last.status);
        } catch (e) {
            if (isStopped(signal)) throw stoppedToolError();
            errors.push(route.name + ' 失败: ' + e.message);
        }
    }

    // 3) 酒馆服务器代抓。浏览器直连被跨站策略挡掉是常态（绝大多数网站都不允许别的网页读它），
    //    而酒馆自己的「搜索工具」扩展就是用这个接口读网页的 —— 自带内网守卫，不是新开的口子。
    if (serverFetchAllowed()) {
        try {
            last = await tavernVisit(url, { signal });
            if (last.ok) return deliver(last, '酒馆服务器代抓');
            errors.push('酒馆服务器代抓 HTTP ' + last.status);
        } catch (e) {
            if (isStopped(signal)) throw stoppedToolError();
            errors.push('酒馆服务器代抓失败: ' + e.message);
        }
    } else {
        errors.push('未开启「允许通过酒馆服务器抓取网页和搜索」');
    }

    throw new Error('fetch_url 未取得正文。\\n'
        + errors.join('\n')
        + '\\n\\n各抓取方式的限制：'
        + '\\n- 绝大多数网站不允许别的网页直接读它的内容，所以浏览器直连失败是常态，不是配置错；'
        + '\\n- 酒馆服务器代抓由「允许通过酒馆服务器抓取网页和搜索」控制，默认开启；'
        + '\n- 这条接口只允许公网域名，**不许带端口、不许是 IP**（内网守卫），所以 '
        + 'http://某个IP:8080/ 这类地址它一定会拒绝；这种地址只能用你自己的线路；'
        + '\n- 抓取线路：设置项「抓取线路」按 名称 | 地址模板 的格式配置，地址模板里用 {url} 占位；'
        + '\n- 需要指定走哪张网卡：浏览器没有这个能力，可以配一条指向本机小助手的线路，'
        + '由小助手决定绑哪张网卡，例如 http://127.0.0.1:8080/fetch?url={url}。'
        + '\n\n正文未取到（返回的 HTML 只含需脚本渲染的页面骨架）。');
}

const MAX_CACHE_CHARS = 4_000_000;

async function cacheFetchResult(url, last, via, titleHint, extra) {
    const id = uid('cache');
    const title = titleHint || (last.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    const mime = (last.headers['content-type'] || 'text/html').split(';')[0].trim();
    const ext = mime.includes('json') ? '.json' : (mime.includes('html') ? '.html' : '.txt');
    const path = 'cache/' + id + ext;
    // 上限：有些页面（尤其是接口返回的大 JSON）能到几十上百 MB，
    // 直接往工作区里写会撞上体积上限、报一个跟"抓取"毫不相干的错。
    const clipped = last.text.length > MAX_CACHE_CHARS
        ? last.text.slice(0, MAX_CACHE_CHARS)
        : last.text;
    await writeWorkspaceFile(OFAI.currentWorkspaceId, path, clipped, mime);
    const preview = clip(clipped.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), 1200);
    addLog('fetch_url', { url, via, path, status: last.status });
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* ui 可能未开 */ }
    return JSON.stringify({
        cache_id: id,
        path: 'ws/' + path,
        via,
        // 网址一律给人能读的版本（中文不转成 %E4%BD%A9…），界面和日志才认得出是哪个页面
        url: readableUrl(url),
        status: last.status,
        title: String(title).replace(/\s+/g, ' ').trim().slice(0, 200),
        chars: last.text.length,
        stored_chars: clipped.length,
        truncated: clipped.length < last.text.length,
        preview,
        // extra：只在页面不存在或只抓到空壳时带对应的结构化事实位。
        ...(extra || {}),
    }, null, 2);
}

export async function runSearch(args, { signal } = {}) {
    const query = String(args.query || args.q || '').trim();
    if (!query) throw new Error('缺少 query');
    const providers = OFAI.settings.searchProviders || [];
    const name = args.provider || args.source;
    const provider = name
        ? providers.find((p) => p.name === name || p.id === name)
        : providers[0];

    // ── 没配自己的搜索源：先看能不能自己搜，再借酒馆的 ──────────────────────
    if (!provider) {
        // ① 填了 DeepSeek key 就用它自己搜。这是唯一**两边都一样能用**的路：
        //    不依赖酒馆的搜索接口（官方分支没有 /api/search/query，也没有 search_tools 配置），
        //    而且是 DeepSeek 服务器去搜，没有跨站限制。
        //    信息也比借酒馆那条多：带发布时间、站点名、权威性；要正文还能要 need_content。
        if (dsKey()) {
            try {
                const r = await dsSearch(dsKey(), {
                    query,
                    count: Math.max(1, Math.min(20, Math.floor(Number(args.count) || 8))),
                    signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_MS),
                });
                if (r && Array.isArray(r.results) && r.results.length) {
                    return cacheFetchResult('search:' + query, {
                        ok: true,
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        text: formatSearchForModel(r),
                        url: 'https://api.deepseek.com/v1/tools/search',
                    }, 'DeepSeek 搜索(' + r.results.length + ' 条)');
                }
                addLog('DeepSeek 搜索没有结果，改用酒馆的源', { query: query.slice(0, 60) });
            } catch (e) {
                if (isStopped(signal)) throw stoppedToolError();
                // 不掉链子：key 过期 / 额度用完 / 网络问题，都退回酒馆那条路，
                // 错因留在日志里，并继续往下走。
                addLog('DeepSeek 搜索失败，改用酒馆搜索源', { err: clip(String((e && e.message) || e), 200) });
            }
        }

        // ② 借酒馆里已经配好的那个源：请求由酒馆服务器发出，密钥留在酒馆密钥库里
        //    （酒保连它的明文都读不到，也不需要读到）。
        const cfg = tavernSearchSettings();
        try {
            const res = await tavernWebSearch(query, { signal });
            return cacheFetchResult('search:' + query, res, '酒馆自带搜索(' + cfg.source + ')');
        } catch (e) {
            if (isStopped(signal)) throw stoppedToolError();
            throw new Error('search 未完成：未配置 searchProviders，也未配置 DeepSeek 密钥。'
                + '酒馆搜索服务返回：' + (e && e.message ? e.message : String(e)));
        }
    }

    // 带密钥的搜索源走用户确认门。旧代码写成 `!args.confirm_token` + 空块，
    // 等于「令牌只要存在（随便什么字符串）就放行」，是一道装饰门。
    // 现在与 library.js / surfaces.js 一样调用 checkConfirmToken 做真实校验。
    if (SECRET_like(provider) && !checkConfirmToken(args.confirm_token || args.confirmToken).ok) {
        throw new Error('搜索源配置含密钥，缺少有效的 confirm_token。');
    }

    // ── type: 'tavern'：指定用酒馆自己的某个搜索源（source 缺省 = 酒馆当前选的那个）
    if (String(provider.type || provider.method || '').toLowerCase() === 'tavern') {
        const res = await tavernWebSearch(query, { source: provider.source || provider.engine, signal });
        return cacheFetchResult('search:' + query, res, '酒馆自带搜索(' + String(provider.source || tavernSearchSettings().source) + ')');
    }

    const vars = { query, q: query };
    const url = applyTemplate(provider.urlTemplate || provider.url || '', vars);
    const method = String(provider.type || provider.method || 'get').toLowerCase();
    const headers = { ...(provider.headers || {}) };
    if (provider.apiKey) headers.Authorization = headers.Authorization || ('Bearer ' + provider.apiKey);
    let body;
    if (method === 'post') {
        const tpl = provider.bodyTemplate || '{"q":"{query}"}';
        body = applyTemplate(tpl, vars);
        if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
    }

    // 自己配的源：浏览器直连优先；被跨站策略挡下就按用户配的线路再试一遍 ——
    // 搜索接口几乎都不给跨站读取权限，所以"配了却搜不通"多半就是缺这一步。
    const errors = [];
    try {
        const res = await tryFetch(url, { method: method === 'post' ? 'POST' : 'GET', headers, body, signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_MS) });
        if (res.ok) return cacheFetchResult('search:' + query, res, 'search:' + (provider.name || 'default'));
        errors.push('直连 HTTP ' + res.status);
    } catch (e) {
        if (isStopped(signal)) throw stoppedToolError();
        errors.push('搜索接口直连失败： ' + e.message);
    }
    for (const route of configuredFetchRoutes()) {
        let target = '';
        try {
            target = applyTemplate(route.template, { url, query });
        } catch (e) {
            errors.push(route.name + '：模板填得不对（' + e.message + '）');
            continue;
        }
        if (!/^https?:\/\//i.test(target) && !target.startsWith('/')) {
            errors.push(route.name + '：模板必须生出一个 http/https 地址');
            continue;
        }
        try {
            const res = await tryFetch(target, {
                method: method === 'post' ? 'POST' : 'GET',
                headers: { ...headers, ...(isSameOriginTarget(target) ? headersOf(getCtx()) : {}) },
                body,
                signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_SHORT_MS),
            });
            if (res.ok) return cacheFetchResult('search:' + query, res, route.name);
            errors.push(route.name + ' HTTP ' + res.status);
        } catch (e) {
            if (isStopped(signal)) throw stoppedToolError();
            errors.push(route.name + ' 失败: ' + e.message);
        }
    }
    throw new Error('search 用「' + (provider.name || 'default') + '」搜索失败：\\n' + errors.join('\n'));
}

function SECRET_like(provider) {
    return !!(provider?.apiKey || provider?.headers?.Authorization);
}

function languageAliases(lang) {
    const s = String(lang || 'javascript').toLowerCase();
    if (s === 'js' || s === 'javascript' || s === 'iframe-js') return ['javascript', 'js'];
    return [s];
}

function findRuntime(language) {
    const aliases = languageAliases(language);
    const list = OFAI.settings.scriptRuntimes || [];
    return list.find((r) => aliases.includes(String(r.language || '').toLowerCase())
        || (r.aliases || []).some((a) => aliases.includes(String(a).toLowerCase()))
        || aliases.includes(String(r.id || '').toLowerCase()));
}

const SCRIPT_TIMEOUT_DEFAULT_MS = 8000;
const SCRIPT_TIMEOUT_MAX_MS = 600000;

/**
 * run_script 的时长上限。模型写参数时不总叫 timeout_ms：别的一些工具用 timeout / ms，
 * 它偶尔会照抄过来。**认名字就把这几个一起认**，不然参数被静默忽略、退回 8 秒默认值，
 * 模型以为"我设了 60 秒"，其实 8 秒就被掐死了 —— 这就是"timeout_ms 有时不管用"。
 * 上限 10 分钟：再久的脚本该用 watch / task，而不是把这一轮按住。
 */
function scriptTimeoutMs(args, runtime, maxMs = SCRIPT_TIMEOUT_MAX_MS) {
    const raw = args.timeout_ms ?? args.timeoutMs ?? args.timeout ?? args.ms ?? (runtime && runtime.timeout_ms);
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return SCRIPT_TIMEOUT_DEFAULT_MS;
    return Math.min(n, maxMs);
}

export async function runScript(args, { signal } = {}) {
    const language = args.language || args.lang || 'javascript';
    const code = String(args.code || '');
    if (!code.trim()) throw new Error('缺少 code');
    const input = args.input || '';
    const cacheId = args.cache_id || args.cacheId || '';

    // 权限是所有语言的入口闸，必须在加载运行时、挂载工作区或执行任何代码之前读取。
    // Python/bash/Linux 能读写真实工作区文件，不是同源 iframe；默认不向 AI 开放。
    try { await loadWsPolicy(); } catch { /* 下方用缓存时还要求它属于当前工作区 */ }
    const policy = getWsPolicy();
    const nativeAllowed = canUseNativeScripts()
        && (!OFAI.currentWorkspaceId || currentWsPolicyId() === OFAI.currentWorkspaceId);
    const nativeDisabled = (lang) => JSON.stringify({
        ok: false,
        blocked: true,
        code: 'NATIVE_SCRIPTS_DISABLED',
        language: lang,
        error: '当前工作区没有允许 AI 调用 Python、bash 或 Linux。请在酒保设置的工作区权限中由用户开启「允许 AI 调用 Python / bash / Linux」；AI 不能自行修改权限文件。',
    }, null, 2);

    // linux：浏览器里的 Linux 虚拟机（v86），跑真的 Linux 用户态和 i686 ELF 二进制。
    const vmLang = vmLanguageOf(language);
    if (vmLang) {
        if (!nativeAllowed) return nativeDisabled(language);
        const timeoutMs = scriptTimeoutMs(args, { timeout_ms: 30000 });
        let r;
        try {
            r = await runVmScript({ language: vmLang, code, input, files: args.files, signal, timeoutMs });
        } catch (e) {
            if (signal && signal.aborted) throw stoppedToolError();
            throw e;
        }
        return shapeBrowserRunResult({ language, runtime: r.runtime || 'v86-linux', kind: 'browser-vm' }, r);
    }

    // python / bash 这类语言：在浏览器里用 WASM 运行时跑（Pyodide / bashkit）。
    // 不用本机装东西，也不占酒馆服务器权限 —— 手机、平板、云酒馆上都一样能用。
    const wasmLang = wasmLanguageOf(language);
    if (wasmLang) {
        if (!nativeAllowed) return nativeDisabled(language);
        const timeoutMs = scriptTimeoutMs(args, null);
        let r;
        try {
            r = await runWasmScript({ language: wasmLang, code, input, signal, timeoutMs });
        } catch (e) {
            if (signal && signal.aborted) throw stoppedToolError();
            throw e;
        }
        return shapeBrowserRunResult({ language, runtime: r.runtime || wasmLang, kind: 'browser-wasm' }, r);
    }

    let runtime = findRuntime(language);

    if (!runtime) {
        const aliases = languageAliases(language);
        if (aliases.includes('javascript') || aliases.includes('js')) {
            runtime = { id: 'iframe-js', language: 'javascript', kind: 'iframe-js' };
        } else {
            return JSON.stringify({
                ok: false,
            error: '没有匹配语言 ' + language + ' 的运行时。',
                language,
                runtimes: OFAI.settings.scriptRuntimes || [],
            }, null, 2);
        }
    }

    const kind = runtime.kind || 'iframe-js';
    if (kind === 'iframe-js' || kind === 'iframe-js-bootstrap') {
        const src = kind === 'iframe-js-bootstrap'
            ? String(runtime.bootstrap || '') + '\n;' + code
            : code;
        const timeoutMs = scriptTimeoutMs(args, runtime);
        const isolated = isStrictSandbox() || !canPageAccess();
        const result = isolated
            ? await runIframeJs({ code: src, input, cacheId, signal, timeoutMs })
            : await runPageJs({ code: src, input, cacheId, signal, timeoutMs, allowGlobals: policy.allowGlobals });
        return packScriptResult({
            language,
            runtime: runtime.id,
            kind: isolated ? 'isolated-iframe' : 'page-context',
        }, result);
    }
    if (kind === 'http') {
        const endpoint = runtime.endpoint || runtime.urlTemplate;
        if (!endpoint) throw new Error('http 运行时缺少 endpoint');
        const res = await tryFetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(runtime.headers || {}) },
            body: JSON.stringify({ language, code, input, cache_id: cacheId }),
            signal: toolAbortSignal(signal, TOOL_HTTP_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error('脚本运行时 HTTP ' + res.status);
        return JSON.stringify({ ok: true, language, runtime: runtime.id, kind, output: clip(res.text, 8000) }, null, 2);
    }
    if (kind === 'url-module') {
        throw new Error('url-module 须先 ask_user 同意后再 fetch_url 拉运行时并写入 scriptRuntimes。本次未执行。');
    }
    throw new Error('未知运行时 kind: ' + kind);
}

const SCRIPT_RESULT_INLINE = 8000;
const SCRIPT_POST_CHUNK = 12000;

function stringifyValue(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    try {
        const s = JSON.stringify(value);
        return s === undefined ? String(value) : s;
    } catch {
        try { return String(value); } catch { return ''; }
    }
}

function sanitizeScriptOutput(output, logs) {
    let out = output;
    if (out != null && typeof out === 'object') {
        try { out = stripSecrets(out); } catch { /* 保原文 */ }
    }
    const text = out == null ? (logs || []).join('\n') : stringifyValue(out);
    // 出口再按"内容长相"过一遍。原来只对 object 调 stripSecrets，
    // 脚本 return 一个字符串就完全绕过过滤 —— 这是零成本的漏密钥口子。
    let final = String(text == null ? '' : text);
    try { final = redactSecretText(final); } catch { /* 过滤失败也不能把原文漏出去 */ }
    const safeLogs = (Array.isArray(logs) ? logs : []).map((l) => {
        try { return redactSecretText(String(l)); } catch { return '[日志已过滤]'; }
    });
    return { output: final, logs: safeLogs };
}

function previewEnds(text, head = 400, tail = 200) {
    const s = String(text ?? '');
    if (s.length <= head + tail + 20) return s;
    return s.slice(0, head) + '\n…\n' + s.slice(-tail);
}

function looksLikeHtml(s) {
    const t = String(s || '').trim();
    return t.startsWith('<') && /<\/?[a-zA-Z]/.test(t);
}

async function spillScriptOutput(text) {
    const s = String(text ?? '');
    const ext = looksLikeHtml(s) ? '.html' : '.txt';
    const mime = ext === '.html' ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8';
    const filePath = 'exports/run_script_' + uid('out') + ext;
    if (!OFAI.currentWorkspaceId) {
        return { path: '', preview: previewEnds(s) };
    }
    await writeWorkspaceFile(OFAI.currentWorkspaceId, filePath, s, mime);
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* 侧栏可能未开 */ }
    return { path: citeWsPath(filePath), preview: previewEnds(s) };
}

function stringifyScriptResult(obj) {
    try {
        return JSON.stringify(obj, null, 2);
    } catch (e) {
        return JSON.stringify({
            ok: obj && obj.ok !== false,
            language: obj && obj.language,
            kind: obj && obj.kind,
            output_path: obj && obj.output_path || '',
            output_chars: obj && obj.output_chars,
            preview: obj && obj.preview || '',
            error: '结果无法序列化：' + (e && e.message || e),
        }, null, 2);
    }
}

// 浏览器里跑的 python / bash / linux 虚拟机：stdout 有上限，但超过 8k 也按说明落盘到 ws/exports/，
// 只回一段预览 + 路径（别把几十 KB 原文全塞回模型）。
async function shapeBrowserRunResult(base, r) {
    const rawOut = String(r.stdout || '');
    const rawErr = String(r.stderr || '');
    const out = {
        ok: r.exitCode === 0 && !r.error,
        ...base,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        stdout: clip(rawOut, 60000),
        stderr: clip(rawErr, 20000),
        truncated: !!r.truncated || rawOut.length > 60000 || rawErr.length > 20000,
        ...(r.error ? { error: clip(r.error, 20000) } : {}),
    };
    if (rawOut.length > SCRIPT_RESULT_INLINE) {
        const spilled = await spillScriptOutput(rawOut);
        out.stdout = spilled.preview;
        out.stdout_chars = rawOut.length;
        out.truncated = true;
        if (spilled.path) {
            out.stdout_path = spilled.path;
        }
    }
    // 工作区同步：写回 / 删掉的文件 + 备注（比如某个文件太大没同步）。
    const wsNote = String(r.wsNote || '');
    const wsWritten = Array.isArray(r.wsWritten) ? r.wsWritten : [];
    const wsDeleted = Array.isArray(r.wsDeleted) ? r.wsDeleted : [];
    if (wsNote) out.ws_note = clip(wsNote, 2000);
    if (wsWritten.length) {
        out.ws_written = wsWritten.slice(0, 40);
        if (wsWritten.length > 40) out.ws_written_more = wsWritten.length - 40;
    }
    if (wsDeleted.length) {
        out.ws_deleted = wsDeleted.slice(0, 40);
        if (wsDeleted.length > 40) out.ws_deleted_more = wsDeleted.length - 40;
    }
    return JSON.stringify(out, null, 2);
}

async function packScriptResult(base, result) {
    const cleaned = sanitizeScriptOutput(result && result.output, result && result.logs);
    const packed = {
        ok: true,
        language: base.language,
        runtime: base.runtime,
        kind: base.kind,
        logs: cleaned.logs,
        output: cleaned.output,
    };
    if (cleaned.output.length > SCRIPT_RESULT_INLINE) {
        const spilled = await spillScriptOutput(cleaned.output);
        packed.output_path = spilled.path;
        packed.output_chars = cleaned.output.length;
        packed.preview = spilled.preview;
        packed.output = spilled.preview;
    }
    return stringifyScriptResult(packed);
}

function runIframeJs({ code, input, cacheId, signal, timeoutMs }) {
    return new Promise((resolve, reject) => {
        const iframe = document.createElement('iframe');
        iframe.sandbox = 'allow-scripts';
        iframe.style.cssText = 'position:fixed;left:-9999px;width:0;height:0;border:0;';
        const chunks = new Map();
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error('脚本超时'));
        }, timeoutMs || 8000);
        const onAbort = () => {
            cleanup();
            reject(new Error('脚本已取消'));
        };
        if (signal) {
            if (signal.aborted) { onAbort(); return; }
            signal.addEventListener('abort', onAbort, { once: true });
        }
        function cleanup() {
            clearTimeout(timeout);
            window.removeEventListener('message', onMsg);
            iframe.remove();
        }
        function onMsg(ev) {
            if (ev.source !== iframe.contentWindow) return;
            const data = ev.data || {};
            if (data && data.__ofai === 'script-chunk' && data.id != null) {
                let buf = chunks.get(data.id);
                if (!buf) {
                    buf = [];
                    chunks.set(data.id, buf);
                }
                buf[data.i] = typeof data.part === 'string' ? data.part : String(data.part ?? '');
                return;
            }
            if (data && data.__ofai === 'script') {
                cleanup();
                if (data.error) {
                    reject(new Error(data.error));
                    return;
                }
                let output = data.output;
                if (data.chunked && data.id != null && chunks.has(data.id)) {
                    output = chunks.get(data.id).join('');
                }
                resolve(sanitizeScriptOutput(output, data.logs || []));
            }
        }
        window.addEventListener('message', onMsg);
        const payload = JSON.stringify({ code, input, cacheId }).replace(/</g, '\\u003c');
        iframe.srcdoc = `<!doctype html><script>
          const payload = ${payload};
          const logs = [];
          const __log = console.log.bind(console);
          console.log = function(){ logs.push(Array.from(arguments).map(String).join(' ')); __log.apply(console, arguments); };
          function send(msg){ parent.postMessage(Object.assign({__ofai:'script'}, msg), '*'); }
          function sendOutput(output, logs) {
            var text = output == null ? logs.join('\\n') : (typeof output === 'string' ? output : (function(){ try { var s = JSON.stringify(output); return s == null ? String(output) : s; } catch (e) { return String(output); } })());
            var CHUNK = ${SCRIPT_POST_CHUNK};
            if (typeof text === 'string' && text.length > CHUNK) {
              var id = String(Math.random()).slice(2);
              var n = Math.ceil(text.length / CHUNK);
              for (var i = 0; i < n; i++) {
                parent.postMessage({ __ofai: 'script-chunk', id: id, i: i, n: n, part: text.slice(i * CHUNK, (i + 1) * CHUNK) }, '*');
              }
              send({ chunked: true, id: id, logs: logs });
              return;
            }
            send({ output: text, logs: logs });
          }
          (async function(){
            try {
              const fn = new (Object.getPrototypeOf(async function () {}).constructor)('input', 'cacheId', 'console', payload.code)   /* async 函数体：模型写的脚本常直接 await，普通函数体会报 await is only valid… */;
              const output = await fn(payload.input, payload.cacheId, console);
              sendOutput(output, logs);
            } catch (e) { send({ error: String(e && e.message || e) }); }
          })();
        <\/script>`;
        document.body.appendChild(iframe);
    });
}

function runPageJs({ code, input, cacheId, signal, timeoutMs, allowGlobals }) {
    return new Promise((resolve, reject) => {
        const logs = [];
        let settled = false;
        const timeout = setTimeout(() => finish(new Error('脚本超时')), timeoutMs || 8000);
        function finish(err, val) {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (signal) signal.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve(val);
        }
        const onAbort = () => finish(new Error('脚本已取消'));
        if (signal) {
            if (signal.aborted) { onAbort(); return; }
            signal.addEventListener('abort', onAbort);
        }
        const scriptConsole = {
            log: (...a) => { logs.push(a.map(String).join(' ')); console.log(...a); },
            info: (...a) => { logs.push(a.map(String).join(' ')); console.info(...a); },
            warn: (...a) => { logs.push(a.map(String).join(' ')); console.warn(...a); },
            error: (...a) => { logs.push(a.map(String).join(' ')); console.error(...a); },
        };
        const getContextFn = () => {
            if (typeof globalThis.Luker?.getContext === 'function') return globalThis.Luker.getContext();
            if (typeof globalThis.SillyTavern?.getContext === 'function') return globalThis.SillyTavern.getContext();
            if (typeof globalThis.getContext === 'function') return globalThis.getContext();
            throw new Error('getContext 不可用');
        };
        const extras = {};
        (Array.isArray(allowGlobals) ? allowGlobals : []).forEach((n) => {
            const key = String(n || '').trim();
            if (!key || SECRET_KEY_RE.test(key)) return;
            try { extras[key] = globalThis[key]; } catch { extras[key] = undefined; }
        });
        const getExtensionApiFn = (name) => {
            const ctx = getContextFn();
            if (typeof ctx.getExtensionApi !== 'function') throw new Error('getExtensionApi 不可用');
            return ctx.getExtensionApi(name);
        };
        // 从脚本里调一个工具：走的是和主对话完全同一条实现（撤销记录、自动应用范围、
        // 写入校验都在）。脚本算出结果之后用它落地，而不是直接去改存储层。
        //
        // ⚠️ 这里最要紧的是**没落地要抛错，绝不能静默什么都不做**：
        // 未勾选自动应用的区域会让写入变成"待用户确认"，而脚本这条路上没有人去收这个待确认项
        // （那是主对话工具结果循环的活），于是脚本会拿到一个"什么都没发生"的结果还以为改完了。
        // 所以 pending 一律抛错，并说清原因与替代做法。
        const runScriptTool = async (name, a) => {
            const T = await import('./tools.js');
            const out = await T.executeFunctionCall(name, a, '', { role: 'main' });
            const r = (out && typeof out === 'object' && 'result' in out) ? out : { result: out };
            if (out && typeof out === 'object' && out.pending) {
                throw new Error(name + ' 写入未应用：目标未启用自动应用，需要用户确认；脚本不能提交确认。');
            }
            return r.result != null ? r.result : out;
        };
        // 脚本里改正文的**正规入口**：走的就是 str_replace 那条路。
        const ofaiEditFn = async (args) => {
            const { executeEditTool } = await import('./edits.js');
            const a = (args && typeof args === 'object') ? { ...args } : {};
            if (!a.target && a.floor == null) {
                throw new Error('ofaiEdit 需要 target（和 library_read 同一套写法）或 floor。');
            }
            const r = await executeEditTool('str_replace', a, '', { role: 'main' });
            if (r && r.pending) {
                throw new Error('ofaiEdit 未写入：目标区域未开启自动应用，需要用户确认；脚本不能提交确认。');
            }
            if (r && (r.error || r.incomplete)) {
                throw new Error('ofaiEdit 未写入：' + String(r.error || '编辑工具报告写入不完整'));
            }
            return r && r.result != null ? r.result : r;
        };
        // 脚本里**建/覆盖**文件的正规入口。和 ofaiEdit 一样是「把正规通道做顺」：
        // 走的就是 write 工具那条路 —— 撤销记录、自动应用范围、写入校验都在。
        // 没有它的时候，脚本批量生成文件只能自己写存储层，那才真的撤不回来。
        const ofaiWriteFn = async (args) => {
            const a = (args && typeof args === 'object') ? { ...args } : {};
            if (!a.target && !a.path) throw new Error('ofaiWrite 缺少 target，格式同 library_read。');
            const r = await runScriptTool('write', a);
            return r;
        };
        // 脚本里读请求检查器的入口（只读）。和 library_read inspector/... 是同一份数据：
        //   await ofaiInspector.list({ limit: 20, q: '关键词' })  → 数组（原始列表项）
        //   await ofaiInspector.get('latest')                     → 单条原始对象
        //   await ofaiInspector.text(id)                          → 可读全文（和 AI 读到的同一份）
        //   await ofaiInspector.available()                       → { available, fork, reason }
        // 官方主分支上 available=false，get/text 会直接抛错说明原因。
        const ofaiInspectorFn = {
            available: () => probeInspector(),
            list: (opts) => fetchInspectorItems(opts || {}),
            get: (id) => fetchInspectorDetail(id),
            text: (id) => inspectorGetText(id),
            listText: (opts) => inspectorListText(opts || {}),
        };
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        const fn = new AsyncFunction(
            'input', 'cacheId', 'console', 'document', 'window', 'getContext', 'SillyTavern', 'Luker', 'globals', 'ofaiSaveLocal', 'getExtensionApi', 'ofaiEdit', 'ofaiWrite', 'ofaiInspector',
            String(code || ''),
        );
        Promise.resolve(fn(
            input, cacheId, scriptConsole, document, globalThis,
            getContextFn, globalThis.SillyTavern, globalThis.Luker, extras, ofaiSaveLocal, getExtensionApiFn, ofaiEditFn, ofaiWriteFn, ofaiInspectorFn,
        )).then((output) => {
            finish(null, sanitizeScriptOutput(output, logs));
        }).catch((e) => finish(new Error(String(e && e.message || e))));
    });
}

/**
 * 用户**亲手点击胶囊**触发的脚本执行。
 *
 * 和 runScript 只差一件事：**不做沙箱判定**。
 *
 * runScript 里那句 `isolated = isStrictSandbox() || !canPageAccess()` 是给
 * "AI 自己决定跑脚本"那条链用的 —— 那种情况下用户全程没参与，所以把脚本关进
 * 隔离 iframe 是对的。但胶囊不一样：用户看得见它、亲手点的、而且随时能再点一下
 * 停掉。把这当成"需要被权限拦下的危险动作"是搞错了对象。
 *
 * 所以这里直接进页面上下文，不读 ws-policy，也不进 iframe。
 * 中断靠 AbortSignal（胶囊再点一次、或运行管理器里点中断）。
 */
export async function runUserScript(args, { signal } = {}) {
    const code = String((args && args.code) || '');
    if (!code.trim()) throw new Error('缺少 code');
    const input = (args && args.input) || '';
    const cacheId = (args && (args.cache_id || args.cacheId)) || '';
    const timeoutMs = Number((args && (args.timeout_ms || args.timeoutMs || args.timeout || args.ms)) || 120000);
    // 用户主动运行不受 allowGlobals 限制：他要什么全局自己写在脚本里拿
    const allowGlobals = Array.isArray(args && args.allowGlobals) ? args.allowGlobals : [];
    const result = await runPageJs({ code, input, cacheId, signal, timeoutMs, allowGlobals });
    return packScriptResult({
        language: (args && args.language) || 'javascript',
        runtime: 'page-context',
        kind: 'user-initiated',
    }, result);
}

export async function maybeRegisterRuntimeViaAsk(language) {
    const answered = await requestUserAnswers({
        title: '登记脚本运行时',
        questions: [
            { id: 'ok', prompt: '当前没有 ' + language + ' 运行时。是否登记一条 http 解释器（你本机需已有服务）？', type: 'confirm' },
            { id: 'endpoint', prompt: '若同意，填写 POST endpoint', type: 'text' },
        ],
    });
    return answered;
}
