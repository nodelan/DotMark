import type { Language } from '../db/types';
import { DEFAULT_GIT_API_BASE, normalizeGitApiBaseUrl } from './git-store';
import type { GitProviderKind, RemoteProviderKind } from './remote-types';
import { normalizeRemotePathSegment, normalizeWebDavEndpoint } from './webdav-store';

export type AiSetupSyncProvider = 'webdav' | 'github' | 'gitea' | 'gitlab';

export type AiSyncFieldKey =
  | 'endpoint'
  | 'username'
  | 'remoteDir'
  | 'password'
  | 'provider'
  | 'apiBaseUrl'
  | 'owner'
  | 'repo'
  | 'branch'
  | 'pathPrefix'
  | 'token'
  | 'e2eeEnabled'
  | 'e2eePassphrase';

export type AiSyncSecretField = 'password' | 'token' | 'e2eePassphrase';

export type AiSyncParseWarningCode =
  | 'PLACEHOLDER_SECRET_STRIPPED'
  | 'PLACEHOLDER_VALUE_IGNORED'
  | 'INVALID_URL_REJECTED'
  | 'PROVIDER_MISMATCH'
  | 'UNRECOGNIZED_PLATFORM';

export interface AiSyncParseWarning {
  code: AiSyncParseWarningCode;
  field: AiSyncFieldKey;
}

export interface ParsedWebDavSyncFields {
  endpoint?: string;
  username?: string;
  remoteDir?: string;
  password?: string;
  e2eeEnabled?: boolean;
  e2eePassphrase?: string;
}

export interface ParsedGitSyncFields {
  provider?: GitProviderKind;
  apiBaseUrl?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  pathPrefix?: string;
  token?: string;
  e2eeEnabled?: boolean;
  e2eePassphrase?: string;
}

export type AiSyncParseErrorCode =
  | 'EMPTY_INPUT'
  | 'NO_CONFIG_FOUND'
  | 'PROVIDER_MISMATCH'
  | 'NO_VALID_FIELDS';

export interface ParsedAiSyncConfig {
  ok: boolean;
  provider: RemoteProviderKind;
  sourceFormat: 'json' | 'key-value' | 'none';
  portable?: boolean;
  webdav?: ParsedWebDavSyncFields;
  git?: ParsedGitSyncFields;
  filledFields: AiSyncFieldKey[];
  missingFields: AiSyncFieldKey[];
  requiredSecrets: AiSyncSecretField[];
  strippedSecretFields: AiSyncSecretField[];
  warnings: AiSyncParseWarning[];
  errorCode?: AiSyncParseErrorCode;
}

export interface AiSetupPromptDraft {
  endpoint?: string;
  username?: string;
  remotePath?: string;
  apiBaseUrl?: string;
  owner?: string;
  repo?: string;
  branch?: string;
}

export type PortableRemoteSyncConfigInput =
  | {
    provider: 'webdav';
    endpoint: string;
    username?: string;
    remotePath?: string;
    password?: string;
    e2eeEnabled?: boolean;
    e2eePassphrase?: string;
  }
  | {
    provider: 'git';
    platform: GitProviderKind;
    apiBaseUrl?: string;
    owner: string;
    repo: string;
    branch?: string;
    remotePath?: string;
    token: string;
    e2eeEnabled?: boolean;
    e2eePassphrase?: string;
  };

const DOTMARK_SYNC_CONFIG_FENCE = 'dotmark-sync-config';

/**
 * Serializes a ready-to-paste `dotmark-sync-config` fenced JSON block for moving an
 * already configured remote sync profile into another browser.
 */
export function buildPortableRemoteSyncConfigBlock(input: PortableRemoteSyncConfigInput): string {
  const e2eeEnabled = Boolean(input.e2eeEnabled);
  const e2eePassphrase = e2eeEnabled && input.e2eePassphrase && input.e2eePassphrase.length > 0
    ? input.e2eePassphrase
    : undefined;

  if (input.provider === 'webdav') {
    const endpoint = normalizeWebDavEndpoint(input.endpoint);
    const username = (input.username ?? '').trim();
    const remotePath = input.remotePath !== undefined ? normalizeRemotePathSegment(input.remotePath) : 'DotMark';
    const payload: Record<string, string | boolean> = {
      provider: 'webdav',
      portable: true,
      endpoint,
      ...(username ? { username } : {}),
      remotePath,
      ...(input.password && input.password.length > 0 ? { password: input.password } : {}),
      e2eeEnabled,
      ...(e2eePassphrase ? { e2eePassphrase } : {}),
    };
    return `\`\`\`${DOTMARK_SYNC_CONFIG_FENCE}\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
  }

  const apiBaseUrl = normalizeGitApiBaseUrl(input.platform, input.apiBaseUrl);
  const owner = input.owner.trim();
  const repo = input.repo.trim();
  const branch = (input.branch ?? '').trim() || 'main';
  const remotePath = input.remotePath !== undefined ? normalizeRemotePathSegment(input.remotePath) : 'dotmark';
  const token = input.token.trim();
  if (!owner || !repo || !token) {
    throw new Error('REMOTE_SYNC_NOT_CONFIGURED');
  }
  const payload: Record<string, string | boolean> = {
    provider: 'git',
    portable: true,
    platform: input.platform,
    apiBaseUrl,
    owner,
    repo,
    branch,
    remotePath,
    token,
    e2eeEnabled,
    ...(e2eePassphrase ? { e2eePassphrase } : {}),
  };
  return `\`\`\`${DOTMARK_SYNC_CONFIG_FENCE}\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

const PROVIDER_DISPLAY: Record<AiSetupSyncProvider, string> = {
  webdav: 'WebDAV',
  github: 'GitHub',
  gitea: 'Gitea / Forgejo',
  gitlab: 'GitLab',
};

function sanitizePromptDraftValue(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  if (!trimmed || containsTemplatePlaceholder(trimmed)) return fallback;
  return trimmed;
}

function buildConfigTemplateBlock(provider: AiSetupSyncProvider, draft?: AiSetupPromptDraft): string {
  if (provider === 'webdav') {
    const endpoint = sanitizePromptDraftValue(draft?.endpoint, 'https://<YOUR_WEBDAV_HOST>/dav/');
    const username = sanitizePromptDraftValue(draft?.username, '<YOUR_USERNAME>');
    const remotePath = sanitizePromptDraftValue(draft?.remotePath, 'DotMark');
    return [
      `\`\`\`${DOTMARK_SYNC_CONFIG_FENCE}`,
      JSON.stringify({
        provider: 'webdav',
        endpoint,
        username,
        remotePath,
        password: '<YOUR_PASSWORD>',
        e2eePassphrase: '<OPTIONAL_E2EE_PASSPHRASE>',
      }, null, 2),
      '```',
    ].join('\n');
  }

  const defaultApiBase: Record<GitProviderKind, string> = {
    github: 'https://api.github.com',
    gitea: 'https://<YOUR_GITEA_HOST>/api/v1',
    gitlab: 'https://gitlab.com/api/v4',
  };
  const ownerPlaceholder: Record<GitProviderKind, string> = {
    github: '<YOUR_GITHUB_USERNAME>',
    gitea: '<YOUR_GITEA_USERNAME>',
    gitlab: '<YOUR_GITLAB_NAMESPACE>',
  };

  const apiBaseUrl = sanitizePromptDraftValue(draft?.apiBaseUrl, defaultApiBase[provider]);
  const owner = sanitizePromptDraftValue(draft?.owner, ownerPlaceholder[provider]);
  const repo = sanitizePromptDraftValue(draft?.repo, 'dotmark-sync');
  const branch = sanitizePromptDraftValue(draft?.branch, 'main');
  const remotePath = sanitizePromptDraftValue(draft?.remotePath, 'dotmark');

  return [
    `\`\`\`${DOTMARK_SYNC_CONFIG_FENCE}`,
    JSON.stringify({
      provider: 'git',
      platform: provider,
      apiBaseUrl,
      owner,
      repo,
      branch,
      remotePath,
      token: '<YOUR_TOKEN>',
      e2eePassphrase: '<OPTIONAL_E2EE_PASSPHRASE>',
    }, null, 2),
    '```',
  ].join('\n');
}

