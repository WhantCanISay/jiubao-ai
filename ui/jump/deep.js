// 读页面里有什么可跳 / 真实界面落点 / 世界书条目 / 通用深跳
//
// 从 ui/jump.js 整段搬出来的（原样搬运，没有改逻辑）。

import { OFAI } from '../../src/state.js';
import { getCtx } from '../../src/state.js';
import { iconSvg } from '.././icons.js';
import { askConfirm, isMobileLayout, guardPageScroll } from '.././dom.js';
import { copyPlainText } from '.././log.js';
import { showOwnReminder } from '.././reminders.js';

import { listJumpTargets, revealTarget, focusTextIn } from './registry.js';
import { loadRough, reducedMotion, shortLabel, announce, scrollTargetIntoSight, highlightEl, currentAccent } from './highlight.js';

// ── 读页面：这页上有什么可以跳 ─────────────────────────────────────────
//
// 让 AI 写跳转链接的前提是它知道**能往哪儿跳**。以前它只能靠提示词里那几个例子猜，
// 于是永远只会写 chats/ 和 worldbooks/。这里把界面上真实存在的面板、选项卡、
// 带 id 的控件扫一遍还给调用方，AI 就有依据了（也给排查时一个"到底有什么"的答案）。
/**
 * 酒馆固定的几个抽屉：id 是英文、开关是纯图标、页面上没有任何中文名可以读。
 * 这张表只做"补充"，读不到真名时才用 —— 酒馆改版后真名优先，表过期了也不会盖住真名。
 * 有了它，AI 才可能写出 `panel/API 设置` 这种用户看得懂的东西，
 * 而不是必须背下 `ai-config-button`。
 */
export const PANEL_ALIAS = {
    'ai-config-button': 'API 设置',
    'sys-settings-button': '系统设置',
    'advanced-formatting-button': '高级格式化',
    'wi-sp-button': '世界信息/知识书',
    'user-settings-button': '用户设置',
    'backgrounds-button': '背景图片',
    'extensions-settings-button': '扩展',
    'persona-management-button': '用户设定/人设',
    'rightnavholder': '右侧栏',
    'leftnavdrawericon': '左侧栏',
};

export function describeSurface() {
    const panels = [];
    const seen = new Set();
    // 酒馆的面板都是 `.drawer`：外壳带一个 `.drawer-toggle`，里面是真正的内容区。
    for (const d of document.querySelectorAll('.drawer')) {
        const id = d.id || '';
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        const body = d.querySelector(':scope > .drawer-content');
        const toggle = d.querySelector(':scope > .drawer-toggle');
        // 面板名字不一定在文字里：酒馆不少抽屉的开关是个**图标按钮**，textContent 是空的，
        // 名字在 aria-label / title 上（实测 `#ai-config-button` 这种就一点文字都没有）。
        // 四个来源依次取，全空才算"没有名字"，否则 AI 拿到的 surface 里会是一串空标题。
        const tText = toggle ? squashText(toggle.textContent) : '';
        const tAria = squashText(d.getAttribute('aria-label') || '');
        const tTip = squashText((toggle && (toggle.getAttribute('title') || toggle.getAttribute('aria-label'))) || '');
        const tSelf = squashText(d.getAttribute('title') || '');
        let title = (tText || tAria || tTip || tSelf).slice(0, 40);
        // 读不到真名时用别名兜底：这 9 个抽屉的开关都是纯图标，textContent/title/aria 全空，
        // 不给一个名字的话 surface 里就是 8 个空标题，AI 拿着它什么也跳不了（实测）。
        const alias = PANEL_ALIAS[String(id).toLowerCase()] || '';
        if (!title && alias) title = alias;
        const open = body ? onScreen(body) : false;
        if (!id && !title) continue;
        const row = { id, title, open };
        if (alias && title !== alias) row.alias = alias;
        panels.push(row);
    }
    // 选项卡：设置抽屉和世界书管理里各有一套写法
    const tabs = [];
    for (const t of document.querySelectorAll('.drawer-tab, [role=tab]')) {
        const title = squashText(t.textContent).slice(0, 30);
        if (!title) continue;
        const host = t.closest('.drawer, #WorldInfo, dialog') || null;
        const hostId = host ? (host.id || '') : '';
        tabs.push({ title, host: hostId, selected: t.getAttribute('aria-selected') === 'true' || t.classList.contains('selected') });
    }
    // 控件清单：AI 拿这里的 id / 名字去写 `ui/#xxx` 或 `ui/?text=…`
    //
    // 不收"所有带 id 的 div"：酒馆的外壳层层套 div，这些容器的**自己身上一个字都没有**
    // （实测 28 个里 0 个有 direct text，而用 textContent 又变成一整坨子孙文字）。
    // 只收真能点的、真能填的，以及带无障碍名/占位符的 —— 那才是"用户能指的东西"。
    const CONTROLS_SEL = [
        'button', 'a[href]', 'summary', 'label', 'input', 'select', 'textarea',
        '[role=button]', '[role=tab]', '[role=menuitem]', '[role=switch]', '[role=checkbox]',
        '.menu_button', '.drawer-toggle', '.inline-drawer-toggle', '.drawer-tab',
        '[data-tab]', '[aria-label]', '[title]', '[placeholder]',
    ].join(', ');
    const controls = [];
    const seenCtl = new Set();
    for (const el of document.querySelectorAll(CONTROLS_SEL)) {
        if (!el.isConnected) continue;
        // **不能只收"现在看得见的"**：酒馆默认把一大批按钮设成 display:none
        // （实测整页 315 个按钮里 0 个有尺寸，连发送键都是隐藏的，要条件才亮）。
        // 但 AI 要的是"这页上有什么可以跳"，不是"此刻屏幕上有啥"——
        // 跳转本身会把抽屉打开、把折叠展开。所以收全部，只标注 visible。
        if (el.closest('.ofai-jump-modal, #ofai-jump-overlay, #ofai-about-modal, .template_element, #entry_edit_template')) continue;
        // 我们自己插进去的东西（高亮圈层、徽标、复制出来的按钮）不能当跳转目标：
        // 它们会**继承被标注元素的 title/class**，于是和真身长得一模一样，
        // 实测"导入预设"会命中一个 rect=0x0 的覆盖层替身，而不是真正的按钮。
        if (/\bofai-/.test(String(el.className || ''))) continue;
        const id = el.id || '';
        if (id && id.startsWith('ofai-')) continue;
        // 没有 id 也不要紧：靠文字照样能跳（ui/?text=…），所以用一条合成键去重
        const key = id || (el.tagName + '|' + ownText(el).slice(0, 24) + '|' + (el.getAttribute('aria-label') || ''));
        if (seenCtl.has(key)) continue;
        seenCtl.add(key);

        const own = ownText(el).slice(0, 40);
        const aria = squashText(el.getAttribute('aria-label') || '').slice(0, 40);
        const tip = squashText(el.getAttribute('title') || '').slice(0, 40);
        const ph = squashText(el.getAttribute('placeholder') || '').slice(0, 40);
        // 自己是空壳（图标按钮、纯容器开关）时，退一步读子树，但只接受**短**的一串
        // —— 短说明它确实是个控件，长说明是容器，那种名字对 AI 没用
        let txt = own;
        if (!txt && !aria && !tip && !ph) {
            const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (t && t.length <= 24) txt = t;
        }
        if (!txt && !aria && !tip && !ph && !id) continue;

        const row = { id, tag: el.tagName.toLowerCase(), text: txt };
        if (!isRendered(el)) row.hidden = true;
        if (aria && aria !== txt) row.aria = aria;
        if (tip && tip !== txt && tip !== aria) row.title = tip;
        if (ph && ph !== txt && ph !== aria && tip !== ph) row.ph = ph;
        controls.push(row);
        if (controls.length >= 400) break;
    }
    return {
        panels: panels.filter((p) => p.title || p.id).slice(0, 80),
        tabs: tabs.slice(0, 60),
        controls,
        registered: listJumpTargets(),
    };
}

// 内置的通用去处：`panel/<名字或 id>` 和 `ui/<选择器>`，走同一套深跳。
// 有了它，AI 即使写的是一个"酒保没专门支持"的界面，也还有两条路能落地：
//   panel/世界信息        按面板的标题或 id 找抽屉
//   ui/#world_info        按 CSS 选择器找控件
export async function jumpToPanelByName(it) {
    const raw = String(it.path || '').replace(/^panel\//i, '').trim();
    if (!raw) return false;
    const want = squashText(decodeURIComponent(raw)).toLowerCase();
    const drawers = [...document.querySelectorAll('.drawer')];
    const hit = drawers.find((d) => {
        const id = squashText(d.id || '').toLowerCase();
        const toggle = d.querySelector(':scope > .drawer-toggle');
        const title = squashText((toggle && toggle.textContent) || '').toLowerCase();
        return id === want || title === want || (want && (id.includes(want) || title.includes(want)));
    });
    if (!hit) return false;
    const body = hit.querySelector(':scope > .drawer-content');
    if (body && !onScreen(body)) {
        const t = hit.querySelector(':scope > .drawer-toggle');
        if (t) { try { t.click(); } catch { /* 打不开就让 revealTarget 尽力 */ } await sleep(200); }
    }
    const target = body || hit;
    const inner = it.hl ? (looseFind(target, it.hl) || target) : target;
    return revealTarget(inner, { root: hit, tab: it.tab, line: it.line, hl: it.hl, label: shortLabel(target) });
}

// ── 真实界面落点 ──────────────────────────────────────────────────────────
//
// 跳转的终点必须是用户能用眼睛看到的地方：抽屉、卡片、下拉框。
// "弹一段文字说明"在手机上跟没反应长得一样（侧栏整屏盖住，什么都不会变），
// 用户的原话就是"有些点了之后没用"。
//
// 这里的两个硬约束都是实测出来的：
//   · 面板根 ≠ 按钮 id。`#extensions-settings-button` 是那个 `.drawer` 外壳，
//     真正要点的是里面的 `.drawer-toggle`；点外壳一声不响，正好就是"点了没用"。
//   · 判断"开没开"别看 class（各版本叫 closedDrawer / openDrawer / 干脆没有），
//     直接看几何：进了视口就算开。

/** 元素现在是不是真的在视口里。 */
export function onScreen(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0
        && r.right > 8 && r.left < window.innerWidth - 8
        && r.bottom > 8 && r.top < window.innerHeight - 8;
}

// ── 落点登记 ──────────────────────────────────────────────────────────────
// 每次跳转开始时清空；任何"我认为用户该看这个"的地方登记一下，
// 最后由 land.js 的验收统一回头看"这些东西到底在不在屏幕上"。
// 放在这里而不是 land.js：land.js 要用 deep.js 的展开/滚动，反过来再引就成环了。
let 本次落点 = [];

export function 清落点() {
    本次落点 = [];
}

/**
 * 把"名义上的落点"换成"屏幕上真的占地方的那个元素"。
 *
 * 实测：酒馆的扩展卡片 `#regex_container.extension_container` 是 `display: contents`，
 * 它自己永远是 0×0 —— 拿它当落点，滚也滚不动、圈也画不出来，验收永远判"没在屏"。
 * 内容都在它的子元素里，所以往里走一层，找第一个真正有盒子的后代。
 */
export function 落点实元素(el) {
    if (!el || el.nodeType !== 1) return el;
    let node = el;
    for (let i = 0; i < 3; i++) {
        let cs;
        try { cs = getComputedStyle(node); } catch { return node; }
        if (cs.display !== 'contents') break;
        const kid = [...node.children].find((c) => {
            try { return getComputedStyle(c).display !== 'none'; } catch { return false; }
        });
        if (!kid) break;
        node = kid;
    }
    return node;
}

export function 记落点(el) {
    if (el && el.nodeType === 1) 本次落点.push(落点实元素(el));
    return el;
}

export function 取落点() {
    return 本次落点.slice();
}

/** 打开酒馆自己的抽屉。打不开就返回 false，让调用方退到预览窗，别假装跳成功。 */
export async function openPanel(wrapperSel, panelSel) {    const panel = document.querySelector(panelSel);
    if (!panel) return false;
    // 收起有过渡动画：类已经切到 closedDrawer 时，旧尺寸还会在屏幕上停留几百毫秒。
    // 只看几何会把“正在收起”误当成开着，接着整段跳转都在给用户看不见的面板做。
    const visiblyOpen = () => onScreen(panel) && !panel.classList.contains('closedDrawer');
    if (visiblyOpen()) return true;
    const wrap = document.querySelector(wrapperSel);
    if (!wrap) return false;
    const toggle = wrap.matches && wrap.matches('.drawer-toggle') ? wrap : wrap.querySelector('.drawer-toggle');
    try { (toggle || wrap).click(); } catch { return false; }
    for (let i = 0; i < 24; i++) {
        await sleep(50);
        if (visiblyOpen()) return true;
    }
    return false;
}

/**
 * 把元素滚到"真的看得见"的地方。
 *
 * `scrollIntoView` 只保证把元素滚进**视口**，但酒馆的弹窗（#world_popup）自己有
 * `overflow:auto`：目标被滚进了视口坐标，却还藏在弹窗的滚动条下面，用户依然看不到。
 * 所以先手动把最近的滚动容器滚到元素居中，再让视口兜一次底。
 */
export function scrollIntoNearestBox(el, opts = {}) {
    if (!el) return;
    if (opts.smooth) return scrollIntoNearestBoxSmooth(el, opts);

    // ① 先把**真正的**滚动容器滚到位。
    //
    // 世界书条目滚的是 `#world_popup_entries_list`（world-info.css L542 `overflow-y: auto`），
    // 外层 `#WorldInfo` 是 `overflow-y: hidden` —— 酒馆自己 updateEditor 里那句
    // `$('#WorldInfo').scrollTop(...)` 在今天的 DOM 上已经是个空操作。
    // 只靠 scrollIntoView 时，条目展开动画期间高度一直在变，实测经常"找到了但列表没动"。
    try {
        const boxes = [];
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
            const oy = getComputedStyle(p).overflowY;
            if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay')
                && p.scrollHeight > p.clientHeight + 2) boxes.push(p);
        }
        // 从最外层往里滚：外层一动里层坐标全变，先外后内不必重算。
        for (const box of boxes.reverse()) scrollBoxToEl(box, el);
    } catch { /* 算不动就交给下面的 scrollIntoView */ }

    // ② 再让浏览器兜一次底（视口 / 其它溢出层）。
    // 这一下会连文档一起滚（手机上的文档滚得动，几十 px），所以先钉住页面：
    // 用户只看到"目标来了"，不该看到"整个界面往上挪了一点"。
    guardPageScroll(700);
    try { el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); }
    catch { try { el.scrollIntoView(); } catch { /* 滚不动就只标一下 */ } }
}

/** 把 el 滚到 box 正中（box 必须是真正的 overflow 容器）。返回有没有真的动。 */
export function scrollBoxToEl(box, el) {
    if (!box || !el) return false;
    const cr = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (!er.height && !er.width) return false;          // display:none 之类，滚了也没意义
    const delta = (er.top - cr.top) - Math.max(0, (box.clientHeight - er.height) / 2);
    const max = Math.max(0, box.scrollHeight - box.clientHeight);
    const before = box.scrollTop;
    box.scrollTop = Math.max(0, Math.min(before + delta, max));
    return box.scrollTop !== before;
}

