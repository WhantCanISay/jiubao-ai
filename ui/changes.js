import { OFAI } from '../src/state.js';
import { notifyFloatStatus } from './float-status.js';
import { isEditToolName } from '../src/edits.js';
import { countLineChanges } from './diff.js';
import { changesCardHeading, toolCategory } from './labels.js';
import { iconSvg } from './icons.js';
import { isMobileLayout } from './dom.js';

/* 终态卡片默认只占很矮一截：电脑最多先露4行，手机/触屏最多先露3行（行本身更高、更好按）。
   展开状态只放内存 WeakMap，不写会话数据——重新渲染时同一用户展开的卡片不会自己弹回。 */
const DESKTOP_VISIBLE_CHANGES = 4;
const MOBILE_VISIBLE_CHANGES = 3;
const expandedChanges = new WeakMap();
let changesListSeq = 0;

function visibleChangesLimit() {
    return isMobileLayout() ? MOBILE_VISIBLE_CHANGES : DESKTOP_VISIBLE_CHANGES;
}

const ACTION_TYPE_MAP = {
    str_replace: 'str_replace',
    insert: 'insert_text',
    write: 'write',
    delete_floor: 'delete_floor',
    edit_floor: 'edit',
    edit_lines: 'edit_lines',
    ofai_append: 'append',
    ofai_delete: 'delete',
    ofai_replace: 'replace',
    ofai_replace_regex: 'replace_regex',
    ofai_edit_line: 'edit_line',
    ofai_delete_range: 'delete_range',
    library_write: 'library_write',
    end_text_edit: 'end_text_edit',
};

function isChangeResultName(name) {
    return isEditToolName(name) || name === 'library_write' || name === 'end_text_edit';
}

export function actionsFromToolResults(results) {
    const actions = [];
    (results || []).forEach((fr) => {
        if (!fr || !isChangeResultName(fr.name)) return;
        actions.push({
            type: ACTION_TYPE_MAP[fr.name] || fr.name,
            attrs: fr.attrs || {},
            content: fr.content || '',
            oldContent: fr.oldContent || '',
            newFullContent: fr.newFullContent,
            applied: !fr.error && !fr.pending && !fr.incomplete,
            failed: !!fr.error && !fr.incomplete,
            pending: !!fr.pending,
            incomplete: !!fr.incomplete,
            // 待确认的聊天操作要带着发起时的聊天/楼层绑定穿过消息存档，应用时才能核对。
            ...(fr.chatBinding ? { chatBinding: fr.chatBinding } : {}),
        });
    });
    return actions;
}

const SKIP_CHANGE_TOOLS = new Set(['lock_sink', 'unlock_sink', 'begin_text_edit']);

const EXT_BADGE = {
    js: 'JS', mjs: 'JS', cjs: 'JS', ts: 'TS', tsx: 'TSX', jsx: 'JSX',
    md: 'MD', markdown: 'MD', json: 'JSON', css: 'CSS', html: 'HTML',
    py: 'PY', txt: 'TXT', yaml: 'YML', yml: 'YML', toml: 'TOML',
};

function textOf(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object') {
        if (typeof value.content === 'string') return value.content;
        if (typeof value.value === 'string') return value.value;
        if (typeof value.text === 'string') return value.text;
        if (typeof value.message === 'string') return value.message;
        try { return JSON.stringify(value, null, 2); } catch { return String(value); }
    }
    return String(value);
}

export function pathFromAttrs(attrs) {
    if (!attrs || typeof attrs !== 'object') return '';
    const t = String(attrs.target || attrs.path || '').trim();
    if (t) return t;
    if (attrs.floor != null && String(attrs.floor).trim() !== '') return 'chats/@current/' + attrs.floor;
    if (attrs.start != null && String(attrs.start).trim() !== '') {
        const end = attrs.end != null && String(attrs.end).trim() !== '' ? attrs.end : attrs.start;
        return String(attrs.start) === String(end)
            ? 'chats/@current/' + attrs.start
            : 'chats/@current/' + attrs.start + '-' + end;
    }
    return '';
}

