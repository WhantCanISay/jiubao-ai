/* 「转一圈」反馈：图标自转 360°，顺手震一下。
 *
 * 为什么不是变色闪烁：刷新是个**正在干活**的动作，转一圈是这个动作本身的隐喻
 * （转盘、加载环、风扇），而且它在手指点下去之后才开始 —— 用户看到的是"它在转"，
 * 不是"它闪了一下"。颜色闪烁更像"选中/切换"（眼睛那颗才该那样）。
 *
 * 震动只做一次、很短（默认 12ms）：这是"我收到了"的触觉回执，
 * 不是提示音那种打断。iOS Safari 没有 navigator.vibrate，静默跳过。
 *
 * 两条都是"别打断这一圈"：
 *
 * 1. **收尾跟着动画走，不跟着时钟走**。早先的兜底是 `setTimeout(时长 + 120)`，
 *    可动画真正的起点是下一帧（忙的时候能晚一百多毫秒），于是兜底先到 ——
 *    类名被摘掉，正在播的动画被 cancel，图标停在一半。现在用动画自己的
 *    `finished` 承诺收尾，计时器只当"根本没起来动画"时的保险，还给得很宽。
 * 2. **连点不重置角度**。点第二下时只记一笔"还欠一圈"，等当前这圈自然播完再接上
 *    （最多补一圈：连点十下也只在两圈内收住）。早先"每次点击都从 0° 重开"的写法，
 *    在第二圈中途会看得见图标"跳回起点"，像卡了一下。
 */

const 类名 = 'ofai-spin';
const 动画名 = 'ofai-spin-360';

/** 每个元素一份状态：这一圈结束没有、有没有欠着一圈。 */
const 状态 = new WeakMap();

function 震一下(ms) {
    try {
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate(Number(ms) || 12);
        }
    } catch { /* 有些 WebView 里 vibrate 会抛（没权限），震动失败不影响刷新 */ }
}

/** 把这一圈的类名挂上（先摘再挂，动画才会从 0° 起跑）。 */
function 起跑(el, 时长) {
    el.classList.remove(类名);
    // 读一次布局属性即可把样式结算掉（void el.offsetWidth 的等价写法，但不会触发 linter 抱怨）
    void el.getBoundingClientRect().width;
    if (时长) el.style.setProperty('--ofai-spin-ms', String(时长) + 'ms');
    else el.style.removeProperty('--ofai-spin-ms');
    el.classList.add(类名);
}

/**
 * 让某个元素的图标转一圈。
 *
 * 已经在转的时候**不会打断它**：只记一笔，等这一圈播完再补一圈。
 *
 * @param {Element|null} el 承载动画的元素（通常是那颗按钮，或里面的 svg）
 * @param {{震动?: boolean, 毫秒?: number, 时长?: number}} [opts]
 * @returns {boolean} 这次调用是否立刻起了动画（排队/元素不存在时返回 false）
 */
export function 转一圈(el, opts = {}) {
    if (!el || typeof el.classList === 'undefined') return false;

    if (opts.震动 !== false) 震一下(opts.毫秒);

    const 旧 = 状态.get(el);
    if (旧 && !旧.完结) {
        // 正在转：欠一圈，等它自己播完再接，不重置角度
        旧.欠 = true;
        return false;
    }

    const 时长 = Number(opts.时长) || 560;
    const 本圈 = { 欠: false, 完结: false };
    状态.set(el, 本圈);
    起跑(el, Number(opts.时长) || 0);

    let 兜底 = 0;
    const 收尾 = () => {
        if (本圈.完结) return;      // finished / 兜底计时器，只认第一个
        本圈.完结 = true;
        if (兜底) { clearTimeout(兜底); 兜底 = 0; }
        el.classList.remove(类名);
        if (本圈.欠) {
            /* 欠着的那一圈立刻接上，不再震动（震动是"点击"的回执，点击时已经给过）。 */
            本圈.欠 = false;
            状态.delete(el);
            转一圈(el, { ...opts, 震动: false });
        } else {
            状态.delete(el);
        }
    };

    /* ⚠ 不挂 animationend / animationcancel 监听。
     *
     * 踩过的坑：补的那一圈是**在上一圈的结束事件里**起跑的，而这一次
     * nimationend 的派发可能还在队列里没走完 —— 等它一到，就落到了新一圈刚挂上的
     * 监听器上，于是新一圈刚开始就被当成"结束了"，类名被摘掉、动画被 cancel，
     * 看上去就是"第二圈根本没转"。
     * 只认动画对象自己的 inished，就不存在认错人这回事。
     */

    /* 按动画自己的结束时刻收尾 —— 这才是"播完"的定义。
     * 刚挂上类名时 getAnimations() 可能还没建出动画对象（样式还没结算），
     * 所以读不到就等到下一帧再看一眼。 */
    const 等动画收尾 = (试) => {
        if (!el.isConnected) { 收尾(); return; }
        const a = typeof el.getAnimations === 'function'
            ? el.getAnimations().find((x) => x.animationName === 动画名 || !x.animationName)
            : null;
        if (a && typeof a.finished === 'object' && a.finished) {
            a.finished.then(收尾, 收尾);
            return;
        }
        if (试 < 2) requestAnimationFrame(() => 等动画收尾(试 + 1));
        // 真的一点动画都起不来（display:none、样式没加载）：交给下面的兜底计时器
    };
    等动画收尾(0);

    /* 兜底只为"动画压根没起来"（后台标签页不跑动画、那条 CSS 没加载…）：
     * 给得比一圈宽得多，绝不抢在动画结束之前摘类名。 */
    兜底 = setTimeout(收尾, 时长 + 1500);
    return true;
}
