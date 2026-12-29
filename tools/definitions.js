// 工具定义表（schema）：从 tools.js 整段搬出来的纯数据。
//
// 为什么单独一个文件：这张表 982 行、占 tools.js 的 40%，而且**不引用文件内任何其它声明**。
// 数据和执行逻辑放一起，改任何一个工具的参数都要在两千行里翻；分开之后 schema 归 schema。

﻿import {
    createChatMessages,
    deleteChatMessages,
    formatChatLines,
    getCharacterInfo,
    getChatMessages,
    getLastMessageId,
    listCharacterChats,
    parseFloorValue,
    readCharacterChat,
    setChatMessages,
} from '../src/chat-ops.js';
import { formatLibraryReadForModel, getWorldbookListing, libraryGrep, libraryLs, libraryRead, libraryWrite, libraryWsOp, parseLibraryPath, previewInject } from '../src/library.js';
import { TOOL_SETS, contextTurnWindow } from '../src/prompt.js';
import { OFAI, checkConfirmToken, getCtx, isVisibleUserMsg } from '../src/state.js';
import { getDeepSeekKey } from '../src/deepseek-key.js';
import { requestUserAnswers } from '../ui/ask.js';
import { tryRepairJson } from '../ui/dom.js';
import { addLog } from '../ui/log.js';
import { pushUndo } from '../src/undo.js';
import { inspectEnv } from '../src/env.js';
import { toolWait, toolWatch } from '../src/wait.js';
import { fetchUrl, runScript, runSearch } from '../src/net.js';
import { DS_TOOL_DEFS, dsAsr, dsFetch, dsOcr, dsSearch, dsUploadFile, formatOcrForModel, formatSearchForModel } from '../src/deepseek-app.js';
import { attachWorkspaceExports, isBrowserDownloadAction, wantsLocalDownload, withExportIntercept } from '../src/export-intercept.js';
import { inspectUi, invokeAction } from '../src/ui-ops.js';
import { beginTextEdit, endTextEdit, lockSink, unlockSink, listLocks, getFloorLiveBuffer } from '../src/sink.js';
import { prepareReload } from '../src/persist.js';
import { scheduleSessionSave } from '../src/persist.js';
import { readWorkspaceFile, writeWorkspaceFile } from '../src/persist.js';
import { applyCommittedText, applyPendingEdit, canonicalEditName, executeEditTool, isEditToolName } from '../src/edits.js';
import { pendingWriteHint, shouldAutoApplyTarget } from '../src/apply-policy.js';
import { perfStart } from '../src/perf.js';
import { runRegex } from '../src/regex-io.js';


export const WRITE_FUNCS = new Set([
    'str_replace', 'insert', 'write', 'delete_floor',
    'edit_floor', 'edit_lines', 'ofai_append', 'ofai_delete', 'ofai_replace',
    'ofai_replace_regex', 'ofai_edit_line', 'ofai_delete_range',
    'library_write', 'copy', 'begin_text_edit', 'end_text_edit', 'lock_sink',
]);
export const PARALLEL_READ = new Set([
    'get_chat_range', 'get_chat_floor', 'get_worldbook', 'get_character',
    'list_chats', 'read_chat', 'library_ls', 'library_read', 'library_grep',
    'fetch_url', 'todo_read', 'inspect_env', 'inspect_ui', 'recall',
]);

export function isWriteFunc(name) {
    return WRITE_FUNCS.has(name);
}

export function isEditFunc(name) {
    return isEditToolName(name) || name === 'library_write' || name === 'end_text_edit';
}

