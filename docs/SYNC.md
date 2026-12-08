# DotMark 同步架构与协议规范（SYNC.md）

> **权威基线说明**：本文档是 DotMark 所有**本地同步、外部工具互通、备份恢复及未来 Phase 2+ 云端多设备同步**的唯一架构与行为规范。后续凡涉及书签同步、项目看板同步、Obsidian / Git / WebDAV 同步及云端同步的开发与重构，必须严格遵循本文档，避免多端逻辑耦合或数据错乱。
>
> 当前代码基线版本：`0.1.34` · 数据模型见 [`src/core/db/types.ts`](../src/core/db/types.ts) 与 [`src/core/sync/types.ts`](../src/core/sync/types.ts)。

---

## 一、核心原则与不可违背的红线

### 1.1 双域彻底解耦（Domain Isolation）

DotMark 的同步系统严格划分为两个**互不交叉的数据域**，任何时候都不允许跨域混写：

| 数据域 | 管理的本地数据 | 本地/外部同步目标 | 未来云端目标 | 独立备份格式 |
|---|---|---|---|---|
| **域 A：收藏夹（书签域）** | `LocalBookmarksStore`（存于 `localHandles['local-bookmarks-store']`） | 浏览器原生 `chrome.bookmarks`（书签栏、其他书签、移动书签） | 云端书签表（`cloud_bookmarks`） | 标准 Netscape HTML（`书签备份`） |
| **域 B：项目看板（看板域）** | Dexie `projects`、`items`、`notes`、`settings` | Obsidian Vault 目录（后续扩展 Git / WebDAV） | 云端看板表（`cloud_projects` / `items` / `notes` / `settings`） | `.dotmark.json` v2（`看板备份`） |

**硬性约束：**
- 书签同步与 HTML 备份/恢复**永不读写** `projects`、`items`、`notes`、`settings`。
- 项目看板同步（含 Obsidian / Git / WebDAV / 云端看板）与 `.dotmark.json` 备份/恢复**永不读写**浏览器原生书签与 `LocalBookmarksStore`。
- 浏览器书签同步与 HTML 导出**永不包含 Markdown 笔记**；项目看板 `.dotmark.json` 备份与 Obsidian 导出可包含关联 Markdown 笔记。

### 1.2 隐私与本机专属数据红线（Local-Only）

以下数据**严格限定在当前浏览器本机**，在任何同步（云端/外部）或导出中都必须被剔除：

| 数据 / 表 / 字段 | 用途 | 是否允许同步上云 | 是否允许导出 |
|---|---|---|---|
| `Item.scrollY` | 当前设备阅读滚动位置（更新时不改 `Item.updatedAt`） | 禁止 | 禁止 |
| `localSecrets`（API Key 等） | BYOK AI 服务密钥 | 禁止 | 禁止 |
| `localHandles`（Vault 目录句柄、`device-id`、同步游标、变更日志、防回声守卫、同步前安全快照等） | 本机文件系统句柄与设备状态 | 禁止整表上云（仅提取 `local-bookmarks-store` 去除 `chromeBookmarkId` 与 `lastSyncedVersion` 后的逻辑书签） | 禁止整表导出 |
| `bookmarkMap`（`chromeBookmarkId`、`targetFolderId`） | 当前浏览器实例节点绑定 | 禁止 | 禁止 |
| `chrome.storage.local['dotmark.bookmark-trash']` | 浏览器书签软删恢复缓存（含本机 `originalId` / `parentId`） | 禁止 | 禁止 |
| `diagnostics` | 最近 7 天脱敏诊断事件码 | 禁止 | 仅手动「导出日志」 |

- **离线零外发红线**：未登录云账号 / 未开启云同步 / 未配置 AI 时，严禁产生任何外发网络请求。

### 1.3 单一写入入口与破坏性操作安全网

- 看板域所有数据写入必须经过 [`src/core/db/library.ts`](../src/core/db/library.ts)，禁止 UI 元件直接写 `db.*`。
- 书签域所有对 `LocalBookmarksStore` 与 `bookmarkMap` 的写入必须经过 [`src/core/sync/bookmarks.ts`](../src/core/sync/bookmarks.ts)（侧边栏/看板 UI 对 `chrome.bookmarks` 的交互修改与 [`src/core/bookmark-trash.ts`](../src/core/bookmark-trash.ts) 均由后台 `chrome.bookmarks` 事件日志捕获并在同步时吸收）。
- 任何**全量覆写或可能清空某侧数据**的同步操作（如首次书签同步、未来首次绑定云端），必须：
  1. 先弹出明确告知影响范围的确认弹窗；
  2. 在执行写入前先落盘一份本机防取消恢复快照（`localHandles['bookmark-pre-sync-safety-backup']`）并自动导出下载标准安全备份文件，同时在 UI 中明确提示**备份文件名**与**还原入口**。

