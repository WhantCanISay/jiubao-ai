// 会话元数据的恢复规则（纯函数，不依赖 state / IndexedDB / 网络）。
//
// 2026-12-19 遗留过两条“有正文、有 createdAt，但 updatedAt:0 且没有 title”的会话。
// 它们因此没有相对时间、永远排在列表底部；同步清单也把 0 当成修改时间。
// 对这类旧记录只恢复缺失的元数据，不动任何一条消息、不改正常记录的时间。

/** 会话 id 是 cv_<创建时毫秒的 base36>_<随机>。只作最后兜底，晚于 createdAt 的值仍优先 createdAt。 */
export function conversationIdTime(id) {
    const m = /^cv_([0-9a-z]+)_/i.exec(String(id || ''));
    if (!m) return 0;
    const n = parseInt(m[1], 36);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 正常 updatedAt 最优先；缺失/0/非法时依次用会话内时间、createdAt、id 内时间。 */
export function recoveredConversationUpdatedAt(rec) {
    if (!rec || typeof rec !== 'object') return 0;
    for (const v of [rec.updatedAt, rec.session && rec.session.updatedAt, rec.createdAt]) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) return Math.trunc(n);
    }
    return conversationIdTime(rec.id);
}

/** 恢复缺失标题：与正文索引的口径一致，取标题/会话标题，再取第一条可见用户消息前 36 字。 */
export function recoveredConversationTitle(rec) {
    if (!rec || typeof rec !== 'object') return '';
    const direct = String(rec.title || (rec.session && rec.session.title) || '').trim();
    if (direct) return direct;
    const hist = (rec.session && Array.isArray(rec.session.convHistory)) ? rec.session.convHistory : [];
    for (const m of hist) {
        if (!m || m.role !== 'user' || m.hidden || m.kind === 'worker_followup' || m.kind === 'subagent_card') continue;
        const raw = String(m.content || '').replace(/\s+/g, ' ').trim();
        if (raw) return raw.slice(0, 36);
    }
    return '';
}

/** 正式标题来源只认这三档；同步/旧记录里混进别的一律不当作保护标记。 */
export function normalizeTitleSource(value) {
    const s = String(value == null ? '' : value).trim();
    return s === 'auto' || s === 'model' || s === 'user' ? s : '';
}

/** 与当前界面第一楼口径对齐的“默认名”；只用来判断老记录有没有被特意起过名。 */
function derivedConversationTitle(session) {
    const hist = session && Array.isArray(session.convHistory) ? session.convHistory : [];
    const first = hist.find((m) => m && m.role === 'user' && !m.hidden
        && m.kind !== 'worker_followup' && m.kind !== 'subagent_card' && m.kind !== 'checkpoint');
    const raw = String((first && first.content) || '').replace(/\s+/g, ' ').trim();
    if (raw) return raw.slice(0, 36);
    const att = first && Array.isArray(first.attachments) ? first.attachments[0] : null;
    if (att && att.path) {
        const p = String(att.path).replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(\.\/|files\/|ws\/)/, '');
        return (p ? 'ws/' + p : '图片').slice(0, 36);
    }
    return '新对话';
}

/**
 * 老记录/老同步包没有 titleSource。名字若已不是“第一楼默认名”，说明之前已经被自动或人工改过，
 * 只是标记在旧版本里没传过来；给个兼容的 auto 保护，避免下一次普通存盘把它抹回首句。
 * 名字恰好等于默认名时不打标：老记录继续按原口径随后续编辑更新，模型改名后再由模型写回打标。
 */
export function inferredTitleSource(rec) {
    if (!rec || typeof rec !== 'object') return '';
    const known = normalizeTitleSource(rec.titleSource);
    if (known) return known;
    const title = String(rec.title || (rec.session && rec.session.title) || '').trim();
    if (!title) return '';
    return title === derivedConversationTitle(rec.session) ? '' : 'auto';
}

/** 就地补全会话缺失的元数据，返回是否改动；已有正值永不覆盖，不触碰消息正文。 */
export function normalizeConversationMeta(rec) {
    if (!rec || typeof rec !== 'object') return false;
    let changed = false;
    const oldUpdated = Number(rec.updatedAt);
    if (!Number.isFinite(oldUpdated) || oldUpdated <= 0) {
        const at = recoveredConversationUpdatedAt({ ...rec, updatedAt: 0 });
        if (at > 0) { rec.updatedAt = at; changed = true; }
    }
    const oldCreated = Number(rec.createdAt);
    if (!Number.isFinite(oldCreated) || oldCreated <= 0) {
        const at = Number(rec.updatedAt) > 0 ? Number(rec.updatedAt) : conversationIdTime(rec.id);
        if (at > 0) { rec.createdAt = at; changed = true; }
    }
    if (!String(rec.title == null ? '' : rec.title).trim()) {
        const title = recoveredConversationTitle(rec);
        if (title) { rec.title = title; changed = true; }
    }
    const oldSource = rec.titleSource;
    const source = normalizeTitleSource(oldSource);
    if (source) {
        if (oldSource !== source) { rec.titleSource = source; changed = true; }
    } else {
        if (oldSource !== undefined) { delete rec.titleSource; changed = true; }
        const inferred = inferredTitleSource(rec);
        if (inferred) { rec.titleSource = inferred; changed = true; }
    }
    return changed;
}
