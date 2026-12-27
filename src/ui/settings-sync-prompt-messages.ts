import type { Language } from '../core/db/types';
import type { AiSetupSyncProvider, AiSyncFieldKey } from '../core/sync/ai-setup-prompt';
import type { RemoteProviderKind } from '../core/sync/remote-types';

export interface SettingsSyncPromptMessages {
  title: string;
  description: (providerLabel: string) => string;
  copyPromptButton: string;
  copiedPromptButton: string;
  pasteToggleButton: string;
  hidePasteButton: string;
  copyConfigButton: string;
  copiedConfigButton: string;
  copyConfigDisabledHint: string;
  copyConfigModalVerifyTitle: string;
  copyConfigModalVerifyDesc: (providerLabel: string) => string;
  copyConfigModalSetupTitle: string;
  copyConfigModalSetupDesc: (providerLabel: string) => string;
  copyConfigSecurityWarning: string;
  copyConfigSubmitVerify: string;
  copyConfigSubmitSetup: string;
  copyConfigCopying: string;
  copiedConfigFeedback: (providerLabel: string) => string;
  copyConfigFallbackFeedback: string;
  copyConfigFallbackLabel: string;
  copyConfigErrorNotConfigured: string;
  pasteLabel: string;
  pastePlaceholder: string;
  applyButton: string;
  clearButton: string;
  copiedFeedback: (providerLabel: string) => string;
  copyFallbackFeedback: string;
  copyFallbackLabel: string;
  providerLabels: Record<AiSetupSyncProvider, string>;
  tabLabels: Record<RemoteProviderKind, string>;
  fieldLabels: Record<AiSyncFieldKey, string>;
  filledSummary: (
    filledLabels: string[],
    pendingSecretLabels: string[],
    missingFieldLabels: string[],
    invalidUrlLabels: string[],
  ) => string;
  errorEmptyInput: string;
  errorNoConfigFound: string;
  errorNoValidFields: string;
  errorProviderMismatch: (expectedTabLabel: string) => string;
  errorInvalidUrlOnly: (invalidUrlLabels: string[]) => string;
}