// ── 世界书落点的平滑滚动 ───────────────────────────────────────────────────
//
// 世界书面板和条目内容 textarea 都是独立滚动容器。旧路径一下把 scrollTop 写死，
// 用户看到的是内容硬切。这里用短时缓动同时照顾“内层文本滚到目标行”和“外层
// 面板把目标行带到可见处”；系统要求减少动态效果时仍直接到位。
const 滚动动画中 = new WeakMap();

export function 滚动缓动时长(from, to, override) {
    if (Number.isFinite(Number(override)) && Number(override) > 0) return Number(override);
    const distance = Math.abs(Number(to) - Number(from));
    return Math.max(220, Math.min(480, 220 + distance * 0.14));
}

export function animateScrollTop(box, to, opts = {}) {
    if (!box) return Promise.resolve(false);
    const max = Math.max(0, Number(box.scrollHeight) - Number(box.clientHeight));
    const target = Math.max(0, Math.min(Number(to) || 0, max));
    const from = Number(box.scrollTop) || 0;
    const old = 滚动动画中.get(box);
    if (old) {
        try { cancelAnimationFrame(old.raf); } catch { /* ignore */ }
        old.resolve(false);
        滚动动画中.delete(box);
    }
    if (Math.abs(target - from) < 0.5) {
        try { box.scrollTop = target; } catch { /* ignore */ }
        return Promise.resolve(true);
    }
    const raf = globalThis.requestAnimationFrame;
    if (reducedMotion() || typeof raf !== 'function') {
        box.scrollTop = target;
        return Promise.resolve(true);
    }
    const duration = 滚动缓动时长(from, target, opts.duration);
    return new Promise((resolve) => {
        const state = { raf: 0, resolve };
        const started = performance.now();
        const step = (now) => {
            const p = Math.max(0, Math.min(1, (now - started) / duration));
            const eased = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
            box.scrollTop = from + (target - from) * eased;
            if (p < 1) {
                state.raf = raf(step);
                return;
            }
            box.scrollTop = target;
            if (滚动动画中.get(box) === state) 滚动动画中.delete(box);
            resolve(true);
        };
        state.raf = raf(step);
        滚动动画中.set(box, state);
    });
}

function 可滚动祖先(el) {
    const boxes = [];
    try {
        for (let p = el && el.parentElement; p && p !== document.body; p = p.parentElement) {
            const oy = getComputedStyle(p).overflowY;
            // #WorldInfo 在外层抽屉刚展开的那一帧可能还在样式过渡（计算值还不是 auto）；
            // 它是确定的应用面板滚动盒，按身份认，不能等浏览器自己把内容瞬移过去。
            const known = p.id === 'WorldInfo';
            if ((known || oy === 'auto' || oy === 'scroll' || oy === 'overlay')
                && p.scrollHeight > p.clientHeight + 2) boxes.push(p);
        }
    } catch { /* 算不动就退到原生滚动 */ }
    return boxes; // 由内到外
}

async function scrollIntoNearestBoxSmooth(el, opts = {}) {
    if (!el) return false;
    guardPageScroll(720);
    const boxes = 可滚动祖先(el).reverse(); // 外层先滚，内层坐标才有意义
    for (const box of boxes) {
        const cr = box.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        if (!er.height && !er.width) continue;
        const delta = (er.top - cr.top) - Math.max(0, (box.clientHeight - er.height) / 2);
        const max = Math.max(0, box.scrollHeight - box.clientHeight);
        const to = Math.max(0, Math.min(box.scrollTop + delta, max));
        if (Math.abs(to - box.scrollTop) > 0.5) await animateScrollTop(box, to, opts);
    }
    return onScreen(el);
}

/** 滚到眼前 + 标一下。 */
/**
 * 等某个条件成立，成立就立刻返回 —— 用来替掉"固定 sleep 一个数字"。
 *
 * 固定 sleep 的问题是两头都不对：等太短拿不到元素，等太长用户干等。
 * 实测跳一次世界书条目原来要串四个固定等待（400+300+450+320 = 1470ms），
 * 而真正需要的时间取决于酒馆那一刻的渲染速度。改成轮询后通常 100~300ms 就够。
 */
export async function waitUntil(fn, timeout = 1200, step = 25) {
    const t0 = performance.now();
    for (;;) {
        try { if (fn()) return true; } catch { /* 条件抛错就当没满足 */ }
        if (performance.now() - t0 >= timeout) return false;
        await sleep(step);
    }
}

/**
 * 世界书条目区是否已经铺出来了。
 *
 * 传了书名时还要核对"现在编辑的确实是这本书" —— 只检查"有没有条目"会提前返回 true：
 * 切书那一刻上一本的条目还在 DOM 里，条件立刻成立，后面的定位就跑到旧数据上
 * （实测按名字跳时出现过条目在 rect.top = 1938、根本没滚过去）。
 */
// ── 世界书条目：Luker 重构后的真实标记 ────────────────────────────────
//
// 旧版酒馆把条目编号放在 `data-uid` 上，这套代码一直按那个查。Luker 的卡片是
//   <div class="world_entry" uid="72"> … <div class="inline-drawer-toggle … wi-entry-toggle">
// 属性名是 **uid**（world-info.js L7322 `headerTemplate.attr('uid', entry.uid)`，
// 它自己的导航也在用 `#world_popup_entries_list [uid="72"]`，见 L6236）。
//
// 所以 `[data-uid]` 在 Luker 上一条都匹配不到：内存里其实已经算出"在第 3 页"，
// 翻也翻过去了，但取元素那一步永远返回 null —— 表现就是"报没找到，可列表里明明有"，
// 以及"编辑器开了但列表没展开、没滚过去"。下面三个小函数把这件事收在一处。
export const WI_LIST_SEL = '#world_popup_entries_list';

/** 条目卡片的 uid：新版 `uid`、旧版 `data-uid`，两个都认。 */
export function wiUidOf(el) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    for (const k of ['uid', 'data-uid']) {
        const v = el.getAttribute(k);
        if (v != null && v !== '') return String(v);
    }
    return null;
}

/** 按 uid 取条目卡片。新版优先，旧版兜底，全落空才返回 null。 */
export function wiEntryEl(uid) {
    if (uid == null || uid === '') return null;
    // uid 是数字或普通名字，不该带引号；真带了就不猜，别把属性选择器拼坏
    const u = String(uid);
    if (u.indexOf('"') >= 0) return null;
    const sels = [
        WI_LIST_SEL + ' > .world_entry[uid="' + u + '"]',
        WI_LIST_SEL + ' [uid="' + u + '"]',
        '#world_popup .world_entry[uid="' + u + '"]',
        '#world_popup [data-uid="' + u + '"]',
        '[data-uid="' + u + '"]',
    ];
    for (const s of sels) {
        try { const el = document.querySelector(s); if (el) return el; } catch { /* 选择器不合法就跳过 */ }
    }
    return null;
}

/** 当前页上的条目卡片（新版 `> .world_entry`，旧版 `[data-uid]`）。 */
export function wiEntryList(root) {
    const box = document.getElementById('world_popup_entries_list');
    const scope = box || (root && typeof root.querySelectorAll === 'function' ? root : null) || document;
    let rows = [];
    try { rows = [...scope.querySelectorAll(':scope > .world_entry, :scope > [uid], :scope > [data-uid]')]; }
    catch { rows = []; }
    if (!rows.length) {
        try { rows = [...scope.querySelectorAll('.world_entry[uid], [data-uid]')]; } catch { rows = []; }
    }
    return rows;
}
/**
 * 每页条数。优先读分页条自己写的区间（`1-50 .. 367` → 25? 不，是 50），
 * 读不到才退到 `WI_PerPage`，再不行用酒馆默认 25。
 *
 * 为什么要这样：页码 = floor(索引 / 每页条数) + 1，perPage 错一位，翻到的就是隔壁页，
 * 然后整条兜底链路（搜索重渲染）都会被拖起来 —— 实测这种"算错页"的跳转要 20 秒以上。
 */
export function wiPerPage() {
    try {
        const t = document.getElementById('world_info_pagination')?.textContent || '';
        const m = /(\d+)\s*[-–]\s*(\d+)/.exec(t);
        if (m) {
            const n = Number(m[2]) - Number(m[1]) + 1;
            // 只在区间够宽时才信：每页档位是 10/25/50/100/500/1000，
            // 出现 1-3 这种多半是"搜索把列表筛小了"，那时的区间不代表每页条数。
            if (Number.isFinite(n) && n >= 10) return n;
        }
    } catch { /* 分页条不在就往下退 */ }
    try {
        const raw = globalThis.accountStorage && globalThis.accountStorage.getItem('WI_PerPage');
        if (Number(raw) > 0) return Number(raw);
    } catch { /* 读不到就用默认 */ }
    return 25;
}

/** 分页条报的"这本书一共几条"，读不到返回 null。 */
export function wiTotalShown() {
    try {
        const t = document.getElementById('world_info_pagination')?.textContent || '';
        const m = /\.\.\s*(\d+)/.exec(t);
        return m ? Number(m[1]) : null;
    } catch { return null; }
}


export function hasWorldEntries() {
    const pop = document.getElementById('world_popup');
    return !!pop && wiEntryList(pop).length > 0;
}

export function landOn(el, label) {
    if (!el) return false;

    // 元素可能在到达这一步之前就被重渲染换掉了（跳转期间实测有上百次 DOM 变更），
    // 拿着脱离文档的旧节点去滚完全没反应，表现就是"找到了但没滚过去"。
    // 所以先确认还在文档里，不在就按 uid 重查一次。
    let target = el.isConnected ? el : null;
    if (!target) {
        const uid = wiUidOf(el);
        if (uid != null) target = wiEntryEl(uid);
    }
    if (!target && el.id) target = document.getElementById(el.id);
    if (!target) return false;

    记落点(target);
    scrollIntoNearestBox(target);

    // ── 再滚一次 ────────────────────────────────────────────────────────
    //
    // 第一次滚动是在布局还在变的时候算的位置（条目展开是 CSS 高度过渡，实测 200~300ms），
    // 动画一结束元素就换地方了 —— 同一条目三次跳转的落点曾是 -872 / -52 / 870。
    // 布局稳定后按已经落定的高度再滚一次就准。
    const uid = wiUidOf(target);
    setTimeout(() => {
        let again = target.isConnected ? target : null;
        if (!again && uid != null) again = wiEntryEl(uid);
        if (!again) return;
        scrollIntoNearestBox(again);
    }, 160);

    // scroll: false —— highlightEl 自己也会滚，不加这个就是滚两遍。
    highlightEl(target, { label: label || shortLabel(target), anchor: 'control', scroll: false });
    return true;
}

/**
 * 世界书专用平滑落点：把已有条目/书列表项缓动到面板可见区。
 * 动画结束后按稳定后的布局再校一次，防止展开过渡中途量到的位置有偏差。
 */
export async function landOnSmooth(el, label) {
    if (!el) return false;
    let target = el.isConnected ? el : null;
    if (!target) {
        const uid = wiUidOf(el);
        if (uid != null) target = wiEntryEl(uid);
    }
    if (!target && el.id) target = document.getElementById(el.id);
    if (!target) return false;
    记落点(target);
    await scrollIntoNearestBox(target, { smooth: true });
    const uid = wiUidOf(target);
    let again = target.isConnected ? target : null;
    if (!again && uid != null) again = wiEntryEl(uid);
    if (again) await scrollIntoNearestBox(again, { smooth: true, duration: 180 });
    highlightEl(target, { label: label || shortLabel(target), anchor: 'control', scroll: false });
    return true;
}

/**
 * 把一张条目卡片展开（收起状态滚过去只有一个标题条，用户看不出"跳进来的那一行在哪"）。
 * 返回是否确实展开了。
 */
export async function openWorldEntryCard(row) {
    if (!row) return false;
    const bodyOf = (el) => el.querySelector('.inline-drawer-content, .inline-drawer-outlet');
    if (bodyOf(row) && bodyOf(row).getBoundingClientRect().height > 8) return true;
    const toggle = row.querySelector('.wi-entry-toggle, .inline-drawer-toggle')
        || row.querySelector('.inline-drawer-header');
    if (!toggle) return false;
    try { toggle.click(); } catch { return false; }
    await waitUntil(() => {
        const b = bodyOf(row);
        return !!b && b.isConnected && b.getBoundingClientRect().height > 8;
    }, 800, 25);
    return true;
}

// ── 通用深跳：把"一个元素"变成"真的看得见的那一行" ─────────────────────
//
// 点一条链接说"第 7 页的第 3 个条目里那行"，落点上必须真的看得见那行。
// 中间隔着四类障碍，每一类都实测过会挡路：
//
//   ① **折叠容器**：酒馆几乎所有面板块都是 `.inline-drawer`（默认收起，内容是 display 撑出来的
//      height 0）。把收起的东西滚到眼前，用户看到的是一个标题条，还以为跳错了。
//   ② **选项卡**：一个抽屉里常常装着好几个标签页，目标在没选中的那个里 —— DOM 在、
//      但 `display:none`，`getBoundingClientRect()` 全 0，`scrollIntoView` 毫无反应。
//   ③ **分页**：世界书条目每页 6 条、共 14 页（实测）。目标在别的页上，DOM 里根本没有。
//   ④ **滚动容器**：不是 window，而是面板自己的 `overflow:auto` 里滚。
//
// 所以"跳转"不是一个 scrollIntoView，是这四件事的组合。下面按这个顺序拆开，每件独立可复用。

/**
 * 把元素身上所有"收着"的祖先展开。返回展开过几个。
 *
 * 只认三种明确的收起信号，不做启发式猜测（猜错会把用户的布局搞乱）：
 *   · `.inline-drawer` 里有 `.inline-drawer-content`，且高度 ≈ 0 ⇒ 点它的 `.inline-drawer-toggle`
 *   · `<details>` 没 open ⇒ 设 open
 *   · 祖先带 `aria-expanded="false"` ⇒ 点它
 */
export async function expandAncestors(el) {
    if (!el || !el.isConnected) return 0;
    let opened = 0;
    const chain = [];
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) chain.push(p);
    // 从外往里展开：外层展开后内层才有尺寸，反过来的话内层"高度 0"的判断会误判
    for (const node of chain.reverse()) {
        try {
            if (node.tagName === 'DETAILS' && !node.open) {
                node.open = true; opened += 1; continue;
            }
            if (node.classList && node.classList.contains('inline-drawer')) {
                const body = node.querySelector(':scope > .inline-drawer-content');
                if (body && body.getBoundingClientRect().height <= 4) {
                    const t = node.querySelector(':scope > .inline-drawer-toggle')
                        || node.querySelector('.inline-drawer-toggle');
                    if (t) { t.click(); opened += 1; await sleep(120); continue; }
                }
            }
            if (node.getAttribute && node.getAttribute('aria-expanded') === 'false') {
                const t = node.querySelector('.inline-drawer-toggle, [role=button], button') || node;
                t.click(); opened += 1; await sleep(120);
                continue;
            }
            // 酒馆的抽屉（整个左侧面板、设置页、世界书面板都是 .drawer）：
            // 收起时内容 display:none，里面的按钮全是 0×0。以前这里只处理
            // details / inline-drawer / aria-expanded，抽屉不在其中 ——
            // 结果就是"元素找对了，但它在关着的抽屉里，用户什么也没看见"。
            if (node.classList && node.classList.contains('drawer')) {
                const body = node.querySelector(':scope > .drawer-content');
                if (body && !onScreen(body)) {
                    const t = node.querySelector(':scope > .drawer-toggle');
                    if (t) { try { t.click(); } catch { /* 点不开就继续 */ } opened += 1; await sleep(220); }
                }
                continue;
            }
            // 模态：<dialog> 打开是 showModal()，不是点一下
            if (node.tagName === 'DIALOG' && !node.open) {
                try { node.showModal(); opened += 1; await sleep(160); }
                catch { /* 有些 dialog 不是模态，忽略 */ }
                continue;
            }
            if (node.getAttribute && node.getAttribute('role') === 'dialog'
                && !isRendered(node)) {
                const t = node.querySelector('.drawer-toggle, [role=button], button');
                if (t) { try { t.click(); } catch { /* 打不开就继续 */ } opened += 1; await sleep(160); }
            }
        } catch { /* 展不开就继续，后面还有滚动和高亮兜底 */ }
    }
    return opened;
}

