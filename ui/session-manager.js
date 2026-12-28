import {
    clearConversationPreview, createLocalDraft, createWorkspace, deleteConversation,
    deleteWorkspace, getConversation, listConversations, listWorkspaces, renameWorkspace,
    // 勾了「导出工作区文件」的工作区，导出时要把文件一起打包，所以得能列和读
    listWorkspaceFiles, readWorkspaceFile,
    runActive, switchConversation, switchWorkspace,
    // 多选导出：只把选中的几条会话打成一个 .ofai（格式与「导出全部数据」同一套，见 exportSelected）
    OFAI_MAGIC, OFAI_VERSION, downloadText,
} from '../src/persist.js';
// 索引从服务器读（分片：根 → __root__ 片 → 每个工作区一片）。
// 本地 IndexedDB 退成兜底 —— 服务器索引拿不到时才走它，界面不至于变空白。
import { runForConv } from '../src/runs.js';
import { readIndex } from '../src/account-sync.js';
// 「从服务器重取」用：整条覆盖本机，绕开"本机有未上传改动就跳过"那条规矩。
import { forceRefreshEntity } from '../sync/sync.js';
import { OFAI, isPreviewing, toast } from '../src/state.js';
import { $, isMobileLayout, ofaiMainOpen, syncModalToVisualViewport } from './dom.js';
import { heapPressure, lowMemoryMode } from '../src/low-memory.js';
import { iconSvg, iconNode } from './icons.js';
import { recoveredConversationUpdatedAt } from '../src/conversation-meta.js';
import { addLog, failToast } from './log.js';
import { restoreTavernFocusIfDesktop } from './shield.js';
import { getScreenMode, setScreenMode } from './screen-mode.js';
import { 转一圈 } from './spin.js';
// 设置模块随管理器一起预装：触屏在 pointerdown 同步点亮骨架，不把动态 import 放进点击关键路径。
import { primeSettingsVeil, cancelSettingsVeilPrime, showSettings } from './settings.js';
import { isOfaiRouterStarted, isOfaiRouteApplying, pushOfaiOverlay, dismissOfaiOverlay, syncOfaiConversation, resetOfaiToBase } from './hash-router.js';
import { isOwnedGestureTarget } from './gesture-ownership.js';

/**
 * 会话管理器（独立窗口）。
 *
 * 它替掉的是侧栏里那行「工作区 = 一个下拉 + 一个下拉 + 五个小按钮」。那行只能"切换"，
 * 看不见全貌：几条对话、多大、上次什么时候动过、是不是空的，全都不知道，也没法搜索。
 * 这里改成一张清单：左边不用分栏，就一条竖着的树 —— 工作区当分组，会话挂在下面，
 * 右边一列是相对时间。用户原话给的参照就是这套（新会话按钮在最上、下面是「工作区」
 * 分组和它的清单），照着做比另发明一套更省心。
 *
 * 几条硬规矩（和项目别处一致）：
 *   · 一个动作只留一个入口：改名/删除都挂在行的悬停图标上，不再另设按钮排。
 *   · 破坏性动作先列清单：删工作区前告诉里面有几条会话、几个文件。
 *   · 运行中不打断：点别的会话＝只看（预览），并把这事写在界面上；换工作区会被
 *     persist 挡住，那就把原因如实说出来，而不是静默失败。
 *   · 手机端整屏（和设置面板同一套形态），电脑端是一个带遮罩的窗口。
 */
const SM_ID = 'ofai-sm-modal';
let smOpenToken = 0;
let routeCloseSessionManager = null;

/** 统一地址栏路由撤销管理器时只收界面，不再反向写 history。 */
export function closeSessionManagerForRoute() {
    try { routeCloseSessionManager && routeCloseSessionManager(); } catch { /* */ }
}

/* 工作区次序（本机偏好）：一个 id 数组，见 sortWorkspaces() 上面那段说明。 */
const WS_ORDER_KEY = 'ofai.sm.wsOrder.v1';

/* ── 上次读到的快照 ────────────────────────────────────────────────────────
 *
 * 用户的原话：「打开模态窗口……每次都至少要等待半秒到一秒」。那半秒不是画窗口，是**读盘**：
 * `listWorkspaces()` 之后每个工作区都要再读一次会话列表（真机 82 个工作区 = 83 次 IndexedDB
 * 来回），而窗口在这段时间里是 `visibility:hidden` —— 用户看到的就是"点了没反应，过一会儿才出来"。
 *
 * 所以照"响应优先"来：窗口先出来（有快照就直接用快照画，没有就画"正在读取会话…"的占位），
 * 读盘在后台跑，读完再重画一遍。快照 5 分钟保鲜，过期就不用它（免得"刚删的工作区又冒出来"），
 * 但仍然先出窗口、再读盘。
 */
let smSnapshot = null;          // { workspaces, convMap, at }
const SM_SNAPSHOT_TTL = 5 * 60 * 1000;
/* 打开窗口触发的清单刷新有独立冷却：短时间反复开关只复用已画好的清单。 */
const SM_OPEN_REFRESH_COOLDOWN_MS = 30 * 1000;
let smLastOpenRefreshAt = 0;
let smRenderedStamp = 0;   // 当前屏幕上的行对应哪一版 smSnapshot.at；仅缓存命中且仍同版才可零重画复用
/** 诊断/回归探针：只读打开刷新的内置冷却状态，不参与业务判定。 */
export function smOpenRefreshStatus() {
    const now = Date.now();
    return {
        cooldownMs: SM_OPEN_REFRESH_COOLDOWN_MS,
        lastAt: smLastOpenRefreshAt,
        remainingMs: smLastOpenRefreshAt ? Math.max(0, SM_OPEN_REFRESH_COOLDOWN_MS - (now - smLastOpenRefreshAt)) : 0,
        snapshotAgeMs: smSnapshot ? now - smSnapshot.at : -1,
    };
}
/** 纯决策（不碰DOM）：有同版成品才复用；没有成品/成品过期/冷却到点才读索引。 */
export function smOpenRefreshPlan({ hasSnapshot = false, warmRendered = false, snapshotAt = 0, renderedStamp = 0,
    lastAt = 0, now = Date.now(), ttlMs = SM_SNAPSHOT_TTL, cooldownMs = SM_OPEN_REFRESH_COOLDOWN_MS } = {}) {
    const reuse = !!(hasSnapshot && warmRendered && now - snapshotAt < ttlMs);
    const remainingMs = lastAt ? Math.max(0, cooldownMs - (now - lastAt)) : 0;
    const renderedOutdated = reuse && renderedStamp !== snapshotAt;
    return {
        reuse, remainingMs, renderedOutdated,
        refresh: !reuse || renderedOutdated || remainingMs === 0,
        nextLastAt: (!reuse || renderedOutdated || remainingMs === 0) ? now : lastAt,
    };
}
/**
 * 索引根目录（约 22 KB，里面是 150 多个分片的摘要）的内存缓存时长。
 * 这一层缓存是"刷新页面第二次打开变成零请求"的关键：根没变就不用重读分片。
 * 不能设太长 —— 另一台设备刚改了名字，超过这个时长才看得到。
 */
const SM_INDEX_ROOT_TTL = 60 * 1000;

/** 清单只需要这几个字段：会话正文在这里就丢掉，不给内存和快照留负担。 */
/**
 * 管理器关掉之后，"底下"该记成哪一屏。
 *
 * 管理器是盖在整页上面的一层，它开着的时候底下可能是对话流、文件页、也可能是预览页
 * （用户是在文件页上划出管理器的）。写死 'chat' 会让记账和屏幕对不上：
 * 明明停在预览页，记账却说对话流，之后每一条手势的判据都跟着歪。
 *
 * 直接读翻页容器的位移（一屏 = 100vw），不 import file-drawer ——
 * 那是 UI 层互相引用，而这条只需要一个数。
 */
function 记账回底下那一屏() {
    let page = 0;
    try {
        const pager = document.getElementById('ofai-pager');
        const t = pager ? getComputedStyle(pager).transform : '';
        const m = /matrix\(([^)]+)\)/.exec(t || '');
        const tx = m ? Math.abs(parseFloat(m[1].split(',')[4])) : 0;
        page = Math.round(tx / (window.innerWidth || 1));
    } catch { page = 0; }
    setScreenMode(page >= 2 ? 'preview' : (page === 1 ? 'files' : 'chat'));
}
function convMetaOf(c) {
    if (!c) return c;
    return { id: c.id, workspaceId: c.workspaceId, title: c.title, updatedAt: recoveredConversationUpdatedAt(c) };
}

/**
 * 会话管理器开着时，「重画一版清单」这个动作。没开着就是 null。
 * 为什么要这个出口：会话名可能被别处改掉（conv-title.js 的自动命名、或者另一台设备同步过来），
 * 那时候清单已经画在屏幕上了，光改库不重画，用户看到的是旧名字。
 */
let smRepaint = null;
let smTitlePatcher = null;

/* 标题已写回、但服务端分片可能还停在旧摘要（250ms 推送防抖 + 发布耗时）的短期覆盖。
 * 管理器以服务端索引为优先，单靠立刻重读只会把旧标题再画回来；这里让本机刚写的名字先落地，
 * 之后任何一次 loadAll / 展开分片 / 重开快照都以它为准。服务端追到同标题同时间或更新版本才撤覆盖。 */
const convTitleOverrides = new Map();

function applyStoredTitleOverrides(rows) {
    if (!Array.isArray(rows) || !convTitleOverrides.size) return rows;
    return rows.map((row) => {
        if (!row || row.id == null) return row;
        const id = String(row.id);
        const ov = convTitleOverrides.get(id);
        if (!ov) return row;
        const at = Number(row.updatedAt) || 0;
        const title = String(row.title || '');
        if (at > ov.updatedAt) {
            // 远端已经有更新的正式版本（例如另一端随后人工改名），让更新的赢。
            if (title !== ov.title) convTitleOverrides.delete(id);
            return row;
        }
        if (at >= ov.updatedAt && title === ov.title) {
            convTitleOverrides.delete(id);
            return row;
        }
        return { ...row, title: ov.title, updatedAt: Math.max(at, ov.updatedAt) };
    });
}

function patchSnapshotTitle(id, title, updatedAt) {
    if (!smSnapshot || !(smSnapshot.convMap instanceof Map)) return;
    let changed = false;
    const next = new Map(smSnapshot.convMap);
    for (const [wsId, rows] of next) {
        if (!Array.isArray(rows)) continue;
        let hit = false;
        const patched = rows.map((row) => {
            if (!row || String(row.id) !== id) return row;
            hit = true;
            return { ...row, title, updatedAt: Math.max(Number(row.updatedAt) || 0, updatedAt) };
        });
        if (hit) { next.set(wsId, patched); changed = true; }
    }
    // 保留原 at：只是修正内容，不把五分钟保鲜期重新续一遍。
    if (changed) smSnapshot = { ...smSnapshot, convMap: next, at: Date.now() };
}

/**
 * 标题事务成功后的同步补丁（自动回退、自动模型名、人工改名都走这里）。
 * - 管理器关着：直接改 smSnapshot，下次打开先看到的就已是真标题；
 * - 管理器开着：只改 convMap 里对应那一行并重画一次，不再立即用旧服务端缓存把它盖回去。
 */
export function noteConversationTitleChanged(patch) {
    if (!patch || patch.id == null) return false;
    const id = String(patch.id), title = String(patch.title == null ? '' : patch.title);
    if (!id || !title) return false;
    const updatedAt = Number(patch.updatedAt) || Date.now();
    const prev = convTitleOverrides.get(id);
    if (!prev || updatedAt >= prev.updatedAt) convTitleOverrides.set(id, { title, updatedAt });
    patchSnapshotTitle(id, title, updatedAt);
    if (typeof smTitlePatcher === 'function') return smTitlePatcher(id) !== false;
    return true;
}

/** 清单开着就重画一版；没开就什么都不做。可以随便叫，不抛错。 */
export function refreshConvListIfOpen() {
    if (typeof smRepaint === 'function') smRepaint();
}

/**
 * 账号同步（每 5 秒轮询）把远端改动应用下来之后，刷新清单。
 *
 * 为什么不直接走上面的 smRepaint：那个用 `loadAll()`（带 60 秒根索引缓存）——
 * 远端刚推上来的工作区/会话会命不中。这里要 `fresh: true` 重新比一次 ETag。
 *
 * 两件事必须保住，否则正在看的人会被刷毛：
 *   · **展开/收起**状态：不然一有远端改动整棵树就被折回去；
 *   · 原来摊开过的组要把它们那一片索引重新读一遍，新会话才出现在屏幕上。
 */
let smLiveRefresh = null;
let smLiveWired = false;
function wireLiveRefresh() {
    if (smLiveWired || typeof document === 'undefined') return;
    smLiveWired = true;
    document.addEventListener('ofai-account-applied', () => {
        if (typeof smLiveRefresh !== 'function') return;
        try { smLiveRefresh(); } catch { /* 刷新失败不影响同步本身 */ }
    });
}

/**
 * 预热：页面空下来的时候先把清单读进快照，这样**第一次**点开也是"立刻就有内容"。
 * 不打乱任何顺序，也不占启动路径的时间；读失败就当没预热过（打开时照常读一遍）。
 */
export function primeSessionManagerCache() {
    if (smSnapshot && (Date.now() - smSnapshot.at) < SM_SNAPSHOT_TTL) return;
    const run = async () => {
        try {
            // 低内存设备（手机）：这一趟是"为了点开快点"，纯锦上添花。
            // 电脑上并发读所有工作区没事；手机上并发开几十个游标 + 每次都要碰 IndexedDB，
            // 正是"加载完就崩"最不该再叠加的一份负担。所以：内存吃紧直接不预热，
            // 低内存设备改成**串行 + 只预热前若干个**，剩下的等用户真点开时现读。
            const 低内存 = lowMemoryMode();
            if (heapPressure()) { trace('prime:skip-heap'); return; }
            const list = await listWorkspaces();
            const workspaces = (list || []).slice();
            const 上限 = 低内存 ? 6 : workspaces.length;
            const rows = [];
            for (const w of workspaces.slice(0, 上限)) {
                if (!w || !w.id) { rows.push([w && w.id, []]); continue; }
                try {
                    // eslint-disable-next-line no-await-in-loop
                    const convs = await listConversations(w.id);
                    rows.push([w.id, (Array.isArray(convs) ? convs : []).map(convMetaOf)]);
                } catch { rows.push([w.id, []]); }
                if (低内存) {
                    // 串行时也给主线程留缝隙，别让一次预热带走整屏
                    // eslint-disable-next-line no-await-in-loop
                    await new Promise((r) => { setTimeout(r, 30); });
                }
            }
            smSnapshot = { workspaces, convMap: new Map(rows), at: Date.now(), partial: 低内存 && workspaces.length > 上限 };
            trace('prime:ok', { ws: rows.length, partial: !!(低内存 && workspaces.length > 上限) });
        } catch { /* 预热失败不影响打开 */ }
    };
    if (!lowMemoryMode() && typeof requestIdleCallback === 'function') requestIdleCallback(() => { run(); }, { timeout: 4000 });
    else setTimeout(run, lowMemoryMode() ? 6000 : 1500);
}

/* ── 崩塌痕迹 ──────────────────────────────────────────────────────────────
 *
 * 用户那边点开就崩，性能录制都来不及存盘（渲染进程一死，录制缓冲区跟着没）。
 * 所以每走一步先往 localStorage 记一条 —— 它是同步写、崩溃也不丢，重新打开页面就能读出
 * "上一次停在哪个阶段"。诊断完可以调 clearSmTrace() 清掉。
 */
const TRACE_KEY = 'ofai_sm_trace';

function trace(stage, extra) {
    try {
        const arr = JSON.parse(localStorage.getItem(TRACE_KEY) || '[]');
        arr.push(Object.assign({ t: Date.now(), stage }, extra || {}));
        while (arr.length > 80) arr.shift();
        localStorage.setItem(TRACE_KEY, JSON.stringify(arr));
    } catch { /* 存不下不影响打开 */ }
}

/** 读出上次（及更早）留下的阶段痕迹。 */
export function readSmTrace() {
    try { return JSON.parse(localStorage.getItem(TRACE_KEY) || '[]'); } catch { return []; }
}

/** 清掉痕迹。 */
export function clearSmTrace() {
    try { localStorage.removeItem(TRACE_KEY); } catch { /* ignore */ }
}

/* ── 虚拟化 ────────────────────────────────────────────────────────────────
 *
 * 会话清单可能上万条：全铺出来 DOM 就是几十万节点（实测 32,001 条 = 54 万节点、
 * 一次同步卡 5 秒，内存紧的机器直接把渲染进程干掉，崩之前什么都来不及记）。
 *
 * 所以只渲染视口附近那几十行：把「工作区头 + 会话行」摊平成一维条目表，
 * 按两种行高等比例累加成前缀位置，滚动时把窗口里的行换掉。DOM 数与总量无关。
 * 行高在运行时量（桌面/手机、字号不同都不一样），不写死。
 */
const OVERSCAN = 8;

/* ── 小工具 ─────────────────────────────────────────────────────────────── */

function relTime(at) {
    const ms = Number(at) || 0;
    if (!ms) return '';
    const diff = Date.now() - ms;
    if (diff < 0) return '刚刚';
    const min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    const hour = Math.floor(min / 60);
    if (hour < 24) return hour + ' 小时前';
    const day = Math.floor(hour / 24);
    if (day < 30) return day + ' 天前';
    const mon = Math.floor(day / 30);
    if (mon < 12) return mon + ' 个月前';
    return Math.floor(mon / 12) + ' 年前';
}

function iconBtn(name, label, onClick, extraClass) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ofai-sm-ibtn' + (extraClass ? ' ' + extraClass : '');
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = iconSvg(name, 16);
    b.onclick = (e) => { e.stopPropagation(); onClick(e); };
    return b;
}

/** 问一句话（改名这类轻操作）。用项目自己的确认框样式做输入，不弹系统 prompt。 */
function askText({ title, label, value, placeholder, onOk }) {
    const mask = document.createElement('div');
    mask.className = 'ofai-confirm-modal';
    mask.style.zIndex = '2147483380';
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box ofai-sm-askbox';
    const h = document.createElement('div');
    h.className = 'ofai-sm-asktitle';
    h.textContent = title;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ofai-sm-askinput';
    input.value = value || '';
    input.placeholder = placeholder || label || '';
    input.setAttribute('aria-label', label || title);
    const foot = document.createElement('div');
    foot.className = 'ofai-sm-askfoot';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ofai-sm-askbtn';
    cancel.textContent = '取消';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'ofai-sm-askbtn ofai-sm-askok';
    ok.textContent = '确定';
    const close = () => { mask.remove(); document.removeEventListener('keydown', onKey, true); };
    const submit = () => {
        const v = input.value.trim();
        if (!v) { input.focus(); return; }
        close();
        onOk(v);
    };
    const onKey = (e) => {
        if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
        if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); submit(); }
    };
    ok.onclick = submit;
    cancel.onclick = close;
    mask.onclick = (e) => { if (e.target === mask) close(); };
    foot.append(cancel, ok);
    box.append(h, input, foot);
    mask.appendChild(box);
    document.body.appendChild(mask);
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { input.focus(); input.select(); }, 30);
}

/** 破坏性动作的确认：把"里面有什么"列出来，再让确认。 */
function askDanger({ title, lines, okText, onOk }) {
    const mask = document.createElement('div');
    mask.className = 'ofai-confirm-modal';
    mask.style.zIndex = '2147483380';
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box ofai-sm-askbox';
    const h = document.createElement('div');
    h.className = 'ofai-sm-asktitle';
    h.textContent = title;
    const ul = document.createElement('div');
    ul.className = 'ofai-sm-asklines';
    (lines || []).forEach((t) => {
        const p = document.createElement('div');
        p.className = 'ofai-sm-askline';
        p.textContent = t;
        ul.appendChild(p);
    });
    const foot = document.createElement('div');
    foot.className = 'ofai-sm-askfoot';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ofai-sm-askbtn';
    cancel.textContent = '取消';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'ofai-sm-askbtn ofai-sm-askdanger';
    ok.textContent = okText || '删除';
    const close = () => { mask.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    ok.onclick = () => { close(); onOk(); };
    cancel.onclick = close;
    mask.onclick = (e) => { if (e.target === mask) close(); };
    foot.append(cancel, ok);
    box.append(h, ul, foot);
    mask.appendChild(box);
    document.body.appendChild(mask);
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => ok.focus(), 30);
}

