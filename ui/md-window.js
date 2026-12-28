/**
 * 长 md 预览的**块级窗口化**（真虚拟化，不只是 content-visibility）。
 *
 * 为什么要这个：分片（`content-visibility: auto`）只省"绘制"，浏览器仍然要为整篇文档
 * 建布局树、每改一档宽度就把整棵树重新提交一遍。真机 trace 里改窗口那段主线程被 Commit
 * 吃掉 6.8 秒 / 102 次、单次最长 595ms，就是这个。**编辑器（Notepad++/Scintilla、
 * VS Code/Monaco、CodeMirror）都不这么做**：它们只在 DOM（或绘制）里保留可见的那几十行，
 * 其余用一个"高度占位"顶着，滚到哪算到哪。这里抄的就是这一套。
 *
 * 机制（和 CodeMirror 6 的 heightMap 同构，只是粒度是"片"不是"行"）：
 *   ① 每片（`.ofai-md-chunk`，或按块数现分的槽）在 DOM 里永远占一个空壳；
 *   ② 挂上 = 把这一片的子节点从 DocumentFragment 搬回空壳，高度 auto；
 *   ③ 摘下 = 把子节点搬回 DocumentFragment，空壳写死 `height: 上次实测/估算`；
 *   ④ 实测只发生在**挂上的那些片**；没挂过的片用"已测片的平均高度"估；
 *   ⑤ 宽度变了（改窗口/拖边框）→ 所有估算按宽度比例缩放，然后只重排可见的那几片。
 *
 * 于是"改窗口"的成本 = 可见片数，与文档长度无关 —— 这才是让它和内容量脱钩的做法。
 *
 * 三条纪律：
 *   · 只在自己的滚动容器里读/写 scrollTop，且**只在"上方片高度变了"时**写回去（重锚），
 *     不跟用户抢方向盘；
 *   · 一次 update 里只量一轮（每片 getBoundingClientRect 会强制布局，量多了就是自己制造卡顿）；
 *   · 任何异常都不许把文档变空：update 里出错就退回"全挂上"。
 */

/** 片数少于这个就不做窗口化 —— 短文档全渲染更省事，也没有卡顿问题。 */
const MIN_SLOTS = 8;
/** 视口上下各多挂几屏（滚动时提前挂好，滚起来才不会看见空白）。 */
const OVERSCAN_SCREENS = 1;

const 选择器 = '.ofai-md-chunk';

function 取出(slot) {
    const frag = document.createDocumentFragment();
    while (slot.firstChild) frag.appendChild(slot.firstChild);
    return frag;
}

/** 按 `MD_CHUNK_BLOCKS` 分好的片；没有分片（短文档）就按块数现分。 */
function 收集片(box) {
    let slots = [...box.children];
    if (slots.length && slots.every((n) => n.classList.contains('ofai-md-chunk'))) return slots;
    // 没预分片：把顶层块按 24 个一组包成片（与 buildMarkdownBody 的口径一致）
    const 每片 = 24;
    slots = [];
    const 块 = [...box.childNodes];
    for (let i = 0; i < 块.length; i += 每片) {
        const slot = document.createElement('div');
        slot.className = 选择器.slice(1);
        for (let k = i; k < Math.min(块.length, i + 每片); k++) slot.appendChild(块[k]);
        box.appendChild(slot);
        slots.push(slot);
    }
    return slots;
}

function 最近滚动容器(node) {
    // 自己就是滚动容器的情况在这种视图里是常态（.ofai-fpv-md 自带 overflow:auto），
    // 所以先看自己，再往上找 —— 一开始只往上找，结果把事件挂在了父级，滚动完全没人接。
    const 自 = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(自.overflowY)) return node;
    for (let p = node.parentElement; p; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (/(auto|scroll|overlay)/.test(s.overflowY) || /(auto|scroll|overlay)/.test(s.overflow)) return p;
    }
    return document.scrollingElement || document.documentElement;
}

/**
 * 给 md 视图装窗口化。返回 { refresh, destroy, 统计 }。
 * @param {HTMLElement} box     `.ofai-fpv-md`
 * @param {HTMLElement} [scroller] 滚动容器；不给就自己往上找
 */
