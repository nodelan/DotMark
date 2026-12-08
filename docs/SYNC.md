# DotMark 同步架构与协议规范（SYNC.md）

> **权威基线说明**：本文档是 DotMark 所有**本地同步、外部工具互通、备份恢复及未来 Phase 2+ 云端多设备同步**的唯一架构与行为规范。后续凡涉及书签同步、项目看板同步、Obsidian / Git / WebDAV 同步及云端同步的开发与重构，必须严格遵循本文档，避免多端逻辑耦合或数据错乱。
>
> 当前代码基线版本：`0.1.33` · 数据模型见 [`src/core/db/types.ts`](../src/core/db/types.ts) 与 [`src/core/sync/types.ts`](../src/core/sync/types.ts)。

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
| `Item.scrollY` | 当前设备阅读滚动位置 | 禁止 | 禁止 |
| `localSecrets`（API Key 等） | BYOK AI 服务密钥 | 禁止 | 禁止 |
| `localHandles`（Vault 目录句柄、`device-id`、同步游标、变更日志等） | 本机文件系统句柄与设备状态 | 禁止 | 禁止 |
| `bookmarkMap`（`chromeBookmarkId`、`targetFolderId`） | 当前浏览器实例节点绑定 | 禁止 | 禁止 |
| `diagnostics` | 最近 7 天脱敏诊断事件码 | 禁止 | 仅手动「导出日志」 |

- **离线零外发红线**：未登录云账号 / 未开启云同步 / 未配置 AI 时，严禁产生任何外发网络请求。

### 1.3 单一写入入口与破坏性操作安全网

- 看板域所有数据写入必须经过 [`src/core/db/library.ts`](../src/core/db/library.ts)，禁止 UI 元件直接写 `db.*`。
- 书签域所有数据写入必须经过 [`src/core/sync/bookmarks.ts`](../src/core/sync/bookmarks.ts)。
- 任何**全量覆写或可能清空某侧数据**的同步操作（如首次书签同步、未来首次绑定云端），必须：
  1. 先弹出明确告知影响范围的确认弹窗；
  2. 在执行写入前自动导出并下载标准安全备份文件，并在 UI 中明确提示**备份文件名**与**还原入口**。

---

## 二、全局同步拓扑与单一真相源（Source of Truth）

未来接入云端同步后，最容易混乱的是“浏览器、插件本地库、Obsidian、云端四方互写形成环路”。因此强制约定**分层拓扑与唯一枢纽**：

