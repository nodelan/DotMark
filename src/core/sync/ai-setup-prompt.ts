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
  webdav?: ParsedWebDavSyncFields;
  git?: ParsedGitSyncFields;
  filledFields: AiSyncFieldKey[];
  missingFields: AiSyncFieldKey[];
  requiredSecrets: AiSyncSecretField[];
  strippedSecretFields: AiSyncSecretField[];
  warnings: AiSyncParseWarning[];
  errorCode?: AiSyncParseErrorCode;
}

const DOTMARK_SYNC_CONFIG_FENCE = 'dotmark-sync-config';

const PROVIDER_DISPLAY: Record<AiSetupSyncProvider, string> = {
  webdav: 'WebDAV',
  github: 'GitHub',
  gitea: 'Gitea / Forgejo',
  gitlab: 'GitLab',
};

function buildConfigTemplateBlock(provider: AiSetupSyncProvider): string {
  if (provider === 'webdav') {
    return [
      `\`\`\`${DOTMARK_SYNC_CONFIG_FENCE}`,
      '{',
      '  "provider": "webdav",',
      '  "endpoint": "https://<YOUR_WEBDAV_HOST>/dav/",',
      '  "username": "<YOUR_USERNAME>",',
      '  "remotePath": "DotMark",',
      '  "password": "<YOUR_PASSWORD>",',
      '  "e2eePassphrase": "<OPTIONAL_E2EE_PASSPHRASE>"',
      '}',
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

  return [
    `\`\`\`${DOTMARK_SYNC_CONFIG_FENCE}`,
    '{',
    '  "provider": "git",',
    `  "platform": "${provider}",`,
    `  "apiBaseUrl": "${defaultApiBase[provider]}",`,
    `  "owner": "${ownerPlaceholder[provider]}",`,
    '  "repo": "dotmark-sync",',
    '  "branch": "main",',
    '  "remotePath": "dotmark",',
    '  "token": "<YOUR_TOKEN>",',
    '  "e2eePassphrase": "<OPTIONAL_E2EE_PASSPHRASE>"',
    '}',
    '```',
  ].join('\n');
}

function buildZhPrompt(provider: AiSetupSyncProvider): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider);
  const stepsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. 先询问我是否已有可用的 WebDAV 服务（如坚果云、Nextcloud、群晖/威联通 NAS、Alist），或是否需要用 Docker/Caddy 自建一个轻量 HTTPS WebDAV 服务。',
      '2. 一步步指导我获取正确的 WebDAV 服务器地址（`endpoint`，需为 `https://` 或局域网 `http://` 地址，不含查询参数或内嵌账号密码）、用户名（`username`），以及如何创建独立的应用专用密码而非主密码。',
      '3. 确认用于存放同步文件的远端目录（`remotePath`，推荐 `DotMark`；DotMark 会自动创建目录并写入 `dotmark-board-state.json` 与 `dotmark-bookmarks-state.json`）。',
      '4. 简要说明是否建议在 DotMark 内开启客户端 AES-256-GCM 端到端加密（E2EE）以及如何安全保管口令。',
    ],
    github: [
      '1. 一步步指导我在 GitHub 上创建一个**私有仓库**（推荐命名为 `dotmark-sync`，初始化默认分支 `main`）。',
      '2. 指导我生成一个细粒度个人访问令牌（Fine-grained Personal Access Token），权限**仅限该单个私有仓库**，且仅授予 `Contents: Read and write`（`Metadata: Read-only` 会自动附带）。',
      '3. 与我确认以下非敏感配置项：`platform`（固定为 `github`）、`apiBaseUrl`（默认为 `https://api.github.com`）、`owner`（GitHub 用户名或组织名）、`repo`、`branch`（如 `main`）和 `remotePath`（如 `dotmark`）。',
      '4. 简要提醒如何在 DotMark 设置中按需启用端到端加密（E2EE）并在多设备间使用同一加密口令。',
    ],
    gitea: [
      '1. 先确认我是否已有自建的 Gitea / Forgejo 实例；如果还没有，请提供简洁可靠的 Docker Compose 部署与 HTTPS 反向代理步骤。',
      '2. 一步步指导我创建一个**私有仓库**（如 `dotmark-sync`，默认分支 `main`）并生成具备 `repository` 读写权限的 Access Token。',
      '3. 核对关键配置项：`platform`（固定为 `gitea`）、`apiBaseUrl`（必须包含 `/api/v1` 后缀，例如 `https://git.example.com/api/v1`）、`owner`、`repo`、`branch` 与 `remotePath`（如 `dotmark`）。',
      '4. 简要说明开启客户端 E2EE 加密的注意事项。',
    ],
    gitlab: [
      '1. 一步步指导我在 GitLab.com 或自建 GitLab 上创建一个**私有项目**（如 `dotmark-sync`，默认分支 `main`）。',
      '2. 指导我生成一个 Project Access Token（或 Personal Access Token），务必勾选 `api` 权限范围（DotMark 使用 GitLab Repository Files REST API 读写状态文件，需要 `api` 范围）。',
      '3. 核对关键配置项：`platform`（固定为 `gitlab`）、`apiBaseUrl`（GitLab.com 为 `https://gitlab.com/api/v4`，自建请包含 `/api/v4`）、`owner`（用户名或群组命名空间）、`repo`、`branch` 与 `remotePath`（如 `dotmark`）。',
      '4. 简要说明开启客户端 E2EE 加密与多设备同步的注意事项。',
    ],
  };

  return [
    `请作为我的同步配置助手，帮助我为浏览器扩展 DotMark 配置 **${target}** 远端双向同步。`,
    '',
    '【背景说明】',
    '- DotMark 是本机优先的 Chrome / Edge 书签与项目看板扩展，仅同步 `dotmark-board-state.json` 与 `dotmark-bookmarks-state.json` 两个状态文件（可选本机 AES-256-GCM 端到端加密），永不上传阅读位置或 AI API Key。',
    '',
    '【请你按以下步骤引导我】',
    ...stepsByProvider[provider],
    '',
    '【安全红线（必须严格遵守）】',
    '- 严禁编造、猜测任何真实密码、访问令牌（Token）或 E2EE 加密口令，也不要让我把真实密码/令牌发到聊天中。',
    '- 输出 JSON 中的敏感字段必须保持显式占位符：`<YOUR_PASSWORD>` / `<YOUR_TOKEN>` / `<OPTIONAL_E2EE_PASSPHRASE>`，并提醒我在 DotMark 本机设置表单中手动粘贴真实凭据（凭据仅存于本机 IndexedDB）。',
    '',
    '【最终输出格式要求（供 DotMark 一键粘贴自动填入）】',
    `当你与我确认好配置参数后，请在回复末尾附上一个标签为 \`${DOTMARK_SYNC_CONFIG_FENCE}\` 的严格有效 JSON 代码块（不含注释和尾逗号），将已确认的非敏感字段替换为我的实际值，敏感字段保留占位符：`,
    '',
    template,
  ].join('\n');
}

