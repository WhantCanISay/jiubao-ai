import { getCtx } from './env.js';
import { OFAI } from './state.js';
import { emitFloorRendered, getChatMessages, getLastMessageId, setChatMessages } from './chat-ops.js';
import { scheduleChatSave } from './channels.js';
import { hashText } from './util.js';
import { addLog } from '../ui/log.js';

const LOCK_STYLE_ID = 'ofai-lock-sink-style';

function mesSelector(floor) {
    return '#chat .mes[mesid="' + floor + '"], #chat .mes[data-mesid="' + floor + '"]';
}

function mesEl(floor) {
    return document.querySelector(mesSelector(floor));
}

export function parseSinkTarget(target) {
    const t = String(target || '').trim();
    const m = t.match(/^(?:chats\/@current\/|floor:|#)?(\d+)$/i) || t.match(/chats\/@current\/([^/]+)$/);
    if (m) return { kind: 'floor', floor: parseInt(m[1], 10), raw: t };
    const m2 = t.match(/^chats\/@current\/(.+)$/);
    if (m2) {
        const n = parseInt(m2[1], 10);
        if (!Number.isNaN(n)) return { kind: 'floor', floor: n, raw: t };
    }
    return { kind: 'generic', raw: t };
}

export function getFloorEditor(floor) {
    const el = mesEl(floor);
    if (!el) return { el: null, textarea: null, mode: 'missing' };
    const ta = el.querySelector('#curEditTextarea, textarea.edit_textarea, .edit_textarea');
    if (ta) return { el, textarea: ta, mode: 'edit' };
    return { el, textarea: null, mode: 'render' };
}

export function getFloorLiveText(floor) {
    const { textarea, mode } = getFloorEditor(floor);
    if (textarea) return { text: textarea.value, source: 'textarea', dirty: true, mode };
    const msgs = getChatMessages(floor);
    return { text: msgs[0] ? msgs[0].message : '', source: 'memory', dirty: false, mode: msgs[0] ? 'render' : 'missing' };
}

/** 锁定期以 lock.buffer 为准，否则与 library_read 同源：编辑框 > 内存。 */
export function getFloorLiveBuffer(floor) {
    const lock = Object.values(OFAI.sinkLocks || {}).find((l) => l.kind === 'floor' && l.floor === Number(floor));
    if (lock && typeof lock.buffer === 'string') {
        return { text: lock.buffer, source: 'lock', dirty: true, mode: 'locked' };
    }
    return getFloorLiveText(floor);
}

function ensureLockStyle() {
    if (document.getElementById(LOCK_STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = LOCK_STYLE_ID;
    st.textContent = `
      .ofai-sink-locked .mes_edit_cancel { display: none !important; }
      .ofai-sink-banner { font-size: 11px; color: #ffeb3b; padding: 2px 8px; background: rgba(76,175,80,0.15); }
      .ofai-sink-locked textarea.edit_textarea, .ofai-sink-locked #curEditTextarea { caret-color: #4CAF50; }
    `;
    document.head.appendChild(st);
}

function hideCancel(mes) {
    if (!mes) return;
    mes.classList.add('ofai-sink-locked');
    mes.querySelectorAll('.mes_edit_cancel').forEach((btn) => {
        btn.dataset.ofaiHidden = '1';
        btn.style.display = 'none';
    });
    if (!mes.querySelector('.ofai-sink-banner')) {
        const b = document.createElement('div');
        b.className = 'ofai-sink-banner';
        b.textContent = '酒保正在编辑，此处已锁定。可在编辑框和渲染视图之间切换；确认操作只切换视图，不会回退改动。取消按钮已隐藏。';
        const wrap = mes.querySelector('.mes_block') || mes;
        const ref = wrap.firstChild;
        if (ref && ref.parentNode === wrap) wrap.insertBefore(b, ref);
        else wrap.appendChild(b);
    }
}

function showCancel(mes) {
    if (!mes) return;
    mes.classList.remove('ofai-sink-locked');
    mes.querySelectorAll('.mes_edit_cancel').forEach((btn) => {
        if (btn.dataset.ofaiHidden === '1') {
            btn.style.display = '';
            delete btn.dataset.ofaiHidden;
        }
    });
    mes.querySelectorAll('.ofai-sink-banner').forEach((b) => b.remove());
}

function blockTyping(e) {
    const lock = Object.values(OFAI.sinkLocks || {}).find((l) => l.kind === 'floor');
    if (!lock) return;
    const mes = e.target.closest?.('.mes');
    if (!mes) return;
    const id = parseInt(mes.getAttribute('mesid') || mes.dataset.mesid, 10);
    if (id !== lock.floor) return;
    if (e.target.closest('.mes_edit_cancel')) {
        e.preventDefault();
        e.stopPropagation();
        return;
    }
    if (e.target.matches?.('textarea, input') && !e.target.readOnly) {
        e.target.readOnly = true;
    }
    if (e.type === 'keydown' && !e.ctrlKey && !e.metaKey && e.key.length === 1) {
        e.preventDefault();
        e.stopPropagation();
    }
}

let chatClickBound = false;
function bindLockDom() {
    if (chatClickBound) return;
    chatClickBound = true;
    document.addEventListener('click', (e) => {
        const locks = Object.values(OFAI.sinkLocks || {});
        if (!locks.length) return;
        const mes = e.target.closest?.('.mes');
        if (!mes) return;
        const floor = parseInt(mes.getAttribute('mesid') || mes.dataset.mesid, 10);
        const lock = locks.find((l) => l.kind === 'floor' && l.floor === floor);
        if (!lock) return;
        if (e.target.closest('.mes_edit_cancel')) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        setTimeout(() => applyLockDom(lock), 30);
    }, true);
    document.addEventListener('keydown', blockTyping, true);
    document.addEventListener('beforeinput', (e) => {
        const locks = Object.values(OFAI.sinkLocks || {});
        if (!locks.length) return;
        const mes = e.target.closest?.('.mes');
        if (!mes) return;
        const floor = parseInt(mes.getAttribute('mesid') || mes.dataset.mesid, 10);
        if (locks.some((l) => l.kind === 'floor' && l.floor === floor)) {
            e.preventDefault();
        }
    }, true);
}

function applyLockDom(lock) {
    ensureLockStyle();
    bindLockDom();
    const { el, textarea } = getFloorEditor(lock.floor);
    if (!el) return;
    hideCancel(el);
    if (textarea) {
        textarea.value = lock.buffer;
        textarea.readOnly = true;
        textarea.style.height = 'auto';
        textarea.style.height = Math.min(textarea.scrollHeight, 480) + 'px';
        try { textarea.scrollTop = textarea.scrollHeight; } catch { /* ignore */ }
    } else {
        const textEl = el.querySelector('.mes_text');
        if (textEl) paintFloorStream(textEl, lock.floor, lock.buffer);
    }
}

/** 流式入槽时不写原始 textContent：直接走酒馆主 AI 同款 messageFormatting，
 *  让粗体/列表/代码块从第一个字起就是已渲染形态，收尾不再经历“美化消失→重出现”
 *  的整层高度跳变。平台未暴露 formatter 才退回等宽纯文本。 */
function paintFloorStream(textEl, floor, text) {
    if (!textEl) return;
    const ctx = getCtx();
    const msg = ctx && Array.isArray(ctx.chat) ? ctx.chat[floor] : null;
    if (ctx && typeof ctx.messageFormatting === 'function') {
        try {
            const html = ctx.messageFormatting(String(text ?? ''), msg?.name || '', !!msg?.is_system, !!msg?.is_user, floor, {}, false);
            if (typeof html === 'string') { textEl.innerHTML = html; return; }
        } catch { /* fallthrough */ }
    }
    textEl.textContent = String(text ?? '');
}

export async function lockSink(target) {
    const parsed = parseSinkTarget(target);
    if (parsed.kind !== 'floor' || Number.isNaN(parsed.floor)) {
        throw new Error('lock_sink 目前支持 chats/@current/<楼号>。要使用其他槽位，请先打开对应的输入框。');
    }
    const live = getFloorLiveText(parsed.floor);
    if (live.mode === 'missing') throw new Error('找不到楼层： ' + parsed.floor);
    const before = live.text;
    const lock = {
        id: 'lock_' + parsed.floor,
        kind: 'floor',
        floor: parsed.floor,
        target: 'chats/@current/' + parsed.floor,
        before,
        beforeHash: await hashText(before),
        buffer: before,
        lockedAt: Date.now(),
        modeAtLock: live.mode,
        sourceAtLock: live.source,
    };
    OFAI.sinkLocks[lock.id] = lock;
    applyLockDom(lock);
    addLog('lock_sink', { floor: parsed.floor, mode: live.mode, chars: before.length });
    return lock;
}

export function getLockForTarget(target) {
    const parsed = parseSinkTarget(target);
    return Object.values(OFAI.sinkLocks || {}).find((l) => {
        if (parsed.kind === 'floor') return l.kind === 'floor' && l.floor === parsed.floor;
        return l.target === target;
    }) || null;
}

export function unlockSink(target) {
    const lock = target ? getLockForTarget(target) : null;
    const locks = lock ? [lock] : Object.values(OFAI.sinkLocks || {});
    for (const l of locks) {
        const { el } = getFloorEditor(l.floor);
        showCancel(el);
        const { textarea } = getFloorEditor(l.floor);
        if (textarea) textarea.readOnly = false;
        delete OFAI.sinkLocks[l.id];
    }
    if (OFAI.activeTextEdit && (!target || getLockForTarget(OFAI.activeTextEdit.target) == null)) {
        OFAI.activeTextEdit = null;
    }
}

export async function setLive(target, text, { persist } = {}) {
    const parsed = parseSinkTarget(target);
    const lock = getLockForTarget(target);
    const next = String(text ?? '');
    if (lock) {
        lock.buffer = next;
        applyLockDom(lock);
    } else {
        if (parsed.kind !== 'floor') throw new Error('此槽位未加锁，且无法识别： ' + target);
        const live = getFloorLiveText(parsed.floor);
        if (live.source === 'textarea' && live.text !== next && live.text !== (OFAI.activeTextEdit?.lastWritten || live.text)) {
            const err = new Error('当前内容与写入前不一致，可能有用户尚未保存的修改。本次未覆盖；重新读取当前内容，再通过问卷确认如何处理。');
            err.code = 'sink_conflict';
            err.live = live.text;
            throw err;
        }
        const { textarea, el } = getFloorEditor(parsed.floor);
        if (textarea) {
            textarea.value = next;
            textarea.style.height = 'auto';
            textarea.style.height = Math.min(textarea.scrollHeight, 480) + 'px';
        } else if (el) {
            const textEl = el.querySelector('.mes_text');
            if (textEl) paintFloorStream(textEl, parsed.floor, next);
        }
        const ctx = getCtx();
        if (ctx.chat && ctx.chat[parsed.floor]) ctx.chat[parsed.floor].mes = next;
    }
    if (parsed.kind === 'floor' && persist) {
        const ctx = getCtx();
        if (ctx.chat && ctx.chat[parsed.floor]) ctx.chat[parsed.floor].mes = next;
        // 平台有防抖存就用它；官方主分支只有"立刻存"，那我们自己防抖 ——
        // 边打字边全量存一次聊天太贵了。
        scheduleChatSave();
    }
    if (OFAI.activeTextEdit) OFAI.activeTextEdit.lastWritten = next;
    return next.length;
}

export async function persistSink(target) {
    const parsed = parseSinkTarget(target);
    const lock = getLockForTarget(target);
    const text = lock ? lock.buffer : getFloorLiveText(parsed.floor).text;
    if (parsed.kind === 'floor') {
        await setChatMessages([{ message_id: parsed.floor, message: text }], { refresh: 'none' });
        scheduleChatSave();
    }
    return text;
}

export async function beginTextEdit(target) {
    let lock = getLockForTarget(target);
    if (!lock) lock = await lockSink(target);
    OFAI.activeTextEdit = {
        target: lock.target,
        before: lock.before,
        startedAt: Date.now(),
        lastWritten: lock.buffer,
    };
    return { target: lock.target, beforeChars: lock.before.length, locked: true };
}

export async function endTextEdit({ persist = true } = {}) {
    const edit = OFAI.activeTextEdit;
    if (!edit) return { ok: false, error: '没有进行中的流式编辑' };
    const lock = getLockForTarget(edit.target);
    const after = lock ? lock.buffer : getFloorLiveText(parseSinkTarget(edit.target).floor).text;
    if (persist) await persistSink(edit.target);
    const { el } = getFloorEditor(parseSinkTarget(edit.target).floor);
    if (el && !el.querySelector('#curEditTextarea, .edit_textarea')) {
        const floor = parseSinkTarget(edit.target).floor;
        // 走 chat-ops 那条双通路：Luker 用平台的批量改楼；官方主分支自己写数组 + 只重画这一层。
        // 两条路都会补发渲染事件（靠事件驱动的美化 —— 选项美化那类 —— 才会重跑），
        // 见 chat-ops.js 的 emitFloorRendered()。以前这里写死了平台的批量改楼，
        // 主分支上整块被跳过，结果是"数据改了、界面没变"。
        await setChatMessages([{ message_id: floor, message: after }], { refresh: 'affected' });
    }
    const result = { target: edit.target, before: edit.before, after, chars: after.length };
    OFAI.activeTextEdit = null;
    return result;
}

export function appendTextDelta(delta) {
    if (!OFAI.activeTextEdit) return false;
    const lock = getLockForTarget(OFAI.activeTextEdit.target);
    const cur = lock ? lock.buffer : '';
    setLive(OFAI.activeTextEdit.target, cur + String(delta || ''), { persist: false });
    return true;
}

export function listLocks() {
    return Object.values(OFAI.sinkLocks || {}).map((l) => ({
        target: l.target,
        floor: l.floor,
        chars: (l.buffer || '').length,
        modeAtLock: l.modeAtLock,
    }));
}

export function lastFloorTarget() {
    const n = getLastMessageId();
    return n >= 0 ? 'chats/@current/' + n : '';
}
