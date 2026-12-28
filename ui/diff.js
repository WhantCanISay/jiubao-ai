import { getChatMessages, parseFloorValue } from '../src/chat-ops.js';
import { $, escapeHtml, pinModalToVisualViewport } from './dom.js';
import { iconEl, iconSvg } from './icons.js';
import { mountInputShield, restoreTavernFocusIfDesktop } from './shield.js';

/**
 * 两行的相近程度（0..1），只用于给同一块删/增行配对，不改变显示哪一行。
 * 公共子序列越长越像：同一角色的职衔改写会保住「教士：」等骨架，新插的一行则不会抢走它原来的对照行。
 */
function lineSimilarity(a, b) {
    const s = String(a ?? ''), t = String(b ?? '');
    if (s === t) return 1;
    const n = s.length, m = t.length;
    if (!n || !m) return 0;
    // 极长行只做前后缀近似的轻量评分，避免在配对阶段为一行花掉二次方内存/时间；真正的字符标亮仍走原函数。
    if (n * m > 200000) {
        let pre = 0, suf = 0;
        while (pre < n && pre < m && s[pre] === t[pre]) pre++;
        while (suf < n - pre && suf < m - pre && s[n - 1 - suf] === t[m - 1 - suf]) suf++;
        return (pre + suf) / Math.max(n, m);
    }
    let prev = new Uint32Array(m + 1), cur = new Uint32Array(m + 1);
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            cur[j] = s[i - 1] === t[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
        }
        const tmp = prev; prev = cur; cur = tmp;
    }
    return prev[m] / Math.max(n, m);
}

/**
 * 一段替换块里的旧行、新行按顺序配对。等量替换逐行对照；不等量时允许跳过单边插入/删除的行，
 * 在保持先后顺序的前提下取相似度总和最大的配法（同分时优先多配一行，沿用原有尽量给字符标亮的行为）。
 * 返回 [旧行下标, 新行下标] 列表。这里只决定同一行内的细字highlight以谁为对照，不重排、不吞行。
 */
function pairReplacementLines(oldLines, newLines) {
    const n = oldLines.length, m = newLines.length;
    const pairs = [];
    if (!n || !m) return pairs;
    // 常规修改块很小。异常大的整块（很少见）退化为按位配对，仍有明确、无交叉的对照。
    if (n * m > 40000) {
        for (let k = 0; k < Math.min(n, m); k++) pairs.push([k, k]);
        return pairs;
    }
    const EPS = 1e-9; // 相似度全为零时也尽量配 min(n,m) 行，不无故丢掉原本会有的整行标亮
    const sim = Array.from({ length: n }, () => new Float64Array(m));
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < m; j++) sim[i][j] = lineSimilarity(oldLines[i], newLines[j]);
    }
    const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            const take = dp[i - 1][j - 1] + sim[i - 1][j - 1] + EPS;
            dp[i][j] = Math.max(take, dp[i - 1][j], dp[i][j - 1]);
        }
    }
    let i = n, j = m;
    while (i > 0 && j > 0) {
        const up = dp[i - 1][j], left = dp[i][j - 1];
        const take = dp[i - 1][j - 1] + sim[i - 1][j - 1] + EPS;
        if (take >= up && take >= left) {
            pairs.push([i - 1, j - 1]);
            i--; j--;
        } else if (up >= left) {
            i--;
        } else {
            j--;
        }
    }
    return pairs.reverse();
}

