import { closeAttachMenu, hasPendingAttachments, mountAttachUi, renderPendingAttachments } from '../src/attach.js';
import { sendMessage, stopGeneration } from '../src/generate.js';
import { countConversations, localDraftSnapshot, persistChromePrefs, readConversationRaw_, runActive, saveSettings, switchConversation } from '../src/persist.js';
import { flushPendingInserts, mountQuoteUi, renderPendingQuotes } from '../src/select-insert.js';
import { OFAI, isPreviewing, toast } from '../src/state.js';
import { runForConv } from '../src/runs.js';
import { abortWorkersForConversation } from '../src/agents.js';
import { abortWaitsAndWatches } from '../src/wait.js';
import { $, adjustLayout, applyDarkMode, fitSidebarToViewport, isMobileLayout, syncMobileViewport, updateSendBtn } from './dom.js';
import { installCommandSheet } from './cmd-sheet.js';
import { installKeyboardBlur } from './keyboard-blur.js';
import { renderAskHost } from './ask.js';
import { bindConversationUi, renderConversation, renderWelcome } from './conversation.js';
import { mountAgentPanel, renderAgentPanel, syncAgentOverlayLayout } from './agent-panel.js';
import { openSessionManager } from './session-manager.js';
import { iconEl, iconSvg } from './icons.js';
import { setOfaiSidebarVisible } from './hash-router.js';
import { installInlineInput } from './inline-input.js';
import { addLog, failToast, paintStatus } from './log.js';
import { mountFilePanel, refreshFileList, syncFileColumnLayout, syncFilePanelCollapsed, toggleFilePanel } from './files.js';
import { mountMentionUi, mentionKeydown, clearMentionCache } from './mention.js';
import { mountTodoBar, renderTodoBar } from './todos.js';
import { mountInputShield, restoreTavernFocusIfDesktop } from './shield.js';
import { installWindowTray, paintWindowTray, toggleWindowTray } from './window-tray.js';

function isCoarsePointer() {
    return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
}

/**
 * 打开侧栏（已经开着就什么都不做）。给「插入到光标处」这类"要先看到输入框"的操作调用。
 *
 * 为什么必须有这个：侧栏关着时整块被 translateX(100%) 推到屏幕右边外面，
 * 但里面的 #ofai-input 仍然存在。这时如果直接去 focus 它，浏览器为了让焦点元素
 * 可见会把整个文档横向滚过去 —— 用户看到的就是"点一下按钮，整个视口往右移"。
 * 所以顺序必须是：先把侧栏打开（它就回到视口内了），再插字、再 focus。
 */
export function openSidebar() {
    // 同样以类名为准：标志为 true 但类名没上，说明上次没真正打开，得重新走一遍
    if (document.body.classList.contains('ofai-open') && sidebarReady()) return true;
    if (!sidebarReady()) {
        try {
            createSidebar();
        } catch (e) {
            addLog('侧栏打开失败', e.message || e);
            adjustLayout();
            return false;
        }
    }
    OFAI.sidebarOpen = true;
    OFAI.settings.lastSidebarOpen = true;
    try { setOfaiSidebarVisible(true, OFAI.currentConversationId); } catch { /* 地址同步失败不影响侧栏 */ }
    try { saveSettings(); } catch { /* ignore */ }
    adjustLayout();
    renderAgentPanel();
    // 桌面文件列是挂在侧栏里的第二块画布：开侧栏时也要让它按新状态同步露出来。
    try { syncFileColumnLayout(true); } catch { /* 文件面板还没挂 */ }
    return sidebarReady();
}

export function toggleSidebar() {
    // 以"界面上到底开着没有"为准，而不是 OFAI.sidebarOpen 那个标志：
    // 标志会因为创建失败、初始化顺序、外部改类名而和真实状态脱钩，
    // 一脱钩就变成"点一下没反应、要连点两次"，主栏位置也和侧栏对不上。
    const visuallyOpen = document.body.classList.contains('ofai-open') || OFAI.sidebarOpen;
    const next = !visuallyOpen;
    OFAI.settings.lastSidebarOpen = next;
    try { saveSettings(); } catch { /* ignore */ }
    try {
        if (next) {
            if (!sidebarReady()) createSidebar();
            else renderTodoBar();
            OFAI.sidebarOpen = true;
        } else {
            OFAI.sidebarOpen = false;
            // 收起侧栏 = 关掉一块酒保面板：把光标还给酒馆那边原来聚焦的元素
            // （手机不还 —— 还了会让软键盘自己弹出来）。
            // 只在"关"这条分支里调；adjustLayout()/renderAgentPanel() 那些每次都会跑的地方
            // 绝不能调，否则焦点会被反复抢回酒馆。
            //
            // 单独兜一层：还焦点会碰酒馆内部的元素，任何一处抛错都不该让"关侧栏"半途而废 ——
            // 一旦半途而废，类名没撤、标志已撤，下一次点击就会被判成"再关一次"，用户得连点两次。
            try { restoreTavernFocusIfDesktop(); } catch { /* 焦点还不了不影响开合 */ }
        }
    } catch (e) {
        OFAI.sidebarOpen = false;
        addLog('侧栏打开失败', e.message || e);
        failToast('无法打开侧栏。刷新页面后重试。', e);
        document.body.classList.remove('ofai-open');
    } finally {
        // 不管走哪条分支，几何和状态都必须在这里对齐一次
        adjustLayout();
        OFAI.sidebarOpen = document.body.classList.contains('ofai-open');
        try { setOfaiSidebarVisible(OFAI.sidebarOpen, OFAI.currentConversationId); } catch { /* 地址同步失败不影响侧栏 */ }
        renderAgentPanel();
        // 关／开侧栏的义务不只在侧栏本身：文件列挂在它内部，必须同一拍更新显隐与反向滑屉。
        // 不重算的话 body 上 ofai-filecol-on 会留在旧状态，只剩侧栏移动、文件列表像留在外面。
        try { syncFileColumnLayout(true); } catch { /* 文件面板还没挂 */ }
    }
}

/** 浏览器/系统返回到“酒保关闭”的历史条目：只收视觉壳，不再反向写历史（路由 applying=true 时同步函数自动让开）。 */
export function closeSidebarForRoute() {
    if (!(OFAI.sidebarOpen || document.body.classList.contains('ofai-open'))) return false;
    toggleSidebar();
    return !(OFAI.sidebarOpen || document.body.classList.contains('ofai-open'));
}