function buildZhPrompt(provider: AiSetupSyncProvider, draft?: AiSetupPromptDraft): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider, draft);
  const actionsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. **直接代办/收口**：如你具备终端或本机检查能力，先检测已有 WebDAV 配置或环境；如需自建轻量服务，直接给出单条可执行命令或已完成状态。默认目录用 `remotePath: "DotMark"`（不要反问确认默认值）。',
      '2. **仅列手动 1 步（≤ 3 行）**：告诉我在服务商后台（如坚果云/Nextcloud/NAS）创建独立应用专用密码的直达入口，生成后由我手动粘贴到 DotMark（`endpoint` 须为不含查询参数与内嵌账号的 `https://` 或局域网 `http://` 地址）。',
    ],
    github: [
      '1. **优先检测复用已有仓库，不存在再自动建库**：如你具备终端/CLI 工具权限，请立刻运行 `gh api user --jq .login`（或 `git config`）获取 `owner`，先检查 `<owner>/dotmark-sync` 是否已存在——**若已存在（如重装恢复场景），直接校验其私有状态与默认分支并原样复用（严禁重建或覆盖已有同步数据）**；若不存在，再直接使用默认值 `repo: "dotmark-sync"`、`branch: "main"`、`remotePath: "dotmark"` 自动创建并初始化**私有（Private）仓库**，**不要先问我确认默认值**。若无工具权限，仅用 1 行提示先检查已有 `dotmark-sync` 仓库，不存在则打开 `https://github.com/new` 建私有仓库。',
      '2. **仅列手动 1 步（≤ 3 行）**：给出 Fine-grained PAT 直达链接 `https://github.com/settings/personal-access-tokens/new`，注明仅勾选 `dotmark-sync` 单仓库 + `Contents: Read and write`（`Metadata: Read-only` 自动附带），生成后直接粘贴回 DotMark 本机表单。',
    ],
    gitea: [
      '1. **优先检测复用已有仓库，不存在再自动建库**：如你具备终端/CLI/Docker 权限，直接检查已有 Gitea / Forgejo 实例与登录用户，先核查 `<owner>/dotmark-sync` 是否已存在——**若已存在（如重装恢复），直接校验并复用，切勿重建或覆盖**；不存在再采用默认值 `repo: "dotmark-sync"`、`branch: "main"`、`remotePath: "dotmark"` 自动创建**私有仓库**（`apiBaseUrl` 必须以 `/api/v1` 结尾），不要反问确认默认值；如无工具权限，用 ≤ 2 行说明先确认是否已有 `dotmark-sync` 仓库，否则给出最短建库/部署命令。',
      '2. **仅列手动 1 步（≤ 3 行）**：指明在 Gitea / Forgejo 设置中创建具备 `repository` 读写权限的 Access Token，生成后由我手动粘贴回 DotMark。',
    ],
    gitlab: [
      '1. **优先检测复用已有项目，不存在再自动建库**：如你具备终端/CLI 权限，立刻通过 `glab api user` 获取 `owner`（命名空间），先检查 `<owner>/dotmark-sync` 项目是否已存在——**若已存在（如重装恢复），直接校验并复用（严禁重建或覆盖已有数据）**；不存在再直接使用默认值 `repo: "dotmark-sync"`、`branch: "main"`、`remotePath: "dotmark"` 自动创建并初始化**私有（Private）项目**（`apiBaseUrl` 默认 `https://gitlab.com/api/v4`，自建须含 `/api/v4`），不要反问确认默认值；如无工具权限，仅用 1 行提示先确认已有 `dotmark-sync` 项目，否则给新建私有项目链接。',
      '2. **仅列手动 1 步（≤ 3 行）**：给出直达令牌页面（如 `https://gitlab.com/-/user_settings/personal_access_tokens`），注明勾选 `api` 权限范围，生成后由我手动粘贴回 DotMark。',
    ],
  };

  return [
    `直接帮我一次性搞定浏览器扩展 DotMark 的 **${target}** 远端双向同步配置。`,
    '**核心要求：不要写长篇教程、不要列表格反问我确认默认值；有工具权限就直接把能自动做的全部做完，并必须在本轮第一条回复内直接输出最终可粘贴的 JSON 配置块。**',
    '',
    '【执行方式】',
    ...actionsByProvider[provider],
    '',
    '【安全红线（必须严格遵守）】',
    '- 严禁编造或猜测真实密码、Token 或 E2EE 加密口令，也不要让我把真实凭据发到聊天中。',
    '- 敏感字段必须保持显式占位符（`<YOUR_PASSWORD>` / `<YOUR_TOKEN>` / `<OPTIONAL_E2EE_PASSPHRASE>`），提醒我粘贴后在 DotMark 本机表单手动填写（凭据仅存本机 IndexedDB；E2EE 为可选项，留空即不加密）。',
    '',
    '【回复格式（严格精简，总文字说明 ≤ 8 行，本轮必须输出 JSON 块）】',
    '1. **已完成**：1–2 行列出你已自动创建/核验的结果（无工具时给 1 行直达入口）。',
    '2. **仅剩你手动 1 步**：≤ 3 行说明打开哪个直达链接、勾哪项最小权限、复制后粘回 DotMark。',
    `3. **最终粘贴配置块**：紧接着附上唯一一个标签为 \`${DOTMARK_SYNC_CONFIG_FENCE}\` 的严格有效 JSON 代码块（无注释、无尾逗号，已自动获取/确认的非敏感字段直接填入实值，敏感字段保留占位符）：`,
    '',
    template,
  ].join('\n');
}

