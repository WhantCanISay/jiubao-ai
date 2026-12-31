import {
    deleteChatMessages,
    getChatMessages,
    parseFloorValue,
    parseFloorsParam,
    setChatMessages,
    captureChatBinding,
    chatBindingProblem,
    cloneChatMessage,
} from './chat-ops.js';
import { libraryRead, libraryWrite, parseLibraryPath } from './library.js';
import { pendingWriteHint, shouldAutoApplyTarget } from './apply-policy.js';
import { findWorkspaceByName, readWorkspaceFile } from './persist.js';
import { getFloorLiveBuffer, getLockForTarget, setLive } from './sink.js';
import { OFAI } from './state.js';
import { 工具工作区 } from './runs.js';
import { tryRepairJson } from '../ui/dom.js';
import { addLog } from '../ui/log.js';
import { pushUndo } from './undo.js';
import { clip, looksIncompleteText } from './util.js';
import { stoppedToolError } from './net.js';

const WRITE_MAX_CHARS = 8000;

export const EDIT_TOOL_NAMES = [
    'str_replace', 'insert', 'write', 'delete_floor',
    'edit_floor', 'edit_lines', 'ofai_append', 'ofai_delete', 'ofai_replace',
    'ofai_replace_regex', 'ofai_edit_line', 'ofai_delete_range',
];

const ALIAS_TO_CANONICAL = {
    edit_floor: 'write',
    ofai_append: 'insert',
    ofai_delete: 'delete_floor',
    ofai_delete_range: 'delete_floor',
    ofai_replace: 'str_replace',
    ofai_replace_regex: 'str_replace',
    ofai_edit_line: 'str_replace',
    edit_lines: 'write',
};

export function canonicalEditName(name) {
    return ALIAS_TO_CANONICAL[name] || name;
}

export function isEditToolName(name) {
    return EDIT_TOOL_NAMES.includes(name);
}

export function shouldAutoApply(floor) {
    return shouldAutoApplyTarget('chats/@current/' + floor);
}

function flagTrue(v) {
    return v === true || v === 1 || v === 'true' || v === '1' || v === 'yes';
}

function requestedFloors(start, end) {
    const out = [];
    for (let f = start; f <= end; f++) out.push(f);
    return out;
}

function throwIfStopped(execOpts) {
    const signal = execOpts?.abortSignal || OFAI.currentAbort?.signal;
    if (signal?.aborted) throw stoppedToolError();
}

function rejectIncomplete(name, attrs, reason) {
    return {
        name,
        attrs,
        incomplete: true,
        error: reason,
        result: '',
    };
}

function floorAnchorFromMsg(msg) {
    return {
        swipe_id: msg?.raw?.swipe_id,
        send_date: msg?.raw?.send_date,
        fingerprint: String(msg?.message || '').slice(0, 80),
    };
}

export function resolveEditTarget(args = {}) {
    const t = String(args.target || args.path || '').trim();
    if (t) return t;
    if (args.floor != null && String(args.floor).trim() !== '') {
        const floor = parseFloorValue(args.floor);
        if (Number.isNaN(floor)) throw new Error('无效楼层: ' + args.floor);
        return 'chats/@current/' + floor;
    }
    throw new Error('需要 target（如 chats/@current/3、worldbooks/书/uid、presets/名/条目、ws/文件）或 floor');
}

function stripLineGutter(s) {
    const text = String(s ?? '');
    const lines = text.split('\n');
    if (!lines.length) return text;
    const numbered = lines.every((ln) => ln === '' || /^\s*\d+\|/.test(ln));
    if (numbered) return lines.map((ln) => ln.replace(/^\s*\d+\|/, '')).join('\n');
    if (/^\s*\d+\|/.test(text) && !text.includes('\n')) return text.replace(/^\s*\d+\|/, '');
    return text;
}

function extractLiveContent(raw) {
    if (raw == null) return '';
    if (typeof raw !== 'string') return extractFromObj(raw);
    try {
        return extractFromObj(JSON.parse(raw));
    } catch {
        return raw;
    }
}

function extractFromObj(obj) {
    if (obj == null) return '';
    if (typeof obj === 'string') return obj;
    if (typeof obj.content === 'string') return obj.content;
    if (typeof obj.value === 'string') return obj.value;
    if (typeof obj.text === 'string') return obj.text;
    throw new Error('该路径没有可编辑的正文。');
}

function fieldTextFromMeta(obj, field) {
    const f = String(field || 'content').toLowerCase();
    if (f === 'key' || f === 'keys') {
        const k = obj.key;
        return Array.isArray(k) ? k.join(', ') : String(k || '');
    }
    if (f === 'keysecondary') {
        const k = obj.keysecondary;
        return Array.isArray(k) ? k.join(', ') : String(k || '');
    }
    if (f === 'comment') return String(obj.comment || '');
    if (f === 'enabled') return obj.enabled === false || obj.disable === true ? 'false' : 'true';
    return extractFromObj(obj);
}

async function readLiveTarget(target, args = {}, execOpts = {}) {
    const parsed = parseLibraryPath(target);
    const field = String(args.field || 'content').toLowerCase();
    if (parsed.kind === 'chat_floor' && parsed.current) {
        const floor = parseFloorValue(parsed.floor);
        if (Number.isNaN(floor)) throw new Error('无效楼层: ' + parsed.floor);
        const msgs = getChatMessages(floor);
        const live = getFloorLiveBuffer(floor);
        if (live.mode === 'missing' && !msgs.length) throw new Error('楼层不存在: ' + floor);
        return {
            parsed,
            target: 'chats/@current/' + floor,
            floor,
            text: live.text,
            msgs,
            live,
        };
    }
    if (parsed.kind === 'ws' || parsed.kind === 'workspace_files') {
        let wsId = 工具工作区(execOpts);
        if (parsed.kind === 'workspace_files') {
            const w = await findWorkspaceByName(parsed.wsName);
            if (!w) throw new Error('找不到工作区: ' + parsed.wsName);
            wsId = w.id;
        }
        if (!wsId) throw new Error('没有当前工作区');
        const rec = await readWorkspaceFile(wsId, parsed.filePath);
        const text = rec && typeof rec.text === 'string' ? rec.text : '';
        return {
            parsed,
            target,
            floor: null,
            text,
            msgs: [],
            wsId,
            live: { text, source: 'library', mode: parsed.kind, field, missing: !rec },
        };
    }
    const raw = await libraryRead(target);
    let obj = raw;
    if (typeof raw === 'string') {
        try { obj = JSON.parse(raw); } catch { obj = raw; }
    }
    const text = (obj && typeof obj === 'object' && field && field !== 'content')
        ? fieldTextFromMeta(obj, field)
        : extractLiveContent(raw);
    return {
        parsed,
        target,
        floor: null,
        text,
        msgs: [],
        live: { text, source: 'library', mode: parsed.kind, field },
    };
}

