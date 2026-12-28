// 对话区滚动进度：落盘 + 恢复 + 贴底/手势
//
// 从 ui/conversation.js 整段搬出来的（原样搬运，没有改逻辑）。

import { renderMessageAttachments, userCopyText } from '../../src/attach.js';
import { renderMessageQuotes } from '../../src/select-insert.js';
import { executeCodexActions } from '../../src/tools.js';
import {
    convScrollProgress, flushConvScrollNow, recordConvScroll, scheduleSessionSave, setConvScrollDom,
    setConvScrollSaveHook,
    setEntityPulledHook,
    getConversation,
} from '../../src/persist.js';
import { onBgHide } from '../../src/bg-keepalive.js';
import { assistantPromptText } from '../../src/prompt.js';
import { floorMidOf, markFloorsRestored, markFloorsRetracted } from '../../src/merge-session.js';
import { activeRuns, runForConv } from '../../src/runs.js';
import { OFAI, applySession, createEmptySession, isHiddenConvMsg, toast } from '../../src/state.js';
import { redoEntry, undoLastDirect } from '../../src/undo.js';
import { resolveWriteConfirm } from '../../src/apply-policy.js';
import { $, escapeHtml, parseStreamingFuncCalls, parseThinkingAndBody, showConfirm, stripCodexTags } from '.././dom.js';
import { miniDiffText, renderDiffInto, showDiffModal } from '.././diff.js';
import { addLog, failToast, setStatus } from '.././log.js';
import { renderAssistantBody } from '.././render.js';
import { perfStart, perfSnapshot, perfReset } from '../../src/perf.js';
import { scanPartialToolArgs } from '../../src/stream-edit-preview.js';
import { iconEl, iconSvg } from '.././icons.js';
import { formatFoldDuration, processFoldTitle, toolCallLine, toolFoldTitle, toolGlance, toolGroupFoldTitle, workerTypeLabel } from '.././labels.js';
import { uid } from '../../src/util.js';
import {
    changesForMessage,
    paintChangesCard,
    pathFromAttrs,
    pendingWriteActions,
    syncAssistantChanges,
} from '.././changes.js';

import { renderMessageAt, renderConversationInner, formatArgs, restoreFoldScroll, patchFoldText, patchExpandableWrap, markToolRunning, clearToolRunning, clearFoldBody, patchToolBody } from './cards.js';
import { syncChildList, materializeChunks, renderAssistantMessage } from './pending.js';

/**
 * 这三个值拆开之后会被别的文件写（滚动恢复 id / 流式重绘的 raf 句柄），
 * 而 ESM 导出的绑定只读 —— 收进对象，`ST.x = …` 在任何文件里都合法。
 */
export const ST = {
    convScrollPendingRestoreId: '',
    streamPaintRaf: 0,
    streamPaintQueued: null,
};

// 供基准页读取分段耗时（只在 window.__ofaiPerf 上暴露，不影响运行）
try {
    if (typeof window !== 'undefined') window.__ofaiPerf = { snapshot: perfSnapshot, reset: perfReset };
} catch { /* ignore */ }

export const RESULT_PREVIEW = 800;
export const STICK_PX = 64;
export const FOLD_DRAG_PX = 8;

export let convStickToBottom = true;
export let convBarDragging = false;
export let convGestureUntil = 0;
export let convProgTop = null;
export let overlayStickToBottom = true;
export let overlayBarDragging = false;
export let overlayGestureUntil = 0;
export let overlayProgTop = null;
// 用户真正接管视口的代次：只有发生非程序性的实际滚动、离开贴底区（或主动滚进内层
// 可滚动块）才加一。骨架填充时高度先塌再长可能让“现在是否贴底”暂时失真，但不会
// 改变这个意愿代次；异步填充收尾用它判断进场时的贴底许可是否仍有效。
export let convViewportEpoch = 0;
export let overlayViewportEpoch = 0;
export let foldPress = null;
export let convPtrDocBound = false;
export let dragConv = null;

// ── 对话区滚动进度：落盘 + 恢复 ─────────────────────────────────────────
// 存的形态见 persist.js：{ bottom: 距底部像素, height, msgs, at }，按对话 id 存在
// 既有偏好通道里（settings.convScroll）。这里只负责"从真实 DOM 量/放"。
//
// 用**距底部**而不是距顶部：聊天区越往下越新，而距顶部会被"后面追加的内容"整段平移。
// 注意 #ofai-conv 是普通 column 布局（overflow-anchor: none，不是 column-reverse），
// 所以距底部要自己算：scrollHeight - scrollTop - clientHeight。
export let convScrollTrackedId = '';
// 已经给某条对话做过一次"等布局稳定再放位置"了（避免反复任务）
export let convScrollRestoreAskedId = '';
export let convScrollRestoreDebounce = 0;
export let convScrollTrackingReady = false;

// 「这条对话记着的位置**还没放回 DOM**」的闸。
//
// 为什么必须有：刷新后建界面时，渲染路径会**按惯例先跟到底**
// （createSidebar → renderConversation({pin:true}) → pinConversation → scrollConvToBottom），
// 而 `scrollConvToBottom` 会顺手记一笔"用户现在在底部"。这一笔正好落在
// "从库里读回了位置、但还没放回去"的那个窗口里，于是把用户存的位置**覆盖成 0**——
// 紧接着的恢复拿到的就是 0，表现为"位置丢了、被拽到底部"（实测：库里 900px → 恢复后 0px）。
//
// 所以：只要这条对话还有没放回去的记录，就先别记进度；真正放回 DOM 之后立刻撤闸。
// 撤闸之后一切照旧（用户滚到底、发消息跟到底，都会正常记录）。

export function distFromBottomOf(el) {
    return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

/** 该给哪条对话记进度：正在看的那条（只读预览时是预览那条），量不到就不记。 */
export function scrollTrackConvId() {
    return (OFAI.viewConversation && OFAI.viewConversation.id) || OFAI.currentConversationId || '';
}

/**
 * 从真实 DOM 量一笔进度并交给 persist 落盘。
 * hot=true 用于"切对话 / 页面隐藏"这类必须立刻落的场合。
 */
export function captureConvScrollNow(hot, id) {
    const cid = String(id || scrollTrackConvId() || '');
    if (!cid) return false;
    // 这条对话还有没放回去的位置：此刻 DOM 上的位置是"刚画出来的默认位置"（多半是底部），
    // 不是用户的选择 —— 记下来会把存着的位置覆盖掉，恢复就成了"恢复到底部"。
    // 见 ST.convScrollPendingRestoreId 的说明。
    // 测试台反向对照（生产永不设置）：__ofaiBreak.pinClobber = true → 装回"跟到底照样记一笔"
    // 的旧行为，用来证明 ② 那条断言真的在盯（开了它，位置必然被覆盖成 0）。
    const pinClobberBreak = !!(globalThis.__ofaiBreak && globalThis.__ofaiBreak.pinClobber);
    if (!pinClobberBreak && cid === ST.convScrollPendingRestoreId) return false;
    const el = convEl();
    if (!el) return false;
    const bottom = distFromBottomOf(el);
    const msgs = (OFAI.convHistory || []).length;
    return recordConvScroll(cid, bottom, el.scrollHeight, { msgs, hot: hot === true });
}

// 切对话之前 persist.js 会调这个 hook：**必须在换 DOM 之前**把上一条的进度收下来。
setConvScrollSaveHook(() => { captureConvScrollNow(true, convScrollTrackedId); });

// 按需同步把"这一条已经从服务器拉回来了"告诉我们时，重画一次。
// 触发条件很窄：用户已经切走就不画（否则会把别人正在看的东西换掉）。
setEntityPulledHook(async (info) => {
    if (!info || info.kind !== 'conv') return;
    if (String(info.id) !== String(OFAI.currentConversationId)) return;
    try {
        const conv = await getConversation(String(info.id));
        if (!conv) return;
        applySession(conv.session || createEmptySession());
        renderConversation();
        // 刷新界面会让这条记录被保存（storePut → 标脏 → 刚记的摘要被一起清掉），
        // 于是"下次打开"又会整个重拉一遍 —— 明明内容就是刚拉下来的这一份。
        // 这里补记一次，把摘要重新对齐到刚拉到的内容。
        if (info.digest) {
            try {
                const p = await import('../../src/persist.js');
                if (p && typeof p.recordSyncMetaDigest === 'function') {
                    void p.recordSyncMetaDigest('conv', String(info.id), String(info.digest), {
                        updatedAt: conv.updatedAt,
                    }).catch(() => {});
                }
            } catch { /* 补记失败只是下次多拉一次，不影响这次 */ }
        }
    } catch (e) {
        addLog('按需同步后刷新对话失败', e && e.message ? e.message : String(e));
    }
});

// 页面隐藏 / 要被冻结 / 卸载之前补一次。
// 为什么不能只靠滚动事件：滚动是节流的，最后那半秒可能还挂在定时器上，而隐藏标签页的
// 定时器会被浏览器压到 1 次/分钟甚至直接冻结 —— 不补这一下就白丢了。
onBgHide(() => { flushConvScrollNow(); captureConvScrollNow(true); });

// 页面要走了（刷新/关标签）也补一次。visibilitychange 在部分场景拿不到（桌面端关标签页），
// pagehide 是这条链上最可靠的一个信号。
export function bindConvScrollUnloadFlush() {
    if (convScrollTrackingReady || typeof window === 'undefined') return;
    convScrollTrackingReady = true;
    window.addEventListener('pagehide', () => { flushConvScrollNow(); captureConvScrollNow(true); });
}

/**
 * 等对话区**真的画完**再把滚动位置放回去。
 *
 * 为什么不固定延时：位置是"距底部 N 像素"这种绝对量，必须等 scrollHeight 出来才成立
 * （内容还没排版时所有元素高度都是 0，scrollTop 只能设成 0，看起来就是"恢复失败"）。
 * 而"画完"没有事件可等，所以用条件轮询，四个条件同时成立才算数：
 *   ① #ofai-conv 在，且画的是这条对话；② 里面有条目（不是欢迎页）；
 *   ③ scrollHeight 远大于 clientHeight（内容真的把高度撑出来了，而不是全是 0）；
 *   ④ scrollHeight **连续两帧没变**（最后一批块级内容/图片的高度已经落定）。
 * 上限 4 秒：超时就按当下的高度放一次（钳到有效范围），并如实返回 false ——
 * 宁可"放到差不多的位置"，也不要一直不恢复。
 */
export function whenConversationRendered(id, timeoutMs = 4000) {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        let lastHeight = -1;
        let stable = 0;
        const attempt = () => {
            const el = convEl();
            const showing = !OFAI.viewConversation || String(OFAI.viewConversation.id) === String(id);
            if (el && showing && el.scrollHeight > 0) {
                if (el.scrollHeight === lastHeight) stable += 1;
                else stable = 0;
                lastHeight = el.scrollHeight;
                const hasContent = !!el.firstElementChild && !el.querySelector(':scope > .ofai-welcome');
                const grown = el.scrollHeight - el.clientHeight > 4;
                if (hasContent && (grown || stable >= 2)) { resolve('ready'); return; }
            }
            if (Date.now() - startedAt >= timeoutMs) { resolve(el ? 'timeout' : 'no-dom'); return; }
            // 每 50ms 看一眼即可；这个循环最多活 4 秒，且只在恢复那一次跑。
            setTimeout(attempt, 50);
        };
        attempt();
    });
}

