// ── 输入护盾 ──────────────────────────────────────────────────────────────
//
// 要解决的问题：用户在酒保自己的界面上操作时，酒馆的面板会被自动关掉、焦点也会被抢走。
//
// 为什么是「拦冒泡」而不是「拦失焦」：真酒馆关抽屉的**唯一主路径**是绑在 `html` 上的
// 冒泡阶段 `touchstart mousedown`（/script.js 21757 起）—— 目标不在 `.openDrawer` 里
// 且不在它的白名单里，就把所有 `.openDrawer` 收掉。酒馆那些基于 blur 的逻辑逐个查过，
// 只重置自己的合成标志和自动补全下拉，**没有任何面板因为失焦而关闭**。
// 所以只要让酒保根节点里的事件不冒泡到 html / document，抽屉就收不到那条通知。
//
// 为什么焦点还得单独管：事实 3 实测（真实鼠标输入，不是合成事件）—— 点一个普通按钮，
// `document.activeElement` 会变成那个按钮，用户原来在酒馆输入框里的光标位置就丢了。
// 而 `mousedown` 上 `preventDefault()` 能挡住这次焦点迁移，且**不影响 click 照常触发**。
// 所以护盾对「会抢焦点的那几类控件」preventDefault，把焦点留在原地。
//
// 为什么**不是**"除输入框外一律 preventDefault"：mousedown 的默认行为里不只有移动焦点，
// 还包含"开始文字选择"。一律拦掉的话，用户在酒保自己的对话区 / 日志区 / 代码预览 /
// diff 视图里就完全拖选不了文字、复制不了 —— 而侧栏的定位是"第二个窗口"，窗口里的字必须能选。
// 详见下面 FOCUS_STEALING_SELECTOR 的注释。

/**
 * 挂在 html 上的酒馆关闭逻辑，靠这些字段判定「这个目标不算外面」。
 * 光拦冒泡其实已经够了；这里再抄一份是给**没被护盾盖住**的情形兜底
 * （比如酒馆把面板挂在 body 上、酒保根节点还没接线的那些）。
 */
const TAVERN_ALLOW_SELECTOR = [
    '#character_cross', '#avatar-and-name-block', '#shadow_popup', '.popup',
    '#world_popup', '.ui-widget', '.text_pole', '#toast-container', '.select2-dropdown',
].join(',');

/**
 * 需要「自己吃焦点」的目标：在这些上面 mousedown **不能** preventDefault。
 *   • 文本类 input / textarea —— preventDefault 会让光标点不进去、文字选不中，直接废掉输入框；
 *   • select —— 原生下拉要靠 mousedown 的默认行为展开；
 *   • `.select2*` —— 酒馆的下拉（select2 是 div 伪装的，得单独认）；
 *   • `[contenteditable]` —— 同理，光标要落进去；
 *   • `[data-ofai-keep-focus]` —— 留给各处显式声明「这个我要焦点」的逃生口；
 *   • `.ofai-drag-handle` / `.ofai-dragging` —— 拖拽把手，多一层保险。
 *
 * 为什么 `input` 要写成 `:not(...)` 而不是裸 `input`：
 * 按钮型的 input（button / submit / reset）既不需要"光标 / 选区"这套默认行为，
 * 又确实会把焦点抢过去，所以它们**不该**留在这个豁免名单里，得放下去让
 * FOCUS_STEALING_SELECTOR 拦住。反过来，range / color / file / checkbox / radio
 * 这几种 input **故意留在豁免侧**：range 要靠 mousedown 的默认行为拖滑块，
 * color / file 靠它开选择器 —— 它们的默认行为我没有环境实测，
 * 宁可少拦（少 preventDefault 就是少副作用），也不冒"滑块拖不动"的风险。
 */
const KEEP_FOCUS_SELECTOR = [
    'input:not([type="button"]):not([type="submit"]):not([type="reset"])',
    'textarea', 'select', '[contenteditable]', '[contenteditable="true"]',
    '.select2', '.select2-container', '.select2-search__field', '.select2-selection',
    '[data-ofai-keep-focus]', '.ofai-drag-handle', '.ofai-dragging',
].join(',');

/**
 * 「会抢焦点的交互控件」：**只有**点了这些才 preventDefault。
 *
 * 这里列的这些控件，默认行为**只靠 click 完成** —— mousedown 上 preventDefault
 * 不影响 click 照常触发（事实 3 实测过），所以拦它们是安全的。
 * 列表之外的（文字、div、span、行、卡片、代码块……）一律不拦，保持可选中、可复制。
 *
 * `label` 故意不在列表里：拦 label 的 mousedown 可能影响它转发焦点 / 激活控件，
 * 让 label 按浏览器原本的行为走。
 */
