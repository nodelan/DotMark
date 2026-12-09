# DotMark 同步架构与协议规范（SYNC.md）

> **权威基线说明**：本文档是 DotMark 所有**本地同步、外部工具互通（Obsidian / Git / WebDAV）、备份恢复及未来 Phase 2+ 云端多设备同步**的唯一架构与行为规范。后续凡涉及同步功能的开发、排错与重构，必须严格遵循本文档，确保多设备、多浏览器、Obsidian 与云端共存时逻辑一致、无环路、无覆盖丢数。
>
> 当前代码基线版本：`0.1.36` · 数据模型见 [`src/core/db/types.ts`](../src/core/db/types.ts)、[`src/core/sync/types.ts`](../src/core/sync/types.ts) 与 [`src/core/sync/board-merge.ts`](../src/core/sync/board-merge.ts)。
> **实现状态标注**：本文档区分 **「已实现（`0.1.32–0.1.36`：书签双向同步 + Phase 1.5 Obsidian 多设备双向同步、统一收敛引擎与同步层模块化架构）」** 与 **「规划落地（Phase 2+：云端 / Git / WebDAV）」**。

---

## 一、核心原则与不可违背的红线

### 1.1 双域彻底解耦（Domain Isolation）

DotMark 的同步系统严格划分为两个**互不交叉的数据域**，任何时候都不允许跨域混写：

| 数据域 | 管理的本地数据 | 本地/外部同步目标 | 未来云端目标 | 独立备份格式 |
|---|---|---|---|---|
| **域 A：收藏夹（书签域）** | 书签逻辑库 `LocalBookmarksStore`（本机暂存于 `localHandles['local-bookmarks-store']`） | 浏览器原生 `chrome.bookmarks`（书签栏、其他书签、移动书签） | 云端书签表（`cloud_bookmarks`） | 标准 Netscape HTML（`书签备份`） |
| **域 B：项目看板（看板域）** | Dexie `projects`、`items`、`notes`、`settings` | Obsidian Vault 目录（**双向多设备同步**；后续扩展 Git / WebDAV） | 云端看板表（`cloud_projects` / `items` / `notes` / `settings`） | `.dotmark.json` v2（`看板备份`） |

**硬性约束：**
- 书签同步与 HTML 备份/恢复**永不读写** `projects`、`items`、`notes`、`settings`。
- 项目看板同步（含 Obsidian / Git / WebDAV / 云端看板）与 `.dotmark.json` 备份/恢复**永不读写**浏览器原生书签与 `LocalBookmarksStore`。
- 浏览器书签同步与 HTML 导出**永不包含 Markdown 笔记**；项目看板 `.dotmark.json` 备份与 Obsidian 双向同步可包含关联 Markdown 笔记。

### 1.2 隐私与本机专属数据红线（Local-Only）

以下数据**严格限定在当前浏览器本机**，在任何同步（Obsidian / 云端 / 外部）或导出中都必须被显式剔除：

| 数据 / 表 / 字段 | 用途 | 是否允许同步（Vault / 云端） | 是否允许导出 |
|---|---|---|---|
| `Item.scrollY` | 当前设备阅读滚动位置 | **禁止** | **禁止** |
| `localSecrets`（API Key 等） | BYOK AI 服务密钥 | **禁止** | **禁止** |
| `localHandles` 整表（Vault 目录句柄、`device-id`、游标、变更日志等） | 本机文件系统句柄与运行状态 | **禁止整表同步**（仅书签逻辑实体按白名单抽取，见 §3.1） | **禁止** |
| `bookmarkMap`（`chromeBookmarkId`、`targetFolderId`） | 当前浏览器实例节点绑定 | **禁止** | **禁止** |
| `diagnostics` | 最近 7 天脱敏诊断事件码 | **禁止** | 仅手动「导出日志」 |

- **离线零外发红线**：未登录云账号 / 未开启云同步 / 未配置 AI 时，严禁产生任何外发网络请求。

### 1.3 单一写入入口、安全网与统一收敛引擎

- 看板域所有本地数据写入必须经过 [`src/core/db/library.ts`](../src/core/db/library.ts)，禁止 UI 元件直接写 `db.*`。
- 书签域所有本地数据写入必须经过书签同步模块（[`src/core/sync/bookmark-store.ts`](../src/core/sync/bookmark-store.ts) / [`src/core/sync/bookmark-changelog.ts`](../src/core/sync/bookmark-changelog.ts) / [`src/core/sync/bookmarks.ts`](../src/core/sync/bookmarks.ts)）。
- **同步层模块化分层（`0.1.36`）**：
  - [`src/core/sync/shared.ts`](../src/core/sync/shared.ts)：跨模块共用同步原语（`createUuid`、`sleep`、`finiteTime`、`createAsyncMutex`、`withWebLock`、`isWebLockHeld`、类型收窄辅助与 `createSyncScheduler`）；稳定设备 ID 与 JSON 句柄读写统一沉淀在 [`src/core/db/library.ts`](../src/core/db/library.ts)（`getDeviceId`、`readJsonLocalHandle`、`writeJsonLocalHandle`）。
  - 书签域拆分：`bookmark-store.ts`（纯/IDB 逻辑存储与 `mergeBookmarkStores`，零 `chrome.bookmarks` 依赖）+ `bookmark-changelog.ts`（轻量事件日志与回声过滤，供 `background.ts` Service Worker 单独引入，避免打包对账与 HTML 解析代码）+ `bookmarks.ts`（浏览器书签树协调器、首次同步与兼容 re-export）。
  - 看板/Obsidian 域拆分：`board-merge.ts`（统一 HLC 收敛引擎与墓碑）+ `obsidian-markdown.ts`（纯 Markdown/Frontmatter 解析、渲染与导出规划，零 FS/DB I/O）+ `obsidian-vault-fs.ts`（Vault FS I/O、`.dotmark-sync-state.json` 冲突副本自愈、旧版引导与协作声明锁）+ `obsidian.ts`（双向同步编排器、拉取巡检与兼容 re-export）。