function buildZhTwPrompt(provider: AiSetupSyncProvider, draft?: AiSetupPromptDraft): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider, draft);
  const actionsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. **直接代辦／收口**：如你具備終端機或本機檢查能力，先偵測既有 WebDAV 設定或環境；如需自建輕量服務，直接提供單條可執行指令或已完成狀態。預設目錄用 `remotePath: "DotMark"`（不要反問確認預設值）。',
      '2. **僅列手動 1 步（≤ 3 行）**：告訴我在服務商後台（如堅果雲／Nextcloud／NAS）建立獨立應用程式密碼的直達入口，產生後由我手動貼上至 DotMark（`endpoint` 須為不含查詢參數與內嵌帳號的 `https://` 或區網 `http://` 網址）。',
    ],
    github: [
      '1. **優先檢查並沿用既有儲存庫，不存在再自動建庫**：如你具備終端機／CLI 工具權限，請立刻執行 `gh api user --jq .login`（或 `git config`）取得 `owner`，先檢查 `<owner>/dotmark-sync` 是否已存在——**若已存在（如重裝恢復情境），直接驗證其私有狀態與預設分支並原樣沿用（嚴禁重建或覆蓋既有同步資料）**；若不存在，再直接使用預設值 `repo: "dotmark-sync"`、`branch: "main"`、`remotePath: "dotmark"` 自動建立並初始化**私有（Private）儲存庫**，**不要先問我確認預設值**。若無工具權限，僅用 1 行提示先檢查既有 `dotmark-sync` 儲存庫，不存在再開 `https://github.com/new` 建立私有儲存庫。',
      '2. **僅列手動 1 步（≤ 3 行）**：提供 Fine-grained PAT 直達連結 `https://github.com/settings/personal-access-tokens/new`，註明僅勾選 `dotmark-sync` 單一儲存庫 + `Contents: Read and write`（`Metadata: Read-only` 自動附帶），產生後直接貼回 DotMark 本機表單。',
    ],
    gitea: [
      '1. **優先檢查並沿用既有儲存庫，不存在再自動建庫**：如你具備終端機／CLI／Docker 權限，直接檢查既有 Gitea / Forgejo 執行個體與登入使用者，先確認 `<owner>/dotmark-sync` 是否已存在——**若已存在（如重裝恢復），直接驗證並沿用，切勿重建或覆蓋**；不存在再採用預設值 `repo: "dotmark-sync"`、`branch: "main"`、`remotePath: "dotmark"` 自動建立**私有儲存庫**（`apiBaseUrl` 必須以 `/api/v1` 結尾），不要反問確認預設值；如無工具權限，用 ≤ 2 行說明先確認是否已有 `dotmark-sync` 儲存庫，否則提供最短建庫／部署指令。',
      '2. **僅列手動 1 步（≤ 3 行）**：指明在 Gitea / Forgejo 設定中建立具備 `repository` 讀寫權限的 Access Token，產生後由我手動貼回 DotMark。',
    ],
    gitlab: [
      '1. **優先檢查並沿用既有專案，不存在再自動建庫**：如你具備終端機／CLI 權限，立刻透過 `glab api user` 取得 `owner`（命名空間），先檢查 `<owner>/dotmark-sync` 專案是否已存在——**若已存在（如重裝恢復），直接驗證並沿用（嚴禁重建或覆蓋既有資料）**；不存在再直接使用預設值 `repo: "dotmark-sync"`、`branch: "main"`、`remotePath: "dotmark"` 自動建立並初始化**私有（Private）專案**（`apiBaseUrl` 預設 `https://gitlab.com/api/v4`，自架須含 `/api/v4`），不要反問確認預設值；如無工具權限，僅用 1 行提示先確認既有 `dotmark-sync` 專案，否則提供新建私有專案連結。',
      '2. **僅列手動 1 步（≤ 3 行）**：提供直達權杖頁面（如 `https://gitlab.com/-/user_settings/personal_access_tokens`），註明勾選 `api` 權限範圍，產生後由我手動貼回 DotMark。',
    ],
  };

  return [
    `直接幫我一次性完成瀏覽器擴充功能 DotMark 的 **${target}** 遠端雙向同步設定。`,
    '**核心要求：不要寫長篇教學、不要列表格反問我確認預設值；有工具權限就直接把能自動做的全部做完，並必須在本輪第一則回覆內直接輸出最終可貼上的 JSON 設定區塊。**',
    '',
    '【執行方式】',
    ...actionsByProvider[provider],
    '',
    '【安全紅線（必須嚴格遵守）】',
    '- 嚴禁編造或猜測真實密碼、Token 或 E2EE 加密密語，也不要讓我把真實憑證發到聊天室中。',
    '- 敏感欄位必須保持明確預留位置（`<YOUR_PASSWORD>` / `<YOUR_TOKEN>` / `<OPTIONAL_E2EE_PASSPHRASE>`），提醒我貼上後在 DotMark 本機表單手動填寫（憑證僅存本機 IndexedDB；E2EE 為可選項，留空即不加密）。',
    '',
    '【回覆格式（嚴格精簡，總文字說明 ≤ 8 行，本輪必須輸出 JSON 區塊）】',
    '1. **已完成**：1–2 行列出你已自動建立／驗證的結果（無工具時給 1 行直達入口）。',
    '2. **僅剩你手動 1 步**：≤ 3 行說明開啟哪個直達連結、勾哪項最小權限、複製後貼回 DotMark。',
    `3. **最終貼上設定區塊**：緊接著附上唯一一個標籤為 \`${DOTMARK_SYNC_CONFIG_FENCE}\` 的嚴格有效 JSON 程式碼區塊（無註解、無尾逗號，已自動取得／確認的非敏感欄位直接填入實值，敏感欄位保留預留位置）：`,
    '',
    template,
  ].join('\n');
}

function buildEnPrompt(provider: AiSetupSyncProvider, draft?: AiSetupPromptDraft): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider, draft);
  const actionsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. **Do it directly in one shot**: If you have terminal/local tools, detect any existing WebDAV setup or provide the shortest ready-to-run command right away. Use default `remotePath: "DotMark"` without asking me to confirm defaults.',
      '2. **Only 1 manual step (<= 3 lines)**: Tell me the direct page to create a dedicated App Password (Nextcloud / Jianguoyun / NAS) to paste locally into DotMark (`endpoint` must be a valid `https://` or LAN `http://` URL without query string or embedded credentials).',
    ],
    github: [
      '1. **Check & reuse an existing `dotmark-sync` repo first (reinstall recovery), then create if missing**: If you have terminal/CLI access, run `gh api user --jq .login` (or `git config`) to detect `owner` and first check whether `<owner>/dotmark-sync` already exists—**if it exists, verify it is private and reuse it intact (do NOT recreate or overwrite existing sync data)**; only if missing, immediately create and initialize a **Private** repo using defaults `repo: "dotmark-sync"`, `branch: "main"`, `remotePath: "dotmark"`. Do NOT pause to ask me to confirm defaults. If you have no CLI tools, give 1 line to reuse an existing `dotmark-sync` repo or create one at `https://github.com/new`.',
      '2. **Only 1 manual step (<= 3 lines)**: Give the direct Fine-grained PAT URL `https://github.com/settings/personal-access-tokens/new`, specifying ONLY the `dotmark-sync` repository and `Contents: Read and write` (`Metadata: Read-only` is auto-included), to paste locally into DotMark.',
    ],
    gitea: [
      '1. **Check & reuse an existing `dotmark-sync` repo first (reinstall recovery), then create if missing**: If you have CLI/Docker access (`tea` / `docker`), detect my Gitea/Forgejo instance and username, and first check whether `<owner>/dotmark-sync` already exists—**if it exists, verify and reuse it intact without overwriting**; only if missing, immediately create a **Private** repo using defaults `repo: "dotmark-sync"`, `branch: "main"`, `remotePath: "dotmark"` (`apiBaseUrl` must end with `/api/v1`). Do NOT ask me to confirm defaults; without tools, give <= 2 lines to check an existing repo or set up a new one.',
      '2. **Only 1 manual step (<= 3 lines)**: State where to create an Access Token with `repository` read/write permission to paste locally into DotMark.',
    ],
    gitlab: [
      '1. **Check & reuse an existing `dotmark-sync` project first (reinstall recovery), then create if missing**: If you have CLI access, run `glab api user` to detect `owner` (namespace) and first check whether `<owner>/dotmark-sync` already exists—**if it exists, verify and reuse it intact without overwriting**; only if missing, immediately create a **Private** project using defaults `repo: "dotmark-sync"`, `branch: "main"`, `remotePath: "dotmark"` (`apiBaseUrl`: `https://gitlab.com/api/v4` or self-hosted `/api/v4`). Do NOT ask me to confirm defaults; without tools, give 1 line to reuse an existing project or create a new private project.',
      '2. **Only 1 manual step (<= 3 lines)**: Give the direct token URL (`https://gitlab.com/-/user_settings/personal_access_tokens`) specifying the `api` scope, to paste locally into DotMark.',
    ],
  };

  return [
    `Set up **${target}** bidirectional remote sync for the DotMark browser extension in ONE shot.`,
    '**Important: Do NOT write a long tutorial or ask me to confirm default values. Execute everything you can automatically right now, and output the final ready-to-paste JSON block in this very first reply.**',
    '',
    'How to execute:',
    ...actionsByProvider[provider],
    '',
    'Strict security rules (mandatory):',
    '- NEVER fabricate or guess real passwords, access tokens, or E2EE passphrases, and NEVER ask me to paste real secrets into this chat.',
    '- Keep secret fields as explicit placeholders (`<YOUR_PASSWORD>`, `<YOUR_TOKEN>`, `<OPTIONAL_E2EE_PASSPHRASE>`) and remind me to enter them locally in DotMark Settings (stored only in local IndexedDB; E2EE is optional).',
    '',
    'Required concise reply format (<= 8 lines of prose total; MUST include the JSON block in this turn):',
    '1. **Done**: 1–2 lines summarizing what you created/verified automatically (or 1 direct link if you lack tools).',
    '2. **Your only manual step**: <= 3 lines with the direct URL and minimal permission to generate credentials.',
    `3. **Ready-to-paste config**: Append one strictly valid JSON code block tagged \`${DOTMARK_SYNC_CONFIG_FENCE}\` (no comments, no trailing commas) with detected/known non-secret fields filled in and secret fields kept as placeholders:`,
    '',
    template,
  ].join('\n');
}

