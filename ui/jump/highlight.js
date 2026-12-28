// 高亮标注 + 落点徽标 + 通用预览窗
//
// 从 ui/jump.js 整段搬出来的（原样搬运，没有改逻辑）。

import { OFAI } from '../../src/state.js';
import { getCtx } from '../../src/state.js';
import { iconSvg } from '.././icons.js';
import { askConfirm, isMobileLayout, guardPageScroll } from '.././dom.js';
import { copyPlainText } from '.././log.js';

import { installJumpClicks } from './registry.js';
import { landOn, looseFind, sleep, announcement } from './deep.js';

// ── 高亮：手绘标注 + 落点徽标 ──────────────────────────────────────────
//
// 为什么不再用"底色闪一下"：底色跟酒馆主题、深浅色、消息气泡的底色互相打架，
// 快到看不清，慢到像加载失败；而且它只改自身，被跳过去的楼层一多就分不清是哪层。
//
// 现在这一套照着几份规范来：
//   · 落点用 CSS `scroll-margin-block` 让浏览器自己留出边距（CSS Scroll Snap 里定义的
//     scroll-margin/scroll-padding 就是干这个的），比手算 window.scrollY 稳；
//   · 明显位移的滚动要遵从 `prefers-reduced-motion`（WCAG 2.3.3 / 技巧 SCR40）——
//     用户开了"减少动态效果"就直接跳，不做平滑滚动，也不画动画；
//   · 手绘圈/框/荧光笔交给 rough-notation（MIT，10.8KB，自带 roughjs），
//     它的笔触是 SVG，不参与文字排版，删掉不留痕迹；
//   · 跳过去之后用一块 `aria-live="polite"` 报一句"已跳到第 12 楼"，
//     读屏用户不会因为页面自己滚走而失去上下文（WAI-ARIA live regions）。

// ⚠️ rough-notation 在**扩展根目录**的 vendor/ 下，不在 ui/vendor/ 下。
// 原来写的是 '../vendor/…'（从 ui/jump/ 往上只到 ui/，等于 ui/vendor/…），所以每次跳转都 404：
// 手绘圈/框/荧光笔整套静默退化成 CSS 高亮 —— 表现上"还能用"，因此一直没被发现。
// 正确相对路径是 '../../vendor/…'（从 ui/jump/ 往上两级才到扩展根）。
export const VENDOR_URL = new URL('../../vendor/rough-notation.iife.js', import.meta.url).href;
export let roughLoading = null;

export function loadRough() {
    if (globalThis.RoughNotation) return Promise.resolve(globalThis.RoughNotation);
    if (roughLoading) return roughLoading;
    roughLoading = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = VENDOR_URL;
        s.async = true;
        s.onload = () => resolve(globalThis.RoughNotation || null);
        // 拿不到就退成纯 CSS 高亮：功能不能因为一个装饰库没加载上就没了
        s.onerror = () => resolve(null);
        document.head.appendChild(s);
    });
    return roughLoading;
}

export function reducedMotion() {
    try { return !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; }
    catch { return false; }
}

export function shortLabel(el) {
    if (!el) return '这里';
    const t = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '';
    if (t) return String(t).slice(0, 12);
    const own = (el.textContent || '').trim().replace(/\s+/g, ' ');
    if (own) return own.slice(0, 12);
    if (el.id) return '#' + el.id.slice(0, 12);
    return '这里';
}

export function announce(text) {
    try {
        let live = document.getElementById('ofai-jump-live');
        if (!live) {
            live = document.createElement('div');
            live.id = 'ofai-jump-live';
            live.className = 'ofai-sr-only';
            live.setAttribute('aria-live', 'polite');
            live.setAttribute('aria-atomic', 'true');
            document.body.appendChild(live);
        }
        live.textContent = '';
        // 同一句话连着说两遍读屏会跳过第二遍，先清空再写
        setTimeout(() => { live.textContent = text; }, 30);
    } catch { /* 读屏播报失败不影响跳转 */ }
}