const en: SettingsSyncPromptMessages = {
  title: 'AI Setup Helper',
  description: providerLabel =>
    `Copy a one-shot ${providerLabel} prompt so AI sets up your repo/server and outputs the ready-to-paste config block directly.`,
  copyPromptButton: 'Copy AI setup prompt',
  copiedPromptButton: 'Prompt copied',
  pasteToggleButton: 'Paste config',
  hidePasteButton: 'Hide',
  copyConfigButton: 'Copy sync config',
  copiedConfigButton: 'Config copied',
  copyConfigDisabledHint: 'Fill in or save your connection details and credentials before copying.',
  copyConfigModalVerifyTitle: 'Verify privacy password to copy config',
  copyConfigModalVerifyDesc: providerLabel =>
    `Copy a ready-to-paste ${providerLabel} dotmark-sync-config block (including credentials) to reuse in another browser. Enter your privacy password to continue.`,
  copyConfigModalSetupTitle: 'Set privacy password & copy config',
  copyConfigModalSetupDesc: providerLabel =>
    `Privacy lock is not enabled yet. Set a local privacy password (at least 4 characters) to enable protection and copy your ${providerLabel} dotmark-sync-config block.`,
  copyConfigSecurityWarning:
    'Security note: This config contains live credentials (Token/password and E2EE passphrase). Only paste it into DotMark on your own browser—never share it in chats.',
  copyConfigSubmitVerify: 'Verify & copy',
  copyConfigSubmitSetup: 'Enable & copy',
  copyConfigCopying: 'Verifying…',
  copiedConfigFeedback: providerLabel =>
    `Copied ${providerLabel} dotmark-sync-config (with credentials). Open DotMark in another browser and use "Paste config" to auto-fill. Never share it in chats.`,
  copyConfigFallbackFeedback:
    'Clipboard write was blocked. Select and copy the config block below manually; it clears when closed.',
  copyConfigFallbackLabel: 'dotmark-sync-config block (contains credentials — copy manually)',
  copyConfigErrorNotConfigured:
    'Sync configuration is incomplete (missing URL, repository, or credentials). Complete it before copying.',
  pasteLabel: 'Paste AI response or dotmark-sync-config JSON',
  pastePlaceholder: 'Paste the AI reply containing ```dotmark-sync-config { ... } ``` or key: value lines…',
  applyButton: 'Auto-fill form',
  clearButton: 'Clear',
  copiedFeedback: providerLabel =>
    `Copied ${providerLabel} setup prompt. Send it to any AI, then paste its reply here to auto-fill.`,
  copyFallbackFeedback: 'Clipboard write was blocked. Select and copy the prompt below manually.',
  copyFallbackLabel: 'Setup prompt (manual copy)',
  providerLabels: {
    webdav: 'WebDAV',
    github: 'GitHub',
    gitea: 'Gitea · Forgejo',
    gitlab: 'GitLab',
  },
  tabLabels: {
    webdav: 'WebDAV',
    git: 'Git',
  },
  fieldLabels: {
    endpoint: 'Server URL',
    username: 'Username',
    remoteDir: 'Remote folder',
    password: 'Password / App password',
    provider: 'Platform',
    apiBaseUrl: 'API Base URL',
    owner: 'Owner / Namespace',
    repo: 'Repository',
    branch: 'Branch',
    pathPrefix: 'Path prefix',
    token: 'Personal Access Token',
    e2eeEnabled: 'End-to-end encryption',
    e2eePassphrase: 'Encryption passphrase',
  },
  filledSummary: (filledLabels, pendingSecretLabels, missingFieldLabels, invalidUrlLabels) => {
    const parts: string[] = [`Filled: ${filledLabels.join(', ')} (not saved yet).`];
    if (pendingSecretLabels.length > 0) {
      parts.push(`Enter locally: ${pendingSecretLabels.join(', ')} (placeholders skipped).`);
    }
    if (missingFieldLabels.length > 0) {
      parts.push(`Still needed: ${missingFieldLabels.join(', ')}.`);
    }
    if (invalidUrlLabels.length > 0) {
      parts.push(`Skipped invalid URL: ${invalidUrlLabels.join(', ')}.`);
    }
    return parts.join(' ');
  },
  errorEmptyInput: 'Paste an AI response first.',
  errorNoConfigFound: 'No DotMark sync config found. Include a dotmark-sync-config JSON block or field lines.',
  errorNoValidFields: 'Config detected, but no valid fields could be filled (placeholders and invalid URLs were skipped).',
  errorProviderMismatch: expectedTabLabel =>
    `Pasted config is for a different sync provider. Switch to the matching tab or paste a ${expectedTabLabel} config.`,
  errorInvalidUrlOnly: invalidUrlLabels =>
    `Skipped invalid URL (${invalidUrlLabels.join(', ')}). Use a valid http(s) URL without embedded credentials.`,
};

