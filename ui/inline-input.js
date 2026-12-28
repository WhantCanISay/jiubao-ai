/**
 * 酒保输入框：可编辑文本 + 真正的内联原子胶囊。
 *
 * 成熟做法是 contenteditable 宿主里放 contenteditable="false" 的 token，
 * 纯文本只在边界序列化，不再用透明重排层盖在 textarea 上模拟胶囊。
 * 对旧调用方保留 value / selectionStart / selectionEnd：序列化后仍是 ［引用N］，
 * 但屏幕上胶囊是独立对象、宽度由内容决定，选中/光标不会拆出里面的字。
 */

const STATE = new WeakMap();
const TOKEN_RE = /［引用(\d+)］/g;
const TOKEN_SELECTOR = '.ofai-ref-pill[data-ofai-value]';

function normText(v) {
    return String(v == null ? '' : v).replace(/\r\n?/g, '\n');
}

function isToken(n) {
    return !!(n && n.nodeType === 1 && n.matches && n.matches(TOKEN_SELECTOR));
}

function isSentinel(n) {
    return !!(n && n.nodeType === 1 && n.dataset && n.dataset.ofaiSentinel === '1');
}

function isBreak(n) {
    return !!(n && n.nodeType === 1 && String(n.tagName || '').toLowerCase() === 'br' && !isSentinel(n));
}

function tokenValue(t) {
    return String(t.dataset.ofaiValue || '');
}

function appendSerialized(node, box) {
    if (!node) return;
    if (node.nodeType === 3) {
        box.text += String(node.nodeValue || '').replace(/\u00a0/g, ' ');
        return;
    }
    if (node.nodeType !== 1) return;
    if (isToken(node)) {
        box.text += tokenValue(node);
        return;
    }
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'br') {
        if (!isSentinel(node)) box.text += '\n';
        return;
    }
    if (tag === 'div' || tag === 'p' || tag === 'li') {
        if (box.text && !box.text.endsWith('\n')) box.text += '\n';
        node.childNodes.forEach((c) => appendSerialized(c, box));
        if (tag !== 'li' && node.lastChild && box.text && !box.text.endsWith('\n')) box.text += '\n';
        return;
    }
    node.childNodes.forEach((c) => appendSerialized(c, box));
}

/** DOM → 规范文本。只读，不改变 DOM / 选区。 */
export function readInlineValue(el) {
    if (!el) return '';
    const box = { text: '' };
    el.childNodes.forEach((n) => appendSerialized(n, box));
    return box.text;
}

function serializedLen(n) {
    if (!n) return 0;
    if (n.nodeType === 3) return String(n.nodeValue || '').length;
    if (isToken(n)) return tokenValue(n).length;
    if (n.nodeType !== 1) return 0;
    const tag = String(n.tagName || '').toLowerCase();
    if (tag === 'br') return isSentinel(n) ? 0 : 1;
    let len = 0;
    n.childNodes.forEach((c) => { len += serializedLen(c); });
    return len + ((tag === 'div' || tag === 'p' || tag === 'li') ? 1 : 0);
}