```mermaid
flowchart LR
  subgraph DomainA["域 A：收藏夹（书签域）"]
    BrowserBM["当前浏览器 chrome.bookmarks\n(本机投影，chromeBookmarkId 仅本机有效)"]
    LocalBM["LocalBookmarksStore\n(本机逻辑真相源：id / updatedAt / deletedAt / syncVersion)"]
    CloudBM["云端 cloud_bookmarks\n(Phase 2+ 多设备收敛枢纽)"]
    BrowserBM <-->|"步骤1 吸收变更 / 步骤3 投影结果\n(runBookmarkSync)"| LocalBM
    LocalBM <-->|"步骤2 LWW+墓碑合并\n(mergeBookmarkStores)"| CloudBM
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
| `chromeBookmarkId` | 当前浏览器内节点 ID | **否（仅本机）** |

- **位置键（支持同 URL 存在于不同目录）**：
  `locationKey = canonicalKey + '\0' + rootFolder + '\0' + folderPath.map(lower).join('\0')`
- **内容哈希（变更检测）**：
  `syncHash(title, url, rootFolder, folderPath)` 存于 `bookmarkMap.lastSyncedHash`。

### 3.2 首次同步协议（防止冷启动误删）

#### 本地首次同步（已于 `0.1.33` 实现）
1. **判定条件**：`hasCompletedBookmarkSync() === false`（即不存在 `localHandles['bookmark-sync-last-v2']`）。
2. **弹窗询问基准**：点击「立即同步」后先读取两侧书签数量，弹出 **「首次书签同步：选择基准来源」** 弹窗：
   - **以浏览器书签为准**（`baseline = 'browser'`）：清空 DotMark 本地原有书签，全量拉取浏览器书签建立基线。
   - **以 DotMark 书签为准**（`baseline = 'dotmark'`）：清空浏览器原有书签与自定义目录，全量推送 DotMark 书签建立基线。
3. **强制前置安全备份**：点击「备份并开始同步」后，**先于任何删除/覆写动作**自动生成标准 Netscape HTML 备份文件 `dotmark-pre-sync-backup-YYYY-MM-DD-HHmm.html`（优先备份将被清空的一侧；若该侧为空则备份保留侧作为快照）并触发下载，同时在弹窗与完成提示中明确告知文件名及 **「书签备份 → 恢复」** 还原入口。
4. 完成后写入 `bookmark-sync-last-v2`，后续点击「立即同步」直接进入常规双向同步。

#### 未来首次云端绑定同步（Phase 2 必守）
当用户首次登录云账号且**本机与云端均已有书签数据**时，严禁静默覆盖，必须提供三选一并先自动下载本地备份 HTML：
1. **智能合并（推荐默认）**：先吸收本机浏览器变更，再用 `mergeBookmarkStores` 按最新时间戳合并本机与云端，然后投影回本机浏览器；
2. **以云端书签为准**：下载本机备份后，用云端全量替换本机与浏览器书签；
3. **以本机书签为准**：保留云端快照版本后，用本机全量替换云端书签。

### 3.3 实时变更追踪与自写回声过滤

Chrome 的 `BookmarkTreeNode` 仅提供 `dateAdded`，**没有** `dateModified` 或 `dateDeleted`。因此采用两层时间机制：

1. **后台实时事件日志**：`background.ts` 启动及获得 `bookmarks` 权限后挂载 `initBrowserBookmarkChangeTracking()`，监听 `chrome.bookmarks.onCreated / onChanged / onMoved / onRemoved`（删除文件夹时递归展开所有子书签 ID），记录 `{ kind, at }` 到 `localHandles['bookmark-browser-changelog']`（上限 2000 条）。
2. **跨标签页防回声**：执行同步时持有 Web Lock `dotmark:bookmark-sync`（兼进程内 `syncLocked`）。`recordBrowserBookmarkEvent` 写入前通过 `navigator.locks.query()` 检查该锁是否被持有——只要任意页面正在执行同步，后台自动忽略插件自写产生的事件；同步结束时同时清理所有已消费与已触碰节点 ID。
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

1. **Step 1 · 吸收本机浏览器变更（Browser → LocalStore）**：
   先对比本机 `chrome.bookmarks` 与 `bookmarkMap`，将用户刚在当前浏览器做的增、改、移、删全部落盘到 `LocalBookmarksStore`（生成准确的 `updatedAt` / `deletedAt` / `syncVersion++`）。
2. **Step 2 · 云端增量拉取与收敛（LocalStore ↔ Cloud）**：
   - 从云端拉取 `since(lastCloudCursor)` 的增量变更（包含墓碑）；
   - 调用纯函数 `mergeBookmarkStores(localStore, remoteDelta)` 执行确定性合并（**保留本机既有 `chromeBookmarkId`**，绝不覆盖为其他设备的节点 ID）；
   - 将本机尚未上云的本地增量推送至云端（服务端按同一 `compareEntryRecency` 规则执行幂等 upsert，拒绝旧版本覆盖新版本），成功后推进 `lastCloudCursor`。
3. **Step 3 · 投影回当前浏览器（LocalStore → Browser）**：
   运行 `runBookmarkSync`，将合并后来自其他设备的新增、重命名、移动以及删除墓碑投影到当前浏览器的 `chrome.bookmarks`，并更新 `bookmarkMap`。

> 若颠倒 Step 1 与 Step 2，当前浏览器中刚删除的书签尚未生成本地墓碑，云端拉取的旧活跃记录会错误覆盖本机意图。

#### 确定性收敛函数 `mergeBookmarkStores` 裁决规则
`mergeBookmarkStores`（已在 [`src/core/sync/bookmarks.ts`](../src/core/sync/bookmarks.ts) 实现并单元测试覆盖）满足 **交换律、结合律、幂等性**，任意多台设备以任意顺序同步最终结果完全一致：

比较两条同 `id`（或同 `locationKey`）的记录 `A` 与 `B` 时，按以下全序逐级裁决：
1. `effectiveTime = max(updatedAt, deletedAt ?? 0)`：时间戳大者胜；
2. `syncVersion`：版本号大者胜；
3. 墓碑平局规则：若时间戳与版本号完全一致，一方为墓碑而另一方为活跃，**墓碑胜出**（防止幽灵复活）；
4. `updatedBy` 字典序大者胜 → `id` 字典序大者胜（消除极端同毫秒并列时的不确定性）。

#### 墓碑 GC 与长期离线设备保护
- 本地墓碑默认保留 **30 天**（`BOOKMARK_TOMBSTONE_TTL_MS`），云端墓碑建议至少保留 **90 天**并维护服务端 `tombstoneWatermark`（最早仍保留墓碑的游标/时间）。
- **硬性防复活规则**：若某台设备离线超过云端墓碑保留期（请求 `cursor < tombstoneWatermark`），云端必须返回 `FULL_RESYNC_REQUIRED`。该设备**禁止直接上传旧本地全量数据**，必须先下载云端全量活跃快照，再结合当前浏览器状态走安全对账（或弹窗确认），防止把其他设备几周前已删除的书签重新复活到所有设备！

---

## 四、域 B：项目看板同步协议（IndexedDB ↔ Obsidian / 云端）

### 4.1 看板域实体与时钟契约

Dexie Schema（[`src/core/db/database.ts`](../src/core/db/database.ts)）已为 Phase 2 云端同步预留基础字段：
- 所有核心实体（`Project`、`Item`、`Note`）均具备：`id`、`createdAt`、`updatedAt`、`deletedAt`（软删除墓碑）以及 `fieldClock?: Record<string, string>`。
- `outbox` 表已建好（`id, changedAt`），结构为 `{ id, entity, entityId, changedAt, changes }`。
- `Note` 已预留 `conflictCopyMd?: string | null` 用于双端笔记冲突无损保留。

#### 字段级逻辑时钟（`fieldClock`）格式
接入云端同步时，对可独立并发修改的字段写入 HLC 字符串：
`"<epochMs>:<logicalCounter>:<deviceId>"`（按固定宽度补零或结构化比较），确保在设备时钟存在轻微偏差时依然保持单调全序。

### 4.2 看板域冲突解决矩阵（按实体与字段）

**严禁对整条记录盲目 Last-Write-Wins！** 多设备并发编辑时必须按字段语义裁决：

| 实体 | 字段 / 场景 | 冲突解决规则 |
|---|---|---|
| `Project` | `name` / `description` / `icon` / `pinned` / `sortOrder` / `archivedAt` / `deletedAt` | 字段级 LWW（`fieldClock`）；`deletedAt` 与更新同毫秒平局时按确定性全序裁决 |
| `Item` | 跨设备离线收藏同一 URL（不同 `id`，相同 `canonicalKey`） | 按 `canonicalKey` 归并：保留确定性主 `id`（云端既有 `id` 优先，其次字典序较小者），`savedAt = min(a, b)`，将副 `id` 下的 `Note` 合并迁移至主 `itemId` |
| `Item` | `title` / `summary` / `coverUrl` | 字段级 LWW，且尊重 `titleEdited` / `summaryEdited` / `coverEdited` 单调布尔 `OR`：人工修改过（`true`）的字段永远不被自动抓取回填覆盖 |
| `Item` | `projectId` / `readState` / `readAt` / `sortOrder` / `archivedAt` / `deletedAt` | 字段级 LWW（允许设备 A 改标题同时设备 B 标已读，两者都保留） |
| `Item` | `scrollY` | **本机专属，永不上云** |
| `Note` | `handwrittenMd`（核心资产，**严禁丢字**） | 若仅单端相对 `baseVersion` 有修改 → 直接接受；若**双端并发修改同一篇笔记** → 较新版本写入 `handwrittenMd`，较旧/另一端正文完整保存至 `conflictCopyMd`，UI 显式提示用户对比合并后手动清除 |
| `Note` | `aiSummaryMd` / `displayMode` / `anchors` | `aiSummaryMd` 与 `displayMode` 按字段 LWW；`anchors` 按 `blockId` 去重合并 |
| `Settings` | `language` / `theme` / `defaultSort` / `trashCleanDays` / `readCleanupMode` / `readCleanDays` / `aiFeatures` | 字段级 LWW；若未来区分设备偏好（如深浅主题），可在设置增加「外观偏好跟随云端」开关 |

### 4.3 Outbox 与 `SyncAdapter` 接入规范（Phase 2）

[`src/core/sync/types.ts`](../src/core/sync/types.ts) 已定义统一抽象接口 `SyncAdapter`：

```ts
export interface SyncAdapter {
  pushChanges(ops: OutboxRecord[]): Promise<{ acceptedIds: string[]; cursor: string }>;
  pullSince(cursor: string | null): Promise<{ ops: OutboxRecord[]; cursor: string }>;
  subscribe(onRemoteChange: () => void): () => void;
  getStatus(): SyncStatus;
}
```

**接入云端同步时的防死循环与原子性铁律：**
1. **本地写操作原子入队**：`library.ts` 每次本地变更（新增/编辑/移动/归档/删除/恢复）必须在同一个 Dexie `rw` 事务中同时更新实体表与 `outbox` 表，杜绝“本地改了但没进队列”或“进队列但本地回滚”。
2. **远程拉取禁止回写 `outbox`**：`applyRemoteOps(ops)` 写入 IndexedDB 时必须标明 `origin: 'remote'`，**不写入 `outbox`**，彻底杜绝 `A → 云 → B → 云 → A` 的同步风暴。
3. **远程拉取联动下游投影**：`applyRemoteOps(ops)` 落地 IndexedDB 后，若数据确有变更，应触发 `onLibraryMutated()`，使本机已连接的 Obsidian Vault 自动异步更新。
4. **幂等推送与去重**：每条 `OutboxRecord.id` 为唯一幂等键；网络超时重试时重复发送同一 `id`，云端必须幂等去重，仅在收到 `acceptedIds` 后删除对应本地 `outbox` 记录。
5. **同实体变更压缩**：推送前可合并队列中同一 `(entity, entityId)` 的连续字段变更，减少请求次数与冲突面，但不得打乱外键依赖顺序（如先推 `projects` 再推引用该 `projectId` 的 `items`，最后推 `notes`）。

### 4.4 Obsidian Vault 本地同步规范（[`src/core/sync/obsidian.ts`](../src/core/sync/obsidian.ts)）

1. **目录与索引结构**：
   - 仅在 Vault 导出子目录根部生成唯一索引 `<subdir>/Index.md`；
   - 活跃看板一一对应 `<subdir>/<BoardName>/`（含空看板目录），未分类项置于 `<subdir>/Unsorted/`；
   - 归档网页同步至 `<subdir>/Archive/` 并在 `Index.md` 展示 `## Archive` 区块，恢复归档时自动迁回原看板目录并保留用户手写内容；
   - 近期删除（`deletedAt != null`）不显示在 `Index.md` 中，也不主动删除用户此前已导出的 Obsidian 手写笔记。
   - 删除或重命名项目看板时，自动清理旧同步目录中的 DotMark 受管文件及空目录，**绝不删除目录内用户自建的非 DotMark 文件**。
