import { OFAI, toast } from '../src/state.js';
import { $ } from './dom.js';
import { iconSvg } from './icons.js';
import {
    bindConversationUi,
    maybeScrollOverlay,
    pinOverlayConversation,
    refreshAssistantMessage,
    renderMessageList,
} from './conversation.js';
import { workerTypeLabel } from './labels.js';
import { ensureOverlayHost, mountOverlayShell, registerOverlayLayout, syncOverlayLayouts } from './overlay-shell.js';
import {
    acquireInstance,
    activateInstance,
    aliveInstanceIds,
    closeAllInstances,
    collapseOtherKinds,
    destroyInstance,
    hideOverlayTabs,
    isInstanceAlive,
    isTabActive,
    openTab,
    overlayViewIsShown,
    registerOverlayTab,
    requestOverlayClose,
    showOverlayTabs,
    syncTabBar,
} from './overlay-tabs.js';
import { mountInputShield, restoreTavernFocusIfDesktop } from './shield.js';
import { attachFloatWindow } from './float-window.js';

function statusText(worker) {
    if (!worker) return '';
    if (worker.status === 'running') return '运行中';
    if (worker.status === 'success' || worker.status === 'done') return '完成';
    if (worker.status === 'cancelled') return '已取消';
    if (worker.status === 'interrupted') return '已中断';
    if (worker.status === 'failed') return '失败';
    return worker.status || '';
}

/** 「继续」：给被中断的代理补一句话让它接着做（和 send_message 同一条路，见 agents.js 的 steerWorker）。 */
function resumeButton(worker, onExtra) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ofai-header-btn';
    btn.innerHTML = iconSvg('rotate-ccw', 14);
    btn.setAttribute('aria-label', '继续这个子 Agent');
    btn.title = '让它接着把没做完的部分做完（不会重头再来）';
    btn.onclick = (e) => {
        if (onExtra) onExtra(e);
        e.preventDefault();
        e.stopPropagation();
        import('../src/agents.js')
            .then((m) => m.steerWorker(worker.handle, '接着把刚才没做完的部分做完，做完再交结论。'))
            .catch(() => {});
    };
    return btn;
}

function visibleWorkers() {
    const list = Array.isArray(OFAI.workers) ? OFAI.workers : [];
    const running = list.filter((w) => w.status === 'running');
    const recent = list.filter((w) => w.status !== 'running' && Date.now() - (w.finishedAt || 0) < 30000);
    // 被中断的代理**不算过期**：它保留会话，可以继续（对齐 DSH 的 interrupt 语义 —— 停的是这一轮，
    // 不是这个代理）。要是 30 秒后跟别的一样从面板上消失，用户就再也点不到它、只能靠主对话转达了。
    const interrupted = list.filter((w) => w.status === 'interrupted');
    // 曾经这里有一条"当前展开的 handle"，因为面板是单例、只有那一个能显示。
    // 多实例之后"谁开着"由实例仓库说了算 ⇒ 这里改成把**所有还活着的 agent 实例**
    // 对应的 worker 都列进 dock（不然"开着但停靠在下面列表里"的那些会从列表里消失）。
    const opened = aliveInstanceIds('agent')
        .map((id) => findWorker(handleOfTabId(id)))
        .filter(Boolean);
    const seen = new Set();
    const out = [];
    [...running, ...interrupted, ...opened, ...recent].forEach((w) => {
        if (!w || seen.has(w.handle)) return;
        seen.add(w.handle);
        out.push(w);
    });
    return out;
}

function findWorker(handle) {
    return (OFAI.workers || []).find((w) => w.handle === handle) || null;
}

/**
 * 历史卡片 → 能打开的那份"会话"。
 *
 * 为什么要有这一层：worker（实时会话）只在内存里，卡片是**持久化**的。刷新页面、换设备、
 * 或者会话被重开之后，卡片还在、worker 没了 —— 以前 openAgentOverlay 落到最后那个
 * `if (!worker) return` 就**静默什么都不做**，用户看到的是"「打开」点了没反应"。
 * 卡片里至少存着编号 / 标题 / 类型 / 状态 / 返回原文；新卡片还存了提示词与完整过程
 *（见 agents.js 的 finishCard）。用这些把面板照常打开，标成「回看」即可。
 */
function reviveWorkerFromCard(handle) {
    const key = String(handle || '');
    if (!key) return null;
    const msg = (OFAI.convHistory || []).find((m) => m && m.kind === 'subagent_card' && String(m.handle) === key);
    if (!msg) return null;
    const raw = String(msg.payload || '').trim();
    const status = msg.status === 'success' ? 'success' : (msg.status === 'cancelled' ? 'cancelled' : 'failed');
    const hist = Array.isArray(msg.convHistory) ? msg.convHistory.filter((m) => m && typeof m === 'object') : [];
    const convHistory = hist.length ? hist.slice() : [];
    if (!convHistory.length) {
        if (msg.prompt) convHistory.push({ role: 'user', content: String(msg.prompt), kind: 'parent_prompt' });
        if (raw) convHistory.push({ role: 'assistant', content: raw });
    }
    return {
        handle: key,
        title: msg.title || '子 Agent',
        type: msg.subagent_type || 'general',
        status,
        prompt: msg.prompt || '',
        result: status === 'success' ? raw : '',
        error: status === 'success' ? '' : raw,
        createdAt: msg.createdAt || 0,
        finishedAt: msg.finishedAt || 0,
        block: false,
        toolsMode: 'none',
        revived: true,
        convHistory,
    };
}