/** 一个 DOM 边界点 → 规范文本里的 UTF-16 偏移。 */
function boundaryOffset(root, node, offset) {
    let acc = 0;
    let found = null;
    const inside = (a, b) => {
        try { return a === b || a.contains(b); } catch { return false; }
    };
    if (!node || !inside(root, node)) return null;
    if (node === root) {
        const n = Math.max(0, Math.min(Number(offset) || 0, root.childNodes.length));
        for (let i = 0; i < n; i++) acc += serializedLen(root.childNodes[i]);
        return acc;
    }
    const visit = (parent) => {
        for (const child of parent.childNodes) {
            if (found !== null) return;
            if (child === node) {
                if (node.nodeType === 3) {
                    found = acc + Math.max(0, Math.min(Number(offset) || 0, node.nodeValue.length));
                } else if (isToken(node)) {
                    found = acc + ((Number(offset) || 0) > 0 ? tokenValue(node).length : 0);
                } else if (String(node.tagName || '').toLowerCase() === 'br') {
                    found = acc + ((Number(offset) || 0) > 0 && !isSentinel(node) ? 1 : 0);
                } else if (node.nodeType === 1) {
                    const count = Math.max(0, Math.min(Number(offset) || 0, child.childNodes.length));
                    const base = acc;
                    for (let i = 0; i < count; i++) acc += serializedLen(child.childNodes[i]);
                    found = acc;
                    acc = base; // 外层还要继续累计这个节点
                } else {
                    found = acc;
                }
                return;
            }
            if (child.nodeType === 3) { acc += String(child.nodeValue || '').length; continue; }
            if (isToken(child)) {
                if (child.contains(node)) { found = acc + ((Number(offset) || 0) > 0 ? tokenValue(child).length : 0); return; }
                acc += tokenValue(child).length;
                continue;
            }
            if (isBreak(child)) {
                if (child.contains(node)) { found = acc + ((Number(offset) || 0) > 0 ? 1 : 0); return; }
                acc += 1;
                continue;
            }
            if (isSentinel(child)) continue;
            if (child.nodeType === 1 && child.contains(node)) { visit(child); if (found !== null) return; }
            acc += serializedLen(child);
        }
    };
    visit(root);
    return found;
}

function currentDomOffsets(el) {
    try {
        const sel = el.ownerDocument.getSelection();
        if (!sel || !sel.rangeCount) return null;
        const r = sel.getRangeAt(0);
        const start = boundaryOffset(el, r.startContainer, r.startOffset);
        const end = boundaryOffset(el, r.endContainer, r.endOffset);
        if (start == null || end == null) return null;
        return { start: Math.min(start, end), end: Math.max(start, end) };
    } catch { return null; }
}

function caretBoundary(root, pos) {
    const p = Math.max(0, Number(pos) || 0);
    let acc = 0;
    const kids = root.childNodes;
    for (let i = 0; i < kids.length; i++) {
        const ch = kids[i];
        if (ch.nodeType === 3) {
            const len = String(ch.nodeValue || '').length;
            if (p <= acc + len) return [ch, Math.max(0, Math.min(len, p - acc))];
            acc += len;
            continue;
        }
        if (isToken(ch)) {
            const len = tokenValue(ch).length;
            if (p <= acc) return [root, i];
            if (p <= acc + len) return [root, i + 1];
            acc += len;
            continue;
        }
        if (isBreak(ch)) {
            if (p <= acc) return [root, i];
            if (p <= acc + 1) return [root, i + 1];
            acc += 1;
            continue;
        }
        if (isSentinel(ch)) continue;
        const len = serializedLen(ch);
        if (p <= acc + len) return [root, i + 1];
        acc += len;
    }
    return [root, kids.length];
}

function writeDomSelection(el, start, end) {
    try {
        const st = STATE.get(el);
        if (!st) return;
        const sel = el.ownerDocument.getSelection();
        if (!sel) return;
        const r = el.ownerDocument.createRange();
        const a = caretBoundary(el, start);
        const b = caretBoundary(el, end);
        r.setStart(a[0], a[1]);
        r.setEnd(b[0], b[1]);
        sel.removeAllRanges();
        sel.addRange(r);
    } catch { /* 无头/选区不可写时仍保留逻辑选区 */ }
}

/**
 * 原生 ::selection 不会穿过 contenteditable=false 的原子胶囊。把逻辑选区与每个
 * token 的规范偏移区间求交，命中就给它挂 ofai-ref-selected（CSS 用系统 Highlight
 * 配色）。拖选跨过胶囊时整块同时变色，和旁边的普通文字是一段连续选区；仅仅把
 * 光标停在胶囊一侧不算选中。token 在规范文本里本来就是一个不可拆的值，因此这里
 * 的命中规则也把整个胶囊当作“一个较长的字”。
 */
function syncTokenSelection(el) {
    if (!el) return;
    const dom = currentDomOffsets(el);
    const hasSelection = !!(dom && dom.end > dom.start);
    let acc = 0;
    for (const child of el.childNodes) {
        if (isToken(child)) {
            const len = tokenValue(child).length;
            const selected = !!(hasSelection && dom.start < acc + len && dom.end > acc);
            child.classList.toggle('ofai-ref-selected', selected);
            acc += len;
        } else {
            acc += serializedLen(child);
        }
    }
}