function sidebarReady() {
    const sb = $('ofai-sidebar');
    return !!(sb && sb.querySelector('#ofai-conv') && sb.querySelector('.ofai-input-area'));
}

/* ── 手机端那条横线：点一下 / 往下拖，收起整块主内容区 ──────────────────────
 * 手机上侧栏是"从底下推上来的一整页"（CSS：`translateY(100%)` → `0`），
 * 所以"收起"就是把它推回去。手指往下拖的时候整页跟着走 —— 不跟手就没有"抓到了"的感觉；
 * 松手两种结局：拖过 60px 就收，没拖够就弹回去；只是点一下（没移动）也收，
 * 因为用户口径是"点击和按住向下拖拽都可以把扩展的主内容区隐藏"。
 *
 * 只认 pointer 事件。桌面端这一行是 `display:none`（见 shell.css 手机断点块），
 * 到了这里也只会是手机。 */
function installSheetHandle(handle) {
    if (!handle) return;
    const side = () => document.getElementById('ofai-sidebar');
    let drag = null;
    let gripReleaseTimer = 0;
    // 手柄拖动/回弹期间底板必须让开：侧栏自己是不透明纸面，手拉走的只是这块纸。
    // 露出来的上方必须是真正的酒馆内容，不能再被一层看似“背景色”的 fixed 底板盖白。
    const armGrip = () => {
        if (gripReleaseTimer) { clearTimeout(gripReleaseTimer); gripReleaseTimer = 0; }
        document.body.classList.add('ofai-sheet-grip');
    };
    const releaseGripLater = (ms = 380) => {
        if (gripReleaseTimer) clearTimeout(gripReleaseTimer);
        gripReleaseTimer = setTimeout(() => {
            gripReleaseTimer = 0;
            document.body.classList.remove('ofai-sheet-grip');
        }, ms);
    };

    /* 收起：先把"手指最后停的位置"提交成一帧，再撤掉无过渡态、换成 100% ——
     * 这样它从当前位置继续往下滑。直接清掉内联 transform 会先跳回 0 再滑，
     * 看着像被弹了一下。最后清内联值，把位置交回 CSS（`body.ofai-open` 那条）。 */
    const 收起 = (fromDy) => {
        const sb = side();
        if (!sb || !document.body.classList.contains('ofai-open')) return;
        sb.style.transform = 'translateY(' + Math.round(fromDy) + 'px)';
        void sb.offsetHeight;
        sb.classList.remove('ofai-sheet-dragging');
        sb.style.transform = 'translateY(100%)';
        toggleSidebar();
        setTimeout(() => { const el = side(); if (el) el.style.transform = ''; }, 340);
        releaseGripLater();
    };

    handle.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        const sb = side();
        if (!sb) return;
        drag = { id: e.pointerId, y: e.clientY, dy: 0 };
        armGrip();
        sb.classList.add('ofai-sheet-dragging');
        try { handle.setPointerCapture(e.pointerId); } catch { /* 没有捕获也能拖 */ }
    });
    handle.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const sb = side();
        if (!sb) return;
        const dy = Math.max(0, e.clientY - drag.y);
        drag.dy = dy;
        // 拖动帧里只写一个东西：transform（合成层属性，不触发排版）
        sb.style.transform = 'translateY(' + Math.round(dy) + 'px)';
    });
    const 松手 = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        const dy = drag.dy;
        drag = null;
        const sb = side();
        if (!sb) return;
        if (dy > 60) { 收起(dy); return; }
        sb.classList.remove('ofai-sheet-dragging');
        if (dy < 6) { 收起(dy); return; }   // 点一下
        sb.style.transform = '';            // 没拖够：带过渡弹回原位
        releaseGripLater();
    };
    handle.addEventListener('pointerup', 松手);
    handle.addEventListener('pointercancel', 松手);
    handle.tabIndex = 0;
    handle.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); 收起(0); }
    });
}

