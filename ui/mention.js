// 输入框里的 @ 引用。
//
// 设计取舍（为什么这么做）：
//  1. 候选直接从**插件给 AI 用的那套资料路径**里取（libraryLs），所以"能 @ 到的"和
//     "AI 能读到的"天然是同一批，不会出现"@ 了这个但 AI 读不到"。
//  2. 选中后往输入框里插的是**纯文本路径**（形如 @worldbooks/林云飞）。看得见、能改、
//     能删、能复制；不需要给会话存档或账号同步加任何新字段。
//  3. 有三类东西**路径不够用**（模型拿不到内容），才特殊处理：
//       a) 图片 / 二进制文件 —— library_read 只搜文件名不搜像素，模型看不到图，
//          所以走附件通道（和 📎 一样，模型能"看到"这张图）。
//       b) 酒保自己的历史对话 —— 读单个对话只返回元数据（surfaces.js 明说"不把全文
//          当文件默认倒出"），没有全文入口，所以把全文附进消息。
//       c) 被工作区权限挡住的其它扩展 —— AI 那边本来就不暴露，这里也不列出来
//          （libraryLs 会返回一句说明，面板直接显示那句话）。
//  4. 大件（整本世界书、整个目录、整段聊天）都支持：往路径上插，让 AI 自己去读，
//     不占 token，所以不需要二次确认。

import { toast } from '../src/state.js';
import { failToast } from './log.js';
import { assistantPromptText } from '../src/prompt.js';
import { iconSvg } from './icons.js';

const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i;
const MAX_ROWS = 60;          // 面板里最多列这么多条
const MAX_QUERY = 120;        // @ 后面超过这么长就不当引用了（防止误触）
const CACHE_MS = 15000;       // 目录列表缓存这么久

/** 光标处的 @ 片段：返回 { start, query }；不在 @ 里就返回 null。 */
export function activeMention(text, caret) {
    const s = String(text == null ? '' : text);
    const at0 = caret == null ? s.length : Math.max(0, Math.min(caret, s.length));
    let at = -1;
    for (let j = at0 - 1; j >= 0; j--) {
        const ch = s[j];
        if (ch === '@') { at = j; break; }
        if (/\s/.test(ch)) return null;      // 空白截断（换行也算）
    }
    if (at < 0) return null;
    if (at0 - at - 1 > MAX_QUERY) return null;
    // @ 前面不能紧贴英文字母/数字：邮箱（a@b.com）、@用户名、x@2x 这类不弹面板。
    // 但中文要放过 —— 中文之间没有空格，「看看@世界书」是很自然的写法。
    const prev = at > 0 ? s[at - 1] : '';
    if (prev && /[A-Za-z0-9._%+\-]/.test(prev)) return null;
    return { start: at, query: s.slice(at + 1, at0) };
}

/**
 * 把光标处的 @ 片段替换成 insert；返回替换后的文本和新光标位置。
 * withSpace=false 用于"继续往下钻目录"（插完还要接着输，多一个空格会把面板关掉）。
 */
export function insertMention(text, caret, insert, { withSpace = true } = {}) {
    const s = String(text == null ? '' : text);
    const end = caret == null ? s.length : Math.max(0, Math.min(caret, s.length));
    const m = activeMention(s, end);
    const at = m ? m.start : end;
    const body = String(insert);
    const tail = withSpace ? ' ' : '';
    const next = s.slice(0, at) + body + tail + s.slice(end);
    return { text: next, caret: at + body.length + tail.length };
}

/** 把 @ 里的输入拆成"要列哪个目录"和"过滤词"。'worldbooks/林' → { dir:'worldbooks/', q:'林' } */
export function splitMentionQuery(query) {
    const q = String(query == null ? '' : query);
    const cut = q.lastIndexOf('/');
    if (cut < 0) return { dir: '', q };
    return { dir: q.slice(0, cut + 1), q: q.slice(cut + 1) };
}

