import { $ } from './dom.js';
import { toggleSidebar } from './sidebar.js';
import { mountInputShield } from './shield.js';
import { noteUserActivity } from '../src/state.js';

function viewBox() {
    const vv = window.visualViewport;
    if (vv && vv.width && vv.height) {
        return { w: vv.width, h: vv.height, ox: vv.offsetLeft || 0, oy: vv.offsetTop || 0 };
    }
    return { w: window.innerWidth, h: window.innerHeight, ox: 0, oy: 0 };
}

function eventPoint(e) {
    if (e.touches && e.touches[0]) return { x: e.touches[0].clientX, y: e.touches[0].clientY };
    if (e.changedTouches && e.changedTouches[0]) {
        return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY };
    }
    return { x: e.clientX, y: e.clientY };
}

export function createFloatingBtn() {
    if ($('ofai-float-btn')) return;
    const btn = document.createElement('div');
    btn.id = 'ofai-float-btn';
    btn.title = '酒保 (拖动移动，点击开关侧栏)';
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;
    btn.innerHTML = 'AI';

    const savedPos = localStorage.getItem('ofai_btn_pos_v2') || localStorage.getItem('ofai_btn_pos');
    if (savedPos) {
        try {
            const pos = JSON.parse(savedPos);
            btn.style.left = pos.left + 'px';
            btn.style.top = pos.top + 'px';
            btn.style.bottom = 'auto';
            btn.style.right = 'auto';
        } catch {
            /* ignore */
        }
    }

    let isDragging = false;
    let hasMoved = false;
    let suppressClick = false;
    let startX = 0;
    let startY = 0;
    let initX = 0;
    let initY = 0;
    let pointerId = null;
    // 拖拽期间的新坐标只更新到这两个变量，再由 rAF 统一写一次 transform。
    // 实测（用户 12,958 秒的 trace，拖拽只占 6.54 秒）：
    //   · 旧写法每次事件都写 left/top/bottom/right → 拖拽期间 **571 次/秒**样式重算、
    //     18.8 次/秒 Commit（合计 1,999ms），6.5 秒里制造了全部掉帧的 56%；
    //   · 球自己那棵子树只有 18 个元素（中位 0.02ms），代价全在"每写一次布局属性就重走
    //     一遍 Layerize/Commit 管线"——页面 111k 个节点，重的是这个。
    // 改成：移动期间一个布局属性都不写，只改 transform（合成层内平移，不进 layout），
    // 而且一帧最多写一次；松手时把最终位置落成 left/top 并清掉 transform。
    let pendingX = 0;
    let pendingY = 0;
    let rafId = 0;
    // 视口尺寸只在按下时量一次：visualViewport 的宽高/偏移是**布局相关**的值，
    // 每次 pointermove 都读一遍等于每帧强制算一次样式（111k 节点的页面上这就是那点"轻微掉帧"）。
    // 拖拽期间视口不会变；真变了（转屏、软键盘）由下面 onViewport 清掉缓存重取。
    let boxCache = null;

    function flushDrag() {
        rafId = 0;
        if (!isDragging) return;
        btn.style.transform = 'translate3d(' + (pendingX - initX).toFixed(2) + 'px,' + (pendingY - initY).toFixed(2) + 'px,0)';
    }

    function scheduleDrag() {
        if (rafId) return;
        rafId = requestAnimationFrame(flushDrag);
    }

    function clampBtn() {
        // 只夹视口边界：球不能被任何操作（开合侧栏、切换主题、重渲染）挪动 ——
        // 位置只由用户拖动决定。唯一例外是它自己跑出视口（窗口变小/手机键盘弹出），
        // 那时候必须拉回来，否则就再也点不到了。
        const r = btn.getBoundingClientRect();
        const box = viewBox();
        const maxLeft = box.ox + box.w - 48;
        const maxTop = box.oy + box.h - 48;
        if (r.left >= box.ox - 0.5 && r.top >= box.oy - 0.5 && r.left <= maxLeft + 0.5 && r.top <= maxTop + 0.5) return;
        const nx = Math.max(box.ox, Math.min(r.left, maxLeft));
        const ny = Math.max(box.oy, Math.min(r.top, maxTop));
        btn.style.left = nx + 'px';
        btn.style.top = ny + 'px';
        btn.style.bottom = 'auto';
        btn.style.right = 'auto';
    }

    function dragTo(x, y) {
        const dx = x - startX;
        const dy = y - startY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) hasMoved = true;
        if (!hasMoved) return;
        if (!boxCache) {
            // 第一次真正拖动才算几何：pointerdown 时算，等于给每一次"点击"白送一次同步布局。
            const r = btn.getBoundingClientRect();
            initX = r.left;
            initY = r.top;
            boxCache = viewBox();
        }
        const box = boxCache;
        // 只受视口边界约束：允许把球拖到侧栏底下（被盖住是用户自己选的，以前就是这个行为）。
        pendingX = Math.max(box.ox, Math.min(initX + dx, box.ox + box.w - 48));
        pendingY = Math.max(box.oy, Math.min(initY + dy, box.oy + box.h - 48));
        scheduleDrag();
    }

    function onMove(e) {
        if (!isDragging) return;
        if (e.pointerId != null && pointerId != null && e.pointerId !== pointerId) return;
        // 一帧里常有好几个 move（高刷屏 + 合并事件）：只取最后一个点，中间的全部丢掉。
        // 这不损失跟手性——反正 rAF 一帧只画一次。
        let p = null;
        if (typeof e.getCoalescedEvents === 'function') {
            try {
                const ce = e.getCoalescedEvents();
                if (ce && ce.length) {
                    const last = ce[ce.length - 1];
                    p = { x: last.clientX, y: last.clientY };
                }
            } catch { /* 拿不到就用原事件 */ }
        }
        if (!p) p = eventPoint(e);
        noteUserActivity('drag');
        dragTo(p.x, p.y);
        if (hasMoved && e.cancelable) e.preventDefault();
    }

    function onUp(e) {
        if (!isDragging) return;
        if (e && e.pointerId != null && pointerId != null && e.pointerId !== pointerId) return;
        isDragging = false;
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        btn.classList.remove('ofai-dragging');
        btn.style.transition = 'transform 0.2s,box-shadow 0.2s';
        // 兜底：老浏览器的 mousemove/touchmove 那几套（只在没有 PointerEvent 时挂过）
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        window.removeEventListener('touchmove', onMove, true);
        window.removeEventListener('touchend', onUp, true);
        window.removeEventListener('touchcancel', onUp, true);
        window.removeEventListener('mousemove', onMove, true);
        window.removeEventListener('mouseup', onUp, true);
        try {
            if (pointerId != null && btn.releasePointerCapture) btn.releasePointerCapture(pointerId);
        } catch {
            /* ignore */
        }
        pointerId = null;
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 400);
        if (hasMoved) {
            // 整个拖拽只在这里写一次布局属性（外加一次 localStorage）——
            // 移动过程中一个都不写，那些全在合成层里用 transform 完成。
            //
            // 关键：写完之后必须**强制同步算一次样式**，再恢复 transition。
            // 不能省 —— 四次写入在同一帧里会被合并成一次样式重算，浏览器只看最后那句
            // `transition: transform 0.2s`，于是 transform 从 (dx,dy) 补间回 0：
            // 球先出现在"落点 + 拖拽位移"处（拖得远就飞出屏幕），再沿贝塞尔滑回落点。
            // 用户看到的就是"松手瞬移到屏幕外又飞回来"。读一次 offsetWidth 把这一步钉死。
            btn.style.transition = 'none';
            btn.style.transform = '';
            btn.style.left = pendingX + 'px';
            btn.style.top = pendingY + 'px';
            btn.style.bottom = 'auto';
            btn.style.right = 'auto';
            void btn.offsetWidth;
            btn.style.transition = 'transform 0.2s,box-shadow 0.2s';
            localStorage.setItem('ofai_btn_pos_v2', JSON.stringify({ left: pendingX, top: pendingY }));
            if (e && e.cancelable) e.preventDefault();
        } else {
            // 只是点了一下（没拖动）：球上没有 transform 需要消化，不需要强制同步布局。
            // 原来这里也读一次 offsetWidth —— 富内容页面（几十层、每层几个 HTML 块）一次同步
            // 布局就是 100ms 起步，实测 onUp 单次 100~160ms 全花在这。点击路径删掉它。
            btn.style.transition = 'transform 0.2s,box-shadow 0.2s';
            toggleSidebar();
        }
    }

    function onDown(e) {
        if (e.button != null && e.button !== 0) return;
        isDragging = true;
        hasMoved = false;
        // 拖球算"用户在手上操作"：账号备份那种整库 getAll（单次 200~670ms）先让路。
        noteUserActivity('drag');
        const p = eventPoint(e);
        startX = p.x;
        startY = p.y;
        // 这里**不读任何几何**。以前在 pointerdown 就算 viewBox() + sidebarBand() + 球的 rect，
        // 三次读都要先同步布局（富内容上一次 100ms 量级），而绝大多数 pointerdown 只是点击、
        // 根本不拖。改为第一次真正拖动时再算（见 dragTo）。
        boxCache = null;
        pendingX = initX;
        pendingY = initY;
        btn.style.transition = 'none';
        // 独立合成层的声明在 styles.css 里（will-change: transform，静态写死）：
        // 不用拖拽时才临时加，免得"第一次按下去"多花一次建层的钱。
        btn.classList.add('ofai-dragging');
        pointerId = e.pointerId != null ? e.pointerId : null;
        try {
            if (pointerId != null && btn.setPointerCapture) btn.setPointerCapture(pointerId);
        } catch {
            /* ignore */
        }
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onUp, true);
        // mousemove / touchmove 只在没有 PointerEvent 的老浏览器上兜底。
        // 以前三套同时挂：一次拖动里同一个点会被处理两三遍，白跑两遍 clamp 和写样式。
        if (typeof window.PointerEvent !== 'function') {
            window.addEventListener('touchmove', onMove, { capture: true, passive: false });
            window.addEventListener('touchend', onUp, true);
            window.addEventListener('touchcancel', onUp, true);
            window.addEventListener('mousemove', onMove, true);
            window.addEventListener('mouseup', onUp, true);
        }
        if (e.cancelable) e.preventDefault();
    }

    btn.addEventListener('pointerdown', onDown);
    btn.addEventListener('touchstart', (e) => {
        if (typeof window.PointerEvent === 'function') return;
        onDown(e);
    }, { passive: false });
    btn.addEventListener('click', (e) => {
        if (suppressClick || hasMoved) {
            e.preventDefault();
            e.stopPropagation();
        }
    });
    btn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleSidebar();
        }
    });

    const onViewport = () => { boxCache = null; setTimeout(() => { clampBtn(); ensureVisible(); }, 100); };
    window.addEventListener('resize', onViewport);
    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', onViewport);
        window.visualViewport.addEventListener('scroll', onViewport);
    }
    // 球的位置**只由用户拖动决定**：开合侧栏、切主题、重渲染都不许挪它。
    // （之前这里挂过一个 MutationObserver，盯着 body 的 class 去"避开侧栏"，
    //   结果每点一次球球就往左挪一点，而且拖不到侧栏底下了 —— 用户要的是原样。）
    // 唯一会动它的是视口变小：那时必须拉回视口内，否则再也点不到。
    document.body.appendChild(btn);
    // 悬浮球是酒保最"靠边"的那块界面：点它不该关掉酒馆抽屉、也不该把焦点从酒馆输入框抢走。
    // 它带 role="button"，护盾按"会抢焦点的控件"处理（preventDefault 保住焦点），正合需要。
    //
    // 这里**故意不再加 `data-ofai-keep-focus`**（那会让护盾放行、焦点被抢回悬浮球上，正好是
    // 用户报的那个毛病）。一开始加它是因为担心 mousedown 被 preventDefault 会影响拖拽 ——
    // 复查后不成立：这个球的拖动全程走 pointer 事件（pointerdown 里 setPointerCapture，
    // 再用 window 上的 pointermove 跟手），不依赖 mousedown 的任何默认行为，
    // 所以拦掉 mousedown 的默认行为不会让它拖不动。
    mountInputShield(btn);
    setTimeout(() => {
        const box = viewBox();
        const r = btn.getBoundingClientRect();
        const off = (r.left < box.ox - 8 || r.top < box.oy - 8
            || r.left > box.ox + box.w - 10 || r.top > box.oy + box.h - 10);
        if (off) {
            btn.style.left = '';
            btn.style.top = '';
            // 回到"右下角往上 140px"。这里不能写 bottom：手机上 <html> 有 transform，
            // fixed 的包含块高度为 0，bottom 会把球顶到屏幕上方（见 styles.css 里那颗球的注释）。
            btn.style.bottom = 'auto';
            btn.style.right = '16px';
            btn.style.top = 'calc(100dvh - 188px)';
            localStorage.removeItem('ofai_btn_pos_v2');
            localStorage.removeItem('ofai_btn_pos');
        }
        // 位置固化：把当前位置写成 left/top，并清掉 right/bottom。
        // 为什么必须固化 —— 球原本靠 `right: 16px` 贴右边，而开合侧栏会让页面出现/消失
        // 竖直滚动条，视口宽度一变，靠 right 定位的球就跟着漂 2px。用户看到的就是
        // "每点一次球，球就往左挪一点"。写成 left/top 以后，位置只由拖动决定。
        const now = btn.getBoundingClientRect();
        btn.style.right = 'auto';
        btn.style.bottom = 'auto';
        btn.style.left = Math.round(now.left) + 'px';
        btn.style.top = Math.round(now.top) + 'px';
        clampBtn();
        ensureVisible();
    }, 100);

    /**
     * 悬浮球"到底看不看得见"自检 —— 只在**测出问题**时动手，正常情况下一个样式都不写。
     *
     * 为什么需要它：用户报过「悬浮按钮不见了」。球丢失只有三种可能，而它们在代码里
     * 长得完全一样（都是"点了没反应/看不见"）：
     *   ① 被隐藏：某个主题/脚本给 body 或球自己压了 display/visibility/opacity/pointer-events；
     *   ② 跑出视口：位置存在 localStorage 里，换了分辨率、转过屏、抽屉撑宽视口之后
     *      存下来的坐标就落在屏幕外（原来只有"窗口 resize"那一刻会拉回来，
     *      页面重载后第一次就没人管了）；
     *   ③ 被盖住：我们的层级是 99998，而别家插件的悬浮球能到 2147483000
     *      （styles.css 文件头的层级表记着这件事），侧栏我们才写到 2147483100。
     *
     * 三条分别处理：①把样式写回可见 ②回到右下角默认位并清掉存的坐标 ③把层级抬到
     * 2147483600（与侧栏/抽屉同一量级）。返回值就是诊断结果，挂在
     * `window.__ofaiFloatBtnDiag()` 上，用户跑一句就能说清是哪一种。
     */
    /**
     * 这个元素是不是酒保自己的界面（面板、弹窗、遮罩、列表项）。
     * 自家面板盖住球是**正常层级**：面板 2147483100、球 99998，本来就该在下面。
     * 不区分的话，自愈逻辑会把"被面板挡住"当成故障，把球顶到 2147483600 —— 结果就是
     * 球压在面板上，用户看不到面板右侧的内容，也点不到面板上的按钮。
     */
    function isOwnUi(el) {
        try {
            let node = el;
            for (let i = 0; node && i < 12; i += 1) {
                const id = String(node.id || '');
                const raw = node.className;
                const cls = String(raw && raw.baseVal !== undefined ? raw.baseVal : (raw || ''));
                if (id.startsWith('ofai') || /(^|\s)ofai-/.test(cls)) return true;
                node = node.parentElement;
            }
        } catch { /* 拿不到就当不是自家的，走原来的保守分支 */ }
        return false;
    }

    function ensureVisible() {
        const r = btn.getBoundingClientRect();
        let cs = null;
        try { cs = getComputedStyle(btn); } catch { cs = null; }
        const hidden = !!cs && (cs.display === 'none' || cs.visibility === 'hidden'
            || Number(cs.opacity) === 0 || cs.pointerEvents === 'none');
        let box = null;
        try { box = viewBox(); } catch { box = null; }
        const outside = !box || r.width < 8 || r.height < 8
            || r.left < box.ox - 40 || r.top < box.oy - 40
            || r.left > box.ox + box.w - 8 || r.top > box.oy + box.h - 8;
        let coveredBy = null;
        let coveredByOwn = false;
        try {
            const el = document.elementFromPoint(r.left + Math.max(1, r.width / 2), r.top + Math.max(1, r.height / 2));
            if (el && el !== btn && !btn.contains(el)) {
                coveredBy = el.id || el.className || el.tagName;
                coveredByOwn = isOwnUi(el);
            }
        } catch { coveredBy = null; }
        const diag = {
            ok: !hidden && !outside && (!coveredBy || coveredByOwn),
            hidden, outside, coveredBy, coveredByOwn,
            rect: { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            viewport: box ? { w: Math.round(box.w), h: Math.round(box.h) } : null,
            savedPos: localStorage.getItem('ofai_btn_pos_v2') || localStorage.getItem('ofai_btn_pos') || null,
        };
        if (!hidden && !outside && (!coveredBy || coveredByOwn)) {
            // 视觉正常。但如果之前被自愈逻辑顶到过 2147483600，而此刻挡着它的是自家面板，
            // 就把内联层级退回去 —— 否则那个"最高层"会一直留着，球永远压在面板上。
            if (btn.style.zIndex) {
                btn.style.zIndex = '';
                diag.repaired = true;
                diag.zIndexReset = true;
            }
            return diag;
        }
        if (hidden) {
            btn.style.display = 'flex';
            btn.style.visibility = 'visible';
            btn.style.opacity = '1';
            btn.style.pointerEvents = 'auto';
        }
        if (outside) {
            btn.style.left = '';
            btn.style.top = '';
            btn.style.bottom = 'auto';
            btn.style.right = '16px';
            btn.style.top = 'calc(100dvh - 188px)';
            localStorage.removeItem('ofai_btn_pos_v2');
            localStorage.removeItem('ofai_btn_pos');
        }
        // 只有被**非自家**的元素盖住才顶层级。自家面板挡住球是正常现象，顶上去反而变成 bug。
        if (coveredBy && !coveredByOwn) btn.style.zIndex = '2147483600';
        diag.repaired = true;
        return diag;
    }
    // 给用户/排查留一个手动入口：控制台跑 `__ofaiFloatBtnDiag()` 就能看到是哪一种。
    try {
        globalThis.__ofaiFloatBtnDiag = () => {
            const d = ensureVisible();
            // eslint-disable-next-line no-console
            console.log('[酒保] 悬浮球自检', d);
            return d;
        };
    } catch { /* 挂不上就算了，不许影响球本身 */ }
    // 页面重载后布局还没稳（字体、主题、抽屉都在改尺寸），所以分两次：一次快的、一次慢的。
    setTimeout(ensureVisible, 350);
    setTimeout(ensureVisible, 1500);
}