export function createSidebar() {
    const existing = $('ofai-sidebar');
    if (existing && sidebarReady()) {
        renderTodoBar();
        return;
    }
    if (existing) existing.remove();
    const sb = document.createElement('div');
    sb.id = 'ofai-sidebar';
    sb.className = 'ofai-root';

    const dragH = document.createElement('div');
    dragH.id = 'ofai-drag-handle';
    let resizing = false;
    let rafId = null;
    let lastClientX = 0;
    let lastGeometryAt = 0;
    function stopResize() {
        if (!resizing) return;
        resizing = false;
        if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
        dragH.classList.remove('active');
        adjustLayout();
        ['sheld', 'top-bar', 'top-settings-holder'].forEach((id) => {
            const el = $(id);
            if (el) el.style.removeProperty('right');
        });
        const sidebar = $('ofai-sidebar');
        if (sidebar) sidebar.style.width = '';
        document.body.classList.remove('ofai-resizing');
        persistChromePrefs();
        // 拖动过程中不碰文件列 / 浮层的排版（它们要读矩形、要改一堆类），
        // 松手在这一帧统一对齐一次。
        try { syncFileColumnLayout(); } catch { /* 面板还没建 */ }
        try { syncAgentOverlayLayout(); } catch { /* 同上 */ }
    }
    dragH.addEventListener('pointerdown', (e) => {
        // 手机上侧栏宽度被 CSS 钉成 100%，拖它什么都不会变，只会在屏幕最左边冒出一条
        // 绿色指示条（用户截图里那条）。files.js 按**真实断点**往把手上挂 ofai-nodrag，
        // 这里再挡一道：合成事件 / 极早期的那一拍也进不来，不会有点亮和 ofai-resizing。
        if (dragH.classList.contains('ofai-nodrag')) return;
        resizing = true;
        lastClientX = e.clientX;
        dragH.classList.add('active');
        document.body.classList.add('ofai-resizing');
        // 合成事件（测试台里 dispatch 的那种）背后没有真指针，setPointerCapture 会抛，
        // 抛了就会变成页面级 JS 报错 —— 拖拽本身不依赖捕获（监听就挂在这个元素上），所以吞掉。
        try { dragH.setPointerCapture(e.pointerId); } catch { /* 没有真指针，忽略 */ }
        e.preventDefault();
    });
    dragH.addEventListener('pointermove', (e) => {
        if (!resizing) return;
        lastClientX = e.clientX;
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            // 节流：距上次几何更新太近才跳过这一帧。
            //   阈值取 8ms，是为了 120Hz 屏（8.3ms 一帧）下不要每帧都写一次样式；
            //   60Hz 下 rAF 本身间隔 16.7ms，这个判断永远放行。
            // ⚠️ 这里曾经写成 `now - lastGeometryAt > 22` —— 意思是"隔得久就跳过"。
            //   但拖动时主线程本来就忙，帧间隔恰恰会变大（实测能到 95ms），于是更新全被吞掉，
            //   表现就是"侧栏宽度拖不动"：实测从把手往左拖 120px，宽度只从 422px 变成 431px，
            //   十二次移动里只生效了一次。方向必须是"隔得太近才跳过"。
            const now = performance.now();
            if (now - lastGeometryAt < 8) return;
            lastGeometryAt = now;
            const nw = Math.max(300, Math.min(800, window.innerWidth - lastClientX));
            OFAI.sidebarWidth = nw;
            // 拖动帧里只写一个东西：`--ofai-w`。
            //   #ofai-sidebar 的 width 是 `var(--ofai-w)`；
            //   body.ofai-open 下 #sheld / #top-bar / #top-settings-holder / #WorldInfo 的
            //   `right` 与 `max-width` 也全是 `var(--ofai-w)`。
            // 以前这里每帧还额外写 4 个元素的内联 `right !important` 加侧栏自己的 width ——
            // 结果一样，但多了 6 次样式失效；更贵的是紧接着 syncFileColumnLayout() 里那次
            // getBoundingClientRect()：前面刚写完，读矩形就得强制同步布局（实测富内容
            // 一层 40 个 HTML 块时，这一帧能到 95ms）。
            //
            // 文件列 / 浮层的排版同步挪到 stopResize：它们要读矩形、要改一批类名和几何，
            // 每帧都做等于把省下来的布局又加回去。拖动时文件列的**位置**早就跟着
            // --ofai-w 走了（CSS 变量驱动），只有"够不够宽 / 要不要切模态"这种判断晚一拍，
            // 松手立刻对齐。
            document.body.style.setProperty('--ofai-w', nw + 'px');
        });
    });
    dragH.addEventListener('pointerup', stopResize);
    dragH.addEventListener('pointercancel', stopResize);

    const header = document.createElement('div');
    header.className = 'ofai-header';
    /* 顶栏左边那一格现在是**工作区入口**：原来写死的「酒保」标题撤掉了，
       那一行（工作区名 + 会话名·条数 + 管理）整体上移进标题栏。
       还是同一个 #ofai-ws-entry、同一个点击回调（打开会话管理器），只是换了个爹。 */
    const chrome = document.createElement('div');
    chrome.className = 'ofai-ws-chrome';
    chrome.id = 'ofai-ws-chrome';
    header.appendChild(chrome);
    const btns = document.createElement('div');
    btns.className = 'ofai-header-btns';

    /* ── 手机端那一行 ────────────────────────────────────────────────────
     * 用户口径：「整个顶栏不要有任何文字，只有三个交互按钮」——
     *   左：列表（三条横线）→ 打开左侧会话管理器
     *   中：一条浅灰横线（拖拽手柄）→ 点一下 / 按住往下拖，收起整块主内容区
     *   右：文件夹 → 打开右侧文件页
     * 这一行**只在手机断点显示**（`.ofai-mob-bar` 默认 `display:none`），
     * 电脑端仍旧是「标题 + 图标按钮」那一套，两边互不影响。
     * 工作区那一行和「文件」那一行在手机上也一起藏起来（见 shell.css 的手机断点块）——
     * 它们要干的事这两颗按钮都能干，留着只是白占两行。 */
    const mob = document.createElement('div');
    mob.className = 'ofai-mob-bar';
    const mobBtn = (icon, label, onClick) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ofai-mob-btn';
        b.appendChild(iconEl(icon, 20));
        b.title = label;
        b.setAttribute('aria-label', label);
        b.onclick = onClick;
        return b;
    };
    const menuBtn = mobBtn('menu', '会话管理器', () => { openSessionManager(); });
    menuBtn.id = 'ofai-mob-menu';
    const mobFiles = mobBtn('folder', '文件', () => {
        // 手机端的文件页就是右半边那一页：能等到面板就先铺缓存，再交给抽屉自己的滑入动画。
        import('./file-drawer.js')
            .then((M) => { (M.primeFileDrawer || (() => false))(); M.openFileDrawer(); })
            .catch((e) => { console.error('[ofai] 打开文件页失败', e); });
    });
    mobFiles.id = 'ofai-mob-files';
    const grip = document.createElement('div');
    grip.id = 'ofai-mob-handle';
    grip.setAttribute('role', 'button');
    grip.setAttribute('aria-label', '收起酒保：点一下，或按住往下拖');
    grip.title = '点一下或往下拖，收起酒保';
    const gripLine = document.createElement('span');
    gripLine.className = 'ofai-mob-grip';
    grip.appendChild(gripLine);
    mob.append(menuBtn, grip, mobFiles);
    header.appendChild(mob);
    installSheetHandle(grip);

    const mkBtn = (text, cls, onClick) => {
        const b = document.createElement('button');
        b.className = 'ofai-header-btn' + (cls ? ' ' + cls : '');
        b.textContent = text;
        b.onclick = onClick;
        return b;
    };
    // 导出/导入搬去会话管理器和设置页了：它们是“整份数据搬运”，属于低频、
    // 且要在动之前想一下的操作，不该跟设置/文件这种高频入口挤在标题栏。
    // 这个位置留给“正在运行脚本”——脚本在后台跑的时候，用户需要一个随时
    // 能看见、随时能停的地方，那才是标题栏该放的东西。
    // 子 Agent：没有子 agent 时整颗不显示（用户口径「没有时不显示」），有的话颗数当徽标、
    // 有在跑的就转圈 —— 完全是「正在运行的脚本」那颗的观感，点开也是同一个"管理窗口"的路子，
    // 只不过这边摆的是每个子 agent 的一条标签。
    const agentBtn = mkBtn('', 'ofai-agents-btn', () => {
        import('./agent-panel.js').then((M) => (M.openAgentList || M.openSubagentWindow)?.()).catch((e) => { console.error('[ofai] 打开子 Agent 窗口失败', e); });
    });
    agentBtn.id = 'ofai-agents-btn';
    agentBtn.appendChild(iconEl('layers', 14));
    agentBtn.title = '子 Agent';
    agentBtn.setAttribute('aria-label', agentBtn.title);
    agentBtn.hidden = true;
    agentBtn.style.display = 'none';
    btns.appendChild(agentBtn);
    paintAgentBtn();
    const runBtn = mkBtn('', 'ofai-script-run-btn', () => {
        import('./script-runner.js').then((M) => M.openScriptManager()).catch(() => { /* 打不开就算了 */ });
    });
    runBtn.id = 'ofai-script-run-btn';
    runBtn.appendChild(iconEl('loader', 14));
    runBtn.title = '正在运行的脚本';
    runBtn.setAttribute('aria-label', runBtn.title);
    btns.appendChild(runBtn);
    // 标题栏重建时把当前计数补上（函数声明会提升，末尾定义也能直接用）
    paintRunBtn();
    // 桌面任务栏替身：收纳被最小化的文件/子 Agent 窗口。手机端没有窗口态，沿用
    // .ofai-only-desktop 整颗隐藏；电脑端没有最小化窗口时整颗隐藏（paintWindowTray
    // 同步 hidden 与禁用态），不留占位、不出现空托盘提示。
    const trayBtn = mkBtn('', 'ofai-window-tray-btn ofai-only-desktop', () => { toggleWindowTray(); });
    trayBtn.id = 'ofai-window-tray-btn';
    trayBtn.appendChild(iconEl('app-window', 16));
    trayBtn.title = '没有最小化的窗口';
    trayBtn.setAttribute('aria-label', trayBtn.title);
    trayBtn.setAttribute('aria-haspopup', 'false');
    trayBtn.setAttribute('aria-expanded', 'false');
    trayBtn.setAttribute('aria-disabled', 'true');
    trayBtn.disabled = true;
    trayBtn.hidden = true;
    btns.appendChild(trayBtn);
    installWindowTray();
    paintWindowTray();
    // 文件列表那个开关的**第二个入口**：电脑端把它收起来以后，那一列整个不占地方
    // （跟 VSCode 收起资源管理器一样），所以必须留一个一直在身上的开关能再打开它 ——
    // 面板自己的标题栏会跟着那一列一起收走，指望不上。
    // 桌面顶栏统一为图标按钮：文件夹图标替代原来的「文件」两字，含义由 title/aria-label 说明。
    const fileBtn = mkBtn('', '', () => { toggleFilePanel(); });
    fileBtn.id = 'ofai-file-toggle-btn';
    fileBtn.appendChild(iconEl('folder', 14));
    fileBtn.title = '展开或收起文件列表';
    fileBtn.setAttribute('aria-label', fileBtn.title);
    fileBtn.setAttribute('aria-pressed', 'true');
    fileBtn.classList.add('ofai-switch-on');
    btns.appendChild(fileBtn);
    /* 「设置」：**电脑端在这里**（主内容区顶栏），会话管理器底栏那颗只管手机端
     * （用户口径「电脑端把设置从会话管理器里移出来，放到主内容区顶栏」）。
     *
     * 为什么按设备分家：手机顶栏只有三颗控件（列表 / 手柄 / 文件），塞不下第四颗，
     * 那边照旧走会话管理器底栏；电脑端顶栏本来就有一排图标按钮，设置属于"这个工具本身"
     * 的常用入口，跟文件、子 Agent、脚本同一档，放这儿一点就到，不用先开管理器。
     *
     * 显隐交给 CSS（`.ofai-only-desktop`，与 isMobileLayout() 同口径：
     * max-width:768px 或 pointer:coarse 就藏起来）。这样拖动窗口跨过断点时自动跟着变，
     * 不用在 JS 里挂 resize 监听再补一遍。 */
    const setBtn = mkBtn('', 'ofai-icon-btn ofai-only-desktop', () => {
        import('./settings.js')
            .then((M) => M.showSettings())
            .catch((e) => { failToast('打开设置失败。', e); });
    });
    setBtn.id = 'ofai-header-settings';
    setBtn.appendChild(iconEl('settings', 14));
    setBtn.title = '设置';
    setBtn.setAttribute('aria-label', '设置');
    btns.appendChild(setBtn);
    // 这里原来有一个「日志」开关，面板里摊着每一轮的技术细节。现在不摆了：
    // 用户要的是"这一轮成没成、没成为什么"，那件事已经写在轮次末尾（失败行 / 重试行）；
    // 把 addLog 的流水账摆在输入框上面，等于让人自己在几百行里找那一句。
    // addLog 本身还留着（浏览器控制台里能看，排障时我也要靠它），只是不再占界面。
    const minBtn = mkBtn('', 'close-btn', toggleSidebar);
    minBtn.appendChild(iconEl('minus', 16));
    minBtn.title = '最小化';
    minBtn.setAttribute('aria-label', '最小化');
    btns.appendChild(minBtn);
    header.appendChild(btns);

    renderWorkspaceChrome(chrome);

    const convHost = document.createElement('div');
    convHost.className = 'ofai-conv-host';
    convHost.id = 'ofai-conv-host';
    const conv = document.createElement('div');
    conv.className = 'ofai-conv';
    conv.id = 'ofai-conv';
    bindConversationUi(conv);
    if (!OFAI.convHistory.length) renderWelcome(conv);
    convHost.appendChild(conv);

    const inputArea = document.createElement('div');
    inputArea.className = 'ofai-input-area';
    inputArea.style.position = 'relative';

    const inputRow = document.createElement('div');
    inputRow.className = 'ofai-input-row';

    // 真正可编辑的富文本宿主：普通文字是文本节点，引用是 contenteditable=false 的原子胶囊。
    // 旧的透明重排层盖 textarea 已淘汰——那种胶囊在选区/光标里仍会露出底层四个字符。
    const inputBox = document.createElement('div');
    inputBox.className = 'ofai-input-box ofai-inline-input';
    inputBox.id = 'ofai-input';
    // 空输入框只做一件事：提示能输入什么、顺带说明 / 可用。宽度不够时自动降为更短的句子，
    // 不让占位文字自己折成两行、把输入框撑高。
    const PLACEHOLDER_WIDE = '输入消息，或 / 使用命令';
    const PLACEHOLDER_MEDIUM = '输入消息，或 /';
    const PLACEHOLDER_SHORT = '输入消息';
    installInlineInput(inputBox, { placeholder: PLACEHOLDER_WIDE });
    inputBox.setAttribute('aria-label', '向酒保输入消息，或输入斜杠使用命令');
    const measureCanvas = document.createElement('canvas');
    const measureCtx = measureCanvas.getContext('2d');
    const fitPlaceholder = () => {
        const cs = getComputedStyle(inputBox);
        const room = inputBox.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
        if (!(room > 0)) return;
        if (measureCtx) {
            measureCtx.font = cs.font || [cs.fontStyle, cs.fontWeight, cs.fontSize, cs.fontFamily].join(' ');
            const fits = (text) => measureCtx.measureText(text).width <= room - 2;
            const next = fits(PLACEHOLDER_WIDE) ? PLACEHOLDER_WIDE : fits(PLACEHOLDER_MEDIUM) ? PLACEHOLDER_MEDIUM : PLACEHOLDER_SHORT;
            if (inputBox.dataset.placeholder !== next) inputBox.dataset.placeholder = next;
        } else if (inputBox.clientWidth < 320) {
            inputBox.dataset.placeholder = PLACEHOLDER_SHORT;
        }
    };
    fitPlaceholder();
    if (typeof ResizeObserver === 'function') new ResizeObserver(fitPlaceholder).observe(inputBox);
    else window.addEventListener('resize', fitPlaceholder, { passive: true });
    // 输入框跟着内容长高。三层省算力：
    //  ① 浏览器支持 field-sizing 就交给 CSS（Chrome 123+/Edge/安卓 Chrome 都有），一个键都不多量；
    //  ② 不支持的老浏览器退回 JS，但挪到下一帧做 —— 原来在按键回调里先写高度再读 scrollHeight，
    //     等于每按一个键就强制整块侧栏重排一次；
    //  ③ 高度没变就不写（写完再读又会再排一次）。
    const FIELD_SIZING = (() => { try { return CSS.supports("field-sizing", "content"); } catch { return false; } })();
    let growRaf = 0;
    const growInputBox = (el) => {
        const prev = el.style.height;
        el.style.height = 'auto';
        // scrollHeight 是"内容 + 内边距"，不含边框；而盒子是 border-box，直接照抄就会少算
        // 两条边框的高度 —— 少那一两像素就够让浏览器判定溢出、挂出一条滚动条（空着也挂）。
        const cs = getComputedStyle(el);
        const border = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
        const next = Math.min(el.scrollHeight + border, 120) + 'px';
        el.style.height = next === prev ? prev : next;
    };
    inputBox.oninput = function () {
        if (FIELD_SIZING) return;                // CSS 自己在管，不需要脚本
        if (growRaf) return;                     // 一帧最多量一次
        const el = this;
        growRaf = requestAnimationFrame(() => { growRaf = 0; growInputBox(el); });
    };
    // 酒保这颗输入框是自己的，别让酒馆那些**挂在 document 上**的委托处理器跟着跑。
    // 酒馆的 input/textInput 处理里有一堆 $(this).attr('type') / val() 之类的判断（jQuery 里统一
    // 记成 v.handle）；用户那份打字 trace 里这部分是每键 3.6ms、最长 42.8ms，
    // 全都花在"看这是不是一个设置项 / 要不要自动保存消息编辑"上 —— 跟酒保输入框毫无关系。
    // 只拦 input / textInput，keydown 不拦：酒馆的快捷键（Esc 关面板之类）还要照常能用。
    try {
        ['input', 'textInput', 'beforeinput'].forEach((type) => {
            inputBox.addEventListener(type, (e) => e.stopPropagation());
        });
    } catch { /* 拦不住也不影响功能，只是慢一点 */ }
    inputBox.onkeydown = (e) => {
        // @ 面板开着时方向键/回车/Esc 先给它用
        if (e.isComposing || e.keyCode === 229) return;
        if (mentionKeydown(e, inputBox)) return;
        if (e.key !== 'Enter') return;
        if (e.shiftKey) return;
        // 手机端：输入法自带的回车保留为换行，发送统一走输入栏右侧的发送按钮。
        if (isCoarsePointer()) return;
        e.preventDefault();
        // 按住 Enter 的键盘自动重复不重复投递；逐次手按/不同入口同时触发仍由 sendMessage 的单飞闸门兜住。
        if (e.repeat) return;
        sendMessage(false);
    };

    const sendBtn = document.createElement('button');
    sendBtn.className = 'ofai-send-btn';
    sendBtn.id = 'ofai-send-btn';
    sendBtn.innerHTML = iconSvg('send', 18);

    // 这里原来有一颗「更多发送方式」的 ▾ 按钮，点开是「新消息 / 恢复截断」两项。
    // 用户判断：功能重复且无用，删掉。
    //   新消息 = 清空输入框再发一次，直接点发送键就能做到（想清空就清空输入框）；
    //   恢复截断 = 会话区那条「继续」已经有了，这里是第二个入口。
    // 同一批还删过它的前身：长按发送键 420ms、在发送键上右键 —— 那两个没有任何可见提示。


    sendBtn.onclick = (ev) => {
        /* 这颗键按下去是"停止"还是"发送"，只看**界面上这一条会话**有没有在跑。
         *
         * 以前看的是全局 `OFAI.isGenerating`：甲在跑、你切到空闲的乙要点发送 ——
         * 它判定"在生成"，于是调 stopGeneration()，**掐掉的是甲那一轮**，
         * 而你这条消息一个字都没发出去（输入框还留着字，看着像"点了没反应"）。
         * 路线 A 允许多条会话各跑各的，所以这里必须按会话判。
         */
        const 这条会话 = String((OFAI.viewConversation && OFAI.viewConversation.id) || OFAI.currentConversationId || '');
        if (!isPreviewing() && runForConv(这条会话)) {
            // 只认真实用户激活。其它脚本的 element.click() 会得到一个 isTrusted=false 的合成事件；
            // 它不该有权力掐掉用户正在跑的轮。真实触摸/鼠标/键盘/辅助技术激活均为可信事件。
            if (ev && ev.isTrusted === false) {
                addLog('已忽略非用户触发的停止点击', { source: 'synthetic-click' });
                return;
            }
            stopGeneration('user', 'sidebar-send-button');
            return;
        }
        sendMessage(false);
    };
    // 历史：这里曾经有两个隐藏手势（长按发送键 420ms、右键），后来改成一颗 ▾ 按钮，
    // 现在按钮和菜单一起删了（功能重复且无用，用户口径）。

    inputRow.appendChild(inputBox);
    inputRow.appendChild(sendBtn);

    const statusBar = document.createElement('div');
    statusBar.className = 'ofai-status-bar';
    statusBar.id = 'ofai-status';

    inputArea.appendChild(inputRow);
    inputArea.appendChild(statusBar);
    mountAttachUi(inputArea, inputRow);
    mountQuoteUi(inputArea, inputRow, inputBox);   // 引用小卡片就排在附件卡片下面、输入行上面

    const askHost = document.createElement('div');
    askHost.className = 'ofai-ask-host';
    askHost.id = 'ofai-ask-host';

    sb.appendChild(dragH);
    sb.appendChild(header);   // 工作区入口（#ofai-ws-chrome）已经在 header 里，这里不再单独挂
    mountFilePanel(sb);
    mountTodoBar(sb);
    sb.appendChild(convHost);
    sb.appendChild(askHost);
    sb.appendChild(inputArea);
    document.body.appendChild(sb);
    // 侧栏是酒保最大的那块界面：装护盾，让里面的事件不冒泡到 html / document，
    // 酒馆那套"点外面就关抽屉"和抢焦点的逻辑就都收不到（详见 shield.js 顶部说明）。
    mountInputShield(sb);
    mountMentionUi(inputArea, inputBox);
    // 「/」命令上拉栏（t340）。必须在输入区已经接进 DOM 之后再挂：它要量输入区的几何来限高，
    // 而且面板是 inputArea 的子节点（bottom:100% 贴在输入框上方）。
    installCommandSheet(inputBox);
    flushPendingInserts();   // 侧栏没开时暂存的「选中内容引用」在这里补进输入框
    mountAgentPanel(sb);
    renderAskHost();
    syncMobileViewport();
    // 手机端：软键盘收起时把插件输入框的焦点一并去掉（判定与理由见 keyboard-blur.js 顶部）。
    installKeyboardBlur(isMobileLayout);
    if (OFAI.convHistory.length) renderConversation({ pin: true });

    // 捕获阶段（第三个参数 true）是**必须的**：护盾在侧栏根上做的是冒泡阶段 stopPropagation，
    // 冒泡阶段的 document 监听就永远收不到侧栏内部的点击了 —— 那样在侧栏里点别处时，
    // 发送菜单 / 附件菜单不再自动收起。捕获阶段在护盾之前跑，侧栏内外都能收到。
    document.addEventListener('click', (e) => {
        const attachMenu = $('ofai-attach-menu');
        const attachBtn = $('ofai-attach-btn');
        if (attachMenu && attachMenu.classList.contains('open') && !attachMenu.contains(e.target) && e.target !== attachBtn) {
            closeAttachMenu();
        }
    }, true);
    applyDarkMode();
    renderAgentPanel();
    updateSendBtn();
    paintStatus();
    // 侧栏 DOM 齐了之后再算一次文件列表的布局：mountFilePanel() 那会儿下面的对话区/输入区
    // 还没接上，量出来的"覆盖到哪儿"是不准的。（syncFilePanelCollapsed 内部就会重算一次布局。）
    syncFilePanelCollapsed();
    addLog('侧栏已创建');
}