/** 子 agent 那一类标签的 id 口径（只有这一处拼，别的判断都引它）。 */
function agentTabId(handle) {
    return 'agent:' + String(handle || '');
}

/** agent 标签 id → handle。 */
function handleOfTabId(id) {
    return String(id || '').replace(/^agent:/, '');
}

// ── 多实例：一个 handle 一个实例 ─────────────────────────────────────────────
// 每实例一份**自己的 DOM**（一层 .ofai-tab-pane + 它里面那份内容区），一次只让当前那一个
// 显示，其余 hidden 但不销毁 —— 这就是"保活"那件事的落点。
// 面板本身仍然是每类一个（#ofai-agent-overlay）：定位 / 弹出 / 停靠 / 标签栏挂载那一套几何
// 只该有一份（见 overlay-tabs.js 顶部那段说明）。
const agentInstances = new Map();   // handle -> { tabId, node, body, close }

/** agent 实例的内容区 id 序号（从 1 起，一个实例一个）。 */
let agentBodySeq = 0;

/**
 * 造一个 agent 实例（只造一次；之后由实例仓库按 LRU 保活 / 卸载）。
 *
 * DOM 形状：一层 `.ofai-tab-pane.ofai-agent-pane`（它就是这一实例的滚动容器，见 styles.css），
 * 里面是完整的一块"面板内容"：head（标题/元信息/动作区）+ 内容区。
 * 为什么 head 也放进实例里：标题和右上角那个叉是**跟着内容**的（切到甲代理就该看见甲的标题、
 * 点那个叉关的也是甲这一块）。共用一条 head 的话，两个实例会互相改对方的标题 ——
 * 单例时看不出来，多实例必然串。
 *
 * ⚠️ 老 id `ofai-agent-overlay-conv` 现在**归共用内容区**（mountAgentPanel 写下的那个），
 * 实例的内容区各用 `ofai-agent-overlay-conv-<序号>` —— 同一个 id 出现两次时
 * `getElementById` 只会认其中一个，那就等于"按老 id 找容器"这件事在多实例下必然认错。
 * conversation.js 那几处按老 id 找的（overlayConvEl）取的正是那一个**共用的滚动容器**，
 * 对"收到消息滚到底"这个用途是对的。
 */
function buildAgentInstance(handle) {
    const overlay = document.getElementById('ofai-agent-overlay');
    if (!overlay) return null;
    // ⚠️ 必须按 **id** 找那个共用容器，不能按类名 `.ofai-agent-overlay-conv`：
    // 每个实例自己的内容区也带这个类，第二个实例会被塞进**第一个实例的内容区里**
    //（实测就是这样：实例套实例、id 也对不上）。共用容器那个 id 是 mountAgentPanel 写下的。
    const conv = document.getElementById('ofai-agent-common-conv');
    if (!conv) return null;
    const tabId = agentTabId(handle);
    const node = document.createElement('div');
    node.className = 'ofai-tab-pane ofai-agent-pane';
    node.dataset.ofaiPaneId = tabId;
    node.dataset.ofaiPaneKind = 'agent';
    node.innerHTML = ''
        + '<div class="ofai-agent-overlay-head">'
        + '<div class="ofai-agent-overlay-title"></div>'
        + '<div class="ofai-agent-overlay-meta"></div>'
        + '<div class="ofai-agent-overlay-actions"></div>'
        + '</div>';
    const body = document.createElement('div');
    body.className = 'ofai-conv ofai-agent-overlay-conv';
    body.id = 'ofai-agent-overlay-conv-' + (++agentBodySeq);
    body.setAttribute('aria-readonly', 'true');
    node.appendChild(body);
    conv.appendChild(node);
    // 每个实例自己一份绑定：只读对话区那套 UI（折叠 / 选中）不共用状态。
    bindConversationUi(body);
    const inst = { tabId, node, body, close: null };
    agentInstances.set(handle, inst);
    return inst;
}

/** 这一个 handle 现在还有实例吗（标签层靠它画"快捷方式"浅色态）。 */
function agentInstanceOf(handle) {
    return agentInstances.get(String(handle || '')) || null;
}



/**
 * 子 agent 悬浮窗的布局（停靠 / 弹出到侧栏左边）。
 * 几何计算已抽到 overlay-shell.js 共用 —— 文件预览用的是同一套，否则两个壳迟早走歪。
 */
