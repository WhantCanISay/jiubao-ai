# 第三方组件与许可

本发行包包含或改编了以下第三方作品。各第三方组件适用其自己的许可，而不是项目主许可。

| 组件 | 用途 | 位置 | 许可 |
| --- | --- | --- | --- |
| rough-notation | 正文手绘下划线 | `vendor/rough-notation.iife.js` | MIT，全文见 `vendor/rough-notation.LICENSE` |
| Lucide 图标（v1.77.0） | 界面 SVG 图标路径 | `ui/icons.js` | ISC；部分图标源自 Feather（MIT），全文见 `vendor/LUCIDE.LICENSE.txt` |
| Pyodide（314.0.8） | 浏览器内 Python 运行时加载器与 Micropip | `vendor/pyodide/` | MPL-2.0，全文见 `vendor/pyodide/LICENSE`；Micropip 0.11.1 及随 wheel 附带的许可原文一并在目录中 |
| CPython（3.14.2）标准库 | Pyodide 的 Python 标准库 | `vendor/pyodide/python_stdlib.zip` | PSF License，全文见 `vendor/pyodide/CPYTHON-LICENSE.txt` |
| bashkit-wasm（0.24.0） | 浏览器内 bash 解释器 | `vendor/bashkit/` | MIT，全文见 `vendor/bashkit/LICENSE`；NOTICE 与相关第三方许可见同目录 `NOTICE`、`THIRD_PARTY_LICENSES/` |
| v86（0.5.494）与 BIOS（commit 3d290f2） | 浏览器内 x86 虚拟机 | `bin/v86/` | BSD-2，全文见 `bin/v86/LICENSE` |
| Buildroot Linux 镜像（Buildroot 2024.05.2 / Linux 6.8.12 / BusyBox 1.36.1） | 虚拟机内核与用户态 | `bin/buildroot-bzimage68.bin` | 含 GPL-2.0 等组件；对应源码材料见下方说明 |

## 内置运行文件

Python（Pyodide）、bash（bashkit）、Linux 虚拟机（v86）的可执行运行文件随扩展安装；使用时只从扩展自身目录读到浏览器内存，不由 CDN 下载，也不需要在应用内保留第三方公网域名。Micropip 安装外部纯 Python 包、`pyfetch`/`curl` 访问网页或酒保为任务下载工具属于脚本主动联网，与内置运行文件随包是两回事。

## Linux 镜像对应源码

`bin/buildroot-bzimage68.bin` 是 v86 项目发布并由其作者构建的 Buildroot Linux 镜像；酒保镜像的来源副本为 <https://github.com/UPB-CS-ISO/v86-images>，文件 SHA-256 为 `507a759c70ab7a490a233be454d0b5b88bc667956a410b531cb4edc091e2eb1c`，与酒保随包文件一致。

镜像的构建配方、配置、补丁及对应第三方源码归档存放在同一公开仓库的 [`linux-source-1.0` 分支](https://github.com/WhantCanISay/jiubao-ai/tree/linux-source-1.0)。该分支是许可材料，不是酒保的另一发行版本；安装酒保时不需要下载它。源码分支内的 `README.md` 给出材料清单、校验值、构建步骤与各组件的许可说明。

Lucide 图标按实际使用清单保留 Feather 的 MIT 声明；rough-notation 与 v86 的许可原文随包分发，不要删除。
