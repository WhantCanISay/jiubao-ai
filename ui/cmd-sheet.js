// 输入框里的「/」命令上拉栏（t340）。
//
// 需求口径（用户原话）：输入框里敲 `/` 弹出上拉栏，里面能**手动触发上下文压缩**。
//
// 设计取舍：
//  1. **只在"整条输入就是一条命令"时才开**：内容以 `/` 开头、没有空白、光标在末尾。
//     不这么收紧的话，正文里随便一个斜杠（路径、除号、`/help me` 这种句子）都会把面板顶出来。
//  2. **面板挂在 `.ofai-input-area` 里、`bottom:100%`**：输入区本身就是侧栏 flex 列的最后一根，
//     手机端侧栏被 dom.js 钉在 visualViewport 上（top/height 都按 vv 算），所以"贴着输入区上沿"
//     天然等于"贴着键盘上沿" —— 软键盘弹起时不用另算一次位置，跟着父级一起被推上去。
//     另加一层 visualViewport 的 resize/scroll 监听，只用来**限高**（见 syncGeometry）。
//  3. **键盘事件挂在输入区的捕获阶段**：输入框自己的 onkeydown 负责"回车发消息 / @ 面板"，
//     它是在建侧栏时就设好的属性处理器；同为 target 上的监听器按注册顺序跑，
//     我们再往输入框上加就晚了。挂在祖先的捕获阶段一定先跑，而且能在面板开着时把回车吃掉。
//  4. **执行期间只允许一次**：模块级的 `busy`。手动压缩是几十秒到几分钟的活，
//     连点两下会两次改写 convHistory（第二次拿着已经换掉的历史再切一刀）——必须挡住。
//  5. **压缩调用与 DSH 的 `/compact` 对齐**：`force:false` —— 低于阈值也压，但按 RETAIN_RATIO
//     保留最近一段逐字原文。`force:true` 是"撞上上下文超限错误后的自救"，不是手动档该走的路。
//  6. 提示只用现成的：`ui/log.js` 的 `setStatus`（状态栏 #ofai-status）、`failToast`（失败原文可展开）
//     与 `state.js` 的 `toast`。不新造一套气泡。

import { readLiveApiSnapshot, resolveMainApiSnapshot } from '../src/api.js';
import { compactMainHistory, currentContextInfo } from '../src/context-compact.js';
import { migrateStoredPresetSettings, normalizeMainApiPreset } from '../src/env.js';
import { OFAI, toast } from '../src/state.js';
import { addLog, failToast, setStatus } from './log.js';

const MAX_QUERY = 24;      // `/` 后面超过这么多字符就不当命令了（防手滑，也防长正文被截成命令）
const GAP = 8;             // 浮层与输入区之间的缝，和 CSS 里的 margin-bottom 同一个数
const MIN_HEIGHT = 140;    // 再挤也留这么高，否则连一条命令都露不出来
const STATUS_BUSY = '#e6a23c';
const STATUS_OK = '#4CAF50';
const STATUS_WARN = '#d1a05a';
const STATUS_FAIL = '#d9534f';

/**
 * 测试缝：`验上拉栏.mjs` 用它把压缩换成"1 秒返回"的桩，好在不碰真接口的情况下量 UI 时序。
 * 生产路径上它永远是 null（走真正的 compactMainHistory）。只此一个开关，不加别的。
 */
export const CMD_HOOKS = { compact: null };

/** 命令表。第一条就是压缩；以后加命令往这里加，过滤/键盘/执行都不用动。 */
const COMMANDS = [
    {
        id: 'compact',
        name: '压缩',
        keys: ['compact', 'yasuo', '上下文压缩'],
        desc: '把较早的对话压成检查点，保留最近原文',
        run: runCompact,
    },
];

// ── 模块状态（一次 install 一套；面板跟着侧栏重建） ─────────────────────────
let panel = null;
let listEl = null;
let filterEl = null;
let input = null;
let area = null;
let rows = [];             // 当前过滤后的命令
let active = 0;            // 高亮那条
let open = false;
let busy = false;          // 压缩在跑（全局只允许一次）
let docBound = false;

