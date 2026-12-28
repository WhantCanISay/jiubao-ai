// 待写回 / 变更卡 / 用户操作按钮 / 助理复制
//
// 从 ui/conversation.js 整段搬出来的（原样搬运，没有改逻辑）。

import { renderMessageAttachments, userCopyText } from '../../src/attach.js';
import { renderMessageQuotes } from '../../src/select-insert.js';
import { executeCodexActions } from '../../src/tools.js';
import {
    convScrollProgress, flushConvScrollNow, recordConvScroll, scheduleSessionSave, setConvScrollDom,
    setConvScrollSaveHook,
    setEntityPulledHook,
} from '../../src/persist.js';
import { onBgHide } from '../../src/bg-keepalive.js';
import { assistantPromptText } from '../../src/prompt.js';
import { floorMidOf, markFloorsRestored, markFloorsRetracted } from '../../src/merge-session.js';
import { OFAI, isHiddenConvMsg, toast } from '../../src/state.js';
import { redoEntry, undoLastDirect } from '../../src/undo.js';
import { 记确认账, resolveWriteConfirm } from '../../src/apply-policy.js';

/**
 * 界面上这张卡片属于哪条会话。
 *
 * 点了「应用 / 丢弃」要放行的是**这一条**会话那轮在等的确认 —— 不是"所有在等的"。
 * 预览状态下当前看到的可能是另一条会话（它甚至可能正在后台跑），所以按预览优先取。
 */
function 这条会话id() {
    if (OFAI.viewConversation && OFAI.viewConversation.id) return String(OFAI.viewConversation.id);
    return String(OFAI.currentConversationId || '');
}
import { $, escapeHtml, parseStreamingFuncCalls, parseThinkingAndBody, showConfirm, stripCodexTags } from '.././dom.js';
import { showDiffModal } from '.././diff.js';
import { addLog, failToast, setStatus } from '.././log.js';
import { renderAssistantBody } from '.././render.js';
import { perfStart, perfSnapshot, perfReset } from '../../src/perf.js';
import { iconEl, iconSvg } from '.././icons.js';
import { syncTurnClock } from '../turn-clock.js';
import { formatFoldDuration, processFoldTitle, toolCallLine, toolFoldTitle, toolGlance, toolGroupFoldTitle, workerTypeLabel } from '.././labels.js';
import { uid } from '../../src/util.js';
import {
    changesForMessage,
    paintChangesCard,
    pathFromAttrs,
    pendingWriteActions,
    syncAssistantChanges,
} from '.././changes.js';

import { isOverlayConv, pinConversation, pinOverlayConversation, wrapperFoldOpen, applyFoldOpenDom, bindConversationUi, settleToolPart, checkPendingStatus, renderingPreview, renderConversation } from './scroll.js';
import { clearFoldBody, createFoldElement, messageRoot, partElCache, partMapFor, invalidatePartEls, findFoldEl, cssEscape, isChildNode, safeInsertBefore, patchFoldElement } from './cards.js';
import { 装窗口表 } from '../vlist.js';

/** ≤ 这么多条就整表画（跟对话流那边同一个阈值，理由也一样：这么点量不值得上窗口）。 */
export const 列表窗口阈值 = 40;
const 列表窗口表 = new Map();      // 容器 → 窗口句柄
const 列表上下文 = new Map();      // 容器 → { list, readOnly }（每轮换数据，句柄不换）

export function actionAnchor(parent) {
    return parent.querySelector(':scope > .ofai-changes-wrap')
        || parent.querySelector(':scope > .ofai-changes-card')
        || parent.querySelector(':scope > .ofai-msg-actions');
}

export function findBodyEl(scope, partId) {
    const root = messageRoot(scope);
    if (!root || partId == null || partId === '') return null;
    const key = String(partId);
    const cached = partMapFor(root).body.get(key);
    if (cached && cached.parentNode) return cached;
    if (cached) partElCache.delete(root);
    return root.querySelector('.ofai-msg-body[data-part-id="' + cssEscape(key) + '"]');
}

export function findWrapperFold(scope, kind, groupId) {
    const root = messageRoot(scope);
    if (!root || !kind) return null;
    // 包装折叠的 key 唯一（process / tools:<groupId>），可以直接定点查询。
    // 注意：groupId 为空时 createWrapperFold 不写 data-group-id，此时退回不带该属性的选择器。
    if (kind === 'process') {
        return root.querySelector('.ofai-fold[data-fold-kind="process"]');
    }
    const g = String(groupId == null ? '' : groupId);
    if (g === '') {
        return root.querySelector('.ofai-fold[data-fold-kind="' + cssEscape(kind) + '"]:not([data-group-id])');
    }
    return root.querySelector('.ofai-fold[data-fold-kind="' + cssEscape(kind)
        + '"][data-group-id="' + cssEscape(g) + '"]');
}

export function createWrapperFold(kind, groupId) {
    const fold = document.createElement('div');
    fold.className = 'ofai-fold ofai-proc ofai-fold-' + kind;
    fold.dataset.foldKind = kind;
    fold.dataset.foldKey = kind === 'process' ? 'process' : ('tools:' + String(groupId || '0'));
    if (groupId != null && groupId !== '') fold.dataset.groupId = String(groupId);
    const hdr = document.createElement('div');
    hdr.className = 'ofai-fold-header';
    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.innerHTML = iconSvg('chevron-right', 12);
    const titleEl = document.createElement('span');
    titleEl.className = 'ofai-fold-title';
    hdr.appendChild(arrow);
    hdr.appendChild(titleEl);
    const body = document.createElement('div');
    body.className = 'ofai-fold-body';
    fold.appendChild(hdr);
    fold.appendChild(body);
    return fold;
}

export function ensureWrapperFold(scope, kind, groupId) {
    return findWrapperFold(scope, kind, groupId) || createWrapperFold(kind, groupId);
}