export function refreshSidebarSession(opts) {
    if (!$('ofai-sidebar')) return;
    clearMentionCache();     // 换工作区/换会话后 @ 的候选要重新取
    fitSidebarToViewport(true);  // 内容换了高度也会变，重新看一次够不够高
    if (!opts || !opts.tavernOnly) {
        const chrome = $('ofai-ws-chrome');
        if (chrome) renderWorkspaceChrome(chrome);
        syncFilePanelCollapsed();
        refreshFileList();
        renderTodoBar();
        renderConversation({ pin: true });
        renderPendingAttachments();
        renderPendingQuotes();
    }
    renderAgentPanel();
    adjustLayout();
    // adjustLayout 会改 --ofai-w / body 上的开合类 / 手机端的钉高，文件列表那三种布局
    // 全都建立在它们之上，所以必须**在它之后**再算一次（顺序反了就会按上一帧的宽度排）。
    syncFileColumnLayout(true);
}

/**
 * 「要离开当前这条对话了」的准备。
 *
 * 以前这里第一句是 `if (OFAI.isGenerating) stopGeneration()` —— 也就是说
 * 用户一切对话/工作区，正在跑的那一轮就被掐掉。现在改成：
 *   • 还有活（正在生成 / 后台代理在跑）→ **什么都不打断**。
 *     切对话会走 persist.switchConversation 的"只读预览"分支：活的那份原地继续跑，
 *     用户看的是另一条；等活干完再真正切过去（见 generate.finishPreviewAfterRun）。
 *   • 没活了 → 照旧把挂着的等待/监听/代理清掉，免得它们往别的对话里回写。
 */
