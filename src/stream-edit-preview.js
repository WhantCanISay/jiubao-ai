/**
 * 真正的工具参数流式编辑预览（只改 DOM，不提前落盘）。
 *
 * IDE 类工具之所以能“AI 正写到哪，正文就长到哪”，不是把最终参数再倒放一遍，而是：
 *   1. 服务端每个 SSE tool_call 增量都先喂给一个容错的 partial-JSON 提取器；
 *   2. 目标与定位（path/floor/old_string/line）先完整确定，正文值边收边拼；
 *   3. 用已收到的正文片段对目标做一次只读试算，把试算结果画进真实渲染区域；
 *   4. 参数结束才执行正式工具。成功时正式渲染接管；失败/截断/停止只撤本次调用的
 *      临时 DOM，之前已经成功的工具改动与撤销栈原样保留。
 *
 * 这里只处理 Tavern 当前聊天的楼层正文（write / library_write / insert /
 * str_replace 的单对形式）。其它目标、批量 edits、删除等不猜、不预览，交回正式执行。
 * 渲染不写 textContent：它调用酒馆自己的 messageFormatting——和酒馆主 AI 流式输出
 * 同一套 Markdown/正则/代码块管线。原楼层节点先完整收进 DocumentFragment，失败时
 * 原节点（含前端脚本建的事件监听/iframe）原样放回，不重建、不闪回纯文本。
 */
import { getCtx } from './env.js';
import { addLog } from '../ui/log.js';

const PREVIEW_MARK = 'ofai-stream-edit-preview';
let round = null;
let active = null;
let paintRaf = 0;

function emptyRound() {
    return { calls: new Map() };
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** 解 JSON 字符串的一段；closed=false 表示流还没写到闭合引号。 */
function readJsonString(raw, at) {
    let out = '', j = at + 1;
    while (j < raw.length) {
        const ch = raw[j];
        if (ch === '"') return { value: out, end: j + 1, closed: true };
        if (ch !== '\\') { out += ch; j++; continue; }
        if (j + 1 >= raw.length) break;
        const e = raw[j + 1];
        if (e === '"' || e === '\\' || e === '/') { out += e; j += 2; continue; }
        if (e === 'b' || e === 'f' || e === 'n' || e === 'r' || e === 't') {
            out += ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' })[e]; j += 2; continue;
        }
        if (e === 'u') {
            const hex = raw.slice(j + 2, j + 6);
            if (hex.length < 4) break;
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) { out += '\\u'; j += 2; continue; }
            out += String.fromCharCode(parseInt(hex, 16)); j += 6; continue;
        }
        // 不合法/尚在流式中的转义：宁可停在这个字符，等下一块补齐。
        if (j + 2 >= raw.length) break;
        out += e; j += 2;
    }
    return { value: out, end: raw.length, closed: false };
}

/** 跳过嵌套对象/数组（只用于 attrs、edits 等不参与预览的字段）。 */
function skipComposite(raw, at) {
    const open = raw[at], stack = [open === '{' ? '}' : ']'];
    let j = at + 1, inStr = false;
    while (j < raw.length) {
        const ch = raw[j];
        if (inStr) {
            if (ch === '\\') j += 2;
            else { if (ch === '"') inStr = false; j++; }
            continue;
        }
        if (ch === '"') { inStr = true; j++; continue; }
        if (ch === '{') stack.push('}');
        else if (ch === '[') stack.push(']');
        else if (ch === '}' || ch === ']') { if (stack[stack.length - 1] !== ch) return j; stack.pop(); if (!stack.length) return j + 1; }
        j++;
    }
    return raw.length;
}

/**
 * 扫描未闭合 JSON 顶层的字段。string 值即使还没闭合也返回已解码前缀；
 * complete[key] 明确区分“值已写完”与“流还在值里面”，定位信息绝不拿半截猜。
 */