/** 把元素滚到眼前：留出上下的呼吸空间，别贴着顶边。 */
export function scrollToEl(el, opts = {}) {
    if (!el) return;
    // scrollIntoView 连文档一起滚 —— 手机上那几十 px 的"整体上移"就是它干的（见 dom.js 的 guardPageScroll）
    guardPageScroll(700);
    const smooth = !reducedMotion() && !opts.instant;
    try {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: smooth ? 'smooth' : 'auto' });
    } catch {
        try { el.scrollIntoView(); } catch { /* 什么都没有就算了 */ }
    }
}

/**
 * 滚到位，并且**滚到真的停住**，同时保留平滑过渡。
 *
 * 两个坑一起踩过：
 *   · 只滚一次 —— 楼层里有 HTML 卡、图片、折叠块，高度会在几百毫秒里继续长，
 *     后面的内容把它顶走，用户看到"点了没跳"（实测被顶到视口下方 4000px）；
 *   · 为了修上面那个改用逐帧"硬对齐" —— 缓动没了，变成咯噔一下定格。
 * 现在：平滑滚一次 → 等它真的停下来（位置连续两次抽样一致）→ 停下来还没对上就补滚一次。
 */
export async function scrollTargetIntoSight(target, block = 'center', maxRounds = 3) {
    if (!target || !target.isConnected) return;
    const vh = window.innerHeight || 800;
    const smooth = !reducedMotion();
    const aligned = () => {
        const r = target.getBoundingClientRect();
        const h = Math.round(r.height);
        const tall = h > vh * 0.6;                        // 比视口还高：只能对齐开头
        return tall ? (r.top >= -8 && r.top <= vh * 0.5) : (r.top >= 0 && r.bottom <= vh + 1);
    };
    for (let round = 0; round < maxRounds; round++) {
        // 每补滚一次都重新钉住页面：滚动是缓动的，文档可能在第 2、3 帧才被顺带带歪
        guardPageScroll(700);
        try {
            target.scrollIntoView({ block, inline: 'nearest', behavior: smooth ? 'smooth' : 'auto' });
        } catch {
            try { target.scrollIntoView(); } catch { /* ignore */ }
        }
        // 等缓动跑完：位置连续两次抽样一致就算停住
        let last = '';
        for (let i = 0; i < 20; i++) {
            await sleep(80);
            const r = target.getBoundingClientRect();
            const sig = Math.round(r.top) + '|' + Math.round(r.height);
            if (sig === last) break;
            last = sig;
        }
        if (aligned()) return;                             // 停下且对上了，收工
        // 停下来又对不上（内容长高了把它顶走）：再补一次平滑滚动
    }
}

export const markTimers = new WeakMap();
export const overlayTimers = new WeakMap();

/** 跳过去之后在落点上画一圈手绘 + 挂一个"第 N 楼"的小牌子，几秒后自己消失。 */
export function highlightEl(el, opts = {}) {
    if (!el) return;
    if (opts.scroll !== false) scrollToEl(el);
    // CSS 兜底：rough-notation 没到位时也看得见落点（也是关掉动画时的唯一表现）
    el.classList.remove('ofai-jump-flash');
    void el.offsetWidth;
    el.classList.add('ofai-jump-flash');
    const prev = markTimers.get(el);
    if (prev) clearTimeout(prev);
    markTimers.set(el, setTimeout(() => el.classList.remove('ofai-jump-flash'), 2600));

    if (opts.label) announce('已跳转到' + opts.label);
    // 楼是一个方块 ⇒ 画方框；界面上的一个控件 ⇒ 圈起来。圈套在长消息上会像手抖画的蛋。
    // overlay === false 什么都不画；overlay === 'bar' 只压一条顶线（超长楼层的用法）。
    if (opts.overlay === false) return;
    paintOverlay(el, opts.label, opts.overlay === 'bar' ? 'bar' : (opts.anchor === 'control' ? 'circle' : 'box'));
}

