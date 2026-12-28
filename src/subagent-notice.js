// 子代理在**主对话里的可见回执**。
//
// DSH 的父对话会留下委派/等待工具调用这一行，子代理的正文留在它自己的会话里。
// 酒保以前把 subagent_card 整类隐藏，主模型派完异步代理又立刻结束本轮——界面只剩
// 一条折起来的「过程」，看起来和断线没区别。这里给主对话补一张轻量的状态回执：
// UI-only（role=system 的专用 kind，prompt/上下文压缩都不读），不冒充模型回复、不灌上下文。

export const SUBAGENT_NOTICE_KIND = 'subagent_status';

/** 持久化里存的状态可能停在 running；页面刷新后内存里的 worker 已变成 interrupted。 */
export function effectiveNoticeStatus(msg, worker) {
    const stored = String((msg && msg.status) || 'running');
    // 已收口的回执是权威的：workers 是内存态，账号同步/重连可能把一份旧的 running worker
    // 恢复成 interrupted；不能让它倒过来把已经成功的回执改写成“已中断”。
    if (stored !== 'running') return stored;
    if (!worker) return 'interrupted';
    if (typeof worker.status === 'string') return worker.status;
    return stored;
}

/**
 * 给界面看的标题/说明。只描述此刻可验证的事实，不把“已启动”写成“已完成”。
 * worker 是内存里的同一编号代理（可能不在，例如刷新后或派发阶段就被拒）。
 */
export function subagentNoticeCopy(msg, worker) {
    const m = msg || {};
    const status = effectiveNoticeStatus(m, worker);
    const title = String(m.title || '未命名任务');
    const type = String(m.subagent_type || m.type || '');
    const handle = String(m.handle || '');
    const block = !!m.block;
    const delivery = String(m.delivery || (block ? 'sent' : 'pending'));
    const error = String(m.error || '').trim();
    const meta = '任务：' + title + (type ? ' · ' + type : '') + (handle ? ' · ' + handle : '');
    let headline = '';
    let message = '';
    let icon = 'loader';
    if (status === 'running') {
        icon = 'loader';
        if (block) {
            headline = '正在等待子代理完成';
            message = '主模型正在等待它返回，本轮仍在进行。完成后会自动接着输出；需要的话可以点「停止」。';
        } else {
            headline = '已开启后台子代理';
            message = '它正在后台运行，工具已返回启动成功。你可以继续操作；完成后结论会自动送回本对话。';
        }
    } else if (status === 'success') {
        icon = 'check';
        if (block) {
            headline = '子代理已完成';
            message = '结论已返回主模型，本轮继续生成。';
        } else if (delivery === 'failed') {
            headline = '后台子代理已完成，但自动回送未成功';
            message = '结论仍保存在子代理会话里，点「查看子代理」打开；本对话没有收到自动续写。';
        } else if (delivery === 'sent') {
            headline = '后台子代理已完成';
            message = '结论已交回主对话。';
        } else {
            headline = '后台子代理已完成';
            message = '结论已经产出，正在自动送回主对话并继续回答…';
        }
    } else if (status === 'failed') {
        icon = 'x';
        if (m.stage === 'dispatch') {
            headline = '子代理没有开启';
            message = '原因：' + (error || '派发被拒绝') + '。主对话仍在继续。';
        } else if (block) {
            headline = '子代理失败';
            message = (error || '代理没有产出。') + ' 失败原因已返回主模型。';
        } else if (delivery === 'failed') {
            headline = '后台子代理失败，失败原因也没能自动送回';
            message = (error || '代理没有产出。') + ' 详情仍保存在子代理会话里，点「查看子代理」打开。';
        } else if (delivery === 'sent') {
            headline = '后台子代理失败';
            message = (error || '代理没有产出。') + ' 失败原因已交回主对话。';
        } else {
            headline = '后台子代理失败';
            message = (error || '代理没有产出。') + ' 正在把失败原因送回主对话…';
        }
    } else if (status === 'cancelled') {
        icon = 'square';
        headline = '子代理已取消';
        message = block ? '本轮已停止，没有后续输出。' : '它不会再运行，结果也不会自动送回本对话。';
    } else if (status === 'interrupted') {
        icon = 'square';
        headline = m.stage === 'dispatch' ? '子代理没有开启' : '子代理已中断';
        message = m.stage === 'dispatch'
            ? '任务没有启动。'
            : (block ? '当前等待已结束，本轮没有继续输出。' : '它当前没有在运行，结果不会自动送回；可到子代理面板查看或继续。');
    } else {
        icon = 'square';
        headline = '子代理状态未知';
        message = '可以到子代理面板查看它是否还在运行。';
    }
    return { status, tone: status, icon, headline, message, meta, handle };
}

/** 塞进 content 的快照版本号：增量渲染靠它判断这张回执要不要重画。 */
export function subagentNoticeVersion(msg) {
    const m = msg || {};
    return [m.status || '', m.delivery || '', m.stage || '', m.error || '', m.finishedAt || ''].join('|');
}
