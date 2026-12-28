// ── 标签栏（子 agent 面板 / 文件预览共用一排标签页）──────────────────────────
//
// 背景（用户口径）：子 agent 面板和文件预览**共用**一块区域，两个壳都写死
// absolute; inset:0; z-index:8，所以同时打开就是**完全重叠**，代码里之前没有任何互斥。
// 所以有一排标签页（像浏览器那样）开关它们。
//
// ── 挂载点（本轮改动里最要紧的判断）──────────────────────────────────────────
// 标签栏是**面板自己内部的一行**：挂在当前活动那块面板里、**紧跟在它的标题行（head）后面**、
// 内容区（-conv）之上 —— 也就是 `.ofai-agent-overlay-panel` 的**第二个**孩子。
// 壳的结构（ui/overlay-shell.js 的 mountOverlayShell，两个面板共用）：
//   .ofai-agent-overlay > .ofai-agent-overlay-scrim
//                       + .ofai-agent-overlay-panel > .ofai-agent-overlay-head + #<id>-conv
// 为什么是"面板内部的一行"，而不是别处：
//   · 它本来就是这块面板自己的东西（看哪块面板就是哪一排标签），所以跟着面板走；
//   · `.ofai-agent-overlay-panel` 是**纵向 flex 盒子**（flex-direction:column），把它插在
//     head 与 -conv 之间，-conv 自然被挤下去 ⇒ 与内容有明确上下边界。既不用 absolute 去盖
//     内容，也不用谁去算"让位高度"（overlay-shell 里那套 applyTabBarOffset 因此删掉了）。
//
// ⚠️ **绝不再往酒馆的 DOM 里注入任何东西**（本轮撤掉的就是这件事）：
//   上一轮把标签栏挂到了 `#sheld`（酒馆左边主区域那条纵向 flex 盒子）上，结果它出现在酒馆的
//   消息列表上方、压在欢迎页卡片上 —— 用户原话是"你把它放哪去了？怎么放在这里了？"。
//   `#sheld` / `#chat` 是**酒馆自己的界面**：里面什么时候重画、有哪些孩子，由酒馆说了算，
//   我们往里塞一条自己的常驻节点，就是在改别人的界面（而且酒馆 clearChat() 里是
//   `chatElement.children().remove()`，挂进 `#chat` 的东西会被直接清掉）。
//   所以这一版把那整条挂载链**整条删掉**：不认 `#sheld`、不认 `#chat`，"回退到酒馆聊天容器"
//   那种分支一条都没有。标签栏只活在**我们自己的壳**里；没有活动面板时它就跟着藏起来
//   （它本来就在那块藏起来的面板里，不会留在空处）。
//   `?break=tabinsheld` 那条反向控制是**唯一的**例外：只在测试台里拨响，用来证明
//   "标签栏不在酒馆聊天容器里"那条断言真的在盯这件事（见 __ofaiTabBreakFlags）。
//
// 切换标签时**搬的是同一个 DOM 节点**（不建第二份）：活动面板换成谁，就把这一条
// insertBefore 到那个面板的 head 后面（见 syncTabBar 与 placeBarInPanel）。
//
// 行为（一个都没改）：
//   · 点标签切换（被选中的那个才可见，另一个隐藏但**不销毁**）；
//   · 标签自己的 × → 只关那一个标签；整个面板的 × → 关掉整个面板（浏览器窗口那个叉）；
//   · 减号 → 只是**隐藏**（不是关闭）：状态留着，原入口一打开就回来；
//   · 手机端（isMobileLayout()）不出标签栏，只保证"同时只开一个"。
//
// ⚠️ 多实例（本轮）：两个视图**不再是单例** —— 同一时刻可以有好几个"文件视图"
//   （一个文件一个实例）和好几个"agent 视图"（一个 handle 一个）。落点分三处：
//     ① 每个实例一份自己的 DOM 容器，由本文件的**实例仓库**持有（见 "实例仓库" 那一段）；
//     ② 一次只让**当前那一个**可见，其余 hidden 但不销毁（沿用 overlay-shell 那套）；
//     ③ 保活 KEEP_ALIVE_MAX = 5（每类各自数）：第 6 个起卸载**最久未用**的那个，
//        被卸载的那条标签变成"快捷方式"（浅色文字 + 点它重新加载）。
//   为什么"保活 5 个、第 6 个起卸载"而不是"留 5 个之后全卸"：用户口径是"起码最近 5 个
//   不要卸载"，两种读法在这里是同一件事，取前者只是因为它有一句话就能说清的上限。
//   接缝（原本留在这里的那三条）已全部收口：
//     · openTab(kind, { id }) 的 id 就是实例 id（agent:<handle> / file:<path>）；
//     · planTabOpen 的 allowMultiTab() 两个视图现在都返回 true（各开各的，不再替换）；
//     · activateTab(id) → view.open(ref) / view.reopen(ref) 是唯一岔口；
//     · restoreScrollOfActive() 的 boundBodies 已改成**按实例 id** 记；
//     · extraAliveIds() 由 aliveInstanceIds() 顶上（overlayTabState().alive 也是它）。
//   注意：**面板仍然是每类一个**（#ofai-file-overlay / #ofai-agent-overlay）——
//   实例是面板**内部**的一层（每实例一个 .ofai-tab-pane）。理由：面板自己的定位/弹出/
//   停靠、以及标签栏"挂在活动面板里"那套几何，都只该有一份；而且现成的测试台/产品
//   都在按这两个 id 找那个滚动容器（select-insert 还要读它 dataset 上的路径）。
import { isMobileLayout, setAfterLayout } from './dom.js';
import { iconSvg } from './icons.js';
import { OFAI } from '../src/state.js';
import { activeShellOf, syncOverlayLayouts } from './overlay-shell.js';
// 布局一变（浮 ↔ 停、宽窄屏切换、面板开合）就重画那颗「浮 / 停」——
// 否则它只在"点它自己"和"切标签"时才对，别处改了布局它就停在旧文字上。
import { onOverlayLayout } from './overlay-shell.js';
// 组操作里的「最大化 / 还原」「浮 / 停」：实现只有一处（ui/float-window.js），这里只转发。
import { toggleFloatMax as floatToggleMax, toggleGroupFloat as floatToggleGroup } from './float-window.js';

const BAR_ID = 'ofai-overlay-tabbar';
/**
 * 保活上限：**每一类**视图（文件 / 子 agent）最多同时留几个"活着"的实例。
 *
 * 用户口径："起码最近 5 个不要卸载"。这里取的取舍是**保活 5 个、第 6 个起卸载最久未用的那个**
 * （不是"留 5 个之后再全部卸载"）：所以第 6 个打开时被卸掉的是第 1 个，屏幕上永远有 5 个
 * 内容还在的标签。为什么这么选：用户要的是"切回去立刻就有"，而"第 6 个起才卸载"意味着
 * 头 5 个一直在，正好是同一件事的两种说法；写成"上限 6、只卸载第 7 个起"就与"保活 5 个"差一个数。
 * 这个数**只有这一个真值来源**：实例仓库（acquireInstance）、测试台断言、注释全引它。
 */
export const KEEP_ALIVE_MAX = 5;
/**
 * 卸载后的标签多一个这个类（浅色文字）—— "点了要重新加载"的视觉。
 * 判据是**实例还活着没有**，不是"加载过没有"：从没打开过的标签本来就该点一下就载入，
 * 没必要先给它涂成"要重新加载"（那会让"没打开过"和"被卸载了"看着一样）。
 */
const TAB_SUSPENDED_CLASS = 'ofai-tab-off';
/**
 * ⚠️ 这个**变量**（不是上面那个 const）才是真正被打在标签上的类名 —— 唯一的理由是可测：
 * 反向控制 `?break=keep light` 要把"卸载后不给浅色标记"那一件事单独撬掉，
 * 而"把类名涂上"和"把类名写对"是两件事，测试台得能只动前者。
 * 生产代码从头到尾只读它、从不改它（初始值就是上面那个常量）。
 */
export let TAB_OFF_CLASS = TAB_SUSPENDED_CLASS;
// ⚠️ 这个 id 是**酒馆**的容器，正常路径一行都不许碰它。它只被一条反向控制
// （?break=tabinsheld，见 __ofaiTabBreakFlags）读一次 —— 那条控制的全部内容就是
// "把上一轮那个错挂法装回去"，好让"标签栏不在酒馆聊天容器里"那条断言能被证明不是恒真。
// 生产代码永不置位那个开关，所以这里不会真的去动酒馆的 DOM。
const BREAK_SHELD_ID = 'sheld';

// 一个"视图"= 一类面板（子 agent / 文件预览）。view 负责：怎么打开、怎么关、
// 现在开着哪个、以及"标签能不能多开"（allowMultiTab）。
const VIEWS = new Map();
let layerBound = false;
let activeTabId = '';
// 减号：按窗口（kind）独立收纳。旧版是全局一票隐藏，两个窗口会一起消失且只能靠再次打开
// 恢复；现在每个种类有自己的最小化状态，任务栏托盘可单独释放/关闭任意一个。
// `hidden` 保留为“还有没有最小化窗口”的只读投影，兼容旧的排障字段。
const minimizedKinds = new Set();
let hidden = false;
// activeTabId 是“全屏唯一正在看的标签”，切到另一扇窗时会改；每扇窗还各自记住自己
// 最后显示的那一条。这样文件窗停在 guide.md 时最小化、再去看子 Agent、从托盘恢复，
// 文件窗仍回到 guide.md，不会被“第一标签”顶替。键是 kind，值是标签 id。
const lastActiveByKind = new Map();
let seq = 0;
// ⚠️ 这张表的 key 是**实例 id**（= 标签 id），不再是 kind。
// 多实例之后一个 kind 底下同时有好几个 bodyEl，按 kind 记的话"文件 A 的滚动位置"会被
// "文件 B 的 bodyEl"覆盖掉，切回 A 时量到的是 B 的位置（当时单例，所以按 kind 记也对）。
const boundBodies = new Map();   // 实例 id -> 已经挂过滚动监听的那个 body 元素

