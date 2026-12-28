// recall：翻自己的历史（list / grep / read）。
//
// 从 tools.js 整块搬出来的 —— 它的实现只用到自己这几个小函数，和工具执行主循环无关。

﻿import {

    createChatMessages,
    deleteChatMessages,
    formatChatLines,
    getCharacterInfo,
    getChatMessages,
    getLastMessageId,
    listCharacterChats,
    parseFloorValue,
    readCharacterChat,
    setChatMessages,
} from '../src/chat-ops.js';
import { formatLibraryReadForModel, getWorldbookListing, libraryGrep, libraryLs, libraryRead, libraryWrite, libraryWsOp, parseLibraryPath, previewInject } from '../src/library.js';
import { TOOL_SETS, contextTurnWindow } from '../src/prompt.js';
import { OFAI, checkConfirmToken, getCtx, isVisibleUserMsg } from '../src/state.js';
import { TASK_RESULT_PREVIEW } from '../src/api.js';
import { requestUserAnswers } from '../ui/ask.js';
import { tryRepairJson } from '../ui/dom.js';
import { addLog } from '../ui/log.js';
import { pushUndo } from '../src/undo.js';
import { inspectEnv } from '../src/env.js';
import { toolWait, toolWatch } from '../src/wait.js';
import { fetchUrl, runScript, runSearch } from '../src/net.js';
import { DS_TOOL_DEFS, dsAsr, dsFetch, dsOcr, dsSearch, dsUploadFile, formatOcrForModel, formatSearchForModel } from '../src/deepseek-app.js';
import { attachWorkspaceExports, isBrowserDownloadAction, wantsLocalDownload, withExportIntercept } from '../src/export-intercept.js';
import { inspectUi, invokeAction } from '../src/ui-ops.js';
import { beginTextEdit, endTextEdit, lockSink, unlockSink, listLocks, getFloorLiveBuffer } from '../src/sink.js';
import { prepareReload } from '../src/persist.js';
import { scheduleSessionSave } from '../src/persist.js';
import { readWorkspaceFile, writeWorkspaceFile } from '../src/persist.js';
import { applyCommittedText, applyPendingEdit, canonicalEditName, executeEditTool, isEditToolName } from '../src/edits.js';
import { pendingWriteHint, shouldAutoApplyTarget } from '../src/apply-policy.js';
import { perfStart } from '../src/perf.js';
import { runRegex } from '../src/regex-io.js';



const RECALL_INLINE = 8000;      // 单次返回多少字符（够一次读完常见结果）
const RECALL_MAX = 40000;        // 单次上限，再大就分页
// op 放前面：ws_op 的 path 只说明"动的是哪个路径"，真正区分这条调用的是 mkdir 还是 rmdir。
const RECALL_ARG_KEYS = ['op', 'path', 'target', 'url', 'name', 'q', 'pattern', 'field', 'at', 'action', 'event'];

/** 按时间顺序把 convHistory 里所有工具调用摊平，带回合号和"还在不在上下文里"。 */
export function collectRecallItems() {
    const hist = Array.isArray(OFAI.convHistory) ? OFAI.convHistory : [];
    const win = contextTurnWindow(hist);
    const items = [];
    let turn = 0;
    for (const m of hist) {
        if (!m || m.draft) continue;
        if (isVisibleUserMsg(m)) turn++;
        if (m.kind === 'worker_followup') continue;   // 子agent汇报不算主对话的工具调用
        for (const p of (m.parts || [])) {
            if (!p || p.kind !== 'tool') continue;
            items.push({
                index: items.length + 1,
                turn,
                mid: m.mid,
                id: p.id,
                name: String(p.name || 'unknown'),
                args: (p.args && typeof p.args === 'object') ? p.args : {},
                result: String(p.result == null ? '' : p.result),
                error: String(p.error == null ? '' : p.error),
                pending: !!p.pending,
                incomplete: !!p.incomplete,
                inContext: !win.trimOn || turn >= win.inContextFrom,
            });
        }
    }
    // 异步子代理的完整结论只存在 subagent_card.payload（worker_followup 只是送进主对话的副本）。
    // 主请求会把过长的 task 结果裁成头尾窗口，所以 recall 必须能回到这份原文，否则中段就真失联了。
    // 阻塞式 task 的完整 JSON 已在上面作为普通工具调用收录，按 handle 去重，避免读两遍同一份。
    for (const m of hist) {
        if (!m || m.draft || m.kind !== 'subagent_card' || !m.handle) continue;
        const handle = String(m.handle);
        const result = String(m.payload == null ? '' : m.payload);
        if (!result) continue;
        let alreadyHasFull = false;
        for (const it of items) {
            if (it.name !== 'task') continue;
            try {
                const j = JSON.parse(it.result);
                if (j && String(j.handle || '') === handle && typeof j.result === 'string' && j.result === result) { alreadyHasFull = true; break; }
            } catch { /* 不是阻塞式 task 的 JSON，继续找 */ }
        }
        if (alreadyHasFull) continue;
        let cardTurn = 0; for (const x of hist) { if (x === m) break; if (isVisibleUserMsg(x)) cardTurn++; }
        const over = result.length > TASK_RESULT_PREVIEW.thresholdChars;
        items.push({
            index: items.length + 1, turn: cardTurn, mid: m.mid, id: 'card:' + handle,
            name: 'task', args: { name: handle, description: m.title || '', subagent_type: m.subagent_type || '' },
            result, error: '', pending: false, incomplete: false,
            inContext: !win.trimOn || cardTurn >= win.inContextFrom,
            partiallyInContext: over, origin: 'subagent_card',
        });
    }
    for (const it of items) {
        if (it.name === 'task' && it.result.length > TASK_RESULT_PREVIEW.thresholdChars) {
            it.partiallyInContext = true;
            it.inContext = false; // 请求里只有头尾；完整原文要 recall 分段取
        }
    }
    // 同一个工具 + 同一份参数调过多次 —— 这正是"同样参数读出不一样"的场景，标出来
    const groups = new Map();
    for (const it of items) {
        const k = it.name + '\u0000' + safeJson(it.args);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(it.index);
    }
    for (const it of items) {
        const g = groups.get(it.name + '\u0000' + safeJson(it.args)) || [];
        it.sameArgs = g.length > 1 ? g : null;
    }
    return { items, win };
}

