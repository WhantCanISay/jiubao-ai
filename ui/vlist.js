/**
 * 窗口化几何 —— 把"一维行表"变成"只画看得见那几十行 + 上下两块垫片"。
 *
 * 为什么单独抽出来：这个插件里有两处列表是**全量渲染**的（文件列表、对话流），
 * 也就是"有多少条就画多少个 DOM"。文件 1212 个的时候是 2 万节点、一次画近 1 秒；
 * 对话 300 条是 4294 节点、一轮重画 23ms、首画 400ms。而这两处要的东西其实一样：
 *
 *   ① 一要"总高"（不然滚动条长度是假的，滚不到底）；
 *   ② 二要"现在该画哪几行"（视口 + 过扫）；
 *   ③ 三要"垫片"把没画的那部分高度顶出来（上垫片 + 下垫片）；
 *   ④ 四要"行高缓存"：行高只有画出来才知道，画出来就得记住，下次切回来直接复用；
 *   ⑤ 五要"垫片变化时不许把内容顶走"：改了上垫片就要把 scrollTop 同步加回去。
 *
 * 这个模块只负责 ①②③④⑤ 的**几何**，不负责造行 —— 行是调用方自己造的，
 * 造完带上 `dataset.vlistI = 行号` 即可。这样两处列表各自的渲染逻辑一行都不用改。
 *
 * 用法：
 *   const 窗 = 装窗口表({
 *       容器,                                   // 那个 overflow:auto 的滚动容器
 *       行数: () => rows.length,
 *       行键: (i) => rows[i].path,              // 行高的缓存键；换键 = 换缓存
 *       估行高: () => 30,                       // 还没量过的行按这个估
 *       过扫: 8,                                // 视口上下各多画几行，抵挡快滚
 *       小表阈值: 60,                           // ≤ 这么多行就整表画完，不进窗口
 *       铺: (可见, 全量) => { ...造行/收行... },  // 把容器里改成"只有这几行"，每行带 data-vlist-i
 *   });
 *   窗.刷新();            // 重算可见范围 → 铺 → 量高 → 铺垫（幂等，可随便调）
 *   窗.重置();            // 换了一批数据：清行高缓存
 *   窗.滚到行(i);         // 已知行高的话能精确落位；未知就先落个大概，画出来后再校一次
 *
 * 关掉：`<html data-ofai-vlist="0">` → 一律整表画（跟改造前一模一样，出事能退回去）。
 */

const 垫片类名 = 'ofai-vpad';

function 造垫片() {
    const d = document.createElement('div');
    d.className = 垫片类名;
    d.setAttribute('aria-hidden', 'true');
    return d;
}