// 反向控制开关（由测试台的 ?break= 拨过来；生产代码永不设置）。
let BREAK_TABX_ALL = false;      // tabxcloseall：标签自己的叉变成"关闭全部标签页"
let BREAK_NO_PREVIEW = false;    // nopreview：永远新开标签，不复用/替换（预览态失效）
let BREAK_NO_MUTEX = false;      // nomutex：手机端不做互斥（两个面板可以同时可见）
let BREAK_ESC_BOTH = false;      // escfiresboth：Esc 退回"每个壳各挂一个监听"（反向对照）
let BREAK_ESC_SUPPRESS = false;  // Esc 回调整体让开（只给测试台摆状态用；生产永不置位）
let BREAK_TAB_IN_SHELD = false;  // tabinsheld：把"标签栏挂进酒馆 #sheld"那个错挂法装回来
let BREAK_MINUS_POLARITY = false; // minuspolarity：把"减号隐藏"那个判据的极性写回反的（用户点名那个 bug）
let BREAK_NO_KEEPALIVE = false;   // nokeepalive：一离开就卸载（反向控制：保活 5 个那几条必须红）
let BREAK_NO_SUSPEND_MARK = false;// keeplight：卸载后**不**给浅色标记（反向控制：浅色那几条必须红）
// 固定态记在各自的文件标签上（dataset.ofaiTabPinned），不再是整排共享的开关：
// 固定 A 只让 A 不再被替换；之后从 A 新开的 B 是独立的新预览标签（未固定），
// 固定 B 也不会反向改动 A。子 agent 标签不参与这套语义。

export function __ofaiTabBreakFlags(flags) {
    if (!flags) return;
    if (flags.tabxcloseall) BREAK_TABX_ALL = true;
    if (flags.nopreview) BREAK_NO_PREVIEW = true;
    if (flags.nomutex) BREAK_NO_MUTEX = true;
    if (flags.escfiresboth) BREAK_ESC_BOTH = true;
    if (flags.tabinsheld) BREAK_TAB_IN_SHELD = true;
    if (flags.nokeepalive) BREAK_NO_KEEPALIVE = true;
    if (flags.keeplight) BREAK_NO_SUSPEND_MARK = true;
    if (flags.minuspolarity) {
        BREAK_MINUS_POLARITY = true;
        // 忠实装回"减号第一次点不隐藏"那个世界：只把 viewIsShown 里那一句的极性换回去，
        // **别的一个字都不动**（标签、关闭、Esc、布局同步全都照旧）⇒ 测试台里
        // "点减号 ⇒ 该面板不可见"那一条必须红，其余各条必须照旧绿。
        // 为什么必须重绑这个名字、而不是原地改 viewIsShown 再赋值给别名：
        // 下面的 `const viewIsShownReal = viewIsShown` 抓的是**函数对象**，
        // 后面直接把局部 `viewIsShown` 重新绑到一个新函数上（每个引用点读的都是这个绑定，
        // 所以 closeCurrentView / tabBarHostEl / syncTabBar 一处都不会漏），
        // 那一句赋值只是把那个旧函数交给别名，免得递归。
        const viewIsShownReal = viewIsShown;
        viewIsShown = (view) => {
            if (!view) return false;
            if (hidden && !view.openRequested()) return false;   // ← 当年那一句（极性反的）
            const tabs = tabsOfKind(view.kind);
            if (tabs.length) return activeTabId === activeTabOfKind(view.kind);
            return viewIsShownReal(view);
        };
    }
}

/**
 * 壳要不要自己挂 Esc 监听（只有反向控制档会问，见 overlay-shell.js）。
 * 正常档恒假 —— Esc 一律由本文件那一处监听统一处理。
 */
export function shellLocalEscape() { return BREAK_ESC_BOTH; }

/** Esc 关面板的回调现在要不要让开（测试台摆状态时用；见 overlayTabsEscapeSuppress）。 */
export function overlayEscapeSuppressed() { return BREAK_ESC_SUPPRESS; }

/**
 * 给测试台用的钩子：摆"两个视图都开着"那个状态时，先把 Esc 回调整体让开。
 * 为什么需要它：反向控制档（escfiresboth）下每个壳自己挂 document 监听，**旧世界里
 * 打开某个视图这条路本身**（openAgentOverlay / openFilePreview 内部调 view.open）
 * 就会顺手走一次 Esc 分支 —— 不挡的话，状态还没摆好就被自己关掉了，量出来的"0 个开着"
 * 分不清是"摆失败"还是"一次关了俩"（反向档必须能红得明确）。
 * 正常档（Esc 收成一处）下它不是空操作就是让开那一处，对结果没有影响；
 * 生产代码**永不**调用它。
 */
export function overlayTabsEscapeSuppress(on) {
    BREAK_ESC_SUPPRESS = !!on;
}

const $ = (id) => document.getElementById(id);

function barEl() { return $(BAR_ID); }

/**
 * 标签栏元素本身（**不管它还在不在文档里**）。
 *
 * 为什么不能只用 `getElementById`：标签栏住在面板里。面板不是永远连着的 —— 酒馆那边
 * 更新/重挂自己的界面、或者测试台把某个壳摘下去，我们都可能在某一段里变成**游离子树**；
 * 这时 `getElementById` 找不到它，但元素还在、监听器还在、标签也还在。
 * 只认 id 的话就永远接不回来了（整条标签栏凭空消失，而且**一声不响**）。
 * 所以留一个引用当"最后认识它的地方"，专门用来把它认回来。
 * 这里故意用**强引用**（不是 WeakRef）：它是**单例**，认回来之后立刻就被挂回文档，
 * 不存在"攒着一堆游离子树"的泄漏；用 WeakRef 反而可能在最需要它的那一刻被回收掉。
 */
let lastBarRef = null;
// 上一次挂 `ofai-tabbar-off` 标记的那个容器。换容器（标签栏跟着活动面板搬家）时要把
// 旧的那个摘掉，否则旧面板会留着这个类、下次它变成活动面板时标签栏一进去就被藏起来了。
let offMarkedHost = null;

/** 认回标签栏：在文档里就按 id 找，被摘成游离子树了就用记着的那一个。 */
function findBar() {
    const byId = $(BAR_ID);
    if (byId) { lastBarRef = byId; return byId; }
    if (lastBarRef && lastBarRef.id === BAR_ID) return lastBarRef;
    return null;
}

/**
 * 标签栏该挂在哪：**当前活动那块面板**（.ofai-agent-overlay-panel），没有就 null。
 *
 * 判据分两步，顺序是有讲究的：
 *   ① 先问标签层自己"哪个视图现在该显示"（viewIsShown），并且**优先当前那条标签所属的视图**
 *      —— 切换标签时标签栏就该跟着它走，这一步是那个"跟着搬"的判据；
 *   ② 再按 kind 找回那个视图的壳，掏出壳里的 `-panel`。
 * 为什么**不**直接问"哪个 overlay 现在带着 ofai-open"：那个类是在 syncOverlayLayouts 里刷的，
 * 而布局同步排在 syncTabBar 的**最后**；先看类会拿到**上一帧**的活动面板
 * （刚打开的那块面板那时还没带上类），标签栏就会被塞进上一块面板里。
 *
 * 没有活动面板（两个视图都关掉、或者被减号整块藏起来）⇒ 返回 null ⇒ 标签栏跟着藏起来。
 */
export function tabBarHostEl() {
    // 反向控制 tabinsheld：把上一轮那个错挂法装回来 —— 假装"活动面板"就是酒馆的 #sheld。
    // 只在测试台里被拨响（生产代码永不置位，见文件顶部那条 ⚠️ 与 BREAK_SHELD_ID）。
    if (BREAK_TAB_IN_SHELD) return $(BREAK_SHELD_ID);
    // 优先"当前标签属于哪个视图"，其余视图按注册顺序跟在后面（正常情况下最多只有一个
    // 视图是"该显示的"：activeTabId 只有一个，viewIsShown 也只认它）。
    const byTab = viewOf(activeKind());
    const order = byTab ? [byTab] : [];
    VIEWS.forEach((v) => { if (v !== byTab) order.push(v); });
    for (let i = 0; i < order.length; i++) {
        if (!viewIsShown(order[i])) continue;
        const overlay = shellOverlayOf(order[i].kind);
        const panel = overlay ? overlay.querySelector('.ofai-agent-overlay-panel') : null;
        if (panel) return panel;
    }
    return null;
}

/**
 * 按 kind 找回那个视图的壳。壳上的 `data-ofai-escape-shell` 就是 mountOverlayShell 写下的
 * kind 标记（它本来是给 Esc 分发认门用的，这里拿同一个标记认壳，不用再加一套 id 映射）。
 */
function shellOverlayOf(kind) {
    const k = String(kind || '');
    if (!k) return null;
    return document.querySelector('.ofai-agent-overlay[data-ofai-escape-shell="' + cssEscapeAttr(k) + '"]');
}