export function scanPartialToolArgs(rawInput) {
    const raw = String(rawInput || '');
    const fields = Object.create(null), complete = Object.create(null);
    let i = 0;
    const ws = () => { while (i < raw.length && /\s/.test(raw[i])) i++; };
    ws();
    if (raw[i] !== '{') return { fields, complete };
    i++;
    for (;;) {
        ws();
        if (i >= raw.length) break;
        if (raw[i] === ',') { i++; continue; }
        if (raw[i] === '}') break;
        if (raw[i] !== '"') break;
        const key = readJsonString(raw, i);
        if (!key.closed) break;
        i = key.end; ws();
        if (raw[i] !== ':') break;
        i++; ws();
        if (i >= raw.length) break;
        if (raw[i] === '"') {
            const val = readJsonString(raw, i);
            fields[key.value] = val.value;
            complete[key.value] = val.closed;
            i = val.end;
            if (!val.closed) break;
            continue;
        }
        if (raw[i] === '{' || raw[i] === '[') { i = skipComposite(raw, i); continue; }
        let end = i;
        while (end < raw.length && !/[\s,}]/.test(raw[end])) end++;
        const token = raw.slice(i, end);
        if (end >= raw.length) {
            // 数字/布尔也可能只到了一半；不存半截值，等下一块。
            break;
        }
        if (/^(?:true|false)$/.test(token)) fields[key.value] = token === 'true';
        else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(token)) fields[key.value] = Number(token);
        else fields[key.value] = token;
        complete[key.value] = true;
        i = end;
    }
    return { fields, complete };
}