function charLevelDiff(oldLines, newLines) {
    const result = [];
    const n = oldLines.length;
    const m = newLines.length;
    if (n * m > 250000) {
        const maxLines = Math.max(n, m);
        for (let li = 0; li < maxLines; li++) {
            if (li < n && li < m) {
                if (oldLines[li] === newLines[li]) result.push({ type: 'ctx', text: oldLines[li] });
                else result.push({ type: 'mod', oldText: oldLines[li], newText: newLines[li] });
            } else if (li < n) result.push({ type: 'del', text: oldLines[li] });
            else result.push({ type: 'add', text: newLines[li] });
        }
        return result;
    }
    const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            dp[i][j] = oldLines[i - 1] === newLines[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
        }
    }
    const ops = [];
    let ci = n, cj = m;
    while (ci > 0 || cj > 0) {
        if (ci > 0 && cj > 0 && oldLines[ci - 1] === newLines[cj - 1]) {
            ops.unshift({ type: 'eq', oldIdx: ci - 1, newIdx: cj - 1 });
            ci--; cj--;
        } else if (cj > 0 && (ci === 0 || dp[ci][cj - 1] >= dp[ci - 1][cj])) {
            ops.unshift({ type: 'add', newIdx: cj - 1 });
            cj--;
        } else {
            ops.unshift({ type: 'del', oldIdx: ci - 1 });
            ci--;
        }
    }
    /* 相邻的非 ctx 操作是一整块替换：先收齐旧行、新行，再按原顺序分别输出删除行、增加行（版式与以前一致）。
     * 旧实现只看「最后一个 del 紧挨着第一个 add」，把整块的最后一旧行拿去和第一新行做细字对照：
     * 例如把「工匠：设备维护」的改写标到「教士：事务员」头上，中间各行只有整行色、局部高亮全错位。
     * 现在整块的每一对通过相似度对齐并记在 pairedText 上；单行替换仍是原来的 mod，其他纯删/纯增也完全照旧。 */
    for (let k = 0; k < ops.length;) {
        const op = ops[k];
        if (op.type === 'eq') {
            result.push({ type: 'ctx', text: oldLines[op.oldIdx] });
            k++;
            continue;
        }
        const oldIdx = [], newIdx = [];
        while (k < ops.length && ops[k].type !== 'eq') {
            if (ops[k].type === 'del') oldIdx.push(ops[k].oldIdx);
            else newIdx.push(ops[k].newIdx);
            k++;
        }
        if (oldIdx.length === 1 && newIdx.length === 1) {
            result.push({ type: 'mod', oldText: oldLines[oldIdx[0]], newText: newLines[newIdx[0]] });
            continue;
        }
        const oldPartner = new Map(), newPartner = new Map();
        for (const [oi, ni] of pairReplacementLines(oldIdx.map((x) => oldLines[x]), newIdx.map((x) => newLines[x]))) {
            oldPartner.set(oi, newLines[newIdx[ni]]);
            newPartner.set(ni, oldLines[oldIdx[oi]]);
        }
        for (let oi = 0; oi < oldIdx.length; oi++) {
            const d = { type: 'del', text: oldLines[oldIdx[oi]] };
            if (oldPartner.has(oi)) d.pairedText = oldPartner.get(oi);
            result.push(d);
        }
        for (let ni = 0; ni < newIdx.length; ni++) {
            const d = { type: 'add', text: newLines[newIdx[ni]] };
            if (newPartner.has(ni)) d.pairedText = newPartner.get(ni);
            result.push(d);
        }
    }
    return result;
}

function inlineCharDiffSide(oldStr, newStr, side) {
    const n = oldStr.length;
    const m = newStr.length;
    if (n === 0 && side === 'add') return '<span class="ofai-diff-char-add">' + escapeHtml(newStr) + '</span>';
    if (m === 0 && side === 'del') return '<span class="ofai-diff-char-del">' + escapeHtml(oldStr) + '</span>';
    if (n === 0 && side === 'del') return '';
    if (m === 0 && side === 'add') return '';
    if (n * m > 250000) {
        if (side === 'del') return '<span class="ofai-diff-char-del">' + escapeHtml(oldStr) + '</span>';
        if (side === 'add') return '<span class="ofai-diff-char-add">' + escapeHtml(newStr) + '</span>';
        return '';
    }
    const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            dp[i][j] = oldStr[i - 1] === newStr[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
        }
    }
    const segments = [];
    let ci = n, cj = m;
    while (ci > 0 || cj > 0) {
        if (ci > 0 && cj > 0 && oldStr[ci - 1] === newStr[cj - 1]) {
            segments.unshift({ type: 'eq', ch: oldStr[ci - 1] });
            ci--; cj--;
        } else if (cj > 0 && (ci === 0 || dp[ci][cj - 1] >= dp[ci - 1][cj])) {
            segments.unshift({ type: 'add', ch: newStr[cj - 1] });
            cj--;
        } else {
            segments.unshift({ type: 'del', ch: oldStr[ci - 1] });
            ci--;
        }
    }
    const parts = [];
    let curType = null;
    let curBuf = '';
    for (const seg of segments) {
        if (seg.type !== curType) {
            if (curBuf) parts.push({ type: curType, text: curBuf });
            curType = seg.type;
            curBuf = seg.ch;
        } else curBuf += seg.ch;
    }
    if (curBuf) parts.push({ type: curType, text: curBuf });
    let html = '';
    for (const part of parts) {
        if (part.type === 'eq') html += escapeHtml(part.text);
        else if (part.type === 'del' && side === 'del') html += '<span class="ofai-diff-char-del">' + escapeHtml(part.text) + '</span>';
        else if (part.type === 'add' && side === 'add') html += '<span class="ofai-diff-char-add">' + escapeHtml(part.text) + '</span>';
    }
    return html;
}