/**
 * 在 root 里切到名字像 want 的那个选项卡。返回是否切了。
 *
 * 酒馆的选项卡有两套写法：`.drawer-tab`（设置抽屉）和 `[data-tab]` / `[role=tab]`。
 * 判定"切成了"的标准是**看内容出来了**，不是看 class 改了 —— class 各版本不一样。
 */
export async function switchTabIn(root, want) {
    const name = squashText(want).toLowerCase();
    if (!root || !name) return false;
    const tabs = [...root.querySelectorAll('.drawer-tab, [role=tab], [data-tab], .tab-button, .nav-tab')];
    const hit = tabs.find((t) => {
        const label = squashText(t.textContent).toLowerCase();
        const id = squashText(t.getAttribute('data-tab') || t.getAttribute('aria-controls') || '').toLowerCase();
        return label === name || label.includes(name) || (id && id.includes(name));
    });
    if (!hit) return false;
    const already = hit.getAttribute('aria-selected') === 'true'
        || hit.classList.contains('selected') || hit.classList.contains('active');
    if (already) return true;
    try { hit.click(); } catch { return false; }
    await sleep(180);          // 选项卡内容是同步渲染的，一拍就够；异步的靠上层再等
    return true;
}

/**
 * 在一个**分页列表**里找目标条目：先看当前页，没有就翻页找。
 *
 * 为什么不直接用搜索框：搜索会改掉用户眼前的列表（输入即过滤），跳完还得清回去，
 * 而那一下重渲染会把高亮元素连同引用一起换掉。翻页是只读的，找完页面停在目标那一页，
 * 用户还能接着往下看 —— 这更符合"我只是想看看那儿"。
 *
 * @param {object} o
 *   container  列表容器（条目所在的元素）
 *   itemSel    单个条目的选择器
 *   match      (el) => boolean，判断"是不是它"
 *   pager      { status, next, prev, last } 元素或 null；给了 next 就能往后翻
 *   maxPages   翻页上限（防止死循环，默认 60）
 * @returns {Promise<{el:Element|null, pages:number}>}
 */
export async function findByPaging(o) {
    const { container, itemSel } = o;
    if (!container) return { el: null, pages: 0 };
    const match = typeof o.match === 'function' ? o.match : () => false;
    const pager = o.pager || {};
    const maxPages = Math.max(1, Number(o.maxPages) || 60);
    const readPage = () => {
        const t = squashText(pager.status && pager.status.textContent);
        const m = /(\d+)\s*[\/／]\s*(\d+)/.exec(t);
        return m ? { cur: Number(m[1]), total: Number(m[2]) } : null;
    };
    let pages = 0;
    const scan = () => {
        for (const el of container.querySelectorAll(itemSel)) {
            try { if (match(el)) return el; } catch { /* 单条判断出错不影响别的 */ }
        }
        return null;
    };
    let hit = scan();
    if (hit) return { el: hit, pages };
    // 当前页没有 ⇒ 往后翻。翻到底还没找到，再跳回第一页往前翻（用户可能停在中间某页）。
    const start = readPage();
    const canLast = !!pager.last;
    if (!pager.next && !pager.prev) return { el: null, pages };
    if (start && start.total > 1 && canLast) {
        try { pager.last.click(); await sleep(220); } catch { /* 翻不动就退回去逐页翻 */ }
    }
    for (let i = 0; i < maxPages; i++) {
        const before = squashText(pager.status && pager.status.textContent);
        if (pager.next) { try { pager.next.click(); } catch { break; } }
        await sleep(200);
        pages += 1;
        hit = scan();
        if (hit) return { el: hit, pages };
        const after = squashText(pager.status && pager.status.textContent);
        if (before && after && before === after) break;   // 页码没变 = 到头了
    }
    return { el: null, pages };
}

/**
 * 在 root 里找"文字包含 needle"的最小那个元素。
 * 抹掉空白和标点再比：世界书叫「战争进行曲 (默认-全开)」，链接里通常只写「战争进行曲」。
 * 取文字最短的那个命中，是为了不把整个面板当成落点。
 */
/**
 * 元素**自己**写着的字（跳过子容器）。
 *
 * 不能用 textContent：面板容器的 textContent 是所有后代拼起来的一大坨
 * （实测 `ai-config-button` 的 textContent 是"单击滑块以手动输入值疯狂实验室模式开启Kobold预设GUI…"），
 * 拿它当名字去匹配，永远匹配不上用户说的"API 设置"。
 * 只取直接文字节点，以及 b/i/span 这类纯排版子标签里的字 —— 那才是按钮上印的东西。
 */
export function ownText(el) {
    if (!el) return '';
    let out = '';
    for (const n of el.childNodes) {
        if (n.nodeType === 3) out += n.nodeValue;
        else if (n.nodeType === 1 && /^(B|I|STRONG|EM|SMALL|SPAN|CODE|BR)$/.test(n.tagName)) out += n.textContent;
    }
    return out.replace(/\s+/g, ' ').trim();
}

/** 两个名字像不像：全等 > 开头 > 结尾 > 包含。 */
export function scoreLabel(hay, want) {
    const h = squashText(hay).toLowerCase();
    const w = squashText(want).toLowerCase();
    if (!h || !w) return 0;
    if (h === w) return 100;
    if (h.startsWith(w)) return 80;
    if (h.endsWith(w)) return 70;
    if (h.includes(w)) return 60;
    return 0;
}

/**
 * 按人话找界面上的控件。
 *
 * 这是"通用跳转"的核心：AI 不知道 DOM，但它知道用户管那个东西叫什么。
 * 所以允许它只说 `?text=世界信息`、`?label=世界信息`，再加 `in=`/`tag=`/`role=`/`near=`
 * 收窄范围（同名控件在两个面板里都有时，光靠文字分不开）。
 *
 * 打分顺序有讲究：控件**自己身上的字**权重最高，
 * 包含子树文字的必须减分 —— 否则大容器会靠"后代里碰巧有这几个字"抢走命中。
 */
/** "能点的东西"——第一轮候选只在这个范围里，避免排版容器靠子树文字抢走命中。 */
export const INTERACTIVE_SEL = [
    'button', 'a[href]', 'summary', 'label', 'input', 'select', 'textarea', 'option',
    '.menu_button', '.drawer-toggle', '.inline-drawer-toggle', '.drawer-tab', '.tab-button',
    '[role=button]', '[role=tab]', '[role=menuitem]', '[role=option]', '[role=switch]', '[role=checkbox]',
    '[onclick]', '[data-tab]', '[aria-label]', '[title]', '[placeholder]',
].join(', ');

export function semanticFind(spec = {}) {
    const wantText = String(spec.text || '').trim();
    const wantLabel = String(spec.label || '').trim();
    const wantTag = String(spec.tag || '').trim().toLowerCase();
    const wantRole = String(spec.role || '').trim().toLowerCase();
    const near = String(spec.near || '').trim();
    if (!wantText && !wantLabel && !wantTag && !wantRole && !near) return null;

    let scope = document.body;
    if (spec.within) {
        try { scope = document.querySelector(spec.within) || document.body; } catch { scope = document.body; }
    }

    // 候选池：可交互的东西 + 任何带无障碍名的东西
    const pool = new Set();
    const add = (sel) => {
        try { for (const e of scope.querySelectorAll(sel)) pool.add(e); } catch { /* 选择器不认识就算了 */ }
    };
    add(INTERACTIVE_SEL);
    add('li, .drawer, .inline-drawer, section, fieldset, h1, h2, h3, h4');

    // 面板别名参与匹配：`ui/?text=API 设置` 也能落到那个纯图标抽屉开关上。
    // 否则 AI 说"API 设置"永远落空 —— 那个按钮身上没字、title 也没有，名字只存在于
    // 我们自己的别名表里（详见 PANEL_ALIAS）。
    const aliasHit = (el) => {
        if (!wantText && !wantLabel) return 0;
        const want = wantText || wantLabel;
        const id = String(el.id || '').toLowerCase();
        if (!id) return 0;
        const alias = PANEL_ALIAS[id];
        if (!alias) return 0;
        return Math.max(scoreLabel(alias, want), scoreLabel(id.replace(/-?button$/, ''), want));
    };

    let best = null;
    let bestScore = 0;
    // 两轮：**先只在看得见的东西里找**，找不到才放宽到隐藏的。
    //
    // 为什么必须分轮而不是给可见性加权：酒馆把大量按钮默认 display:none（实测整页
    // 315 个按钮 0 个有尺寸），加权永远压不过"隐藏元素名字更精确"。可是一上来就
    // 跳到看不见的地方，用户看到的是"没反应"。先给眼前的，才是对的顺序。
    for (const phase of [0, 1, 2]) {
    // phase 0：看得见 + 能点的（最符合"用户指着屏幕说那个按钮"）
    // phase 1：能点的，哪怕藏在没打开的抽屉里（跳转会把它打开）
    // phase 2：什么都行（有些"落点"其实是一段文字或一个分节，不是按钮）
    const wantVisible = phase === 0;
    const wantInteractive = phase < 2;
    for (const el of pool) {
        if (!el.isConnected) continue;
        if (wantVisible && !isRendered(el)) continue;
        if (wantInteractive) {
            let ok = false;
            try { ok = el.matches(INTERACTIVE_SEL); } catch { ok = false; }
            if (!ok) continue;
        }
        if (el.closest('.ofai-jump-modal, #ofai-jump-overlay, #ofai-about-modal, .template_element, #entry_edit_template')) continue;
        if (el.id && el.id.startsWith('ofai-')) continue;
        if (wantTag && el.tagName.toLowerCase() !== wantTag) continue;
        if (wantRole && String(el.getAttribute('role') || '').toLowerCase() !== wantRole) continue;

        const own = ownText(el);
        const aria = el.getAttribute('aria-label') || '';
        const tip = el.getAttribute('title') || '';
        const ph = el.getAttribute('placeholder') || '';
        let score = 0;

        if (wantText) {
            score = Math.max(score,
                scoreLabel(own, wantText),
                scoreLabel(el.value, wantText),
                scoreLabel(ph, wantText));
            // **还要认 title / aria-label**：酒馆大量按钮身上一个字都没有，
            // 名字只存在 tooltip 里（实测 `import_oai_preset` 的 own/textContent 全空，
            // 只有 title="导入预设"）。用户嘴上说的、鼠标悬停看到的，就是这个 title，
            // 所以它算"元素名"，只是精确度略低于直接印在按钮上的字。
            if (!score) {
                const s2 = Math.max(scoreLabel(tip, wantText), scoreLabel(aria, wantText));
                if (s2) score = s2 - 10;
            }
            // 自己身上没字、也没有无障碍名时，才去子树里找，并且**大幅减权**。
            // 大容器靠后代文字抢命中是最常见的误配 —— 实测"导入预设"会命中一个叫
            // `margin0` 的排版容器（它整棵子树里碰巧有这几个字），比真按钮还高。
            // 所以：自己不具名（没字/没 id/没无障碍名）的，一律再砍一截。
            if (!score) {
                const t = scoreLabel(el.textContent, wantText);
                if (t) {
                    const nameless = !own && !aria && !tip && !ph && !el.id;
                    score = t - (nameless ? 70 : 30);
                }
            }
        }
        if (wantLabel) {
            score = Math.max(score,
                scoreLabel(aria, wantLabel),
                scoreLabel(tip, wantLabel),
                scoreLabel(ph, wantLabel),
                Math.min(70, scoreLabel(own, wantLabel)));
        }
        if (!score) score = aliasHit(el);
        if (!score) continue;

        if (near) {
            const holder = el.closest('section, li, .drawer, .inline-drawer, .character_select, [id]') || el.parentElement;
            const h = squashText((holder && holder.textContent) || '').toLowerCase();
            score += h.includes(squashText(near).toLowerCase()) ? 25 : -20;
        }
        // 真能点的加分：同样叫"世界信息"，按钮比一段文字更该是落点
        try {
            const clickable = el.matches('button, a, summary, .menu_button, .drawer-toggle, .inline-drawer-toggle, [role=button], [role=tab], [onclick]');
            if (clickable) score += 12;
        } catch { /* matches 不认识就算了 */ }
        // 现在就在屏幕上的加分：目标是"用户能看见"，别为了一个藏在深抽屉里的同名词放弃眼前的
        if (isRendered(el)) score += 18;

        if (score > bestScore) { bestScore = score; best = el; }
    }
    if (best) break;   // 看得见的里已经找到了，就别再去翻隐藏的
    }
    return best ? { el: best, score: bestScore } : null;
}

export function looseFind(root, needle, sel) {
    const want = squashText(needle).toLowerCase();
    if (!want || !root) return null;
    const cands = root.querySelectorAll(sel || '[id], [data-avatar-id], [data-uid], .character_select, .extension_container, option, li');
    let best = null;
    let bestLen = Infinity;
    for (const el of cands) {
        const t = squashText(el.textContent).toLowerCase();
        if (!t || !t.includes(want)) continue;
        if (t.length < bestLen) { best = el; bestLen = t.length; }
    }
    return best;
}

/**
 * 角色卡：`characters/<名字>[/<字段>]`。
 *
 * **不替你切角色**：切换会关掉当前聊天（记录不丢，但正在看的这条没了）。
 * 跳到角色管理、把那张卡滚到眼前标出来，剩下的让用户点一下。
 * 想切的是别人那条聊天，那是 chats/ 的活儿——那边会先问你。
 */
