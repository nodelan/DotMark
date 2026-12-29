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
  // Quick Connect (GitHub OAuth Device Flow + 1-step Token Bootstrap)
  statusReady: string;
  githubQuickConnectButton: string;
  githubReconnectButton: string;
  githubUseTokenAlt: string;
  githubDeviceFlowStarting: string;
  githubDeviceFlowTitle: string;
  githubDeviceFlowHint: string;
  githubDeviceFlowCopyCode: string;
  githubDeviceFlowCopiedCode: string;
  githubDeviceFlowOpenPage: string;
  githubDeviceFlowWaiting: string;
  githubDeviceFlowBootstrapping: string;
  githubDeviceFlowCancel: string;
  githubDeviceFlowExpired: string;
  githubDeviceFlowDenied: string;
  githubDeviceFlowDisabled: string;
  githubDeviceFlowInvalidClientId: string;
  githubDeviceFlowError: (detail?: string) => string;
  githubClientIdTitle: string;
  githubClientIdDesc: string;
  githubClientIdCreateLink: string;
  githubClientIdPlaceholder: string;
  githubClientIdSaveContinue: string;
  githubClientIdRequired: string;
  githubUseTokenSwitch: string;
  githubHideTokenSwitch: string;
  tokenQuickLabel: string;
  tokenQuickPlaceholder: (platformLabel: string) => string;
  tokenQuickServerPlaceholder: string;
  tokenQuickBootstrapButton: string;
  tokenQuickBootstrapping: string;
  tokenQuickRequired: string;
  tokenQuickServerRequired: string;
  gitBootstrapRecoveredWithData: (repoSlug: string) => string;
  gitBootstrapRecoveredEmpty: (repoSlug: string) => string;
  gitBootstrapCreated: (repoSlug: string) => string;
  gitBootstrapPermissionDenied: (owner?: string) => string;
  gitBootstrapRateLimited: string;
  // Recovery Profile File (.dotmark-sync.json)
  importProfileButton: string;
  exportProfileButton: string;
  exportProfileDisabledHint: string;
  postConnectRecoveryTip: string;
  profileExportModalTitle: string;
  profileExportModalDesc: (label: string) => string;
  profileExportModeEncryptedTitle: string;
  profileExportModeEncryptedDesc: string;
  profileExportModePlainTitle: string;
  profileExportModePlainDesc: string;
  profileExportPasswordLabel: string;
  profileExportPasswordPlaceholder: string;
  profileExportConfirmLabel: string;
  profileExportConfirmPlaceholder: string;
  profileExportPlainWarning: string;
  profileExportErrorTooShort: string;
  profileExportErrorMismatch: string;
  profileExportSubmit: string;
  profileExporting: string;
  profileExportSuccess: (filename: string, encrypted: boolean) => string;
  profileUnlockModalTitle: string;
  profileUnlockModalDesc: string;
  profileUnlockPasswordLabel: string;
  profileUnlockPasswordPlaceholder: string;
  profileUnlockSubmit: string;
  profileUnlocking: string;
  profileUnlockErrorRequired: string;
  profileUnlockErrorWrongPassword: string;
  profileImportSuccess: (label: string) => string;
  profileImportErrorInvalid: string;
  profileImportErrorUnsupportedVersion: string;
  profileImportErrorIncomplete: string;
  aiHelperSubpanelTitle: string;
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
  statusReady: 'Ready',
  githubQuickConnectButton: 'Connect / Recover with GitHub',
  githubReconnectButton: 'Reconnect GitHub',
  githubUseTokenAlt: 'Or connect with a Token',
  githubDeviceFlowStarting: 'Starting GitHub sign-in…',
  githubDeviceFlowTitle: 'Authorize in GitHub',
  githubDeviceFlowHint: 'Copy the code below and enter it on the GitHub verification page.',
  githubDeviceFlowCopyCode: 'Copy code',
  githubDeviceFlowCopiedCode: 'Copied',
  githubDeviceFlowOpenPage: 'Open verification page ↗',
  githubDeviceFlowWaiting: 'Waiting for GitHub authorization…',
  githubDeviceFlowBootstrapping: 'Authorized! Finding or creating your private sync repo…',
  githubDeviceFlowCancel: 'Cancel',
  githubDeviceFlowExpired: 'Authorization code expired. Try connecting again.',
  githubDeviceFlowDenied: 'GitHub authorization was cancelled.',
  githubDeviceFlowDisabled:
    'Device Flow is not enabled for this GitHub OAuth App. Enable it in GitHub settings or use Token quick connect.',
  githubDeviceFlowInvalidClientId:
    'Invalid GitHub OAuth App Client ID. Check it or use Token quick connect.',
  githubDeviceFlowError: detail => (detail ? `GitHub authorization failed (${detail}).` : 'GitHub authorization failed. Try again.'),
  githubClientIdTitle: 'GitHub OAuth App Client ID',
  githubClientIdDesc: 'Enable Device Flow on a GitHub OAuth App and paste its Client ID once (stored locally only).',
  githubClientIdCreateLink: 'Create OAuth App on GitHub ↗',
  githubClientIdPlaceholder: 'Ov23li...',
  githubClientIdSaveContinue: 'Save & Continue',
  githubClientIdRequired: 'Enter a GitHub OAuth App Client ID first.',
  githubUseTokenSwitch: 'Token quick connect',
  githubHideTokenSwitch: 'Hide Token connect',
  tokenQuickLabel: 'Personal Access Token',
  tokenQuickPlaceholder: platformLabel => `Paste ${platformLabel} Personal Access Token…`,
  tokenQuickServerPlaceholder: 'Server API URL, e.g. https://git.example.com/api/v1',
  tokenQuickBootstrapButton: 'Auto-connect / Recover',
  tokenQuickBootstrapping: 'Connecting…',
  tokenQuickRequired: 'Enter your Personal Access Token first.',
  tokenQuickServerRequired: 'Enter your Gitea / Forgejo API URL first.',
  gitBootstrapRecoveredWithData: repoSlug =>
    `Recovered existing repo ${repoSlug} with synced DotMark data. Click "Sync now" to restore.`,
  gitBootstrapRecoveredEmpty: repoSlug =>
    `Connected to existing repo ${repoSlug} and saved configuration. Ready to sync.`,
  gitBootstrapCreated: repoSlug =>
    `Created private repo ${repoSlug} and saved configuration. Ready to sync.`,
  gitBootstrapPermissionDenied: owner => (owner
    ? `Signed in as ${owner}, but this token cannot create repositories. Create a private repo manually or grant repo creation scope, then fill details below.`
    : 'This token cannot create repositories. Create a private repo manually or grant repo creation scope, then fill details below.'),
  gitBootstrapRateLimited: 'Git API rate limit reached. Please try again shortly.',
  importProfileButton: 'Import recovery file',
  exportProfileButton: 'Save recovery file',
  exportProfileDisabledHint: 'Fill in or save your sync target and credentials before saving a recovery file.',
  postConnectRecoveryTip: 'Tip: Save a .dotmark-sync.json recovery file so you can restore sync in one click after reinstalling.',
  profileExportModalTitle: 'Save sync recovery file',
  profileExportModalDesc: label =>
    `Download ${label} settings and credentials as a local .dotmark-sync.json file for instant restore after reinstalling.`,
  profileExportModeEncryptedTitle: 'Encrypted (Recommended)',
  profileExportModeEncryptedDesc: 'Protect this file with a recovery password (AES-256-GCM). No Privacy Lock setup required.',
  profileExportModePlainTitle: 'Plaintext',
  profileExportModePlainDesc: 'Download without a password for quick personal backup in an already-secure vault.',
  profileExportPasswordLabel: 'Recovery password',
  profileExportPasswordPlaceholder: 'At least 4 characters',
  profileExportConfirmLabel: 'Confirm password',
  profileExportConfirmPlaceholder: 'Re-enter recovery password',
  profileExportPlainWarning:
    'Security warning: A plaintext recovery file contains live credentials (Token/password and E2EE passphrase). Store it securely and never share it.',
  profileExportErrorTooShort: 'Recovery password must be at least 4 characters.',
  profileExportErrorMismatch: 'Passwords do not match.',
  profileExportSubmit: 'Download recovery file',
  profileExporting: 'Exporting…',
  profileExportSuccess: (filename, encrypted) => (encrypted
    ? `Saved encrypted recovery file “${filename}”.`
    : `Saved plaintext recovery file “${filename}”. Store it securely.`),
  profileUnlockModalTitle: 'Unlock sync recovery file',
  profileUnlockModalDesc: 'This recovery file is encrypted. Enter its recovery password to import your sync configuration.',
  profileUnlockPasswordLabel: 'Recovery password',
  profileUnlockPasswordPlaceholder: 'Enter recovery password',
  profileUnlockSubmit: 'Unlock & import',
  profileUnlocking: 'Decrypting…',
  profileUnlockErrorRequired: 'Enter the recovery password.',
  profileUnlockErrorWrongPassword: 'Incorrect recovery password. Please try again.',
  profileImportSuccess: label =>
    `Imported recovery file (${label}). Click "Save & Test" or "Sync now" to activate.`,
  profileImportErrorInvalid: 'Could not read this file. Choose a valid .dotmark-sync.json file or sync config.',
  profileImportErrorUnsupportedVersion: 'Unsupported recovery file version. Update DotMark and try again.',
  profileImportErrorIncomplete: 'This recovery file is incomplete (missing URL, repository, or credentials).',
  aiHelperSubpanelTitle: 'AI Setup Helper & Text Config',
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
  statusReady: '已就绪',
  githubQuickConnectButton: '用 GitHub 一键连接 / 找回',
  githubReconnectButton: '重新授权 GitHub',
  githubUseTokenAlt: '或使用 Token 快速连接',
  githubDeviceFlowStarting: '正在发起 GitHub 授权…',
  githubDeviceFlowTitle: '在 GitHub 完成授权',
  githubDeviceFlowHint: '复制下方授权码并在打开的 GitHub 页面输入，授权后将自动找回或创建私有仓库。',
  githubDeviceFlowCopyCode: '复制授权码',
  githubDeviceFlowCopiedCode: '已复制',
  githubDeviceFlowOpenPage: '打开授权页 ↗',
  githubDeviceFlowWaiting: '等待 GitHub 授权…',
  githubDeviceFlowBootstrapping: '已授权！正在自动找回或创建私有同步仓库…',
  githubDeviceFlowCancel: '取消',
  githubDeviceFlowExpired: '授权码已过期，请重新点击连接。',
  githubDeviceFlowDenied: '已取消 GitHub 授权。',
  githubDeviceFlowDisabled:
    '该 GitHub OAuth App 未启用 Device Flow，请在 GitHub 应用设置中勾选或改用 Token 快速连接。',
  githubDeviceFlowInvalidClientId:
    'GitHub OAuth App Client ID 无效，请核对后重试或改用 Token 快速连接。',
  githubDeviceFlowError: detail => (detail ? `GitHub 授权失败（${detail}）。` : 'GitHub 授权失败，请重试。'),
  githubClientIdTitle: 'GitHub OAuth App Client ID',
  githubClientIdDesc: '在 GitHub 创建并勾选启用 Device Flow 的 OAuth App，粘贴 Client ID（仅存本机，配置一次即可）。',
  githubClientIdCreateLink: '前往 GitHub 创建 OAuth App ↗',
  githubClientIdPlaceholder: 'Ov23li...',
  githubClientIdSaveContinue: '保存并继续',
  githubClientIdRequired: '请先输入 GitHub OAuth App Client ID。',
  githubUseTokenSwitch: 'Token 快速连接',
  githubHideTokenSwitch: '收起 Token 连接',
  tokenQuickLabel: '访问令牌（Token）',
  tokenQuickPlaceholder: platformLabel => `粘贴 ${platformLabel} 访问令牌（PAT）…`,
  tokenQuickServerPlaceholder: '自建服务器 API 地址，如 https://git.example.com/api/v1',
  tokenQuickBootstrapButton: '自动识别并连接 / 找回',
  tokenQuickBootstrapping: '正在自动识别…',
  tokenQuickRequired: '请先输入访问令牌（Token）。',
  tokenQuickServerRequired: '请先填写 Gitea / Forgejo 服务器 API 地址。',
  gitBootstrapRecoveredWithData: repoSlug =>
    `已自动找回已有仓库 ${repoSlug}（检测到已有同步数据），点击「立即同步」即可恢复。`,
  gitBootstrapRecoveredEmpty: repoSlug =>
    `已自动连接已有仓库 ${repoSlug} 并保存配置，现在可以开始同步。`,
  gitBootstrapCreated: repoSlug =>
    `已自动创建私有仓库 ${repoSlug} 并保存配置，现在可以开始同步。`,
  gitBootstrapPermissionDenied: owner => (owner
    ? `已识别账号 ${owner}，但当前令牌缺少创建仓库权限。请先手动新建私有仓库或授予建库权限，再在下方填写仓库信息。`
    : '当前令牌缺少创建仓库权限。请先手动新建私有仓库或授予建库权限，再在下方填写仓库信息。'),
  gitBootstrapRateLimited: 'Git API 请求频率受限，请稍后再试。',
  importProfileButton: '导入恢复文件',
  exportProfileButton: '保存恢复文件',
  exportProfileDisabledHint: '请先填写或保存同步配置与凭据后再保存恢复文件。',
  postConnectRecoveryTip: '提示：建议保存一份 .dotmark-sync.json 恢复文件，重装插件或换机时可一键恢复配置。',
  profileExportModalTitle: '保存同步恢复文件',
  profileExportModalDesc: label =>
    `将 ${label} 的同步配置与凭据导出为本机 .dotmark-sync.json 文件，重装插件后导入即可一键恢复。`,
  profileExportModeEncryptedTitle: '加密保存（推荐）',
  profileExportModeEncryptedDesc: '设置独立恢复密码以 AES-256-GCM 加密保存，无需启用全局隐私锁。',
  profileExportModePlainTitle: '明文保存',
  profileExportModePlainDesc: '不设密码直接下载，适合存放于个人加密保险箱或私密设备。',
  profileExportPasswordLabel: '恢复密码',
  profileExportPasswordPlaceholder: '至少 4 位字符',
  profileExportConfirmLabel: '确认恢复密码',
  profileExportConfirmPlaceholder: '再次输入恢复密码',
  profileExportPlainWarning:
    '安全警告：明文恢复文件包含真实凭据（Token / 密码与 E2EE 口令），请妥善保管，切勿分享给他人或上传公开位置。',
  profileExportErrorTooShort: '恢复密码至少需要 4 位字符。',
  profileExportErrorMismatch: '两次输入的恢复密码不一致。',
  profileExportSubmit: '下载恢复文件',
  profileExporting: '正在导出…',
  profileExportSuccess: (filename, encrypted) => (encrypted
    ? `已保存加密恢复文件「${filename}」。`
    : `已保存明文恢复文件「${filename}」，请妥善保管。`),
  profileUnlockModalTitle: '解锁同步恢复文件',
  profileUnlockModalDesc: '此恢复文件已加密，请输入保存时设置的恢复密码以导入同步配置。',
  profileUnlockPasswordLabel: '恢复密码',
  profileUnlockPasswordPlaceholder: '输入恢复密码',
  profileUnlockSubmit: '解锁并导入',
  profileUnlocking: '正在解密…',
  profileUnlockErrorRequired: '请输入恢复密码。',
  profileUnlockErrorWrongPassword: '恢复密码错误，请重新输入。',
  profileImportSuccess: label =>
    `已导入恢复文件（${label}），点击「保存并测试」或「立即同步」即可生效。`,
  profileImportErrorInvalid: '无法识别该文件，请选择有效的 .dotmark-sync.json 恢复文件或同步配置。',
  profileImportErrorUnsupportedVersion: '不支持的恢复文件版本，请升级 DotMark 后重试。',
  profileImportErrorIncomplete: '恢复文件配置不完整（缺少地址、仓库或凭据）。',
  aiHelperSubpanelTitle: 'AI 配置助手 / 文本配置',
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
  statusReady: '已就緒',
  githubQuickConnectButton: '用 GitHub 一鍵連線 / 找回',
  githubReconnectButton: '重新授權 GitHub',
  githubUseTokenAlt: '或使用 Token 快速連線',
  githubDeviceFlowStarting: '正在發起 GitHub 授權…',
  githubDeviceFlowTitle: '在 GitHub 完成授權',
  githubDeviceFlowHint: '複製下方授權碼並在開啟的 GitHub 頁面輸入，授權後將自動找回或建立私有儲存庫。',
  githubDeviceFlowCopyCode: '複製授權碼',
  githubDeviceFlowCopiedCode: '已複製',
  githubDeviceFlowOpenPage: '開啟授權頁 ↗',
  githubDeviceFlowWaiting: '等待 GitHub 授權…',
  githubDeviceFlowBootstrapping: '已授權！正在自動找回或建立私有同步儲存庫…',
  githubDeviceFlowCancel: '取消',
  githubDeviceFlowExpired: '授權碼已過期，請重新點擊連線。',
  githubDeviceFlowDenied: '已取消 GitHub 授權。',
  githubDeviceFlowDisabled:
    '此 GitHub OAuth App 未啟用 Device Flow，請在 GitHub 應用程式設定中勾選或改用 Token 快速連線。',
  githubDeviceFlowInvalidClientId:
    'GitHub OAuth App Client ID 無效，請確認後重試或改用 Token 快速連線。',
  githubDeviceFlowError: detail => (detail ? `GitHub 授權失敗（${detail}）。` : 'GitHub 授權失敗，請重試。'),
  githubClientIdTitle: 'GitHub OAuth App Client ID',
  githubClientIdDesc: '在 GitHub 建立並勾選啟用 Device Flow 的 OAuth App，貼上 Client ID（僅存本機，設定一次即可）。',
  githubClientIdCreateLink: '前往 GitHub 建立 OAuth App ↗',
  githubClientIdPlaceholder: 'Ov23li...',
  githubClientIdSaveContinue: '儲存並繼續',
  githubClientIdRequired: '請先輸入 GitHub OAuth App Client ID。',
  githubUseTokenSwitch: 'Token 快速連線',
  githubHideTokenSwitch: '收合 Token 連線',
  tokenQuickLabel: '存取權杖（Token）',
  tokenQuickPlaceholder: platformLabel => `貼上 ${platformLabel} 存取權杖（PAT）…`,
  tokenQuickServerPlaceholder: '自架伺服器 API 網址，如 https://git.example.com/api/v1',
  tokenQuickBootstrapButton: '自動辨識並連線 / 找回',
  tokenQuickBootstrapping: '正在自動辨識…',
  tokenQuickRequired: '請先輸入存取權杖（Token）。',
  tokenQuickServerRequired: '請先填寫 Gitea / Forgejo 伺服器 API 網址。',
  gitBootstrapRecoveredWithData: repoSlug =>
    `已自動找回既有儲存庫 ${repoSlug}（偵測到既有同步資料），點擊「立即同步」即可還原。`,
  gitBootstrapRecoveredEmpty: repoSlug =>
    `已自動連線既有儲存庫 ${repoSlug} 並儲存設定，現在可以開始同步。`,
  gitBootstrapCreated: repoSlug =>
    `已自動建立私有儲存庫 ${repoSlug} 並儲存設定，現在可以開始同步。`,
  gitBootstrapPermissionDenied: owner => (owner
    ? `已辨識帳號 ${owner}，但此權杖缺少建立儲存庫權限。請先手動新建私有儲存庫或授予建庫權限，再於下方填寫詳細資訊。`
    : '此權杖缺少建立儲存庫權限。請先手動新建私有儲存庫或授予建庫權限，再於下方填寫詳細資訊。'),
  gitBootstrapRateLimited: 'Git API 請求頻率受限，請稍後再試。',
  importProfileButton: '匯入復原檔',
  exportProfileButton: '儲存復原檔',
  exportProfileDisabledHint: '請先填寫或儲存同步設定與憑證後再儲存復原檔。',
  postConnectRecoveryTip: '提示：建議儲存一份 .dotmark-sync.json 復原檔，重裝擴充功能或換機時可一鍵還原設定。',
  profileExportModalTitle: '儲存同步復原檔',
  profileExportModalDesc: label =>
    `將 ${label} 的同步設定與憑證匯出為本機 .dotmark-sync.json 檔案，重裝後匯入即可一鍵還原。`,
  profileExportModeEncryptedTitle: '加密儲存（建議）',
  profileExportModeEncryptedDesc: '設定獨立復原密碼以 AES-256-GCM 加密儲存，無須啟用全域隱私鎖。',
  profileExportModePlainTitle: '明文儲存',
  profileExportModePlainDesc: '不設密碼直接下載，適合存放於個人加密保險箱或私密裝置。',
  profileExportPasswordLabel: '復原密碼',
  profileExportPasswordPlaceholder: '至少 4 位字元',
  profileExportConfirmLabel: '確認復原密碼',
  profileExportConfirmPlaceholder: '再次輸入復原密碼',
  profileExportPlainWarning:
    '安全警告：明文復原檔包含真實憑證（Token／密碼與 E2EE 密語），請妥善保管，切勿分享給他人或上傳公開位置。',
  profileExportErrorTooShort: '復原密碼至少需要 4 位字元。',
  profileExportErrorMismatch: '兩次輸入的復原密碼不一致。',
  profileExportSubmit: '下載復原檔',
  profileExporting: '正在匯出…',
  profileExportSuccess: (filename, encrypted) => (encrypted
    ? `已儲存加密復原檔「${filename}」。`
    : `已儲存明文復原檔「${filename}」，請妥善保管。`),
  profileUnlockModalTitle: '解鎖同步復原檔',
  profileUnlockModalDesc: '此復原檔已加密，請輸入儲存時設定的復原密碼以匯入同步設定。',
  profileUnlockPasswordLabel: '復原密碼',
  profileUnlockPasswordPlaceholder: '輸入復原密碼',
  profileUnlockSubmit: '解鎖並匯入',
  profileUnlocking: '正在解密…',
  profileUnlockErrorRequired: '請輸入復原密碼。',
  profileUnlockErrorWrongPassword: '復原密碼錯誤，請重新輸入。',
  profileImportSuccess: label =>
    `已匯入復原檔（${label}），點擊「儲存並測試」或「立即同步」即可生效。`,
  profileImportErrorInvalid: '無法辨識此檔案，請選擇有效的 .dotmark-sync.json 復原檔或同步設定。',
  profileImportErrorUnsupportedVersion: '不支援的復原檔版本，請升級 DotMark 後重試。',
  profileImportErrorIncomplete: '復原檔設定不完整（缺少網址、儲存庫或憑證）。',
  aiHelperSubpanelTitle: 'AI 設定助手 / 文字設定',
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
  statusReady: '準備完了',
  githubQuickConnectButton: 'GitHub でワンクリック接続・復元',
  githubReconnectButton: 'GitHub を再認証',
  githubUseTokenAlt: 'またはトークンで接続',
  githubDeviceFlowStarting: 'GitHub 認証を開始中…',
  githubDeviceFlowTitle: 'GitHub で認証を完了',
  githubDeviceFlowHint: '下のコードをコピーして開いた GitHub ページに入力すると、自動でリポジトリを復元または作成します。',
  githubDeviceFlowCopyCode: 'コードをコピー',
  githubDeviceFlowCopiedCode: 'コピー済み',
  githubDeviceFlowOpenPage: '認証ページを開く ↗',
  githubDeviceFlowWaiting: 'GitHub の認証を待機中…',
  githubDeviceFlowBootstrapping: '認証完了！プライベート同期リポジトリを確認・作成中…',
  githubDeviceFlowCancel: 'キャンセル',
  githubDeviceFlowExpired: '認証コードの有効期限が切れました。もう一度接続してください。',
  githubDeviceFlowDenied: 'GitHub 認証がキャンセルされました。',
  githubDeviceFlowDisabled:
    'この GitHub OAuth App で Device Flow が有効になっていません。設定で有効化するか、トークンで接続してください。',
  githubDeviceFlowInvalidClientId:
    'GitHub OAuth App の Client ID が無効です。確認するかトークンで接続してください。',
  githubDeviceFlowError: detail => (detail ? `GitHub 認証に失敗しました（${detail}）。` : 'GitHub 認証に失敗しました。再試行してください。'),
  githubClientIdTitle: 'GitHub OAuth App Client ID',
  githubClientIdDesc: 'Device Flow を有効にした GitHub OAuth App の Client ID を一度だけ貼り付けてください（ローカル保存のみ）。',
  githubClientIdCreateLink: 'GitHub で OAuth App を作成 ↗',
  githubClientIdPlaceholder: 'Ov23li...',
  githubClientIdSaveContinue: '保存して続行',
  githubClientIdRequired: '先に GitHub OAuth App の Client ID を入力してください。',
  githubUseTokenSwitch: 'トークンで簡易接続',
  githubHideTokenSwitch: 'トークン接続を閉じる',
  tokenQuickLabel: 'パーソナルアクセストークン',
  tokenQuickPlaceholder: platformLabel => `${platformLabel} のアクセストークン（PAT）を貼り付け…`,
  tokenQuickServerPlaceholder: 'サーバー API URL（例: https://git.example.com/api/v1）',
  tokenQuickBootstrapButton: '自動検出して接続・復元',
  tokenQuickBootstrapping: '接続中…',
  tokenQuickRequired: '先にアクセストークンを入力してください。',
  tokenQuickServerRequired: '先に Gitea / Forgejo サーバーの API URL を入力してください。',
  gitBootstrapRecoveredWithData: repoSlug =>
    `既存リポジトリ ${repoSlug}（同期データあり）を自動検出しました。「今すぐ同期」で復元できます。`,
  gitBootstrapRecoveredEmpty: repoSlug =>
    `既存リポジトリ ${repoSlug} に接続し設定を保存しました。同期を開始できます。`,
  gitBootstrapCreated: repoSlug =>
    `プライベートリポジトリ ${repoSlug} を自動作成し設定を保存しました。同期を開始できます。`,
  gitBootstrapPermissionDenied: owner => (owner
    ? `${owner} として認証されましたが、このトークンにはリポジトリ作成権限がありません。手動で作成するか権限を付与して詳細を入力してください。`
    : 'このトークンにはリポジトリ作成権限がありません。手動でプライベートリポジトリを作成するか権限を付与してください。'),
  gitBootstrapRateLimited: 'Git API のレート制限に達しました。しばらくしてから再試行してください。',
  importProfileButton: '復元ファイルをインポート',
  exportProfileButton: '復元ファイルを保存',
  exportProfileDisabledHint: '復元ファイルを保存する前に接続先と認証情報を入力または保存してください。',
  postConnectRecoveryTip: 'ヒント：.dotmark-sync.json 復元ファイルを保存しておくと、再インストール後にワンクリックで復元できます。',
  profileExportModalTitle: '同期復元ファイルを保存',
  profileExportModalDesc: label =>
    `${label} の同期設定と認証情報をローカルの .dotmark-sync.json として保存します。再インストール後にワンクリックで復元できます。`,
  profileExportModeEncryptedTitle: '暗号化して保存（推奨）',
  profileExportModeEncryptedDesc: '復元用パスワード（AES-256-GCM）で保護します。プライバシーロックの設定は不要です。',
  profileExportModePlainTitle: '平文で保存',
  profileExportModePlainDesc: 'パスワードなしで直接ダウンロードします（安全な保管場所向け）。',
  profileExportPasswordLabel: '復元用パスワード',
  profileExportPasswordPlaceholder: '4 文字以上',
  profileExportConfirmLabel: 'パスワード確認',
  profileExportConfirmPlaceholder: 'もう一度入力',
  profileExportPlainWarning:
    'セキュリティ警告：平文ファイルには認証情報（トークン／パスワード・E2EE パスフレーズ）がそのまま含まれます。厳重に保管し共有しないでください。',
  profileExportErrorTooShort: '復元用パスワードは 4 文字以上にしてください。',
  profileExportErrorMismatch: 'パスワードが一致しません。',
  profileExportSubmit: '復元ファイルをダウンロード',
  profileExporting: 'エクスポート中…',
  profileExportSuccess: (filename, encrypted) => (encrypted
    ? `暗号化復元ファイル「${filename}」を保存しました。`
    : `平文復元ファイル「${filename}」を保存しました。安全に保管してください。`),
  profileUnlockModalTitle: '同期復元ファイルをロック解除',
  profileUnlockModalDesc: 'この復元ファイルは暗号化されています。設定した復元用パスワードを入力してインポートしてください。',
  profileUnlockPasswordLabel: '復元用パスワード',
  profileUnlockPasswordPlaceholder: '復元用パスワードを入力',
  profileUnlockSubmit: '解除してインポート',
  profileUnlocking: '復号中…',
  profileUnlockErrorRequired: '復元用パスワードを入力してください。',
  profileUnlockErrorWrongPassword: '復元用パスワードが正しくありません。再試行してください。',
  profileImportSuccess: label =>
    `復元ファイル（${label}）をインポートしました。「保存してテスト」または「今すぐ同期」を実行してください。`,
  profileImportErrorInvalid: 'ファイルを読み取れません。有効な .dotmark-sync.json または同期設定を選択してください。',
  profileImportErrorUnsupportedVersion: '未対応の復元ファイルバージョンです。DotMark を更新して再試行してください。',
  profileImportErrorIncomplete: '復元ファイルの設定が不完全です（URL・リポジトリ・認証情報のいずれかが不足）。',
  aiHelperSubpanelTitle: 'AI セットアップ支援・テキスト設定',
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
  statusReady: 'Listo',
  githubQuickConnectButton: 'Conectar / recuperar con GitHub',
  githubReconnectButton: 'Reconectar GitHub',
  githubUseTokenAlt: 'O conectar con un token',
  githubDeviceFlowStarting: 'Iniciando acceso con GitHub…',
  githubDeviceFlowTitle: 'Autorizar en GitHub',
  githubDeviceFlowHint: 'Copia el código inferior e introdúcelo en la página de verificación de GitHub.',
  githubDeviceFlowCopyCode: 'Copiar código',
  githubDeviceFlowCopiedCode: 'Copiado',
  githubDeviceFlowOpenPage: 'Abrir página de verificación ↗',
  githubDeviceFlowWaiting: 'Esperando autorización de GitHub…',
  githubDeviceFlowBootstrapping: '¡Autorizado! Buscando o creando tu repositorio privado…',
  githubDeviceFlowCancel: 'Cancelar',
  githubDeviceFlowExpired: 'El código de autorización expiró. Inténtalo de nuevo.',
  githubDeviceFlowDenied: 'Se canceló la autorización de GitHub.',
  githubDeviceFlowDisabled:
    'Device Flow no está habilitado en esta OAuth App de GitHub. Actívalo en GitHub o usa la conexión rápida con token.',
  githubDeviceFlowInvalidClientId:
    'Client ID de OAuth App de GitHub no válido. Revísalo o usa la conexión rápida con token.',
  githubDeviceFlowError: detail => (detail ? `Error de autorización de GitHub (${detail}).` : 'Error al autorizar con GitHub. Inténtalo de nuevo.'),
  githubClientIdTitle: 'Client ID de OAuth App de GitHub',
  githubClientIdDesc: 'Habilita Device Flow en una OAuth App de GitHub y pega su Client ID una sola vez (solo almacenamiento local).',
  githubClientIdCreateLink: 'Crear OAuth App en GitHub ↗',
  githubClientIdPlaceholder: 'Ov23li...',
  githubClientIdSaveContinue: 'Guardar y continuar',
  githubClientIdRequired: 'Introduce primero un Client ID de OAuth App de GitHub.',
  githubUseTokenSwitch: 'Conexión rápida con token',
  githubHideTokenSwitch: 'Ocultar conexión con token',
  tokenQuickLabel: 'Token de acceso personal',
  tokenQuickPlaceholder: platformLabel => `Pega tu token de acceso personal de ${platformLabel}…`,
  tokenQuickServerPlaceholder: 'URL base de API, p. ej. https://git.example.com/api/v1',
  tokenQuickBootstrapButton: 'Autoconectar / recuperar',
  tokenQuickBootstrapping: 'Conectando…',
  tokenQuickRequired: 'Introduce primero tu token de acceso personal.',
  tokenQuickServerRequired: 'Introduce primero la URL de API de Gitea / Forgejo.',
  gitBootstrapRecoveredWithData: repoSlug =>
    `Repositorio existente ${repoSlug} recuperado con datos de DotMark. Haz clic en «Sincronizar ahora» para restaurar.`,
  gitBootstrapRecoveredEmpty: repoSlug =>
    `Conectado al repositorio existente ${repoSlug} y configuración guardada. Listo para sincronizar.`,
  gitBootstrapCreated: repoSlug =>
    `Repositorio privado ${repoSlug} creado y configuración guardada. Listo para sincronizar.`,
  gitBootstrapPermissionDenied: owner => (owner
    ? `Autenticado como ${owner}, pero este token no puede crear repositorios. Crea un repositorio privado manualmente o añade permisos y completa los detalles abajo.`
    : 'Este token no puede crear repositorios. Crea uno privado manualmente o añade permisos y completa los detalles abajo.'),
  gitBootstrapRateLimited: 'Se alcanzó el límite de la API de Git. Inténtalo de nuevo en breve.',
  importProfileButton: 'Importar archivo de recuperación',
  exportProfileButton: 'Guardar archivo de recuperación',
  exportProfileDisabledHint: 'Completa o guarda la conexión y credenciales antes de guardar un archivo de recuperación.',
  postConnectRecoveryTip: 'Consejo: Guarda un archivo .dotmark-sync.json para restaurar la sincronización en un clic tras reinstalar.',
  profileExportModalTitle: 'Guardar archivo de recuperación',
  profileExportModalDesc: label =>
    `Descarga la configuración y credenciales de ${label} como un archivo local .dotmark-sync.json para restaurar al instante tras reinstalar.`,
  profileExportModeEncryptedTitle: 'Cifrado (Recomendado)',
  profileExportModeEncryptedDesc: 'Protege el archivo con una contraseña de recuperación (AES-256-GCM). No requiere bloqueo de privacidad.',
  profileExportModePlainTitle: 'Texto plano',
  profileExportModePlainDesc: 'Descarga directa sin contraseña para guardar en tu propia bóveda segura.',
  profileExportPasswordLabel: 'Contraseña de recuperación',
  profileExportPasswordPlaceholder: 'Mínimo 4 caracteres',
  profileExportConfirmLabel: 'Confirmar contraseña',
  profileExportConfirmPlaceholder: 'Vuelve a escribir la contraseña',
  profileExportPlainWarning:
    'Aviso de seguridad: Un archivo en texto plano contiene credenciales activas (Token/contraseña y frase E2EE). Guárdalo de forma segura y nunca lo compartas.',
  profileExportErrorTooShort: 'La contraseña de recuperación debe tener al menos 4 caracteres.',
  profileExportErrorMismatch: 'Las contraseñas no coinciden.',
  profileExportSubmit: 'Descargar archivo de recuperación',
  profileExporting: 'Exportando…',
  profileExportSuccess: (filename, encrypted) => (encrypted
    ? `Archivo de recuperación cifrado guardado: «${filename}».`
    : `Archivo de recuperación en texto plano guardado: «${filename}». Guárdalo de forma segura.`),
  profileUnlockModalTitle: 'Desbloquear archivo de recuperación',
  profileUnlockModalDesc: 'Este archivo está cifrado. Introduce la contraseña de recuperación para importar tu configuración.',
  profileUnlockPasswordLabel: 'Contraseña de recuperación',
  profileUnlockPasswordPlaceholder: 'Introduce la contraseña de recuperación',
  profileUnlockSubmit: 'Desbloquear e importar',
  profileUnlocking: 'Descifrando…',
  profileUnlockErrorRequired: 'Introduce la contraseña de recuperación.',
  profileUnlockErrorWrongPassword: 'Contraseña de recuperación incorrecta. Inténtalo de nuevo.',
  profileImportSuccess: label =>
    `Archivo de recuperación importado (${label}). Haz clic en «Guardar y probar» o «Sincronizar ahora» para activarlo.`,
  profileImportErrorInvalid: 'No se pudo leer el archivo. Selecciona un archivo .dotmark-sync.json o configuración válida.',
  profileImportErrorUnsupportedVersion: 'Versión de archivo de recuperación no compatible. Actualiza DotMark e inténtalo de nuevo.',
  profileImportErrorIncomplete: 'El archivo de recuperación está incompleto (falta URL, repositorio o credenciales).',
  aiHelperSubpanelTitle: 'Asistente de IA y configuración de texto',
};

export const settingsSyncPromptMessages: Record<Language, SettingsSyncPromptMessages> = {
  en,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  ja,
  es,
};
