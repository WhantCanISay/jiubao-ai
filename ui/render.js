import { getCtx } from '../src/state.js';
import { prepareJumps, applyJumps } from './jump.js';
import { isStrictSandbox } from '../src/ws-policy.js';
import { syncCodeCopyState } from './code-copy.js';

const LIVE_LANG = new Set(['render', 'ofai-ui', 'ofai_ui']);
const MIN_FRAME_H = 48;

let rafId = 0;
const pending = new Map();
let msgBound = false;

function hashStr(s) {
    let h = 2166136261;
    const str = String(s || '');
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

function escapeHtml(s) {
    return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function inlineMd(s) {
    const slots = [];
    let t = escapeHtml(s);
    t = t.replace(/`([^`]+)`/g, (_, c) => {
        slots.push('<code>' + c + '</code>');
        return '\0' + (slots.length - 1) + '\0';
    });
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    t = t.replace(/\0(\d+)\0/g, (_, i) => slots[Number(i)]);
    return t;
}

// 返回首个非空白字符的位置；整行空白返回 -1。用来在跑正则前先做 O(1) 判断，
// 避免每个 token 重渲染时对每一行都跑一串带 ^ 锚点的正则（流式时这是主要开销）。
function firstNonSpace(line) {
    for (let k = 0; k < line.length; k++) {
        const c = line.charCodeAt(k);
        if (c !== 32 && c !== 9) return k;
    }
    return -1;
}

function builtinMarkdown(src) {
    const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
    const html = [];
    let i = 0;
    let para = [];
    const flushPara = () => {
        if (!para.length) return;
        html.push('<p>' + inlineMd(para.join('\n')) + '</p>');
        para = [];
    };
    const splitRow = (row) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    while (i < lines.length) {
        const line = lines[i];
        const ni = firstNonSpace(line);
        if (ni < 0) { flushPara(); i++; continue; }
        const c0 = line.charCodeAt(ni);

        if (c0 === 35) { // '#'
            const h = line.match(/^(#{1,6})\s+(.+)$/);
            if (h) {
                flushPara();
                const n = h[1].length;
                html.push('<h' + n + '>' + inlineMd(h[2]) + '</h' + n + '>');
                i++;
                continue;
            }
        } else if (c0 === 62) { // '>'
            flushPara();
            const bits = [];
            while (i < lines.length && /^\s*>/.test(lines[i])) {
                bits.push(lines[i].replace(/^\s*>\s?/, ''));
                i++;
            }
            html.push('<blockquote>' + inlineMd(bits.join('\n')) + '</blockquote>');
            continue;
        } else if (c0 === 45 || c0 === 42) { // '-'
            if (/^\s*[-*]\s+/.test(line)) {
                flushPara();
                html.push('<ul>');
                while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
                    html.push('<li>' + inlineMd(lines[i].replace(/^\s*[-*]\s+/, '')) + '</li>');
                    i++;
                }
                html.push('</ul>');
                continue;
            }
            if (c0 === 45 && /^\s*---+\s*$/.test(line)) {
                flushPara();
                html.push('<hr>');
                i++;
                continue;
            }
        } else if (c0 >= 48 && c0 <= 57) { // '0'-'9'
            if (/^\s*\d+\.\s+/.test(line)) {
                flushPara();
                html.push('<ol>');
                while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                    html.push('<li>' + inlineMd(lines[i].replace(/^\s*\d+\.\s+/, '')) + '</li>');
                    i++;
                }
                html.push('</ol>');
                continue;
            }
        } else if (c0 === 124) { // '|'
            if (i + 1 < lines.length && /^\s*\|.+\|\s*$/.test(line) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
                flushPara();
                const heads = splitRow(line);
                i += 2;
                html.push('<table><thead><tr>' + heads.map((c) => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>');
                while (i < lines.length && /^\s*\|.+\|\s*$/.test(lines[i])) {
                    html.push('<tr>' + splitRow(lines[i]).map((c) => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>');
                    i++;
                }
                html.push('</tbody></table>');
                continue;
            }
        }

        para.push(line);
        i++;
    }
    flushPara();
    return html.join('');
}

/**
 * 拿"把 Markdown 变成 HTML"的那个转换器。
 * · 酒馆自己挂出来的（Luker 有）就用它 —— 那是用户看到的效果的权威来源。
 * · 官方主分支没把它挂到 ctx 上，但 showdown 这个库本身在页面全局是有的（酒馆自己就是用它）。
 *   参数照抄酒馆的构造（它的 reloadMarkdownProcessor）。
 *   差一点：酒馆还给转换器加了两个自家扩展（下划线处理、@@ 排除段），那两个从外面拿不到，
 *   所以「拿 _ 当斜体」和「用 @@ 包起来不渲染」这两种写法，兜底渲染跟酒馆会略有出入。
 */
let fallbackConverter = null;

function platformConverter(ctx) {
    if (ctx && ctx.markdownConverter && typeof ctx.markdownConverter.makeHtml === 'function') return ctx.markdownConverter;
    const sd = globalThis.showdown;
    if (sd && typeof sd.Converter === 'function') {
        try {
            if (!fallbackConverter) {
                fallbackConverter = new sd.Converter({
                    emoji: true,
                    literalMidWordUnderscores: true,
                    parseImgDimensions: true,
                    tables: true,
                    underline: true,
                    simpleLineBreaks: true,
                    strikethrough: true,
                    disableForced4SpacesIndentedSublists: true,
                });
            }
            return fallbackConverter;
        } catch { return null; }
    }
    return null;
}

/**
 * 把一段 Markdown 变成安全的 HTML。
 *
 * **渲染规则不再自己写** —— 用现成的库：优先酒馆自己那个转换器（用户在主聊天里看到的就是它渲染的，
 * 两边一致），没有就用页面全局的 showdown（酒馆自己也用它）。只有两个都拿不到时，
 * 才退到下面那个手写的极简版本（它只认粗体/斜体/反引号/标题/引用/列表/分隔线/表格，
 * 而且对边界情况处理得很糙 —— 只当"库都没有"时的最后兜底，正常路径走不到）。
 *
 * 注意：**流式期间也走库**。以前流式走手写那个，结果是同一条消息"流式时一个样、结束后另一个样"。
 * 库在长文本上是超线性的（实测 1 千字 2ms、5 千字 7ms、2 万字 61ms、6 万字 586ms），
 * 所以流式期间由 flushPending() 按"上次渲染花了多久"自适应节流，而不是降低渲染质量。
 *
 * 导出是因为文件预览的 .md 也要用它 —— 必须**同一个转换器**，否则同一份 md 在对话里
 * 和文件预览里渲染出来不一样。
 */
export function mdToSafeHtml(md) {
    const src = String(md || '');
    if (!src.trim()) return '';
    // 正文里的 [标签](ofai://路径) 先换成占位记号：净化器会把不认识的协议从 href 上剥掉，
    // 芯片必须在 markdown 转完、净化完之后再塞进去（见 ui/jump.js）。
    const jp = prepareJumps(src);
    const text = jp.text;
    let ctx = null;
    try { ctx = getCtx(); } catch { ctx = null; }
    const converter = platformConverter(ctx);
    const purify = (ctx && ctx.DOMPurify)
        || (ctx && ctx.lib && ctx.lib.DOMPurify)
        || globalThis.DOMPurify;
    if (converter && typeof converter.makeHtml === 'function' && purify && typeof purify.sanitize === 'function') {
        try {
            const raw = converter.makeHtml(text);
            return applyJumps(purify.sanitize(raw, {
                FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
            }), jp.list);
        } catch { /* 落到最后那条兜底 */ }
    }
    return applyJumps(builtinMarkdown(text), jp.list);
}

// ── 代码围栏的识别 ────────────────────────────────────────────────────
// 原来的两行写法有两个真实缺陷（probe_fence.mjs 有复现）：
//   ① `s.indexOf('```')` 会把**行内**的三个反引号也当成围栏开头；
//   ② `findClosingFence` 用 /^```/ 只认**第 0 列**的收尾围栏 —— 于是 AI 把代码块
//      写在编号列表项下面（缩进 1~3 空格）时，收尾围栏永远匹配不到，
//      它连同后面整段正文会被吞进代码块。这正是"渲染没有正确收回代码块"。
// 按 CommonMark：开围栏必须在行首（最多缩进 3 空格）、反引号 ≥3 个；
// 收围栏同样最多缩进 3 空格、字符相同、长度不少于开围栏，且其后只有空白。
const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;

/** 从 from 起找下一个开围栏行；返回 { index, indent, char, len, info } 或 null。 */
function findOpeningFence(s, from) {
    let p = from;
    while (p <= s.length) {
        const nl = s.indexOf('\n', p);
        const end = nl < 0 ? s.length : nl;
        const m = s.slice(p, end).match(FENCE_OPEN_RE);
        if (m) {
            // 反引号围栏的信息串里不能再出现反引号，否则它是普通正文（CommonMark）
            const info = m[3] || '';
            if (m[2][0] !== '`' || info.indexOf('`') < 0) {
                return { index: p, indent: m[1].length, char: m[2][0], len: m[2].length, info };
            }
        }
        if (nl < 0) return null;
        p = nl + 1;
    }
    return null;
}

/** 找收尾围栏行；条件见上方注释。返回 { index } 或 null。 */
function findClosingFenceLine(s, from, open) {
    let p = from;
    while (p <= s.length) {
        const nl = s.indexOf('\n', p);
        const end = nl < 0 ? s.length : nl;
        const m = s.slice(p, end).match(FENCE_CLOSE_RE);
        if (m && m[2][0] === open.char && m[2].length >= open.len) return { index: p };
        if (nl < 0) return null;
        p = nl + 1;
    }
    return null;
}

/** 去掉开围栏带来的公共缩进（最多 open.indent 个空格），列表里的代码块才排得整齐。 */
function stripFenceIndent(text, indent) {
    const body = String(text == null ? '' : text);
    if (!indent) return body;
    return body.split('\n').map((line) => {
        let n = 0;
        while (n < indent && line[n] === ' ') n++;
        return line.slice(n);
    }).join('\n');
}

export function parseBodySegments(src, opts = {}) {
    const streaming = !!(opts && opts.streaming);
    const s = String(src || '');
    const out = [];
    let i = 0;
    // 小写镜像只算一次：原来在循环里每轮都 s.toLowerCase() 整串，长正文是 O(n²)
    const lower = s.toLowerCase();
    const pushMd = (text) => {
        if (text) out.push({ type: 'md', text });
    };
    while (i < s.length) {
        const open = findOpeningFence(s, i);
        const nextUi = lower.indexOf('<ofai_ui', i);
        let next = -1;
        let kind = '';
        if (open && (nextUi < 0 || open.index <= nextUi)) {
            next = open.index;
            kind = 'fence';
        } else if (nextUi >= 0) {
            next = nextUi;
            kind = 'ui';
        }
        if (next < 0) {
            pushMd(s.slice(i));
            break;
        }
        if (next > i) pushMd(s.slice(i, next));
        if (kind === 'ui') {
            const openEnd = s.indexOf('>', next);
            if (openEnd < 0) {
                pushMd(s.slice(next));
                break;
            }
            const close = lower.indexOf('</ofai_ui>', openEnd + 1);
            if (close < 0) {
                out.push({ type: 'render', text: s.slice(openEnd + 1), closed: false });
                break;
            }
            out.push({ type: 'render', text: s.slice(openEnd + 1, close), closed: true });
            i = close + '</ofai_ui>'.length;
            continue;
        }
        const lineEnd = s.indexOf('\n', next);
        const lang = (String(open.info || '').trim().split(/\s+/)[0] || '').toLowerCase();
        const bodyStart = lineEnd < 0 ? s.length : lineEnd + 1;
        const close = findClosingFenceLine(s, bodyStart, open);
        const isLive = LIVE_LANG.has(lang);
        if (!close) {
            // 开了围栏但**没有收尾围栏**：
            //  · 还在流式中 —— 多半是代码块正往下吐，先照代码块显示（吐完收尾行就来了）；
            //  · 已经吐完了 —— 那基本是模型自己写错了一个孤零零的 ```。
            //    实测就是这么回事：模型想表达"三个反引号"，结果在**行首**写了一个 ```，
            //    于是按标准 Markdown 它把后面**所有正文**都吞进代码块，用户看到的是"半条消息没了"。
            //    所以这种情况我们**不接管**，把从这里到结尾原样交给 Markdown 渲染器 ——
            //    现成的库（showdown，酒馆自己也用它）对"开了不收"的围栏是宽容的，会当普通文字。
            //    接的时候必须**接在上一段后面**，分成两段会破坏列表/引用的连续性。
            if (!streaming && !isLive) {
                if (next > i) out[out.length - 1].text += s.slice(next);
                else pushMd(s.slice(next));
                break;
            }
            const body = stripFenceIndent(s.slice(bodyStart), open.indent);
            if (isLive) out.push({ type: 'render', text: body, closed: false });
            else out.push({ type: 'code', lang, text: body, closed: false });
            break;
        }
        let body = stripFenceIndent(s.slice(bodyStart, close.index), open.indent);
        if (body.endsWith('\n')) body = body.slice(0, -1);
        const closeLineEnd = s.indexOf('\n', close.index);
        i = closeLineEnd < 0 ? s.length : closeLineEnd + 1;
        if (isLive) out.push({ type: 'render', text: body, closed: true });
        else out.push({ type: 'code', lang, text: body, closed: true });
    }
    return out;
}

const FRAME_STYLE = 'html,body{margin:0;padding:8px;height:auto;overflow:visible;background:#161616;color:#e8e8e8;font:13px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;}';
const frameBlobUrls = new WeakMap();

function resizeScriptSrc(id) {
    return '(function(){var id=' + JSON.stringify(String(id)) + ';function contentH(){var html=document.documentElement,body=document.body;if(!html)return 0;var viewH=html.clientHeight||0;var origin=html.getBoundingClientRect().top;var maxB=origin;var found=false;function skip(el,r){if(!el||!r)return true;if(viewH>32&&r.height>=viewH-4){if(Math.abs(r.height-viewH)<=4)return true;try{var st=window.getComputedStyle(el);var bag=(st.height||"")+" "+(st.minHeight||"")+" "+(st.maxHeight||"");if(/100vh|100dvh|100svh/.test(bag)&&r.height>=viewH-4)return true;}catch(e){}}return false;}function mark(el){if(!el||!el.getBoundingClientRect)return;var r=el.getBoundingClientRect();if(!r.width&&!r.height)return;if(skip(el,r))return;found=true;if(r.bottom>maxB)maxB=r.bottom;}var root=body||html;var all=root.querySelectorAll("*");var n=Math.min(all.length,800);for(var i=0;i<n;i++)mark(all[i]);if(!found)return 0;return Math.ceil(maxB-origin);}function send(){try{parent.postMessage({type:"ofai-ui-h",id:id,h:contentH()},"*");}catch(e){}}try{new ResizeObserver(send).observe(document.documentElement);if(document.body)new ResizeObserver(send).observe(document.body);}catch(e){setInterval(send,500);}if(document.readyState==="complete")send();else window.addEventListener("load",send);setTimeout(send,40);setTimeout(send,200);}())';
}

function bridgeScriptSrc() {
    return '(function(){try{var p=parent;if(!p)return;if(p.SillyTavern)window.SillyTavern=p.SillyTavern;if(p.Luker)window.Luker=p.Luker;window.getContext=function(){if(p.Luker&&typeof p.Luker.getContext==="function")return p.Luker.getContext();if(p.SillyTavern&&typeof p.SillyTavern.getContext==="function")return p.SillyTavern.getContext();if(typeof p.getContext==="function")return p.getContext();throw new Error("getContext 不可用");};var doc=p.document;window.ofaiHost={window:p,document:doc,injectStyle:function(css,id){var el=id&&doc.getElementById(id);if(!el){el=doc.createElement("style");if(id)el.id=id;el.setAttribute("data-ofai-host-style","1");(doc.head||doc.documentElement).appendChild(el);}el.textContent=String(css||"");return el;},query:function(sel){return doc.querySelector(sel);},queryAll:function(sel){return Array.prototype.slice.call(doc.querySelectorAll(sel));},mount:function(node,sel){var host=sel?doc.querySelector(sel):doc.body;if(!host)return null;if(typeof node==="string"){host.insertAdjacentHTML("beforeend",node);return host.lastElementChild;}host.appendChild(node);return node;}};window.parentDocument=doc;}catch(e){}})();';
}

function isJsScriptType(type) {
    const t = String(type || '').trim().toLowerCase();
    return !t || t === 'text/javascript' || t === 'application/javascript' || t === 'application/ecmascript'
        || t === 'text/ecmascript' || t === 'module' || t === 'text/jscript';
}

function resolveFrameScriptSrc(src, privileged) {
    const raw = String(src || '').trim();
    if (!raw || /^javascript:/i.test(raw)) return '';
    try {
        const u = new URL(raw, location.href);
        if (u.origin === location.origin) return u.href;
        if (u.protocol === 'blob:' || u.protocol === 'data:') return u.href;
        if (privileged && (u.protocol === 'http:' || u.protocol === 'https:')) return u.href;
        return '';
    } catch {
        if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return raw;
        return '';
    }
}

function scriptSpecFromNode(node, privileged) {
    const type = node.getAttribute('type') || '';
    const srcRaw = node.getAttribute('src') || '';
    return {
        src: srcRaw ? resolveFrameScriptSrc(srcRaw, privileged) : '',
        type,
        text: node.textContent || '',
        attrs: [...node.attributes].filter((a) => a.name !== 'src').map((a) => [a.name, a.value]),
    };
}

function takeJsScripts(doc, privileged) {
    const out = [];
    [...doc.querySelectorAll('script')].forEach((node) => {
        if (!isJsScriptType(node.getAttribute('type') || '')) return;
        out.push(scriptSpecFromNode(node, privileged));
        node.remove();
    });
    return out;
}

function applyScriptAttrs(el, spec) {
    (spec.attrs || []).forEach(([n, v]) => {
        if (n === 'src' || n === 'async' || n === 'defer') return;
        try { el.setAttribute(n, v); } catch { /* ignore */ }
    });
    if (spec.type) el.type = spec.type;
}

function injectFrameScripts(doc, scripts) {
    const host = doc.body || doc.documentElement;
    if (!host) return Promise.resolve();
    return scripts.reduce((p, spec) => p.then(() => new Promise((resolve) => {
        const el = doc.createElement('script');
        applyScriptAttrs(el, spec);
        if (spec.src) {
            el.src = spec.src;
            el.onload = () => resolve();
            el.onerror = () => resolve();
            host.appendChild(el);
            return;
        }
        el.textContent = spec.text || '';
        host.appendChild(el);
        resolve();
    })), Promise.resolve());
}

function parseFrameDoc(html) {
    const raw = String(html || '');
    const parsed = new DOMParser().parseFromString(raw, 'text/html');
    if (!parsed.head) return parsed;
    if (!parsed.head.querySelector('meta[charset]')) {
        const meta = parsed.createElement('meta');
        meta.setAttribute('charset', 'utf-8');
        parsed.head.insertBefore(meta, parsed.head.firstChild);
    }
    if (!/<html[\s>]/i.test(raw) && !parsed.head.querySelector('style[data-ofai-frame]')) {
        const style = parsed.createElement('style');
        style.setAttribute('data-ofai-frame', '');
        style.textContent = FRAME_STYLE;
        parsed.head.appendChild(style);
    }
    return parsed;
}

function appendScriptTag(doc, spec) {
    const el = doc.createElement('script');
    applyScriptAttrs(el, spec);
    if (spec.src) el.setAttribute('src', spec.src);
    else el.textContent = String(spec.text || '').replace(/<\/script/gi, '<\\/script');
    (doc.body || doc.documentElement).appendChild(el);
}

function buildFramePayload(html, id, privileged) {
    const doc = parseFrameDoc(html);
    const userScripts = takeJsScripts(doc, privileged);
    const scripts = [];
    if (privileged) scripts.push({ src: '', type: '', text: bridgeScriptSrc(), attrs: [['data-ofai-bridge', '']] });
    scripts.push(...userScripts);
    scripts.push({ src: '', type: '', text: resizeScriptSrc(id), attrs: [['data-ofai-resize', '']] });
    if (!privileged) scripts.forEach((spec) => appendScriptTag(doc, spec));
    return {
        html: '<!DOCTYPE html>' + doc.documentElement.outerHTML,
        scripts,
    };
}

function applyFrameHeight(iframe, h) {
    const next = Math.max(MIN_FRAME_H, Math.ceil(Number(h) || 0));
    const prev = parseFloat(iframe.style.height) || iframe.clientHeight || 0;
    if (Math.abs(next - prev) <= 1) return false;
    iframe.style.height = next + 'px';
    iframe.style.maxHeight = 'none';
    iframe.setAttribute('scrolling', 'no');
    return true;
}

/** 量内容真实占位，跳过撑满视口的 100%/100vh 壳。不按对话区剩余高度撑高。 */
function measureContentHeight(doc, iframe) {
    const html = doc && doc.documentElement;
    if (!html) return 0;
    const body = doc.body;
    const viewH = (iframe && iframe.clientHeight) || html.clientHeight || 0;
    const rec = iframe && frameObservers.get(iframe);
    try { rec && rec.mo && rec.mo.disconnect(); } catch { /* ignore */ }
    let probe = doc.getElementById('ofai-h-probe');
    const created = !probe;
    if (created) {
        probe = doc.createElement('style');
        probe.id = 'ofai-h-probe';
        probe.textContent = 'html,body{height:auto!important;min-height:0!important;max-height:none!important;}';
        (doc.head || html).appendChild(probe);
        void html.offsetHeight;
    }
    const origin = html.getBoundingClientRect().top;
    let maxB = origin;
    let found = false;
    const skip = (el, r) => {
        if (!el || !r) return true;
        if (viewH > 32 && Math.abs(r.height - viewH) <= 4) return true;
        try {
            const st = doc.defaultView.getComputedStyle(el);
            const bag = `${st.height} ${st.minHeight} ${st.maxHeight}`;
            if (/100vh|100dvh|100svh/.test(bag) && r.height >= viewH - 4) return true;
        } catch { /* ignore */ }
        return false;
    };
    const mark = (el) => {
        if (!el || !el.getBoundingClientRect) return;
        const r = el.getBoundingClientRect();
        if (!r.width && !r.height) return;
        if (skip(el, r)) return;
        found = true;
        if (r.bottom > maxB) maxB = r.bottom;
    };
    mark(body);
    const root = body || html;
    const all = root.querySelectorAll('*');
    const n = Math.min(all.length, 800);
    for (let i = 0; i < n; i++) mark(all[i]);
    const shrink = Math.max(html.scrollHeight || 0, body ? body.scrollHeight || 0 : 0);
    if (created && probe && probe.parentNode) probe.parentNode.removeChild(probe);
    try {
        if (rec && rec.mo && html) {
            rec.mo.observe(html, { childList: true, subtree: true, attributes: true });
        }
    } catch { /* ignore */ }
    const walked = found ? Math.max(0, Math.ceil(maxB - origin)) : 0;
    const shrinkOk = shrink > 0 && Math.abs(shrink - viewH) > 4 ? shrink : 0;
    return Math.max(walked, shrinkOk);
}

function fitUiFrame(iframe) {
    if (!iframe || !iframe.isConnected) return;
    if (iframe._ofaiFitting) {
        iframe._ofaiFitAgain = true;
        return;
    }
    iframe._ofaiFitting = true;
    try {
        let doc = null;
        try { doc = iframe.contentDocument; } catch { doc = null; }
        if (!doc || !doc.documentElement) return;
        const measured = measureContentHeight(doc, iframe);
        const changed = applyFrameHeight(iframe, measured > 0 ? measured + 2 : MIN_FRAME_H);
        if (changed) iframe._ofaiFitAgain = true;
    } finally {
        iframe._ofaiFitting = false;
        if (iframe._ofaiFitAgain) {
            iframe._ofaiFitAgain = false;
            requestAnimationFrame(() => fitUiFrame(iframe));
        }
    }
}

const frameObservers = new WeakMap();

function stopObservingFrame(iframe) {
    const rec = frameObservers.get(iframe);
    if (!rec) return;
    try { rec.ro && rec.ro.disconnect(); } catch { /* ignore */ }
    try { rec.mo && rec.mo.disconnect(); } catch { /* ignore */ }
    frameObservers.delete(iframe);
}

function observeUiFrame(iframe) {
    stopObservingFrame(iframe);
    let doc = null;
    try { doc = iframe.contentDocument; } catch { return; }
    if (!doc || !doc.documentElement) return;
    const kick = () => {
        if (iframe._ofaiFitting) return;
        if (iframe._ofaiFitRaf) return;
        iframe._ofaiFitRaf = requestAnimationFrame(() => {
            iframe._ofaiFitRaf = 0;
            fitUiFrame(iframe);
        });
    };
    let ro = null;
    let mo = null;
    try {
        ro = new ResizeObserver(kick);
        ro.observe(doc.documentElement);
        if (doc.body) ro.observe(doc.body);
    } catch { /* ignore */ }
    try {
        mo = new MutationObserver(kick);
        mo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true });
    } catch { /* ignore */ }
    frameObservers.set(iframe, { ro, mo });
}