---

## 二、全局同步拓扑与单一真相源（Source of Truth）

未来接入云端同步后，最容易混乱的是“浏览器、插件本地库、Obsidian、云端四方互写形成环路”。因此强制约定**分层拓扑与唯一枢纽**：

```mermaid
flowchart LR
  subgraph DomainA["域 A：收藏夹（书签域）"]
    BrowserBM["当前浏览器 chrome.bookmarks\n(本机投影，chromeBookmarkId 仅本机有效)"]
    LocalBM["LocalBookmarksStore\n(本机逻辑真相源：id / updatedAt / deletedAt / syncVersion)"]
    CloudBM["云端 cloud_bookmarks\n(Phase 2+ 多设备收敛枢纽)"]
    BrowserBM -->|"步骤1 只读吸收变更\n(absorbBrowserBookmarkChanges)"| LocalBM
    LocalBM <-->|"步骤2 LWW+墓碑合并\n(mergeBookmarkStores)"| CloudBM
    LocalBM <-->|"步骤3 投影结果\n(runBookmarkSync)"| BrowserBM
  end

  subgraph DomainB["域 B：项目看板（看板域）"]
    IDB["IndexedDB\n(projects / items / notes / settings)\n本机唯一真相源"]
    Outbox["outbox 离线变更队列"]
    CloudBoard["云端 Supabase\n(SyncAdapter)"]
    Obsidian["Obsidian Vault / Git / WebDAV\n(下游投影，Phase 2 可选双向)"]
    IDB -->|"本地写入原子入队"| Outbox
    Outbox -->|"pushChanges(ops)"| CloudBoard
    CloudBoard -->|"pullSince(cursor)\n标记 origin='remote' 不回写 outbox"| IDB
    IDB -->|"onLibraryMutated 异步触发"| Obsidian
  end
```

### 核心枢纽规则（防乱铁律）

1. **书签域**：云端**只与 `LocalBookmarksStore` 对话**，绝不直接操作 `chrome.bookmarks`；每个设备的 `chrome.bookmarks` 只是该设备 `LocalBookmarksStore` 的本地投影。
2. **看板域**：云端与 Obsidian/Git/WebDAV **都只与 IndexedDB 对话**，互不直接通信；所有外部写入回 IndexedDB 后统一由 `library.ts` 决定是否入队 `outbox` 和是否触发 `onLibraryMutated`。

---

## 三、域 A：收藏夹 / 浏览器书签同步协议

实现文件：[`src/core/sync/bookmarks.ts`](../src/core/sync/bookmarks.ts) · 类型定义：[`src/core/sync/types.ts`](../src/core/sync/types.ts)

### 3.1 数据模型与标识规则

每条逻辑书签 `LocalBookmarkEntry` 必须携带以下字段：

| 字段 | 说明 | 是否上云 |
|---|---|---|
| `id` | 跨设备稳定的逻辑 UUID | 是 |
| `title` / `url` / `canonicalKey` | 标题、标准网址与去追踪参数后的规范键 | 是 |
| `rootFolder` | 原生根目录枚举：`'bookmarks-bar' \| 'other' \| 'mobile'` | 是 |
| `folderPath` | 相对根目录的文件夹路径数组（如 `['Research', 'Papers']`） | 是 |
| `addedAt` | 首次添加时间（合并时取较早者 `min`） | 是 |
| `updatedAt` | 最近修改时间（毫秒时间戳） | 是 |
| `deletedAt` | 软删除墓碑时间戳；`null` 表示活跃，非 `null` 表示已删除 | 是 |
| `updatedBy` | 最近写入该记录的稳定设备 ID（`localHandles['device-id']`） | 是 |
| `syncVersion` | 单调递增逻辑版本号 | 是 |
| `lastSyncedVersion` | 本机已成功推送至云端的最高 `syncVersion` 水位（用于识别待推送增量） | **否（仅本机）** |
| `chromeBookmarkId` | 当前浏览器内节点 ID | **否（仅本机）** |

- **位置键（支持同 URL 存在于不同目录）**：
  `locationKey = canonicalKey + '\0' + rootFolder + '\0' + folderPath.map(lower).join('\0')`
- **内容哈希（变更检测，目录路径忽略大小写以避免与浏览器既有目录大小写差异反复乒乓）**：
  `syncHash(title, url, rootFolder, folderPath.map(lower))` 存于 `bookmarkMap.lastSyncedHash`。

### 3.2 首次同步协议（防止冷启动误删）

