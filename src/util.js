export function cloneJson(value) {
    try {
        return structuredClone(value);
    } catch {
        return JSON.parse(JSON.stringify(value));
    }
}

export function formatJson(value) {
    return JSON.stringify(value, null, 2);
}

export function namesEqual(a, b) {
    return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

export function splitPath(path) {
    return String(path || '').trim().replace(/\\/g, '/').split('/').filter(Boolean).map((seg) => {
        try { return decodeURIComponent(seg); } catch { return seg; }
    });
}

export function encodeSeg(seg) {
    return encodeURIComponent(String(seg || ''));
}

export function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

/** 纯整数 FNV-1a/32：结果只取决于字符串内容，跨设备、跨浏览器、跨 Node 完全一致。
 *  不用 crypto.subtle —— 它是异步的、而且需要安全上下文，在普通 http 页面里不可用，
 *  一旦退化到别处就会让"派生 id"在不同设备上取到不同值。 */
function stableHash32(str) {
    let h = 2166136261;
    const s = String(str ?? '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

/** 为一条**没有 mid 的旧存档消息**派生一个确定性 id。
 *  用 index + role + kind + content，而不是随机数或时间戳：
 *  - 同一条旧消息在任意设备上重复派生，结果永远相同 —— 否则每次加载都会换 id，
 *    基于 mid 的会话合并会完全失效（同一楼层在两端认不出是同一条）。
 *  - 不改动任何已持久化字段，所以是幂等的：补过一次之后 mid 已存在，不会再派生。
 *  注意：index 参与派生。旧存档一旦在某一端插入/删除过楼层，派生结果就会不同 ——
 *  这种情况会被合并逻辑当作"两端都认不出来"处理，退回「取较新 + 备份另一份」，
 *  不会产生错乱对话。 */
export function deriveMessageId(m, index) {
    const role = String((m && m.role) || '');
    const kind = String((m && m.kind) || '');
    const content = String((m && m.content) ?? '');
    return 'm.n_' + stableHash32(String(index | 0) + '\u0000' + role + '\u0000' + kind + '\u0000' + content);
}

/** 这条消息是不是还没有稳定 id。mid 必须是字符串（数字/undefined 都算没有）。
 *  字符串类型的 mid 才能和 ['m.0', ...] 这类旧格式（对象，见 mergeConvHistory）区分开。 */
export function messageNeedsId(m) {
    return !!m && typeof m === 'object' && typeof m.mid !== 'string';
}

export async function hashText(s) {
    const str = String(s ?? '');
    try {
        if (globalThis.crypto?.subtle) {
            const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
            return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
        }
    } catch { /* ignore */ }
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

export function isDomHierarchyError(e) {
    if (!e) return false;
    const name = String(e.name || '');
    if (name === 'NotFoundError' || name === 'HierarchyRequestError') {
        return /insertBefore|appendChild|not a child of this node/i.test(String(e.message || ''));
    }
    return /insertBefore|not a child of this node/i.test(String(e.message || e));
}

export function looksBrokenJson(s) {
    const t = String(s || '').trim();
    if (!t) return false;
    try {
        JSON.parse(t);
        return false;
    } catch {
        return true;
    }
}

export function looksIncompleteText(newContent, oldContent) {
    const text = String(newContent ?? '');
    const old = String(oldContent ?? '');
    if (!text.trim()) return true;
    const opens = (text.match(/<([a-zA-Z_][\w:.-]*)\b[^/>]*>/g) || []).length;
    const closes = (text.match(/<\/[a-zA-Z_][\w:.-]*>/g) || []).length;
    if (opens > closes + 1) return true;
    const unclosed = /<(meow_[A-Za-z0-9_]+|div|span|p|details|think)(\s[^>]*)?>[\s\S]*$/i.test(text)
        && !new RegExp('</' + (text.match(/<(meow_[A-Za-z0-9_]+|div|span|p|details|think)\b/i)?.[1] || 'never') + '>', 'i').test(text.slice(-400));
    if (unclosed && old && text.length < old.length * 0.85) return true;
    if (old && text.length < old.length * 0.4) {
        if (!/[.!?。！？…）」』"”]\s*$/.test(text.trim())) return true;
    }
    return false;
}

export const SECRET_KEY_RE = /secret|api[_-]?key|password|passwd|token|authorization|bearer|credential|private[_-]?key/i;

/**
 * 值级密钥识别：键名看不出来时，靠"长相"判断。
 * 原来只有 stripSecrets（只看键名），模型把密钥当普通字符串交出来就完全绕过了，
 * 所以这里补一层看内容的。做不到 100%，但把"零成本绕过"变成"要费点劲"。
 */
export function looksLikeSecretValue(v) {
    if (typeof v !== 'string') return false;
    const s = v.trim();
    if (s.length < 16) return false;
    if (/^(sk|rk|pk)-[A-Za-z0-9_-]{16,}$/.test(s)) return true;                 // OpenAI 一类
    if (/^(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}$/.test(s)) return true;        // GitHub
    if (/^xox[baprs]-[A-Za-z0-9-]{10,}$/.test(s)) return true;                  // Slack
    if (/^AIza[0-9A-Za-z_-]{30,}$/.test(s)) return true;                        // Google
    if (/^Bearer\s+\S{20,}$/i.test(s)) return true;
    if (/^ey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(s)) return true;       // JWT
    if (/^[A-Za-z0-9_\-+/=]{40,}$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s)) return true;  // 长随机串
    return false;
}

/** 在自由文本里把疑似密钥替换掉（脚本返回值、工具结果出口用）。 */
export function redactSecretText(text) {
    let s = String(text == null ? '' : text);
    // 先按已知前缀替换整段，再兜住"长随机串"
    s = s.replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, '[已过滤：疑似密钥]');
    s = s.replace(/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '[已过滤：疑似密钥]');
    s = s.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[已过滤：疑似密钥]');
    s = s.replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[已过滤：疑似密钥]');
    s = s.replace(/\bBearer\s+\S{20,}/gi, 'Bearer [已过滤：疑似密钥]');
    s = s.replace(/\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[已过滤：疑似密钥]');
    s = s.replace(/\b[A-Za-z0-9_\-+/=]{40,}\b/g, (m) => (/[A-Za-z]/.test(m) && /\d/.test(m) ? '[已过滤：疑似密钥]' : m));
    return s;
}

export function stripSecrets(value, depth) {
    if (depth > 8) return value;
    if (Array.isArray(value)) return value.map((v) => stripSecrets(v, (depth || 0) + 1));
    // 字符串也要看：只按键名过滤的话，值本身照样漏出去
    if (typeof value === 'string') return looksLikeSecretValue(value) ? '[已过滤：疑似密钥]' : value;
    if (!value || typeof value !== 'object') return value;
    const out = {};
    Object.keys(value).forEach((k) => {
        if (SECRET_KEY_RE.test(k)) {
            out[k] = '[已过滤：密钥字段]';
            return;
        }
        out[k] = stripSecrets(value[k], (depth || 0) + 1);
    });
    return out;
}

export function globToRegExp(glob) {
    if (!glob) return null;
    const s = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp('^' + s + '$', 'i');
}

export function clip(s, n) {
    const t = String(s ?? '');
    return t.length > n ? t.slice(0, n) + '…' : t;
}

export function parsePositiveInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 给一个 promise 加超时。**超时/失败都走 fallback**，不让调用方停在 await 上。
 *
 * 为什么必须有它：`try { await x() } catch {}` 只挡得住"抛错"，挡不住"永不 settle"——
 * 一个没有 signal、没有超时的 fetch 卡死时（连接建立了但一直不回），await 会一直停在那里，
 * 后面包括 `finally` 里的收尾一行都跑不到。生成路径上就踩过：每轮开头读一次协作偏好，
 * 读不动时整轮生成停在半路，`OFAI.isGenerating` 永远停在 true，发送按钮被画成"停止"，
 * 用户点什么都没反应（见 generate.js 那个调用点）。
 *
 * 语义（与"另写一份竞速代码"的区别就在这两条）：
 *   · promise 成功 → 拿它的值；
 *   · promise 失败 → **原样抛出**（不是 fallback）。失败和"等太久"是两件事，
 *     把失败也吞成 fallback 会把真实的报错原因盖掉（比如"上传失败 HTTP 500"变成"超时"）；
 *   · 到点还没 settle → 取 fallback（传函数就调用它；想"超时即抛错"就传一个会抛的函数）。
 *
 * @param {Promise<any>} promise 要等的活
 * @param {number} ms 最多等多久（不是正数就原样返回，等于没加超时）
 * @param {any|Function} fallback 超时后当作结果的东西
 * @returns {Promise<any>}
 */
export function withTimeout(promise, ms, fallback) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    const pick = () => (typeof fallback === 'function' ? fallback() : fallback);
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
            try { resolve(pick()); } catch (e) { reject(e); }
        }, ms);
        Promise.resolve(promise).then(
            (v) => { clearTimeout(t); resolve(v); },
            (e) => { clearTimeout(t); reject(e); },
        );
    });
}