function buildEnPrompt(provider: AiSetupSyncProvider): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider);
  const stepsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. Ask whether I already have a WebDAV service (Nextcloud, Jianguoyun, Synology/QNAP NAS, Alist) or want a lightweight self-hosted HTTPS WebDAV setup (e.g., Docker + Caddy).',
      '2. Guide me step-by-step to obtain the exact WebDAV server URL (`endpoint`, `https://` or LAN `http://`, with no query string or embedded credentials), `username`, and a dedicated App Password instead of my primary account password.',
      '3. Confirm the sync directory (`remotePath`, default `DotMark`; DotMark auto-creates it and stores `dotmark-board-state.json` and `dotmark-bookmarks-state.json`).',
      '4. Briefly explain optional client-side AES-256-GCM end-to-end encryption (E2EE) and keeping the passphrase consistent across devices.',
    ],
    github: [
      '1. Guide me step-by-step to create a **private** GitHub repository (e.g., `dotmark-sync`, initialized with a `main` branch).',
      '2. Guide me to create a **Fine-grained Personal Access Token** scoped ONLY to that single private repository with `Contents: Read and write` permission (`Metadata: Read-only` is included automatically).',
      '3. Confirm my non-secret values: `platform` (`github`), `apiBaseUrl` (`https://api.github.com`), `owner` (username or org), `repo`, `branch` (`main`), and `remotePath` (`dotmark`).',
      '4. Briefly note how optional client-side E2EE works in DotMark.',
    ],
    gitea: [
      '1. Ask whether I already run a Gitea / Forgejo instance; if not, provide a clean Docker Compose + HTTPS reverse-proxy setup guide.',
      '2. Guide me step-by-step to create a **private** repository (e.g., `dotmark-sync`, branch `main`) and generate an Access Token with `repository` write permission.',
      '3. Confirm my non-secret values: `platform` (`gitea`), `apiBaseUrl` (must end with `/api/v1`, e.g. `https://git.example.com/api/v1`), `owner`, `repo`, `branch`, and `remotePath` (`dotmark`).',
      '4. Briefly explain optional client-side E2EE passphrase usage.',
    ],
    gitlab: [
      '1. Guide me step-by-step to create a **private** project on GitLab.com or self-hosted GitLab (e.g., `dotmark-sync`, branch `main`).',
      '2. Guide me to generate a Project Access Token (or Personal Access Token) with the `api` scope (required by GitLab Repository Files REST API).',
      '3. Confirm my non-secret values: `platform` (`gitlab`), `apiBaseUrl` (`https://gitlab.com/api/v4` or self-hosted `/api/v4`), `owner` (username or group namespace), `repo`, `branch`, and `remotePath` (`dotmark`).',
      '4. Briefly explain optional client-side E2EE passphrase usage.',
    ],
  };

  return [
    `Help me set up **${target}** bidirectional remote sync for the DotMark browser extension.`,
    '',
    'Context:',
    '- DotMark is a local-first Chrome/Edge bookmark and project board extension. It syncs two isolated JSON state files (`dotmark-board-state.json` and `dotmark-bookmarks-state.json`), supports optional client-side AES-256-GCM E2EE, and never uploads reading positions or AI API keys.',
    '',
    'Please guide me step-by-step:',
    ...stepsByProvider[provider],
    '',
    'Strict security rules (mandatory):',
    '- NEVER fabricate or guess real passwords, access tokens, or E2EE passphrases, and NEVER ask me to paste real secrets into this chat.',
    '- Keep all secret fields as explicit placeholders (`<YOUR_PASSWORD>`, `<YOUR_TOKEN>`, `<OPTIONAL_E2EE_PASSPHRASE>`) and remind me to paste real credentials locally in DotMark Settings (stored only in local IndexedDB).',
    '',
    'Required final output format (for 1-click paste auto-fill in DotMark):',
    `At the end of your reply, include a single strictly valid JSON code block tagged \`${DOTMARK_SYNC_CONFIG_FENCE}\` (no comments, no trailing commas) with my confirmed non-secret fields filled in and secret fields left as placeholders:`,
    '',
    template,
  ].join('\n');
}