/** 目录路径统一成"有且只有一个结尾斜杠"。 */
export function normalizeDirPath(dir) {
    const s = String(dir == null ? '' : dir).replace(/^\/+/, '').replace(/\/+$/, '');
    return s ? s + '/' : '';
}

export function basename(p) {
    const s = String(p || '').replace(/\/+$/, '');
    const i = s.lastIndexOf('/');
    return i < 0 ? s : s.slice(i + 1);
}

/**
 * 把库里的路径变得能看。库在拼路径时对名字做了 encodeURIComponent（因为名字里可能有 /），
 * 于是中文工作区会显示成 workspaces/%E9%BB%98%E8%AE%A4.../。库在解析路径时会 decode
 * （util.js 的 splitPath），所以**原文照样能读**，显示和插入都用原文更清楚。
 * 只有名字里真的带 / \ % 或首尾空格时才保留编码形式 —— 那种原文写回路径会有歧义。
 */
export function readablePath(path) {
    const raw = String(path || '');
    if (!/%[0-9A-Fa-f]{2}/.test(raw)) return raw;
    return raw.split('/').map((seg) => {
        if (!seg) return seg;
        let dec = seg;
        try { dec = decodeURIComponent(seg); } catch { return seg; }
        if (/[/\\%]/.test(dec) || dec !== dec.trim()) return seg;
        return dec;
    }).join('/');
}

/**
 * 系统条目名翻译。库对酒馆自己的东西用的是英文键（notes/chat、regex/global、ofai/settings…），
 * 面板左边按中文写；**用户自己起的名字**（世界书、角色卡、预设、工作区、正则脚本、扩展模块…）
 * 原样保留，那是第三方内容，不翻。
 */
const SYSTEM_LABELS = {
    'css': '自定义 CSS',
    'notes/chat': '当前聊天的作者注释',
    'notes/character': '当前角色的作者注释',
    'notes/default': '全局默认作者注释',
    'regex/global': '全局正则',
    'regex/character': '角色正则',
    'regex/preset': '预设正则',
    'bindings/chat': '当前聊天绑定的世界书',
    'bindings/character': '角色卡绑定的世界书',
    'css/custom': '自定义 CSS',
    'ofai/settings': '酒保设置',
    'ofai/searchProviders': '搜索服务',
    'ofai/scriptRuntimes': '脚本运行时',
};

// 角色卡字段名（characters/<名>/<字段>）：这些是酒馆自己的字段名，不是用户内容，也按中文写。
const CHARACTER_FIELD_LABELS = {
    description: '角色描述',
    personality: '性格',
    scenario: '场景',
    first_mes: '开场白',
    mes_example: '对话示例',
    creator_notes: '角色卡作者备注',
    system_prompt: '系统提示词',
    post_history_instructions: '历史后指令',
    extensions: '扩展字段',
};

// 路径形状匹配的翻译（尾段是系统键名，但路径里带着名字，没法用固定键）
const PATH_LABEL_RULES = [
    { re: /^characters\/[^/]+\/([^/]+)$/, field: CHARACTER_FIELD_LABELS },
    { re: /^personas\/[^/]+\/description$/, text: '人设描述' },
];

export function labelFor(path, rawLabel) {
    const raw = String(rawLabel == null ? '' : rawLabel).trim();
    const base = basename(path);
    const key = String(path || '').replace(/\/+$/, '');
    if (SYSTEM_LABELS[key]) return SYSTEM_LABELS[key];
    for (const rule of PATH_LABEL_RULES) {
        const m = rule.re.exec(key);
        if (!m) continue;
        if (rule.text) return rule.text;
        if (rule.field && m[1] && rule.field[m[1]]) return rule.field[m[1]];
    }
    // 库里给了正经说明（比如那行中文注释）就用它；只有拿到的是英文键名时才翻译
    if (raw && raw !== base) return raw;
    return raw || base || key;
}