/** 属性选择器里要用的转义（kind 里可能有引号 / 反斜杠）。 */
function cssEscapeAttr(s) { return String(s).replace(/["\\]/g, '\\$&'); }

/** 标签栏现在挂在哪（没建出来就是 null）。给布局同步 / 测试台按**实际父容器**判断用。 */
export function tabBarHostOf() {
    const bar = findBar();
    return bar ? bar.parentElement : null;
}

function barList() {
    const bar = findBar();
    if (!bar) return [];
    const list = bar.querySelector('.ofai-tabbar-list');
    return list ? Array.from(list.children).filter((n) => n.classList.contains('ofai-tab')) : [];
}

function viewOf(kind) { return VIEWS.get(kind) || null; }
function tabById(id) { return barList().find((t) => t.dataset.ofaiTabId === id) || null; }
function tabsOfKind(kind) { return barList().filter((t) => t.dataset.ofaiTabKind === kind); }
function activeKind() { const el = tabById(activeTabId); return el ? el.dataset.ofaiTabKind : ''; }
function activeFileTabEl() {
    const el = tabById(activeTabId);
    return el && el.dataset.ofaiTabKind === 'file' ? el : null;
}
function fileTabIsPinned(el) {
    return !!(el && el.dataset.ofaiTabKind === 'file' && el.dataset.ofaiTabPinned === 'true');
}

// ── 实例仓库（多实例 + 最近 KEEP_ALIVE_MAX 个保活）───────────────────────────
//
// 这一层是"标签栏"和"视图"之间的**第三个东西**，存在的理由是：标签和实例的生命周期**不是**
// 一回事。标签是用户看得见的那一条；实例是"内容还在不在"。三件事把两者分开：
//   · 预览态下打开另一个文件 ⇒ 标签被**替换**掉了（标签数不变），但那个文件的内容
//     不该跟着陪葬 —— 用户下一枪又点回来时应该立刻就有；
//   · 标签自己的叉 / 面板的叉这个动作本身只把标签清掉，`closeTab → closeInstance`
//     才是"这一个实例往下走"；
//   · 所以"哪些实例还活着"必须**按 kind 单独记**，而且要有上限（不然点亮一层标签页
//     就等于把每一个看过的文件都钉在内存里）。
//
// 谁调谁：
//   · 视图（ui/file-preview.js / ui/agent-panel.js）在 open 时调 acquireInstance，
//     在 activate 时调 activateTab（标签层收口），自己不问"该不该保活"；
//   · 标签层在切换时调 activateInstance（挑出最久未用的那个去卸载）；
//   · 面板的叉 / 手机端互斥走 closeAllInstances。
// 判据**只有一条**：实例还活着（fileViews/agentViews 里那条还在）⇒ 切回来立刻显示；
// 不在了 ⇒ 那条标签加 ofai-tab-off（浅色文字），点它就是重新加载。
const instanceStores = new Map();   // kind -> { map: Map<id, inst>, lru: [id...] }
const suspendedTabs = new Set();    // 曾经有实例、现在没了的标签 id（= "快捷方式"标签）

function storeOf(kind) {
    let s = instanceStores.get(kind);
    if (!s) { s = { map: new Map(), lru: [] }; instanceStores.set(kind, s); }
    return s;
}

/** 把实例提到 LRU 队尾（最近用过）。 */
function touchInstance(store, id) {
    const i = store.lru.indexOf(id);
    if (i !== -1) store.lru.splice(i, 1);
    store.lru.push(id);
}

/** 把实例彻底清掉：先让视图自己收（DOM / 监听 / 定时器 / ResizeObserver），再摘元素。 */
function killInstance(store, id) {
    const inst = store.map.get(id);
    store.map.delete(id);
    const i = store.lru.indexOf(id);
    if (i !== -1) store.lru.splice(i, 1);
    if (!inst) return;
    stopInstance(inst);
    // 滚动监听也要收：它挂在那个实例自己的滚动容器上，元素摘掉之后监听器还指着它的话，
    // 就是一条**没人再会读到**的悬挂监听（表也会一直长）。
    forgetScrollBinding(id);
    const node = inst.node;
    if (node && node.parentNode) node.parentNode.removeChild(node);
    suspendedTabs.add(id);
}

/**
 * 取一个实例：有活着的就复用（并提到最近用过），没有就现造一个。
 *
 * params.create() 有两种返回值，这里都吃：
 *   · **视图自己那一份实例对象**（带 .node —— 多实例视图都走这条：视图还要靠它拿 head/body）；
 *   · 一个裸 DOM 元素（简单视图用）。
 * 为什么允许前者、而且必须**原样放进 store.map**：实例对象要在仓库和视图两边是同一个引用，
 * 否则视图拿着"自己表里那份"（有 head/body）、仓库拿着"自己那份"（只有 node），
 * 卸载时就会互相看不见 —— 一边摘了 DOM、另一边还当它活着。
 */
export function acquireInstance(kind, id, params) {
    const store = storeOf(kind);
    const key = String(id || '');
    if (!key) return null;
    const alive = store.map.get(key);
    if (alive) {
        touchInstance(store, key);
        suspendedTabs.delete(key);
        return alive;
    }
    const made = (params && params.create) ? params.create() : null;
    // 视图给的是"它自己那一份对象" ⇒ 直接把它当仓库的实例（同一个引用）；给的是裸元素就现包一个。
    const inst = (made && typeof made === 'object' && made.node) ? made : {
        kind, id: key,
        node: made || null,
    };
    inst.kind = kind;
    inst.id = key;
    inst.alive = true;
    if (params && params.close) inst.close = params.close;
    if (params && params.bodyEl) inst.bodyEl = params.bodyEl;
    store.map.set(key, inst);
    touchInstance(store, key);
    suspendedTabs.delete(key);
    markInstanceAlive(inst);
    evictOverflow(kind);
    return inst;
}

/**
 * 切到某个实例：先把它**显示**出来、再挑最久未用的那个卸载。
 *
 * 为什么 evict 排在 activate 之后：被卸载的那个必须是"**别的**实例"，而"哪个是当前"
 * 正是这一步刚定下来的（activeTabId 在 activateTab 里早就写好了）。反过来的话，
 * 一次切换有可能把刚切过去的那一个又卸掉。
 */
export function activateInstance(kind, id) {
    const store = storeOf(kind);
    const key = String(id || '');
    const inst = store.map.get(key) || null;
    if (inst) { touchInstance(store, key); suspendedTabs.delete(key); }
    evictOverflow(kind);
    return inst;
}

/** 主动清掉一个实例（标签自己的叉 / 面板的叉都走它）。 */
export function destroyInstance(kind, id) {
    const store = storeOf(kind);
    const key = String(id || '');
    if (!store.map.has(key)) return false;
    killInstance(store, key);
    return true;
}

/** 清掉某一类**全部**实例（手机端互斥 / 面板的叉要整块收干净时走它）。 */
export function closeAllInstances(kind) {
    const store = storeOf(kind);
    const ids = store.lru.slice();
    ids.forEach((id) => killInstance(store, id));
    suspendedTabs.delete(kind + ':');
    return ids.length;
}

/** 某一类**当前最久未用**的那个实例 id（测试台/排障看"该卸谁"用；界面上没有调用点）。 */
export function oldestAliveInstance(kind) {
    const store = storeOf(kind);
    const ids = store.lru.filter((id) => {
        const inst = store.map.get(id);
        return !!inst && !!inst.node && inst.node.isConnected;
    });
    return ids.length ? ids[0] : '';
}

/**
 * 实例数超上限时卸载。
 * evictable：**正在显示**的那一个绝对不许卸 —— 卸掉就等于用户眼前那块内容凭空消失。
 * 为什么分两轮：
 *   ① 先卸"已经没有标签 / 标签已经不当选"的那些 —— 它们本来就不在屏幕上，
 *      卸掉不改变任何看得见的东西；
 *   ② 还不够才去动"有标签、但排在最久未用那一头"的那个（它的内容会被从 DOM 摘掉，
 *      标签上于是多一个 ofai-tab-off ⇒ 点它重新加载）。
 *      这就是"保活 5 个、第 6 个起卸载最久未用的那个"那一刀落下的地方。
 */
function evictOverflow(kind) {
    const store = storeOf(kind);
    // 正在显示的那一个（= 当前那一条标签的实例）绝对不许卸 —— 卸掉就等于用户眼前那块内容
    // 凭空消失。用 activeTabId 现算，**不要**再去看标签上的 ofai-tab-on 类：
    // 卸载动作跑在"新的那一条标签刚建好、syncTabBar 还没重画选中态"这一拍，
    // 那一刻**上一条**标签身上还留着 ofai-tab-on（陈旧数据），按它判会把"当前那一个"
    // 判错，于是卸掉的是**另一条**（实测：连续开 6 个文件时，被卸的不是最久未用的队首，
    // 而是"上一条标签"对应的那一个）。
    const evictable = (id) => String(activeTabId || '') !== String(id);
    const live = () => store.lru.filter((id) => {
        const inst = store.map.get(id);
        return !!inst && !!inst.node && inst.node.isConnected;
    });
    // 反向控制 nokeepalive：把上限压到 1（只留当前那一个）—— 忠实装回"单例面板那套：
    // 切走就等于丢掉"的世界。生产代码永不置位这个开关。
    const cap = BREAK_NO_KEEPALIVE ? 1 : KEEP_ALIVE_MAX;
    let ids = live();
    while (ids.length > cap) {
        const victim = ids.find((id) => !tabById(id) && evictable(id));
        if (!victim) break;
        killInstance(store, victim);
        ids = live();
    }
    while (ids.length > cap) {
        // LRU 队首就是"最久未用" ⇒ 按顺序取第一个可卸的，不另外排序
        const victim = ids.find(evictable);
        if (!victim) break;
        killInstance(store, victim);
        ids = live();
    }
}

/** 这个实例还活着吗（标签层判"这条标签要不要画成重新加载"的唯一根据）。 */
export function isInstanceAlive(kind, id) {
    const store = storeOf(kind);
    const inst = store.map.get(String(id || ''));
    return !!inst && !!inst.node && inst.node.isConnected;
}

/** 这一类还活着的实例 id（给测试台/排障看；extraAliveIds 也走它）。 */
export function aliveInstanceIds(kind) {
    const store = storeOf(kind);
    return store.lru.filter((id) => isInstanceAlive(kind, id));
}

/** 让一个实例**不再活着**：视图那一侧的资源先收，再谈还显不显示。 */
function stopInstance(inst) {
    inst.alive = false;
    if (typeof inst.close === 'function') {
        try { inst.close(); } catch { /* 收不干净也不能把整条切换路径炸掉 */ }
    }
    if (inst.node) { inst.node.setAttribute('hidden', ''); inst.node.removeAttribute('data-ofai-alive'); }
}

/** 实例刚被造出来：标一下"它是活的"（测试台/排障按这个属性认，界面不读它）。 */
function markInstanceAlive(inst) {
    if (inst && inst.node) inst.node.dataset.ofaiAlive = '1';
}

/** 面板/滚动容器是谁：视图自己说了算（每个实例一份）。 */
function bodyElOfInstance(kind, id) {
    const store = instanceStores.get(kind);
    const inst = store && store.map.get(String(id || ''));
    if (!inst || !inst.alive || typeof inst.bodyEl !== 'function') return null;
    try { return inst.bodyEl(); } catch { return null; }
}

// 标签栏需要知道"这条标签是不是快捷方式"：标签层不 import 任何视图，
// 只认视图注册时声明的 hasInstance()。
function tabInstanceAlive(kind, id) {
    const view = viewOf(kind);
    if (!view || typeof view.hasInstance !== 'function') return true;   // 没声明 ⇒ 不画那个态
    try { return !!view.hasInstance(id); } catch { return true; }
}

function activeIdOfKind(kind) {
    const el = tabById(activeTabId);
    return el && el.dataset.ofaiTabKind === kind ? activeTabId : '';
}
function setTabTitleText(el, text) {
    if (!el) return;
    const s = String(text == null ? '' : text);
    const txt = el.querySelector('.ofai-tab-text');
    if (txt) txt.textContent = s;
    el.title = s;
}

function makeTabEl(kind, id, label) {
    const bar = buildBar();
    if (!bar) return null;    const list = bar.querySelector('.ofai-tabbar-list');
    const el = document.createElement('div');
    el.className = 'ofai-tab';
    el.dataset.ofaiTabId = id;
    el.dataset.ofaiTabKind = kind;
    el.dataset.ofaiTabPinned = 'false';
    el.dataset.ofaiTabRef = '';
    el.setAttribute('role', 'tab');
    const txt = document.createElement('span');
    txt.className = 'ofai-tab-text';
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ofai-tab-x';
    x.textContent = '×';
    x.title = '关闭此标签页，不影响其他标签页';
    // × 放**右边**（用户口径）且只有鼠标悬停才显示 —— 显示与否全交给 CSS，
    // 这里不按设备分岔（hover 守卫在 styles.css 里，见 .ofai-tab-x 那几条）。
    x.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // ⚠️ 这里的 id 必须**现读**（el.dataset.ofaiTabId），不能用 makeTabEl 那个参数捕获下来的：
        // 预览态下"替换"是**同一条标签换内容**，换的时候只会改 dataset，不会重建这个 × 按钮
        //（也没必要重建）—— 捕获的那个 id 于是永远是**建这条标签时**的旧路径，
        // 关闭时按它去找就找不到（实测：点叉什么都不发生、标签一条都不少）。
        const now = el.dataset.ofaiTabId;
        if (BREAK_TABX_ALL) {
            // 反向控制 tabxcloseall：标签自己的叉变成"关掉全部标签"
            tabsOfKind(kind).map((t) => t.dataset.ofaiTabId).forEach((tid) => closeTab(kind, tid));
            return;
        }
        closeTab(kind, now);
    });
    el.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('.ofai-tab-x, .ofai-tabbar-pin')) return;
        e.preventDefault();
        // 同 × 那条：id 现读（替换语义下它会被改）
        const now = el.dataset.ofaiTabId;
        if (activeTabId === now) return;
        activateTab(now);
    });
    attachTabDragOut(el, kind);

    el.appendChild(txt);
    el.appendChild(x);
    if (list) list.appendChild(el);
    setTabTitleText(el, label);
    return el;
}