#### 本地首次同步（已于 `0.1.33` 实现，并于 `0.1.34` 加固）
1. **判定条件**：`hasCompletedBookmarkSync() === false`（即不存在 `localHandles['bookmark-sync-last-v2']`）。首次同步完成前，点击「预览差异」展示两侧差异的同时，会在差异面板顶部明确提示“首次同步需先点击「立即同步」选择基准来源”，避免与首次基准覆盖行为口径不一致。
2. **双侧均空快速建基线**：若浏览器与 DotMark 本地书签均为空（`0` vs `0`），直接完成基线初始化并提示进入常规双向同步，不弹出破坏性警告也不下载空备份文件。
3. **弹窗询问基准**：任一侧非空时，点击「立即同步」先读取两侧书签数量，弹出 **「首次书签同步：选择基准来源」** 弹窗：
   - **以浏览器书签为准**（`baseline = 'browser'`）：清空 DotMark 本地原有书签，全量拉取浏览器书签建立基线。
   - **以 DotMark 书签为准**（`baseline = 'dotmark'`）：清空浏览器所有可写根容器下的原有书签与自定义目录，全量推送 DotMark 书签建立基线。
4. **双重前置安全备份**：点击「备份并开始同步」后，**先于任何删除/覆写动作**自动生成标准 Netscape HTML 备份文件 `dotmark-pre-sync-backup-YYYY-MM-DD-HHmm.html`（优先备份将被清空的一侧；若该侧为空则备份保留侧作为快照），先持久化至 `localHandles['bookmark-pre-sync-safety-backup']`（防止用户在浏览器「另存为」对话框点取消导致无备份），再触发下载，并在弹窗与完成提示中明确告知文件名及 **「书签备份 → 恢复」** 还原入口。
5. 完成后写入 `bookmark-sync-last-v2`，后续点击「立即同步」直接进入常规双向同步。

#### 未来首次云端绑定同步（Phase 2 必守）
当用户首次登录云账号且**本机（须同时检查 `LocalBookmarksStore` 与已授权的 `chrome.bookmarks`）与云端均已有书签数据**时，严禁静默覆盖，必须提供三选一并先落盘快照且自动下载本地备份 HTML：
1. **智能合并（推荐默认）**：先执行 `absorbBrowserBookmarkChanges` 吸收本机浏览器书签，再用 `mergeBookmarkStores` 按最新时间戳合并本机与云端，然后调用 `runBookmarkSync` 投影回本机浏览器；
2. **以云端书签为准**：下载本机（含浏览器）备份后，先以云端快照替换 `LocalBookmarksStore`，再走**清空并重建浏览器书签**路径（等价于 `runInitialBookmarkSync('dotmark')`，**绝不可**调用 `runBookmarkSync`，否则浏览器旧书签会被当新增拉回云端）；
3. **以本机书签为准**：先保留云端快照版本并吸收本机浏览器书签，再用本机全量替换云端书签。

### 3.3 实时变更追踪与自写回声过滤

Chrome 的 `BookmarkTreeNode` 仅提供 `dateAdded`，**没有** `dateModified` 或 `dateDeleted`。因此采用两层时间机制：

1. **后台实时事件日志**：`background.ts` 启动及获得 `bookmarks` 权限后挂载 `initBrowserBookmarkChangeTracking()`，监听 `chrome.bookmarks.onCreated / onChanged / onMoved / onRemoved`（不仅删除文件夹，**重命名或移动文件夹**时也通过 `getSubTree` 递归展开所有子书签 ID），在跨标签页 Web Lock `dotmark:bookmark-changelog` 保护下记录 `{ kind, at }` 到 `localHandles['bookmark-browser-changelog']`（上限 2000 条）。无标题浏览器文件夹同样递归保留其下书签，避免与备份导出口径不一致。
2. **跨标签页防回声（双层防护）**：执行同步时持有 Web Lock `dotmark:bookmark-sync`（兼进程内 `syncLocked`），同步结束释放锁前同时写入短暂回声守卫 `localHandles['bookmark-sync-echo-guard']`（TTL 1.5s，记录本次触碰节点 ID）。`recordBrowserBookmarkEvent` 写入前同时检查同步锁与回声守卫——即使 Service Worker 在锁刚释放的瞬间才收到延迟事件，也不会将插件自写误记为外部变更。
3. **兜底时间推算**：若某变更发生在扩展未运行期间（无事件日志），检测到 `liveHash !== mapping.lastSyncedHash` 或已映射节点消失时，以 `max(mapping.updatedAt + 1, now)` 推算为最新变更时间。

### 3.4 本机双向三方裁决矩阵（`LocalBookmarksStore` ↔ `chrome.bookmarks`）

