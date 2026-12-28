// 落地验收 + 救援：跳转的最后一关。
//
// 用户口径（两句话，就是这一层的全部需求）：
//   ① 点了跳转，除非目标真的不存在，否则不许"点了个寂寞"；
//   ② 屏幕上出现的内容必须**包含正文里说的那个东西**——
//      AI 说"跳转到说明书第 37 行"，点完屏幕上就得看得见第 37 行那句原文；
//      只把父面板打开、东西还在屏幕外，算没落地。
//
// 以前每个 jumpToXXX 各自"滚一下、标一下"就算成功，没人回头确认"用户到底看见没有"。
// 于是出现这类事故：角色面板开了、那张卡在面板外的屏幕下面；文件预览开了、没滚到第 37 行。
// 这一层就是把"回来查验"变成一次统一动作：
//
//   记落点（各分支把"我落到了哪个元素"登记进来）
//     → 验收（在屏内？不在就揭示：展开祖先 / 打开 dialog / 切选项卡 / 滚容器）
//     → 还是不行 → 交给调用方退预览窗（把原文铺出来，并说明为什么）
//
// 单独一个文件是为了不再往 deep.js 里堆：那边已经 2000 行了，而"落地"这件事
// 跟"怎么找目标"是两件事，混在一起以后两边都改不动。
import { 落点实元素, expandAncestors, scrollIntoNearestBox, onScreen, waitUntil, 取落点, 记落点 } from './deep.js';
import { guardPageScroll } from '../dom.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 落点登记表放在 deep.js 里（那边是"找目标"的出口，各分支都在那儿落脚）。
// 放这里会形成 land.js ←→ deep.js 的循环依赖，ESM 下只在特定加载顺序能跑，
// 不值得为省几行去踩 —— 和 shield.js 里那段关于循环依赖的说明是同一件事。
export { 取落点, 记落点 };

/**
 * 这个元素现在算不算"用户看得见"。
 *
 * 比 deep.js 的 onScreen 严三档，因为这条判据要用来下"没落地"的结论：
 *   · 尺寸要有（rect 宽高为 0 的，是被 display:none / 高度塌陷藏起来的）；
 *   · 要跟视口相交（留 8px 边距，贴着边不算）；
 *   · 自己和祖先链都不能是 hidden / display:none / opacity:0 ——
 *     `visibility: hidden` 的父元素照样给 rect，只看 rect 会误判成"看得见"。
 */
export function 屏内可见(el) {
    if (!el || !el.isConnected || el.nodeType !== 1) return false;
    if (!onScreen(el)) return false;
    let node = el;
    for (let i = 0; node && node.nodeType === 1 && i < 40; i++) {
        const cs = getComputedStyle(node);
        if (cs.visibility === 'hidden' || cs.display === 'none') return false;
        if (Number(cs.opacity === '' ? 1 : cs.opacity) <= 0.05) return false;
        if (node === document.body) break;
        node = node.parentElement;
    }
    return true;
}

/**
 * 表单控件里那段字：选中它。
 *
 * 世界书条目的正文住在 `<textarea>` 里 —— 文字不在文本节点上，而在 `value` 里，
 * 于是"按原文找落点"这条路对它完全失效（实测：面板开了、条目在了，屏幕上看不见那句话，
 * 因为 textarea 只显示了开头几行）。给 textarea/input 设选区，浏览器会把那一行滚到眼前，
 * 用户也就真看见了。
 */
function 选中字段里的字(el, 记号) {
    if (!el || !记号) return false;
    const 名 = String(el.tagName || '').toUpperCase();
    if (名 !== 'TEXTAREA' && 名 !== 'INPUT') return false;
    try {
        const 值 = String(el.value || '');
        const i = 值.indexOf(记号);
        if (i < 0) return false;
        el.focus({ preventScroll: true });
        el.setSelectionRange(i, i + 记号.length);
        return true;
    } catch { return false; }
}