async function leaveCurrentRun() {
    if (runActive()) return;
    abortWaitsAndWatches({ reason: 'switch-workspace', includeWatches: true });
    abortWorkersForConversation();
}

/**
 * 画"工作区 / 对话"那两行。
 *
 * 老写法的坑：先 `body.innerHTML = ''` 再 await 拉列表，最后 append。
 * 两次刷新撞在一起时就是：
 *   A 清空 → B 清空 → A 追加（1 组）→ B 追加（**2 组**）→ 界面上"默认工作区 + 对话"整组重复。
 * 三个刷新叠一起就是三组（用户截图那种）。刷新入口很多（切区/改名/删区/切对话/账号同步/
 * 侧栏重挂），所以是"有概率出现"。
 *
 * 现在的规矩：整个列表在**游离的 fragment 里拼好**，拼完先看token 是不是最新的，
 * 是才一次性换掉旧内容 —— 清空和追加之间没有 await，永远不会叠。
 */
let wsChromeToken = 0;

/** 折叠标题（role="button"）的展开/收起状态——只靠 ▾/▶ 那个字符，读屏软件读不出来。 */
function setExpanded(btn, expanded) {
    if (!btn) return;
    btn.setAttribute('aria-pressed', expanded ? 'false' : 'true');
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
}