/**
 * 把某个对话的滚动进度放回去。
 * @returns {Promise<boolean>} 真的把位置落到 DOM 上了才 true（超时后放的那次算 false）。
 */
export async function restoreConversationScroll(id) {
    const cid = String(id || OFAI.currentConversationId || '');
    // 恢复过程的轨迹（**常驻**，不是临时调试）：这条链上有"等布局""换会话""量不到"几个
    // 容易互相打架的点，出问题时必须能一眼看出是哪一步放弃的。只在 globalThis 上留最近 40 条。
    const trace = (why) => {
        try {
            const list = globalThis.__ofaiRestoreTrace = globalThis.__ofaiRestoreTrace || [];
            list.push({ id: cid, why, at: Date.now() });
            if (list.length > 40) list.splice(0, list.length - 40);
        } catch { /* ignore */ }
    };
    if (!cid) { trace('no-id'); return false; }
    const rec = convScrollProgress(cid);
    if (!rec) {
        // 没记录 = 没有"待放回去的位置"：把闸撤掉，让"跟到底"这类程序性滚动照常被记下来。
        if (ST.convScrollPendingRestoreId === cid) ST.convScrollPendingRestoreId = '';
        trace('no-record');
        return false;
    }
    trace('begin bottom=' + rec.bottom);
    const status = await whenConversationRendered(cid);
    trace('rendered=' + status);
    const el = convEl();
    if (!el) { trace('no-dom'); if (convScrollRestoreAskedId === cid) convScrollRestoreAskedId = ''; return false; }
    // 等的过程中用户换去别处看了：别把位置放到不属于它的列表上
    if (scrollTrackConvId() !== cid) {
        trace('switched-away to=' + scrollTrackConvId());
        // 这次没放成 —— 把"已经问过"的标记清掉，等这条对话重新画出来时还能再试一次。
        if (convScrollRestoreAskedId === cid) convScrollRestoreAskedId = '';
        return false;
    }
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    // ⚠️ 记录里存的是**距底部**的像素（bottom），而 scrollTop 是**距顶部**的：
    // 两者是反向的，必须换算 scrollTop = max - bottom。
    // （这里曾经直接把 bottom 赋给 scrollTop，症状是"位置被放到距顶部 900px"，
    //  而用户要的是"距底部 900px" —— 实测被 ② 那条断言抓住。）
    const wantBottom = Math.min(Number(rec.bottom) || 0, max);
    const target = max - wantBottom;
    trace('apply max=' + max + ' wantBottom=' + wantBottom + ' scrollTop=' + target + ' from=' + Math.round(el.scrollTop));
    if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target;
    // 位置不在底部附近就把"跟随到底"关掉，否则流式输出每来一段都会把用户拽回底部；
    // 判断阈值跟滚动时用的 STICK_PX 是同一个，行为一致。
    convStickToBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) <= STICK_PX;
    // 放回去了 → 撤掉"别记进度"的闸，并把这个节点记成"已经放过一次"。
    // 标记打在**节点**上（不是对话 id 上）：节点被重建之后要重新放一次，
    // 那时闸会在渲染路径里重新立起来（见 renderConversationInner 开头）。
    if (ST.convScrollPendingRestoreId === cid) ST.convScrollPendingRestoreId = '';
    try { el.dataset.ofaiScrollApplied = cid; } catch { /* 打不上标记不影响恢复本身 */ }
    // 放完把"等布局稳定"的任务清掉：渲染路径会再调一次 requestConvScrollRestore，
    // 不清的话每次重绘都会重新排一个 4 秒的轮询。
    if (convScrollRestoreAskedId === cid) convScrollRestoreAskedId = '';
    return status === 'ready';
}

// 节流：50 条会话切换会连着来，这里只留最后一次的等待（真正的裁到 10 条在 persist 那边）
export function requestConvScrollRestore(id) {
    const cid = String(id || OFAI.currentConversationId || '');
    if (!cid) return;
    if (!convScrollProgress(cid)) return;
    if (convScrollRestoreAskedId === cid) return;
    convScrollRestoreAskedId = cid;
    if (convScrollRestoreDebounce) clearTimeout(convScrollRestoreDebounce);
    convScrollRestoreDebounce = setTimeout(() => {
        convScrollRestoreDebounce = 0;
        restoreConversationScroll(cid).catch(() => { /* 恢复不了不影响别的 */ });
    }, 30);
}

// 把 DOM 那一半交给 persist.js：启动恢复（recoverResumePosition）走的是它注册的这个函数，
// 这样 persist.js 不需要 import 本模块（静态 import 会形成 persist ↔ conversation 的环）。
setConvScrollDom({ restore: restoreConversationScroll });

/** 测试台/诊断用：这一份记录到底是多少。 */
export function convScrollSnapshot() {
    return convScrollProgress(convScrollTrackConvIdSafe());
}

export function convScrollTrackConvIdSafe() {
    try { return scrollTrackConvId(); } catch { return ''; }
}

export function nextPartId(msg) {
    msg._partSeq = (msg._partSeq || 0) + 1;
    return 'p' + msg._partSeq;
}

export function syncDraftContent(msg) {
    msg.content = (msg.parts || []).filter((p) => p.kind === 'text').map((p) => p.text).join('\n\n');
}

export function convEl() {
    return $('ofai-conv');
}

export function overlayConvEl() {
    return $('ofai-agent-overlay-conv');
}

export function isOverlayConv(el) {
    return !!(el && el.id === 'ofai-agent-overlay-conv');
}

export function distFromBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export function onUserMovedConv(el) {
    if (!el) return;
    if (isOverlayConv(el)) overlayStickToBottom = distFromBottom(el) <= STICK_PX;
    else convStickToBottom = distFromBottom(el) <= STICK_PX;
}

export function isUnboundedFoldBody(body) {
    if (!body || !body.matches) return false;
    return body.matches('.ofai-fold-process > .ofai-fold-body, .ofai-fold-tools > .ofai-fold-body');
}

export function isInnerScroller(el) {
    if (!el || !el.closest) return false;
    if (el.closest('.ofai-codex-content, .ofai-diff-inline, .ofai-code pre')) return true;
    const foldBody = el.closest('.ofai-fold-body.open');
    if (!foldBody || isUnboundedFoldBody(foldBody)) return false;
    return true;
}

export function pauseConvFollowFor(el) {
    const conv = el && el.closest ? el.closest('.ofai-conv') : el;
    if (!conv) return;
    if (isOverlayConv(conv)) {
        overlayStickToBottom = false;
        overlayGestureUntil = Date.now() + 200;
        overlayViewportEpoch++;
    } else {
        convStickToBottom = false;
        convGestureUntil = Date.now() + 200;
        convViewportEpoch++;
    }
}

/** 某个对话视口的用户接管代次。叠层子 Agent 与会话主列表各记各的。 */
export function viewportIntentEpoch(el) {
    return isOverlayConv(el) ? overlayViewportEpoch : convViewportEpoch;
}

export function scrollConvToBottom(el) {
    if (!el) return;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - max) <= 1) {
        if (isOverlayConv(el)) overlayProgTop = el.scrollTop;
        else convProgTop = el.scrollTop;
        // 已经在底部：也要记一笔，否则"用户滚回底部"这件事进不了存储，
        // 下次恢复会停在他滚到底之前的位置（那是错的）。
        if (!isOverlayConv(el)) captureConvScrollNow(false);
        return;
    }
    el.scrollTop = el.scrollHeight;
    if (isOverlayConv(el)) overlayProgTop = el.scrollTop;
    else { convProgTop = el.scrollTop; captureConvScrollNow(false); }
}

export function pinConversation() {
    convStickToBottom = true;
    convGestureUntil = 0;
    const el = convEl();
    if (el) scrollConvToBottom(el);
}

export function pinOverlayConversation() {
    overlayStickToBottom = true;
    overlayGestureUntil = 0;
    const el = overlayConvEl();
    if (el) scrollConvToBottom(el);
}

export function markUserConvGesture(el) {
    if (isOverlayConv(el)) overlayGestureUntil = Date.now() + 160;
    else convGestureUntil = Date.now() + 160;
    if (el) onUserMovedConv(el);
    // 顺手把进度记一笔（节流在 persist 那边，这里不会每帧写设置）
    if (!isOverlayConv(el)) captureConvScrollNow(false);
}

export function maybeScrollConversation() {
    if (!convStickToBottom || convBarDragging) return;
    if (Date.now() < convGestureUntil) return;
    const el = convEl();
    if (el) scrollConvToBottom(el);
}

export function maybeScrollOverlay() {
    if (!overlayStickToBottom || overlayBarDragging) return;
    if (Date.now() < overlayGestureUntil) return;
    const el = overlayConvEl();
    if (el) scrollConvToBottom(el);
}