export function patchWrapperFold(fold, title, open) {
    const kind = fold.dataset.foldKind || 'process';
    fold.className = 'ofai-fold ofai-proc ofai-fold-' + kind;
    if (!fold.dataset.foldKey) {
        fold.dataset.foldKey = kind === 'process' ? 'process' : ('tools:' + String(fold.dataset.groupId || '0'));
    }
    const hdr = fold.querySelector(':scope > .ofai-fold-header');
    const titleEl = hdr && hdr.querySelector('.ofai-fold-title');
    if (titleEl && titleEl.textContent !== title) titleEl.textContent = title;
    applyFoldOpenDom(fold, open);
}

export function concludingTextIndex(parts) {
    for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].kind === 'text' && String(parts[i].text || '').trim()) return i;
    }
    return -1;
}

export function isProcessFoldPart(part) {
    return !!part && (part.kind === 'thinking' || part.kind === 'tool');
}

export function isPaintPart(part) {
    if (!part) return false;
    if (isProcessFoldPart(part)) return true;
    return part.kind === 'text' && String(part.text || '').trim();
}

export function splitAssistantLayout(parts) {
    const lastText = concludingTextIndex(parts);
    const before = [];
    const after = [];
    let body = null;
    (parts || []).forEach((p, i) => {
        if (i === lastText) {
            body = p;
            return;
        }
        if (!isPaintPart(p)) return;
        if (lastText >= 0 && i > lastText) after.push(p);
        else before.push(p);
    });
    return { before, body, after };
}

export function chunkProcessItems(items) {
    const chunks = [];
    let group = [];
    const flushGroup = () => {
        if (!group.length) return;
        const hasTool = group.some((p) => p.kind === 'tool');
        if (!hasTool || group.length === 1) {
            group.forEach((p) => chunks.push({ type: 'part', part: p }));
        } else {
            chunks.push({ type: 'tools', parts: group.slice() });
        }
        group = [];
    };
    (items || []).forEach((p) => {
        if (isProcessFoldPart(p)) {
            group.push(p);
            return;
        }
        flushGroup();
        if (isPaintPart(p)) chunks.push({ type: 'part', part: p });
    });
    flushGroup();
    return chunks;
}

export function toolsGroupTitle(parts) {
    const names = (parts || []).filter((p) => p.kind === 'tool').map((p) => p.name);
    return toolGroupFoldTitle(names);
}

export function ensurePartElement(scope, part, opts) {
    if (!part) return null;
    if (isProcessFoldPart(part)) {
        let fold = findFoldEl(scope, part.id);
        if (!fold) fold = createFoldElement(part);
        return fold;
    }
    if (part.kind === 'text' && String(part.text || '').trim()) {
        let body = findBodyEl(scope, part.id);
        if (!body) {
            body = document.createElement('div');
            body.className = 'ofai-msg-body';
            body.dataset.partId = String(part.id);
        }
        body.classList.remove('ofai-proc-text');
        return body;
    }
    return null;
}

export function paintMountedParts(scope, msg, concluding, immediate) {
    (msg.parts || []).forEach((part) => {
        if (isProcessFoldPart(part)) {
            const fold = findFoldEl(scope, part.id);
            if (fold) patchFoldElement(fold, part, msg);
            return;
        }
        if (part.kind === 'text' && String(part.text || '').trim()) {
            const bodyEl = findBodyEl(scope, part.id);
            if (!bodyEl) return;
            bodyEl.classList.remove('ofai-proc-text');
            renderAssistantBody(bodyEl, part.text, { immediate, streaming: !immediate && !!msg.draft });
        }
    });
}

export function isManagedPartEl(el) {
    if (!el || !el.classList) return false;
    if (el.classList.contains('ofai-changes-wrap')) return false;
    if (el.classList.contains('ofai-fold') || el.classList.contains('ofai-msg-body')) return true;
    return !!(el.dataset && el.dataset.partId && el.querySelector && el.querySelector(':scope > .ofai-fold-header'));
}

export function syncChildList(parent, want, anchor) {
    if (!parent) return;
    // want 用 Set 判存：原来在循环里 want.includes(el) 是 O(want.length)，
    // 工具调用多的消息会退化成 O(n²)
    const wantSet = new Set(want);
    [...parent.children].forEach((el) => {
        if (isManagedPartEl(el) && !wantSet.has(el)) el.remove();
    });
    for (let i = want.length - 1; i >= 0; i--) {
        const next = want[i + 1];
        const expectedNext = isChildNode(parent, next)
            ? next
            : (isChildNode(parent, anchor) ? anchor : null);
        safeInsertBefore(parent, want[i], expectedNext);
    }
}

export function materializeChunks(scope, chunks, msg, opts) {
    const want = [];
    (chunks || []).forEach((chunk) => {
        if (chunk.type === 'tools') {
            const gid = String(chunk.parts[0].id);
            const wrap = ensureWrapperFold(scope, 'tools', gid);
            patchWrapperFold(
                wrap,
                toolsGroupTitle(chunk.parts),
                wrapperFoldOpen(msg, 'tools:' + gid),
            );
            const wrapBody = wrap.querySelector(':scope > .ofai-fold-body');
            if (wrapBody) {
                // 外层分组（读取/工具分组）收起时，连里面的子折叠块一起清掉——收起的整棵子树
                // 都不值得留在 DOM 里。展开时让渲染器重建（下面的 patchFoldElement 也会按需补内容）。
                if (!wrapperFoldOpen(msg, 'tools:' + gid) && wrapBody.childElementCount) {
                    clearFoldBody(wrapBody);
                }
            }
            const inner = chunk.parts.map((p) => ensurePartElement(scope, p, opts)).filter(Boolean);
            syncChildList(wrapBody, inner, null);
            want.push(wrap);
            return;
        }
        const el = ensurePartElement(scope, chunk.part, opts);
        if (el) want.push(el);
    });
    return want;
}