function assertWorkerTarget(parsed, execOpts) {
    if (execOpts?.workerType === 'floorEdit' && !(parsed.kind === 'chat_floor' && parsed.current)) {
        throw new Error('floorEdit 代理只能改 chats/@current/<楼号>');
    }
}

function indexesOf(hay, needle) {
    if (!needle) return [];
    const out = [];
    let from = 0;
    while (from <= hay.length) {
        const i = hay.indexOf(needle, from);
        if (i < 0) break;
        out.push(i);
        from = i + Math.max(needle.length, 1);
    }
    return out;
}

function snippetAround(text, idx, len, radius = 80) {
    const start = Math.max(0, idx - radius);
    const end = Math.min(text.length, idx + len + radius);
    const line = 1 + String(text).slice(0, idx).split('\n').length - 1;
    return 'L' + line + ': ' + (start > 0 ? '…' : '') + String(text).slice(start, end).replace(/\n/g, '↵') + (end < text.length ? '…' : '');
}

function missingStringError(label, text, needle) {
    const lines = String(text || '').split('\n');
    const prefix = String(needle || '').slice(0, 12);
    const nearby = [];
    if (prefix.length >= 2) {
        lines.forEach((ln, i) => {
            if (ln.includes(prefix) || (prefix.length >= 4 && ln.includes(prefix.slice(0, 4)))) {
                nearby.push('L' + (i + 1) + ': ' + clip(ln, 120));
            }
        });
    }
    const head = lines.slice(0, 4).map((ln, i) => 'L' + (i + 1) + ': ' + clip(ln, 100)).join('\n');
    return label + ' 在当前原文中不存在。\\n'
        + (nearby.length ? '可能相关的行：\n' + nearby.slice(0, 6).join('\n') : ('原文开头：\n' + head));
}