/** 覆盖层画笔：直接画在落点**里面**的一层上。
 *
 * 为什么不用 position: fixed 盖在屏幕坐标上：酒馆的界面缩放（以及各种 transform）
 * 会让"fixed"变成相对那个被变换的祖先定位 —— 实测圈会画到窗口左下角去。
 * 画在元素自己内部（inset: 0）就没有坐标换算，滚到哪儿它都贴着落点。
 */
export async function paintOverlay(el, label, kind) {
    if (!el || !el.isConnected) return;
    const layer = ensureLayer(el);
    if (!layer) return;
    // 上一次跳转留下的「几秒后收掉」的定时器必须取消，否则它到点会把这一次画的东西一起删掉
    // （连着跳两次时，第二次的顶线/牌子会在旧定时器到点时凭空消失）
    const prevKill = overlayTimers.get(el);
    if (prevKill) clearTimeout(prevKill);
    // 一行比一屏还长的楼层：整块框住看不出来，改成在头顶压一条线 + 牌子，指"从这里开始"
    if (kind === 'bar') {
        let bar = layer.querySelector('.ofai-jn-bar');
        if (!bar) {
            bar = document.createElement('span');
            bar.className = 'ofai-jn-bar';
            layer.appendChild(bar);
        }
        if (label) {
            const badge = layer.querySelector('.ofai-jn-badge') || document.createElement('span');
            badge.className = 'ofai-jn-badge';
            badge.textContent = label;
            if (!badge.isConnected) layer.appendChild(badge);
        }
        const killBar = () => {
            layer.classList.add('ofai-jn-out');
            setTimeout(() => dropLayer(el), 240);
        };
        overlayTimers.set(el, setTimeout(killBar, reducedMotion() ? 1800 : 3400));
        el.addEventListener('click', killBar, { once: true });
        return;
    }
    const R = await Promise.race([loadRough(), new Promise((r) => setTimeout(() => r(null), 1200))]);
    let ann = null;
    if (R && typeof R.annotate === 'function') {
        try {
            ann = R.annotate(layer, {
                type: kind,
                color: currentAccent(),
                strokeWidth: kind === 'circle' ? 1.6 : 1.4,
                padding: 6,
                animate: !reducedMotion(),
                animationDuration: 480,
            });
            ann.show();
        } catch { ann = null; }
    }
    if (label) {
        const badge = layer.querySelector('.ofai-jn-badge') || document.createElement('span');
        badge.className = 'ofai-jn-badge';
        badge.textContent = label;
        if (!badge.isConnected) layer.appendChild(badge);
    }

    const kill = () => {
        try { ann?.hide(); ann?.remove(); } catch { /* 已经清掉了 */ }
        layer.classList.add('ofai-jn-out');
        setTimeout(() => dropLayer(el), 240);
    };
    overlayTimers.set(el, setTimeout(kill, reducedMotion() ? 1800 : 3200));
    el.addEventListener('click', kill, { once: true });
}

/** 在元素内部挂一层"只用来画"的覆盖层（定位祖先临时补上，撤的时候还原）。 */
export function ensureLayer(el) {
    let layer = el.querySelector(':scope > .ofai-jn-layer');
    if (layer) {
        layer.classList.remove('ofai-jn-out');
        return layer;
    }
    const pos = getComputedStyle(el).position;
    if (pos === 'static') {
        el.dataset.ofaiJnPos = 'static';
        el.style.position = 'relative';
    }
    layer = document.createElement('span');
    layer.className = 'ofai-jn-layer';
    el.appendChild(layer);
    void layer.offsetWidth;   // 先落定布局，再让库去量（量到 0 就会画成默认小方块）
    return layer;
}