function renderDiffLine(d) {
    if (d.type === 'ctx') return '<span class="ofai-diff-ctx">  ' + escapeHtml(d.text) + '</span>';
    if (d.type === 'del') {
        const body = typeof d.pairedText === 'string'
            ? inlineCharDiffSide(d.text, d.pairedText, 'del')
            : escapeHtml(d.text);
        return '<span class="ofai-diff-del">- ' + body + '</span>';
    }
    if (d.type === 'add') {
        const body = typeof d.pairedText === 'string'
            ? inlineCharDiffSide(d.pairedText, d.text, 'add')
            : escapeHtml(d.text);
        return '<span class="ofai-diff-add">+ ' + body + '</span>';
    }
    if (d.type === 'mod') {
        return '<span class="ofai-diff-del">- ' + inlineCharDiffSide(d.oldText, d.newText, 'del') + '</span>\n<span class="ofai-diff-add">+ ' + inlineCharDiffSide(d.oldText, d.newText, 'add') + '</span>';
    }
    return '';
}

function collapseContextLines(diffResult, contextLines) {
    const changedIndices = [];
    for (let i = 0; i < diffResult.length; i++) {
        if (diffResult[i].type !== 'ctx') changedIndices.push(i);
    }
    if (!changedIndices.length) return diffResult.map(renderDiffLine).join('\n');
    const visibleSet = {};
    for (const ci of changedIndices) {
        for (let offset = -contextLines; offset <= contextLines; offset++) {
            const idx = ci + offset;
            if (idx >= 0 && idx < diffResult.length) visibleSet[idx] = true;
        }
    }
    let html = '';
    let inCollapsed = false;
    let collapsedLines = [];
    let collapseId = 0;
    const flush = () => {
        const cid = 'ofai-coll-' + collapseId++;
        html += '<span class="ofai-diff-collapse-toggle" data-coll-id="' + cid + '">' + iconSvg('chevron-down', 12) + ' ... ' + collapsedLines.length + '行省略，点击展开</span>';
        html += '<span class="ofai-diff-collapsed" id="' + cid + '">';
        for (const cl of collapsedLines) html += renderDiffLine(cl) + '\n';
        html += '</span>\n';
        inCollapsed = false;
        collapsedLines = [];
    };
    for (let i = 0; i < diffResult.length; i++) {
        if (visibleSet[i]) {
            if (inCollapsed) flush();
            html += renderDiffLine(diffResult[i]) + '\n';
        } else {
            inCollapsed = true;
            collapsedLines.push(diffResult[i]);
        }
    }
    if (inCollapsed) flush();
    return html.replace(/\n$/, '');
}

export function diffLines(oldText, newText) {
    return charLevelDiff(String(oldText ?? '').split('\n'), String(newText ?? '').split('\n'));
}

export function countLineChanges(oldText, newText) {
    let additions = 0;
    let deletions = 0;
    for (const d of diffLines(oldText, newText)) {
        if (d.type === 'add') additions++;
        else if (d.type === 'del') deletions++;
        else if (d.type === 'mod') {
            additions++;
            deletions++;
        }
    }
    return { additions, deletions };
}

export function miniDiffText(oldText, newText, max = 12) {
    const lines = [];
    for (const d of diffLines(oldText, newText)) {
        if (d.type === 'ctx') continue;
        if (d.type === 'del') lines.push('- ' + d.text);
        else if (d.type === 'add') lines.push('+ ' + d.text);
        else if (d.type === 'mod') {
            lines.push('- ' + d.oldText);
            lines.push('+ ' + d.newText);
        }
        if (lines.length >= max) {
            lines.push('…');
            break;
        }
    }
    return lines.join('\n');
}