/**
 * 侧栏顶部那一块：现在是**一个入口**，不是两行下拉框。
 *
 * 为什么改成这样：下拉框只能"切换"，看不见全貌（几条会话、多大、上次什么时候动过、
 * 是不是空的），也没法搜索；而那行本来就承担着"我以前聊过什么"这种资产管理的活。
 * 现在整行是一个按钮，点开就是独立的「会话管理器」窗口（见 ui/session-manager.js）。
 *
 * 这一行仍然要显示"我现在在哪"——工作区名 + 会话名，是决策信息，不是装饰。
 * 两行文字在窄侧栏里必须各自省略号收尾，不能把宽度撑开。
 */
let sidebarMissingLogged = false;   // 「会话名取不到」这条日志一次加载只记一条

/* 标题刚写回的轻量补丁。顶栏只改那一行文字，不重画整页；覆盖值还能挡住一次已经出发、
 * 却仍拿着旧记录的 renderWorkspaceChrome 把新名字画回去。 */
const convTitleOverrides = new Map();
/* 顶栏异步重读的序号（按宿主元素）。后发的刷新作废旧请求，慢回来的 count/raw 不得盖掉新结果。 */
const workspaceChromeSeq = new WeakMap();

export function noteConversationTitleChanged(id, title, updatedAt) {
    const cid = String(id || ''), name = String(title == null ? '' : title);
    if (!cid || !name) return false;
    const at = Number(updatedAt) || Date.now();
    const prev = convTitleOverrides.get(cid);
    if (!prev || at >= prev.updatedAt) convTitleOverrides.set(cid, { title: name, updatedAt: at });
    if (OFAI.viewConversation && String(OFAI.viewConversation.id || '') === cid) {
        try { OFAI.viewConversation.title = name; } catch { /* 预览对象只读也不影响正式库 */ }
    }
    const shownId = String((isPreviewing() ? OFAI.viewConversation.id : OFAI.currentConversationId) || '');
    if (shownId !== cid) return false;
    const main = document.querySelector('#ofai-ws-entry .ofai-ws-entry-main');
    if (!main) return false;
    main.textContent = name;
    return true;
}

