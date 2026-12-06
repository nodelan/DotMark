# DotMark 第 1 周技术验证

验证环境为 Apple M4 Pro、48 GiB 内存、macOS 26.6.2 和 Google Chrome 158.0.8127.108。两项测试使用独立浏览器配置和临时目录，本机 Chrome 日常配置和实际 Obsidian Vault 未参与。除包含同一 PoC 源码的临时 MV3 扩展包外，WXT 构建产物也通过了原生选择目录、写入并回读、重启恢复句柄三项验证。

## Vault 目录句柄

| 操作 | 观察结果 |
| --- | --- |
| 固定扩展 ID，运行原生 `showDirectoryPicker({ mode: 'readwrite' })` 并选择空测试目录 | 在 Chrome 提示中授权后，PoC 将句柄保存至 IndexedDB，`queryPermission()` 返回 `granted` |
| 通过保存的句柄写入随机命名的测试文件 | Chrome 写入成功并回读验证了同一内容 |
| 完全退出 Chrome，以相同配置重启，打开同一扩展来源 | PoC 从 IndexedDB 恢复句柄和目录名，读写权限变为 `prompt` |
| 点击“重新授权”并在 Chrome 提示中允许，然后再次退出和重启 | 授权恢复为 `granted`。重启后仍可读取同一句柄，读写权限再次变为 `prompt` |

导出时可沿用已保存的句柄。先查询 `readwrite` 权限，若需更新授权，由用户点击“重新授权”直接调用 `requestPermission()`。未获授权时可提供 ZIP 下载。Chrome 还支持在部分情况下持久授权，因此每次导出都以查询结果为准。[File System Access API](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access) · [Chrome 持久授权说明](https://developer.chrome.com/blog/persistent-permissions-for-the-file-system-access-api)

## Gemini Nano 结构化输出

Chrome 158 的扩展页面和 MV3 Service Worker 都可调用 `LanguageModel.availability()`，新配置均返回 `downloadable`。在扩展页面点击运行后，`create()` 开始下载并触发 `downloadprogress`，下载完成后进入实测。

PoC 为同一固定英文样例创建五个独立会话。临时 MV3 扩展包首轮为 5/5 通过。重启 Chrome 后用相同配置加载 WXT 构建产物，模型状态为 `available`，复测同为 5/5 通过。两轮结果均通过 JSON 解析、字段检查及唯一来源编号 `B1`、`B2` 检查。WXT 复测单次生成耗时为 1,141–2,464 ms，计时从 `prompt()` 调用起，模型下载和会话创建各有独立耗时。

用于网页 Note 时还需验证编号存在于本次原文区块中。Chrome 文档列出的扩展支持起点为 Chrome 138，实际启用还需根据设备的 `availability()` 状态判断。[Chrome Prompt API](https://developer.chrome.com/docs/ai/prompt-api#pass-a-json-schema)

## 复现

1. 运行 `npm run build`，在 Chrome 扩展管理页加载 `.output/chrome-mv3`。
2. 打开 `chrome-extension://<扩展 ID>/poc.html`。用空测试目录验证句柄、写入和重启后的授权状态。
3. 点击“运行测试”。模型下载完成后，页面列出各次结构校验和单次生成耗时。