export function historyFromConv(conv) {
    const handle = conv && conv.dataset ? conv.dataset.ofaiWorker : '';
    if (handle) {
        const worker = (OFAI.workers || []).find((w) => w.handle === handle);
        return worker?.convHistory || [];
    }
    return OFAI.convHistory;
}

export function isPartOpen(part) {
    if (!part) return false;
    if (part.userToggled) return !!part.open;
    if (part.autoExpanded) return true;
    if (part.open != null) return !!part.open;
    return part.kind === 'text';
}

export function applyAutoExpand(msg, activePart) {
    if (!msg || !activePart) return;
    if (activePart.kind === 'text') return;
    (msg.parts || []).forEach((p) => {
        if (p === activePart) {
            // 正在接收的这一段默认展开（工具参数/执行中、当前思考），但用户手动收起后要尊重。
            // isPartOpen 先看 autoExpanded，再看 open；以前这里只收起了旧的段，从没展开新的，
            // 于是流式草稿只剩一个 48px 的折叠标题，正文/工具内容全程不可见。
            if (!p.userToggled) p.autoExpanded = true;
            return;
        }
        if (p.userToggled) return;
        if (p.kind === 'text') return;
        p.autoExpanded = false;
        p.open = false;
    });
}

export function settleAutoFoldsOnComplete(msg) {
    const parts = msg.parts || [];
    parts.forEach((p) => {
        if (p.userToggled) {
            p.autoExpanded = false;
            return;
        }
        p.autoExpanded = false;
        p.open = p.kind === 'text';
    });
    if (msg._uiFolds) {
        Object.keys(msg._uiFolds).forEach((k) => {
            const st = msg._uiFolds[k];
            if (st && st.userToggled) return;
            msg._uiFolds[k] = { open: false, userToggled: false };
        });
    }
}

export function findPart(msgIdx, partId, conv) {
    const hist = historyFromConv(conv);
    const msg = hist[Number(msgIdx)];
    if (!msg || partId == null || partId === '') return { msg: null, part: null };
    const part = (msg.parts || []).find((p) => String(p.id) === String(partId));
    return { msg, part };
}

export function wrapperFoldKey(fold) {
    if (fold && fold.dataset && fold.dataset.foldKey) return fold.dataset.foldKey;
    const kind = fold && fold.dataset ? fold.dataset.foldKind : '';
    if (kind === 'process') return 'process';
    if (kind === 'tools') return 'tools:' + (fold.dataset.groupId || '0');
    return '';
}

export function wrapperFoldOpen(msg, key) {
    const st = msg && msg._uiFolds && msg._uiFolds[key];
    if (st && st.userToggled) return !!st.open;
    return !!(msg && msg.draft);
}

export function toggleWrapperFold(msg, fold) {
    if (!msg || !fold) return;
    const key = wrapperFoldKey(fold);
    if (!key) return;
    if (!msg._uiFolds) msg._uiFolds = {};
    const next = !wrapperFoldOpen(msg, key);
    msg._uiFolds[key] = { open: next, userToggled: true };
    applyFoldOpenDom(fold, next);
}

export function applyFoldOpenDom(fold, open, part) {
    if (!fold) return;
    const body = fold.querySelector(':scope > .ofai-fold-body');
    const arrow = fold.querySelector(':scope > .ofai-fold-header .arrow');
    if (body) {
        body.classList.toggle('open', open);
        // 收起时清掉内容（省 DOM 与内存）—— 但**只清"清得掉又建得回来"的那种 body**。
        //
        // 这一步的判定仍然"以 DOM 为准"，不是拿标志位决定要不要重建：
        // 看的是"我手上有没有重建所需的数据"（part），才决定敢不敢清。
        //
        // 两条路的区别：
        //   - part 路（单个工具块 / 思考块）：展开时手上有 part，patchToolBody / patchFoldText
        //     能凭它把内容原样建回来 → 放心清。
        //   - wrapper 路（process 过程折叠、tools 分组折叠 —— 也就是 wrapperFoldKey() 覆盖的
        //     那两类，toggleWrapperFold() 走的就是这条路）：这里只拿到一个元素，没有任何数据
        //     能把里面的东西重建出来。以前照样清，于是"展开 → 收起 → 再展开"的第二步就是
        //     一片空白 —— 用户报的就是这个。更糟的是 msg._uiFolds 不进 msgCheapSig
        //     （见 msgCheapSig），连一次重画都不会发生，空白是**粘住的**
        //     （实测：空白后调 renderConversation()，wrapper body 的 textLen 仍是 0）。
        //
        // 为什么选"干脆不清"而不是给 wrapper 存一份重建配方：清 wrapper 从来没省下过 DOM。
        // 每次重画 materializeChunks/syncChildList 都会把 wrapper 的子元素原样塞回来
        // （实测：刚画完、wrapper 还是收起状态时 body.childElementCount 就已是 3），
        // 所以"收起时清 wrapper"只在"此后再也不重画"时才生效，省的那点 DOM 下一次重画就回来，
        // 唯一稳定效果是毁掉用户点开的内容。真正省 DOM 的是内部 part 折叠清自己的 body
        // （那条路本来就在清、且能重建）；wrapper 这层不清，常驻 DOM 不会变多。
        // 代价：wrapper 收起时，里面被用户单独展开过的 part 折叠的内容会跟着留在 DOM 里
        // （数量级 = 用户自己点开过的那几个块），换来的是"点开一定有内容"。
        if (!open) {
            if (part && body.childElementCount) clearFoldBody(body);
        } else if (part) {
            // 展开时**只看"内容在不在"**，不看任何标志位。
            // 之前这里判的是 body._ofaiLazy，结果某条切换路径没走到重建，
            // 用户点开折叠块就是一片空白（实测：工具块和思考块都中招）。
            // 现在改成：展开了但 body 是空的 → 无条件重建。标志位不可靠，DOM 本身才可靠。
            const empty = body.childElementCount === 0;
            if (empty) {
                if (part.kind === 'thinking') patchFoldText(body, part, part.text || '');
                else patchToolBody(body, part);
            }
        }
    }
    if (arrow) arrow.classList.toggle('open', open);
    if (open && body && !isUnboundedFoldBody(body)) restoreFoldScroll(body, null);
}

export function togglePartFold(part, fold) {
    if (!part) return;
    const next = !isPartOpen(part);
    part.userToggled = true;
    part.autoExpanded = false;
    part.open = next;
    applyFoldOpenDom(fold, next, part);
}

export function toggleFoldMore(part, flagKey, wrap) {
    if (!part || !flagKey) return;
    part[flagKey] = !part[flagKey];
    const full = flagKey === 'argsOpen'
        ? formatArgs(part.args)
        : (part.error || part.result || (part.status === 'running' ? '执行中…' : ''));
    patchExpandableWrap(wrap, full, part, flagKey);
}

export function scrollbarGutterHit(conv, clientX) {
    const gutter = conv.offsetWidth - conv.clientWidth;
    if (gutter <= 0) return false;
    const rect = conv.getBoundingClientRect();
    return clientX >= rect.right - gutter - 2;
}

export function onConvPointerDown(e) {
    if (e.button != null && e.button !== 0) return;
    const conv = e.currentTarget;
    const more = e.target.closest?.('.ofai-fold-more');
    if (more && conv.contains(more)) {
        const fold = more.closest('.ofai-fold:not([data-fold-kind])') || more.closest('.ofai-fold');
        foldPress = {
            type: 'more',
            partId: fold ? fold.dataset.partId : '',
            msgIdx: fold?.closest('.ofai-msg')?.dataset.ofaiIdx,
            flagKey: more.dataset.flagKey,
            x: e.clientX,
            y: e.clientY,
            conv,
        };
        return;
    }
    const hdr = e.target.closest?.('.ofai-fold-header');
    if (hdr && conv.contains(hdr)) {
        const fold = hdr.closest('.ofai-fold');
        if (fold && !fold.classList.contains('ofai-changes-wrap')) {
            foldPress = {
                type: 'fold',
                partId: fold.dataset.partId || '',
                foldKind: fold.dataset.foldKind || '',
                groupId: fold.dataset.groupId || '',
                msgIdx: fold.closest('.ofai-msg')?.dataset.ofaiIdx,
                x: e.clientX,
                y: e.clientY,
                conv,
            };
            return;
        }
    }
    if (scrollbarGutterHit(conv, e.clientX)) {
        dragConv = conv;
        if (isOverlayConv(conv)) overlayBarDragging = true;
        else convBarDragging = true;
    }
}

export function onConvPointerUp(e) {
    const draggingMain = convBarDragging;
    const draggingOverlay = overlayBarDragging;
    if (draggingMain || draggingOverlay) {
        const conv = dragConv || (draggingOverlay ? overlayConvEl() : convEl());
        if (conv) markUserConvGesture(conv);
    }
    convBarDragging = false;
    overlayBarDragging = false;
    dragConv = null;
    if (!foldPress) return;
    const press = foldPress;
    foldPress = null;
    if (Math.abs(e.clientX - press.x) > FOLD_DRAG_PX || Math.abs(e.clientY - press.y) > FOLD_DRAG_PX) return;
    const conv = press.conv || convEl();
    const { part } = findPart(press.msgIdx, press.partId, conv);
    const foldForMsg = conv
        ? [...conv.querySelectorAll('.ofai-fold')].find((el) => {
            if (el.classList.contains('ofai-changes-wrap')) return false;
            if (el.closest('.ofai-msg')?.dataset.ofaiIdx !== String(press.msgIdx)) return false;
            if (press.foldKind) {
                return el.dataset.foldKind === press.foldKind
                    && String(el.dataset.groupId || '') === String(press.groupId || '');
            }
            return !el.dataset.foldKind && String(el.dataset.partId) === String(press.partId);
        })
        : null;
    if (press.type === 'fold') {
        if (foldForMsg && foldForMsg.dataset.foldKind) {
            const hist = historyFromConv(conv);
            toggleWrapperFold(hist[Number(press.msgIdx)], foldForMsg);
            return;
        }
        togglePartFold(part, foldForMsg);
        return;
    }
    if (press.type === 'more') {
        const wrap = foldForMsg ? foldForMsg.querySelector(press.flagKey === 'argsOpen' ? '.ofai-fold-args' : '.ofai-fold-result') : null;
        toggleFoldMore(part, press.flagKey, wrap);
    }
}