export function pageItems(items, offset, limit) {
    const list = Array.isArray(items) ? items : [];
    const start = Math.max(0, (parsePositiveInt(offset, 1) || 1) - 1);
    const cap = parsePositiveInt(limit, list.length) || list.length;
    const slice = list.slice(start, start + cap);
    return {
        items: slice,
        offset: start + 1,
        limit: cap,
        total: list.length,
        truncated: start + cap < list.length,
        nextOffset: start + cap < list.length ? start + cap + 1 : null,
    };
}

export function sliceLines(text, offset, limit) {
    const lines = String(text ?? '').split('\n');
    const start = Math.max(0, (parsePositiveInt(offset, 1) || 1) - 1);
    const remain = Math.max(0, lines.length - start);
    const cap = parsePositiveInt(limit, remain) || remain;
    const slice = lines.slice(start, start + cap);
    return {
        text: slice.join('\n'),
        startLine: start + 1,
        endLine: start + slice.length,
        totalLines: lines.length,
        truncated: start + slice.length < lines.length,
        nextOffset: start + slice.length < lines.length ? start + slice.length + 1 : null,
    };
}

export function numberLines(text, startLine = 1) {
    return String(text ?? '').split('\n').map((ln, i) => String(startLine + i).padStart(5, ' ') + '|' + ln).join('\n');
}