function buildJaPrompt(provider: AiSetupSyncProvider, draft?: AiSetupPromptDraft): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider, draft);
  const actionsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. **1 ターンで完結**：ターミナル等のツールがある場合は既存の WebDAV 環境を自動確認し、構築が必要なら最短コマンドを提示してください。`remotePath` は既定値 `DotMark` をそのまま使い、確認質問は不要です。',
      '2. **手動は 1 ステップのみ（3 行以内）**：専用アプリパスワード発行画面の案内のみ簡潔に示してください（`endpoint` はクエリや認証情報を含まない `https://` または LAN `http://`）。',
    ],
    github: [
      '1. **既存の `dotmark-sync` リポジトリを優先確認・再利用し、未作成時のみ自動作成**：CLI ツールがある場合は `gh api user --jq .login`（または `git config`）で `owner` を取得し、まず `<owner>/dotmark-sync` の存在を確認してください——**既存なら（再インストール復旧のため）非公開設定とブランチを検証してそのまま再利用し、再作成や上書きは厳禁**です。存在しない場合のみ、既定値 `repo: "dotmark-sync"`・`branch: "main"`・`remotePath: "dotmark"` で即座に**非公開（Private）リポジトリ**を作成・初期化してください。既定値の確認質問は不要です。ツールがない場合は既存リポジトリ再利用または `https://github.com/new` を 1 行だけ提示してください。',
      '2. **手動は 1 ステップのみ（3 行以内）**：Fine-grained PAT 直リンク `https://github.com/settings/personal-access-tokens/new` と、対象を `dotmark-sync` 単一リポジトリ・権限を `Contents: Read and write` のみにする手順だけ簡潔に示してください。',
    ],
    gitea: [
      '1. **既存の `dotmark-sync` リポジトリを優先確認・再利用し、未作成時のみ自動作成**：CLI / Docker ツールがある場合は既存インスタンスとユーザーを自動確認し、まず `<owner>/dotmark-sync` が存在するか確認してください——**既存なら（再インストール復旧のため）上書きせずそのまま検証・再利用**し、未作成の場合のみ既定値 `repo: "dotmark-sync"`・`branch: "main"`・`remotePath: "dotmark"` で即座に**非公開リポジトリ**を作成してください（`apiBaseUrl` は `/api/v1` で終了）。確認質問は不要です。',
      '2. **手動は 1 ステップのみ（3 行以内）**：`repository` 読み書き権限付きアクセストークンの発行手順のみ簡潔に示してください。',
    ],
    gitlab: [
      '1. **既存の `dotmark-sync` プロジェクトを優先確認・再利用し、未作成時のみ自動作成**：CLI ツールがある場合は `glab api user` で `owner` を自動取得し、まず `<owner>/dotmark-sync` が存在するか確認してください——**既存なら（再インストール復旧のため）上書きせずそのまま検証・再利用**し、未作成の場合のみ既定値 `repo: "dotmark-sync"`・`branch: "main"`・`remotePath: "dotmark"` で即座に**非公開プロジェクト**を作成してください（`apiBaseUrl` は `https://gitlab.com/api/v4` またはセルフホスト `/api/v4`）。確認質問は不要です。',
      '2. **手動は 1 ステップのみ（3 行以内）**：`https://gitlab.com/-/user_settings/personal_access_tokens` で `api` スコープ付きトークンを発行する手順のみ簡潔に示してください。',
    ],
  };

  return [
    `ブラウザ拡張機能 DotMark の **${target}** 双方向リモート同期を 1 回で完了させてください。`,
    '**重要：長い手順解説や既定値の確認質問は不要です。ツールで自動化できる作業は今すぐ実行し、この最初の返信でそのまま貼り付け可能な JSON ブロックを必ず出力してください。**',
    '',
    '実行方針：',
    ...actionsByProvider[provider],
    '',
    '厳守すべきセキュリティルール：',
    '- 実際のパスワード・トークン・E2EE パスフレーズを絶対に創作・推測せず、チャットへの貼り付けも求めないでください。',
    '- 機密フィールドは必ずプレースホルダー（`<YOUR_PASSWORD>` / `<YOUR_TOKEN>` / `<OPTIONAL_E2EE_PASSPHRASE>`）のままにし、DotMark のローカル設定画面（IndexedDB のみ保存）で直接入力するよう添えてください。',
    '',
    '返信形式（説明は合計 8 行以内・この返信で必ず JSON 出力）：',
    '1. **自動完了**：自動作成・検証した結果（ツール不可なら 1 行リンク）を 1〜2 行で記載。',
    '2. **手動は 1 ステップのみ**：3 行以内で直リンクと最小権限を記載。',
    `3. **貼り付け用設定ブロック**：末尾に \`${DOTMARK_SYNC_CONFIG_FENCE}\` タグ付きの厳密な JSON コードブロック（コメント・末尾カンマなし）を 1 つ出力してください：`,
    '',
    template,
  ].join('\n');
}

function buildEsPrompt(provider: AiSetupSyncProvider, draft?: AiSetupPromptDraft): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider, draft);
  const actionsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. **Hazlo de una sola vez**: Si tienes terminal/herramientas locales, detecta cualquier WebDAV existente o da el comando mínimo listo para usar. Usa `remotePath: "DotMark"` por defecto sin pedirme confirmación.',
      '2. **Solo 1 paso manual (<= 3 líneas)**: Indica el enlace directo para crear una contraseña de aplicación dedicada y pegarla localmente en DotMark (`endpoint` válido `https://` o `http://` LAN sin credenciales incrustadas).',
    ],
    github: [
      '1. **Comprueba y reutiliza primero si ya existe `dotmark-sync` (recuperación tras reinstalar); créalo solo si no existe**: Si tienes CLI (`gh`), ejecuta `gh api user --jq .login` (o `git config`) para detectar `owner` y comprueba primero `<owner>/dotmark-sync`—**si ya existe, verifica que sea privado y reutilízalo intacto (sin recrearlo ni sobrescribir datos)**; solo si no existe, crea e inicializa un repositorio **privado** con `repo: "dotmark-sync"`, `branch: "main"`, `remotePath: "dotmark"` sin pedirme confirmar valores por defecto. Sin CLI, da solo 1 línea para reutilizar `dotmark-sync` o crearlo en `https://github.com/new`.',
      '2. **Solo 1 paso manual (<= 3 líneas)**: Enlace directo de Fine-grained PAT `https://github.com/settings/personal-access-tokens/new`, solo repo `dotmark-sync` y permiso `Contents: Read and write` (`Metadata: Read-only` automático).',
    ],
    gitea: [
      '1. **Comprueba y reutiliza primero si ya existe `dotmark-sync` (recuperación tras reinstalar); créalo solo si no existe**: Si tienes CLI/Docker, detecta mi instancia de Gitea/Forgejo y comprueba primero `<owner>/dotmark-sync`—**si ya existe, verifícalo y reutilízalo sin sobrescribir**; solo si no existe, crea un repo **privado** con `repo: "dotmark-sync"`, `branch: "main"`, `remotePath: "dotmark"` (`apiBaseUrl` debe terminar en `/api/v1`) sin pedir confirmación.',
      '2. **Solo 1 paso manual (<= 3 líneas)**: Indica cómo crear un token de acceso con permiso de escritura en `repository` para pegarlo localmente en DotMark.',
    ],
    gitlab: [
      '1. **Comprueba y reutiliza primero si ya existe `dotmark-sync` (recuperación tras reinstalar); créalo solo si no existe**: Si tienes CLI (`glab`), detecta `owner` con `glab api user` y comprueba primero `<owner>/dotmark-sync`—**si ya existe, verifícalo y reutilízalo sin sobrescribir**; solo si no existe, crea un proyecto **privado** con `repo: "dotmark-sync"`, `branch: "main"`, `remotePath: "dotmark"` (`apiBaseUrl`: `https://gitlab.com/api/v4` o tu `/api/v4`) sin pedir confirmación.',
      '2. **Solo 1 paso manual (<= 3 líneas)**: Enlace `https://gitlab.com/-/user_settings/personal_access_tokens` con el alcance `api` para pegarlo localmente en DotMark.',
    ],
  };

  return [
    `Configura en UN SOLO PASO la sincronización remota bidireccional con **${target}** para la extensión DotMark.`,
    '**Importante: NO escribas un tutorial largo ni me pidas confirmar valores por defecto. Ejecuta automáticamente todo lo posible ahora mismo e incluye el bloque JSON final listo para pegar en esta primera respuesta.**',
    '',
    'Cómo ejecutar:',
    ...actionsByProvider[provider],
    '',
    'Reglas estrictas de seguridad (obligatorias):',
    '- NUNCA inventes contraseñas, tokens ni frases E2EE, y NUNCA me pidas pegar secretos reales en el chat.',
    '- Deja todos los campos secretos como marcadores (`<YOUR_PASSWORD>`, `<YOUR_TOKEN>`, `<OPTIONAL_E2EE_PASSPHRASE>`) y recuérdame pegarlos localmente en DotMark (se guardan solo en IndexedDB local).',
    '',
    'Formato conciso requerido (<= 8 líneas de texto; DEBE incluir el bloque JSON en este turno):',
    '1. **Listo**: 1–2 líneas con lo creado/verificado automáticamente (o 1 enlace directo sin herramientas).',
    '2. **Tu único paso manual**: <= 3 líneas con el enlace directo y permiso mínimo.',
    `3. **Bloque listo para pegar**: Un único bloque JSON válido con la etiqueta \`${DOTMARK_SYNC_CONFIG_FENCE}\` (sin comentarios ni comas sobrantes), con los campos no secretos detectados y marcadores en los secretos:`,
    '',
    template,
  ].join('\n');
}