export function syncAgentOverlayLayout() {
    syncOverlayLayouts();
}

export function mountAgentPanel(sidebar) {
    if (!sidebar) return;
    const conv = $('ofai-conv');
    if (!conv) return;
    const host = ensureOverlayHost('ofai-conv-host');
    if (!host) return;

    // 壳从共用模块建（DOM 结构与类名与以前逐字相同）。**每类一个壳**，实例在它里面
    // （见 ui/overlay-tabs.js 顶部"多实例"那段：定位/弹出/停靠/标签栏挂载只该有一份）。
    const shell = mountOverlayShell({
        id: 'ofai-agent-overlay',
        kind: 'agent',
        host,
        // 点遮罩 = 关掉整块面板（和面板右上那个叉同一个语义，交给标签层分发）
        onScrim: () => requestOverlayClose('agent'),
        onEscape: onOverlayKeyLike,
    });
    const overlay = shell.overlay;
    // 给共用内容区一个**稳定的 id**：实例都往它里面挂（每个实例一层 .ofai-tab-pane）。
    // 为什么要有这个 id：实例自己的内容区也带 `-conv` 这个类，第二个实例若按类名去找挂载点，
    // 就会挂进**第一个实例**的内容区里（实测踩过：实例套实例、老 id 还对不上）。
    // ⚠️ 这个名字是**新起的共用名**，不能叫 ofai-agent-overlay-conv（那个老名字留给第一个实例的
    // 内容区，见 buildAgentInstance；同 id 出现两次会让 getElementById 认错那一个）。
    // 测试台 ㉔A0d 断言"面板第 3 个孩子 = 那个共用内容区"，它按 **id** 认门，所以这个名字得定死。
    shell.body.id = 'ofai-agent-common-conv';
    // 护盾挂在 overlay 自己身上，而不是侧栏上：overlay-shell 会在「停靠侧栏内」和
    // 「弹到侧栏左边」之间把它在 #ofai-conv-host 与 body 之间来回搬（applyOne 里
    // parent.insertBefore(overlay, sidebar)）—— 弹出时它是 body 的子节点、是侧栏的**兄弟**，
    // 挂在侧栏上就盖不住它了。挂在 overlay 上，搬到哪跟到哪。
    mountInputShield(overlay);
    // 电脑端模态态：接上浮动窗（拖组头移动 / 八向缩放 / 双击最大化 / 点谁谁上来），
    // 几何存 OFAI.settings.floatGeom.agent。窄屏与 popout 态由 float-window 自己摘干净。
    attachFloatWindow(overlay, 'agent');
    registerOverlayLayout({
        overlay,
        // isOpen 问的是"这一块现在该不该显示"：选中了子 agent 那一条标签、且没被减号藏起来。
        // 与实例无关（一次只显示一个实例），所以这里一个字没改。
        isOpen: () => overlayViewIsShown('agent'),
        // ⚠️ 这里**不再**传 scrollSel：滚动位置现在由每个实例**自己**的 bodyEl 负责
        // （见 overlay-tabs.js 的 restoreScrollOfActive，按实例 id 记）。
        // 传一个全局选择器会在弹出/停靠搬动时把**别的**实例的 scrollTop 读出来写回去。
        // 电脑端走模态窗（用户口径"单独的模态窗"），手机端仍旧是侧栏内部整块替换。
        // 用 modalWhen 而不是 modalOnDesktop：组操作里那颗 ⧉ 可以把这块面板"停靠回侧栏"
        // （dockview 的 Float / Dock 那一对），默认仍是浮动 —— 见 state.js 的 OFAI.floatGroups。
        modalWhen: () => OFAI.floatGroups?.agent !== false,
    });

    // 把子 agent 这一块注册成"一个视图"，交给共用的标签栏管切换 / 关闭 / 隐藏。
    // ⚠️ 多实例：allowMultiTab() 恒真 ⇒ 一个 handle 一条标签，各开各的、互不替换。
    registerOverlayTab({
        kind: 'agent',
        label: '子agent',
        // "这一块内容还在不在"：还有活着的实例就算在（面板开关位只表示"用户想开着"）
        isOpen: () => !!OFAI.agentOverlayOpen,
        openRequested: () => !!OFAI.agentOverlayOpen,
        // ref 是标签层传回来的那个标识（worker.handle）；从别的入口直接调时不传
        open: (ref) => openAgentOverlay(ref),
        // 实例已经被卸载之后再点它那条标签 ⇒ 重新加载（用户口径："点了就重新加载"）
        reopen: (ref) => openAgentOverlay(ref),
        bodyEl: (id) => {
            const inst = agentInstanceOf(handleOfTabId(id));
            return inst ? inst.body : null;
        },
        // 标签自己的叉：卸掉**这一个**实例（内容 / 监听 / DOM 全清），别的不受影响
        closeInstance: (id) => destroyInstance('agent', id),
        close: () => collapseAgentOverlay(),
        // 标签层判"这条标签要不要画成快捷方式"就靠它
        hasInstance: (id) => isInstanceAlive('agent', id),
        // 手机端"同时只开一个"：被别的面板挤掉时走这里（标签层不直接改我们的状态位）
        forceStop: () => { OFAI.agentOverlayOpen = false; closeAllInstances('agent'); renderAgentPanel(); },
        allowMultiTab: () => true,
        extraAliveIds: () => aliveInstanceIds('agent'),
    });

    // 停靠条（输入框上方那一条）不再有了：用户口径「下面输入栏上方的也隐藏掉，
    // 子 agent 状态给窗口统一管理」。入口只剩标题栏那颗「子 Agent」按钮。
    // 旧版本留下的 DOM 在这儿摘掉，免得热更新之后还挂着一条。
    const oldDock = $('ofai-agent-dock');
    if (oldDock) oldDock.remove();
    renderAgentPanel();
}