/** 切完之后：侧栏、对话区、以及管理器自己都要重画。 */
async function afterSwitch() {
    const { refreshSidebarSession } = await import('./sidebar.js');
    try { refreshSidebarSession(); } catch { /* 侧栏没开也不影响 */ }
}

/** 行尾的二级菜单（改名 / 删除）。浮层挂 body，避免被列表的滚动裁掉。 */
let smMenuEl = null;
let smMenuOff = null;

function closeRowMenu() {
    if (smMenuEl) smMenuEl.remove();
    smMenuEl = null;
    if (smMenuOff) { document.removeEventListener('mousedown', smMenuOff, true); smMenuOff = null; }
}

/**
 * items: [{ text, danger, onClick }]
 * 菜单贴着触发按钮的下沿/上沿展开；靠近窗口底部时向上翻，别跑出屏幕。
 */
function openRowMenu(anchor, items) {
    closeRowMenu();
    const menu = document.createElement('div');
    menu.className = 'ofai-sm-menu';
    items.forEach((it) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ofai-sm-menu-item' + (it.danger ? ' ofai-sm-menu-danger' : '')
            + (it.disabled ? ' ofai-sm-menu-off' : '');
        /* 每项前面带一颗图标（调用方给 it.icon）。只有文字时几项长得一模一样，
         * 得逐行读才知道哪行是删除；有了图标，形状先到位，"红色 + 垃圾桶 = 删除"就不用读了。
         * 没给图标的项也占一个同宽的空格子 —— 不然菜单里的文字会左右错开一格。 */
        const ico = document.createElement('span');
        ico.className = 'ofai-sm-menu-ico' + (it.flip ? ' ofai-sm-menu-ico-flip' : '');
        if (it.icon) ico.append(iconNode(it.icon, 14));
        b.append(ico);
        const lbl = document.createElement('span');
        lbl.className = 'ofai-sm-menu-label';
        lbl.textContent = it.text;
        b.append(lbl);
        if (it.disabled) {
            /* 置灰而不是隐藏：菜单项忽有忽无，用户会以为点错了。
             * 灰着还留在原位，一眼就知道"到头了"。 */
            b.disabled = true;
            b.setAttribute('aria-disabled', 'true');
            b.title = it.hint || '';
        } else {
            b.onclick = (e) => {
                e.stopPropagation();
                closeRowMenu();
                it.onClick();
            };
        }
        menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    const mr = menu.getBoundingClientRect();
    const gap = 4;
    let top = r.bottom + gap;
    if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - gap);
    let left = r.right - mr.width;
    left = Math.max(8, Math.min(left, window.innerWidth - mr.width - 8));
    menu.style.top = Math.round(top) + 'px';
    menu.style.left = Math.round(left) + 'px';
    smMenuEl = menu;
    // 点别处就收（capture：连行自己的点击一起拦住）
    smMenuOff = (ev) => { if (!menu.contains(ev.target)) closeRowMenu(); };
    setTimeout(() => document.addEventListener('mousedown', smMenuOff, true), 0);
}

/* ── 管理器本体 ─────────────────────────────────────────────────────────── */

/**
 * 灰条骨架。条数按视口高度算，让"骨架 → 真内容"这一步的高度尽量对得上。
 *
 * 早先固定 5 条，而真清单第一屏有 25 行 —— 替换那一瞬间高度差出一大截，
 * 视觉上就是猛地一跳。这里按行高估一下就够，不需要精确（多一条少一条看不出）。
 */
function buildSkeletonShell() {
    const shell = document.createElement('div');
    shell.className = 'ofai-sm-skeleton';
    const viewH = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 700;
    const rowH = 44;                                   // 与会话行高同量级
    const n = Math.max(5, Math.min(24, Math.round((viewH * 0.62) / rowH)));
    for (let i = 0; i < n; i++) {
        const bar = document.createElement('div');
        bar.className = 'ofai-sm-skeleton-row';
        bar.style.width = (58 + ((i * 13) % 34)) + '%';
        shell.appendChild(bar);
    }
    return shell;
}

/**
 * ── 唯一的窗口 ──────────────────────────────────────────────────────────────
 *
 * ⚠️ 这里**只有一份 DOM**，从头到尾不换。
 *
 * 早先的做法是「壳子 + 真窗口」两个：点开先把壳子亮出来（骨架），下一帧再建一份完整的
 * 真窗口，建好把壳子摘掉。用户的原话是「骨架伪加载和实际显示内容的窗口是两个窗口，
 * 这很奇怪，没必要这样」—— 这句话是对的。两份 DOM 要逐像素对齐才能不闪，
 * 对齐的每一处（标题栏高度、图标按钮宽度、底栏两个按钮、列表 paddingTop）都是一次人工校准，
 * 加一个功能就要重新校一遍，而且永远校不完。
 *
 * 现在：**窗口的框架是常驻的**（`primeSessionWindow()` 在启动空闲时装好，藏在 body 里），
 * 点开只是加一个 class 让它可见；列表区里该显示什么由当前状态决定 ——
 * 没数据就放骨架，有数据就铺真行。骨架和内容在**同一个 list 容器里来回换**，
 * 不存在"两份窗口对齐"这件事。
 *
 * 流式加载也随之成立：框架（标题、搜索、底栏）是本地现成的，列表分行追加，
 * 不必等整份清单读完才让窗口出现。
 */
let openedByDrag = false;   // 这一次是手势推开的还是点按钮打开的（决定要不要再滑入一遍）
let currentCloseFn = null;  // 当前这一轮打开时的关闭函数（手势左滑划走要用）
let sessWin = null;      // { modal, panel, subhead, subLabel, subTools,
                         //   searchWrap, searchInput, searchClear, searchBtn, refreshBtn, sortBtn, addWsBtn,
                         //   selBtn, selAllBtn, selNoneBtn, selExitBtn, selExportBtn, selDelBtn,
//   list, listWrap, stick, stickBtn, spacer, win, foot, footStatus, settingsBtn }
                         // （顶栏的 head / title / closeBtn 已随"移除整个顶栏"一起删掉）
let sessWinRefs = null;

function buildSessionWindow() {
    /* 同一 id 只能有一个。以前每次打开都新建一份、旧的留在 DOM 里（隐藏但那不再是唯一），
     * 于是 `document.getElementById('ofai-sm-modal')` 可能拿到**隐藏的旧那份**：
     * 测试台的点击矩阵就点到过它 —— 点了没反应，看起来像按钮坏了（实测：两套弹层同时在 DOM）。
     * 先清掉同名旧节点再建，保证 id 唯一。 */
    const 旧弹层 = document.getElementById(SM_ID);
    if (旧弹层 && 旧弹层 !== undefined) {
        try { 旧弹层.remove(); } catch { /* 摘不掉就留着，至少不阻断新建 */ }
    }
    const modal = document.createElement('div');
    modal.className = 'ofai-sm-modal';
    modal.id = SM_ID;
    modal.setAttribute('aria-hidden', 'true');

    const panel = document.createElement('div');
    panel.className = 'ofai-sm-panel';
    panel.tabIndex = -1;

    /* 顶栏整条去掉（用户要求）：标题、副标题、「关闭」按钮一起删。
     * 关窗不靠那颗按钮：点遮罩、Esc、往左划都还能关（见 closeModal 的几条入口）；
     * 少一条 50px 的横条，列表能多露两行，窗口本身也更像一个"抽屉"而不是对话框。 */

    /* 分组标题：工作区 + 图标条（平常四颗：搜索 / 刷新 / 排序 / 新建工作区 + 多选入口；
     * 多选模式下换成另外三颗：全选 / 全不选 / 退出） */
    const subhead = document.createElement('div');
    subhead.className = 'ofai-sm-sub';
    const subLabel = document.createElement('div');
    subLabel.className = 'ofai-sm-sub-label';
    subLabel.textContent = '工作区';
    const subTools = document.createElement('div');
    subTools.className = 'ofai-sm-sub-tools';

    const searchWrap = document.createElement('div');
    searchWrap.className = 'ofai-sm-search';
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'ofai-sm-search-input';
    searchInput.placeholder = '搜索会话名或工作区名';
    searchInput.setAttribute('aria-label', '搜索会话或工作区');
    const searchClear = document.createElement('button');
    searchClear.type = 'button';
    searchClear.className = 'ofai-sm-search-clear';
    searchClear.textContent = '清空';
    searchWrap.append(searchInput, searchClear);

    const searchBtn = iconBtn('search', '搜索', () => {});
    /* 刷新：紧挨着搜索（用户指定的位置）。它做的是"重新去服务器读一遍索引"，
     * 和搜索框旁边的「清空」不是一回事 —— 那个只清关键词。 */
    const refreshBtn = iconBtn('refresh-cw', '重新读取会话列表', () => {});
    const sortBtn = iconBtn('arrow-down-up', '按最近活跃排序', () => {});
    const addWsBtn = iconBtn('plus', '新建工作区', () => {});
    /* 多选：进去之后下面那三颗顶上（全选 / 全不选 / 退出），这一颗自己让位。
     * 全部是图标按钮 —— 顶栏这一行只有 24px 高，塞文字会把搜索挤成一条缝。 */
    const selBtn = iconBtn('square', '多选会话（批量导出或删除）', () => {});
    // 只选会话、不选工作区：工作区一选中就是"连组带文件删掉"，不该被"全选"这一颗顺带做掉。
    // 还没展开的组里有哪些会话本机并不知道（那一片索引没读），所以这里只算已经读到的。
    const selAllBtn = iconBtn('check', '全选会话（当前读到的；整组要勾组前面的方块）', () => {});
    const selNoneBtn = iconBtn('minus', '全不选（连工作区和"带文件"一起清掉）', () => {});
    const selExitBtn = iconBtn('x', '退出多选', () => {});
    selAllBtn.hidden = true;
    selNoneBtn.hidden = true;
    selExitBtn.hidden = true;
    subTools.append(searchBtn, refreshBtn, sortBtn, addWsBtn, selBtn, selAllBtn, selNoneBtn, selExitBtn);
    subhead.append(subLabel, subTools);

    const list = document.createElement('div');
    list.className = 'ofai-sm-list';
    // 虚拟化的两层：spacer 撑出总高度让滚动条正常，win 里只放视口附近的那几十行
    const spacer = document.createElement('div');
    spacer.className = 'ofai-sm-spacer';
    const win = document.createElement('div');
    win.className = 'ofai-sm-win';
    list.append(spacer, win);

    /* 粘滞头（sticky header）。
     *
     * 为什么不给真行写 `position: sticky`：行在虚拟化窗口里，`win` 自己带 transform
     * （每帧改写），sticky 的定位会跟着那个矩阵走，滚到一半就错位；而且窗口重画时
     * 行是**新建的**，粘着的那个 DOM 会跟着一起消失，看起来是一闪。
     * 所以做成**另一层**：`.ofai-sm-listwrap` 相对定位，`list` 照旧滚动，
     * 上面盖一条只会改文字的头，滚到哪一组就显示哪一组。
     *
     * 它不是装饰：点它可以收起/展开当前这一组（和真组头同一个开关）。 */
    const listWrap = document.createElement('div');
    listWrap.className = 'ofai-sm-listwrap';
    const stick = document.createElement('div');
    stick.className = 'ofai-sm-stick';
    stick.setAttribute('aria-hidden', 'true');
    const stickBtn = document.createElement('button');
    stickBtn.type = 'button';
    stickBtn.className = 'ofai-sm-stick-btn';
    stick.appendChild(stickBtn);
    listWrap.append(list, stick);

    const foot = document.createElement('div');
    foot.className = 'ofai-sm-foot';
    const footStatus = document.createElement('span');
    footStatus.className = 'ofai-sm-foot-status';
    /* 「设置」在这里**只为手机端留着**（`.ofai-only-mobile`，电脑端被 CSS 藏掉）。
     *
     * 来龙去脉：它最早在顶栏；后来被搬到这个窗口最下面（用户口径「设置按钮放在会话管理器
     * 最下面」）；再后来用户要电脑端把它搬回顶栏去 —— 于是变成现在这样：
     *   · 电脑端：主内容区顶栏那颗齿轮（`#ofai-header-settings`，见 ui/sidebar.js）
     *   · 手机端：仍然是这里 —— 手机顶栏只有"列表 / 手柄 / 文件"三颗，塞不下第四颗
     * 两边不会同时出现，所以"只有一个入口"这条没有破。
     *
     * 打开时先把管理器收掉 —— 两个整屏窗口叠在一起没法用；
     * 但**不关**，留个回跳的口子：设置页里按返回就是这里。 */
    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'ofai-sm-foot-btn ofai-only-mobile';
    settingsBtn.textContent = '设置';
    settingsBtn.title = '打开酒保设置';
    /* 多选模式下的底栏：导出所选 / 删除所选。同样是图标，不写字 ——
     * 底栏本来就窄（手机上还要和状态文字抢），写「导出所选会话」会把状态挤没。 */
    const selExportBtn = iconBtn('download', '导出所选会话', () => {}, 'ofai-sm-foot-ibtn');
    const selDelBtn = iconBtn('trash-2', '删除所选会话', () => {}, 'ofai-sm-foot-ibtn');
    selExportBtn.hidden = true;
    selDelBtn.hidden = true;
    // 整份导出/导入是低频操作，已经收进「设置 → 存储与备份 → 备份与维护」；这里底栏不再放它们。
    foot.append(footStatus, settingsBtn, selExportBtn, selDelBtn);

    panel.append(subhead, searchWrap, listWrap, foot);
    modal.appendChild(panel);

    return {
        modal, panel, subhead, subLabel, subTools,
        searchWrap, searchInput, searchClear, searchBtn, refreshBtn, sortBtn, addWsBtn,
        selBtn, selAllBtn, selNoneBtn, selExitBtn, selExportBtn, selDelBtn,
        list, listWrap, stick, stickBtn, spacer, win, foot, footStatus, settingsBtn,
    };
}

/** 启动空闲时把窗口装好（也可以等到第一次点开时现建，只是那一帧会慢几毫秒）。 */
export function primeSessionWindow() {
    if (sessWin && sessWin.isConnected) return sessWin;
    if (!sessWinRefs) sessWinRefs = buildSessionWindow();
    sessWin = sessWinRefs.modal;
    // 重新挂上去：热重载、别的代码把它从 body 里摘掉之后，参照还在但节点已经不在文档里，
    // 这时候量出来的宽高全是 0，手势和动效都会算到荒唐的值。一次判断，几微秒。
    if (!sessWin.isConnected) document.body.appendChild(sessWin);
    sessWin.classList.toggle('ofai-sm-mobile', isMobileLayout());
    return sessWin;
}

/** 拿到窗口的元素引用（没建过就先建）。打开流程全靠这一份。 */
function ensureSessionWindow() {
    primeSessionWindow();
    return sessWinRefs;
}

/** 兼容旧名字（index.js 里还在调 primeSessionVeil）。 */
export function primeSessionVeil() { return primeSessionWindow(); }

/**
 * 这个窗口现在是不是**开着**（用户能看见它、能点它）。
 *
 * `ofai-sm-offstage` 是"滑回屏幕外但没收手"的姿态：DOM 上还挂着 `.on`（为了不触发
 * 遮罩叠化），但逻辑上等于关着 —— 手势得能再把它拉出来。不区分这两者，
 * 轻划一下吸回去之后手势入口就死了，怎么划都打不开。
 */
function sessionWindowOpen() {
    if (!sessWin || !sessWin.isConnected) return false;
    if (!sessWin.classList.contains('on')) return false;
    return !sessWin.classList.contains('ofai-sm-offstage');
}

/* ── 打开动效 ────────────────────────────────────────────────────────────────
 * 电脑端：**叠化**。只做遮罩层的不透明度过渡（写在 styles.css 的
 *         .ofai-sm-modal / .ofai-sm-modal.on 上），面板本身一格都不位移。
 *         位移会让一屏的行整体糊一下，而叠化只是"从背景里浮出来"，
 *         读字的时候眼睛不用重新找位置 —— 用户要的是这个。
 * 手机端：从左侧推进来。点按钮那一路匀速滑到位；手势那一路是**跟手**的
 *         （见 installSwipeToOpenManager，拖动期间 transition: none）。
 */
/** 当前这段滑入动画（Web Animations 对象）。关窗 / 重开时要能取消上一段。 */
/**
 * 遮罩最浓的浓度。
 * **必须是模块级**：animateOpen 在模块作用域，installSwipeToOpenManager 里的同名 const
 * 它够不着 —— 之前就是因为引用了那个局部常量抛 ReferenceError，被 animateOpen 的
 * try/catch 静默吞掉，结果是窗口正常滑进来、遮罩却一直是 0（页面一点没压暗）。
 * 手势那边也用这一个，两处浓度天然同源。
 */
const VEIL_MAX = 0.55;

let openAnim = null;

function animateOpen(modal, panel, fromDrag) {
    try {
        if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        if (!isMobileLayout()) return;   // 电脑端：CSS 那层 opacity 过渡就是全部，这里不碰面板
        // 手势推开的那一路：面板和遮罩都已经被手指带到位置上了，这里不能再动一遍。
        // 再动一遍就是从 0 先跳回 -100% 再滑回来，屏幕上会往回抽一下 —— 手感上就是卡了一下。
        if (fromDrag) return;
        /* ── 为什么用 Web Animations 而不是 CSS transition ────────────────────
         *
         * 这条路上 CSS transition 一直不稳，试过三种写法都不行：
         *   ① 设初值 + void offsetWidth + 单 rAF 启动 → 冷启动时 -335 → -53 一帧跳 282px
         *   ② 把 paint 从动画帧里挪走之后 → 干脆 -335 → 0，完全没有动画
         *   ③ 改成双 rAF 等起始状态真的画出去 → -335 → -322 → 0，还是跳
         *
         * 根因是 CSS transition 需要「先提交起始值、再改终值」两个独立的时间点，
         * 而这条路上前后都塞满了同步工作（建骨架、量行高、读索引），
         * 浏览器随时可能把两次写合并，或者主线程一忙就把 240ms 走完。
         *
         * element.animate() 一次声明「从 A 到 B」，浏览器自己负责采样，
         * 元素被提升成合成层后连主线程忙都不影响。这条路才是确定的。
         */
        panel.style.transition = 'none';
        panel.style.transform = 'translateX(-100%)';
        modal.style.setProperty('--ofai-sm-veil', '0');
        if (typeof panel.animate === 'function') {
            const anim = panel.animate(
                [{ transform: 'translateX(-100%)' }, { transform: 'translateX(0px)' }],
                { duration: 240, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'both' },
            );
            openAnim = anim;
            /* 遮罩不走 WAAPI。
             * 理论上可以给 --ofai-sm-veil 做关键帧动画，但自定义属性动画各家浏览器支持得
             * 参差不齐，落到不支持的那边就整段失效 —— 窗口推进来了、页面却一直是亮的，
             * 比"黑得突然"更难看。交给 CSS 那条 180ms 的 background-color 过渡更稳：
             * 写一个终值，浏览器自己从当前色算到目标色。 */
            modal.style.setProperty('--ofai-sm-veil', String(VEIL_MAX));
            const settleAnim = () => {
                if (openAnim !== anim) return;      // 已经被下一轮顶掉
                // 顺序要紧：先把 inline 改成终值，再撤动画 —— 两边都是终值，不跳。
                panel.style.transition = '';
                panel.style.transform = '';
                panel.style.willChange = '';
                try { anim.cancel(); } catch { }
                openAnim = null;
            };
            anim.onfinish = settleAnim;
        } else {
            // 老浏览器兜底：退回 rAF 那一套（写法同 float-btn 的拖拽收尾）
            void panel.offsetWidth;
            requestAnimationFrame(() => {
                panel.style.transition = 'transform 240ms cubic-bezier(0.32, 0.72, 0, 1)';
                panel.style.transform = '';
                modal.style.setProperty('--ofai-sm-veil', String(VEIL_MAX));
                setTimeout(() => { panel.style.transition = ''; }, 300);
            });
        }
    } catch { /* 动效失败不影响打开 */ }
}