/** 一个内联 token 在规范文本中的 [start,end)；只针对直接子 token。 */
function tokenLogicalRange(el, token) {
    let acc = 0;
    for (const child of el.childNodes) {
        if (child === token) return { start: acc, end: acc + tokenValue(child).length };
        acc += isToken(child) ? tokenValue(child).length : serializedLen(child);
    }
    return null;
}

/**
 * 鼠标从原子胶囊上开始拖选。非可编辑节点在 Chromium 里会成为一个黑盒对象，
 * 原生拖选经常只落成相邻一个字的折叠/半截选区。这里以整块 token 的逻辑区间
 * [start,end) 为锚：往右拖固定 start 扩 end，往左拖固定 end 扩 start。于是内部
 * 五个底层字符和可见图标+标签始终作为一个“较长的字”整体被选中，复制仍走输入框
 * 自己的 copy 适配层输出规范值。返回锚点供后续 pointermove 扩选。
 */
export function beginInlineTokenDrag(el, token) {
    const st = STATE.get(el);
    if (!st || !isToken(token) || token.parentNode !== el) return null;
    const range = tokenLogicalRange(el, token);
    if (!range || range.end <= range.start) return null;
    try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
    st.start = range.start;
    st.end = range.end;
    writeDomSelection(el, range.start, range.end);
    syncTokenSelection(el);
    return range;
}

/** 把鼠标当前位置转成规范文本偏移（caretRangeFromPoint 在各 Chromium/Edge 均可用）。 */
function logicalOffsetFromPoint(el, x, y) {
    const doc = el.ownerDocument;
    let node = null, offset = 0;
    try {
        if (typeof doc.caretPositionFromPoint === 'function') {
            const cp = doc.caretPositionFromPoint(x, y);
            if (cp) { node = cp.offsetNode; offset = cp.offset; }
        }
        if (!node && typeof doc.caretRangeFromPoint === 'function') {
            const r = doc.caretRangeFromPoint(x, y);
            if (r) { node = r.startContainer; offset = r.startOffset; }
        }
    } catch { return null; }
    if (!node) return null;
    if (node !== el && !el.contains(node)) {
        // 拖出输入框左右边界：钳到文本头/尾；竖直方向跑远不猜。
        const r = el.getBoundingClientRect();
        if (x <= r.left) return 0;
        if (x >= r.right) return readInlineValue(el).length;
        return null;
    }
    const pos = boundaryOffset(el, node, offset);
    return pos == null ? null : Math.max(0, Math.min(pos, readInlineValue(el).length));
}

/** 以整块胶囊为锚，向鼠标所在的规范文本边界连续扩选（只改逻辑/原生选区，不改正文）。 */
export function extendInlineTokenDrag(el, anchor, x, y) {
    const st = STATE.get(el);
    if (!st || !anchor) return false;
    const pos = logicalOffsetFromPoint(el, x, y);
    if (pos == null) return false;
    let start, end;
    if (pos >= anchor.end) { start = anchor.start; end = pos; }
    else if (pos <= anchor.start) { start = pos; end = anchor.end; }
    else { start = anchor.start; end = anchor.end; }
    st.start = start;
    st.end = end;
    writeDomSelection(el, start, end);
    syncTokenSelection(el);
    return true;
}

function shouldWriteDom(el) {
    try {
        if (el.ownerDocument.activeElement === el) return true;
        const sel = el.ownerDocument.getSelection();
        return !!(sel && sel.anchorNode && (el === sel.anchorNode || el.contains(sel.anchorNode)));
    } catch { return false; }
}

function emitInput(el, inputType, data) {
    let ev;
    try {
        ev = new InputEvent('input', { bubbles: true, inputType: inputType || 'insertText', data: data == null ? null : String(data) });
    } catch {
        ev = new Event('input', { bubbles: true });
    }
    el.dispatchEvent(ev);
}

function appendText(el, text) {
    const parts = String(text).split('\n');
    parts.forEach((part, i) => {
        if (i > 0) el.appendChild(el.ownerDocument.createElement('br'));
        if (part) el.appendChild(el.ownerDocument.createTextNode(part));
    });
}