2. **受管区块隔离**：
   - DotMark 仅更新 `<!-- dotmark:start -->` 与 `<!-- dotmark:end -->` 之间的内容（含关联 Markdown 笔记）；区块外的所有手写正文、双链与标签永久保留。
3. **Service Worker 解耦铁律**：
   - `FileSystemDirectoryHandle` 绝不可直接放入 Service Worker 执行；`background.ts` 在 `onLibraryMutated` 时仅检查 `hasLocalHandle('obsidian-vault')`，标记 `obsidian-sync-pending = '1'` 并广播 `DOTMARK_OBSIDIAN_SYNC_TRIGGER`，由前台打开的扩展页执行实际写入。
4. **双层并发锁**：
   - 第一层：进程内队列 + 浏览器级 Web Lock `dotmark:obsidian-sync`；
   - 第二层：Vault 内独立声明锁文件 `.dotmark-lock-<clientId>`（30s TTL + 竞争避让重试），避免多设备共享 iCloud/Dropbox/OneDrive Vault 时同时写坏文件。
5. **未来 Obsidian 双向同步（Phase 2+）边界**：
   - 若未来支持从 Obsidian 回写 DotMark，仅解析受管区块外的变动或约定的笔记区块，回写必须经 `library.ts` 正常入队 `outbox`，并沿用 `Note.conflictCopyMd` 冲突保护规则，严禁绕过 IndexedDB 直连云端。