export function syncPartFolds(parent, msg, opts) {
    // 本帧 DOM 即将变动，先丢掉上一帧的 partId->元素 映射，
    // 让随后的查找基于当前结构重建一次，避免命中已移除的旧元素。
    invalidatePartEls(parent);
    const immediate = !!(opts && opts.immediate);
    const parts = msg.parts || [];
    const paintOpts = { immediate };

    if (!parts.length) {
        const want = [];
        if (String(msg.content || '').trim()) {
            let body = parent.querySelector(':scope > .ofai-msg-body');
            if (!body) {
                body = document.createElement('div');
                body.className = 'ofai-msg-body';
            }
            renderAssistantBody(body, stripCodexTags(msg.content), { immediate, streaming: !immediate && !!msg.draft });
            want.push(body);
        }
        syncChildList(parent, want, actionAnchor(parent));
        return;
    }

    const { before, body, after } = splitAssistantLayout(parts);
    const topWant = [];
    const finished = !msg.draft;
    const beforeChunks = chunkProcessItems(before);
    const afterChunks = chunkProcessItems(after);

    if (finished && before.length) {
        const proc = ensureWrapperFold(parent, 'process', 'process');
        patchWrapperFold(proc, processFoldTitle(msg.durationMs), wrapperFoldOpen(msg, 'process'));
        const procBody = proc.querySelector(':scope > .ofai-fold-body');
        syncChildList(procBody, materializeChunks(parent, beforeChunks, msg, paintOpts), null);
        topWant.push(proc);
    } else if (before.length) {
        topWant.push(...materializeChunks(parent, beforeChunks, msg, paintOpts));
    }

    if (body) {
        const bodyEl = ensurePartElement(parent, body, paintOpts);
        if (bodyEl) {
            bodyEl.classList.remove('ofai-proc-text');
            topWant.push(bodyEl);
        }
    }

    if (after.length) {
        topWant.push(...materializeChunks(parent, afterChunks, msg, paintOpts));
    }

    syncChildList(parent, topWant, actionAnchor(parent));
    paintMountedParts(parent, msg, body, immediate);
}

export function turnStatusSignature(data) {
    if (!data) return '';
    if (data.kind === 'retry') {
        return 'retry|' + (data.retry || 0) + '/' + (data.max || 0) + '|' + (data.seconds || 0)
            + '|' + (data.active ? 1 : 0) + '|' + (data.failure ? data.failure.code : '');
    }
    return 'error|' + (data.code || '') + '|' + (data.message || '') + '|' + (data.detail ? 1 : 0);
}

/**
 * 这一轮末尾的状态行：**失败**或**正在重试**。
 *
 * 排法照着 DeepSeek harness 的 turn/error 行走：左边一个状态点、中间一句人话、右边一个小角标写
 * 错误码，技术原文折叠在"详细"里。这样同一件事在不同提供方下说法一致，用户不用去读
 * `HTTP 429: {"error":...}` 才能判断"是我配错了还是服务抽风"。
 *
 * 为什么挂在消息上而不是弹 toast：一轮结束了，结果就该留在轮次末尾（往下翻还能看到）；
 * toast 会自己消失，用户回头想确认"刚才到底为什么失败"就没得看了。
 */
export function patchTurnStatus(msgEl, msg) {
    if (!msgEl || !msg) return;
    const data = msg.retry
        ? { kind: 'retry', ...msg.retry }
        : (msg.error ? { kind: 'error', ...msg.error } : null);
    let el = msgEl.querySelector(':scope > .ofai-turn-status');
    if (!data) {
        if (el) el.remove();
        return;
    }
    const sig = turnStatusSignature(data);
    const actions = msgEl.querySelector(':scope > .ofai-msg-actions');
    if (el && el.dataset.sig === sig) {
        // 内容没变，只把位置摆正（操作按钮是后来才挂上的，否则会排到状态行前面去）。
        if (actions && el.nextElementSibling !== actions) msgEl.insertBefore(el, actions);
        return;
    }
    if (!el) {
        el = document.createElement('div');
        msgEl.insertBefore(el, actions || null);
    }
    el.dataset.sig = sig;
    el.className = 'ofai-turn-status ofai-turn-' + data.kind + (data.kind === 'retry' ? ' ofai-turn-live' : '');
    el.setAttribute('role', 'status');
    el.replaceChildren();

    const dot = document.createElement('span');
    dot.className = 'ofai-turn-dot';
    el.appendChild(dot);

    const copy = document.createElement('div');
    copy.className = 'ofai-turn-copy';
    const title = document.createElement('span');
    title.className = 'ofai-turn-title';
    const message = document.createElement('span');
    message.className = 'ofai-turn-message';

    if (data.kind === 'error') {
        title.textContent = data.title || '本轮运行失败';
        message.textContent = data.message || '未能完成本轮运行。';
        copy.appendChild(title);
        copy.appendChild(message);
        if (data.detail) {
            const det = document.createElement('details');
            det.className = 'ofai-turn-detail';
            const sum = document.createElement('summary');
            sum.textContent = '详情';
            const pre = document.createElement('pre');
            pre.textContent = String(data.detail).slice(0, 1500);
            det.appendChild(sum);
            det.appendChild(pre);
            copy.appendChild(det);
        }
    } else {
        title.textContent = data.active ? '正在重试模型请求' : '等待重试模型请求';
        const left = data.seconds > 0 ? (' · ' + data.seconds + ' 秒后重试') : '';
        message.textContent = '（' + (data.retry || 1) + '/' + (data.max || '∞') + '）' + left;
        copy.appendChild(title);
        copy.appendChild(message);
        if (data.failure) {
            const det = document.createElement('details');
            det.className = 'ofai-turn-detail';
            const sum = document.createElement('summary');
            sum.textContent = '失败原因';
            const pre = document.createElement('pre');
            pre.textContent = (data.failure.code ? data.failure.code + ' · ' : '') + (data.failure.message || '');
            det.appendChild(sum);
            det.appendChild(pre);
            copy.appendChild(det);
        }
    }
    el.appendChild(copy);

    if (data.kind === 'error' && data.code) {
        const code = document.createElement('code');
        code.className = 'ofai-turn-code';
        code.textContent = data.code;
        el.appendChild(code);
    }
}