- **破坏性操作安全网**：任何可能清空或全量覆盖某侧数据的同步操作（如首次书签同步、首次连接已有数据的 Obsidian Vault、首次云端登录选择单向覆写），必须：
  1. 先弹出明确告知影响范围的确认弹窗；
  2. 在执行任何写入/删除前自动生成并下载标准安全备份文件（书签为 HTML、看板为 `.dotmark.json`），并在界面明确展示**备份文件名**与**还原入口**。
- **统一收敛铁律（防多端打架）**：无论变更经由 **Obsidian Vault（本地共享/iCloud/Syncthing）** 还是经由 **Phase 2+ 云端（Supabase / Git / WebDAV）** 传播，同一数据域内的所有同步通道必须复用**同一套确定性收敛算法与冲突规则**（可交换、可结合、幂等），避免不同通道按不同规则互相覆写形成乒乓循环。

---

## 二、全局同步拓扑与单一真相源（Source of Truth）

```mermaid
flowchart LR
  subgraph DomainA["域 A：收藏夹（书签域）"]
    BrowserBM["当前浏览器 chrome.bookmarks\n(本机投影，chromeBookmarkId 仅本机有效)"]
    LocalBM["LocalBookmarksStore\n(本机逻辑真相源：id / updatedAt / deletedAt / syncVersion)"]
    CloudBM["云端 cloud_bookmarks\n(Phase 2+ 多设备收敛枢纽)"]
    BrowserBM <-->|"步骤1 吸收变更 / 步骤3 投影结果\n(runBookmarkSync)"| LocalBM
    LocalBM <-->|"步骤2 确定性合并\n(mergeBookmarkStores)"| CloudBM
  end

  subgraph DomainB["域 B：项目看板（看板域）"]
    IDB["本机 IndexedDB\n(projects / items / notes / settings)\n本机唯一真相源"]
    Outbox["outbox 离线变更队列\n(Phase 2 云同步)"]
    ObsVault["Obsidian Vault\n(.dotmark-sync-state.json + .md)\n多设备/多浏览器双向共享副本"]
    CloudBoard["云端 Supabase / Git / WebDAV\n(SyncAdapter)"]
    IDB <-->|"Pull→Merge→Push\n(mergeBoardSnapshots)\n双向同步，写回标 origin='remote-obsidian'"| ObsVault
    IDB -->|"本地与 Vault 变更原子入队"| Outbox
    Outbox -->|"pushChanges(ops)"| CloudBoard
    CloudBoard -->|"pullSince(cursor)\n标 origin='remote-cloud' 不回写 outbox"| IDB
  end
```

### 核心防乱铁律

1. **书签域**：云端**只与 `LocalBookmarksStore` 合并收敛**，绝不直接操作 `chrome.bookmarks`；每台设备的 `chrome.bookmarks` 仅作为本机投影。
2. **看板域**：本机 IndexedDB 是唯一枢纽。**Obsidian Vault** 与 **云端（`SyncAdapter`）** 都只与 IndexedDB 交互，互不直连；且两者共用同一套 `mergeBoardSnapshots` 字段级合并 + 墓碑引擎：
   - **纯本地多浏览器/多设备（无云账号）**：设备 A ↔ Obsidian Vault（本地共享目录 / iCloud / Dropbox / Obsidian Sync / Syncthing）↔ 设备 B，即可完成完整双向同步；
   - **Obsidian + 云端同时开启（Phase 2+ 混合模式）**：
     - 云端拉取落盘标 `origin: 'remote-cloud'`：**不回写 `outbox`**，但触发 Obsidian 异步同步（若 Vault 已通过云盘拿到同一版本，收敛结果为 0 差异，不产生多余写入）；
     - Obsidian 拉取落盘标 `origin: 'remote-obsidian'`：**不重新触发本轮 Obsidian 自动导出**，但将确有新增/更新的条目正常入队 `outbox` 推送给云端；
     - 因收敛算法严格单调幂等，同一变更即使经由云端与云盘两条路径到达，也只收敛一次，**绝不产生回环风暴**。

---

## 三、域 A：收藏夹 / 浏览器书签同步协议

实现文件：[`src/core/sync/bookmark-store.ts`](../src/core/sync/bookmark-store.ts) · [`src/core/sync/bookmark-changelog.ts`](../src/core/sync/bookmark-changelog.ts) · [`src/core/sync/bookmarks.ts`](../src/core/sync/bookmarks.ts) · 类型定义：[`src/core/sync/types.ts`](../src/core/sync/types.ts)

### 3.1 数据模型与标识规则（已实现 `0.1.32–0.1.33`）

每条逻辑书签 `LocalBookmarkEntry` 的字段白名单：