| 场景 | 本地状态 | 浏览器状态 | 裁决结果 |
|---|---|---|---|
| 1 | 活跃，与上次同步一致 | 存在，与上次同步一致 | 无变化（幂等） |
| 2 | 活跃，未改 | 存在，标题/URL/目录已改 | 浏览器胜出 → 更新本地 `LocalBookmarkEntry` |
| 3 | 活跃，已改 | 存在，未改 | 本地胜出 → `update/move` 浏览器书签 |
| 4 | 活跃，已改 | 存在，已改（双端并发编辑） | 比较 `browserModifiedAt` 与 `local.updatedAt`，**最新时间戳胜出** |
| 5 | 活跃，曾映射 | 已在浏览器中删除 | 若本地有**晚于 `browserDeletedAt`** 的新编辑 → 本地胜出并重建回浏览器；否则本地写入 `deletedAt = browserDeletedAt` 墓碑并删映射 |
| 6 | 墓碑（`deletedAt != null`） | 浏览器中仍存在 | 若 `browserEffectiveAt > local.deletedAt`（浏览器更晚编辑/重加）→ 复活本地墓碑；否则调用 `chrome.bookmarks.remove` 删除浏览器书签 |
| 7 | 不存在 | 新增（未认领） | 拉取新增到本地 `LocalBookmarksStore` |
| 8 | 活跃，未映射且未认领 | 不存在 | 推送新建到浏览器并建立 `bookmarkMap` |

> **处理顺序约束**：必须先处理所有活跃本地条目，再处理墓碑条目，防止同一 URL 在不同目录存在副本时，墓碑误认领另一份活跃书签的浏览器节点。

### 3.5 多设备并发云端同步协议（黄金三步顺序 + 收敛算法）

#### 为什么必须遵守「吸收 → 云端合并 → 投影」三步顺序？
当设备 A、B、C 同时与云端数据库同步时，每个设备必须严格按以下顺序在互斥锁 `dotmark:bookmark-sync` 内执行：

1. **Step 1 · 只读吸收本机浏览器变更（Browser → LocalStore）**：
   调用 `absorbBrowserBookmarkChanges`（**不修改** `chrome.bookmarks` 且设置 `pruneTombstones: false` 防止离线超 30 天的本地墓碑在推云前被过早裁剪），将用户刚在当前浏览器做的增、改、移、删落盘到 `LocalBookmarksStore`（生成准确的 `updatedAt` / `deletedAt` / `syncVersion++`）。
2. **Step 2 · 云端增量拉取与收敛（LocalStore ↔ Cloud）**：
   - 从云端拉取 `since(lastCloudCursor)` 的增量变更（包含墓碑）；
   - 调用纯函数 `mergeBookmarkStores(localStore, remoteDelta, { pruneTombstones: false })` 执行确定性两阶段合并（先按 `id` 归并，再按 `locationKey` 归并；**始终保留本机既有 `chromeBookmarkId`**，绝不覆盖为其他设备的节点 ID）；
   - 筛选 `syncVersion > (lastSyncedVersion ?? 0)` 的本机未上云增量推送至云端（服务端按同一 `compareEntryRecency` 规则执行幂等 upsert，拒绝旧版本覆盖新版本）；推送确认后仅更新对应条目的 `lastSyncedVersion = syncVersion`，**严禁用推送响应推进 `lastCloudCursor`**（`lastCloudCursor` 只由拉取响应推进）；推云成功后再安全裁剪过期本地墓碑。
3. **Step 3 · 投影回当前浏览器（LocalStore → Browser）**：
   运行 `runBookmarkSync`，将合并后来自其他设备的新增、重命名、移动以及删除墓碑投影到当前浏览器的 `chrome.bookmarks`，并更新 `bookmarkMap`。

> 若颠倒 Step 1 与 Step 2，当前浏览器中刚删除的书签尚未生成本地墓碑，云端拉取的旧活跃记录会错误覆盖本机意图；若在 Step 1 直接运行双向 `runBookmarkSync`，则会在拉取云端前误将陈旧本地状态写入浏览器。

#### 确定性收敛函数 `mergeBookmarkStores` 裁决规则
`mergeBookmarkStores`（已在 [`src/core/sync/bookmarks.ts`](../src/core/sync/bookmarks.ts) 实现并单元测试覆盖）采用 **Phase 1 按 `id` 归并 → Phase 2 按 `locationKey` 归并**（消除移动后的旧位置键残留与跨设备同位置不同 `id` 的顺序依赖），严格满足 **交换律、结合律、幂等性**：

比较两条同 `id` 或同 `locationKey` 的记录 `A` 与 `B` 时，按以下全序逐级裁决，且合并后一律保留 `winner.id` 与 `addedAt = min(A.addedAt, B.addedAt)`：
1. `effectiveTime = max(updatedAt, deletedAt ?? 0)`：时间戳大者胜；
2. `syncVersion`：版本号大者胜；
3. 墓碑平局规则：若时间戳与版本号完全一致，一方为墓碑而另一方为活跃，**墓碑胜出**（防止幽灵复活）；
4. `updatedBy` 码点序（`<` / `>`，禁止受系统语言影响的 `localeCompare`）大者胜 → `id` 码点序大者胜。