export function bindConversationUi(conv) {
    // 按需拉取刚把这条会话的正文换成服务器那份时，**必须重画**。
    // 少了这一步的表现就是：库里已经是 49 条，屏幕上还是旧的 5 条
    // （用户实测踩过 —— "拉下来之后没有刷新"）。这个钩子之前只 import 了、从没注册过。
    setEntityPulledHook(async (info) => {
        try {
            if (!info || info.kind !== 'conv') return;
            if (String(info.id) !== String(OFAI.currentConversationId)) {
                refreshSidebarSessionSoft();          // 不是当前这条：刷一下列表上的条数/摘要就行
                return;
            }
            const rec = await getConversation(String(info.id));
            if (!rec) return;
            // 按需拉取是异步的：请求飞在路上时这一条可能已经开跑（典型：子代理完成的自动续跑）。
            // await 回来拿到的 rec 可能是开跑前的旧 store，甚至比 live 少一整段回复；
            // 这时 applySession 会把前台 Run 正在写的数组从全局摘掉——R 继续写自己的旧引用，
            // 模型明明答完了，屏幕却只剩开跑前三条。活的那轮才是本机此刻的权威，保留它；
            // 收尾会正常落盘，后台同步再按版本合并。
            const liveRun = runForConv(String(info.id));
            if (liveRun && liveRun.present) {
                addLog('按需拉取返回时这条会话正在生成，保留活正文、不套用较早的拉取结果', {
                    conversationId: String(info.id), 拉取条数: Number(rec.session && rec.session.convHistory && rec.session.convHistory.length) || 0,
                    活正文条数: Number(liveRun.convHistory && liveRun.convHistory.length) || 0,
                });
                return;
            }
            applySession(rec.session || createEmptySession());
            renderConversation({ pin: true });
            refreshSidebarSessionSoft();
            try { toast('已从服务器拉取这一条的最新正文'); } catch { /* 提示失败无所谓 */ }
        } catch { /* 重画失败不影响"内容已经写进库"这件事 */ }
    });
    if (!conv || conv.dataset.ofaiUiBound === '1') return;
    conv.dataset.ofaiUiBound = '1';
    bindConvScrollUnloadFlush();
    conv.addEventListener('wheel', (e) => {
        if (isInnerScroller(e.target)) {
            pauseConvFollowFor(conv);
            return;
        }
        requestAnimationFrame(() => markUserConvGesture(conv));
    }, { passive: true });
    conv.addEventListener('touchmove', (e) => {
        if (isInnerScroller(e.target)) {
            pauseConvFollowFor(conv);
            return;
        }
        markUserConvGesture(conv);
    }, { passive: true });
    conv.addEventListener('scroll', () => {
        // 虚拟列表为了稳住当前阅读锚，重垫片时可能程序性修正 scrollTop。那不是用户又滑了一格：
        // 不覆盖手势时间、不判断“是否贴底”、更不把补偿中间态写进会话进度。普通鼠标/手指滚动
        // 没有这个标记，仍走原路；“回位/恢复”的 convProgTop 机制与此独立。
        const 几何到 = conv.__ofaiVirtProgrammaticTop;
        if (几何到 != null) {
            conv.__ofaiVirtProgrammaticTop = null;
            if (Math.abs(conv.scrollTop - 几何到) <= 1) return;
        }
        const prog = isOverlayConv(conv) ? overlayProgTop : convProgTop;
        if (prog != null && Math.abs(conv.scrollTop - prog) <= 1) {
            if (isOverlayConv(conv)) overlayProgTop = null;
            else convProgTop = null;
            return;
        }
        if (isOverlayConv(conv)) overlayProgTop = null;
        else convProgTop = null;
        // 先看滚动结果再记手势：填充骨架暂时变高/变矮造成的滚动事件若仍贴着底，
        // 不算用户离开；真正滚出贴底区（滚轮、触摸、键盘、拖滚动条都走这里）才作废
        // 进场时那张“原本贴底”的许可。程序性几何修正和进度恢复上面已经返回。
        const 已离开 = distFromBottom(conv) > STICK_PX;
        markUserConvGesture(conv);
        if (已离开) {
            if (isOverlayConv(conv)) overlayViewportEpoch++;
            else convViewportEpoch++;
        }
    }, { passive: true });
    conv.addEventListener('pointerdown', onConvPointerDown);
    // 代理卡片：整块可点 + 显式「打开」按钮，统一在这里委托处理。
    // 卡片会被反复重绘，所以监听器挂在容器上（本函数有 ofaiUiBound 守卫，只绑一次）。
    conv.addEventListener('click', (e) => {
        const t = e.target;
        if (!t || !t.closest) return;
        // 「展开原文」：把一条压缩记录从表层表里删掉。正文一直都在（压缩从不删正文），
        // 所以这一步只是"取消遮蔽"，被压的那一段立刻恢复渲染。
        const restore = t.closest('.ofai-compaction-restore');
        if (restore && conv.contains(restore)) {
            e.preventDefault();
            e.stopPropagation();
            const id = String((restore.dataset && restore.dataset.compactionId) || '');
            if (!id) return;
            import('../../src/compact-surface.js')
                .then((m) => {
                    OFAI.compactions = m.dropCompaction(OFAI.compactions, id);
                    return import('../../src/persist.js').then((p) => {
                        if (typeof p.scheduleSessionSave === 'function') p.scheduleSessionSave();
                    });
                })
                .then(() => { renderConversation(); })
                .catch((err) => {
                    console.error('[ofai] 展开原文失败', err);
                    toast('error', '展开失败：' + ((err && err.message) ? err.message : '未知错误'));
                });
            return;
        }
        const card = t.closest('.ofai-agent-card-openable');
        if (!card || !conv.contains(card)) return;
        const handle = card.dataset ? card.dataset.agentHandle : '';
        if (!handle) return;
        e.preventDefault();
        e.stopPropagation();
        import('../agent-panel.js')
            .then((m) => m.openAgentOverlay(handle))
            .catch((err) => {
                // 静默失败最坑：用户点了没反应，也不知道是没页面还是没有会话。
                console.error('[ofai] 打开子 Agent 面板失败', handle, err);
                toast('error', '打不开这个子 Agent：' + ((err && err.message) ? err.message : '未知错误'));
            });
    });
    if (!convPtrDocBound) {
        convPtrDocBound = true;
        document.addEventListener('pointerup', onConvPointerUp);
        document.addEventListener('pointercancel', () => {
            foldPress = null;
            convBarDragging = false;
            overlayBarDragging = false;
            dragConv = null;
        });
    }
}

export function upsertStreamingTools(msg, calls) {
    if (!msg._streamToolIds) msg._streamToolIds = [];
    calls.forEach((call, i) => {
        if (!call || !call.name) return;
        let part = msg.parts.find((p) => p.id === msg._streamToolIds[i]);
        if (!part) {
            part = {
                kind: 'tool',
                id: nextPartId(msg),
                name: call.name || 'tool',
                status: 'running',
                args: {},
                result: '',
                error: '',
                pending: false,
                streaming: true,
                open: false,
                autoExpanded: false,
                userToggled: false,
            };
            msg.parts.push(part);
            msg._streamToolIds[i] = part.id;
        }
        part.name = call.name || part.name;
        part.status = 'running';
        part.streaming = true;
        part.args = { ...(part.args || {}), ...(call.args || {}) };
        if (call.content && part.args.content == null) part.args.content = call.content;
    });
    return msg._streamToolIds.map((id) => msg.parts.find((p) => p.id === id)).filter(Boolean);
}

export function paintStreamParts(msg) {
    const t = perfStart('paintStreamParts');
    try {
        paintStreamPartsInner(msg);
    } finally {
        t.end('raw=' + String(msg && msg._rawStream || '').length);
    }
}

export function paintStreamPartsInner(msg) {
    if (!msg.parts) msg.parts = [];
    // 防御性收口：正常轮次的两段思考之间一定有工具/正文，若历史数据或旧版本留下相邻
    // 思考零件，先只保留后一段，别把同一串再画成两行。
    collapseAdjacentThinking(msg);
    const parsed = parseThinkingAndBody(msg._rawStream || '');
    const thinkText = [msg._streamReasoning || '', parsed.thinking].filter(Boolean).join('\n\n');
    let think = null;
    let text = null;
    // 只有空白的分片不算一段可见推理；否则末尾会挂一条空白“思考”行。
    if (String(thinkText || '').trim()) {
        think = msg.parts.find((p) => p.id === msg._streamThinkId && p.kind === 'thinking');
        if (!think) {
            think = { kind: 'thinking', id: nextPartId(msg), text: '', open: false, autoExpanded: false, userToggled: false, startedAt: Date.now() };
            msg._streamThinkId = think.id;
            const textIdx = msg.parts.findIndex((p) => p.id === msg._streamTextId);
            if (textIdx >= 0) msg.parts.splice(textIdx, 0, think);
            else msg.parts.push(think);
        }
        if (!think.startedAt) think.startedAt = Date.now();
        think.text = thinkText;
    }
    if (String(parsed.body || '').trim()) {
        text = msg.parts.find((p) => p.id === msg._streamTextId && p.kind === 'text');
        if (!text) {
            text = { kind: 'text', id: nextPartId(msg), text: '', open: true, autoExpanded: false, userToggled: false };
            msg._streamTextId = text.id;
            msg.parts.push(text);
        }
        if (!text.userToggled && text.open == null) text.open = true;
        text.text = parsed.body;
        if (think && !think.endedAt) think.endedAt = Date.now();
    }
    const raw = msg._rawStream || '';
    const streamTools = raw.includes('<ofai')
        ? upsertStreamingTools(msg, parseStreamingFuncCalls(raw))
        : [];
    const lastTool = streamTools[streamTools.length - 1];
    if (lastTool) applyAutoExpand(msg, lastTool);
    else if (think && !(text && String(text.text || '').trim())) applyAutoExpand(msg, think);
    collapseAdjacentThinking(msg);
    syncDraftContent(msg);
}