export function buildToolDefinitions(names) {
    const all = {
        get_chat_range: {
            type: 'function',
            function: {
                name: 'get_chat_range',
                description: '读取当前聊天的楼层范围，与 library_read chats/@current/N 使用相同正文。范围大时先 ls/grep。pattern 先逐层匹配全文，再按 library_read 格式拼接和分页。例：pattern="/<thinking>[\\\\s\\\\S]*?<\\\\/thinking>/"。',
                parameters: {
                    type: 'object',
                    properties: {
                        start: { type: 'integer', description: '起始楼层号' },
                        end: { type: 'integer', description: '结束楼层号' },
                        pattern: { type: 'string', description: '可选正则。对每层全文匹配后拼接结果。支持 /.../flags，默认 ms。' },
                    },
                    required: ['start', 'end'],
                },
            },
        },
        get_chat_floor: {
            type: 'function',
            function: {
                name: 'get_chat_floor',
                description: '快捷读取当前聊天某一层现场正文（含未保存编辑缓冲）。也可用 library_read chats/@current/N。支持 offset/limit 分段。可选 pattern：先全文抽取匹配段，再 offset/limit。例：读思维链 pattern="(?s)<thinking>.*?</thinking>"。',
                parameters: {
                    type: 'object',
                    properties: {
                        floor: { type: 'integer', description: '楼层号' },
                        offset: { type: 'integer', description: '1-based 起始行（有 pattern 时是抽取后的行）' },
                        limit: { type: 'integer', description: '读取行数，默认 200' },
                        pattern: { type: 'string', description: '可选。正则，先全文抽取再分页。 /.../flags 或默认 ms。' },
                    },
                    required: ['floor'],
                },
            },
        },
        get_worldbook: {
            type: 'function',
            function: {
                name: 'get_worldbook',
                description: '列出当前相关世界书条目及四层作者注释：卡级深度提示、人物、当前聊天、全局。长注释返回字数、预览和读取方法。读写条目用 library_read / str_replace / library_write，路径为 worldbooks/<书>/<uid>。卡字段、persona 和楼层也可能包含设定。',
                parameters: { type: 'object', properties: {} },
            },
        },
        jump_declare: {
            type: 'function',
            function: {
                name: 'jump_declare',
                description: '先声明后引用：把正文里要用的跳转胶囊一次声明出来，工具当场校验目标在不在，返回每一颗的引用写法。之后正文里只写 [[跳转:id]]，渲染时自动变成可点的芯片（比在正文里手拼 ofai:// 路径可靠，也不用自己编码）。声明不改动任何东西，只登记。目标写法例：ws/<文件>#L37、chats/@current/12?hl=关键词、characters/<角色名>、worldbooks/<书>/<uid>、presets/<名>/<条目>、settings/、ui/#控件选择器。返回里的 有问题 表示那条现在点下去会落空，先改路径再引用。',
                parameters: {
                    type: 'object',
                    properties: {
                        声明: {
                            type: 'array',
                            description: '要声明的胶囊，一次可以给很多个',
                            items: {
                                type: 'object',
                                properties: {
                                    id: { type: 'string', description: '短 id（字母数字下划线短横，1~24 字符），正文里用 [[跳转:id]] 引用' },
                                    标签: { type: 'string', description: '芯片上显示的字，通常就是正文里提到的那个名字' },
                                    去: { type: 'string', description: '目标路径，例如 ws/说明书.txt#L37' },
                                    要看: { type: 'array', items: { type: 'string' }, description: '点了以后屏幕上必须出现的原文片段（1~6 条），用来验收落到的就是正文说的那个东西' },
                                    展示: { type: 'string', description: '可选：直达方式，例如「直达编辑弹窗」' },
                                },
                                required: ['id', '标签', '去'],
                            },
                        },
                    },
                    required: ['声明'],
                },
            },
        },
        library_ls: {
            type: 'function',
            function: {
                name: 'library_ls',
                description: '列任意资料树（元数据，带下一步 path）。path 例：/ 、ws/、presets/、worldbooks/<书>/、characters/、chats/@current/、chats/@current/metadata/（当前聊天的 chat_metadata，键名各家自定）、notes/chat|character|default（三层作者注释）、notes/chats/<角色>/（某个角色的聊天文件，每个都自带作者注释）、regex/（下有 global 全局、character 角色卡、preset 当前预设三档）、personas/、extensions/、inspector/（请求检查器：最近生成请求与响应，只读，Luker 分支专有）。extensions/ 含已加载但无 settings 的模块；模块自己的数据不一定在 settings 里，extensions/<模块>/ 下会标出可用的下一站（session / schema）。本工作区权限文件：ws/.ofai/settings.json。q 按名/key/comment 过滤；offset/limit 翻页。世界书条目会列出 uid、key、enabled、字数，下一步 library_read 或 library_write 同一 path。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '目录路径。空或 / 列出顶层' },
                        q: { type: 'string', description: '过滤名/key/comment/path' },
                        offset: { type: 'integer', description: '1-based 起始条，默认 1（当前聊天默认最后 80 层）' },
                        limit: { type: 'integer', description: '每页条数，默认 80' },
                        glob: { type: 'string', description: '可选文件名通配' },
                    },
                    required: ['path'],
                },
            },
        },
        library_read: {
            type: 'function',
            function: {
                name: 'library_read',
                description: '读任意 path。默认 as=text：一行元数据头 + 1-based 行号正文（不是 JSON 外壳）。楼层属性按需给：被隐藏（酒馆 /hide）时多一个 hidden 字段；有多个 swipe 分支、有 display_text（界面显示另有其文）、被第三方标了不进提示词、或者带 bias/token_count/model/media 等非默认属性时，会多一个 attrs 块说明；普通楼层这两个都不出现。可选 pattern：先对全文按正则抽取匹配段（跨行），再 offset/limit 分页抽取结果；行号仍是原文行号。目录+pattern（worldbooks/<书>/、presets/<名>/、chats/@current/ 等）对每个虚拟文件抽取后按 read 格式返回，每召约 15 个。楼层范围：chats/@current/10-15 或 get_chat_range。例：读思维链 pattern="(?s)<thinking>.*?</thinking>" 或 /<thinking>[\\s\\S]*?<\\/thinking>/。大文件用 offset/limit 分段，返回 next。as=json 看 key/enabled 等属性。覆盖 ws/、worldbooks/<书>/<uid>、presets/、chats/@current/N、characters/、regex/、personas/、inspector/（Luker 分支的请求检查器：inspector/ 列最近请求、inspector/<id> 或 inspector/latest 看某次生成的完整提示词与响应、inspector/raw/<id> 看原始 JSON，只读）、extensions/<module>/settings|session|schema（session 的 offset/limit 按候选条翻页，不是行号；pattern 按 id/title/type 过滤候选）、chats/@current/metadata/<键>（当前聊天的 chat_metadata，键名各家自定）、notes/chat|character|default（三层作者注释）、notes/chats/<角色>/<文件>（**任意聊天文件**的作者注释，含 interval/position/depth/role）、chats/<角色>/<文件>/metadata/<键>（那份聊天文件的 chat_metadata）——聊天文件的数据与"是不是当前聊天"无关，同一套路径读写。改正文 str_replace/insert；改 key/enabled 用 library_write。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '文件、目录或范围路径。范围例：chats/@current/10-15' },
                        offset: { type: 'integer', description: '1-based 起始行，默认 1。有 pattern 时是抽取后的行。读目录时与 library_ls 相同分页。读 extensions/<module>/session 时是候选条下标' },
                        limit: { type: 'integer', description: '读取行数，默认 200。目录+pattern 每召最多约 15 个文件。session 默认约 40 条' },
                        as: { type: 'string', description: 'text（默认，带行号）或 json（元数据+正文）' },
                        pattern: { type: 'string', description: '可选。正则只取匹配段，和直接读同一格式。 /.../flags 或默认 ms（点号匹配换行）。有捕获组则取第 1 组。' },
                        q: { type: 'string', description: '扩展搜索：path 为 extensions/<module>/search 时的查询词。目录+pattern 时也传给 ls 过滤名/key/comment' },
                        types: { type: 'string', description: '可选。读 session/search 时按节点类型过滤，逗号分隔，如 character_sheet,event' },
                        swipe: { type: 'string', description: '仅用于当前聊天楼层。all 列出全部版本；数字读取指定版本，编号从 0 开始。读取不切换界面中的当前版本。' },
                    },
                    required: ['path'],
                },
            },
        },
        library_write: {
            type: 'function',
            function: {
                name: 'library_write',
                description: '按统一 path 写入或只改属性，不必 dump 整本。世界书/预设条目：content 改正文；key / keysecondary / comment / enabled / disable 可作顶层参数。新建条目 create=true。ws/ 文件不存在则直接创建。删除条目 delete=true（先对齐）。长文用 str_replace/insert。secrets 不写。当前聊天楼层（chats/@current/N）：content 改正文；hidden=true 隐藏这一楼、hidden=false 取消隐藏（等价酒馆的 /hide、/unhide）；attrs 改楼层属性（可写：name/force_avatar/original_avatar/title、extra 的 bias/title/model/api/inline_image/display_text/swipeable/overswipe_behavior/isSmallSys，以及 ignored=true/false 表示"不进酒馆提示词"，仅本会话有效）；只带 hidden/attrs 时正文一个字都不动。改正文会自动同步 swipe 分支和 display_text，保持跟酒馆自己编辑一致。作者注释：notes/chat（当前聊天）、notes/character（当前角色）、notes/default（全局）、notes/chats/<角色>/<文件>（任意聊天文件，不用切过去）——正文用 content，另可用 path 后缀 /interval、/position、/depth、/role 改插入频率/位置/深度/角色；聊天级作者注释跟着聊天文件走，与是否当前聊天无关。聊天文件元数据：chats/@current/metadata/<键> 与 chats/<角色>/<文件>/metadata/<键> 同一套写法（后者写磁盘那份文件，要 confirm_token）。角色世界书绑定 bindings/character：world 改主世界书；auxWorldbooks 传书名字符串数组，整体替换该角色的附加世界书列表（空数组清空）；只给 auxWorldbooks 时不动主书。改角色绑定要 confirm_token。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '目标路径，格式同 library_read。' },
                        content: { type: 'string', description: '条目正文；省略则只改属性' },
                        hidden: { type: 'boolean', description: '仅当前聊天楼层：true 隐藏这一楼（不进酒馆提示词）、false 取消隐藏。省略则不动隐藏状态' },
                        attrs: {
                            type: 'object',
                            description: '要改的属性，按对象给。世界书条目所有字段都能改：excludeRecursion（不可递归）、preventRecursion（防止进一步递归）、delayUntilRecursion（延迟到递归）、ignoreBudget（无视回复限额）、position、depth、order、probability、useProbability、role、constant、selective、selectiveLogic、scanDepth、caseSensitive、matchWholeWords、useGroupScoring、automationId、group、groupOverride、groupWeight、sticky、cooldown、delay、vectorized、addMemo、outletName、triggers、characterFilterNames、characterFilterTags、characterFilterExclude、matchPersonaDescription、matchCharacterDescription、matchCharacterPersonality、matchCharacterDepthPrompt、matchScenario、matchCreatorNotes。聊天楼层：name/force_avatar/original_avatar/title、extra 里的 bias/title/model/api/inline_image/display_text/swipeable/overswipe_behavior/isSmallSys，以及 ignored=true/false。扩展自造字段放进 extra 子对象（深合并）。',
                        },
                        swipe_add: { type: 'string', description: '仅用于当前聊天楼层。以给定正文追加一个版本，不切换当前显示的版本。' },
                        key: { type: 'string', description: '世界书主关键字，逗号分隔或 JSON 数组' },
                        keysecondary: { type: 'string', description: '世界书副关键字' },
                        comment: { type: 'string', description: '世界书条目标题/备注' },
                        enabled: { type: 'boolean', description: '启用/禁用单条（世界书或预设条目）' },
                        disable: { type: 'boolean', description: '与 enabled 含义相反。' },
                        create: { type: 'boolean', description: '条目不存在时新建' },
                        delete: { type: 'boolean', description: '删除指定条目，不删除整本。' },
                        confirm_token: { type: 'string', description: 'ask_user 返回的确认令牌' },
                        world: { type: 'string', description: '仅 bindings/character：当前角色的主世界书名称。省略则不改主书。' },
                        auxWorldbooks: { type: 'array', items: { type: 'string' }, description: '仅 bindings/character：当前角色附加的额外世界书名称数组；整体替换，[]清空。只给这个字段时只改附加书，不动主世界书。' },
                    },
                    required: ['path'],
                },
            },
        },
        ws_op: {
            type: 'function',
            function: {
                name: 'ws_op',
                description: '对工作区 ws/ 执行目录或路径操作。正文编辑用 library_write / str_replace / insert。op 必填：'
                    + 'mkdir：创建目录及缺失的父目录；目录已存在则返回现状。用此操作创建空目录；'
                    + 'rmdir：删除目录。非空时默认返回 blocked 和文件数；recursive=true 同时删除文件及子目录；'
                    + 'mv：移动或重命名文件或目录。移动目录时同步修改子项路径。目标已存在时，仅 overwrite=true 可覆盖；'
                    + 'cp：复制文件或整个目录（含空目录）。复制后两份独立；目标已存在时，仅 overwrite=true 可覆盖；'
                    + 'stat：返回属性。文件返回 size/mime/lines/chars/updatedAt；目录返回文件数、目录数及是否为显式创建的空目录。'
                    + 'path 与 to 同 library_read，格式为 ws/<相对路径>。不接受 . 或 .. 路径段、绝对路径或反斜杠。',
                parameters: {
                    type: 'object',
                    properties: {
                        op: { type: 'string', description: 'mkdir / rmdir / mv / cp / stat' },
                        path: { type: 'string', description: '要操作的路径，和 library_read 同一套，如 ws/notes/a.md、ws/notes' },
                        to: { type: 'string', description: 'mv 和 cp 必填：目标路径，如 ws/notes/b.md、ws/archive' },
                        recursive: { type: 'boolean', description: '仅 rmdir。默认 false（只删空目录）；true 同时删除子项。' },
                        overwrite: { type: 'boolean', description: '仅 mv 和 cp。默认 false；true 允许覆盖目标。' },
                    },
                    required: ['op', 'path'],
                },
            },
        },
        preview_inject: {
            type: 'function',
            function: {
                name: 'preview_inject',
                description: '编译/预览条目实际注入结果（宏展开 + Prompt Template 求值 + 可选 WI 激活）。求值失败会报错，不会把原文假装成结果。默认 as=text，只作为本轮工具返回。as=prompt 也只本轮返回、不自动注入；大段长期参考让用户点侧栏 +。**别拿它去编译一整本世界书或一整个预设**：那样会把所有启用条目拼起来（几万字），默认会被截到 6000 字并告诉你还剩多少；要整本看就用 full=true（硬上限 4 万字），或者按条目读 library_read worldbooks/<书>/<uid>、presets/<预设>/<identifier>。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '单条路径，或用 items' },
                        items: { type: 'string', description: 'JSON 数组，元素含 path，可选 mode=activated' },
                        as: { type: 'string', description: 'text 或 prompt' },
                        mode: { type: 'string', description: 'activated 时走 WI 激活扫描' },
                        full: { type: 'boolean', description: '要一次看全（最多 4 万字）。默认只给 6000 字并提示按条目接着取' },
                    },
                },
            },
        },
        ask_user: {
            type: 'function',
            function: {
                name: 'ask_user',
                description: '侧栏问卷，阻塞直到用户提交或取消。用于：用户要问卷/问能力时列出可组合完成的资料编辑能力；以及敏感/含糊操作的颗粒度对齐（复述改什么、多少条、可否撤回，问一个精确问题，不要只问「确定吗？」）。不是拒绝工具。',
                parameters: {
                    type: 'object',
                    properties: {
                        title: { type: 'string', description: '问卷标题' },
                        questions: {
                            type: 'string',
                            description: 'JSON 数组，每题含 id、prompt、type。type 每题独立，不要整份问卷用同一种：'
                                + 'confirm：是/否；choice：从 choices 字符串数组选择，multi:true 为多选；text：自由输入。'
                                + '缺 type 时按「有没有 choices」推断，所以选择题必须给 choices，否则会退化成是/否。'
                                + '每题自动追加可填写的 Other；choices 中的「其他/Other」会与其合并。'
                                + '重复选项会自动去重（保留首次出现）：普通选项必须完全一样才算重复，大小写或空格不同都算不同选项；'
                                + '「其他/Other/其他（请说明）」统一归为 Other。字母按去重后顺序分配。'
                                + 'Skip 记 {skipped:true}，Other 记 {other:"…"}。翻页不结束本工具。'
                                + '返回 summary（问答记录）及 sheet（选项字母对照）。'
                                + '而是之后在对话里说「我选 C」「第二个」，要用 sheet 对照，不要重新猜，也不要再问一遍。',
                        },
                    },
                    required: ['questions'],
                },
            },
        },
        secret: {
            type: 'function',
            function: {
                name: 'secret',
                description: '管理密钥。工具只返回密钥名与操作状态，不返回密钥值。'
                    + 'action=list 列出已有的密钥名；'
                    + 'action=set 必须传 name；用户在独立输入框填值，'
                    + '插件将密钥值写入酒馆密钥库；'
                    + 'action=delete 需要 name：会先让用户确认再删。'
                    + '需要用户提供密钥时一律走这个工具，绝不要让用户把密钥打在对话里、'
                    + '不要在对话中索取密钥值或从设置读取密钥值。',
                parameters: {
                    type: 'object',
                    properties: {
                        action: { type: 'string', description: 'list / set / delete' },
                        name: { type: 'string', description: 'set/delete 必填：密钥名（如 api_key_openai）' },
                        note: { type: 'string', description: '可选。向用户说明密钥的用途。' },
                    },
                    required: ['action'],
                },
            },
        },
        get_character: {
            type: 'function',
            function: {
                name: 'get_character',
                description: '角色卡索引（当前角色）：基本信息和每个字段多少字，加上**关联清单**——卡绑定的世界书、内嵌世界书、当前聊天挂的世界书、卡级局部正则（以及它有没有被允许运行）、角色附件、其他扩展里跟这张卡有关的条目路径，**还有四层作者注释的现状**（卡级深度提示 / 人物 / 当前聊天 / 全局；这四层通常就是设定本身，有内容会直接摊开）。名称类的只给名称、不搬正文（开场白那种大块不在里面）；作者注释例外，它就是设定。看正文用 library_read characters/<名>/<字段>；想深挖关联数据再按清单去调别的工具。',
                parameters: { type: 'object', properties: {} },
            },
        },
        list_chats: {
            type: 'function',
            function: {
                name: 'list_chats',
                description: '列出当前角色的其他聊天文件。用 read_chat 或 library_ls chats/<角色>/ 读取。',
                parameters: { type: 'object', properties: {} },
            },
        },
        read_chat: {
            type: 'function',
            function: {
                name: 'read_chat',
                description: '读取指定聊天文件的摘要。当前打开的聊天用 library_read chats/@current/N 或 get_chat_floor，可分段。',
                parameters: {
                    type: 'object',
                    properties: { file: { type: 'string', description: '聊天文件名或部分文件名' } },
                    required: ['file'],
                },
            },
        },
        str_replace: {
            type: 'function',
            function: {
                name: 'str_replace',
                description: '替换目标 path 中的正文。old_string 必须是原文中的连续片段，可含 library_read 行号前缀（自动移除）。默认要求唯一匹配；多处匹配时扩大匹配范围或用 replace_all。同一 target 的多条修改用 edits。用 field=key|comment 修改世界书关键字或备注。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: { type: 'string', description: '与 library_read 同一 path：chats/@current/N、worldbooks/书/uid、presets/名/条目、ws/、characters/名/字段' },
                        path: { type: 'string', description: 'target 的别名' },
                        floor: { type: 'integer', description: '楼层号快捷参数，等价 target=chats/@current/N' },
                        old_string: { type: 'string', description: '单次替换时填原文中的连续片段；批量替换用 edits。' },
                        new_string: { type: 'string', description: '替换后的文本，可空（即删除该片段）' },
                        edits: {
                            type: 'array',
                            description: '批量替换，与单次替换的旧串/新串参数互斥。按数组顺序试算，后项基于前项的结果。任一项未匹配、匹配不唯一或与前项重叠，整批不写；错误会列明序号、原文和原因。整批生成一条写入记录，关闭自动应用时需在界面点「应用」。',
                            items: {
                                type: 'object',
                                properties: {
                                    old_string: { type: 'string', description: '填当前文本中的连续片段；当前文本包含本批前项的替换结果。' },
                                    new_string: { type: 'string', description: '替换后的文本，可空（即删除该片段）' },
                                    replace_all: { type: 'boolean', description: 'true 时替换当前编辑项中该字符串的所有匹配。' },
                                },
                                required: ['old_string'],
                            },
                        },
                        replace_all: { type: 'boolean', description: '为 true 时替换全部出现' },
                        field: { type: 'string', description: 'content（默认）/ key / keysecondary / comment。改启用请用 library_write enabled' },
                    },
                    required: ['old_string'],
                },
            },
        },
        copy: {
            type: 'function',
            function: {
                name: 'copy',
                description: '在两个位置之间复制内容，正文不经模型上下文。'
                    + 'from / to 用 library_read 同一套路径：ws/<文件>、chats/@current/<楼层>、worldbooks/<书>/<uid>、presets/<名>/<uid>、notes/<哪份>。'
                    + 'ws/ 内的文件按字节复制，支持二进制。目录用 ws_op op=cp。'
                    + '目标有内容时默认停止。overwrite=true 覆盖，append=true 追加；separator 默认为两个换行。'
                    + '多项复制用 pairs:[{from,to},…]（一组撤销记录），也可放入 batch。',
                parameters: {
                    type: 'object',
                    properties: {
                        from: { type: 'string', description: '源路径' },
                        to: { type: 'string', description: '目标路径' },
                        pairs: {
                            type: 'array',
                            description: '一次搬多份。每项 {from, to, overwrite, append}，按顺序执行。',
                            items: {
                                type: 'object',
                                properties: {
                                    from: { type: 'string' },
                                    to: { type: 'string' },
                                    overwrite: { type: 'boolean' },
                                    append: { type: 'boolean' },
                                },
                                required: ['from', 'to'],
                            },
                        },
                        overwrite: { type: 'boolean', description: '目标已有内容时是否覆盖，默认 false' },
                        append: { type: 'boolean', description: '接在目标已有内容后面，默认 false' },
                        separator: { type: 'string', description: 'append 时插在两段之间的分隔，默认两个换行' },
                    },
                },
            },
        },
        insert: {
            type: 'function',
            function: {
                name: 'insert',
                description: '在任意 library path 插入文本。定位：after_string、line（1-based，与 library_read 行号一致）、at=start|end。ws/ 文件不存在时 insert 会新建。长文/大 JSON 用多次 insert at=end，不要一次 write（ws 除外）。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: { type: 'string', description: 'chats/@current/N、worldbooks/书/uid、presets/…、ws/…' },
                        path: { type: 'string', description: 'target 的别名' },
                        floor: { type: 'integer', description: '楼层号快捷参数' },
                        line: { type: 'integer', description: '1-based 行号。插到该行（原该行及以后下移）' },
                        at: { type: 'string', description: 'start 或 end' },
                        after_string: { type: 'string', description: '插在这段唯一原文之后' },
                        // 定位参数排在正文之前：模型先声明改哪里，再吐正文；流式预览才能在
                        // 正文第一个字到达前就确定落点（JSON 参数通常按 schema 字段顺序生成）。
                        content: { type: 'string', description: '要插入的文本' },
                    },
                    required: ['content'],
                },
            },
        },
        write: {
            type: 'function',
            function: {
                name: 'write',
                description: '整段覆盖任意 library path。聊天/世界书/预设等只接受完整且未截断的短文（上限 8000 字）；超长用 str_replace / insert。ws/ 不存在则新建，且不受 8000 字限制。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: { type: 'string', description: 'chats/@current/N、ws/、worldbooks/书/uid 等' },
                        path: { type: 'string', description: 'target 的别名' },
                        floor: { type: 'integer', description: '楼层号快捷参数' },
                        content: { type: 'string', description: '覆盖后的完整短文' },
                    },
                    required: ['content'],
                },
            },
        },
        delete_floor: {
            type: 'function',
            function: {
                name: 'delete_floor',
                description: '删除当前聊天楼层。单层 floor / target=chats/@current/N，或 start/end 闭区间。删世界书/预设条目请 library_write 同一 path 加 delete=true（先对齐范围）。跨很多层先对齐。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: { type: 'string', description: '如 chats/@current/23' },
                        floor: { type: 'integer', description: '要删的楼层号' },
                        start: { type: 'integer', description: '范围起始楼层（含）' },
                        end: { type: 'integer', description: '范围结束楼层（含）' },
                    },
                },
            },
        },
        tavern_api_list: {
            type: 'function',
            function: {
                name: 'tavern_api_list',
                description: '列出酒馆开给插件的所有接口（一共两百多个）以及它们的中文说明和风险等级。看不到能干什么的时候先查这里。filter 按名字/说明过滤，例：filter=swipe（版本分支）、filter=world（世界书）、filter=token（token 计数）、filter=var（变量）、filter=generate（生成）。',
                parameters: {
                    type: 'object',
                    properties: {
                        filter: { type: 'string', description: '按名字或说明过滤的关键字' },
                        limit: { type: 'integer', description: '最多列几个（默认 80，最大 300）' },
                    },
                },
            },
        },
        tavern_api: {
            type: 'function',
            function: {
                name: 'tavern_api',
                description: '直接调用酒馆的某个原生接口（能力清单见 tavern_api_list）。支持点号路径，例如 swipe.to、variables.local.set、simulateWorldInfoActivation。会删/清/覆盖/导入的接口（标 risk）必须先跟用户对齐、拿 ask_user 的 confirm_token 才执行；密钥类接口一律不给用。',
                parameters: {
                    type: 'object',
                    properties: {
                        name: { type: 'string', description: '接口名或点号路径，如 swipe.to、variables.global.get、getTokenCount' },
                        args: { type: 'array', description: '按位置传的参数数组，如 ["3", 1] 表示第 3 楼切到第 1 个版本分支', items: {} },
                        confirm_token: { type: 'string', description: 'risk 级接口必填：ask_user 返回的确认令牌' },
                    },
                    required: ['name'],
                },
            },
        },
        swipe: {
            type: 'function',
            function: {
                name: 'swipe',
                description: '同一楼的多个版本分支（界面上左右滑动那套）。action=state 看状态、list 列某楼所有版本、read 读指定版本、switch 切到指定版本（纯切换不生成）、add 追加一个新版本、show/hide 显示隐藏箭头、refresh 让箭头数量刷新。**不切换也能读任意版本**：list/read。',
                parameters: {
                    type: 'object',
                    properties: {
                        action: { type: 'string', description: 'state | list | read | switch | add | show | hide | refresh' },
                        floor: { type: 'integer', description: '楼层号（默认最后一层）' },
                        index: { type: 'integer', description: '第几个版本分支（从 0 数）；switch/read 用' },
                        text: { type: 'string', description: 'action=add 时新版本的正文' },
                    },
                    required: ['action'],
                },
            },
        },
        chat_var: {
            type: 'function',
            function: {
                name: 'chat_var',
                description: '酒馆的变量系统（世界书/预设里的 {{getvar}}/{{setvar}} 就是它）。scope=local 是聊天级、global 是全局（跨聊天，谨慎）。action=get/list/set/del/inc/add。全局写会影响到所有聊天，改之前先跟用户说清。',
                parameters: {
                    type: 'object',
                    properties: {
                        action: { type: 'string', description: 'get | list | set | del | inc | add' },
                        name: { type: 'string', description: '变量名' },
                        value: { description: 'action=set/add 时的值（字符串/数字/布尔/对象都行）' },
                        scope: { type: 'string', description: 'local（默认，聊天级）或 global（全局）' },
                    },
                    required: ['action'],
                },
            },
        },
        count_tokens: {
            type: 'function',
            function: {
                name: 'count_tokens',
                description: '数一段文本占多少 token（用酒馆当前的分词器）。想省 token、估算上下文占用时用它。',
                parameters: {
                    type: 'object',
                    properties: {
                        text: { type: 'string', description: '要数的文本' },
                    },
                    required: ['text'],
                },
            },
        },
        run_slash: {
            type: 'function',
            function: {
                name: 'run_slash',
                description: '执行酒馆的斜杠命令（等价于用户在输入框敲 /命令）。例：/hide 3、/unhide 3、/summarize、/sys 文本。返回命令的输出。改聊天内容的命令照样要守"先对齐再改"的规矩。',
                parameters: {
                    type: 'object',
                    properties: {
                        command: { type: 'string', description: '完整命令，含开头的斜杠' },
                        quiet: { type: 'boolean', description: 'true 表示别把命令本身和结果回显到聊天里' },
                    },
                    required: ['command'],
                },
            },
        },
        quiet_generate: {
            type: 'function',
            function: {
                name: 'quiet_generate',
                description: '用酒馆自己的生成管线（当前角色卡 / 当前预设 / 世界书）生成一段文本，**不写进聊天、不让用户看到**。适合先出草稿、让另一个模型评一版、或按角色口吻改一段话。不花钱的说法不存在——这会真的调一次模型。',
                parameters: {
                    type: 'object',
                    properties: {
                        prompt: { type: 'string', description: '要让模型回答的内容' },
                        system: { type: 'string', description: '可选：追加的系统提示' },
                    },
                    required: ['prompt'],
                },
            },
        },
        apply_regex: {
            type: 'function',
            function: {
                name: 'apply_regex',
                description: '把酒馆的正则脚本套到一段文本上（美化、清洗、替换那一层就是它）。想知道"用户看到的成品长什么样"，可以先用它跑一遍。',
                parameters: {
                    type: 'object',
                    properties: {
                        text: { type: 'string', description: '要处理的文本' },
                        placement: { type: 'string', description: '可选：正则的作用位置（不填用默认那组）' },
                    },
                    required: ['text'],
                },
            },
        },
        refresh_after_turn: {
            type: 'function',
            function: {
                name: 'refresh_after_turn',
                description: '等这一轮 AI 输出**彻底写完、会话落盘之后**，刷新整个页面。'
                    + '用在"改完的东西要酒馆重新加载才生效"的场合（改了酒馆自己的设置/界面脚本、装了或卸了扩展、改了要让页面重新读的配置）。'
                    + '**不会掐断这一轮的输出** —— 它只是挂个标记，真正刷新发生在整轮结束之后。'
                    + '有后台代理在跑、或还有排队要发的消息时会自动推后（并在日志里说明为什么还没刷）。'
                    + '调用完就把话说完收尾，不要再做别的活。',
                parameters: {
                    type: 'object',
                    properties: {
                        keep_ui: { type: 'boolean', description: '刷新后把酒馆界面还原成现在的样子（哪些面板开着、哪些栏目展开、聊到哪儿）。默认 true。' },
                        reason: { type: 'string', description: '可选：为什么要刷新（会写进日志，方便用户看懂）。' },
                    },
                },
            },
        },
        refresh_and_continue: {
            type: 'function',
            function: {
                name: 'refresh_and_continue',
                description: '刷新页面，然后**接着往下做**。用在"必须重新加载页面才能继续"的场合（比如要先让某个扩展/脚本生效，再继续操作它）。'
                    + '它会做三件事：①这一轮的输出照常写完并落盘（刷新后还在，不会丢）；'
                    + '②把酒馆界面存下来，刷新后还原成现在的样子（面板、展开的栏目、滚动位置）；'
                    + '③刷新后自动把 note 里那句话发出去，让 AI 接着做。'
                    + 'note 要写成一句**交接**：说清楚刷新后接着干什么（比如「刷新完了，接着把刚才那本世界书的第 3 条改完」）。'
                    + '调用完立刻收尾，不要再调用别的工具、不要再改东西 —— 没落盘的活刷新后就没了。',
                parameters: {
                    type: 'object',
                    properties: {
                        note: { type: 'string', description: '刷新后要接着做的那句话（会当成一条新消息发出去）。必填。' },
                        keep_ui: { type: 'boolean', description: '刷新后还原酒馆界面。默认 true。' },
                    },
                    required: ['note'],
                },
            },
        },
        task: {
            type: 'function',
            function: {
                name: 'task',
                description: '派出代理。单文件/已知 path 的读改由主对话直接 library_read/grep 更快，不要派。大未知树、多本世界书、跨很多楼层才派 explore（只读）。改楼用 floorEdit；写卡/设置/脚本用 generalPurpose 或自己做。默认异步（block=false）：立刻成功返回已启动的后台代理编号，不等待结论；收到回执后先用一两句告诉用户已开启谁、要做什么，再继续其他不依赖它的工作或结束本轮，不要空等、轮询或重复派同一件事。完成后系统自动把结论送回主对话。block=true 才同步等待并直接取回结果，等待期间主模型本轮保持进行中。用户不能跟代理说话。'
                    + '【它是谁】subagent_type + system_prompt / system_prompt_mode。'
                    + '【用谁】recommended_agent（用户挑好的推荐子agent id；名单非空时必填，不用就填 "none"）。'
                    + '【它能做什么】tools（true/false/工具名数组）。'
                    + '【走哪条路】connection_profile（连接配置名：渠道+密钥+模型）、model、llm_preset_name（补全预设名：采样参数）。'
                    + '【输出多少】response_length。'
                    + '【带不带酒馆上下文】tavern_context。'
                    + '【输出形状】json_schema。'
                    + '【怎么返回】block / wait / run_in_background。各轴互相独立，默认值见各参数说明。',
                parameters: {
                    type: 'object',
                    properties: {
                        description: { type: 'string', description: '短标题（代理卡片和面板上显示的名字）。' },
                        prompt: { type: 'string', description: '给代理的完整自洽任务说明。它看不到你这边的上下文，只有这条 + 系统提示。' },
                        recommended_agent: {
                            type: 'string',
                            description: '用用户在设置里挑好的哪一条推荐子agent（它自带连接配置 / 模型 / 补全预设 / 角色提示）。'
                                + '这是**推荐、不是限制**：填它的 id（系统提示里那张名单上有），或填名字（唯一时认得出来）。'
                                + '名单里没有更合适的、或这次需要别的参数，就照旧自己传 model / connection_profile / llm_preset_name —— '
                                + '两条路互不冲突，你显式传的会覆盖推荐配置里的同名项。'
                                + '什么都不传 = 本来的默认行为。填了名单以外的值不会报错，只是不套用任何推荐配置（结果里会说明）。',
                        },
                        subagent_type: {
                            type: 'string',
                            description: '代理角色，决定它默认挂哪些工具、以及系统提示里"这个角色能干什么"那一段。'
                                + 'generalPurpose（默认）= 查楼/改楼/读卡/读写预设与世界书/工作区文件/脚本；'
                                + 'explore = 只读侦察（大未知树、多本世界书、跨很多楼层找东西）；'
                                + 'floorEdit = 按 brief 改楼层（只改楼）。',
                        },
                        system_prompt: {
                            type: 'string',
                            description: '自定义系统提示文本。配合 system_prompt_mode 决定它替换/追加到哪一部分。'
                                + '不给就是各角色自带的那套。',
                        },
                        system_prompt_mode: {
                            type: 'string',
                            description: 'system_prompt 的作用方式。取值：'
                                + 'role（默认）= 只替换系统提示里"这个角色能干什么"那一段，**保留**操作纪律那段（怎么用工具、改完必须回读、不许编造、不许输出写作脚手架等）；'
                                + 'replace = 完全接管系统提示，操作纪律那段也不再注入（内容由你负全责）；'
                                + 'append = 在完整默认系统提示之后追加 system_prompt。'
                                + 'system_prompt 为空时三种模式都等于默认系统提示。',
                        },
                        tools: {
                            description: '这个代理挂哪些工具。'
                                + 'true（默认）= 挂该角色全部工具，跑多轮工具循环直到没有工具调用为止；'
                                + 'false = **一个工具都不挂**：只调用模型一次，把模型输出的文本原样当结果返回（正文里就算写了工具标签也不会被执行）；'
                                + '字符串数组 = 白名单，只挂数组里这些工具名（在该角色本来就允许的集合里取交集，只能收窄不能越权；认不出的名字会被忽略；结果为空就等价于 false）。'
                                + '该角色可用工具名见系统提示里列的那一串；不确定就先 inspect_env。',
                            anyOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'string' } }],
                        },
                        connection_profile: {
                            type: 'string',
                            description: '连接配置名（酒馆「连接配置」里那个名字，也接受 id）。给了就走它的渠道 + 密钥 + 模型，跟主对话当前顶着哪个连接无关。'
                                + '不给（默认）= 用主对话当前的 API 连接。',
                        },
                        model: { type: 'string', description: '模型名。不给（默认）= 跟主对话当前模型。给 connection_profile 时它会覆盖连接配置里的模型。' },
                        llm_preset_name: {
                            type: 'string',
                            description: '补全预设名（酒馆「补全预设」里那本，管采样参数：温度/最大输出等）。不给（默认）= 用设置里的「代理补全预设」；那项为空时用主对话当前补全槽。'
                                + '注意它管采样参数、不管渠道 —— 要换渠道用 connection_profile。',
                        },
                        llmPresetName: { type: 'string', description: 'llm_preset_name 的别名。' },
                        response_length: {
                            type: 'integer',
                            description: '这次生成最多输出多少 token。不给（默认）= 用连接/预设里的设置。'
                                + '正整数；0 或负数视为没给。只影响本次调用，不改酒馆设置。',
                        },
                        tavern_context: {
                            type: 'boolean',
                            description: '要不要带酒馆上下文。'
                                + 'false（默认）= 干净上下文：只发这个代理的系统提示 + prompt，不带角色卡、不带世界书、不替换宏。'
                                + 'true = 走酒馆自己的上下文构建，把角色卡、世界书、预设信封都带上（跟 quiet_generate 那条路一样）。',
                        },
                        json_schema: {
                            description: '按这个 JSON Schema 约束输出结构（直接透传给酒馆的 generateRaw）。'
                                + '不给（默认）= 不约束。也接受 JSON 字符串形式；解析不了就当没给。',
                            type: 'object',
                        },
                        block: { type: 'boolean', description: 'true = 同步等待本轮里的子代理跑完（主模型本轮保持进行中，界面显示等待状态），拿回结果后由你继续回答；false（默认）= 非阻塞，立刻成功返回已启动的后台代理编号，你继续本轮简短告知用户，后台完成后系统另行把结论送回。' },
                        ejs: {
                            type: 'boolean',
                            description: '这次派遣的任务说明（prompt）和角色提示（system_prompt，含推荐配置带来的那份）要不要先过一遍 EJS 模板求值。'
                                + '默认关（false）：一个字节都不动，原样发出去。'
                                + '开（true）= 在**页面上下文**里先跑宏、再跑 <% %> 里的 JS，用结果当提示词 —— 写着方便，'
                                + '但要清楚：开了就等于让这段文本在酒馆页面里执行 JS（那个「提示词模板」扩展默认没有沙箱、没有超时），'
                                + '只有你自己写的文本才该开它。页面没装/没启用那个扩展时，含 <% 的文本按原文发送并记一条日志。',
                        },
                        wait: { type: 'boolean', description: 'block 的别名。' },
                        run_in_background: { type: 'boolean', description: '兼容旧参数：false 视为 block；true 视为异步。' },
                        rounds: {
                            type: 'integer',
                            description: '最多跑几轮模型（每轮可能带工具调用）。不给（默认）= 挂工具时跑到底（内部上限 128），tools:false 时就是 1。正整数。',
                        },
                        apiSnapshot: { type: 'string', description: '内部用：直接把一份 API 快照 JSON 传下去。一般不用给，给了就完全按它走。' },
                    },
                    required: ['description', 'prompt'],
                },
            },
        },
        // ── 子 agent 控制三件套（对齐 DeepSeek harness 的 send_message / list_agents / interrupt_agent）──
        send_message: {
            type: 'function',
            function: {
                name: 'send_message',
                description: '给一个已经在跑的代理补一句话（改方向 / 补约束 / 追加要求）。正在跑时排队，**下一轮开始前生效**，不打断它这一轮；代理已经结束的话，会把它当成追加任务重新开一轮（这就是"继续"）。'
                    + '返回投递状态；子 Agent 完成后另发通知。编号来自 task 或 list_agents。',
                parameters: {
                    type: 'object',
                    properties: {
                        agent_id: { type: 'string', description: '代理编号（task 返回的那个，形如 w1）。' },
                        message: { type: 'string', description: '要说的话。写成对代理下达的指令，不要写成给用户的解说。' },
                    },
                    required: ['agent_id', 'message'],
                },
            },
        },
        list_agents: {
            type: 'function',
            function: {
                name: 'list_agents',
                description: '列出这次会话里的代理：一行一个 `<编号> [running|inactive] — 标题`。'
                    + 'running = 正在跑一轮；inactive = 当前没有在跑的轮次（不等于没结果，也不等于失败）。'
                    + '它只是快照：想知道某个代理到底跑完没有，仍以那条完成通知为准，不要拿它轮询当进度条。',
                parameters: {
                    type: 'object',
                    properties: {
                        scope: { type: 'string', description: 'children（默认）或 descendants。代理没有上下级，两者是同一份列表。' },
                    },
                },
            },
        },
        interrupt_agent: {
            type: 'function',
            function: {
                name: 'interrupt_agent',
                description: '停掉某个代理**当前正在跑的那一轮**，不销毁它：它的会话、收件箱都保留，之后还能 send_message 让它接着做。'
                    + '仅请求中断当前生成，不等待结束，也不取消整个子 Agent。',
                parameters: {
                    type: 'object',
                    properties: {
                        agent_id: { type: 'string', description: '代理编号。' },
                    },
                    required: ['agent_id'],
                },
            },
        },
        inspect_env: {
            type: 'function',
            function: {
                name: 'inspect_env',
                description: '探测当前酒馆 fork、安装范围、能力表，以及当前工作区权限（ws/.ofai/settings.json）。默认列出已加载扩展：名、显示名、脚本路径、有无 extension_settings、可见全局/钩子。secrets 已过滤。复杂任务先做。',
                parameters: { type: 'object', properties: {} },
            },
        },
        library_grep: {
            type: 'function',
            function: {
                name: 'library_grep',
                description: '按 path 前缀搜原文，返回 path + 1-based 行号 + 摘要。覆盖 ws/、worldbooks（正文+key+comment）、presets、chats/@current、characters、notes、regex；path 以 inspector 开头时改走请求检查器的服务端搜索（子串匹配，一条命中即一次生成请求）。行号是正文行号。命中后 library_read 该 path。不是网页搜索。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '子树前缀：ws/、worldbooks/书名/、chats/@current/、presets/、characters/' },
                        pattern: { type: 'string', description: '字符串或正则' },
                        max_hits: { type: 'integer', description: '命中上限，默认按前缀收紧' },
                        glob: { type: 'string' },
                    },
                    required: ['path', 'pattern'],
                },
            },
        },
        wait: {
            type: 'function',
            function: {
                name: 'wait',
                description: '【阻塞】等待 sleep_ms 或酒馆事件，等待期间界面只显示「正在调用 wait · 已 N 秒」，用户看不到任何进展。单次硬上限 60s。禁止空转轮询。要等超过 60s、或不确定多久：用 task（异步代理）或 watch（挂事件后立刻把控制权还给用户），不要用 wait 硬摁住整轮对话。切酒馆聊天不断 wait，除非 event 正是 CHAT_CHANGED。',
                parameters: {
                    type: 'object',
                    properties: {
                        sleep_ms: { type: 'integer', description: '最长 60000，超过按上限截断' },
                        event: { type: 'string', description: 'eventTypes 名，如 GENERATION_ENDED' },
                        match: { type: 'string', description: '可选正则' },
                        timeout_ms: { type: 'integer', description: '不填：等事件默认 60000' },
                    },
                },
            },
        },
        watch: {
            type: 'function',
            function: {
                name: 'watch',
                description: '登记后台条件，立刻返回监视编号。条件满足后自动写一张系统卡片，默认不再打断主对话。换酒保对话才取消。',
                parameters: {
                    type: 'object',
                    properties: {
                        event: { type: 'string' },
                        match: { type: 'string' },
                        timeout_ms: { type: 'integer' },
                    },
                    required: ['event'],
                },
            },
        },
        list_devices: {
            type: 'function',
            function: {
                name: 'list_devices',
                description: '查看同一账号下正在使用酒保的各端（端名、设备/窗口尾号、最近在线时间、正在看的会话），以及当前谁持有本轮操作权。用户问“哪一端改的 / 为什么我改的又恢复了”时先查它；用户消息末尾的来源标注可与这里对应。只读，不会改任何端。',
                parameters: { type: 'object', properties: {}, required: [] },
            },
        },
        multi_device_edit: {
            type: 'function',
            function: {
                name: 'multi_device_edit',
                description: '批量多端别名：让本机、指定端或全部在线端各自执行同一次工具并逐端等真实回执。现在任意普通工具也都可以直接传可选参数 device 指定端（省略=device 操作端/本机，可填端名、clientId 前缀、all）；这个批量工具保留给一次让多个端执行同一工具的场景。带外部副作用的工具被指定到多个端时会在每个目标端各执行一次，回执逐端列出，没回执的端不算成功。',
                parameters: {
                    type: 'object',
                    properties: {
                        target: { type: 'string', description: 'local（本机）/ all（全部在线端）/ 端名 label / clientId 或唯一前缀（先用 list_devices 查）' },
                        tool: { type: 'string', enum: ['str_replace', 'ofai_replace', 'ofai_append', 'ofai_delete', 'ofai_delete_range', 'ofai_replace_regex', 'ofai_edit_line', 'edit_floor', 'edit_lines', 'insert', 'delete_floor', 'copy', 'library_write', 'ws_op', 'chat_var', 'todo_write'], description: '要各端在本机执行的本机编辑工具名' },
                        args: { type: 'object', description: '传给该工具的同一份参数；按各端本机上下文解释' },
                    },
                    required: ['tool', 'args'],
                },
            },
        },
        todo_write: {
            type: 'function',
            function: {
                name: 'todo_write',
                description: '更新当前酒保对话的待办。merge=true 时按 id 合并。',
                parameters: {
                    type: 'object',
                    properties: {
                        todos: { type: 'string', description: 'JSON 数组：id, content, status=pending|in_progress|completed|cancelled' },
                        merge: { type: 'boolean' },
                    },
                    required: ['todos'],
                },
            },
        },
        todo_read: {
            type: 'function',
            function: {
                name: 'todo_read',
                description: '读取当前酒保对话待办',
                parameters: { type: 'object', properties: {} },
            },
        },
        fetch_url: {
            type: 'function',
            function: {
                name: 'fetch_url',
                description: '抓取 URL，结果写入工作区 cache/，返回 cache_id 与截断预览。'
                    + '依次尝试：DeepSeek 抓取（已配置密钥时，服务端会渲染页面）→ 浏览器直连 → 抓取线路 → 酒馆服务器代抓。'
                    + 'url 直接写中文，返回值 url 为还原后的地址（url_as_given 为原始写法）。'
                    + 'shell_page=true 表示仅取到客户端渲染骨架、正文为空；shell_page=false 表示取到正文。',
                parameters: {
                    type: 'object',
                    properties: {
                        url: { type: 'string' },
                    },
                    required: ['url'],
                },
            },
        },
        search: {
            type: 'function',
            function: {
                name: 'search',
                description: '搜索网页并将结果保存到工作区缓存。优先使用 searchProviders；未配置时，由酒馆服务器使用「搜索工具」中配置的搜索源。本地资料使用 library_grep。',
                parameters: {
                    type: 'object',
                    properties: {
                        query: { type: 'string' },
                        provider: { type: 'string' },
                    },
                    required: ['query'],
                },
            },
        },
        batch: {
            type: 'function',
            function: {
                name: 'batch',
                description: '把多个工具调用合成一次请求：按顺序执行，整批只算一个撤销组（用户点一次撤回整批）。'
                    + '**批量写文件、批量复制、批量改多处就该用它**，不要为了省往返去跑脚本 —— 脚本里的写入不进撤销栈，用户撤不回来。'
                    + '每项 {tool, args}，一次最多 80 项；默认某项失败不影响后面的（结果里逐项报告第几项错了、错在哪），stop_on_error=true 才停下。'
                    + '不要在 batch 里调 batch、task 或刷新类工具（refresh_after_turn / refresh_and_continue / prepare_reload）——整批会被页面刷新打断。'
                    + '读的工具也能放进来（一次读多层/多个文件，比一条条发省往返）。',
                parameters: {
                    type: 'object',
                    properties: {
                        calls: {
                            type: 'array',
                            description: '要顺序执行的一组调用',
                            items: {
                                type: 'object',
                                properties: {
                                    tool: { type: 'string', description: '工具名，如 write / str_replace / library_write / ws_op' },
                                    args: { type: 'object', description: '这个工具自己的参数，与单独调用时一模一样' },
                                },
                                required: ['tool'],
                            },
                        },
                        stop_on_error: { type: 'boolean', description: '默认 false。true 时某一项失败就停下，后面的不再做。' },
                    },
                    required: ['calls'],
                },
            },
        },
        read_image: {
            type: 'function',
            function: {
                name: 'read_image',
                description: '读取当前工作区一张图片，默认按原始文件字节透传为image_url data URL（同MCP read_media_file的raw方式）：不解码、不缩放、不重新压缩；MIME优先文件实际声明/扩展名。仅当调用者显式给format=png/jpeg/webp时才用浏览器解码并转码；此时可选max_edge（正整数，透明语义：jpeg铺白底，png/webp不偷改透明）和quality（Canvas规范0..1，默认0.92）。detail原样交给当前接口（auto/low/high/original，默认auto）。不设自造像素/输出大小上限；浏览器或上游不能处理时明确报错。支持「图片只发路径」模型兼容：开启仍可调用，但只回path/mime/bytes及delivered:false，不读图像/不附图。只读当前工作区。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '工作区里的图片路径，如 ws/.ofai/screenshots/a.png' },
                        format: { type: 'string', enum: ['source', 'png', 'jpeg', 'webp'], description: '可选：source=默认原字节透传；png/jpeg/webp=明确要求浏览器转码。不支持的编码会报错，不会悄悄换格式', default: 'source' },
                        detail: { type: 'string', enum: ['auto', 'low', 'high', 'original'], description: '可选：图片细节等级，默认auto，原样交给当前模型接口；支持程度由当前模型决定', default: 'auto' },
                        max_edge: { type: 'integer', minimum: 1, description: '可选：仅转码时生效，把最长边限制到不超过该像素；只要求正整数，不设自造上界，不放大原图；source不缩放' },
                        quality: { type: 'number', minimum: 0, maximum: 1, description: '可选：仅jpeg/webp转码生效，Canvas规范0..1，默认0.92；png无损忽略' },
                    },
                    required: ['path'],
                },
            },
        },
        read_video_frame: {
            type: 'function',
            function: {
                name: 'read_video_frame',
                description: '从当前工作区视频取出调用者明确指定的time_seconds对应的这一帧。每次只取一帧，不选时间点、不抽多帧、不默认保存文件；读取本身无工作区写入。默认JPEG(.92)、源分辨率；可用format=png/jpeg/webp、max_edge(正整数)、quality(0..1)、detail显式控制。只有显式output_path才把这一帧写到该工作区路径；不写会虚假的派生缓存。回执给源时长/分辨率、实际解码时间、本帧尺寸/字节；开启「图片只发路径」时不返回image_url，但仍按明确参数解码元数据/按显式路径保存。浏览器原生codec，无需本机ffmpeg/密钥；不支持编码或时间不在[0,duration)明确报错。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '工作区里的视频路径' },
                        time_seconds: { type: 'number', description: '必需：要取的画面时间点（秒），必须在[0,视频时长)内，不夹到边界' },
                        format: { type: 'string', enum: ['jpeg', 'png', 'webp'], description: '可选：输出图像格式，默认jpeg', default: 'jpeg' },
                        max_edge: { type: 'integer', minimum: 1, description: '可选：最长边不超过该正整数像素；不设自造上界，不放大；省略保留源分辨率' },
                        quality: { type: 'number', minimum: 0, maximum: 1, description: '可选：jpeg/webp质量0..1，默认0.92；png忽略' },
                        detail: { type: 'string', enum: ['auto', 'low', 'high', 'original'], description: '可选：图片细节等级，默认auto，原样交给当前接口' },
                        output_path: { type: 'string', description: '可选：仅当调用者要保存时才给的工作区相对路径，如 derived/shot.jpg；省略不写任何文件' },
                    },
                    required: ['path', 'time_seconds'],
                },
            },
        },
        listen_audio: {
            type: 'function',
            function: {
                name: 'listen_audio',
                description: '读取当前工作区音频或带音轨视频，把调用者指定的一段作为Chat Completions的input_audio送给支持该输入的原生音频模型。官方Chat格式只收wav/mp3。默认原文件若是实际MP3或PCM WAV且不需切段/改编码参数，直接原字节透传。若源其他格式、给了duration或显式sample_rate/channels，浏览器解码转为16bit PCM WAV：默认16000Hz单声道（工具默认，不是协议要求），单声道取左声道；可选sample_rate正整数/浏览器支持范围、channels=1或2。start省略=0；duration省略=转码时到结尾、透传时整文件。本工具不设自造时长上限；明确范围错误或浏览器/上游不能处理会报错。模型/接口不支持input_audio时由上游报错；仅需文字用ds_transcribe。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '工作区里的音频或带音轨视频路径' },
                        start: { type: 'number', minimum: 0, description: '可选：片段起点秒数，省略为0；必须小于总时长' },
                        duration: { type: 'number', exclusiveMinimum: 0, description: '可选：片段长度秒数；省略时MP3/WAV直传兼容可原字节透传，其他情况到结尾。给此值即明确转码裁段' },
                        sample_rate: { type: 'integer', minimum: 1, description: '可选：转码WAV采样率；省略16000。具体可用范围由浏览器OfflineAudioContext决定，不支持会明确报错' },
                        channels: { type: 'integer', enum: [1, 2], description: '可选：转码输出声道数，省略1；1取左声道，2保留双声道' },
                    },
                    required: ['path'],
                },
            },
        },
        run_script: {
            type: 'function',
            function: {
                name: 'run_script',
                description: '跑临时脚本。当前工作区的 allowNativeScripts 默认 false：只允许默认的 JavaScript 隔离沙盒，调用 python/bash/linux 会返回 NATIVE_SCRIPTS_DISABLED。只有用户主动在工作区权限中开启「允许 AI 调用 Python / bash / Linux」后，才可用下面的原生运行时；不要试图修改权限文件。开启后，即使 aiCanEditPolicy=false，自动写回也会拒绝脚本改动 ws/.ofai/settings.json。python / bash / linux 的工作目录就是当前工作区根：直接按相对路径读写，就是工作区里的那些文件；开跑前自动同步工作区，跑完自动把新增、改动、删除写回工作区（结果里的 ws_written / ws_deleted 列出写回的文件，ws_note 是说明，比如文件太大没同步），所以不用手动搬文件，也不用管运行时内部路径。language 默认 javascript（浏览器里的隔离沙箱，碰不到 getContext / document / 其他扩展，也不能改酒保侧栏或酒馆页面 DOM，所以改聊天背景、布局这类事默认做不到；用户在本工作区设置里放开「严格沙盒 / 页面访问」之后才能做；放开前它在本工作区做不到，也不要假装改了。密钥内容也读不到，只能拿密钥名）。还支持 python（浏览器里的 Pyodide，真的 CPython/WASM：标准库、micropip 装纯 Python 包、pyodide.http.pyfetch 联网）、bash / sh / shell（浏览器里的 bashkit：bash 语法加 grep / sed / awk / jq / find 等常用命令，curl 走浏览器 fetch 联网）和 linux / x86 / i386 / i686（浏览器里的 Linux 虚拟机：真 Linux 内核 + busybox，能跑 i686 ELF 二进制，离线、64MB 内存）。这几种运行文件都随扩展安装，在浏览器里跑，不占酒馆服务器权限、不用本机装东西，手机 / 平板 / 云酒馆一样能用；各运行时有一份浏览器内存副本，刷新页面或空闲久了会清掉（工作区不受影响）。先 inspect_env / library_ls extensions/。返回值超过约 8k 会写入 ws/exports/run_script_* 并在结果里给 path。脚本触发的导出默认写入 ws/exports/；用户要下到电脑时设 download=local 或 ofaiSaveLocal。timeout_ms 是执行阶段的硬上限（毫秒，默认 8000，linux 虚拟机默认 30000，最长 600000；timeoutMs / timeout / ms 同样认），到点返回「脚本超时」，不会一直等；首次加载运行时 / 虚拟机开机的时间不算在里面。',
                parameters: {
                    type: 'object',
                    properties: {
                        description: { type: 'string', description: '拿这个脚本干什么，用给用户看的一句话（中文、动词开头、≤18 字，例如「检查工作区里有没有重复文件」）。这句直接显示在折叠行上，用户凭它决定要不要展开看代码；所以只讲用途，不要写代码、参数名、工具名，也不要英文。' },
                        language: { type: 'string' },
                        code: { type: 'string' },
                        input: { type: 'string' },
                        files: { type: 'object', description: '一般不用：要用的文件先写进工作区，脚本里按相对路径直接读就行。仅 linux 虚拟机兼容用：{ 文件名: base64 }，放到虚拟机里（不是工作区），可以放 i686 ELF 二进制进去跑；总大小 ≤ 8MB，只取文件名（不带目录），不能叫 ws、不能以 ofai_ 开头、不能重名。' },
                        cache_id: { type: 'string' },
                        timeout_ms: { type: 'integer', description: '执行阶段的毫秒上限，默认 8000，最长 600000' },
                        download: { type: 'string', description: '默认导出进 ws/exports/。设为 local 则走浏览器本地下载。' },
                    },
                    required: ['code'],
                },
            },
        },
        inspect_ui: {
            type: 'function',
            function: {
                name: 'inspect_ui',
                description: '序列化当前可见抽屉/表单，并包含扩展设置页与其他插件加的抽屉（不限于核心抽屉）。不是截图。没打开可用 invoke open_extensions / open_drawer。',
                parameters: { type: 'object', properties: {} },
            },
        },
        invoke: {
            type: 'function',
            function: {
                name: 'invoke',
                description: '白名单动作名直接调酒馆函数。刷新类走保活。可用 open_extensions / open_drawer 打开扩展抽屉。点界面触发的导出默认进 ws/exports/。用户要下到电脑时用 action=browser_download（path 指向工作区文件，或 content+filename）。',
                parameters: {
                    type: 'object',
                    properties: {
                        action: { type: 'string', description: 'print_messages / reload_chat_local / open_extensions / open_drawer / browser_download 等' },
                        id: { type: 'string', description: 'select_character 的角色 id，或 open_drawer 的抽屉 id/标题' },
                        path: { type: 'string', description: 'browser_download：工作区文件路径，如 ws/exports/foo.json' },
                        filename: { type: 'string', description: 'browser_download：本地下载文件名' },
                        content: { type: 'string', description: 'browser_download：直接下载的文本内容' },
                    },
                    required: ['action'],
                },
            },
        },
        lock_sink: {
            type: 'function',
            function: {
                name: 'lock_sink',
                description: '锁定用户当前正在编辑的那条消息。以加锁瞬间框里的字为准（没点保存也算数）。锁着的时候用户打不了字，可以切编辑/渲染视图。',
                parameters: {
                    type: 'object',
                    properties: { target: { type: 'string', description: '如 chats/@current/23' } },
                    required: ['target'],
                },
            },
        },
        unlock_sink: {
            type: 'function',
            function: {
                name: 'unlock_sink',
                description: '解锁那条消息，恢复取消按钮，用户又能打字了。',
                parameters: {
                    type: 'object',
                    properties: { target: { type: 'string' } },
                },
            },
        },
        begin_text_edit: {
            type: 'function',
            function: {
                name: 'begin_text_edit',
                description: '绑定流式编辑槽。随后模型正文会灌进该槽，结束时 end_text_edit。长文不要整段塞进 write。',
                parameters: {
                    type: 'object',
                    properties: { target: { type: 'string' } },
                    required: ['target'],
                },
            },
        },
        end_text_edit: {
            type: 'function',
            function: {
                name: 'end_text_edit',
                description: '结束流式编辑：完整格式化并入撤回组。截断时槽内已有字保留，标 incomplete。',
                parameters: { type: 'object', properties: {} },
            },
        },
        prepare_reload: {
            type: 'function',
            function: {
                name: 'prepare_reload',
                description: '整页刷新前把当前工作区落盘。之后可 invoke full_reload。局部刷新请用 invoke reload_chat_local。',
                parameters: { type: 'object', properties: {} },
            },
        },
        recall: {
            type: 'function',
            function: {
                name: 'recall',
                description: '【回想】翻自己在这个对话里调过的工具记录。长会话里较早回合的工具结果只会留一行概览、原文不再发出去，'
                    + '所以你会"忘记之前读到过什么" —— 用这个工具把原文取回来。'
                    + 'action=list（默认）：列出调过哪些工具、动的哪个目标、结果多大/成败，可按 name / q 过滤，offset/limit 翻页；'
                    + 'action=grep：需要 pattern，在所有历史工具结果里搜，返回命中的序号和摘录；'
                    + 'action=read：需要 index，把那次调用的完整结果原文取回来（长的话带 offset/limit 分段，返回 next）。'
                    + '序号就是 list / grep 返回的 index，按时间从 1 数。'
                    + '**同一个工具、同一份参数，在不同时候读出来的内容可能不一样**：想知道上次读到的是什么，就 read 把那一次取出来跟这次比，不要凭印象说"和之前一样"。'
                    + '只能读主对话自己的记录，读不到代理的。',
                parameters: {
                    type: 'object',
                    properties: {
                        action: { type: 'string', description: 'list（默认）/ grep / read' },
                        index: { type: 'integer', description: 'read 必填：调用序号（list / grep 返回的 index），从 1 数' },
                        pattern: { type: 'string', description: 'grep 必填：正则或关键词，在所有历史工具结果里搜' },
                        name: { type: 'string', description: 'list 可选：只看某个工具，比如 library_read' },
                        q: { type: 'string', description: 'list 可选：按目标/参数里出现的文字过滤，比如 ws/' },
                        offset: { type: 'integer', description: 'read 可选：从第几个字符开始，默认 1；list 用它是翻页' },
                        limit: { type: 'integer', description: 'read 可选：返回多少字符，默认 8000，最多 40000；list 用它定每页几条，默认 40' },
                        max_hits: { type: 'integer', description: 'grep 可选：最多几条命中，默认 20，最多 100' },
                    },
                },
            },
        },
    };
    // DeepSeek 应用 API 的工具定义单独放在 deepseek-app.js 里：
    // 那边零依赖、能脱离插件直接在 Node 里跑真接口自测，这里只做挂载。
    Object.assign(all, DS_TOOL_DEFS);
    const defs = names.map((n) => all[n]).filter(Boolean);
    // 统一多端选择：每一个工具都有可选 device（不是已有业务参数 target，避免和文件/楼层目标冲突）。
    // 不填=当前操作端（本机）；可填 local/operator、端名 label、clientId/deviceId 或唯一前缀、all。
    // 真正路由在 tools.js 入口：发到别端时经受权命令通道，目标端实际执行并回传结果。
    for (const d of defs) {
        const fn = d && d.function ? d.function : null;
        const params = fn && fn.parameters ? fn.parameters : null;
        if (!params || typeof params !== 'object') continue;
        if (!params.properties || typeof params.properties !== 'object') params.properties = {};
        if (!params.properties.device) {
            params.properties.device = {
                type: 'string',
                description: '可选：在哪个端执行这个工具。不填=当前操作端（本机）；可填端名、clientId/deviceId 或唯一前缀、local、all（全部在线端）。先用 list_devices 查看各端。',
            };
        }
    }
    return defs;
}