/**
 * 沿祖先链把每个"能滚的容器"都滚到目标居中。
 *
 * 为什么不只靠 scrollIntoNearestBox：那个函数假设目标是"相对顶层视口"定位的，
 * 而目标的滚动容器可能有好几层（`.ofai-sidebar > #ofai-conv`、面板自己的 body、
 * 面板里再套一层）。只滚最近的一层，剩下几层没动，元素照样停在屏幕外
 * —— 实测：iframe 在侧栏里，提示已经说"已跳转"，元素却在顶 990 的位置。
 * 这里逐层滚，每层都按"目标在这一层里居中"算，不猜坐标系。
 */
function 滚到眼前(el) {
    let node = el;
    for (let i = 0; node && node !== document.body && i < 30; i++) {
        const p = node.parentElement;
        if (!p) break;
        const cs = getComputedStyle(p);
        const 能滚 = /(auto|scroll|overlay)/.test(cs.overflowY || '') && p.scrollHeight > p.clientHeight + 4;
        if (能滚) {
            const r = node.getBoundingClientRect();
            const pr = p.getBoundingClientRect();
            const 想 = p.scrollTop + (r.top - pr.top) - (pr.height / 2 - r.height / 2);
            p.scrollTop = Math.max(0, Math.min(p.scrollHeight - p.clientHeight, 想));
        }
        node = p;
    }
}

/** 这个候选（连同里面的表单值）里有没有承诺的那句。 */
/** 承诺那句**真的看得见**了吗：找得到元素、而且它在屏幕上。
 *  为什么要这一层：折叠块收起时里面的文字仍在 textContent 里 —— 只查字符串会把"藏着"判成"兑现"。 */
function 兑现了(记号) {
    for (const t of 记号) {
        if (!t) continue;
        const 命中 = 找文本元素(t);
        if (命中 && 屏内可见(命中)) return 命中;
    }
    return null;
}

function 候选里有(记号, el) {
    if (!el) return false;
    let 文 = '';
    try { 文 = String(el.innerText || el.textContent || ''); } catch { 文 = ''; }
    try {
        for (const f of el.querySelectorAll('textarea, input')) 文 += '\u0000' + String(f.value || '');
    } catch { /* ignore */ }
    if (el.matches && el.matches('textarea, input')) 文 += '\u0000' + String(el.value || '');
    return 记号.some((t) => t && 文.indexOf(t) >= 0);
}

/**
 * 打开还没被创建的壳，再找那句。
 *
 * 脚本弹窗常常是"点了才存在"：DOM 里连 id 都没有，等 launcher 被点才
 * `document.body.append(...)` 或 `callGenericPopup(...)`。这时候按原文找、按落点揭示都是空转，
 * 屏幕上什么都不会发生。模型给的 `?text=` / `?panel=` 是唯一线索：按名字点一次开关，再找一遍。
 */
async function 试开并找(线索, 记号) {
    if (!线索 || !线索.length) return null;
    for (const 开关 of 找开关(线索)) {
        try { 开关.click(); } catch { continue; }
        await sleep(280);
        for (const t of 记号) {
            const 命中 = 找文本元素(t);
            if (命中 && 屏内可见(命中)) { 选中字段里的字(命中, t); return 命中; }
        }
    }
    return null;
}

/**
 * 按名字找"能把东西打开"的按钮。
 *
 * 只用模型给的名字（`?text=` / `?label=` / `?panel=`）去比对按钮上的字，并且：
 *   · 只认看得见的（rect > 0 且在视口里）；
 *   · 只认按钮类（button / a / [role=button] / 带 aria-label|title 的元素）；
 *   · 名字要**整段包含**，不是模糊相似 —— 宁可找不到，也不替用户乱点。
 * 最多返回 3 个，调用方挨个试。
 */
function 找开关(线索) {
    const 想要 = 线索.map((s) => squash(s)).filter((s) => s.length >= 2);
    if (!想要.length) return [];
    const 出 = [];
    for (const el of document.querySelectorAll('button, a, [role=button], [aria-label], [title], .menu_button')) {
        if (出.length >= 3) break;
        const t = squash((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || ''));
        if (!t || !想要.some((w) => t.includes(w))) continue;
        const q = el.getBoundingClientRect();
        if (q.width < 4 || q.height < 4 || q.bottom < 0 || q.top > innerHeight) continue;
        if (出.includes(el)) continue;
        出.push(el);
    }
    return 出;
}