/**
 * 拿这一轮的草稿助手消息。
 *
 * `history` 不给 = 界面正在看的那条会话的历史（原来的行为）。
 * 后台轮（见 runs.js）传自己那份：它的消息不能进界面那份历史，否则会被画到你正在看的
 * 另一条会话里 —— 那里正有一轮在跑，两条会抢同一个气泡。
 */
export function ensureDraftAssistant(resume, history) {
    const 历史 = Array.isArray(history) ? history : OFAI.convHistory;
    if (resume) {
        const last = [...历史].reverse().find((m) => m.role === 'assistant' && m.kind !== 'subagent_card' && m.kind !== 'worker_followup' && !m.hidden);
        if (last) {
            last.draft = true;
            if (!Array.isArray(last.parts)) last.parts = [];
            return last;
        }
    }
    const last = 历史[历史.length - 1];
    if (last && last.role === 'assistant' && last.draft) return last;
    const msg = { mid: uid('m'), role: 'assistant', content: '', parts: [], draft: true, actions: [] };
    历史.push(msg);
    return msg;
}

/** 本轮墙钟起点。已有 durationMs 时从中接续，不把暂停间隔算进去。 */
export function markTurnStart(msg) {
    if (!msg) return;
    const prev = Number(msg.durationMs);
    if (Number.isFinite(prev) && prev >= 0) msg.startedAt = Date.now() - prev;
    else msg.startedAt = Date.now();
}

export function stampTurnDuration(msg) {
    if (!msg || !msg.draft) return;
    const start = Number(msg.startedAt);
    if (!Number.isFinite(start) || start <= 0) return;
    msg.durationMs = Math.max(0, Date.now() - start);
}

/** 一轮结束时给仍开着的思考停表，避免多行思考同时计时、时长虚高。 */
export function closeOpenThinkParts(msg) {
    (msg && msg.parts || []).forEach((p) => {
        if (p && p.kind === 'thinking' && p.startedAt && !p.endedAt) p.endedAt = Date.now();
    });
}

/**
 * 同一助手消息里相邻的思考零件不是合法的模型阶段，只可能来自被放弃的尝试留下的孤儿。
 * 保留后一段（真正继续往下走的那次推理），移除紧挨在它前面的旧段；工具或正文隔开的
 * 不同轮思考不会被动。返回移除的段数，调用方可据此决定是否重画/回写。
 */
export function collapseAdjacentThinking(msg) {
    const parts = msg && Array.isArray(msg.parts) ? msg.parts : null;
    if (!parts) return 0;
    let removed = 0;
    // “相邻”按用户实际看得见的零件算：空白/未知的非绘制零件不隔开两个思考块。
    const 可见 = (p) => !!p && (p.kind === 'thinking' || p.kind === 'tool'
        || (p.kind === 'text' && !!String(p.text || '').trim()));
    let 上一段可见思考 = -1;
    for (let i = 0; i < parts.length;) {
        const p = parts[i];
        if (p?.kind === 'thinking') {
            if (上一段可见思考 >= 0) {
                const gone = parts[上一段可见思考];
                parts.splice(上一段可见思考, 1);
                i--;
                removed++;
                if (msg._streamThinkId === gone.id) msg._streamThinkId = p.id;
            }
            上一段可见思考 = i;
            i++;
        } else if (可见(p)) {
            上一段可见思考 = -1;
            i++;
        } else {
            i++;
        }
    }
    return removed;
}

export function beginStreamRound(msg, opts) {
    if (!msg) return;
    /* 每一轮模型响应都有自己的原生工具 index 空间（0、1、2…），必须先清掉上一轮的映射。
     * v2.5.50 为“参数到达即挂活行”加了 _nativeToolIds / _nativeToolRaw，却只清了纯文本的
     * _streamToolIds。于是第二轮 index=0 又找到第一轮已经结算的那条 part，把它重新标成
     * running 并改写名字/参数；真正的新工具没有新行，历史工具行也被覆盖。表现就是：做了
     * 多批工具，对话流里始终只看见前几条，后面只剩一串“思考 N秒”，像是卡住不动。
     * 这里在请求开始前就换一份本轮的映射与参数缓冲；上一轮已结算的 part 和结果原样保留。
     * 无论 continue 还是普通轮，都是新一轮模型响应，所以放在提前返回之前。 */
    msg._nativeToolIds = [];
    msg._nativeToolRaw = Object.create(null);
    const cont = !!(opts && opts.continue);
    const prefix = cont ? String(msg._continuePrefix || '') : '';
    msg._rawStream = prefix;
    msg._streamReasoning = '';
    if (cont) {
        const textPart = (msg.parts || []).filter((p) => p && p.kind === 'text').pop();
        if (textPart) msg._streamTextId = textPart.id;
        else msg._streamTextId = null;
        msg._streamToolIds = [];
        return;
    }
    // 正常工具续跑时上一轮末尾是已结算的 tool；若末尾只剩 thinking，说明上一轮没有
    // 留下任何工具或正文就被放弃了（例如假工具声明被剔除后重试、传输中断后重来）。
    // 这段孤儿不能让下一轮再接一段 thinking 变成两行相邻；连同更早的相邻孤儿一并清掉。
    while (Array.isArray(msg.parts) && msg.parts.length && msg.parts[msg.parts.length - 1]?.kind === 'thinking') {
        msg.parts.pop();
    }
    collapseAdjacentThinking(msg);
    // 新的一轮开始：上一轮若有未停表的思考，此刻收口（正常情况下面两处应已停表，这里兜底）
    closeOpenThinkParts(msg);
    msg._streamThinkId = null;
    msg._streamTextId = null;
    msg._streamToolIds = [];
}

export function seedContinueStream(msg) {
    if (!msg) return '';
    const prefix = assistantPromptText(msg) || String(msg.content || '').trim();
    msg._continuePrefix = prefix;
    msg.draft = true;
    if (!Array.isArray(msg.parts)) msg.parts = [];
    let text = (msg.parts || []).filter((p) => p && p.kind === 'text').pop();
    if (prefix && !text) {
        text = { kind: 'text', id: nextPartId(msg), text: prefix, open: true, autoExpanded: false, userToggled: false };
        msg.parts.push(text);
    }
    if (text) msg._streamTextId = text.id;
    msg._rawStream = prefix;
    closeOpenThinkParts(msg);
    return prefix;
}

// 流式节流：paintStreamParts 会对整段累积文本做多轮正则 + parts 同步，
// 每个 token 都跑一次是流式卡顿的主因。这里合并到 ~80ms 一次；
// 工具调用/推理通道立即刷新，收尾时 flushStreamPaint() 保证最终状态不丢。
export const STREAM_PAINT_MS = 80;
export let streamPaintTimer = 0;
export let streamPaintPending = null;

export function schedulePaintStreamParts(msg) {
    streamPaintPending = msg;
    if (streamPaintTimer) return;
    streamPaintTimer = setTimeout(() => {
        streamPaintTimer = 0;
        const m = streamPaintPending;
        streamPaintPending = null;
        if (m) {
            try { paintStreamParts(m); } catch { /* ignore */ }
        }
    }, STREAM_PAINT_MS);
}

export function flushStreamPaint() {
    if (streamPaintTimer) {
        clearTimeout(streamPaintTimer);
        streamPaintTimer = 0;
    }
    const m = streamPaintPending;
    streamPaintPending = null;
    if (m) {
        try { paintStreamParts(m); } catch { /* ignore */ }
    }
}

export function applyStreamDelta(msg, delta, channel) {
    if (!msg.parts) msg.parts = [];
    const ch = channel || 'text';
    if (ch === 'reasoning') {
        msg._streamReasoning = (msg._streamReasoning || '') + String(delta || '');
    } else if (ch === 'text') {
        msg._rawStream = (msg._rawStream || '') + String(delta || '');
    } else {
        // 工具参数等其它通道立即刷新，保证工具卡片及时出现
        flushStreamPaint();
        paintStreamParts(msg);
        return;
    }
    schedulePaintStreamParts(msg);
}

export function ingestRoundOutput(msg, { text, reasoning } = {}) {
    if (typeof text === 'string' && text) {
        const prefix = String(msg._continuePrefix || '');
        msg._rawStream = (prefix && !text.startsWith(prefix)) ? prefix + text : text;
    }
    if (typeof reasoning === 'string' && reasoning) msg._streamReasoning = reasoning;
    // 整段输出到达属于收尾语义，直接刷新
    flushStreamPaint();
    paintStreamParts(msg);
}

export function addRunningTools(msg, calls) {
    if (!msg) return [];
    if (!msg.parts) msg.parts = [];
    // 模型开始发出工具调用 = 本轮思考已结束，立即停表（否则会一直计到整轮收尾）
    closeOpenThinkParts(msg);
    const used = new Set();
    const created = (calls || []).map((call) => {
        const incoming = call.args || call.attrs || {};
        let part = (msg.parts || []).find((p) => {
            if (p.kind !== 'tool' || used.has(p.id)) return false;
            if (call.id && String(p.id) === String(call.id)) return true;
            return (p.status === 'running' || p.streaming) && p.name === (call.name || p.name);
        });
        if (part) {
            used.add(part.id);
            part.name = call.name || part.name;
            part.status = 'running';
            markToolRunning(part);
            if (incoming && typeof incoming === 'object' && Object.keys(incoming).length) {
                part.args = { ...(part.args || {}), ...incoming };
            }
            return part;
        }
        part = {
            kind: 'tool',
            id: call.id || nextPartId(msg),
            name: call.name || 'tool',
            status: 'running',
            args: incoming && typeof incoming === 'object' ? { ...incoming } : {},
            result: '',
            error: '',
            pending: false,
            open: false,
            autoExpanded: false,
            userToggled: false,
        };
        msg.parts.push(part);
        used.add(part.id);
        markToolRunning(part);
        return part;
    });
    const last = created[created.length - 1];
    if (last) applyAutoExpand(msg, last);
    return created;
}

