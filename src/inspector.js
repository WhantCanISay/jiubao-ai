/**
 * 请求检查器接入层（只读）。
 *
 * Luker 分支自带一个「请求检查器」：把每一次生成请求（发给模型的完整消息、返回的正文/推理/工具调用、
 * 用量、耗时、错误）记在服务端，前端用 `/api/request-inspector/*` 翻。官方主分支没有这套东西 ——
 * 那边的对应物只有「提示词明细」（只看下一次要发的提示词，没有历史、没有响应）。
 *
 * 这一层的作用：把那份数据变成**和文件一样的东西**，让 library_ls / library_read 能直接读，
 * 也让脚本和侧栏面板拿到同一份文本。三条入口：
 *   · inspector/                最近请求的目录（ls）
 *   · inspector/<id>            单条请求的完整文本（read，按行 offset/limit 翻页）
 *   · inspector/raw/<id>        同一条的原始 JSON（排查字段用）
 * 外加 inspector/latest 指向最新一条。
 *
 * 只读：没有对应的写入口，surfacesWrite 会直接拒绝。
 */
import { formatJson } from './util.js';

const LIST_URL = '/api/request-inspector/list';
const ITEM_URL = (id) => '/api/request-inspector/' + encodeURIComponent(id);
const PROBE_TTL_MS = 60_000;
/** 单条请求的文本上限。一份 17 万字的提示词原样吐给模型没意义，翻页读足够。 */
const TEXT_CAP = 400_000;

/** 这个酒馆是不是 Luker 分支（只看有没有它的全局入口，不猜版本）。 */
export function hostForkName() {
    try {
        if (typeof globalThis.Luker?.getContext === 'function') return 'Luker';
        if (typeof globalThis.SillyTavern?.getContext === 'function') return 'SillyTavern';
    } catch { /* 全局被别的东西代理过，取不到就当未知 */ }
    return 'unknown';
}

export const INSPECTOR_MISSING_NOTE = '这个酒馆没有请求检查器（Luker 分支功能，官方主分支上不存在）。';

let probeCache = null;

function timeoutSignal(ms) {
    try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    } catch { /* 老浏览器没有 AbortSignal.timeout */ }
    return undefined;
}

function looksLikeMissing(status) {
    return status === 404 || status === 405 || status === 501;
}

/**
 * 探一下当前酒馆有没有请求检查器。结果缓存 60 秒 —— 一次工具调用里可能连着问好几遍，
 * 每次都打一次 404 请求既慢又会在控制台刷一片红。
 */
export async function probeInspector({ fresh = false, timeoutMs = 5000 } = {}) {
    if (!fresh && probeCache && (Date.now() - probeCache.at) < PROBE_TTL_MS) return { ...probeCache, cached: true };
    const base = { at: Date.now(), fork: hostForkName(), available: false, reason: '', count: 0 };
    if (base.fork !== 'Luker') {
        probeCache = { ...base, reason: '当前不是 Luker 分支，没有这个功能。' };
        return probeCache;
    }
    let res = null;
    try {
        res = await fetch(LIST_URL, { signal: timeoutSignal(timeoutMs) });
    } catch (e) {
        probeCache = { ...base, reason: '取请求列表失败：' + String(e?.message || e) };
        return probeCache;
    }
    if (!res.ok) {
        probeCache = {
            ...base,
            reason: looksLikeMissing(res.status)
                ? INSPECTOR_MISSING_NOTE
                : `请求检查器接口返回 HTTP ${res.status}。`,
        };
        return probeCache;
    }
    let list = null;
    try { list = await res.json(); } catch { list = null; }
    if (!Array.isArray(list)) {
        probeCache = { ...base, reason: '请求检查器返回的不是列表（字段可能变了）。' };
        return probeCache;
    }
    probeCache = { ...base, available: true, count: list.length };
    return probeCache;
}