function uniqueIndex(text, needle, label) {
    const idxs = indexesOf(text, needle);
    if (!idxs.length) throw new Error(missingStringError(label, text, needle));
    if (idxs.length > 1) {
        const shown = idxs.slice(0, 6).map((i, k) => '出现#' + (k + 1) + '  ' + snippetAround(text, i, needle.length)).join('\n');
        throw new Error(label + ' 出现了 ' + idxs.length + ' 次，默认只改唯一匹配。\n' + shown);
    }
    return idxs[0];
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

function parseLineNumber(value, lineCount) {
    let n = parseInt(value, 10);
    if (n === 0) n = 1;
    if (Number.isNaN(n) || n < 1) {
        throw new Error('无效行号: ' + value + '。');
    }
    if (n > lineCount + 1) {
        throw new Error('行号 ' + n + ' 超出范围（共 ' + lineCount + ' 行，从 1 起）。');
    }
    return n;
}

function pendingResult(name, attrs, oldContent, newContent, resultText, wsId, bindingFloors) {
    const target = attrs?.target || (attrs?.floor != null ? 'chats/@current/' + attrs.floor : '');
    return {
        name,
        attrs,
        /* 挂起时是哪个工作区：用户点「应用」那一刻可能已经切走了，重放得回原来那个。 */
        wsId: wsId || '',
        content: newContent,
        oldContent,
        newFullContent: newContent,
        pending: true,
        result: pendingWriteHint(target) + (resultText ? '\n' + resultText : ''),
        ...(Array.isArray(bindingFloors) && bindingFloors.length
            ? { chatBinding: captureChatBinding(bindingFloors) }
            : {}),
    };
}

async function persistFloor({ floor, oldContent, newContent, action, name, attrs, resultText, msgs, force }) {
    const target = 'chats/@current/' + floor;
    const auto = force || shouldAutoApplyTarget(target);
    if (!auto) {
        return pendingResult(name, attrs, oldContent, newContent, resultText, undefined, [floor]);
    }
    const msg = (msgs && msgs[0]) || getChatMessages(floor)[0];
    pushUndo({
        floorId: floor,
        oldContent,
        newContent,
        action: action || 'edit',
        expectedAfter: newContent,
        target: 'chats/@current/' + floor,
        anchor: floorAnchorFromMsg(msg),
    });
    if (getLockForTarget(target)) {
        try { await setLive(target, newContent, { persist: false }); } catch { /* still persist */ }
    }
    await setChatMessages([{ message_id: floor, message: newContent }], { refresh: 'affected' });
    return {
        name,
        attrs,
        content: newContent,
        oldContent,
        newFullContent: newContent,
        result: resultText,
    };
}

function packForField(field, newContent) {
    const f = String(field || 'content').toLowerCase();
    if (f === 'key' || f === 'keys') return { key: newContent };
    if (f === 'keysecondary') return { keysecondary: newContent };
    if (f === 'comment') return { comment: newContent };
    if (f === 'enabled') return { enabled: newContent === true || newContent === 'true' || newContent === '1' };
    if (f === 'disable') return { disable: newContent === true || newContent === 'true' || newContent === '1' };
    return { content: newContent };
}

async function persistLibrary(target, oldContent, newContent, args, name, attrs, force, execOpts) {
    if (!force && !shouldAutoApplyTarget(target)) {
        return pendingResult(name, { ...attrs, field: args.field || attrs.field || 'content' }, oldContent, newContent, target, 工具工作区(execOpts));
    }
    const pack = packForField(args.field || attrs.field, newContent);
    const msg = await libraryWrite(target, pack, {
        confirm_token: args.confirm_token || args.confirmToken,
    }, execOpts);
    return {
        name,
        attrs: { ...attrs, field: args.field || attrs.field || 'content' },
        content: newContent,
        oldContent,
        newFullContent: newContent,
        result: msg,
    };
}

async function commitText({ live, oldContent, newContent, args, name, resultText, action, execOpts, force }) {
    const userForce = !!(force || execOpts?.force);
    if (live.floor != null) {
        return persistFloor({
            floor: live.floor,
            oldContent,
            newContent,
            action: action || 'edit',
            name,
            // **必须把原始参数带进待写入记录**：只留 target/floor 的话，点「应用」时就没有
            // old_string / line / after_string 这些东西可以重放，只能拿挂起那一刻的整份快照覆盖现场
            // —— 同一 target 上多条挂起就会互相盖掉（静默丢数据）。原始参数是重放的唯一依据。
            attrs: { ...(args || {}), target: live.target, floor: String(live.floor) },
            resultText,
            msgs: live.msgs,
            force: userForce,
        });
    }
    return persistLibrary(live.target, oldContent, newContent, args, name, { target: live.target, field: args.field || live.live?.field }, userForce, execOpts);
}

function pendingPackOf(action) {
    const pack = action && action.attrs ? action.attrs.pack : null;
    return pack && typeof pack === 'object' && !Array.isArray(pack) ? pack : null;
}

function looksMissing(err) {
    const msg = String((err && err.message) || err || '');
    return /找不到|不存在|not found|missing/i.test(msg);
}

function isFloorTarget(action, attrs = {}) {
    const a = attrs || {};
    if (a.floor != null && String(a.floor).trim() !== '') return true;
    const t = String(a.target || a.path || '');
    return /^chats\//i.test(t);
}

/**
 * 点「应用」时重放一条挂起的编辑 —— **不要**拿挂起那一刻的整份快照去覆盖现场。
 *
 * 为什么必须重放（这是静默丢数据的根因）：
 *   区域未勾选自动应用时，同一条 str_replace 只做一次读写：`readLiveTarget` 拿到当时正文，
 *   算出整份 newContent，然后走 `pendingResult` 把**整份正文**挂进 action（`newFullContent`）。
 *   挂起期间一个字都不写，所以同一 target 上的第 2..N 条读到的是**同一份原文**，
 *   各自攥着一份"原文 + 自己那一处"的快照。
 *   应用时若逐条整份覆盖，后写的把前面的全盖掉 —— 一轮 14 条只落地最后一条，
 *   而 14 条 action 全被标 applied。丢的东西是静默的。
 *
 * 重放之后就对了：
 *   · 第 2 条在**第 1 条刚写完的现场**上重新算 old_string → 前一条的结果成为后一条的起点，
 *     N 条按顺序全部落地；
 *   · 现场已被改动、导致 old_string/行号/insert 锚点不存在时，被调方自己会**抛错**
 *     （和勾了自动应用时一模一样），不再静默覆盖；
 *   · 也因此不需要跟 N 份过期快照做合并。
 *
 * 只认"能安全重放"的形状：attrs 里有该工具定位/替换所需的参数。
 * 认不出来（历史遗留的挂起项、或本来就没存 attrs）就**响亮拒绝**，绝不退回整份覆盖。
 * 返回 true 表示已重放；返回 false 表示"这条不该走重放"，交给调用方原路处理。
 */
export async function applyPendingEdit(action) {
    if (!action || !action.pending) return false;
    const attrs = action.attrs;
    if (!attrs || typeof attrs !== 'object') return false;
    const name = replayToolName(action.type);
    if (!name) return false;
    // ── 工作区的开目录 / 改名移动（plan §B1）────────────────────────────────
    // 它们在 surfaces.js 的 `wsOp` 里，**不在 executeEditTool 的分派表里**，所以重放要单独走一条路。
    // 为什么把这两种也做成"可挂起 + 可重放"：它们原来**既不问用户、也不挂起**，
    // 而工作区里往往放着用户在意的东西（不只是 AI 的草稿）——
    // 删一个目录、把一条对话改名，用户该有机会说"不"。
    if (name === 'ws_op') {
        const gap = replayArgsGap(name, attrs);
        if (gap) throw new Error('这条挂起的 ws_op 参数不全（' + gap + '），没法重放。');
        const { wsOp } = await import('./surfaces.js');
        // 重放就是"用户已经决定应用"，所以显式 force（绕过那道门本身）。
        const out = await wsOp({ ...attrs, force: true });
        const parsed = (() => { try { return JSON.parse(String(out || '')); } catch { return null; } })();
        if (!parsed || parsed.ok !== true) {
            throw new Error('应用这条 ws_op（' + attrs.op + ' ' + (attrs.path || '') + '）失败：'
                + ((parsed && (parsed.reason || parsed.error)) || String(out || '').slice(0, 200)));
        }
        action.result = out != null ? String(out) : action.result;
        action.pending = false;
        return true;
    }
    // 定位不了 target 的重放没有意义（会去读错对象）。
    try {
        resolveEditTarget(attrs);
    } catch {
        return false;
    }
    // 聊天内的待确认编辑绑定到发起时的具体聊天与目标消息。切到别的角色/聊天文件后，
    // 哪怕楼号、正文都相同也不能重放；缺绑定（旧版本挂起项）同样不能拿楼号去猜。
    if (isFloorTarget(action, attrs)) {
        const bindingProblem = chatBindingProblem(action.chatBinding);
        if (bindingProblem) throw new Error(bindingProblem);
    }
    // 这条记录的 attrs 里有没有"重放这次操作"需要的东西？
    // 没有的话（典型：attrs 里只剩 target/floor 的历史遗留挂起项）绝不能拿过期快照去覆盖现场。
    const whyNoReplay = replayArgsGap(name, attrs);
    if (whyNoReplay) {
        throw new Error('这条挂起的 ' + name + ' 没有存够重放所需的参数（' + whyNoReplay + '），'
            + '不能拿挂起那一刻的快照去覆盖现在的现场（那会静默盖掉同一目标上的其他修改）。');
    }
    // 重放会真的写盘，所以必须 force：apply 这一动作本身就是"用户已经决定应用"。
    const out = await executeEditTool(name, attrs, '', { role: 'main', force: true });
    if (!out) throw new Error('重放 ' + name + ' 没有返回结果，写入未应用。');
    if (out.error || out.incomplete) {
        throw new Error('应用这条 ' + name + '（目标 ' + (attrs.target || attrs.path || attrs.floor) + '）失败：'
            + (out.error || out.result || '原因未知')
            + '\n（重放时现场和它挂起时已经不一样了 —— 同一目标上的前一条改动可能吃掉了它的匹配串/锚点。）');
    }
    if (out.pending) {
        throw new Error('内部状态错误：重放后仍被标记为待确认，写入未应用。');
    }
    // 账目与界面都换成"刚刚真正写了什么"：挂起时攥的那份快照已经不是事实了。
    action.content = out.content != null ? out.content : action.content;
    action.oldContent = out.oldContent != null ? out.oldContent : action.oldContent;
    action.newFullContent = out.newFullContent != null ? out.newFullContent : action.content;
    action.result = out.result != null ? out.result : action.result;
    action.pending = false;
    return true;
}

/**
 * 检查 attrs 里有没有重放该操作所需的参数。缺了就返回缺什么（中文），够就返回 ''。
 * 判据是通用的：每个工具都只要求"它自己定位/替换所必需的那几个键"。
 */
function replayArgsGap(name, attrs) {
    const has = (k) => attrs[k] != null && String(attrs[k]).trim() !== '';
    switch (name) {
        case 'str_replace':
            // 批量形式（edits 数组）也带着重放所需的一切，所以它同样算"能重放"。
            // 这两条判据合起来才是完整的：缺了它们，挂起的记录就只能拿过期快照覆盖现场。
            if (Array.isArray(attrs.edits) && attrs.edits.length) return '';
            return has('old_string') || has('find') ? '' : '缺 old_string / edits';
        case 'insert':
        case 'ofai_append':
            // insert 只要有 content；定位参数缺了会被 insertText 自己拒绝（at 默认 end 也算合法）
            return has('content') || has('after_string') || has('line') || has('at') ? '' : '缺 content 和定位参数';
        case 'write':
        case 'edit_floor':
            return has('content') ? '' : '缺 content';
        case 'edit_lines':
            return attrs.edits != null ? '' : '缺 edits';
        case 'ofai_replace':
            return has('old_string') || has('find') ? '' : '缺 find / old_string';
        case 'ofai_replace_regex':
            return has('pattern') || has('find') || has('old_string') ? '' : '缺 pattern';
        case 'ofai_edit_line':
            return has('line') && (has('content') || has('text')) ? '' : '缺 line 或 content';
        case 'delete_floor':
        case 'ofai_delete':
        case 'ofai_delete_range':
            return has('floor') || has('start') || has('target') ? '' : '缺 floor / start';
        case 'ws_op':
            // 结构操作重放要的就是"哪个操作 + 哪个路径"（mkdir/rmdir 加 path；mv/cp 还有 to）。
            if (!has('op')) return '缺 op';
            if (!has('path') && !has('target')) return '缺 path';
            return '';
        default:
            return '';
    }
}

/** action.type → executeEditTool 认的工具名。认不出来返回 ''（调用方会拒绝重放）。 */
function replayToolName(type) {
    switch (String(type || '')) {
        case 'str_replace': return 'str_replace';
        case 'insert_text': return 'insert';
        case 'insert': return 'insert';
        case 'write': return 'write';
        case 'append': return 'ofai_append';
        case 'delete_floor': return 'delete_floor';
        case 'delete': return 'ofai_delete';
        case 'edit': return 'edit_floor';
        case 'edit_lines': return 'edit_lines';
        case 'replace': return 'ofai_replace';
        case 'replace_regex': return 'ofai_replace_regex';
        case 'edit_line': return 'ofai_edit_line';
        case 'delete_range': return 'ofai_delete_range';
        // 工作区的结构操作（开目录 / 改名移动）：它们在 surfaces.js 的 wsOp 里，
        // applyPendingEdit 对这条名字走单独的分支（不进 executeEditTool）。
        case 'ws_op': return 'ws_op';
        default: return '';
    }
}

export async function applyCommittedText(action) {
    const attrs = action.attrs || {};
    /* 挂起那一刻的工作区：用户点「应用」时可能已经切走了，别往现在这个工作区写。 */
    const 重放工作区 = String(action.wsId || '');
    const floor = attrs.floor != null && String(attrs.floor).trim() !== '' ? parseFloorValue(attrs.floor) : NaN;
    const target = String(attrs.target || attrs.path || '').trim() || (!Number.isNaN(floor) ? 'chats/@current/' + floor : '');
    if (!target) throw new Error('缺少 target / floor');
    // 全文提交（end_text_edit 等）也属于待确认的聊天编辑，不能凭同号楼层写进另一场聊天。
    if (action.pending && isFloorTarget(action, attrs)) {
        const bindingProblem = chatBindingProblem(action.chatBinding);
        if (bindingProblem) throw new Error(bindingProblem);
    }
    const pack = pendingPackOf(action);
    if (attrs.attrsOnly || (action.type === 'library_write' && pack && pack.content == null && action.newFullContent == null && !action.content)) {
        const msg = await libraryWrite(target, pack || {}, attrs, { workspaceId: 重放工作区 });
        return { name: 'library_write', attrs, result: msg };
    }
    const newContent = action.newFullContent != null ? action.newFullContent : (action.content || '');
    let live = null;
    try {
        live = await readLiveTarget(target, attrs, { workspaceId: 重放工作区 });
    } catch (e) {
        // 待写入时现场就读不到（典型：要新建的预设 / 世界书条目还不存在）。
        // 这里不能死掉：原样重放待写入时保存的 pack，才会带上 create 等参数。
        if (action.type === 'library_write' && pack && looksMissing(e) && !isFloorTarget(action, attrs)) {
            const replay = { ...pack };
            if (replay.content == null && newContent) replay.content = newContent;
            const msg = await libraryWrite(target, replay, attrs);
            return { name: 'library_write', attrs, result: msg };
        }
        throw e;
    }
    const oldContent = action.oldContent != null ? action.oldContent : live.text;
    return commitText({
        live,
        oldContent,
        newContent,
        args: attrs,
        name: action.type || 'write',
        resultText: '已应用 ' + live.target,
        action: 'edit',
        force: true,
    });
}

/**
 * 批量形式：一次调用改同一个 target 的多处。
 *
 * 形状（str_replace 的可选参数 edits）：
 *   edits: [{ old_string, new_string, replace_all? }, …]
 *
 * 语义（三条都是硬要求）：
 *   · 按数组顺序在**演进中的现场**上依次试算 —— 第 k 对的现场 = 原文 + 前 k-1 对的结果。
 *     所以后一对可以依赖前一对改出来的文本，也可以故意用它没碰过的原文。
 *   · **整批原子**：全部试算成功才交给 commitText 写。任何一对不成立 → 抛错，一个字节都不写。
 *     报错点名是第几对（从 1 起）、给出那一对的旧串片段与原因（找不到 / 出现多次需要收窄 /
 *     与前面某对重叠），方便直接把那一对改掉重发。
 *   · **只产生一条待写入记录**：整批走一次 commitText，所以未勾选自动应用时只挂起一条，
 *     用户点一次「应用」就整批生效；挂起记录里存的是 edits 原始数组，应用走重放
 *     （见 applyPendingEdit），不是整份快照覆盖。
 *
 * 为什么要有它（实测动机）：一次要改 14 处时，正规工具一次只能做一对，于是模型会绕开去跑脚本 ——
 * 脚本那条路不进撤销、不遵守自动应用、也不调酒馆保存接口。批量形式是把绕路的动机消掉，
 * 不是新增一条旁路。
 */
function batchEditPayloadOf(args) {
    const payload = args && args.edits;
    if (payload == null) return null;
    if (typeof payload === 'string') {
        const raw = payload.trim();
        if (!raw) {
            throw new Error('str_replace 的 edits 是空字符串。它要么是 JSON 数组，要么整条别传，二者选一。');
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            throw new Error('str_replace 的 edits 参数不是合法 JSON（' + ((e && e.message) || String(e)) + '）。');
        }
        return batchEditPayloadOf({ edits: parsed });
    }
    if (!Array.isArray(payload)) {
        throw new Error('str_replace 的 edits 参数必须是数组，每一项形如 { old_string, new_string }。'
            + '收到的是 ' + (typeof payload === 'object' ? '对象' : typeof payload) + '。');
    }
    if (!payload.length) {
            throw new Error('str_replace 的 edits 数组是空的。');
    }
    for (let i = 0; i < payload.length; i++) {
        const one = payload[i];
        const where = 'edits[' + i + ']（第 ' + (i + 1) + ' 对）';
        if (!one || typeof one !== 'object' || Array.isArray(one)) {
            throw new Error('str_replace 的 ' + where + ' 不是对象。每一项形如 { old_string, new_string }。');
        }
        if (typeof one.old_string !== 'string' || !one.old_string) {
            throw new Error(where + ' 缺 old_string（必须是非空字符串，且是现场原文里的连续片段）。');
        }
        if (one.new_string != null && typeof one.new_string !== 'string') {
            throw new Error(where + ' 的 new_string 必须是字符串（删除该片段时留空字符串）。');
        }
        if (one.replace_all != null && typeof one.replace_all !== 'boolean' && typeof one.replace_all !== 'string') {
            throw new Error(where + ' 的 replace_all 只能是布尔值。');
        }
    }
    return payload;
}

/** 把一条 str_replace 批量记录里的第 index 对渲染成给自己的报错片段。 */
function batchPairError(index, text, oldString, why) {
    const at = indexesOf(text, oldString);
    const where = at.length ? snippetAround(text, at[0], oldString.length) : ('原文开头：\n' + String(text).split('\n').slice(0, 4).map((ln, i) => 'L' + (i + 1) + ': ' + clip(ln, 100)).join('\n'));
    return 'str_replace 批量（edits）第 ' + (index + 1) + ' 对不成立：' + why
        + '\n这一对的 old_string：' + clip(oldString, 120)
        + '\n现场相关片段：\n' + where
        + '\n（批量是整批原子的：这一对不成立，整批一个字节都没写。改掉这一对再整批重发。）';
}

async function strReplaceBatch(args, live, name, execOpts, rawEdits) {
    const edits = batchEditPayloadOf({ edits: rawEdits });
    // 规范化：edits 传成 JSON 文本时，待写入记录里统一存**解析后的数组**。
    // 重放判据两种形状都认（replayArgsGap），但统一一种形状，事后的记录/日志更好读。
    args.edits = edits;
    let text = live.text;
    let changed = 0;
    const appliedEntries = [];
    const appliedLines = [];
    for (let i = 0; i < edits.length; i++) {
        const one = edits[i];
        const oldString = stripLineGutter(String(one.old_string));
        const newString = one.new_string != null ? String(one.new_string) : '';
        const replaceAll = flagTrue(one.replace_all) || flagTrue(one.replaceAll);
        if (!oldString) {
            throw new Error('str_replace 批量（edits）第 ' + (i + 1) + ' 对的 old_string 是空的（或只有行号前缀）。'
                + '\n批量是整批原子的：整批一个字节都没写。');
        }
        const idxs = indexesOf(text, oldString);
        if (!idxs.length) {
            // 是不是被本批前面的某一对吃掉了？两个判据任一命中就点名那一对：
            //   · 那一对的旧串与新串拼起来包含这一对要改的原文（前一对把这段连着替换掉了）；
            //   · 这一对的原文本来在**原文**里，现在没了（那就是前一族的直接后果）。
            const swallowedBy = appliedEntries.findIndex((e) => (e.old + e.new).includes(oldString));
            const existedBefore = live.text.includes(oldString);
            const why = swallowedBy >= 0
                ? ('它要改的原文被本批第 ' + (swallowedBy + 1) + ' 对（' + clip(appliedEntries[swallowedBy].old, 60)
                    + ' → ' + clip(appliedEntries[swallowedBy].new, 60) + '）连着改掉了 —— 两对重叠。')
                : ('它要改的原文在现场里找不到（现场 = 原文 + 本批前 ' + i + ' 对的结果）'
                    + (existedBefore ? '，它本来在原文里、是被前面某一对改掉的 —— 两对重叠。' : '。'));
            throw new Error(batchPairError(i, text, oldString, why, swallowedBy));
        }
        if (!replaceAll && idxs.length > 1) {
            const shown = idxs.slice(0, 6).map((k, j) => '出现#' + (j + 1) + '  ' + snippetAround(text, k, oldString.length)).join('\n');
            throw new Error('对不成立：这一对的 old_string 在现场里出现了 ' + idxs.length + ' 次，默认只替换唯一匹配。'
                + '\n（批量是整批原子的：这一对不成立，整批一个字节都没写。）\n' + shown);
        }
        text = replaceAll
            ? text.split(oldString).join(newString)
            : (text.slice(0, idxs[0]) + newString + text.slice(idxs[0] + oldString.length));
        changed += replaceAll ? idxs.length : 1;
        appliedEntries.push({ old: oldString, new: newString });
        appliedLines.push('  #' + (i + 1) + ' ' + clip(oldString, 40) + ' → ' + clip(newString, 40));
    }
    const more = appliedLines.length > 12 ? '（只列前 12 对）' : '';
    return commitText({
        live,
        oldContent: live.text,
        newContent: text,
        args,
        name,
        resultText: 'str_replace ' + live.target + (args.field && args.field !== 'content' ? ' field=' + args.field : '')
            + ' 批量 ' + edits.length + ' 对，共替换 ' + changed + ' 处：\n' + appliedLines.slice(0, 12).join('\n') + more,
        action: 'edit',
        execOpts,
    });
}

async function strReplace(args, funcContent, execOpts, invokedName) {
    const name = invokedName || 'str_replace';
    const target = resolveEditTarget(args);
    const live = await readLiveTarget(target, args, execOpts);
    assertWorkerTarget(live.parsed, execOpts);
    const oldString = stripLineGutter(args.old_string != null ? String(args.old_string) : (args.find != null ? String(args.find) : ''));
    // 截断优先于形状校验：参数是被截断的（而不是写错的）时，报"截断"才有意义 ——
    // 否则半截 JSON 会先撞上"不是合法 JSON"，模型就不知道该重新分段发。
    if (execOpts.truncated) {
        return rejectIncomplete(name, { ...(args.edits != null ? { edits: args.edits } : {}), target, floor: live.floor != null ? String(live.floor) : undefined, field: args.field },
            args.edits != null
                ? '参数截断，整批未写入。'
                : '参数截断，未写入。');
    }
    // 批量形式：只要传了 edits 就走批量。参数校验放在单对解释之前 —— 形状不对要**明确报参数问题**，
    // 不能因为 old_string 恰好也在就静默按单对走（那会让"以为整批原子"变成"只改了第一处"）。
    const batchEdits = args.edits != null ? batchEditPayloadOf(args) : null;
    // 批量优先：传了 edits 就不再按单对解释（两者混着传时以 edits 为准）。
    if (batchEdits) return strReplaceBatch(args, live, name, execOpts, batchEdits);
    const newString = args.new_string != null ? String(args.new_string) : String(funcContent ?? args.content ?? '');
    if (!oldString) throw new Error('str_replace 需要 old_string，且必须是当前原文里的连续片段。');
    const replaceAll = flagTrue(args.replace_all) || flagTrue(args.replaceAll);
    const idxs = indexesOf(live.text, oldString);
    if (!idxs.length) throw new Error(missingStringError('old_string', live.text, oldString));
    if (!replaceAll && idxs.length > 1) {
        const shown = idxs.slice(0, 6).map((i, k) => '出现#' + (k + 1) + '  ' + snippetAround(live.text, i, oldString.length)).join('\n');
        throw new Error('old_string 出现了 ' + idxs.length + ' 次，默认只替换唯一匹配。\n' + shown);
    }
    const newContent = replaceAll
        ? live.text.split(oldString).join(newString)
        : (live.text.slice(0, idxs[0]) + newString + live.text.slice(idxs[0] + oldString.length));
    const n = replaceAll ? idxs.length : 1;
    return commitText({
        live,
        oldContent: live.text,
        newContent,
        args,
        name,
        resultText: 'str_replace ' + live.target + (args.field && args.field !== 'content' ? ' field=' + args.field : '') + ' 替换 ' + n + ' 处',
        action: 'edit',
        execOpts,
    });
}

async function insertText(args, funcContent, execOpts, invokedName) {
    const name = invokedName || 'insert';
    const target = resolveEditTarget(args);
    const live = await readLiveTarget(target, args, execOpts);
    assertWorkerTarget(live.parsed, execOpts);
    const content = funcContent || args.content || '';
    if (execOpts.truncated) {
        return rejectIncomplete(name, { target, floor: live.floor != null ? String(live.floor) : undefined },
            '参数截断，未写入。');
    }
    const after = stripLineGutter(args.after_string != null ? String(args.after_string) : (args.afterString != null ? String(args.afterString) : ''));
    const at = String(args.at || '').trim().toLowerCase();
    const hasLine = args.line != null && String(args.line).trim() !== '';
    let newContent;
    let where;
    if (after) {
        const idx = uniqueIndex(live.text, after, 'after_string');
        newContent = live.text.slice(0, idx + after.length) + content + live.text.slice(idx + after.length);
        where = 'after_string';
    } else if (hasLine) {
        const lines = live.text.split('\n');
        const n = parseLineNumber(args.line, lines.length);
        if (!live.text && n === 1) newContent = String(content);
        else {
            const chunk = String(content).split('\n');
            lines.splice(n - 1, 0, ...chunk);
            newContent = lines.join('\n');
        }
        where = 'line ' + n;
    } else if (at === 'start' || at === 'begin' || at === 'prepend') {
        newContent = joinPrepend(live.text, String(content));
        where = 'start';
    } else if (at === 'end' || at === 'append' || !at) {
        const missingWs = !!(live.live && live.live.missing && (live.parsed?.kind === 'ws' || live.parsed?.kind === 'workspace_files'));
        if (!at && !after && !hasLine && invokedName !== 'ofai_append' && !missingWs) {
            throw new Error('insert 需要 after_string、line（从 1 起）或 at=start|end。');
        }
        newContent = joinAppend(live.text, String(content));
        where = 'end';
    } else {
        throw new Error('insert 的 at 只接受 start 或 end。');
    }
    return commitText({
        live,
        oldContent: live.text,
        newContent,
        args,
        name,
        resultText: 'insert ' + live.target + ' @ ' + where + ' (' + String(content).length + '字)',
        action: invokedName === 'ofai_append' ? 'append' : 'edit',
        execOpts,
    });
}

async function writeText(args, funcContent, execOpts, invokedName) {
    const name = invokedName || 'write';
    const target = resolveEditTarget(args);
    const live = await readLiveTarget(target, args, execOpts);
    assertWorkerTarget(live.parsed, execOpts);
    const newContent = funcContent || args.content || '';
    const attrs = { target, floor: live.floor != null ? String(live.floor) : undefined };
    const isWs = live.parsed?.kind === 'ws' || live.parsed?.kind === 'workspace_files';
    const overCap = !isWs && String(newContent).length > WRITE_MAX_CHARS;
    if (execOpts.truncated || overCap || (!isWs && looksIncompleteText(newContent, live.text))) {
        const why = execOpts.truncated
            ? '参数被截断或正文像半截，写入未应用。'
            : (String(newContent).length > WRITE_MAX_CHARS
                ? ('write 完整未截断上限 ' + WRITE_MAX_CHARS + ' 字（当前 ' + String(newContent).length + '）。')
                : '正文像半截或不完整，写入未应用。');
        return rejectIncomplete(name, attrs, why);
    }
    return commitText({
        live,
        oldContent: live.text,
        newContent,
        args,
        name,
        resultText: 'write ' + live.target + ' (原' + live.text.length + '字 → 新' + String(newContent).length + '字)',
        action: 'edit',
        execOpts,
    });
}

async function deleteFloor(args, invokedName = 'delete_floor', execOpts = {}) {
    let start = args.start != null && String(args.start).trim() !== '' ? parseFloorValue(args.start) : NaN;
    let end = args.end != null && String(args.end).trim() !== '' ? parseFloorValue(args.end) : NaN;
    if (Number.isNaN(start) && Number.isNaN(end)) {
        const target = resolveEditTarget(args);
        const parsed = parseLibraryPath(target);
        if (!(parsed.kind === 'chat_floor' && parsed.current)) {
            if (parsed.kind === 'worldbook_entry' || parsed.kind === 'preset_entry' || parsed.kind === 'ws') {
                throw new Error('delete_floor 只删聊天楼层。library_write path="' + target + '" delete=true（先对齐范围）。');
            }
            throw new Error('delete_floor 只支持 chats/@current/<楼号>，可带 start/end。删条目不用这个工具。');
        }
        start = end = parseFloorValue(parsed.floor);
    } else {
        if (Number.isNaN(start)) start = end;
        if (Number.isNaN(end)) end = start;
    }
    if (Number.isNaN(start) || Number.isNaN(end)) throw new Error('delete_floor 需要 floor 或 start/end');
    if (start > end) { const tmp = start; start = end; end = tmp; }
    const sampleTarget = 'chats/@current/' + start;
    if (!execOpts.force && !shouldAutoApplyTarget(sampleTarget)) {
        const olds = [];
        for (let f = start; f <= end; f++) {
            const msgs = getChatMessages(f);
            if (msgs.length) olds.push(msgs[0].message);
        }
        return pendingResult(
            invokedName,
            { start: String(start), end: String(end), floor: String(start), target: sampleTarget },
            olds.join('\n\n'),
            '',
            '删除 #' + start + (start !== end ? '-' + end : ''),
            undefined,
            requestedFloors(start, end),
        );
    }
    // requested = 这次要求删的楼号（入参区间），已有的 = undoEntries 里那些楼。
    // 两个数必须分开：in 参数区间多长是"意图"，undoEntries 才是"实际存在、会被删掉"的。
    const requested = [];
    const undoEntries = [];
    for (let f = start; f <= end; f++) {
        requested.push(f);
        const msgs = getChatMessages(f);
        if (msgs.length) {
            undoEntries.push({
                floorId: f,
                oldContent: msgs[0].message,
                action: 'delete',
                role: msgs[0].role,
                name: msgs[0].name,
                rawMessage: cloneChatMessage(msgs[0].raw),
            });
        }
    }
    // 请求里不存在的楼号：必须在返回文本里点名，否则模型会以为这些楼也删掉了。
    const missing = requested.filter((f) => !undoEntries.some((e) => e.floorId === f));
    const missingNote = missing.length
        ? '；请求的楼层里有 ' + missing.length + ' 层本来就不存在，没有删除：#' + missing.join('、#')
        : '';
    if (requested.length === 1) {
        const f = requested[0];
        if (!undoEntries.length) {
            // 单层、而且这一层本来就不存在：什么都没删，不能报「已删除」。
            throw new Error('楼层不存在，没有删除：#' + f
                + '。先 library_ls path="chats/@current/" 看当前有哪些楼。');
        }
        const e = undoEntries[0];
        pushUndo(e);
        await deleteChatMessages([f]);
        return {
            name: invokedName,
            attrs: { floor: String(f), target: 'chats/@current/' + f },
            content: '',
            oldContent: e.oldContent,
            result: '已删除 #' + f,
        };
    }
    if (undoEntries.length) {
        pushUndo({ multi: true, entries: undoEntries, action: 'delete_range', insertAt: start });
        // 真删掉的是 undoEntries 里的楼号 —— 报它们，不报入参区间。
        await deleteChatMessages(undoEntries.map((e) => e.floorId));
    }
    return {
        name: invokedName,
        attrs: { start: String(start), end: String(end), floor: String(start) },
        content: '',
        oldContent: undoEntries.map((e) => e.oldContent).join('\n\n'),
        result: '已删除范围 #' + start + '-' + end + ' 里实际存在的 ' + undoEntries.length + ' 层'
            + (undoEntries.length ? '（#' + undoEntries.map((e) => e.floorId).join('、#') + '）' : '')
            + missingNote,
    };
}

async function replaceAcrossFloors(args, funcContent, execOpts, { regex } = {}) {
    const floors = parseFloorsParam(args.floors || args.floor, regex ? 'ofai_replace_regex' : 'ofai_replace');
    const findStr = args.find || args.old_string || '';
    const replaceStr = funcContent || args.content || args.new_string || '';
    if (!regex && !findStr) throw new Error('替换需要 find / old_string');
    let tester = null;
    if (regex) {
        const pattern = args.pattern || findStr;
        const flags = args.flags || 'g';
        if (!pattern) throw new Error('正则替换需要 pattern');
        if (pattern.length > 500) throw new Error('正则表达式过长（超过500字符），已拒绝执行');
        const dangerousPatterns = [
            /\(\?[=!][^)]*\)[*+]\s*$/,
            /\([^)]+\)[*+]\{2,/,
            /\.\*[^|]\.\*[^|]\.\*/,
            /\(\?\{/,
            /\([^)]+\+[^)]*\+[^)]*\)/,
            /\([^)]+\|\s*[^)]+\)[*+]/,
        ];
        if (dangerousPatterns.some((re) => re.test(pattern))) {
            throw new Error('正则表达式模式可能不安全，已拒绝执行');
        }
        tester = new RegExp(pattern, flags);
    }
    const undoEntries = [];
    let changedCount = 0;
    const sampleTarget = floors.length ? 'chats/@current/' + floors[0] : 'chats/@current/0';
    if (!execOpts.force && !shouldAutoApplyTarget(sampleTarget)) {
        return pendingResult(
            regex ? 'ofai_replace_regex' : 'ofai_replace',
            args,
            '',
            replaceStr,
            (regex ? '正则替换 ' : '替换 ') + floors.length + ' 层',
            undefined,
            floors,
        );
    }
    for (const floor of floors) {
        throwIfStopped(execOpts);
        const live = getFloorLiveBuffer(floor);
        const msgs = getChatMessages(floor);
        if (live.mode === 'missing' && !msgs.length) continue;
        const content = live.text;
        let newContent;
        if (regex) {
            if (!tester.test(content)) continue;
            tester.lastIndex = 0;
            newContent = content.replace(tester, replaceStr);
        } else {
            if (!content.includes(findStr)) continue;
            newContent = content.split(findStr).join(replaceStr);
        }
        undoEntries.push({ floorId: floor, oldContent: content, newContent });
        const target = 'chats/@current/' + floor;
        if (getLockForTarget(target)) {
            try { await setLive(target, newContent, { persist: false }); } catch { /* still persist */ }
        }
        await setChatMessages([{ message_id: floor, message: newContent }], { refresh: 'none' });
        changedCount++;
    }
    void execOpts;
    if (undoEntries.length) {
        pushUndo({ multi: true, entries: undoEntries, action: regex ? 'replace_regex' : 'replace' });
        await setChatMessages([], { refresh: 'all' });
    }
    return {
        name: regex ? 'ofai_replace_regex' : 'ofai_replace',
        attrs: args,
        result: (regex ? '正则替换完成: ' : '替换完成: ') + changedCount + '个楼层被修改',
    };
}