function renderAssistantMessage(msgEl, msg, idx, opts) {
    const reset = !opts || opts.reset !== false;
    const readOnly = !!(opts && opts.readOnly);
    // 终态到达时 reset 仍是 false（复用现有气泡），但这一次必须同步铺完，不能继续走流式节流。
    const paintImmediate = reset || !!(opts && opts.immediate);
    if (reset) {
        [...msgEl.querySelectorAll(':scope > .ofai-fold, :scope > .ofai-msg-body, :scope > .ofai-msg-role, :scope > .ofai-msg-bubble, :scope > .ofai-changes-wrap, :scope > .ofai-changes-card, :scope > .ofai-edit-separator, :scope > .ofai-codex-block, :scope > .ofai-msg-actions, :scope > .ofai-header-btn, :scope > .ofai-turn-status')].forEach((el) => el.remove());
    }

    if (Array.isArray(msg.parts) && msg.parts.length) {
        syncPartFolds(msgEl, msg, { immediate: paintImmediate });
        renderChangesCard(msgEl, msg, idx, { readOnly });
        ensureAssistantCopy(msgEl, msg);
        patchTurnStatus(msgEl, msg);
        return;
    }

    if (!reset) {
        [...msgEl.querySelectorAll(':scope > .ofai-fold, :scope > .ofai-msg-body')].forEach((el) => el.remove());
    }

    if (msg.isThinking) {
        const think = { kind: 'thinking', id: 'legacy-think', text: stripCodexTags(msg.content), open: false };
        let fold = findFoldEl(msgEl, think.id);
        if (!fold) fold = createFoldElement(think);
        patchFoldElement(fold, think, msg);
        msgEl.appendChild(fold);
    } else {
        const textPart = stripCodexTags(msg.content);
        if (textPart) {
            let body = msgEl.querySelector(':scope > .ofai-msg-body');
            if (!body) {
                body = document.createElement('div');
                body.className = 'ofai-msg-body';
                msgEl.appendChild(body);
            }
            renderAssistantBody(body, textPart, { immediate: paintImmediate, streaming: !paintImmediate && !!msg.draft });
        }
    }

    ensureAssistantCopy(msgEl, msg);
    renderChangesCard(msgEl, msg, idx, { readOnly });
    patchTurnStatus(msgEl, msg);
}

export { renderAssistantMessage };

export function renderUserBubble(msgEl, msg, opts = {}) {
    const roleEl = document.createElement('div');
    roleEl.className = 'ofai-msg-role';
    roleEl.textContent = msg.kind === 'parent_prompt' ? '任务' : '你';
    const bubbleEl = document.createElement('div');
    bubbleEl.className = 'ofai-msg-bubble';
    if (msg.content) bubbleEl.textContent = msg.content;
    if (Array.isArray(msg.attachments) && msg.attachments.length) {
        renderMessageAttachments(bubbleEl, msg.attachments);
    }
    // 发出去的那条消息也把引用块列出来（只读）：正文里只有 ［引用N］，
    // 用户想知道"那个 N 到底是哪段"点开卡片就能看全文。
    if (Array.isArray(msg.quotes) && msg.quotes.length) {
        renderMessageQuotes(bubbleEl, msg.quotes);
    }
    if (!msg.content && !(msg.attachments && msg.attachments.length) && !(msg.quotes && msg.quotes.length)) bubbleEl.textContent = '';
    msgEl.appendChild(roleEl);
    msgEl.appendChild(bubbleEl);
    if (opts.readOnly) {
        const actions = document.createElement('div');
        actions.className = 'ofai-msg-actions';
        actions.appendChild(makeCopyBtn(msg));
        msgEl.appendChild(actions);
        return;
    }
    const actions = renderUserActions(msg, opts.idx, opts.isTruncated);
    if (actions) msgEl.appendChild(actions);   // 只读预览下没有操作按钮可放
}

