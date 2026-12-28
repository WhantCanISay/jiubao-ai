// 子 Agent 卡片正文 / 工具详情参数 / 折叠与标签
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
import { compactionView } from '../../src/compact-surface.js';
import { OFAI, isHiddenConvMsg, toast } from '../../src/state.js';
import { redoEntry, undoLastDirect } from '../../src/undo.js';
import { resolveWriteConfirm } from '../../src/apply-policy.js';
import { $, escapeHtml, parseStreamingFuncCalls, parseThinkingAndBody, showConfirm, stripCodexTags } from '.././dom.js';
import { miniDiffText, renderDiffInto, showDiffModal } from '.././diff.js';
import { addLog, failToast, setStatus } from '.././log.js';
import { renderAssistantBody } from '.././render.js';
import { perfStart, perfSnapshot, perfReset } from '../../src/perf.js';
import { iconEl, iconSvg } from '.././icons.js';
import { formatFoldDuration, processFoldTitle, toolCallLine, toolDisplayName, toolFoldTitle, toolGlance, toolGroupFoldTitle, toolRunningTitle, workerTypeLabel } from '.././labels.js';
import { uid } from '../../src/util.js';
import { SUBAGENT_NOTICE_KIND, subagentNoticeCopy } from '../../src/subagent-notice.js';
import {
    changesForMessage,
    paintChangesCard,
    pathFromAttrs,
    pendingWriteActions,
    syncAssistantChanges,
} from '.././changes.js';

import { ST, RESULT_PREVIEW, convStickToBottom, overlayStickToBottom, restoreConversationScroll, requestConvScrollRestore, isUnboundedFoldBody, pauseConvFollowFor, pinConversation, pinOverlayConversation, maybeScrollConversation, isPartOpen, isOverlayConv, viewportIntentEpoch, bindConversationUi, renderWelcome, renderAgentBar, renderingPreview, snapCache, msgSigOf, renderMsgSnapshot, resetSnapCache, scopeSeq, removeRenderedMessage, isTruncatedIdx, collectRenderedMessageEls, syncTruncationLine } from './scroll.js';
import { paintMountedParts, renderAssistantMessage, renderUserBubble } from './pending.js';
import { 装窗口表 } from '../vlist.js';

/* ── 对话流窗口化 ─────────────────────────────────────────────────────────
 * 以前这里是"整条对话全量渲染 + 复用"：300 条消息 = 4294 个节点常驻、一轮重画 23ms、
 * 首画 396ms，而且这些节点会跟着页面一起进样式失效集（那 245 条 `:has()` 每次复查
 * 连带约 1022 个元素、30~43ms 的那笔账就记在它们头上）。
 *
 * 现在只画"视口 + 上下各 4 条"，其余的高度交给两块垫片（见 ui/vlist.js）。
 * 三条必须守住的东西：
 *   ① 正在流式的最后一条永远要画 —— 它一定会落在窗口里（窗口跟着视口走，而流式时视口钉在底）；
 *   ② 用户在选中文字（跨消息拖选）时窗口不许动 —— 否则选到一半内容被换掉，选区就散了；
 *   ③ 消息高度是变量（一条可以是 60px，也可以是一条带 iframe 的 900px），所以行高只能
 *      "画出来再记住"：没画过的按正文长度估，画过的按实测。
 */
const 对话窗口表 = new WeakMap();     // conv 元素 → 窗口句柄
const 窗口阈值 = 40;                  // ≤ 40 条就整表画（这么点量不值得上窗口）
let 当前铺窗 = null;                  // 每轮渲染时重绑：窗口句柄只建一次，铺法每轮换
let 填充代 = 0;                       // 正文填充链的代次：新一轮画窗一进来，旧的填充链就作废

/** 没画过的消息按正文长度估个高：中文约 34 字一行、行高 24，再留 24 的边距。 */
function 估消息高(i) {
    const m = OFAI.convHistory && OFAI.convHistory[i];
    if (!m) return 120;
    const 正文 = String(m.content || '');
    const 字数 = 正文.length || (Array.isArray(m.parts) ? m.parts.reduce((s, p) => s + String((p && p.text) || '').length, 0) : 0);
    if (!字数) return 90;
    return Math.round(30 + Math.ceil(字数 / 34) * 24);
}

/** 高度缓存的键：内容一变键就变 → 旧高度自然作废。 */
function 消息键(i) {
    const m = OFAI.convHistory && OFAI.convHistory[i];
    if (!m) return 'e:' + i;
    const 正文长 = String(m.content || '').length;
    const 段数 = Array.isArray(m.parts) ? m.parts.length : 0;
    return i + ':' + (m.mid || '') + ':' + 正文长 + ':' + 段数;
}

/** 有没有"正在拖选"：用户在用鼠标/手指选字时窗口不许动。 */
function 正在选字(conv) {
    try {
        const sel = window.getSelection && window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
        const r = sel.getRangeAt(0);
        const 节点 = r.commonAncestorContainer;
        const el = 节点 && 节点.nodeType === 1 ? 节点 : (节点 && 节点.parentElement);
        return !!(el && conv.contains(el));
    } catch { return false; }
}

function 取对话窗口(conv) {
    let 窗 = 对话窗口表.get(conv);
    if (窗) return 窗;
    窗 = 装窗口表({
        容器: conv,
        行数: () => (OFAI.convHistory ? OFAI.convHistory.length : 0),
        行键: 消息键,
        估行高: 估消息高,
        过扫: 4,
        小表阈值: 窗口阈值,
        铺: (可见) => { if (当前铺窗) 当前铺窗(可见); },
    });
    窗口表设(conv, 窗);
    return 窗;
}

function 窗口表设(conv, 窗) {
    对话窗口表.set(conv, 窗);
    // 也挂到节点上：scroll.js 那边（流式就地刷新）判断"这条消息现在画没画"要用，
    // 但它不能反过来 import cards.js（会成环），所以走这个属性。
    try { conv._ofaiWin = 窗; } catch { /* ignore */ }
    try {
        const 明 = 窗.明细();
        conv.dataset.ofaiVirt = JSON.stringify(明);
    } catch { /* ignore */ }
}

// ── 子 Agent 卡片正文 ─────────────────────────────────────────────────
//
// 以前这里是一句 `textContent = payload`：跑挂的时候整页 HTML 错误页会原样铺进卡片，
// 三张卡就刷满一屏（用户 2026-11-29 截图）。DSH 的子代理结果卡是"一行结论 + 需要时再展开"，
// 这里按同一套来：先给能一眼看懂的那一行，原始返回折叠在后面，超过 20 KB 只报还剩多少。
export const AGENT_LEAD_MAX = 300;
export const AGENT_RAW_KEEP = 20000;

/** 这段文本是不是一坨 HTML（网关/Cloudflare 错误页）。 */
export function looksLikeHtmlDump(s) {
    const head = String(s || '').slice(0, 2000);
    return /^\s*(<!doctype|<html|<\?xml)/i.test(head) || /<html[\s>]/i.test(head);
}

/** 从 HTML 错误页里提炼一句话（别把整页贴出来）。 */
export function htmlDumpSummary(s) {
    const raw = String(s || '');
    const head = raw.slice(0, 4000);
    const m = /<title[^>]*>([\s\S]{0,160}?)<\/title>/i.exec(head);
    const title = m ? String(m[1]).replace(/\s+/g, ' ').trim() : '';
    const who = /cloudflare/i.test(head) ? 'Cloudflare' : '网关/代理';
    return who + ' 的 HTML 错误页' + (title ? '（' + title + '）' : '')
        + '，共 ' + (raw.length / 1024).toFixed(1) + ' KB，不是模型输出';
}

/**
 * 把子 Agent 的返回画成"结论行 + 折叠详情"。
 * 失败时结论行就是错误首行（HTML 错误页会被提炼成人话）。
 */