function buildJaPrompt(provider: AiSetupSyncProvider): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider);
  const stepsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. 既存の WebDAV サービス（Nextcloud、Synology/QNAP NAS、Alist 等）を使うか、Docker + Caddy 等で軽量な HTTPS WebDAV サーバーを構築するかを確認してください。',
      '2. 正しい WebDAV サーバー URL（`endpoint`：クエリ文字列や埋め込み認証情報を含まない `https://` または LAN `http://`）、ユーザー名（`username`）、およびメインパスワードではなく専用のアプリパスワードを作成する手順を案内してください。',
      '3. 同期用フォルダ（`remotePath`、既定は `DotMark`。DotMark が自動作成し `dotmark-board-state.json` と `dotmark-bookmarks-state.json` を保存します）を確認してください。',
      '4. 任意機能のクライアント側 AES-256-GCM エンドツーエンド暗号化（E2EE）とパスフレーズ管理の注意点を簡潔に案内してください。',
    ],
    github: [
      '1. GitHub で**非公開（Private）リポジトリ**（例：`dotmark-sync`、`main` ブランチで初期化）を作成する手順を案内してください。',
      '2. その単一リポジトリのみを対象とした Fine-grained Personal Access Token を作成し、`Contents: Read and write` 権限のみ付与する手順を案内してください。',
      '3. 非機密項目を確認してください：`platform`（`github`）、`apiBaseUrl`（`https://api.github.com`）、`owner`、`repo`、`branch`（`main`）、`remotePath`（`dotmark`）。',
      '4. クライアント側 E2EE を有効にする場合の注意点を簡潔に添えてください。',
    ],
    gitea: [
      '1. 既存の Gitea / Forgejo サーバーがあるか確認し、未構築であれば Docker Compose + HTTPS リバースプロキシの簡潔な導入手順を示してください。',
      '2. **非公開リポジトリ**（例：`dotmark-sync`、`main` ブランチ）を作成し、`repository` 書き込み権限を持つアクセストークンを発行する手順を案内してください。',
      '3. 非機密項目を確認してください：`platform`（`gitea`）、`apiBaseUrl`（末尾に `/api/v1` が必要、例：`https://git.example.com/api/v1`）、`owner`、`repo`、`branch`、`remotePath`（`dotmark`）。',
      '4. クライアント側 E2EE を有効にする場合の注意点を簡潔に添えてください。',
    ],
    gitlab: [
      '1. GitLab.com またはセルフホスト GitLab で**非公開プロジェクト**（例：`dotmark-sync`、`main` ブランチ）を作成する手順を案内してください。',
      '2. GitLab Repository Files REST API に必要な `api` スコープを持つ Project Access Token（または Personal Access Token）を発行する手順を案内してください。',
      '3. 非機密項目を確認してください：`platform`（`gitlab`）、`apiBaseUrl`（`https://gitlab.com/api/v4` またはセルフホストの `/api/v4`）、`owner`、`repo`、`branch`、`remotePath`（`dotmark`）。',
      '4. クライアント側 E2EE を有効にする場合の注意点を簡潔に添えてください。',
    ],
  };

  return [
    `ブラウザ拡張機能 DotMark の **${target}** 双方向リモート同期を設定するためのガイドをお願いします。`,
    '',
    '前提：',
    '- DotMark はローカル優先の Chrome / Edge 拡張機能です。同期するのは `dotmark-board-state.json` と `dotmark-bookmarks-state.json` のみ（任意のクライアント側 AES-256-GCM E2EE 対応）で、閲覧位置や AI API キーは一切アップロードされません。',
    '',
    'ステップごとの案内内容：',
    ...stepsByProvider[provider],
    '',
    '厳守すべきセキュリティルール：',
    '- 実際のパスワード・アクセストークン・E2EE パスフレーズを絶対に創作・推測しないでください。また、チャットに実際の認証情報を貼り付けるよう求めないでください。',
    '- 機密フィールドは必ず明示的なプレースホルダー（`<YOUR_PASSWORD>` / `<YOUR_TOKEN>` / `<OPTIONAL_E2EE_PASSPHRASE>`）のままにし、実際の認証情報は DotMark のローカル設定画面に直接入力するよう案内してください（認証情報はローカルの IndexedDB のみに保存されます）。',
    '',
    '最終出力形式（DotMark でワンクリック自動入力するため）：',
    `設定内容が確定したら、返信の最後に \`${DOTMARK_SYNC_CONFIG_FENCE}\` タグ付きの厳密な JSON コードブロック（コメント・末尾カンマなし）を 1 つ出力してください。確定済みの非機密項目のみ実値に置き換え、機密項目はプレースホルダーのままにしてください：`,
    '',
    template,
  ].join('\n');
}