| 字段 | 说明 | 是否上云 |
|---|---|---|
| `id` | 跨设备稳定的逻辑 UUID | 是 |
| `title` / `url` / `canonicalKey` | 标题、标准网址与去追踪参数后的规范键 | 是 |
| `rootFolder` | 原生根目录枚举：`'bookmarks-bar' \| 'other' \| 'mobile'` | 是 |
| `folderPath` | 相对根目录的文件夹路径数组（如 `['Research', 'Papers']`） | 是 |
| `addedAt` | 首次添加时间（合并时取 `min`） | 是 |
| `updatedAt` | 最近修改时间（毫秒时间戳） | 是 |
| `deletedAt` | 软删除墓碑时间戳；`null` 表示活跃，非 `null` 表示已删除 | 是 |
| `updatedBy` | 最近写入该记录的稳定设备 ID（来源 `localHandles['device-id']`） | 是 |
| `syncVersion` | 单调递增逻辑版本号 | 是 |
| `chromeBookmarkId` | 当前浏览器内节点 ID | **否（仅本机，永不上云）** |

- **位置键（支持同 URL 在不同目录共存）**：
  `locationKey = canonicalKey + '\0' + rootFolder + '\0' + folderPath.map(lower).join('\0')`
- **内容哈希**：`syncHash(title, url, rootFolder, folderPath)` 存于 `bookmarkMap.lastSyncedHash`。
- **有序树结构快照与 Chrome 原生 HTML 互通（`0.1.44`）**：
  - `LocalBookmarksStore` 可选携带 `structure?: BookmarkTreeSnapshot`（按 `bookmarks-bar` / `other` / `mobile` 保存有序 `children` 树，节点为 `folder` 与 `bookmark` 交替序列，完整保留文件夹位于顶部/中间/底部的交错位置以及**空文件夹**）。
  - 导出 HTML（`buildBookmarkHtmlFromTree`）严格遵循 Chrome 原生 `bookmark_html_writer` 规范：`bookmarks-bar` 使用 `PERSONAL_TOOLBAR_FOLDER="true"`，`other` 子节点直接输出在最外层 `<DL><p>` 下（回导 Chrome 不产生多余的 `Other Bookmarks` 包装文件夹），`mobile` 在非空时输出顶层 `Mobile Bookmarks`；已同步浏览器时 `exportBookmarkHtml()` 优先直采浏览器实时树。
  - 导入 HTML（`parseBookmarkHtmlTree`）双向兼容任意语言 Chrome / Edge 原生导出（含 `PERSONAL_TOOLBAR_FOLDER="true"`、外层直属「其他书签」、空文件夹与自动忽略 `ICON="data:image/..."` Base64 图标）及旧版显式 `<H3>Other Bookmarks</H3>` 包装，恢复时在清空浏览器既有书签后按 `structure` 逐层同序重建。

### 3.2 首次同步协议

#### 本地首次同步（已实现 `0.1.33`）
1. **判定条件**：`hasCompletedBookmarkSync() === false`（无 `localHandles['bookmark-sync-last-v2']`）。
2. **弹窗询问基准**：点击「立即同步」后读取两侧条数，弹出 **「首次书签同步：选择基准来源」**：
   - **以浏览器书签为准**（`'browser'`）：清空 DotMark 本地原有书签，以浏览器当前书签全量覆盖。
   - **以 DotMark 书签为准**（`'dotmark'`）：清空浏览器原有书签与自定义文件夹，以 DotMark 本地书签全量覆盖。
3. **强制前置安全备份**：确认前自动导出并下载标准 HTML 备份 `dotmark-pre-sync-backup-YYYY-MM-DD-HHmm.html`（优先备份将被清空一侧；若该侧为空则备份保留侧快照），并明确提示文件名与 **「书签备份 → 恢复」** 还原路径。
4. 完成后写入 `bookmark-sync-last-v2`，后续同步直接走常规双向同步。

#### 未来首次云端绑定同步（Phase 2 必守）
当首次登录云账号且**本机与云端均有书签**时，严禁静默覆盖，必须提供三选一并先下载本地 HTML 备份：
1. **智能合并（推荐默认）**：先吸收本机浏览器变更 → `mergeBookmarkStores` 按最新时间戳合并 → 投影回本机浏览器；
2. **以云端书签为准**：下载本机备份后，以云端覆盖本机与浏览器；
3. **以本机书签为准**：保留云端快照后，以本机覆盖云端。

### 3.3 实时变更追踪与自写回声过滤（已实现 `0.1.32`）

1. **后台事件日志**：`background.ts` 从轻量的 [`src/core/sync/bookmark-changelog.ts`](../src/core/sync/bookmark-changelog.ts) 引入 `initBrowserBookmarkChangeTracking()`（不打包协调器、HTML 解析器或 Obsidian/ZIP 代码），实时监听 `chrome.bookmarks.onCreated / onChanged / onMoved / onRemoved`（删文件夹时递归展开子书签），写入 `localHandles['bookmark-browser-changelog']`（上限 2000 条）。
2. **跨标签页防回声**：同步持有 Web Lock `dotmark:bookmark-sync`（兼进程内 `syncLocked`）。`recordBrowserBookmarkEvent` 写入前通过 `navigator.locks.query()` 检测到锁被持有即直接忽略自写事件；同步结束时清理所有已消费与已触碰节点 ID。
3. **兜底时间推算**：扩展未运行期间发生的外部改删，检测到 `liveHash !== mapping.lastSyncedHash` 或节点消失时，以 `max(mapping.updatedAt + 1, now)` 推算。

### 3.4 本机双向三方裁决矩阵（`LocalBookmarksStore` ↔ `chrome.bookmarks`）