const zhCN: SettingsSyncPromptMessages = {
  title: 'AI 配置助手',
  description: providerLabel =>
    `一键复制 ${providerLabel} 自动配置提示词发给 AI（自动代办建库并直接输出配置块），再粘贴回这里自动填入表单。`,
  copyPromptButton: '复制 AI 配置提示词',
  copiedPromptButton: '已复制提示词',
  pasteToggleButton: '粘贴配置',
  hidePasteButton: '收起',
  copyConfigButton: '复制同步配置',
  copiedConfigButton: '已复制配置',
  copyConfigDisabledHint: '请先填写或保存连接信息与凭据后再复制配置。',
  copyConfigModalVerifyTitle: '验证隐私密码以复制配置',
  copyConfigModalVerifyDesc: providerLabel =>
    `即将复制包含凭据的 ${providerLabel} dotmark-sync-config 配置块，用于粘贴到其他浏览器快速复用。请输入隐私模式密码确认。`,
  copyConfigModalSetupTitle: '设置隐私密码并复制配置',
  copyConfigModalSetupDesc: providerLabel =>
    `当前尚未启用隐私锁。请先设置本机隐私密码（至少 4 位），启用后将立即复制含凭据的 ${providerLabel} dotmark-sync-config 配置块。`,
  copyConfigSecurityWarning:
    '安全提示：复制的配置包含明文凭据（Token / 密码与 E2EE 口令），仅限粘贴到你自己的其他浏览器 DotMark 中，切勿分享或发到聊天。',
  copyConfigSubmitVerify: '验证并复制',
  copyConfigSubmitSetup: '启用隐私锁并复制',
  copyConfigCopying: '正在验证…',
  copiedConfigFeedback: providerLabel =>
    `已复制 ${providerLabel} dotmark-sync-config 配置块（含凭据）。在新浏览器打开 DotMark 对应同步标签页，点击「粘贴配置」即可一键填入；切勿发到聊天。`,
  copyConfigFallbackFeedback:
    '无法自动写入剪贴板，请手动全选复制下方配置块，关闭弹窗后将自动清除显示。',
  copyConfigFallbackLabel: 'dotmark-sync-config 配置块（含凭据，请手动复制）',
  copyConfigErrorNotConfigured:
    '当前同步配置不完整（缺少地址、仓库或凭据），请补全后再复制。',
  pasteLabel: '粘贴 AI 回复或 dotmark-sync-config 配置块',
  pastePlaceholder: '粘贴包含 ```dotmark-sync-config { ... } ``` 或字段键值对的 AI 回复…',
  applyButton: '识别并填入表单',
  clearButton: '清空',
  copiedFeedback: providerLabel =>
    `已复制 ${providerLabel} 配置提示词。粘贴给任意 AI 获取配置后，回到这里点击「粘贴配置」自动填入。`,
  copyFallbackFeedback: '无法自动写入剪贴板，请手动全选复制下方提示词。',
  copyFallbackLabel: '配置提示词（手动复制）',
  providerLabels: {
    webdav: 'WebDAV',
    github: 'GitHub',
    gitea: 'Gitea · Forgejo',
    gitlab: 'GitLab',
  },
  tabLabels: {
    webdav: 'WebDAV',
    git: 'Git',
  },
  fieldLabels: {
    endpoint: '服务器地址',
    username: '用户名',
    remoteDir: '远端目录',
    password: '密码 / 应用密码',
    provider: '平台',
    apiBaseUrl: 'API 地址',
    owner: '所有者 / 命名空间',
    repo: '仓库名',
    branch: '分支',
    pathPrefix: '路径前缀',
    token: '访问令牌（PAT）',
    e2eeEnabled: '端到端加密（E2EE）',
    e2eePassphrase: '加密口令',
  },
  filledSummary: (filledLabels, pendingSecretLabels, missingFieldLabels, invalidUrlLabels) => {
    const parts: string[] = [`已自动填入：${filledLabels.join('、')}（尚未保存）。`];
    if (pendingSecretLabels.length > 0) {
      parts.push(`请在本机手动填写：${pendingSecretLabels.join('、')}（已自动过滤占位符）。`);
    }
    if (missingFieldLabels.length > 0) {
      parts.push(`仍需补充：${missingFieldLabels.join('、')}。`);
    }
    if (invalidUrlLabels.length > 0) {
      parts.push(`已跳过无效网址：${invalidUrlLabels.join('、')}。`);
    }
    return parts.join('');
  },
  errorEmptyInput: '请先粘贴 AI 返回的配置内容。',
  errorNoConfigFound: '未识别到 DotMark 同步配置，请确认包含 dotmark-sync-config JSON 或字段键值对。',
  errorNoValidFields: '识别到配置块，但没有可填入的有效字段（占位符与无效网址已自动跳过）。',
  errorProviderMismatch: expectedTabLabel =>
    `粘贴的配置与当前标签页不匹配，请切换至对应同步标签页或粘贴 ${expectedTabLabel} 配置。`,
  errorInvalidUrlOnly: invalidUrlLabels =>
    `已跳过无效网址（${invalidUrlLabels.join('、')}），请使用不含内嵌凭据的有效 http(s) 地址。`,
};

