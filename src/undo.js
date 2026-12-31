import { createChatMessages, deleteChatMessages, getChatMessages, getLastMessageId, setChatMessages } from './chat-ops.js';

/** 这一笔撤销记录里有没有"隐藏状态被改过"。只有真变过才会记 oldHidden/newHidden。 */
function hiddenPatchOf(entry, isUndo) {
    const want = isUndo ? entry.oldHidden : entry.newHidden;
    return want == null ? undefined : { is_system: !!want };
}

/** 跟 surfaces.js 一样：数据改了，界面上的 is_system 属性也要跟上（酒馆 /hide 也是这么做的）。 */
function syncFloorHidden(floor, hidden) {
    try {
        const el = document.querySelector('.mes[mesid="' + Number(floor) + '"]');
        if (el) el.setAttribute('is_system', String(!!hidden));
    } catch { /* 拿不到 DOM 就算了 */ }
}
import { OFAI, toast } from './state.js';
import { addLog, failToast } from '../ui/log.js';
import { scheduleSessionSave } from './persist.js';
import { hashText, uid } from './util.js';
import { requestUserAnswers } from '../ui/ask.js';

export function beginUndoGroup({ source } = {}) {
    const id = uid('ug');
    OFAI.currentUndoGroupId = id;
    OFAI.undoGroups = OFAI.undoGroups || [];
    OFAI.undoGroups.push({ id, source: source || 'run', entryIds: [], createdAt: Date.now() });
    OFAI.redoStack = [];
    return id;
}

export function endUndoGroup() {
    const id = OFAI.currentUndoGroupId;
    OFAI.currentUndoGroupId = null;
    const g = (OFAI.undoGroups || []).find((x) => x.id === id);
    if (g && !g.entryIds.length) {
        OFAI.undoGroups = OFAI.undoGroups.filter((x) => x.id !== id);
    }
    scheduleSessionSave();
    return id;
}

/**
 * 撤销栈上限：原来没有上限，而每一笔都存着改动前后的**完整正文**
 * （整楼正文、整份文件内容都可能在里面）。聊久了就是几十上百 MB 常驻内存，
 * 触发 GC 抖动，表现就是"越用越卡"。只留最近这些笔，够用户撤销就行。
 */
const MAX_UNDO_ENTRIES = 200;

export function pushUndo(entry) {
    if (entry?.incomplete) return null;
    entry.id = entry.id || (Date.now() + '_' + Math.random().toString(36).slice(2, 7));
    entry.timestamp = new Date().toLocaleTimeString();
    entry.groupId = OFAI.currentUndoGroupId || entry.groupId || null;
    if (entry.expectedAfter === undefined) {
        entry.expectedAfter = entry.newContent !== undefined ? entry.newContent : entry.after !== undefined ? entry.after : entry.newSnapshot;
    }
    if (entry.target == null) {
        if (entry.floorId != null) entry.target = 'chats/@current/' + entry.floorId;
        else if (entry.path) entry.target = entry.path;
    }
    OFAI.undoStack.push(entry);
    if (OFAI.undoStack.length > MAX_UNDO_ENTRIES) {
        OFAI.undoStack.splice(0, OFAI.undoStack.length - MAX_UNDO_ENTRIES);
    }
    if (entry.groupId) {
        const g = (OFAI.undoGroups || []).find((x) => x.id === entry.groupId);
        if (g) g.entryIds.push(entry.id);
    }
    OFAI.redoStack = [];
    scheduleSessionSave();
    return entry;
}

async function liveEquals(expected, live) {
    if (expected === live) return true;
    if (expected && live && typeof expected === 'object') {
        try { return JSON.stringify(expected) === JSON.stringify(live); } catch { return false; }
    }
    const a = await hashText(typeof expected === 'string' ? expected : JSON.stringify(expected ?? ''));
    const b = await hashText(typeof live === 'string' ? live : JSON.stringify(live ?? ''));
    return a === b;
}

async function readLiveForEntry(entry) {
    if (entry.action === 'edit' || entry.action === 'append' || entry.action === 'edit_line' || entry.kind === 'floor') {
        const floor = resolveFloor(entry);
        const msgs = getChatMessages(floor);
        return msgs[0] ? msgs[0].message : '';
    }
    if (entry.action === 'library_write') {
        const { libraryRead } = await import('./library.js');
        try {
            const raw = JSON.parse(await libraryRead(entry.path || entry.target));
            return raw.content !== undefined ? raw.content : raw.value !== undefined ? raw.value : raw;
        } catch {
            return null;
        }
    }
    return undefined;
}