/**
 * 给共用壳的 Escape 回调：关掉子 agent 这一块。
 * "是不是当前那一个"的判断**不在这里** —— Esc 收成标签层那一处监听之后，
 * 只有"当前视图"的回调会被调到，所以这里不需要（也**不该**）再加
 * `isTabActive('agent', agentTabId(handle))` 那种守卫：面板显示着、但标签 id 对不上/句柄为空时，
 * 那种守卫会让 Esc 变成空操作（这一次回归就是这么来的）。
 */
function onOverlayKeyLike() {
    if (!OFAI.agentOverlayOpen) return;
    collapseAgentOverlay();
}

/** 卸掉一个 agent 实例：在视图这一侧把它的记录删掉（DOM 由实例仓库收）。 */
function dropAgentInstance(handle) {
    const key = String(handle || '');
    const inst = agentInstances.get(key);
    if (!inst) return;
    agentInstances.delete(key);
}

export function collapseAgentOverlay() {
    OFAI.agentOverlayOpen = false;
    renderAgentPanel();
    // 收起子 agent 面板 = 关掉一块酒保面板：光标还给酒馆那边（手机不还）。
    // 这个函数就是本面板"关掉整块面板"的入口（面板的叉 / 点遮罩 / Esc 都走它），
    // 所以放在这里不会漏掉路径；它只在真的从"开着"变"关着"时才被调到。
    restoreTavernFocusIfDesktop();
}

/* ── 窗口统一管理：子 agent 的入口与状态 ─────────────────────────────────────
 *
 * 用户口径：「隐藏掉这些绿色的块，转而在上面新增子agent按钮，没有时不显示。
 * 点击和"正在运行的脚本"的效果一样。下面输入栏上方的也隐藏掉。子agent状态给窗口统一管理。」
 *
 * 所以这里不再有"对话里的卡片 / 输入框上方的停靠条"两个入口，只剩标题栏一颗按钮：
 * 颗数当徽标、有在跑的就转圈，点一下把**所有**子 agent 一次性摆进窗口（一个 handle 一条标签），
 * 之后切谁、看谁、停谁都在窗口里（标签栏 + 面板头）。
 */

/**
 * 现在一共"有"哪些子 agent：内存里活着的 worker + 历史卡片里记着的，按 handle 去重。
 * 为什么要连历史卡片一起算：卡片不再渲染之后，按钮就是**唯一**入口；
 * 只看内存的话，刷新一次页面按钮就消失了，那些跑完的子 agent 再也点不开。
 * 顺序：内存里的（正在跑/刚跑完）在前，历史卡片按时间倒序在后。
 */
export function agentEntries() {
    const seen = new Set();
    const out = [];
    const push = (handle, title, type, status, live, ref) => {
        const h = String(handle || '');
        if (!h || seen.has(h)) return;
        seen.add(h);
        out.push({
            handle: h, title: title || '子 Agent', type: type || '', status: status || '', live: !!live,
            createdAt: Number((ref && ref.createdAt) || 0),
            finishedAt: Number((ref && ref.finishedAt) || 0),
            // 原始对象：列表要算 tok / 时长 / 摘要，这些只有 worker 本体或卡片本身才有
            ref: ref || null,
        });
    };
    (OFAI.workers || []).forEach((w) => {
        if (!w) return;
        push(w.handle, w.title, w.type, w.status, true, w);
    });
    [...(OFAI.convHistory || [])].reverse().forEach((m) => {
        if (!m || m.kind !== 'subagent_card') return;
        push(m.handle, m.title, m.subagent_type, m.status, false, m);
    });
    return out;
}

/** 标题栏那颗按钮要的两个数。 */
export function subagentSummary() {
    const list = agentEntries();
    const running = (OFAI.workers || []).filter((w) => w && w.status === 'running').length;
    return { total: list.length, running };
}