// ── 纯函数：判定 / 过滤 / 文案 ──────────────────────────────────────────────

/** 光标处这段文本是不是一条命令？是就返回 `/` 后面的过滤词（可能是空串），不是返回 null。 */
export function commandQuery(value, caret) {
    const v = String(value == null ? '' : value);
    if (!v.startsWith('/')) return null;
    if (v.length > MAX_QUERY + 1) return null;
    if (/\s/.test(v)) return null;                 // 有空白 = 已经在写正文了
    const at = caret == null ? v.length : Math.max(0, Math.min(caret, v.length));
    if (at !== v.length) return null;              // 光标不在末尾（在中间改字时别弹）
    return v.slice(1);
}

/** 过滤词 → 命令。空词全列；否则按 名字 / id / 别名 做包含匹配（中文前缀 `/压` 也能中）。 */
export function filterCommands(q) {
    const s = String(q == null ? '' : q).toLowerCase();
    if (!s) return COMMANDS.slice();
    return COMMANDS.filter((cmd) => [cmd.name, cmd.id].concat(cmd.keys || [])
        .some((k) => String(k == null ? '' : k).toLowerCase().includes(s)));
}

/** 主对话要用的那份快照。取法照抄 generate.js 的 mainGenerateSnapshot()。 */
function mainSnapshotForCompact() {
    try {
        const s = OFAI.settings || {};
        migrateStoredPresetSettings(s);
        return resolveMainApiSnapshot(normalizeMainApiPreset(s.mainApiPreset));
    } catch (e) {
        addLog('手动压缩：读主对话快照失败，退回实时快照', (e && e.message) || e);
        try { return readLiveApiSnapshot(); } catch { return null; }
    }
}

function historyList() {
    return Array.isArray(OFAI.convHistory) ? OFAI.convHistory : [];
}

/** 和 context-compact.js 里的 isTurnStart 同一条判据（那边没导出，行为必须一致）。 */
function isTurnStart(msg) {
    return !!msg && !msg.draft && msg.role === 'user'
        && msg.kind !== 'subagent_card' && msg.kind !== 'checkpoint' && msg.kind !== 'system_card' && msg.kind !== 'watch_card';
}

function fmtTokens(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    return v.toLocaleString('en-US');
}

/**
 * `compactMainHistory` 返回 null 时"为什么没压"。
 *
 * 它自己只回 null 不回原因（历史 <4 条 / 预算不成立 / 回合起点 <2 / 切点落在 0），
 * 所以这里按同样的顺序**复核一遍**再说话 —— 宁可多说一句人话，也不要把"没反应"丢给用户。
 */
function whyNothing(snapshot) {
    const hist = historyList();
    if (hist.length < 4) return '历史太短（' + hist.length + ' 条，少于 4 条）';
    let info = null;
    try { info = currentContextInfo(snapshot); } catch { /* 拿不到预算就只说别的 */ }
    if (info && info.ok === false) return '预算不成立：' + (info.reason || '窗口装不下一次输出');
    const turns = hist.filter(isTurnStart).length;
    if (turns < 2) return '回合起点不足（只有 ' + turns + ' 个用户回合）';
    const retain = info ? info.retain : 0;
    return '最近这段已经装得下全部历史（保留预算 ' + fmtTokens(retain) + ' token），没有可压的更早段落';
}

// ── 执行：压缩 ────────────────────────────────────────────────────────────