/**
 * 等滑入动画跑完。没有动画的场合（电脑端 / 减少动效 / 手势推开）立即返回。
 *
 * 为什么需要等：读索引、量行高、第一次铺清单这一串是同步的，全压在这 240ms 里，
 * 动画就会被啃掉。**刷新后第一次打开最明显** —— 那一次所有东西都是冷的：
 * 索引要下载 33KB 再解析，行高要现场量，酒馆页面样式又重，一次 reflow 就是几十毫秒。
 * 等它跑完再干重活，滑入才是完整的一段。
 */
function waitOpenAnimation(viaDrag) {
    if (viaDrag) return Promise.resolve();
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return Promise.resolve();
    if (!isMobileLayout()) return Promise.resolve();
    const anim = openAnim;
    if (anim && anim.finished && typeof anim.finished.then === 'function') {
        // finished 在动画被 cancel 时会 reject，这里一律当作"结束了"
        return Promise.race([
            anim.finished.then(() => { }, () => { }),
            new Promise((r) => setTimeout(r, 400)),
        ]);
    }
    return new Promise((r) => setTimeout(r, 280));
}

/** 等"这一帧真的画出去"再继续：rAF 在绘制前跑，所以退一层 setTimeout 才落到绘制之后。 */
function afterPaint() {
    return new Promise((resolve) => {
        if (typeof requestAnimationFrame !== 'function') { setTimeout(resolve, 16); return; }
        requestAnimationFrame(() => setTimeout(resolve, 0));
    });
}


