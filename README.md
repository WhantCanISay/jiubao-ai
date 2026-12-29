## 酒保AI `jiubao-ai`

**在 SillyTavern 侧栏里，让 AI 帮你查资料、改设定、写代码、改聊天、查问题。**

酒保是侧栏里的独立 AI 工作区：不替代酒馆，也不打断角色扮演。

## 使用前留意

> [!WARNING]
> - **Python / bash / Linux 默认关闭。** 到「设置 → 权限 → 工作区权限」按需开启。
> - **开启后不只是计算。** 可读写当前工作区并联网，不是页面沙盒。
> - **只运行可信脚本。** 脚本胶囊和启用 EJS 时运行的脚本能读取页面内存，包括 API 密钥。

- **换账号先重载页面。** 旧共享数据不自动迁移，需要请先备份。

<details>
<summary>展开看：权限与账号细节</summary>

- 新工作区默认严格沙盒：页面访问、其他扩展访问、AI 修改权限全部关闭。
- 原生运行时开关叫「允许 AI 调用 Python / bash / Linux」，按工作区开启。开启后可读写当前工作区并联网。
- 即使开启了运行时，也只有另行打开「允许 AI 修改权限文件」，AI 才能改工作区权限。
- Python、bash 等运行时可以联网，模型输出或抓取到的内容也可能诱导 AI 调用工具。
- 本地工作区、临时文件和同步缓存按酒馆确认的登录账号隔离。同一浏览器配置换账号时，请让酒馆正常重新载入页面，不要在旧标签页里并发使用另一个账号。
- 旧版无账号后缀的共享库不会自动迁移、删除或分配给先登录的账号；需要旧资料请先备份。

</details>

## 能做什么

- **独立工作区**：在侧栏让 AI 查资料、整理设定、写代码，不打断角色扮演。
- **改酒馆内容**：聊天楼层、世界书、预设、角色卡、正则、扩展设置；改动先预览，再应用。工作区文件与当前楼层可直接写。
- **选中就引用**：任意可选中文字，点引用就能追问，不用复制粘贴。
- **运行时随包带齐**：JavaScript 直接可用；Python、bash、Linux 按需开启，不用另装环境。

## 安装

打开 SillyTavern →「扩展」→「安装扩展」。**所有版本共用同一个安装地址：**

```text
https://github.com/WhantCanISay/jiubao-ai
```

| 版本（分支名） | 包含的运行时 | 总大小 |
| --- | --- | ---: |
| 全量版 `main`（可不填） | JavaScript 沙盒、Python、bash、Linux 虚拟机 | 38.31 MiB |
| 无 bash `no-bash` | JavaScript 沙盒、Python、Linux 虚拟机 | 30.76 MiB |
| 无 Linux `no-linux` | JavaScript 沙盒、Python、bash | 26.30 MiB |
| 无 Python `no-py` | JavaScript 沙盒、bash、Linux 虚拟机 | 25.27 MiB |
| 仅 Python `no-bash-no-linux` | JavaScript 沙盒、Python | 18.75 MiB |
| 仅 Linux 虚拟机 `no-py-no-bash` | JavaScript 沙盒、Linux 虚拟机 | 17.72 MiB |
| 仅 bash `no-py-no-linux` | JavaScript 沙盒、bash | 13.26 MiB |
| 仅 JS 沙盒 `js-only` | JavaScript 沙盒 | 5.71 MiB |

安装完成后 SillyTavern 会自动刷新。表中为解压后占用大小。离线安装可从 [Releases](https://github.com/WhantCanISay/jiubao-ai/releases) 下载对应 ZIP，解压到 `data/<你的 SillyTavern 用户名>/extensions/jiubao-ai/`。

## 许可

[AGPL-3.0-only](LICENSE) · 第三方组件与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