export function dropLayer(el) {
    try {
        el.querySelectorAll(':scope > .ofai-jn-layer').forEach((e) => e.remove());
        if (el.dataset.ofaiJnPos === 'static') {
            el.style.position = '';
            delete el.dataset.ofaiJnPos;
        }
    } catch { /* ignore */ }
}

/** 取主题的主色当笔触颜色：深浅色下都要看得见。
 *
 * alpha 很关键：圈/框要实色（看得见线条），荧光笔必须半透明 ——
 * rough-notation 的 highlight 是用这个颜色**填满**的，给实色就成了一块不透明蓝条（实测过）。
 */
export function currentAccent(alpha = 1) {
    let base = '';
    try {
        const cs = getComputedStyle(document.documentElement);
        base = cs.getPropertyValue('--SmartThemeQuoteColor').trim()
            || cs.getPropertyValue('--accent').trim()
            || cs.getPropertyValue('--ofai-accent').trim();
    } catch { /* 读不到就用固定色 */ }
    if (!base) base = document.body.classList.contains('dark') ? '#7cc4ff' : '#2f6df6';
    return withAlpha(base, alpha);
}

/** #rgb / #rrggbb / rgb()/rgba() → rgba(...)；认不出来的原样返回。 */
export function withAlpha(color, alpha) {
    const v = String(color || '').trim();
    if (alpha >= 1) return v;
    let r = 0; let g = 0; let b = 0;
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
    if (hex) {
        const h = hex[1];
        if (h.length === 3) {
            r = parseInt(h[0] + h[0], 16); g = parseInt(h[1] + h[1], 16); b = parseInt(h[2] + h[2], 16);
        } else {
            r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16);
        }
        return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
    }
    const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(v);
    if (rgb) return 'rgba(' + rgb[1] + ',' + rgb[2] + ',' + rgb[3] + ',' + alpha + ')';
    // 变量里可能是 var(...) 或 color-mix(...)：交给浏览器算一个等效的半透明色
    try {
        const probe = document.createElement('span');
        probe.style.color = v;
        probe.style.display = 'none';
        document.body.appendChild(probe);
        const resolved = getComputedStyle(probe).color;
        probe.remove();
        const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(resolved);
        if (m) return 'rgba(' + m[1] + ',' + m[2] + ',' + m[3] + ',' + alpha + ')';
    } catch { /* 算不出来就用默认色 */ }
    return alpha < 0.6
        ? (document.body.classList.contains('dark') ? 'rgba(124,196,255,0.3)' : 'rgba(47,109,246,0.22)')
        : (document.body.classList.contains('dark') ? '#7cc4ff' : '#2f6df6');
}

/**
 * 酒保自己的设置面板：打开**并滚到那一节**。
 *
 * 以前只调 showSettings()，于是正文里不管点哪条设置链接，看到的都是面板默认页
 * （用户反馈：「跳转还是有问题，点开之后依然是默认界面」）。现在交给
 * settings.js 的 openSettingsAt()：它认得分类 id、分类名、节标题、行标签，还会用
 * hl 当兜底线索。section 里的中文/英文混写都能对上（去掉空格和标点再比）。
 */