function buildEsPrompt(provider: AiSetupSyncProvider): string {
  const target = PROVIDER_DISPLAY[provider];
  const template = buildConfigTemplateBlock(provider);
  const stepsByProvider: Record<AiSetupSyncProvider, string[]> = {
    webdav: [
      '1. Pregúntame si ya tengo un servicio WebDAV (Nextcloud, NAS Synology/QNAP, Alist, etc.) o si prefiero desplegar un servidor WebDAV HTTPS ligero (por ejemplo, con Docker y Caddy).',
      '2. Guíame paso a paso para obtener la URL exacta del servidor WebDAV (`endpoint`, `https://` o `http://` en LAN, sin parámetros de consulta ni credenciales incrustadas), el usuario (`username`) y una contraseña de aplicación dedicada en lugar de la contraseña principal.',
      '3. Confirma la carpeta remota (`remotePath`, por defecto `DotMark`; DotMark la crea automáticamente y guarda `dotmark-board-state.json` y `dotmark-bookmarks-state.json`).',
      '4. Explica brevemente el cifrado opcional de extremo a extremo AES-256-GCM (E2EE) y el uso de la misma frase secreta entre dispositivos.',
    ],
    github: [
      '1. Guíame paso a paso para crear un repositorio **privado** en GitHub (por ejemplo, `dotmark-sync`, inicializado con la rama `main`).',
      '2. Guíame para generar un Fine-grained Personal Access Token limitado SOLO a ese repositorio privado con el permiso `Contents: Read and write` (`Metadata: Read-only` se añade automáticamente).',
      '3. Confirma los campos no secretos: `platform` (`github`), `apiBaseUrl` (`https://api.github.com`), `owner`, `repo`, `branch` (`main`) y `remotePath` (`dotmark`).',
      '4. Recuerda brevemente el cifrado local opcional E2EE en DotMark.',
    ],
    gitea: [
      '1. Pregúntame si ya tengo una instancia de Gitea / Forgejo; si no, ofrece una guía concisa con Docker Compose y proxy inverso HTTPS.',
      '2. Guíame paso a paso para crear un repositorio **privado** (por ejemplo, `dotmark-sync`, rama `main`) y generar un token de acceso con permiso de escritura en `repository`.',
      '3. Confirma los campos no secretos: `platform` (`gitea`), `apiBaseUrl` (debe terminar en `/api/v1`, p. ej. `https://git.example.com/api/v1`), `owner`, `repo`, `branch` y `remotePath` (`dotmark`).',
      '4. Recuerda brevemente el cifrado local opcional E2EE en DotMark.',
    ],
    gitlab: [
      '1. Guíame paso a paso para crear un proyecto **privado** en GitLab.com o en un GitLab propio (por ejemplo, `dotmark-sync`, rama `main`).',
      '2. Guíame para crear un Project Access Token (o Personal Access Token) con el alcance `api` (requerido por la API REST de Repository Files de GitLab).',
      '3. Confirma los campos no secretos: `platform` (`gitlab`), `apiBaseUrl` (`https://gitlab.com/api/v4` o tu instancia con `/api/v4`), `owner`, `repo`, `branch` y `remotePath` (`dotmark`).',
      '4. Recuerda brevemente el cifrado local opcional E2EE en DotMark.',
    ],
  };

  return [
    `Ayúdame a configurar la sincronización remota bidireccional con **${target}** para la extensión de navegador DotMark.`,
    '',
    'Contexto:',
    '- DotMark es una extensión local-first para Chrome/Edge. Solo sincroniza dos archivos JSON aislados (`dotmark-board-state.json` y `dotmark-bookmarks-state.json`), admite cifrado local opcional AES-256-GCM (E2EE) y nunca sube posiciones de lectura ni claves API de IA.',
    '',
    'Guíame paso a paso:',
    ...stepsByProvider[provider],
    '',
    'Reglas estrictas de seguridad (obligatorias):',
    '- NUNCA inventes ni adivines contraseñas reales, tokens de acceso ni frases E2EE, y NUNCA me pidas pegar secretos reales en el chat.',
    '- Mantén todos los campos secretos como marcadores explícitos (`<YOUR_PASSWORD>`, `<YOUR_TOKEN>`, `<OPTIONAL_E2EE_PASSPHRASE>`) y recuérdame pegar las credenciales reales localmente en la configuración de DotMark (se guardan solo en IndexedDB local).',
    '',
    'Formato final requerido (para autorrellenar con un clic en DotMark):',
    `Al final de tu respuesta, incluye un único bloque JSON estrictamente válido con la etiqueta \`${DOTMARK_SYNC_CONFIG_FENCE}\` (sin comentarios ni comas sobrantes), rellenando mis campos no secretos confirmados y dejando los secretos como marcadores:`,
    '',
    template,
  ].join('\n');
}