export async function jumpToCharacter(it) {
    const segs = String(it.path || '').split('/');
    let name = decodeURIComponent(segs[1] || '').trim();
    const c = tavernCtx();
    // 角色列表是异步取的：刚打开酒馆那 1 秒左右 ctx.characters 还是空的（实测 1027ms 才到位）。
    // 这时候下"没有这张卡"的结论是错的，先等它一下。
    for (let i = 0; i < 40; i++) {
        if (Array.isArray(c?.characters) && c.characters.length) break;
        await sleep(100);
    }
    const chars = Array.isArray(c?.characters) ? c.characters : [];
    // `characters/@current` 指的是"现在这张卡"，别把它当成一个叫 @current 的角色去搜。
    // 名字以酒馆界面上那个为准（ctx.name2 / #character_name_pole），再退回 characterId 下标 ——
    // 没选卡的时候 characterId 是 undefined，只认下标会得出结论"没有这张卡"（实测）。
    const shorthand = !name || /^@current$/i.test(name);
    let idx = -1;
    if (shorthand) {
        const cur = currentCharacterName();
        if (cur) idx = chars.findIndex((ch) => nameLoose(ch?.name, cur) || nameLoose(ch?.avatar, cur));
        if (idx < 0) {
            const n = Number(c?.characterId);
            if (Number.isInteger(n) && n >= 0 && n < chars.length) idx = n;
        }
        if (chars[idx]) name = String(chars[idx].name || name || '当前角色');
    } else {
        idx = chars.findIndex((ch) => nameLoose(ch?.name, name) || nameLoose(ch?.avatar, name));
    }
    if (!await openPanel('#rightNavDrawerIcon', '#right-nav-panel')) return false;
    if (idx < 0) {
        if (shorthand) {
            // 现在没选中任何卡：面板已经打开了，落在列表本身，别编造一张卡
            const block = document.getElementById('rm_print_characters_block');
            if (block) landOn(block, '角色管理');
            announcement('现在没有选中角色卡', '角色管理已经打开，点一张卡即可');
            return true;
        }
        const bar = document.getElementById('character_search_bar');
        if (bar) {
            bar.value = name;
            bar.dispatchEvent(new Event('input', { bubbles: true }));
        }
        announcement('没有这张角色卡', '角色管理里没找到「' + name + '」，已把名字填进搜索框');
        return true;
    }
    const card = document.querySelector('#rm_print_characters_block .character_select[data-chid="' + idx + '"]');
    if (!card) return false;
    landOn(card, name);
    if (String(c?.characterId) !== String(idx)) {
        announcement('不是当前角色', '点一下这张卡才会切换；切换会关闭当前聊天');
    }
    return true;
}

// ── 世界书重复跳转的“已经在那儿”判定 ──────────────────────────────────────
//
// 跳转胶囊可以反复点。旧流程每次都会先 showWorldEditor：清空条目区、重建整本
// 条目卡片，再展开/定位/滚动，哪怕上一秒刚跳到这里。世界书的切换本身有副作用
// （重建 DOM、丢展开状态、打断滚动），不是幂等的展示动作，所以复用前必须确认：
//   · 面板还开着，当前编辑下拉确实是目标书；
//   · 当前条目区仍是这本书上次铺出来的那一批节点，没有被原生切书悄悄换掉。
//
// 只凭下拉值不够：原生切书会先改下拉，再异步重建条目，中间有一段 DOM 还是旧书
// 的过渡态。记住上次成功加载的一行作锚点，锚点脱离文档就说明条目区被重建过。
let 已载入世界书 = null;

function 世界书键(name) {
    return String(name || '').trim().replace(/\.json$/i, '').toLowerCase();
}

function 当前编辑世界书() {
    const ed = document.getElementById('world_editor_select');
    const opt = ed && ed.selectedOptions && ed.selectedOptions[0];
    return String((opt && opt.textContent) || '').trim();
}

function 记住世界书已载入(book) {
    const pop = document.getElementById('world_popup');
    const first = pop ? (wiEntryList(pop)[0] || null) : null;
    已载入世界书 = { key: 世界书键(book), row: first };
    return first;
}

/** 目标书是否确实是当前编辑器里已经铺好、且没有正在被原生重载的那一本。 */
export function isWorldbookLoaded(book) {
    const key = 世界书键(book);
    if (!key) return false;
    const pop = document.getElementById('world_popup');
    if (!pop || !onScreen(pop)) return false;
    if (世界书键(当前编辑世界书()) !== key) return false;
    const mark = 已载入世界书;
    if (!mark || mark.key !== key || !mark.row || !mark.row.isConnected) return false;
    return wiEntryList(pop).includes(mark.row);
}

/**
 * 真正把世界书切过去，并且让条目区真的铺出来。
 *
 * 这一件事踩了五层，每一层都不报错、只是"看起来切了其实没动"，值得完整记下来：
 *
 *   ① **两个下拉框，别搞混**：
 *      · `#world_info` = "当前聊天挂载哪几本书"（多选，给扫描用，改它不影响任何界面）
 *      · `#world_editor_select` = "我正在编辑哪本书"（单选，值是世界书列表的**索引**）
 *      我一开始设的是前者，切了十几次书，条目区一次都没变 —— 因为那根本不是编辑器的开关。
 *
 *   ② **`#world_info` 没挂在 jQuery 事件系统里**（`$.data(sel,'events')` 是空的），
 *      `$(sel).val(v).trigger('change')` 只改值、处理器一次都不跑。
 *
 *   ③ **`#world_editor_select` 的 change 才是正经入口**（source L11302）：
 *      ```
 *      const selectedIndex = String($('#world_editor_select').find(':selected').val());
 *      if (selectedIndex === '') await hideWorldEditor();
 *      else showWorldEditor(world_names[selectedIndex]);   // ← 名字由索引查出来
 *      ```
 *      所以必须设**索引**，不是书名。
 *
 *   ④ **`showWorldEditor(name)` = `loadWorldInfo(name)` + `displayWorldEntries(...)`**，
 *      这才是"条目区出现内容"的那一步。只切下拉不走到它，条目区还是空的。
 *
 *   ⑤ 全程异步，切完立刻找条目必然落空 —— 每一步后面都得等渲染。
 *
 * 优先走 ③（它顺带把下拉框状态也同步好，用户看到的和实际一致）；③ 不成再直接调 ④。
 */
export async function selectWorldbook(sel, opt) {
    const bookName = String(opt.textContent || '').trim();
    // 重复点击同一本书的快路：已经在编辑它就不用把整本条目清空重画。
    if (isWorldbookLoaded(bookName)) return true;
    const $ = globalThis.jQuery || globalThis.$;
    const pop = () => document.getElementById('world_popup');
    const hasCards = () => wiEntryList(pop()).length > 0;

    // ① 先叫酒馆自己的渲染入口 `showWorldEditor(name)`。
    //
    // 它内部就是 loadWorldInfo + displayWorldEntries，是"条目区真的出内容"的那一步，
    // 实测 126ms 返回、899ms 卡片到位。反过来，先设下拉框再 trigger('change') 在 Luker 上
    // 实测 40 秒都没渲染 —— 而旧代码等 900ms 之后只看"页面上有没有 .world_entry"，
    // 上一本书的卡片还在，于是**报成功但书没换**。
    let wi = null;
    try { wi = await import('/scripts/world-info.js'); } catch { /* 拿不到模块就走下面的兜底 */ }
    if (wi && typeof wi.showWorldEditor === 'function') {
        try {
            await wi.showWorldEditor(bookName);
            await waitUntil(hasCards, 2500, 25);
            const data = await wi.loadWorldInfo(bookName).catch(() => null);
            const want = data && data.entries ? Object.keys(data.entries).length : null;
            let shown = wiTotalShown();
            if (shown == null) {
                await waitUntil(() => wiTotalShown() != null, 500, 25);
                shown = wiTotalShown();
            }
            // 交叉验证：页面上真有条目，且（能对上总数时）总数对得上 —— 才算真的切过去了
            if (hasCards() && (want == null || shown == null || shown === want)) {
                // 下拉框只做显示同步，不再 trigger change（那会再触发一次加载）
                try {
                    const editorSel = document.getElementById('world_editor_select');
                    const edOpt = editorSel && [...editorSel.options].find((o) => nameLoose(o.textContent, bookName));
                    if (edOpt && typeof $ === 'function') $(editorSel).val(edOpt.value);
                } catch { /* 显示没同步上不影响跳转 */ }
                记住世界书已载入(bookName);
                return true;
            }
        } catch (e) {
            console.warn('[ofai] showWorldEditor 失败，退到下拉框：', e);
        }
    }

    // ② 下拉框兜底。
    //
    // 关键：判定"成了"必须看**这本书的总数**，不能只看"有没有 .world_entry"。
    // 设值还要同时走原生 change 和 jQuery trigger，两种绑定方式都照顾到。
    if (sel) {
        try {
            const data = wi ? await wi.loadWorldInfo(bookName).catch(() => null) : null;
            const want = data && data.entries ? Object.keys(data.entries).length : null;
            sel.value = opt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            if (typeof $ === 'function') $(sel).val(opt.value).trigger('change');
            await waitUntil(() => {
                if (!hasCards()) return false;
                const shown = wiTotalShown();
                return want == null || shown == null || shown === want;
            }, 2500, 25);
            if (hasCards()) {
                const shown = wiTotalShown();
                const data2 = wi ? await wi.loadWorldInfo(bookName).catch(() => null) : null;
                const want2 = data2 && data2.entries ? Object.keys(data2.entries).length : null;
                if (want2 == null || shown == null || shown === want2) {
                    记住世界书已载入(bookName);
                    return true;
                }
            }
        } catch (e) {
            console.warn('[ofai] 切世界书下拉框失败：', e);
        }
    }
    return false;
}

/**
 * 世界书：`worldbooks/<书名>[/<条目>]#L44?hl=关键词&page=7`。
 *
 * 选中一本书属于"看哪本"，不改聊天挂载的书单，所以这里替你选上。
 * 条目**会展开**：收起状态的条目滚到眼前只有一个标题条，用户看不出"跳进来的那一行在哪"。
 *
 * 找条目要过三道关（都是实测出来的，缺一道就有相当比例的条目点不到）：
 *   ① 分页：默认每页 6 条、一本 14 页的书目标条目有 13/14 的概率不在第一页。
 *   ② 翻页本身：`#world_info_manager_next` 是酒馆自己的按钮，点它就是翻页。
 *   ③ 搜索兜底：翻页有时会被"条目正在被过滤"之类状态挡住，那就往搜索框里写关键词 —— 那是
 *      酒馆提供的跨页查找，一定找得到；代价是列表被过滤，所以跳完要说明一句。
 */
// 世界书条目的最终落点：
//   · 普通条目 = 展开、可见；
//   · 带行号/引文的条目 = 除了展开可见，编辑框里的选区也还停在目标行/引文。
// 只有“目标书这次本来就已经载入”才允许用这个快路；刚切完书的第一次跳转仍要把
// 落点滚到眼前并给一次高亮反馈。
/** 世界书条目里真正承载设定正文的多行框；不能拿卡片里第一个 textarea（那是标题 comment）。 */
function 世界书正文框(row) {
    if (!row) return null;
    const all = [...row.querySelectorAll('textarea')];
    const content = all.find((t) => String(t.name || '').toLowerCase() === 'content');
    if (content) return content;
    // 不同酒馆分支改名时退到“最长且看得见”的那个文本框，仍不选下拉搜索框/标题。
    const usable = all.filter((t) => {
        if (t.name === 'comment' || /select2-search/.test(String(t.className || ''))) return false;
        const r = t.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
    });
    usable.sort((a, b) => String(b.value || '').length - String(a.value || '').length);
    return usable[0] || null;
}

/** `#L90` / `?hl=关键词` → 世界书正文 textarea 里对应逻辑行的字符区间。 */
function 世界书正文命中范围(box, it) {
    if (!box) return null;
    const lines = String(box.value == null ? '' : box.value).split('\n');
    let targetLine = 0;
    const n = Number(it && it.line) || 0;
    if (n > 0 && n <= lines.length) targetLine = n;
    else if (it && it.hl) {
        const want = squashText(it.hl).toLowerCase();
        if (want) {
            for (let i = 0; i < lines.length; i++) {
                if (squashText(lines[i]).toLowerCase().includes(want)) { targetLine = i + 1; break; }
            }
        }
    }
    if (!(targetLine > 0)) return null;
    let start = 0;
    for (let i = 0; i < targetLine - 1; i++) start += lines[i].length + 1;
    const end = start + (lines[targetLine - 1] || '').length;
    return { targetLine, start, end };
}

/**
 * textarea 不暴露“第 250 行现在在哪个 y”。用同宽、同字体、同 pre-wrap 的离屏
 * 镜像量目标行第一个/最后一个可视矩形；折行和末尾空行都按浏览器真实排版算。
 * 返回的 top/bottom 是相对 textarea 内容坐标（scrollTop = 0 时的可视起点）。
 */
function 世界书正文行几何(box, start, end) {
    const doc = box.ownerDocument;
    const win = doc.defaultView || window;
    const cs = win.getComputedStyle(box);
    const text = String(box.value == null ? '' : box.value);
    const mirror = doc.createElement('div');
    const s = mirror.style;
    s.position = 'fixed'; s.left = '-100000px'; s.top = '0'; s.height = 'auto';
    s.visibility = 'hidden'; s.pointerEvents = 'none'; s.zIndex = '-1';
    s.boxSizing = 'border-box'; s.width = Math.max(1, box.clientWidth) + 'px';
    s.margin = '0'; s.border = '0'; s.padding = cs.padding;
    s.fontFamily = cs.fontFamily; s.fontSize = cs.fontSize; s.fontWeight = cs.fontWeight;
    s.fontStyle = cs.fontStyle; s.fontStretch = cs.fontStretch || ''; s.lineHeight = cs.lineHeight;
    s.letterSpacing = cs.letterSpacing; s.wordSpacing = cs.wordSpacing;
    s.textAlign = cs.textAlign; s.textIndent = cs.textIndent; s.textTransform = cs.textTransform || 'none';
    s.tabSize = cs.tabSize || '8';
    s.whiteSpace = 'pre-wrap'; s.overflowWrap = cs.overflowWrap === 'normal' ? 'break-word' : (cs.overflowWrap || 'break-word');
    s.wordBreak = cs.wordBreak || 'normal';
    mirror.appendChild(doc.createTextNode(text.slice(0, start)));
    const marker = doc.createElement('span');
    marker.textContent = text.slice(start, end) || '\u200b';
    mirror.appendChild(marker);
    mirror.appendChild(doc.createTextNode(text.slice(end)));
    doc.body.appendChild(mirror);
    try {
        const mr = mirror.getBoundingClientRect();
        const rects = [...marker.getClientRects()];
        const first = rects[0] || marker.getBoundingClientRect();
        const last = rects[rects.length - 1] || first;
        const top = first.top - mr.top;
        const bottom = Math.max(top + 1, last.bottom - mr.top);
        return { top, bottom, height: bottom - top };
    } finally {
        mirror.remove();
    }
}

function 正文行在屏幕可见(box, range) {
    if (!box || !range || !box.isConnected) return false;
    const r = box.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const g = 世界书正文行几何(box, range.start, range.end);
    const localTop = g.top - box.scrollTop;
    const localBottom = g.bottom - box.scrollTop;
    const margin = Math.min(24, Math.max(8, box.clientHeight * 0.08));
    if (g.height > box.clientHeight - margin * 2) {
        // 一整段很长的折行超过文本区高度时不可能全部塞进来：认“起点已滚到留白处”为已定位。
        if (localTop < margin - 1.5 || localTop > box.clientHeight * 0.5) return false;
    } else if (localTop < -0.5 || localBottom > box.clientHeight + 0.5) return false;
    const viewTop = r.top + box.clientTop + localTop;
    const viewBottom = r.top + box.clientTop + localBottom;
    const fitsWindow = g.height <= window.innerHeight - 2;
    if (fitsWindow ? (viewTop < 1 || viewBottom > window.innerHeight - 1)
        : (viewTop < 1 || viewTop > window.innerHeight * 0.5)) return false;
    for (let p = box.parentElement; p && p !== document.body; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (!/^(auto|scroll|hidden|clip)$/.test(cs.overflowY)) continue;
        const pr = p.getBoundingClientRect();
        const fitsClip = g.height <= pr.height - 2;
        if (fitsClip ? (viewTop < pr.top - 1 || viewBottom > pr.bottom + 1)
            : (viewTop < pr.top - 1 || viewTop > (pr.top + pr.bottom) / 2)) return false;
    }
    return true;
}