export async function jumpToSettings(it) {
    const rest = String(it.path || '').split('/').slice(1).join('/');
    const sec = decodeURIComponent(rest || '').trim();
    const S = await import('../settings.js');
    let ok = false;
    try {
        if (typeof S.openSettingsAt === 'function') ok = await S.openSettingsAt({ section: sec, hl: it.hl || '' });
        else await S.showSettings();
    } catch {
        try { await S.showSettings(); } catch { /* 打不开就算了，别把点击变成异常 */ }
    }
    // 兜底：老版本没有 openSettingsAt 时，至少按老选择器找一遍
    if (!ok && sec) {
        await new Promise((r) => setTimeout(r, 120));
        const cand = [
            '#ofai-set-' + sec,
            '[data-ofai-section="' + sec + '"]',
            '#ofai-settings-modal [data-ofai-sec="' + sec + '"]',
        ];
        for (const sel of cand) {
            const el = document.querySelector(sel);
            if (el) { highlightEl(el, { label: shortLabel(el) }); return true; }
        }
    }
    // openSettingsAt 只负责"打开并滚到那一节"，不回话的情况下界面上什么都没有亮：
    // 用户看到的还是"点了没用"。补一记高亮，让落点自己说话。
    if (sec) {
        // 面板内容是异步铺开的：立刻去找只会找到空壳（实测要等一拍）
        await new Promise((r) => setTimeout(r, 180));
        const modal = document.getElementById('ofai-settings-modal');
        const hit = modal ? (looseFind(modal, sec) || null) : null;
        if (hit) landOn(hit, sec.slice(0, 12));
        // 连节点都对不上时（分类名和正文标题不是一个词），至少给一句话，
        // 别让用户盯着同一个面板猜"到底跳没跳"
        else announcement('已打开设置', '定位到「' + sec.slice(0, 12) + '」');
    }
    return true;
}

/** 世界书条目：把酒馆自己的世界书面板打开、把这本书选上（条目行异步渲染，不一层层点）。 */
export async function openWorldbookInTavern(path) {
    const parts = String(path || '').split('/');
    const book = decodeURIComponent(parts[1] || '');
    if (!book) return false;
    const icon = document.querySelector('#WIDrawerIcon');
    if (!icon) return false;
    const panel = document.querySelector('#WorldInfo');
    if (panel && !panel.className.includes('open')) icon.click();
    await new Promise((r) => setTimeout(r, 400));
    const sel = document.querySelector('#world_info');
    const $ = globalThis.jQuery || globalThis.$;
    if (sel && typeof $ === 'function') {
        const opt = [...sel.options].find((o) => (o.textContent || '').trim() === book);
        if (!opt) return false;
        $('#world_info').val(opt.value).trigger('change');
        await new Promise((r) => setTimeout(r, 300));
        return true;
    }
    return false;
}

/** 每种 path 都能给一颗"回原生界面"的按钮；给不出来就不给。 */
export function nativeFor(path) {
    const top = String(path || '').split('/')[0].toLowerCase();
    if (top === 'worldbooks') return { label: '在酒馆打开世界书', run: () => openWorldbookInTavern(path) };
    if (top === 'ws' || top === 'files') {
        return { label: '在文件预览中打开', run: async () => { const m = await import('../file-preview.js'); await m.openFilePreview(path); } };
    }
    return null;
}

// ── 通用预览窗（什么都兜得住） ──────────────────────────────────────────

export let modalEl = null;

export function ensureModal() {
    if (modalEl && modalEl.isConnected) return modalEl;
    // 用 <dialog> + showModal()，跟酒馆自己的弹窗（public/scripts/popup.js 里的 this.dlg.showModal()）同一套机制：
    // 窗口进 top layer、页面其余部分变 inert，浏览器的 Ctrl+F 就只搜得到窗口里的文字（实测：
    // <dialog> 打开时找不到背景文字；换成普通 div 覆盖层又能找到）。不用自己写查找框，也不动背景样式。
    modalEl = document.createElement('dialog');
    modalEl.className = 'ofai-jump-modal';
    modalEl.innerHTML =
        '<div class="ofai-jump-panel" role="document" tabindex="-1">'
        + '<div class="ofai-jump-head">'
        + '<span class="ofai-jump-title"></span>'
        + '<span class="ofai-jump-sub"></span>'
        + '<span class="ofai-jump-count"></span>'
        + '<button type="button" class="ofai-jump-close" title="关闭">✕</button>'
        + '</div>'
        + '<div class="ofai-jump-body"></div>'
        + '<div class="ofai-jump-foot"></div>'
        + '</div>';
    document.body.appendChild(modalEl);
    modalEl.addEventListener('click', (ev) => {
        if (ev.target === modalEl || ev.target.closest('.ofai-jump-close')) closeJumpPreview();
    });
    // Esc：浏览器会先发 cancel，拦下来走自己的收尾（关窗、摘掉节点、焦点还回去）
    modalEl.addEventListener('cancel', (ev) => { ev.preventDefault(); closeJumpPreview(); });
    return modalEl;
}