export function safeJson(v) {
    try { return JSON.stringify(v == null ? {} : v); } catch { return ''; }
}

/**
 * 按字符数裁剪一段要进模型的文本，**并且自己说出来**。
 *
 * 以前有几处直接 `.slice(0, N)` / `.substring(0, N)` 就返回，模型看到的是"一份完整的
 * JSON / 一条完整的消息"，而实际只有前半截 —— 它会据此断言后面没有内容。
 * 这里统一成一种形状：被裁就追一行"只显示前 N 字，原文 M 字"。只说截断事实，
 * 不在这里教下一步用哪个工具、传什么参数——取回方式是工具定义的事。
 *
 * 通用判据，不为任何具体工具写特化分支。
 */
export function truncateForModel(text, maxChars) {
    const s = String(text == null ? '' : text);
    const cap = Number(maxChars);
    if (!Number.isFinite(cap) || cap <= 0 || s.length <= cap) {
        return { text: s, truncated: false, shownChars: s.length, totalChars: s.length };
    }
    const head = s.slice(0, cap);
    return {
        text: head + '\n\n[已截断：只显示前 ' + cap + ' 字，原文共 ' + s.length + ' 字。]',
        truncated: true,
        shownChars: cap,
        totalChars: s.length,
    };
}

export function recallTarget(args) {
    for (const k of RECALL_ARG_KEYS) {
        const v = args && args[k];
        if (typeof v === 'string' && v) return v.length > 60 ? v.slice(0, 60) + '…' : v;
    }
    return '';
}
function recallStatus(it) {
    if (it.error) return '失败';
    if (it.pending) return '待确认';
    if (it.incomplete) return '未应用';
    return it.result.length + ' 字';
}
function recallBody(it) {
    if (it.error) return '工具 ' + it.name + ' 失败：' + it.error;
    if (it.incomplete) return '未应用（截断/残缺）： ' + it.name + ' 未应用（截断/残缺）：' + (it.error || it.result);
    if (it.pending) return '待用户确认： ' + it.name + ' 待用户确认：' + it.result;
    return '返回：\\n ' + it.name + ' 返回：\n' + it.result;
}
/** 按**码点**切，避免把 emoji 之类的代理对切成半个字符。offset 从 1 数。 */
export function recallSlice(text, offset, limit) {
    const pts = Array.from(String(text == null ? '' : text));
    const cap = Math.min(RECALL_MAX, Math.max(1, parseInt(limit, 10) || RECALL_INLINE));
    const start = Math.max(0, (parseInt(offset, 10) || 1) - 1);
    const text2 = pts.slice(start, start + cap).join('');
    const end = start + Array.from(text2).length;
    return { text: text2, start: start + 1, end, total: pts.length,
             truncated: end < pts.length, nextOffset: end + 1 };
}