/** 去掉所有空白再比对：按钮里的换行/缩进不该影响"名字对不对得上"。 */
function squash(s) {
    return String(s || '').replace(/[\s\u00a0]+/g, '');
}

/**
 * 把"打开这个面板"这件事点到底。
 *
 * 只点一次不够：酒馆的选项卡有两代实现，`aria-controls` 落在 `<li>` 上的（jQuery-UI）
 * 点 `<li>` 不换页，得点它里面的 `<a href="#panel">`；老式的则挂 `data-target`。
 * 每次点完都问一句"这个面板现在不是 display:none 了吧"，成了就停，最多试四种点法。
 */
async function 点到底(开关, id) {
    const 亮了吗 = () => {
        if (!id) return true;
        const t = document.getElementById(id);
        return !!(t && getComputedStyle(t).display !== 'none');
    };
    const 候选 = [];
    try { 候选.push(开关); } catch { /* ignore */ }
    try { const a = 开关.querySelector('a[href], button, [role=button]'); if (a) 候选.push(a); } catch { /* ignore */ }
    if (id) {
        try { const a2 = document.querySelector('a[href="#' + CSS.escape(id) + '"]'); if (a2) 候选.push(a2); } catch { /* ignore */ }
        try { const b2 = document.querySelector('[data-target="#' + CSS.escape(id) + '"]'); if (b2) 候选.push(b2); } catch { /* ignore */ }
    }
    for (const c of 候选) {
        if (!c || !c.isConnected) continue;
        try { c.click(); } catch { /* ignore */ }
        await sleep(160);
        if (亮了吗()) return true;
    }
    return 亮了吗();
}

/**
 * 把被藏起来的目标"弄出来"：能展开的展开、能打开的打开，然后滚到眼前。
 *
 * 覆盖的藏法（都是实测见过的）：
 *   · `<details>` 没 open；
 *   · 酒馆自己的 `.inline-drawer` 折叠块；
 *   · `aria-expanded="false"` 的折叠头；
 *   · 选项卡：`role=tabpanel` / `.tab-panel` 没选中；
 *   · `<dialog>` 没 show；
 *   · 祖先被 `display:none` / `hidden` 属性藏起来（脚本弹窗最常见）。
 * 打不开就原样返回 —— 上层会退到预览窗，而不是在这里假装成功。
 */