export function closeJumpPreview() {
    const el = modalEl;
    modalEl = null;
    if (el) {
        try { if (el.open) el.close(); } catch { /* 不是模态状态就只摘节点 */ }
        if (el.isConnected) el.remove();
    }
}

/** 把任意 path 读成文本，逐行渲染，滚到指定行并高亮。 */
export async function openJumpPreview(it) {
    const spec = it || {};
    const path = spec.path;
    if (!path) return false;
    const L = await import('../../src/library.js');
    let text = '';
    let nice = '';
    try { nice = await L.visibleLabelForPath(path); } catch { nice = ''; }
    const topKind = String(path).split('/')[0].toLowerCase();
    if (topKind === 'ui') {
        const sel = path.slice(3);
        text = '当前页面找不到此控件：' + sel + '\\n\\n控件可能不在当前页面，或已被隐藏。'
            + '（此处使用 CSS 选择器：ui/ 后面接控件选择器）';
    } else try {
        const raw = await L.libraryRead(path, {});
        const obj = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
        if (obj && typeof obj === 'object' && typeof obj.content === 'string') text = obj.content;
        else if (typeof raw === 'string') text = raw;
        else text = JSON.stringify(raw, null, 2);
    } catch (e) {
        text = '无法读取此位置：' + ((e && e.message) || e);
    }

    const modal = ensureModal();
    const titleEl = modal.querySelector('.ofai-jump-title');
    const subEl = modal.querySelector('.ofai-jump-sub');
    const body = modal.querySelector('.ofai-jump-body');
    const foot = modal.querySelector('.ofai-jump-foot');
    // 标题里显示**能看的路径**：库里拼路径用的是 encodeURIComponent，原名带空格的书会显示成
    // `战争进行曲%20(默认-全开)`，用户会以为是自己点错或者解析坏了。读文件仍然用原始 path。
    let shownPath = path;
    try {
        const { readablePath } = await import('../mention.js');
        shownPath = readablePath(path) || path;
    } catch { /* 拿不到就原样显示 */ }
    titleEl.textContent = nice || shownPath;
    subEl.textContent = shownPath + (spec.line ? ' · 第 ' + spec.line + ' 行' : '');
    body.textContent = '';
    foot.textContent = '';

    // 底栏：上/下一处 · 回原生界面 · 复制路径。跳不动的时候，用户至少拿得到路径去别处找。
    const navPrev = document.createElement('button');
    navPrev.type = 'button';
    navPrev.className = 'ofai-jump-btn ofai-jump-nav';
    navPrev.textContent = '上一处';
    navPrev.addEventListener('click', () => navJump(-1));
    const navNext = document.createElement('button');
    navNext.type = 'button';
    navNext.className = 'ofai-jump-btn ofai-jump-nav';
    navNext.textContent = '下一处';
    navNext.addEventListener('click', () => navJump(1));
    foot.append(navPrev, navNext);

    const nat = nativeFor(path);
    if (nat) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ofai-jump-btn';
        b.textContent = nat.label;
        b.addEventListener('click', () => {
            closeJumpPreview();
            Promise.resolve(nat.run()).catch(() => { /* 原生界面打不开就留在原地 */ });
        });
        foot.appendChild(b);
    }
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'ofai-jump-btn';
    copy.textContent = '复制路径';
    copy.addEventListener('click', () => {
        const text = path + (spec.line ? '#L' + spec.line : '');
        // 以前只走 navigator.clipboard —— 酒馆多半跑在 http://内网IP，那不是安全上下文，
        // clipboard 直接是 undefined；`?.` 把异常吞掉了，按钮照样显示"已复制"，
        // 其实什么都没复制。手机上（尤其这样）等于骗人，所以走统一的那套：先标准 API，再 execCommand。
        copy.textContent = copyPlainText(text) ? '已复制' : '复制失败';
        setTimeout(() => { copy.textContent = '复制路径'; }, 1200);
    });
    foot.appendChild(copy);
    foot.style.display = 'flex';

    const allLines = String(text || '').split('\n');
    // 一个 ofai/settings 就有 5500 行 —— 全铺成 DOM 会把整页节点数翻一倍，
    // 滚动帧率掉到 40 以下（实测）。超长的只铺一段，页头页尾各留一句"还有多少行"。
    const MAX_LINES = 800;
    let startIdx = 0;
    let shown = allLines;
    if (allLines.length > MAX_LINES) {
        const want = spec.line ? Number(spec.line) - 1 : 0;
        if (Number.isFinite(want) && want > 0) {
            startIdx = Math.max(0, Math.min(want - 200, allLines.length - MAX_LINES));
        }
        shown = allLines.slice(startIdx, startIdx + MAX_LINES);
    }
    const frag = document.createDocumentFragment();
    const rows = [];
    const capped = allLines.length > MAX_LINES;
    const moreRow = (n, where) => {
        const r = document.createElement('div');
        r.className = 'ofai-jump-more';
        r.textContent = where + '还有 ' + n + ' 行未显示（点击「复制路径」，或在编辑器中查看全文）';
        return r;
    };
    if (startIdx > 0) frag.appendChild(moreRow(startIdx, '前面'));
    shown.forEach((ln, i) => {
        const row = document.createElement('div');
        row.className = 'ofai-jump-line';
        const lineNo = startIdx + i + 1;
        row.dataset.line = String(lineNo);
        const no = document.createElement('span');
        no.className = 'ofai-jump-ln';
        no.textContent = String(lineNo);
        const body2 = document.createElement('span');
        body2.className = 'ofai-jump-lt';
        body2.textContent = ln || ' ';
        row.append(no, body2);
        if (spec.hl && ln.includes(spec.hl)) row.classList.add('ofai-jump-hit');
        rows.push(row);
        frag.appendChild(row);
    });
    const rest = allLines.length - (startIdx + shown.length);
    if (rest > 0) {
        const tail = moreRow(rest, '后面');
        // 关键词只在铺开的这一段里找过 —— 明说，别让人以为全文就这几处
        if (spec.hl) tail.textContent += '；仅在已显示的内容中查找';
        frag.appendChild(tail);
    }
    body.appendChild(frag);
    // 行太多的时候不再逐行压暗：几千个层叠上下文本身就在拖帧
    body.classList.toggle('ofai-jump-long', capped);
    modal.classList.add('open');
    // showModal()：进 top layer。窗口开着时页面其余部分对页内查找不可见，Ctrl+F 只搜窗口里这段文字
    // （和酒馆自带弹窗一致，见 ensureModal 的说明）。
    try { if (!modal.open) modal.showModal(); } catch { /* 已经在模态状态就继续用 */ }
    body.scrollTop = 0;

    // 「按行跳」的落点顺序：先看指定的那一行，再顺着关键词命中的行往下走。
    // 只有一处命中时不给用户摆一排没用的按钮。
    const stops = [];
    const targetLine = spec.line ? body.querySelector('.ofai-jump-line[data-line="' + spec.line + '"]') : null;
    if (targetLine) stops.push(targetLine);
    if (spec.hl) {
        const hits = rows.filter((r) => r.classList.contains('ofai-jump-hit'));
        hits.slice(0, 60).forEach((r) => { if (r !== targetLine) stops.push(r); });
    }
    if (!stops.length && rows.length) stops.push(rows[0]);

    let at = 0;
    const counter = modal.querySelector('.ofai-jump-count');
    const goTo = (idx, opts = {}) => {
        if (!stops.length) return;
        at = (idx + stops.length) % stops.length;
        const row = stops[at];
        rows.forEach((r) => r.classList.remove('ofai-jump-target'));
        row.classList.add('ofai-jump-target');
        body.classList.add('ofai-has-target');
        row.scrollIntoView({ block: 'center', behavior: reducedMotion() || opts.instant ? 'auto' : 'smooth' });
        markRow(row);
        if (counter) counter.textContent = stops.length > 1 ? (at + 1) + ' / ' + stops.length : '第 ' + row.dataset.line + ' 行';
        body.dataset.at = String(at);
    };

    if (counter) {
        const hitN = rows.filter((r) => r.classList.contains('ofai-jump-hit')).length;
        counter.textContent = targetLine
            ? (stops.length > 1 ? '1 / ' + stops.length : '第 ' + targetLine.dataset.line + ' 行')
            : (hitN ? '找到 ' + hitN + ' 处' : '共 ' + rows.length + ' 行');
    }
    goTo(0, { instant: true });

    // 键盘：↑/↓ 或 n/p 在落点之间走，Esc 关窗。不抢输入框的键（预览窗里没有输入框）。
    if (!modal.dataset.ofaiKeys) {
        modal.dataset.ofaiKeys = '1';
        modal.addEventListener('keydown', (ev) => {
            const key = ev.key;
            if (key === 'Escape') { closeJumpPreview(); return; }
            if (key === 'ArrowDown' || key === 'j' || key === 'n') { ev.preventDefault(); navJump(1); }
            else if (key === 'ArrowUp' || key === 'k' || key === 'p') { ev.preventDefault(); navJump(-1); }
        });
    }
    navHandler = (d) => goTo(at + d);
    try { modal.querySelector('.ofai-jump-panel').focus({ preventScroll: true }); } catch { /* 焦点给不上不影响看 */ }
    announce(nice || path);
    return true;
}