function lastUnescapedSlash(s) {
    for (let i = s.length - 1; i >= 1; i--) {
        if (s[i] !== '/') continue;
        let bs = 0;
        for (let j = i - 1; j >= 0 && s[j] === '\\'; j--) bs++;
        if (bs % 2 === 0) return i;
    }
    return -1;
}

function mergeFlags(flags, extra) {
    let out = String(flags || '');
    for (const ch of String(extra || '')) {
        if (ch && !out.includes(ch)) out += ch;
    }
    return out;
}

export function compileLibraryPattern(pattern, extraFlags = '') {
    const raw = String(pattern ?? '').trim();
    if (!raw) return null;
    let source = raw;
    let flags = 'ms';
    const last = lastUnescapedSlash(raw);
    if (raw.startsWith('/') && last > 0) {
        source = raw.slice(1, last);
        flags = raw.slice(last + 1);
    }
    const inline = source.match(/^\(\?([ims]+)\)/);
    if (inline) {
        source = source.slice(inline[0].length);
        flags = mergeFlags(flags, inline[1]);
    }
    flags = mergeFlags(flags, extraFlags);
    if (!source) {
        throw new Error('正则无效：pattern 为空。填写有效的 pattern，例如 /<thinking>[\\\\s\\\\S]*?<\\\\/thinking>/');
    }
    try {
        return new RegExp(source, flags);
    } catch (e) {
        throw new Error('正则无效：' + (e.message || e) + '。修正 pattern，例如 /<thinking>[\\\\s\\\\S]*?<\\\\/thinking>/');
    }
}