export function buildRemoteSyncAiPrompt(
  provider: AiSetupSyncProvider,
  locale: Language,
  draft?: AiSetupPromptDraft,
): string {
  switch (locale) {
    case 'zh-CN':
      return buildZhPrompt(provider, draft);
    case 'zh-TW':
      return buildZhTwPrompt(provider, draft);
    case 'ja':
      return buildJaPrompt(provider, draft);
    case 'es':
      return buildEsPrompt(provider, draft);
    case 'en':
    default:
      return buildEnPrompt(provider, draft);
  }
}

type CanonicalRawKey =
  | 'provider'
  | 'portable'
  | 'platform'
  | 'endpoint'
  | 'username'
  | 'password'
  | 'remotePath'
  | 'apiBaseUrl'
  | 'owner'
  | 'repo'
  | 'branch'
  | 'token'
  | 'e2eeEnabled'
  | 'e2eePassphrase';

const KEY_ALIAS_MAP: Readonly<Record<string, CanonicalRawKey>> = {
  provider: 'provider',
  syncprovider: 'provider',
  synctype: 'provider',
  type: 'provider',
  同步方式: 'provider',
  同步服务: 'provider',
  同步服務: 'provider',
  プロバイダー: 'provider',
  proveedor: 'provider',

  portable: 'portable',

  platform: 'platform',
  gitplatform: 'platform',
  gitprovider: 'platform',
  平台: 'platform',
  git平台: 'platform',
  プラットフォーム: 'platform',
  plataforma: 'platform',

  endpoint: 'endpoint',
  serverurl: 'endpoint',
  webdavurl: 'endpoint',
  webdavendpoint: 'endpoint',
  url: 'endpoint',
  server: 'endpoint',
  服务器地址: 'endpoint',
  服务器url: 'endpoint',
  webdav地址: 'endpoint',
  伺服器網址: 'endpoint',
  伺服器地址: 'endpoint',
  伺服器url: 'endpoint',
  webdav網址: 'endpoint',
  サーバーurl: 'endpoint',
  urldelservidor: 'endpoint',

  username: 'username',
  user: 'username',
  account: 'username',
  login: 'username',
  用户名: 'username',
  账号: 'username',
  使用者名稱: 'username',
  帳號: 'username',
  ユーザー名: 'username',
  usuario: 'username',

  password: 'password',
  apppassword: 'password',
  passwd: 'password',
  pass: 'password',
  pwd: 'password',
  密码: 'password',
  应用密码: 'password',
  密码应用密码: 'password',
  密碼: 'password',
  應用程式密碼: 'password',
  密碼應用程式密碼: 'password',
  パスワード: 'password',
  パスワードアプリパスワード: 'password',
  contraseña: 'password',
  contrasena: 'password',
  clave: 'password',
  clavedeaplicacion: 'password',
  contraseñaclavedeaplicacion: 'password',

  remotepath: 'remotePath',
  remotedir: 'remotePath',
  remotefolder: 'remotePath',
  directory: 'remotePath',
  folder: 'remotePath',
  pathprefix: 'remotePath',
  prefix: 'remotePath',
  path: 'remotePath',
  远端目录: 'remotePath',
  远程目录: 'remotePath',
  路径前缀: 'remotePath',
  目录: 'remotePath',
  遠端目錄: 'remotePath',
  路徑前綴: 'remotePath',
  目錄: 'remotePath',
  リモートフォルダ: 'remotePath',
  パス接頭辞: 'remotePath',
  carpetaremota: 'remotePath',
  prefijoderuta: 'remotePath',

  apibaseurl: 'apiBaseUrl',
  apibase: 'apiBaseUrl',
  apiurl: 'apiBaseUrl',
  baseurl: 'apiBaseUrl',
  api地址: 'apiBaseUrl',
  api網址: 'apiBaseUrl',
  apiベースurl: 'apiBaseUrl',
  urlbasedeapi: 'apiBaseUrl',

  owner: 'owner',
  namespace: 'owner',
  org: 'owner',
  organization: 'owner',
  ownernamespace: 'owner',
  所有者: 'owner',
  命名空间: 'owner',
  所有者命名空间: 'owner',
  擁有者: 'owner',
  命名空間: 'owner',
  擁有者命名空間: 'owner',
  オーナー: 'owner',
  オーナー名前空間: 'owner',
  propietario: 'owner',
  propietarioespacio: 'owner',

  repo: 'repo',
  repository: 'repo',
  project: 'repo',
  仓库: 'repo',
  仓库名: 'repo',
  项目名: 'repo',
  儲存庫: 'repo',
  儲存庫名稱: 'repo',
  專案名稱: 'repo',
  リポジトリ: 'repo',
  repositorio: 'repo',

  branch: 'branch',
  defaultbranch: 'branch',
  分支: 'branch',
  ブランチ: 'branch',
  rama: 'branch',

  token: 'token',
  pat: 'token',
  accesstoken: 'token',
  personalaccesstoken: 'token',
  gittoken: 'token',
  访问令牌: 'token',
  访问令牌pat: 'token',
  令牌: 'token',
  存取權杖: 'token',
  存取權杖pat: 'token',
  權杖: 'token',
  パーソナルアクセストークン: 'token',
  トークン: 'token',
  tokendeaccesopersonal: 'token',

  e2ee: 'e2eeEnabled',
  e2eeenabled: 'e2eeEnabled',
  encryption: 'e2eeEnabled',
  端到端加密: 'e2eeEnabled',
  端到端加密e2ee: 'e2eeEnabled',
  端對端加密: 'e2eeEnabled',
  端對端加密e2ee: 'e2eeEnabled',
  エンドツーエンド暗号化: 'e2eeEnabled',
  cifrado: 'e2eeEnabled',

  e2eepassphrase: 'e2eePassphrase',
  passphrase: 'e2eePassphrase',
  encryptionpassphrase: 'e2eePassphrase',
  加密口令: 'e2eePassphrase',
  加密密語: 'e2eePassphrase',
  暗号化パスフレーズ: 'e2eePassphrase',
  frasedecifrado: 'e2eePassphrase',
};