/** 候选打分：越小越靠前，-1 表示不匹配。 */
export function scoreCandidate(item, query) {
    const q = String(query || '').toLowerCase();
    if (!q) return 0;
    const label = String((item && (item.label || item.name || item.title)) || '').toLowerCase();
    const path = String((item && item.path) || '').toLowerCase();
    const base = basename(path).toLowerCase();
    if (!label && !path) return -1;
    if (label.startsWith(q) || base.startsWith(q)) return 0;
    if (label.includes(q) || base.includes(q)) return 1;
    if (path.includes(q)) return 2;
    return -1;
}

/** 过滤 + 排序 + 截断。 */
export function rankCandidates(items, query, limit) {
    const list = Array.isArray(items) ? items : [];
    const scored = [];
    list.forEach((item, i) => {
        const score = scoreCandidate(item, query);
        if (score < 0) return;
        scored.push({ item, score, i });
    });
    scored.sort((a, b) => (a.score - b.score) || (a.i - b.i));
    const cap = Number(limit) > 0 ? Number(limit) : MAX_ROWS;
    return scored.slice(0, cap).map((x) => x.item);
}

/** 这个路径是不是图片（模型读不出内容，得走附件）。 */
export function isImagePath(path, mime) {
    if (mime && /^image\//i.test(String(mime))) return true;
    return IMAGE_RE.test(String(path || ''));
}

/** 这个路径是不是"酒保自己的历史对话"（读不到全文，得把内容附上）。 */
export function isConversationPath(path) {
    const p = String(path || '');
    return /^conversations\//.test(p) || /^workspaces\/[^/]+\/conversations\//.test(p);
}

/**
 * 选中一条候选该怎么处理：
 *   { action:'drill',  text }  目录 → 继续往下钻（把 @目录/ 填进输入框，面板不关）
 *   { action:'bulk',   text }  整块引用（目录整份 / 整本世界书）
 *   { action:'attach' }        图片 → 走附件
 *   { action:'text' }          历史对话 → 取全文附上
 *   { action:'path',   text }  普通路径
 */
export function mentionActionFor(item) {
    if (!item || !item.path) return null;
    // 重名的条目（两个「默认工作区」）：按 id 定位，否则库只会取到第一个，@ 出来会指错那个
    if (item.type === 'dir' && item.dup && item.id) {
        const idPath = String(item.path).replace(/[^/]+\/?$/, '') + item.id + '/';
        return { action: 'drill', text: '@' + readablePath(idPath) };
    }
    if (item.action === 'bulk') return { action: 'bulk', text: '@' + readablePath(item.path) };
    if (item.type === 'dir') return { action: 'drill', text: '@' + normalizeDirPath(readablePath(item.path)) };
    if (isConversationPath(item.path)) return { action: 'text' };
    if (isImagePath(item.path, item.mime)) return { action: 'attach' };
    return { action: 'path', text: '@' + readablePath(item.path) };
}

/** 这是一条目录候选吗（决定插完要不要继续钻）。 */
export function isDrillAction(plan) {
    return !!(plan && plan.action === 'drill');
}

/** 把一条消息转成给人看的文本。 */
export function messageLineText(m) {
    if (!m || typeof m !== 'object') return '';
    if (m.kind === 'subagent_card' || m.kind === 'system_card' || m.kind === 'watch_card') return '';
    if (m.role === 'tool') return '';
    if (m.role === 'assistant') return assistantPromptText(m);
    return String(m.content == null ? '' : m.content).trim();
}

/** 把一个酒保对话转成可直接贴进消息的文本（路径读不到全文，只能这样带上）。 */
export function conversationToText(conv) {
    const hist = (conv && conv.session && Array.isArray(conv.session.convHistory)) ? conv.session.convHistory : [];
    const title = String((conv && conv.title) || '未命名会话');
    if (!hist.length) return '【酒保会话「' + title + '」暂无消息】';
    const lines = ['【酒保会话「' + title + '」共 ' + hist.length + ' 楼】'];
    hist.forEach((m, i) => {
        const body = messageLineText(m);
        if (!body) return;
        const who = m.role === 'user' ? '你' : (m.role === 'assistant' ? 'AI' : '其他');
        lines.push('第 ' + (i + 1) + ' 楼 ' + who + '：' + body.replace(/\n{3,}/g, '\n\n').trim());
    });
    return lines.join('\n\n');
}

// ── 取候选 ────────────────────────────────────────────────────────────
const dirCache = new Map();

export function clearMentionCache() {
    dirCache.clear();
}

/** 当前酒馆聊天的楼层：库那边不列楼层，这里直接从内存里的聊天取。 */
export async function chatFloorRows() {
    try {
        const { getCtx } = await import('../src/env.js');
        const chat = Array.isArray(getCtx().chat) ? getCtx().chat : [];
        return chat.map((m, i) => ({
            path: 'chats/@current/' + i,
            type: 'file',
            label: '第 ' + (i + 1) + ' 楼 ' + (m && m.is_user ? '你' : 'AI'),
            note: String((m && m.mes) || '').replace(/\s+/g, ' ').slice(0, 36),
        }));
    } catch {
        return [];
    }
}

export async function listMentionChildren(dir) {
    const key = normalizeDirPath(dir);
    const hit = dirCache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < CACHE_MS) return { rows: hit.rows };
    if (key === 'chats/@current/') {
        const rows = await chatFloorRows();
        dirCache.set(key, { at: now, rows });
        return { rows };
    }
    const lib = await import('../src/library.js');
    let parsed = null;
    try {
        const raw = await lib.libraryLs(key || '/');
        parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
        return { error: (e && e.message) || String(e) };
    }
    if (parsed && parsed.error) return { error: String(parsed.error) };
    const children = (parsed && Array.isArray(parsed.children)) ? parsed.children : [];
    const rows = children.map((c) => {
        const label = labelFor(c.path, c.label || c.name || c.title);
        return {
            path: c.path,
            type: c.type || 'file',
            label,
            note: (c.title && c.title !== label) ? String(c.title) : '',
            mime: c.mime || '',
            size: c.size,
            id: c.id,
        };
    });
    // 重名条目（最常见的是两个同名工作区）：标出来；选择时按 id 定位，否则只会取到第一个
    const count = new Map();
    rows.forEach((r) => count.set(r.path, (count.get(r.path) || 0) + 1));
    const seen = new Map();
    rows.forEach((r) => {
        if (count.get(r.path) > 1) {
            r.dup = true;
            const k = (seen.get(r.path) || 0) + 1;
            seen.set(r.path, k);
            const total = count.get(r.path);
            // 内部 id 不给人看：同名时用"第几个（共几个）"区分，点击时仍然按 id 定位
            r.note = total > 1 ? ('重名 · 第 ' + k + ' 个（共 ' + total + ' 个）') : '重名';
        }
    });
    if (!rows.length && parsed && (parsed.hint || parsed.note)) return { error: String(parsed.hint || parsed.note) };
    dirCache.set(key, { at: now, rows });
    return { rows };
}