// 上一次播报过的状态签名。流式刷新时 refreshAgentStream 每个 chunk 都会进来，
// 状态没变就不许发事件 —— 否则按钮那边每个 token 都要重画一次。
let lastAgentStateSig = '';
function notifyAgentState() {
    let sig = '';
    try {
        sig = agentEntries().map((e) => e.handle + ':' + e.status).join('|')
            + '#' + String(OFAI.agentOverlayHandle || '')
            + '#' + (OFAI.agentOverlayOpen ? '1' : '0');
    } catch { sig = ''; }
    if (sig !== lastAgentStateSig) {
        lastAgentStateSig = sig;
        try {
            window.dispatchEvent(new CustomEvent('ofai-agent-state'));
        } catch { /* 播报失败不影响面板本身 */ }
    }
    // 列表页开着的话顺手跟上（内部自己判"签名没变就不动"）
    try { paintListIfStale(); } catch { /* 列表没开着就什么都不用做 */ }
}

/**
 * 列表页那条"标签"的 id 口径。它不是任何一个 worker，走的是同一套实例/标签机制，
 * 所以留一个不可能和真 handle 撞车的名字（真 handle 都是 ofai_ 开头）。
 */
const LIST_HANDLE = '__list__';

/**
 * 标题栏那颗按钮点下去干的事：**开一个列表页**（不是把所有会话一次性摊成 N 条标签）。
 *
 * 用户口径：「不应该一次性打开这么多，而是应该学 DeepSeek harness 一样，点击按钮后打开图里这样的内容」
 * —— 一行一个子 agent：状态点、标题、副标题（类型 · 状态 · 最后一句）、tok、时长、一个 ›。
 * 点某一行才把那一行开成标签（列表这一条标签留着不关，随时点回来）。
 */
export function openAgentList() {
    OFAI.agentOverlayOpen = true;
    OFAI.agentOverlayHandle = LIST_HANDLE;
    collapseOtherKinds('agent');
    const tabId = agentTabId(LIST_HANDLE);
    const existed = isInstanceAlive('agent', tabId);
    acquireInstance('agent', tabId, {
        create: () => buildAgentInstance(LIST_HANDLE),
        bodyEl: () => { const i = agentInstanceOf(LIST_HANDLE); return i ? i.body : null; },
        close: () => dropAgentInstance(LIST_HANDLE),
    });
    activateInstance('agent', tabId);
    const tid = openTab('agent', { id: tabId, label: '子 Agent' });
    const el = document.querySelector('#ofai-overlay-tabbar .ofai-tab[data-ofai-tab-id="' + cssEscapeAttr(tid) + '"]');
    if (el) el.dataset.ofaiTabRef = LIST_HANDLE;
    showOverlayTabs('agent');
    const inst = agentInstanceOf(LIST_HANDLE);
    if (inst) paintAgentList(inst);
    syncOverlayLayouts();
    syncTabBar();
    return true;
}

/** 兼容旧名字：外面（含旧探针）还这么叫。 */
export function openSubagentWindow() {
    return openAgentList();
}

/**
 * 打开子 agent 悬浮窗。
 * ref 是**标签栏传回来的**那个标识（worker.handle）；从别的入口直接调时不传。
 *
 * 多实例这一轮：一个 handle 一个实例。已经活着的那个**直接显示**（内容一点不重画，
 * 滚动位置保住）；没有实例才现造一个（造完顺手 `syncOverlayLayouts` 让它显形）。
 */