| 场景 | 本地状态 | 浏览器状态 | 裁决结果 |
|---|---|---|---|
| 1 | 活跃，未改 | 存在，未改 | 无变化（幂等） |
| 2 | 活跃，未改 | 存在，已改 | 浏览器胜出 → 更新本地 |
| 3 | 活跃，已改 | 存在，未改 | 本地胜出 → `update/move` 浏览器 |
| 4 | 活跃，已改 | 存在，已改（并发编辑） | 比较 `browserModifiedAt` 与 `local.updatedAt`，**最新时间戳胜出** |
| 5 | 活跃，曾映射 | 浏览器已删除 | 若本地有**晚于 `browserDeletedAt`** 的新编辑 → 本地胜出并重建回浏览器；否则本地写 `deletedAt = browserDeletedAt` 墓碑并删映射 |
| 6 | 墓碑（`deletedAt != null`） | 浏览器仍存在 | 若 `browserEffectiveAt > local.deletedAt` → 复活本地墓碑；否则删除浏览器书签 |
| 7 | 不存在 | 新增（未认领） | 拉取至本地 |
| 8 | 活跃，未映射且未认领 | 不存在 | 推送至浏览器并建 `bookmarkMap` |

> 处理顺序：先处理全部活跃条目，再处理墓碑条目，防止同 URL 多目录副本被墓碑误认领。

### 3.5 多设备并发云端同步协议（黄金三步 + `mergeBookmarkStores` + 防时钟漂移）

1. **黄金三步执行顺序**（全程持有 Web Lock `dotmark:bookmark-sync`）：
   - **Step 1（吸收本机浏览器 → LocalStore）**：先将当前浏览器未同步的增改移删落盘到 `LocalBookmarksStore`；
   - **Step 2（LocalStore ↔ Cloud 收敛）**：拉取 `since(lastCloudCursor)` 增量，用 `mergeBookmarkStores` 合并（保留本机 `chromeBookmarkId`），再推送本机增量并推进游标；
   - **Step 3（合并结果 → 投影回本机浏览器）**：运行 `runBookmarkSync`，将其他设备的新增、编辑与删除墓碑安全投影到当前浏览器。
2. **确定性收敛全序（`compareEntryRecency`）**：
   `effectiveTime = max(updatedAt, deletedAt ?? 0)` 降序 → `syncVersion` 降序 → 墓碑优先（同时间同版本防幽灵复活） → `updatedBy` 字典序 → `id` 字典序。满足**交换律、结合律、幂等性**。
3. **时钟漂移保护（Phase 2 必守）**：
   拉取云端增量后，客户端推进本地逻辑时间下限 `hlcFloor = max(Date.now(), serverTime, maxRemoteTimestamp + 1)`，后续本地写入取 `max(Date.now(), hlcFloor)`，防止系统时钟略慢的设备新修改被旧记录盖掉。
4. **墓碑 GC 与长期离线设备防复活**：
   本地墓碑保留 30 天（`BOOKMARK_TOMBSTONE_TTL_MS`），云端至少保留 90 天并维护 `tombstoneWatermark`。若离线设备的 `cursor < tombstoneWatermark`，服务端必须返回 `FULL_RESYNC_REQUIRED`，禁止旧设备直接全量上传复活已删书签。

---

## 四、域 B：项目看板同步协议（Obsidian 双向多设备 + 未来云端 / Git / WebDAV）

### 4.1 现状问题诊断（为何 `0.1.33` 的 Obsidian 同步在多设备下不可用）

`0.1.33` 版本的 [`src/core/sync/obsidian.ts`](../src/core/sync/obsidian.ts) 是**纯单向导出（`IndexedDB → Vault`）**，当第二个浏览器或另一台设备连上同一个 Obsidian Vault 时会触发 4 类结构性缺陷：

1. **无反向拉取（Pull）**：第二个浏览器连上已有 Vault 后，不会拉回第一个浏览器的看板、卡片与笔记，本地库依然为空或仅有本机条目。
2. **`Index.md` 单端全量覆写**：每个浏览器只用自己的 IndexedDB 重写 `<subdir>/Index.md`，后同步的浏览器会直接抹掉先同步浏览器的索引条目。
3. **误删其他设备的空看板目录**：`cleanupStaleBoardFolders` 会将“不在当前浏览器本地库中且为空”的目录删除，导致设备 B 删除设备 A 新建的空看板。
4. **跨浏览器 `dotmark_id` 不一致导致互相覆写**：不同浏览器收藏同一 URL 会生成不同 `item.id`，但旧扫描逻辑仅按 `dotmark_id` 匹配，不按 `canonicalKey` 归并，导致同名 `.md` 被来回覆写且无法识别删除墓碑。

**结论**：从 Phase 1.5 起，Obsidian 同步必须正式升级为**支持多浏览器/多设备共用的真双向同步（`DotMark ↔ Obsidian Vault`）**，并与未来云端同步共享同一套数据契约与收敛引擎。

### 4.2 看板域统一同步模型与两阶段删除（软删除 + 彻底清除墓碑）

所有看板同步通道（Obsidian Vault / Supabase / Git / WebDAV）共同遵守以下实体契约：

- **核心同步实体**：`projects`、`items`、`notes`（可选 `settings` 仅云端同步，不写入 Obsidian Vault 以免影响多设备本机主题/语言偏好）。
- **字段级逻辑时钟（`fieldClock`）**：
  格式为固定宽度可字典序比较的 HLC 字符串：
  `"<13位零填充epochMs>:<4位零填充logicalCounter>:<deviceId>"`
  每次写入任意字段时，同时更新实体 `updatedAt` 与对应字段的 `fieldClock[field]`；并维持本机 `hlcFloor = max(Date.now(), lastSeenRemoteMs + 1)` 抵御设备时钟偏差。