function revokeFrameUrl(iframe) {
    stopObservingFrame(iframe);
    const url = frameBlobUrls.get(iframe);
    if (!url) return;
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    frameBlobUrls.delete(iframe);
}

function loadFrameDocument(iframe, html, hash) {
    revokeFrameUrl(iframe);
    const isolated = iframe.dataset.ofaiSandbox === '1';
    const payload = buildFramePayload(html, hash, !isolated);
    let injected = false;
    const finish = () => {
        try { observeUiFrame(iframe); } catch { /* ignore */ }
        fitUiFrame(iframe);
        setTimeout(() => fitUiFrame(iframe), 80);
        setTimeout(() => fitUiFrame(iframe), 320);
    };
    const run = () => {
        if (isolated) {
            finish();
            return;
        }
        if (injected) return;
        injected = true;
        try {
            const doc = iframe.contentDocument;
            if (doc) {
                void injectFrameScripts(doc, payload.scripts).then(finish, finish);
                return;
            }
        } catch { /* 无法碰 iframe 文档时靠 srcdoc 内嵌脚本 */ }
        finish();
    };
    iframe.onload = run;
    iframe.srcdoc = payload.html;
    setTimeout(run, 60);
}

function createUiIframe(html, hash) {
    const iframe = document.createElement('iframe');
    iframe.className = 'ofai-ui-frame';
    const isolated = isStrictSandbox();
    if (isolated) {
        iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
    }
    iframe.dataset.ofaiSeg = 'render';
    iframe.dataset.ofaiHash = hash;
    iframe.dataset.ofaiUi = hash;
    iframe.dataset.ofaiSandbox = isolated ? '1' : '0';
    iframe.title = '渲染';
    iframe.setAttribute('scrolling', 'no');
    iframe.style.height = MIN_FRAME_H + 'px';
    iframe.style.maxHeight = 'none';
    return iframe;
}