export function openAgentOverlay(ref) {
    const want = String(ref || OFAI.agentOverlayHandle || '');
    // ⚠️ 指名道姓要某个 handle 时，**绝不能**退到"随便找一个"：
    // 以前这条链是 findWorker(想开的) || findWorker(上次的) || 可见的第一个 || 第一个，
    // 于是点 A 的卡片、A 不在内存里，就把 B（正在跑的那个）给开了 —— 用户点的是 A，看到的是 B。
    // 现在的规矩：给了 handle 就只认这个 handle（实时 → 历史卡片）；没给才走兜底。
    const worker = want
        ? (findWorker(want) || reviveWorkerFromCard(want))
        : (findWorker(OFAI.agentOverlayHandle) || visibleWorkers()[0] || (OFAI.workers || [])[0] || null);
    if (!worker) {
        // 以前这里是裸 return：点了没反应，用户只能反复点。至少要说得出来为什么。
        console.warn('[ofai] 打不开子 Agent：内存里没有这个 handle，历史卡片里也没有', want);
        toast('error', '这条子 Agent 的会话没留存（编号 ' + (want || '未知') + '）');
        return;
    }
    OFAI.agentOverlayHandle = worker.handle;
    OFAI.agentOverlayOpen = true;
    // 手机端：打开子 agent 就收起文件预览（用户口径"同时只开一个"）
    collapseOtherKinds('agent');
    const tabId = agentTabId(worker.handle);
    const existed = isInstanceAlive('agent', tabId);
    // 实例仓库：活着就复用（提到最近用过），没有就现造一个；上限由 KEEP_ALIVE_MAX 收口
    acquireInstance('agent', tabId, {
        create: () => buildAgentInstance(worker.handle),
        bodyEl: () => { const i = agentInstanceOf(worker.handle); return i ? i.body : null; },
        close: () => dropAgentInstance(worker.handle),
    });
    activateInstance('agent', tabId);
    // 标签固定成 agent:<handle> —— 同一个 agent 反复打开只会复用同一条标签。
    // 斜体那套"预览态"是文件预览的语义，子 agent 这一侧不掺和（标签层按固定态画的）。
    const tid = openTab('agent', {
        id: tabId,
        label: workerTypeLabel(worker.type) ? workerTypeLabel(worker.type) + ' · ' + (worker.title || '子 Agent') : (worker.title || '子 Agent'),
    });
    // 标签上记住"这一条对应哪个 handle"：点它切回来时靠这个 ref 把实例找回来
    const el = document.querySelector('#ofai-overlay-tabbar .ofai-tab[data-ofai-tab-id="' + cssEscapeAttr(tid) + '"]');
    if (el) el.dataset.ofaiTabRef = worker.handle;
    showOverlayTabs('agent');
    // 只有"新造出来"的实例需要画内容；复用的那一个 DOM 原样在，**一行都不重画**
    // （这正是用户要的"切回来内容立刻在，没有重新渲染的痕迹"）
    if (!existed) {
        const inst = agentInstanceOf(worker.handle);
        if (inst) paintOverlay(inst, worker, { force: true });
    }
    // 实例显形/隐藏由标签层统一算（一次只显示当前那一个）
    syncOverlayLayouts();
    syncTabBar();
}

/** 属性选择器里要用的转义（handle 里可能有引号/反斜杠）。 */
function cssEscapeAttr(s) {
    return String(s).replace(/["\\]/g, '\\$&');
}



/* ── 列表页：一行一个子 agent ───────────────────────────────────────────────────
 *
 * 照着 DeepSeek harness 那个会话列表画的：左边状态点、中间标题+副标题、右边 tok 与时长、
 * 末尾一个 ›。点一行 = 把那一行开成标签（见 openAgentOverlay），列表这条标签留着。
 *
 * 数字口径：tok 是**估算**（handle 上没有记账，只有正文/思考/工具结果的字符数，
 * 按 4 字符 ≈ 1 token），所以前面带"≈"；时长是 createdAt→finishedAt 的真实毫秒数，
 * 还在跑的按"到现在"算。宁可标个 ≈，也不假装它是 provider 报的 completion_tokens。
 */
function fmtTok(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(v);
}

function fmtDur(ms) {
    const t = Math.max(0, Math.round(Number(ms) || 0));
    const s = Math.round(t / 1000);
    if (s < 60) return s + '秒';
    const m = Math.floor(s / 60);
    if (m < 60) return m + '分' + (s % 60 ? (s % 60) + '秒' : '');
    return Math.floor(m / 60) + '小时' + (m % 60 ? (m % 60) + '分' : '');
}

/** 粗略 token 数：整段会话里出现过的所有字（正文/思考/工具参数/工具结果）÷ 4。 */
function estimateTokens(ref) {
    if (!ref) return 0;
    let chars = 0;
    const add = (v) => { if (typeof v === 'string' && v) chars += v.length; };
    (ref.convHistory || []).forEach((m) => {
        if (!m) return;
        add(m.content);
        (m.parts || []).forEach((p) => {
            if (!p) return;
            add(p.text);
            add(p.result);
            if (p.args) { try { add(JSON.stringify(p.args)); } catch { /* 循环引用就跳过 */ } }
        });
    });
    add(ref.prompt);
    add(ref.payload);
    add(ref.result);
    add(ref.error);
    return Math.ceil(chars / 4);
}

/** 行副标题：类型 · 状态 · 最后说到哪儿（一句话截断）。 */
function agentRowSubtitle(e) {
    const bits = [];
    const type = workerTypeLabel(e.type);
    if (type) bits.push(type);
    bits.push(({ running: '运行中', success: '完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' })[String(e.status || '')] || '完成');
    const ref = e.ref || {};
    let tail = '';
    const hist = Array.isArray(ref.convHistory) ? ref.convHistory : [];
    for (let i = hist.length - 1; i >= 0 && !tail; i--) {
        const m = hist[i];
        if (!m) continue;
        if (typeof m.content === 'string' && m.content.trim()) tail = m.content.trim();
        else {
            const t = (m.parts || []).filter((p) => p && p.kind === 'text' && p.text).map((p) => p.text).join(' ');
            if (t.trim()) tail = t.trim();
        }
    }
    if (!tail) tail = String(ref.prompt || ref.payload || '').trim();
    tail = tail.replace(/\s+/g, ' ');
    if (tail.length > 60) tail = tail.slice(0, 60) + '…';
    if (tail) bits.push(tail);
    return bits.join(' · ');
}

function buildAgentRow(e) {
    const row = document.createElement('div');
    row.className = 'ofai-agents-row' + (e.status ? ' is-' + e.status : '');
    row.dataset.agentHandle = e.handle;
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.title = (e.title || '子 Agent') + '（编号 ' + e.handle + '）';
    const dot = document.createElement('span');
    dot.className = 'ofai-agents-dot';
    const main = document.createElement('div');
    main.className = 'ofai-agents-row-main';
    const t = document.createElement('div');
    t.className = 'ofai-agents-row-title';
    t.textContent = e.title || '子 Agent';
    const sub = document.createElement('div');
    sub.className = 'ofai-agents-row-sub';
    sub.textContent = agentRowSubtitle(e);
    main.appendChild(t);
    main.appendChild(sub);
    const num = document.createElement('div');
    num.className = 'ofai-agents-row-num';
    const tok = estimateTokens(e.ref);
    const l1 = document.createElement('div');
    l1.textContent = tok ? '≈' + fmtTok(tok) + ' tok' : '';
    const started = Number(e.createdAt) || 0;
    const ended = Number(e.finishedAt) || (e.status === 'running' ? Date.now() : 0);
    const l2 = document.createElement('div');
    l2.textContent = (started && ended && ended >= started) ? fmtDur(ended - started) : '';
    num.appendChild(l1);
    num.appendChild(l2);
    const chev = document.createElement('div');
    chev.className = 'ofai-agents-row-chev';
    chev.textContent = '›';
    row.appendChild(dot);
    row.appendChild(main);
    row.appendChild(num);
    row.appendChild(chev);
    const open = () => {
        try { openAgentOverlay(e.handle); } catch (err) { console.error('[ofai] 打开子 Agent 失败', e.handle, err); }
    };
    row.addEventListener('click', open);
    row.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault();
        open();
    });
    return row;
}