// ── 面板 ──────────────────────────────────────────────────────────────
let panelEl = null;
let listEl = null;
let hintEl = null;
let inputRef = null;
let rows = [];
let active = 0;
let seq = 0;
let busy = false;

function ensurePanel(inputArea) {
    if (panelEl && panelEl.isConnected) return;
    panelEl = document.createElement('div');
    panelEl.className = 'ofai-mention';
    panelEl.id = 'ofai-mention';
    hintEl = document.createElement('div');
    hintEl.className = 'ofai-mention-hint';
    listEl = document.createElement('div');
    listEl.className = 'ofai-mention-list';
    const foot = document.createElement('div');
    foot.className = 'ofai-mention-foot';
    foot.textContent = '方向键选择 · Enter 插入 · Esc 关闭';
    panelEl.appendChild(hintEl);
    panelEl.appendChild(listEl);
    panelEl.appendChild(foot);
    inputArea.appendChild(panelEl);
}

export function closeMention() {
    if (panelEl) panelEl.classList.remove('open');
    rows = [];
    active = 0;
    seq++;                 // 让还在路上的结果作废
}

export function isMentionOpen() {
    return !!(panelEl && panelEl.classList.contains('open'));
}

function iconOf(item) {
    if (item.action === 'bulk') return 'book-open';
    if (item.type === 'dir') return 'folder';
    if (isConversationPath(item.path)) return 'message-square';
    if (isImagePath(item.path, item.mime)) return 'image';
    return 'file-text';
}

