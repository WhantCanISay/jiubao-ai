/**
 * 手机端：软键盘收起时，把插件输入框的焦点也去掉。
 *
 * 为什么需要：手机上用返回键 / 键盘自带的"收起"按钮关掉键盘，输入框仍然拿着焦点。
 * 之后用户随手点一下别处、或页面重排，浏览器会因为"焦点还在输入框里"把键盘再弹出来，
 * 或者把输入框滚回可见区，画面跳来跳去。键盘收起 = 用户不打算继续输入，焦点应该一起放掉。
 *
 * 怎么判断"键盘收起了"：浏览器没有统一的键盘事件，能靠的只有 visualViewport 的高度。
 *   · 键盘弹出：可见区高度比"满高"矮了一大截（>= OPEN_DELTA）；
 *   · 键盘收起：之后高度又回到接近满高（与满高差 <= CLOSED_DELTA）。
 * 两条阈值之间留了空档（滞回），地址栏收放（约 50–100px）不会被当成键盘。
 * 只有**本次聚焦期间真的看到过键盘弹出**才会去掉焦点：外接键盘、或者程序聚焦但没弹键盘时，
 * 高度一直不变，焦点就一直保留。
 *
 * 只管插件自己的输入框（侧栏和插件弹窗里的 textarea / input / contenteditable），
 * 不碰酒馆自己的输入框。旋转屏幕（宽度变化）时重置判断，不会误去焦点。
 */

/** 高度比满高矮这么多才算"键盘弹出"。手机键盘通常 250px 以上。 */
export const OPEN_DELTA = 150;
/** 高度回到离满高这么近才算"键盘收起"。要比地址栏的高度变化宽松，比 OPEN_DELTA 小。 */
export const CLOSED_DELTA = 90;

const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'email', 'tel', 'password', 'number']);

/** 这个元素是不是会弹软键盘的可编辑控件。 */
export function isEditableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'textarea') return !el.readOnly && !el.disabled;
    if (tag === 'input') {
        const type = String(el.type || '').toLowerCase();
        return TEXT_INPUT_TYPES.has(type) && !el.readOnly && !el.disabled;
    }
    return false;
}

/** 这个元素是不是插件自己的界面（侧栏、插件弹窗）。按 id / class 的 `ofai-` 前缀判断。 */
export function isInsidePlugin(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        if (typeof n.id === 'string' && n.id.startsWith('ofai-')) return true;
        const cls = n.classList;
        if (cls) {
            for (const c of cls) { if (c.startsWith('ofai-')) return true; }
        }
    }
    return false;
}

/**
 * 判定核心（不碰真实 window，方便单独测试）。
 * @param {{ getViewport:()=>({width:number,height:number,scale?:number}|null),
 *           getActive:()=>any, isMobile:()=>boolean }} env
 */
export function createKeyboardBlur(env) {
    let fullHeight = 0;
    let width = 0;
    let sawOpen = false;
    let blurCount = 0;

    const target = () => {
        const el = env.getActive();
        return el && isEditableElement(el) && isInsidePlugin(el) ? el : null;
    };

    function evaluate() {
        if (!env.isMobile()) { sawOpen = false; return 'not-mobile'; }
        const vv = env.getViewport();
        if (!vv) return 'no-viewport';
        // 双指放大时高度不代表键盘，跳过（也不更新满高）。
        if (Number(vv.scale) > 1.02) return 'zoomed';
        const w = Math.round(Number(vv.width) || 0);
        const h = Number(vv.height) || 0;
        if (!width || Math.abs(w - width) > 2) {
            // 第一次、或旋转屏幕 / 窗口宽度变了：重新量满高，不做任何去焦点动作。
            width = w;
            fullHeight = h;
            sawOpen = false;
            return 'reset';
        }
        if (h > fullHeight) fullHeight = h;
        const el = target();
        if (!el) { sawOpen = false; return 'idle'; }
        const drop = fullHeight - h;
        if (drop >= OPEN_DELTA) { sawOpen = true; return 'open'; }
        if (sawOpen && drop <= CLOSED_DELTA) {
            sawOpen = false;
            try { el.blur(); blurCount += 1; } catch { /* 去不掉就算了，不影响别的 */ }
            return 'blurred';
        }
        return 'between';
    }

    /** 聚焦换到插件里的另一个框时：重新开始这一轮的判断（键盘可能已经开着，立刻量一次）。 */
    function onFocusIn() {
        sawOpen = false;
        return evaluate();
    }

    return { evaluate, onFocusIn, stats: () => ({ fullHeight, width, sawOpen, blurCount }) };
}

let installed = false;

/** 接到真实页面上。幂等：重复调用只装一次。 */
export function installKeyboardBlur(isMobile) {
    if (installed) return false;
    if (typeof window === 'undefined' || !window.visualViewport) return false;
    installed = true;
    const core = createKeyboardBlur({
        getViewport: () => window.visualViewport,
        getActive: () => document.activeElement,
        isMobile: typeof isMobile === 'function' ? isMobile : () => true,
    });
    let raf = 0;
    const schedule = () => {
        if (raf) return;
        raf = requestAnimationFrame(() => { raf = 0; core.evaluate(); });
    };
    window.visualViewport.addEventListener('resize', schedule);
    document.addEventListener('focusin', (e) => {
        if (e.target && isEditableElement(e.target) && isInsidePlugin(e.target)) core.onFocusIn();
    });
    core.evaluate();
    try { globalThis.__ofaiKeyboardBlurStats = core.stats; } catch { /* 诊断用，写不上不影响 */ }
    return true;
}