async function renderWorkspaceChrome(host, attempt) {
    if (!host) return;
    const seq = (workspaceChromeSeq.get(host) || 0) + 1;
    workspaceChromeSeq.set(host, seq);
    const 仍是最新这次 = () => workspaceChromeSeq.get(host) === seq;
    // 启动早期 currentConversationId 还没绑上，这时画出来的就是「（暂无会话）」，
    // 而侧栏不一定有人再触发一次重画（真机截图：副标题 90 条、主标题却是空状态）。
    // 所以这一支自己补几次重试，绑好了就自动填上，没人调也不怕。
    const 第几次 = Number(attempt) || 0;
    const 当前工作区id = String(OFAI.currentWorkspaceId || '');
    const wsName = OFAI.currentWorkspaceName || '未选择工作区';
    /* 同一工作区的刷新复用现有按钮和两行文字，只有第一次创建或工作区真的换了才短暂显示加载态。
       以前每次都 replaceChildren 新建「加载中…」再异步填回，频繁刷新会让正常标题/条数闪回加载态。 */
    let btn = host.querySelector(':scope > #ofai-ws-entry.ofai-ws-entry');
    let main = btn && btn.querySelector(':scope > .ofai-ws-entry-text > .ofai-ws-entry-main');
    let sub = btn && btn.querySelector(':scope > .ofai-ws-entry-text > .ofai-ws-entry-sub');
    let 新建了 = false;
    if (!btn || !main || !sub) {
    新建了 = true;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ofai-ws-entry';
    btn.id = 'ofai-ws-entry';
    const ic = document.createElement('span');
    ic.className = 'ofai-ws-entry-ic';
    ic.innerHTML = iconSvg('folder-tree', 16);
    const text = document.createElement('span');
    text.className = 'ofai-ws-entry-text';
    /* 两行：上面 **当前对话名**，下面 **工作区名 · 条数**。
       条数跟着工作区走（它本来就是"这个工作区里有多少个会话"），所以放在下面那行。
       .ofai-ws-entry-main 是粗亮的那行，.ofai-ws-entry-sub 是灰的那行。 */
    main = document.createElement('span');
    main.className = 'ofai-ws-entry-main';
    main.textContent = '加载中…';
    sub = document.createElement('span');
    sub.className = 'ofai-ws-entry-sub';
    sub.textContent = wsName;
    text.append(main, sub);
    const go = document.createElement('span');
    go.className = 'ofai-ws-entry-go';
    go.textContent = '管理';
    btn.append(ic, text, go);
    btn.onclick = () => { openSessionManager(); };
    btn.title = '打开会话管理器';
    host.replaceChildren(btn);
    }
    // 空→已绑定的启动窗口只换文字，不重造子树；有旧工作区且确实换了工作区才允许显示一次加载态。
    const 上次工作区id = String(btn.dataset.ofaiWsId || '');
    const 换了工作区 = !新建了 && !!上次工作区id && 上次工作区id !== 当前工作区id;
    if (换了工作区) {
        main.textContent = '加载中…';
        sub.textContent = wsName;
    }

    // 会话名和条数要读一次列表；读不到就退回一句话，不编造。
    try {
        // 只做两件便宜事：数条数（索引 count()）+ 按 id 裸读当前这一条。
        // 不再 listConversations() 遍历整个工作区 —— 手机上那是 0.6 秒一次（实测）。
        const n = await countConversations(当前工作区id);
        if (!仍是最新这次()) return;
        const shownId = isPreviewing() ? OFAI.viewConversation.id : OFAI.currentConversationId;
        let cur = null;

        /* 取不到名字时**不能**写「（暂无会话）」——那是个假的空状态：副标题明明写着「N 条」，
         * 用户看到的是"我有 90 条会话，但当前这条不见了"（实测截图）。
         * 这里按 id 裸读一次本机记录（readConversationRaw_ 不走按需拉取，不会打服务器）：
         * 读到了就用真名；读不到才说不在了，并把**具体原因**记一行日志。 */
        let 查不到 = '';
        if (shownId) {
            try {
                // 新建但尚未发送的草稿只在内存；头部同样要立即显示它的标题，不能报“这条会话不在了”。
                const raw = localDraftSnapshot(String(shownId)) || await readConversationRaw_(String(shownId));
                if (!仍是最新这次()) return;
                if (raw) {
                    cur = raw;
                    // 只有"确实不对劲"才记日志：指针指着别的工作区的那条
                    if (raw.workspaceId && raw.workspaceId !== OFAI.currentWorkspaceId) {
                        查不到 = '这条会话属于工作区 ' + raw.workspaceId + '，当前工作区是 ' + OFAI.currentWorkspaceId;
                    }
                } else {
                    查不到 = '本机库里已经没有这条记录了（可能被删掉了）';
                }
            } catch { 查不到 = '按 id 读本机记录时报错'; }
            if (查不到 && !sidebarMissingLogged) {
                sidebarMissingLogged = true;      // 一次加载只记一条，不刷屏
                try {
                    const { addLog } = await import('./log.js');
                    addLog('侧栏会话名显示不出来', 查不到 + '（id=' + shownId + '，本工作区列表 ' + n + ' 条）');
                } catch { /* 日志写不上不影响显示 */ }
            }
        }

        // 读期间切了工作区/会话：这是过期结果，交给新那一次；绝不把旧标题/旧条数写回已经复用的 DOM。
        const 现在显示的是 = isPreviewing() ? OFAI.viewConversation.id : OFAI.currentConversationId;
        if (!仍是最新这次() || String(OFAI.currentWorkspaceId || '') !== 当前工作区id || String(现在显示的是 || '') !== String(shownId || '')) return;
        const ov = convTitleOverrides.get(String(shownId || ''));
        if (ov) {
            if (!cur || Number(cur.updatedAt || 0) <= ov.updatedAt) {
                cur = cur || {};
                cur.title = ov.title;
                cur.updatedAt = ov.updatedAt;
            } else if (String(cur.title || '') !== ov.title) {
                convTitleOverrides.delete(String(shownId || ''));
            }
        }
        let name;
        if (cur && cur.title) name = cur.title;
        else if (cur) {
            const 楼层 = Number(cur.messageCount ?? (Array.isArray(cur.session?.convHistory) ? cur.session.convHistory.length : 0)) || 0;
            name = '（未命名会话' + (楼层 ? ' · ' + 楼层 + ' 楼' : '') + '）';
        } else if (!shownId) name = '正在恢复会话…';
        else name = '（这条会话不在了）';

        main.textContent = name;
        sub.textContent = wsName + ' · ' + n + ' 条';
        btn.dataset.ofaiWsId = 当前工作区id;

        // 还没绑定当前会话（启动早期）→ 自己补几次重试，别把"没准备好"画成"没有会话"
        if (!shownId && 第几次 < 6) {
            setTimeout(() => { void renderWorkspaceChrome(host, 第几次 + 1); }, 700);
        }
    } catch {
        if (!仍是最新这次()) return;
        // 已经有正常内容时保留旧文字，不因为一次瞬时读失败把顶栏打成另一个状态。
        if (新建了 || 换了工作区 || main.textContent === '加载中…') main.textContent = '查看全部会话';
    }
}