const FOCUS_STEALING_SELECTOR = [
    'button', '[role="button"]',
    'input[type="button"]', 'input[type="submit"]', 'input[type="reset"]',
    'a[href]', 'summary',
    '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
    '[role="option"]', '[role="switch"]', '[role="checkbox"]', '[role="radio"]',
].join(',');

/** 挂过护盾的根节点。用 Set 而不是数组，幂等判定要靠它。 */
const MOUNTED = new Set();

/**
 * 清掉已经不在文档里的根。
 *
 * 为什么需要：护盾是挂在"模态自己"身上的，而弹窗用完就 `modal.remove()` ——
 * 酒保没有任何地方会回来调 dispose。不清理的话，用户开一晚设置面板/确认框，
 * MOUNTED 里就攒一堆游离节点（`isInOfaiRoot` 每次都要遍历它们）。
 * 判定函数里已经会跳过 `!isConnected` 的项，所以这是纯粹的攒垃圾，不影响行为。
 *
 * 用 `root.isConnected` 判断而不是 `document.contains(root)`：前者是节点自己的属性，
 * 跨 document（iframe）也准；后者要求 root 正好在当前 document 里。
 */
function pruneDisconnected() {
    for (const root of MOUNTED) {
        if (!root.isConnected) MOUNTED.delete(root);
    }
}

/** 记下来的「酒馆那边的焦点」。用户说的"主焦点"就是它。 */
let tavernFocusEl = null;

function docOf(node) {
    if (node && node.ownerDocument) return node.ownerDocument;
    return typeof document !== 'undefined' ? document : null;
}

function closestMatch(el, selector) {
    if (!el || el.nodeType !== 1 || typeof el.closest !== 'function') return null;
    try { return el.closest(selector); } catch { return null; }
}

function elOf(target) {
    if (!target) return null;
    if (target.nodeType === 1) return target;
    // 文本节点：拿它的父元素（mousedown 的 target 基本不会是文本节点，兜一下）
    return target.parentElement || null;
}

/** 这个节点是不是落在酒保自己的某个根节点里。 */
export function isInOfaiRoot(node) {
    const el = elOf(node);
    if (!el) return false;
    pruneDisconnected();
    for (const root of MOUNTED) {
        if (root === el || (typeof root.contains === 'function' && root.contains(el))) return true;
    }
    return false;
}

/** 目标是不是「需要保留焦点」的那类（要在它上面正常落焦点）。 */
export function isFocusRetainingTarget(node) {
    const el = elOf(node);
    if (!el) return false;
    return !!closestMatch(el, KEEP_FOCUS_SELECTOR);
}

/** 目标是不是酒馆自己的白名单（那种本来就不会关面板的）。 */
export function isTavernAllowedTarget(node) {
    const el = elOf(node);
    if (!el) return false;
    return !!closestMatch(el, TAVERN_ALLOW_SELECTOR);
}

/**
 * 目标是不是「会抢焦点的交互控件」—— 也就是护盾唯一会 preventDefault 的那一类。
 * 顺序：KEEP_FOCUS 优先（输入类永远放行，免得把光标 / 选区 / 滑块搞坏），
 * 然后才看是不是抢焦点的控件；两者都不命中就不拦。
 */
export function isFocusStealingTarget(node) {
    const el = elOf(node);
    if (!el) return false;
    if (closestMatch(el, KEEP_FOCUS_SELECTOR)) return false;
    return !!closestMatch(el, FOCUS_STEALING_SELECTOR);
}

/**
 * 记下「酒馆那边的焦点」。
 *
 * 只在**当前焦点不在酒保自己的任何根节点里**时才记 —— 否则用户点了几下酒保面板，
 * 记下来的就变成酒保自己的输入框，"还焦点"会还到酒保里，等于没还。
 * 调用时机必须是浏览器真正移动焦点之前（mousedown 处理函数内），blur 之后
 * `document.activeElement` 已经变成 body 了，那时候记就没意义。
 */
export function rememberTavernFocus(fromDoc) {
    const doc = fromDoc || docOf(null);
    if (!doc) return null;
    const active = doc.activeElement;
    if (!active || active === doc.body || active === doc.documentElement) return null;
    // 焦点已经在酒保里面：不动手里记着的那个（保住上一次记的真·酒馆焦点）
    if (isInOfaiRoot(active)) return tavernFocusEl;
    tavernFocusEl = active;
    return tavernFocusEl;
}