#### 墓碑 GC 与长期离线设备保护
- 本地墓碑默认保留 **30 天**（`BOOKMARK_TOMBSTONE_TTL_MS`），云端墓碑建议至少保留 **90 天**并维护服务端 `tombstoneWatermark`（最早仍保留墓碑的游标/时间）。
- **硬性防复活规则**：若某台设备离线超过云端墓碑保留期（请求 `cursor < tombstoneWatermark`），云端必须返回 `FULL_RESYNC_REQUIRED`。该设备**禁止直接上传旧本地全量数据**，必须先下载云端全量活跃快照，再结合当前浏览器状态走安全对账（或弹窗确认），防止把其他设备几周前已删除的书签重新复活到所有设备！

---

## 四、域 B：项目看板同步协议（IndexedDB ↔ Obsidian / 云端）

### 4.1 看板域实体与时钟契约

Dexie Schema（[`src/core/db/database.ts`](../src/core/db/database.ts)）已为 Phase 2 云端同步预留基础字段：
- 所有核心实体（`Project`、`Item`、`Note`）均具备：`id`、`createdAt`、`updatedAt`、`deletedAt`（软删除墓碑）以及 `fieldClock?: Record<string, string>`；`Settings` 亦已预留 `updatedAt?` 与 `fieldClock?`。
- `outbox` 表已建好（`id, changedAt`），结构为 `{ id, entity, entityId, opType?, changedAt, changes, fieldClocks?, baseVersion? }`。
- `Note` 已预留 `baseVersion?: string | null`（用于判定是否双端并发编辑）与 `conflictCopyMd?: string | null`（用于双端笔记冲突无损保留）。

#### 字段级逻辑时钟（`fieldClock`）格式
接入云端同步时，对可独立并发修改的字段写入 HLC 字符串：
`"<epochMs13>:<logicalCounter6>:<deviceId>"`（`epochMs` 与 `logicalCounter` 固定宽度补零，比较必须用码点序 `<` / `>` 而非 `localeCompare`），并在 `localHandles['last-hlc']` 持久化最近 HLC，确保跨重启或系统时钟回拨时依然单调全序。

### 4.2 看板域冲突解决矩阵（按实体与字段）

**严禁对整条记录盲目 Last-Write-Wins！** 多设备并发编辑时必须按字段语义裁决：

| 实体 | 字段 / 场景 | 冲突解决规则 |
|---|---|---|
| `Project` | `name` / `description` / `icon` / `pinned` / `sortOrder` / `archivedAt` / `deletedAt` | 字段级 LWW（`fieldClock`）；`deletedAt` 与更新同毫秒平局时按确定性全序裁决 |
| `Item` | 跨设备离线收藏同一 URL（不同 `id`，相同 `canonicalKey`） | 按 `canonicalKey` 归并：云端按 `UNIQUE(user_id, canonical_key)` 保留既有主 `id`（离线本地比较时取码点序较小者），`savedAt = min(a, b)`，`deletedAt` 按 HLC 裁决。本地归并副 `id` 时须同步重映射：1）未推送 `outbox` 中对副 `id` 的引用；2）若主副两端**均有 `Note`**，按 `conflictCopyMd` 规则合并正文并将副 `Note` 墓碑化（遵守 `&itemId` 唯一约束）；3）更新或迁移 Obsidian 中旧 `dotmark_id` 文件避免重复 |
| `Item` | `title` / `summary` / `coverUrl` | 字段级 LWW，且尊重 `titleEdited` / `summaryEdited` / `coverEdited` 单调布尔 `OR`：人工修改过（`true`）的字段永远不被自动抓取回填覆盖 |
| `Item` | `projectId` / `readState` / `readAt` / `sortOrder` / `archivedAt` / `deletedAt` | 字段级 LWW（允许设备 A 改标题同时设备 B 标已读，两者都保留）；排序重平衡时所有变动 `sortOrder` 的条目均须更新时钟 |
| `Item` | `scrollY` | **本机专属，永不上云**；`trackScroll` 严禁修改 `Item.updatedAt` |
| `Item` / `Note` | 永久清空（硬删除） vs 另一端离线恢复/编辑 | 永久删除生成 `opType: 'hard_delete'` 写入 `outbox`；云端写入硬删除墓碑日志（至少保留 90 天并维护 `tombstoneWatermark`），离线超期设备拉取返回 `fullResyncRequired: true`。若另一端有晚于硬删除时间的恢复/新收藏，视为以新实体重建而非回滚旧删除 |
| `Note` | `handwrittenMd`（核心资产，**严禁丢字**） | 若仅单端相对 `baseVersion` 有修改 → 直接接受并推进 `baseVersion`；若**双端并发修改同一篇笔记** → 较新版本写入 `handwrittenMd`，另一端正文**追加保留**至 `conflictCopyMd`（已有冲突副本时以 `---` 分隔追加，绝不覆盖旧冲突副本），UI 显式提示用户对比合并后手动清除 |
| `Note` | `aiSummaryMd` / `displayMode` / `anchors` | `aiSummaryMd` 与 `displayMode` 按字段 LWW；`anchors` 按 `blockId` 去重合并 |
| `Settings` | `language` / `theme` / `defaultSort` / `trashCleanDays` / `readCleanupMode` / `readCleanDays` / `aiFeatures` | 字段级 LWW；若未来区分设备偏好（如深浅主题），可在设置增加「外观偏好跟随云端」开关 |