async function editOneLine(args, funcContent, execOpts) {
    const target = resolveEditTarget(args);
    const live = await readLiveTarget(target, {}, execOpts);
    assertWorkerTarget(live.parsed, execOpts);
    if (live.floor == null) throw new Error('ofai_edit_line 只支持聊天楼层');
    const lines = live.text.split('\n');
    const n = parseLineNumber(args.line, lines.length);
        if (n > lines.length) throw new Error('行号 ' + n + ' 超出范围（共 ' + lines.length + ' 行）。');
    lines[n - 1] = funcContent || args.content || '';
    return commitText({
        live,
        oldContent: live.text,
        newContent: lines.join('\n'),
        args,
        name: 'ofai_edit_line',
        resultText: '已修改 #' + live.floor + ' 第' + n + '行',
        action: 'edit_line',
        execOpts,
    });
}

function parseEditsPayload(args, funcContent) {
    let editsSource = funcContent
        || (typeof args.edits === 'string' ? args.edits : (Array.isArray(args.edits) ? args.edits : null))
        || args.content
        || '[]';
    if (Array.isArray(editsSource)) return { edits: editsSource, raw: JSON.stringify(editsSource) };
    const raw = String(editsSource);
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new Error('edit_lines内容必须是JSON数组');
        return { edits: parsed, raw };
    } catch (parseErr) {
        const repaired = JSON.parse(tryRepairJson(raw));
        if (!Array.isArray(repaired)) throw new Error('edit_lines内容必须是JSON数组');
        addLog('edit_lines JSON 修复成功', raw.substring(0, 100));
        return { edits: repaired, raw };
    }
}