function lineAtIndex(text, index) {
    if (!index) return 1;
    return String(text).slice(0, index).split('\n').length;
}

export function extractByPattern(text, pattern) {
    const s = String(text ?? '');
    if (pattern == null || String(pattern).trim() === '') {
        return { text: s, matches: 0, startLine: 1, note: '', spans: null };
    }
    const re = compileLibraryPattern(pattern, 'g');
    const found = [...s.matchAll(re)];
    if (!found.length) {
        return {
            text: '',
            matches: 0,
            startLine: 1,
            note: 'pattern 未匹配到内容。可调整正则；对同一 path 省略 pattern 可读取全文。',
            spans: [],
        };
    }
    const spans = found.map((m) => {
        const hasGroup = m.length > 1 && m[1] != null;
        const extracted = hasGroup ? m[1] : m[0];
        let index = m.index || 0;
        if (hasGroup) {
            const off = String(m[0]).indexOf(m[1]);
            if (off >= 0) index += off;
        }
        return { text: extracted, startLine: lineAtIndex(s, index), index };
    });
    return {
        text: spans.map((x) => x.text).join('\n\n'),
        matches: spans.length,
        startLine: spans[0].startLine,
        note: '',
        spans,
    };
}

export function sliceExtractedSpans(spans, offset, limit) {
    const lines = [];
    (spans || []).forEach((sp, i) => {
        if (i > 0) lines.push({ lineNo: null, text: '' });
        String(sp.text ?? '').split('\n').forEach((ln, j) => {
            lines.push({ lineNo: sp.startLine + j, text: ln });
        });
    });
    const start = Math.max(0, (parsePositiveInt(offset, 1) || 1) - 1);
    const remain = Math.max(0, lines.length - start);
    const cap = parsePositiveInt(limit, remain) || remain;
    const slice = lines.slice(start, start + cap);
    const first = slice.find((l) => l.lineNo != null);
    const last = [...slice].reverse().find((l) => l.lineNo != null);
    return {
        text: slice.map((l) => l.text).join('\n'),
        numbered: slice.map((l) => (l.lineNo == null ? '' : String(l.lineNo).padStart(5, ' ') + '|' + l.text)).join('\n'),
        startLine: first ? first.lineNo : 1,
        endLine: last ? last.lineNo : 0,
        totalLines: lines.length,
        truncated: start + slice.length < lines.length,
        nextOffset: start + slice.length < lines.length ? start + slice.length + 1 : null,
    };
}

export function libraryBodyText(obj, fallback = '') {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (typeof obj.content === 'string') return obj.content;
        if (typeof obj.value === 'string') return obj.value;
        if (typeof obj.text === 'string') return obj.text;
        if (obj.value != null && typeof obj.value === 'object') return formatJson(obj.value);
        if (obj.script && typeof obj.script === 'object') return formatJson(obj.script);
        return formatJson(obj);
    }
    return fallback;
}