### 4.3 Outbox 与 `SyncAdapter` 接入规范（Phase 2）

[`src/core/sync/types.ts`](../src/core/sync/types.ts) 已定义统一抽象接口 `SyncAdapter`：

```ts
export interface SyncPushResult {
  acceptedIds: string[];
  rejectedIds?: Array<{ id: string; reason: 'CONFLICT' | 'FULL_RESYNC_REQUIRED' | 'INVALID' }>;
  serverTime?: number;
}

export interface SyncPullResult {
  ops: OutboxRecord[];
  cursor: string;
  fullResyncRequired?: boolean;
}

export interface SyncAdapter {
  pushChanges(ops: OutboxRecord[]): Promise<SyncPushResult>;
  pullSince(cursor: string | null): Promise<SyncPullResult>;
  subscribe(onRemoteChange: () => void): () => void;
  getStatus(): SyncStatus;
}
```

**接入云端同步时的防死循环、防跳漏与原子性铁律：**
1. **本地写操作原子入队**：`library.ts` 每次本地变更（新增/编辑/移动/归档/软删/恢复/永久删除）必须在同一个 Dexie `rw` 事务中同时更新实体表与 `outbox` 表，杜绝“本地改了但没进队列”或“进队列但本地回滚”。
2. **远程拉取禁止回写 `outbox`**：`applyRemoteOps(ops)` 写入 IndexedDB 时必须标明 `origin: 'remote'`，**不写入 `outbox`**，彻底杜绝 `A → 云 → B → 云 → A` 的同步风暴。
3. **推送严禁推进拉取游标**：`cloud-board-cursor` **只可**由 `pullSince` 的返回值推进；`pushChanges` 绝不可推进拉取游标，避免跳过两次拉取之间其他设备提交的远端变更。
4. **远程拉取联动下游投影**：`applyRemoteOps(ops)` 落地 IndexedDB 后，若数据确有变更，应触发 `onLibraryMutated()`，使本机已连接的 Obsidian Vault 自动异步更新。
5. **幂等推送、去重与过期全量重对账**：每条 `OutboxRecord.id` 为唯一幂等键；网络超时重试时重复发送同一 `id`，云端必须幂等去重，仅在收到 `acceptedIds` 后删除对应本地 `outbox` 记录；若 `pullSince` 返回 `fullResyncRequired: true`，必须先拉取云端全量快照安全对账，禁止直接重放过期本地状态。
6. **同实体变更压缩**：推送前可合并队列中同一 `(entity, entityId)` 的连续 `upsert` 字段变更（但 `upsert` 后接 `hard_delete` 仅保留 `hard_delete`），且不得打乱外键依赖顺序（创建/更新先 `projects` → `items` → `notes`，硬删除则按反向依赖处理）。

### 4.4 Obsidian Vault 本地同步规范（[`src/core/sync/obsidian.ts`](../src/core/sync/obsidian.ts)）

1. **目录与索引结构**：
   - 仅在 Vault 导出子目录根部生成唯一索引 `<subdir>/Index.md`；
   - 活跃看板一一对应 `<subdir>/<BoardName>/`（含空看板目录），未分类项置于 `<subdir>/Unsorted/`；
   - 归档网页同步至 `<subdir>/Archive/` 并在 `Index.md` 展示 `## Archive` 区块，恢复归档时自动迁回原看板目录并保留用户手写内容；
   - 近期删除（`deletedAt != null`）不显示在 `Index.md` 中，也不主动删除用户此前已导出的 Obsidian 手写笔记。
   - 删除或重命名项目看板时，仅清理旧同步目录中**不含区块外用户手写正文且不含自定义 Frontmatter 属性**的纯 DotMark 受管文件及空目录；**绝不删除用户自建文件，也绝不删除任何被用户附加过 Obsidian 笔记或自定义属性的已导出文件**。