function bindResizeListener() {
    if (msgBound) return;
    msgBound = true;
    window.addEventListener('message', (e) => {
        const d = e.data;
        if (!d || typeof d !== 'object') return;
        // 不接收 iframe 发来的样式消息：严格沙盒里的 AI 生成内容只允许改它自己的文档，
        // 不能借父页面按任意 id 改元素/注入全局 CSS。宿主自己的样式直接由宿主模块管理。
        if (d.type !== 'ofai-ui-h' || d.id == null) return;
        const iframe = document.querySelector('iframe.ofai-ui-frame[data-ofai-ui="' + String(d.id).replace(/"/g, '') + '"]');
        if (!iframe || e.source !== iframe.contentWindow) return;
        let doc = null;
        try { doc = iframe.contentDocument; } catch { doc = null; }
        if (doc) {
            fitUiFrame(iframe);
            return;
        }
        const posted = Number(d.h) || 0;
        applyFrameHeight(iframe, posted > 0 ? posted + 2 : MIN_FRAME_H);
    });
}

function makeCodeEl(seg) {
    const wrap = document.createElement('div');
    wrap.className = 'ofai-code';
    wrap.dataset.ofaiSeg = 'code';
    const lang = document.createElement('div');
    lang.className = 'ofai-code-lang';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    pre.appendChild(code);
    wrap.appendChild(lang);
    wrap.appendChild(pre);
    patchCodeEl(wrap, seg);
    return wrap;
}

function patchCodeEl(el, seg) {
    el.dataset.ofaiSeg = 'code';
    const lang = el.querySelector('.ofai-code-lang');
    const code = el.querySelector('code');
    const label = seg.lang || 'code';
    if (lang && lang.textContent !== label) lang.textContent = label;
    const next = String(seg.text || '');
    if (code && code.textContent !== next) code.textContent = next;
    syncCodeCopyState(el, { closed: seg.closed !== false, text: next });
}

function patchSegEl(el, seg, streaming) {
    if (seg.type === 'md') {
        if (!el.classList.contains('ofai-md')) {
            const next = document.createElement('div');
            next.className = 'ofai-md';
            next.dataset.ofaiSeg = 'md';
            el.replaceWith(next);
            el = next;
        }
        // 模式只用来判"同一段文本、同一种渲染阶段就别重画"，跟用哪个渲染器无关
        const mode = streaming ? 's' : 'f';
        if (el.dataset.ofaiSrc === seg.text && el.dataset.ofaiMd === mode) return el;
        el.dataset.ofaiSrc = seg.text;
        el.dataset.ofaiMd = mode;
        el.innerHTML = mdToSafeHtml(seg.text);
        return el;
    }
    if (seg.type === 'code') {
        if (!el.classList.contains('ofai-code')) {
            const next = makeCodeEl(seg);
            el.replaceWith(next);
            return next;
        }
        patchCodeEl(el, seg);
        return el;
    }
    if (seg.type === 'render') {
        if (!seg.closed) {
            if (el.dataset.ofaiUiState === 'pending') return el;
            const next = document.createElement('div');
            next.className = 'ofai-ui-pending';
            next.dataset.ofaiSeg = 'render';
            next.dataset.ofaiUiState = 'pending';
            next.textContent = '渲染中…';
            el.replaceWith(next);
            return next;
        }
        const h = hashStr(seg.text);
        const isolated = isStrictSandbox() ? '1' : '0';
        if (el.tagName === 'IFRAME' && el.dataset.ofaiHash === h && el.dataset.ofaiSandbox === isolated) return el;
        if (el.tagName === 'IFRAME') revokeFrameUrl(el);
        const iframe = createUiIframe(seg.text, h);
        el.replaceWith(iframe);
        loadFrameDocument(iframe, seg.text, h);
        return iframe;
    }
    return el;
}

// 流式长文快车道：Markdown 转换+DOMPurify 对整段是超线性的，而且每来一批字就要重做整篇。
// 长文改成一个轻量文本节点，只 append 新增字符；每 120ms 最多画一次（见 flushPending），
// 避免每帧重排整篇。流式结束/短消息仍走原来的完整 Markdown 渲染，最终界面不变。
export const STREAM_LIGHT_CHARS = 1800;
export const STREAM_LIGHT_PAINT_MS = 120;
function paintStreamingLight(host, text) {
    let el = host.firstElementChild;
    if (!(host.children.length === 1 && el && el.dataset && el.dataset.ofaiSeg === 'streamplain')) {
        while (host.firstChild) host.removeChild(host.firstChild);
        el = document.createElement('div');
        el.className = 'ofai-stream-plain';
        el.dataset.ofaiSeg = 'streamplain';
        el.style.whiteSpace = 'pre-wrap';
        el.style.overflowWrap = 'anywhere';
        el._ofaiLightSrc = '';
        host.appendChild(el);
    }
    const prev = String(el._ofaiLightSrc || '');
    if (text === prev) { 标渲染框(host); return; }
    if (prev && text.startsWith(prev) && el.firstChild && el.firstChild.nodeType === 3) {
        el.firstChild.appendData(text.slice(prev.length));
    } else {
        el.textContent = text;
    }
    el._ofaiLightSrc = text;
    标渲染框(host);
}

function paintBody(host, text, streaming) {
    bindResizeListener();
    if (streaming && text.length >= STREAM_LIGHT_CHARS) { paintStreamingLight(host, text); return; }
    if (!streaming && host.firstElementChild && host.firstElementChild.dataset && host.firstElementChild.dataset.ofaiSeg === 'streamplain') {
        while (host.firstChild) host.removeChild(host.firstChild);
    }
    const segs = parseBodySegments(text, { streaming });
    if (!segs.length) {
        while (host.firstChild) host.removeChild(host.firstChild);
        标渲染框(host);
        return;
    }
    for (let i = 0; i < segs.length; i++) {
        let el = host.children[i];
        if (!el) {
            el = document.createElement('div');
            el.dataset.ofaiSeg = segs[i].type;
            host.appendChild(el);
        }
        const next = patchSegEl(el, segs[i], streaming);
        if (next.parentNode !== host) host.appendChild(next);
    }
    while (host.children.length > segs.length) host.removeChild(host.lastChild);
    标渲染框(host);
}

/**
 * 消息里有没有渲染框，直接标在消息身上（`ofai-has-frame`）。
 *
 * 以前是 CSS 的 `.ofai-msg-assistant:has(.ofai-ui-frame)` 干的。`:has()` 会让浏览器给它的
 * 所有祖先挂一份"失效集合"，页面里任何一处 style 写入都要连带重算 —— 拖拽翻页时每帧的
 * 样式重算里，这类占了不小一块（trace 里 `BODY ... Affected by :has()` 出现 68 次）。
 * 换成这里挂类，判断只走一次直接子元素的循环，效果与 `:has()` 完全一致。
 */
function 标渲染框(host) {
    if (!host || typeof host.closest !== 'function') return;
    const 消息 = host.closest('.ofai-msg');
    if (!消息) return;
    let 有 = false;
    for (const el of host.children) {
        if (el.tagName === 'IFRAME' && el.classList && el.classList.contains('ofai-ui-frame')) { 有 = true; break; }
    }
    消息.classList.toggle('ofai-has-frame', 有);
}

// 流式期间的自适应节流。
// 渲染库在长文本上是超线性的（实测 1 千字 2ms、5 千字 7ms、2 万字 61ms、6 万字 586ms），
// 而流式每帧都要重渲染整段 —— 不节流的话长正文会把主线程占满，整个酒馆界面都卡。
// 做法：记住上一次渲染花了多久，让"渲染占用"大致不超过 1/4 的时间。
//   2ms  → 间隔约 6ms（几乎无感）
//   7ms  → 间隔约 21ms（视觉上还是连续在出字）
//   61ms → 间隔约 183ms（长正文能明显看出是分批出，但界面不卡）
// 上限 400ms，免得长文时更新慢到像坏了。**只有流式才节流**：结束那一次一定立刻画。
let lastPaintAt = 0;
let lastPaintCost = 0;

function flushPending() {
    rafId = 0;
    if (!pending.size) return;
    const now = performance.now();
    let onlyStreaming = true;
    let hasLongStreaming = false;
    pending.forEach((it) => {
        if (!it.streaming) onlyStreaming = false;
        if (it.streaming && String(it.text || '').length >= STREAM_LIGHT_CHARS) hasLongStreaming = true;
    });
    // 轻量文本的同步 JS 成本很小，不能只按 JS 耗时决定下一帧；长文排版/重排也要预算，固定至多约 8 次/秒。
    const minGap = Math.max(hasLongStreaming ? STREAM_LIGHT_PAINT_MS : 0, Math.min(400, lastPaintCost * 3));
    if (onlyStreaming && lastPaintAt && (now - lastPaintAt) < minGap) {
        rafId = requestAnimationFrame(flushPending);
        return;
    }
    const t0 = performance.now();
    pending.forEach((item, host) => {
        if (host && host.isConnected) paintBody(host, item.text, item.streaming);
    });
    pending.clear();
    lastPaintCost = performance.now() - t0;
    lastPaintAt = performance.now();
}

export function renderAssistantBody(host, text, opts) {
    if (!host) return;
    const src = String(text || '');
    const streaming = !!(opts && opts.streaming);
    if (opts && opts.immediate) {
        pending.delete(host);
        paintBody(host, src, streaming);
        return;
    }
    pending.set(host, { text: src, streaming });
    if (!rafId) rafId = requestAnimationFrame(flushPending);
}