function resolveFloor(entry) {
    if (entry.anchor?.send_date != null) {
        const ctxMsg = getChatMessages;
        const last = getLastMessageId();
        for (let i = 0; i <= last; i++) {
            const msgs = ctxMsg(i);
            if (msgs[0]?.raw?.send_date === entry.anchor.send_date) return i;
        }
    }
    return entry.floorId;
}

async function askConflict(entry, live) {
    try {
        const answered = await requestUserAnswers({
            title: '撤回冲突：内容已更改',
            questions: [{
                id: 'choice',
                prompt: '目标 ' + (entry.target || entry.path || ('#' + entry.floorId)) + ' 当前内容与 AI 修改后的快照不一致。选择处理方式：',
                type: 'choice',
                choices: ['仍撤回（用改前快照覆盖）', '保留当前内容', '只显示差异不下手'],
            }],
        });
        if (answered.cancelled) return 'keep';
        const c = String(answered.answers?.choice || '');
        if (c.startsWith('仍撤回')) return 'mine';
        if (c.startsWith('只显示')) return 'diff';
        return 'keep';
    } catch {
        throw new Error('当前内容已更改，撤回需要用户确认。target=' + (entry.target || entry.path));
    }
}

export async function applyUndoRedoEntry(entry, direction) {
    const isUndo = direction === 'undo';
    const expected = isUndo
        ? (entry.expectedAfter !== undefined ? entry.expectedAfter : (entry.newContent !== undefined ? entry.newContent : entry.after))
        : (entry.before !== undefined ? entry.before : entry.oldContent);

    if (entry.multi) {
        if (entry.action === 'replace' || entry.action === 'replace_regex') {
            for (const e of entry.entries) {
                const content = isUndo ? e.oldContent : e.newContent;
                if (content !== undefined) {
                    const live = getChatMessages(e.floorId)[0]?.message;
                    if (live != null && expected !== undefined) {
                        /* per-floor check */
                    }
                    if (live != null && isUndo && e.newContent != null && !(await liveEquals(e.newContent, live))) {
                        const choice = await askConflict({ ...entry, floorId: e.floorId, target: 'chats/@current/' + e.floorId, expectedAfter: e.newContent }, live);
                        if (choice === 'keep' || choice === 'diff') {
                            if (choice === 'diff') toast('info', '冲突楼 #' + e.floorId + ' 已跳过');
                            continue;
                        }
                    }
                    const patch = hiddenPatchOf(e, isUndo);
                    await setChatMessages([{ message_id: e.floorId, message: content, patch }], { refresh: 'none' });
                    if (patch) syncFloorHidden(e.floorId, patch.is_system);
                }
            }
            await setChatMessages([], { refresh: 'all' });
        } else if (entry.action === 'delete_range') {
            if (isUndo) {
                let insertAt = entry.insertAt;
                for (const e2 of entry.entries) {
                    await createChatMessages([restoreMessageDescriptor(e2)], { insert_before: insertAt });
                    insertAt++;
                }
            } else {
                for (let k = entry.entries.length - 1; k >= 0; k--) {
                    try {
                        await deleteChatMessages([entry.entries[k].floorId]);
                    } catch { /* skip */ }
                }
                await setChatMessages([], { refresh: 'all' });
            }
        }
        return { ok: true };
    }

    if (entry.action === 'edit' || entry.action === 'append' || entry.action === 'edit_line') {
        const floor = resolveFloor(entry);
        const live = getChatMessages(floor)[0]?.message;
        const expectNow = isUndo ? entry.newContent : entry.oldContent;
        if (live != null && expectNow != null && !(await liveEquals(expectNow, live))) {
            const choice = await askConflict(entry, live);
            if (choice === 'keep') return { ok: false, conflict: true, skipped: true };
            if (choice === 'diff') {
                toast('info', '当前内容与快照不一致，未覆盖。');
                return { ok: false, conflict: true, skipped: true, live, expected: expectNow };
            }
        }
        const content = isUndo ? entry.oldContent : entry.newContent;
        // 隐藏状态变了的话，撤销/重做也要把它翻回去（只在真变过时才有这两个字段）
        const hiddenPatch = hiddenPatchOf(entry, isUndo);
        if (content !== undefined || hiddenPatch) {
            await setChatMessages([{ message_id: floor, message: content, patch: hiddenPatch }], { refresh: 'affected' });
            if (hiddenPatch) syncFloorHidden(floor, hiddenPatch.is_system);
        }
        return { ok: true };
    }

    if (entry.action === 'insert') {
        if (isUndo) {
            if (entry.actualMessageId != null) {
                try {
                    await deleteChatMessages([entry.actualMessageId]);
                    return { ok: true };
                } catch (delErr) {
                    addLog('insert undo: actualMessageId 删除失败，回退到内容搜索', String(delErr));
                }
            }
            const lastId = getLastMessageId();
            for (let fid = entry.floorId; fid <= lastId; fid++) {
                const msgs = getChatMessages(fid);
                if (msgs.length && msgs[0].message === entry.newContent) {
                    await deleteChatMessages([fid]);
                    return { ok: true };
                }
            }
            return { ok: false, error: '找不到要撤回的插入楼' };
        }
        await createChatMessages([{
            role: entry.insertRole || 'assistant',
            name: entry.insertName || '',
            message: entry.newContent || '',
        }], { insert_before: entry.floorId });
        return { ok: true };
    }

    // ws_op 的结构操作（rmdir / mv）：恢复逻辑在 library.js 的 restoreLibrarySnapshot 里
    // 按 entry.kind 分派 —— 和 ws_file / ws_dir 走的是**同一条**路，不是第二套撤销。
    // 这里补的是"总入口 → 那条分派"之间断掉的一节：这些条目压栈用的是 action:'ws_op'，
    // 而本函数以前只认 action:'library_write'，于是整类条目落到最后的"未知撤回类型"上
    // （更糟的是 undoLast 又把 {ok:false} 当成成功，见那边的注释）。
    if (entry.action === 'ws_op') {
        const kind = String(entry.kind || '');
        if (kind !== 'ws_dir' && kind !== 'ws_move') {
            return { ok: false, error: 'ws_op 的 ' + (kind || '(空)') + ' 还没有恢复逻辑（能撤的是 ws_dir / ws_move）' };
        }
        const { restoreLibrarySnapshot } = await import('./library.js');
        await restoreLibrarySnapshot(entry, direction);
        return { ok: true };
    }

    // 复制出来的副本：撤回 = 删副本，重做 = 再复制一次。源永远不动。
    if (entry.action === 'ws_copy') {
        const { applyWsCopyUndo } = await import('./persist.js');
        await applyWsCopyUndo(entry, direction);
        return { ok: true };
    }
    if (entry.action === 'library_write') {
        const live = await readLiveForEntry(entry);
        const expectNow = isUndo ? (entry.expectedAfter ?? entry.after ?? entry.newSnapshot) : (entry.before ?? entry.oldSnapshot);
        if (live != null && expectNow != null && !(await liveEquals(expectNow, typeof expectNow === 'object' && live && typeof live === 'object' ? live : (typeof expectNow === 'string' ? live : expectNow)))) {
            const choice = await askConflict(entry, live);
            if (choice !== 'mine') return { ok: false, conflict: true, skipped: true };
        }
        const { restoreLibrarySnapshot } = await import('./library.js');
        await restoreLibrarySnapshot(entry, direction);
        return { ok: true };
    }

    if (entry.action === 'delete') {
        if (isUndo) {
            await createChatMessages([restoreMessageDescriptor(entry)], { insert_before: entry.floorId });
        } else if (getChatMessages(entry.floorId).length) {
            await deleteChatMessages([entry.floorId]);
        }
        return { ok: true };
    }
    return { ok: false, error: '未知撤回类型' };
}