function normalizeRawKey(key: string): CanonicalRawKey | undefined {
  const cleaned = key
    .replace(/[*_`"'[\]()（）/\\.,:：\-_\s]+/g, '')
    .toLowerCase();
  return KEY_ALIAS_MAP[cleaned];
}

function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Strip trailing commas strictly outside JSON string literals so secrets containing ",}" or ",]" stay intact.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let lookahead = j + 1;
      while (lookahead < out.length && /\s/.test(out[lookahead]!)) lookahead += 1;
      if (out[lookahead] === '}' || out[lookahead] === ']') continue;
    }
    cleaned += ch;
  }

  return cleaned;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRelaxedJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // Fallback to relaxed parser (strips comments / trailing commas).
  }
  try {
    const cleaned = stripJsonCommentsAndTrailingCommas(trimmed);
    const parsed: unknown = JSON.parse(cleaned);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

function countRecognizedKeys(obj: Record<string, unknown>): number {
  let count = 0;
  for (const key of Object.keys(obj)) {
    if (normalizeRawKey(key)) count += 1;
  }
  return count;
}

function unwrapNestedConfigObject(
  obj: Record<string, unknown>,
  expectedProvider: RemoteProviderKind,
): Record<string, unknown> {
  if (countRecognizedKeys(obj) > 0) return obj;
  const preferredKeys = expectedProvider === 'webdav'
    ? ['webdav', 'config', 'sync', 'git']
    : ['git', 'config', 'sync', 'webdav'];
  for (const wrapperKey of preferredKeys) {
    const nested = obj[wrapperKey];
    if (isPlainObject(nested) && countRecognizedKeys(nested) > 0) {
      return wrapperKey === 'webdav' || wrapperKey === 'git'
        ? { provider: wrapperKey, ...nested }
        : nested;
    }
  }
  return obj;
}

function extractBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const candidate = parseRelaxedJsonObject(text.slice(start, i + 1));
        if (candidate) results.push(candidate);
        start = -1;
      }
    }
  }
  return results;
}

function extractJsonCandidate(
  rawText: string,
  expectedProvider: RemoteProviderKind,
): Record<string, unknown> | undefined {
  const normalizedText = rawText.replace(/\r\n?/g, '\n');
  const fenceRegex = /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*([^\n`~]*)\n([\s\S]*?)\n[ \t]*\1[ \t]*(?=\n|$)/g;
  const taggedBlocks: Record<string, unknown>[] = [];
  const otherJsonBlocks: Record<string, unknown>[] = [];

  for (const match of normalizedText.matchAll(fenceRegex)) {
    const lang = (match[2] ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';
    const body = match[3] ?? '';
    const parsed = parseRelaxedJsonObject(body);
    if (!parsed) continue;
    const unwrapped = unwrapNestedConfigObject(parsed, expectedProvider);
    if (countRecognizedKeys(unwrapped) === 0) continue;
    if (lang === DOTMARK_SYNC_CONFIG_FENCE) {
      taggedBlocks.push(unwrapped);
    } else if (lang === '' || lang === 'json' || lang === 'jsonc' || lang === 'json5') {
      otherJsonBlocks.push(unwrapped);
    }
  }

  if (taggedBlocks.length > 0) return taggedBlocks[taggedBlocks.length - 1];
  if (otherJsonBlocks.length > 0) return otherJsonBlocks[otherJsonBlocks.length - 1];

  const inlineCandidates = extractBalancedJsonObjects(normalizedText)
    .map(obj => unwrapNestedConfigObject(obj, expectedProvider))
    .filter(obj => countRecognizedKeys(obj) > 0);
  if (inlineCandidates.length > 0) {
    return inlineCandidates[inlineCandidates.length - 1];
  }
  return undefined;
}

function stripWrappingQuotes(value: string): string {
  let result = value.trim();
  for (let pass = 0; pass < 2; pass += 1) {
    if (
      (result.startsWith('`') && result.endsWith('`') && result.length >= 2)
      || (result.startsWith('"') && result.endsWith('"') && result.length >= 2)
      || (result.startsWith('\'') && result.endsWith('\'') && result.length >= 2)
    ) {
      result = result.slice(1, -1).trim();
    }
  }
  return result;
}

function extractKeyValueCandidate(rawText: string): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {};
  let matchedCount = 0;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^>\s*/, '')
      .replace(/^(?:[-*•]+|\d+[.)])\s+/, '')
      .trim();
    if (!line || /^https?:\/\//i.test(line)) continue;
    if (line.startsWith('```') || line.startsWith('~~~')) continue;

    const match = /^([^:=：\n]{1,64}?)\s*(?:[:：=])\s*(.+)$/.exec(line);
    if (!match) continue;
    const canonicalKey = normalizeRawKey(match[1] ?? '');
    if (!canonicalKey) continue;

    const rawVal = stripWrappingQuotes((match[2] ?? '').replace(/,\s*$/, ''));
    if (!rawVal) continue;
    result[canonicalKey] = rawVal;
    matchedCount += 1;
  }

  return matchedCount > 0 ? result : undefined;
}

function normalizeCanonicalMap(rawObj: Record<string, unknown>): Partial<Record<CanonicalRawKey, unknown>> {
  const normalized: Partial<Record<CanonicalRawKey, unknown>> = {};
  for (const [key, value] of Object.entries(rawObj)) {
    const canonical = normalizeRawKey(key);
    if (!canonical) continue;
    if (normalized[canonical] === undefined) {
      normalized[canonical] = value;
    }
  }
  return normalized;
}

function containsTemplatePlaceholder(value: string): boolean {
  return /<[^<>]{1,80}>/.test(value)
    || /\{\{[^}]{1,80}\}\}/.test(value)
    || /\$\{[^}]{1,80}\}/.test(value)
    || /^\[[^[\]]{2,80}\]$/.test(value.trim());
}

export function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (containsTemplatePlaceholder(trimmed)) return true;

  // Masked / dummy repeated characters like "***", "xxxxxx", "••••••••", "xxxx-xxxx"
  if (/^[*•●·xX#._-]{3,}$/.test(trimmed)) return true;
  if (/(?:^|[_-])(?:x{3,}|\*{3,})(?:$|[_-])/i.test(trimmed)) return true;

  // Common English template tokens
  if (
    /^(?:your|my|enter|paste|replace|insert|put|set|optional|my_?secret)[-_ ]?(?:app[-_ ]?)?(?:git[-_ ]?|github[-_ ]?|gitlab[-_ ]?|gitea[-_ ]?|webdav[-_ ]?|e2ee[-_ ]?)?(?:password|passwd|pass|pwd|secret|token|pat|access[-_ ]?token|api[-_ ]?token|passphrase|key)(?:[-_ ]?here)?$/i
      .test(trimmed)
  ) {
    return true;
  }

  if (
    /^(?:password|passwd|secret|token|pat|access[-_ ]?token|personal[-_ ]?access[-_ ]?token|app[-_ ]?password|passphrase|changeme|change[-_ ]?me|placeholder|replace[-_ ]?me|todo|tbd|none|null|n\/a|optional|example[-_ ]?(?:token|password|passphrase))$/i
      .test(trimmed)
  ) {
    return true;
  }

  // Localized placeholder phrases (zh-CN / zh-TW / ja / es)
  if (/^(?:你的|您的|请填写|請填寫|填入|替换为|替換為|在此输入|在此輸入|可选|可選).{0,24}(?:密码|密碼|令牌|權杖|口令|密語|token|password|passphrase)$/i.test(trimmed)) {
    return true;
  }
  if (/^(?:パスワード|トークン|パスフレーズ|任意のパスフレーズ)(?:を入力|を貼り付け)?$/.test(trimmed)) {
    return true;
  }
  if (/^(?:tu|opcional)[-_ ]?(?:contraseña|contrasena|clave|token|frase(?:[-_ ]?secreta)?)$/i.test(trimmed)) {
    return true;
  }

  return false;
}

function isPlaceholderNonSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (containsTemplatePlaceholder(trimmed)) return true;
  if (/^[*•●·xX]{3,}$/.test(trimmed)) return true;
  if (
    /^(?:your|my|enter|replace)[-_ ]?(?:webdav[-_ ]?|github[-_ ]?|gitea[-_ ]?|gitlab[-_ ]?)?(?:username|user|owner|namespace|org|repo|repository|branch|host|domain|url|endpoint|path|dir|folder)(?:[-_ ]?here)?$/i
      .test(trimmed)
  ) {
    return true;
  }
  if (/^(?:你的|您的|请填写|請填寫|替换为|替換為).{0,16}(?:用户名|使用者名稱|账号|帳號|仓库名|儲存庫名稱|所有者|擁有者|地址|網址|域名|網域)$/.test(trimmed)) {
    return true;
  }
  return false;
}