/**
 * 没配 DeepSeek key 时，把这 6 个 ds_* 工具从请求里摘掉。
 *
 * 为什么不留着让模型"试一次再说"：工具定义每一轮都要随请求发出去，
 * 6 个工具定义约 1.5KB token，而它们的共同前提是一个用户还没填的 key ——
 * 留着只会让模型去调一个注定失败的壳，还白占上下文。
 */
function withoutUnconfiguredDsTools(names) {
    if (getDeepSeekKey()) return names;
    return names.filter((n) => !String(n).startsWith('ds_'));
}

export function toolsForRole(role, type) {
    if (role === 'worker') {
        if (type === 'explore') return buildToolDefinitions(TOOL_SETS.read);
        if (type === 'floorEdit') {
            return buildToolDefinitions([
                ...TOOL_SETS.write,
                ...TOOL_SETS.floorRead,
            ]);
        }
        return buildToolDefinitions(withoutUnconfiguredDsTools([...TOOL_SETS.read, ...TOOL_SETS.write, ...TOOL_SETS.libraryWrite, ...TOOL_SETS.ask, ...TOOL_SETS.extraWrite]));
    }
    // 主对话这里多挂四个：task（派代理）＋ 控制三件套（send_message / list_agents / interrupt_agent）。
    // 为什么要单独列出来而不是塞进 TOOL_SETS.all：那三个只在主对话这一侧成立（代理之间不许互相指挥）。
    return buildToolDefinitions(withoutUnconfiguredDsTools([...TOOL_SETS.all, 'task', 'send_message', 'list_agents', 'interrupt_agent']));
}