function restoreMessageDescriptor(entry) {
    // 新撤销条目带删除时拍的完整原始消息；旧条目没有快照，沿用旧的最小字段重建。
    if (entry && entry.rawMessage && typeof entry.rawMessage === 'object' && !Array.isArray(entry.rawMessage)) {
        return { rawMessage: entry.rawMessage };
    }
    return {
        role: entry?.role || 'assistant',
        name: entry?.name || '',
        message: entry?.oldContent || '',
    };
}

export async function redoEntry(entry) {
    try {
        const r = await applyUndoRedoEntry(entry, 'redo');
        if (r?.conflict) return r;
    } catch (e) {
        addLog('redoEntry失败', e.message);
        throw e;
    }
}

export async function undoLastDirect(entry) {
    try {
        return await applyUndoRedoEntry(entry, 'undo');
    } catch (e) {
        addLog('undoLastDirect失败', e.message);
        throw e;
    }
}

export async function undoLast() {
    if (!OFAI.undoStack.length) return;
    const last = OFAI.undoStack[OFAI.undoStack.length - 1];
    if (last.groupId) return undoGroup(last.groupId);
    const entry = OFAI.undoStack.pop();
    try {
        addLog('撤销操作', entry);
        const r = await applyUndoRedoEntry(entry, 'undo');
        if (r?.skipped) {
            OFAI.undoStack.push(entry);
            toast('warning', '撤回冲突，当前内容未覆盖');
            return r;
        }
        // {ok:false} **不是成功**。以前这里不判它，于是"未知撤回类型"这类什么都没做的返回
        // 也被当成撤销成功：条目被挪进 redoStack、toast 说「已撤销」，而现场一个字节都没变
        // （rmdir 就是这么"说撤了、其实没撤"的）。这里如实失败：条目留在撤销栈上（还能重试），
        // 不往 redoStack 挪，并把"为什么没撤成"讲出来。
        if (r && r.ok === false) {
            OFAI.undoStack.push(entry);
            const why = r.error || '没有可恢复的内容';
            toast('warning', '没有撤回：' + why);
            addLog('撤销没完成', { entry, why });
            return r;
        }
        OFAI.redoStack.push(entry);
        toast('success', '已撤销');
        scheduleSessionSave();
        return r;
    } catch (e) {
        OFAI.undoStack.push(entry);
        addLog('撤销失败', e.message);
        failToast('撤销失败。刷新页面后核对当前内容。', e);
    }
}