/**
 * 把标签**拖出标签栏** ⇒ 这一类面板自动摘成浮动窗，窗口跟着指针走（dockview 的 tab drag-out）。
 *
 * 为什么挂在标签上而不是标签栏上：标签栏空白处已经是"拖窗口"（见 float-window.js 的
 * onHeadDown）。同一块区域两套手势会打架，所以分工是：拖**标签** = 摘出去，拖**空白** = 挪窗。
 *
 * 触发条件是"指针离开标签栏的上下边界 12px"或"离起点超过 40px"——
 * 只按位移判会让"在栏内左右挪动去想点别条标签"误触发。
 */
function attachTabDragOut(el, kind) {
    el.addEventListener('pointerdown', (e) => {
        if (e.button != null && e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest('.ofai-tab-x, .ofai-tabbar-pin')) return;
        const bar = findBar();
        if (!bar) return;
        const barRect = bar.getBoundingClientRect();
        const sx = e.clientX;
        const sy = e.clientY;
        let fired = false;
        const onMove = (ev) => {
            if (fired) return;
            const dx = ev.clientX - sx;
            const dy = ev.clientY - sy;
            const 出栏 = ev.clientY < barRect.top - 12 || ev.clientY > barRect.bottom + 12;
            if (!出栏 && Math.hypot(dx, dy) < 40) return;
            const ov = bar.closest('.ofai-agent-overlay');
            if (!ov) return;
            // 桌面端才有"浮动窗"这回事。**不能要求已经是模态态**：文件预览默认就是停靠的，
            // "拖出去摘成窗"恰恰是从停靠态起步的那一步（这个判断条件把自己挡在门外过一次）。
            if (window.innerWidth < 1000) return;
            fired = true;
            if (!ov.classList.contains('ofai-fw')) floatToggleGroup(kind);
            import('./float-window.js').then((m) => m.beginFloatDrag(ov, ev)).catch(() => { });
            cleanup();
        };
        const cleanup = () => {
            window.removeEventListener('pointermove', onMove, true);
            window.removeEventListener('pointerup', cleanup, true);
            window.removeEventListener('pointercancel', cleanup, true);
        };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', cleanup, true);
        window.addEventListener('pointercancel', cleanup, true);
    });
}

/** 给测试台/排障看的一眼快照（不看内部变量猜）。 */
export function overlayTabState() {
    const bar = barEl();
    const shown = {};
    VIEWS.forEach((v, kind) => { shown[kind] = viewIsShown(v); });
    return {
        activeTabId, hidden, minimized: [...minimizedKinds], minimizedWindows: minimizedWindowEntries(),
        preview: !fileTabIsPinned(activeFileTabEl()),
        pinnedTabs: tabsOfKind('file').filter(fileTabIsPinned).map((t) => t.dataset.ofaiTabId),
        ids: barList().map((t) => t.dataset.ofaiTabId),
        kinds: barList().map((t) => t.dataset.ofaiTabKind),
        barVisible: !!(bar && bar.classList.contains('ofai-tabbar-on')),
        shown,
        // 多实例那一轮的排障口径：哪几条标签是"卸载过的快捷方式"、每类还活着几个实例。
        // 界面上一个都不读（样式是类名 + CSS 算的），这里只给测试台/排障用。
        suspended: barList().filter((t) => t.classList.contains(TAB_OFF_CLASS))
            .map((t) => t.dataset.ofaiTabId),
        alive: aliveInstanceIds('file').concat(aliveInstanceIds('agent')),
        keepMax: KEEP_ALIVE_MAX,
    };
}

/**
 * 这个视图现在的面板该不该显示：选中它、且没被减号藏起来。
 *
 * ⚠️ `hidden` 与 `openRequested` 是两个**不同**的量，之前这里把它们的极性写反了
 * （写成 `hidden && !view.openRequested()`），真机上"第一次点减号根本不隐藏"就是这个原因：
 *   · `hidden`（本文件的模块级标志）= **用户刚点了减号**。它只说"面板被这一下藏起来了"，
 *     是纯粹的**显示层状态** —— 它不改任何开关、不动标签、不销毁内容（见 hideOverlayTabs）；
 *     能清掉它的只有"打开"（openTab / showOverlayTabs）。
 *   · `view.openRequested()` = **产品那个开关现在是不是"开着"**（子 agent 是
 *     OFAI.agentOverlayOpen、文件是 OFAI.filePreviewOpen）。它代表"用户想要这一块开着"，
 *     被减号藏起来时它**照旧为真** —— 减号不是关闭，开关不该被这一下改掉。
 * 所以"面板被减号藏起来了"的判据是：**hidden 为真**（此时 openRequested 通常仍为真，
 * 因为它代表的是"用户想要它开着"）。写成 `!openRequested` 就等于"只有已经被关掉的视图才判为
 * 不可见"，而已经关掉的视图本来就该由下面的 isOpen()/标签判空，于是这一行成了摆设 ——
 * 真正该被它挡住的那一种（hidden=true 且 openRequested=true）反而漏了过去。
 */
function viewIsShown(view) {
    if (!view) return false;
    // 减号只收起当前这一扇窗；其它窗口、托盘里的其它记录不受影响。
    if (minimizedKinds.has(view.kind)) return false;
    const tabs = tabsOfKind(view.kind);
    if (tabs.length) return activeTabId === activeTabOfKind(view.kind);
    // 还没有标签：说明这一块是**面板自己开起来的**（产品里就有这种路：老代码/外部直接
    // 写 OFAI.filePreviewOpen = true，测试台也在这么用），这时按它自己的开关来。
    // 有标签之后就以标签为准 —— 那正是"两个面板不再重叠"的落点。
    return view.isOpen();
}

function activeTabOfKind(kind) {
    const tabs = tabsOfKind(kind);
    const remembered = lastActiveByKind.get(kind);
    if (remembered && tabs.some((t) => t.dataset.ofaiTabId === remembered)) return remembered;
    if (tabs.some((t) => t.dataset.ofaiTabId === activeTabId)) return activeTabId;
    return tabs.length ? tabs[0].dataset.ofaiTabId : '';
}

function rememberActiveTab(id) {
    const el = tabById(id);
    if (!el) return;
    const kind = el.dataset.ofaiTabKind;
    if (kind) lastActiveByKind.set(kind, String(id));
}

function refreshMinimizedFlag() {
    hidden = minimizedKinds.size > 0;
    return hidden;
}

/**
 * 当前被收进任务栏托盘的窗口。一个 kind 是一扇独立窗口（它自己的标签和内容都保留），
 * 顺序是最小化先后；标题取该窗口当前标签的文字，随重命名/切标签更新。
 */
export function minimizedWindowEntries() {
    for (const kind of [...minimizedKinds]) {
        if (!tabsOfKind(kind).length) minimizedKinds.delete(kind);
    }
    refreshMinimizedFlag();
    return [...minimizedKinds].map((kind) => {
        const view = viewOf(kind);
        const id = activeTabOfKind(kind);
        const el = tabById(id);
        const title = String((el && el.querySelector('.ofai-tab-text')?.textContent)
            || (el && el.title) || (view && view.label) || kind).trim();
        return {
            kind,
            title,
            tabCount: tabsOfKind(kind).length,
            typeLabel: kind === 'file' ? '文件窗口' : (kind === 'agent' ? '子 Agent' : ((view && view.label) || '窗口')),
            icon: kind === 'file' ? 'file-text' : (kind === 'agent' ? 'layers' : 'app-window'),
        };
    });
}