function paintRows() {
    if (!listEl) return;
    listEl.innerHTML = '';
    rows.forEach((item, i) => {
        const el = document.createElement('div');
        el.className = 'ofai-mention-item' + (i === active ? ' active' : '');
        const icon = document.createElement('span');
        icon.className = 'ofai-mention-icon';
        icon.innerHTML = iconSvg(iconOf(item), 14);
        const label = document.createElement('span');
        label.className = 'ofai-mention-label';
        label.textContent = item.label || item.path;
        const path = document.createElement('span');
        path.className = 'ofai-mention-path';
        path.textContent = readablePath(item.path);   // 中文原文，不显示成 %E9%BB%98…
        el.appendChild(icon);
        el.appendChild(label);
        el.appendChild(path);
        if (item.note) {
            const note = document.createElement('span');
            note.className = 'ofai-mention-note';
            note.textContent = item.note;
            el.appendChild(note);
        }
        // 用 mousedown 而不是 click：避免输入框先失焦把面板关掉
        el.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            active = i;
            choose();
        });
        el.addEventListener('mouseenter', () => {
            active = i;
            [...listEl.children].forEach((c, ci) => c.classList.toggle('active', ci === i));
        });
        listEl.appendChild(el);
    });
    // 只滚面板自己的列表，**不要用 scrollIntoView**：
    // 它会连带把整个文档滚起来，而插件在手机尺寸下是按 visualViewport.offsetTop 重新钉住
    // 侧栏位置的 —— 页面一滚，侧栏就会被整块推出屏幕（输入框跟着消失）。
    const cur = listEl.children[active];
    if (cur && listEl.scrollHeight > listEl.clientHeight) {
        const top = cur.offsetTop;
        const bottom = top + cur.offsetHeight;
        if (top < listEl.scrollTop) listEl.scrollTop = top;
        else if (bottom > listEl.scrollTop + listEl.clientHeight) listEl.scrollTop = bottom - listEl.clientHeight;
    }
}

export async function refreshPanel() {
    if (!panelEl || !inputRef) return;
    const text = inputRef.value || '';
    const caret = inputRef.selectionStart == null ? text.length : inputRef.selectionStart;
    const m = activeMention(text, caret);
    if (!m) {
        // 面板本来就没开：一个字都别碰 DOM。
        // 这里每按一个键都会进来（input 监听在输入框上），而 closeMention() 会写一次 class，
        // 写完就是整块侧栏样式失效 + 重排 —— 打字卡顿有一截是从这儿来的。
        if (panelEl.classList.contains('open')) closeMention();
        return;
    }
    panelEl.classList.add('open');
    const { dir, q } = splitMentionQuery(m.query);
    const mine = ++seq;
    busy = true;
    hintEl.textContent = '读取中…';
    hintEl.style.display = '';
    let res;
    try {
        res = await listMentionChildren(dir);
    } catch (e) {
        res = { error: (e && e.message) || String(e) };
    }
    if (mine !== seq) return;      // 期间又敲了字 / 面板关了：这次结果作废
    busy = false;

    let list = [];
    let hint = '';
    if (res && res.error) {
        hint = res.error;
    } else {
        list = rankCandidates((res && res.rows) || [], q, MAX_ROWS);
        if (dir && !q) {
            // 只打了目录前缀：把"整块引用"放第一条
            const bulk = { action: 'bulk', path: normalizeDirPath(dir), type: 'dir', label: '整块引用 ' + normalizeDirPath(dir) };
            list = [bulk].concat(list.filter((x) => x.path !== bulk.path));
        }
        if (!list.length) hint = q ? ('没有匹配「' + q + '」的条目。更换或清除筛选词。') : '此目录没有可引用的文件。按退格键返回上一级。';
    }
    rows = list;
    active = 0;
    hintEl.textContent = hint;
    hintEl.style.display = hint ? '' : 'none';
    paintRows();
}