async function runCompact() {
    if (busy) {
        setStatus('上一次压缩还在跑，等它结束再点', STATUS_WARN);
        toast('warning', '上一次压缩还在跑，等它结束再点');
        return { ok: false, reason: 'busy', message: '上一次压缩还在跑，等它结束再点' };
    }
    busy = true;
    paintRows();                                   // 把那条命令标成"进行中"
    const t0 = Date.now();
    setStatus('正在压缩上下文…', STATUS_BUSY);
    addLog('手动压缩：开始', { history: historyList().length, preset: (OFAI.settings || {}).mainApiPreset || '' });
    try {
        const snapshot = mainSnapshotForCompact();
        const fn = typeof CMD_HOOKS.compact === 'function' ? CMD_HOOKS.compact : compactMainHistory;
        // force:false —— 和 DSH 的 /compact 一样：低于阈值也压，但按 RETAIN_RATIO 留一段逐字尾巴。
        const info = await fn({ snapshot, force: false });
        const ms = Date.now() - t0;
        if (!info) {
            const why = whyNothing(snapshot);
            const msg = '压缩没做：' + why;
            setStatus(msg, STATUS_WARN);
            toast('warning', msg);
            addLog('手动压缩：没必要的 / 压不了', { reason: why, history: historyList().length, ms });
            return { ok: false, reason: 'nothing', message: msg };
        }
        // 文案照 DSH 的标记行：报"遮蔽了多少"，不报"删了多少" —— 正文一条都没删，
        // 被压的一段只是**发给模型时**被检查点顶替（随时「展开原文」）。
        const msg = '已压缩：遮蔽 ' + (Number(info.shadowedItems) || 0) + ' 条（约 '
            + fmtTokens(Number(info.shadowedTokens) || 0) + ' token），摘要 '
            + fmtTokens(Number(info.summaryTokens) || 0) + ' token';
        setStatus(msg, STATUS_OK);
        toast('success', msg);
        addLog('手动压缩：完成', { ...info, ms });
        return { ok: true, reason: 'compacted', message: msg, info };
    } catch (e) {
        if (e && e.name === 'AbortError') {
            setStatus('压缩已中止（历史没有改动）', STATUS_WARN);
            addLog('手动压缩：已中止');
            return { ok: false, reason: 'aborted', message: '压缩已中止（历史没有改动）' };
        }
        setStatus('压缩上下文失败：' + ((e && e.message) || e), STATUS_FAIL);
        failToast('压缩上下文失败。可以直接重试，历史没有被改动。', e);
        addLog('手动压缩：抛错', (e && e.message) || e);
        return { ok: false, reason: 'error', message: '压缩上下文失败：' + ((e && e.message) || e) };
    } finally {
        busy = false;
        paintRows();
    }
}

/** 给设置页的「立即压缩一次」按钮复用同一入口、同一把 busy 锁与同一套提示。 */
export async function runCompactNow() {
    return runCompact();
}

// ── 面板 DOM ──────────────────────────────────────────────────────────────

function ensurePanel() {
    if (panel && panel.isConnected) return;
    if (!area) return;
    panel = document.createElement('div');
    panel.className = 'ofai-cmd-sheet';
    panel.id = 'ofai-cmd-sheet';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '命令');
    panel.setAttribute('aria-hidden', 'true');

    const grip = document.createElement('div');
    grip.className = 'ofai-cmd-grip';
    grip.setAttribute('aria-hidden', 'true');

    const head = document.createElement('div');
    head.className = 'ofai-cmd-head';
    const title = document.createElement('span');
    title.className = 'ofai-cmd-title';
    title.textContent = '命令';
    filterEl = document.createElement('span');
    filterEl.className = 'ofai-cmd-filter';
    filterEl.hidden = true;
    head.appendChild(title);
    head.appendChild(filterEl);

    listEl = document.createElement('div');
    listEl.className = 'ofai-cmd-list';
    listEl.id = 'ofai-cmd-list';
    listEl.setAttribute('role', 'listbox');
    listEl.setAttribute('aria-label', '命令列表');

    const foot = document.createElement('div');
    foot.className = 'ofai-cmd-foot';
    foot.textContent = '↑↓ 选择 · Enter 执行 · Esc 收起';

    panel.appendChild(grip);
    panel.appendChild(head);
    panel.appendChild(listEl);
    panel.appendChild(foot);
    area.appendChild(panel);
}