export let navHandler = null;

export function navJump(d) {
    try { navHandler?.(d); } catch { /* 没有落点序列就算了 */ }
}

/** 在预览窗里的某一行上画一道手绘下划线：行内一层，跟着行一起滚。
 *
 * 为什么不是 highlight（荧光笔）：它在这个库里是**填满**一块区域，
 * 一整行被涂成一条实色带子，读字反而费劲（实测过一版，像被选中）。
 * 下划线只在行脚下加一道手抖的线，跟旁边那条竖脊配合，够醒目也不挡字。
 */
export async function markRow(row) {
    if (!row || !row.isConnected) return;
    const R = await loadRough();
    if (!R || typeof R.annotate !== 'function') return;
    row.querySelectorAll(':scope > .ofai-jn-row').forEach((e) => e.remove());
    const pad = document.createElement('span');
    pad.className = 'ofai-jn-row';
    row.appendChild(pad);
    void pad.offsetWidth;
    try {
        const ann = R.annotate(pad, {
            type: 'underline',
            color: currentAccent(),
            strokeWidth: 1.6,
            padding: 1,
            animate: !reducedMotion(),
            animationDuration: 420,
        });
        ann.show();
        setTimeout(() => {
            try { ann.hide(); ann.remove(); } catch { /* ignore */ }
            pad.remove();
        }, 2600);
    } catch { pad.remove(); }
}

/** 给任意元素挂上"点了就跳过去"的能力（改动卡片标签、折叠行标题都用它）。 */
export function attachJump(el, path, opts = {}) {
    if (!el || !path) return;
    el.setAttribute('data-ofai-jump', String(path));
    if (opts.line) el.setAttribute('data-ofai-jump-line', String(opts.line));
    el.classList.add('ofai-jump-src');
    el.style.cursor = 'pointer';
    installJumpClicks();
}