- **两阶段删除与防复活（解决「清空近期删除」与多端冲突）**：
  1. **阶段 1 · 软删除（移入近期删除）**：写入 `deletedAt = now`（用户可在 `trashCleanDays` 内恢复；恢复时清为 `null` 并推进 `fieldClock.deletedAt`）。
  2. **阶段 2 · 永久清除（自动清理到期 / 手动清空近期删除 / 彻底删除）**：
     - 本地从 `items` / `notes` 表永久删除正文与元数据的同时，**必须写入一条轻量彻底删除墓碑** `PurgeTombstone { entity, id, canonicalKey?, purgedAt, purgedBy }`（存本机 `purgedTombstones` 及 Vault 清单 / 云端，保留 90 天直至 `tombstoneWatermark`）；
     - 其他设备拉取到晚于自身记录 `updatedAt` 的 `PurgeTombstone` 时，同步永久删除该条目，**彻底杜绝“A 已彻底清空近期删除，B 一上线又把旧条目同步回来”的复活 Bug**；
     - 若某设备在 `purgedAt` **之后**又重新收藏了同一 URL（新的 `savedAt > purgedAt`），按新活跃条目生效，不被旧清除墓碑误杀。

### 4.3 看板域统一冲突解决矩阵（Obsidian 双向与云端完全共用）

**严禁整行 Last-Write-Wins**，必须按实体与字段语义合并（核心纯函数 `mergeBoardSnapshots`）：

| 实体 | 字段 / 场景 | 冲突解决规则 |
|---|---|---|
| `Project` | `name` / `description` / `icon` / `pinned` / `sortOrder` / `archivedAt` / `deletedAt` | 字段级 HLC LWW（`fieldClock`）；跨设备离线创建**同名看板**（大小写/首尾空格归一化相同且均未删除）按 `createdAt` 较早者为主 ID 归并，自动重映射归属卡片的 `projectId` |
| `Item` | 跨设备离线收藏同一 URL（不同 `id`，相同 `canonicalKey`） | 按 `canonicalKey` 归并：保留确定性主 `id`（已存在于 Vault/云端者优先，其次 `savedAt` 较早者，再次 `id` 字典序较小者），`savedAt = min(a, b)`，将副 `id` 关联的 `Note` 合并到主 `itemId` |
| `Item` | `title` / `summary` / `coverUrl` | 字段级 HLC LWW；且 `titleEdited` / `summaryEdited` / `coverEdited` 取布尔 `OR`——已人工编辑（`true`）的字段永远不被另一端的后台自动补抓覆盖 |
| `Item` | `projectId` / `readState` / `readAt` / `sortOrder` / `archivedAt` / `deletedAt` | 字段级 HLC LWW（允许设备 A 改标题同时设备 B 标已读/移动看板，两项变更同时保留） |
| `Item` | `scrollY` | **本机专属，永不同步到 Vault 或云端** |
| `Note` | `handwrittenMd`（核心资产，**严禁静默丢字**） | 单端修改直接采用；**双端离线并发修改同一篇笔记**（双方正文不同且均晚于上次同步基线）→ 较新 HLC 版本保留在 `handwrittenMd`，另一端完整正文无损保存至 `Note.conflictCopyMd`，UI 显式提示用户对比合并后清除 |
| `Note` | `aiSummaryMd` / `displayMode` / `anchors` | `aiSummaryMd`、`displayMode` 按字段级 LWW；`anchors` 按 `blockId` 去重合并 |
| `PurgeTombstone` | 永久清除 vs 活跃/软删 | `purgedAt >= entity.updatedAt` → 执行永久删除；`entity.savedAt > purgedAt`（清空后重新收藏）→ 活跃条目胜出 |

### 4.4 Obsidian Vault 多设备双向同步协议（已实现 `0.1.35` · `0.1.36` 模块化分层 · Phase 1.5）

实现文件：[`src/core/sync/obsidian-markdown.ts`](../src/core/sync/obsidian-markdown.ts)（纯 Markdown/Frontmatter 与规划）· [`src/core/sync/obsidian-vault-fs.ts`](../src/core/sync/obsidian-vault-fs.ts)（Vault FS I/O、冲突副本自愈与声明锁）· [`src/core/sync/obsidian.ts`](../src/core/sync/obsidian.ts)（双向同步编排与拉取调度）· [`src/core/sync/board-merge.ts`](../src/core/sync/board-merge.ts)（统一收敛引擎）

#### 1. Vault 目录双层存储结构
```text
<Vault>/<subdir>/
├── .dotmark-sync-state.json          # 机器同步状态清单（跨设备真相收敛载体，Obsidian 自动忽略隐藏文件）
├── .dotmark-lock-<clientId>          # 临时互斥声明锁（TTL 30s，同步结束自动删除）
├── Index.md                          # 唯一根索引（由“合并后全局态”生成，永不由单端覆写）
├── <BoardName>/                      # 活跃项目看板目录（含空看板）
│   └── <PageTitle>.md                # 网页卡片与关联笔记（frontmatter + 受管区块 + 区块外用户手写内容）
├── Unsorted/                         # 未整理网页
└── Archive/                          # 归档网页（恢复时无损迁回原看板，保留手写内容）
```

- **`.dotmark-sync-state.json`（`schemaVersion: 1`）内容**：
  - `vaultSyncId`（UUID，标识该 Vault 同步根）、`updatedAt`、`tombstoneWatermark`
  - `projects`（含 `deletedAt` 与 `fieldClock`）
  - `items`（含 `canonicalKey`、`archivedAt`、`deletedAt`、`fieldClock`，**严禁含 `scrollY`**）
  - `notes`（含 `handwrittenMd`、`conflictCopyMd`、`fieldClock`、`lastExportedNoteHash`）
  - `purges`（90 天内彻底清除墓碑列表 `PurgeTombstone[]`）