function notifyWindowTray() {
    try {
        window.dispatchEvent(new CustomEvent('ofai-window-tray-changed', {
            detail: { windows: minimizedWindowEntries() },
        }));
    } catch { /* 托盘只是显示层，通知不到不影响最小化本身 */ }
}

/** 从托盘释放一个最小化窗口：保留原标签与实例，只撤销该 kind 的隐藏并切回它。 */
export function restoreMinimizedWindow(kind) {
    const k = String(kind || '');
    if (!minimizedKinds.has(k)) return false;
    minimizedKinds.delete(k);
    refreshMinimizedFlag();
    const id = activeTabOfKind(k);
    if (!id) {
        syncTabBar();
        notifyWindowTray();
        return false;
    }
    activateTab(id);
    notifyWindowTray();
    return true;
}

// ── 视图注册（子 agent 面板 / 文件预览各注册一次）───────────────────────────
//   registerOverlayTab({
//     kind, label,
//     isOpen()        —— 内容层还开着吗（= 还没被关掉）
//     openRequested() —— 产品那个开关是不是"开着"（用户想要这一块开着）。
//                        ⚠️ 两种"收起"要分清楚：**减号隐藏**不改它（hidden 只管显示层，
//                        用户并没有说不要它了）；**关闭**（面板的叉 / 标签被关光 /
//                        视图自己的 close()）才把它置假。
//     open(ref)       —— 切到这一个（实例还在 ⇒ 直接显示；不在 ⇒ 载入内容）。
//                        内部会调回 openTab 同名 id
//     reopen(ref)     —— 【可选】这一个实例**已经被卸载**时点它的标签：重新加载。
//                        不声明就退回 open(ref)（老视图只有这一条路）
//     bodyEl(id)      —— 【可选】那一个实例的滚动容器（隐藏/显示之间要保住 scrollTop）
//     closeInstance(id) —— 【可选】关掉**某一个**实例（标签自己的叉走它：卸内容、清监听）
//     close()         —— 关掉这个视图（面板自己那个叉走的路；整类收干净）
//     allowMultiTab() —— 这个视图能不能同时存在多个标签（多实例之后恒 true）
//     hasInstance(id) —— 【可选】那一个实例现在还在不在（标签层靠它画"快捷方式"浅色态）
//     forceStop()     —— 手机端互斥：被别的面板挤掉时整类收起
//   })
export function registerOverlayTab(view) {
    if (!view || !view.kind) return null;
    VIEWS.set(view.kind, view);
    bindLayer();
    return view;
}

/** 面板自己声明的"我该不该显示"回调，overlay-shell 的 isOpen() 直接用它。 */
export function overlayViewIsShown(kind) {
    return viewIsShown(viewOf(kind));
}
// 极性反向档（?break=minuspolarity）要把**所有**判据都装回反的：上面这个出口是
// overlay-shell 的 isOpen() 走的门，如果只有内部那几处读到反极性、这个出口读正常的，
// 反向档就会"半红半绿"，量的不是当年那个 bug。所以装完之后把这个出口重新绑一次。
if (BREAK_MINUS_POLARITY) {
    overlayViewIsShown = (kind) => viewIsShown(viewOf(kind));
}

export function overlayTabActiveId() { return activeTabId; }
export function overlayTabsHidden() { return hidden; }
export function overlayTabsPinned() { return fileTabIsPinned(activeFileTabEl()); }

/** 固定按钮只改当前活动的文件标签；没有活动文件标签时不动任何东西。 */
export function setOverlayTabsPinned(v) {
    const active = activeFileTabEl();
    if (!active) return;
    active.dataset.ofaiTabPinned = v ? 'true' : 'false';
    syncTabBar();
}

/**
 * 打开（或切到）某个标签。
 * opts.replace = true ⇒ 复用/替换 opts.id 这个标签（预览态下打开新文件就是这条路）；
 * 否则没有这个 id 就新建一个。
 */
export function openTab(kind, opts = {}) {
    const view = viewOf(kind);
    if (!view) return '';
    buildBar();
    // 打开哪一扇窗只恢复哪一扇；别的窗口继续留在托盘里。
    minimizedKinds.delete(kind);
    refreshMinimizedFlag();
    const id = String(opts.id || (kind + ':' + (++seq)));
    const el = tabById(id);
    if (!el) {
        // ⚠️ 这里**不能**写成 `if (!el && !opts.replace)`：opts.replace 只说明
        // "这一次打开是复用/替换语义"，不代表那个标签一定已经存在。写成那样的话，
        // 替换会静默失效 —— 新标签没建出来、活动 id 却指着一个不存在的标签，
        // 于是"标签数不变"看着对，其实是"根本没换"（测试台 D3 那条就是这么红的）。
        //
        // ⚠️ 替换语义下改的是**现有那一条**标签（同一条标签换了内容），所以先按当时活动的
        // 那一条去找它：调用方给的 id 是新内容的 id（file:<新路径>），那条标签这会儿还叫
        // 旧内容的 id，按新 id 是找不到的 —— 直接新建的话就变成"标签数 +1"，
        // 预览态的替换语义当场失效（实测红的就是 D0/D2/D3）。
        let target = null;
        if (opts.replace) {
            target = tabById(activeTabId)
                || tabsOfKind(kind)[tabsOfKind(kind).length - 1] || null;
        }
        if (target) {
            const oldId = target.dataset.ofaiTabId;
            if (oldId !== id) {
                if (activeTabId === oldId) activeTabId = id;
                if (lastActiveByKind.get(kind) === oldId) lastActiveByKind.set(kind, id);
                target.dataset.ofaiTabId = id;
            }
            if (opts.setRef != null) target.dataset.ofaiTabRef = String(opts.setRef);
            setTabTitle(kind, id, opts.label || view.label || kind);
        } else {
            makeTabEl(kind, id, opts.label || view.label || kind);
            if (opts.setRef != null) {
                const made = tabById(id);
                if (made) made.dataset.ofaiTabRef = String(opts.setRef);
            }
        }
    } else if (opts.label) {
        setTabTitle(kind, id, opts.label);
    }
    activeTabId = id;
    rememberActiveTab(id);
    syncTabBar();
    return id;
}

/**
 * 预演"这一次打开会落在哪个标签"（不建 DOM，也不改状态）。
 * 产品侧靠它决定"复用替换 / 新开一个"，再照结果调 openTab(..., { replace })。
 *
 * ⚠️ 多实例那一轮**没有**在这里加"多实例视图各开各的"那条短路（本来留的岔口就是这一句）。
 * 理由是这两件事根本不是一回事：
 *   · `allowMultiTab` 说的是"同一个 kind 能不能同时有好几个**实例**" —— 现在能；
 *   · `planTabOpen` 说的是"这次打开是复用当前这条**标签**，还是新开一条" —— 那是
 *     用户看得见的**标签语义**（预览态替换 / 固定态新开），与实例能不能多活无关。
 * 真按"多实例 ⇒ 永远新开"写，预览态的**替换语义就没了**：斜体时打开另一个文件会变成
 * "又多一条标签"（测试台 ㉔D2/D3 就是这么红的），而用户那条口径一个字都没改。
 * 被替换掉的那条标签，它的**实例仍然活着**（实例仓库按 LRU 保活）—— 这正是保活的用武之地。
 */
export function planTabOpen(kind, openingId = '') {
    const view = viewOf(kind);
    const none = { id: '', replace: false };
    if (!view) return none;
    if (BREAK_NO_PREVIEW) return none;          // 反向控制：永远新开
    if (kind === 'file') {
        const active = activeFileTabEl();
        // 只有当前活动的未固定文件标签才是可复用的预览位。固定标签永不被别的文件顶替；
        // 活动的是子 agent 时也不去误替换后台某个未固定的文件。
        if (!active || fileTabIsPinned(active)) return none;
        const curId = active.dataset.ofaiTabId;
        // 目标文件已经开着（可能在后台且已固定）：这一枪只是切回那条标签，不能拿它来覆盖当前预览。
        if (openingId && String(openingId) !== curId && tabById(String(openingId))) return none;
        return { id: curId, replace: true };
    }
    const unpinned = tabsOfKind(kind);
    if (!unpinned.length) return none;
    const cur = unpinned.find((t) => t.dataset.ofaiTabId === activeTabId) || unpinned[0];
    return { id: cur.dataset.ofaiTabId, replace: true };
}

export function setTabTitle(kind, id, text) {
    setTabTitleText(tabById(id), text);
    notifyWindowTray();
}

/** 给 Esc / 开关按钮判断"我是不是当前那一个"。 */
export function isTabActive(kind, id) {
    if (!id) return tabsOfKind(kind).length === 0;
    return activeTabId === id;
}

/**
 * 关标签/清整排之前先把固定按钮救回动作栏。它可能正作为活动文件标签的第一个子节点，
 * 直接 el.remove() 会把按钮连同监听器和固定状态一起丢掉（标签栏从此再也固定不了）。
 */
function rescuePinFromTab(el) {
    if (!el) return;
    const pin = el.querySelector(':scope > .ofai-tabbar-pin');
    if (!pin) return;
    const bar = el.closest('.ofai-tabbar') || findBar();
    const actions = bar ? bar.querySelector('.ofai-tabbar-actions') : null;
    if (actions && pin.parentElement !== actions) actions.insertBefore(pin, actions.firstChild);
    el.classList.remove('ofai-tab-pin-host');
}