function 条目正文盯在目标上(row, it) {
    if (!it.line && !it.hl) return true;
    const box = 世界书正文框(row);
    const range = 世界书正文命中范围(box, it);
    if (!box || !range || typeof box.setSelectionRange !== 'function') return false;
    return box.selectionStart === range.start && box.selectionEnd === range.end
        && 正文行在屏幕可见(box, range);
}

function 世界书条目已展开(row) {
    const body = row.querySelector('.inline-drawer-content, .inline-drawer-outlet');
    return !body || body.getBoundingClientRect().height > 8;
}

function 世界书跳转键(it) {
    return JSON.stringify([
        String(it.path || ''),
        Number(it.line) || 0,
        String(it.hl || ''),
        String(it.before || ''),
        String(it.after || ''),
        String(it.展示 || ''),
    ]);
}

const 世界书跳转中 = new Map();

/** 同一个目标正在异步落地时，后续点击共用那次任务，不再并发重跑整条流程。 */
export function jumpToWorldbook(it) {
    const key = 世界书跳转键(it || {});
    const running = 世界书跳转中.get(key);
    if (running) return running;
    const job = runWorldbookJump(it || {}).finally(() => {
        if (世界书跳转中.get(key) === job) 世界书跳转中.delete(key);
    });
    世界书跳转中.set(key, job);
    return job;
}

async function runWorldbookJump(it) {
    // 胶囊在酒馆原生抽屉之外：这次点击本身可能正被原生“点外面就收起”的处理器关面板。
    // 等当前点击事件派发完再读面板状态，否则会误判为还开着、快速返回后把目标留在关闭状态。
    await Promise.resolve();
    const segs = String(it.path || '').split('/');
    const book = decodeURIComponent(segs[1] || '').trim();
    const entry = segs.length > 2 ? decodeURIComponent(segs.slice(2).join('/')) : '';
    if (!book) return false;
    if (!await openPanel('#WIDrawerIcon', '#WorldInfo')) return false;
    const sel = document.getElementById('world_info');
    const panel = document.getElementById('WorldInfo');
    if (!sel) return false;
    let 复用已载入 = false;
    if (!/^@/.test(book) && !/^@current$/i.test(book)) {
        const opt = [...sel.options].find((o) => nameLoose(o.textContent, book));
        if (!opt) {
            announcement('没有这本书', '世界信息里没有「' + book + '」，可能是别的角色卡绑定的书');
            landOn(sel, '世界信息');
            return true;
        }
        // 切书这一步会偶发失败（实测：同一台机、同一条链接，10 次里 1~2 次
        // "面板开了但条目区是空的"）。原因在酒馆那侧 —— showWorldEditor 内部要
        // 先 loadWorldInfo 再 displayWorldEntries，机器忙的时候 2.5 秒不够。
        // 失败了隔半秒再切一次，仍然不行才认。
        复用已载入 = isWorldbookLoaded(opt.textContent);
        let ok = 复用已载入 ? true : await selectWorldbook(sel, opt);
        // 重试三次、间隔递增：机器忙的时候酒馆那侧 loadWorldInfo → displayWorldEntries
        // 这一串会拖到 3 秒以上（实测 10 次里 1~2 次条目区是空的）。
        for (let 次 = 1; !ok && 次 <= 3; 次++) {
            await sleep(400 * 次);
            const 再找 = [...sel.options].find((o) => nameLoose(o.textContent, book));
            if (再找) ok = await selectWorldbook(sel, 再找);
        }
        if (!ok) {
            announcement('切不到这本书', '已经找到「' + book + '」但界面没有切过去，版本可能对不上');
            landOn(sel, book);
            return true;
        }
        await waitUntil(() => hasWorldEntries(), 1000, 25);
    }
    if (!entry) {
        if (复用已载入 && onScreen(sel)) { 记住世界书已载入(book); return true; }
        await landOnSmooth(sel, book);
        记住世界书已载入(book);
        return true;
    }

    // 条目编辑器。**不是** `#world_info_manager_list` —— 那个是"书列表"（80 本书、每页 6 本、
    // 共 14 页），拿它当条目容器会翻半天发现在翻书。真正的条目在 `#world_popup` 里，
    // 每个条目带 `data-uid`（酒馆自己的条目编号）。没打开的话就退到面板本身，别崩。
    const editor = document.getElementById('world_popup') || panel;

    // ── 先算，再找 ───────────────────────────────────────────────────────
    //
    // 这里**绝不使用链接里的 `page` 参数**。世界书的"第几页"是一个视图状态，不是目标身份：
    //   · 排序规则由 `#world_info_sort_order` 决定，`sortWorldInfoEntries` 按它计算顺序；
    //     其中 `search` 规则用的是**搜索权重分**，换个搜索词顺序就全变；
    //   · 每页条数有 6/12/24/48（书列表）和 10/25/50/100/500/1000（条目）多档，用户随时改；
    //   · 排序方式本身持久化在 accountStorage 里，跨设备/跨时间都不一样。
    // 所以"第 3 页"在别人机器上可能是完全不同的内容。
    //
    // 酒馆自己的做法就是**用 uid 算页码**（`updateEditor(navigation)` 那段：
    // `startPage = Math.floor(uidIndex / perPage) + 1`）。这里照同一套算法来：
    // 内存里按当前排序算出目标条目的位置 → 换算成"这一本的第几页" → 翻过去 → 按 uid 找 DOM。
    // 页码由我们算出来，不是由 AI 写进来。
    // 声明里写了「展示：直达编辑弹窗」的，就**再往里走一层**：把这条目的编辑区展开。
    // 默认落点只到条目行（够看得见，但用户还得再点一下才能改）。
    const 要弹窗 = /编辑|弹窗|直达/.test(String(it.展示 || ''));
    const target = await locateWorldEntry(book, entry);
    let row = null;
    if (target && !target.failed) {
        row = await gotoWorldEntryPage(target);
    }
    // 内存里没找到（书没加载出来 / 名字对不上）就退到 DOM 里按内容找
    if (!row) {
        row = await findEntryByContent(editor, entry);
    }
    if (!row) {
        const diag = (target && target.failed) ? target : null;
        const scope = diag
            ? ('（这本书共 ' + diag.total + ' 条'
                + (diag.uidMin != null && diag.uidMax != null ? '，uid 范围 ' + diag.uidMin + '–' + diag.uidMax : '')
                + '）')
            : '';
        announcement('已切到《' + book + '》',
            '没找到条目「' + entry.slice(0, 14) + '」' + scope
            + '；名字可能不完全一样，也可能这个号在这本书里不存在');
        await landOnSmooth(editor, book);
        记住世界书已载入(book);
        return true;
    }

    // 第二次点同一颗胶囊（或同书另一个已经可见的普通条目）：不在目标就继续走
    // 补齐缺的步骤；已经完整落地就直接返回，不再重建、展开、聚焦或重滚一遍。
    if (row && 复用已载入 && 世界书条目已展开(row) && onScreen(row)
        && 条目正文盯在目标上(row, it)) {
        记住世界书已载入(book);
        return true;
    }

    // ── 展开条目（收起状态的条目滚过去只有一个标题条）──────────────────
    await expandAncestors(row);
    // expandAncestors 只认"高度≈0 的 .inline-drawer"这种通用信号；条目卡片是
    // `.inline-drawer-toggle.wi-entry-toggle`（收起时带 down），点它才是酒馆自己的开关。
    await openWorldEntryCard(row);
    // 这里原来只等 120ms，不够：折叠展开是 CSS 高度的过渡动画，通常 200~300ms。
    // 滚动如果在动画中间发生，scrollIntoView 是按"动画中途的高度"算位置的，
    // 动画一结束元素就换地方了 —— 实测二次跳转滚到 scrollTop 3351、条目却在
    // rect.top = -2722（第一轮没事，是因为那时元素本来就在视口里，几乎不用滚）。
    await waitUntil(() => row.getBoundingClientRect().height > 0, 600, 20);

    // ── 条目里的那一行 ─────────────────────────────────────────────────
    // 真生产的大世界书里，卡片 DOM 和正文 textarea 的值不一定同一拍填好：
    // 首次切书时卡片已经展开可见，但 textarea 还是空的，这一瞬去算行号只能得到 0 行，
    // 结果退化成“只落到条目”。等目标行真的出现在正文框里再定位，第二次点击就不会
    // 再承担这次迟到的填充。超过等待仍没有这么多行则按原有策略落到条目。
    if (it.line || it.hl) {
        await waitUntil(() => {
            const box = 世界书正文框(row);
            if (!box) return false;
            const value = String(box.value == null ? '' : box.value);
            if (Number(it.line) > 0) return value.split('\n').length >= Number(it.line);
            return value.length > 0;
        }, 1500, 25);
    }
    const focused = await focusEntryContent(row, it);
    if (focused) { 记住世界书已载入(book); return true; }

    // 滚之前强制同步一次布局，把上面等待期间积攒的重排一次性落定。
    void row.offsetHeight;
    await landOnSmooth(row, entry.slice(0, 14));
    记住世界书已载入(book);

    // 页码只往用户那边说，不参与定位。跳完告诉他"落在第 7 页"，
    // 免得他以为列表被搞乱了（我们确实翻了页）。
    if (target && target.page > 1) {
        announce('《' + book + '》第 ' + target.page + ' 页');
    }
    return true;
}

/** 条目"是不是要找的那一条"：uid、注释名、正文、触发词四处都算。 */
export function entryMatches(e, want) {
    if (!want || !e) return false;

    // **纯数字只按 uid 精确匹配，绝不退到文本包含。**
    //
    // 这是实测抓到的真 bug：链接里写的是 `worldbooks/<书名>/35`，
    // 旧逻辑在 uid 不等于 35 时会去 `content.includes('35')` —— 条目正文里
    // 随便出现一个 35（等级、数值、日期）就命中。第一轮碰巧 uid=35 排在前面没事，
    // 换个排序后匹配到了 uid=30（正文里含 "35"），**直接跳错条目**，
    // 表现出来却像是"滚动不准"（量到 rect.top = -2722 其实是另一条被滚出去了）。
    if (/^\d+$/.test(String(want))) return String(e.uid) === String(want);

    // 名字/正文/触发词：这是给非数字目标用的
    const want2 = squashText(String(want)).toLowerCase();
    if (e.uid != null && String(e.uid) === String(want)) return true;
    const hay = [e.comment, e.content, ...(Array.isArray(e.key) ? e.key : []), ...(Array.isArray(e.keysecondary) ? e.keysecondary : [])];
    for (const h of hay) {
        if (h && squashText(String(h)).toLowerCase().includes(want2)) return true;
    }
    return false;
}

/**
 * 在内存里按**当前排序**定位条目，算出它在这一本的第几页。
 *
 * 用酒馆自己的 `sortWorldInfoEntries`（它读 `#world_info_sort_order`），保证算出来的顺序
 * 和界面渲染的完全一致 —— 自己写一套排序迟早会和它不一样。
 * 每页条数用 `WI_PerPage`（默认 25），和 `#world_info_pagination` 用同一个 key。
 */
export async function locateWorldEntry(book, entry) {
    try {
        const wi = await import('/scripts/world-info.js');
        if (typeof wi.loadWorldInfo !== 'function') return null;
        const data = await wi.loadWorldInfo(book);
        const table = data && data.entries;
        if (!table || typeof table !== 'object') return null;
        const all = Object.values(table).filter((e) => e && typeof e === 'object');
        if (!all.length) return null;
        // 排序函数会读 UI 的下拉框，浅拷贝一份免得它改到原始数据
        const sorted = (typeof wi.sortWorldInfoEntries === 'function')
            ? wi.sortWorldInfoEntries(all.map((e) => ({ ...e })))
            : all;
        // **这里不要把 entry 先 squash 一遍**：entryMatches 内部会自己 squash，
        // squash 两次不幂等，匹配直接失效 —— 表现就是"按名字跳永远找不到条目"，
        // 而按 uid 跳没事（数字走的是精确比对，不过 squash）。
        //
        // 而且不能只用 findIndex 取第一个命中：短名字会撞车
        // （实测查「[描述] 善」时，正文里带这几个字的条目排在前面，跳到了另一条）。
        // 所以打分取最优：uid 精确 > 注释全等 > 注释开头 > 注释包含 > 触发词 > 正文包含。
        const want = String(entry || '').trim();
        const wantSq = squashText(want).toLowerCase();
        let idx = -1;
        let bestScore = 0;
        for (let i = 0; i < sorted.length; i++) {
            const e = sorted[i];
            let score = 0;
            if (String(e.uid) === want) score = 100;
            else if (wantSq) {
                const comment = squashText(String(e.comment || '')).toLowerCase();
                const keys = [...(Array.isArray(e.key) ? e.key : []), ...(Array.isArray(e.keysecondary) ? e.keysecondary : [])]
                    .map((k) => squashText(String(k)).toLowerCase());
                if (comment && comment === wantSq) score = 90;
                else if (comment && comment.startsWith(wantSq)) score = 80;
                else if (comment && comment.includes(wantSq)) score = 60;
                else if (keys.some((k) => k && k === wantSq)) score = 70;
                else if (keys.some((k) => k && k.includes(wantSq))) score = 50;
                else if (squashText(String(e.content || '')).toLowerCase().includes(wantSq)) score = 30;
            }
            if (score > bestScore) { bestScore = score; idx = i; }
        }
        if (bestScore <= 0) idx = -1;
        if (idx < 0) {
            // 没命中：把"这本书到底有什么"一起带回去。只丢一个 null 的话，调用方只能
            // 干说"可能名字不一样"，用户没法判断是自己记错了还是功能坏了。
            const uids = sorted.map((e) => Number(e.uid)).filter((x) => Number.isFinite(x));
            return {
                failed: true,
                total: sorted.length,
                uidMin: uids.length ? Math.min(...uids) : null,
                uidMax: uids.length ? Math.max(...uids) : null,
            };
        }
        const perPage = wiPerPage();
        return {
            uid: sorted[idx].uid,
            index: idx,
            perPage,
            page: Math.floor(idx / perPage) + 1,
            total: sorted.length,
            entry: sorted[idx],
        };
    } catch (e) {
        console.warn('[ofai] 世界书条目定位失败，退到按内容找：', e);
        return null;
    }
}

/**
 * 翻到目标条目所在的那一页，按 uid 取回 DOM 元素。
 *
 * 只翻"算出来的那个页码"，不逐页试探 —— 排序是同一套函数算的，页码算出来就是对的。
 * 万一算错了（用户刚好在这几百毫秒里改了排序），上层还有按内容找的兜底。
 */