export function changeTypeBadge(path) {
    const p = String(path || '');
    const top = p.split('/')[0].toLowerCase();
    if (top === 'chats' || top === 'chat') return { label: '楼', kind: 'floor' };
    if (top === 'characters' || top === 'character') return { label: '卡', kind: 'card' };
    if (top === 'worldbooks' || top === 'worldbook' || top === 'wi') return { label: '书', kind: 'book' };
    if (top === 'presets' || top === 'preset') return { label: '预', kind: 'preset' };
    if (top === 'regex' || top === 'regexes') return { label: '正则', kind: 'regex' };
    if (top === 'notes' || top === 'note') return { label: '注', kind: 'note' };
    const base = (p.split('/').pop() || p).split('?')[0];
    const ext = (base.match(/\.([a-z0-9]+)$/i) || [])[1];
    if (ext) {
        const label = EXT_BADGE[ext.toLowerCase()] || ext.toUpperCase().slice(0, 4);
        return { label, kind: ext.toLowerCase() };
    }
    if (top === 'ws' || top === 'files' || top === 'workspaces') return { label: '文件', kind: 'file' };
    return { label: '文', kind: 'file' };
}

export function changeFileLabel(path) {
    const p = String(path || '').replace(/\\/g, '/');
    const floor = p.match(/^chats\/@current\/(.+)$/i);
    if (floor) return floor[1];
    const parts = p.split('/').filter(Boolean);
    if ((parts[0] === 'ws' || parts[0] === 'files') && parts.length > 1) return parts.slice(1).join('/');
    if (parts.length <= 2) return parts.join('/') || p;
    return parts.slice(-2).join('/');
}

/**
 * 改动卡每一行的目标名（不再重复动词，动词只在卡片汇总标题出现一次）。
 * 楼层：chats/@current/24 → 第24楼；文件：优先用界面上的可见名（世界书条目/预设条目），否则用可读文件名。
 */
export function changeTargetLabel(path, fallbackName = '', niceName = '') {
    const p = String(path || '').replace(/\\/g, '/').trim();
    const floor = /^chats\/@current\/(.+)$/i.exec(p);
    if (floor) {
        let at = String(floor[1] || '').trim();
        try { at = decodeURIComponent(at); } catch { /* 保持原路径段 */ }
        const range = /^(\d+)-(\d+)$/.exec(at);
        if (range) return '第' + range[1] + '–' + range[2] + '楼';
        if (/^\d+$/.test(at)) return '第' + at + '楼';
        return '会话第' + at + '层';
    }
    const named = String(niceName || '').trim();
    if (named) return named;
    const fallback = String(fallbackName || '').trim();
    return fallback || p || '内容';
}

function makeChange(path, oldText, newText, flags = {}) {
    const oldT = textOf(oldText);
    const newT = textOf(newText);
    const counts = countLineChanges(oldT, newT);
    const badge = changeTypeBadge(path);
    return {
        path,
        name: changeFileLabel(path),
        badge: badge.label,
        badgeKind: badge.kind,
        oldText: oldT,
        newText: newT,
        additions: counts.additions,
        deletions: counts.deletions,
        pending: !!flags.pending,
        applied: !!flags.applied,
        failed: !!flags.failed,
    };
}

function mergeChange(list, item) {
    if (!item || !item.path) return;
    const i = list.findIndex((c) => c.path === item.path);
    if (i < 0) {
        list.push(item);
        return;
    }
    const prev = list[i];
    const oldText = prev.oldText;
    const newText = item.newText != null ? item.newText : prev.newText;
    const counts = countLineChanges(oldText, newText);
    list[i] = {
        ...prev,
        ...item,
        oldText,
        newText,
        additions: counts.additions,
        deletions: counts.deletions,
        name: prev.name || item.name,
        badge: prev.badge || item.badge,
        badgeKind: prev.badgeKind || item.badgeKind,
        pending: item.pending != null ? !!item.pending : !!prev.pending,
        applied: !!(prev.applied || item.applied),
        failed: item.failed != null ? !!item.failed : !!prev.failed,
    };
}

function collectFromUndoEntry(entry, into) {
    if (!entry) return;
    if (entry.multi && Array.isArray(entry.entries)) {
        entry.entries.forEach((e) => collectFromUndoEntry({
            ...e,
            action: e.action || entry.action,
            target: e.target || (e.floorId != null ? 'chats/@current/' + e.floorId : entry.target),
        }, into));
        return;
    }
    const path = entry.target || entry.path || (entry.floorId != null ? 'chats/@current/' + entry.floorId : '');
    if (!path) return;
    const oldText = entry.oldContent ?? entry.before ?? entry.oldSnapshot ?? '';
    const newText = entry.newContent ?? entry.after ?? entry.newSnapshot ?? '';
    mergeChange(into, makeChange(path, oldText, newText, { applied: true }));
}