- **Markdown Frontmatter 增强字段**：
  在既有字段基础上补齐 `canonical_key`、`board_id`、`updated_at`，使 `.md` 扫描可同时按 `dotmark_id` 与 `canonical_key` 精准定位，不再因跨设备 UUID 不同而重复或覆写。
- **Obsidian 内直接编辑笔记的双向回流规则**：
  - **受管区块外内容**（`<!-- dotmark:start/end -->` 之外的用户手写正文、双链、自定义 YAML 属性）：100% 保留于 `.md` 文件中，DotMark 永不覆写也不删除。
  - **受管区块内 `## Note` 正文**：同步时提取 `.md` 中 `## Note` 正文并计算哈希，与清单中记录的 `lastExportedNoteHash` 比对：
    - 若与上次导出哈希不一致，说明用户在 Obsidian 中直接修改了该笔记；
    - 若此时 DotMark 本机未修改 → 直接将 Obsidian 新正文回写至 `Note.handwrittenMd`；
    - 若 DotMark 本机也并发修改 → 触发 `Note.conflictCopyMd` 冲突副本保护，绝不丢字。

#### 2. 首次连接已有 Vault 的安全协议（防止设备 B 误盖设备 A）
当浏览器首次连接一个 Obsidian Vault（或连接了不同 `vaultSyncId` 的新 Vault）时：
1. 先读取 Vault 现状（若存在 `.dotmark-sync-state.json` 直接读取；若是 `0.1.33` 旧版生成的 Vault 尚无该清单，则自动扫描现有文件夹与 `.md` 的 frontmatter + `## Note` **无损引导重建初始状态**，确保历史数据零丢失）。
2. 比对本机 IndexedDB 与 Vault 双方条数：
   - **Vault 为空 & 本机有数据**：直接执行首次导出并写入 `.dotmark-sync-state.json`；
   - **本机为空 & Vault 有数据**：直接执行首次拉取，将设备 A 同步在 Vault 中的看板、网页、归档与笔记完整恢复到设备 B 的 IndexedDB；
   - **双方均有数据**：弹出 **「首次连接 Obsidian Vault：选择同步方式」** Liquid Glass 弹窗：
     1. **智能合并两端（推荐默认）**：按 `mergeBoardSnapshots` 无损合并两端数据（保留双方看板、按 `canonicalKey` 去重、笔记冲突保留 `conflictCopyMd`），然后写回双方；
     2. **以 Obsidian Vault 为准**：先自动下载本机看板备份 `dotmark-pre-obsidian-sync-YYYY-MM-DD-HHmm.dotmark.json`（明确告知文件名与「看板备份 → 恢复」还原路径），再以 Vault 覆盖本机；
     3. **以本机看板为准**：先自动下载 Vault 当前状态备份 `.dotmark.json`（告知文件名与还原路径），再以本机覆盖 Vault。

#### 3. 常规双向同步的黄金三步顺序（`Pull → Merge → Push`）
每次手动同步或后台异步触发同步，在 **Web Lock `dotmark:obsidian-sync` + Vault 声明锁 `.dotmark-lock-<clientId>`** 保护下严格执行：

1. **Step 1 · 读取与冲突文件吸收（Pull）**：
   - 读取 `.dotmark-sync-state.json`；
   - **云盘同步冲突自愈（关键！）**：若 iCloud / Dropbox / OneDrive / Syncthing 因双端离线并发写产生了类似 `.dotmark-sync-state (conflict ...).json` 的冲突副本，全部读入并按 `mergeBoardSnapshots` 自动合并吸收后清理冲突副本，彻底避免云盘同步冲突丢数据；
   - 扫描 `.md` 文件（按 `dotmark_id` 与 `canonical_key` 建立双索引），检测用户在 Obsidian 内对 `## Note` 的直接编辑。
2. **Step 2 · 确定性收敛并落盘本机（Merge → IndexedDB）**：
   - 运行 `mergeBoardSnapshots(localSnapshot, vaultSnapshot, obsidianNoteEdits)`；
   - 若合并结果相对本机有变更，通过 `library.ts` 的 `applyRemoteBoardMerge(merged, { origin: 'remote-obsidian' })` 写入 IndexedDB（不回触发本轮 Obsidian 导出；若启用了 Phase 2 云同步，则将新增/变更入队 `outbox`）；
   - 更新本机 `hlcFloor`。
3. **Step 3 · 将合并后全局态投影回 Vault（Push）**：
   - 仅创建/更新/迁移内容或路径确有变化的 `.md` 文件（始终保留受管区块外手写内容）；
   - 根据**合并后的全局状态**生成 `<subdir>/Index.md`（彻底消除单端覆盖索引问题）；
   - **安全目录清理**：仅清理在**合并后全局态**中明确被删除（`deletedAt != null` / 已 purge）或重命名的看板旧目录，且绝不删目录内非 DotMark 用户文件，**绝不误删其他设备新建的空看板目录**；
   - 写入最新 `.dotmark-sync-state.json`（更新 `lastExportedNoteHash` 与 `tombstoneWatermark`）。