2. **受管区块与 Frontmatter 隔离**：
   - DotMark 仅更新自身托管的 Frontmatter 键及 `<!-- dotmark:start -->` 与 `<!-- dotmark:end -->` 之间的内容（含关联 Markdown 笔记）；用户在 YAML Frontmatter 新增的自定义属性（如 `tags`、`aliases`）及受管区块外的所有手写正文、双链与标签永久保留。
3. **Service Worker 解耦与多窗口去重铁律**：
   - `FileSystemDirectoryHandle` 绝不可直接放入 Service Worker 执行；`background.ts` 在 `onLibraryMutated` 时仅检查 `hasLocalHandle('obsidian-vault')`，标记 `obsidian-sync-pending = '1'` 并广播 `DOTMARK_OBSIDIAN_SYNC_TRIGGER`；前台窗口直写 `library.ts` 时也会在防抖前预先写 `obsidian-sync-pending = '1'`（防止防抖期内关页丢同步）。
   - 多开扩展页收到广播时均以 `onlyIfPending: true` 排队进入 `dotmark:obsidian-sync` 锁，首个完成导出的窗口清空 `obsidian-sync-pending`，其余窗口直接跳过，避免重复全量扫描导出。
4. **双层并发锁与云盘边界说明**：
   - 第一层：进程内队列 + 浏览器级 Web Lock `dotmark:obsidian-sync`；
   - 第二层：Vault 内独立声明锁文件 `.dotmark-lock-<clientId>`（30s TTL + 导出期间每 10s 心跳续期 + 竞争避让重试），用于防止**本机多进程/多配置**同时写坏文件。
   - **跨设备云盘同步边界**：iCloud / Dropbox / OneDrive 的跨设备文件同步延迟为秒至分钟级，远大于声明锁 35ms 稳定窗口，不能仅靠文件锁保证多设备零冲突；跨设备共享同一 Vault 时，推荐仅在一台主设备开启自动同步或使用 Git / Phase 2 云端同步。
5. **未来 Obsidian 双向同步（Phase 2+）边界**：
   - 若未来支持从 Obsidian 回写 DotMark，仅解析受管区块外的变动或约定的笔记区块，回写必须经 `library.ts` 正常入队 `outbox`，并沿用 `Note.conflictCopyMd` 冲突保护规则，严禁绕过 IndexedDB 直连云端。

---

## 五、备份、恢复与自动清理的同步联动规则

| 功能 | 作用范围 | 与同步的协同规则 |
|---|---|---|
| **书签备份 / 恢复（HTML）** | 仅域 A（`LocalBookmarksStore`） | 导出自动过滤 `deletedAt != null` 墓碑；恢复为非破坏性合并，新增/更新条目写入当前 `updatedAt` 与 `syncVersion++`，下次书签同步时自然推送至浏览器及未来云端 |
| **看板备份 / 恢复（`.dotmark.json` v2）** | 仅域 B（`projects` / `items` / `notes` / 通用 `settings`） | 严格排除 `scrollY`、`localSecrets`、`localHandles`；恢复按 `canonicalKey` 非破坏合并（回收站条目遇备份归档项可正确恢复为归档；双端均有不同手写笔记时按更新时间保留较新者为正文，另一份无损追加写入 `conflictCopyMd`，绝不静默覆写），并在接入云端后将合并变更入队 `outbox` |
| **自动清理期限（7/30/90 天）与清空近期删除** | 仅域 B 近期删除项 | 本地永久删除过期/全部近期删除网页及本地笔记，绝不删归档卡片与已导出 Obsidian 笔记；接入云端后，需发送对应的硬删除确认（并推进云端墓碑）避免旧设备把已彻底清空的条目重新拉回 |
| **清除已读（30/90/180 天，手动/自动）** | 仅域 B 已读活跃项 | 仅软移入「近期删除」（写入 `deletedAt`），天然沿软删除字段同步至其他设备；绝不删 Obsidian 笔记 |
| **归档卡片操作** | 仅域 B 归档项 | 无一键清空，仅支持在卡片上手动恢复或删除；同步时通过 `archivedAt` 字段在各端与 Obsidian `Archive/` 之间无损迁移 |

---

## 六、并发锁、本地键与防回环总表

新增任何同步适配器前，先核对下表，防止锁冲突、句柄键撞名或死循环：