/** 从列表接口拿原始条目。q 走服务端搜索（匹配来源/模型/消息/响应正文）。 */
export async function fetchInspectorItems({ q = '' } = {}) {
    const probe = await probeInspector();
    if (!probe.available) throw new Error(probe.reason || INSPECTOR_MISSING_NOTE);
    const url = q ? `${LIST_URL}?q=${encodeURIComponent(String(q))}` : LIST_URL;
    const res = await fetch(url, { signal: timeoutSignal(15000) });
    if (!res.ok) throw new Error(`取请求列表失败：HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error('请求列表格式不对（不是数组）');
    return data;
}

/** 单条请求的原始 JSON。id 可以是完整 id 或 'latest'/'newest'。 */
export async function fetchInspectorDetail(id) {
    const wanted = String(id || '').trim();
    if (!wanted) throw new Error('缺少请求 id。');
    let realId = wanted;
    if (wanted === 'latest' || wanted === 'newest' || wanted === '@latest') {
        const items = await fetchInspectorItems();
        if (!items.length) throw new Error('请求检查器里还没有记录（这个酒馆启动后没发过生成请求）。');
        realId = items[0].id;
    }
    const res = await fetch(ITEM_URL(realId), { signal: timeoutSignal(20000) });
    if (res.status === 404) {
        throw new Error('没有这条请求：' + realId + '（可能已被清掉）。');
    }
    if (!res.ok) throw new Error(`读请求 ${realId} 失败：HTTP ${res.status}`);
    const data = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('请求详情格式不对');
    return data;
}

function pad2(n) { return String(n).padStart(2, '0'); }

export function formatTimestamp(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const d = new Date(n);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
        + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function seconds(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
    return n >= 1000 ? (n / 1000).toFixed(1) + 's' : Math.round(n) + 'ms';
}

function num(n) {
    const v = Number(n);
    return Number.isFinite(v) ? v.toLocaleString('en-US') : '—';
}

function usageLine(usage) {
    const u = usage && typeof usage === 'object' ? usage : {};
    const parts = [];
    if (u.prompt_tokens != null) parts.push('prompt=' + num(u.prompt_tokens));
    if (u.completion_tokens != null) parts.push('completion=' + num(u.completion_tokens));
    if (u.total_tokens != null) parts.push('total=' + num(u.total_tokens));
    if (u.cache_read != null) parts.push('cache_read=' + num(u.cache_read));
    if (u.cache_write != null) parts.push('cache_write=' + num(u.cache_write));
    return parts.join(' · ');
}

function contentToText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        // 多段消息（文本 + 图片）按段拼，图片只留标记，别把 base64 全吐出来。
        return content.map((part) => {
            if (typeof part === 'string') return part;
            if (!part || typeof part !== 'object') return '';
            if (typeof part.text === 'string') return part.text;
            if (part.type === 'image_url' || part.type === 'image') return '[图片]';
            if (part.type === 'input_audio') return '[音频]';
            return JSON.stringify(part).slice(0, 400);
        }).filter(Boolean).join('\n');
    }
    try { return JSON.stringify(content, null, 2); } catch { return String(content); }
}

/** 列表行的一句话摘要：时间 · 模型 · 状态 · 字数/耗时。 */
export function summaryLine(item) {
    if (!item) return '';
    const state = item.status || 'unknown';
    const http = item.httpStatus ? `/${item.httpStatus}` : '';
    const bits = [
        formatTimestamp(item.timestamp),
        item.type || 'chat',
        item.model || '—',
        state + http,
        seconds(item.durationMs),
        `${item.messageCount != null ? item.messageCount : '?'} 条消息`,
        `${num(item.promptCharLength)} 字提示`,
        `${num(item.responseChars)} 字回复`,
    ];
    if (item.error) bits.push('错误：' + String(item.error).slice(0, 80));
    return bits.join(' · ');
}

/** inspector/ 的目录模型（给 library_ls 用）。 */
export async function inspectorLsModel({ q = '', type = '', offset = 1, limit = 40 } = {}) {
    const probe = await probeInspector();
    if (!probe.available) {
        return formatJson({
            type: 'dir',
            path: 'inspector/',
            available: false,
            fork: probe.fork,
            note: probe.reason || INSPECTOR_MISSING_NOTE,
            children: [],
        });
    }
    const all = await fetchInspectorItems({ q });
    const typed = type ? all.filter((it) => String(it.type || 'chat') === String(type)) : all;
    const start = Math.max(0, (Number(offset) || 1) - 1);
    const cap = Number(limit) > 0 ? Number(limit) : 40;
    const page = typed.slice(start, start + cap);
    const children = page.map((it) => ({
        path: 'inspector/' + it.id,
        type: 'file',
        time: formatTimestamp(it.timestamp),
        kind: it.type || 'chat',
        model: it.model || '',
        source: it.source || '',
        state: (it.status || '') + (it.httpStatus ? '/' + it.httpStatus : ''),
        duration: seconds(it.durationMs),
        messages: it.messageCount,
        promptChars: it.promptCharLength,
        responseChars: it.responseChars,
        ...(it.error ? { error: String(it.error).slice(0, 120) } : {}),
    }));
    const nextOffset = start + cap < typed.length ? start + cap + 1 : null;
    return formatJson({
        type: 'dir',
        path: 'inspector/',
        available: true,
        fork: probe.fork,
        count: children.length,
        total: typed.length,
        allTypes: all.length,
        offset: start + 1,
        q: q || undefined,
        type: type || undefined,
        children,
    });
}

/** 单条请求的可读全文（给 library_read 用，纯文本，按行翻页由 library_read 负责）。 */
export function formatInspectorDetailText(detail) {
    if (!detail || typeof detail !== 'object') return '（没有内容）';
    const out = [];
    const attr = detail.attribution && typeof detail.attribution === 'object'
        ? [detail.attribution.label || detail.attribution.kind, detail.attribution.guessed ? '（推断）' : ''].join('')
        : '';
    out.push('请求 ' + (detail.id || '—'));
    out.push([
        '时间 ' + formatTimestamp(detail.timestamp),
        '类型 ' + (detail.type || 'chat'),
        '来源 ' + (detail.source || '—'),
        '模型 ' + (detail.model || '—'),
        attr ? '归属 ' + attr : '',
    ].filter(Boolean).join(' · '));
    out.push([
        '状态 ' + (detail.status || '—') + (detail.httpStatus ? ' · HTTP ' + detail.httpStatus : ''),
        '耗时 ' + seconds(detail.durationMs),
        detail.stream ? '流式' : '非流式',
        (detail.messageCount != null ? detail.messageCount : '?') + ' 条消息',
        '提示 ' + num(detail.promptCharLength) + ' 字',
        detail.maxTokens != null ? 'max_tokens ' + num(detail.maxTokens) : '',
        detail.finishReason || detail.nativeFinishReason ? '结束原因 ' + (detail.finishReason || detail.nativeFinishReason) : '',
    ].filter(Boolean).join(' · '));
    const usage = usageLine(detail.usage);
    if (usage) out.push('用量 ' + usage);
    const proxyText = (() => {
        const p = detail.networkProxy;
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (typeof p === 'object') {
            // 代理配置是个对象（host/port/type 之类），直接字符串化会变成 "[object Object]"。
            const bits = ['scope', 'type', 'protocol', 'host', 'port', 'url']
                .filter((k) => p[k] != null && p[k] !== '')
                .map((k) => (k === 'scope' ? String(p[k]) : (k === 'host' || k === 'port' || k === 'url' ? (k + '=' + String(p[k])) : k + '=' + p[k])));
            return bits.join(' ') || JSON.stringify(p).slice(0, 120);
        }
        return String(p);
    })();
    const ep = [detail.endpoint, detail.apiKeyFingerprint ? '密钥 ' + detail.apiKeyFingerprint : '', proxyText ? '代理 ' + proxyText : '']
        .filter(Boolean).join(' · ');
    if (ep) out.push('端点 ' + ep);
    if (detail.generationJobId) out.push('生成任务 ' + detail.generationJobId);
    if (detail.error) out.push('错误 ' + String(detail.error));
    if (detail.originalError) out.push('原始错误 ' + String(detail.originalError).slice(0, 2000));
    if (detail.parseError) out.push('解析错误 ' + String(detail.parseError).slice(0, 1000));
    if (detail.abortKind) out.push('中断方式 ' + detail.abortKind);
    out.push('');

    const msgs = Array.isArray(detail.fullMessages) ? detail.fullMessages : [];
    if (!msgs.length) {
        out.push('[消息] （没有记录到发出的消息）', '');
    } else {
        msgs.forEach((m, i) => {
            const role = (m && (m.role || m.name)) || '?';
            const text = contentToText(m && m.content);
            out.push(`[消息 ${i + 1}/${msgs.length}] ${role}（${text.length} 字）`);
            out.push(text);
            out.push('');
        });
    }

    const parts = Array.isArray(detail.responseParts) ? detail.responseParts : [];
    if (parts.length) {
        out.push(`[响应片段 ${parts.length} 个]`);
        parts.forEach((p, i) => {
            if (!p || typeof p !== 'object') return;
            const tag = [p.type || 'part', p.kind || '', p.name || ''].filter(Boolean).join('/');
            const text = typeof p.text === 'string' ? p.text
                : (p.arguments != null ? JSON.stringify(p.arguments) : contentToText(p));
            out.push(`[片段 ${i + 1}] ${tag}（${String(text || '').length} 字）`);
            out.push(String(text || ''));
            out.push('');
        });
    }

    const respText = contentToText(detail.responseText);
    out.push(`[回复正文] ${respText.length} 字`);
    out.push(respText || '（空：可能被中断、或没拿到正文）');
    out.push('');

    const wire = detail.wireRequest && typeof detail.wireRequest === 'object' ? detail.wireRequest : null;
    if (wire) {
        const keys = Object.keys(wire).filter((k) => k !== 'messages' && k !== 'contents' && k !== 'input');
        if (keys.length) {
            const brief = {};
            keys.forEach((k) => { brief[k] = wire[k]; });
            out.push('[请求参数]');
            try { out.push(JSON.stringify(brief, null, 2)); } catch { /* 循环引用就别吐了 */ }
            out.push('');
        }
    }

    let text = out.join('\n');
    if (text.length > TEXT_CAP) {
        text = text.slice(0, TEXT_CAP) + `\n…（已截断：显示前 ${TEXT_CAP} 字，原文 ${text.length} 字。）`;
    }
    return text;
}

/** 单条请求的原始 JSON 文本（排查字段用）。 */
export function formatInspectorDetailJson(detail) {
    try { return JSON.stringify(detail, null, 2); } catch (e) { return '（JSON 序列化失败：' + String(e?.message || e) + '）'; }
}

/** 给 surfacesRead 用：按 kind 返回文本。 */
export async function inspectorReadText(id, opts = {}) {
    void opts;
    const detail = await fetchInspectorDetail(id);
    return formatInspectorDetailText(detail);
}

export async function inspectorReadJson(id) {
    const detail = await fetchInspectorDetail(id);
    return formatInspectorDetailJson(detail);
}

/**
 * 侧栏面板 / 脚本用的薄封装：拿到就是纯文本或对象，不用自己拼 URL。
 * 面板里点「复制」复制的就是 listText/getText 这两份。
 */
export async function inspectorListText({ q = '', type = '', limit = 20 } = {}) {
    const model = await inspectorLsModel({ q, type, limit });
    const obj = JSON.parse(model);
    if (!obj.available) return obj.note || INSPECTOR_MISSING_NOTE;
    const lines = obj.children.map((c) => `${c.time}  ${c.model}  ${c.state}  ${c.duration}  ${c.promptChars}字  inspector/${c.path.split('/').pop()}`);
    return lines.join('\n') || '（没有匹配的请求）';
}

export async function inspectorGetText(id) {
    const detail = await fetchInspectorDetail(id);
    return formatInspectorDetailText(detail);
}