/** 关掉一个标签（只关这一个）。 */
export function closeTab(kind, id) {
    const view = viewOf(kind);
    const el = tabById(id);
    if (!view || !el) return false;
    rescuePinFromTab(el);
    el.remove();
    // 多实例之后，"关掉这一条标签"必须**连那一个实例一起收** —— 这是本轮与"减号隐藏"最大的
    // 区别，也是用户要的"卸载"：内容、监听、定时器、DOM 全清掉，再打开是干净的。
    // 注意这一步**不是** kind 级的 view.close()：关一条标签不该把同类别的别的标签一起收了
    // （面板的叉那条路会逐条 closeTab，自然把整类收干净，见 bindLayer 的 ofai:overlay-close）。
    // 收实例失败也不能把"标签从栏上摘掉"这件事一起吞了（那是用户看得见的那一步）。
    if (typeof view.closeInstance === 'function') {
        try { view.closeInstance(String(id)); } catch { /* 实例没收拾干净也要把标签关掉 */ }
    }
    const rest = tabsOfKind(kind);
    if (rest.length) {
        const next = rest[rest.length - 1].dataset.ofaiTabId;
        if (lastActiveByKind.get(kind) === id) lastActiveByKind.delete(kind);
        if (activeTabId === id) activateTab(next);
        else {
            if (!lastActiveByKind.has(kind)) lastActiveByKind.set(kind, next);
            syncTabBar();
        }
        return true;
    }
    // 这一个视图的标签关光了 ⇒ 面板也收掉。
    // ⚠️ 这一条在**保活**这一轮改了口径：以前"内容留着"靠的是单例那一个壳一直不销毁；
    // 现在"留着"这件事由实例仓库负责（最多 KEEP_ALIVE_MAX 个），而"标签关光了"意味着
    // 这一块面板该收起来 —— 开关位必须跟着置假，否则 viewIsShown 会一直说"该显示"。
    // 托盘里关一个最小化窗口时，活动标签可能属于另一扇仍在看的窗口：只清掉本窗口的
    // 状态，不能顺手把别人的 activeTabId 清空。当前可见的那条若正是本窗口，则交回空。
    const activeIsOtherKind = !!activeTabId && activeTabId !== id && !!tabById(activeTabId);
    if (!activeIsOtherKind) activeTabId = '';
    lastActiveByKind.delete(kind);
    minimizedKinds.delete(kind);
    refreshMinimizedFlag();
    // ⚠️ 这里**不许**改写 `view.openRequested`（曾经写过 `view.openRequested = () => false`）。
    // 那是在别人的对象上换掉一等公民，而且**正好绕开了 viewIsShown 里的极性**：被换掉之后
    // openRequested() 恒假，"hidden=true 且用户想开着"这一种永远走不到，于是真机上
    // "点减号不隐藏"这个 bug 在测试台里量不出来（断言绿、功能坏）。
    // "关掉"这件事由视图自己那一份实现收口 —— `view.close()` 本来就会把产品开关置假
    // （closeFilePreview / collapseAgentOverlay），于是 isOpen() 为假 ⇒ viewIsShown 为假。
    if (typeof view.close === 'function') view.close();
    syncTabBar();
    return true;
}

/**
 * 把某个标签切成当前：先让**它那一个实例**显示出来（内容不在了就现载），再同步可见性。
 *
 * 多实例这一轮的落点就在这个函数里，一共三件事：
 *   ① 实例还活着 ⇒ view.open(ref) 走的是"显示 + 还原滚动位置"那条快路（各自实现里判的）；
 *      实例已经被卸载 ⇒ 走 view.reopen(ref) —— **重新加载**（用户口径："卸载后点它就重新加载"）。
 *      两条路都由视图自己决定，标签层只负责在"不在了"的时候叫 reopen（这里不 import 任何视图）。
 *   ② activateInstance：把 LRU 记到这一个身上，并挑最久未用的那个去卸载
 *      （保活 5 个，见 KEEP_ALIVE_MAX）。
 *   ③ 卸载完之后 refreshSuspendedMarks 会把"已经没内容的标签"画成浅色（快捷方式）。
 */
function activateTab(id) {
    const el = tabById(id);
    if (!el) return;
    const kind = el.dataset.ofaiTabKind;
    const view = viewOf(kind);
    const ref = el.dataset.ofaiTabRef || '';
    activeTabId = id;
    rememberActiveTab(id);
    const aliveBefore = tabInstanceAlive(kind, id);
    if (view && typeof view.open === 'function') {
        // open() 内部会调回 openTab(同名 id) ⇒ 复用同一个标签，不会长出第二个
        try {
            if (!aliveBefore && typeof view.reopen === 'function') view.reopen(ref);
            else view.open(ref);
        } catch { /* 打不开就当没点 */ }
    }
    activateInstance(kind, id);
    syncTabBar();
    // 显示出来了才量得到高度 ⇒ 滚动位置要在下一帧还回去
    setAfterLayout(() => restoreScrollOfActive());
}

// ── 标签栏 DOM ────────────────────────────────────────────────────────────
/**
 * 把标签栏建出来（懒建：有第一条标签时才建）。**建出来不马上决定挂在哪** ——
 * 挂载点是"当前活动的那块面板"，由 syncTabBar 每回都重新算一遍（见 placeBarInPanel）。
 * 顺序这么排的理由：建标签这一刻面板可能还没被标成"该显示"（比如文件面板的开关位
 * 是在 openTab 之后才置上的），在 buildBar 里定挂载点会定到上一块面板去。
 */
function buildBar() {
    // 用 findBar 而不是 barEl：面板被摘下去时标签栏会变成游离子树，
    // 那时只按 id 找就"看不见"它了，会又建一条新的（旧的连标签一起丢掉）。
    let bar = findBar();
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.className = 'ofai-tabbar';
    bar.setAttribute('role', 'tablist');
    if (!layoutHooked) {
        layoutHooked = true;
        onOverlayLayout(() => {
            const b = findBar();
            if (b) paintMaxBtn(b);
        });
        // 双击标题栏直接走 float-window.toggleFloatMax，不经过按钮点击；它改完类会发这个
        // 通知，让图标/提示跟着 W ↔ M 同步，不靠下一次布局碰巧刷新。
        window.addEventListener('ofai-float-mode-changed', () => {
            const b = findBar();
            if (b) paintMaxBtn(b);
        });
    }
    bar.innerHTML = ''
        + '<div class="ofai-tabbar-list"></div>'
        + '<div class="ofai-tabbar-actions">'
        + '<button type="button" class="ofai-tabbar-btn ofai-tabbar-pin"></button>'
        // 文件预览自己的动作（下载/原文或预览/自动换行）由 file-preview.js 挂在这个固定槽里。
        // 放在固定之后、窗口状态键之前；固定按钮移进当前文件标签后这里正好接替原位。
        + '<div class="ofai-tabbar-file-actions"></div>'
        // 窗口状态键在最小化右边、关闭左边（Windows 的 ─ ▢ × 顺序）。
        // 它按当前状态切换语义：停靠→窗口化；浮动窗口→最大化；最大化→窗口化。
        + '<button type="button" class="ofai-tabbar-btn ofai-tabbar-min" title="最小化到托盘（不是关闭：标签和内容都留着）" aria-label="最小化窗口到托盘">' + iconSvg('minus', 14) + '</button>'
        + '<button type="button" class="ofai-tabbar-btn ofai-tabbar-max" title="最大化 / 还原（双击组头也行）" aria-label="最大化或还原面板">' + iconSvg('maximize-2', 14) + '</button>'
        + '<button type="button" class="ofai-tabbar-btn ofai-tabbar-close" title="关闭窗口（连同里面的全部标签页）" aria-label="关闭整个窗口">' + iconSvg('x', 14) + '</button>'
        + '</div>';
    bar.querySelector('.ofai-tabbar-max').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ov = bar.closest('.ofai-agent-overlay');
        if (!ov) return;
        if (!ov.classList.contains('ofai-fw')) {
            // 停靠态点窗口化：先摘成独立窗，且总是落在正常窗口态。
            // 上次若恰好存的是 max=true，applyFloatLayout 会先恢复成最大化；这里立刻还原到
            // 它保存的窗口化边界。绝不把“窗口化”做成浮满全屏。
            const nowFloating = floatToggleGroup(activeKind() || 'agent');
            if (nowFloating && ov.classList.contains('ofai-fw-max')) floatToggleMax(ov);
        } else if (ov.classList.contains('ofai-fw-max')) {
            // 真正全屏（例如双击标题栏进入）时，窗口化只退回正常浮动边界。
            floatToggleMax(ov);
        } else {
            // 正常窗口点最大化：回到占满工作区的停靠/最大化面板，不进入无边全屏。
            floatToggleGroup(activeKind() || 'agent');
        }
        paintMaxBtn(bar);
    });
    bar.querySelector('.ofai-tabbar-min').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ov = bar.closest('.ofai-agent-overlay');
        hideOverlayTabs(activeKind() || (ov && ov.dataset.ofaiEscapeShell) || '');
    });
    bar.querySelector('.ofai-tabbar-close').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ov = bar.closest('.ofai-agent-overlay');
        requestOverlayClose(activeKind() || (ov && ov.dataset.ofaiEscapeShell) || '');
    });
    bar.querySelector('.ofai-tabbar-pin').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // 固定的图钉是一个一次性动作，且只固定当前这一个文件标签，不给别的标签或以后新开的标签
        // 打上“全局固定”。已经从固定标签那里新开的未固定标签，自己仍可再点一次固定。
        const active = activeFileTabEl();
        if (!active || fileTabIsPinned(active)) return;
        setOverlayTabsPinned(true);
    });
    paintMaxBtn(bar);

    // ⚠️ 这里先记下引用：刚建出来还没进文档，`getElementById` 是找不到它的，
    // 而 makeTab → setTabTitle → tabById → findBar 这条路马上就会来问它。
    lastBarRef = bar;
    return bar;
}

/**
 * 把标签栏放进**活动面板**里、**紧跟在标题行（head）后面** —— 也就是 `-panel` 的第二个孩子。
 *
 * 为什么是"第二个孩子"：壳的结构是 `-panel > -head + #<id>-conv`（mountOverlayShell 写死的），
 * 标签栏要落在 head 之下、内容区之上，那就只能是 head 的下一个兄弟。
 *
 * 同一个节点**搬**过去（insertBefore 对已经在别处的节点是移动，不是克隆）——
 * 别建第二份：两份的话，切标签时两条栏会各显示一半标签。
 * 搬动会重置标签列表的横向滚动位置，所以先记下 scrollLeft 再写回去
 * （用户要的"多了横向滚动"不能因为切了个标签就跳回最左边）。
 */