export async function gotoWorldEntryPage(target) {
    if (!target) return null;
    const uid = target.uid;
    const here = wiEntryEl(uid);
    if (here) return here;

    const box = document.getElementById('world_info_pagination');
    if (!box) return null;
    const page = Math.max(1, Number(target.page) || 1);

    // ① 走分页插件自己的 API。Luker 用 paginationjs，
    //    `$('#world_info_pagination').pagination('go', n)` 是它的公开方法。
    const jq = globalThis.jQuery || globalThis.$;
    if (jq && jq.fn && typeof jq.fn.pagination === 'function') {
        try {
            jq(box).pagination('go', page);
            await waitUntil(() => wiEntryEl(uid), 900, 30);
            const hit = wiEntryEl(uid);
            if (hit) return hit;
        } catch { /* 插件版本对不上就用下面的按钮 */ }
    }

    // ② 按钮兜底。注意**没有** `#world_info_pagination_next` 这种 id ——
    //    分页控件是 paginationjs 生成的，按钮只带 title（见 utils.js localizePagination）。
    const pick = (t) => box.querySelector('.' + (t === 'Next page' ? 'pagination-next' : 'pagination-prev'))
        || box.querySelector('[title="' + t + '"]');
    const dead = (b) => !b || b.classList.contains('disabled') || b.disabled || b.getAttribute('aria-disabled') === 'true';
    for (let i = 0; i < 20; i++) {
        const prev = pick('Previous page');
        if (dead(prev)) break;
        prev.click();
        await sleep(90);
        const hit = wiEntryEl(uid);
        if (hit) return hit;
    }
    for (let i = 1; i < Math.min(page, 60); i++) {
        const next = pick('Next page');
        if (dead(next)) break;
        next.click();
        await sleep(110);
        const hit = wiEntryEl(uid);
        if (hit) return hit;
    }
    return wiEntryEl(uid);
}

/** 兜底：不看页码，在已渲染的条目里按内容碰。 */
export async function findEntryByContent(editor, entry) {
    const raw = String(entry == null ? '' : entry).trim();
    const want = squashText(raw).toLowerCase();
    if (!want) return null;
    // 纯数字 = uid（酒馆把条目编号放在卡片属性上，正文里没有这个字符串）。
    const numeric = /^\d+$/.test(raw);
    const rowsNow = () => wiEntryList(editor);
    const hitOf = (el) => {
        const t = squashText(el.textContent).toLowerCase();
        if (t.includes(want)) return true;
        const ta = el.querySelector('textarea');
        if (ta && squashText(ta.value).toLowerCase().includes(want)) return true;
        for (const inp of el.querySelectorAll('input')) {
            if (inp.type === 'checkbox' || inp.type === 'radio' || inp.type === 'number') continue;
            if (squashText(inp.value).toLowerCase().includes(want)) return true;
        }
        return false;
    };
    const byUid = () => (numeric ? wiEntryEl(raw) : null);
    // 数字不走文本判定：正文里碰 "72" 只会命中「第 172 年」这类无关条目，跳错比跳不到更糟
    if (!numeric) {
        for (const el of rowsNow()) {
            try { if (hitOf(el)) return el; } catch { /* 单条判断出错不影响别的 */ }
        }
    }
    // 已经在页面上（哪怕是别的页留下的）就先认它
    const pre = byUid();
    if (pre) return pre;

    const input = document.getElementById('world_info_search')
        || document.getElementById('world_info_manager_search_entries');
    if (!input) return null;
    const backup = String(input.value == null ? '' : input.value);
    const restore = async () => {
        if (input.value === backup) return;
        input.value = backup;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(150);
    };
    try {
        input.value = raw;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        // 搜索是异步重渲染的，等卡片出现而不是死等一个固定毫秒数
        if (numeric) await waitUntil(() => !!wiEntryEl(raw), 1000, 30);
        else await waitUntil(() => rowsNow().length > 0, 1000, 30);
        // ① 数字：搜索能按 uid 命中，命中之后按属性取 —— 这就是"界面已经跳过去了"的那一种
        const hit = byUid();
        if (hit) return hit;
        // ② 结果集只剩一条：搜索把它筛成了这一条（名字/关键词型 entry 常走这条）
        const rows = rowsNow();
        if (rows.length === 1) return rows[0];
        // ③ 文本判定
        for (const el of rows) {
            try { if (hitOf(el)) return el; } catch { /* 同上 */ }
        }
    } catch { /* 搜索也用不了就放弃 */ }
    await restore();   // 没找到：必须还原，别把列表留在"筛空"的状态
    return null;
}

/**
 * 在展开后的世界书条目里定位到正文的第 N 行（或首个含引文的逻辑行）。
 *
 * 以前这里直接转发通用 focusTextIn，后者取 host 里第一个 textarea —— 世界书卡片
 * 第一个是 comment（条目标题），不是正文；#L90 永远选不中。即使取对，textarea
 * 是内部滚动，外层 #WorldInfo 也还有自己的滚动条，只给卡片做 scrollIntoView
 * 会把整块硬切到眼前，目标行仍藏在文本区下面。
 *
 * 现在：
 *   ① 明确选正文 textarea[name=content]；
 *   ② 用离屏镜像量出目标逻辑行的真实 y（含折行、空行），真实选中该行；
 *   ③ 文本区当前没露出该行才滚，滚动用缓动，不瞬移；
 *   ④ 内层滚完后的目标行在面板/视口外，再让外层滚动容器同步缓动过去；
 *   ⑤ 稳定后再校一次；已在屏幕内且选区仍对齐时由上层幂等快路直接跳过。
 */
export async function focusEntryContent(row, it) {
    if (!row || (!it.line && !it.hl)) return false;
    const box = 世界书正文框(row);
    if (!box || typeof box.setSelectionRange !== 'function') {
        return focusTextIn(row, { line: it.line, hl: it.hl, before: it.before, after: it.after });
    }
    const range = 世界书正文命中范围(box, it);
    if (!range) return false;

    // focus / setSelectionRange 可能让 textarea 自己瞬间把光标滚进视野。先记起点，
    // 设完选区立刻还原，再交给缓动动画；否则用户看到的仍是硬切到目标行。
    const from = Number(box.scrollTop) || 0;
    // 面板自己的 scrollTop 也要先记住。实测条目在屏幕下方时，就算 focus 带了
    // preventScroll，setSelectionRange 仍可能让浏览器把外层 #WorldInfo 瞬间跳到
    // 文本区；之后再做缓动就等于从错误的起点/布局计算，目标行又会落出视口。
    // 所以外层、内层都先还原到这次操作前的位置，再由动画接管。
    const outer = 可滚动祖先(box);
    const outerFrom = outer.map((p) => Number(p.scrollTop) || 0);
    try {
        box.focus({ preventScroll: true });
        box.setSelectionRange(range.start, range.end);
    } catch { /* 选区失败仍尽量滚到对应几何位置 */ }
    box.scrollTop = from;
    outer.forEach((p, i) => {
        try { p.scrollTop = outerFrom[i]; } catch { /* ignore */ }
    });
    void box.offsetHeight;

    const geom = 世界书正文行几何(box, range.start, range.end);
    const viewH = Math.max(1, box.clientHeight);
    const bandH = geom.height;
    const margin = Math.min(24, Math.max(8, viewH * 0.08));
    const localTop = geom.top - from;
    const localBottom = geom.bottom - from;
    let desired = from;
    if (localTop < margin || localBottom > viewH - margin) {
        desired = geom.top - Math.max(margin, (viewH - bandH) / 2);
    }
    desired = Math.max(0, Math.min(desired, Math.max(0, box.scrollHeight - box.clientHeight)));

    // 预算内层滚到目标后，目标行会落在视口的哪个 y。
    const br = box.getBoundingClientRect();
    let predictedTop = br.top + box.clientTop + geom.top - desired;
    let predictedBottom = br.top + box.clientTop + geom.bottom - desired;
    const tasks = [];
    if (Math.abs(desired - from) > 0.5) tasks.push(animateScrollTop(box, desired));

    // 外层滚动容器（世界书面板）：只有内层到位后目标仍被裁掉才动，且是缓动。
    const outerMargin = 14;
    for (const p of outer) {
        const pr = p.getBoundingClientRect();
        const clipTop = Math.max(pr.top, 0) + outerMargin;
        const clipBottom = Math.min(pr.bottom, window.innerHeight) - outerMargin;
        if (clipBottom <= clipTop) continue;
        if (predictedTop >= clipTop && predictedBottom <= clipBottom) continue;
        const center = (clipTop + clipBottom) / 2;
        const bandCenter = (predictedTop + predictedBottom) / 2;
        const max = Math.max(0, p.scrollHeight - p.clientHeight);
        const to = Math.max(0, Math.min(p.scrollTop + bandCenter - center, max));
        const applied = to - p.scrollTop;
        if (Math.abs(applied) > 0.5) {
            tasks.push(animateScrollTop(p, to));
            predictedTop -= applied;
            predictedBottom -= applied;
        }
    }
    if (tasks.length) {
        guardPageScroll(720);
        await Promise.all(tasks);
    }

    // 动画途中若有布局变化/浏览器复位，稳定后再校一次；通常这里已经是 0 距离。
    if (Math.abs(box.scrollTop - desired) > 1) await animateScrollTop(box, desired, { duration: 180 });
    const g2 = 世界书正文行几何(box, range.start, range.end);
    let top2 = br.top + box.clientTop + g2.top - box.scrollTop;
    let bottom2 = br.top + box.clientTop + g2.bottom - box.scrollTop;
    // 内层动画不改变 box 的 viewport top；若刚才外层也动过，用最新 rect。
    const br2 = box.getBoundingClientRect();
    const shift = br2.top - br.top;
    top2 += shift; bottom2 += shift;
    for (const p of outer) {
        const pr = p.getBoundingClientRect();
        const clipTop = Math.max(pr.top, 0) + outerMargin;
        const clipBottom = Math.min(pr.bottom, window.innerHeight) - outerMargin;
        if (clipBottom <= clipTop) continue;
        if (top2 >= clipTop && bottom2 <= clipBottom) continue;
        const center = (clipTop + clipBottom) / 2;
        const max = Math.max(0, p.scrollHeight - p.clientHeight);
        const to = Math.max(0, Math.min(p.scrollTop + (top2 + bottom2) / 2 - center, max));
        if (Math.abs(to - p.scrollTop) > 1) {
            const applied = to - p.scrollTop;
            await animateScrollTop(p, to, { duration: 180 });
            top2 -= applied; bottom2 -= applied;
        }
    }

    记落点(row);
    const label = '第 ' + range.targetLine + ' 行';
    highlightEl(row, { label, anchor: 'control', scroll: false });
    return true;
}

/**
 * 预设：`presets/<名字>`。
 * 同样**不替你换**：换预设会改掉接下来每一次生成的行为，点一条链接就悄悄换掉太越界。
 * 打开 AI 响应配置、把预设下拉滚到眼前标出来，指向的那个名字写进提示条。
 */
export async function jumpToPreset(it) {
    const segs = String(it.path || '').split('/');
    const name = decodeURIComponent(segs[1] || '').trim();
    if (!await openPanel('#leftNavDrawerIcon', '#left-nav-panel')) return false;
    const sel = document.getElementById('settings_preset_openai')
        || document.getElementById('settings_preset')
        || document.getElementById('settings_preset_textgenerationwebui');
    if (!sel) return false;
    const cur = (sel.selectedOptions?.[0]?.textContent || '').trim();
    if (name && !/^@/.test(name)) {
        const opt = [...sel.options].find((o) => nameLoose(o.textContent, name));
        if (opt) {
            const target = opt.textContent.trim();
            if (target === cur) {
                // 引用指向的就是当前生效的预设：不能再套用“没有替你换”的警告，
                // 那会让人误以为点或保存失败了。只打开面板定位，本来也无需切换。
                announcement('当前预设与引用一致',
                    '正在使用：' + target + '\n无需切换，已打开 AI 响应配置并定位到这个预设。');
            } else {
                announcement('已定位到引用指向的预设',
                    '引用指向：' + target + '\n当前正在使用：' + (cur || '（未选择）')
                    + '\n没有替你切换：换预设会改变之后的生成。');
            }
        } else {
            announcement('没有找到这个预设',
                '引用指向：' + name + '\nAI 响应配置里没有它，请确认名称或保存位置。');
        }
    } else {
        announcement('当前预设', '正在使用：' + (cur || '（未选择）'));
    }
    landOn(sel, name || '预设');
    return true;
}

/**
 * 扩展：`extensions/<模块>[/settings]`。
 * 打开扩展设置抽屉，找到这个模块自己的那张卡片，展开并标出来。
 */
export async function jumpToExtensionPanel(it) {
    const segs = String(it.path || '').split('/');
    const mod = decodeURIComponent(segs[1] || '').trim();
    if (!mod) return false;
    if (!await openPanel('#extensions-settings-button', '#rm_extensions_block')) return false;
    const box = document.getElementById('rm_extensions_block');
    if (!box) return false;
    const want = (mod + '_container').toLowerCase();
    const squeeze = mod.toLowerCase().replace(/[^a-z0-9]+/g, '');
    let el = [...box.querySelectorAll('.extension_container')].find((c) => {
        const id = (c.id || '').toLowerCase();
        return id === want || (squeeze && id.replace(/[^a-z0-9]+/g, '').startsWith(squeeze));
    });
    if (!el) el = looseFind(box, mod, '.extension_container, .inline-drawer');
    if (!el) {
        announcement('没有这个扩展的设置', '扩展设置里没找到「' + mod + '」；它可能没有设置面板');
        return true;
    }
    // 卡片默认是收起的：展开它，跳过去才有东西看（这一点属于跳转该做的事）
    const body = el.querySelector('.inline-drawer-content');
    if (body && !onScreen(body)) {
        const t = el.querySelector('.inline-drawer-toggle');
        if (t) { try { t.click(); } catch { /* 展不开就只标一下 */ } await sleep(150); }
    }
    landOn(el, mod);
    return true;
}

/** 人设：`personas/<名字>`。同样只指路，不替你换身份。 */
export async function jumpToPersona(it) {
    const segs = String(it.path || '').split('/');
    const name = decodeURIComponent(segs[1] || '').trim();
    if (!await openPanel('#persona-management-button', '#PersonaManagement')) return false;
    const box = document.getElementById('PersonaManagement');
    if (!box) return false;
    let el = null;
    if (name && !/^@/.test(name)) {
        el = [...box.querySelectorAll('.avatar[data-avatar-id]')]
            .find((a) => nameLoose(a.getAttribute('data-avatar-id'), name))
            || looseFind(box, name, '.avatar[data-avatar-id]');
    }
    if (!el) el = box.querySelector('.avatar[data-avatar-id]');
    if (!el) return false;
    landOn(el, name || '人设');
    if (name && !/^@/.test(name)) {
        announcement('人设：' + name, '换人设会改掉你说话的身份，所以没有替你点');
    }
    return true;
}

/** 酒馆主聊天里的某一层楼。
 *
 * 这件事有三层麻烦，都必须在这里处理掉：
 *   ① **酒馆只画最后几层**：老楼层藏在「Show more messages」后面，DOM 里根本没有。
 *      所以要先往上翻，把目标楼层"逼"出来（showMoreMessages / 点按钮）。
 *   ② **芯片属于哪条聊天**：AI 是在某条聊天里生成这段话的，用户后来换了聊天文件，
 *      直接按"当前聊天"跳就会跳到别人的同一楼层号上。芯片渲染时把当时的聊天文件名
 *      记在 data-ofai-chat 上；点开时目标 ≠ 当前，就先问一句再切（切换会关掉当前聊天）。
 *   ③ **楼层里是渲染后的内容**：正则/酒馆助手把它重排成了面板，纯文本只在编辑框里。
 *      所以行/词级定位要在**渲染出来的文字节点**里找，找不到才退回"整层高亮 + 说明"。
 */