/** 末尾换行需要一个额外的占位 <br> 才有可见的空行和可落的插入点；它不计入规范文本。 */
function ensureBreakSentinel(el) {
    let lastMeaningful = null;
    for (let i = el.childNodes.length - 1; i >= 0; i--) {
        const n = el.childNodes[i];
        if (isSentinel(n)) continue;
        if (n.nodeType === 3 && !n.nodeValue) continue;
        lastMeaningful = n;
        break;
    }
    const has = [...el.childNodes].some(isSentinel);
    if (isBreak(lastMeaningful)) {
        if (!has) {
            const s = el.ownerDocument.createElement('br');
            s.dataset.ofaiSentinel = '1';
            el.appendChild(s);
        }
    } else if (has) {
        [...el.childNodes].forEach((n) => { if (isSentinel(n)) n.remove(); });
    }
}

function tokenAt(el, direction) {
    const st = STATE.get(el);
    if (!st) return null;
    const o = currentDomOffsets(el) || { start: st.start, end: st.end };
    if (o.start !== o.end) return null;
    let acc = 0;
    for (const ch of el.childNodes) {
        if (isToken(ch)) {
            const len = tokenValue(ch).length;
            if (direction < 0 && o.start === acc + len) return ch;
            if (direction > 0 && o.start === acc) return ch;
            acc += len;
        } else {
            acc += serializedLen(ch);
        }
    }
    return null;
}

function applyTokens(el, text) {
    const st = STATE.get(el);
    if (!st) return;
    const { config } = st;
    el.replaceChildren();
    let at = 0;
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(text))) {
        if (m.index > at) appendText(el, text.slice(at, m.index));
        let rec = null;
        try { rec = config.resolveToken ? config.resolveToken(Number(m[1])) : null; } catch { rec = null; }
        let token = null;
        if (rec && typeof config.renderToken === 'function') {
            try { token = config.renderToken(rec, m[0]); } catch { token = null; }
        }
        if (token && token.nodeType === 1) {
            token.contentEditable = 'false';
            token.dataset.ofaiValue = m[0];
            token.dataset.ofaiRefNo = String(rec.n);
            token.dataset.ofaiRefId = String(rec.id || '');
            el.appendChild(token);
        } else {
            el.appendChild(el.ownerDocument.createTextNode(m[0]));
        }
        at = m.index + m[0].length;
    }
    if (at < text.length) appendText(el, text.slice(at));
    ensureBreakSentinel(el);
}

export function applyInlineValue(el, text, start, end) {
    const st = STATE.get(el);
    if (!st) return;
    const s = normText(text);
    applyTokens(el, s);
    const a = Math.max(0, Math.min(Number.isFinite(start) ? start : s.length, s.length));
    const b = Math.max(a, Math.min(Number.isFinite(end) ? end : a, s.length));
    st.start = a;
    st.end = b;
    if (shouldWriteDom(el) || el.ownerDocument.activeElement === el) writeDomSelection(el, a, b);
    syncTokenSelection(el);
}

/** 用规范文本替换当前选区（换行、粘贴、剪切、非折叠删除共用）。 */
export function replaceInlineRange(el, text, inputType) {
    const st = STATE.get(el);
    if (!st) return false;
    const cur = readInlineValue(el);
    const dom = currentDomOffsets(el);
    const start = dom ? dom.start : st.start;
    const end = dom ? dom.end : st.end;
    const insert = normText(text);
    const next = cur.slice(0, start) + insert + cur.slice(end);
    const caret = start + insert.length;
    applyInlineValue(el, next, caret, caret);
    emitInput(el, inputType || 'insertText', insert);
    return true;
}

/** 程序化插入（引用编号、@ 选择结果等）。at 省略时用当前/记住的选区。 */
export function insertInlineText(el, text, at) {
    if (!el || el.tagName !== 'DIV') return false;
    const st = STATE.get(el);
    if (!st) return false;
    let start;
    let end;
    if (Number.isFinite(Number(at)) && at !== null && at !== '') {
        start = end = Math.max(0, Math.floor(Number(at)));
    } else {
        const dom = currentDomOffsets(el);
        start = dom ? dom.start : st.start;
        end = dom ? dom.end : st.end;
    }
    const cur = readInlineValue(el);
    start = Math.max(0, Math.min(start, cur.length));
    end = Math.max(start, Math.min(end, cur.length));
    const insert = normText(text);
    const caret = start + insert.length;
    applyInlineValue(el, cur.slice(0, start) + insert + cur.slice(end), caret, caret);
    emitInput(el, 'insertText', insert);
    return true;
}