| 名称 / Key | 类型 | 所属模块 | 作用 |
|---|---|---|---|
| `dotmark:bookmark-sync` | Web Lock (`ifAvailable: true`) | `src/core/sync/bookmarks.ts` | 书签同步跨标签页互斥锁；同时供 `background.ts` 过滤自写回声事件 |
| `dotmark:bookmark-changelog` | Web Lock（串行排队） | `src/core/sync/bookmarks.ts` | 串行保护 `bookmark-browser-changelog` 的跨进程读-改-写，防止 SW 与设置页丢更新 |
| `dotmark:obsidian-sync` | Web Lock（串行排队） | `src/core/sync/obsidian.ts` | Obsidian 导出跨标签页串行锁 |
| `.dotmark-lock-<clientId>` | Vault 声明锁文件（TTL 30s + 心跳续期） | `src/core/sync/obsidian.ts` | 同机多客户端访问同一 Vault 目录时的跨进程文件互斥锁 |
| `dotmark:cloud-board-sync` | Web Lock（Phase 2 预留） | 未来 `src/core/sync/cloud-board.ts` | 项目看板云端推送/拉取跨标签页互斥锁 |
| `local-bookmarks-store` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 书签逻辑存储（含活跃条目与 30 天墓碑） |
| `local-bookmarks-backup-html` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 本地自动维护的 Netscape HTML 书签备份缓存 |
| `bookmark-pre-sync-safety-backup` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 首次书签同步覆写前落盘的本机防取消 HTML 安全快照 |
| `device-id` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 当前浏览器实例稳定设备 ID（上云时作为 `updatedBy`，不直接导出） |
| `bookmark-browser-changelog` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 后台实时记录的浏览器书签增改移删（含目录递归展开）时间戳日志 |
| `bookmark-sync-echo-guard` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 书签同步刚结束时的短暂回声过滤守卫（TTL 1.5s），拦截锁释放瞬间到达的延迟事件 |
| `bookmark-sync-last-v2` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 最近一次书签同步摘要；是否为空同时作为“首次同步”判定依据 |
| `dotmark.bookmark-trash` | `chrome.storage.local` Key | `src/core/bookmark-trash.ts` | 浏览器书签软删除 30 天恢复缓存（严格本机，永不上云） |
| `last-hlc` | `localHandles` Key（Phase 2 预留） | 未来 HLC 时钟模块 | 本机持久化单调混合逻辑时钟，防跨重启与系统时钟回拨 |
| `cloud-bookmark-cursor` | `localHandles` Key（Phase 2 预留） | 未来云端书签同步 | 云端书签增量拉取游标（仅由 pull 推进） |
| `cloud-board-cursor` | `localHandles` Key（Phase 2 预留） | 未来 `SyncAdapter` | 云端项目看板增量拉取游标（仅由 pull 推进） |
| `obsidian-vault` / `obsidian-subdir` / `obsidian-last-sync` / `obsidian-sync-pending` / `obsidian-synced-folders` | `localHandles` Key | `src/core/sync/obsidian.ts` | Obsidian 目录句柄、子目录名、上次同步记录、待同步标记与已同步目录列表 |

---

## 七、Phase 2+ 云端同步上线前必过验收清单

未来实现云端同步（书签云同步 / `SupabaseSyncAdapter` / Git / WebDAV）时，以下 10 项必须全部通过自动化测试与真机验收方可合并：

1. **双域零串扰**：书签云同步绝不读写 `projects/items/notes`，看板云同步绝不读写浏览器书签。
2. **隐私零泄漏**：抓包验证所有上云载荷中绝不出现 `scrollY`、`localSecrets`、`localHandles`、`chromeBookmarkId` 与 `diagnostics`。
3. **首次绑定防误删**：本机与云端均有数据时，首次登录必须弹窗让用户选择合并或单向基准，并在覆写前自动下载安全备份文件。
4. **书签三步顺序防覆盖**：设备 B 在浏览器内删除/修改书签后点击同步，能够正确吸收为本地时间戳再与云端收敛，不被云端旧数据反覆盖。
5. **多设备收敛性**：三台设备离线同时对同一书签做不同修改或删除，无论以何种顺序同步，最终三端 `LocalBookmarksStore` 与 `chrome.bookmarks` 完全一致。
6. **过期墓碑防复活**：模拟设备离线超过云端墓碑保留期，云端返回 `FULL_RESYNC_REQUIRED`，旧设备不会把已彻底删除的历史书签或卡片重新复活。
7. **看板字段级并发合并**：设备 A 修改卡片标题、设备 B 修改同一张卡片的阅读状态，合并后两项修改同时保留；且手改过的 `titleEdited` 不会被另一端自动抓取覆盖。
8. **笔记冲突零丢字**：两台设备离线修改同一篇 Markdown 笔记，同步后保留较新正文并将另一端完整内容写入 `Note.conflictCopyMd`，UI 清晰提示用户处理。
9. **远程拉取零回环**：云端下发变更写入本地 IndexedDB 时不新增 `outbox` 记录；断网重连后 `outbox` 幂等重发不会产生重复条目。
10. **下游联动稳定**：云端拉取更新看板后，若本机已连接 Obsidian Vault，自动异步增量同步且受双层锁保护不写坏用户手写内容。
