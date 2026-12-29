# 第三方组件与许可

本发行包包含或改编了以下第三方作品。各第三方组件适用其自己的许可，而不是项目主许可。

| 组件 | 用途 | 位置 | 许可 |
| --- | --- | --- | --- |
| rough-notation | 正文手绘下划线 | `vendor/rough-notation.iife.js` | MIT，全文见 `vendor/rough-notation.LICENSE` |
| Lucide 图标（v1.77.0） | 界面 SVG 图标路径 | `ui/icons.js` | ISC；部分图标源自 Feather（MIT），全文见 `vendor/LUCIDE.LICENSE.txt` |

## 内置运行文件

本分支仅保留浏览器内的 JavaScript 沙盒，不携带 Python、bash 或 Linux 虚拟机的运行文件；相应运行请求会因文件缺失不可用。

Lucide 图标按实际使用清单保留 Feather 的 MIT 声明；rough-notation 与 v86 的许可原文随包分发，不要删除。