const zhTW: SettingsSyncPromptMessages = {
  title: 'AI 設定助手',
  description: providerLabel =>
    `一鍵複製 ${providerLabel} 自動設定提示詞發給 AI（自動代辦建庫並直接輸出設定區塊），再貼回這裡自動填入表單。`,
  copyPromptButton: '複製 AI 設定提示詞',
  copiedPromptButton: '已複製提示詞',
  pasteToggleButton: '貼上設定',
  hidePasteButton: '收合',
  copyConfigButton: '複製同步設定',
  copiedConfigButton: '已複製設定',
  copyConfigDisabledHint: '請先填寫或儲存連線資訊與憑證後再複製設定。',
  copyConfigModalVerifyTitle: '驗證隱私密碼以複製設定',
  copyConfigModalVerifyDesc: providerLabel =>
    `即將複製包含憑證的 ${providerLabel} dotmark-sync-config 設定區塊，用於貼到其他瀏覽器快速沿用。請輸入隱私模式密碼確認。`,
  copyConfigModalSetupTitle: '設定隱私密碼並複製設定',
  copyConfigModalSetupDesc: providerLabel =>
    `目前尚未啟用隱私鎖。請先設定本機隱私密碼（至少 4 位），啟用後將立即複製含憑證的 ${providerLabel} dotmark-sync-config 設定區塊。`,
  copyConfigSecurityWarning:
    '安全提示：複製的設定包含明文憑證（Token／密碼與 E2EE 密語），僅限貼到你自己的其他瀏覽器 DotMark 中，切勿分享或發到聊天室。',
  copyConfigSubmitVerify: '驗證並複製',
  copyConfigSubmitSetup: '啟用隱私鎖並複製',
  copyConfigCopying: '正在驗證…',
  copiedConfigFeedback: providerLabel =>
    `已複製 ${providerLabel} dotmark-sync-config 設定區塊（含憑證）。在新瀏覽器開啟 DotMark 對應同步分頁，點擊「貼上設定」即可一鍵填入；切勿發到聊天室。`,
  copyConfigFallbackFeedback:
    '無法自動寫入剪貼簿，請手動全選複製下方設定區塊，關閉視窗後將自動清除顯示。',
  copyConfigFallbackLabel: 'dotmark-sync-config 設定區塊（含憑證，請手動複製）',
  copyConfigErrorNotConfigured:
    '目前同步設定不完整（缺少網址、儲存庫或憑證），請補齊後再複製。',
  pasteLabel: '貼上 AI 回覆或 dotmark-sync-config 設定區塊',
  pastePlaceholder: '貼上包含 ```dotmark-sync-config { ... } ``` 或欄位鍵值對的 AI 回覆…',
  applyButton: '辨識並填入表單',
  clearButton: '清除',
  copiedFeedback: providerLabel =>
    `已複製 ${providerLabel} 設定提示詞。貼給任意 AI 取得設定後，回到這裡點擊「貼上設定」自動填入。`,
  copyFallbackFeedback: '無法自動寫入剪貼簿，請手動全選複製下方提示詞。',
  copyFallbackLabel: '設定提示詞（手動複製）',
  providerLabels: {
    webdav: 'WebDAV',
    github: 'GitHub',
    gitea: 'Gitea · Forgejo',
    gitlab: 'GitLab',
  },
  tabLabels: {
    webdav: 'WebDAV',
    git: 'Git',
  },
  fieldLabels: {
    endpoint: '伺服器網址',
    username: '使用者名稱',
    remoteDir: '遠端目錄',
    password: '密碼 / 應用程式密碼',
    provider: '平台',
    apiBaseUrl: 'API 網址',
    owner: '擁有者 / 命名空間',
    repo: '儲存庫名稱',
    branch: '分支',
    pathPrefix: '路徑前綴',
    token: '存取權杖（PAT）',
    e2eeEnabled: '端對端加密（E2EE）',
    e2eePassphrase: '加密密語',
  },
  filledSummary: (filledLabels, pendingSecretLabels, missingFieldLabels, invalidUrlLabels) => {
    const parts: string[] = [`已自動填入：${filledLabels.join('、')}（尚未儲存）。`];
    if (pendingSecretLabels.length > 0) {
      parts.push(`請在本機手動填寫：${pendingSecretLabels.join('、')}（已自動過濾預留位置）。`);
    }
    if (missingFieldLabels.length > 0) {
      parts.push(`仍須補充：${missingFieldLabels.join('、')}。`);
    }
    if (invalidUrlLabels.length > 0) {
      parts.push(`已略過無效網址：${invalidUrlLabels.join('、')}。`);
    }
    return parts.join('');
  },
  errorEmptyInput: '請先貼上 AI 回傳的設定內容。',
  errorNoConfigFound: '未辨識到 DotMark 同步設定，請確認包含 dotmark-sync-config JSON 或欄位鍵值對。',
  errorNoValidFields: '辨識到設定區塊，但沒有可填入的有效欄位（預留位置與無效網址已自動略過）。',
  errorProviderMismatch: expectedTabLabel =>
    `貼上的設定與目前分頁不符，請切換至對應同步分頁或貼上 ${expectedTabLabel} 設定。`,
  errorInvalidUrlOnly: invalidUrlLabels =>
    `已略過無效網址（${invalidUrlLabels.join('、')}），請使用不含內嵌憑證的有效 http(s) 網址。`,
};