/** 仅当规范文本对应的 token 集合与当前 DOM 不一致时才重建（保留逻辑选区）。 */
export function syncInlineTokens(el) {
    const st = STATE.get(el);
    if (!st || st.composing || !st.config) return false;
    const text = readInlineValue(el);
    const desired = [];
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(text))) {
        let rec = null;
        try { rec = st.config.resolveToken ? st.config.resolveToken(Number(m[1])) : null; } catch { rec = null; }
        if (rec) desired.push(String(rec.id || '') + ':' + String(rec.n) + ':' + m[0]);
    }
    const actual = [];
    let flat = true;
    for (const ch of el.childNodes) {
        if (ch.nodeType === 3 || isSentinel(ch) || isBreak(ch)) continue;
        if (isToken(ch)) {
            actual.push(String(ch.dataset.ofaiRefId || '') + ':' + String(ch.dataset.ofaiRefNo || '') + ':' + tokenValue(ch));
        } else flat = false;
    }
    if (flat && desired.length === actual.length && desired.every((x, i) => x === actual[i])) return false;
    const dom = currentDomOffsets(el);
    const a = dom ? dom.start : st.start;
    const b = dom ? dom.end : st.end;
    applyInlineValue(el, text, a, b);
    return true;
}

/**
 * 安装适配层：保留旧 textarea 的 value / selectionStart / selectionEnd 语义。
 * tokenProvider 可稍后由引用模块配置。
 */