function applyLineEdits(oldContent, edits) {
    const newLines = oldContent.split('\n');
    const applied = [];
    const replaceEdits = [];
    const deleteEdits = [];
    const insertEdits = [];
    let prependChunks = [];
    let appendChunks = [];
    for (const edit of edits) {
        let action = String(edit.action || 'replace').toLowerCase();
        if (action === 'insert_after') action = 'insert';
        if (action === 'append') {
            appendChunks.push(String(edit.content ?? ''));
            applied.push({ line: 'end', old: '', new: edit.content });
            continue;
        }
        if (action === 'prepend') {
            prependChunks.push(String(edit.content ?? ''));
            applied.push({ line: 'start', old: '', new: edit.content });
            continue;
        }
        if (action === 'replace') replaceEdits.push(edit);
        else if (action === 'delete') deleteEdits.push(edit);
        else if (action === 'insert' || action === 'insert_before') insertEdits.push({ ...edit, _before: action === 'insert_before' });
        else throw new Error('未知编辑动作: ' + action + '。');
    }
    function existingLine(value) {
        const n = parseLineNumber(value, newLines.length);
        if (n > newLines.length) throw new Error('行号 ' + n + ' 超出范围（共 ' + newLines.length + ' 行，从 1 起）。');
        return n;
    }
    replaceEdits.sort((a, b) => parseInt(b.line, 10) - parseInt(a.line, 10));
    for (const edit of replaceEdits) {
        const n = existingLine(edit.line);
        const lineIdx = n - 1;
        applied.push({ line: n, old: newLines[lineIdx], new: edit.content });
        newLines[lineIdx] = edit.content;
    }
    deleteEdits.sort((a, b) => parseInt(b.line, 10) - parseInt(a.line, 10));
    for (const edit of deleteEdits) {
        const n = existingLine(edit.line);
        const lineIdx = n - 1;
        applied.push({ line: n, old: newLines[lineIdx], new: '' });
        newLines.splice(lineIdx, 1);
    }
    insertEdits.sort((a, b) => parseInt(a.line, 10) - parseInt(b.line, 10));
    let shift = 0;
    const base = newLines.slice();
    for (const edit of insertEdits) {
        const n = parseLineNumber(edit.line, base.length);
        if (!edit._before && n > base.length) {
        throw new Error('行号 ' + n + ' 超出范围（共 ' + base.length + ' 行，从 1 起）。');
        }
        let idx = n - 1 + shift;
        if (!edit._before) idx += 1;
        if (idx < 0 || idx > newLines.length) throw new Error('无效行号: ' + edit.line + '。');
        const chunk = String(edit.content ?? '').split('\n');
        applied.push({ line: n, old: '', new: edit.content });
        newLines.splice(idx, 0, ...chunk);
        shift += chunk.length;
    }
    let text = newLines.join('\n');
    for (const chunk of prependChunks) text = joinPrepend(text, chunk);
    for (const chunk of appendChunks) text = joinAppend(text, chunk);
    return { newContent: text, applied };
}