/**
 * 原生工具调用从“参数还在流”就登记为一条 running 的对话流记录。
 * 之前只有正文 <ofai_func> 分支会 upsertStreamingTools；原生 tool_calls 要等
 * runGenerateRound 完结后 addRunningTools 才出现，所以用户看到的是做完才补账。
 * 现在工具名或第一个 tool_args 增量先来此处：名字一到达就挂上正在编辑/读取中的活行，后续片段
 * 只补已完整的短定位参数（target/path/floor/line…），大段正文交给预览器/最终结果，
 * 不把半截 JSON 塞进工具卡。最终 addRunningTools 按同名 running 复用这一条并结算。
 */
export function streamNativeToolArgs(msg, payload) {
    if (!msg) return null;
    let p = payload;
    if (typeof p === 'string') { try { p = JSON.parse(p); } catch { return null; } }
    if (!p || !Number.isInteger(p.index)) return null;
    if (!Array.isArray(msg.parts)) msg.parts = [];
    if (!Array.isArray(msg._nativeToolIds)) msg._nativeToolIds = [];
    if (p.fresh) {
        const old = msg.parts.find((x) => x && x.id === msg._nativeToolIds[p.index] && x._nativeToolIndex === p.index);
        if (old && old.status === 'running') {
            const at = msg.parts.indexOf(old);
            if (at >= 0) msg.parts.splice(at, 1);
            clearToolRunning(old);
        }
        msg._nativeToolIds[p.index] = null;
        if (msg._nativeToolRaw) msg._nativeToolRaw[p.index] = '';
    }
    msg._nativeToolRaw = msg._nativeToolRaw || Object.create(null);
    msg._nativeToolRaw[p.index] = String(msg._nativeToolRaw[p.index] || '') + String(p.argsDelta || '');
    let part = msg.parts.find((x) => x && x.id === msg._nativeToolIds[p.index]);
    if (!part) {
        part = {
            kind: 'tool', id: nextPartId(msg), name: p.name || 'tool', status: 'running', args: {},
            result: '', error: '', pending: false, streaming: true, open: false,
            autoExpanded: false, userToggled: false,
        };
        part._nativeToolIndex = p.index;
        msg.parts.push(part);
        msg._nativeToolIds[p.index] = part.id;
        closeOpenThinkParts(msg);
        markToolRunning(part);
        applyAutoExpand(msg, part);
    } else {
        part.status = 'running';
        part.streaming = true;
        if (p.name) part.name = p.name;
        markToolRunning(part);
    }
    // 只提前展示完整到当前的小定位字段；content/new_string 等大字段留给真流式预览与终态。
    const scan = scanPartialToolArgs(msg._nativeToolRaw[p.index] || '');
    const short = ['target', 'path', 'floor', 'line', 'at', 'query', 'book', 'uid', 'name', 'url', 'from', 'to',
        'action', 'scope', 'agent_id', 'index', 'tool', 'pattern',
        // 脚本的用途/语言是短字段（真正的脚本体走 code，不在这里）：参数还没闭合时也能先显示
        // “正在运行脚本中 · 核对……”而不只是一个光秃秃的类别。
        'description', 'language', 'timeout_ms'];
    const nextArgs = { ...(part.args || {}) };
    for (const key of short) {
        if (scan.complete[key] && scan.fields[key] != null) nextArgs[key] = scan.fields[key];
    }
    part.args = nextArgs;
    return part;
}

export function settleToolPart(part, fr) {
    if (!part) return;
    // fr 为空（结果是 undefined / null）时**也要收尾**。
    // 以前这里直接 return，零件就永远停在 running、计时器永远在跑 ——
    // 界面上一张「进行中 4 分36秒」的卡，其实早就没有人在为它工作了。
    if (!fr) {
        clearToolRunning(part);
        part.status = 'failed';
        part.incomplete = true;
        part.error = part.error || '没有拿到这个工具的结果。';
        part.streaming = false;
        return;
    }
    clearToolRunning(part);
    part.name = fr.name || part.name;
    // 「已停止，未执行」既不是成功也不是失败：它没被拒绝、也没出错，只是被用户叫停了。
    // 单列一个状态，界面上写"已停止"，不用红色的"失败"去吓人（那是用户自己按的）。
    part.status = fr.aborted ? 'aborted'
        : (fr.error ? 'failed' : (fr.incomplete ? 'failed' : (fr.pending ? 'pending' : 'success')));
    part.result = fr.result || '';
    part.error = fr.error || '';
    part.pending = !!fr.pending;
    part.incomplete = !!fr.incomplete;
    part.streaming = false;
    if (fr.attrs && typeof fr.attrs === 'object') part.args = { ...(part.args || {}), ...fr.attrs };
    if (fr.oldContent != null) part.oldContent = fr.oldContent;
    if (fr.newFullContent != null) part.newContent = fr.newFullContent;
    else if (fr.content != null && part.newContent == null) part.newContent = fr.content;
}

export function settleToolsFromResults(msg, results) {
    if (!msg || !Array.isArray(results) || !results.length) return;
    // 以前这里是「条目数完全相等才逐个回填，否则另建一批」。
    // 那个前提看着安全，实际有两个后果：
    //   · 数目不等时，原来那些 running 零件**再也没人碰**，界面就一直显示
    //     「进行中 4 分36秒」并继续计时（用户截图里三个工具同时卡住就是这个样子）；
    //   · 另建一批的结果只落在新零件上，用户看到的是"跑完了但旧卡还在转"。
    // 现在改成：先按名字精确匹配，名字对不上的按顺序落在剩下的零件上，
    // 最后把这一轮没拿到结果的零件**收尾**（如实标成未完成），不留永远转圈的东西。
    const pool = (msg.parts || []).filter((p) => p.kind === 'tool' && (p.status === 'running' || p.streaming));
    const used = new Set();
    const leftovers = [];
    results.forEach((fr) => {
        const hit = fr ? pool.find((p) => !used.has(p) && p.name === fr.name) : null;
        if (hit) {
            used.add(hit);
            settleToolPart(hit, fr);
        } else if (fr) {
            leftovers.push(fr);
        }
    });
    for (const fr of leftovers) {
        const slot = pool.find((p) => !used.has(p));
        if (!slot) break;
        used.add(slot);
        settleToolPart(slot, fr);
    }
    pool.forEach((p) => {
        if (used.has(p)) return;
        settleToolPart(p, {
            name: p.name,
            attrs: p.args,
            incomplete: true,
            error: '这一轮结束了，但这个工具没有拿到结果。',
        });
    });
}

export function finalizeAssistantMessage(msg, { content, actions, undoCount, resume, aborted } = {}) {
    if (!msg) return;
    collapseAdjacentThinking(msg);
    if (content && !(msg.parts || []).some((p) => p.kind === 'text' && String(p.text || '').trim())) {
        if (!msg.parts) msg.parts = [];
        msg.parts.push({ kind: 'text', id: nextPartId(msg), text: content, open: true, autoExpanded: false, userToggled: false });
    }
    const textJoin = (msg.parts || []).filter((p) => p.kind === 'text').map((p) => p.text).join('\n\n').trim();
    msg.content = textJoin || content || msg.content || '';
    if (resume) {
        msg.actions = (msg.actions || []).concat(actions || []);
        msg.undoCount = (msg.undoCount || 0) + (undoCount || 0);
    } else {
        if (actions) msg.actions = actions;
        if (undoCount != null) msg.undoCount = (msg.undoCount || 0) + undoCount;
    }
    /* 收尾要把还挂在「进行中」的工具卡一并关掉。
     * 以前这里只管文字和思考零件：一轮被叫停时，某条工具可能还卡在一个不认 signal 的 await 上，
     * 消息却已经收尾了 —— 那张卡就永远「进行中」、计时一直涨（用户截图：已 17 分 05 秒），
     * 重新打开这条会话还是「进行中」。用户按了停止就是停止：没拿到结果的如实写成已停止 / 未完成。 */
    for (const p of (msg.parts || [])) {
        if (p && p.kind === 'tool' && (p.status === 'running' || p.streaming)) {
            settleToolPart(p, aborted
                ? { name: p.name, attrs: p.args, aborted: true, error: '' }
                : { name: p.name, attrs: p.args, incomplete: true, error: '这一轮结束了，但这个工具没有拿到结果。' });
        }
    }
    settleAutoFoldsOnComplete(msg);
    (msg.parts || []).forEach((p) => {
        if (p && p.kind === 'thinking' && p.startedAt && !p.endedAt) p.endedAt = Date.now();
    });
    stampTurnDuration(msg);
    msg.draft = false;
    delete msg._rawStream;
    delete msg._streamReasoning;
    delete msg._streamThinkId;
    delete msg._streamTextId;
    delete msg._streamToolIds;
    delete msg._nativeToolIds;
    delete msg._nativeToolRaw;
    delete msg._continuePrefix;
}

export function keepOrDropDraft(msg, fallback, { aborted } = {}) {
    if (!msg) return;
    // 失败/重试行本身也是内容：这一轮一个字都没出来就失败了，那条消息不能因为"没有零件"
    // 被删掉 —— 删掉的话界面一片空白，用户只看到状态栏变红，不知道发生了什么。
    const hasStatus = !!(msg.error || msg.retry);
    const hasPart = (msg.parts || []).some((p) => {
        if (p.kind === 'tool') return true;
        return String(p.text || '').trim();
    });
    const hasContent = String(msg.content || '').trim();
    if (!hasPart && !hasContent && !hasStatus) {
        const idx = OFAI.convHistory.indexOf(msg);
        if (idx >= 0) OFAI.convHistory.splice(idx, 1);
        return;
    }
    finalizeAssistantMessage(msg, { content: fallback || '', aborted: !!aborted });
}