export function installInlineInput(el, opts = {}) {
    if (!el || el.__ofaiInlineInput) return el;
    const doc = el.ownerDocument || document;
    const st = { start: 0, end: 0, composing: false, pointerDown: false, config: null };
    STATE.set(el, st);
    el.__ofaiInlineInput = true;
    el.classList.add('ofai-inline-input');
    el.setAttribute('contenteditable', 'true');
    el.setAttribute('role', 'textbox');
    el.setAttribute('aria-multiline', 'true');
    el.setAttribute('aria-label', String(opts.placeholder || '输入消息'));
    el.dataset.placeholder = String(opts.placeholder || '');
    el.spellcheck = false;

    Object.defineProperty(el, 'value', {
        configurable: true,
        enumerable: false,
        get() { return readInlineValue(el); },
        set(v) {
            const s = normText(v);
            applyInlineValue(el, s, s.length, s.length);
        },
    });
    Object.defineProperty(el, 'selectionStart', {
        configurable: true, enumerable: false,
        get() {
            const dom = currentDomOffsets(el);
            if (dom) { st.start = dom.start; st.end = dom.end; }
            return st.start;
        },
        set(v) {
            const n = Math.max(0, Math.min(Number(v) || 0, readInlineValue(el).length));
            st.start = n;
            if (st.end < n) st.end = n;
            if (shouldWriteDom(el)) writeDomSelection(el, st.start, st.end);
        },
    });
    Object.defineProperty(el, 'selectionEnd', {
        configurable: true, enumerable: false,
        get() {
            const dom = currentDomOffsets(el);
            if (dom) { st.start = dom.start; st.end = dom.end; }
            return st.end;
        },
        set(v) {
            const n = Math.max(0, Math.min(Number(v) || 0, readInlineValue(el).length));
            st.end = n;
            if (st.start > n) st.start = n;
            if (shouldWriteDom(el)) writeDomSelection(el, st.start, st.end);
        },
    });

    const remember = () => {
        const dom = currentDomOffsets(el);
        if (dom) { st.start = dom.start; st.end = dom.end; }
    };
    const onInputRemember = () => {
        if (!st.composing) {
            try { ensureBreakSentinel(el); } catch { /* 最坏只影响末尾空行显示 */ }
        }
        remember();
    };
    el.addEventListener('input', onInputRemember);
    el.addEventListener('keyup', remember);
    el.addEventListener('mouseup', remember);
    el.addEventListener('compositionstart', () => { st.composing = true; });
    el.addEventListener('compositionend', () => {
        st.composing = false;
        try { ensureBreakSentinel(el); } catch { /* ignore */ }
        remember();
        try { syncInlineTokens(el); } catch { /* 下一次 input 再同步 */ }
    });
    el.addEventListener('pointerdown', () => { st.pointerDown = true; }, true);
    const releasePointer = () => { st.pointerDown = false; };
    doc.addEventListener('pointerup', releasePointer, true);
    doc.addEventListener('pointercancel', releasePointer, true);
    el.addEventListener('focus', () => {
        if (st.pointerDown) return;
        // 程序化 focus（引用按钮/命令选择）沿用逻辑选区；鼠标点的位置由浏览器决定。
        writeDomSelection(el, st.start, st.end);
    });
    const onSel = () => {
        if (!el.isConnected) {
            try { doc.removeEventListener('selectionchange', onSel); } catch { /* ignore */ }
            try { doc.removeEventListener('pointerup', releasePointer, true); } catch { /* ignore */ }
            return;
        }
        if (shouldWriteDom(el)) remember();
        syncTokenSelection(el);
    };
    doc.addEventListener('selectionchange', onSel);

    el.addEventListener('beforeinput', (e) => {
        const type = String(e.inputType || '');
        if (e.isComposing || st.composing) return;
        if (type === 'insertParagraph' || type === 'insertLineBreak') {
            e.preventDefault();
            replaceInlineRange(el, '\n', type);
            return;
        }
        if (type === 'insertText' && typeof e.data === 'string') {
            const dom = currentDomOffsets(el);
            if ((dom && dom.start !== dom.end) || e.data.includes('\n')) {
                e.preventDefault();
                replaceInlineRange(el, e.data, type);
            }
            return;
        }
        if (type === 'insertFromPaste' || type === 'insertFromDrop') {
            e.preventDefault();
            const dt = e.dataTransfer;
            if (dt) replaceInlineRange(el, dt.getData('text/plain') || '', type);
            return;
        }
        if ((type === 'deleteContentBackward' || type === 'deleteContentForward' || type === 'deleteByCut')) {
            const dom = currentDomOffsets(el);
            if (type === 'deleteByCut' || (dom && dom.start !== dom.end)) {
                e.preventDefault();
                replaceInlineRange(el, '', type);
            }
            return;
        }
        if (type.startsWith('format')) e.preventDefault();
    });

    el.addEventListener('paste', (e) => {
        if (e.defaultPrevented) return;
        const dt = e.clipboardData;
        if (!dt) return;
        const text = dt.getData('text/plain');
        if (!text) return;
        e.preventDefault();
        replaceInlineRange(el, text, 'insertFromPaste');
    });

    el.addEventListener('copy', (e) => {
        const dom = currentDomOffsets(el);
        if (!dom || dom.start === dom.end || !e.clipboardData) return;
        e.preventDefault();
        e.clipboardData.setData('text/plain', readInlineValue(el).slice(dom.start, dom.end));
    });
    el.addEventListener('cut', (e) => {
        const dom = currentDomOffsets(el);
        if (!dom || dom.start === dom.end) return;
        e.preventDefault();
        if (e.clipboardData) e.clipboardData.setData('text/plain', readInlineValue(el).slice(dom.start, dom.end));
        replaceInlineRange(el, '', 'deleteByCut');
    });
    return el;
}

export function configureInlineTokens(el, provider = {}) {
    const st = STATE.get(el);
    if (!st) return false;
    st.config = {
        resolveToken: typeof provider.resolveToken === 'function' ? provider.resolveToken : () => null,
        renderToken: typeof provider.renderToken === 'function' ? provider.renderToken : null,
    };
    return true;
}

/** 删除光标左/右侧紧邻的整个 token。返回被删元素或 null（普通字符交还浏览器）。 */
export function takeAdjacentToken(el, direction) {
    return tokenAt(el, direction < 0 ? -1 : 1);
}