export function 装窗口表(opt) {
    const 容器 = opt.容器;
    if (!容器) throw new Error('装窗口表：没有容器');
    const 行数 = () => Math.max(0, Number(opt.行数() || 0) | 0);
    /** 没量过的行按估高算。允许按行号估（对话流按正文长度估，比一个常数准得多）。 */
    /**
     * 估高了没有？**用实测反推**。
     *
     * 现场（2026-12-03，手机上 49 条会话）：估出来总高 89,850px，实测行高加起来只有 17,256px
     * —— 差 5 倍。原因是"按正文字数估"和"渲染时折叠/截断"根本不是一回事：
     * 一条 3000 字的工具消息估成 2000 多 px，实际收起只有 44px。
     * 于是列表下方留着一大片空白（垫片按估高撑出来的），滚起来像掉进空洞。
     *
     * 修法不是把公式调准（以后折叠规则一改又会偏），而是让表**自己学**：
     * 每次量到真行高，就记一个 实测 / 原始估计 的比值；之后没量过的行按中位比值折算。
     * 只认 60px 以上的样本（太矮的行比值噪声大），只取中位数（个例不带动全表）。
     */
    // 单一个全局比值不够：短的对话消息几乎不用折（比值≈1），长的工具消息被折叠/截断
    // （比值能到 0.1）。混在一起取中位数，两头都不准。所以按"原始估计高度"分档学。
    const 分档边 = [200, 600, 1500];      // 4 档；档内样本够 2 条就用自己的比值
    const 比样本 = [];                    // 全局样本
    const 档样本 = [[], [], [], []];
    const 档号 = (e) => (e < 分档边[0] ? 0 : e < 分档边[1] ? 1 : e < 分档边[2] ? 2 : 3);
    const 中位 = (arr) => {
        const s = arr.slice().sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)] || 1;
    };
    function 系数(est) {
        const 档 = typeof est === 'number' ? 档样本[档号(est)] : null;
        const pick = 档 && 档.length >= 2 ? 中位(档) : (比样本.length >= 3 ? 中位(比样本) : 1);
        return Math.min(1.5, Math.max(0.08, pick || 1));
    }
    const 估原 = (i) => Math.max(4, Number(opt.估行高 ? opt.估行高(i) : 30) || 30);
    const 估 = (i) => {
        const e = 估原(i);
        const k = 系数(e);
        if (k === 1) return e;
        return Math.max(4, Math.round(e * k));
    };
    const 过扫 = Math.max(0, Number(opt.过扫 == null ? 8 : opt.过扫) | 0);
    const 小表阈值 = Math.max(0, Number(opt.小表阈值 == null ? 60 : opt.小表阈值) | 0);

    const 上垫 = 造垫片();
    const 下垫 = 造垫片();
    let 键表 = [];
    let 高表 = new Map();     // 键 → 实测行高
    let 上次宽 = -1;
    let 上次可见 = [0, 0];
    let 全量中 = false;
    let 上次结算窗 = null;      // 上一次结算时的窗口（判"是不是同一窗被重新量高"）
    let 滚帧 = 0;
    let dead = false;
    let 贴底递归 = 0;
    let 扩窗次数 = 0;
    let 上次滚动顶 = null;       // 上一次滚动事件的真实位置：用于判断用户是在往下还是往上走
    let 铺行中 = false;          // opt.铺 内可能同步触发正文填充→量并垫；那会儿垫片/窗口尚未结算完，不能锚定
    const 最大跨度 = 160;        // 连续滑动时允许保留的测量行上限，超过就走居中的远端跳转
    const 明细 = { 铺次: 0, 量次: 0, 量行: 0, 校正: 0, 估高: 0, 窗口: [0, 0], 总高: 0, 行数: 0 };
    // 滚动位置被谁改过：最近 30 条。诊断"滚到一半位置被弹走"这类问题全靠它。
    const 日志 = [];
    const 记 = (why, 顶前后, 差, 窗) => {
        日志.push({ why, 前: Math.round(顶前后[0]), 后: Math.round(顶前后[1]), 差: Math.round(差 || 0), 窗: 窗 ? 窗.join('-') : '' });
        if (日志.length > 30) 日志.shift();
    };
    /**
     * 几何补偿只能走这里。调用方（对话流）会把这种写入认成程序性变化，
     * 不把它存成“用户此刻的滚动进度”，也不当成新的手势。
     */
    function 写顶(t) {
        const 原 = 容器.scrollTop || 0;
        if (Math.abs(原 - t) < .5) return 原;
        容器.scrollTop = t;
        const 到 = 容器.scrollTop || 0;
        try { 容器.__ofaiVirtProgrammaticTop = 到; } catch { /* ignore */ }
        return 到;
    }
    let 滚监听 = null;
    let 大监听 = null;

    function 关掉窗口化() {
        return document.documentElement.dataset.ofaiVlist === '0';
    }

    function 同步键() {
        const n = 行数();
        if (键表.length === n) return false;      // 行数没变就沿用（键会变的情况由 重置() 兜）
        键表 = new Array(n);
        for (let i = 0; i < n; i++) 键表[i] = String(opt.行键(i));
        return true;
    }

    const 行高 = (i) => {
        const h = 高表.get(键表[i]);
        return h == null ? 估(i) : h;
    };

    /** 全表总高（估的行按估高算）。行数是几百到几千，线性扫一遍就够，别为它搞树状数组。 */
    function 总高() {
        let s = 0;
        for (let i = 0; i < 键表.length; i++) s += 行高(i);
        return s;
    }

    /** 偏移 y 落在第几行（从上往下累加，遇到第一个"底边超过 y"的行就返回）。 */
    function 定位(y) {
        let acc = 0;
        for (let i = 0; i < 键表.length; i++) {
            const h = 行高(i);
            if (acc + h > y) return i;
            acc += h;
        }
        return Math.max(0, 键表.length - 1);
    }

    /**
     * 画出来的那一段有没有盖住视口。返回 null 表示盖住了，否则返回还缺哪一头。
     * 用 DOM 实测（不是算出来的），因为出问题的正是"算的和画的对不上"。
     */
    function 覆盖缺口() {
        const 视 = 容器.clientHeight || 0;
        if (视 <= 0) return null;
        const br = 容器.getBoundingClientRect();
        const 顶 = 容器.scrollTop || 0;
        let lo = Infinity, hi = -Infinity;
        for (const el of 容器.children) {
            if (!el.dataset || el.dataset.vlistI == null) continue;
            const r = el.getBoundingClientRect();
            if (!r.height) continue;
            lo = Math.min(lo, r.top - br.top + 顶);
            hi = Math.max(hi, r.bottom - br.top + 顶);
        }
        if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { top: true, bottom: true };
        const 缺上 = lo > 顶 + 2;
        const 缺下 = hi < 顶 + 视 - 2;
        return (缺上 || 缺下) ? { top: 缺上, bottom: 缺下 } : null;
    }

    /** 视口顶部落在第几行、行内偏移多少。 */
    function 取锚() {
        const 顶 = Math.max(0, 容器.scrollTop || 0);
        let acc = 0;
        for (let i = 0; i < 键表.length; i++) {
            const h = 行高(i);
            if (acc + h > 顶) return { i, off: 顶 - acc };
            acc += h;
        }
        return { i: Math.max(0, 键表.length - 1), off: 0 };
    }

    /** 真实 DOM 里第一个还露在视口里的行；异步正文长高时拿它当视觉锚，不拿估算坐标当锚。 */
    function 取视口锚() {
        const br = 容器.getBoundingClientRect();
        for (const el of 容器.children) {
            if (!el.dataset || el.dataset.vlistI == null) continue;
            const r = el.getBoundingClientRect();
            if (r.height > 0 && r.bottom > br.top + 1) return { el, 偏移: r.top - br.top };
        }
        return null;
    }

    /** 把锚行按**当前**行高放回视口顶部；返回落到的 scrollTop。 */
    function 放锚(锚) {
        if (!锚 || !键表.length) return 容器.scrollTop || 0;
        const i = Math.max(0, Math.min(键表.length - 1, 锚.i));
        let acc = 0;
        for (let k = 0; k < i; k++) acc += 行高(k);
        const 行 = 行高(i);
        const t = Math.max(0, Math.round(acc + Math.max(0, Math.min(锚.off || 0, 行 - 1))));
        return 写顶(t);
    }

    function 算可见() {
        const n = 键表.length;
        if (!n) return [0, 0];
        const 视 = 容器.clientHeight || 0;
        const 顶 = Math.max(0, 容器.scrollTop || 0);
        if (视 <= 0) return [0, Math.min(n, 小表阈值 || 20)];   // 还没挂上/被隐藏：画一小段就够
        const 首 = 定位(顶);
        let acc = 0;
        let 末 = 首;
        for (let i = 首; i < n; i++) {
            acc += 行高(i);
            末 = i + 1;
            if (acc >= 视) break;
        }
        const a = Math.max(0, 首 - 过扫);
        return [a, Math.min(n, 末 + 过扫)];
    }

    /** 把垫片写到位。返回上下垫片高度（给"校正 scrollTop"用）。 */
    function 铺垫() {
        const vis = 上次可见;
        let 上 = 0;
        for (let i = 0; i < vis[0]; i++) 上 += 行高(i);
        let 下 = 0;
        for (let i = vis[1]; i < 键表.length; i++) 下 += 行高(i);
        if (上垫.parentNode !== 容器) 容器.insertBefore(上垫, 容器.firstChild);
        if (下垫.parentNode !== 容器) 容器.appendChild(下垫);
        // 顺序兜一下：垫片必须一直待在两头
        if (容器.firstChild !== 上垫) 容器.insertBefore(上垫, 容器.firstChild);
        if (容器.lastChild !== 下垫) 容器.appendChild(下垫);
        const s = Math.round(上) + 'px';
        const x = Math.round(下) + 'px';
        if (上垫.style.height !== s) 上垫.style.height = s;
        if (下垫.style.height !== x) 下垫.style.height = x;
        上垫.style.display = 上 > 0 ? '' : 'none';
        下垫.style.display = 下 > 0 ? '' : 'none';
        return { 上, 下 };
    }

    /**
     * 量已经画出来的那些行，把真行高记进缓存。
     * 一次 `getBoundingClientRect()` 读一批，只触发一次布局。
     */
    function 量已画() {
        明细.量次++;
        const 新 = [];
        const kids = 容器.children;
        for (let k = 0; k < kids.length; k++) {
            const el = kids[k];
            const v = el.dataset ? Number(el.dataset.vlistI) : NaN;
            if (!Number.isFinite(v)) continue;
            // 对话流的骨架只是按估高撑版面，不是真行高；这时记进高表会让正文填入后的整段前缀假性缩水。
            if (el.dataset.vlistPending === '1') continue;
            const h = el.getBoundingClientRect().height;
            if (!h) continue;                        // display:none 量不到，下次再量
            const key = 键表[v];
            if (key == null) continue;
            const 旧 = 高表.get(key);
            明细.量行++;
            if (旧 == null) {
                // 第一次量到这一行：记一个"实测/估"样本，给 系数() 学
                const e = 估原(v);
                if (e >= 60 && h > 0) {
                    const r = h / e;
                    比样本.push(r);
                    if (比样本.length > 60) 比样本.shift();
                    const 档 = 档样本[档号(e)];
                    档.push(r);
                    if (档.length > 20) 档.shift();
                }
            }
            if (旧 == null || Math.abs(旧 - h) > 0.5) { 高表.set(key, h); 新.push(v); }
        }
        return 新;
    }

    /**
     * 铺 + 量 + 铺垫 + 校正。
     *
     * `保留进度` 只在"**窗口没变**、只是某几行的高度被重新量出来"时才有意义：
     * 上垫片变了多少，就把 scrollTop 补多少，视口里的内容才不会跳。
     * 窗口本身变了（用户滚了、或者调用方换了位置）时绝对不能补 ——
     * 那时 scrollTop 是新位置，垫片差值反映的是"新版面和新位置"，再补一次等于把位置拖走
     * （实测症状：滚到中段被弹回 0）。所以校正的判据是 `同窗`。
     */
    function 结算({ 保留进度 = true } = {}) {
        if (dead) return;
        明细.铺次++;
        const vis = 上次可见;
        const 同窗 = !!上次结算窗 && 上次结算窗[0] === vis[0] && 上次结算窗[1] === vis[1];
        const 旧上垫 = parseFloat(上垫.style.height) || 0;
        const 旧顶 = 容器.scrollTop || 0;
        /* 锚：视口顶部现在是哪一行、行内偏移多少。
         * 这一条是"滚到这里却没有内容"的根治办法 —— 估高/学习系数一变，前面所有行的累计高度就变，
         * 可 scrollTop 还停在旧位置，于是刚画出来的那一块整体跑到视口外面，用户看到一片空白。
         * 每次重画都记下锚行，画完按**新行高**把它放回视口顶部，位置就不会漂。 */
        // 用户滚动那条路是 保留进度:false，可它同样会「画完就空」—— 所以锚一律取，
        // 只在 scrollTop 没被别处改过时才回放（见下面的 放锚 分支）。
        const 锚 = 全量中 ? null : 取锚();
        const 旧总 = 容器.scrollHeight || 0;
        const 旧视 = 容器.clientHeight || 0;
        const 贴底前 = 旧总 > 0 && (旧顶 + 旧视) >= 旧总 - 4;
        铺行中 = true;
        try { opt.铺(vis, 全量中); } finally { 铺行中 = false; }
        量已画();
        const 垫 = 铺垫();
        上次结算窗 = [vis[0], vis[1]];
        if (保留进度 && !全量中 && 同窗) {
            const 差 = 垫.上 - 旧上垫;
            if (Math.abs(差) >= 1 && (容器.scrollTop || 0) === 旧顶) {
                写顶(Math.max(0, 旧顶 + 差));
                明细.校正++;
                记('结算校正', [旧顶, 容器.scrollTop], 差, vis);
            }
        }
        // 按锚行重放位置（比"上垫差值"更硬：整窗换了位置也能对回来）
        // 覆盖检查：画出来的这一块必须**盖住视口**。估高再怎么偏，只要没盖住就多画几行，
        // 宁可多画也不要让用户对着空白（现场：滚到 50% 时视口里一行都没有）。
        if (!全量中 && 扩窗次数 < 2) {
            const 缺 = 覆盖缺口();
            if (缺) {
                扩窗次数++;
                try {
                    const n = 键表.length;
                    const 加 = 12;
                    上次可见 = [
                        Math.max(0, Math.min(vis[0], 上次可见[0] - (缺.top ? 加 : 0))),
                        Math.min(n, Math.max(vis[1], 上次可见[1] + (缺.bottom ? 加 : 0))),
                    ];
                    铺行中 = true;
                    try { opt.铺(上次可见, false); } finally { 铺行中 = false; }
                    量已画();
                    铺垫();
                    明细.校正++;
                    记('扩窗', [旧顶, 容器.scrollTop || 0], 0, 上次可见);
                } finally { 扩窗次数--; }
            }
        }
        if (锚 && !全量中 && !贴底前 && (容器.scrollTop || 0) === 旧顶) {
            const 新顶 = 放锚(锚);
            if (Math.abs(新顶 - 旧顶) >= 2) { 明细.校正++; 记('锚回位', [旧顶, 新顶], 新顶 - 旧顶, vis); }
        }
        /* 原本就贴着底、而这一窗又已经画到底 → 量完真高以后总高会变，位置就短了一截
         * （文件列表实测差 1600+px：估 28px/行，真行有折行的 44px）。
         * 这种情况**必须**重新贴到底，否则"滚到底了却看不见最后一个文件"。 */
        if (!全量中 && 贴底前 && vis[1] >= 键表.length) {
            写顶(容器.scrollHeight);
            明细.校正++;
            记('贴底', [旧顶, 容器.scrollTop], 0, vis);
        }
        /* 原本贴着底，可这一窗**没画到底**（估高偏大时，最大 scrollTop 映射到的行号会比真实的靠前）
         * —— 用户看到的就是"消息下面一大片空白"。这里重新贴一次底并重算窗口，
         * 只在这种情况下做一次（贴底递归 防自己套自己）。 */
        if (!全量中 && 贴底前 && vis[1] < 键表.length && 贴底递归 < 2) {
            贴底递归++;
            try {
                写顶(容器.scrollHeight);
                上次可见 = 算可见();
                结算({ 保留进度: false });
            } finally { 贴底递归--; }
            return;
        }
        明细.窗口 = [vis[0], vis[1]];
        明细.总高 = Math.round(全量中 ? 0 : 总高());
        明细.行数 = 键表.length;
        明细.估高 = 估(vis[0]);
        // 明细打到 dataset 上：诊断脚本（和以后排查现场）直接读 DOM 就能看到，
        // 不用去摸模块内部状态。
        try { 容器.dataset.ofaiVirt = JSON.stringify(明细); } catch { /* ignore */ }
        上次滚动顶 = 容器.scrollTop || 0;
    }

    /**
     * 一次性的"校尺"：把整表铺一遍、把每行真高量下来，然后再回到窗口模式。
     *
     * 为什么值得：估高再准也总有偏差，而偏差直接变成列表下方的空白（用户实测 89,850px 的
     * 估高 vs 17,256px 的真内容）。会话列表通常几十条，一次全铺再量，代价是几百毫秒，
     * 换来的是一整轮会话里**零估算**——垫片高度全是真的。上百条（>120）就不铺了，
     * 交给分档比值慢慢学。
     */
    let 校准过 = false;
    function 校尺一遍() {
        if (校准过) return;
        const n = 键表.length;
        if (n <= 小表阈值 || n > 120) return;
        校准过 = true;
        const 原 = 全量中;
        全量中 = true;
        try {
            铺行中 = true;
            try { opt.铺([0, n], true); } finally { 铺行中 = false; }
            量已画();
        } catch { /* 量不到就算了，后面还有比值兜底 */ }
        finally { 全量中 = 原; }
    }

    function 刷新({ 保留进度 = true } = {}) {
        if (dead) return;
        同步键();
        校尺一遍();
        全量中 = 关掉窗口化() || 键表.length <= 小表阈值;
        上次可见 = 全量中 ? [0, 键表.length] : 算可见();
        if (全量中) 上次结算窗 = null;
        结算({ 保留进度 });
    }

    /**
     * 手指连续向下滑时只把窗口往下接，向上滑时只往上接；离开视口足够远的已测行才从另一端收掉。
     *
     * 旧实现每跨过边界就按 `算可见()` 重新居中，已经量过的行从窗口顶端被挪进上垫片。
     * 只要新量的一行和估高差几像素，几十行的前缀误差就会让 `放锚()` 把 scrollTop 往回拨几百像素
     * （实测 32945 → 32449）。内容锚虽然贴住了，原生滚动/惯性却像被“倒带”。
     * 这里让已露出的行留在原地、新行只在行进方向那一端接上，垫片用已量过的真高结算，
     * 因而连续手势中没有需要回拨的几何差。大跨度拖动仍走原来的居中结算。
     */
    function 方向窗口(方向, 首, 末) {
        if (!方向 || !上次可见 || 上次可见[1] <= 上次可见[0]) return null;
        const n = 键表.length, 旧 = 上次可见, 要 = 算可见();
        if (方向 > 0) {
            if (首 < 旧[0] || 首 >= 旧[1]) return null;
            let lo = 旧[0], hi = Math.max(旧[1], 要[1], Math.min(n, 末 + 过扫));
            const 目标lo = Math.min(hi, 要[0]);
            while (lo < 目标lo && 高表.has(键表[lo])) lo++;
            return hi > lo && hi - lo <= 最大跨度 ? [lo, hi] : null;
        }
        if (末 > 旧[1] || 末 <= 旧[0]) return null;
        let lo = Math.max(0, Math.min(旧[0], 要[0])), hi = 旧[1];
        const 目标hi = Math.max(lo, 要[1]);
        while (hi > 目标hi && 高表.has(键表[hi - 1])) hi--;
        return hi > lo && hi - lo <= 最大跨度 ? [lo, hi] : null;
    }

    /**
     * 滚动 → 下一帧看一眼（一帧最多一次）。
     *
     * 关键：**不是**每次滚动都重铺。只要"现在的视口"还稳稳待在上次铺的那一段里
     * （上下各留过扫行当余量），就什么都不做 —— 否则流式输出那几帧里，
     * 每帧重铺都会把窗口边界挪一行，等于每帧重建一条消息（一条消息的 markdown+高亮 20~30ms）。
     */
    function onScroll() {
        if (dead || 全量中) return;
        if (滚帧) return;
        滚帧 = requestAnimationFrame(() => {
            滚帧 = 0;
            if (dead || 全量中) return;
            const n = 键表.length;
            const 视 = 容器.clientHeight || 0;
            if (!n || 视 <= 0) return;
            const 顶 = Math.max(0, 容器.scrollTop || 0);
            const 首 = 定位(顶);
            const 末 = Math.min(n, 定位(顶 + 视) + 1);
            const 余 = Math.max(1, 过扫);
            const 方向 = 上次滚动顶 == null ? 0 : (顶 > 上次滚动顶 ? 1 : (顶 < 上次滚动顶 ? -1 : 0));
            上次滚动顶 = 顶;
            // 视口（含一条消息的余量）完全落在已铺的窗口里 → 不用动
            if (首 >= 上次可见[0] + Math.min(余, 2) && 末 <= 上次可见[1] - Math.min(余, 2)) {
                明细.窗口 = [上次可见[0], 上次可见[1]];
                return;
            }
            上次可见 = 方向窗口(方向, 首, 末) || 算可见();
            结算({ 保留进度: false });
        });
    }

    function 重置({ 清缓存 = false } = {}) {
        键表 = [];
        上次可见 = [0, 0];
        if (清缓存) 高表 = new Map();
        else {
            // 数据换了但行键没变（同一个工作区刷新）：按当前键集裁一遍，别让缓存无限长
            const 留 = new Set();
            const n = 行数();
            for (let i = 0; i < n; i++) 留.add(String(opt.行键(i)));
            for (const k of [...高表.keys()]) if (!留.has(k)) 高表.delete(k);
        }
        刷新({ 保留进度: false });
    }

    /** 滚到第 i 行（顶部对齐）。行高还没的都是估的，先落个大概，等画出来再校一次。 */
    function 滚到行(i) {
        同步键();
        const n = 键表.length;
        if (!n) return 0;
        const k = Math.max(0, Math.min(n - 1, Number(i) | 0));
        let y = 0;
        for (let j = 0; j < k; j++) y += 行高(j);
        const 到 = 写顶(y);
        上次可见 = 全量中 ? [0, n] : 算可见();
        结算({ 保留进度: false });
        return 到;
    }

    function 滚到比例(p) {
        const 总 = 总高();
        const 视 = 容器.clientHeight || 0;
        const t = Math.max(0, Math.min(1, Number(p) || 0)) * Math.max(0, 总 - 视);
        const 到 = 写顶(t);
        上次可见 = 全量中 ? [0, 键表.length] : 算可见();
        结算({ 保留进度: false });
        return 到;
    }

    滚监听 = onScroll;
    容器.addEventListener('scroll', 滚监听, { passive: true });
    if (typeof ResizeObserver === 'function') {
        大监听 = new ResizeObserver(() => {
            if (dead) return;
            const w = 容器.clientWidth || 0;
            if (w > 0 && Math.abs(w - 上次宽) > 2) {
                上次宽 = w;
                高表 = new Map();          // 宽度变了，折行全变，缓存的行高全废
            }
            刷新({ 保留进度: false });
        });
        大监听.observe(容器);
    }

    return {
        刷新,
        重置,
        滚到行,
        滚到比例,
        /** 偏移落在第几行（调用方按需算"视口中线落在哪一条"）。 */
        定位,
        /** 量并垫前取一次真实 DOM 锚；调用方要先改 DOM 时用。 */
        取视口锚,
        /** 第 i 行现在多高（量过用实测，没量过用估）。 */
        行高: (i) => 行高(Math.max(0, Math.min(键表.length - 1, Number(i) | 0))),
        /**
         * 只重量 + 重垫，不重铺。给"内容正在原地填"这种场景用：
         * 元素还是那一批，只是高度变了，垫片得跟上。
         */
        量并垫(预取锚) {
            if (dead || 铺行中) return;
            const 旧顶 = 容器.scrollTop || 0;
            // 调用方在改 DOM **之前**就能把锚交进来；自己现取只能用于同步改高后、尚未改 DOM 的场景。
            const 锚前 = 预取锚 === undefined ? 取视口锚() : 预取锚;
            量已画();
            const 垫 = 铺垫();
            /* 不能按“上垫片差”补：下面长高跟垫片无关，按它补会把中段弹走。
             * 只认 DOM 的事实：填充前露在视口顶的那一行，填充后应仍是同一个屏幕偏移。
             * 它上方的骨架确实长高/缩水多少，才把 scrollTop 同向补多少；
             * 锚行自己的顶没动、或变化全在视口下方时位移是 0，不写滚动位置。 */
            if (锚前 && 锚前.el.isConnected && Math.abs((容器.scrollTop || 0) - 旧顶) < 1) {
                const r = 锚前.el.getBoundingClientRect();
                const 移 = (r.top - 容器.getBoundingClientRect().top) - 锚前.偏移;
                if (Math.abs(移) >= .5) {
                    const 到 = 写顶(旧顶 + 移);
                    if (Math.abs(到 - 旧顶) >= .5) { 明细.校正++; 记('填充锚定', [旧顶, 到], 到 - 旧顶, 上次可见); 上次滚动顶 = 到; }
                }
            }
            void 垫;
            明细.总高 = Math.round(全量中 ? 0 : 总高());
            try { 容器.dataset.ofaiVirt = JSON.stringify(明细); } catch { /* ignore */ }
        },
        可见: () => [上次可见[0], 上次可见[1]],
        总高,
        明细: () => ({ ...明细, 全量: 全量中, 日志: 日志.slice() }),
        全量中: () => 全量中,
        挂垫片: 铺垫,
        销毁() {
            dead = true;
            try { 容器.removeEventListener('scroll', 滚监听); } catch { /* ignore */ }
            try { if (大监听) 大监听.disconnect(); } catch { /* ignore */ }
            try { 上垫.remove(); } catch { /* ignore */ }
            try { 下垫.remove(); } catch { /* ignore */ }
        },
    };
}