/** 取当前记着的焦点元素（给测试和调试用）。 */
export function peekTavernFocus() {
    return tavernFocusEl;
}

/**
 * 现在是不是"小屏 / 触摸"设备 —— 也就是"手机"。
 *
 * 为什么这里是**重复实现**而不是从 `./dom.js` import `isMobileLayout`：
 * `dom.js` 第 2 行已经 `import { mountInputShield } from './shield.js'`，
 * 如果 shield.js 再反向 import dom.js，两个模块就形成循环依赖。
 * ESM 的循环依赖在这种"模块顶层就要用对方导出"的场景下会拿到未初始化的绑定，
 * 是那种只在特定加载顺序下才炸的坑 —— 不值得为省这几行去踩。
 * 所以这里自己写一份最小的判断（和 dom.js 的 isMobileLayout 判据一致）。
 */
function isPhoneLike() {
    try {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
        if (window.matchMedia('(max-width: 768px)').matches) return true;
        if (window.matchMedia('(pointer: coarse)').matches) return true;
    } catch {
        // matchMedia 被桩坏 / 不支持：当成电脑处理（还焦点本身是无害的）
        return false;
    }
    return false;
}

/**
 * 关掉酒保面板时把光标还给酒馆那边的元素 —— **只在电脑上做**。
 *
 * 为什么手机上不做：手机上把焦点挪回酒馆输入框会让软键盘自己弹出来，
 * 用户刚关掉酒保面板就被键盘糊一脸，比丢焦点更烦。这是用户明确定的取舍。
 *
 * 各处的"关闭"分支调这个（不是渲染/挂载分支，否则会把用户焦点反复抢回酒馆）。
 * 没记过焦点、或记下的元素已经没了，它会返回 false 并且**不碰焦点**。
 */
export function restoreTavernFocusIfDesktop() {
    if (isPhoneLike()) return false;
    return restoreTavernFocus();
}

/**
 * 把焦点还给记下来的那个酒馆元素。
 *
 * 三道检查：还连着文档、没被 disable、而且它不在酒保根节点里。任一不满足就清掉记录
 * 并返回 false —— 硬 focus 一个已经不在页面上（或不该拿焦点）的元素，
 * 反而会把用户的焦点丢到 body 上。
 */
export function restoreTavernFocus() {
    const el = tavernFocusEl;
    if (!el) return false;
    if (typeof el.isConnected === 'boolean' && !el.isConnected) { tavernFocusEl = null; return false; }
    if (el.disabled) { tavernFocusEl = null; return false; }
    if (isInOfaiRoot(el)) { tavernFocusEl = null; return false; }
    try {
        el.focus({ preventScroll: true });
    } catch {
        try { el.focus(); } catch { tavernFocusEl = null; return false; }
    }
    return docOf(el) ? docOf(el).activeElement === el : false;
}

function onMouseDown(e) {
    // 顺序要紧：先把焦点记下来，再拦冒泡、再决定要不要 preventDefault。
    // 记焦点这件事跟"这个目标要不要吃焦点"无关 —— 点输入框时也得记，
    // 不然用户在酒保输入框里点一下，记的还是上一次的东西。
    rememberTavernFocus(docOf(e.currentTarget || e.target));
    e.stopPropagation();
    if (!e.cancelable) return;
    // 只对"会抢焦点的交互控件"阻止默认行为。
    // 其余目标（文字、div、代码块、卡片……）**必须放行**：mousedown 的默认行为里
    // 包含"开始文字选择"，一律拦掉会让用户在酒保里完全拖选不了字、复制不了。
    if (isFocusStealingTarget(e.target)) e.preventDefault();
}

function onTouchStart(e) {
    // 只拦冒泡，**绝不** preventDefault：
    // 在 touchstart 上 preventDefault 会把这次触摸后续的 click 一起取消掉 ——
    // 手机上所有按钮就都点不动了。焦点在触摸设备上由浏览器自己处理。
    e.stopPropagation();
}

function onClick(e) {
    // 只拦冒泡，不 preventDefault：酒保自己的按钮很多是靠 click / onclick 跑的，
    // 在这里 preventDefault 等于把它们全废掉。
    e.stopPropagation();
}