export async function 揭示(el, opts = {}) {
    if (!el || !el.isConnected) return false;
    el = 落点实元素(el);   // display:contents 的壳永远 0×0，换成一格真盒子
    guardPageScroll(700);
    try { await expandAncestors(el); } catch { /* 展开失败还有下面的招 */ }

    // ① 祖先里的 <dialog>：脚本弹窗多数是这一种
    try {
        for (let p = el.closest('dialog'); p; p = null) {
            if (!p.open) {
                try { p.showModal(); } catch { try { p.show(); } catch { p.setAttribute('open', ''); } }
                await sleep(120);
            }
        }
    } catch { /* ignore */ }

    // ② 祖先被 display:none / hidden 藏起来：先找"谁负责打开它"，点那个
    try {
        const 链 = [];
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) 链.push(p);
        for (const node of 链.reverse()) {
            const cs = getComputedStyle(node);
            const 藏着 = node.hasAttribute('hidden') || cs.display === 'none';
            if (!藏着) continue;
            if (node.tagName === 'DETAILS' && !node.open) { node.open = true; await sleep(60); continue; }
            // aria-controls / href="#id" 指向它的控件
            const id = node.id;
            let 开关 = null;
            if (id) {
                try { 开关 = document.querySelector('[aria-controls="' + CSS.escape(id) + '"]'); } catch { 开关 = null; }
            }
            if (!开关) 开关 = document.querySelector('.drawer-toggle[data-target="#' + id + '"]');
            if (!开关) {
                const prev = node.previousElementSibling;
                if (prev && (prev.matches('button, a, [role=button], .drawer-toggle, .inline-drawer-toggle')
                    || prev.querySelector('button, a, [role=button], .drawer-toggle, .inline-drawer-toggle'))) {
                    开关 = prev.matches('button, a, [role=button], .drawer-toggle, .inline-drawer-toggle')
                        ? prev
                        : prev.querySelector('button, a, [role=button], .drawer-toggle, .inline-drawer-toggle');
                }
            }
            // 酒馆顶层面板是"包一层"的结构：`div.drawer > button.drawer-toggle + div.drawer-content#rm_extensions_block`。
            // 这种开关既不是兄弟、也没有 aria-controls 指过来，它在**父元素**的头一格。
            // 实测：酒馆助手（JS-Slash-Runner）的整套设置面板藏在 #rm_extensions_block 里，
            // 不先开这个抽屉，里面的 React 面板永远 display:none，验收只能报"屏幕上找不到"。
            if (!开关 && node.parentElement) {
                const 父 = node.parentElement;
                const 头 = [...父.children].find((c) => c !== node
                    && c.matches('.drawer-toggle, .inline-drawer-toggle, button, a, [role=button]'));
                if (头) 开关 = 头;
            }
            if (开关) {
                // 点开关要"点到底"：酒馆里大量选项卡是 jQuery-UI（`ul.ui-tabs-nav > li > a`），
                // 点 <li> 本身什么都不发生，真正切换的是里面的 <a href="#panel">。
                // 实测：点 LI 之后元素还在 0×0，提示却已经说"已跳转"。
                await 点到底(开关, id);
                await sleep(180);
                continue;
            }
            // 实在没人管：把它自己摘掉（脚本弹窗常常只是忘了 display:none → block）
            node.removeAttribute('hidden');
            if (cs.display === 'none') node.style.setProperty('display', 'block', 'important');
        }
    } catch { /* ignore */ }

    // ③ 选项卡
    try {
        const panel = el.closest('[role="tabpanel"], .tab-panel, .ofai-tab-panel');
        if (panel) {
            const shown = getComputedStyle(panel).display !== 'none' && !panel.hasAttribute('hidden');
            if (!shown) {
                const id = panel.id;
                let tab = null;
                if (id) { try { tab = document.querySelector('[role="tab"][aria-controls="' + CSS.escape(id) + '"]'); } catch { tab = null; } }
                if (!tab) tab = document.querySelector('[role="tab"]');
                if (tab) { tab.click(); await sleep(160); }
            }
        }
    } catch { /* ignore */ }

    // ③.4 开完之后等它**真的长出来**
    //
    // 酒馆的折叠/选项卡是带过渡动画的（高度 0 → 目标高度，200~300ms）。以前开完只 sleep 150ms
    // 就去滚，测到的高度还是 0，于是"找到但没在屏（顶 0）"——同一条链接有时过有时不过。
    try { await waitUntil(() => el.getBoundingClientRect().height > 4, 800, 25); } catch { /* 没长出来就继续滚 */ }

    // ③.5 目标如果是表单控件，把承诺那段字选中（浏览器会把那一行滚进可视区）
    try { for (const t of ((opts && opts.记号) || [])) 选中字段里的字(el, t); } catch { /* ignore */ }

    // ④ 滚：容器级 + 视口兜底（都带页面钉住）
    //
    // 实测（酒馆助手的 React 面板）：折叠体展开后**还会再长**——React 把 20 个条目渲染出来，
    // 高度从 0 一路涨到 800 多。按展开那一瞬的几何滚一次，元素会"越滚越远"（滚完还在 顶 1042）。
    // 所以这里不滚一次算完，改成"滚 → 等 → 复量"最多四遍，位置稳定并且真的在屏才收工。
    for (let i = 0; i < 4; i++) {
        try { scrollIntoNearestBox(el); } catch { /* ignore */ }
        try { 滚到眼前(el); } catch { /* ignore */ }
        await waitUntil(() => 屏内可见(el), 420, 40);
        if (屏内可见(el)) break;
        await sleep(200 + i * 120);   // 等展开动画 / 懒渲染落定，再来一遍
    }
    return 屏内可见(el);
}

/**
 * 在一份文档里找"最像落点"的元素：取包含它、且文本最短的那个。排除消息气泡里的同一句话。
 * 抽成带 doc 参数的版本，是为了同源 iframe —— 酒馆助手脚本的弹窗、嵌入页常常装在 iframe 里。
 */
