/**
 * 拖拽平滑器 —— 把"稀稀落落到达的指针采样"补成一条连续曲线。
 *
 * ── 为什么需要它 ─────────────────────────────────────────────────────────
 *
 * 实测（390×844，向页面注入 40 次、每次间隔 16ms 的触摸移动）：
 *
 *   条件                        显示帧间隔(中位)   输入采样间隔(中位)   采样最坏
 *   空闲                              4.2ms              29.1ms         55.7ms
 *   主线程每 40ms 忙 22ms              4.2ms              37.6ms         76.0ms
 *
 * 也就是说：屏幕一直在出新帧，可**输入采样在路上被合并掉了**，只剩三分之一。
 * 合并发生在浏览器进程里，页面拿不到被吃掉的那些点 —— 插件没办法阻止。
 *
 * 能改变的只有两件事：
 *   ① 事件回调里几乎不干活，只记一个坐标（省下的时间还给主线程）；
 *   ② 在两次采样之间自己补运动，并且补的时候看"采样到底有多稀"来决定补多少。
 *
 * 老写法是"来一个事件写一次 transform"：位置更新节奏就是 29~76ms，
 * 于是画面一格一格跳。手指明明在匀速走，看到的却是一顿一顿 ——
 * 用户会把它叫成"掉帧"，虽然掉的是采样不是帧。
 *
 * ── 怎么补 ───────────────────────────────────────────────────────────────
 *
 * 两个动作分开：
 *   · 采样 → 目标值：位置是**绝对值**，只认最新那一个；中间丢掉的本来就不用补。
 *   · 目标值 → 画出来的值：每帧朝目标追一段，追的比例按采样间隔自适应。
 *
 * 追的力度用时间常数 τ 表达（一阶低通）：
 *   k = 1 − e^(−dt/τ)，value += (goal − value) × k
 *   τ 小 → 贴着采样走，几乎不引入延迟；
 *   τ 大 → 更平顺，但落后手指。
 * 取 τ = 采样间隔中位数 × 0.55（下限 10ms）：
 *   采样密（≈8ms）→ τ≈10ms，等于直通，一帧都不多等；
 *   采样稀（≈38ms）→ τ≈21ms，把两次采样之间的空档铺满。
 *
 * 另外加一点**外推**：手指还在匀速走的时候，两次采样之间画面不该原地等着。
 * 按最近一次的速度往前推，最多推 maxLeadMs（默认 34ms）——
 * 宁可少推一点，也不要冲过手指再往回缩。
 *
 * ── 用它的地方要注意 ─────────────────────────────────────────────────────
 *
 * 落定（松手）时**必须** flush()：把画出来的值一步对齐到手指最后的位置，
 * 否则收尾动画会从一个永远追不上的位置起步，看起来像"松手又滑了一下"。
 */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function createDragSmoother({ apply, min = 0, max = Infinity, maxLeadMs = 34 } = {}) {
    let raf = 0;
    let running = false;
    let value = 0;           // 已经画出去的值
    let lastX = 0;           // 最新采样
    let lastT = 0;
    let prevX = 0;           // 上一次采样（算速度用）
    let prevT = 0;
    let gapMed = 16;         // 采样间隔中位数（指数滑动平均，别存整张表）
    let lastFrame = 0;
    let dir = 0;            // 这一笔手势最近一次真实位移方向；只用于折返时清速度估计

    const frame = (now) => {
        if (!running) return;
        const dt = lastFrame ? clamp(now - lastFrame, 1, 48) : 16;
        lastFrame = now;

        /* 目标 = 最新采样 + 一次外推。
         * 外推量跟"这一帧离上次采样多久"成正比，但封顶在 maxLeadMs，
         * 而且最多推半个采样间隔 —— 采样稀的时候推满，采样密的时候几乎不推。 */
        const age = lastT ? Math.min(64, now - lastT) : 0;
        const speed = (prevT && lastT > prevT) ? (lastX - prevX) / (lastT - prevT) : 0;
        const lead = Math.min(maxLeadMs, gapMed * 0.5);
        const goal = clamp(lastX + speed * Math.min(age, lead), min, max);

        const tau = Math.max(10, gapMed * 0.55);
        const k = 1 - Math.exp(-dt / tau);
        value += (goal - value) * k;
        if (Math.abs(goal - value) < 0.35) value = goal;   // 差得看不见了就直接对齐，别留尾巴
        apply(value);
        raf = requestAnimationFrame(frame);
    };

    return {
        /** 开始一次拖拽。initial 是当前已经画在屏幕上的位置。 */
        start(initial) {
            running = true;
            value = initial;
            lastX = initial;
            lastT = 0;
            prevX = initial;
            prevT = 0;
            gapMed = 16;
            lastFrame = 0;
            dir = 0;
            if (raf) cancelAnimationFrame(raf);
            raf = requestAnimationFrame(frame);
        },
        /** 事件回调里调这个：只记坐标和时间，不碰样式。 */
        feed(x, t = performance.now()) {
            if (prevT && t > prevT) {
                const g = clamp(t - prevT, 1, 120);
                gapMed = gapMed * 0.7 + g * 0.3;
            }
            prevX = lastX; prevT = lastT;
            lastX = x; lastT = t;
            /* 折返的第一个新采样不能拿“折返前”的速度继续外推：那会让画面先朝反方向多冲一段再追上手指，
             * 来回连续拖动时每次折返都顿一下。方向改变时清掉这一拍的速度估计，下一拍按新方向跟踪；
             * 正常同向拖动、阻力与低通参数都不变。 */
            const dx = x - prevX;
            if (Math.abs(dx) >= 0.05) {
                const nd = dx > 0 ? 1 : -1;
                if (dir && nd !== dir) {
                    prevX = lastX; prevT = lastT;   // speed=0，本帧 goal 就是最新手指位置
                }
                dir = nd;
            }
        },
        /** 松手：停掉补间，一步对齐到最终位置并画出去。 */
        flush(x) {
            running = false;
            if (raf) { cancelAnimationFrame(raf); raf = 0; }
            value = clamp(x === undefined ? lastX : x, min, max);
            apply(value);
        },
        /** 中途放弃（比如判定这次不是拖拽）：停掉，不再画。 */
        stop() {
            running = false;
            if (raf) { cancelAnimationFrame(raf); raf = 0; }
        },
        /** 现在画到哪儿了（测试和日志用）。 */
        /** 补间是不是正在跑。关闭方向是按需启动的（要等方向锁定），所以要能问。 */
        isRunning() { return running; },

        current() { return value; },
    };
}