#### 4. 自动拉取与多设备实时性
- **本地变更触发**：本机新增/编辑/移动/删除看板、卡片或笔记时，`onLibraryMutated` 标记 `obsidian-sync-pending = '1'` 并触发防抖异步双向同步（先 Pull 再 Merge 再 Push）。
- **远端变更感知（设备 B 感知设备 A 的修改）**：
  - 浏览器 `FileSystemDirectoryHandle` 无原生 `fs.watch` 广泛支持，因此采用**三时机轻量拉取**：
    1. 看板页 / 侧边栏 / 设置页打开或窗口重新获得焦点（`visibilitychange` / `focus`）时，若距上次同步超过冷却时间（如 10 秒）且已获目录读写权限，静默触发一次双向同步；
    2. 开启定时巡检（如页面活跃期间每 60 秒轻量检查 `.dotmark-sync-state.json` 的 `lastModified` / `updatedAt`，未变化时零写入直接跳过）；
    3. 用户随时可在设置页或看板点击「立即同步」。
- **Service Worker 解耦铁律保持不变**：`FileSystemDirectoryHandle` 绝不进入 Service Worker，由前台页面执行读写。

### 4.5 Outbox 与 `SyncAdapter` 云端接入规范（Phase 2+）

[`src/core/sync/types.ts`](../src/core/sync/types.ts) 已预留统一抽象接口 `SyncAdapter`：

```ts
export interface SyncAdapter {
  pushChanges(ops: OutboxRecord[]): Promise<{ acceptedIds: string[]; cursor: string }>;
  pullSince(cursor: string | null): Promise<{ ops: OutboxRecord[]; cursor: string }>;
  subscribe(onRemoteChange: () => void): () => void;
  getStatus(): SyncStatus;
}
```

**接入云端（Supabase / Git / WebDAV）时的铁律：**
1. **本地写操作原子入队**：`library.ts` 每次本地变更（含 `origin: 'remote-obsidian'` 带来的有效变更）在同一 Dexie `rw` 事务内写入实体表与 `outbox` 表。
2. **云端拉取禁止回写 `outbox`**：`applyRemoteBoardMerge(ops, { origin: 'remote-cloud' })` 写入 IndexedDB 时**绝不写入 `outbox`**，但触发 `onLibraryMutated()` 让已连接的 Obsidian Vault 异步同步最新状态。
3. **幂等推送与依赖保序**：`OutboxRecord.id` 为服务端幂等去重键；推送按 `projects → items → notes → purges` 顺序，防止外键悬挂。
4. **长期离线保护**：若客户端 `cloud-board-cursor < server.tombstoneWatermark`，服务端返回 `FULL_RESYNC_REQUIRED`，客户端拉取全量快照经 `mergeBoardSnapshots` 对账，不盲推旧数据复活已删条目。

---

## 五、备份、恢复与自动清理的同步联动规则

| 功能 | 作用范围 | 与双向同步的协同规则 |
|---|---|---|
| **书签备份 / 恢复（HTML）** | 域 A（`LocalBookmarksStore` + `chrome.bookmarks`） | 导出自动过滤 `deletedAt != null` 墓碑；**恢复为两步破坏性覆盖**（确认弹窗红框警示并采用危险按钮，先验证书签权限）：1) 先重置 `LocalBookmarksStore` 并为原有未命中条目写入 `deletedAt` 墓碑；2) 在跨标签页互斥锁与回声过滤保护下清空浏览器既有全部书签并写入恢复后的书签与文件夹，同时重建 `bookmarkMap` 与同步摘要 |
| **看板备份 / 恢复（`.dotmark.json` v2）** | 仅域 B（`projects` / `items` / `notes` / 通用 `settings`） | 严格剔除 `scrollY`、`localSecrets`、`localHandles`；**恢复为破坏性覆盖**（确认弹窗红框警示并采用危险按钮）：先校验文件再清空本地 `projects` / `items` / `notes` 并写入备份内容，对被移除条目补记 `PurgeTombstone`（同时清理已恢复条目的旧墓碑），自动同步到 Obsidian Vault 与云端 `outbox` |
| **自动清理期限（7/30/90 天）与清空近期删除** | 仅域 B 近期删除项 | 永久删除本地记录并写入 `PurgeTombstone`（保留 90 天）同步至其他设备/Vault/云端防复活；**绝不删除用户已导出的 Obsidian 区块外手写笔记** |
| **清除已读（30/90/180 天，手动/自动）** | 仅域 B 已读活跃项 | 软移入「近期删除」（写入 `deletedAt` 与 `fieldClock.deletedAt`），天然同步至各端，绝不删 Obsidian 笔记 |
| **归档卡片操作** | 仅域 B 归档项 | 无一键清空，仅支持卡片手动恢复或删除；通过 `archivedAt` 字段在各端与 Vault `Archive/` 间无损迁移 |

---

## 六、并发锁、本地键与防回环总表

新增任何同步适配器前，先核对下表，防止锁冲突、句柄键撞名或死循环：