export function renderWelcome(container) {
    container.innerHTML = '';
    const w = document.createElement('div');
    w.className = 'ofai-welcome';
    // 空态要说清"这是什么"和"从哪开始"。原来那句"不是卡里的角色"是在替用户澄清一个他没问的问题。
    /* 手机顶栏改版之后"上方"没有「管理」那颗按钮了（换成左上角三条横线），
     * 所以这句提示得跟着平台走：同一句话指错地方，比不指还糟。 */
    const 开头 = 哪个平台看() === '手机'
        ? '尚未选择工作区时，点左上角的列表按钮选择工作区和会话。'
        : '尚未选择工作区时，点击上方「管理」选择工作区和会话。';
    w.innerHTML = '<b>酒保</b><br>独立于角色卡的助手，在工作区里帮你查找和编辑酒馆资料。<br><br>可处理的资料：<br>• <b>工作区文件</b> — 在侧栏查看和预览；模型将文件写入 ws/<br>• <b>主聊天楼层</b> — 查看和改写；内容较长时可局部编辑<br>• <b>世界书 / 补全预设 / 角色卡 / 正则 / 扩展设置</b> — 先列出目录，再读取原文<br><br>切换酒馆聊天不会切换工作区。' + 开头;
    container.appendChild(w);
}

/** 手机断点判断：这个文件不想为了一个 hint 去 import 整个 dom.js（那边依赖链很长）。 */
function 哪个平台看() {
    try {
        if (typeof window !== 'undefined' && window.matchMedia) {
            if (window.matchMedia('(max-width: 768px)').matches) return '手机';
            if (window.matchMedia('(pointer: coarse)').matches) return '手机';
        }
    } catch { /* 没有 matchMedia 就当电脑 */ }
    return '电脑';
}

export function checkPendingStatus() {
    let hasPending = false;
    for (const msg of OFAI.convHistory) {
        if (!msg.actions) continue;
        for (const a of msg.actions) {
            if (!a.applied && !a.failed && a.type !== 'find') {
                hasPending = true;
                break;
            }
        }
        if (hasPending) break;
    }
    if (!hasPending) setStatus('就绪', '#999');
}


export function refreshAssistantMessage(msg, mount) {
    if (msg && msg.draft && !(mount && mount.immediate)) {
        ST.streamPaintQueued = { msg, mount };
        if (ST.streamPaintRaf) return;
        const delay = (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ? 80 : 32;
        ST.streamPaintRaf = setTimeout(() => {
            ST.streamPaintRaf = 0;
            const q = ST.streamPaintQueued;
            ST.streamPaintQueued = null;
            if (q) refreshAssistantMessageNow(q.msg, q.mount);
        }, delay);
        return;
    }
    // 终态立即画：取消同一草稿还没跑的节流拍，避免稍后又被当成流式帧重画一遍。
    if (mount && mount.immediate) {
        if (ST.streamPaintRaf) { try { clearTimeout(ST.streamPaintRaf); } catch { /* ignore */ } ST.streamPaintRaf = 0; }
        if (ST.streamPaintQueued && ST.streamPaintQueued.msg === msg) ST.streamPaintQueued = null;
    }
    refreshAssistantMessageNow(msg, mount);
}

// indexOf 在流式热路径上每帧都要跑一次，n 大时是 O(n)。
// 正在流式的消息几乎总在末尾，所以先从尾部小窗口找，找不到再退回全局 indexOf。
export function indexOfMsgFast(history, msg) {
    if (!Array.isArray(history) || !msg) return -1;
    const n = history.length;
    const from = n > 64 ? n - 64 : 0;
    for (let i = from; i < n; i++) {
        if (history[i] === msg) return i;
    }
    return history.indexOf(msg);
}

export function refreshAssistantMessageNow(msg, mount) {
    try {
        const conv = (mount && mount.container) || $('ofai-conv');
        const history = (mount && mount.history) || OFAI.convHistory;
        if (!conv || !msg) return;
        // 正在预览别的对话时，后台那条对话的流式重绘不该落到这个列表上：
        // 它在 OFAI.convHistory 里找不到自己那条消息时会**新建一个气泡**，
        // 等于把正在跑的对话内容画进你正在看的另一条对话里。
        if (OFAI.viewConversation && conv.id === 'ofai-conv') return;
        bindConversationUi(conv);
        const idx = indexOfMsgFast(history, msg);
        let msgEl = idx >= 0 ? conv.querySelector('.ofai-msg-assistant[data-ofai-idx="' + idx + '"]') : null;
        if (!msgEl && msg.draft) msgEl = conv.querySelector('.ofai-msg-assistant[data-draft="1"]');
        if (!msgEl) {
            /* 对话流是窗口化的（见 ui/conversation/cards.js 里的 取对话窗口）：
             * 这条消息可能只是**没在窗口里**（用户往上翻了）。这时候绝不能补一个气泡到列表尾部 ——
             * 那会变成"同一条消息画两遍"，而且垫片高度也对不上。
             * 它的正文在 OFAI.convHistory 里已经是最新的，滚进窗口时自然会按最新内容画出来。 */
            const 窗 = conv._ofaiWin;
            if (窗 && idx >= 0) {
                const 见 = 窗.可见();
                if (idx < 见[0] || idx >= 见[1]) return;
            }
            if (conv.querySelector('.ofai-welcome')) conv.innerHTML = '';
            msgEl = document.createElement('div');
            msgEl.className = 'ofai-msg ofai-msg-assistant';
            conv.appendChild(msgEl);
        }
        if (idx >= 0) msgEl.dataset.ofaiIdx = String(idx);
        if (msg.draft) msgEl.dataset.draft = '1';
        else delete msgEl.dataset.draft;
        renderAssistantMessage(msgEl, msg, idx >= 0 ? idx : history.length - 1, {
            reset: false,
            readOnly: !!(mount && mount.readOnly),
            immediate: !!(mount && mount.immediate),
        });
        // 刷新快照，供 renderConversationInner 的前缀复用判断
        try { msgEl.dataset.ofaiSnap = renderMsgSnapshot(msg, idx >= 0 ? idx : history.length - 1); } catch { /* ignore */ }
        if (isOverlayConv(conv)) maybeScrollOverlay();
        else maybeScrollConversation();
    } catch (e) {
        addLog('侧栏气泡刷新失败', e.message);
    }
}

export function updateStreamingMessage(text) {
    const last = [...OFAI.convHistory].reverse().find((m) => m.role === 'assistant' && m.draft);
    if (last) {
        ingestRoundOutput(last, { text });
        refreshAssistantMessage(last);
        return;
    }
    const conv = $('ofai-conv');
    if (!conv) return;
    let lastMsg = conv.querySelector('.ofai-msg-assistant:last-child');
    if (!lastMsg) {
        const msgEl = document.createElement('div');
        msgEl.className = 'ofai-msg ofai-msg-assistant';
        conv.appendChild(msgEl);
        lastMsg = msgEl;
    }
    let textEl = lastMsg.querySelector(':scope > .ofai-msg-body');
    if (!textEl) {
        [...lastMsg.querySelectorAll(':scope > .ofai-fold, :scope > .ofai-msg-role, :scope > .ofai-msg-bubble')].forEach((el) => el.remove());
        textEl = document.createElement('div');
        textEl.className = 'ofai-msg-body';
        lastMsg.insertBefore(textEl, lastMsg.querySelector(':scope > .ofai-msg-actions'));
    }
    renderAssistantBody(textEl, text || '...', { immediate: false });
    maybeScrollConversation();
}

export function renderAgentBar() {
    import('../agent-panel.js').then((m) => m.renderAgentPanel?.()).catch(() => {});
}

// 正在画的是"另一份会话的只读预览"时置真。
// 用它来：① 只读卡片（不给应用/丢弃按钮）② 不画每条消息下面的操作按钮
// （那些按钮的回调在**点击时**读 OFAI.convHistory，预览下会作用到正在跑的那份，太危险）。
export let renderingPreview = false;

export function renderConversation(opts) {
    const t = perfStart('renderConversation');
    const view = OFAI.viewConversation;
    // 画的是"哪一份会话"：正常那份，或正在只读预览的那条。
    // 换了会话就必须作废上一份的复用判断（见 renderedScope 的注释）。
    applyRenderedScope(view ? ('preview:' + String(view.id || '')) : 'live');
    if (!view) {
        renderingPreview = false;
        try {
            renderConversationInner(opts);
        } catch (e) {
            addLog('侧栏对话刷新失败', e.message);
        } finally {
            t.end('msgs=' + (OFAI.convHistory || []).length);
        }
        return;
    }
    // 只读预览：临时把"要看的那份"换进全局再画，画完立刻还原。
    // 这段是**同步**的（renderConversationInner 里没有 await），所以不会漏给别的代码看到。
    const live = {
        convHistory: OFAI.convHistory,
        truncationIndex: OFAI.truncationIndex,
        truncatedRounds: OFAI.truncatedRounds,
    };
    const session = view.session || {};
    OFAI.convHistory = Array.isArray(session.convHistory) ? session.convHistory : [];
    OFAI.truncationIndex = -1;
    OFAI.truncatedRounds = [];
    renderingPreview = true;
    try {
        renderConversationInner(opts);
    } catch (e) {
        addLog('预览对话刷新失败', e.message);
    } finally {
        renderingPreview = false;
        OFAI.convHistory = live.convHistory;
        OFAI.truncationIndex = live.truncationIndex;
        OFAI.truncatedRounds = live.truncatedRounds;
        t.end('preview-msgs=' + (OFAI.viewConversation?.session?.convHistory || []).length);
    }
    renderPreviewBanner();
}

/**
 * 预览横幅（挂在 #ofai-conv-host 里、消息列表上方）。
 * 必须放在 ofai-conv **外面**：renderConversationInner 会清空 ofai-conv。
 */
export function renderPreviewBanner() {
    try {
        const host = $('ofai-conv-host');
        if (!host) return;
        const view = OFAI.viewConversation;
        let el = host.querySelector(':scope > #ofai-preview-banner');
        if (!view) {
            if (el) el.remove();
            return;
        }
        const queued = (OFAI.queuedSends || []).length;
        if (!el) {
            el = document.createElement('div');
            el.className = 'ofai-preview-banner';
            el.id = 'ofai-preview-banner';
            host.insertBefore(el, host.firstChild);
        }
        el.innerHTML = '';
        const text = document.createElement('div');
        text.className = 'ofai-preview-text';
        /* 横幅要说的是"谁在跑"（runs.js）：
         *   · 你看的这条自己有活在跑 → 就是它自己在跑（你可以在这儿等它跑完）；
         *   · 否则是别的会话在跑（多半是返回之后切回去的那条）。
         * 以前只有一句"后台任务尚未完成"，两条会话同时跑时那句话是错的。 */
        const 这轮 = runForConv(view.id);
        const 别处在跑 = activeRuns().filter((r) => r.conversationId !== String(view.id)).length;
        const 状态句 = 这轮
            ? '这条会话自己正在跑（后台），画面不会随它更新，跑完会有提示。'
            : (别处在跑 ? '另有 ' + 别处在跑 + ' 条会话在后台跑，不影响这里。' : '它当前没有在跑。');
        text.textContent = '正在查看「' + (view.title || '另一条会话') + '」（只读）。' + 状态句
            + '在这里按「发送」，会直接给这条会话开一轮，不会打断别处；'
            + (queued ? '已排队 ' + queued + ' 条。' : '');
        el.appendChild(text);
        const btns = document.createElement('div');
        btns.className = 'ofai-preview-btns';
        const back = document.createElement('button');
        back.className = 'ofai-msg-action-btn';
        back.textContent = '返回正在查看的会话（会显示正在跑的那条）';
        back.onclick = async () => {
            const { switchConversation } = await import('../../src/persist.js');
            try {
                await switchConversation(OFAI.currentConversationId);
                refreshSidebarSessionSoft();
            } catch (e) {
                addLog('返回运行中的会话失败', e.message);
            }
        };
        btns.appendChild(back);
        if (这轮) {
            const stop = document.createElement('button');
            stop.className = 'ofai-msg-action-btn ofai-preview-stop';
            stop.textContent = '停止这条会话正在跑的那一轮';
            stop.onclick = async (ev) => {
                const { stopGeneration } = await import('../../src/generate.js');
                if (ev && ev.isTrusted === false) return;
                stopGeneration('user', 'preview-stop-button');
            };
            btns.appendChild(stop);
        }
        el.appendChild(btns);
    } catch { /* 横幅画不出来不影响用 */ }
}

export function refreshSidebarSessionSoft() {
    import('../sidebar.js').then((m) => m.refreshSidebarSession()).catch(() => {});
}


// 帧内缓存：同一条消息在**同一帧内**只算一次签名/快照。
// 渲染循环、renderMessageAt、renderAssistantMessage 都会问"这条消息现在长什么样"，
// 不缓存就会把同一份 parts 反复遍历、反复序列化。用 WeakMap 是让它随消息对象回收。
export let snapCache = new WeakMap();

/** 帧内取这条消息的签名；同帧重复调用直接命中缓存。 */
export function msgSigOf(msg, idx) {
    const hit = snapCache.get(msg);
    if (hit !== undefined && hit.idx === idx && hit.cheap !== undefined) return hit.cheap;
    const cheap = msgCheapSig(msg, idx);
    const prev = hit !== undefined && hit.idx === idx ? hit : null;
    snapCache.set(msg, { idx, cheap, text: prev ? prev.text : undefined });
    return cheap;
}

/**
 * 复用判断的"便宜签名"。
 *
 * 原来每帧对每条消息做一次 JSON.stringify，只为了跟上一帧的字符串比一下是否变了。
 * 真实长会话里一帧要序列化几 MB（86 条消息 × 580 个工具块实测约 8MB），
 * 而实际上除正在流式的那一条，其余消息根本没动 —— 这 15~20ms 全是白烧的。
 *
 * 这里把真正影响渲染的内容写进签名，逐帧只算这一份：
 * 签名一致就整条消息复用，完整快照连算都不算。
 *
 * 注意：**不要**用 String(x) 去"压缩"对象字段。args / result 实际可能是对象，
 * String({}) 一律得到 "[object Object]"，长度恒定 —— 那样这两个字段等于没进签名，
 * 会导致"改了内容却复用旧元素"。这里对对象字段做一次真正的序列化放进签名。
 * 代价是每条消息每帧一次 stringify：比整段渲染便宜，而且同一帧内只做一次（见 msgSigOf）。
 */
export function msgCheapSig(msg, idx) {
    const parts = msg.parts || [];
    const a = [];
    a.push(msg.role || '', msg.kind || '', msg.draft ? 'D' : '', msg.status || '', msg.title || '',
        msg.handle || '', msg.hidden ? 'H' : '', msg.undoFromIndex == null ? '' : String(msg.undoFromIndex),
        String((msg.content || '').length), String((msg.actions || []).length),
        String((msg.attachments || []).length), String(parts.length),
        (OFAI.truncationIndex >= 0 && idx >= OFAI.truncationIndex) ? 'T' : '');
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i] || {};
        const t = p.text == null ? '' : String(p.text);
        a.push(p.kind || '', p.id == null ? '' : String(p.id), p.status || '',
            String(t.length), t.slice(0, 24), t.slice(-24),
            p.open ? '1' : '0', p.autoExpanded ? '1' : '0', p.userToggled ? '1' : '0',
            p.argsOpen ? '1' : '0', p.resultOpen ? '1' : '0', p.diffOpen ? '1' : '0',
            objKeyOf(p.args), objKeyOf(p.result), objKeyOf(p.error),
            objKeyOf(p.oldContent), objKeyOf(p.newContent),
            p.name || '', p.startedAt == null ? '' : String(p.startedAt),
            p.endedAt == null ? '' : String(p.endedAt));
    }
    // actions 也参与渲染（变更卡片、待确认状态），必须进签名
    const acts = msg.actions || [];
    a.push('|A');
    for (let i = 0; i < acts.length; i++) {
        const c = acts[i] || {};
        a.push(c.type || '', c.name || '', c.path || '', c.status || '',
            c.pending ? '1' : '0', c.applied ? '1' : '0', c.failed ? '1' : '0',
            c.error == null ? '' : String(c.error).slice(0, 40));
    }
    const chg = msg.changes || [];
    a.push('|C');
    for (let i = 0; i < chg.length; i++) {
        const c = chg[i] || {};
        a.push(c.path || '', String(c.additions || 0), String(c.deletions || 0), c.pending ? '1' : '0');
    }
    return a.join('\u0001');
}