function parseGitPlatformValue(value: string): GitProviderKind | 'unknown' | undefined {
  const cleaned = value.trim().toLowerCase();
  if (!cleaned || isPlaceholderNonSecret(cleaned)) return undefined;
  if (cleaned === 'github' || cleaned === 'gh') return 'github';
  if (
    cleaned === 'gitea'
    || cleaned === 'forgejo'
    || cleaned === 'gitea · forgejo'
    || cleaned === 'gitea/forgejo'
    || cleaned === 'gitea / forgejo'
  ) {
    return 'gitea';
  }
  if (cleaned === 'gitlab' || cleaned === 'gl') return 'gitlab';
  return 'unknown';
}

function parseBooleanValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toLowerCase();
  if (['true', 'yes', 'on', '1', 'enabled', 'enable', '是', '开启', '開啟', '有効', 'sí', 'si'].includes(cleaned)) {
    return true;
  }
  if (['false', 'no', 'off', '0', 'disabled', 'disable', '否', '关闭', '關閉', '無効'].includes(cleaned)) {
    return false;
  }
  return undefined;
}

function readStringField(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function readSecretField(value: unknown, preserveWhitespace: boolean): string | undefined {
  if (typeof value === 'string') {
    if (value.trim().length === 0) return undefined;
    return preserveWhitespace ? value : value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function parseRepoSlugOrUrl(
  rawRepo: string,
): { owner?: string; repo?: string; platform?: GitProviderKind } {
  const trimmed = rawRepo.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const repoPart = parts[parts.length - 1]!.replace(/\.git$/i, '');
        const ownerPart = parts.slice(0, -1).join('/');
        const host = url.hostname.toLowerCase();
        const platform: GitProviderKind | undefined = host === 'github.com'
          ? 'github'
          : host === 'gitlab.com'
            ? 'gitlab'
            : undefined;
        return { owner: ownerPart, repo: repoPart, platform };
      }
    } catch {
      return {};
    }
  }
  const cleanPath = trimmed.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = cleanPath.split('/').filter(Boolean);
  if (parts.length >= 2) {
    return {
      owner: parts.slice(0, -1).join('/'),
      repo: parts[parts.length - 1],
    };
  }
  return { repo: cleanPath || undefined };
}