function paintRows() {
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!rows.length) {
        const empty = document.createElement('div');
        empty.className = 'ofai-cmd-empty';
        empty.textContent = '没有匹配「/' + (filterEl && filterEl.dataset.q ? filterEl.dataset.q : '') + '」的命令';
        listEl.appendChild(empty);
        return;
    }
    rows.forEach((cmd, i) => {
        const row = document.createElement('div');
        row.className = 'ofai-cmd-item' + (i === active ? ' active' : '') + (busy && cmd.id === 'compact' ? ' busy' : '');
        row.id = 'ofai-cmd-item-' + cmd.id;
        row.dataset.cmd = cmd.id;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', i === active ? 'true' : 'false');
        const slash = document.createElement('span');
        slash.className = 'ofai-cmd-slash';
        slash.textContent = '/';
        const name = document.createElement('span');
        name.className = 'ofai-cmd-name';
        name.textContent = cmd.name;
        const desc = document.createElement('span');
        desc.className = 'ofai-cmd-desc';
        desc.textContent = busy && cmd.id === 'compact' ? '正在压缩上下文…' : cmd.desc;
        row.appendChild(slash);
        row.appendChild(name);
        row.appendChild(desc);
        // 用 mousedown：pointer 一按下就执行，别让输入框先失焦（手机上失焦会把键盘收掉）
        row.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            active = i;
            exec(cmd);
        });
        row.addEventListener('mouseenter', () => {
            if (active === i) return;
            active = i;
            paintActive();
        });
        listEl.appendChild(row);
    });
    const cur = listEl.children[active];
    // 只滚面板自己，**不要 scrollIntoView**：那会把整个文档滚起来，
    // 而手机端侧栏是按 visualViewport.offsetTop 钉住的（见 mention.js 同一处说明）。
    if (cur && cur.offsetTop != null && listEl.scrollHeight > listEl.clientHeight) {
        const top = cur.offsetTop;
        const bottom = top + cur.offsetHeight;
        if (top < listEl.scrollTop) listEl.scrollTop = top;
        else if (bottom > listEl.scrollTop + listEl.clientHeight) listEl.scrollTop = bottom - listEl.clientHeight;
    }
}

function paintActive() {
    if (!listEl) return;
    Array.prototype.forEach.call(listEl.children, (el, i) => {
        const on = i === active && rows.length > 0;
        el.classList.toggle('active', on);
        if (el.setAttribute) el.setAttribute('aria-selected', on ? 'true' : 'false');
    });
}

/**
 * 限高：只算"输入区顶边 → 可见区顶边"这一段。
 * 手机端侧栏本身钉在 visualViewport 上（dom.js 的 applyMobileSidebarGeometry），
 * 所以键盘弹起 —— vv.height 变小 —— 这次重算会立刻把面板压矮，它不会从上面被挤出去。
 */
function syncGeometry() {
    if (!panel || !open) return;
    if (!area || !area.isConnected) return;
    const vv = window.visualViewport;
    const vvTop = vv ? vv.offsetTop : 0;
    const vvH = vv ? vv.height : window.innerHeight;
    const rect = area.getBoundingClientRect();
    const avail = rect.top - vvTop - GAP;
    const cap = Math.max(MIN_HEIGHT, Math.min(Math.round(avail), Math.round(vvH * 0.72)));
    panel.style.maxHeight = (Number.isFinite(cap) ? cap : MIN_HEIGHT) + 'px';
}

function setOpen(next) {
    if (!panel) return;
    if (open === next) { if (next) syncGeometry(); return; }
    open = next;
    panel.classList.toggle('open', next);
    panel.setAttribute('aria-hidden', next ? 'false' : 'true');
    if (input) input.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (next) syncGeometry();
}

/** 输入框内容变了：要么开/刷新面板，要么收起。 */
function sync() {
    if (!input) return;
    const q = commandQuery(input.value, input.selectionStart);
    if (q == null) { if (open) setOpen(false); return; }
    ensurePanel();
    if (!panel) return;
    const changed = q !== (filterEl.dataset.q || '');
    filterEl.dataset.q = q;
    filterEl.textContent = q ? '/' + q : '';
    filterEl.hidden = !q;
    rows = filterCommands(q);
    if (changed || !open) active = 0;
    if (active >= rows.length) active = 0;
    paintRows();
    setOpen(true);
    syncGeometry();
}

function closeSheet(reason) {
    if (!open) return;
    setOpen(false);
    addLog('命令栏：收起', reason || '');
}