export async function openSessionManager(opts = {}) {
    if (opts.fromRoute !== true && isOfaiRouterStarted() && !isOfaiRouteApplying()) {
        pushOfaiOverlay('sessions', null, { claim: true });
    }
    // 诊断用：谁在调、调了几次。
    // 这一层的问题（"窗口刚推进来又自己缩回去"）从界面上根本看不出来 ——
    // 表现像卡顿，实情是同一个手势被处理了四遍，四次打开互相把对方顶掉。
    // 只看界面文案永远查不到这里，所以留一份调用记录。
    if (typeof window !== 'undefined') {
        window.__smOpenCount = (window.__smOpenCount || 0) + 1;
        const stacks = (window.__smOpenStacks = window.__smOpenStacks || []);
        if (stacks.length < 12) {
            stacks.push(String(new Error().stack || '').split(String.fromCharCode(10)).slice(1, 5).join(' | '));
        }
    }
    // 打开清单之前先把"服务端有、本机没有"的工作区补成占位记录：
    // 否则换浏览器/新设备上会出现"工作区列表少一半、会话点不到"（实测 138 → 9）。
    // 只写目录项、不取正文，几毫秒的事；失败也不拦着打开清单。
    // ⚠️ **不要 await**：这一步以前要读 57 个分片（实测 7.2 秒），把它放在打开之前
    // 等于"点管理器 → 等七秒"。现在只读一次根清单、在后台补，界面立刻用本机数据画出来。
    try {
        import('../sync/apply.js').then((_ap) => {
            if (_ap && typeof _ap.ensureRemoteWorkspaceRecords === 'function') {
                _ap.ensureRemoteWorkspaceRecords({ blocking: false }).catch(() => {});
            }
        }).catch(() => {});
    } catch { /* 补不上就按现状列 */ }
    const prev = readSmTrace();
    const last = prev[prev.length - 1];
    // 上一次没走到 ready 就断了：把"最后一步"记进日志，崩溃后重开一眼能看到死在哪
    if (last && last.stage !== 'open:ready' && last.stage !== 'open:filled' && last.stage !== 'open:closed') {
        addLog('会话管理器上次未能打开，最后一步是「' + last.stage + '」',
            JSON.stringify(prev.slice(-6).map((x) => x.stage + (x.ms !== undefined ? '(' + x.ms + 'ms)' : ''))));
    }
    wireLiveRefresh();
    trace('open:start', { snap: smSnapshot ? (Date.now() - smSnapshot.at) : -1 });
    const t0 = Date.now();
    const myToken = ++smOpenToken;

    // ① 这一帧：只让常驻窗口可见。第一次/冷启动才用骨架；已经画过真行就原样复用。
    //    注意这里读的是**上一轮真实留在屏幕上的 DOM**，不是只有快照变量：快照更新过但窗口没走完绘制时仍须重建。
    const W = ensureSessionWindow();
    const { modal, panel, subhead, subLabel, subTools,
        searchWrap, searchInput, searchClear, searchBtn, refreshBtn, sortBtn, addWsBtn,
        selBtn, selAllBtn, selNoneBtn, selExitBtn, selExportBtn, selDelBtn,
        list, listWrap, stick, stickBtn, spacer, win, foot, footStatus, settingsBtn } = W;
    modal.setAttribute('aria-hidden', 'false');
    // 上一次是"轻划一下吸回屏外"收的场：现在还挂在屏外，把那个姿态撤掉。
    // 撤 offstage 只是逻辑上的事，位置由 animateOpen 负责（它从 -100% 滑到位）。
    modal.classList.remove('ofai-sm-offstage');
    /* 上次是从这里点「设置」走的：窗口被藏起来了（见底部那颗按钮的回调），
     * 现在要它回来，先把"藏起来"那条撤掉。 */
    modal.classList.remove('ofai-sm-behind');
    modal.classList.add('on');
    /* 记账：现在这一屏是会话管理器。文件页读同一个变量，所以管理器开着时
     * 往左划只会关管理器，不会顺带把文件页翻开。 */
    setScreenMode('manager');
    syncModalToVisualViewport(modal);
    /* 常驻窗口里已经画过真清单时保留它、滚动位置与垫片高度：重开同一窗口不是清空再加载。
     * 只有真正冷打开（还没画过/只剩骨架/快照已过5分钟）才换成骨架。 */
    const snapNow = smSnapshot && (Date.now() - smSnapshot.at) < SM_SNAPSHOT_TTL ? smSnapshot : null;
    const warmRendered = !!(snapNow && win.childElementCount > 0 && !win.querySelector('.ofai-sm-skeleton'));
    if (!warmRendered) {
        win.textContent = '';
        spacer.style.height = '0px';
        win.style.transform = 'translateY(0px)';
        win.appendChild(buildSkeletonShell());
        footStatus.textContent = '正在读取索引…';
    }
    // 遮罩浓度归位：上一次可能是拖到一半收回去的，变量还停在 0.12 之类的位置。
    modal.style.setProperty('--ofai-sm-veil', '0.55');
    const viaDrag = openedByDrag;
    openedByDrag = false;
    /* 这里**不**启动滑入动画（原来就在这一行）。
     * 原因：从这一行到下面 await waitOpenAnimation 之间还有几百行同步代码
     * （trace、closeModal 定义、一整批事件绑定、快照处理…）。它们全挤在
     * "设初值"和"下一帧启动过渡"之间，真机上足够把开头好几帧吃掉 ——
     * 实测冷启动的逐帧轨迹是 -335 → -308 → -53 → -38…
     * 开头那一段直接被跳过，看起来就是"窗口先蹦出来一截再滑"。
     * 所以动画挪到真正要等它的地方去启动，中间不留任何同步代码。 */
    trace('open:shown', { ms: Date.now() - t0 });
    let closed = false;
    /* 别处（conv-title.js 的自动命名、人工改名）改完会话名之后，叫一声就让这份清单跟着变。
     * 挂着的时候管理器没开，函数是 null —— 叫它什么都不会发生。 */
    smRepaint = () => {
        if (closed) return;
        try {
            paint();
            void loadAll().then(() => { if (!closed) paint(); }).catch(() => { /* 读不到就保持现状 */ });
        } catch { /* 重画失败不影响改名本身 */ }
    };
    smTitlePatcher = (id) => {
        if (closed) return false;
        let hit = false;
        const want = String(id || '');
        for (const [wsId, rows] of convMap) {
            if (!Array.isArray(rows)) continue;
            const i = rows.findIndex((row) => row && String(row.id) === want);
            if (i < 0) continue;
            const ov = convTitleOverrides.get(want);
            if (!ov) continue;
            rows[i] = { ...rows[i], title: ov.title, updatedAt: Math.max(Number(rows[i].updatedAt) || 0, ov.updatedAt) };
            // 写回原数组的引用，维持 convMap 其它读侧不变；新对象避免改到外层仍持有的旧快照行。
            convMap.set(wsId, rows);
            hit = true;
        }
        if (hit && !loading) {
            try { paint(); } catch { /* 重画失败不影响已落库标题 */ }
        }
        return hit;
    };
    /* 远端（另一台设备）有新改动被应用下来：重新读一遍索引、保住展开状态、重画。 */
    smLiveRefresh = async () => {
        if (closed) return;
        // 诊断：跑了几次、卡在哪一步、读到了几个工作区、有没有重画（globalThis 上是给测试台看的）。
        const 诊断 = { runs: ((globalThis.__smLive && globalThis.__smLive.runs) || 0) + 1, at: Date.now(), phase: 'start' };
        try { globalThis.__smLive = 诊断; } catch { /* 诊断不影响刷新 */ }
        try {
            const sig = () => JSON.stringify(workspaces.map((w) => [w && w.id, w && w.name, w && w.convCount]))
                + '|' + JSON.stringify([...convMap.entries()].map(([k, v]) => [k, (v || []).map((c) => [c && c.id, c && c.title, c && c.updatedAt])]));
            const before = sig();
            const keepCollapsed = new Set(collapsed);
            const wasPresent = new Set(workspaces.map((w) => String((w && w.id) || '')));
            const loadedIds = new Set();
            for (const w of workspaces) {
                if (w && w.id && !unloaded.has(String(w.id))) loadedIds.add(String(w.id));
            }
            await loadAll({ fresh: true });
            诊断.phase = 'loaded';
            诊断.ws = workspaces.length;
            诊断.changed = sig() !== before;
            if (closed) return;
            collapsed.clear();
            const cur = String(OFAI.currentWorkspaceId || '');
            for (const w of workspaces) {
                const id = String((w && w.id) || '');
                if (!id) continue;
                // 原来收着 → 继续收着；原来摊开 → 继续摊开；远端新出现的 → 默认收起（和 loadAll 一致）。
                if (id !== cur && (keepCollapsed.has(id) || !wasPresent.has(id))) collapsed.add(id);
            }
            const toLoad = [];
            for (const w of workspaces) {
                const id = String((w && w.id) || '');
                if (!id) continue;
                if (!collapsed.has(id) && loadedIds.has(id) && unloaded.has(id)) toLoad.push(id);
            }
            await Promise.all(toLoad.map((id) => loadWorkspaceShard(id, workspaces).catch(() => false)));
            if (!closed && sig() !== before) { paint(); 诊断.phase = 'painted'; 诊断.painted = true; }
            else if (!closed) 诊断.phase = 'unchanged';
        } catch (e) {
            诊断.phase = 'error';
            诊断.err = String((e && e.message) || e);
        }
    };

    const closeModal = (reason = 'user') => {
        if (closed) return;
        if (reason === 'user' && isOfaiRouterStarted() && !isOfaiRouteApplying() && dismissOfaiOverlay('sessions')) return;
        if (routeCloseSessionManager && reason === 'route') routeCloseSessionManager = null;
        closed = true;
        smRepaint = null;
        smTitlePatcher = null;
        smLiveRefresh = null;
        currentCloseFn = null;
        /* 记账：立刻回到"底下那一屏"。不是写死对话流 —— 管理器也可能是在
         * 文件页 / 预览页上划出来的，那时候底下就不是对话流了。
         * 写在**最开头**而不是等 240ms 收缩动画走完 ——
         * 用户手指一松就已经认为管理器关了，这期间他可能立刻往左划开文件页。
         * 等动画再记的话那一下会被判成"管理器还开着"而吃掉，用起来就是"划了没反应"。 */
        记账回底下那一屏();
        // 正常关掉也算"这一轮走完了"：不然下次打开会误报"上次没走完"
        // （读完盘、画完之前就关，是用户的正常操作，不是崩）。
        trace('open:closed', { ms: Date.now() - t0 });
        const tC = performance.now();
        closeRowMenu();

        /* ── 关的方式按设备分 ────────────────────────────────────────────────
         * 电脑端：遮罩叠化（用户第一轮要求的就是这个，窗口在屏幕中间，淡出最自然）。
         * 手机端：**直接缩回左边**，和推进来是同一方向的同一件事。
         *         原来手机端也是叠化 —— 一个从左边推进来的抽屉，关的时候原地淡掉，
         *         方向对不上，看着像"凭空蒸发"。用户的原话是「改成直接缩回去」。
         * 两边都不做"先滑出去再淡出"那种两段动画（那正是上一轮"闪一下"的来源）。 */
        const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
        const slideOut = isMobileLayout() && !reduce;

        if (slideOut) {
            const w = Math.round(panel.getBoundingClientRect().width) || 320;
            // 摘掉跟手标记，让遮罩的 background 过渡重新生效 —— 那层黑才会淡掉而不是硬切
            modal.classList.remove('ofai-sm-live');
            panel.style.transition = 'transform 240ms cubic-bezier(0.32, 0.72, 0, 1)';
            panel.style.transform = 'translateX(-' + w + 'px)';
            // 遮罩跟着窗口一起退：窗口退到屏外，黑也 180ms 淡到没有
            modal.style.setProperty('--ofai-sm-veil', '0');
            setTimeout(() => {
                /* ── 收尾这一帧不能再放第二段动画 ─────────────────────────────────
                 * 原来这里写的是：先 clear transform，再 remove('on')。
                 * 清 transform = 把窗口**从屏外一帧拉回屏幕正中间**，
                 * 紧接着 remove('on') 又启动 CSS 的 150ms 叠化。
                 * 实测采样（每 12ms 一帧）：
                 *   242ms  位置 -335（已滑出去）
                 *   267ms  位置    0  ← 凭空回到中间
                 *   280ms  位置    0  不透明 0.95  ← 开始淡出
                 *   455ms  位置    0  不透明 0     ← 淡完
                 * 用户看到的就是「先正常滑回去了，然后突然又出现，接着叠化消失」。
                 *
                 * 第一次尝试是写 `transition:'none'` + 下一帧恢复，**没管用**：
                 * 同一帧里写 none 又写回 ''，浏览器只看到最终值，none 根本没结算。
                 * 所以这里改成直接断定终态 —— 不可见就是不可见，不经过任何过渡：
                 * 三条内联样式一起写上（transition / opacity / visibility），
                 * 再用 void offsetWidth 逼浏览器立刻结算，然后下一帧把内联样式交还给 CSS。
                 * 此刻窗口已经在屏外，这一帧里发生什么都不在用户视野里。 */
                modal.style.transition = 'none';
                modal.style.opacity = '0';
                modal.style.visibility = 'hidden';
                modal.classList.remove('on');
                modal.classList.remove('ofai-sm-offstage');
                modal.setAttribute('aria-hidden', 'true');
                void modal.offsetWidth;            // 逼一次布局结算，上面三行必须真的生效
                panel.style.transition = '';
                panel.style.transform = '';
                panel.style.opacity = '';
                modal.style.setProperty('--ofai-sm-veil', '0');
                requestAnimationFrame(() => {
                    // 交还给 CSS：清掉内联的三项，此后由 .ofai-sm-modal / .on 决定
                    modal.style.transition = '';
                    modal.style.opacity = '';
                    modal.style.visibility = '';
                    restoreTavernFocusIfDesktop();
                });
            }, 245);
        } else {
            // 电脑端：一次 class 切换，靠 CSS 的 opacity 过渡淡出；位置本来就在 0，清掉不会位移
            modal.classList.remove('on');
            modal.classList.remove('ofai-sm-offstage');
            modal.setAttribute('aria-hidden', 'true');
            // 变量也归零：手势可能在桌面上把它写到过中途值，
            // 留着的话下次打开第一帧就是半黑的（CSS 那边虽然已经不显示，但状态要干净）
            modal.style.setProperty('--ofai-sm-veil', '0');
            panel.style.transition = '';
            panel.style.transform = '';
            panel.style.opacity = '';
            requestAnimationFrame(() => {
                restoreTavernFocusIfDesktop();
            });
        }
        trace('close:sync', { ms: +(performance.now() - tC).toFixed(1) });
    };
    routeCloseSessionManager = () => closeModal('route');
    // 手势那边要能在没有闭包引用的地方关窗（打开状态下左滑划走）
    currentCloseFn = closeModal;
    /* ── 事件绑定 ────────────────────────────────────────────────────────────
     * 窗口是常驻的，所以这些 onclick 每次打开都重新绑一次。
     * 用 onclick = 而不是 addEventListener：赋值是**替换**，不会越积越多；
     * 而闭包里的 paint / sortMode / loadAll 每次打开都是新的，必须重绑。 */
    /* 刷新：转一圈（和文件页那颗同一套动画）+ 震一下，然后强制重读索引。
     * `fresh: true` 让 readIndex 跳过 TTL 缓存 —— 不这么做，"刷新"在 30 秒内
     * 拿到的还是同一份缓存，点了跟没点一样。 */
    refreshBtn.onclick = () => {
        smLastOpenRefreshAt = Date.now();   // 人工明确刷新后，紧跟着重开窗口也不必再读一遍
        转一圈(refreshBtn.querySelector('svg') || refreshBtn);
        void loadAll({ fresh: true }).then(() => { if (!closed) paint(); }).catch(() => { /* 读失败：界面维持原样 */ });
    };
    searchClear.onclick = () => { searchInput.value = ''; searchInput.dispatchEvent(new Event('input')); searchInput.focus(); };
    let sortMode = 'recent';   // recent | name
    searchBtn.onclick = () => {
        const on = searchWrap.classList.toggle('ofai-sm-search-on');
        if (on) setTimeout(() => searchInput.focus(), 20);
        else { searchInput.value = ''; paint(); }
    };
    sortBtn.onclick = () => {
        sortMode = sortMode === 'recent' ? 'name' : 'recent';
        sortBtn.title = sortMode === 'recent' ? '当前按名称排序，点击切换为按最近活跃排序' : '按名字排（点一下换成按最近活跃）';
        sortBtn.setAttribute('aria-label', sortBtn.title);
        paint();
    };
    addWsBtn.onclick = () => {
        askText({
            title: '新建工作区',
            label: '工作区名称',
            onOk: async (name) => {
                try {
                    const ws = await createWorkspace(name);
                    await switchWorkspace(ws.id);
                    await afterSwitch();
                    /* 建完要**立刻**看得见：新建的工作区还没进服务器索引，这时的 `workspaces`
                     * 是打开管理器时读来的那份旧清单，光 paint() 只会照旧画一遍（用户反馈：
                     * 建完工作区列表不动，像没建成）。先把它补进本地清单，整份索引后台再读
                     * 一遍补细节（和改名 / 删除那条路同一个写法）。 */
                    if (!workspaces.some((w) => w && w.id === ws.id)) {
                        workspaces = workspaces.concat([{
                            id: ws.id,
                            name: ws.name,
                            updatedAt: ws.updatedAt || Date.now(),
                            convCount: null,
                        }]);
                        const cs = await listConversations(ws.id).catch(() => []);
                        convMap.set(ws.id, (Array.isArray(cs) ? cs : []).map(convMetaOf));
                        unloaded.delete(ws.id);
                    }
                    paint();
                    void loadAll().then(() => { if (!closed) paint(); }).catch(() => {});
                } catch (e) {
                    failToast('创建工作区失败。检查名称是否重复、存储空间是否充足。', e);
                }
            },
        });
    };
    /* ── 多选模式 ────────────────────────────────────────────────────────────
     * 顶栏那颗方块把窗口切成选择态：顶栏换成 全选 / 全不选 / 退出，
     * 每条会话左边出现勾选块，底栏换成 导出所选 / 删除所选。**全是图标，一个字的按钮都没有。**
     *
     * 状态放在这个闭包里（不是模块级）：窗口是常驻的，但每次打开都会重跑一遍这个函数 ——
     * 放模块级就会出现"上次选的还亮着"。
     *
     * 勾选之后**不整表重画**：`paint()` 会把几十行重建成新节点，滚动位置和悬停都会跳一下。
     * 这里只改那一行的类、那颗方块，再改底栏那行字 —— 一次点击只动三个节点。
     */
    let selMode = false;
    /** 选中的会话 id。 */
    const selIds = new Set();
    /** 选中的工作区 id：勾工作区 = 把它和它下面所有会话一起选上。 */
    const selWsIds = new Set();
    /**
     * 勾了「导出时带上文件」的工作区。
     *
     * 为什么和"选中"分开：选中（要导出/要删）和"文件也要一起打包"是两件事 ——
     * 工作区里的文件可能是几十兆的附件，想导出会话的人未必想把它们塞进去。
     * 但也不做成第二颗方块（一颗行首、一颗行尾，看着像两个不相干的开关）：
     * 行尾一颗回形针，亮着 = 带文件，灰着 = 只带会话。
     */
    const selFileWs = new Set();

    /** 某个工作区眼下的会话 id（索引那一片还没读时可能不完整，调用方自己判断）。 */
    function convIdsOf(wsId) {
        return (convMap.get(String(wsId)) || []).filter(Boolean).map((c) => c.id);
    }

    function findConvMeta(id) {
        for (const ws of workspaces) {
            const hit = (convMap.get(ws.id) || []).find((c) => c && c.id === id);
            if (hit) return { cv: hit, ws };
        }
        return null;
    }

    /** 底栏那行字 + 两颗按钮的提示/可用态。只改文字和属性，不碰列表。 */
    function paintSelFoot() {
        if (!selMode) return;
        const n = selIds.size;
        const nWs = selWsIds.size;
        const nF = selFileWs.size;
        /* 「全选」按的是**搜索结果**，含还没展开的组 —— 于是会出现"屏幕上 26 行、却写着已选 101 条"。
         * 那不是错，但必须说清楚，否则用户会以为选中了看不见的东西（而它确实选中了）。 */
        let shown = 0;
        for (const ws of workspaces) {
            for (const cv of (convMap.get(ws.id) || [])) {
                if (cv && matches(ws, cv)) shown += 1;
            }
        }
        const 未展开 = n > shown;
        if (n || nWs) {
            footStatus.textContent = '已选 ' + n + ' 条会话'
                + (nWs ? ' · ' + nWs + ' 个工作区' : '')
                + (nF ? ' · 带文件 ' + nF + ' 个' : '')
                + (未展开 ? '（含未展开的工作区）' : '');
        } else {
            /* 空状态那句提示：手机底栏只有两百多 px，长句子会被省略号咬掉半句
         * （「（顶部：✓ 全选 / − 全不选 / ✕ 退出）」正好是最先被咬掉的部分）。
         * 顶栏那三颗按钮自己带 title 提示，这里只留最短的一句。 */
        footStatus.textContent = '点方块勾选会话或工作区';
        }
        const 合计 = n + nWs;
        const 说明 = nWs ? (n + ' 条会话 + ' + nWs + ' 个工作区') : (n + ' 条会话');
        const et = 合计 ? '导出所选：' + 说明 + (nF ? '（含 ' + nF + ' 个带文件的工作区）' : '') : '还没选，先勾几条';
        const dt = 合计 ? '删除所选：' + 说明 : '还没选，先勾几条';
        selExportBtn.title = et;
        selExportBtn.setAttribute('aria-label', et);
        selDelBtn.title = dt;
        selDelBtn.setAttribute('aria-label', dt);
        selExportBtn.disabled = !合计;
        selDelBtn.disabled = !合计;
    }

    /** 切换一行的勾选状态（只动这一行）。 */
    function toggleSel(id, rowEl) {
        if (selIds.has(id)) selIds.delete(id); else selIds.add(id);
        const on = selIds.has(id);
        if (rowEl) {
            rowEl.classList.toggle('ofai-sm-sel-on', on);
            paintBox(rowEl.querySelector('.ofai-sm-check'), on);
        }
        // 这一条所属工作区的方块要跟着变（全选中/选了一部分/一条没选）
        const hit = findConvMeta(id);
        if (hit) paintWsBox(String(hit.ws.id));
        paintSelFoot();
    }

    /**
     * 把一颗方块画成 on/off（**空着就是没选**，不再往小方框里画一颗小正方形）。
     *
     * 第一版里没选时画的是 `square` 图标，方块里套方块，看着像两层控件。
     */
    function paintBox(box, on, partial) {
        if (!box) return;
        box.classList.toggle('ofai-sm-check-on', !!on);
        box.classList.toggle('ofai-sm-check-part', !!partial && !on);
        box.setAttribute('aria-checked', on ? 'true' : (partial ? 'mixed' : 'false'));
        box.textContent = '';
        if (on) box.append(iconNode('check', 14));
        else if (partial) box.append(iconNode('minus', 14));
    }

    /** 重画某个工作区行首那颗方块：全选中 ✓ / 选了一部分 − / 一条没选 空。 */
    function paintWsBox(wsId) {
        const id = String(wsId);
        // 不用选择器拼 id（id 里可能带引号之类的字符），直接比 dataset
        let row = null;
        for (const r of win.querySelectorAll('.ofai-sm-ws')) {
            if (r.dataset.wsId === id) { row = r; break; }
        }
        if (!row) return;
        const box = row.querySelector('.ofai-sm-check');
        if (!box) return;
        const ids = convIdsOf(id);
        const picked = ids.filter((cvId) => selIds.has(cvId)).length;
        const all = ids.length > 0 && picked === ids.length;
        const on = selWsIds.has(id) || all;
        paintBox(box, on, picked > 0 && !all);
        row.classList.toggle('ofai-sm-sel-on', on);
    }

    /** 勾/取消一整个工作区：连同它下面的会话一起。索引还没读时先把那一片读回来。 */
    async function toggleWsSel(ws) {
        const id = String(ws.id);
        if (selWsIds.has(id)) {
            selWsIds.delete(id);
            selFileWs.delete(id);
            for (const cvId of convIdsOf(id)) selIds.delete(cvId);
            paint();
            paintSelFoot();
            return;
        }
        selWsIds.add(id);
        if (unloaded.has(id)) {
            // 还没展开过的组：这会儿本机根本不知道里面有哪些会话，先读那一片再勾
            footStatus.textContent = '正在读取「' + (ws.name || '工作区') + '」的会话…';
            await loadWorkspaceShard(id, workspaces).catch(() => false);
        }
        for (const cvId of convIdsOf(id)) selIds.add(cvId);
        paint();
        paintSelFoot();
    }

    /** 清空三种选择（会话 / 工作区 / 带文件）。 */
    function clearSel() {
        selIds.clear();
        selWsIds.clear();
        selFileWs.clear();
    }

    /** 进出多选模式：换顶栏/底栏的按钮，然后整表重画一次（行里的勾选块是 convRow 现画的）。 */
    function setSelMode(on) {
        selMode = !!on;
        if (!selMode) clearSel();
        for (const b of [searchBtn, refreshBtn, sortBtn, addWsBtn, selBtn]) b.hidden = selMode;
        for (const b of [selAllBtn, selNoneBtn, selExitBtn]) b.hidden = !selMode;
        for (const b of [settingsBtn]) b.hidden = selMode;
        for (const b of [selExportBtn, selDelBtn]) b.hidden = !selMode;
        panel.classList.toggle('ofai-sm-selmode', selMode);
        /* 底栏也要知道自己在多选里：手机上的底栏是竖排（状态一行、按钮一行），
         * 多选时那行字短、按钮只有两颗，挤回一行更好看，也省下一整行高度。 */
        foot.classList.toggle('ofai-sm-foot-sel', selMode);
        paint();
        paintSelFoot();
    }

    selBtn.onclick = () => setSelMode(true);
    selExitBtn.onclick = () => setSelMode(false);
    selNoneBtn.onclick = () => { clearSel(); paint(); };
    selAllBtn.onclick = () => {
        /* 只认**当前搜索结果**：搜索框里有关键词时，"全选"选中被筛出来的那些。
         * 顺手把没展开的组也算进去 —— 否则"全选"会静默跳过收起的组，用户以为选全了。
         *
         * ⚠️ 只选会话，**不顺带选工作区**：工作区一选中，删除就是连组带文件一起端掉，
         *    那是"全选"这颗按钮不该有的杀伤力。工作区想吃进来必须自己勾。 */
        for (const ws of sortWorkspaces(workspaces)) {
            for (const cv of (convMap.get(ws.id) || [])) {
                if (!cv) continue;
                if (matches(ws, cv)) selIds.add(cv.id);
            }
        }
        paint();
    };

    /** 把一张图（Blob）编成 base64。分块拼，别用 `String.fromCharCode(...bytes)`：
     *  几兆的附件那样展开会把调用栈撑爆（和 exportWorkspaceBlob 里同一个坑）。 */
    async function blobToBase64(blob) {
        const buf = new Uint8Array(await blob.arrayBuffer());
        let s = '';
        const CH = 0x8000;
        for (let i = 0; i < buf.length; i += CH) {
            s += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
        }
        return btoa(s);
    }

    /** 收集勾了「带文件」的那些工作区的文件，塞进导出包。 */
    async function collectSelFiles() {
        const files = [];
        const 已有 = new Set();
        let 跳过 = 0;
        let 重名 = 0;
        for (const wsId of selFileWs) {
            let metas = [];
            try { metas = await listWorkspaceFiles(wsId); } catch { metas = []; }
            for (const m of metas) {
                const p = String((m && m.path) || '');
                if (!p) continue;
                /* 多个工作区的文件挤进同一个包里，同名路径会互相盖掉。
                 * 不静默覆盖：第一份留下，后面的跳过并计数，最后在 toast 里说明。 */
                if (已有.has(p)) { 重名 += 1; continue; }
                let rec = null;
                try { rec = await readWorkspaceFile(wsId, p); } catch { rec = null; }
                if (!rec) { 跳过 += 1; continue; }
                const item = { path: rec.path || p, mime: rec.mime || '', size: rec.size || 0 };
                if (typeof rec.text === 'string') item.text = rec.text;
                else if (rec.blob) {
                    try { item.base64 = await blobToBase64(rec.blob); } catch { 跳过 += 1; continue; }
                } else continue;
                已有.add(item.path);
                files.push(item);
            }
        }
        return { files, 跳过, 重名 };
    }

    /* 导出所选：和「导出全部数据」同一个文件格式（magic / version / kind=workspace），
     * 只是 conversations 只放选中的那几条；勾了回形针的工作区，文件也一起打进去。
     * workspace **不带 id** —— 导入侧看到没有 id 就新建一个工作区，不会覆盖本机任何一个已有工作区
     * （那是最容易误伤别人的一步）。 */
    selExportBtn.onclick = () => {
        const ids = Array.from(selIds);
        const 带文件 = Array.from(selFileWs);
        if (!ids.length && !带文件.length) return;
        void (async () => {
            const rows = [];
            let 跳过 = 0;
            for (const id of ids) {
                try {
                    const rec = await getConversation(id);
                    if (!rec) { 跳过 += 1; continue; }
                    rows.push({ title: rec.title || '未命名会话', session: rec.session || {} });
                } catch { 跳过 += 1; }
            }
            if (带文件.length) footStatus.textContent = '正在打包 ' + 带文件.length + ' 个工作区的文件…';
            const f = await collectSelFiles();
            if (!rows.length && !f.files.length) {
                toast('error', '选中的内容一条都读不出来，没有导出任何东西');
                paintSelFoot();
                return;
            }
            const pack = {
                magic: OFAI_MAGIC,
                version: OFAI_VERSION,
                kind: 'workspace',
                workspace: {
                    id: '',
                    name: '所选 ' + rows.length + ' 条会话' + (selWsIds.size ? ' / ' + selWsIds.size + ' 个工作区' : ''),
                },
                conversations: rows,
                files: f.files,
            };
            // 文件名用**本机日期**（toISOString 是 UTC，晚上八点之后会写成"昨天"）
            const d = new Date();
            const 日期 = d.getFullYear() + '-'
                + String(d.getMonth() + 1).padStart(2, '0') + '-'
                + String(d.getDate()).padStart(2, '0');
            const 名 = 'outfield-ai-selected-' + rows.length + '条-'
                + (f.files.length ? f.files.length + '文件-' : '') + 日期 + '.ofai';
            downloadText(JSON.stringify(pack), 名);
            const 尾巴 = [];
            if (跳过) 尾巴.push(跳过 + ' 条会话读不出来，跳过了');
            if (f.跳过) 尾巴.push(f.跳过 + ' 个文件读不出来，跳过了');
            if (f.重名) 尾巴.push(f.重名 + ' 个文件与前面重名，用第一份');
            toast('success', '已导出 ' + rows.length + ' 条会话'
                + (f.files.length ? ' + ' + f.files.length + ' 个文件' : '')
                + (尾巴.length ? '（' + 尾巴.join('；') + '）' : ''));
            paintSelFoot();
        })();
    };

    selDelBtn.onclick = () => {
        const ids = Array.from(selIds);
        const wsIds = Array.from(selWsIds);
        if (!ids.length && !wsIds.length) return;
        /* 工作区里的会话会跟着工作区一起没：从"要单独删的会话"里摘掉，
         * 免得确认框把同一条会话数两遍。 */
        const 会陪葬 = new Set();
        for (const wsId of wsIds) for (const cvId of convIdsOf(wsId)) 会陪葬.add(cvId);
        const 单独删 = ids.filter((id) => !会陪葬.has(id));
        const 列出Ws = wsIds.slice(0, 6).map((id) => {
            const ws = workspaces.find((w) => w && String(w.id) === id);
            const n = convIdsOf(id).length;
            return '· 工作区「' + String((ws && ws.name) || id).slice(0, 16) + '」'
                + (n ? '—— 连同 ' + n + ' 条会话和里面的文件' : '—— 连同里面的文件和会话');
        });
        const 列出 = 单独删.slice(0, 8).map((id) => {
            const m = findConvMeta(id);
            return '· ' + String(m ? (m.cv.title || '未命名会话') : id).slice(0, 20);
        });
        const 标题 = [
            wsIds.length ? wsIds.length + ' 个工作区' : '',
            (单独删.length || 会陪葬.size) ? (单独删.length + 会陪葬.size) + ' 条会话' : '',
        ].filter(Boolean).join(' + ');
        askDanger({
            title: '删除所选 ' + 标题,
            lines: [
                wsIds.length ? '工作区会连同里面所有会话和文件一起删掉：' : null,
                ...列出Ws,
                wsIds.length > 6 ? '· …其余 ' + (wsIds.length - 6) + ' 个工作区' : null,
                单独删.length ? '另外这些会话：' : null,
                ...列出,
                单独删.length > 8 ? '· …其余 ' + (单独删.length - 8) + ' 条' : null,
                '和酒馆账号同步的话，删除也会同步过去。',
            ].filter(Boolean),
            okText: '删除',
            onOk: async () => {
                let 失败 = 0;
                // 先删零散会话，再删工作区（工作区会把自己的会话一并带走）
                for (const id of 单独删) {
                    try {
                        await deleteConversation(id);
                        if (isPreviewing() && OFAI.viewConversation.id === id) clearConversationPreview();
                    } catch { 失败 += 1; }
                }
                const 当前会话被删 = 单独删.includes(OFAI.currentConversationId) || 会陪葬.has(OFAI.currentConversationId);
                for (const wsId of wsIds) {
                    try { await deleteWorkspace(wsId); } catch { 失败 += 1; }
                }
                /* 当前工作区被删掉的话，脚底下这块地抽走了：换到一个还活着的工作区；
                 * 一个都不剩就新建一个（和单条删除的兜底同一套思路）。 */
                if (wsIds.includes(String(OFAI.currentWorkspaceId))) {
                    try {
                        const rest = (await listWorkspaces()).filter((w) => w && !wsIds.includes(String(w.id)));
                        if (rest[0]) await switchWorkspace(rest[0].id);
                        else {
                            const nw = await createWorkspace('默认工作区');
                            await switchWorkspace(nw.id);
                        }
                        await afterSwitch();
                    } catch { /* 换工作区失败不该把删除结果说成失败 */ }
                } else if (当前会话被删) {
                    // 当前正在用的那条也在里面：换成剩下的一条；一条都不剩就新建一条
                    try {
                        const 全删 = new Set([...单独删, ...会陪葬]);
                        const rest = (await listConversations(OFAI.currentWorkspaceId)).filter((c) => !全删.has(c.id));
                        if (rest[0]) await switchConversation(rest[0].id);
                        else {
                            const nc = createLocalDraft(OFAI.currentWorkspaceId, '新建会话');
                            await switchConversation(nc.id);
                        }
                        await afterSwitch();
                    } catch { /* 同上 */ }
                }
                // 本地清单先摘掉（立刻有反应），整份索引后台再读一遍补细节
                const 全删 = new Set([...单独删, ...会陪葬]);
                for (const ws of workspaces) {
                    const arr = convMap.get(ws.id);
                    if (Array.isArray(arr)) convMap.set(ws.id, arr.filter((c) => c && !全删.has(c.id)));
                }
                if (wsIds.length) workspaces = workspaces.filter((w) => !w || !wsIds.includes(String(w.id)));
                toast(失败 ? 'error' : 'success',
                    失败 ? ('删除了 ' + (标题 || '所选内容') + '，' + 失败 + ' 项失败')
                        : ('已删除 ' + 标题));
                setSelMode(false);
                void loadAll().then(() => { if (!closed) paint(); }).catch(() => { /* 读不到就保持现状 */ });
            },
        });
    };

    /* 设置：把这个窗口让开（不是关掉 —— 关掉再要回来就得重读一遍索引），
     * 再开设置。关掉时没有动画上的讲究，直接用一层 `visibility:hidden` 压住：
     * 设置那一层的 z-index（2147483300）比管理器（2147483330）低，不让开就会被盖住。
     * 回到管理器时 `openSessionManager` 会把这条撤掉。 */
    // 设置按钮的触屏性能路径：手指按下（pointerdown）立即亮骨架并开始从右滑入，
    // 不先让管理器消失、不等 click/rAF/重构 DOM。真正内容等滑入演完后再填（见 settings.js）。
    const settingsMobileBP = () => { try { return !!(window.matchMedia && window.matchMedia('(max-width: 720px)').matches); } catch { return false; } };
    let settingsPressAt = 0;
    let settingsPrimeTimer = 0;
    const settingsHostEl = () => (sessWinRefs && sessWinRefs.modal) || sessWin || null;
    const cancelSettingsPress = () => {
        if (settingsPrimeTimer) { clearTimeout(settingsPrimeTimer); settingsPrimeTimer = 0; }
        settingsPressAt = 0;
        try { cancelSettingsVeilPrime(); } catch { /* */ }
    };
    const primeSettingsPress = () => {
        const mobile = settingsMobileBP();
        const host = settingsHostEl();
        if (!mobile) return false;
        try { primeSettingsVeil({ show: true, fromManager: true }); } catch { /* click 时还有整路兜底 */ }
        return true;
    };
    settingsBtn.onpointerdown = (e) => {
        if (e.pointerType === 'mouse' || (e.button != null && e.button !== 0)) return;
        if (!settingsMobileBP()) return;
        settingsPressAt = performance.now();
        primeSettingsPress();
        if (settingsPrimeTimer) clearTimeout(settingsPrimeTimer);
        settingsPrimeTimer = setTimeout(() => { if (settingsPressAt) cancelSettingsPress(); }, 1600);
    };
    settingsBtn.onpointercancel = () => { if (settingsPressAt) cancelSettingsPress(); };
    settingsBtn.onclick = () => {
        if (settingsPrimeTimer) { clearTimeout(settingsPrimeTimer); settingsPrimeTimer = 0; }
        settingsPressAt = 0;
        const host = settingsHostEl();
        const mobile = settingsMobileBP();
        if (mobile) {
            // 键盘/辅助技术触发的 click 没有 pointerdown，这里补亮骨架；触屏路径已由上面提前点亮。
            if (!host || !host.classList.contains('ofai-sm-under-settings')) primeSettingsPress();
            if (host && host.classList.contains('on')) host.classList.add('ofai-sm-under-settings');
        } else if (host) {
            // 桌面保留原行为：先让开窗口，再开居中的设置模态。
            host.classList.remove('on');
            host.classList.add('ofai-sm-behind');
        }
        Promise.resolve()
            .then(() => showSettings({ fromManager: mobile }))
            .catch((e) => {
                if (host) { host.classList.remove('ofai-sm-behind'); host.classList.remove('ofai-sm-under-settings'); }
                document.body.classList.remove('ofai-settings-over-manager');
                failToast('打开设置失败。', e);
            });
    };
    /* ── 画清单 ──────────────────────────────────────────────────────────── */

    // 先用上次的快照垫上（5 分钟内有效）：这一步让"重开管理器"几乎不花时间。
    // 快照过期也不用担心：下面照样会读一遍盘，只是那半秒里用户看着的是旧清单（能点、能滚），
    // 而不是一块空白。
    const snap = smSnapshot && (Date.now() - smSnapshot.at) < SM_SNAPSHOT_TTL ? smSnapshot : null;
    let workspaces = snap ? snap.workspaces.slice() : [];
    let convMap = snap && snap.convMap ? new Map(snap.convMap) : new Map();   // wsId -> conversations[]
    /**
     * 哪些工作区的**会话索引还没读**。
     *
     * 这是切到"索引在服务器上"之后新出现的第三种状态，必须和"读完发现是空的"分开：
     *   · convMap 里有这个键、值是空数组 → 真的没有会话，显示"此工作区暂无会话"
     *   · convMap 里没有这个键       → 还没去服务器读那一片，显示"展开后加载"
     * 不区分的话，一百多个工作区全都会显示成"暂无会话"，看着像数据丢了。
     */
    const unloaded = new Set();
    // 每个工作区在本机有多少条会话（只数索引键）。
    // 服务器那一片还没读时，先用它把"待读取"换成真实条数 —— 一屏"待读取"看着像数据丢了。
    let localConvCounts = new Map();
    let loading = !snap;         // 有快照就不是空屏：先画快照，读盘在后台
    const collapsed = new Set();

    /** 把索引里的一条会话记录压成列表要用的字段（和 convMetaOf 同一个口径）。 */
    function convFromIndex(e) {
        // 服务器旧分片里可能有 updatedAt:0 的条目；至少用会话 id 内嵌的创建毫秒参与排序与显示。
        return { id: e.id, workspaceId: e.workspaceId, title: e.title, updatedAt: recoveredConversationUpdatedAt(e) };
    }

    /**
     * 读清单。
     *
     * **数据源是服务器上的分片索引，不是本地 IndexedDB。**
     *
     * 服务器那份索引本来就是分层的（根 → __root__ 片 → 每个工作区一片），
     * 所以这里只做两件事：
     *   ① 读根 + `__root__` 片 —— 两个请求，拿到全部工作区的名字；
     *   ② 读**当前工作区**那一片 —— 一个请求，拿到它的会话名。
     * 其余工作区的片先不读（记进 unloaded），等用户真的展开那一组再去读。
     *
     * 以前的写法是反过来：本地 IndexedDB 里挨个工作区查一遍（真机 82 个工作区 = 83 次）。
     * 索引在服务器上的好处不只是快 —— 换台设备登录，看到的就是同一份名字。
     *
     * 拉不到索引（离线 / 服务端没生成过）时退回本地读法：界面宁可显示旧名字，
     * 也不该变成一片空白。
     */
    /** 数本机每个工作区的会话条数，数完重画一次。读不出来就维持"待读取"，不编数字。 */
    async function fillLocalConvCounts() {
        try {
            const { countConversationsByWorkspace } = await import('../src/persist.js');
            const m = await countConversationsByWorkspace();
            if (!m || !m.size) return;
            localConvCounts = m;
            paint();
        } catch { /* 数不出来就算了，界面维持原样 */ }
    }

    /**
     * 服务器分片是已同步会话的权威目录，但刚在本机点开的草稿、以及刚发送还没推完的新会话
     * 只存在于本机。管理器过去用服务器列表整体替换 convMap，于是这些当前正在聊的条目在列表里
     * “消失”、没有一行高亮。这里按 id 取并集：服务器条目为主，本地独有的补进来。
     */
    async function mergeLocalConversations(wsId, rows) {
        const base = Array.isArray(rows) ? rows.slice() : [];
        let local = [];
        try { local = await listConversations(wsId); } catch { local = []; }
        const have = new Set(base.map((c) => String(c && c.id)));
        for (const c of (local || [])) {
            if (!c || !c.id || have.has(String(c.id))) continue;
            base.push(convMetaOf(c));
            have.add(String(c.id));
        }
        return base;
    }

    /**
     * 服务器索引是已同步工作区的目录；本机刚建/刚改名、还没推完的工作区只在 IndexedDB。
     * 打开管理器时不能整表换成服务器那份，否则用户刚点完新建，列表里反而没有它，
     * 要等跨设备同步转一圈才冒出来。本机已是事实的名字/时间优先，服务器只补本机没有的行。
     */
    async function mergeLocalWorkspaces(rows) {
        const base = Array.isArray(rows) ? rows.slice() : [];
        let local = [];
        try { local = await listWorkspaces(); } catch { local = []; }
        const at = new Map(base.map((w) => [String(w && w.id), w]));
        for (const w of (local || [])) {
            if (!w || !w.id) continue;
            const id = String(w.id);
            const known = at.get(id);
            if (!known) {
                const row = { id, name: w.name || '未命名工作区', updatedAt: Number(w.updatedAt) || 0, convCount: null };
                base.push(row); at.set(id, row);
            } else if ((Number(w.updatedAt) || 0) > (Number(known.updatedAt) || 0)) {
                known.name = w.name || known.name;
                known.updatedAt = Number(w.updatedAt) || known.updatedAt || 0;
            }
        }
        return base;
    }

    /** `opts.fresh` 为真时跳过索引的 TTL 缓存（刷新按钮走这条）。 */
    async function loadAll(opts = {}) {
        const tL = Date.now();
        trace('loadAll:start');
        let fromServer = false;
        // 索引给的分片元信息（wsId -> { count, convCount }）。
        // 必须在函数作用域声明：读它的地方在下面的 if 块之外。
        let shardStats = null;
        try {
            const idx = await readIndex({ withRoot: true, maxAgeMs: opts.fresh ? 0 : SM_INDEX_ROOT_TTL });
            if (idx.ok && idx.workspaces.length) {
                shardStats = idx.shardStats || null;
                fromServer = true;
                workspaces = await mergeLocalWorkspaces(idx.workspaces
                    .filter((w) => w && w.id)
                    .map((w) => ({
                        id: w.id,
                        name: w.title || '未命名工作区',
                        updatedAt: w.updatedAt || 0,
                        // 会话条数来自根索引的分片元信息（convCount），与工作区名一起读回来。
                        // 换设备打开时看到的就是同一份数字 —— 这才是"索引为准"该有的样子。
                        convCount: typeof w.convCount === 'number' ? w.convCount : null,
                    })));
                trace('loadAll:index', {
                    ws: workspaces.length, requests: idx.requests, hits: idx.hits, bytes: idx.bytes, ms: idx.ms,
                });
                // 当前工作区那一片立刻读，其余保持 unloaded
                convMap = new Map();
                unloaded.clear();
                collapsed.clear();
                const cur = String(OFAI.currentWorkspaceId || '');
                for (const w of workspaces) {
                    unloaded.add(w.id);
                    /* 会话索引还没读的工作区**默认收起**。
                     *
                     * 这一点和"按需读索引"是同一件事的两半：树默认全展开，就等于一打开要
                     * 把所有片都读一遍（154 个请求），按需也就无从谈起。收起状态下用户能
                     * 一眼看到全部工作区的名字，点哪个才读哪个。
                     *
                     * 当前工作区例外：它是用户正在干活的地方，摊开更顺手。 */
                    if (String(w.id) !== cur) collapsed.add(w.id);
                }
                if (cur) {
                    if (workspaces.some((w) => String(w.id) === cur)) {
                        await loadWorkspaceShard(cur, workspaces);
                    } else {
                        // 本地刚建、还没推送到服务器的工作区：索引里当然没有它，
                        // 它的会话这会儿也只在本地。退回本地读那一条，别让它显示成空工作区。
                        const convs = await listConversations(cur).catch(() => []);
                        convMap.set(cur, (Array.isArray(convs) ? convs : []).map(convMetaOf));
                        unloaded.delete(cur);
                        trace('loadAll:localWs', { wsId: cur, convs: (convs || []).length });
                    }
                }
            }
        } catch (e) {
            addLog('会话管理器：索引读取失败，改用本地记录', (e && (e.detail || e.message)) || String(e));
        }
        if (!fromServer) {
            // 兜底：本地 IndexedDB。这条路和以前一样是 N+1，只在服务器索引拿不到时走。
            workspaces = await listWorkspaces().catch((e) => {
                addLog('会话管理器：工作区列表读取失败', (e && (e.detail || e.message)) || String(e));
                return [];
            });
            const rows = await Promise.all(workspaces.map(async (w) => {
                if (!w || !w.id) return [w && w.id, []];
                const convs = await listConversations(w.id).catch(() => []);
                return [w.id, (Array.isArray(convs) ? convs : []).map(convMetaOf)];
            }));
            convMap = new Map(rows);
            unloaded.clear();
            trace('loadAll:local', { ws: workspaces.length });
        }
        // 分片里有、但没有工作区实体的 wsId（例如只落过文件的工作区）：
        // 它们进不了上面的 workspaces 列表，条数却能从 shardStats 拿到，先记下来备用。
        if (shardStats && shardStats.size) {
            for (const w of workspaces) {
                if (w && w.convCount == null) {
                    const st = shardStats.get(String(w.id));
                    if (st && st.convCount != null) w.convCount = st.convCount;
                }
            }
        }
        // 当前工作区不在列表里也要显示出来（读失败或记录缺失），否则清单会像是"没了"
        if (OFAI.currentWorkspaceId && !workspaces.some((w) => w && w.id === OFAI.currentWorkspaceId)) {
            workspaces.unshift({ id: OFAI.currentWorkspaceId, name: OFAI.currentWorkspaceName || '当前工作区' });
        }
        for (const [wsId, rows] of convMap) convMap.set(wsId, applyStoredTitleOverrides(rows));
        smSnapshot = { workspaces: workspaces.slice(), convMap: new Map(convMap), at: Date.now() };
        const total = Array.from(convMap.values()).reduce((n, a) => n + (a ? a.length : 0), 0);
        trace('loadAll:done', { ws: workspaces.length, convs: total, ms: Date.now() - tL, fromServer, unloaded: unloaded.size });
        // 有没读过片的工作区时才去数：全都读过了就不用多跑一趟。
        if (unloaded.size > 0) fillLocalConvCounts();
    }

    /**
     * 读某个工作区那一片索引，填进 convMap。
     * 展开一组时才调，或者打开时针对当前工作区调一次。
     */
    async function loadWorkspaceShard(wsId, wsList) {
        const id = String(wsId || '');
        if (!id) return false;
        try {
            const idx = await readIndex({ withRoot: false, wsIds: [id], maxAgeMs: SM_INDEX_ROOT_TTL });
            if (!idx.ok) return false;
            const cs = await mergeLocalConversations(id, (idx.convs.get(id) || []).map(convFromIndex));
            convMap.set(id, applyStoredTitleOverrides(cs));
            unloaded.delete(id);
            trace('loadAll:shard', { wsId: id, convs: cs.length, requests: idx.requests, hits: idx.hits, bytes: idx.bytes });
            // 工作区名字以索引为准（本机改名后另一端要能立刻看到）
            for (const w of (wsList || workspaces)) {
                const hit = idx.workspaces.find((x) => String(x.id) === id);
                if (hit && hit.title) { w.name = hit.title; break; }
            }
            return true;
        } catch { return false; }
    }

    /** 下一帧重画（数据是异步补进来的，别在 Promise 链里同步画）。 */

    function matches(ws, conv) {
        const q = (searchInput.value || '').trim().toLowerCase();
        if (!q) return true;
        const t = String((conv && conv.title) || '').toLowerCase();
        const n = String((ws && ws.name) || '').toLowerCase();
        return t.includes(q) || n.includes(q);
    }

    function sortList(arr) {
        const copy = arr.slice();
        if (sortMode === 'name') {
            copy.sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'));
        } else {
            copy.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
        return copy;
    }

    /* ── 工作区的次序：用户说了算 ────────────────────────────────────────────
     *
     * 工作区**不参与自动排序**。理由：它是"分类"，不是"内容"。
     * 按时间戳排的话，每次在里面聊一句，那个分组就往上跳一格 ——
     * 用户刚记住第三行是哪个，下一分钟它就在第五个了。
     * 会话（组里的行）继续按时间/名称自动排，那才是"最近用过"有意义的地方。
     *
     * 次序存在 localStorage 而不是工作区实体上：实体是跟服务器同步的，
     * 加个 order 字段就得改 schema + 走一遍同步协议；而"我屏幕上谁在上谁在下"
     * 天然是本机偏好，换设备各排各的也说得通。
     */
    function 次序表() {
        try {
            const raw = localStorage.getItem(WS_ORDER_KEY);
            const arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr.map(String) : [];
        } catch { return []; }
    }
    function 存次序表(ids) {
        try { localStorage.setItem(WS_ORDER_KEY, JSON.stringify(ids.map(String))); } catch { /* 隐私模式下写不进去，只影响本次会话 */ }
    }

    function sortWorkspaces(arr) {
        const 序 = 次序表();
        const 位 = new Map();
        序.forEach((id, i) => { if (!位.has(id)) 位.set(id, i); });
        /* 没排过的接在后面，保持 listWorkspaces() 回来的先后（Array#sort 是稳定排序）。
         * 顺带说明：当前工作区**不再**自动钉到最前面 —— 那就是一种自动排序，
         * 和"用户排到哪就是哪"直接冲突；"我在哪"由行上的高亮标记来说。 */
        return arr.slice().sort((a, b) => {
            const ia = 位.has(String(a.id)) ? 位.get(String(a.id)) : Number.MAX_SAFE_INTEGER;
            const ib = 位.has(String(b.id)) ? 位.get(String(b.id)) : Number.MAX_SAFE_INTEGER;
            return ia - ib;
        });
    }

    /** 把某个工作区往上（-1）或往下（+1）挪一格，落到本机次序里。 */
    function 移动工作区(ws, 方向) {
        const 现序 = sortWorkspaces(workspaces).map((w) => w && w.id).filter(Boolean);
        const i = 现序.indexOf(ws.id);
        const j = i + 方向;
        if (i < 0 || j < 0 || j >= 现序.length) return false;
        const 新序 = 现序.slice();
        新序[i] = 现序[j];
        新序[j] = 现序[i];
        存次序表(新序);
        paint();
        return true;
    }

    /** 这一格还能不能往上/往下（菜单里置灰用）。 */
    function 可移动(ws, 方向) {
        const 现序 = sortWorkspaces(workspaces).map((w) => w && w.id);
        const i = 现序.indexOf(ws.id);
        const j = i + 方向;
        return i >= 0 && j >= 0 && j < 现序.length;
    }

    async function openConversation(cv, ws) {
        // ── 响应优先：先关窗，再切 ────────────────────────────────────────────
        // 用户的现场：点一条会话，聊天**立刻就换过去了**，但窗口还要过半秒才自己关。
        // 那半秒不是"切换慢"，是窗口在等切换这条链走完（读目标会话的正文 → 写回当前会话 →
        // afterSwitch → 再把整份清单重读一遍 loadAll → 才 closeModal）。清单重读是纯浪费：
        // 窗口马上就要关了，没人看。
        //
        // 唯一的例外是"另一个工作区里有一轮在跑"：那种情况换工作区会被 persist 挡住，
        // 按原来的规矩窗口要留着，让人看清"它没切过去，是在看"。
        const willBeBlocked = ws.id !== OFAI.currentWorkspaceId && runActive();
        if (!willBeBlocked) closeModal('select');
        // 切换这条链一上来就要动当前会话的正文（真机一条 15 MB，光序列化就十几毫秒），
        // 那一下不能压在这一帧：先让窗口消失这一帧画出去，再开始切。
        await afterPaint();
        try {
            if (ws.id !== OFAI.currentWorkspaceId) await switchWorkspace(ws.id, cv.id);
            else await switchConversation(cv.id);
            await afterSwitch();
            if (!willBeBlocked) syncOfaiConversation(cv.id, { claim: true });
            // 窗口还开着（被挡住的情况）就把标记刷一下；关掉了就什么都不用做 ——
            // 下次打开时 paint() 会现读 currentConversationId，清单由后台 loadAll 刷新。
            if (!closed) paint();
        } catch (e) {
            failToast('切换工作区失败。等待列表刷新后重试。', e);
            if (!willBeBlocked) resetOfaiToBase(OFAI.currentConversationId);
        }
    }

    /** 在某个工作区里新建一条会话并切过去。 */
    async function newConversationIn(ws) {
        const willBeBlocked = ws.id !== OFAI.currentWorkspaceId && runActive();
        if (!willBeBlocked) closeModal('select');
        // 切换这条链一上来就要动当前会话的正文（真机一条 15 MB，光序列化就十几毫秒），
        // 那一下不能压在这一帧：先让窗口消失这一帧画出去，再开始切。
        await afterPaint();
        try {
            if (ws.id !== OFAI.currentWorkspaceId) await switchWorkspace(ws.id);
            // 纯本地草稿：零 IndexedDB/网络等待，不产生服务器空会话。发送时沿用 id 物化。
            const conv = createLocalDraft(ws.id, '新建会话');
            await switchConversation(conv.id);
            const rows = (convMap.get(ws.id) || []).slice();
            if (!rows.some((c) => c && c.id === conv.id)) rows.unshift(convMetaOf(conv));
            convMap.set(ws.id, rows);
            unloaded.delete(ws.id);
            collapsed.delete(ws.id);
            // 快照也立刻更新：窗口马上关闭，下次打开在后台盘点完成前就能看到并高亮这一行。
            smSnapshot = { workspaces: workspaces.slice(), convMap: new Map(convMap), at: Date.now() };
            await afterSwitch();
            if (!willBeBlocked) syncOfaiConversation(conv.id, { claim: true });
            closeRowMenu();
            if (!closed) paint();
        } catch (e) {
            failToast('新建会话失败。重试。', e);
            if (!willBeBlocked) resetOfaiToBase(OFAI.currentConversationId);
        }
    }

    /* 条数这一格，工作区行和粘滞头共用一套算法（不许各写各的）。
     * 会话说「0 条」是个假数字，看着像会话丢了：
     *   · 根索引的 shard 元信息带 convCount → 直接显示它（跨设备一致，零额外请求）
     *   · 旧索引没有这个字段         → 退回本机数（只数索引键，不读正文）
     *   · 两边都没有                 → 才说"待读取"，那是真的不知道
     * 粘滞头尤其要守这一条：它盖在真组头上，写错了没人能当场看出来。 */
    function 工作区条数(ws, notLoaded, shownCount) {
        const localN = Number(localConvCounts.get(String(ws.id)) || 0);
        const idxN = (ws && typeof ws.convCount === 'number') ? ws.convCount : null;
        const known = idxN != null ? idxN : (localN > 0 ? localN : null);
        return {
            text: !notLoaded ? (shownCount + ' 条')
                : (known != null ? (known + ' 条') : '待读取'),
            title: (notLoaded && known != null)
                ? ('索引里记着 ' + known + ' 条，展开后加载完整列表') : '',
        };
    }

    function wsRow(ws, convs, shownCount) {
        const notLoaded = unloaded.has(ws.id);
        const row = document.createElement('div');
        row.className = 'ofai-sm-ws' + (ws.id === OFAI.currentWorkspaceId ? ' ofai-sm-ws-cur' : '');
        /* 行上带 id：名字会重名（「默认工作区」可能有好几个），id 不会。
         * 探针和"滚到某一组"这类逻辑都得靠它定位。 */
        row.dataset.wsId = ws.id;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ofai-sm-ws-btn';
        const chev = document.createElement('span');
        chev.className = 'ofai-sm-ws-chev';
        chev.append(iconNode(collapsed.has(ws.id) ? 'chevron-right' : 'chevron-down', 14));
        const ic = document.createElement('span');
        ic.className = 'ofai-sm-ws-ic';
        ic.append(iconNode('folder', 15));
        const nm = document.createElement('span');
        nm.className = 'ofai-sm-ws-name';
        nm.textContent = ws.name || '未命名工作区';
        const cnt = document.createElement('span');
        cnt.className = 'ofai-sm-ws-cnt';
        const 条数 = 工作区条数(ws, notLoaded, shownCount);
        cnt.textContent = 条数.text;
        if (条数.title) cnt.title = 条数.title;
        btn.append(chev, ic, nm, cnt);
        btn.onclick = async (e) => {
            // 别让点击继续往上冒：上面的监听器会读布局，把这一帧刚写进去的样式立刻结算掉，
            // 结算一次要十几毫秒（酒馆的页面样式很重），全算在"点了之后多久动"里。
            e.stopPropagation();
            const tW = performance.now();
            const willExpand = collapsed.has(ws.id);
            if (willExpand) collapsed.delete(ws.id);
            else collapsed.add(ws.id);
            paint();
            trace('ws:toggle', { ms: +(performance.now() - tW).toFixed(1), rows: winEnd - winStart });
            // 展开一个还没读过索引的工作区：现在才去服务器取那一片。
            // 收起时不用管 —— 数据留着，下次展开就不用再取。
            if (willExpand && unloaded.has(ws.id)) {
                const okShard = await loadWorkspaceShard(ws.id, workspaces);
                if (!closed && okShard) paint();
            }
        };
        const tools = document.createElement('div');
        tools.className = 'ofai-sm-rowtools';
        // 改名 / 删除收进二级菜单：一辈子用不了几次的动作，摆成两个图标等于天天勾人去点
        const moreBtn = iconBtn('ellipsis', '更多操作（排序、重命名、删除）', (e) => {
            openRowMenu(e.currentTarget, [
                /* 上下挪位：工作区不参与自动排序，所以次序得有个出口让用户自己定。
                 * 放在「更多」里而不是做成拖拽手柄：手机上拖拽和滚动抢手势，
                 * 而排次序这件事一个月也就动一两次。 */
                {
                    icon: 'chevron-down',
                    flip: true,
                    text: '向上排',
                    disabled: !可移动(ws, -1),
                    hint: '已经在最上面了',
                    onClick: () => { 移动工作区(ws, -1); },
                },
                {
                    icon: 'chevron-down',
                    text: '向下排',
                    disabled: !可移动(ws, 1),
                    hint: '已经在最下面了',
                    onClick: () => { 移动工作区(ws, 1); },
                },
                {
                    icon: 'pencil',
                    text: '重命名工作区',
                    onClick: () => askText({
                        title: '工作区改名',
                        label: '工作区名称',
                        value: ws.name || '',
                        onOk: async (name) => {
                            try {
                                await renameWorkspace(ws.id, name);
                                await afterSwitch();
                                 // 本地先把新名字写上再画（立刻见到结果），整份清单后台再读一遍补细节
                                 const wsHit = workspaces.find((x) => x && x.id === ws.id);
                                 if (wsHit) { wsHit.name = name; wsHit.updatedAt = Date.now(); }
                                 paint();
                                 void loadAll().then(() => { if (!closed) paint(); }).catch(() => {});
                            } catch (err) {
                                failToast('重命名失败。请换个名称后重试。', err);
                            }
                        },
                    }),
                },
                {
                    icon: 'trash-2',
                    text: '删除工作区',
                    danger: true,
                    onClick: () => {
                        askDanger({
                            title: '删除「' + (ws.name || '工作区') + '」',
                            lines: [
                                '其中有 ' + convs.length + ' 条会话和若干文件。',
                                '如果已开启酒馆账号同步，删除操作也会同步。',
                                '删除后无法恢复。',
                            ],
                            okText: '删除工作区',
                            onOk: async () => {
                                try {
                                    await deleteWorkspace(ws.id);
                                    const rest = (await listWorkspaces()).filter((w) => w && w.id !== ws.id);
                                    if (ws.id === OFAI.currentWorkspaceId) {
                                        if (rest[0]) await switchWorkspace(rest[0].id);
                                        else {
                                            const nw = await createWorkspace('默认工作区');
                                            await switchWorkspace(nw.id);
                                        }
                                    }
                                    await afterSwitch();
                                     // 先在本地把这组拿掉（立刻有反应），整份清单后台再读一遍补细节
                                     workspaces = workspaces.filter((x) => !x || x.id !== ws.id);
                                     convMap.delete(ws.id);
                                     paint();
                                     void loadAll().then(() => { if (!closed) paint(); }).catch(() => {});
                                } catch (err) {
                                    failToast('删除失败。重试，或点击「详情」查看原因。', err);
                                }
                            },
                        });
                    },
                },
            ]);
        });
        // 最右边一颗：在这个工作区里开一条新会话
        const addConvBtn = iconBtn('plus', '在此工作区新建会话', () => { newConversationIn(ws); });
        tools.append(moreBtn, addConvBtn);
        // 多选模式下工作区行不参与选择，但那一列图标得收起来：此刻点「更多」或「+」都是离题的
        if (selMode) tools.hidden = true;
        if (!selMode) {
            row.append(btn, tools);
            return row;
        }
        /* ── 多选模式下的工作区行 ────────────────────────────────────────────
         * 行首一颗方块（勾上 = 这个工作区和它下面所有会话一起选），行尾一颗回形针
         * （亮着 = 导出时把这个工作区里的文件也打进去）。
         *
         * 为什么不是"两颗方块"：两颗一模一样的方框并排，谁也说不清哪颗管什么；
         * 回形针对"文件"这件事本来就有指向性，比第二颗方块好认。 */
        const box = document.createElement('span');
        box.className = 'ofai-sm-check ofai-sm-check-ws';
        box.setAttribute('role', 'checkbox');
        {
            const cids = convIdsOf(ws.id);
            const picked = cids.filter((id) => selIds.has(id)).length;
            const all = cids.length > 0 && picked === cids.length;
            paintBox(box, selWsIds.has(ws.id) || all, picked > 0 && !all);
        }
        box.onclick = (e) => { e.stopPropagation(); void toggleWsSel(ws); };
        const fileTgl = document.createElement('span');
        fileTgl.className = 'ofai-sm-filetoggle' + (selFileWs.has(String(ws.id)) ? ' ofai-sm-filetoggle-on' : '');
        fileTgl.setAttribute('role', 'switch');
        fileTgl.setAttribute('aria-checked', selFileWs.has(String(ws.id)) ? 'true' : 'false');
        {
            const t = selFileWs.has(String(ws.id))
                ? '导出时带上这个工作区的文件（点一下取消）'
                : '导出时带上这个工作区的文件';
            fileTgl.title = t;
            fileTgl.setAttribute('aria-label', t);
        }
        fileTgl.append(iconNode('paperclip', 14));
        fileTgl.onclick = (e) => {
            e.stopPropagation();
            const id = String(ws.id);
            const on = !selFileWs.has(id);
            if (on) selFileWs.add(id); else selFileWs.delete(id);
            fileTgl.classList.toggle('ofai-sm-filetoggle-on', on);
            fileTgl.setAttribute('aria-checked', on ? 'true' : 'false');
            const t = on ? '导出时带上这个工作区的文件（点一下取消）' : '导出时带上这个工作区的文件';
            fileTgl.title = t;
            fileTgl.setAttribute('aria-label', t);
            /* 只勾文件、却没选这个工作区的话，"导出"会什么也不带 —— 那样这颗按钮就是个哑的。
             * 所以顺手把它整组选上（用户点回形针的意图就是"我要这个工作区的内容"）。 */
            if (on && !selWsIds.has(id)) void toggleWsSel(ws);
            else paintSelFoot();
        };
        row.classList.add('ofai-sm-ws-selmode');
        if (selWsIds.has(String(ws.id)) || box.classList.contains('ofai-sm-check-on')) {
            row.classList.add('ofai-sm-sel-on');
        }
        row.append(box, btn, fileTgl, tools);
        return row;
    }

    function convRow(cv, ws) {
        const row = document.createElement('div');
        const shownId = isPreviewing() ? OFAI.viewConversation.id : OFAI.currentConversationId;
        const isCur = cv.id === shownId;
        /* 「运行中」按**这一条会话自己**有没有一轮在跑（runs.js）——
         * 以前是"全局有活 && 它是当前会话"，那样后台跑着的那条永远不显示，
         * 用户根本看不出"另一条还在跑"。 */
        const 活轮 = runForConv(cv.id);
        const isRunning = !!活轮;
        const selOn = selMode && selIds.has(cv.id);
        row.className = 'ofai-sm-cv' + (isCur ? ' ofai-sm-cv-cur' : '')
            + (selMode ? ' ofai-sm-cv-selmode' : '')
            + (selOn ? ' ofai-sm-sel-on' : '');
        // 行上带会话 id：排障/自动化能直接点"那一条"，不用靠标题猜（同名的会话太多了）
        try { row.dataset.ofaiCv = String(cv.id || ''); } catch { /* 老浏览器忽略 */ }
        /* 多选模式下每行左边多一颗方块（图标画的，不是原生 checkbox：原生框在深色主题下
         * 是系统配色，和这一页的绿对不上）。点方块 = 勾选；点行 = 也是勾选，不是打开会话 ——
         * 选择态下"点一下就跳走"是最容易误操作的行为。 */
        let box = null;
        if (selMode) {
            box = document.createElement('span');
            box.className = 'ofai-sm-check';
            box.setAttribute('role', 'checkbox');
            // 没选就是**一个空方框**（以前往框里又画了一颗 square 图标，方块套方块）
            paintBox(box, selOn);
            box.onclick = (e) => { e.stopPropagation(); toggleSel(cv.id, row); };
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ofai-sm-cv-btn';
        const ic = document.createElement('span');
        ic.className = 'ofai-sm-cv-ic';
        ic.append(iconNode('message-square', 14));
        const nm = document.createElement('span');
        nm.className = 'ofai-sm-cv-name';
        nm.textContent = cv.title || '未命名会话';
        const meta = document.createElement('span');
        meta.className = 'ofai-sm-cv-meta';
        if (isRunning) {
            const tag = document.createElement('span');
            tag.className = 'ofai-sm-tag-run';
            // 看得见的那条写「运行中」，看不见的写「后台运行中」—— 这是"两条同时在跑"时
            // 唯一能让人分清"哪条在屏幕上、哪条在背地里跑"的地方。
            // 等确认的那条单独写出来：它不是卡住，是在等人点一下。
            tag.textContent = 活轮.awaitingConfirm
                ? (活轮.present ? '等你确认' : '后台·等你确认')
                : (活轮.present ? '运行中' : '后台运行中');
            if (活轮.awaitingConfirm) tag.title = '这一轮停在写入确认上，切回去点「应用」或「丢弃」它就接着跑';
            meta.appendChild(tag);
        }
        if (isCur && isPreviewing()) {
            const tag = document.createElement('span');
            tag.className = 'ofai-sm-tag-view';
            tag.textContent = '查看中';
            meta.appendChild(tag);
        }
        const t = document.createElement('span');
        t.className = 'ofai-sm-cv-time';
        t.textContent = relTime(cv.updatedAt);
        meta.appendChild(t);
        btn.append(ic, nm, meta);
        btn.onclick = (e) => {
        e.stopPropagation();
        if (selMode) { toggleSel(cv.id, row); return; }
        const tO = performance.now();
        const p = openConversation(cv, ws);
        trace('cv:click', { ms: +(performance.now() - tO).toFixed(1) });
        return p;
    };
        const tools = document.createElement('div');
        tools.className = 'ofai-sm-rowtools';
        /* 这一条本机坏了（历史被顶掉、正文只写了一半）时，自动同步是不敢动的：
         * 它看到本机有未上传的改动就整条跳过。所以给一个明确的"丢本机、取远端"入口，
         * 一键把这条换成服务器上的那一版（见 sync.forceRefreshEntity 的说明）。 */
        const doRefetch = () => {
            void (async () => {
                let localMsgs = null;
                try {
                    const rec = await getConversation(cv.id);
                    localMsgs = rec && rec.session ? ((rec.session.convHistory || []).length) : null;
                } catch { /* 读不到就不显示条数 */ }
                askDanger({
                    title: '从服务器重取「' + (cv.title || '这条会话') + '」',
                    lines: [
                        '会用服务器上的那一版**整条替换本机这一条**。',
                        '本机现在：' + (localMsgs == null ? '读不到条数' : localMsgs + ' 条消息') + '。',
                        '服务器那一版按清单里的摘要取，取到什么就是什么。',
                        '想留底的话，先关掉这个窗口，用左边的「导出 .ofai」存一份再回来。',
                    ],
                    okText: '覆盖本机',
                    onOk: async () => {
                        try {
                            // 确认框关掉之后必须还有东西留在屏幕上：大会话 6.5MB 走隧道要好几秒，
                            // 之前全程没有任何可见反馈，用户体感就是"点了没反应"。
                            const bar = document.createElement('div');
                            bar.style.cssText = 'position:fixed;left:12px;right:12px;bottom:18px;z-index:99999;background:#1b1b1b;color:#eee;border-radius:12px;padding:10px 14px;box-shadow:0 8px 28px rgba(0,0,0,.5);font:14px/1.5 system-ui,sans-serif';
                            // 标题可能来自同步数据或自动命名：只作为文本，不拼进 innerHTML。
                            const msgEl = document.createElement('div');
                            msgEl.className = 'ofai-rf-msg';
                            msgEl.textContent = '正在从服务器重取「' + (cv.title || '这条会话').slice(0, 18) + '」…';
                            const trackEl = document.createElement('div');
                            trackEl.style.cssText = 'height:6px;background:#333;border-radius:3px;overflow:hidden;margin-top:8px';
                            const fillEl = document.createElement('div');
                            fillEl.className = 'ofai-rf-bar';
                            fillEl.style.cssText = 'height:100%;width:6%;background:#2d7ff9;border-radius:3px;transition:width .25s';
                            trackEl.appendChild(fillEl);
                            bar.append(msgEl, trackEl);
                            document.body.append(bar);
                            const rfMsg = bar.querySelector('.ofai-rf-msg');
                            const rfBar = bar.querySelector('.ofai-rf-bar');
                            // 真进度：读 sync/apply.js 每拿到一块就写的 __ofaiPullProgress。
                            // 拿不到真实块数（还没开始下载）时只写"连接中"，**不做假动画**。
                            let lastPart = 0;
                            try { globalThis.__ofaiPullProgress = null; } catch { }
                            const rfTimer = setInterval(() => {
                                let pr = null;
                                try { pr = globalThis.__ofaiPullProgress; } catch { }
                                if (!pr || !pr.part) { rfMsg.textContent = '正在向服务器请求…'; return; }
                                lastPart = pr.part;
                                const mb = (pr.bytes / 1048576).toFixed(2);
                                if (pr.total > 1) {
                                    rfBar.style.width = Math.max(4, (pr.part / pr.total) * 100).toFixed(0) + '%';
                                    rfMsg.textContent = '已下载 ' + pr.part + '/' + pr.total + ' 块 · ' + mb + ' MB';
                                } else {
                                    rfMsg.textContent = '已下载 ' + pr.part + ' 块 · ' + mb + ' MB';
                                }
                            }, 200);
                            const rfDone = (text, ok) => {
                                clearInterval(rfTimer);
                                rfBar.style.width = '100%';
                                rfBar.style.background = ok ? '#2fbf6b' : '#e5573f';
                                rfMsg.textContent = text;
                                setTimeout(() => bar.remove(), ok ? 6000 : 20000);
                            };
                            try {
                                const r = await forceRefreshEntity('conv', cv.id);
                                if (!r || r.ok !== true) throw new Error((r && (r.error || r.skipped)) || '服务器上没有这一条');
                                rfDone('已取回 ' + Math.round((Number(r.bytes) || 0) / 1048576 * 10) / 10 + ' MB，正在写入并重画…', true);
                            } catch (rfErr) {
                                rfDone('重取失败：' + (rfErr && rfErr.message ? rfErr.message.slice(0, 60) : '未知错误'), false);
                                throw rfErr;
                            }
                            // ⚠️ 光有正文落地不够：当前这条在内存里的 session 还是旧的，
                            // switchConversation 对"当前这条"是直接 return 的（能省一次重画），
                            // 于是界面永远画旧内容 —— 用户实测："确认框消失，但几乎什么都没发生"。
                            // 所以这里显式把库里的新正文塞回内存，再重画一次。
                            if (cv.id === OFAI.currentConversationId) {
                                const rec = await getConversation(cv.id);
                                const { applySession } = await import('../src/state.js');
                                applySession((rec && rec.session) || {});
                                const { renderConversation } = await import('./conversation.js');
                                renderConversation({ pin: true });
                                const n = rec && rec.session && rec.session.convHistory ? rec.session.convHistory.length : 0;
                                toast('success', '已从服务器重取：' + n + ' 条消息');
                            } else {
                                await switchConversation(cv.id);
                            }
                            await afterSwitch();
                            paint();
                            toast('success', '已从服务器重取：' + (cv.title || '这条会话'));
                            void loadAll().then(() => { if (!closed) paint(); }).catch(() => {});
                        } catch (e) {
                            failToast('重取失败。服务器上没有这一条，或网络没通。', e);
                        }
                    },
                });
            })();
        };
        const doRename = () => {
            /* 人工名最高：改完这一笔，自动命名（设置里那开关）就不再碰这条会话了 ——
             * 它的判据是"名字还是不是占位名"，而这里写的是你自己起的名字。 */
            askText({
                title: '会话改名',
                label: '会话名',
                value: cv.title || '',
                onOk: async (name) => {
                    try {
                        const { renameConversationTitle } = await import('../src/conv-title.js');
                        const 名 = await renameConversationTitle(cv.id, name);
                        const 命中 = (convMap.get(ws.id) || []).find((c) => c && c.id === cv.id);
                        if (命中) { 命中.title = 名; 命中.updatedAt = Date.now(); }
                        paint();
                        toast('success', '已改名为「' + 名 + '」');
                        void loadAll().then(() => { if (!closed) paint(); }).catch(() => {});
                    } catch (err) {
                        failToast('改名失败。请换一个名字后重试。', err);
                    }
                },
            });
        };
        const doDelete = () => {
            askDanger({
                title: '删除「' + (cv.title || '这条会话') + '」',
                lines: [
                    '将删除此会话的所有消息，工作区文件会保留。',
                    '和酒馆账号同步的话，删除也会同步过去。',
                ],
                okText: '删除会话',
                onOk: async () => {
                    try {
                        await deleteConversation(cv.id);
                        if (isPreviewing() && OFAI.viewConversation.id === cv.id) clearConversationPreview();
                        if (cv.id === OFAI.currentConversationId) {
                            const rest = (await listConversations(ws.id)).filter((c) => c.id !== cv.id);
                            if (rest[0]) await switchConversation(rest[0].id);
                            else {
                                const nc = createLocalDraft(ws.id, '新建会话');
                                await switchConversation(nc.id);
                            }
                        }
                        await afterSwitch();
                         // 这一行先在本地拿掉（立刻有反应），整份清单后台再读一遍补细节
                         const rowsNow = convMap.get(ws.id);
                         if (Array.isArray(rowsNow)) convMap.set(ws.id, rowsNow.filter((c) => c && c.id !== cv.id));
                         paint();
                         void loadAll().then(() => { if (!closed) paint(); }).catch(() => {});
                    } catch (e) {
                        failToast('删除失败。请重试；原因可在「详情」查看', e);
                    }
                },
            });
        };
        /* 一颗「⋯」收掉原来的三颗（重取 / 改名 / 删除）。
         *
         * 为什么不并排摆三颗：行尾只留了 34px 的常驻留白，三颗 24px 的图标根本放不下 ——
         * 于是它们压在这行右边的「5 天前」上（用户截图里就是这个）。收成一颗之后，
         * 留白刚够、时间也不会被盖住；这三个动作本来也都是低频的。 */
        tools.append(iconBtn('ellipsis', '更多操作（重取、改名、删除）', (e) => {
            openRowMenu(e.currentTarget, [
                { icon: 'refresh-cw', text: '从服务器重取', hint: '覆盖本机这一条', onClick: doRefetch },
                { icon: 'pencil', text: '重命名会话', onClick: doRename },
                { icon: 'trash-2', text: '删除会话', danger: true, onClick: doDelete },
            ]);
        }));
        /* 多选模式：勾选块排在最前，行尾那三颗（重取/改名/删除）收起来 ——
         * 此刻这一行只干一件事：被选中。单条操作退出多选之后照样都在。 */
        if (selMode) {
            tools.hidden = true;
            row.append(box, btn, tools);
        } else {
            row.append(btn, tools);
        }
        return row;
    }

    /* 条目表：把「工作区头 + 会话行」摊平成一维数组。虚拟化只认这个数组和两种行高。 */
    function buildItems(q) {
        const items = [];
        for (const ws of sortWorkspaces(workspaces)) {
            const loaded = !unloaded.has(ws.id);
            const all = convMap.get(ws.id) || [];
            const shown = sortList(all.filter((c) => matches(ws, c)));
            // 还没读过索引的工作区，搜索时不算"空组"：命中与否无从判断，直接留着，
            // 让用户能看到"展开后加载"，而不是凭空少一个组。
            if (!shown.length && q && loaded) continue;
            items.push({ t: 'ws', ws, all, count: shown.length, loaded });
            // 搜索时不认"收起"：命中的行还得先点一下组头才看得见，等于搜了个寂寞
            if ((q || !collapsed.has(ws.id)) && shown.length) {
                for (const cv of shown) items.push({ t: 'cv', cv, ws });
            }
        }
        return items;
    }

    /* 两种行高：运行时量一次真实高度（桌面/手机、字号不同都不一样，写死会错位）。 */
    let hWs = 38;
    let hCv = 34;
    let measured = false;
    function measureRows() {
        if (measured) return;
        measured = true;
        const probe = document.createElement('div');
        probe.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;width:' + (list.clientWidth || 320) + 'px';
        const g = document.createElement('div');
        g.className = 'ofai-sm-group';
        g.appendChild(wsRow({ id: '__probe_ws__', name: '■' }, [], 0));
        const k = document.createElement('div');
        k.className = 'ofai-sm-kids';
        k.appendChild(convRow({ id: '__probe_cv__', title: '■' }, { id: '__probe_ws__' }));
        probe.append(g, k);
        list.appendChild(probe);
        const w = g.firstChild;
        const c = k.firstChild;
        if (w && w.offsetHeight) hWs = w.offsetHeight;
        if (c && c.offsetHeight) hCv = c.offsetHeight;
        /* 粘滞头跟真组头等高：滚过组边界、真假头交接的时候内容不跳。 */
        if (stick) stick.style.height = hWs + 'px';
        probe.remove();
    }

    /* ── 粘滞头 ──────────────────────────────────────────────────────────── */

    /** 当前粘着的是哪一组（null = 不需要假头）。 */
    let stickWs = null;

    function paintStick() {
        if (!stick) return;
        const show = !!stickWs;
        stick.classList.toggle('on', show);
        if (!show) {
            stick.setAttribute('aria-hidden', 'true');
            return;
        }
        const name = stickWs.ws.name || '未命名工作区';
        /* 假头也带上 id：名字会重名（好几个「默认工作区」），定位/探针只能靠 id。 */
        if (stick.dataset.wsId !== stickWs.ws.id) stick.dataset.wsId = stickWs.ws.id;
        /* 条数跟真组头同一套说法（还没读索引的组不许写成 "0 条"）。 */
        const 条数 = 工作区条数(stickWs.ws, !stickWs.loaded, stickWs.count);
        const cnt = 条数.text;
        const 收起 = collapsed.has(stickWs.ws.id);
        // 内容只在真变化时写：滚动是每帧都来的，每帧 innerHTML 一遍会掉帧
        const 指纹 = name + '|' + cnt + '|' + 条数.title + '|' + (收起 ? 1 : 0) + '|' + (stickWs.ws.id === OFAI.currentWorkspaceId ? 1 : 0);
        if (stick.dataset.fp !== 指纹) {
            stick.dataset.fp = 指纹;
            stickBtn.textContent = '';
            const chev = document.createElement('span');
            chev.className = 'ofai-sm-stick-chev';
            chev.append(iconNode(收起 ? 'chevron-right' : 'chevron-down', 14));
            const ic = document.createElement('span');
            ic.className = 'ofai-sm-ws-ic';
            ic.append(iconNode('folder', 15));
            const nm = document.createElement('span');
            nm.className = 'ofai-sm-ws-name';
            nm.textContent = name;
            const c = document.createElement('span');
            c.className = 'ofai-sm-ws-cnt';
            c.textContent = cnt;
            if (条数.title) c.title = 条数.title;
            stickBtn.append(chev, ic, nm, c);
            stick.classList.toggle('ofai-sm-ws-cur', stickWs.ws.id === OFAI.currentWorkspaceId);
        }
        stick.setAttribute('aria-hidden', 'false');
    }

    /** 按当前滚动位置算出该不该盖假头，以及盖哪一组。 */
    function updateStick(topIn) {
        if (!stick || closed || !items.length) { stickWs = null; paintStick(); return; }
        const top = topIn != null ? topIn : list.scrollTop;
        // 二分：第一条「底边还在视口上方」之后的条目
        let lo = 0;
        let hi = items.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (offs[mid + 1] <= top) lo = mid + 1;
            else hi = mid;
        }
        let i = Math.min(lo, items.length - 1);
        while (i >= 0 && items[i].t !== 'ws') i--;
        if (i < 0) { stickWs = null; paintStick(); return; }
        /* 真组头还没**整条**滚出视口，就不该出现假头（规矩：真组头滚出去之后才出现）——
         * 它的下半截还在视口里时盖上一条同名的头，看起来就是"多了一个分组"。 */
        if (offs[i] + hWs > top + 0.5) { stickWs = null; paintStick(); return; }
        stickWs = items[i];
        paintStick();
    }
    let items = [];
    let offs = [0];
    let winStart = -1;
    let winEnd = -1;

    function renderWindow(force, hIn, topIn) {
        // 高度和滚动位置优先用调用方量好的：paint() 里已经读过一次，
        // 这里再读就是逼浏览器重新算一遍布局（一帧里反复读写是滚动卡顿的常见来源）。
        const h = hIn || list.clientHeight || 420;
        const top = topIn != null ? topIn : list.scrollTop;
        // 二分找第一条"底边还在视口上方"之后的条目
        let lo = 0;
        let hi = items.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (offs[mid + 1] <= top) lo = mid + 1;
            else hi = mid;
        }
        let start = Math.max(0, lo - OVERSCAN);
        let end = lo;
        while (end < items.length && offs[end] < top + h + OVERSCAN * hCv) end++;
        if (!force && start === winStart && end === winEnd) return;
        winStart = start;
        winEnd = end;
        win.style.transform = 'translateY(' + offs[start] + 'px)';
        const frag = document.createDocumentFragment();
        for (let i = start; i < end; i++) {
            const it = items[i];
            if (it.t === 'ws') {
                frag.appendChild(wsRow(it.ws, it.all || [], it.count));
            } else {
                const wrap = document.createElement('div');
                wrap.className = 'ofai-sm-cv-wrap' + (it.ws && it.ws.id === OFAI.currentWorkspaceId ? ' ofai-sm-cv-cur-ws' : '');
                wrap.appendChild(convRow(it.cv, it.ws));
                frag.appendChild(wrap);
            }
        }
        win.textContent = '';
        win.appendChild(frag);
        updateStick(top);
    }

    /**
     * 只有窗体和几条灰条，别的什么都不做 —— 这一下必须便宜（几毫秒），
     * 因为它是"点完立刻看见东西"的那一帧：重的东西（读盘、建行）都排在它后面。
     */
    function drawSkeleton() {
        stickWs = null;
        paintStick();
        spacer.style.height = '0px';
        win.textContent = '';
        winStart = winEnd = -1;
        win.style.transform = 'translateY(0px)';
        const shell = buildSkeletonShell();
        const wait = document.createElement('div');
        wait.className = 'ofai-sm-empty';
        wait.textContent = '正在从服务器读取索引…';
        win.append(shell, wait);
    }
    function paint() {
        const tP = Date.now();
        trace('paint:start', { ws: workspaces.length, rows: Array.from(convMap.values()).reduce((n, a) => n + a.length, 0) });
        closeRowMenu();
        if (loading) {
            drawSkeleton();
            footStatus.textContent = '正在读取索引…';
            return;
        }
        const q = (searchInput.value || '').trim();
        measureRows();
        // 先在**没有写**任何样式之前把要读的布局读掉（视口高度、滚动位置）。
        // 读一次要 1~3 ms（酒馆页面样式很重），夹在多次写之间反复读更是成倍 —— 这里只读一次。
        let viewH = list.clientHeight || 0;
        const viewTop = list.scrollTop;
        // 面板里还只有骨架时，列表的高度就是骨架那么高（几十像素），按它算窗口会只画两三行。
        // 这时候按"一屏"估算，铺完内容再按真实高度修一次边界（见下面那段 rAF）。
        const estimated = viewH < 60;
        if (estimated) viewH = 420;
        items = buildItems(q);
        // 前缀位置：工作区头与会话行的行高不同，累加出来才知道每一行该在哪儿
        offs = new Array(items.length + 1);
        let y = 0;
        for (let i = 0; i < items.length; i++) {
            offs[i] = y;
            y += items[i].t === 'ws' ? hWs : hCv;
        }
        offs[items.length] = y;
        spacer.style.height = y + 'px';
        // 清单重算之后滚动位置按"还剩下的高度"夹一下，避免停在纯空白处
        let top = viewTop;
        if (top > y) { top = Math.max(0, y - viewH); list.scrollTop = top; }
        winStart = winEnd = -1;
        renderWindow(true, viewH, top);
        // 估算出来的一屏铺完内容后，面板会变高：下一帧按真实高度把窗口边界修一次，
        // 免得下面留一条空白（只改窗口范围，不重建整份清单）。
        if (estimated) {
            requestAnimationFrame(() => {
                if (closed) return;
                const hReal = list.clientHeight || 0;
                if (hReal > viewH + 24) renderWindow(true, hReal, list.scrollTop);
            });
        }
        if (!items.length) {
            const empty = document.createElement('div');
            empty.className = 'ofai-sm-empty';
            if (q) empty.textContent = '没有匹配的会话。更换关键词，或点击「清空」。';
            else if (!workspaces.length) empty.textContent = '暂无工作区。点击右上角的「+」新建，或打开一条酒馆聊天以自动关联工作区。';
            else empty.textContent = '此工作区暂无会话。点击工作区右侧的「＋」新建。';
            win.textContent = '';
            win.style.transform = 'translateY(0px)';
            win.appendChild(empty);
            stickWs = null;
            paintStick();
        }
        const total = items.filter((i) => i.t === 'cv').length;
        const curWs = workspaces.find((w) => w && w.id === OFAI.currentWorkspaceId);
        const shownConvId = String((isPreviewing() ? OFAI.viewConversation.id : OFAI.currentConversationId) || '');
        const curConv = curWs ? (convMap.get(curWs.id) || []).find((c) => c && String(c.id) === shownConvId) : null;
        if (selMode) {
            /* 多选模式下这行字归选择计数用（"共几个工作区"这时候没人关心）。
             * 交给 paintSelFoot 一处写，免得两个地方各写一份、说法慢慢跑偏。 */
            paintSelFoot();
        } else {
            footStatus.textContent = '共 ' + workspaces.length + ' 个工作区 · '
                + (q ? '找到 ' + total + ' 条' : total + ' 条会话')
                + ' · 当前：' + (curConverterName(curWs, curConv))
                + (runActive() ? ' · 有任务正在运行。查看其他会话不会中断任务。' : '');
        }
        trace('paint:done', { rows: winEnd - winStart, total, nodes: list.getElementsByTagName('*').length, ms: Date.now() - tP, start: winStart, end: winEnd, top: Math.round(top), h: Math.round(viewH), hWs, hCv, offsLen: offs.length });
        smRenderedStamp = smSnapshot ? smSnapshot.at : 0;
    }

    function curConverterName(ws, cv) {
        if (!ws && !cv) return '（未选择会话）';
        const w = ws && ws.name ? ws.name : '未命名工作区';
        return cv ? (w + ' / ' + (cv.title || '未命名会话')) : (w + ' / （未选择会话）');
    }

    /* ── 事件 ───────────────────────────────────────────────────────────── */

    // 搜索框：每敲一个字都整表重建，实测 7~18 ms —— 敲快一点就会掉帧。
    // 输入框里的字是浏览器自己画的（不等我们），所以这里把重建推到下一帧，一帧最多一次。
    let searchRaf = 0;
    searchInput.addEventListener('input', () => {
        if (searchRaf) return;
        searchRaf = requestAnimationFrame(() => {
            searchRaf = 0;
            if (!closed) paint();
        });
    });
    // 滚动时只换窗口里那几十行；一帧最多重算一次，别让滚动事件把主线程塞满
    let scrollRaf = 0;
    list.addEventListener('scroll', () => {
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
            scrollRaf = 0;
            /* 粘滞头跟着滚动走，和窗口重算同一个 rAF：两者都对同一次滚动位置负责，
             * 分成两个 rAF 就会出现"行已经换了、头还停在上一组"的一帧。 */
            try { updateStick(); } catch { /* 头只是提示，算不出来也不影响滚动 */ }
            try { renderWindow(false); } catch { /* 重算出错就保持原样，下次滚动再说 */ }
        });
    }, { passive: true });
    /* 点粘滞头 = 收起/展开当前这一组（和真组头同一个开关，不是装饰）。
     * 收起后它自己就该消失：收起意味着这一组没有子行可粘，下一次 updateStick 会摘掉它。 */
    if (stickBtn) {
        stickBtn.onclick = (e) => {
            e.stopPropagation();
            const hit = stickWs && stickWs.ws;
            if (!hit) return;
            if (collapsed.has(hit.id)) collapsed.delete(hit.id);
            else collapsed.add(hit.id);
            paint();
        };
    }
    modal.onclick = (e) => {
        // 点在面板内部就到此为止：往上冒会碰见读布局的监听器，等于给点击再加十几毫秒
        if (e.target !== modal) { e.stopPropagation(); return; }
        closeModal();
    };
    const onKey = (e) => {
        if (e.key !== 'Escape') return;
        if (searchWrap.classList.contains('ofai-sm-search-on') && searchInput.value) {
            searchInput.value = ''; paint(); return;
        }
        closeModal();
    };
    document.addEventListener('keydown', onKey);
    // 窗口是常驻的，不会从 body 里消失 —— 所以 keydown 要跟着"关掉"这件事解绑，
    // 不能再用 MutationObserver 盯 body（那个条件永远不成立，监听器会一次次累积）。
    const offKeyOnHidden = () => {
        if (!sessionWindowOpen()) {
            document.removeEventListener('keydown', onKey);
            mo.disconnect();
        }
    };
    const mo = new MutationObserver(offKeyOnHidden);
    mo.observe(modal, { attributes: true, attributeFilter: ['class'] });

    trace('open:ready', { ms: Date.now() - t0 });
    setTimeout(() => {
        if (closed) return;
        if (opts.search) searchInput.focus();
        else panel.focus();
    }, 30);

    /* 原来这里有一句「有快照就下一帧把真内容铺上」的 requestAnimationFrame(paint)。
     * 删掉了：那个 rAF 和滑入动画的第一帧是同一帧，而 paint() 第一次要量行高
     * （建探针、读 offsetHeight，酒馆页面样式重，一次就是几十毫秒）再建几十个节点。
     * 实测冷启动的逐帧轨迹是 -335 → -322 → -307 → -91 → …，中间那一跳 216px
     * 就是被这一下顶掉的。
     * 现在统一在动画跑完之后画（见下面的 paint()），用户看到的是完整一段滑入，
     * 然后内容一次铺上 —— 骨架在这 240ms 里顶着，不会空。 */

    /* 等滑入跑完再干重活。
     * 手机端第一次打开时这一串都是冷的：索引 33KB 要下载解析、行高要现场量、
     * 酒馆页面样式重。全压在动画那 240ms 里，滑入就被啃得只剩个尾巴，
     * 看起来像"没有动画"。等一下再读，用户看到的是完整一段推进来。
     * 桌面端和手势打开没有动画，这里就是让出一帧，代价可以忽略。 */
    /* 启动滑入动画，然后**立刻**开始等它。
     * 这两行必须挨着：中间夹任何同步代码，第一帧就会被推迟，动画开头被跳过。
     * 设初值那一行（translateX(-100%)）和启动过渡之间只隔一次 reflow，没有别的东西。 */
    animateOpen(modal, panel, viaDrag);
    await waitOpenAnimation(viaDrag);
            if (myToken !== smOpenToken) { closeModal('internal'); return; }
    if (closed) return;
    // 有成品清单时冷却是“后台对账”的节流：保留现有行，不进入 loading、不画骨架。
    // 没有成品可看时必须读一次（哪怕上一轮冷却还没结束）；上一轮关闭后才读完的数据或标题变化仍须对到最新版。
    const refreshPlan = smOpenRefreshPlan({
        hasSnapshot: !!smSnapshot, warmRendered, snapshotAt: smSnapshot ? smSnapshot.at : 0,
        renderedStamp: smRenderedStamp, lastAt: smLastOpenRefreshAt,
    });
    const doRefresh = refreshPlan.refresh;
    if (doRefresh) {
        smLastOpenRefreshAt = refreshPlan.nextLastAt;
        trace('open:refresh-start', { warm: warmRendered, snapAge: smSnapshot ? Date.now() - smSnapshot.at : -1 });
        await loadAll();
            if (myToken !== smOpenToken) { closeModal('internal'); return; }
        if (closed) return;
        loading = false;
        if (opts.search) {
            searchWrap.classList.add('ofai-sm-search-on');
        }
        paint();
        trace('open:filled', { ms: Date.now() - t0, refreshed: true, warm: warmRendered });
    } else {
        trace('open:cache-reused', { remainingMs: refreshPlan.remainingMs, ms: Date.now() - t0 });
    }
    if (opts.search) searchInput.focus();
}