async function editLines(args, funcContent, execOpts) {
    const target = resolveEditTarget(args);
    const live = await readLiveTarget(target, {}, execOpts);
    assertWorkerTarget(live.parsed, execOpts);
    const { edits, raw } = parseEditsPayload(args, funcContent);
    if (execOpts.truncated || (raw.length > 2 && looksIncompleteText(raw, ''))) {
        return rejectIncomplete('edit_lines', { target, floor: live.floor != null ? String(live.floor) : undefined },
            'edit_lines 参数被截断或 JSON 残缺，未写入。');
    }
    const { newContent, applied } = applyLineEdits(live.text, edits);
    const summary = applied.map((e) => 'L' + e.line + ': ' + (e.old ? '"' + String(e.old).substring(0, 40) + '"→' : '') + '"' + String(e.new).substring(0, 40) + '"').join('\n');
    return commitText({
        live,
        oldContent: live.text,
        newContent,
        args,
        name: 'edit_lines',
        resultText: '逐行修改 ' + live.target + ' 共' + applied.length + '处:\n' + summary,
        action: 'edit',
        execOpts,
    });
}

export async function executeEditTool(name, args = {}, funcContent, execOpts = {}) {
    // 停止信号落在 await 与下一项写入之间时，不能因为 edit 分支本身不查 signal 就继续落地。
    throwIfStopped(execOpts);
    switch (name) {
        case 'str_replace':
            return strReplace(args, funcContent, execOpts, 'str_replace');
        case 'insert':
            return insertText(args, funcContent, execOpts, 'insert');
        case 'write':
            return writeText(args, funcContent, execOpts, 'write');
        case 'delete_floor':
            return deleteFloor(args, 'delete_floor', execOpts);
        case 'edit_floor':
            return writeText(args, funcContent, execOpts, 'edit_floor');
        case 'ofai_append':
            return insertText({ ...args, at: args.at || 'end' }, funcContent, execOpts, 'ofai_append');
        case 'ofai_delete':
            return deleteFloor(args, 'ofai_delete', execOpts);
        case 'ofai_delete_range':
            return deleteFloor(args, 'ofai_delete_range', execOpts);
        case 'ofai_replace':
            if (args.floors || (args.floor && String(args.floor).includes('-')) || String(args.floor || '').toLowerCase() === 'all') {
                return replaceAcrossFloors(args, funcContent, execOpts, { regex: false });
            }
            return strReplace({ ...args, old_string: args.old_string || args.find, new_string: args.new_string != null ? args.new_string : (funcContent || args.content || ''), replace_all: true }, funcContent, execOpts, 'ofai_replace');
        case 'ofai_replace_regex':
            return replaceAcrossFloors(args, funcContent, execOpts, { regex: true });
        case 'ofai_edit_line':
            return editOneLine(args, funcContent, execOpts);
        case 'edit_lines':
            return editLines(args, funcContent, execOpts);
        default:
            throw new Error('未知编辑工具: ' + name);
    }
}