function fileFromUnknown(x) {
    if (!x || typeof x !== 'object') return null;
    const path = x.path || x.name || x.attrs?.target || x.attrs?.path
        || (x.attrs?.floor != null ? 'chats/@current/' + x.attrs.floor : '')
        || x.type || '';
    let oldContent = x.oldText != null ? x.oldText : (x.oldContent != null ? x.oldContent : '');
    if ((oldContent == null || oldContent === '') && x.attrs) {
        const floor = parseFloorValue(x.attrs.floor || x.attrs.after || '');
        if (!Number.isNaN(floor)) {
            const msgs = getChatMessages(floor);
            if (msgs.length) oldContent = msgs[0].message;
        }
    }
    const newContent = x.newText != null
        ? x.newText
        : (x.newContent != null
            ? x.newContent
            : (x.newFullContent !== undefined ? x.newFullContent : (x.content || '')));
    return {
        path,
        oldContent: oldContent == null ? '' : String(oldContent),
        newContent: newContent == null ? '' : String(newContent),
        type: x.type || '',
    };
}

function bindCollapseToggles(body) {
    body.querySelectorAll('.ofai-diff-collapse-toggle').forEach((toggle) => {
        toggle.onclick = () => {
            const target = $(toggle.getAttribute('data-coll-id'));
            if (target) {
                target.style.display = 'inline';
                toggle.style.display = 'none';
            }
        };
    });
}

function paintDiffBody(body, file) {
    const oldContent = file?.oldContent ?? '';
    const newContent = file?.newContent ?? '';
    if (oldContent === newContent) {
        body.textContent = '（无内容差异）';
        return;
    }
    body.innerHTML = collapseContextLines(charLevelDiff(oldContent.split('\n'), newContent.split('\n')), 2);
    bindCollapseToggles(body);
}

export function renderDiffInto(container, target) {
    if (!container) return;
    const file = fileFromUnknown(target);
    if (!file) {
        container.textContent = '（无内容差异）';
        return;
    }
    container.classList.add('ofai-diff-body', 'ofai-diff-inline');
    paintDiffBody(container, file);
}

export function showDiffModal(target, all) {
    const list = (Array.isArray(all) && all.length
        ? all
        : (Array.isArray(target) ? target : [target]))
        .map(fileFromUnknown)
        .filter(Boolean);
    if (!list.length) return;
    let active = 0;
    if (target && !Array.isArray(target)) {
        const focus = fileFromUnknown(target);
        if (focus) {
            const idx = list.findIndex((f) => f.path === focus.path);
            if (idx >= 0) active = idx;
        }
    }

    const existing = $('ofai-diff-modal');
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.className = 'ofai-diff-modal';
    modal.id = 'ofai-diff-modal';
    const panel = document.createElement('div');
    panel.className = 'ofai-diff-panel';
    const header = document.createElement('div');
    header.className = 'ofai-diff-header';
    // 窗口标题本身就是文件选择器：多文件时直接选，不再在标题下再排一行按钮。
    const title = document.createElement('select');
    title.className = 'ofai-diff-title-select';
    title.setAttribute('aria-label', '选择要查看的修改');
    list.forEach((f, i) => {
        const option = document.createElement('option');
        option.value = String(i);
        option.textContent = f.path || ('文件 ' + (i + 1));
        title.appendChild(option);
    });
    title.onchange = () => {
        const next = Number(title.value);
        if (Number.isInteger(next) && next >= 0 && next < list.length) {
            active = next;
            paint();
        }
    };
    const closeBtn = document.createElement('button');
    closeBtn.className = 'ofai-diff-close';
    closeBtn.textContent = '关闭';
    // 两个关闭入口（关闭按钮 / 点遮罩）收口成一个，保证关掉 diff 后光标能还给酒馆那边
    // （手机不还，免得软键盘自己弹出来）。别把还焦点写在渲染函数里，那会每次重画都抢焦点。
    const closeModal = () => { modal.remove(); restoreTavernFocusIfDesktop(); };
    closeBtn.onclick = () => closeModal();
    header.appendChild(title);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'ofai-diff-body';

    function paint() {
        const file = list[active] || list[0];
        title.value = String(Math.max(0, list.indexOf(file)));
        title.title = file.path ? file.path : '修改详情';
        paintDiffBody(body, file);
    }
    paint();

    panel.appendChild(header);
    panel.appendChild(body);
    modal.appendChild(panel);
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    document.body.appendChild(modal);
    mountInputShield(modal);
    pinModalToVisualViewport(modal);
}
