/**
 * 请求检查器面板（侧栏里的一个小窗口）。
 *
 * 和 library_read inspector/<id> 读的是同一份数据、同一套格式化函数 —— 界面上看到的和 AI 读到的一字不差。
 * 面板只做三件事：列最近请求、看某一条的全文、把它复制走（http 内网下 navigator.clipboard 不可用，
 * 复制统一走 log.js 里的 copyPlainText）。
 *
 * 官方主分支没有请求检查器：这时面板不装死，直接说明原因，并给出可用的替代（提示词明细 / 楼层）。
 */
import { copyPlainText } from './log.js';
import {
    fetchInspectorDetail,
    fetchInspectorItems,
    formatInspectorDetailText,
    formatTimestamp,
    probeInspector,
} from '../src/inspector.js';

const PANEL_ID = 'ofai-inspector-panel';

function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
}

function seconds(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
    return n >= 1000 ? (n / 1000).toFixed(1) + 's' : Math.round(n) + 'ms';
}

function stateClass(state) {
    const s = String(state || '').toLowerCase();
    if (s.includes('error') || s.includes('fail') || s.includes('abort')) return 'is-bad';
    if (s.includes('success') || s.includes('ok')) return 'is-good';
    return '';
}

export async function openInspectorPanel() {
    document.getElementById(PANEL_ID)?.remove();

    const modal = el('div', 'ofai-confirm-modal');
    modal.id = PANEL_ID;
    const box = el('div', 'ofai-confirm-box ofai-ri-box');
    const head = el('div', 'ofai-ri-head');
    const title = el('div', 'ofai-ri-title', '请求检查器');
    const sub = el('span', 'ofai-ri-sub', '');
    head.append(title, sub);

    const tools = el('div', 'ofai-ri-tools');
    const refreshBtn = el('button', 'ofai-confirm-no', '刷新');
    refreshBtn.type = 'button';
    const copyLatestBtn = el('button', 'ofai-confirm-no', '复制最新一条');
    copyLatestBtn.type = 'button';
    const closeBtn = el('button', 'ofai-confirm-no', '关闭');
    closeBtn.type = 'button';
    tools.append(refreshBtn, copyLatestBtn, closeBtn);

    const body = el('div', 'ofai-ri-body');
    box.append(head, tools, body);
    modal.appendChild(box);
    document.body.appendChild(modal);

    modal.onclick = (ev) => { if (ev.target === modal) modal.remove(); };
    closeBtn.onclick = () => modal.remove();

    let items = [];

    const showNote = (text) => {
        body.replaceChildren(el('div', 'ofai-ri-note', text));
    };

    const showList = () => {
        body.replaceChildren();
        if (!items.length) {
            body.append(el('div', 'ofai-ri-note', '还没有记录：这个酒馆启动后没发过生成请求。'));
            return;
        }
        const list = el('div', 'ofai-ri-list');
        items.forEach((it, i) => {
            const row = el('button', 'ofai-ri-row');
            row.type = 'button';
            row.append(
                el('span', 'ofai-ri-time', formatTimestamp(it.timestamp).slice(11)),
                el('span', 'ofai-ri-model', it.model || '—'),
                el('span', 'ofai-ri-state ' + stateClass(it.status), (it.status || '?') + (it.httpStatus ? ' ' + it.httpStatus : '')),
                el('span', 'ofai-ri-num', (it.promptCharLength || 0).toLocaleString('en-US') + ' 字'),
                el('span', 'ofai-ri-dur', seconds(it.durationMs)),
            );
            row.title = '看这一条的完整请求与响应';
            row.onclick = () => showDetail(it.id);
            if (i === 0) row.classList.add('is-latest');
            list.append(row);
        });
        body.append(list);
        body.append(el('div', 'ofai-ri-hint', '点任意一行看完整请求与响应。AI 那边读的是同一份：library_read inspector/<id>。'));
    };

    const showDetail = async (id) => {
        body.replaceChildren(el('div', 'ofai-ri-note', '读取中…'));
        let detail = null;
        try {
            detail = await fetchInspectorDetail(id);
        } catch (e) {
            showNote('读不到这一条：' + String(e?.message || e));
            const back = el('button', 'ofai-confirm-no', '← 返回列表');
            back.type = 'button';
            back.onclick = showList;
            body.append(back);
            return;
        }
        const text = formatInspectorDetailText(detail);
        const bar = el('div', 'ofai-ri-detailbar');
        const back = el('button', 'ofai-confirm-no', '← 返回列表');
        back.type = 'button';
        back.onclick = showList;
        const copy = el('button', 'ofai-confirm-yes', '复制全文');
        copy.type = 'button';
        copy.onclick = () => {
            const ok = copyPlainText(text);
            copy.textContent = ok ? '已复制' : '复制失败，已选中';
            if (!ok) {
                try {
                    const range = document.createRange();
                    range.selectNodeContents(pre);
                    const sel = getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                } catch { /* 选不动就算了，用户还能手选 */ }
            }
            setTimeout(() => { copy.textContent = '复制全文'; }, 1500);
        };
        bar.append(back, copy);
        const pre = el('pre', 'ofai-ri-pre', text);
        body.replaceChildren(bar, pre);
        pre.scrollTop = 0;
    };

    const load = async () => {
        body.replaceChildren(el('div', 'ofai-ri-note', '读取中…'));
        const probe = await probeInspector({ fresh: true });
        sub.textContent = probe.available ? `· ${probe.fork} · ${probe.count} 条` : `· ${probe.fork}`;
        if (!probe.available) {
            showNote((probe.reason || '当前酒馆没有请求检查器。')
                + '\n\n这是 Luker 分支自带的功能，官方主分支上没有对应物（那边只有「提示词明细」，'
                + '只能看下一次要发的提示词）。要看当前对话实际发了什么，用 library_read chats/@current/。');
            return;
        }
        try {
            items = await fetchInspectorItems();
        } catch (e) {
            showNote('取列表失败：' + String(e?.message || e));
            return;
        }
        showList();
    };

    refreshBtn.onclick = () => { load(); };
    copyLatestBtn.onclick = async () => {
        if (!items.length) { copyLatestBtn.textContent = '没有记录'; setTimeout(() => { copyLatestBtn.textContent = '复制最新一条'; }, 1500); return; }
        try {
            const detail = await fetchInspectorDetail(items[0].id);
            const ok = copyPlainText(formatInspectorDetailText(detail));
            copyLatestBtn.textContent = ok ? '已复制' : '复制失败';
        } catch (e) {
            copyLatestBtn.textContent = '读取失败';
        }
        setTimeout(() => { copyLatestBtn.textContent = '复制最新一条'; }, 1500);
    };

    await load();
}