function 在文档里找(doc, 记号, 排除选择器 = '.ofai-msg') {
    const 目标 = String(记号 || '').trim();
    if (!目标 || !doc || !doc.body) return null;
    const 走 = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    let best = null;
    let bestLen = Infinity;
    let n;
    while ((n = 走.nextNode())) {
        const v = n.nodeValue;
        if (!v || v.indexOf(目标) < 0) continue;
        let el = n.parentElement;
        if (!el) continue;
        // 正文里的同一句话（芯片所在的那条消息）不算落点：那是"承诺"，不是"兑现"
        try { if (排除选择器 && el.closest(排除选择器)) continue; } catch { /* ignore */ }
        // 不再往上收：越"深"的元素越能揭。酒馆助手/脚本渲染出来的卡，藏话的壳
        // （<details>、折叠 tab、display:none 的抽屉）都在**祖先**上，只有拿着最里面
        // 那个节点去揭，才走得到那个壳。收宽了反而只会揭到一个大 div。
        const len = (el.textContent || '').length;
        if (len < bestLen) { best = el; bestLen = len; }
    }
    if (best) return best;
    // 表单控件：正文住在 value 里，TreeWalker 一句话也看不到
    // （世界书条目的正文就是 textarea，实测这条不通就永远"找不到那句话"）
    try {
        for (const f of doc.querySelectorAll('textarea, input')) {
            if (String(f.value || '').indexOf(目标) >= 0) return f;
        }
    } catch { /* ignore */ }
    return best;
}

/** 同源 iframe 里那句在不在：在就把里面滚到那一句，然后**返回 iframe 本身**当落点。
 *  为什么返回 iframe：元素的 rect 是"内层坐标系"的，跟顶层视口没有可比性；
 *  而 iframe 自己的 rect 才是顶层坐标，屏内可见() 那套判据可以直接用。 */