export function looksLikeLibraryJsonDump(s) {
    const t = String(s || '').trim();
    return /^\{[\s\S]*"(type|path|raw)"\s*:/.test(t) && /"content"\s*:/.test(t);
}

export function guessMime(path, fallback) {
    const p = String(path || '').toLowerCase();
    if (/\.json$/.test(p)) return 'application/json';
    if (/\.md$/.test(p)) return 'text/markdown';
    if (/\.html?$/.test(p)) return 'text/html';
    if (/\.css$/.test(p)) return 'text/css';
    if (/\.js$/.test(p)) return 'text/javascript';
    if (/\.txt$/.test(p)) return 'text/plain';
    if (/\.png$/.test(p)) return 'image/png';
    if (/\.jpe?g$/.test(p)) return 'image/jpeg';
    if (/\.gif$/.test(p)) return 'image/gif';
    if (/\.webp$/.test(p)) return 'image/webp';
    if (/\.svg$/.test(p)) return 'image/svg+xml';
    if (/\.pdf$/.test(p)) return 'application/pdf';
    return fallback || 'application/octet-stream';
}

export function isProbablyTextMime(mime, path) {
    const m = String(mime || '');
    if (m.startsWith('text/') || m.includes('json') || m.includes('xml') || m.includes('javascript') || m.includes('svg')) return true;
    return /\.(txt|md|json|html?|css|js|xml|csv|svg|yml|yaml)$/i.test(String(path || ''));
}

// ── 没被识别的工具协议文本 ────────────────────────────────────────────────
// 背景：DeepSeek 系模型的服务端工具调用有自己的特殊 token（实测形如 <｜｜DSML｜｜ invoke>）。
// 正规接口把它放进 message.tool_calls；**中转会把它当正文吐出来**。那种文本既不是模型"想说的话"，
// 也不该被当成结论展示 —— 它只是我们没解析的一段协议。这里只做"认出来 + 摘干净"，不假装能执行它。
// 全角竖线包起来的标签（DeepSeek 的特殊 token 序列化就长这样：<｜｜DSML｜｜ invoke>）
const FULLWIDTH_TAG_RE = /<\/?[｜|][^<>]{0,60}>/g;
const ANGLED_TAG_RE = /<\/?(?:function_calls?|tool_calls?|antml:invoke|antml:parameter|invoke|parameter)\b[^>]*>/gi;
// 协议块被摘掉以后常常剩一个裸的工具调用 JSON 片段（{"name":"search","arguments":{}}），一起清掉。
const TOOLCALL_JSON_RE = /\{\s*"(?:name|tool)"\s*:\s*"[^"]{0,64}"(?:\s*,\s*"(?:arguments|args|parameters|input)"\s*:\s*\{[^}]*\})?\s*\}/g;

/** 这段文本里有没有"没被识别的工具协议"。返回协议名（用于日志），没有就返回空串。 */
export function unparsedToolProtocolName(text) {
    const s = String(text || '');
    if (!s) return '';
    if (!s.includes('<')) return '';
    const wide = s.match(FULLWIDTH_TAG_RE) || [];
    if (wide.some((t) => /DSML/i.test(t))) return 'DSML';
    if (wide.length) return '工具调用标签';
    if (/<\/?(?:function_calls?|tool_calls?|antml:invoke)\b/i.test(s)) return '工具调用标签';
    return '';
}

/**
 * 把没被识别的协议文本摘掉。
 *
 * 判定不用"标记占比"：一句正常的中文里带一个 <function_calls> 也能占掉一半，按比例判会把正文整句删掉。
 * 改成看形状 —— **整段就是一个协议块**（修剪后首尾都是协议标签）才清空；
 * 只是混在正文里的，只摘标签，人话留下。
 */
export function stripUnparsedToolProtocol(text) {
    const s = String(text || '');
    if (!unparsedToolProtocolName(s)) return s;
    const t = s.trim();
    const startsWithTag = /^<\/?[｜|][^<>]{0,60}>/.test(t) || /^<\/?(?:function_calls?|tool_calls?|antml:invoke)\b/i.test(t);
    const endsWithTag = /<\/?[｜|][^<>]{0,60}>$/.test(t) || /<\/?(?:function_calls?|tool_calls?|antml:invoke)>$/i.test(t);
    if (startsWithTag && endsWithTag) return '';
    return t.replace(FULLWIDTH_TAG_RE, '').replace(ANGLED_TAG_RE, '').replace(TOOLCALL_JSON_RE, '').trim();
}