const ja: SettingsSyncPromptMessages = {
  title: 'AI セットアップ支援',
  description: providerLabel =>
    `${providerLabel} 向けの一括設定プロンプトを AI に送ると自動で準備と設定ブロック出力まで完結し、ここに貼るだけで入力できます。`,
  copyPromptButton: 'AI 設定プロンプトをコピー',
  copiedPromptButton: 'コピー済み',
  pasteToggleButton: '設定を貼り付け',
  hidePasteButton: '閉じる',
  copyConfigButton: '同期設定をコピー',
  copiedConfigButton: '設定をコピー済み',
  copyConfigDisabledHint: '接続情報と認証情報を入力または保存してからコピーしてください。',
  copyConfigModalVerifyTitle: 'プライバシーパスワードを確認してコピー',
  copyConfigModalVerifyDesc: providerLabel =>
    `別ブラウザへ貼り付けて再利用できる認証情報付き ${providerLabel} dotmark-sync-config をコピーします。続行するにはプライバシーパスワードを入力してください。`,
  copyConfigModalSetupTitle: 'プライバシーパスワードを設定してコピー',
  copyConfigModalSetupDesc: providerLabel =>
    `プライバシーロックが未設定です。ローカルのプライバシーパスワード（4 文字以上）を設定するとロックが有効になり、${providerLabel} dotmark-sync-config をコピーします。`,
  copyConfigSecurityWarning:
    'セキュリティ注意：この設定には認証情報（トークン／パスワード・E2EE パスフレーズ）が平文で含まれます。ご自身の別ブラウザの DotMark にのみ貼り付け、チャット等で共有しないでください。',
  copyConfigSubmitVerify: '確認してコピー',
  copyConfigSubmitSetup: '有効化してコピー',
  copyConfigCopying: '確認中…',
  copiedConfigFeedback: providerLabel =>
    `${providerLabel} の dotmark-sync-config（認証情報付き）をコピーしました。別ブラウザの DotMark で「設定を貼り付け」から自動入力できます。チャット等で共有しないでください。`,
  copyConfigFallbackFeedback:
    'クリップボードへの自動書き込みがブロックされました。下の設定ブロックを手動でコピーしてください（閉じると消去されます）。',
  copyConfigFallbackLabel: 'dotmark-sync-config ブロック（認証情報を含む・手動コピー）',
  copyConfigErrorNotConfigured:
    '同期設定が不完全です（URL・リポジトリ・認証情報のいずれかが不足しています）。入力後に再試行してください。',
  pasteLabel: 'AI の返信または dotmark-sync-config JSON を貼り付け',
  pastePlaceholder: '```dotmark-sync-config { ... } ``` またはキーと値の行を含む AI の返信を貼り付け…',
  applyButton: 'フォームに自動入力',
  clearButton: 'クリア',
  copiedFeedback: providerLabel =>
    `${providerLabel} 設定プロンプトをコピーしました。任意の AI に送信し、返信をここに貼り付けてください。`,
  copyFallbackFeedback: 'クリップボードへの自動コピーがブロックされました。下のプロンプトを手動でコピーしてください。',
  copyFallbackLabel: '設定プロンプト（手動コピー用）',
  providerLabels: {
    webdav: 'WebDAV',
    github: 'GitHub',
    gitea: 'Gitea · Forgejo',
    gitlab: 'GitLab',
  },
  tabLabels: {
    webdav: 'WebDAV',
    git: 'Git',
  },
  fieldLabels: {
    endpoint: 'サーバー URL',
    username: 'ユーザー名',
    remoteDir: 'リモートフォルダ',
    password: 'パスワード / アプリパスワード',
    provider: 'プラットフォーム',
    apiBaseUrl: 'API ベース URL',
    owner: 'オーナー / 名前空間',
    repo: 'リポジトリ',
    branch: 'ブランチ',
    pathPrefix: 'パス接頭辞',
    token: 'パーソナルアクセストークン',
    e2eeEnabled: 'エンドツーエンド暗号化',
    e2eePassphrase: '暗号化パスフレーズ',
  },
  filledSummary: (filledLabels, pendingSecretLabels, missingFieldLabels, invalidUrlLabels) => {
    const parts: string[] = [`自動入力しました：${filledLabels.join('、')}（未保存）。`];
    if (pendingSecretLabels.length > 0) {
      parts.push(`ローカルで入力が必要：${pendingSecretLabels.join('、')}（プレースホルダー除外済み）。`);
    }
    if (missingFieldLabels.length > 0) {
      parts.push(`未入力項目：${missingFieldLabels.join('、')}。`);
    }
    if (invalidUrlLabels.length > 0) {
      parts.push(`無効な URL をスキップ：${invalidUrlLabels.join('、')}。`);
    }
    return parts.join('');
  },
  errorEmptyInput: '先に AI の返信内容を貼り付けてください。',
  errorNoConfigFound: 'DotMark 同期設定を検出できませんでした。dotmark-sync-config JSON または項目行を含めてください。',
  errorNoValidFields: '設定ブロックを検出しましたが、有効な項目がありませんでした（プレースホルダーと無効な URL は除外）。',
  errorProviderMismatch: expectedTabLabel =>
    `貼り付けた設定は別の同期方式用です。対応タブに切り替えるか ${expectedTabLabel} の設定を貼り付けてください。`,
  errorInvalidUrlOnly: invalidUrlLabels =>
    `無効な URL（${invalidUrlLabels.join('、')}）をスキップしました。認証情報を含まない有効な http(s) URL を指定してください。`,
};

