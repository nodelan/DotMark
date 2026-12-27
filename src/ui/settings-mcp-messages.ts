import type { Language } from '../core/db/types';

export interface SettingsMcpMessages {
  sectionTitle: string;
  sectionDescription: string;
  privacyBadgeDefault: string;
  privacyBadgeCounts: (privateBoards: number, privateFolders: number) => string;
  configCardTitle: string;
  configCardBadge: string;
  configDescription: string;
  copyConfigButton: string;
  copiedConfigButton: string;
  showConfigButton: string;
  hideConfigButton: string;
  copySuccess: string;
  copyFailed: string;
  skillCardTitle: string;
  skillCardBadge: string;
  skillDescription: string;
  viewSkillOnGithubButton: string;
  downloadSkillButton: string;
  downloadingSkillButton: string;
  skillDownloadSuccess: string;
  skillDownloadFailed: string;
  docsHintPrefix: string;
  docsHintLinkLabel: string;
  docsHintSuffix: string;
}

export const settingsMcpMessages: Record<Language, SettingsMcpMessages> = {
  'zh-CN': {
    sectionTitle: 'MCP 服务',
    sectionDescription: '本地只读接入 AI 助手，自动排除隐私目录，全程不上传云端。',
    privacyBadgeDefault: '已开启隐私隔离 · 自动排除隐私目录',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `已排除 ${privateBoards} 个隐私看板 · ${privateFolders} 个隐私书签夹`,
    configCardTitle: 'MCP 服务配置',
    configCardBadge: 'MCP stdio',
    configDescription: '复制 JSON 粘贴到 Claude Code、Codex、Cursor 或 Antigravity，替换本地路径即可。',
    copyConfigButton: '复制配置',
    copiedConfigButton: '已复制',
    showConfigButton: '预览 JSON',
    hideConfigButton: '收起 JSON',
    copySuccess: '已复制配置 JSON，请将示例路径替换为本地路径。',
    copyFailed: '无法写入剪贴板，请展开 JSON 预览后手动复制。',
    skillCardTitle: '配套 Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillDescription: '从 GitHub 下载 SKILL.md 放入 Agent 技能目录，让 AI 按规范检索收藏与笔记。',
    viewSkillOnGithubButton: 'GitHub',
    downloadSkillButton: '下载 Skill',
    downloadingSkillButton: '下载中…',
    skillDownloadSuccess: '已下载 SKILL.md，请放入 ~/.agents/skills/dotmark-knowledge/。',
    skillDownloadFailed: '下载失败，请检查网络或点击 GitHub 手动保存。',
    docsHintPrefix: '完整配置与说明见 ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: '。',
  },
  'zh-TW': {
    sectionTitle: 'MCP 服務',
    sectionDescription: '本機唯讀接入 AI 助手，自動排除隱私目錄，全程不上傳雲端。',
    privacyBadgeDefault: '已開啟隱私隔離 · 自動排除隱私目錄',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `已排除 ${privateBoards} 個隱私看板 · ${privateFolders} 個隱私書籤夾`,
    configCardTitle: 'MCP 服務設定',
    configCardBadge: 'MCP stdio',
    configDescription: '複製 JSON 貼上至 Claude Code、Codex、Cursor 或 Antigravity，替換本機路徑即可。',
    copyConfigButton: '複製設定',
    copiedConfigButton: '已複製',
    showConfigButton: '預覽 JSON',
    hideConfigButton: '收合 JSON',
    copySuccess: '已複製設定 JSON，請將範例路徑替換為本機路徑。',
    copyFailed: '無法寫入剪貼簿，請展開 JSON 預覽後手動複製。',
    skillCardTitle: '配套 Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillDescription: '從 GitHub 下載 SKILL.md 放入 Agent 技能目錄，讓 AI 按規範檢索收藏與筆記。',
    viewSkillOnGithubButton: 'GitHub',
    downloadSkillButton: '下載 Skill',
    downloadingSkillButton: '下載中…',
    skillDownloadSuccess: '已下載 SKILL.md，請放入 ~/.agents/skills/dotmark-knowledge/。',
    skillDownloadFailed: '下載失敗，請檢查網路或點擊 GitHub 手動儲存。',
    docsHintPrefix: '完整設定與說明見 ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: '。',
  },
  en: {
    sectionTitle: 'MCP Server',
    sectionDescription: 'Connect AI assistants locally in read-only mode with private folders automatically excluded.',
    privacyBadgeDefault: 'Privacy Wall Active · Auto-excludes private folders',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `Excluding ${privateBoards} private board${privateBoards === 1 ? '' : 's'} · ${privateFolders} private bookmark folder${privateFolders === 1 ? '' : 's'}`,
    configCardTitle: 'MCP Server Config',
    configCardBadge: 'MCP stdio',
    configDescription: 'Paste into Claude Code, Codex, Cursor, or Antigravity and replace the local paths.',
    copyConfigButton: 'Copy config',
    copiedConfigButton: 'Copied',
    showConfigButton: 'Preview JSON',
    hideConfigButton: 'Hide JSON',
    copySuccess: 'Copied config JSON. Replace the placeholder paths with your local paths.',
    copyFailed: 'Could not copy to clipboard. Open Preview JSON to copy manually.',
    skillCardTitle: 'Companion Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillDescription: 'Download SKILL.md from GitHub into your agent skills folder to guide AI queries.',
    viewSkillOnGithubButton: 'GitHub',
    downloadSkillButton: 'Download Skill',
    downloadingSkillButton: 'Downloading…',
    skillDownloadSuccess: 'Downloaded SKILL.md. Place it in ~/.agents/skills/dotmark-knowledge/.',
    skillDownloadFailed: 'Download failed. Check your connection or open GitHub to save it manually.',
    docsHintPrefix: 'See ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: ' for full setup and exclusion guides.',
  },
  ja: {
    sectionTitle: 'MCP サーバー',
    sectionDescription: '非公開フォルダを自動除外し、ローカル読み取り専用で AI アシスタントに接続します。',
    privacyBadgeDefault: 'プライバシー隔離有効 · 非公開フォルダ自動除外',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `非公開ボード ${privateBoards} 件・非公開ブックマークフォルダ ${privateFolders} 件を自動除外`,
    configCardTitle: 'MCP サーバー設定',
    configCardBadge: 'MCP stdio',
    configDescription: 'Claude Code・Codex・Cursor・Antigravity に貼り付け、ローカルパスに置き換えてください。',
    copyConfigButton: '設定をコピー',
    copiedConfigButton: 'コピー済み',
    showConfigButton: 'JSON 表示',
    hideConfigButton: 'JSON 非表示',
    copySuccess: '設定 JSON をコピーしました。パスをローカル環境に合わせて置き換えてください。',
    copyFailed: 'クリップボードにコピーできませんでした。JSON 表示から手動でコピーしてください。',
    skillCardTitle: '付属 Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillDescription: 'GitHub から SKILL.md をダウンロードし、Agent スキルディレクトリに配置します。',
    viewSkillOnGithubButton: 'GitHub',
    downloadSkillButton: 'Skill を取得',
    downloadingSkillButton: '取得中…',
    skillDownloadSuccess: 'SKILL.md をダウンロードしました。~/.agents/skills/dotmark-knowledge/ に配置してください。',
    skillDownloadFailed: 'ダウンロードに失敗しました。通信環境を確認するか GitHub から手動保存してください。',
    docsHintPrefix: '詳しい設定手順は ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: ' を参照してください。',
  },
  es: {
    sectionTitle: 'Servidor MCP',
    sectionDescription: 'Conecta asistentes de IA en local y solo lectura, excluyendo carpetas privadas automáticamente.',
    privacyBadgeDefault: 'Muro de privacidad activo · Excluye carpetas privadas',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `Excluyendo ${privateBoards} tablero${privateBoards === 1 ? '' : 's'} privado${privateBoards === 1 ? '' : 's'} · ${privateFolders} carpeta${privateFolders === 1 ? '' : 's'} privada${privateFolders === 1 ? '' : 's'}`,
    configCardTitle: 'Configuración MCP',
    configCardBadge: 'MCP stdio',
    configDescription: 'Pega el JSON en Claude Code, Codex, Cursor o Antigravity y sustituye las rutas locales.',
    copyConfigButton: 'Copiar config',
    copiedConfigButton: 'Copiado',
    showConfigButton: 'Ver JSON',
    hideConfigButton: 'Ocultar JSON',
    copySuccess: 'JSON copiado. Reemplaza las rutas de ejemplo por tus rutas locales.',
    copyFailed: 'No se pudo copiar al portapapeles. Abre Ver JSON para copiar manualmente.',
    skillCardTitle: 'Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillDescription: 'Descarga SKILL.md desde GitHub y colócalo en tu carpeta de skills para guiar a la IA.',
    viewSkillOnGithubButton: 'GitHub',
    downloadSkillButton: 'Descargar Skill',
    downloadingSkillButton: 'Descargando…',
    skillDownloadSuccess: 'SKILL.md descargado. Colócalo en ~/.agents/skills/dotmark-knowledge/.',
    skillDownloadFailed: 'Error al descargar. Comprueba tu conexión o ábrelo en GitHub manualmente.',
    docsHintPrefix: 'Consulta ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: ' para la guía completa.',
  },
};