function 在框架里找(记号, 排除选择器) {
    for (const f of document.querySelectorAll('iframe')) {
        let doc = null;
        try { doc = f.contentDocument; } catch { doc = null; }   // 跨域会抛，跳过
        if (doc && doc.body) {
            const 命中 = 在文档里找(doc, 记号, 排除选择器);
            if (!命中) continue;
            // 框里的折叠/选项卡也得替用户打开，不然"找到了"还是看不见
            try { 展开框架内(命中); } catch { /* ignore */ }
            try { 命中.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch { /* ignore */ }
            return f;
        }
        // 摸不到的框（sandbox 不给 allow-same-origin 时是"不透明来源"）：
        // 里面的 DOM 读不到，但**出生文本**还在 srcdoc 属性上，用它判"那句话确实在这个框里"。
        // 这样至少能把框摆到眼前、并如实告诉用户"在脚本自己的框里"。
        const 底 = f.getAttribute('srcdoc') || '';
        if (底 && 底.indexOf(记号) >= 0) {
            try { f.dataset.ofaiOpaque = '1'; } catch { /* ignore */ }
            try { f.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch { /* ignore */ }
            return f;
        }
    }
    return null;
}

/** 在 iframe 自己的文档里把藏住命中项的东西打开（同源才走得到这里）。 */
function 展开框架内(命中) {
    for (let node = 命中; node && node.nodeType === 1; node = node.parentElement) {
        if (node.tagName === 'DETAILS' && !node.open) node.open = true;
        let cs;
        try { cs = getComputedStyle(node); } catch { return; }
        if (cs.display === 'none' || node.hasAttribute('hidden')) {
            node.removeAttribute('hidden');
            node.style.setProperty('display', 'block', 'important');
        }
    }
}

/** 在一段文本里找"最像落点"的元素（先本页，再同源 iframe）。 */
export function 找文本元素(记号, 排除选择器 = '.ofai-msg') {
    return 在文档里找(document, 记号, 排除选择器) || 在框架里找(记号, 排除选择器);
}

/**
 * 验收：正文承诺的东西，现在真的在屏幕上吗？
 *
 * @param {object} it  parseJumpHref 的产物
 * @param {object} [opts] { 记号: [额外要看的原文] }
 * @returns {Promise<{ok:boolean, el?:Element, 为什么?:string}>}
 */
function 阶段(s) {
    if (!(window.__ofaiJumpDebug)) return;
    try {
        const o = JSON.parse(document.documentElement.getAttribute('data-ofai-verify') || '{}');
        (o.走 = o.走 || []).push(String(s).slice(0, 40));
        document.documentElement.setAttribute('data-ofai-verify', JSON.stringify(o));
    } catch { /* ignore */ }
}

async function 验收落地_实现(it, opts = {}) {
    const 候选 = 取落点();
    try { document.documentElement.setAttribute('data-ofai-verify', JSON.stringify({ 候选: 候选.length, hl: (it && it.hl) || '', 注: opts.记号 || [] })); } catch { }
    const 记号 = [];
    // 引文就是最硬的承诺：正文说"写着 XXX 的那处"，屏幕上就得有 XXX
    if (it && it.hl) 记号.push(String(it.hl).trim());
    for (const k of (opts.记号 || [])) if (k) 记号.push(String(k).trim());
    // 模型给的"打开什么"的线索：`?text=` / `?label=` / `?panel=`
    const 线索 = [it && it.text, it && it.panel].map((s) => String(s || '').trim()).filter(Boolean);

    // 没登记落点 = 这次跳转本来就不该有落点（跑脚本、开关面板之类），不当失败
    if (!候选.length && !记号.length) return { ok: true, 为什么: '' };

    for (let round = 0; round < 4; round++) {
        for (const el of 候选) {
            if (!屏内可见(el)) continue;
            // 候选自己就在屏上时也要"点亮那句"：世界书目类跳转登记的是条目行/文本框，
            // 面板一开它就可见，于是以前直接 return —— 用户看到的是一个停在开头的 textarea，
            // 正文说的那句在几百行下面。这里补一次选中。
            for (const t of 记号) {
                if (选中字段里的字(el, t)) break;
                const 里面 = el.querySelector && el.querySelector('textarea, input');
                if (里面 && 选中字段里的字(里面, t)) break;
            }
            // 「展示：直达编辑弹窗」= 光标直接落在编辑区里，不用用户再点一下
            if (it && /编辑|弹窗|直达/.test(String(it.展示 || ''))) {
                const f = (el.matches && el.matches('textarea, input')) ? el : (el.querySelector && el.querySelector('textarea, input'));
                if (f) { try { f.focus({ preventScroll: true }); } catch { /* ignore */ } }
            }
            // 承诺的那句如果**不在**这个可见候选里，说明它还在一个没被打开的壳里
            // （脚本弹窗是"点了才存在"的）。先别急着算成功：按模型给的名字去点一下开关。
            if (记号.length) {
                const 见 = 兑现了(记号);
                if (见) { 选中字段里的字(见, 记号[0]); return { ok: true, el: 见 }; }
                const 开了 = await 试开并找(线索, 记号);
                if (开了) return { ok: true, el: 开了 };
                continue;   // 承诺没兑现 = 不算到，继续下一轮去揭示/展开
            }
            return { ok: true, el };
        }
        // 有承诺内容就先按内容找：内容在哪，落点就该在哪（比"我们以为的目标"更可信）
        for (const t of 记号) {
            const 命中 = 找文本元素(t);
            if (!命中) continue;
            if (!候选.includes(命中)) 候选.unshift(命中);
            if (屏内可见(命中)) { 选中字段里的字(命中, t); return { ok: true, el: 命中 }; }
        }
        // 都不在屏内：把所有候选挨个"弄出来"（展开/开弹窗/滚）
        let 动过 = false;
        for (const el of 候选) {
            if (!el || !el.isConnected) continue;
            try {
                // 这一招会点开关、展开祖先：酒馆的面板一旦在展开时重排，个别元素会把 await 卡住。
                // 卡住 = 用户点了没反应（最糟的一种）。所以给它一个硬上限，超时就当没打开。
                const 揭示成了 = await Promise.race([
                    揭示(el, { 记号: 记号 }),
                    sleep(2600).then(() => 'timeout'),
                ]);
                // 揭示自己说"没成"不等于事情没办成：它只按"这个元素在不在屏"判，而
                // 折叠块/选项卡里那句往往在揭示动作之后才拿到尺寸（它量得太早 → 返回 false，
                // 但 details 确实已经 open、那句确实已经露出来了）。所以这里一律回头复量一次。
                if (记号.length) {
                    const 见 = 兑现了(记号);
                    if (见) { 选中字段里的字(见, 记号[0]); return { ok: true, el: 见 }; }
                }
                if (揭示成了) {
                    // 揭示成功 ≠ 承诺兑现：候选可能只是个"打开按钮"，真正那句还没被创建。
                    if (记号.length) {
                        const 开了 = await 试开并找(线索, 记号);
                        if (开了) return { ok: true, el: 开了 };
                        continue;   // 展开了但承诺仍没露面：继续下一轮，别急着报成功
                    }
                    return { ok: true, el };
                }
                动过 = true;
            } catch { /* ignore */ }
        }
        if (!动过) break;
        await sleep(180);
    }
    // ── 最后一招：目标**还没被创建**的话，先把它的开关点开 ─────────────────
    //
    // 脚本弹窗常常是"点了才存在"：`<div id="pop">` 都不在，等 launcher 被点才
    // `document.body.append(...)` / `callGenericPopup(...)`。这时候按原文找、按落点揭示
    // 都是空转，屏幕上什么也不会发生。模型给的 `?text=` / 面板名就是我们唯一知道的线索：
    // 拿它去匹配按钮文字/aria-label/title，点一次，再找一遍。
    // 只点**看得见的**、按名字对得上的按钮，最多 3 个，不瞎点。
    {
        const 开了 = await 试开并找(线索, 记号);
        if (开了) return { ok: true, el: 开了 };
    }
    const 在页面上 = 候选.some((el) => el && el.isConnected);
    // 沙箱框（沙箱没给 allow-same-origin）里的东西读不到 DOM，只能把框摆到眼前。
    // 这种情况要说清楚"在框里"，别让用户以为是自己的浏览器出了问题。
    const 隔离框 = 候选.find((el) => el && el.isConnected && el.tagName === 'IFRAME' && el.dataset && el.dataset.ofaiOpaque === '1');
    if (隔离框) {
        return { ok: true, el: 隔离框, 为什么: '内容在脚本自己的隔离框里，已把那个框摆到眼前' };
    }
    return {
        ok: false,
        为什么: 在页面上
            ? '目标在页面里，但没能让它出现在屏幕上（可能被你上面打开的东西挡住了）'
            : '界面上找不到这个位置',
    };
}

/** 验收的门面：把结果写在 <html data-ofai-verify> 上，出问题时一眼能看到
 *  "这次到底有没有候选、记的什么记号"。控制台不可靠：酒保自己的 logger 会接管 console。 */
export async function 验收落地(it, opts = {}) {
    // 这一层抛异常 = 点了没反应（调用方那个 await 没有 try）。所以这里必须自己兜住：
    // 记下错误、当作"没落地"，让上层去开预览窗，而不是静默什么都不发生。
    let r;
    try {
        r = await 验收落地_实现(it, opts);
    } catch (e) {
        try {
            document.documentElement.setAttribute('data-ofai-verify', JSON.stringify({
                报错: String((e && e.message) || e).slice(0, 120),
                栈: String((e && e.stack) || '').split('\n').slice(1, 3).join(' <- ').replace(/https?:\/\/[^/]+/g, '').slice(0, 240),
            }));
        } catch { /* ignore */ }
        return { ok: false, 为什么: '验收这一步出错：' + String((e && e.message) || e).slice(0, 80) };
    }
    try {
        const 前 = document.documentElement.getAttribute('data-ofai-verify') || '{}';
        const o = JSON.parse(前);
        o.ok = !!r.ok; o.为什么 = r.为什么 || ''; o.落点 = r.el ? (r.el.id || r.el.tagName) : '';
        document.documentElement.setAttribute('data-ofai-verify', JSON.stringify(o));
    } catch { /* ignore */ }
    return r;
}