/**
 * 手机端：窗口**跟着手指**从屏幕左侧推进来；开着的时候反过来往左划能把它划走。
 *
 * 手势参数照抄成熟实现（iOS 侧滑返回 / Material 抽屉 / Vaul）的几条硬约束：
 *   1. 屏幕最左边那 20 来像素留给浏览器自己的「返回」，谁抢谁打架；
 *   2. 手指必须横向占优（dx 明显大于 dy），否则让给上下滚动；
 *   3. 手势永远不是唯一入口 —— 侧栏里那个「会话管理器」按钮照样留着。
 *
 * 判定松手之后要开还是要收，看**距离和速度两个**，不是只看距离：
 *
 *   开 = 拖过面板宽的 32%  或  拖过 140px  或  **甩得够快（≥0.45 px/ms）且拖过 28px**
 *
 * 最后那条是"快速扒拉一下"该有的结果。只按距离判的话，快甩 60px 会被当成没拖够 →
 * 窗口已经跟着手指露出来了，一松手又缩回去，屏幕上就是"闪一下没了"。
 * 人甩一下的意思明明是"给我开"，速度就是他的意图。
 *
 * 反向同理：开着的时候往左甩，速度快就关，不用非得拖够一半。
 */
export function installSwipeToOpenManager() {
    // 幂等：`index.js` 的 activate 会调它，测试和热重载也可能再调一次。
    // 不挡住的话每调一次就多绑一套 window 监听 —— 一次松手会被 4 个 onEnd 同时处理，
    // 4 次 openSessionManager 互相把 token 顶掉，最后看到的就是"窗口刚推进来又自己缩回去"。
    if (installSwipeToOpenManager.__done) return false;
    installSwipeToOpenManager.__done = true;

    // 抽屉的通用曲线：起步快、末尾收得稳，没有回弹过头。
    // （iOS 用的是 0.32/0.72/0/1 这一组，Material 的 emphasized decelerate 同族。）
    const EASE_DRAWER = 'cubic-bezier(0.32, 0.72, 0, 1)';
    /* ── 灵敏度：这五个数一起决定"多轻的一下才算数" ───────────────────────
     *
     * 手机上的手感和鼠标完全不是一回事：手指的位移在 100~200ms 内就结束了，
     * 阈值定高一点，用户就得"认真地划"，反而像在跟界面较劲。
     * 这一轮全部下调，口径是"轻轻一划就该出来"：
     *
     *   BEGIN_PX    12 → 8     越过 8px 就开始跟手。手指抖一下就有 5~8px，
     *                          8px 刚好在"抖动"和"有意滑动"之间。
     *   OPEN_RATIO  0.32 → 0.22  拖过面板宽度的 22%（335px 上约 74px）就开。
     *                          超过四分之一太远了 —— 滑一小段又想反悔，是常见动作。
     *   OPEN_PX     140 → 88    绝对距离兜底，同样往下调。
     *   FLING_SPEED 0.45 → 0.30 px/ms。0.45 相当于 450px/s，那是"用力甩"；
     *                          0.30 是"随手拨一下"，才是手机上最常见的力度。
     *   FLING_MIN_PX 28 → 18    甩也得走出一小段，免得只是点一下的抖动被当成甩。
     */
    const OPEN_RATIO = 0.14;     // 拖过这个比例就翻（原来 0.22，往回吸太爱弹）     // 拖过这个比例就开
    const OPEN_PX = 56;           // 或者拖过这么多像素（原来 88）          // 或者拖过这么多像素
    const FLING_SPEED = 0.22;    // px/ms，超过就算"甩"（原来 0.30）    // px/ms，超过就算"甩"
    const FLING_MIN_PX = 14;     // 甩也得拖出这段距离（原来 18）     // 甩也得拖出这段距离，否则是误触
    const BEGIN_PX = 8;          // 越过这么多才开始跟手（太小会误触，太大会觉得迟滞）
    /* 方向锁：手指一共走了这么多像素就必须定下这次是横还是竖，
     * 定下来整次触摸不再改判 —— 边滚边漂的手势逐帧重判会左右摇摆。 */
    const AXIS_LOCK_PX = 10;

    let sx = 0; let sy = 0; let st = 0;
    // 速度采样：最近两个点的位置和时间。
    // 只用「最后一个点 vs 松手点」算速度是不行的 —— 手指停住再抬起时两点重合，
    // 算出来恒为 0，于是「快速扒拉一下」永远被判成没动，窗口露出来又缩回去。
    let sl = 0; let stLast = 0;      // 最近一次采样
    let slPrev = 0; let stPrev = 0;  // 再往前一次
    let hasPrev = false;
    let mode = 'idle';            // idle | opening | closing
    let tracking = false;
    let panelW = 0;
    let axis = '';              // 'x' 横着拖、'y' 让给滚动、'' 还没定性

    const BLOCK = 'input,textarea,select,[contenteditable=""],[contenteditable="true"]';
    const aside = () => (sessWinRefs ? sessWinRefs.panel : null);
    const veilOf = (modal, v) => { try { modal.style.setProperty('--ofai-sm-veil', String(v)); } catch { /* 不重要 */ } };
    /** 横向抽屉已经认领这根手指：此后直至抬手，浏览器不得再滚动、选字或触发手势导航。 */
    const claimHorizontalDrag = (e) => {
        try { if (e && e.cancelable) e.preventDefault(); } catch { /* 老浏览器 */ }
    };

    /** 当前露出比例 0..1：左边缘 -面板宽 是全藏，0 是全开。 */
    const progressOf = (left) => {
        const w = panelW || 320;
        return Math.max(0, Math.min(1, 1 - Math.abs(left) / w));
    };

    const onStart = (e) => {
        if (!isMobileLayout()) return;
        // 设置覆盖层（含从右滑入的骨架/关闭动画期间）有自己的一套边缘返回手势：
        // 根层向右滑是退出设置，二级页向右滑是回到上级；绝不能让底层管理器同时被拉动。
        if (document.getElementById('ofai-settings-modal') || document.querySelector('.ofai-settings-veil.on')) {
            tracking = false; mode = 'idle'; return;
        }
        /* 翻到文件页时这条手势整个让开。
         * 文件页和对话流是同一级的整屏两页，在文件页上往右划是"翻回对话流"，
         * 不该同时把会话管理器拉出来。
         *
         * 记账之外再加一道自愈：记账说"文件页开着"，可页面元素根本不在 DOM 里，
         * 说明那是残留（文件页打开途中抛了异常），把它改回对话流，
         * 不然管理器也会被永久锁死。 */
        if (getScreenMode() === 'files' || getScreenMode() === 'preview') {
            if (!document.getElementById('ofai-fd-panel')) setScreenMode('chat');
            else { tracking = false; mode = 'idle'; return; }
        }
        const t = e.touches && e.touches[0];
        if (!t) return;
        axis = '';                     // 每一根新手指都重新定性
        // 提醒横幅上的触摸由横幅独占：不能借一次划走提醒顺手开/关会话管理器。
        if (isOwnedGestureTarget(t.target)) { tracking = false; mode = 'idle'; return; }
        if (t.target && t.target.closest && t.target.closest(BLOCK)) { tracking = false; mode = 'idle'; return; }

        if (sessionWindowOpen()) {
            // 开着的时候：只在面板上起手才算"要划走"，点在遮罩上留给点击关闭。
            /* 开着的时候整屏都算"这一页"，和文件页同一个规矩。
             * 原来要求在面板内部起手（`p.contains(t.target)`），
             * 这个判据靠命中测试，屏幕上只要有一层盖子（比如酒馆自己的加载齿轮）就永远不成立，
             * 于是左划关不掉，而用户完全看不出原因。
             * 平面上的手势不该依赖谁盖在上面。 */
            const p = aside();
            if (!p) { tracking = false; mode = 'idle'; return; }
            mode = 'closing';
        } else {
            /* ── 只有站在「对话流」这一页上，才允许把管理器叫出来 ──────────────
             *
             * 用户的原话：「任意页面下从屏幕左侧滑到右侧，都会打开会话管理器，
             * 这是我不希望的」。管理器是酒保这一整页里的一层，不该被别的页面上的
             * 随手一划叫出来 —— 翻到文件页以后再往右划，那是"翻回对话流"，不是"开管理器"。
             *
             * 判据用 DOM 实测，不用记账：翻页容器（#ofai-pager）只要不是停在第一页，
             * 就说明用户正看着别的页。记账会残留，DOM 不会。 */
            const pagerEl = document.getElementById('ofai-pager');
            if (pagerEl && pagerEl.style.transform && pagerEl.style.transform !== 'none') {
                tracking = false; mode = 'idle'; return;
            }
            /* 自家别的浮层开着也让开：那一层上的横向滑动属于那一层自己。 */
            if (document.querySelector(
                '.ofai-settings-modal.on, .ofai-diff-modal.on, .ofai-confirm-modal.on, '
                + '#ofai-about-modal.on, .ofai-error-modal.on')) {
                tracking = false; mode = 'idle'; return;
            }
            /* 主内容区没开 → 屏幕上不是我这一页，横滑不该把管理器叫出来
             * （用户报的「只有打开酒保主内容区时，左滑右滑才该生效」）。
             * 上面 `if (sessionWindowOpen())` 那一支是"关"，不看这条，收尾永远能收。 */
            if (!ofaiMainOpen()) { tracking = false; mode = 'idle'; return; }
            // 关着的时候：从屏幕边缘起手也允许拉出管理器。浏览器返回不再占这26px——
            // 酒保打开期间由 swipe-guard 决定何时才把越界手势交还浏览器。
            mode = 'idle';   // 还没定性，等 move 决定是 opening 还是让给滚动
        }
        sx = t.clientX; sy = t.clientY; st = Date.now();
        sl = t.clientX; stLast = st; slPrev = t.clientX; stPrev = st; hasPrev = false;
        tracking = true;
        if (mode === 'closing') {
            panelW = aside().getBoundingClientRect().width || 320;
        }
    };

    const onMove = (e) => {
        const t = e.touches && e.touches[0];
        if (!t) return;
        /* 两根手指以上一般让给缩放/双指滚动；但抽屉已经横向跟手后不能半路改去滚列表。 */
        if (e.touches && e.touches.length > 1) {
            if (mode === 'opening' || (mode === 'closing' && axis === 'x')) { claimHorizontalDrag(e); return; }
            axis = 'y'; return;
        }

        // 已经在拖：逐帧跟手（不写 transition，写了下一次 move 会追不上手指）
        if (mode === 'opening') {
            claimHorizontalDrag(e);
            const p = aside();
            if (!p) return;
            const w = panelW || 320;
            const left = Math.min(0, -w + Math.max(0, t.clientX - sx));
            p.style.transition = 'none';
            p.style.transform = 'translateX(' + left + 'px)';
            if (sessWinRefs) veilOf(sessWinRefs.modal, (VEIL_MAX * progressOf(left)).toFixed(3));
            tick(t.clientX);
            return;
        }
        if (mode === 'closing') {
            const p = aside();
            if (!p) return;
            const w = panelW || 320;
            /* 往左走了多少（负数）。这里原来**不判方向**：窗口一打开，
             * 任何一次触摸都立刻进入"关闭"状态，纵向滚会话列表时手指稍一漂移，
             * 窗口就跟着晃；漂移够大还会把管理器整个关掉。
             * 现在先定方向、再谈距离，和"打开"那边同一套判据。 */
            const dxl = t.clientX - sx;
            const dyl = Math.abs(t.clientY - sy);
            if (axis === '') {
                if (Math.max(Math.abs(dxl), dyl) >= AXIS_LOCK_PX) {
                    /* 三向定性，理由同文件页：45° 斜划不该被判成横划。 */
                    const axl = Math.abs(dxl);
                    if (axl > dyl * 1.1) axis = 'x';
                    else if (dyl > axl * 1.1) axis = 'y';
                }
            }
            if (axis !== 'x') return;        // 纵向滚：一点都不跟手
            // 左右怎么来回都归这次抽屉手势：一旦横向锁定，直到抬手前都不把事件交还给
            // 浏览器做滚动、文字选择、长按菜单等。放在 BEGIN_PX 判断之前，所以小幅折返
            // 也绝不会突然变成“在滚会话列表”或拉动滚动进度。
            claimHorizontalDrag(e);
            if (-dxl < BEGIN_PX) return;      // 手指抖两下不算
            const left = Math.max(-w, Math.min(0, dxl));
            p.style.transition = 'none';
            p.style.transform = 'translateX(' + left + 'px)';
            if (sessWinRefs) {
                // 反向拖回时也进入跟手态：原本只在“从关到开”的斜滑里加过 live，
                // 已打开后往左拖回，黑底/模糊的180ms过渡还在，会一直落后手指半拍。
                // onEnd 统一摘掉，让后续收回/打开动画重新拥有缓变。
                sessWinRefs.modal.classList.add('ofai-sm-live');
                document.body.classList.add('ofai-sm-dragging');
                veilOf(sessWinRefs.modal, (VEIL_MAX * progressOf(left)).toFixed(3));
            }
            tick(t.clientX);
            return;
        }
        if (!tracking) return;

        const dx = t.clientX - sx;
        const dy = Math.abs(t.clientY - sy);
        /* 先定方向，再谈距离（和文件页同一套）。 */
        if (axis === '') {
            if (Math.max(Math.abs(dx), dy) >= AXIS_LOCK_PX) {
                const ax = Math.abs(dx);
                if (ax > dy * 1.1) axis = 'x';
                else if (dy > ax * 1.1) axis = 'y';
            }
        }
        if (axis === 'y') { tracking = false; return; }   // 纵向滚：这根手指让给页面
        if (dx < BEGIN_PX) return;
        // 纵向占优就放手：那是滚动，抢过来列表就拉不动了
        if (dy > 40 && dy > dx) { tracking = false; return; }
        // 横向占优的门槛从 1.4 松到 1.15：手指斜着划很常见，1.4 会判成在滚动，
        // 用户就得横平竖直地拉。1.15 仍然挡得住真正的纵向滚动（滚动时 dx 很小）。
        if (dx < dy * 1.15) return;

        // 确认是横向拉窗口：先摆到全藏的位置，再开始跟手
        claimHorizontalDrag(e);
        mode = 'opening';
        const W = ensureSessionWindow();
        panelW = W.panel.getBoundingClientRect().width || 320;
        W.modal.setAttribute('aria-hidden', 'false');
        W.modal.classList.remove('ofai-sm-offstage');
        W.modal.classList.add('on');
        // 拖动期间遮罩逐帧跟手，必须关掉 background 的过渡，否则会一直落后手指半拍
        W.modal.classList.add('ofai-sm-live');
        document.body.classList.add('ofai-sm-dragging');
        W.panel.style.transition = 'none';
        W.panel.style.transform = 'translateX(-' + panelW + 'px)';
        W.panel.style.opacity = '1';
        veilOf(W.modal, '0');
            tick(t.clientX);
        onMove({ touches: [t] });
    };

    /** 记一次采样。每次 move 都要走这里，否则算出来的速度还是上一段、甚至是 0。 */
    const tick = (x) => {
        if (stLast) { slPrev = sl; stPrev = stLast; hasPrev = true; }
        sl = x; stLast = Date.now();
    };

    /**
     * 这一下的速度（px/ms）。用**最近两个采样点**，不是全程平均。
     * 起手慢慢挪、收尾一甩，用户的意思是「甩出去」；全程平均会被前面那段拖慢，
     * 于是一个很明确的甩动被算成龟速。
     */
    const speedOf = () => {
/* 两种口径取大的（理由同文件页）：短促一甩往往只有一两个采样，
         * 只认"最近两点"会把这种手势算成 0 速度，然后弹回去。 */
        const dtLast = Math.max(1, stLast - stPrev);
        const vLast = hasPrev ? Math.abs(sl - slPrev) / dtLast : 0;
        const dtAll = stLast - st;
        const vAll = dtAll > 6 ? Math.abs(sl - sx) / dtAll : 0;
        return Math.max(vLast, vAll);
        const dt = Math.max(1, Date.now() - stPrev);
        return Math.abs(sl - slPrev) / dt;
    };

    const settle = (left, dur) => {
        const p = aside();
        if (!p) return;
        p.style.transition = 'transform ' + dur + 'ms ' + EASE_DRAWER;
        p.style.transform = 'translateX(' + left + 'px)';
    };

    const onEnd = (e) => {
        if (!tracking) return;
        const wasMode = mode;
        tracking = false;
        mode = 'idle';
        /* 松手这一刻把"跟手模式"摘掉：遮罩的 background 过渡重新生效，
         * 下面无论收回还是打开，那层黑都是淡进淡出的，不是硬切。 */
        if (sessWin) sessWin.classList.remove('ofai-sm-live');
        document.body.classList.remove('ofai-sm-dragging');
        const t = (e.changedTouches && e.changedTouches[0]) || null;
        const wasOpening = wasMode === 'opening';
        const wasClosing = wasMode === 'closing';
        if (!t) {
            /* ── 没有触点信息（典型的 touchcancel）──────────────────────────
             * 手机上触发 touchcancel 的情况很多：手指划到屏幕边缘被系统手势抢走、
             * 通知栏被拉下来、切到别的 app、调用系统返回。
             * 这时候 changedTouches 可能是空的，拿不到手指最后在哪。
             *
             * 老代码在这里只 settle 了位置，**没有熄灯** —— 窗口滑回屏外看不见了，
             * 可是 `--ofai-sm-veil` 还停在中途那个值（比如 0.3），`on` 也还在，
             * 结果就是「窗口没了，整页一直蒙着一层灰」，怎么点都散不掉。
             * 所以这里必须把遮罩一并归零，并且落到和"收回"完全一样的终态。 */
            const w0 = panelW || 320;
            if (wasOpening) {
                settle(-w0, 200);
                if (sessWinRefs) veilOf(sessWinRefs.modal, '0');
                setTimeout(() => {
                    const p0 = aside();
                    if (!p0) return;
                    p0.style.transition = '';
                    if (!sessWin) return;
                    sessWin.classList.add('ofai-sm-offstage');
                    sessWin.setAttribute('aria-hidden', 'true');
                    veilOf(sessWin, '0');
                }, 220);
            } else if (wasClosing) {
                settle(0, 200);
                if (sessWinRefs) veilOf(sessWinRefs.modal, String(VEIL_MAX));
                setTimeout(() => { const p0 = aside(); if (p0) p0.style.transition = ''; }, 220);
            }
            return;
        }

        const dx = t.clientX - sx;
        const dy = Math.abs(t.clientY - sy);
        const dt = Math.max(1, Date.now() - st);
        const speed = speedOf();
        const p = aside();
        const w = panelW || 320;

        /* ── 没进入跟手阶段 ─────────────────────────────────────────────────
         * 手指按下又抬起，中间没越过 12px：这不该有任何视觉结果。
         * 老版本在这里还有一条"快速划够 70px 就直接打开"的后门 —— 而那正是
         * 用户说的"快速扒拉一下 → 出来一下又缩回去"的来源之一：后门走的是
         * openSessionManager，进来又立刻被别处的判定收走。现在没有后门，
         * 要么跟手（有连续视觉反馈），要么什么都不做。 */
        if (!wasOpening && !wasClosing) return;

        if (wasOpening) {
            const ratio = dx / w;
            const fast = speed >= FLING_SPEED && dx >= FLING_MIN_PX;
            const shouldOpen = ratio >= OPEN_RATIO || dx >= OPEN_PX || fast;
            if (shouldOpen) {
                settle(0, 220);
                if (sessWinRefs) veilOf(sessWinRefs.modal, String(VEIL_MAX));
                /* 既然这一下已经判定"要开"，就只有两种收场：真开成，或者退回屏外并熄灯。
                 * 中间那种"开了一半失败 → 窗口停在屏幕正中间、黑还盖着"的状态不许留。
                 *
                 * 用户报的现象就是这一条：拖到一半松手，窗口滑到中间，然后没开成，
                 * 遮罩 0.55 一直搭在页面上不消失。原因是这里原来只判断了下
                 * sessionWindowOpen()，为假就 return，没有把已经写进去的位置和遮罩收回来。 */
                setTimeout(async () => {
                    if (!p) return;
                    p.style.transition = '';
                    openedByDrag = true;
                    let okOpen = false;
                    try {
                        await openSessionManager();
                        okOpen = sessionWindowOpen();
                    } catch { okOpen = false; }
                    if (okOpen || !p) return;
                    // 打开失败：退回屏外、熄灯、清状态，一步不留
                    p.style.transition = 'transform 180ms ' + EASE_DRAWER;
                    p.style.transform = 'translateX(-' + w + 'px)';
                    if (sessWinRefs) veilOf(sessWinRefs.modal, '0');
                    setTimeout(() => {
                        if (!p) return;
                        p.style.transition = '';
                        if (!sessWin) return;
                        sessWin.classList.remove('on');
                        sessWin.classList.add('ofai-sm-offstage');
                        sessWin.setAttribute('aria-hidden', 'true');
                        openedByDrag = false;
                        /* 这条收场路径不经过 closeModal()（它只在真开成之后才存在），
                         * 所以记账必须在这里手动写回对话流 —— 否则会永远停在 'manager'，
                         * 文件页从此打不开。这正是"从右往左怎么划都没反应"的成因之一。 */
                        记账回底下那一屏();
                    }, 190);
                }, 140);
            } else {
                // 收回去：留在屏外，遮罩跟着归零。不留残留的黑色。
                // 时长按"还要走多远"算，短距离收得快，长距离走得稳，不会一坨。
                const remain = Math.max(-w, -w + dx);
                const dur = Math.round(Math.max(110, Math.min(240, Math.abs(dx) * 0.9 + 90)));
                settle(-w, dur);
                if (sessWinRefs) veilOf(sessWinRefs.modal, '0');
                setTimeout(() => {
                    if (!p) return;
                    p.style.transition = '';
                    if (!sessWin) return;
                    // 屏外待着，但逻辑上算"没开"：手势要能再把它拉出来
                    sessWin.classList.add('ofai-sm-offstage');
                    sessWin.setAttribute('aria-hidden', 'true');
                    // 遮罩再写一次零：上面那次可能被同一批事件里的另一个分支覆盖回非零
                    veilOf(sessWin, '0');
                }, dur + 20);
            }
            return;
        }

        // wasClosing：开着的时候往左划。速度够快就关，不然弹回去
        const leftNow = Math.max(-w, Math.min(0, dx));
        const movedOut = -leftNow;                       // 已经划出去多少
        const fastOut = dx < 0 && speed >= FLING_SPEED && movedOut >= FLING_MIN_PX;
    const shouldClose = axis === 'x' && (movedOut >= w * OPEN_RATIO || movedOut >= OPEN_PX || fastOut);
        if (shouldClose) {
            if (currentCloseFn) currentCloseFn();
        } else {
            settle(0, 200);
            if (sessWinRefs) veilOf(sessWinRefs.modal, String(VEIL_MAX));
            setTimeout(() => { if (p) p.style.transition = ''; }, 220);
        }
    };

    window.addEventListener('touchstart', onStart, { passive: true, capture: true });
    // 必须是 non-passive：只有这里能 preventDefault 真正取消浏览器的滚动/选择/原生手势。
    window.addEventListener('touchmove', onMove, { passive: false, capture: true });
    window.addEventListener('touchend', onEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', onEnd, { passive: true, capture: true });
    return true;
}