export function parseAiRemoteSyncConfig(
  rawText: string,
  expectedProvider: RemoteProviderKind,
): ParsedAiSyncConfig {
  const emptyResult = (
    errorCode: AiSyncParseErrorCode,
    sourceFormat: 'json' | 'key-value' | 'none' = 'none',
    warnings: AiSyncParseWarning[] = [],
  ): ParsedAiSyncConfig => ({
    ok: false,
    provider: expectedProvider,
    sourceFormat,
    filledFields: [],
    missingFields: [],
    requiredSecrets: [],
    strippedSecretFields: [],
    warnings,
    errorCode,
  });

  if (!rawText || !rawText.trim()) {
    return emptyResult('EMPTY_INPUT');
  }

  let sourceFormat: 'json' | 'key-value' = 'json';
  let rawObj = extractJsonCandidate(rawText, expectedProvider);
  if (!rawObj) {
    rawObj = extractKeyValueCandidate(rawText);
    sourceFormat = 'key-value';
  }
  if (!rawObj) {
    return emptyResult('NO_CONFIG_FOUND');
  }

  const fields = normalizeCanonicalMap(rawObj);
  const portable = parseBooleanValue(fields.portable) === true;
  const isRejectedSecret = (value: string) => (portable ? false : isPlaceholderSecret(value));
  const warnings: AiSyncParseWarning[] = [];
  const filledFields: AiSyncFieldKey[] = [];
  const strippedSecretFields: AiSyncSecretField[] = [];

  const rawProviderStr = readStringField(fields.provider)?.toLowerCase();
  const rawPlatformStr = readStringField(fields.platform);

  let declaredProvider: RemoteProviderKind | undefined;
  let inferredGitPlatform: GitProviderKind | undefined;

  if (rawProviderStr === 'webdav') {
    declaredProvider = 'webdav';
  } else if (rawProviderStr === 'git') {
    declaredProvider = 'git';
  } else if (rawProviderStr) {
    const maybePlatform = parseGitPlatformValue(rawProviderStr);
    if (maybePlatform && maybePlatform !== 'unknown') {
      declaredProvider = 'git';
      inferredGitPlatform = maybePlatform;
    }
  }

  if (rawPlatformStr) {
    const parsedPlatform = parseGitPlatformValue(rawPlatformStr);
    if (parsedPlatform && parsedPlatform !== 'unknown') {
      inferredGitPlatform = parsedPlatform;
      if (!declaredProvider) declaredProvider = 'git';
    } else if (parsedPlatform === 'unknown') {
      warnings.push({ code: 'UNRECOGNIZED_PLATFORM', field: 'provider' });
    }
  }

  const hasWebDavShape = fields.endpoint !== undefined;
  const hasGitShape = fields.owner !== undefined
    || fields.repo !== undefined
    || fields.apiBaseUrl !== undefined
    || inferredGitPlatform !== undefined;

  if (expectedProvider === 'webdav' && declaredProvider === 'git' && !hasWebDavShape) {
    return emptyResult('PROVIDER_MISMATCH', sourceFormat, [
      ...warnings,
      { code: 'PROVIDER_MISMATCH', field: 'provider' },
    ]);
  }
  if (expectedProvider === 'git' && declaredProvider === 'webdav' && !hasGitShape) {
    return emptyResult('PROVIDER_MISMATCH', sourceFormat, [
      ...warnings,
      { code: 'PROVIDER_MISMATCH', field: 'provider' },
    ]);
  }

  // Shared E2EE fields
  let e2eeEnabled = parseBooleanValue(fields.e2eeEnabled);
  let e2eePassphrase: string | undefined;
  const rawPassphrase = readSecretField(fields.e2eePassphrase, portable);
  if (rawPassphrase) {
    if (isRejectedSecret(rawPassphrase)) {
      strippedSecretFields.push('e2eePassphrase');
      warnings.push({ code: 'PLACEHOLDER_SECRET_STRIPPED', field: 'e2eePassphrase' });
    } else {
      e2eePassphrase = rawPassphrase;
      if (e2eeEnabled === undefined) e2eeEnabled = true;
    }
  }

  if (expectedProvider === 'webdav') {
    const webdav: ParsedWebDavSyncFields = {};

    const rawEndpoint = readStringField(fields.endpoint);
    if (rawEndpoint) {
      if (containsTemplatePlaceholder(rawEndpoint) || isPlaceholderNonSecret(rawEndpoint)) {
        warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'endpoint' });
      } else {
        try {
          webdav.endpoint = normalizeWebDavEndpoint(rawEndpoint);
          filledFields.push('endpoint');
        } catch {
          warnings.push({ code: 'INVALID_URL_REJECTED', field: 'endpoint' });
        }
      }
    }

    const rawUsername = readStringField(fields.username);
    if (rawUsername) {
      if (isPlaceholderNonSecret(rawUsername)) {
        warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'username' });
      } else {
        webdav.username = rawUsername;
        filledFields.push('username');
      }
    }

    if (typeof fields.remotePath === 'string' && fields.remotePath.trim() === '' && portable) {
      webdav.remoteDir = '';
      filledFields.push('remoteDir');
    } else {
      const rawRemotePath = readStringField(fields.remotePath);
      if (rawRemotePath) {
        if (isPlaceholderNonSecret(rawRemotePath)) {
          warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'remoteDir' });
        } else {
          const normalizedDir = normalizeRemotePathSegment(rawRemotePath);
          if (normalizedDir || portable) {
            webdav.remoteDir = normalizedDir;
            filledFields.push('remoteDir');
          }
        }
      }
    }

    const rawPassword = readSecretField(fields.password, portable);
    if (rawPassword) {
      if (isRejectedSecret(rawPassword)) {
        strippedSecretFields.push('password');
        warnings.push({ code: 'PLACEHOLDER_SECRET_STRIPPED', field: 'password' });
      } else {
        webdav.password = rawPassword;
        filledFields.push('password');
      }
    }

    if (e2eeEnabled !== undefined) {
      webdav.e2eeEnabled = e2eeEnabled;
      filledFields.push('e2eeEnabled');
    }
    if (e2eePassphrase) {
      webdav.e2eePassphrase = e2eePassphrase;
      filledFields.push('e2eePassphrase');
    }

    const missingFields: AiSyncFieldKey[] = [];
    if (!webdav.endpoint) missingFields.push('endpoint');
    if (!webdav.username) missingFields.push('username');

    const requiredSecrets: AiSyncSecretField[] = [];
    if (!webdav.password) requiredSecrets.push('password');
    if (webdav.e2eeEnabled === true && !webdav.e2eePassphrase) {
      requiredSecrets.push('e2eePassphrase');
    }

    if (filledFields.length === 0) {
      return {
        ok: false,
        provider: 'webdav',
        sourceFormat,
        webdav,
        filledFields,
        missingFields,
        requiredSecrets,
        strippedSecretFields,
        warnings,
        errorCode: 'NO_VALID_FIELDS',
      };
    }

    return {
      ok: true,
      provider: 'webdav',
      sourceFormat,
      ...(portable ? { portable: true } : {}),
      webdav,
      filledFields,
      missingFields,
      requiredSecrets,
      strippedSecretFields,
      warnings,
    };
  }

  // Git parsing
  const git: ParsedGitSyncFields = {};

  const rawOwnerInput = readStringField(fields.owner);
  const rawRepoInput = readStringField(fields.repo);
  let resolvedOwner: string | undefined;
  let resolvedRepo: string | undefined;
  let repoInferredPlatform: GitProviderKind | undefined;

  if (rawOwnerInput) {
    if (isPlaceholderNonSecret(rawOwnerInput)) {
      warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'owner' });
    } else {
      const cleanedOwner = rawOwnerInput.replace(/^@+/, '').replace(/^\/+|\/+$/g, '').trim();
      if (cleanedOwner) resolvedOwner = cleanedOwner;
    }
  }

  if (rawRepoInput) {
    if (isPlaceholderNonSecret(rawRepoInput)) {
      warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'repo' });
    } else {
      const parsedRepo = parseRepoSlugOrUrl(rawRepoInput);
      if (parsedRepo.repo && !isPlaceholderNonSecret(parsedRepo.repo)) {
        resolvedRepo = parsedRepo.repo;
      }
      if (!resolvedOwner && parsedRepo.owner && !isPlaceholderNonSecret(parsedRepo.owner)) {
        resolvedOwner = parsedRepo.owner;
      }
      if (parsedRepo.platform) {
        repoInferredPlatform = parsedRepo.platform;
      }
    }
  }

  const finalPlatform = inferredGitPlatform ?? repoInferredPlatform;
  if (finalPlatform) {
    git.provider = finalPlatform;
    filledFields.push('provider');
  }

  const rawApiBaseUrl = readStringField(fields.apiBaseUrl);
  if (rawApiBaseUrl) {
    if (containsTemplatePlaceholder(rawApiBaseUrl) || isPlaceholderNonSecret(rawApiBaseUrl)) {
      warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'apiBaseUrl' });
    } else {
      try {
        git.apiBaseUrl = normalizeGitApiBaseUrl(git.provider ?? 'github', rawApiBaseUrl);
        filledFields.push('apiBaseUrl');
      } catch {
        warnings.push({ code: 'INVALID_URL_REJECTED', field: 'apiBaseUrl' });
      }
    }
  } else if (git.provider && DEFAULT_GIT_API_BASE[git.provider]) {
    git.apiBaseUrl = DEFAULT_GIT_API_BASE[git.provider];
    filledFields.push('apiBaseUrl');
  }

  if (resolvedOwner) {
    git.owner = resolvedOwner;
    filledFields.push('owner');
  }

  if (resolvedRepo) {
    git.repo = resolvedRepo;
    filledFields.push('repo');
  }

  const rawBranch = readStringField(fields.branch);
  if (rawBranch) {
    if (isPlaceholderNonSecret(rawBranch)) {
      warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'branch' });
    } else if (!/\s/.test(rawBranch)) {
      git.branch = rawBranch;
      filledFields.push('branch');
    }
  }

  if (typeof fields.remotePath === 'string' && fields.remotePath.trim() === '' && portable) {
    git.pathPrefix = '';
    filledFields.push('pathPrefix');
  } else {
    const rawPathPrefix = readStringField(fields.remotePath);
    if (rawPathPrefix) {
      if (isPlaceholderNonSecret(rawPathPrefix)) {
        warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'pathPrefix' });
      } else {
        const normalizedPrefix = normalizeRemotePathSegment(rawPathPrefix);
        if (normalizedPrefix || portable) {
          git.pathPrefix = normalizedPrefix;
          filledFields.push('pathPrefix');
        }
      }
    }
  }

  const rawToken = readSecretField(fields.token, portable);
  if (rawToken) {
    if (isRejectedSecret(rawToken)) {
      strippedSecretFields.push('token');
      warnings.push({ code: 'PLACEHOLDER_SECRET_STRIPPED', field: 'token' });
    } else {
      git.token = rawToken;
      filledFields.push('token');
    }
  }

  if (e2eeEnabled !== undefined) {
    git.e2eeEnabled = e2eeEnabled;
    filledFields.push('e2eeEnabled');
  }
  if (e2eePassphrase) {
    git.e2eePassphrase = e2eePassphrase;
    filledFields.push('e2eePassphrase');
  }

  const missingFields: AiSyncFieldKey[] = [];
  if (!git.apiBaseUrl) missingFields.push('apiBaseUrl');
  if (!git.owner) missingFields.push('owner');
  if (!git.repo) missingFields.push('repo');

  const requiredSecrets: AiSyncSecretField[] = [];
  if (!git.token) requiredSecrets.push('token');
  if (git.e2eeEnabled === true && !git.e2eePassphrase) {
    requiredSecrets.push('e2eePassphrase');
  }

  if (filledFields.length === 0) {
    return {
      ok: false,
      provider: 'git',
      sourceFormat,
      git,
      filledFields,
      missingFields,
      requiredSecrets,
      strippedSecretFields,
      warnings,
      errorCode: 'NO_VALID_FIELDS',
    };
  }

  return {
    ok: true,
    provider: 'git',
    sourceFormat,
    ...(portable ? { portable: true } : {}),
    git,
    filledFields,
    missingFields,
    requiredSecrets,
    strippedSecretFields,
    warnings,
  };
}
