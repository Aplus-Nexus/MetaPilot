"""项目版本单一来源：项目版本 = 桌面打包版本 = 核心虚拟条目版本。

- 后端 main.py 的 APP_VERSION 引用此处；
- PluginManager._core_info() 上报的虚拟「core」条目 version 引用此处
  （它是 MetaPilot 自身的占位条目，不是任何真实插件）；
- Electron 打包脚本读取此处作为应用版本号。

改动版本只需改这一个文件，各端自动跟随。

注意：各插件（course / ai_insight / symlink / themes 等）有**独立的版本线**，
写在各自 plugin.json 的 version 字段。插件的 source=official 表示官方维护、
不可禁用/删除，其版本不必等于项目版本（例：项目 1.1.4 时 course 为 1.2.0）。
"""
VERSION = "1.1.5"