import { OFAI } from '../src/state.js';
import { messageHasPendingWrites } from './changes.js';

/**
 * 悬浮球的状态显示。
 *
 * 用户口径：球上要能看出"正在生成"和"等你动手"两种状态 ——
 *   · AI 生成中：球外面套一圈绿色圆弧在转（不挡球上的 AI 两个字）；
 *   · 发问卷、或者有等你点「应用」的东西：球变成黄色。
 *
 * 判据都取自现有状态，不另存一份（另存一份迟早会不同步）：
 *   · 生成中 = OFAI.isGenerating
 *   · 等你动手 = OFAI.pendingAsk（问卷卡在等回答）
 *             或任意一条消息上还有没点「应用」的写入（action.pending）
 *
 * 两条判据同时成立时显示黄色：那时候卡在用户这边，生成其实已经停住了，
 * "等你动手"比"在跑"更需要被看见。
 *
 * 刷新方式不做轮询 —— 这三处变化都发生在几行确定的代码里（见 notifyFloatStatus 的调用点）：
 *   · isGenerating / pendingAsk 是 state.js 里带通知的访问器；
 *   · 待应用的写入由 changes.js 每次同步完动作后广播一次。
 * 一次状态翻转 = 一次同步调用，后台不会为了这个球多跑定时器。
 */
const STATUS_EVENT = 'ofai-status-changed';

/** 状态可能变了：广播一声，悬浮球自己（和以后别的听众）去重画。 */
export function notifyFloatStatus() {
    try {
        document.dispatchEvent(new Event(STATUS_EVENT));
    } catch {
        /* ignore */
    }
}

/** 最近几轮里还有没有"等你点应用"的写入。
 *  只看后面几轮：更早的待应用写入基本已经被点过或作废，没必要每次从开头翻整条历史。 */
function hasPendingWrites() {
    const list = OFAI.convHistory || [];
    const from = Math.max(0, list.length - 8);
    for (let i = list.length - 1; i >= from; i -= 1) {
        const msg = list[i];
        if (msg && msg.role === 'assistant' && messageHasPendingWrites(msg)) return true;
    }
    return false;
}

/** 当前该显示哪种状态：'wait'（黄）> 'busy'（转圈）> 'idle'（常态）。 */
export function floatStatusNow() {
    if (OFAI.pendingAsk || hasPendingWrites()) return 'wait';
    if (OFAI.isGenerating) return 'busy';
    return 'idle';
}

const TITLES = {
    idle: '酒保 (拖动移动，点击开关侧栏)',
    busy: '酒保 · 正在生成（点击查看进度）',
    wait: '酒保 · 等你动手（问卷或待应用的改动）',
};

/** 把状态画到球上（球不在就当没事）。 */
export function syncFloatStatus() {
    const btn = document.getElementById('ofai-float-btn');
    if (!btn) return;
    const st = floatStatusNow();
    btn.classList.toggle('ofai-fb-busy', st === 'busy');
    btn.classList.toggle('ofai-fb-wait', st === 'wait');
    // 状态不只是颜色：读屏和"鼠标停上去看提示"这两条路也要能知道。
    const title = TITLES[st] || TITLES.idle;
    if (btn.title !== title) btn.title = title;
    if (btn.dataset.ofaiState !== st) btn.dataset.ofaiState = st;
}

/** 装一次：接上广播，并按当前状态先画一遍（刷新页面时可能已经有活没干完）。 */
export function installFloatStatus() {
    document.addEventListener(STATUS_EVENT, syncFloatStatus);
    syncFloatStatus();
}