export function createMdWindow(box, scroller) {
    const 空表 = { refresh() { }, destroy() { }, 统计: { 片数: 0, 挂上: 0, 模式: '关闭' } };
    if (!box || !box.firstElementChild) return 空表;
    if (document.documentElement.dataset.ofaiNoMdWindow === '1') return 空表;

    const slots = 收集片(box);
    if (slots.length < MIN_SLOTS) return 空表;

    const 滚 = scroller || 最近滚动容器(box);
    box.style.overflowAnchor = 'none';   // 别让浏览器的滚动锚定和我们抢

    /** 每片：{ el, frag, h（像素，0 = 还没测过）, 挂上 } */
    const 片 = slots.map((el) => ({ el, frag: 取出(el), h: 0, 挂上: false }));

    /* 窗口化一旦生效，分片就不该再挂 `content-visibility: auto` 了 —— 两个原因：
     *   ① 已经没用了：DOM 里只留可见那几片，剩下的都是空壳；
     *   ② 反而有害：它建立 containment，片与片接缝处的**外边距不再合并**，
     *      那块地方会比正文里其他段落间隙多发 20~30px（截图里一眼就能看出来）。
     * 去掉之后，空壳只是普通块盒，子元素的外边距照旧"穿过"它跟邻居合并，接缝与原来一致。 */
    for (const el of slots) {
        el.style.contentVisibility = 'visible';
        el.style.containIntrinsicSize = 'auto';
    }
    let 平均 = 0;          // 已测片的平均高度（估算用）
    let 待 = 0;            // 已排队的 rAF
    let 上次宽 = 0;
    let 死 = false;
    const 统计 = { 片数: 片.length, 挂上: 0, 模式: '窗口化' };

    /** 每片的当前高度：测过就用实测，没测过用平均（还没有平均就按视口高估一个）。 */
    const 高 = (i) => 片[i].h || 平均 || (滚.clientHeight || 600) * 0.75;

    const 总高 = () => {
        let s = 0;
        for (let i = 0; i < 片.length; i++) s += 高(i);
        return s;
    };

    const 挂 = (i) => {
        const p = 片[i];
        if (p.挂上) return;
        p.el.appendChild(p.frag);            // 片段里没有 <script>，直接搬
        p.el.style.removeProperty('height');
        p.挂上 = true;
    };

    const 摘 = (i) => {
        const p = 片[i];
        if (!p.挂上) return;
        p.frag = 取出(p.el);
        p.el.style.height = Math.round(高(i)) + 'px';
        p.挂上 = false;
    };

    /** 量一轮：只量挂上的片，顺便更新平均值。返回各片新旧高度差（供重锚用）。 */
    const 量 = () => {
        let 和 = 0;
        let 数 = 0;
        const 差 = [];
        for (let i = 0; i < 片.length; i++) {
            const p = 片[i];
            if (!p.挂上) continue;
            const h = p.el.getBoundingClientRect().height;
            if (h > 0) {
                和 += h; 数++;
                if (Math.abs(h - p.h) > 0.5) 差.push({ i, 旧: p.h, 新: h });
                p.h = h;
            }
        }
        if (数) 平均 = 和 / 数;
        return 差;
    };

    /** 一次完整的窗口计算：定可见片 → 挂/摘 → 量 → 必要时重锚。 */
    const 一次 = () => {
        待 = 0;
        if (死) return;
        try {
            const 视口顶 = 滚.scrollTop;
            const 视口高 = 滚.clientHeight || 600;
            const 底 = 视口顶 + 视口高;
            const 余 = 视口高 * OVERSCAN_SCREENS;

            // 先用"每片高度"把累计区间排出来，找第一片和最后一片
            let cum = 0;
            let 首 = -1;
            let 尾 = -1;
            for (let i = 0; i < 片.length; i++) {
                const h = 高(i);
                if (首 < 0 && cum + h >= 视口顶 - 余) 首 = i;
                if (cum <= 底 + 余) 尾 = i;
                cum += h;
            }
            if (首 < 0) 首 = 片.length - 1;
            if (尾 < 首) 尾 = 首;

            for (let i = 0; i < 片.length; i++) {
                if (i >= 首 && i <= 尾) {
                    挂(i);
                } else {
                    摘(i);
                    /* 从没挂过的片也必须写高度：不然它是 0 高，整篇的总高就塌成 0，
                     * 滚动条没得滚、后面所有窗口计算全废（第一版就栽在这）。 */
                    片[i].el.style.height = Math.round(高(i)) + 'px';
                }
            }
            const 差 = 量();

            // 重锚：只有"上方片真实高度和之前以为的不一样"时才动 scrollTop，
            // 否则滚动位置会随着估算修正往下漂。
            let 上移 = 0;
            for (const d of 差) if (d.i < 首) 上移 += d.新 - d.旧;
            if (Math.abs(上移) > 0.5) 滚.scrollTop += 上移;

            统计.挂上 = 尾 - 首 + 1;
        } catch {
            // 兜底：全部挂上（宁可卡一点，也不许出现"文档变空"）
            for (let i = 0; i < 片.length; i++) 挂(i);
            统计.模式 = '退回全渲染';
        }
    };

    const 安排 = () => {
        if (待 || 死) return;
        待 = requestAnimationFrame(一次);
    };

    // 滚到哪儿算到哪儿
    滚.addEventListener('scroll', 安排, { passive: true });

    // 宽度变了：估算按比例缩放，然后只重排可见的那几片 —— 这就是"改窗口与内容量脱钩"的那一步
    let 宽观察 = null;
    if (typeof ResizeObserver === 'function') {
        宽观察 = new ResizeObserver((清单) => {
            const w = 清单[0]?.contentRect?.width || box.getBoundingClientRect().width;
            if (!w || 死) return;
            if (!上次宽) { 上次宽 = w; return; }
            if (Math.abs(w - 上次宽) < 0.5) return;
            const 比 = w / 上次宽;
            上次宽 = w;
            if (比 > 0.2 && 比 < 5) {
                平均 *= 比;
                for (const p of 片) if (!p.挂上) p.h *= 比;
            }
            安排();
        });
        宽观察.observe(box);
    }
    上次宽 = box.getBoundingClientRect().width;

    一次();   // 首屏同步挂好：不能让人先看到一片空白

    /**
     * 把页内一个已经渲染好的块送到眼前（跳转胶囊按原文定位用）。
     * 目标可能还在未挂载片的 DocumentFragment 里：不能直接 scrollIntoView（游离节点没有矩形）。
     * 先按各片高度估算它的纵向位置并滚过去，让窗口挂上那片；再按目标真实矩形补一次偏差。
     * 全程同步完成挂/摘，返回时目标已在滚动视口内，调用方再验可见性才有意义。
     */
    function scrollToNode(node) {
        if (死 || !node) return false;
        const target = node.nodeType === 1 ? node : node.parentElement;
        if (!target) return false;
        let idx = -1;
        for (let i = 0; i < 片.length; i++) {
            if (片[i].el.contains(target) || 片[i].frag.contains(target)) { idx = i; break; }
        }
        if (idx < 0) return false;
        let y = 0;
        for (let i = 0; i < idx; i++) y += 高(i);
        滚.scrollTop = Math.max(0, Math.min(滚.scrollHeight, y));
        一次();
        if (!target.isConnected) { 挂(idx); 一次(); }
        if (!target.isConnected) return false;
        const sr = 滚.getBoundingClientRect();
        const tr = target.getBoundingClientRect();
        const wantTop = sr.top + Math.min(96, (滚.clientHeight || 600) * 0.22);
        const delta = tr.top - wantTop;
        if (Math.abs(delta) > 1) {
            滚.scrollTop += delta;
            一次();
        }
        const after = target.getBoundingClientRect();
        const view = 滚.getBoundingClientRect();
        return target.isConnected && after.bottom > view.top && after.top < view.bottom;
    }

    return {
        refresh() { 安排(); },
        scrollToNode,
        destroy() {
            死 = true;
            if (待) cancelAnimationFrame(待);
            待 = 0;
            滚.removeEventListener('scroll', 安排, { passive: true });
            try { 宽观察?.disconnect(); } catch { /* 忽略 */ }
        },
        统计,
    };
}