export function renderAgentCardBody(el, msg, opts = {}) {
    if (!el) return;
    const raw = String(msg.payload || msg.content || '');
    if (!raw) return;
    const failed = !!msg.status && msg.status !== 'success';
    const flat = raw.replace(/\r/g, '').trim();
    const lines = flat ? flat.split('\n') : [];
    let lead;
    if (looksLikeHtmlDump(raw)) lead = htmlDumpSummary(raw);
    else if (opts.stripHeading) {
        // 检查点的第一行是 "## 用户诉求（Primary Request and Intent）" 这种标题：
        // 卡片上要的是它**说了什么**，不是它的 Markdown 记号。
        const first = (lines.find((l) => String(l || '').trim()) || '').replace(/^#{1,6}\s*/, '').trim();
        lead = first.slice(0, AGENT_LEAD_MAX);
    } else lead = String(lines[0] || '').trim().slice(0, AGENT_LEAD_MAX);
    if (!lead) lead = failed ? '（没有返回内容）' : '（空结果）';

    const leadEl = document.createElement('div');
    leadEl.className = 'ofai-agent-card-lead' + (failed ? ' is-fail' : '');
    leadEl.textContent = lead;
    el.appendChild(leadEl);

    const lineCount = lines.length;
    const needMore = raw.length > AGENT_RAW_KEEP
        || lineCount > 1
        || (flat.length > lead.length + 80);
    if (!needMore) return;

    const keep = raw.slice(0, AGENT_RAW_KEEP);
    const cut = raw.length - keep.length;
    const det = document.createElement('details');
    det.className = 'ofai-agent-card-more';
    const sum = document.createElement('summary');
    sum.textContent = (opts.moreLabel || '原始返回') + ' · ' + lineCount + ' 行 · ' + (raw.length / 1024).toFixed(1) + ' KB';
    det.appendChild(sum);
    const pre = document.createElement('pre');
    pre.className = 'ofai-agent-card-raw';
    pre.textContent = keep + (cut > 0 ? '\n\n……（后面还有 ' + cut + ' 字没显示，完整内容在这个子 Agent 的会话里）' : '');
    det.appendChild(pre);
    el.appendChild(det);
}

export function appendAgentCardPlaceholder() { /* 已并入 renderMessageAt，保留空实现避免误引用 */ }

/**
 * 主对话里的子代理回执：不是模型气泡，也不是被隐藏的绿色结果卡。
 * 一行标题（已开启/正在等待/已完成/失败）+ 一行任务身份 + 一句状态说明；有 handle 时可点开看过程。
 */
function renderSubagentNoticeCard(conv, msg, idx, hint, existingEl) {
    const live = (OFAI.workers || []).find((w) => w && w.handle === msg.handle) || null;
    const view = subagentNoticeCopy(msg, live);
    // 整表渲染先给非 user/assistant 的消息放了一个 .ofai-msg-system 骨架，再把骨架交给这里填。
    // 必须原地复用它；以前这里新建节点插进去，骨架留在 DOM 里成了五六个空壳。
    const reuse = !!(existingEl && existingEl.parentNode === conv);
    const card = reuse ? existingEl : document.createElement('div');
    card.dataset.ofaiIdx = String(idx);
    card.dataset.ofaiSnap = renderMsgSnapshot(msg, idx);
    card.dataset.subagentNotice = view.handle || 'dispatch';
    card.className = 'ofai-subagent-status is-' + view.tone + (view.handle ? ' ofai-agent-card-openable' : '');
    delete card.dataset.draft;
    card.removeAttribute('data-ofai-sig');
    card.style.minHeight = '';
    card.setAttribute('role', 'note');
    card.innerHTML = '<div class="ofai-subagent-status-row"><span class="ofai-subagent-status-icon"></span>'
        + '<div class="ofai-subagent-status-copy"><div class="ofai-subagent-status-title"></div>'
        + '<div class="ofai-subagent-status-meta"></div><div class="ofai-subagent-status-msg"></div></div></div>';
    const icon = card.querySelector('.ofai-subagent-status-icon');
    if (view.status === 'running') icon.classList.add('is-spinning');
    icon.innerHTML = iconSvg(view.icon, 15);
    card.querySelector('.ofai-subagent-status-title').textContent = view.headline;
    card.querySelector('.ofai-subagent-status-meta').textContent = view.meta;
    card.querySelector('.ofai-subagent-status-msg').textContent = view.message;
    if (view.handle) {
        card.dataset.agentHandle = String(view.handle);
        card.title = '查看此子代理的过程';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ofai-header-btn ofai-subagent-status-open';
        btn.textContent = view.status === 'running' ? '查看过程' : '查看子代理';
        btn.title = '打开此子代理的会话';
        card.querySelector('.ofai-subagent-status-row').appendChild(btn);
    }
    if (!reuse) {
        if (hint) conv.insertBefore(card, hint);
        else conv.appendChild(card);
    }
    return card;
}

// 按 idx 精确复用：变的重建、没变的原样保留，
// 这样 patchSegEl 的 markdown 缓存和折叠展开状态都能继续用。
export function renderMessageAt(conv, msg, idx, existingEl, hint) {
    // 子 agent 的绿色卡片不再画在对话里：用户口径是"这些块全隐藏"，入口改成标题栏那颗
    // 「子 Agent」按钮（ui/sidebar.js），所有子 agent 在窗口里各占一条标签。
    // **数据一条都没删**：subagent_card 仍然是持久记录 —— 回看会话、prompt 里那句
    // "派了谁去、结论是什么"、上下文压缩把它当边界，全都还靠它，只是不再渲染。
    if (msg && msg.kind === 'subagent_card') return null;
    // 压缩遮蔽（照 DSH）：被压的一段在界面上折成**一条标记行** —— 不是气泡、不是卡片堆，
    // 就是「上下文已压缩 · 已压缩 N 条历史记录（约 M tokens）」那一行，点开看摘要。
    // 段里的楼层只是**不渲染**，数据一条都没删（正文原样在 OFAI.convHistory 里）：
    // 删掉 OFAI.compactions 里那条记录，它们立刻全部回来（见「展开原文」按钮）。
    const 压缩视图 = compactionView(OFAI.convHistory || [], OFAI.compactions || []);
    const 本层mid = msg && msg.mid ? String(msg.mid) : '';
    const 压缩起点 = 本层mid ? 压缩视图.starts.get(本层mid) : null;
    if (压缩起点) {
        const row = document.createElement('div');
        row.dataset.ofaiIdx = String(idx);
        row.dataset.ofaiSnap = renderMsgSnapshot({ ...msg, kind: 'checkpoint', id: 压缩起点.id }, idx);
        row.className = 'ofai-agent-card ofai-checkpoint-card';
        row.innerHTML = '<div class="ofai-agent-card-head"><div class="ofai-agent-card-title"></div></div>'
            + '<div class="ofai-agent-card-meta"></div><div class="ofai-agent-card-body"></div>';
        row.querySelector('.ofai-agent-card-title').innerHTML = iconSvg('scissors', 12) + '上下文已压缩';
        // 文案照 DSH：`已压缩 {items} 条历史记录（约 {tokens} tokens）`；token 数没量到就不编。
        const 条数 = Number(压缩起点.spanCount) || 0;
        const 花费 = Number(压缩起点.spanTokens) || 0;
        row.querySelector('.ofai-agent-card-meta').textContent = 条数
            ? '已压缩 ' + 条数 + ' 条历史记录' + (花费 ? '（约 ' + 花费 + ' tokens）' : '')
            : '点击查看压缩摘要';
        renderAgentCardBody(row.querySelector('.ofai-agent-card-body'), {
            payload: String(压缩起点.summary || ''), status: 'success',
        }, { moreLabel: '压缩摘要', stripHeading: true });
        // 「展开原文」：删掉这条压缩记录，被遮住的楼层全部回来（正文从来没动过）。
        if (!renderingPreview) {
            const head = row.querySelector('.ofai-agent-card-head');
            const back = document.createElement('button');
            back.type = 'button';
            back.className = 'ofai-header-btn ofai-compaction-restore';
            back.textContent = '展开原文';
            back.title = '把这一段历史放回来（只是取消遮蔽，正文一直都在）';
            back.dataset.compactionId = String(压缩起点.id || '');
            if (head) head.appendChild(back);
        }
        if (hint) conv.insertBefore(row, hint);
        else conv.appendChild(row);
        return row;
    }
    if (本层mid && 压缩视图.covers.has(本层mid)) {
        if (existingEl) removeRenderedMessage(existingEl);
        return null;
    }
    if (isHiddenConvMsg(msg)) {
        if (existingEl) removeRenderedMessage(existingEl);
        return null;
    }
    if (msg.kind === SUBAGENT_NOTICE_KIND) return renderSubagentNoticeCard(conv, msg, idx, hint, existingEl);
    const isTruncated = OFAI.truncationIndex >= 0 && idx >= OFAI.truncationIndex;

    // 压缩检查点：画成一张"上下文已压缩"的卡片，正文折叠。
    // 为什么不用普通用户气泡：它是系统生成的、正文又长；混进用户气泡里
    // 用户会以为那是自己说过的话，还会把整段摘要铺满一屏（和子代理卡那次同一个毛病）。
    if (msg.kind === 'checkpoint') {
        const card = document.createElement('div');
        card.dataset.ofaiIdx = String(idx);
        card.dataset.ofaiSnap = renderMsgSnapshot(msg, idx);
        card.className = 'ofai-agent-card ofai-checkpoint-card';
        card.innerHTML = '<div class="ofai-agent-card-head"><div class="ofai-agent-card-title"></div></div>'
            + '<div class="ofai-agent-card-meta"></div><div class="ofai-agent-card-body"></div>';
        card.querySelector('.ofai-agent-card-title').innerHTML = iconSvg('scissors', 12) + ' 上下文已压缩';
        card.querySelector('.ofai-agent-card-meta').textContent = '较早的 '
            + (Number(msg.spanCount) || 0) + ' 条已写成检查点（'
            + (msg.scope === 'agent' ? '子 Agent' : '主对话') + '）';
        renderAgentCardBody(card.querySelector('.ofai-agent-card-body'), {
            payload: String(msg.summary || ''), status: 'success',
        }, { moreLabel: '检查点全文', stripHeading: true });
        if (hint) conv.insertBefore(card, hint);
        else conv.appendChild(card);
        return card;
    }
    if (msg.kind === 'subagent_card' || msg.role === 'tool' || msg.kind === 'system_card' || msg.kind === 'watch_card') {
        const card = document.createElement('div');
        card.dataset.ofaiIdx = String(idx);
        card.dataset.ofaiSnap = renderMsgSnapshot(msg, idx);
        const cardClass = 'ofai-agent-card ofai-agent-card-' + (msg.status || 'success');
        card.className = cardClass;
        card.innerHTML = '<div class="ofai-agent-card-head"><div class="ofai-agent-card-title"></div></div>'
            + '<div class="ofai-agent-card-meta"></div><div class="ofai-agent-card-body"></div>';
        const titleIcon = msg.kind !== 'subagent_card' ? null
            : (msg.status === 'success' ? 'check' : msg.status === 'cancelled' ? 'square' : 'x');
        const titleText = msg.kind === 'subagent_card'
            ? (msg.title || '子 Agent')
            : (msg.kind === 'watch_card' ? '监视' : '系统');
        card.querySelector('.ofai-agent-card-title').innerHTML = (titleIcon ? iconSvg(titleIcon, 12) : '') + escapeHtml(titleText);
        card.querySelector('.ofai-agent-card-meta').textContent = (msg.handle ? '编号 ' + msg.handle : '') + (msg.subagent_type ? ' · ' + workerTypeLabel(msg.subagent_type) : '');
        // 正文不再是"把 payload 原样铺出来"：整页 HTML 错误页会把一屏铺满。
        // 现在是一行结论 + 折叠的原始返回，见 renderAgentCardBody。
        renderAgentCardBody(card.querySelector('.ofai-agent-card-body'), msg);
        // 卡片自带一个「另存为…（选位置）」按钮（export-intercept 挂的那种提示卡片）：
        // 渲染走的是通用卡片形状，所以这里按 `msg.saveAs` 把那个按钮补上。
        // 只读预览（renderingPreview）里不挂：那边的点击是"选中/引用"，按钮点不动还添乱。
        if (msg.saveAs && !renderingPreview) {
            const body = card.querySelector('.ofai-agent-card-body') || card;
            import('../../src/export-intercept.js')
                .then((m) => {
                    const btn = m.buildSaveAsButton(msg.saveAs);
                    if (btn) body.appendChild(btn);
                })
                .catch(() => { /* 按钮挂不上不影响那张卡片本身 */ });
        }
        if (msg.kind === 'subagent_card' && msg.handle) {
            card.classList.add('ofai-agent-card-openable');
            card.dataset.agentHandle = String(msg.handle);
            card.title = '查看子 Agent 会话';
            // 显式给一个「打开」按钮。原因：底部代理栏只显示"正在跑 + 刚跑完 30 秒内"的代理，
            // 30 秒后它会整条消失（见 agent-panel.js 的 visibleWorkers）。那一栏一没，
            // 用户就再也找不到入口打开这个代理了 —— 卡片必须自带一个常驻入口。
            // 点击由 bindConversationUi 里的**事件委托**处理（只绑一次），
            // 不在这里 addEventListener：卡片每帧都可能重绘，那样会每次叠一个监听器。
            const head = card.querySelector('.ofai-agent-card-head');
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'ofai-header-btn ofai-agent-card-open';
            openBtn.textContent = '打开';
            openBtn.title = '打开此子 Agent 的会话';
            if (head) head.appendChild(openBtn);
        }
        if (hint) conv.insertBefore(card, hint);
        else conv.appendChild(card);
        return card;
    }

    const msgEl = document.createElement('div');
    msgEl.className = 'ofai-msg ofai-msg-' + msg.role;
    msgEl.dataset.ofaiIdx = String(idx);
    msgEl.dataset.ofaiSnap = renderMsgSnapshot(msg, idx);
    if (msg.draft) msgEl.dataset.draft = '1';
    if (isTruncated) msgEl.classList.add('ofai-truncated');

    if (msg.role === 'assistant') {
        renderAssistantMessage(msgEl, msg, idx, { reset: true, readOnly: renderingPreview });
    } else {
        renderUserBubble(msgEl, msg, { idx, isTruncated, readOnly: renderingPreview });
    }
    if (hint) conv.insertBefore(msgEl, hint);
    else conv.appendChild(msgEl);
    return msgEl;
}

export function renderConversationInner(opts) {
    if (ST.streamPaintRaf) {
        clearTimeout(ST.streamPaintRaf);
        ST.streamPaintRaf = 0;
    }
    ST.streamPaintQueued = null;
    resetSnapCache();   // 每帧重置：同帧内每条消息只序列化一次
    const conv = $('ofai-conv');
    if (!conv) return;
    bindConversationUi(conv);
    // 发送中的同步回声不在 convHistory，也不占 data-ofai-idx；统一渲染时把它留在列表末尾，
    // 等真正的消息提交后由 generate.js 摘除，不能让一次中间刷新把它当野节点清掉。
    const 发送回声 = !OFAI.viewConversation ? conv.querySelector(':scope > .ofai-msg-echo') : null;
    // 画的这个节点上还没放过进度吗？放过的标记打在节点上（见 restoreConversationScroll），
    // 所以"换了个新节点"会重新立闸：紧接着 PIN 到过底部的那个程序性滚动不许被记成
    // "用户在底部"，否则存着的位置会被覆盖成 0（恢复就成了"恢复到底部"）。
    if (!OFAI.viewConversation) {
        const pendingId = String(OFAI.currentConversationId || '');
        if (pendingId && convScrollProgress(pendingId) && conv.dataset.ofaiScrollApplied !== pendingId) {
            ST.convScrollPendingRestoreId = pendingId;
        }
    }
    const pin = !!(opts && opts.pin);
    const savedTop = conv.scrollTop;

    if (!OFAI.convHistory.length) {
        if (发送回声 && 发送回声.isConnected) {
            if (pin) pinConversation();
            return;
        }
        if (!conv.querySelector(':scope > .ofai-welcome')) {
            conv.innerHTML = '';
            renderWelcome(conv);
        }
        if (pin) pinConversation();
        return;
    }
    const 欢迎 = conv.querySelector(':scope > .ofai-welcome');
    if (欢迎) 欢迎.remove();   // 只摘欢迎占位；不能用 innerHTML=''，那会连刚画出的发送回声一起清掉

    /* ── 窗口：只画看得见那几条 ──────────────────────────────────────────
     * 句柄只建一次（挂在 conv 元素上），高度缓存跨轮复用；铺法每轮重绑一次。
     * 消息不多时（≤ 40 条）走整表那一路，跟改造前一模一样。 */
    const 窗 = OFAI.convHistory.length > 窗口阈值
        ? 取对话窗口(conv)
        : (() => {
            const 旧 = 对话窗口表.get(conv);
            if (旧) { try { 旧.销毁(); } catch { /* ignore */ } 对话窗口表.delete(conv); try { delete conv._ofaiWin; } catch { /* ignore */ } try { delete conv.dataset.ofaiVirt; } catch { /* ignore */ } }
            return null;
        })();

    /** 画 [起, 止) 这一段。窗口句柄调它（滚动时），整表那一路也调它。 */
    const 画窗 = (可见) => {
    const 起 = Math.max(0, 可见[0] | 0);
    const 止 = Math.min(可见[1] | 0, OFAI.convHistory.length);
    const 画窗开始 = performance.now();
    const 账 = { 建: 0, 用: 0, 删: 0, 起, 止, 起ms: 0 };
    /* 进场时眼睛是不是贴着底。填完还要靠它决定要不要再钉一次 ——
     * 不能只看 convStickToBottom：铺的过程中总高会先塌一下再长回来，
     * 那一瞬间的 scroll 事件会把"贴底"判成"用户自己滚上去了"，stick 就被清掉了。 */
    const 原本贴底 = (() => {
        try { return conv.scrollTop + conv.clientHeight >= conv.scrollHeight - 6; } catch { return false; }
    })();
    // 进场时那张贴底许可只对“用户还没接管”的填充链有效。模型异步填正文的几十到几百
    // 毫秒里，读者完全可能已经往上滚走；不能拿进场的旧事实在收尾时又把人家拉回底部。
    const 进场意愿 = viewportIntentEpoch(conv);
    let rendered = new Map();
    try { rendered = collectRenderedMessageEls(conv); } catch { rendered = new Map(); }

    // 窗口外的旧元素先摘掉：它们已经滚出视口，留着既占节点又要跟着样式重算
    for (const [k, el] of rendered) {
        if (k < 起 || k >= 止) { removeRenderedMessage(el); rendered.delete(k); 账.删++; }
    }

    // 先把旧的截断线摘掉，避免它夹在中间干扰元素插入顺序；循环结束后再插回正确位置
    const oldTrunc = conv.querySelector(':scope > .ofai-truncation-line');
    if (oldTrunc) oldTrunc.remove();

    // 按 idx 精确复用，并且**只移动位置不对的元素**。
    // 曾经的写法是"先脱离全部、再按序 append"，保证顺序绝对正确，
    // 但实测在 300 条消息下每次要 ~140ms —— 开销全部来自 300 次 DOM 搬移，
    // 与内容是否变化无关（真实浏览器里的重排代价，桩测不出来）。
    // 现在分两趟：先算出期望的元素序列，再只对位置错的做 insertBefore。
    const seen = new Set();
    const want = [];
    const 待填 = [];        // 需要「塞正文」的元素：骨架已经就位，正文按帧预算慢慢填
    for (let i = 起; i < 止; i++) {
        const msg = OFAI.convHistory[i];
        seen.add(i);
        const existing = rendered.get(i);
        const hidden = isHiddenConvMsg(msg);
        // 复用判断只看"便宜签名"，不再比那份几 MB 的完整快照字符串。
        // 签名一致就说明这条消息这一帧没变，完整快照连算都不用算。
        // 另外两样也必须进判断：
        //   - 位置：同一份内容挪到别处，渲染结果会不同（只有最后一条显示"继续"按钮）；
        //   - 会话代数(scopeSeq)：预览别条对话时用的是另一份数据，
        //     两条对话里内容相同的消息会被错误复用（实测踩过）。
        const nextSig = hidden ? null : (scopeSeq + '/' + i + '/' + msgSigOf(msg, i));

        if (existing && nextSig !== null && existing.dataset.ofaiSig === nextSig) {
            want.push(existing);          // 内容没变：沿用原元素
            账.用++;
            continue;
        }
        // 这一条不画（隐藏消息 / 子 Agent 卡片）：老元素就地摘掉，也不占位
        if (hidden || msg.kind === 'subagent_card') {
            if (existing) { removeRenderedMessage(existing); 账.删++; }
            continue;
        }
        // 骨架：先放一个高度接近的空盒子，正文随后填。
        // 为什么要骨架而不是"直接渲染"：跳一大段时一窗有十来条消息，
        // 每条都要走 markdown + 高亮（实测 20~30ms），同步画完就是一次 300~500ms 的卡顿。
        // 骨架用估高撑住，版面立刻就有了、滚动条也不跳，正文按每帧预算补齐。
        if (existing) { removeRenderedMessage(existing); 账.删++; }
        const 壳 = document.createElement('div');
        壳.className = 'ofai-msg ofai-msg-' + msg.role;
        壳.dataset.ofaiIdx = String(i);
        壳.dataset.ofaiSig = '';
        if (窗) {
            // 只有窗口化长表需要冻结坐标：占位高取窗口账本此刻真正拿来算坐标的值（可能已按实测学习折算）。
            // 正文比估算矮时保留余量，避免填完回头缩短已滚过去的前缀、迫使 scrollTop 倒带。
            let 占位高 = 估消息高(i);
            try { const 窗估 = conv._ofaiWin; if (窗估 && 窗估.行高) 占位高 = Math.round(窗估.行高(i)); } catch { /* ignore */ }
            壳.style.minHeight = 占位高 + 'px';
            壳.style.flexShrink = '0';       // 否则父列默认 flex-shrink:1 会把长正文压回占位高，相邻行文字叠出来
            壳.dataset.vlistPending = '1';   // 占位估高不是真高：正文填完前不许被 vlist 记进高表
        } else {
            壳.style.minHeight = 估消息高(i) + 'px';   // 短对话沿用原来的整表路径，填完即恢复自然高度
        }
        if (msg.draft) 壳.dataset.draft = '1';
        壳.dataset.vlistI = String(i);
        want.push(壳);
        待填.push(壳);
        账.建++;
    }

    // 第二趟：倒序修正位置。每个元素只需保证紧跟在期望的后继之前，
    // 位置本来就对的会被跳过，避免无谓的 DOM 搬移。
    // ⚠️ 骨架是**游离**节点（还没进 DOM），所以这里不能按"父节点是不是 conv"过滤掉，
    // 否则骨架永远进不去（实测：窗口算出来了、壳也造了，列表里一个字都没有）。
    for (let i = want.length - 1; i >= 0; i--) {
        const el = want[i];
        if (!el) continue;
        const desiredNext = want[i + 1] || null;
        const 在里 = el.parentNode === conv;
        if (在里 && el.nextElementSibling === desiredNext) continue;   // 位置已经对：不动
        if (desiredNext) {
            if (desiredNext.parentNode !== conv) continue;              // 后继还没落位：下一轮再说
            conv.insertBefore(el, desiredNext);
        } else {
            conv.appendChild(el);
        }
    }

    // 删掉已经不存在于历史里的元素
    rendered.forEach((el, idx) => {
        if (!seen.has(idx) && el && el.parentNode === conv) removeRenderedMessage(el);
    });

    // 给这一窗的行打上"行号"，窗口化模块靠它把实测行高记进缓存
    for (let k = 0; k < want.length; k++) {
        const el = want[k];
        if (el && el.dataset) el.dataset.vlistI = String(起 + k);
    }

    // 截断线只在它落进这一窗时才画：落在窗外的那条本来也看不见，
    // 硬插到窗口边上反而会把垫片高度算歪。
    if (OFAI.truncationIndex >= 起 && OFAI.truncationIndex <= 止) {
        syncTruncationLine(conv, OFAI.truncationIndex, OFAI.convHistory.length);
    }

    /* ── 填正文 ────────────────────────────────────────────────────────
     * 先填"看得见的那几条"（按离视口中线的远近排序），每帧最多 12ms，
     * 剩下的排到下一帧。旧窗口的填充链在新一轮 画窗 进来时自动作废（代次不对就停）。
     * 每填完一批就重量一次、把垫片校一遍 —— 窗口没变，所以这一步只校正滚动，不跳。 */
    if (待填.length) {
        const 中 = (() => {
            try {
                const 窗2 = conv._ofaiWin;
                if (!窗2 || !窗2.定位) return 起;
                return 窗2.定位((conv.scrollTop || 0) + (conv.clientHeight || 0) / 2);
            } catch { return 起; }
        })();
        待填.sort((a, b) => Math.abs(Number(a.dataset.ofaiIdx) - 中) - Math.abs(Number(b.dataset.ofaiIdx) - 中));
    } else if (账.用) {
        /* 全复用：上一轮可能还有骨架没填完（用户这会儿正好停在这一段），
         * 也要接着把没填的填掉，判据是"元素里没内容"。 */
        for (const el of want) {
            if (el && !el.firstChild) 待填.push(el);
            else if (el && el.dataset && el.dataset.ofaiSig === '' && el.classList.contains('ofai-msg')) 待填.push(el);
        }
    }

    const 填一个 = (el) => {
        const i = Number(el.dataset.ofaiIdx);
        const msg = OFAI.convHistory[i];
        if (!msg) return;
        try { snapCache.delete(msg); } catch { /* ignore */ }
        // 窗口化长表保留占位下限（只增不减）；短对话整表路径照旧清掉，恢复自然高度。
        if (!窗) el.style.minHeight = '';
        el.dataset.ofaiSnap = renderMsgSnapshot(msg, i);
        if (msg.draft) el.dataset.draft = '1';
        else delete el.dataset.draft;
        if (isTruncatedIdx(i)) el.classList.add('ofai-truncated');
        else el.classList.remove('ofai-truncated');
        if (msg.role === 'assistant') {
            renderAssistantMessage(el, msg, i, { reset: true, readOnly: renderingPreview });
        } else if (msg.role === 'user') {
            while (el.firstChild) el.removeChild(el.firstChild);
            renderUserBubble(el, msg, { idx: i, isTruncated: isTruncatedIdx(i), readOnly: renderingPreview });
        } else {
            renderMessageAt(conv, msg, i, el, null);
        }
        // 签名必须**渲染完之后**重算：渲染过程可能给消息补上状态（折叠内滚动位置之类），
        // 用渲染前的签名会让下一帧误判成"没变"而跳过该有的重画。
        try { el.dataset.ofaiSig = scopeSeq + '/' + i + '/' + msgSigOf(msg, i); } catch { /* ignore */ }
        delete el.dataset.vlistPending;
        账.填++;
    };

    const 代 = ++填充代;
    let k = 0;
    const 量这一窗 = (锚前) => {
        try { const 窗3 = conv._ofaiWin; if (窗3 && 窗3.量并垫) 窗3.量并垫(锚前); } catch { /* ignore */ }
    };
    const 填一批 = (预算ms) => {
        // 锚必须在填正文之前取：填完再量只是“已经跳了以后的位置”，不能拿它当没跳的基准。
        let 锚前 = null;
        try { const 窗3 = conv._ofaiWin; if (窗3 && 窗3.取视口锚) 锚前 = 窗3.取视口锚(); } catch { /* ignore */ }
        const t0 = performance.now();
        while (k < 待填.length) {
            const el = 待填[k++];
            if (!el || !el.parentNode) continue;
            填一个(el);
            if (performance.now() - t0 >= 预算ms) break;
        }
        // 本批 DOM 已换入就先量、先校锚；不能等下一帧——那时浏览器可能已按变高的骨架画过一帧。
        量这一窗(锚前);
        if (k < 待填.length) {
            requestAnimationFrame(() => {
                if (代 !== 填充代) return;                 // 新一轮画窗已经接管，这条链作废
                填一批(12);
            });
        } else {
            /* 全填完了。进场时眼睛贴着底（或现在还贴着）→ 再钉一次：
             * 正文长出来以后总高变大了，刚才那个"底"已经不是底了（实测差 1800px），
             * 用户看到的是"滚到底了，最后一条却还差一截"。
             * 只在真的有缝的时候钉，否则这条链会自己跟自己打转。 */
            const 缝 = conv.scrollHeight - conv.scrollTop - conv.clientHeight;
            const 叠层 = isOverlayConv(conv);
            const 当前还跟 = 叠层 ? overlayStickToBottom : convStickToBottom;
            const 用户已接管 = viewportIntentEpoch(conv) !== 进场意愿;
            if ((当前还跟 || (原本贴底 && !用户已接管)) && 缝 > 4) {
                try { if (叠层) pinOverlayConversation(); else pinConversation(); } catch { /* ignore */ }
            }
        }
    };
    if (待填.length) 填一批(12);

    账.待填 = 待填.length;
    账.起ms = Math.round((performance.now() - 画窗开始) * 10) / 10;
    try { conv.dataset.ofaiPaint = JSON.stringify(账); } catch { /* ignore */ }
    };   // ← 画窗 结束

    /* 开画：窗口在就让窗口算"该画哪几条"（它还会量高、铺垫片、按需校正 scrollTop），
     * 不在（条数少 / 被关掉）就整表画一遍。 */
    当前铺窗 = 画窗;
    if (窗) {
        窗.刷新({ 保留进度: false });
        窗口表设(conv, 窗);
    } else {
        画窗([0, OFAI.convHistory.length]);
    }
    if (发送回声 && 发送回声.isConnected && conv.lastElementChild !== 发送回声) conv.appendChild(发送回声);

    if (pin) {
        pinConversation();
        /* 窗口化：钉到底用的是"估算总高"，钉完要按落点重算一遍窗口，
         * 把底下那几条真的画出来、量出真高，再钉一次才算落稳。
         * 不补这一下的话，滚到底看到的是"垫片底边"，最后一条消息根本不在 DOM 里。 */
        if (窗) {
            窗.刷新({ 保留进度: false });
            窗口表设(conv, 窗);
            pinConversation();
        }
    } else if (convStickToBottom) maybeScrollConversation();
    else if (!窗) conv.scrollTop = savedTop;   // 窗口化时位置由垫片校正兜着，别再按旧像素写回去
    renderAgentBar();
    // 画完了 → 如果这条对话有存下来的滚动进度，就按真实布局把它放回去。
    // 放在最后：上面那一趟 DOM 复用/搬迁会改 scrollHeight，早放会被夹到 0。
    // 预览另一条对话时不恢复（那只是只读看一眼，不该动"上次看到哪"的语义）。
    if (!OFAI.viewConversation) requestConvScrollRestore(OFAI.currentConversationId);
}

export function thinkTitle(part, msg) {
    const start = Number(part && part.startedAt);
    if (!Number.isFinite(start) || start <= 0) return '思考';
    const end = Number(part.endedAt);
    const t = Number.isFinite(end) && end >= start
        ? end
        : ((msg && msg.draft) ? Date.now() : start);
    const label = formatFoldDuration(t - start);
    return label ? ('思考 ' + label) : '思考';
}

/** 所有运行中工具行共用一套扫光坐标：1200px 宽的重复瓦片、3.2 秒从左到右一轮。 */
export const TOOL_LIVE_SWEEP_MS = 3200;
export const TOOL_LIVE_SWEEP_SPAN = 1200;
let toolLiveSweepRaf = 0;

function toolLiveMotionReduced() {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch { /* ignore */ }
    return false;
}

/**
 * 只用一个 rAF 推进根节点的 --ofai-live-sweep-x，所有运行标题都读同一个值，
 * 所以无论哪一行何时出现，亮区始终落在同一条 X 轴上。不按行起 CSS 动画、不按 token
 * 建计时器；没有运行标题就撤掉变量并停止 rAF。减少动态效果时保持静止底色。
 */
function tickToolLiveSweep() {
    toolLiveSweepRaf = 0;
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const active = document.querySelectorAll('.ofai-fold-tool.ofai-fold-running .ofai-fold-title');
    if (!active.length || toolLiveMotionReduced()) {
        document.documentElement.style.removeProperty('--ofai-live-sweep-x');
        return;
    }
    const now = (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? performance.now() : Date.now();
    const phase = ((now % TOOL_LIVE_SWEEP_MS) + TOOL_LIVE_SWEEP_MS) % TOOL_LIVE_SWEEP_MS / TOOL_LIVE_SWEEP_MS;
    const x = -TOOL_LIVE_SWEEP_SPAN + phase * TOOL_LIVE_SWEEP_SPAN;
    // 一轮首尾位置相差恰好一个瓦片宽，平铺图案相同，所以从 0 回到 -1200 看不出跳变。
    document.documentElement.style.setProperty('--ofai-live-sweep-x', x.toFixed(2) + 'px');
    if (typeof window.requestAnimationFrame === 'function') {
        toolLiveSweepRaf = window.requestAnimationFrame(tickToolLiveSweep);
    }
}

function ensureToolLiveSweep() {
    if (toolLiveSweepRaf || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return;
    toolLiveSweepRaf = window.requestAnimationFrame(tickToolLiveSweep);
}

export function syncToolLiveSweep(el, active) {
    if (!el) return;
    if (active) {
        el.dataset.ofaiLiveSweep = 'on';
        ensureToolLiveSweep();
    } else if (el.dataset.ofaiLiveSweep === 'on') {
        delete el.dataset.ofaiLiveSweep;
        // 最后一个运行标题收口时不必等下一帧；还有别的行就让共享 rAF 继续推进。
        if (typeof document !== 'undefined' && !document.querySelector('.ofai-fold-tool.ofai-fold-running .ofai-fold-title')) {
            if (toolLiveSweepRaf && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
                window.cancelAnimationFrame(toolLiveSweepRaf);
                toolLiveSweepRaf = 0;
            }
            document.documentElement.style.removeProperty('--ofai-live-sweep-x');
        }
    }
}

export function statusLabel(status) {
    // 运行中只用旋转等待图标，不再显示「进行中」三个字。
    if (status === 'running') return '';
    if (status === 'success') return '成功';
    if (status === 'failed') return '失败';
    if (status === 'pending') return '待确认';
    if (status === 'discarded') return '已丢弃';
    if (status === 'aborted') return '已停止';
    return '';
}

export function formatArgs(args) {
    if (args == null) return '';
    if (typeof args === 'string') return args;
    try {
        return JSON.stringify(args, null, 2);
    } catch {
        return String(args);
    }
}

export function clipGlance(value, max) {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    return s.length > max ? s.slice(0, max) + '…' : s;
}

// ── 工具详情的"参数"一节：给人读，不是给机器读 ─────────────────────────
// 以前的写法是把 args 整个 JSON.stringify 进「参数」，一屏全是转义引号和 \n；
// run_script 更夸张——脚本源码挤在参数里，用户只能看到 `"code": "// 只读能力探针…`。
// 现在：大块正文（脚本体/写入内容/输入）单独成一节，参数只留短键值。
export const ARG_LABEL = {
    target: '目标', path: '路径', floor: '楼层', start: '起始行', end: '结束行',
    old_string: '原文', new_string: '替换文本', find: '查找', pattern: '正则', replace: '替换为',
    query: '关键词', url: '网址', name: '名称', filter: '筛选', limit: '上限',
    description: '用途', language: '语言', timeout_ms: '超时', download: '导出方式',
    cache_id: '缓存', as: '读取方式', offset: '跳过', mode: '方式', fields: '字段',
    uid: '条目', book: '世界书', count: '条数', to: '到', from: '从', dry_run: '仅预演',
    fmt: '格式', base: '基准', kind: '类型', op: '操作', action: '动作', type: '类型',
    // v2.5.51 全量参数中文名：定义表里所有 107 个参数都有可读标签，未知扩展字段才保留原名。
    声明: '跳转声明', q: '过滤词', glob: '文件通配', types: '节点类型', swipe: '版本分支',
    hidden: '隐藏', attrs: '属性', swipe_add: '追加版本正文', key: '主关键词', keysecondary: '次关键词',
    comment: '备注', enabled: '启用', disable: '禁用', create: '不存在时新建', delete: '删除',
    confirm_token: '确认令牌', world: '主世界书', auxWorldbooks: '附加世界书', recursive: '包含子项',
    overwrite: '覆盖目标', items: '条目', full: '完整内容', title: '标题', questions: '问题', note: '说明',
    replace_all: '替换全部', field: '字段', pairs: '成对操作', append: '追加', separator: '分隔符',
    line: '行号', at: '位置', after_string: '插在此文本后', args: '工具参数', index: '序号', text: '文本',
    value: '值', scope: '作用范围', command: '命令', quiet: '不显示在聊天中', prompt: '提示词',
    system: '追加系统提示', placement: '作用位置', keep_ui: '保留界面状态', reason: '刷新原因',
    recommended_agent: '推荐代理', subagent_type: '代理类型', system_prompt: '系统提示',
    system_prompt_mode: '系统提示模式', tools: '可用工具', connection_profile: '连接配置', model: '模型',
    llm_preset_name: '模型预设', llmPresetName: '模型预设', response_length: '回复长度',
    tavern_context: '酒馆上下文', json_schema: '返回结构', block: '等待代理完成', ejs: '使用 EJS 模板',
    wait: '等待结果', run_in_background: '后台运行', rounds: '运行轮数', apiSnapshot: '接口快照',
    agent_id: '代理编号', message: '消息内容', max_hits: '最多命中', sleep_ms: '等待毫秒数',
    event: '等待的事件', match: '匹配方式', tool: '工具', todos: '待办事项', merge: '合并',
    provider: '服务提供方', calls: '批量调用', stop_on_error: '出错即停止', files: '文件', id: '编号',
    filename: '文件名', need_content: '同时取回正文', purpose: '用途',
    // buildToolDefinitions 在运行期给每个工具统一追加的跨端参数；read_chat 的 file 是单行内联定义。
    device: '执行设备', file: '文件',
};

// 这些参数是"正文"，不该塞在参数里（会被截成一行乱码）
export const BODY_FIELD_LABEL = {
    code: '脚本',
    content: '内容',
    input: '输入',
    edits: '改动项',
    body: '正文',
    prompt: '提示词',
    text: '文本',
};

// 协议枚举 → 界面上给人看的值。只翻译已知工具的固定取值；用户数据（变量名、
// 斜杠命令、密钥名、代理编号）绝不改写。标签翻译了而值仍是 list/switch 也算没翻完。
const ARG_VALUE_LABEL = {
    secret: { action: { list: '列出密钥名', set: '设置密钥', delete: '删除密钥' } },
    swipe: { action: { state: '查看状态', list: '列出全部版本', read: '读取指定版本', switch: '切换版本', add: '追加版本', show: '显示切换箭头', hide: '隐藏切换箭头', refresh: '刷新箭头' } },
    chat_var: {
        action: { get: '读取', list: '列出', set: '设置', del: '删除', inc: '递增', add: '追加' },
        scope: { local: '当前聊天', global: '全局' },
    },
    recall: { action: { list: '列出记录', grep: '搜索记录', read: '读取记录' } },
    list_agents: { scope: { children: '直接子代理', descendants: '全部后代代理' } },
    multi_device_edit: { target: { local: '本机', all: '全部在线端' } },
    ds_ocr: { purpose: { text_recognition: '提取文字', rich_layout_recognition: '保留排版与坐标', user_data: '通用文件解析' } },
    ds_upload_file: { purpose: { text_recognition: '文字识别解析', rich_layout_recognition: '保留排版与坐标', user_data: '通用文件（不计费）' } },
};

export function fmtArgValue(v, toolName, key) {
    if (v === null || v === undefined || v === '') return '（空）';
    if (typeof v === 'boolean') return v ? '是' : '否';
    if (typeof v === 'number') return String(v);
    if (Array.isArray(v)) return v.length + ' 项';
    if (typeof v === 'object') return '（' + Object.keys(v).length + ' 个字段）';
    const raw = String(v);
    if (key === 'device') {
        if (raw === 'local' || raw === 'operator') return '当前操作端（本机）';
        if (raw === 'all') return '全部在线端';
    }
    if (typeof toolName === 'string' && toolName && key) {
        const mapped = ARG_VALUE_LABEL[toolName]?.[key]?.[raw];
        if (mapped) return mapped;
        if (toolName === 'multi_device_edit' && key === 'tool') return toolDisplayName(raw);
        if (toolName === 'recall' && key === 'name') return toolDisplayName(raw);
    }
    const oneLine = raw.replace(/\s+/g, ' ').trim();
    return oneLine.length > 80 ? oneLine.slice(0, 80) + '…（共 ' + raw.length + ' 字）' : oneLine;
}

/** 参数 → 短键值多行文本（一行一项，中文名） */
export function formatArgsLines(args, toolName) {
    if (!args || typeof args !== 'object') return '';
    const keys = Object.keys(args).filter((k) => args[k] != null && args[k] !== '');
    if (!keys.length) return '';
    return keys.map((k) => (ARG_LABEL[k] || k) + '：' + fmtArgValue(args[k], toolName, k)).join('\n');
}

/** args 里的那块正文（脚本/内容/输入）单独拿出来；没有就返回 null */
export function toolBodyField(args) {
    if (!args || typeof args !== 'object') return null;
    for (const key of Object.keys(BODY_FIELD_LABEL)) {
        if (args[key] != null && args[key] !== '') {
            const v = args[key];
            const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
            return { key, label: BODY_FIELD_LABEL[key], text: String(text) };
        }
    }
    return null;
}
/**
 * 折叠行标题里那段 target 常常是 path（worldbooks/<书>/<序号>）。序号只在世界书 JSON 里存在，
 * 界面上没有这个东西 —— 能查到条目标题/预设条目名，就把那一段换成人话。
 * 结果记在 dataset 上：重画时直接复用，不会闪回编号。
 * 其余路径的人话化在 labels.js 的 humanizePath 里统一做（`toolGlance` 已经用它）。
 */
export const glanceJobStarted = new WeakSet();

export function upgradeGlanceTitle(titleEl, target) {
    if (!titleEl || !target) return;
    if (glanceJobStarted.has(titleEl)) return;
    if (!/^(worldbooks|presets)\//.test(target)) return;
    glanceJobStarted.add(titleEl);
    import('../../src/library.js')
        .then((m) => (m.visibleLabelForPath ? m.visibleLabelForPath(target) : ''))
        .then((nice) => {
            if (!nice || !titleEl.isConnected) return;
            titleEl.dataset.ofaiNice = nice;
            titleEl.dataset.ofaiNicePath = target;
            titleEl.textContent = nice;
            import('../jump.js').then((m) => m.attachJump && m.attachJump(titleEl, target)).catch(() => {});
        })
        .catch(() => { /* 查不到就用原来的 path，不编 */ });
}

export function toolArgGlance(name, args) {
    // 兼容壳：真正的用词表和人话摘要都在 labels.js（toolGlance / humanizePath）。
    // 这一层留着只是为了让外面零星调用不出错，新代码一律直接用 toolGlance。
    return toolGlance(name, args);
}

/**
 * 折叠块内部的滚动位置。
 *
 * 以前直接写在 part._foldScrollTop 上 —— 那是**消息数据对象**，
 * 会被序列化进渲染快照、会被存进会话和账号备份。
 * 纯 UI 状态不该混进数据里（会让"内容有没有变"的判断被污染，也会让存储里多出垃圾字段）。
 * 现在存在 WeakMap 里，随 part 对象回收。
 */
export const foldScrollTops = new WeakMap();

export function foldScrollTopOf(part) {
    return part ? foldScrollTops.get(part) : undefined;
}

export function setFoldScrollTop(part, top) {
    if (part) foldScrollTops.set(part, top);
}

export function captureFoldScroll(body, part) {
    if (!body) return 0;
    if (!body._ofaiIgnoreScroll) {
        const top = body.scrollTop || 0;
        body.dataset.ofaiLastTop = String(top);
        setFoldScrollTop(part, top);
        return top;
    }
    const remembered = foldScrollTopOf(part);
    if (Number.isFinite(remembered)) return remembered;
    const stored = Number(body.dataset.ofaiLastTop);
    if (Number.isFinite(stored)) return stored;
    return body.scrollTop || 0;
}

export function bindFoldScroll(body, part) {
    if (!body || body.dataset.ofaiScrollBound === '1') return;
    body.dataset.ofaiScrollBound = '1';
    const remember = () => {
        const top = body.scrollTop;
        body.dataset.ofaiLastTop = String(top);
        setFoldScrollTop(part, top);
    };
    const onUser = () => {
        if (isUnboundedFoldBody(body)) return;
        body._ofaiScrollGen = (body._ofaiScrollGen || 0) + 1;
        body._ofaiIgnoreScroll = false;
        body._ofaiUserScroll = true;
        remember();
        pauseConvFollowFor(body);
    };
    body.addEventListener('wheel', onUser, { passive: true });
    body.addEventListener('touchmove', onUser, { passive: true });
    body.addEventListener('pointerdown', (e) => {
        if (e.target && e.target.closest && e.target.closest('.ofai-fold-more')) return;
        onUser();
    });
    body.addEventListener('scroll', () => {
        if (body._ofaiIgnoreScroll) return;
        remember();
    }, { passive: true });
}

export function restoreFoldScroll(body, part, top) {
    if (!body) return;
    const remembered = foldScrollTopOf(part);
    const want = top != null
        ? top
        : (Number.isFinite(remembered) ? remembered : Number(body.dataset.ofaiLastTop));
    if (!Number.isFinite(want)) return;
    body._ofaiScrollGen = (body._ofaiScrollGen || 0) + 1;
    const gen = body._ofaiScrollGen;
    body._ofaiIgnoreScroll = true;
    if (body.scrollTop !== want) body.scrollTop = want;
    body.dataset.ofaiLastTop = String(want);
    setFoldScrollTop(part, want);
    requestAnimationFrame(() => {
        if (body._ofaiScrollGen !== gen) return;
        if (body.scrollTop !== want) body.scrollTop = want;
        body._ofaiIgnoreScroll = false;
    });
}

export function patchFoldText(body, part, text) {
    if (!isUnboundedFoldBody(body)) bindFoldScroll(body, part);
    let pre = body.querySelector(':scope > .ofai-fold-pre');
    if (!pre) {
        if (body.classList.contains('ofai-fold-pre')) {
            body.classList.remove('ofai-fold-pre');
            const keep = body.textContent;
            body.textContent = '';
            pre = document.createElement('div');
            pre.className = 'ofai-fold-pre';
            pre.textContent = keep;
            body.appendChild(pre);
        } else {
            pre = document.createElement('div');
            pre.className = 'ofai-fold-pre';
            body.appendChild(pre);
        }
    }
    const unbounded = isUnboundedFoldBody(body);
    const keep = unbounded ? 0 : captureFoldScroll(body, part);
    const next = String(text || '');
    if (pre.textContent !== next) pre.textContent = next;
    if (!unbounded) restoreFoldScroll(body, part, keep);
}

export function patchExpandableWrap(wrap, text, part, flagKey) {
    if (!wrap) return;
    const full = String(text || '');
    const expanded = !!part[flagKey];
    let pre = wrap.querySelector('.ofai-fold-pre');
    if (!pre) {
        pre = document.createElement('div');
        pre.className = 'ofai-fold-pre';
        wrap.appendChild(pre);
    }
    const shown = (!expanded && full.length > RESULT_PREVIEW) ? full.slice(0, RESULT_PREVIEW) + '…' : full;
    if (pre.textContent !== shown) pre.textContent = shown;
    let btn = wrap.querySelector('.ofai-fold-more');
    if (full.length > RESULT_PREVIEW) {
        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ofai-fold-more';
            wrap.appendChild(btn);
        }
        btn.dataset.flagKey = flagKey;
        btn.textContent = expanded ? '收起全文' : '展开全文';
    } else if (btn) {
        btn.remove();
    }
}

export function ensureLabeledWrap(body, className, labelText) {
    let label = body.querySelector(':scope > .ofai-fold-label[data-for="' + className + '"]');
    if (!label) {
        label = document.createElement('div');
        label.className = 'ofai-fold-label';
        label.dataset.for = className;
        body.appendChild(label);
    }
    if (label.textContent !== labelText) label.textContent = labelText;
    let wrap = body.querySelector(':scope > .' + className);
    if (!wrap) {
        wrap = document.createElement('div');
        wrap.className = className;
        body.appendChild(wrap);
    }
    return wrap;
}

// 正在运行的工具 part.id -> 开始时间。
// 目的：工具卡在 running 状态时界面上必须能看出已经等了多久，
// 否则"工具正在运行中"五分钟和半秒长得一模一样，根因无从判断。
export const runningSince = new Map();
export const runningMisses = new Map();
export let runningTicker = null;

export function markToolRunning(part) {
    if (!part || part.id == null) return;
    const key = String(part.id);
    if (!runningSince.has(key)) runningSince.set(key, Date.now());
    startRunningTicker();
}

export function clearToolRunning(part) {
    if (!part || part.id == null) return;
    runningSince.delete(String(part.id));
    runningMisses.delete(String(part.id));
    if (!runningSince.size) stopRunningTicker();
}

export function toolElapsedOf(part) {
    if (!part || part.id == null) return 0;
    const t0 = runningSince.get(String(part.id));
    return t0 ? (Date.now() - t0) : 0;
}

// 元素找不到就计数；连续 15 次（约 15 秒）都找不到说明这个 part 已经被丢弃
// （generate.js 会直接 splice 掉没人认领的 running part），把表清掉别让定时器空转。
export const RUNNING_MISS_LIMIT = 15;

export function findPartById(id) {
    const key = String(id);
    const msgs = (OFAI && Array.isArray(OFAI.convHistory)) ? OFAI.convHistory : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
        const parts = msgs[i] && msgs[i].parts;
        if (!Array.isArray(parts)) continue;
        for (let j = 0; j < parts.length; j++) {
            if (parts[j] && String(parts[j].id) === key) return parts[j];
        }
    }
    return null;
}

export function tickRunningTools() {
    if (!runningSince.size) { stopRunningTicker(); return; }
    if (typeof document === 'undefined' || !document.querySelector) return;
    for (const key of [...runningSince.keys()]) {
        let fold = null;
        try {
            fold = document.querySelector('.ofai-fold.ofai-proc[data-part-id="' + cssEscape(key) + '"]');
        } catch { fold = null; }
        if (!fold) {
            const n = (runningMisses.get(key) || 0) + 1;
            if (n >= RUNNING_MISS_LIMIT) { runningSince.delete(key); runningMisses.delete(key); }
            else runningMisses.set(key, n);
            continue;
        }
        runningMisses.delete(key);
        const call = fold.querySelector(':scope > .ofai-fold-body > .ofai-fold-call');
        if (!call) continue;
        // 认名字用 part 本身，不要拿 DOM 标题猜（标题是"读取 xxx"这种门面文案）。
        const part = findPartById(key);
        const name = (part && part.name) || '工具';
        const text = toolCallLine(name, true, toolElapsedOf({ id: key }));
        if (call.textContent !== text) call.textContent = text;
    }
    if (!runningSince.size) stopRunningTicker();
}

export function startRunningTicker() {
    if (runningTicker) return;
    const win = (typeof window !== 'undefined') ? window : null;
    if (!win || typeof win.setInterval !== 'function') return;
    runningTicker = win.setInterval(() => {
        try { tickRunningTools(); } catch { /* 计时显示失败不影响工具本身 */ }
    }, 1000);
}

export function stopRunningTicker() {
    if (!runningTicker) return;
    try { ((typeof window !== 'undefined') ? window : globalThis).clearInterval(runningTicker); } catch { /* ignore */ }
    runningTicker = null;
}

// 标签页切到后台时停掉秒数刷新：后台没人看，而且一直跑的计时器会把"整页定时器链"
// 拉长 —— 进了"1 次/分钟"那一档会连累真正干活的等待、超时、落盘、同步。
// 回前台再接着跑（秒数按 runningSince 里的真实开始时间算，不会显示错）。
export function pauseRunningTicker() {
    stopRunningTicker();
}

export function resumeRunningTicker() {
    if (runningSince.size) startRunningTicker();
}

/**
 * 工具块内容的"指纹"。内容没变就跳过重建 —— 运行中每帧都会重画，
 * 而工具结果往往几帧都不动，重建整棵子树是纯浪费。
 * 取长度 + 首尾片段就够：真实变化（新文本追加、状态跳转）必然改变其中之一。
 */
export function toolBodySig(part) {
    const s = (v) => (v == null ? '' : String(v));
    const body = s(part.error) || s(part.result);
    return [
        part.status || '',
        s(part.name),
        s(part.args).length,
        s(part.args).slice(-80),
        body.length,
        body.slice(-80),
        s(part.oldContent).length,
        s(part.newContent).length,
        part.argsOpen ? '1' : '0',
        part.resultOpen ? '1' : '0',
        part.diffOpen ? '1' : '0',
    ].join('\u0001');
}

/**
 * 清空折叠块内容并让它可以按需重建。
 * 收起的折叠块不值得占 DOM：用户看到的只有标题行，内容建出来纯属浪费内存和渲染时间。
 * 展开时由 patchToolBody / patchFoldText 重建，并恢复上次的折叠内滚动位置。
 */
export function clearFoldBody(body) {
    if (!body) return;
    body.textContent = '';
    body._ofaiLazy = true;
}

export function patchToolBody(body, part) {
    const sig = toolBodySig(part);
    const hasContent = body.childElementCount > 0;
    // 已经建好、内容也没变：跳过整棵子树的重建。
    // 运行中每帧都会走到这里，而工具结果常常好几帧不动。
    if (hasContent && !body._ofaiLazy && body.dataset.ofaiSig === sig) return;
    body.dataset.ofaiSig = sig;
    body._ofaiLazy = false;
    const unbounded = isUnboundedFoldBody(body);
    if (!unbounded) bindFoldScroll(body, part);
    const keep = unbounded ? 0 : captureFoldScroll(body, part);
    let call = body.querySelector(':scope > .ofai-fold-call');
    if (!call) {
        call = document.createElement('div');
        call.className = 'ofai-fold-label ofai-fold-call';
        safeInsertBefore(body, call, body.firstChild);
    }
    const callText = toolCallLine(part.name, part.status === 'running', toolElapsedOf(part));
    if (call.textContent !== callText) call.textContent = callText;
    // 参数：给一行行的人话键值；脚本/内容那种大块正文挪到单独一节，别挤在参数里
    const bodyField = toolBodyField(part.args);
    const argsForShow = (bodyField && part.args && typeof part.args === 'object')
        ? Object.fromEntries(Object.entries(part.args).filter(([k]) => k !== bodyField.key))
        : part.args;
    const argsWrap = ensureLabeledWrap(body, 'ofai-fold-args', '参数');
    const argsText = formatArgsLines(argsForShow, part.name);
    patchExpandableWrap(argsWrap, argsText || (part.status === 'running' ? '（参数生成中…）' : '（无参数）'), part, 'argsOpen');
    // 脚本/正文单独一节，排在「结果」前面（老消息里结果先建好，所以这里显式挪位）
    let codeWrap = body.querySelector(':scope > .ofai-fold-code');
    let codeLabel = body.querySelector(':scope > .ofai-fold-label[data-for="ofai-fold-code"]');
    if (bodyField) {
        codeWrap = ensureLabeledWrap(body, 'ofai-fold-code', bodyField.label);
        codeLabel = body.querySelector(':scope > .ofai-fold-label[data-for="ofai-fold-code"]');
        const resLabel = body.querySelector(':scope > .ofai-fold-label[data-for="ofai-fold-result"]');
        if (resLabel) {
            if (codeLabel) body.insertBefore(codeLabel, resLabel);
            body.insertBefore(codeWrap, resLabel);
        }
        patchExpandableWrap(codeWrap, bodyField.text, part, 'bodyOpen');
    } else if (codeWrap || codeLabel) {
        if (codeWrap) codeWrap.remove();
        if (codeLabel) codeLabel.remove();
    }
    const resWrap = ensureLabeledWrap(body, 'ofai-fold-result', part.error ? '错误' : '结果');
    patchExpandableWrap(resWrap, part.error || part.result || (part.status === 'running' ? '执行中，等待结果…' : ''), part, 'resultOpen');
    if (part.oldContent != null || part.newContent != null) {
        const diffWrap = ensureLabeledWrap(body, 'ofai-fold-diff', '差异');
        patchExpandableWrap(diffWrap, miniDiffText(part.oldContent || '', part.newContent || '', 12) || '（无行级差异）', part, 'diffOpen');
    }
    if (!unbounded) restoreFoldScroll(body, part, keep);
}

export function createFoldElement(part) {
    const fold = document.createElement('div');
    fold.className = 'ofai-fold ofai-proc ofai-fold-' + (part.kind || 'tool');
    fold.dataset.partId = String(part.id);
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

export function messageRoot(el) {
    return (el && el.closest && el.closest('.ofai-msg')) || el;
}

// partId -> 元素的缓存，按消息根元素分组（WeakMap 随元素回收）。
// 原实现每次查找都 querySelectorAll 枚举整条消息的所有后代，
// 而 paintMountedParts 会对每个 part 各查一次 —— 每帧 O(parts × 全元素)，
// 工具调用多的消息正好命中，是流式卡顿的主因。
export const partElCache = new WeakMap();

export function partMapFor(root) {
    if (!root) return null;
    let m = partElCache.get(root);
    if (m) return m;
    m = { fold: new Map(), body: new Map() };
    try {
        const all = root.querySelectorAll('[data-part-id]');
        for (let i = 0; i < all.length; i++) {
            const el = all[i];
            const pid = el.dataset ? el.dataset.partId : null;
            if (pid == null || pid === '') continue;
            const key = String(pid);
            if (el.classList && el.classList.contains('ofai-msg-body')) {
                if (!m.body.has(key)) m.body.set(key, el);
            } else if (el.classList && el.classList.contains('ofai-fold')) {
                if (!m.fold.has(key)) m.fold.set(key, el);
            }
        }
    } catch { /* 枚举失败就当空缓存，后面会退回原始查找 */ }
    partElCache.set(root, m);
    return m;
}

// DOM 结构变动后调用，避免缓存指向已移除的元素
export function invalidatePartEls(scope) {
    const root = messageRoot(scope);
    if (root) partElCache.delete(root);
}

export function findFoldEl(scope, partId) {
    const root = messageRoot(scope);
    if (!root || partId == null || partId === '') return null;
    const key = String(partId);
    const cached = partMapFor(root).fold.get(key);
    if (cached && cached.parentNode) return cached;
    if (cached) partElCache.delete(root);
    // 回退：缓存未命中时按原逻辑精确查找（不枚举整条消息）
    const direct = root.querySelector('.ofai-fold[data-part-id="' + cssEscape(key) + '"]');
    if (direct) return direct;
    return null;
}

export function cssEscape(s) {
    return String(s).replace(/["\\]/g, '\\$&');
}

export function isChildNode(parent, node) {
    return !!(parent && node && node.parentNode === parent);
}

export function safeInsertBefore(parent, node, ref) {
    if (!parent || !node) return;
    const refNode = isChildNode(parent, ref) ? ref : null;
    if (node.parentNode === parent && node.nextSibling === refNode) return;
    try {
        if (refNode) parent.insertBefore(node, refNode);
        else parent.appendChild(node);
    } catch {
        try { parent.appendChild(node); } catch { /* ignore */ }
    }
}

export function patchFoldElement(fold, part, msg) {
    const kind = part.kind;
    fold.className = 'ofai-fold ofai-proc ofai-fold-' + kind
        + (part.status === 'failed' ? ' ofai-fold-failed' : '')
        + (part.status === 'running' ? ' ofai-fold-running' : '');
    const hdr = fold.querySelector(':scope > .ofai-fold-header');
    const body = fold.querySelector(':scope > .ofai-fold-body');
    if (!hdr || !body) return;
    const arrow = hdr.querySelector('.arrow');
    const titleEl = hdr.querySelector('.ofai-fold-title');
    let statusEl = hdr.querySelector('.ofai-fold-status');
    const open = isPartOpen(part);
    arrow.classList.toggle('open', open);
    body.classList.toggle('open', open);

    if (kind === 'thinking') {
        const title = thinkTitle(part, msg);
        if (titleEl.textContent !== title) titleEl.textContent = title;
        if (statusEl) statusEl.remove();
        body.classList.remove('ofai-fold-pre');
        if (!open) {
            // 收起状态：内容不值得留在 DOM 里，展开时再建。
            if (body.firstChild) clearFoldBody(body);
        } else {
            patchFoldText(body, part, part.text || '');
        }
        return;
    }
    if (kind === 'tool') {
        const glance = toolGlance(part.name, part.args);
        // 已经查过名字的，就用名字：worldbooks/书/12 这种行标题用户读不懂
        const target = String((part.args && (part.args.target || part.args.path)) || '').trim();
        const niceGlance = (titleEl.dataset.ofaiNicePath === target && titleEl.dataset.ofaiNice) || '';
        // 运行中这行就是“活的进度条”：从工具名/第一个参数增量出现起改成正在编辑/读取中，
        // 完成后同一位置回到既有“动词 + 对象”，不新建第二条记录。
        const title = part.status === 'running'
            ? toolRunningTitle(part.name, niceGlance || glance)
            : toolFoldTitle(part.name, niceGlance || glance);
        if (titleEl.textContent !== title) titleEl.textContent = title;
        syncToolLiveSweep(titleEl, part.status === 'running');
        if (!niceGlance) upgradeGlanceTitle(titleEl, target);
        const running = part.status === 'running';
        const st = statusLabel(part.status);
        if (running) {
            if (!statusEl) {
                statusEl = document.createElement('span');
                hdr.appendChild(statusEl);
            }
            // 从旧版本运行中的文字节点升级，或从等待图标切到别的状态再切回来，都重建图标；
            // 同一个运行节点每帧重画时连属性都不重写：不让流式刷新重启旋转，也不重复触发 status 播报。
            if (statusEl.dataset.ofaiMark !== 'wait') {
                statusEl.className = 'ofai-fold-status run ofai-tool-wait';
                statusEl.setAttribute('role', 'status');
                statusEl.setAttribute('aria-label', '工具正在执行');
                statusEl.title = '工具正在执行';
                statusEl.dataset.ofaiMark = 'wait';
                statusEl.innerHTML = iconSvg('loader-circle', 14);
            }
        } else if (st) {
            if (!statusEl) {
                statusEl = document.createElement('span');
                hdr.appendChild(statusEl);
            }
            statusEl.removeAttribute('role');
            statusEl.removeAttribute('aria-label');
            statusEl.removeAttribute('title');
            statusEl.className = 'ofai-fold-status'
                + (part.status === 'failed' ? ' fail' : '')
                + (part.status === 'success' ? ' ok' : '')
                + (part.status === 'discarded' ? ' discard' : '')
                + (part.status === 'aborted' ? ' discard' : '')
                + (part.status === 'pending' ? ' pending' : '');
            // 成功画对勾图标，其余状态本来就是文字（失败 / 待确认 / 已丢弃…）
            if (part.status === 'success') {
                if (statusEl.dataset.ofaiMark !== 'check') {
                    statusEl.dataset.ofaiMark = 'check';
                    statusEl.innerHTML = iconSvg('check', 12);
                }
            } else if (statusEl.dataset.ofaiMark) {
                statusEl.dataset.ofaiMark = '';
                statusEl.textContent = st;
            } else if (statusEl.textContent !== st) {
                statusEl.textContent = st;
            }
        } else if (statusEl) {
            statusEl.remove();
        }
        // 收起状态：不建内容，已经建过就清掉（省 DOM、省内存）。
        // 内容没变时也不重建 —— 运行中每帧都会重画，而结果往往几帧不动。
        const built = body.childElementCount > 0 && !body._ofaiLazy;
        if (!open) {
            if (built) clearFoldBody(body);
        } else if (!built || body.dataset.ofaiSig !== toolBodySig(part)) {
            patchToolBody(body, part);
        }
        return;
    }
}