function placeBarInPanel(bar, panel) {
    if (!bar || !panel) return false;
    // head 按"直接孩子"找，不用后代选择器：面板内容区里理论上也可能出现同名类。
    const head = Array.prototype.find.call(panel.children, (n) =>
        n.classList && n.classList.contains('ofai-agent-overlay-head')) || null;
    // 顺序按 dockview（也是 VS Code）：**标签栏在最上面**，head 退化成一排工具条压在它下面。
    // 早先是"head 在上、标签栏在下"，文件预览那份 head 里标题和标签上的标题重复，
    // 看着像两条标题打架。所以现在一律插到最前面。
    if (bar.parentNode === panel && bar === panel.firstElementChild) return true;   // 已经在位，别白搬
    const list = bar.querySelector('.ofai-tabbar-list');
    const left = list ? list.scrollLeft : 0;
    panel.insertBefore(bar, panel.firstChild);
    if (list && left) list.scrollLeft = left;
    void head;
    return true;
}

// （这里原先还有一份 makeTab；多实例这一轮它被搬到"实例仓库"那一段旁边改名成 makeTabEl ——
//  标签的建法只有一处实现，免得两份悄悄走歪。）

/**
 * 窗口状态键（在最小化与关闭之间）的图标与文案。
 *
 * 它是同一个按钮的三种外观，图标表示“点下去会去哪”：
 *   · 停靠态 → 窗口化：浮成正常大小的独立窗口，图标用向内收拢的 minimize-2；
 *   · 普通浮动窗口 → 最大化：回落成占满工作区的停靠/最大化面板，图标用向外展开的 maximize-2；
 *   · 已最大化 → 窗口化：还原到最大化前的边界，图标回到 minimize-2。
 * 状态只体现在图标/提示文字和真实窗口几何上，不靠背景色或强调色。
 */
function paintMaxBtn(bar) {
    const btn = bar && bar.querySelector('.ofai-tabbar-max');
    if (!btn) return;
    const ov = bar.closest('.ofai-agent-overlay');
    const floating = !!(ov && ov.classList.contains('ofai-fw'));
    const maximized = !!(floating && ov.classList.contains('ofai-fw-max'));
    const maximizeAction = floating && !maximized;
    btn.innerHTML = iconSvg(maximizeAction ? 'maximize-2' : 'minimize-2', 14);
    btn.title = maximizeAction
        ? '最大化（恢复成占满工作区的面板）'
        : (maximized ? '窗口化（退出最大化，恢复成浮动窗口）' : '窗口化（浮成可拖动的独立窗口）');
    btn.setAttribute('aria-label', btn.title);
    btn.dataset.ofaiMaxMode = maximizeAction ? 'max' : 'window';
}

// 布局一变就重画那颗按钮（浮 ↔ 停、宽窄屏切换、面板开合都会走到这里）。
// ⚠️ 不能写成模块顶层的 `onOverlayLayout(...)`：overlay-shell 和这个文件是**互相**引用的，
// 顶层调用时对方的 `LAYOUT_HOOKS` 还在 TDZ 里（真机上直接 ReferenceError，页面白掉）。
// 所以挂在 buildBar 里，只登记一次 —— 那时两个模块早就初始化完了。
let layoutHooked = false;

/** 重画标签栏的可见性 / 选中态 / 斜体态，并把结果同步给 overlay-shell。 */
export function syncTabBar() {    // ⚠️ 这里必须用 findBar 而不是 barEl：壳（面板）被摘下去重挂时，标签栏会跟着变成
    // **游离子树** —— `getElementById` 就找不到它了。早退会让它永远接不回来：
    // 标签还在、监听器还在，但屏幕上什么都没有，而且**一声不响**。
    // 所以先把它认回来，再谈摆在哪。
    const bar = findBar();
    if (!bar) return;
    // 挂载点 = 当前活动的那块面板（见 tabBarHostEl）。每一条标签的增删、每一次切换、
    // 每一次开关面板都会走到这里 ⇒ "跟着搬到新的活动面板"这件事只在这一处发生，
    // 不用另挂观察器；搬的始终是**同一个节点**（placeBarInPanel 里是移动不是克隆）。
    const host = tabBarHostEl();
    if (host) placeBarInPanel(bar, host);

    const anyTab = barList().length > 0;
    // 手机端不出标签栏（用户口径）：判据复用 dom.js 的 isMobileLayout()，不另造一套。
    // 哪怕只有一个标签也要出：那一排上还挂着「固定」和「减号（隐藏）」两个固定按钮，
    // 藏起来的话用户就没有"隐藏这一块"的入口了。
    // 没有活动面板（两个视图都关掉 / 都被减号整块藏起来）也**不出**：它这时就在一块
    // 藏起来的面板里，"跟着藏"是自然结果，不该再把它摆到别处去占地方。
    const show = anyTab && !isMobileLayout() && !!host;
    const parent = bar.parentElement;
    if (parent) {
        // 让位标记挂在**当前容器**上（CSS 那条 `.ofai-tabbar-off .ofai-tabbar{display:none}` 是
        // 后代选择器，挂在哪一层都吃得到）。换容器时把上一个摘掉 —— 不摘的话旧面板会留着这个类，
        // 等它下次变成活动面板时，标签栏一进去就被藏起来了。
        if (offMarkedHost && offMarkedHost !== parent) offMarkedHost.classList.remove('ofai-tabbar-off');
        parent.classList.toggle('ofai-tabbar-off', !show);
        offMarkedHost = parent;
    }
    bar.classList.toggle('ofai-tabbar-on', show);

    // 组操作里那颗按钮的图标/提示跟着"现在是不是浮动态"走
    paintMaxBtn(bar);

    const shownKinds = new Set();
    VIEWS.forEach((v) => { if (viewIsShown(v)) shownKinds.add(v.kind); });
    // 活动的是文件时才亮文件动作槽；切换到子 Agent 标签后绝不把下载/换行留到别人的栏里。
    const fileActive = shownKinds.has('file') && activeKind() === 'file';
    bar.classList.toggle('ofai-tabbar-file', fileActive);
    barList().forEach((el) => {
        const kind = el.dataset.ofaiTabKind;
        const id = el.dataset.ofaiTabId;
        const isActive = shownKinds.has(kind) && id === activeTabId;
        el.classList.toggle('ofai-tab-on', isActive);
        el.setAttribute('aria-selected', isActive ? 'true' : 'false');
        // 预览态（未固定）的文件标签标题是斜体 —— 照 VS Code，但逐标签判断：
        // 固定 A 后从 A 新开的 B 仍是预览态；固定 B 不影响 A，也不影响子 Agent 标签。
        const pinned = fileTabIsPinned(el);
        el.classList.toggle('ofai-tab-preview', kind === 'file' && !pinned);
        el.classList.toggle('ofai-tab-pinned', pinned);
        // ── "卸载过的标签 = 快捷方式"（用户口径：卸载后点开的用**浅色文字**表示）──
        // 判据**只在两点**上取：① 这个标签以前开过（suspendedTabs 里记着它被卸载过）；
        // ② 现在这一类里没有活着的实例（实例仓库说了算）。两条都成立才算"点了要重新加载"。
        // 为什么必须有第 ① 条：从没打开过的标签也"没有实例"，把它一起涂浅色的话，
        // "还没载入"和"已经被卸载"在屏幕上就分不出来了（用户要区分的是后者）。
        const liveNow = tabInstanceAlive(kind, id);
        if (liveNow) suspendedTabs.delete(id);
        const suspended = !liveNow && suspendedTabs.has(id);
        // 反向控制 keeplight：卸载之后**不涂**那个浅色类（用来证明那几条断言量的是这个态）。
        // 生产代码永不置位。
        el.classList.toggle(BREAK_NO_SUSPEND_MARK ? 'ofai-tab-nodefault' : TAB_SUSPENDED_CLASS, suspended);
        if (suspended) {
            // 悬停提示如实说它现在的状态（标题原本是标签文字，这里顺带说明点它会怎样）。
            el.title = (el.querySelector('.ofai-tab-text') ? el.querySelector('.ofai-tab-text').textContent : '')
                + ' —— 内容已卸载，点击标签页重新加载';
        }
    });
    syncPinPlacement(bar, fileActive);
    syncPinBtn();
    syncOverlayLayouts();
    // 实例的显隐收口在这里：**一次只让当前那一个实例可见**，其余 hidden 但不销毁。
    // 为什么必须显式写 hidden：面板（overlay）的显隐由 overlay-shell 管，但"哪一份实例"
    // 是**面板内部**的事 —— 面板一显示，它底下所有还活着的实例层会**同时**排在屏幕上
    //（实测：两个文件的内容叠在一起、"当前是哪一份"整个错位）。
    syncPaneVisibility();
    // 谁该显示刚刚定下来 —— 需要跟着"可见的那一份"走的引用标记（比如文件预览那个老 id）
    // 在这一刻刷新最可靠：放早了会落在上一份还可见的实例上。
    VIEWS.forEach((v) => {
        // 标记刷不上不影响主流程（面板该显示还是显示，只是"哪个 id 指哪一份"没跟上）
        if (typeof v.syncRefs === 'function') { try { v.syncRefs(); } catch { /* 忽略 */ } }
    });
    // 标题、数量、顺序或最小化状态有变化时，桌面任务栏替身按钮/弹出列表跟着重画。
    notifyWindowTray();
}

/**
 * 只让"当前那一条标签"对应的实例可见。
 * 判据是实例节点上的 `data-ofai-pane-id`（= 标签 id / 实例键）与 activeTabId 相等；
 * 选中态没算出来（activeTabId 指向的标签不在栏上）时**一份都不显示** ——
 * 那说明这一块本来就不该显示（面板也确实是收起的）。
 */
function syncPaneVisibility() {
    document.querySelectorAll('.ofai-tab-pane[data-ofai-pane-kind]').forEach((pane) => {
        pane.toggleAttribute('hidden', pane.dataset.ofaiPaneId !== activeTabId);
    });
}

function syncPinBtn() {
    const bar = barEl();
    if (!bar) return;
    const btn = bar.querySelector('.ofai-tabbar-pin');
    if (!btn) return;
    const active = activeFileTabEl();
    const pinned = fileTabIsPinned(active);
    btn.innerHTML = iconSvg(pinned ? 'pin' : 'pin-off', 14);
    btn.classList.toggle('ofai-switch-on', pinned);
    btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
    btn.title = pinned
        ? '已固定当前标签页：打开其他文件会在新标签页打开。'
        : active
            ? '预览标签页（斜体）：打开其他文件会替换此标签页。点击「固定」只保留当前标签页。'
            : '固定当前文件标签页';
    btn.setAttribute('aria-label', pinned ? '已固定当前预览标签页' : '固定当前预览标签页');
}