export function renderMessageList(container, history, opts = {}) {
    if (!container) return;
    bindConversationUi(container);
    const readOnly = opts.readOnly !== false;
    const pin = !!opts.pin;
    /* ⚠️ 号要留**原始下标**：`data-ofai-idx` 是别处（高亮/跳转/操作按钮）回查原数组用的，
     * 过滤掉隐藏消息以后位置会错位，所以这里记成 { m, i } 而不是直接存消息。 */
    const items = [];
    (history || []).forEach((msg, i) => {
        if (!msg || isHiddenConvMsg(msg)) return;
        items.push({ m: msg, i });
    });
    const 收尾 = () => {
        if (pin && isOverlayConv(container)) pinOverlayConversation();
        else if (pin) pinConversation();
    };

    if (items.length <= 列表窗口阈值) {
        container.innerHTML = '';
        for (const it of items) container.appendChild(建消息行(it.m, it.i, readOnly));
        收尾();
        return;
    }

    /* ── 窗口化（见 ui/vlist.js）────────────────────────────────────────────
     * 这里以前是"有多少条就画多少条"：子 Agent 跑一轮就是几十上百条消息、
     * 每条还带折叠卡和工具卡，几千个节点常驻。而这些浮层任何时刻只看得到七八条。
     * 现在按窗口画（视口 + 过扫），没画的高度交给上下垫片。
     * ⚠️ 上下文要**可变**：同一块浮层会被不同 worker 复用（换人重画），
     * 窗口句柄只建一次，数据每轮换 —— 所以窗口的回调全部读 `ctx`，不闭包捕获 items。 */
    let ctx = 列表上下文.get(container);
    if (!ctx) {
        ctx = { items: [], readOnly: true };
        列表上下文.set(container, ctx);
    }
    ctx.items = items;
    ctx.readOnly = readOnly;

    let 窗 = 列表窗口表.get(container);
    if (!窗) {
        窗 = 装窗口表({
            容器: container,
            行数: () => ctx.items.length,
            行键: (k) => {
                const it = ctx.items[k];
                if (!it) return 'e:' + k;
                const 正文长 = String(it.m.content || '').length;
                const 段数 = Array.isArray(it.m.parts) ? it.m.parts.length : 0;
                return k + ':' + (it.m.mid || it.m.id || '') + ':' + 正文长 + ':' + 段数;
            },
            // 估高按「段」累加，而不是「整条字数 ÷ 34」：
            // 原来那套把工具卡、代码块、diff 全折成字数，一条 3000 字的工具消息会被估成
            // 2000px，实际收起只有 44px —— 垫片虚高，视口下方就出现一大片空白
            // （用户实测截图就是这种空洞）。这里逐段算，收起的段只算 header。
            估行高: (k) => {
                const it = ctx.items[k];
                if (!it) return 90;
                const m = it.m || {};
                const 宽 = Math.max(200, Number(container.clientWidth) || 360);
                const 每行字 = Math.max(16, Math.round(宽 / 11));   // 汉字约 11px 宽
                const 行高 = 24;
                const 段 = Array.isArray(m.parts) ? m.parts : null;
                if (!段 || !段.length) {
                    const n = String(m.content || '').length;
                    if (!n) return 90;
                    return Math.round(34 + Math.max(1, Math.ceil(n / 每行字)) * 行高);
                }
                let h = 34;                                   // 气泡留白 + 角色名
                for (const p of 段) {
                    const txt = String((p && p.text) || '');
                    const 收起 = !!(p && (p.collapsed === true || p.folded === true));
                    if (收起 || !txt) { h += 44; continue; }   // 折叠卡：只露 header
                    const 代码 = (txt.match(/`/g) || []).length >= 2;
                    if (代码) { h += 44 + Math.max(2, txt.split('\n').length) * 19; continue; }
                    h += 44 + Math.max(1, Math.ceil(txt.length / 每行字)) * 行高;
                }
                return Math.round(h);
            },
            过扫: 10,
            小表阈值: 列表窗口阈值,
            铺: (可见) => {
                for (const el of [...container.children]) {
                    if (el.classList && el.classList.contains('ofai-msg')) el.remove();
                }
                const frag = document.createDocumentFragment();
                for (let k = 可见[0]; k < 可见[1]; k++) {
                    const it = ctx.items[k];
                    if (!it) continue;
                    const el = 建消息行(it.m, it.i, ctx.readOnly);
                    el.dataset.vlistI = String(k);
                    frag.appendChild(el);
                }
                container.appendChild(frag);
            },
        });
        列表窗口表.set(container, 窗);
        try { container._ofaiWin = 窗; } catch { /* ignore */ }
    }
    窗.重置();                      // 换了一批消息：行高缓存不能沿用上一次的
    窗.刷新({ 保留进度: false });
    try { container.dataset.ofaiVirt = JSON.stringify(窗.明细()); } catch { /* ignore */ }
    收尾();
}

/** 一条消息 → 一个 `.ofai-msg` 行（整表画和窗口画共用，保证两条路长得一模一样）。 */
function 建消息行(msg, idx, readOnly) {
    const msgEl = document.createElement('div');
    msgEl.className = 'ofai-msg ofai-msg-' + (msg.role || 'assistant');
    msgEl.dataset.ofaiIdx = String(idx);
    if (msg.draft) msgEl.dataset.draft = '1';
    if (msg.role === 'assistant') {
        renderAssistantMessage(msgEl, msg, idx, { reset: true, readOnly });
    } else {
        renderUserBubble(msgEl, msg, { idx, readOnly: true });
    }
    return msgEl;
}

/**
 * 复制纯文字并返回真实结果。图标成功反馈只认真实结果：
 * execCommand 失败会 return false（以前被忽略、照样 toast 成功），异步剪贴板失败也必须等 Promise。
 */
export async function copyMessageText(content) {
    const text = String(content || '');
    if (!text) { toast('error', '复制失败'); return false; }
    let ok = false;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;opacity:0;';
    document.body.appendChild(ta);
    try {
        ta.select();
        ta.setSelectionRange(0, text.length);
        ok = !!document.execCommand('copy');
    } catch { ok = false; }
    try { ta.remove(); } catch { /* 已移除 */ }
    if (!ok && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
    }
    if (ok) toast('success', '已复制'); else toast('error', '复制失败');
    return ok;
}

export function makeCopyBtn(msg) {
    const copyBtn = document.createElement('button');
    copyBtn.className = 'ofai-msg-action-btn ofai-copy-btn';
    // 图标 + title：消息底下那排动作只占 16px，不跟正文抢行宽
    const 复制提示 = '复制这条内容（连图片一起）';
    const 反馈时长 = 1500;
    let 反馈计时 = 0;
    let 点击序号 = 0;
    const 还原复制图标 = () => {
        clearTimeout(反馈计时);
        反馈计时 = 0;
        copyBtn.innerHTML = iconSvg('copy', 14);
        copyBtn.title = 复制提示;
        copyBtn.removeAttribute('aria-label');
        copyBtn.classList.remove('ofai-copy-ok');
    };
    const 显示已复制 = () => {
        clearTimeout(反馈计时);
        copyBtn.innerHTML = iconSvg('check', 14);
        copyBtn.title = '已复制';
        copyBtn.setAttribute('aria-label', '已复制');
        copyBtn.classList.add('ofai-copy-ok');
        // 连续复制从最后一次成功重新计时；按钮若被重画/卸载，旧节点计时自然失效。
        反馈计时 = setTimeout(还原复制图标, 反馈时长);
    };
    还原复制图标();
    /* 图片要在点击那一刻就位：`execCommand('copy')` 必须在用户手势里跑，而"读工作区 → base64"
     * 是异步的。所以按下鼠标（pointerdown，比 click 早一拍）就开始预读，点击时多半已经好了。
     * 万一还没好，就在点击里 await —— 同一轮激活里的短等待 Chromium 仍然允许复制。 */
    let 预热 = null;
    const 开始预热 = () => {
        if (预热) return;
        try {
            预热 = import('../../src/attach.js').then((m) => m.readCopyImages(msg)).catch(() => []);
        } catch { 预热 = Promise.resolve([]); }
    };
    copyBtn.onpointerdown = 开始预热;
    copyBtn.onmouseenter = 开始预热;
    copyBtn.onclick = async () => {
        const 本次 = ++点击序号;
        // 已有对号时再次点击：先别让旧计时在异步复制途中切回图标，也不让旧尝试覆盖新结果。
        clearTimeout(反馈计时);
        const 收尾 = (ok) => {
            if (本次 !== 点击序号) return;
            if (ok) 显示已复制(); else 还原复制图标();
        };
        const text = msg.role === 'assistant'
            ? ((msg.parts || []).filter((p) => p.kind === 'text').map((p) => p.text).join('\n\n').trim() || msg.content || '')
            : userCopyText(msg);
        try {
            const m = await import('../../src/attach.js');
            let 图们 = [];
            try {
                const 有图 = m.copyableImages(msg).length > 0;
                if (有图) {
                    开始预热();
                    图们 = await (预热 || m.readCopyImages(msg));
                }
            } catch { 图们 = []; }
            if (!图们.length) {
                // 没图（或图读不出来）：走纯文字复制，同样以真实成功结果点亮对号。
                收尾(await copyMessageText(text));
                return;
            }
            try {
                const r = await m.copyTextAndImages(text, 图们);
                if (r && r.ok) toast('success', '已复制（文字 + ' + 图们.length + ' 张图）');
                else toast('error', '复制失败');
                try { globalThis.__ofaiLastCopy = r; } catch { /* 只给测试台看 */ }
                收尾(!!(r && r.ok));
            } catch {
                收尾(await copyMessageText(text));
            }
        } catch {
            toast('error', '复制失败');
            收尾(false);
        }
    };
    return copyBtn;
}

export function lastVisibleAssistant() {
    for (let i = (OFAI.convHistory || []).length - 1; i >= 0; i--) {
        const m = OFAI.convHistory[i];
        if (m && m.role === 'assistant' && m.kind !== 'subagent_card' && m.kind !== 'worker_followup' && !m.hidden) return m;
    }
    return null;
}

export function ensureAssistantCopy(parent, msg) {
    let actions = parent.querySelector(':scope > .ofai-msg-actions');
    if (!actions) {
        actions = document.createElement('div');
        actions.className = 'ofai-msg-actions';
        actions.appendChild(makeCopyBtn(msg));
    }
    const canContinue = !renderingPreview && !OFAI.isGenerating && lastVisibleAssistant() === msg && !msg.draft;
    let contBtn = actions.querySelector('.ofai-continue-btn');
    if (canContinue) {
        if (!contBtn) {
            contBtn = document.createElement('button');
            contBtn.className = 'ofai-msg-action-btn ofai-continue-btn';
            contBtn.innerHTML =
        '<svg class="ofai-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
        + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" width="14" height="14">'
        + '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />'
        + '<path d="M3 3v5h5" /></svg>';
    contBtn.title = '继续这条被中断的回复';
            contBtn.title = '继续上一条消息';
            contBtn.onclick = () => {
                import('../../src/generate.js').then((m) => m.sendMessage(true)).catch((e) => addLog('继续失败', e.message));
            };
            actions.insertBefore(contBtn, actions.firstChild);
        }
    } else if (contBtn) {
        contBtn.remove();
    }
    // 只在仍干活的草稿上保留任务用时，紧挨复制按钮；收口(draft变false)立即摘掉，
    // 完成时长只由过程折叠展示，避免同一处出现两遍。worker 浮层走同一渲染也一并生效。
    syncTurnClock(actions, msg);
    const card = parent.querySelector(':scope > .ofai-changes-wrap')
        || parent.querySelector(':scope > .ofai-changes-card');
    if (card) {
        if (actions.parentNode !== parent || card.nextSibling !== actions) {
            if (card.nextSibling) parent.insertBefore(actions, card.nextSibling);
            else parent.appendChild(actions);
        }
        return;
    }
    parent.appendChild(actions);
}

export function liveMessage(msg, idx) {
    if (idx >= 0 && OFAI.convHistory[idx] === msg) return msg;
    const hit = OFAI.convHistory.find((m) => m === msg);
    if (hit) return hit;
    for (const w of OFAI.workers || []) {
        if ((w.convHistory || []).includes(msg)) return msg;
    }
    return msg;
}

export const PENDING_VERDICT = { success: 'success', failed: 'failed', discarded: 'discarded' };

export function targetKeyOf(target) {
    return String(target || '').replace(/\\/g, '/').trim();
}

/**
 * 应用 / 丢弃后回写工具块状态。
 * 工具块的状态只在结果回来时写过一次（settleToolPart → pending），
 * 之后只更新 msg.actions 的话，那行「写入 … 待确认」会永远留着。
 *
 * 注意：**必须连 part.result 一起改**。给模型看的文本走的是
 * prompt.js 的 toolPartResultText(part)（以及 generate.js 的 toolResultForModel），
 * 那两个函数读 part.error / part.pending，然后读 **part.result** —— 它们**不看 part.status**。
 * 只把 pending 置 false 的话，下一回合会把 part.result 里存的「待应用…本次写入已挂起、
 * 对话已暂停，等用户决定应用还是丢弃」当成工具返回值再陈述一遍，
 * 而这时写入其实已经应用（或已经丢弃）—— 已经发生的事被说成还没发生。
 */
export function settlePendingParts(msg, verdictByPath, reasonByPath = null) {
    if (!msg || !verdictByPath || !verdictByPath.size) return false;
    let touched = false;
    (msg.parts || []).forEach((part) => {
        if (!part || part.kind !== 'tool' || part.status !== 'pending') return;
        const key = targetKeyOf(pathFromAttrs(part.args) || part.args?.path || part.args?.target);
        const verdict = key ? verdictByPath.get(key) : null;
        if (!verdict || !PENDING_VERDICT[verdict]) return;
        part.status = verdict;
        part.pending = false;
        part.streaming = false;
        if (verdict === 'failed') {
            part.error = (reasonByPath && key && reasonByPath.get(key)) || part.error || '应用改动失败。重试，或点击「详情」查看原因。';
        }
        // 把工具结果原文换成"实际发生了什么"。判据是通用的：只要原先那段文本带着
        // "挂起/待应用/等用户决定"这类未完成说法，就整段替换，不留下与事实相反的旧文本。
        if (verdict === 'success' || verdict === 'discarded') {
            const old = String(part.result || '');
            if (/挂起|待应用|等用户决定/.test(old)) {
                const where = key || part.args?.path || part.args?.target || '（未记录）';
                part.result = verdict === 'success'
                    ? '已应用写入。目标：' + where + '。'
                    : '已丢弃写入。目标：' + where + '。';
            }
        }
        touched = true;
    });
    return touched;
}

export function verdictsFromActions(actions, fallback = null, reasons = null) {
    const map = new Map();
    (actions || []).forEach((a) => {
        const key = targetKeyOf(pathFromAttrs(a.attrs) || a.attrs?.path || a.attrs?.target);
        if (!key) return;
        const verdict = fallback || (a.applied ? 'success' : (a.failed ? 'failed' : 'pending'));
        map.set(key, verdict);
        const why = a && a.error ? String(a.error) : '';
        if (reasons && why) reasons.set(key, why);
    });
    return map;
}

export async function applyPendingWrites(msg, idx, applyBtn) {
    const live = liveMessage(msg, idx);
    const pending = pendingWriteActions(live);
    记确认账('ui-apply-点了', { 会话: String(这条会话id() || ''), 待办: pending.length, idx });
    if (!pending.length) {
        // 卡片还画着「待应用」但 actions 里已经没有记录（会话恢复 / 记录丢失）：
        // 别静默什么都不做，否则看起来就是「点了应用和没点一样」。
        if (changesForMessage(live).some((c) => c.pending)) {
            renderConversation();
            toast('warning', '写入参数已丢失，无法应用。请让酒保重新发起写入，再点击「应用」。');
        }
        return;
    }
    if (applyBtn) {
        applyBtn.disabled = true;
        applyBtn.textContent = '应用中…';
    }
    const undoBefore = OFAI.undoStack.length;
    let r = [];
    try {
        r = await executeCodexActions(pending);
    } catch (e) {
        addLog('应用写入失败', (e && e.message) || e);
        if (applyBtn) {
            applyBtn.disabled = false;
            applyBtn.textContent = '应用';
        }
        failToast('应用改动失败。重试，或点击「详情」查看原因。', e);
        return;
    }
    const reasons = new Map();
    pending.forEach((a, i) => {
        if (r[i]) {
            a.applied = r[i].status === 'applied';
            a.failed = r[i].status === 'failed';
            a.pending = !a.applied && !a.failed;
            if (a.failed && r[i].error) a.error = String(r[i].error);
        } else {
            a.applied = true;
            a.pending = false;
        }
    });
    settlePendingParts(live, verdictsFromActions(pending, null, reasons), reasons);

    live.undoCount = (live.undoCount || 0) + (OFAI.undoStack.length - undoBefore);
    syncAssistantChanges(live, { actions: live.actions, undoFromIndex: live.undoFromIndex });
    记确认账('ui-apply-落地', { 会话: String(这条会话id() || ''), 条数: pending.length });
    resolveWriteConfirm('apply', 这条会话id());
    renderConversation();
    checkPendingStatus();
    scheduleSessionSave();
    const failedAction = pending.find((a) => a.failed);
    if (failedAction) {
        failToast('应用改动失败', failedAction.error || '这条改动未能应用');
    }
    import('../agent-panel.js').then((m) => m.renderAgentPanel?.()).catch(() => {});
    import('../../src/generate.js').then((m) => m.drainFollowupQueue?.()).catch(() => {});
}

export function discardPendingWrites(msg, idx) {
    const live = liveMessage(msg, idx);
    const discarding = pendingWriteActions(live);
    discarding.forEach((a) => {
        a.failed = true;
        a.pending = false;
    });
    if (Array.isArray(live.changes)) {
        live.changes = live.changes.filter((c) => !c.pending);
    }
    settlePendingParts(live, verdictsFromActions(discarding, 'discarded'));
    resolveWriteConfirm('discard', 这条会话id());
    renderConversation();
    checkPendingStatus();
    scheduleSessionSave();
    import('../agent-panel.js').then((m) => m.renderAgentPanel?.()).catch(() => {});
    import('../../src/generate.js').then((m) => m.drainFollowupQueue?.()).catch(() => {});
}

export function renderChangesCard(parent, msg, idx, opts = {}) {
    [...parent.querySelectorAll(':scope > .ofai-edit-separator, :scope > .ofai-codex-block, :scope > .ofai-header-btn')].forEach((el) => el.remove());
    const changes = changesForMessage(msg);
    let card = parent.querySelector(':scope > .ofai-changes-wrap')
        || parent.querySelector(':scope > .ofai-changes-card');
    // AI 还在输出：不画改动清单，等 finalizeAssistantMessage 清掉 draft 后再随终态重画一起出现。
    // 正在等用户确认的写入例外（卡片里有「应用 / 丢弃」，不能藏）。
    if (msg.draft === true && pendingWriteActions(msg).length === 0) {
        if (card) card.remove();
        return;
    }
    if (!changes.length) {
        if (card) card.remove();
        return;
    }
    if (!card) {
        card = document.createElement('div');
        card.className = 'ofai-fold ofai-proc ofai-changes-wrap';
    }
    paintChangesCard(card, msg, {
        readOnly: !!opts.readOnly,
        onShowDiff: (ch) => showDiffModal(ch, changes),
        onApply: (btn) => applyPendingWrites(msg, idx, btn),
        onDiscard: () => discardPendingWrites(msg, idx),
    });
    const actionsEl = parent.querySelector(':scope > .ofai-msg-actions');
    safeInsertBefore(parent, card, actionsEl || null);
}

export function renderUserActions(msg, idx, isTruncated) {
    if (renderingPreview) return null;   // 只读预览：撤回/重做的回调会落到正在跑的那份会话上
    const msgActions = document.createElement('div');
    msgActions.className = 'ofai-msg-actions';
    const isTruncationStart = OFAI.truncationIndex >= 0 && idx === OFAI.truncationIndex;

    // 只有本机确实握着待重做的轮次时才给按钮：撤回线可能是从别处同步过来的墓碑挡出来的，
    // 那种情况下没有可恢复的内容，点了也没反应。
    if (isTruncationStart && (OFAI.truncatedRounds || []).length) {
        const redoBtn = document.createElement('button');
        redoBtn.className = 'ofai-msg-action-btn ofai-redo-btn';
        redoBtn.replaceChildren(iconEl('rotate-ccw', 12), document.createTextNode('重做'));
        redoBtn.onclick = () => {
            const rounds = OFAI.truncatedRounds || [];
            if (!rounds.length) return;
            showConfirm('确定重做' + (rounds.length > 1 ? '这一轮' : '最后一轮') + '？这将恢复截断线下方第一轮的编辑操作。', async () => {
                const round = rounds[0];
                for (const entry of round.entries) {
                    try { await redoEntry(entry); } catch (e) { addLog('重做恢复失败', e.message); }
                }
                for (let i = round.entries.length - 1; i >= 0; i--) OFAI.undoStack.push(round.entries[i]);
                rounds.shift();
                OFAI.truncationIndex += round.msgCount;
                if (!rounds.length) OFAI.truncationIndex = -1;
                // 这几层恢复了：把墓碑上的"撤回"改成"恢复"，免得同步后又被别的设备按撤回挡掉。
                OFAI.retractState = markFloorsRestored(OFAI.retractState, round.mids || []);
                renderConversation();
                scheduleSessionSave();
            });
        };
        msgActions.appendChild(redoBtn);
    } else if (!isTruncated) {
        const undoBtn = document.createElement('button');
        undoBtn.className = 'ofai-msg-action-btn ofai-undo-btn';
        undoBtn.replaceChildren(iconEl('scissors', 12), document.createTextNode('撤回'));
        undoBtn.onclick = () => {
            const count = OFAI.convHistory.length - idx;
            showConfirm('确定撤回这条消息及之后的 ' + (count - 1) + ' 条消息？\\n已执行的编辑操作也会撤销。', async () => {
                const roundsReverse = [];
                let curEntries = [];
                let curMids = [];
                let curMsgCount = 0;
                for (let ui = OFAI.convHistory.length - 1; ui >= idx; ui--) {
                    const m = OFAI.convHistory[ui];
                    curMsgCount++;
                    curMids.push(floorMidOf(m, ui));
                    const uc = m.undoCount || 0;
                    for (let uj = 0; uj < uc; uj++) {
                        if (OFAI.undoStack.length) curEntries.push(OFAI.undoStack.pop());
                    }
                    if (m.role === 'user' && curMsgCount > 0) {
                        curEntries.reverse();
                        if (curEntries.length || curMsgCount) {
                            roundsReverse.push({ entries: curEntries, msgCount: curMsgCount, mids: curMids.slice().reverse() });
                        }
                        curEntries = [];
                        curMids = [];
                        curMsgCount = 0;
                    }
                }
                if (curEntries.length) {
                    curEntries.reverse();
                    roundsReverse.push({ entries: curEntries, msgCount: curMsgCount, mids: curMids.slice().reverse() });
                }
                const rounds = roundsReverse.reverse();
                for (let ri = rounds.length - 1; ri >= 0; ri--) {
                    for (let ei = rounds[ri].entries.length - 1; ei >= 0; ei--) {
                        try { await undoLastDirect(rounds[ri].entries[ei]); } catch (e) { addLog('撤回消息时撤销编辑失败', e.message); }
                    }
                }
                OFAI.truncatedRounds = rounds;
                OFAI.truncationIndex = idx;
                // 留墓碑：这几层被撤回了。下次同步时对端旧副本里的同一批楼层不会再被合并回来。
                OFAI.retractState = markFloorsRetracted(OFAI.retractState, rounds.flatMap((r) => r.mids || []));
                renderConversation();
                scheduleSessionSave();
            });
        };
        msgActions.appendChild(undoBtn);
    }

    const copyBtn = makeCopyBtn(msg);
    msgActions.appendChild(copyBtn);
    return msgActions;
}