export async function runRecall(args, execOpts) {
    if (execOpts && execOpts.role === 'worker') {
    throw new Error('recall 仅支持读取主会话的工具记录。');
    }
    const action = String(args.action || args.op || 'list').toLowerCase();
    const { items, win } = collectRecallItems();
    if (!items.length) return '当前会话没有工具调用记录。';
    const scene = win.trimOn
        ? '已完成 ' + win.turnsCompleted + ' 轮；已启用历史对话压缩，最近 ' + win.keepTurns
          + ' 轮保留完整过程'
          + (win.everyTurns > 1
              ? '（为保住上下文缓存，每 ' + win.everyTurns + ' 轮才检查并更新一次压缩边界，下次检查还要再完成 '
                + win.nextCheckInTurns + ' 轮；当前比设置的最低保留数多留的明细仍完整在上下文里）'
              : '（每轮检查一次）')
          + '；第 ' + win.inContextFrom + ' 轮之前的工具结果仅保留概览。'
        : '轮；历史对话未压缩，工具结果原文仍在上下文中。 ' + win.turnsCompleted + ' 个回合；当前没开「老回合压缩」，历史原文都还在上下文里。';
    const head = (extra) => ['（历史工具调用共 ' + items.length + ' 次。' + scene + '）', extra].filter(Boolean).join('\n');

    if (action === 'list') {
        const name = String(args.name || '').trim();
        const q = String(args.q || '').trim();
        let list = items;
        if (name) list = list.filter((it) => it.name === name);
        if (q) list = list.filter((it) => (recallTarget(it.args) + ' ' + safeJson(it.args)).includes(q));
        const offset = Math.max(1, parseInt(args.offset, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(args.limit, 10) || 40));
        const page = list.slice(offset - 1, offset - 1 + limit);
        if (!page.length) return head('') + '\n这个筛选条件下没有匹配的调用'
            + (name ? '（name=' + name + '）' : '') + (q ? '（q=' + q + '）' : '') + '。';
        const lines = page.map((it) => {
            const others = it.sameArgs ? it.sameArgs.filter((n) => n !== it.index) : [];
            return '#' + it.index + '  回合' + it.turn + '  ' + it.name
                + (recallTarget(it.args) ? '  ' + recallTarget(it.args) : '')
                + '  → ' + recallStatus(it)
                + (it.inContext ? '' : '  [原文已不在上下文里]')
                + (others.length ? '  [同参数还调过 #' + others.join(' #') + ']' : '');
        });
        const more = offset - 1 + page.length < list.length;
        const next = more
            ? 'next_offset=' + (offset + limit) + ' limit=' + limit
            : '';
        return [head(''),
                '共 ' + items.length + ' 次调用，筛出 ' + list.length + ' 条，本次显示 ' + offset + '-' + (offset - 1 + page.length) + '：',
                next, '', lines.join('\n')].filter(Boolean).join('\n');
    }

    if (action === 'grep') {
        const pattern = String(args.pattern || args.q || '').trim();
        if (!pattern) {
            throw new Error('recall action=grep 需要 pattern。');
        }
        let re;
        try { re = new RegExp(pattern, 'i'); } catch { re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
        const maxHits = Math.min(100, Math.max(1, parseInt(args.max_hits, 10) || 20));
        const hits = [];
        for (const it of items) {
            const body = it.error || it.result;
            if (!body) continue;
            const at = body.search(re);
            if (at < 0) continue;
            hits.push({ it, at, body });
            if (hits.length >= maxHits) break;
        }
        if (!hits.length) {
            return head('') + '\n没有哪一次工具结果里出现过「' + pattern + '」。';
        }
        const lines = hits.map((x) => {
            const snip = x.body.slice(Math.max(0, x.at - 60), x.at + 160).replace(/\s+/g, ' ');
            return '#' + x.it.index + '  回合' + x.it.turn + '  ' + x.it.name
                + (recallTarget(x.it.args) ? '  ' + recallTarget(x.it.args) : '')
                + (x.it.inContext ? '' : '  [原文已不在上下文里]')
                + '\n    …' + snip + '…';
        });
        return [head(''),
                '命中 ' + hits.length + ' 条' + (hits.length >= maxHits ? '（已达 max_hits=' + maxHits + ' 上限）' : '') + '：',
                '', lines.join('\n')].filter(Boolean).join('\n');
    }

    if (action === 'read') {
        const idx = parseInt(args.index, 10);
        if (!Number.isFinite(idx) || idx < 1 || idx > items.length) {
            throw new Error('recall action=read 需要 index（1~' + items.length + '）。');
        }
        const it = items[idx - 1];
        const body = recallBody(it);
        const sl = recallSlice(body, args.offset, args.limit);
        const meta = [
            '#' + idx + '  第 ' + it.turn + ' 回合  工具 ' + it.name,
            '当时的参数：' + safeJson(it.args),
            '原文共 ' + sl.total + ' 字符，本次显示 ' + sl.start + '-' + sl.end
                + (it.inContext ? '（这条还在上下文里）' : '（来自历史记录，不在当前上下文中）'),
            it.sameArgs && it.sameArgs.length > 1
                ? '同工具、同参数的调用：#' + it.sameArgs.filter((n) => n !== idx).join(' #')
                : '',
            sl.truncated ? 'next_offset=' + sl.nextOffset + ' limit=' + RECALL_INLINE : '',
        ].filter(Boolean).join('\n');
        return meta + '\n\n' + sl.text;
    }

    throw new Error('recall 的 action 只支持 list / grep / read，收到：' + action);
}