function floorFromFields(fields, complete) {
    if (Object.prototype.hasOwnProperty.call(fields, 'floor') && complete.floor) {
        const n = Number(fields.floor);
        if (Number.isInteger(n) && n >= 0) return n;
    }
    for (const key of ['target', 'path']) {
        if (!complete[key] || typeof fields[key] !== 'string') continue;
        const m = fields[key].trim().match(/^(?:chats\/@current\/|floor:|#)?(\d+)$/i);
        if (m && (/^(?:chats\/@current\/|floor:|#)/i.test(fields[key].trim()) || key === 'target' || key === 'path')) return parseInt(m[1], 10);
    }
    return null;
}

function stripLineGutter(s) {
    const text = String(s ?? ''), lines = text.split('\n');
    if (lines.length && lines.every((ln) => ln === '' || /^\s*\d+\|/.test(ln))) return lines.map((ln) => ln.replace(/^\s*\d+\|/, '')).join('\n');
    if (/^\s*\d+\|/.test(text) && !text.includes('\n')) return text.replace(/^\s*\d+\|/, '');
    return text;
}

function joinAppend(oldText, add) {
    if (!oldText) return add;
    if (!add) return oldText;
    if (oldText.endsWith('\n') || add.startsWith('\n')) return oldText + add;
    return oldText + '\n' + add;
}

function joinPrepend(oldText, add) {
    if (!add) return oldText;
    if (!oldText) return add;
    if (add.endsWith('\n') || oldText.startsWith('\n')) return add + oldText;
    return add + '\n' + oldText;
}

/** 用已经到达的参数前缀试算目标正文；条件不足或与正式语义不符就返回 null（不预览）。 */
export function calculateStreamedEdit(name, rawArgs, baseText) {
    const { fields: f, complete: c } = scanPartialToolArgs(rawArgs);
    const base = String(baseText ?? '');
    if (name === 'write' || name === 'library_write') {
        if (!Object.prototype.hasOwnProperty.call(f, 'content') || typeof f.content !== 'string') return null;
        // 定位信息必须已经完整：write 要 target/path/floor；library_write 要 path。
        const targetComplete = !!(c.floor || c.target || c.path);
        if (!targetComplete) return null;
        return f.content;
    }
    if (name === 'str_replace') {
        if (!(c.target || c.path || c.floor) || !c.old_string || typeof f.old_string !== 'string') return null;
        if (!Object.prototype.hasOwnProperty.call(f, 'new_string') || typeof f.new_string !== 'string') return null;
        if (Object.prototype.hasOwnProperty.call(f, 'edits')) return null;
        const oldS = stripLineGutter(f.old_string);
        if (!oldS) return null;
        const hits = [];
        for (let at = base.indexOf(oldS); at >= 0; at = base.indexOf(oldS, at + Math.max(1, oldS.length))) hits.push(at);
        const all = c.replace_all === true && f.replace_all === true;
        if (!hits.length || (!all && hits.length > 1)) return null;
        const next = f.new_string;
        return all ? base.split(oldS).join(next) : (base.slice(0, hits[0]) + next + base.slice(hits[0] + oldS.length));
    }
    if (name === 'insert') {
        if (!(c.target || c.path || c.floor) || typeof f.content !== 'string') return null;
        const add = f.content;
        if (c.after_string && typeof f.after_string === 'string' && f.after_string) {
            const aft = stripLineGutter(f.after_string), idx = base.indexOf(aft);
            if (!aft || idx < 0 || base.indexOf(aft, idx + aft.length) >= 0) return null;
            return base.slice(0, idx + aft.length) + add + base.slice(idx + aft.length);
        }
        if (c.line && typeof f.line === 'number') {
            const lines = base.split('\n'), n = Number(f.line);
            if (!Number.isInteger(n) || n < 1 || n > lines.length + 1) return null;
            if (!base && n === 1) return add;
            lines.splice(n - 1, 0, ...add.split('\n'));
            return lines.join('\n');
        }
        if (c.at && typeof f.at === 'string') {
            const at = f.at.trim().toLowerCase();
            if (['start', 'begin', 'prepend'].includes(at)) return joinPrepend(base, add);
            if (['end', 'append', ''].includes(at)) return joinAppend(base, add);
        }
    }
    return null;
}

function nativeFormat(ctx, text, msg, floor) {
    if (ctx && typeof ctx.messageFormatting === 'function') {
        try {
            const html = ctx.messageFormatting(String(text), msg?.name || '', !!msg?.is_system, !!msg?.is_user, floor, {}, false);
            if (typeof html === 'string') return html;
        } catch { /* 平台没暴露/签名不同时走同观感的纯文本回退 */ }
    }
    return '<div style="white-space:pre-wrap">' + escapeHtml(text) + '</div>';
}

function cancelPaint() {
    if (paintRaf) { try { cancelAnimationFrame(paintRaf); } catch { /* ignore */ } paintRaf = 0; }
}

/** 同一帧最多绘一次；不自己编“假装打字”的缓动，内容就是此刻真实到达的参数字符。 */
function schedulePaint() {
    if (!active || paintRaf) return;
    if (typeof requestAnimationFrame !== 'function') { paintActive(); return; }
    paintRaf = requestAnimationFrame(() => { paintRaf = 0; paintActive(); });
}

function paintActive() {
    const a = active;
    if (!a || !a.textEl || !a.textEl.isConnected) return;
    if (a.rendered === a.text) return;
    const ctx = getCtx();
    a.textEl.innerHTML = nativeFormat(ctx, a.text, a.msg, a.floor);
    a.marker = document.createComment(PREVIEW_MARK);
    a.textEl.appendChild(a.marker);
    a.rendered = a.text;
    a.messageEl?.classList.add('ofai-stream-edit-live');
}

function rollbackActive() {
    cancelPaint();
    const a = active;
    active = null;
    if (!a) return;
    try {
        if (a.marker && a.marker.parentNode === a.textEl) {
            a.textEl.replaceChildren(a.original);
        }
        a.messageEl?.classList.remove('ofai-stream-edit-live');
    } catch (e) {
        try { addLog('流式编辑预览回退失败', e && e.message ? e.message : String(e)); } catch { /* ignore */ }
    }
}

export function beginToolEditPreviewRound() {
    rollbackActive();
    round = emptyRound();
}

export function currentToolEditPreview() {
    return active ? { floor: active.floor, text: active.text, rendered: active.rendered, index: active.index, name: active.name } : null;
}

/** 收到 own-client 的一个 tool_args 增量（JSON 字符串 {index,name,argsDelta}）。 */
export function feedToolEditPreviewDelta(payload) {
    if (!round) round = emptyRound();
    let p;
    try { p = typeof payload === 'string' ? JSON.parse(payload) : payload; } catch { return false; }
    if (!p || !Number.isInteger(p.index)) return false;
    let call = round.calls.get(p.index);
    if (!call) { call = { index: p.index, name: '', raw: '', suppressed: false }; round.calls.set(p.index, call); }
    if (p.fresh && call.raw) {
        // 同一次模型请求在内部重试：传输入口给的是新状态对象的首个增量。丢掉上次断流的
        // 半截参数再预览，不能把两次尝试拼成一份永远不合法的 JSON。
        if (active && active.index === p.index) rollbackActive();
        call.raw = '';
        call.suppressed = false;
    }
    if (p.name) call.name = String(p.name);
    call.raw += String(p.argsDelta || '');
    const names = new Set(['write', 'library_write', 'insert', 'str_replace']);
    if (!names.has(call.name)) return false;
    const ctx = getCtx();
    const isCurrent = (ctx?.chat || []).some((m) => m && (m.name || m.is_user !== undefined));
    if (!isCurrent) return false;
    const { fields, complete } = scanPartialToolArgs(call.raw);
    const floor = floorFromFields(fields, complete);
    if (floor == null) return false;
    const msg = ctx.chat?.[floor];
    const dom = document.querySelector('#chat .mes[mesid="' + floor + '"], #chat .mes[data-mesid="' + floor + '"]');
    const textEl = dom?.querySelector('.mes_text');
    if (!msg || !dom || !textEl) return false;
    // 始终以权威正文为基（active 的 original 是预览开始前那份）；中途片段不能相互叠加。
    const baseText = active && active.floor === floor ? active.baseText : (typeof msg.extra?.display_text === 'string' && false ? msg.extra.display_text : String(msg.mes ?? ''));
    const next = calculateStreamedEdit(call.name, call.raw, baseText);
    if (next == null) return false;
    if (active && (active.floor !== floor || active.index !== p.index)) {
        // 一个视口只展示当前正在流的那次调用；先前调用的临时 DOM 收回，正式执行时再去落盘。
        rollbackActive();
        for (const other of round.calls.values()) other.suppressed = true;
    }
    if (!active) {
        const original = document.createDocumentFragment();
        while (textEl.firstChild) original.appendChild(textEl.firstChild);
        active = { floor, index: p.index, name: call.name, textEl, messageEl: dom, msg, baseText, original, text: next, rendered: null, marker: null };
    } else {
        active.name = call.name;
        active.text = next;
    }
    call.shown = true;
    schedulePaint();
    return true;
}

/** 终态已到、正式工具还没执行前：把已收到的最终一段立即画上（不留下最后一帧延迟）。 */
export function flushToolEditPreview() {
    if (!active) return;
    cancelPaint();
    paintActive();
}

/** 正式执行 + 等待写入确认都结束后，只按本次调用各自的真实结果收尾。 */
export function settleToolEditPreviewResults(results) {
    cancelPaint();
    const list = Array.isArray(results) ? results : [];
    const a = active;
    active = null;
    if (a) {
        const ok = list[a.index];
        const accepted = !!(ok && !ok.error && !ok.aborted && !ok.incomplete && !ok.rejected);
        if (a.marker && a.marker.parentNode === a.textEl) {
            if (accepted) {
                // 工具成功但没有发生重画（或适配层复用了这块 DOM）：保留已格式化的真实结果，删掉守卫标记即可。
                a.marker.remove();
            } else {
                // 失败 / 截断 / 被停止 / 拒绝写入：只回退这一次的临时 DOM，前面成功调用的落盘一概不动。
                a.textEl.replaceChildren(a.original);
            }
        }
        a.messageEl?.classList.remove('ofai-stream-edit-live');
    }
    round = emptyRound();
}

/** 停止、断流、网络失败或整轮异常：撤掉当前唯一临时预览，不进入撤销栈。 */
export function rollbackToolEditPreview() {
    rollbackActive();
    round = emptyRound();
}
