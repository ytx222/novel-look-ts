---
version: alpha
name: novel-look-ts
description: VS Code 内的本地与远程 TXT 书架，三种阅读方式共享一份进度。
omitted:
  - section: colors
    reason: 原生界面由 VS Code 当前主题控制，阅读页由 static/style.css 的主题变量控制。
  - section: typography
    reason: 原生界面和注释预览沿用 VS Code 字体，阅读页使用已有 readSetting。
  - section: rounded
    reason: 本轮使用 VS Code 原生控件，不定义独立形状系统。
  - section: spacing
    reason: 书架和状态栏由 VS Code 排版，阅读页沿用已有布局。
components:
  tree: {}
  modePicker: {}
  statusBar: {}
  commentPreview: {}
---

# novel-look-ts 界面约定

## Overview

面向在 VS Code 内阅读 TXT 的用户，阅读模式、命令和常驻状态标识使用简短英文，其余界面与配置说明沿用简体中文。当前项目没有日本市场或其他地区业务要求。视觉目标是融入编辑器，清晰区分书籍位置、阅读方式与同步状态。

本文件记录现有系统及此次功能调整，不生成主题变量。原生控件由 VS Code 拥有；阅读页的字体、方向、主题和滚动仍由 static/style.css、static/js/contextmenu.js 与 readSetting 拥有，不新建第二套主题。

## Colors

书架、QuickPick、状态栏和只读注释预览沿用宿主主题与高对比度支持。阅读页使用 --vscode-* 与已有自定义主题配置；本轮不修改其调色板。

## Typography

正文可以长于一个编辑器可视行。状态栏与原编辑器注释按完整 Unicode 字符分段；原编辑器的连续正文占位符依次显示片段，每个槽位的字符数可独立设置，未设置时沿用状态栏配置，不随窗口宽度调整。可选只读预览保留完整正文，通过编辑器换行展示。章节名、原正文行号、正文不共用含义。

## Layout

本地分类、“云同步”本地副本、“云书籍”远程树具有明确位置含义。bar read 的实际正文显示在状态栏左侧；comment read 不显示额外左侧标签。右侧只保留上下翻动、目录、隐藏和功能菜单五项，模式与其他操作进入原生菜单。远程树按展开范围读取，不阻塞本地书架启动。

## Elevation & Depth

继续使用宿主 TreeView、QuickPick 和确认消息，不增加网页式管理面板或自制弹窗。

## Shapes

使用原生 codicon 与现有书架图标；来源通过菜单、节点和提示说明，不仅依赖颜色。

## Components

- TreeViewProvider：本地书架、继续阅读和模式入口；CloudBook：远程目录及空/失败状态。
- VS Code QuickPick：选择当前书/章节的阅读方式，标出当前模式。
- reader/inline.ts：正文无点击动作，导航固定靠右；原编辑器装饰与只读预览由配置选择，均不修改源文档。模式使用 read、bar read、comment read，预览标签使用原文件名加 read。
- VS Code 消息与功能菜单同步项：覆盖确认、失败及按目标重试，同步状态不单独占用状态栏。书籍文件和进度操作保持独立。

## Accessibility

沿用原生键盘导航和焦点行为；所有图标操作有名称及提示。无占位符时可以打开使用示例。Alt+S/Alt+D 统一显示与隐藏三种模式；单键仅作用于内联阅读的编辑器或阅读控件焦点，组字与编辑辅助交互优先。注释默认将键盘焦点放到非文本控件供阅读按键使用，用户可点击源码继续编辑，或配置保留编辑器焦点。翻页不主动定位、滚动或清空再添加正文装饰。Read: Settings 与齿轮统一提供设置及原生快捷键入口，按键映射见 README.md。

## Verification

行为契约见 UX-CONTRACT.md，具体证据和限制见 REVIEW_HANDOFF.md。自动静态检查不能替代真实 VS Code 的正文、模式切换与源文件不变测试。