/** 执行一条命令：先清掉输入框里的 `/xxx`、把焦点还回去，再跑（跑之前面板已经收起）。 */
function exec(cmd) {
    if (!cmd) return;
    if (!input) return;
    const before = String(input.value || '');
    input.value = '';
    input.style.height = 'auto';
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch { /* 只为让自动增高/其它监听复位 */ }
    setOpen(false);
    try { input.focus(); } catch { /* 手机端拿不回焦点也不影响执行 */ }
    addLog('命令栏：执行', { cmd: cmd.id, from: before });
    Promise.resolve().then(() => cmd.run());
}

// ── 键盘 / 外部点击 ────────────────────────────────────────────────────────

function onKeyDown(e) {
    if (!open) return;
    if (e.isComposing || e.keyCode === 229) return;      // 中文输入法组字中，方向键/回车不归我们
    const key = e.key;
    if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSheet('esc');
        return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
        if (!rows.length) return;
        active = (active + (key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        paintActive();
        e.preventDefault();
        e.stopPropagation();
        return;
    }
    if (key === 'Enter' || key === 'Tab') {
        // 面板开着时**回车绝不去发消息**：这会儿输入框里只有一条 `/命令`。
        e.preventDefault();
        e.stopPropagation();
        if (!rows.length) { closeSheet('enter-no-match'); return; }
        exec(rows[active]);
    }
}

function onDocClick(e) {
    if (!open) return;
    const t = e.target;
    if (panel && panel.contains(t)) return;
    if (input && (t === input || (input.contains && input.contains(t)))) return;   // 点回输入框不关
    // 点别处（含发送键）一律收起。发送键属于"发消息"，这里顺带就是"发消息自动收起"。
    closeSheet('outside');
}

/**
 * Escape 只能挂在 document 的捕获阶段。
 *
 * 实测（t340 真机）：酒馆自己在 document 捕获阶段就把 Escape stopPropagation 掉了，
 * 输入区那一层的捕获监听根本收不到这个键（Enter/方向键不受影响，照常能到）。
 * stopPropagation 只截断"往子节点去"，不会挡住同一节点上的其它监听 —— 所以挂这里还能拿到，
 * 而且这一层比护盾（侧栏根节点、冒泡阶段）早。不 preventDefault：酒馆那边要接着关它自己的面板。
 */
function onDocKeyDown(e) {
    if (!open) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== 'Escape') return;
    closeSheet('esc');
}

/** 挂到输入框上。sidebar.js 建完输入框（并接进 DOM）后调一次。 */
export function installCommandSheet(inputEl) {
    if (!inputEl) return null;
    input = inputEl;
    area = inputEl.closest ? (inputEl.closest('.ofai-input-area') || inputEl.parentElement) : inputEl.parentElement;
    ensurePanel();
    if (input.dataset.ofaiCmdBound !== '1') {
        input.dataset.ofaiCmdBound = '1';
        input.addEventListener('input', sync);
        input.addEventListener('click', () => { if (open) sync(); });
        input.setAttribute('aria-expanded', 'false');
        input.setAttribute('aria-controls', 'ofai-cmd-sheet');
    }
    // 捕获阶段：一定要排在输入框自己的 onkeydown（回车发送 / @ 面板）之前。
    if (area && area.dataset.ofaiCmdKeys !== '1') {
        area.dataset.ofaiCmdKeys = '1';
        area.addEventListener('keydown', onKeyDown, true);
    }
    if (!docBound) {
        docBound = true;
        // 捕获阶段：护盾（shield.js）在侧栏根上做的是冒泡阶段的 stopPropagation，
        // 冒泡阶段的 document 监听收不到侧栏内部的点击，捕获阶段内外都能收到。
        document.addEventListener('click', onDocClick, true);
        document.addEventListener('keydown', onDocKeyDown, true);
        window.addEventListener('resize', syncGeometry);
        const vv = window.visualViewport;
        if (vv) {
            vv.addEventListener('resize', syncGeometry);
            vv.addEventListener('scroll', syncGeometry);
        }
    }
    return panel;
}

/** 侧栏收起/换会话之类"输入框不该保持命令态"的时机，外部可以直接收面板。 */
export function closeCommandSheet(reason) {
    closeSheet(reason || 'api');
}

export function isCommandSheetOpen() {
    return !!open;
}
