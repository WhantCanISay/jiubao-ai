/**
 * 作者注释四处来源的摘要（给"查设定"用）。
 *
 * 为什么单独一个文件：设定不只在世界书里。酒馆有四层作者注释，长设定常被用户
 * 塞在这里（尤其是角色卡那层「深度提示」和聊天那份「特定深度」），而查设定的
 * 两条入口（get_worldbook、get_character）分居 library.js 与 chat-ops.js，
 * 两边都要同一份口径，所以放中间，各自 import，不互相 import（避免环）。
 *
 * 只看**当前**角色 / **当前**聊天：别的聊天文件各自也有一份作者注释，
 * 但那是"换一份文件"的事，路径在 notes/chats/<角色>/<文件>，不在这里堆。
 */

const PREVIEW_CHARS = 240;      // 每层摘要上限：够认出"此处内容属于设定"，又不至于顶满上下文
const INLINE_LIMIT = 600;       // 总长在这以内就整段给出来，省掉再调一轮工具

function clipOneLine(text, limit = PREVIEW_CHARS) {
    const one = String(text || '').replace(/\s+/g, ' ').trim();
    return one.length > limit ? one.slice(0, limit) + '…' : one;
}

function charaNoteEntryOf(ctx, ch) {
    const arr = ctx?.extensionSettings?.note?.chara;
    if (!Array.isArray(arr)) return null;
    const name = String(ch?.avatar || '').replace(/\.png$/i, '');
    if (!name) return null;
    return arr.find((e) => e && String(e.name) === name) || null;
}

/**
 * 返回 [{ key, label, path, text, meta }]，四层都返回（空的就是空字符串），
 * 由调用方决定怎么排版。
 */
export function collectNoteSources(ctx, ch) {
    const out = [];
    // ① 角色卡自己的作者注（酒馆卡编辑页里那个「作者注 / Depth Prompt」）
    const dp = ch?.data?.extensions?.depth_prompt || null;
    out.push({
        key: 'card',
        label: '角色卡作者注（深度提示）',
        path: 'characters/' + (ch?.name || '@current') + '/extensions/depth_prompt',
        text: String(dp?.prompt || ''),
        meta: dp ? '深度 ' + (dp.depth ?? 4) + ' · 角色 ' + (dp.role || 'system') : '',
    });
    // ② 人物作者注（作者注释面板里那格「人物作者注（私密）」）
    const chara = charaNoteEntryOf(ctx, ch);
    out.push({
        key: 'character',
        label: '人物作者注',
        path: 'notes/character',
        text: String(chara?.prompt || ''),
        meta: chara ? (chara.useChara ? '覆盖默认作者注，或与其合并' : '') : '',
    });
    // ③ 当前聊天的作者注释（每个聊天文件各一份）
    const meta = ctx?.chat_metadata || ctx?.chatMetadata || {};
    out.push({
        key: 'chat',
        label: '当前聊天的作者注释',
        path: 'notes/chat',
        text: String(meta.note_prompt || ''),
        meta: meta.note_prompt
            ? '插入频率 ' + (meta.note_interval ?? '默认') + ' · 位置 ' + (meta.note_position ?? '默认') + ' · 深度 ' + (meta.note_depth ?? '默认')
            : '',
    });
    // ④ 全局默认作者注释
    const note = ctx?.extensionSettings?.note || {};
    out.push({
        key: 'default',
        label: '全局默认作者注释',
        path: 'notes/default',
        text: String(note.default || ''),
        meta: '',
    });
    return out;
}

/**
 * 排成给模型看的几行。全空时也说一句"都是空"，免得模型以为工具没查。
 */
export function formatNoteSources(lines, opts = {}) {
    const list = Array.isArray(lines) ? lines : collectNoteSources(opts.ctx, opts.ch);
    const filled = list.filter((x) => x.text);
    const total = filled.reduce((n, x) => n + x.text.length, 0);
    const head = '作者注释（' + filled.length + '/' + list.length + ' 层有内容，共 ' + total + ' 字）';
    const body = [];
    list.forEach((x) => {
        if (!x.text) {
            body.push('  · ' + x.label + '：空（' + x.path + '）');
            return;
        }
        const meta = x.meta ? '（' + x.meta + '）' : '';
        if (total <= INLINE_LIMIT) {
            body.push('  · ' + x.label + '：' + x.text + meta + '  ［' + x.path + '］');
        } else {
            body.push('  · ' + x.label + '（' + x.text.length + ' 字' + (meta ? '，' + x.meta : '') + '，已显示前 ' + PREVIEW_CHARS + ' 字）：'
                + clipOneLine(x.text) + '  ［' + x.path + '］');
        }
    });
    return [head, ...body].join('\n');
}