export async function undoGroup(groupId) {
    const g = (OFAI.undoGroups || []).find((x) => x.id === groupId);
    const ids = g ? g.entryIds.slice() : OFAI.undoStack.filter((e) => e.groupId === groupId).map((e) => e.id);
    const entries = [];
    for (let i = OFAI.undoStack.length - 1; i >= 0; i--) {
        if (ids.includes(OFAI.undoStack[i].id) || OFAI.undoStack[i].groupId === groupId) {
            entries.push(OFAI.undoStack[i]);
        }
    }
    // done 只数"真的撤回了的"；entries.length 是"从栈里捞出来的"，两者不是一回事。
    // 撤销栈被 MAX_UNDO_ENTRIES 裁过之后 entries 可能整个是空的 ——
    // 那时候报"已撤销本轮（0 条）"并返回 ok:true，就是什么都没做却回成功。
    let done = 0;
    const failed = [];
    for (const entry of entries) {
        const r = await applyUndoRedoEntry(entry, 'undo');
        if (r?.conflict && r?.skipped) {
            toast('warning', '本轮撤回停在冲突条目： ' + (entry.target || entry.path || entry.id));
            // 冲突之前的那些确实撤回了，一起如实带出去
            return { ...r, count: done, attempted: entries.length };
        }
        if (r && r.ok === false && !r.skipped) {
            failed.push((entry.target || entry.path || entry.id || '') + '：' + (r.error || '未撤回'));
            continue;
        }
        done++;
        OFAI.undoStack = OFAI.undoStack.filter((e) => e.id !== entry.id);
        OFAI.redoStack.push(entry);
    }
    if (failed.length) {
        toast('warning', '本轮有 ' + failed.length + ' 条没撤回：' + failed.join('；'));
    }
    if (!done) {
        // 一条都没撤回：这不是成功。
        const why = entries.length ? '本轮 ' + entries.length + ' 条都没撤回' : '撤销栈里已经没有这一轮的条目（可能已被裁剪）';
        return { ok: false, count: 0, attempted: entries.length, error: why + '。' };
    }
    toast('success', '已撤销本轮（' + done + ' 条）');
    scheduleSessionSave();
    return {
        ok: true,
        count: done,
        attempted: entries.length,
        failed: failed.length ? failed : undefined,
    };
}

export async function redoLast() {
    const entry = OFAI.redoStack.pop();
    if (!entry) return;
    const r = await applyUndoRedoEntry(entry, 'redo');
    if (r?.skipped) {
        OFAI.redoStack.push(entry);
        toast('warning', '重做冲突，当前内容未覆盖');
        return r;
    }
    // 和 undoLast 同一条口径：{ok:false} 不是成功，条目留在重做栈上、如实说没做成。
    if (r && r.ok === false) {
        OFAI.redoStack.push(entry);
        const why = r.error || '没有可重做的改动';
        toast('warning', '没有重做：' + why);
        addLog('重做没完成', { entry, why });
        return r;
    }
    OFAI.undoStack.push(entry);
    scheduleSessionSave();
    toast('success', '已重做');
}