| 名称 / Key | 类型 | 所属模块 | 作用 |
|---|---|---|---|
| `dotmark:bookmark-sync` | Web Lock (`ifAvailable: true`) | `src/core/sync/bookmarks.ts` / `bookmark-changelog.ts`（经 `shared.ts`） | 书签同步跨标签页互斥锁；同时供 `background.ts` 过滤自写回声 |
| `dotmark:bookmark-changelog` | Web Lock（串行排队） | `src/core/sync/bookmark-changelog.ts`（经 `shared.ts`） | 浏览器书签事件日志跨标签页串行写锁 |
| `dotmark:obsidian-sync` | Web Lock（串行排队） | `src/core/sync/obsidian.ts`（经 `shared.ts`） | Obsidian 双向同步跨标签页串行锁 |
| `.dotmark-lock-<clientId>` | Vault 声明锁文件（TTL 30s） | `src/core/sync/obsidian-vault-fs.ts` | 多设备/多浏览器共享同一 Vault 目录时的跨进程互斥锁 |
| `dotmark:cloud-board-sync` | Web Lock（Phase 2 预留） | 未来 `src/core/sync/cloud-board.ts` | 项目看板云端推送/拉取跨标签页互斥锁 |
| `.dotmark-sync-state.json` | Vault 隐藏清单文件（Phase 1.5） | `src/core/sync/obsidian-vault-fs.ts` / `obsidian.ts` | 跨设备/多浏览器 Obsidian 双向同步的规范状态与墓碑清单 |
| `local-bookmarks-store` / `local-bookmarks-backup-html` | `localHandles` Key | `src/core/sync/bookmark-store.ts` | 书签逻辑存储与 Netscape HTML 缓存 |
| `device-id` | `localHandles` Key | `src/core/db/library.ts`（`getDeviceId()`）与 `src/core/sync/shared.ts`（全同步层共享） | 当前浏览器实例稳定设备 ID（统一用于 `updatedBy`、HLC 与 Vault 锁） |
| `bookmark-browser-changelog` / `bookmark-sync-last-v2` | `localHandles` Key | `src/core/sync/bookmark-changelog.ts` / `bookmark-store.ts` | 浏览器书签事件日志 / 最近同步摘要（兼首次同步判定） |
| `obsidian-vault` / `obsidian-subdir` / `obsidian-last-sync` / `obsidian-sync-pending` / `obsidian-vault-sync-id` / `obsidian-last-note-hashes` / `obsidian-pre-sync-safety-backup` | `localHandles` Key | `src/core/sync/obsidian.ts` / `obsidian-vault-fs.ts` | Obsidian 目录句柄、子目录、上次同步记录、待同步标记、Vault 身份标识、本机笔记基线哈希与首次覆写前安全备份快照 |
| `board-purged-tombstones` / `board-hlc-floor` | `localHandles` Key（已实现 `0.1.35`） | `src/core/db/library.ts` | 彻底清除墓碑（90 天）与本机 HLC 逻辑时钟下限 |
| `cloud-bookmark-cursor` / `cloud-board-cursor` | `localHandles` Key（Phase 2 预留） | 未来云同步适配器 | 云端书签与项目看板增量拉取游标 |

---

## 七、多设备双向同步上线前必过验收清单

无论上线 **Phase 1.5（Obsidian 多设备双向同步）** 还是 **Phase 2+（云端同步 / Git / WebDAV）**，以下 12 项必须全部通过自动化测试与真机验收方可合并：

1. **双域零串扰**：书签同步绝不读写 `projects/items/notes`，看板/Obsidian 同步绝不读写浏览器书签。
2. **隐私零泄漏**：检查 Vault `.dotmark-sync-state.json` 与所有上云载荷，绝不出现 `scrollY`、`localSecrets`、`localHandles`、`chromeBookmarkId` 与 `diagnostics`。
3. **首次连接防误删**：本机与目标（浏览器 / Obsidian Vault / 云端）均有数据时，首次同步必须弹窗让用户选「智能合并」或单向基准，并在任何覆写前自动下载安全备份文件。
4. **双浏览器共用同一 Vault 双向收敛**：浏览器 A 建空看板、收藏网页并写笔记；浏览器 B 连接同一 Vault 后自动拉取全部看板、网页与笔记；浏览器 B 修改/归档/删除并新建网页后，浏览器 A 同步即可准确收到且 `Index.md` 完整包含双端条目、不误删空看板。
5. **跨浏览器同 URL 归并**：浏览器 A 与浏览器 B 离线分别收藏同一 URL（生成不同 `item.id`），连接同一 Vault / 云端后按 `canonicalKey` 自动归并为单一条目与单一 `.md` 文件，保留最早 `savedAt` 且不丢任何一方笔记。
6. **Obsidian 手写内容零损失**：在 Obsidian 中修改受管区块外手写正文、双链与自定义 YAML 属性，经过多轮双端同步与归档迁移后 100% 保留；直接修改受管区块内 `## Note` 能正确回流至 DotMark。
7. **云盘冲突文件自愈**：模拟 iCloud / Dropbox 生成 `.dotmark-sync-state (conflict).json` 冲突副本，同步引擎能自动合并吸收所有冲突副本并保持交换律/幂等性，不丢失任何一端变更。
8. **彻底清除不复活**：设备 A 执行「清空近期删除」或到期自动清理后，生成 `PurgeTombstone`；设备 B 同步后同步永久移除，不会把已清空的条目反向复活，且已导出的 Obsidian 区块外手写笔记不受影响。
9. **笔记并发冲突零丢字**：两台设备（或 DotMark 与 Obsidian）并发修改同一篇 Markdown 笔记，同步后保留较新正文并将另一端完整内容写入 `Note.conflictCopyMd`，UI 显式提示用户合并。
10. **书签黄金三步防覆盖**：设备 B 在浏览器内删除/修改书签后同步，先吸收为本地时间戳再与云端合并，最后投影回浏览器，不被云端旧状态反覆盖。
11. **长期离线防复活**：离线超过墓碑保留期（`cursor < tombstoneWatermark`）的设备收到 `FULL_RESYNC_REQUIRED` 后走全量快照对账，不把历史已删条目复活。
12. **混合同步零回环**：同时开启 Obsidian 双向同步与云端同步时，云端拉取（`origin: 'remote-cloud'`）不回写 `outbox`，Obsidian 拉取（`origin: 'remote-obsidian'`）不重触发本轮导出，连续同步两次 diff 为 0。