function collectFromPart(part, into) {
    if (!part || part.kind !== 'tool') return;
    if (SKIP_CHANGE_TOOLS.has(part.name)) return;
    if (part.status === 'failed' && !part.pending) return;
    if (part.status === 'running' || part.streaming) return;
    if (part.name === 'end_text_edit') {
        let data = part.result;
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { data = null; }
        }
        if (data && data.target && (data.before != null || data.after != null)) {
            mergeChange(into, makeChange(data.target, data.before, data.after, {
                applied: part.status === 'success',
                pending: part.status === 'pending',
            }));
        }
        return;
    }
    if (part.oldContent == null && part.newContent == null) return;
    const path = pathFromAttrs(part.args);
    if (!path) return;
    mergeChange(into, makeChange(path, part.oldContent, part.newContent, {
        applied: part.status === 'success',
        pending: part.status === 'pending',
        failed: part.status === 'failed',
    }));
}

function collectFromResult(fr, into) {
    if (!fr || fr.error && !fr.pending) return;
    if (SKIP_CHANGE_TOOLS.has(fr.name)) return;
    if (fr.incomplete) return;
    if (fr.name === 'end_text_edit') {
        let data = fr.result;
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { data = null; }
        }
        if (data && data.target) {
            mergeChange(into, makeChange(data.target, data.before, data.after, {
                applied: !fr.pending && !fr.error,
                pending: !!fr.pending,
            }));
        }
        return;
    }
    const isEdit = isEditToolName(fr.name) || fr.name === 'library_write';
    if (!isEdit) return;
    if (fr.oldContent == null && fr.newFullContent == null && fr.content == null) return;
    const path = pathFromAttrs(fr.attrs);
    if (!path) return;
    mergeChange(into, makeChange(
        path,
        fr.oldContent,
        fr.newFullContent != null ? fr.newFullContent : fr.content,
        {
            applied: !fr.pending && !fr.error && !fr.incomplete,
            pending: !!fr.pending,
            failed: !!fr.error,
        },
    ));
}

export function collectChangesFromActions(actions) {
    const into = [];
    (actions || []).forEach((action) => collectFromAction(action, into));
    return into;
}

function collectFromAction(action, into) {
    if (!action || action.failed || action.incomplete || action.type === 'find') return;
    const path = pathFromAttrs(action.attrs);
    if (!path) return;
    const existing = into.find((c) => c.path === path);
    if (existing && !action.pending) return;
    const oldText = action.oldContent;
    const newText = action.newFullContent != null ? action.newFullContent : action.content;
    if (oldText == null && newText == null && !action.pending) return;
    mergeChange(into, makeChange(path, oldText, newText, {
        pending: !!action.pending && !action.applied,
        applied: !!action.applied,
    }));
}

export function syncAssistantChanges(msg, { actions, results, undoFromIndex } = {}) {
    if (!msg) return [];
    const into = [];
    (results || []).forEach((fr) => collectFromResult(fr, into));
    (msg.parts || []).forEach((p) => collectFromPart(p, into));
    const from = Number.isInteger(undoFromIndex)
        ? undoFromIndex
        : (Number.isInteger(msg.undoFromIndex) ? msg.undoFromIndex : null);
    if (from != null && from >= 0) {
        (OFAI.undoStack || []).slice(from).forEach((e) => collectFromUndoEntry(e, into));
    }
    (actions || msg.actions || []).forEach((a) => collectFromAction(a, into));
    msg.changes = into.filter((c) => c && c.path);
    // 动作同步完 = "还有没有等你点应用的写入"可能变了（新结果落地、或者刚点完应用）。
    // 悬浮球的黄/绿状态靠这一声广播，自己去重算，不轮询。
    notifyFloatStatus();
    return msg.changes;
}

export function changesForMessage(msg) {
    if (!msg) return [];
    if (Array.isArray(msg.changes) && msg.changes.length) return msg.changes;
    const derived = collectChangesFromActions(msg.actions || []);
    if (derived.length) {
        msg.changes = derived;
        return derived;
    }
    return Array.isArray(msg.changes) ? msg.changes : [];
}

export function messageHasPendingWrites(msg) {
    return (msg?.actions || []).some((a) => a && a.pending && !a.applied && !a.failed && a.type !== 'find');
}