function mkMini(text, onClick) {
    const b = document.createElement('button');
    b.className = 'ofai-header-btn';
    b.textContent = text;
    b.onclick = onClick;
    return b;
}


/* ── 侧栏「正在运行脚本」按钮上的计数 ─────────────────────────────────────
 *
 * 按钮是每次 renderSidebar 重建的，所以监听器只在模块级挂一次，
 * 回调里按 id 重新查元素 —— 这样不管标题栏重建多少回都不会漏、也不会叠加。
 * 只在有脚本跑的时候才显示数字：0 的时候按钮就是个普通图标，不吵人。 */
function paintRunBtn() {
    const b = document.getElementById('ofai-script-run-btn');
    if (!b) return;
    import('./script-runner.js').then((M) => {
        const n = M.runningScriptCount();
        if (n > 0) {
            b.dataset.count = String(n);
            b.classList.add('ofai-has-running', 'ofai-is-running');
            b.title = '正在运行 ' + n + ' 个脚本，点这里中断';
            b.setAttribute('aria-label', b.title);
        } else {
            delete b.dataset.count;
            b.classList.remove('ofai-has-running', 'ofai-is-running');
            b.title = '正在运行的脚本';
            b.setAttribute('aria-label', b.title);
        }
    }).catch(() => { /* 模块没加载起来就当没有 */ });
}

/**
 * 标题栏「子 Agent」按钮：颗数 + 在跑时转圈；一个子 agent 都没有的时候整颗不显示。
 *
 * 和 paintRunBtn 一样是"按 id 重新查元素"的写法：标题栏每次 renderSidebar 都会重建，
 * 回调里查元素才不会漏、也不会叠监听器。数据来自 agent-panel.js 的 subagentSummary()
 * （内存里的 worker + 历史卡片，按 handle 去重）。
 */
function paintAgentBtn() {
    const b = document.getElementById('ofai-agents-btn');
    if (!b) return;
    import('./agent-panel.js').then((M) => {
        const s = M.subagentSummary ? M.subagentSummary() : { total: 0, running: 0 };
        if (!s.total) {
            b.hidden = true;
            b.style.display = 'none';
            delete b.dataset.count;
            b.classList.remove('ofai-has-running', 'ofai-is-running');
            b.title = '子 Agent';
            b.setAttribute('aria-label', b.title);
            return;
        }
        b.hidden = false;
        b.style.display = '';
        b.dataset.count = String(s.total);
        b.classList.add('ofai-has-running');
        b.classList.toggle('ofai-is-running', s.running > 0);
        b.title = '子 Agent：' + s.total + ' 个'
            + (s.running ? '（' + s.running + ' 个在跑）' : '')
            + '，点这里打开窗口';
        b.setAttribute('aria-label', b.title);
    }).catch(() => { /* 模块没加载起来就当没有 */ });
}

try {
    window.addEventListener('ofai-script-state', paintRunBtn);
    // 子 agent 起来 / 跑完 / 被丢掉时由 agent-panel.js 播报（只在状态真的变了时才发）
    window.addEventListener('ofai-agent-state', paintAgentBtn);
} catch { /* 略 */ }
export { paintRunBtn, paintAgentBtn };