/**
 * 固定按钮跟着正在看的文件标签走：放进该标签文字左边，成为标签自身的一部分；
 * 没有活动文件（例如切到子 Agent 标签）时回右上动作栏，保持原有行为。
 * 它是同一颗按钮（不是克隆），所以点击语义、aria-pressed、焦点都不变。
 */
function syncPinPlacement(bar, fileActive) {
    const pin = bar.querySelector('.ofai-tabbar-pin');
    if (!pin) return;
    const actions = bar.querySelector('.ofai-tabbar-actions');
    const tabs = Array.from(bar.querySelectorAll('.ofai-tab'));
    const host = fileActive
        ? tabs.find((el) => el.dataset.ofaiTabKind === 'file' && el.classList.contains('ofai-tab-on'))
        : null;
    tabs.forEach((el) => el.classList.toggle('ofai-tab-pin-host', el === host));
    if (host) {
        if (pin.parentElement !== host || host.firstElementChild !== pin) host.insertBefore(pin, host.firstChild);
    } else if (actions && pin.parentElement !== actions) {
        actions.insertBefore(pin, actions.firstChild);
    }
}

/**
 * 把当前标签**它自己那一个**滚动容器恢复到它记住的位置。
 * 这是"隐藏而不销毁、切回来还能接着看"的关键一步：overlay-shell 的 reparent 只保
 * "搬动那一刻"的位置；被藏起来再显示时（display:none 会把 scrollTop 清零），得我们自己写回。
 *
 * ⚠️ 多实例这一轮的关键改动：**按实例 id 记**，不再按 kind 记。
 * 每个实例的滚动位置记在**它自己的 bodyEl** 上（data-ofai-tab-scroll）+ 一张
 * 实例 id → 元素的表里；按 kind 只记一个的话，文件 A 的记号会被文件 B 的覆盖，
 * 切回 A 时量到的是 B 的位置。
 */
export function restoreScrollOfActive() {
    const kind = activeKind();
    const view = viewOf(kind);
    if (!view) return;
    const id = activeTabId;
    let el = bodyElOfInstance(kind, id);
    // 老路径（没有实例的视图）：退回它自己声明的单例 bodyEl，行为与以前逐字一致。
    if (!el && typeof view.bodyEl === 'function') {
        try { el = view.bodyEl(id); } catch { el = null; }
    }
    if (!el) return;
    if (boundBodies.get(id) !== el) {
        const prev = boundBodies.get(id);
        if (prev && prev.__ofaiScrollCb) prev.removeEventListener('scroll', prev.__ofaiScrollCb);
        const cb = () => { el.dataset.ofaiTabScroll = String(el.scrollTop); };
        el.addEventListener('scroll', cb, { passive: true });
        el.__ofaiScrollCb = cb;
        boundBodies.set(id, el);
    }
    const saved = Number(el.dataset.ofaiTabScroll || 0);
    if (saved > 0 && el.scrollTop !== saved) el.scrollTop = saved;
}

/** 实例被卸载时把它那张滚动监听表也清掉（否则表会随着开过的文件一直长）。 */
function forgetScrollBinding(id) {
    const prev = boundBodies.get(id);
    if (prev && prev.__ofaiScrollCb) prev.removeEventListener('scroll', prev.__ofaiScrollCb);
    boundBodies.delete(id);
}

/** 减号：把这扇窗口收进托盘（不是关闭）—— 标签、内容、滚动位置都留着。 */
export function hideOverlayTabs(kind = '') {
    let k = String(kind || activeKind() || '');
    if (!k) {
        const shown = [...VIEWS.values()].find((v) => viewIsShown(v));
        k = shown ? shown.kind : '';
    }
    if (k && viewOf(k)) minimizedKinds.add(k);
    refreshMinimizedFlag();
    syncTabBar();
}

/** 打开/释放指定窗口；不传 kind 的旧入口清空所有最小化记录。 */
export function showOverlayTabs(kind = '') {
    if (kind) minimizedKinds.delete(String(kind));
    else minimizedKinds.clear();
    refreshMinimizedFlag();
    syncTabBar();
}

// ── 跨面板事件：一个面板里的叉 / Esc / 遮罩，能关掉整块面板而不用互相 import ──
function bindLayer() {
    if (layerBound) return;
    layerBound = true;
    // 整块面板的叉（= 浏览器窗口那个叉）：把它这一类的标签全关掉。
    // 语义就是"关掉整个面板"，所以标签栏也一起清空；内容留着（下次打开立刻回来）。
    window.addEventListener('ofai:overlay-close', (e) => {
        const kind = String((e.detail && e.detail.kind) || '');
        const view = viewOf(kind);
        if (!view) return;
        minimizedKinds.delete(kind);
        refreshMinimizedFlag();
        const ids = tabsOfKind(kind).map((t) => t.dataset.ofaiTabId);
        if (!ids.length) {
            // 一条标签都没有 ⇒ 这一块只能是被产品直接收起来的（老路径直接写
            // OFAI.filePreviewOpen = false），所以只调视图自己的关闭口。
            // ⚠️ 同样**不许**改写 `view.openRequested`（理由见 closeTab 里那段）：
            // 关掉之后开关本来就该是假，改写了只会让"减号隐藏"那条判据量不出来。
            if (typeof view.close === 'function') view.close();
            syncTabBar();
            return;
        }
        ids.forEach((id) => closeTab(kind, id));
    });
    // 减号（隐藏）
    window.addEventListener('ofai:overlay-hide', () => hideOverlayTabs());
    // ── Esc：全酒保**唯一**的一处键盘监听 ──────────────────────────────────
    // 语义：关掉**当前那一个**视图（子 agent 面板或文件预览），另一个不受影响。
    //
    // 为什么必须收成一处：以前是每个壳各往 document 挂一个 keydown 监听，
    // 两个面板同时注册之后，一次 Esc 会两处都跑到 —— **一次按 Esc 关掉两个面板**。
    // 收成一处之后，这个 bug 从结构上消失了：一次 Esc 只有一次"关掉当前视图"的调用，
    // 而各面板也不必再自己加"我现在是不是当前那一个"的守卫（那种守卫在标签句柄对不上时
    // 会把 Esc 变成空操作 —— 面板明明显示着，按 Esc 却什么都不发生）。
    //
    // 为什么是**捕获**阶段（第三个参数 true）：护盾（shield.js）在酒保根节点上做的是
    // 冒泡阶段的 stopPropagation，冒泡阶段的 document 监听根本收不到键盘事件 ——
    // 焦点在壳里时按 Esc 会关不掉面板。捕获阶段跑在护盾之前，不受影响。
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (BREAK_ESC_SUPPRESS) return;      // 测试台摆状态期间让开（见 overlayTabsEscapeSuppress）
        // 反向控制档：Esc 退回"每个壳各挂一个监听"的旧世界，这一处就整个不参与
        // （否则会变成"旧监听 + 新监听"叠加，量出来的不是旧行为）。
        if (BREAK_ESC_BOTH) return;
        // 输入框 / 设置弹窗 / 提问框里的 Esc 是它们自己的（撤格、关弹窗），别抢。
        if (e.target && e.target.closest && e.target.closest('.ofai-input-box, .ofai-settings-modal, .ofai-ask-host')) return;
        closeCurrentView();
    }, true);
}

/**
 * 关掉**当前那一个**视图：优先按标签层判定的"现在显示的是谁"（选中它那条标签、且没被减号藏起来），
 * 没有标签时就退回各视图自己声明的 isOpen()（老路径直接写 OFAI.filePreviewOpen 那种）。
 * 关闭动作沿用各视图自己的分发入口（挂在壳上的 onEscape），不在这里另造一套关闭语义。
 */
function closeCurrentView() {
    let current = null;
    VIEWS.forEach((v) => { if (!current && viewIsShown(v)) current = v; });
    if (!current) return;
    const shell = activeShellOf(current.kind);
    if (shell && typeof shell.onEscape === 'function') {
        try { shell.onEscape(); } catch { /* 关不掉就当这次 Esc 没按 */ }
    }
}

/** 面板的叉 / 点遮罩走这里：分发给控制它的那个视图。 */
export function requestOverlayClose(kind) {
    window.dispatchEvent(new CustomEvent('ofai:overlay-close', { detail: { kind } }));
}

/**
 * 手机端"同时只开一个"：把**别的**视图收起来（用户口径：打开文件就收起子 agent 面板，
 * 反之亦然）。做法是走每个视图自己注册的 forceStop()，标签层不直接改任何状态位 ——
 * 否则"哪些状态要一起收"就得在这里硬编码，多一个视图就漏一处。
 */
export function collapseOtherKinds(kind) {
    if (BREAK_NO_MUTEX) return;      // 反向控制 nomutex：手机端也不互斥
    if (!isMobileLayout()) return;
    const others = Array.from(VIEWS.values()).filter((v) => v.kind !== kind);
    others.forEach((v) => {
        minimizedKinds.delete(v.kind);
        lastActiveByKind.delete(v.kind);
        tabsOfKind(v.kind).forEach((el) => { rescuePinFromTab(el); el.remove(); });
        // 手机端"只开一个"要把另一类**整个收干净**：标签删了还不够，实例也得跟着卸载
        // （不然"收起"只是看不见，内存里还留着好几个展开过的文件，用户口径里那不叫收起）。
        // 顺序有讲究：先让视图把开关位置假、实例清空，再让共享仓库兜底清一次 ——
        // 视图自己那份实现知道有哪些资源要收（见 ui/file-preview.js / ui/agent-panel.js）。
        if (typeof v.forceStop === 'function') {
            try { v.forceStop(); } catch { /* 收不干净也不能把打开动作炸掉 */ }
        }
        closeAllInstances(v.kind);
    });
    refreshMinimizedFlag();
    if (others.length) {
        const rest = tabsOfKind(kind);
        activeTabId = rest.length ? rest[rest.length - 1].dataset.ofaiTabId : activeTabId;
        syncTabBar();
    }
}

/** 挂载/切回时把滚动位置还回去（下一帧：显示出来了才量得到高度）。 */
export function afterShowRestore() {
    setAfterLayout(() => restoreScrollOfActive());
}