function paintAgentList(inst) {
    if (!inst || !inst.node) return;
    const body = inst.body;
    if (!body) return;
    // 按时间倒序（新的在上）；没有时间的按登记顺序垫后
    const list = agentEntries().slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const running = (OFAI.workers || []).filter((w) => w && w.status === 'running').length;
    const titleEl = inst.node.querySelector('.ofai-agent-overlay-title');
    const metaEl = inst.node.querySelector('.ofai-agent-overlay-meta');
    if (titleEl) titleEl.textContent = '子 Agent';
    if (metaEl) metaEl.textContent = list.length
        ? ('共 ' + list.length + ' 个' + (running ? ' · ' + running + ' 个在跑' : ''))
        : '还没有子 Agent';
    body.dataset.ofaiWorker = LIST_HANDLE;
    body.classList.add('ofai-agent-list');
    body.innerHTML = '';
    if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'ofai-agents-empty';
        empty.textContent = '还没有子 Agent。让主对话派一个出去，这里就会出现。';
        body.appendChild(empty);
    } else {
        list.forEach((e) => body.appendChild(buildAgentRow(e)));
    }
    body.dataset.ofaiListSig = lastAgentStateSig;
}

/** 列表页只在"状态真的变了"时重画：renderAgentPanel 每个流式帧都会被调到，
 *  无条件重画会把列表的滚动位置和悬停高亮一起清掉。 */
function paintListIfStale() {
    const inst = agentInstances.get(LIST_HANDLE);
    if (!inst || !inst.body) return;
    if (inst.body.dataset.ofaiListSig === lastAgentStateSig) return;
    paintAgentList(inst);
}

