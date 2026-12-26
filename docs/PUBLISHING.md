# DotMark 多商店自动发版指南（GitHub Release → Chrome & Edge）

发布新的 **GitHub Release** 后，工作流 [.github/workflows/publish-stores.yml](../.github/workflows/publish-stores.yml) 会自动完成以下全流程：

1. 运行质量门禁：`npm run lint`、`npm run typecheck`、`npm test`。
2. 校验 Release Tag（如 `v1.4.11`）与 `package.json` 版本号严格一致。
3. 构建并打包 Chrome 与 Edge 生产包：
   - `.output/dotmark-<version>-chrome.zip`
   - `.output/dotmark-<version>-edge.zip`
4. 将两个 ZIP 自动附加上传到该 GitHub Release 资产列表。
5. 调用 `wxt submit`（`publish-extension`）同步上传并提交审核到 **Chrome Web Store** 与 **Microsoft Edge Add-ons**。

---

## 已知商店标识

| 商店 | 字段 | 当前值 |
|---|---|---|
| Chrome Web Store | Publisher ID | `c9d9d2f7-41fd-42c1-ad04-8594a888e5f9` |
| Chrome Web Store | Extension ID | `ajhaedglpjkkmmfdmkejljnpdiippohi` |
| Microsoft Edge Add-ons | Store Slug | `pnmeamdighlfhppaalkgcmaipllojfnc` |
| Microsoft Edge Add-ons | Product ID (UUID) | `daf29c36-43c9-426c-92d5-a5f7c5b6ec1d` |

---

## 一次性配置：GitHub Repository Secrets

前往 GitHub 仓库：**Settings → Secrets and variables → Actions → New repository secret**。

### 1. Chrome Web Store（推荐 API v2 服务账号）

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 启用 **Chrome Web Store API**。
2. 创建一个 **Service Account** 并生成 JSON 密钥文件（内含 `client_email` 与 `private_key`）。
3. 前往 Chrome Web Store 开发者后台 **设置 → 服务账号**，添加该 `client_email` 并保存。
4. 在 GitHub Secrets 中配置：
   - `CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL`：服务账号邮箱（如 `dotmark-publisher@xxx.iam.gserviceaccount.com`）
   - `CHROME_SERVICE_ACCOUNT_PRIVATE_KEY`：JSON 中的完整 `private_key`（含 `-----BEGIN PRIVATE KEY-----` 与 `-----END PRIVATE KEY-----`）
   - *(可选)* `CHROME_PUBLISHER_ID`：默认已内置 `c9d9d2f7-41fd-42c1-ad04-8594a888e5f9`
   - *(可选)* `CHROME_EXTENSION_ID`：默认已内置 `ajhaedglpjkkmmfdmkejljnpdiippohi`

> **备用方式（API v1.1 OAuth）**：若改用 OAuth，可运行 `npx wxt submit init` 交互生成并改为配置 `CHROME_CLIENT_ID`、`CHROME_CLIENT_SECRET`、`CHROME_REFRESH_TOKEN`。工作流会自动识别两种认证方式（优先 v2）。

### 2. Microsoft Edge Add-ons（Publish API v1.1）

1. 前往 [Microsoft Partner Center — Microsoft Edge](https://partner.microsoft.com/dashboard/microsoftedge/overview)。
2. 左侧进入 **发布 API（Publish API）** → 点击启用 API，记录 **Client ID** 与 **API Key**（注意：API Key 到期前需在 Partner Center 轮换并同步更新 Secret）。
3. DotMark 的 **Product ID** 已默认内置为 `daf29c36-43c9-426c-92d5-a5f7c5b6ec1d`（也可通过 Secret 覆盖）。
4. 在 GitHub Secrets 中配置：
   - `EDGE_CLIENT_ID`
   - `EDGE_API_KEY`
   - *(可选)* `EDGE_PRODUCT_ID`：默认已内置 `daf29c36-43c9-426c-92d5-a5f7c5b6ec1d`

---

## 首次配置后的无风险验证（Dry Run）

配好 Secrets 后，不需要发新版本即可先测试鉴权是否连通：

1. 打开 GitHub 仓库 **Actions → Publish to Extension Stores → Run workflow**。
2. 选择：
   - `target`: `all`（或单独选 `chrome` / `edge`）
   - `dry_run`: **`true`**
3. 运行通过即说明 API 凭据与权限全部打通（不会真正上传或送审）。

---

## 日常发版步骤

以后每次迭代只需要：

1. 递增 `package.json` & `package-lock.json` 版本号、提交并打 `v<version>` 标签。
2. 推送代码与标签：`git push origin main --follow-tags`
3. 在 GitHub 上基于该标签创建并发布 **Release**（`gh release create v<version> --generate-notes` 或网页端点击 Publish release）。
4. 工作流自动把新版同步提交到 Chrome 与 Edge 商店审核。

> **注意**：API 仅负责上传新版本 ZIP 与提交审核；如需修改商店截屏、商店文字描述、隐私政策说明或新增 Manifest 权限理由，仍需在对应商店网页后台编辑一次。
