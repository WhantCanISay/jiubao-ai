/**
 * 页面级滑动手势的“控件所有权”判定。
 *
 * 提醒横幅自己用 Pointer Events 处理左右/上划并关闭。浏览器同一根触摸还会产生
 * touchstart/move/end；window 捕获阶段的翻页识别器若只看坐标，就会把提醒上的滑动
 * 同时当成“打开/关闭文件管理页”。从事件 target 是否属于交互控件判定，只让这一根
 * 从提醒起手的手势不参与底层导航；在提醒之外起手的手势完全不受影响。
 */
export const OWNED_GESTURE_ROOT = '#ofai-own-reminders';

export function isOwnedGestureTarget(target) {
    try {
        const el = target && target.nodeType === 3 ? target.parentElement : target;
        return !!(el && typeof el.closest === 'function' && el.closest(OWNED_GESTURE_ROOT));
    } catch { return false; }
}