export function buildRemoteSyncAiPrompt(provider: AiSetupSyncProvider, locale: Language): string {
  switch (locale) {
    case 'zh-CN':
      return buildZhPrompt(provider);
    case 'ja':
      return buildJaPrompt(provider);
    case 'es':
      return buildEsPrompt(provider);
    case 'en':
    default:
      return buildEnPrompt(provider);
  }
}

type CanonicalRawKey =
  | 'provider'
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
  プロバイダー: 'provider',
  proveedor: 'provider',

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
  サーバーurl: 'endpoint',
  urldelservidor: 'endpoint',

  username: 'username',
  user: 'username',
  account: 'username',
  login: 'username',
  用户名: 'username',
  账号: 'username',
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
  リモートフォルダ: 'remotePath',
  パス接頭辞: 'remotePath',
  carpetaremota: 'remotePath',
  prefijoderuta: 'remotePath',

  apibaseurl: 'apiBaseUrl',
  apibase: 'apiBaseUrl',
  apiurl: 'apiBaseUrl',
  baseurl: 'apiBaseUrl',
  api地址: 'apiBaseUrl',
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
  パーソナルアクセストークン: 'token',
  トークン: 'token',
  tokendeaccesopersonal: 'token',

  e2ee: 'e2eeEnabled',
  e2eeenabled: 'e2eeEnabled',
  encryption: 'e2eeEnabled',
  端到端加密: 'e2eeEnabled',
  端到端加密e2ee: 'e2eeEnabled',
  エンドツーエンド暗号化: 'e2eeEnabled',
  cifrado: 'e2eeEnabled',

  e2eepassphrase: 'e2eePassphrase',
  passphrase: 'e2eePassphrase',
  encryptionpassphrase: 'e2eePassphrase',
  加密口令: 'e2eePassphrase',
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

  return out.replace(/,\s*([}\]])/g, '$1');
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
  const fenceRegex = /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*([^\n`~]*)\n([\s\S]*?)\n[ \t]*\1[ \t]*(?=\n|$)/g;
  const taggedBlocks: Record<string, unknown>[] = [];
  const otherJsonBlocks: Record<string, unknown>[] = [];

  for (const match of rawText.matchAll(fenceRegex)) {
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

  const inlineCandidates = extractBalancedJsonObjects(rawText)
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

  // Localized placeholder phrases (zh-CN / ja / es)
  if (/^(?:你的|您的|请填写|填入|替换为|在此输入|可选).{0,24}(?:密码|令牌|口令|token|password|passphrase)$/i.test(trimmed)) {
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
  if (/^(?:你的|您的|请填写|替换为).{0,16}(?:用户名|账号|仓库名|所有者|地址|域名)$/.test(trimmed)) {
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
  if (['true', 'yes', 'on', '1', 'enabled', 'enable', '是', '开启', '有効', 'sí', 'si'].includes(cleaned)) {
    return true;
  }
  if (['false', 'no', 'off', '0', 'disabled', 'disable', '否', '关闭', '無効'].includes(cleaned)) {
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
  const rawPassphrase = readStringField(fields.e2eePassphrase);
  if (rawPassphrase) {
    if (isPlaceholderSecret(rawPassphrase)) {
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

    const rawRemotePath = readStringField(fields.remotePath);
    if (rawRemotePath) {
      if (isPlaceholderNonSecret(rawRemotePath)) {
        warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'remoteDir' });
      } else {
        const normalizedDir = normalizeRemotePathSegment(rawRemotePath);
        if (normalizedDir) {
          webdav.remoteDir = normalizedDir;
          filledFields.push('remoteDir');
        }
      }
    }

    const rawPassword = readStringField(fields.password);
    if (rawPassword) {
      if (isPlaceholderSecret(rawPassword)) {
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

  const rawPathPrefix = readStringField(fields.remotePath);
  if (rawPathPrefix) {
    if (isPlaceholderNonSecret(rawPathPrefix)) {
      warnings.push({ code: 'PLACEHOLDER_VALUE_IGNORED', field: 'pathPrefix' });
    } else {
      const normalizedPrefix = normalizeRemotePathSegment(rawPathPrefix);
      if (normalizedPrefix) {
        git.pathPrefix = normalizedPrefix;
        filledFields.push('pathPrefix');
      }
    }
  }

  const rawToken = readStringField(fields.token);
  if (rawToken) {
    if (isPlaceholderSecret(rawToken)) {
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
    git,
    filledFields,
    missingFields,
    requiredSecrets,
    strippedSecretFields,
    warnings,
  };
}