export async function jumpToChatFloor(it) {
    const segs = String(it.path || '').replace(/^chats?\//i, '').split('/').map((s) => {
        try { return decodeURIComponent(s); } catch { return s; }
    });
    let floor = 0;
    let file = '';
    let character = '';
    if ((segs[0] === '@current' || segs[0] === '.') && segs[1] != null) {
        floor = Number(segs[1]);
        file = String(it.chat || '');          // 渲染那一刻的聊天文件名
    } else if (segs.length >= 3) {
        character = segs[0];
        file = segs[1];
        floor = Number(segs[2]);
    } else {
        return false;
    }
    if (!Number.isFinite(floor) || floor < 0) return false;

    const cur = currentChatFile();
    const sameChat = !file || !cur || chatFileBase(file) === chatFileBase(cur);
    if (!sameChat) {
        const go = await switchChatForJump(file, character);
        // 用户选了"留在这里"：这就是他要的结果，别再拿预览窗追问一遍
        if (!go) return true;
    }

    // 酒馆这边还没打开任何聊天（刚进页面 / 只在手机上看了眼侧栏）。
    // 以前这里返回 false，调用方就把它当成"读不到这个位置"，把 `@current/55` 当文件路径去读，
    // 结果给用户看一段「未知路径 [@current/55]。下一步：library_ls path="/"…」——
    // 对着一条楼层链接讲工作区目录结构，纯属驴唇不对马嘴。这里直接说清楚，到此为止。
    const cc = tavernCtx();
    if (!cc || !Array.isArray(cc.chat) || !cc.chat.length) {
        announcement('尚未打开酒馆聊天', '先打开一条酒馆聊天，再点击此链接。');
        return true;
    }

    const el = await ensureFloorEl(floor);
    if (!el) {
        announcement('当前聊天中没有第 ' + floor + ' 楼', '该楼层可能已被删除，或属于其他聊天。');
        // 同样是"已经交代完了"：不要再落到文件预览窗里
        return true;
    }
    // 等它落地再返回：调用方（以及"上一处标记收掉、这一处亮起来"的顺序）
    // 都依赖这个完成信号，不然会出现"点了没反应，过一会儿才亮"。
    await focusFloor(el, floor, it);
    return true;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tavernCtx() {
    try { return getCtx() || null; } catch { return null; }
}

export let tavernScriptMod = null;
/** 酒馆的 /script.js 是 ES 模块：showMoreMessages 只在那里导出，getContext() 上没有。 */
export async function tavernScript() {
    if (tavernScriptMod !== null) return tavernScriptMod;
    try { tavernScriptMod = await import('/script.js'); } catch { tavernScriptMod = false; }
    return tavernScriptMod;
}

/** 当前聊天文件名（酒馆的 chatId 就是文件名，不带 .jsonl）。 */
export function currentChatFile() {
    const c = tavernCtx();
    try { return String(c?.getCurrentChatId?.() || c?.chatId || ''); } catch { return ''; }
}

export function currentCharacterName() {
    const c = tavernCtx();
    try { return String(c?.characters?.[c?.characterId]?.name || c?.name2 || ''); } catch { return ''; }
}

export function nameLoose(a, b) {
    const n = (s) => String(s || '').trim().toLowerCase().replace(/\.(jsonl|json)$/i, '');
    const x = n(a); const y = n(b);
    return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}

/** 聊天文件名统一成酒馆内部那份（不带 .jsonl）：档案列表里常带后缀，chatId 不带。 */
export function chatFileBase(name) {
    return String(name || '').trim().replace(/\.(jsonl|json)$/i, '');
}

/**
 * 把目标楼层"画出来"。
 *
 * 为什么需要这一步：酒馆默认只渲染**最后 `chat_truncation` 层**，更老的楼层在文档里
 * 根本不存在（不是 display:none，是没生成）。所以 scrollIntoView 没有目标可滚，
 * 也不存在"按楼层号滚动"的接口（context 上只有 scrollChatToBottom）。
 *
 * 正路是调酒馆自己的 `showMoreMessages()` —— 界面上那颗「Show more messages」按钮
 * 背后就是它（script.js:3510），它按 `chat_truncation` 一批批把更早的楼层画出来。
 * 我们是用它的函数，不是替用户点按钮。
 *
 * 只有在拿不到那个函数（酒馆改版 / 模块加载失败）时，才退到最后一步：
 * 按用户会按的那颗按钮。这是兜底，不是常态。
 */
export async function ensureFloorEl(n) {
    const sel = '#chat .mes[mesid="' + n + '"]';
    let el = document.querySelector(sel);
    if (el) return el;

    const c = tavernCtx();
    const total = Array.isArray(c?.chat) ? c.chat.length : 0;
    if (total && n >= total) return null;          // 这条聊天里根本没有这一层

    const mod = await tavernScript();
    const showMore = (mod && mod.showMoreMessages) || null;
    let apiBroken = typeof showMore !== 'function';
    let stall = 0;

    for (let i = 0; i < 80; i++) {
        const before = document.querySelectorAll('#chat .mes').length;
        if (!apiBroken) {
            try {
                await showMore(null);              // null = 按酒馆自己的 chat_truncation 批量
            } catch {
                apiBroken = true;                  // 调不动就换兜底，别每轮都试一次
            }
        }
        if (apiBroken) {
            // 兜底：和用户手动按「Show more messages」完全一样的一步
            const btn = document.getElementById('show_more_messages');
            if (!btn) break;
            btn.click();
        }
        await sleep(apiBroken ? 140 : 90);
        el = document.querySelector(sel);
        if (el) return el;
        const after = document.querySelectorAll('#chat .mes').length;
        // 刚切完聊天时渲染还没落地，头几轮"没长"是正常的：连续几轮都没长才算到头。
        if (after === before) {
            stall++;
            if (stall >= 5) break;
            await sleep(140);
        } else {
            stall = 0;
        }
    }
    return document.querySelector(sel);
}

/** 目标聊天 ≠ 当前聊天：先问，再切（切开会关掉当前聊天，记录不会丢）。 */
export async function switchChatForJump(file, character) {
    const c = tavernCtx();
    if (!c || typeof c.openCharacterChat !== 'function') return false;
    const curFile = currentChatFile();
    const curChar = currentCharacterName();
    const ok = await askConfirm({
        message: '此链接指向另一条聊天：' + [character, file].filter(Boolean).join(' / ')
            + '。当前打开的是 ' + [curChar, curFile].filter(Boolean).join(' / ')
            + '。点击「切换并跳转」会关闭当前聊天并加载目标聊天，聊天记录会保留。',
        okText: '切换并跳转',
        cancelText: '留在当前聊天',
    });
    if (!ok) return false;
    try {
        if (character && !nameLoose(character, curChar)) {
            const chars = Array.isArray(c.characters) ? c.characters : [];
            const idx = chars.findIndex((ch) => nameLoose(ch?.name, character) || nameLoose(ch?.avatar, character));
            if (idx >= 0 && String(c.characterId) !== String(idx) && typeof c.selectCharacterById === 'function') {
                await c.selectCharacterById(idx);
                await sleep(500);
            }
        }
        await c.openCharacterChat(chatFileBase(file));
    } catch {
        return false;
    }
    // 等这条聊天真正落到页面上：chatId 换成目标就够了，别等整条渲染完
    // （341 层的老聊天，酒馆自己画完要好几十秒；我们要的只是"能开始翻历史"）
    const wantFile = chatFileBase(file);
    for (let i = 0; i < 60; i++) {
        const now = chatFileBase(currentChatFile());
        if (now && now === wantFile && document.querySelector('#chat .mes')) return true;
        await sleep(120);
    }
    return true;
}

/** 落到楼层上：能定位到行/词就画在文字上，只能定位到层就画框 + 一句说明。 */
export async function focusFloor(el, n, it) {
    // 楼层还在往上长的时候画高亮，画完就被顶偏了。等它自己的位置站稳再画。
    await waitElSettled(el);
    clearJumpMarks();      // 上一次的标记先收回，别同时亮两处
    const wantLine = Number(it.line) > 0;
    const wantWord = !!it.hl;
    let hit = null;
    let why = '';
    let note = '';
    let count = 0;
    let byContext = false;
    let revealed = false;
    if (wantLine || wantWord) {
        // 楼层节点先出现、内容后填（正则渲染是异步的），所以这里要重试几轮：
        // 内容还没进来时不算"找不到"，只有内容在了还找不到才算降级。
        for (let i = 0; i < 12; i++) {
            const found = locateInFloor(el, { line: it.line, hl: it.hl, before: it.before, after: it.after, revealed });
            if (found.hit) {
                hit = found.hit; why = ''; note = found.note || '';
                count = found.count || 0; byContext = !!found.byContext;
                break;
            }
            if (found.reveal) {
                // 目标藏在收起来的地方：是折叠块就展开它，再定位一次
                const rev = found.reveal;
                if (!rev.node) {
                    // 只存在于隐藏的原始代码里（被做成面板的那段源码），界面上显示不出来
                    revealed = true;
                    if (!why) why = '此行原文已渲染为面板，文字仅保留在隐藏的源代码中，只能定位到楼层。';
                    await sleep(80);
                    continue;
                }
                if (openFoldsAround(rev.node)) {
                    revealed = true;
                    note = '已展开包含此段文字的折叠块。';
                    await sleep(280);          // 展开会触发重排/重渲染，等它一下再找
                } else {
                    revealed = true;
                    if (!why) why = '此段文字已折叠或隐藏，无法展开，只能定位到楼层。';
                    await sleep(120);
                }
                continue;
            }
            // 具体原因不要被后面的通用说法盖掉（"标记行顺延"比"被重排"有用得多）
            if (!why) why = found.why || '';
            if (found.ready) break;        // 内容已经在了、就是没有这段 → 不再等
            await sleep(150);
        }
    }
    highlightEl(el, { label: '第 ' + n + ' 楼', anchor: 'floor' });
    // 巨型楼层（几千像素高）不画外框：框住一整屏外的方块，用户看不出落点在哪。
    // 高度必须**滚完再量**——内容还在长的时候量出来是小的，框就会画歪。
    const tooTall = () => {
        try { return el.getBoundingClientRect().height > (window.innerHeight || 800) * 1.2; } catch { return false; }
    };
    if (hit && hit.length) {
        // 先滚到命中文字，再画：顺序反了的话，滚动会把已经画好的荧光笔留在原地
        await scrollTargetIntoSight(hit[0], 'center');
        highlightEl(el, { label: '第 ' + n + ' 楼', anchor: 'floor', scroll: false, overlay: tooTall() ? 'bar' : true });
        paintHit(hit);
        // 一处能对上就不吭声；同一段原文在这层里出现好几处时才交代一句
        let extra = note;
        if (!extra && count > 1) {
            const asked = !!(it.before || it.after);
            extra = '此段原文在当前楼层出现 ' + count + ' 次，'
                + (byContext ? '已按前后文标记匹配处'
                    : (asked ? '前后文未匹配，已标记首处' : '已标记首处'));
        }
        announce('已跳转到第 ' + n + ' 楼' + (extra ? '，' + extra
            : (wantLine ? '，第 ' + it.line + ' 行' : '，已找到「' + it.hl + '」')));
        if (extra) floorNote(el, extra);
        return;
    }
    await scrollTargetIntoSight(el, 'start');
    highlightEl(el, { label: '第 ' + n + ' 楼', anchor: 'floor', scroll: false, overlay: tooTall() ? 'bar' : true });
    if (why) floorNote(el, why);
}

/** 等元素位置站稳（历史楼层还在往上加载时，它会被不停顶下去）。
 *  只认这个元素自己的矩形：整条聊天渲染完太慢，蹲那一层就够。 */
export async function waitElSettled(el, maxMs = 1600) {
    if (!el || !el.isConnected) return;
    const t0 = Date.now();
    let last = null;
    let same = 0;
    while (Date.now() - t0 < maxMs) {
        const r = el.getBoundingClientRect();
        const sig = Math.round(r.top) + '|' + Math.round(r.height);
        if (sig === last) {
            same++;
            if (same >= 2) return;      // 连续两次没动 = 站稳了
        } else {
            same = 0;
            last = sig;
        }
        await sleep(90);
    }
}

/** 在一层楼**渲染后**的内容里找那段文字。找不到就如实说为什么。 */
export function locateInFloor(mesEl, { line, hl, before = '', after = '', revealed = false }) {
    const mesid = Number(mesEl.getAttribute('mesid'));
    const c = tavernCtx();
    const raw = Array.isArray(c?.chat) ? String((c.chat[mesid] || {}).mes || '') : '';
    const rawLines = raw.split('\n');

    const clean = (t) => String(t || '').replace(/[*_~`>#]/g, ' ').replace(/\s+/g, ' ').trim();
    const prefixes = (ln) => {
        const s = clean(ln);
        const out = [s];
        if (s.length > 24) out.push(s.slice(0, 24));
        if (s.length > 14) out.push(s.slice(0, 14));
        return out.filter((x) => x.length >= 2);
    };

    const index = floorTextIndex(mesEl);
    // 文字还没填进来（刚插入的楼层）：不算"找不到"，让调用方再等等
    if (index.text.length < 4) return { hit: null, why: '', ready: false };

    const tryNeedles = (needles) => {
        for (const needle of needles) {
            const compact = needle.replace(/\s+/g, '');
            if (compact.length < 2) continue;
            const spots = matchSpots(index, compact);
            if (!spots.length) continue;
            // 挑哪一处：不数序号，看**前后文**——和浏览器 `#:~:text=prefix-,start,-suffix`
            // 一个道理（也是 W3C 标注模型 TextQuoteSelector 的做法）。
            // 一条线索都没给的时候取最前面那处，并如实说明。
            let pick = 0;
            let byContext = false;
            if (spots.length > 1 && (before || after)) {
                let best = 0;
                for (let i = 0; i < spots.length; i++) {
                    const range = spotSquashRange(index, spots[i]);
                    let score = 0;
                    if (before && contextBefore(index, range, before)) score += 2;
                    if (after && contextAfter(index, range, after)) score += 2;
                    if (score > best) { best = score; pick = i; }
                }
                byContext = best > 0;
            }
            const at = spots[pick];
            const span = wrapIndexRange(mesEl, index, at.at, at.len);
            if (span.length) {
                return { spans: span, needle: compact, count: spots.length, index: pick + 1, byContext };
            }
        }
        return null;
    };

    // ① 关键词优先：用户点的那个词，通常就是他要看的地方
    if (hl) {
        const r = tryNeedles(prefixes(hl));
        if (r) return { hit: r.spans, why: '', ready: true, count: r.count, index: r.index, byContext: r.byContext, needle: r.needle };
    }
    // ② 指定行
    if (line > 0 && rawLines[line - 1] != null) {
        const r = tryNeedles(prefixes(rawLines[line - 1]));
        if (r) return { hit: r.spans, why: '', ready: true, count: r.count, index: r.index, byContext: r.byContext, needle: r.needle };
    }
    // ③ 这一行在渲染里没有（标记行 / 空行 / 被吞掉）：顺延到最近的、看得见的一行。
    //    这一步是关键——否则用户点"第 76 行"，看到的和第 1 颗"整层"芯片一模一样。
    //    先往后找：像 `<content>` 这种标记，正文就挂在它下面；往后找不到才回头找。
    if (line > 0) {
        const dirs = [1, -1];
        for (const dir of dirs) {
            for (let d = 1; d <= 12; d++) {
                const cand = line + dir * d;
                if (cand < 1 || cand > rawLines.length) continue;
                const text = clean(rawLines[cand - 1]);
                if (text.length < 6) continue;          // 空行/短标记，不值得落
                const r = tryNeedles(prefixes(rawLines[cand - 1]));
                if (!r) continue;
                const kind = describeUnlocatableLine(rawLines[line - 1]);
                return {
                    hit: r.spans,
                    why: '',
                    ready: true,
                    count: r.count,
                    index: r.index,
                    byContext: r.byContext,
                    needle: r.needle,
                    note: kind + '，已顺延到第 ' + cand + ' 行',
                };
            }
        }
    }
    // ④ 目标文字在**折叠块 / 隐藏区**里：告诉调用方把折叠展开再试一次
    //    （用户点的就是那一段，只画整层方框等于没回答他）。
    if (!revealed && (line > 0 || hl)) {
        const hidden = findHiddenNeedle(mesEl, line > 0 ? rawLines[line - 1] : '', hl);
        if (hidden) return { hit: null, why: '', ready: false, reveal: hidden };
    }
    // 什么也没匹配上：可能是正则把这段重写了（甚至整层换成了面板/iframe）
    const hasPanel = /<(div|details|iframe|table|blockquote)[\s>]/i.test(mesEl.innerHTML || '');
    return {
        hit: null,
        ready: true,
        why: hasPanel
            ? '此楼层经正则或其他扩展重排，无法匹配原文，只能定位到楼层。'
            : '界面中找不到此段文字（可能已隐藏或改写），只能定位到楼层。',
    };
}