function onKeyDown(e) {
    // 键盘也拦，而且**只拦冒泡、绝不 preventDefault**。
    //
    // 为什么键盘也要拦：键盘跟鼠标不一样 —— 同一时刻只有一个元素持有焦点，
    // 所以键盘本来就该属于"拿着焦点的那个窗口"，不存在"我抢了别人的输入"这种事。
    // 要拦的只是酒馆那种**无视焦点、全局生效**的热键（`$(document).on('keydown')`
    // → processHotkeys）。实测确认：Ctrl+回车（重新生成/发送）、Alt+回车（继续）、
    // Ctrl+Shift+上下（滚动到上下文行）这几个分支**完全没有焦点保护** ——
    // 用户在酒保输入框里按 Ctrl+回车，酒馆那边会同时动作。这就是跨窗口串台。
    //
    // 为什么不能 preventDefault：酒保自己的输入控件（输入框打字、撤格、快捷键）
    // 靠的是元素自身的监听和浏览器默认行为，拦掉默认行为会把输入搞坏。
    // 酒保自己要用的 Esc 关面板走的是**捕获阶段**的 document 监听，在护盾之前跑，不受影响。
    //
    // 刻意**不**拦 keyup / keypress / beforeinput / input：没必要，多拦多风险。
    e.stopPropagation();
}

/**
 * 给一个**顶层根节点**装护盾。
 *
 * 同一个 root 重复调用是幂等的（不会重复挂监听），返回的 dispose 只管自己这一次
 * 登记的移除 —— 重复 mount 之后调任意一个 dispose 都会把监听摘掉，
 * 想再要就重新 mount（酒保这些面板都是现建现挂，不存在"共享引用计数"的需要）。
 *
 * 为什么监听挂在 root 上而不是 document：面板被 overlay-shell 在「停靠侧栏」和
 * 「弹到侧栏左边」之间来回搬（parent 会在 #ofai-conv-host 和 body 之间换），
 * 挂在 root 上就跟着走，不用跟着改监听。
 */
export function mountInputShield(root) {
    if (!root || root.nodeType !== 1) return () => {};
    pruneDisconnected();
    // 幂等：已经在册的根直接返回——重复挂会把同一套监听挂两遍，
    // 后果是每次 mousedown 都多跑一次 preventDefault（还有重复的 rememberTavernFocus）。
    if (MOUNTED.has(root)) return () => disposeInputShield(root);

    // 第三个参数 false = 冒泡阶段。必须冒泡：捕获阶段会先于酒馆的监听跑，
    // 但也会先于酒保自己的其他监听 —— 而且事实 5 里酒保自己那三处捕获监听
    // （sink / export-intercept / select-insert）本来就该正常收到，不能被挡。
    // mousedown / click 要能 preventDefault，所以不能标 passive。
    root.addEventListener('mousedown', onMouseDown, false);
    // touchstart 不 preventDefault，所以放心标 passive（省掉滚动阻塞的等待）
    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('click', onClick, false);
    // keydown 只 stopPropagation（见 onKeyDown 的说明）。
    // 酒保自己那几个 Esc 关面板是 document 上的**捕获**监听，跑在护盾之前，不受影响。
    root.addEventListener('keydown', onKeyDown, false);
    // 刻意**不**拦 pointerdown / pointerup / mouseup / touchend：
    // conversation.js 靠 document 上的 pointerup 结束拖拽，float-btn 用 window+capture
    // 听 pointer/mouse/touch —— 全拦掉等于把酒保自己的拖拽搞坏。
    // 也刻意不拦 keyup / keypress / beforeinput / input：没必要，多拦多风险。
    MOUNTED.add(root);
    return () => disposeInputShield(root);
}

/** 摘掉某个根节点的护盾。 */
export function disposeInputShield(root) {
    if (!root || !MOUNTED.has(root)) return false;
    // removeEventListener 只看 capture 这一位，passive 传不传都一样 ——
    // 但 capture 必须和挂的时候一致（false），否则摘不掉。
    root.removeEventListener('mousedown', onMouseDown, false);
    root.removeEventListener('touchstart', onTouchStart, false);
    root.removeEventListener('click', onClick, false);
    root.removeEventListener('keydown', onKeyDown, false);
    MOUNTED.delete(root);
    return true;
}

/** 现在有多少个根节点挂着护盾（调试 / 测试用）。只数还在文档里的。 */
export function mountedShieldCount() {
    pruneDisconnected();
    return MOUNTED.size;
}

/** 把 focus 相关状态清干净（测试用；正常运行时不需要调）。 */
export function resetTavernFocus() {
    tavernFocusEl = null;
}
