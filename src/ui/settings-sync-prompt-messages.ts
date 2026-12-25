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
    `Copy a tailored ${providerLabel} setup prompt for ChatGPT, Claude, Gemini, or Codex, then paste the reply to auto-fill non-secret fields.`,
  copyPromptButton: 'Copy AI setup prompt',
  copiedPromptButton: 'Prompt copied',
  pasteToggleButton: 'Paste AI output',
  hidePasteButton: 'Hide',
  pasteLabel: 'Paste AI response (full reply or dotmark-sync-config JSON)',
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
    `一键复制 ${providerLabel} 配置提示词发给 ChatGPT / Claude / Gemini / Codex，再把回复粘贴到这里自动填入表单。`,
  copyPromptButton: '复制 AI 配置提示词',
  copiedPromptButton: '已复制提示词',
  pasteToggleButton: '粘贴 AI 输出',
  hidePasteButton: '收起',
  pasteLabel: '粘贴 AI 返回的内容（支持完整回复或 dotmark-sync-config JSON）',
  pastePlaceholder: '粘贴包含 ```dotmark-sync-config { ... } ``` 或字段键值对的 AI 回复…',
  applyButton: '识别并填入表单',
  clearButton: '清空',
  copiedFeedback: providerLabel =>
    `已复制 ${providerLabel} 配置提示词。粘贴给任意 AI 获取配置后，回到这里点击「粘贴 AI 输出」自动填入。`,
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

const ja: SettingsSyncPromptMessages = {
  title: 'AI セットアップ支援',
  description: providerLabel =>
    `${providerLabel} 向けの設定プロンプトを ChatGPT・Claude・Gemini・Codex に貼り付け、返信をここに貼るとフォームを自動入力できます。`,
  copyPromptButton: 'AI 設定プロンプトをコピー',
  copiedPromptButton: 'コピー済み',
  pasteToggleButton: 'AI の出力を貼り付け',
  hidePasteButton: '閉じる',
  pasteLabel: 'AI の返信を貼り付け（全文または dotmark-sync-config JSON）',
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
    `Copia un prompt para configurar ${providerLabel} en ChatGPT, Claude, Gemini o Codex y pega su respuesta para rellenar los campos no secretos.`,
  copyPromptButton: 'Copiar prompt de IA',
  copiedPromptButton: 'Prompt copiado',
  pasteToggleButton: 'Pegar respuesta de IA',
  hidePasteButton: 'Ocultar',
  pasteLabel: 'Pega la respuesta de la IA (texto completo o JSON dotmark-sync-config)',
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
  ja,
  es,
};