function paintOverlay(inst, worker, opts) {
    const force = !!(opts && opts.force);
    if (!inst || !inst.node) return;
    const body = inst.body;
    // ⚠️ 按**内容标记**判断"要不要重画"，不能按 visible。
    // 面板被别的标签压住时（隐藏但没销毁）不能清空 DOM/重画消息列表，
    // 否则滚动位置就白保了 —— 用户切回来的那一刻会又跳回顶部。
    // force 只在"实例是刚造出来的"那一处为真（那时标记一定是空的，写出来是为了万一）。
    const sameWorker = !force && !!body && body.dataset.ofaiWorker === (worker.handle || '')
        && body.childElementCount > 0;
    if (!sameWorker) {
        // head 是**每实例一份**的（都在它自己的 .ofai-tab-pane 里）：
        // 切到哪个 agent 就看哪个的标题/动作，共享一条 head 的话两边会互相改对方的标题。
        const titleEl = inst.node.querySelector('.ofai-agent-overlay-title');
        const metaEl = inst.node.querySelector('.ofai-agent-overlay-meta');
        const actions = inst.node.querySelector('.ofai-agent-overlay-actions');
        if (titleEl) titleEl.textContent = worker.title || '子 Agent';
        if (metaEl) {
            const bits = [
                workerTypeLabel(worker.type),
                statusText(worker),
                worker.revived ? '回看（会话未留存）' : (worker.block ? '阻塞' : '异步'),
                worker.handle ? ('编号 ' + worker.handle) : '',
            ].filter(Boolean);
            metaEl.textContent = bits.join(' · ');
        }
        if (actions) {
            actions.innerHTML = '';
            if (worker.status === 'running') {
                const cancel = document.createElement('button');
                cancel.type = 'button';
                cancel.className = 'ofai-header-btn ofai-icon-btn';
                cancel.innerHTML = iconSvg('stop', 12);
                cancel.title = '取消这个子 Agent';
                cancel.setAttribute('aria-label', cancel.title);
                cancel.onclick = () => import('../src/agents.js').then((m) => m.cancelWorker(worker.handle)).catch(() => {});
                actions.appendChild(cancel);
            } else if (worker.status === 'interrupted') {
                actions.appendChild(resumeButton(worker));
            }
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'ofai-agent-overlay-close ofai-icon-btn';
            close.innerHTML = iconSvg('x', 15);
            // 这是**整个面板的叉**（像浏览器窗口自己的叉）：把这一块面板整个关掉。
            // 走标签层分发（不走 collapseAgentOverlay 本身）—— 这样"关整个面板"的语义
            // 只有一份实现，标签自己的叉才好跟它区分开（用户明确纠正过这件事）。
            close.title = '关闭整个面板';
            close.onclick = () => requestOverlayClose('agent');
            actions.appendChild(close);
        }
        if (body) {
            body.dataset.ofaiWorker = worker.handle || '';
            renderMessageList(body, worker.convHistory || [], { readOnly: true, pin: true });
        }
    }
    // 显示的判定交给标签层（选中这一条标签 + 没被减号藏起来），这里不再自己写 ofai-open：
    // 以前那种写法在"两个面板共用一块区域"之后会跟 overlay-shell 打架。
    syncOverlayLayouts();
}

export function renderAgentPanel(opts) {
    const workers = visibleWorkers();
    // 状态只播报给标题栏那颗按钮（paintAgentBtn），这儿不再画任何常驻 UI
    notifyAgentState();
    // 列表页（__list__）不是 worker：它开着的时候，"内存里没有 worker"绝不能当成"窗口该关"
    // —— 否则子 agent 全部结束/被回收之后，列表会在下一次 renderAgentPanel 时自己消失。
    const listAlive = agentInstances.has(LIST_HANDLE);
    const worker = findWorker(OFAI.agentOverlayHandle) || workers[0] || null;
    if (OFAI.agentOverlayOpen && worker && OFAI.agentOverlayHandle !== LIST_HANDLE) OFAI.agentOverlayHandle = worker.handle;
    if (OFAI.agentOverlayOpen && !worker && !listAlive) OFAI.agentOverlayOpen = false;
    // 多实例：**每一个活着的实例各自重画自己那一份**（谁都不许去动别人的 DOM）。
    // 单例阶段这里只画"当前那一个"；现在按实例 id 遍历，切回去的那一个内容原样在。
    let painted = false;
    agentInstances.forEach((inst, handle) => {
        if (handle === LIST_HANDLE) { painted = true; return; }   // 列表由 paintListIfStale 管
        const w = findWorker(handle);
        if (!w) return;
        painted = true;
        paintOverlay(inst, w, {});
    });
    if (!painted) syncOverlayLayouts();
    if (opts && opts.pin && OFAI.agentOverlayOpen) pinOverlayConversation();
}

export function refreshAgentStream(worker) {
    if (!worker) {
        renderAgentPanel();
        return;
    }
    notifyAgentState();
    // 多实例：流式刷新要刷**这一个 handle 的实例**（别人一个都不许碰）。
    const inst = agentInstanceOf(worker.handle);
    if (!inst) return;
    const body = inst.body;
    if (!body) return;
    body.dataset.ofaiWorker = worker.handle || '';
    const draft = [...(worker.convHistory || [])].reverse().find((m) => m.role === 'assistant');
    if (!draft) {
        paintOverlay(inst, worker, {});
        return;
    }
    const titleEl = inst.node.querySelector('.ofai-agent-overlay-title');
    const metaEl = inst.node.querySelector('.ofai-agent-overlay-meta');
    if (titleEl) titleEl.textContent = worker.title || '子 Agent';
    if (metaEl) {
        metaEl.textContent = [workerTypeLabel(worker.type), statusText(worker), (worker.handle ? '编号 ' + worker.handle : '')]
            .filter(Boolean).join(' · ');
    }
    refreshAssistantMessage(draft, {
        container: body,
        history: worker.convHistory || [],
        readOnly: true,
    });
    // 只有"当前显示的那一个"才需要滚到底（别的实例是 hidden 的，滚了也白滚，
    // 而且 conversation.js 那套"贴底"状态是**单例**的，别人去滚会把它的状态搅乱）。
    if (isTabActive('agent', inst.tabId)) maybeScrollOverlay();
}