/**
 * 把一个"可能是对象"的字段压成可比较的键。
 * 对象会真正序列化（所以内容变了签名一定变），字符串取长度 + 首尾片段。
 */
export function objKeyOf(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v.length + ':' + v.slice(0, 24) + ':' + v.slice(-24);
    try { return 'j' + JSON.stringify(v); } catch { return 'x' + String(v).length; }
}

export function renderMsgSnapshot(msg, idx) {
    const hit = snapCache.get(msg);
    if (hit !== undefined && hit.idx === idx && hit.text !== undefined) return hit.text;
    const text = JSON.stringify({
        r: msg.role, k: msg.kind, d: !!msg.draft, c: msg.content,
        a: msg.actions, at: msg.attachments, p: msg.parts, u: msg.undoFromIndex,
        s: msg.status, t: msg.title, h: msg.handle, pl: msg.payload, hi: !!msg.hidden,
        // 截断态也影响 class，必须进快照，否则会复用带旧 ofai-truncated 的元素
        tr: OFAI.truncationIndex >= 0 && idx >= OFAI.truncationIndex,
    });
    snapCache.set(msg, { idx, text, cheap: msgSigOf(msg, idx) });
    return text;
}

export function resetSnapCache() {
    snapCache = new WeakMap();
}

/**
 * 当前正在画的是"哪一份会话"。
 *
 * 这个必须进复用判断：renderConversation 画只读预览时，会把 OFAI.convHistory
 * 临时换成另一条对话的数据。两条对话里出现内容完全相同的消息是很常见的
 * （比如同一句开场白），而元素身上的签名缓存是上一份会话留下的 ——
 * 不带这个判别就会把 A 的元素当成 B 的复用，界面显示错内容。
 */
export let renderedScope = '';

/** 换会话时递增，让所有元素身上的旧签名立刻失效。 */
export function applyRenderedScope(key) {
    const k = String(key || 'live');
    if (k === renderedScope) return;
    renderedScope = k;
    scopeSeq++;
    // 换会话时必须整体重画：留着同一批元素会让新旧内容混在一起
    try {
        document.querySelectorAll('[data-ofai-idx]').forEach((el) => { el.dataset.ofaiSig = ''; });
    } catch { /* ignore */ }
}
export let scopeSeq = 0;

export function removeRenderedMessage(el) {
    try {
        if (el._ofaiCleanup) el._ofaiCleanup();
    } catch { /* ignore */ }
    el.remove();
}

export function isTruncatedIdx(idx) {
    return OFAI.truncationIndex >= 0 && idx >= OFAI.truncationIndex;
}

// 收集当前已渲染的消息元素，按 data-ofai-idx 建索引。
// 注意：必须匹配所有带 data-ofai-idx 的元素 —— 系统/子agent卡片用的是
// ofai-agent-card 类而不是 ofai-msg，漏掉它们会导致每次渲染都重复添加。
export function collectRenderedMessageEls(conv) {
    const map = new Map();
    if (!conv) return map;
    const list = conv.querySelectorAll(':scope > [data-ofai-idx]');
    for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!el || !el.dataset) continue;
        const k = Number(el.dataset.ofaiIdx);
        if (Number.isFinite(k)) map.set(k, el);
    }
    return map;
}

// 截断线：先摘掉旧的，需要时再插到正确位置。简单直接，不做复杂重定位。
export function syncTruncationLine(conv, ti, total) {
    const old = conv.querySelector(':scope > .ofai-truncation-line');
    if (old) old.remove();
    if (!(ti >= 0 && ti <= total)) return;
    const line = document.createElement('div');
    line.className = 'ofai-truncation-line';
    line.innerHTML = '<span class="ofai-cut-ico">' + iconSvg('scissors', 12) + '</span> ─── 截断线 ─── <span class="ofai-cut-ico">' + iconSvg('scissors', 12) + '</span>';
    const next = conv.querySelector(':scope > [data-ofai-idx="' + ti + '"]');
    if (next) conv.insertBefore(line, next);
    else conv.appendChild(line);
}