async function choose() {
    const item = rows[active];
    if (!item || !inputRef) return;
    const plan = mentionActionFor(item);
    if (!plan) return;
    if (plan.action === 'drill') {
        applyText(plan.text, { withSpace: false });   // 接着往下钻，面板不关
        return;
    }
    if (plan.action === 'attach') {
        closeMention();
        await attachImage(item.path);
        return;
    }
    if (plan.action === 'text') {
        closeMention();
        await insertConversation(item.path);
        return;
    }
    // bulk / path
    applyText(plan.text);
    closeMention();
}

function applyText(insert, opts) {
    const res = insertMention(inputRef.value || '', inputRef.selectionStart, insert, opts);
    inputRef.value = res.text;
    inputRef.selectionStart = inputRef.selectionEnd = res.caret;
    inputRef.dispatchEvent(new Event('input', { bubbles: true }));
    inputRef.focus();
}

async function attachImage(path) {
    try {
        const attach = await import('../src/attach.js');
        await attach.addPendingWorkspaceImage(path);
        toast('success', '图片已添加到待发送消息');
    } catch (e) {
        failToast('添加图片失败。重试或重新选择文件。', e);
    }
}

async function insertConversation(path) {
    try {
        const persist = await import('../src/persist.js');
        const convId = String(path).split('/').pop();
        let conv = await persist.getConversation(convId);
        if (!conv) {
            const m = /^workspaces\/([^/]+)\//.exec(String(path));
            if (m) {
                const ws = await persist.findWorkspaceByName(decodeURIComponent(m[1]));
                if (ws) {
                    // 列表只给元数据了：先确认这条确实在这个工作区，再单独取正文
                    const 在列表里 = (await persist.listConversations(ws.id)).some((c) => c.id === convId);
                    if (在列表里) conv = await persist.getConversation(convId);
                }
            }
        }
        if (!conv) throw new Error('找不到会话：会话可能已被删除，或位于其他工作区');
        applyText(conversationToText(conv));
    } catch (e) {
        toast('error', '读取会话内容失败：' + ((e && e.message) || e));
    }
}

/** 键盘：面板开着时先给面板用。返回 true 表示这个键已经被吃掉了。 */
export function mentionKeydown(e, inputBox) {
    if (!isMentionOpen()) return false;
    const key = e.key;
    if (key === 'Escape') { closeMention(); e.preventDefault(); return true; }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
        if (!rows.length) return false;
        active = (active + (key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        paintRows();
        e.preventDefault();
        return true;
    }
    if (key === 'Enter' || key === 'Tab') {
        // 面板开着时**绝不让回车去发消息**：不然 "@" 打错一个词、刚好没候选，
        // 一回车消息就被提前送出去了。没候选就只把面板收起来。
        e.preventDefault();
        if (busy) return true;
        if (!rows.length) { closeMention(); return true; }
        choose();
        return true;
    }
    return false;
}

/** 挂到输入区。sidebar 建完输入框后调一次。 */
export function mountMentionUi(inputArea, inputBox) {
    inputRef = inputBox;
    ensurePanel(inputArea);
    inputBox.addEventListener('input', () => { refreshPanel(); });
    inputBox.addEventListener('click', () => { if (isMentionOpen()) refreshPanel(); });
    inputBox.addEventListener('blur', () => {
        setTimeout(() => {
            if (!panelEl || !panelEl.matches(':hover')) closeMention();
        }, 150);
    });
    return panelEl;
}