---

## 五、备份、恢复与自动清理的同步联动规则

| 功能 | 作用范围 | 与同步的协同规则 |
|---|---|---|
| **书签备份 / 恢复（HTML）** | 仅域 A（`LocalBookmarksStore`） | 导出自动过滤 `deletedAt != null` 墓碑；恢复为非破坏性合并，新增/更新条目写入当前 `updatedAt` 与 `syncVersion++`，下次书签同步时自然推送至浏览器及未来云端 |
| **看板备份 / 恢复（`.dotmark.json` v2）** | 仅域 B（`projects` / `items` / `notes` / 通用 `settings`） | 严格排除 `scrollY`、`localSecrets`、`localHandles`；恢复按 `canonicalKey` 非破坏合并，并在接入云端后将合并变更入队 `outbox` |
| **自动清理期限（7/30/90 天）与清空近期删除** | 仅域 B 近期删除项 | 本地永久删除过期/全部近期删除网页及本地笔记，绝不删归档卡片与已导出 Obsidian 笔记；接入云端后，需发送对应的硬删除确认（并推进云端墓碑）避免旧设备把已彻底清空的条目重新拉回 |
| **清除已读（30/90/180 天，手动/自动）** | 仅域 B 已读活跃项 | 仅软移入「近期删除」（写入 `deletedAt`），天然沿软删除字段同步至其他设备；绝不删 Obsidian 笔记 |
| **归档卡片操作** | 仅域 B 归档项 | 无一键清空，仅支持在卡片上手动恢复或删除；同步时通过 `archivedAt` 字段在各端与 Obsidian `Archive/` 之间无损迁移 |