/**
 * 目标文字只在看不见的地方有 —— 返回一个**能救回来**的位置（祖先里有折叠着的 details）。
 * 为什么挑：同一段话在隐藏区里可能有好几份（比如被折叠的思考区 + 一段隐藏的原样 HTML），
 * 拿到救不回来的那份，展开也无从下手，用户就只剩一个整层方框。
 */
export function findHiddenNeedle(mesEl, lineText, hl) {
    const loose = floorTextIndex(mesEl, true);
    if (!loose.text) return null;
    const clean = (t) => String(t || '').replace(/[*_~`>#]/g, ' ').replace(/\s+/g, ' ').trim();
    const cands = [];
    if (hl) cands.push(clean(hl));
    if (lineText) {
        const s = clean(lineText);
        cands.push(s);
        if (s.length > 16) cands.push(s.slice(0, 16));
    }
    let sawHiddenSource = false;
    for (const cand of cands) {
        const compact = String(cand || '').replace(/\s+/g, '');
        // 两个字也要能找到：整段折在"思考"里的时候，长度门槛会把折叠永远挡住，
        // 用户点了什么也看不见（实测：可见 2786 字、实际 10 万字，「跳帧」只在折叠里）。
        if (squashText(compact).length < 2) continue;
        for (const sp of matchSpots(loose, compact).slice(0, 40)) {
            const ref = loose.refs[sp.at];
            const p = ref && ref.node.parentElement;
            if (!p) continue;
            if (isRendered(p)) continue;            // 看得见的走正常定位，不在这里
            if (hasClosedFold(p)) return { node: ref.node, reason: '' };
            // 其余隐藏位置（被做成面板的原始 HTML 源码之类）点开关也显示不出来，
            // 只能承认这一行在界面上没有对应文字。
            sawHiddenSource = true;
        }
    }
    return sawHiddenSource ? { node: null, reason: 'source' } : null;
}

/** 这个节点上面有没有"折叠着的" details（有才值得展开）。 */
export function hasClosedFold(node) {
    let el = node;
    while (el && el !== document.body) {
        if (el.tagName === 'DETAILS' && !el.open) return true;
        el = el.parentElement;
    }
    return false;
}

/** 这一行为什么落不下去：空行 / 标记行 / 隐藏内容 —— 用来给用户一句实话。 */
export function describeUnlocatableLine(rawLine) {
    const s = String(rawLine || '').trim();
    if (!s) return '这是空行，渲染后没有对应文字。';
    if (/^<\/?[a-zA-Z][^>]*>$/.test(s) || /^<!--/.test(s)) return '这一行是标记（' + s.slice(0, 18) + '），渲染后不显示';
    if (/^<\/?[a-zA-Z]/.test(s)) return '此行以标记开头，无法匹配渲染结果';
    return '渲染结果中找不到此行原文';
}

/**
 * 整层的文字索引：把这一层所有文字节点拼成一条"去掉空白"的长串，
 * 并记下每个字符来自哪个节点、哪个下标。
 *
 * 为什么要拼整层：正则渲染之后，一句原文常被拆进好几个 span/div，
 * 只在单个文字节点里找就永远找不着（实测：能搜到短词、搜不到整句）。
 */
export function floorTextIndex(root, loose = false) {
    const chars = [];
    const refs = [];        // refs[i] = { node, offset }
    let walker = null;
    try {
        walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                const p = node.parentElement;
                if (!p) return NodeFilter.FILTER_REJECT;
                const tag = p.tagName;
                if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
                if (p.classList && (p.classList.contains('ofai-jump-note') || p.classList.contains('ofai-jump-hit'))) {
                    return NodeFilter.FILTER_REJECT;
                }
                // **只认看得见的文字**：隐藏节点、折叠的 details、display:none 里也有文字，
                // 在那儿画荧光笔等于没画 —— 用户看到的还是一整层方框。
                // loose 模式反过来：专门去这些地方找，用来判断"要不要把折叠展开"。
                if (!loose && !isRendered(p)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });
    } catch { return { text: '', refs, squash: { text: '', pos: [] }, sPos: [] }; }
    let node = walker.nextNode();
    while (node) {
        const val = node.nodeValue || '';
        for (let i = 0; i < val.length; i++) {
            const ch = val[i];
            if (/[\s\u00a0\u3000]/.test(ch)) continue;
            chars.push(ch);
            refs.push({ node, offset: i });
        }
        node = walker.nextNode();
    }
    const text = chars.join('');
    // 第二条索引：去掉标点。模型抄引文时常把引号、省略号换成别的写法，
    // 照字面找就找不到；去掉标点再对一遍，几乎每次都能配上。
    const sq = [];
    const pos = [];         // pos[i] = 这个字在原串里的下标
    const sPos = [];        // sPos[i] = 原串第 i 个字在去标点串里的下标（没有则 -1）
    for (let i = 0; i < text.length; i++) {
        if (PUNCT_RE.test(text[i])) { sPos.push(-1); continue; }
        sPos.push(sq.length);
        pos.push(i);
        sq.push(text[i]);
    }
    return { text, refs, squash: { text: sq.join(''), pos }, sPos };
}

/** 标点表：比对时忽略它们（只影响"找得到/找不到"，不影响画在哪）。 */
export const PUNCT_RE = /[「」『』“”‘’"'`《》〈〉（）()【】\[\]{}、，。！？；：…—–\-~·,\.!\?;:~*_]+/;

/** 把一段字去掉标点空白，用来跟 squash 索引比对。 */
export function squashText(t) {
    return String(t || '').replace(/\s+/g, '').replace(PUNCT_RE, '');
}

/**
 * 这段引文在这一层里出现的所有位置。
 * 先照字面对；对不上再把标点抹掉对一遍（`跳帧：第二天` 与 `【跳帧】第二天` 视为同一处）。
 */
export function matchSpots(index, needle) {
    const out = [];
    if (!needle) return out;
    let from = 0;
    while (out.length < 60) {
        const i = index.text.indexOf(needle, from);
        if (i < 0) break;
        out.push({ at: i, len: needle.length });
        from = i + Math.max(1, needle.length);
    }
    if (out.length) return out;
    const n = squashText(needle);
    if (n.length < 2 || !index.squash || !index.squash.text) return out;
    from = 0;
    while (out.length < 60) {
        const i = index.squash.text.indexOf(n, from);
        if (i < 0) break;
        from = i + n.length;
        const start = index.squash.pos[i];
        const end = index.squash.pos[i + n.length - 1];
        if (start == null || end == null) continue;
        out.push({ at: start, len: end - start + 1 });
    }
    return out;
}

/** 这一处在去标点串里的起止（用来比前后文）。 */
export function spotSquashRange(index, spot) {
    const s = index.sPos ? index.sPos[spot.at] : -1;
    const e = index.sPos ? index.sPos[spot.at + spot.len - 1] : -1;
    if (s == null || e == null || s < 0 || e < 0) return null;
    return { start: s, end: e + 1 };
}

/** 引文前面紧挨着的是不是 `ctx`（只允许空白相隔，容一个字的偏差）。 */
export function contextBefore(index, range, ctx) {
    const want = squashText(ctx);
    if (!want || !range) return false;
    const all = index.squash.text;
    for (let slack = 0; slack <= 2; slack++) {
        const from = range.start - want.length - slack;
        if (from < 0) continue;
        if (all.slice(from, from + want.length) === want) return true;
    }
    return false;
}

/** 引文后面紧挨着的是不是 `ctx`。 */
export function contextAfter(index, range, ctx) {
    const want = squashText(ctx);
    if (!want || !range) return false;
    const all = index.squash.text;
    for (let slack = 0; slack <= 2; slack++) {
        const from = range.end + slack;
        if (from + want.length > all.length) continue;
        if (all.slice(from, from + want.length) === want) return true;
    }
    return false;
}

/** 把这一层里遮住目标文字的折叠块展开（只动细节，不改正文）。 */
export function openFoldsAround(node) {
    let el = node && node.parentElement;
    let opened = false;
    while (el && el !== document.body) {
        if (el.tagName === 'DETAILS' && !el.open) { el.open = true; opened = true; }
        el = el.parentElement;
    }
    return opened;
}

/** 这个元素现在是否真的画在屏幕上（隐藏/折叠的不算）。 */
export function isRendered(el) {
    try {
        if (!el || !el.isConnected) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        if (el.closest('details:not([open])')) return false;
        return el.getClientRects().length > 0;
    } catch {
        return true;
    }
}

/** 把索引区间 [at, at+len) 落成若干个 span（可能横跨多个文字节点）。 */
export function wrapIndexRange(root, index, at, len) {
    const segs = [];
    let i = at;
    while (i < at + len) {
        const ref = index.refs[i];
        if (!ref) break;
        const node = ref.node;
        let j = i;
        while (j < at + len && index.refs[j].node === node) j++;
        segs.push({ node, start: index.refs[i].offset, end: index.refs[j - 1].offset + 1 });
        i = j;
    }
    const spans = [];
    // 从后往前包：包前面的节点不会动后面的下标，同一个节点里的多段才安全
    for (let k = segs.length - 1; k >= 0; k--) {
        const span = wrapRange(segs[k].node, segs[k].start, segs[k].end);
        if (span) spans.unshift(span);
    }
    return spans;
}

export function wrapRange(node, start, end) {
    try {
        const r = document.createRange();
        r.setStart(node, start);
        r.setEnd(node, end);
        const span = document.createElement('span');
        span.className = 'ofai-jump-hit';
        r.surroundContents(span);
        return span;
    } catch {
        return null;
    }
}

/** 命中片段：荧光笔，几秒后自己消失（span 拆回纯文字，不留痕）。
 *  同一时刻只留一处标记：连着跳两次时旧标记必须收掉，
 *  否则屏幕上同时亮两处，分不清哪处是这次的落点。 */
export let activeHit = null;
export let activeNote = null;

export function unwrapSpan(span) {
    try {
        if (!span || !span.parentNode) return;
        const parent = span.parentNode;
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        parent.removeChild(span);
        if (parent.normalize) parent.normalize();
    } catch { /* ignore */ }
}

export function clearJumpMarks() {
    if (activeHit) {
        const list = Array.isArray(activeHit) ? activeHit : [activeHit];
        list.forEach(unwrapSpan);
        activeHit = null;
    }
    if (activeNote) { try { activeNote.remove(); } catch { /* ignore */ } activeNote = null; }
}

export async function paintHit(spans) {
    const list = (Array.isArray(spans) ? spans : [spans]).filter((s) => s && s.isConnected);
    if (!list.length) return;
    activeHit = list;
    const kill = () => {
        if (activeHit === list) activeHit = null;
        list.forEach(unwrapSpan);
    };
    const R = await Promise.race([loadRough(), new Promise((r) => setTimeout(() => r(null), 1200))]);
    // 一段话被拆成几个节点时，逐个画；rough-notation 只认单行内联元素
    const anns = [];
    if (R && typeof R.annotate === 'function') {
        for (const span of list) {
            try {
                const ann = R.annotate(span, {
                    type: 'highlight',
                    color: currentAccent(0.35),
                    animate: !reducedMotion(),
                    animationDuration: 380,
                });
                ann.show();
                anns.push(ann);
            } catch { /* 这个片段退成纯 CSS 底色 */ }
        }
    }
    setTimeout(() => {
        anns.forEach((a) => { try { a.remove(); } catch { /* ignore */ } });
        kill();
    }, reducedMotion() ? 2200 : 4200);
}

/** 定位不到行时，在楼层角落里挂一句话说明（几秒后自己消失）。 */
export function floorNote(mesEl, text) {
    try {
        const note = document.createElement('div');
        note.className = 'ofai-jump-note';
        note.textContent = text;
        mesEl.appendChild(note);
        activeNote = note;
        announce(text);
        setTimeout(() => {
            if (activeNote === note) activeNote = null;
            note.remove();
        }, 4200);
    } catch { /* ignore */ }
}

/** 一句临时提示（没有合适的挂点时的兜底）。
 *
 * 为什么要套一层"整屏高的透明层"：手机上酒馆会给 <html> 挂 transform（翻译扩展那套），
 * position:fixed 的包含块于是变成 <html>，而它高度是 0 —— 直接 `bottom:56px` 的话，
 * 元素被顶到 y=-166（实测，整条跑到屏幕外面去了，用户点了楼层链接屏幕上什么都不出现）。
 * 改成"撑满视口高度的透明层 + 底部对齐"，高度用的是 dvh（真实可视高度），不受影响。
 */
export function announcement(text, detail) {
    announce(text);
    try {
        // 所有跳转反馈统一走酒保自己的消息提醒（与遮挡兜底同一个视觉组件），
        // 不再另造一种底部气泡。标题单独一行；说明按传入的语义换行逐行排，
        // 长预设名/句子只在极窄屏才由组件内的 anywhere 兜底，不拼成一大段括号。
        const lines = [String(text == null ? '' : text).trim()];
        for (const line of String(detail == null ? '' : detail).split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed) lines.push(trimmed);
        }
        const kind = /没有|没能|尚未|不是当前|切不到|找不到/.test(lines[0]) ? 'warning' : 'info';
        showOwnReminder(kind, lines.filter(Boolean).join('\n'));
    } catch { /* ignore */ }
}