export function pendingWriteActions(msg) {
    return (msg?.actions || []).filter((a) => a && a.pending && !a.applied && !a.failed && a.type !== 'find');
}

function countActivity(msg) {
    let searches = 0;
    let reads = 0;
    (msg?.parts || []).forEach((p) => {
        if (!p || p.kind !== 'tool') return;
        const n = p.name || '';
        const cat = toolCategory(n);
        if (cat === '搜索') searches++;
        else if (cat === '读取') reads++;
    });
    return { searches, reads };
}

function appendStats(parent, additions, deletions) {
    const stats = document.createElement('span');
    stats.className = 'ofai-changes-stats';
    const add = document.createElement('span');
    add.className = 'ofai-changes-add';
    add.textContent = '+' + (additions || 0);
    const del = document.createElement('span');
    del.className = 'ofai-changes-del';
    del.textContent = '-' + (deletions || 0);
    stats.appendChild(add);
    stats.appendChild(del);
    parent.appendChild(stats);
    return stats;
}

/** 单文件卡照 DSH ChangedFiles 的单文件形态：标题只写“已编辑 + 文件名”，不报汇总处数。 */
function singleChangeLabel(ch, niceName = '') {
    const named = String(niceName || '').trim();
    if (named) return named;
    const path = String(ch && ch.path || '').replace(/\\/g, '/').trim();
    // 会话楼层/世界书等虚拟目标沿用可读目标名（第10楼、《书》第N条），不当成物理文件。
    if (/^(chats?|worldbooks?|wi|characters?|presets?|regex(?:es)?|notes?)\//i.test(path)) {
        return changeTargetLabel(path, (ch && ch.name) || '');
    }
    const fallback = String(ch && ch.name || '').replace(/\\/g, '/').trim();
    const base = fallback.split('/').filter(Boolean).pop();
    if (base) return base;
    return changeTargetLabel(path, fallback);
}

/** 本地图标库有限，按 DSH FileTypeIcon 的思路给单文件挑一个类型相称的纸面图标。 */
function singleChangeIcon(path) {
    const base = String(path || '').replace(/\\/g, '/').split('/').pop().split('?')[0].toLowerCase();
    const ext = (base.match(/\.([a-z0-9]+)$/) || [])[1] || '';
    if (ext === 'json' || ext === 'jsonl') return 'file-json';
    if (['md', 'markdown', 'txt', 'log', 'csv'].includes(ext)) return 'file-text';
    return 'file-code';
}

function makeChangesFoot(opts) {
    const foot = document.createElement('div');
    foot.className = 'ofai-changes-foot';
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'ofai-apply-btn';
    apply.textContent = '应用';
    apply.onclick = (e) => { e.stopPropagation(); opts.onApply?.(apply); };
    const discard = document.createElement('button');
    discard.type = 'button';
    discard.className = 'ofai-discard-btn';
    discard.textContent = '丢弃';
    discard.onclick = (e) => { e.stopPropagation(); opts.onDiscard?.(); };
    foot.appendChild(apply);
    foot.appendChild(discard);
    return foot;
}

function paintCodexBlock(parent, ch, opts) {
    const block = document.createElement('div');
    block.className = 'ofai-codex-block';

    const hdr = document.createElement('div');
    hdr.className = 'ofai-codex-header';
    // 整行只保留一个明确的主操作：目标名本身就是按钮，点它直接看修改对比。
    // 不再额外挂跳转或独立的放大图标——电脑有整行悬停提示，手机靠间隔线与更大的字块识别。
    const labelEl = document.createElement('button');
    labelEl.type = 'button';
    labelEl.className = 'label';
    labelEl.textContent = changeTargetLabel(ch.path, ch.name || '');
    labelEl.title = '查看修改对比' + (ch.path ? ' · ' + ch.path : '');
    labelEl.setAttribute('aria-label', labelEl.textContent + '：查看修改对比');
    labelEl.onclick = (e) => {
        e.stopPropagation();
        if (typeof opts.onShowDiff === 'function') opts.onShowDiff(ch);
    };
    hdr.appendChild(labelEl);
    // 这张卡就在对话流里，用户会读到。文件条目能查到界面上的可见名就换成可见名；
    // 查不到保留可读的路径末段，不编造。楼层在 changeTargetLabel 里已经是“第N楼”。
    try {
        if (ch.path) {
            import('../src/library.js').then((m) => (m.visibleLabelForPath ? m.visibleLabelForPath(ch.path) : ''))
                .then((nice) => {
                    if (!nice || !labelEl.isConnected) return;
                    labelEl.textContent = changeTargetLabel(ch.path, ch.name || '', nice);
                    labelEl.setAttribute('aria-label', labelEl.textContent + '：查看修改对比');
                })
                .catch(() => {});
        }
    } catch { /* ignore */ }
    appendStats(hdr, ch.additions, ch.deletions);
    if (ch.pending || ch.failed) {
        const statusEl = document.createElement('span');
        statusEl.className = ch.failed ? 'status failed' : 'status';
        statusEl.textContent = ch.failed ? '失败' : '待应用';
        hdr.appendChild(statusEl);
    }
    block.appendChild(hdr);
    // 对话流里的改动卡只留标题行。正文预览/就地 diff 全部去掉，完整对照统一走点目标名打开的原生窗口。
    parent.appendChild(block);
}