const es: SettingsSyncPromptMessages = {
  title: 'Asistente de configuración con IA',
  description: providerLabel =>
    `Copia un prompt de un solo paso para ${providerLabel}: la IA prepara el repositorio/servidor y devuelve el bloque listo para pegar.`,
  copyPromptButton: 'Copiar prompt de IA',
  copiedPromptButton: 'Prompt copiado',
  pasteToggleButton: 'Pegar configuración',
  hidePasteButton: 'Ocultar',
  copyConfigButton: 'Copiar config. de sync',
  copiedConfigButton: 'Config. copiada',
  copyConfigDisabledHint: 'Completa o guarda la conexión y credenciales antes de copiar.',
  copyConfigModalVerifyTitle: 'Verifica la contraseña de privacidad',
  copyConfigModalVerifyDesc: providerLabel =>
    `Vas a copiar un bloque ${providerLabel} dotmark-sync-config con credenciales para reutilizarlo en otro navegador. Introduce tu contraseña de privacidad para continuar.`,
  copyConfigModalSetupTitle: 'Configurar contraseña de privacidad y copiar',
  copyConfigModalSetupDesc: providerLabel =>
    `El bloqueo de privacidad aún no está activado. Crea una contraseña local (mínimo 4 caracteres) para activarlo y copiar tu bloque ${providerLabel} dotmark-sync-config.`,
  copyConfigSecurityWarning:
    'Aviso de seguridad: Esta configuración incluye credenciales activas (Token/contraseña y frase E2EE). Pégala solo en DotMark de tu otro navegador y nunca la compartas en chats.',
  copyConfigSubmitVerify: 'Verificar y copiar',
  copyConfigSubmitSetup: 'Activar y copiar',
  copyConfigCopying: 'Verificando…',
  copiedConfigFeedback: providerLabel =>
    `Bloque ${providerLabel} dotmark-sync-config copiado (con credenciales). Abre DotMark en tu otro navegador y usa «Pegar configuración» para rellenarlo. Nunca lo compartas en chats.`,
  copyConfigFallbackFeedback:
    'El acceso al portapapeles fue bloqueado. Selecciona y copia manualmente el bloque inferior; se borrará al cerrar.',
  copyConfigFallbackLabel: 'Bloque dotmark-sync-config (incluye credenciales — copia manual)',
  copyConfigErrorNotConfigured:
    'La configuración de sincronización está incompleta (falta URL, repositorio o credenciales). Complétala antes de copiar.',
  pasteLabel: 'Pega la respuesta de la IA o el JSON dotmark-sync-config',
  pastePlaceholder: 'Pega la respuesta de la IA con ```dotmark-sync-config { ... } ``` o líneas clave: valor…',
  applyButton: 'Rellenar formulario',
  clearButton: 'Limpiar',
  copiedFeedback: providerLabel =>
    `Prompt de ${providerLabel} copiado. Envíalo a cualquier IA y pega aquí su respuesta para rellenar el formulario.`,
  copyFallbackFeedback: 'No se pudo escribir en el portapapeles. Selecciona y copia el prompt manualmente.',
  copyFallbackLabel: 'Prompt de configuración (copia manual)',
  providerLabels: {
    webdav: 'WebDAV',
    github: 'GitHub',
    gitea: 'Gitea · Forgejo',
    gitlab: 'GitLab',
  },
  tabLabels: {
    webdav: 'WebDAV',
    git: 'Git',
  },
  fieldLabels: {
    endpoint: 'URL del servidor',
    username: 'Usuario',
    remoteDir: 'Carpeta remota',
    password: 'Contraseña / Clave de aplicación',
    provider: 'Plataforma',
    apiBaseUrl: 'URL base de API',
    owner: 'Propietario / Espacio',
    repo: 'Repositorio',
    branch: 'Rama',
    pathPrefix: 'Prefijo de ruta',
    token: 'Token de acceso personal',
    e2eeEnabled: 'Cifrado de extremo a extremo',
    e2eePassphrase: 'Frase de cifrado',
  },
  filledSummary: (filledLabels, pendingSecretLabels, missingFieldLabels, invalidUrlLabels) => {
    const parts: string[] = [`Rellenado: ${filledLabels.join(', ')} (sin guardar todavía).`];
    if (pendingSecretLabels.length > 0) {
      parts.push(`Introduce localmente: ${pendingSecretLabels.join(', ')} (marcadores omitidos).`);
    }
    if (missingFieldLabels.length > 0) {
      parts.push(`Falta completar: ${missingFieldLabels.join(', ')}.`);
    }
    if (invalidUrlLabels.length > 0) {
      parts.push(`URL no válida omitida: ${invalidUrlLabels.join(', ')}.`);
    }
    return parts.join(' ');
  },
  errorEmptyInput: 'Pega primero la respuesta de la IA.',
  errorNoConfigFound: 'No se encontró ninguna configuración de DotMark. Incluye un bloque JSON dotmark-sync-config o líneas de campos.',
  errorNoValidFields: 'Se detectó un bloque de configuración, pero sin campos válidos (se omitieron marcadores y URLs inválidas).',
  errorProviderMismatch: expectedTabLabel =>
    `La configuración pegada corresponde a otro proveedor. Cambia a la pestaña correcta o pega una configuración de ${expectedTabLabel}.`,
  errorInvalidUrlOnly: invalidUrlLabels =>
    `Se omitió una URL no válida (${invalidUrlLabels.join(', ')}). Usa una URL http(s) válida sin credenciales incrustadas.`,
};

export const settingsSyncPromptMessages: Record<Language, SettingsSyncPromptMessages> = {
  en,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  ja,
  es,
};