---

## 六、并发锁、本地键与防回环总表

新增任何同步适配器前，先核对下表，防止锁冲突、句柄键撞名或死循环：

| 名称 / Key | 类型 | 所属模块 | 作用 |
|---|---|---|---|
| `dotmark:bookmark-sync` | Web Lock (`ifAvailable: true`) | `src/core/sync/bookmarks.ts` | 书签同步跨标签页互斥锁；同时供 `background.ts` 过滤自写回声事件 |
| `dotmark:obsidian-sync` | Web Lock（串行排队） | `src/core/sync/obsidian.ts` | Obsidian 导出跨标签页串行锁 |
| `.dotmark-lock-<clientId>` | Vault 声明锁文件（TTL 30s） | `src/core/sync/obsidian.ts` | 多客户端共享同一 Vault 目录时的跨进程文件互斥锁 |
| `dotmark:cloud-board-sync` | Web Lock（Phase 2 预留） | 未来 `src/core/sync/cloud-board.ts` | 项目看板云端推送/拉取跨标签页互斥锁 |
| `local-bookmarks-store` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 书签逻辑存储（含活跃条目与 30 天墓碑） |
| `local-bookmarks-backup-html` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 本地自动维护的 Netscape HTML 书签备份缓存 |
| `device-id` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 当前浏览器实例稳定设备 ID（上云时作为 `updatedBy`，不直接导出） |
| `bookmark-browser-changelog` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 后台实时记录的浏览器书签增改移删时间戳日志 |
| `bookmark-sync-last-v2` | `localHandles` Key | `src/core/sync/bookmarks.ts` | 最近一次书签同步摘要；是否为空同时作为“首次同步”判定依据 |
| `cloud-bookmark-cursor` | `localHandles` Key（Phase 2 预留） | 未来云端书签同步 | 云端书签增量拉取游标 |
| `cloud-board-cursor` | `localHandles` Key（Phase 2 预留） | 未来 `SyncAdapter` | 云端项目看板增量拉取游标 |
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