export function paintChangesCard(card, msg, opts = {}) {
    if (!card) return false;
    const changes = changesForMessage(msg);
    const pending = messageHasPendingWrites(msg);
    // 对标终态改动清单：AI 还在生成时连汇总行都不出；唯一例外是写入在等用户确认，
    // 此时卡片承载「应用 / 丢弃」，必须立即显示，不能让人干等一轮结束。
    if (msg.draft === true && !pending) {
        card.hidden = true;
        card.textContent = '';
        return false;
    }
    const { searches, reads } = countActivity(msg);
    const n = changes.length;
    const single = n === 1 ? changes[0] : null;
    const editing = msg.draft === true || pending;
    let addTotal = 0;
    let delTotal = 0;
    changes.forEach((c) => {
        addTotal += c.additions || 0;
        delTotal += c.deletions || 0;
    });

    // 保留 ofai-fold / ofai-proc 类名是为了沿用外面已有的隔离子树与主题规则；展开/收起由下面自己的按钮管理。
    card.hidden = false;
    card.className = 'ofai-fold ofai-proc ofai-changes-wrap ofai-changes-open ofai-changes-static';
    card.classList.toggle('ofai-changes-single', !!single);
    card.dataset.changesCount = String(n);
    card.classList.toggle('is-expanded', changes.length > visibleChangesLimit() && (pending || expandedChanges.get(msg) === true));
    card.dataset.changesExpanded = card.classList.contains('is-expanded') ? 'true' : 'false';
    card.textContent = '';

    // DSH ChangedFiles：changes.total === 1 时只用 header（本身是打开对比的按钮），不再画文件清单。
    // 多目标仍保留原“汇总头 + 逐行清单”，单目标的大卡片/重复统计到此收口。
    const hdr = document.createElement(single ? 'button' : 'div');
    hdr.className = 'ofai-fold-header ofai-changes-summary';
    // 形态参考当前 agent 的终态改动摘要（DSH ChangedFiles：图标块 + 中性标题 + 次要统计，
    // 列表行只写对象名和增删数）。动作只出现一次，不再给每一行都盖一枚绿色“已编辑”。
    const tile = document.createElement('span');
    tile.className = 'ofai-changes-tile';
    const iconName = single ? singleChangeIcon(single.path) : 'file-code';
    tile.dataset.icon = iconName;
    tile.innerHTML = iconSvg(iconName, 18);
    hdr.appendChild(tile);

    const titles = document.createElement('span');
    titles.className = 'ofai-changes-titles';
    const title = document.createElement('span');
    title.className = 'ofai-changes-heading';
    const meta = document.createElement('span');
    meta.className = 'ofai-changes-meta';
    if (single) {
        hdr.type = 'button';
        hdr.title = '查看修改对比' + (single.path ? ' · ' + single.path : '');
        const prefix = editing ? '正在编辑 ' : '已编辑 ';
        const syncSingleLabel = (nice = '') => {
            title.textContent = prefix + singleChangeLabel(single, nice);
            hdr.setAttribute('aria-label', title.textContent + '：查看修改对比' + (single.path ? ' · ' + single.path : ''));
        };
        syncSingleLabel();
        hdr.onclick = (e) => {
            e.stopPropagation();
            if (typeof opts.onShowDiff === 'function') opts.onShowDiff(single);
        };
        // 世界书/预设等虚拟目标有界面可见名时再替换；普通文件保持 basename。
        try {
            if (single.path) {
                import('../src/library.js').then((m) => (m.visibleLabelForPath ? m.visibleLabelForPath(single.path) : ''))
                    .then((nice) => { if (nice && title.isConnected) syncSingleLabel(nice); })
                    .catch(() => {});
            }
        } catch { /* ignore */ }
        appendStats(meta, single.additions || 0, single.deletions || 0);
        if (single.failed) {
            const failed = document.createElement('span');
            failed.className = 'ofai-changes-single-status failed';
            failed.textContent = '失败';
            meta.appendChild(failed);
        }
    } else {
        const heading = changesCardHeading({ draft: editing, n, searches, reads });
        title.textContent = heading.title;
        if (heading.meta) {
            const activity = document.createElement('span');
            activity.className = 'ofai-changes-activity';
            activity.textContent = heading.meta;
            meta.appendChild(activity);
        }
        appendStats(meta, addTotal, delTotal);
    }
    if (pending) {
        const pendingNote = document.createElement('span');
        pendingNote.className = 'ofai-changes-pending-note';
        const pc = pendingWriteActions(msg).length;
        pendingNote.textContent = '待确认' + (pc > 0 ? ' ' + pc + ' 项' : '') + ' · 点击下方「应用」或「丢弃」';
        meta.appendChild(pendingNote);
    }
    titles.append(title, meta);
    hdr.appendChild(titles);
    card.appendChild(hdr);

    // 单目标：没有第二层文件行，也没有“读取 N”之类的过程汇总；待确认时仅追加应用/丢弃操作栏。
    if (single) {
        if (pending) card.appendChild(makeChangesFoot(opts));
        return true;
    }

    const body = document.createElement('div');
    body.className = 'ofai-fold-body open';
    const list = document.createElement('div');
    list.className = 'ofai-changes-list';
    list.id = 'ofai-changes-list-' + (++changesListSeq);
    const limit = visibleChangesLimit();
    const overflow = n > limit;
    const expanded = card.classList.contains('is-expanded');
    list.dataset.visibleLimit = String(limit);

    // 每条都只生成标题行；超出默认行数的先隐藏，不丢 DOM/状态。展开后用有上限的内部滚动区，
    // 即使几十处改动也不会把整段对话撑满；真正的逐行差异仍交给原生 diff 窗口。
    changes.forEach((ch, index) => {
        paintCodexBlock(list, ch, {
            ...opts,
        });
        const block = list.lastElementChild;
        if (overflow && !expanded && index >= limit) block.hidden = true;
    });
    body.appendChild(list);

    if (overflow && !pending) {
        // 待确认时保持全部可见（仍由滚动区限高），让用户能看见将写入哪些目标；终态才有收起开关。
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'ofai-changes-toggle';
        toggle.setAttribute('aria-controls', list.id);
        toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        const chevron = document.createElement('span');
        chevron.className = 'ofai-changes-toggle-icon';
        chevron.innerHTML = iconSvg('chevron-down', 14);
        const moreLabel = document.createElement('span');
        moreLabel.className = 'ofai-changes-toggle-text';
        toggle.append(chevron, moreLabel);
        const syncFolded = () => {
            const isExpanded = expandedChanges.get(msg) === true;
            let hiddenCount = 0;
            [...list.children].forEach((block, index) => {
                const hide = !isExpanded && index >= limit;
                block.hidden = hide;
                if (hide) hiddenCount++;
            });
            card.classList.toggle('is-expanded', isExpanded);
            card.dataset.changesExpanded = isExpanded ? 'true' : 'false';
            toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
            moreLabel.textContent = isExpanded ? '收起' : ('展开其余 ' + hiddenCount + ' 处');
            // 每次切换都从第一项开始看：展开不沿用上次滚到的位置，收起也不留下内部滚动偏移。
            list.scrollTop = 0;
        };
        moreLabel.textContent = expanded ? '收起' : ('展开其余 ' + (n - limit) + ' 处');
        toggle.onclick = (e) => {
            e.stopPropagation();
            expandedChanges.set(msg, expandedChanges.get(msg) !== true);
            syncFolded();
        };
        body.appendChild(toggle);
    }

    // 只保留有待确认写入时的「应用 / 丢弃」。原来这里还会多挂一个「撤销本轮（N）」，
    // 它只是再次触发整轮撤销，和消息下面的「撤回」入口作用重复，已按用户要求移除该按钮。
    if (pending) {
        body.appendChild(makeChangesFoot(opts));
    }
    card.appendChild(body);
    return true;
}
