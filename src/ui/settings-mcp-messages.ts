import type { Language } from '../core/db/types';

export interface SettingsMcpMessages {
  sectionTitle: string;
  sectionDescription: string;
  privacyBadgeDefault: string;
  privacyBadgeCounts: (privateBoards: number, privateFolders: number) => string;
  configCardTitle: string;
  configCardBadge: string;
  configRowLabel: string;
  configRowDescription: string;
  copyConfigButton: string;
  copiedConfigButton: string;
  showConfigButton: string;
  hideConfigButton: string;
  copySuccess: string;
  copyFailed: string;
  skillCardTitle: string;
  skillCardBadge: string;
  skillRowLabel: string;
  skillRowDescription: string;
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
    sectionDescription: '通过本地只读 MCP 服务与 Agent Skill 让 AI 安全学习并使用你的非隐私收藏与笔记，全程零云端上传。',
    privacyBadgeDefault: '已开启隐私隔离 · 自动排除隐私目录',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `已排除 ${privateBoards} 个隐私看板 · ${privateFolders} 个隐私书签夹`,
    configCardTitle: '本地 MCP 服务配置',
    configCardBadge: 'MCP stdio',
    configRowLabel: '一键复制客户端配置 JSON',
    configRowDescription: '适用于 Claude Code、Codex、Cursor 与 Antigravity，直接粘贴至 MCP 配置并将路径替换为本地文件即可。',
    copyConfigButton: '复制 MCP 配置',
    copiedConfigButton: '已复制',
    showConfigButton: '预览 JSON',
    hideConfigButton: '收起 JSON',
    copySuccess: '已复制 MCP 配置 JSON，请将占位路径替换为你的本地文件路径。',
    copyFailed: '无法写入剪贴板，请展开 JSON 预览后手动复制。',
    skillCardTitle: '配套 Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillRowLabel: '下载 DotMark 知识库 Skill',
    skillRowDescription: '对应 GitHub 仓库的 skills/dotmark-knowledge/SKILL.md，下载后放入 Agent 技能目录（如 ~/.agents/skills/dotmark-knowledge/）即可使用。',
    viewSkillOnGithubButton: 'GitHub 查看',
    downloadSkillButton: '下载 Skill',
    downloadingSkillButton: '正在下载…',
    skillDownloadSuccess: '已从 GitHub 下载 SKILL.md，请放入 ~/.agents/skills/dotmark-knowledge/ 目录。',
    skillDownloadFailed: '从 GitHub 下载 SKILL.md 失败，请检查网络连接或点击「GitHub 查看」手动保存。',
    docsHintPrefix: '完整客户端配置与 Obsidian 排除说明见 ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: '。',
  },
  'zh-TW': {
    sectionTitle: 'MCP 服務',
    sectionDescription: '透過本機唯讀 MCP 服務與 Agent Skill 讓 AI 安全學習並使用你的非隱私收藏與筆記，全程零雲端上傳。',
    privacyBadgeDefault: '已開啟隱私隔離 · 自動排除隱私目錄',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `已排除 ${privateBoards} 個隱私看板 · ${privateFolders} 個隱私書籤夾`,
    configCardTitle: '本機 MCP 服務設定',
    configCardBadge: 'MCP stdio',
    configRowLabel: '一鍵複製用戶端設定 JSON',
    configRowDescription: '適用於 Claude Code、Codex、Cursor 與 Antigravity，直接貼上至 MCP 設定並將路徑替換為本機檔案即可。',
    copyConfigButton: '複製 MCP 設定',
    copiedConfigButton: '已複製',
    showConfigButton: '預覽 JSON',
    hideConfigButton: '收合 JSON',
    copySuccess: '已複製 MCP 設定 JSON，請將預留路徑替換為你的本機檔案路徑。',
    copyFailed: '無法寫入剪貼簿，請展開 JSON 預覽後手動複製。',
    skillCardTitle: '配套 Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillRowLabel: '下載 DotMark 知識庫 Skill',
    skillRowDescription: '對應 GitHub 儲存庫的 skills/dotmark-knowledge/SKILL.md，下載後放入 Agent 技能目錄（如 ~/.agents/skills/dotmark-knowledge/）即可使用。',
    viewSkillOnGithubButton: 'GitHub 查看',
    downloadSkillButton: '下載 Skill',
    downloadingSkillButton: '正在下載…',
    skillDownloadSuccess: '已從 GitHub 下載 SKILL.md，請放入 ~/.agents/skills/dotmark-knowledge/ 目錄。',
    skillDownloadFailed: '從 GitHub 下載 SKILL.md 失敗，請檢查網路連線或點擊「GitHub 查看」手動儲存。',
    docsHintPrefix: '完整用戶端設定與 Obsidian 排除說明見 ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: '。',
  },
  en: {
    sectionTitle: 'MCP Server',
    sectionDescription: 'Let AI assistants learn from your non-private boards, notes, highlights, and bookmarks through a local read-only MCP server and Agent Skill.',
    privacyBadgeDefault: 'Privacy Wall Active · Auto-excludes private folders',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `Excluding ${privateBoards} private board${privateBoards === 1 ? '' : 's'} · ${privateFolders} private bookmark folder${privateFolders === 1 ? '' : 's'}`,
    configCardTitle: 'Local MCP Server Config',
    configCardBadge: 'MCP stdio',
    configRowLabel: 'Copy client config JSON',
    configRowDescription: 'Ready to paste into Claude Code, Codex, Cursor, or Antigravity. Update the placeholder paths to your local files.',
    copyConfigButton: 'Copy MCP config',
    copiedConfigButton: 'Copied',
    showConfigButton: 'Preview JSON',
    hideConfigButton: 'Hide JSON',
    copySuccess: 'Copied MCP config JSON. Replace the placeholder paths with your local paths.',
    copyFailed: 'Could not copy to clipboard. Open Preview JSON to copy manually.',
    skillCardTitle: 'Companion Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillRowLabel: 'Download DotMark knowledge skill',
    skillRowDescription: 'Downloads the latest skills/dotmark-knowledge/SKILL.md from GitHub. Place it in your agent skills folder (e.g. ~/.agents/skills/dotmark-knowledge/).',
    viewSkillOnGithubButton: 'View on GitHub',
    downloadSkillButton: 'Download Skill',
    downloadingSkillButton: 'Downloading…',
    skillDownloadSuccess: 'Downloaded SKILL.md from GitHub. Move it into ~/.agents/skills/dotmark-knowledge/.',
    skillDownloadFailed: 'Could not download SKILL.md from GitHub. Check your connection or use "View on GitHub" to save it manually.',
    docsHintPrefix: 'See ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: ' for Claude Code, Codex, Cursor, Antigravity, and Obsidian exclusion guides.',
  },
  ja: {
    sectionTitle: 'MCP サーバー',
    sectionDescription: 'ローカル読み取り専用の MCP サーバーと Agent Skill により、非プライベートのボード・ノート・ブックマークを AI に安全に共有できます。',
    privacyBadgeDefault: 'プライバシー隔離有効 · 非公開フォルダ自動除外',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `非公開ボード ${privateBoards} 件・非公開ブックマークフォルダ ${privateFolders} 件を自動除外`,
    configCardTitle: 'ローカル MCP サーバー設定',
    configCardBadge: 'MCP stdio',
    configRowLabel: 'クライアント設定 JSON をコピー',
    configRowDescription: 'Claude Code・Codex・Cursor・Antigravity にそのまま貼り付けられます。ローカルのパスに置き換えて使用してください。',
    copyConfigButton: 'MCP 設定をコピー',
    copiedConfigButton: 'コピー済み',
    showConfigButton: 'JSON を表示',
    hideConfigButton: 'JSON を隠す',
    copySuccess: 'MCP 設定 JSON をコピーしました。パスをローカル環境に合わせて置き換えてください。',
    copyFailed: 'クリップボードにコピーできませんでした。JSON プレビューから手動でコピーしてください。',
    skillCardTitle: '付属 Agent Skill',
    skillCardBadge: 'SKILL.md',
    skillRowLabel: 'DotMark ナレッジ Skill をダウンロード',
    skillRowDescription: 'GitHub の最新の skills/dotmark-knowledge/SKILL.md を取得します。エージェントのスキルディレクトリ（例: ~/.agents/skills/dotmark-knowledge/）に配置してください。',
    viewSkillOnGithubButton: 'GitHub で見る',
    downloadSkillButton: 'Skill をダウンロード',
    downloadingSkillButton: 'ダウンロード中…',
    skillDownloadSuccess: 'GitHub から SKILL.md をダウンロードしました。~/.agents/skills/dotmark-knowledge/ に配置してください。',
    skillDownloadFailed: 'GitHub から SKILL.md をダウンロードできませんでした。通信環境を確認するか、「GitHub で見る」から手動で保存してください。',
    docsHintPrefix: 'Claude Code・Codex・Cursor・Antigravity の詳細設定や Obsidian 除外手順は ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: ' を参照してください。',
  },
  es: {
    sectionTitle: 'Servidor MCP',
    sectionDescription: 'Permite que los asistentes de IA aprendan de tus tableros, notas, destacados y marcadores no privados mediante un servidor MCP local de solo lectura y Agent Skill.',
    privacyBadgeDefault: 'Muro de privacidad activo · Excluye carpetas privadas',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `Excluyendo ${privateBoards} tablero${privateBoards === 1 ? '' : 's'} privado${privateBoards === 1 ? '' : 's'} · ${privateFolders} carpeta${privateFolders === 1 ? '' : 's'} privada${privateFolders === 1 ? '' : 's'}`,
    configCardTitle: 'Configuración del servidor MCP local',
    configCardBadge: 'MCP stdio',
    configRowLabel: 'Copiar JSON de configuración',
    configRowDescription: 'Listo para pegar en Claude Code, Codex, Cursor o Antigravity. Sustituye las rutas de ejemplo por tus rutas locales.',
    copyConfigButton: 'Copiar config MCP',
    copiedConfigButton: 'Copiado',
    showConfigButton: 'Ver JSON',
    hideConfigButton: 'Ocultar JSON',
    copySuccess: 'JSON de configuración MCP copiado. Reemplaza las rutas de ejemplo por tus rutas locales.',
    copyFailed: 'No se pudo copiar al portapapeles. Abre Ver JSON para copiar manualmente.',
    skillCardTitle: 'Agent Skill complementario',
    skillCardBadge: 'SKILL.md',
    skillRowLabel: 'Descargar Skill de DotMark',
    skillRowDescription: 'Descarga la última versión de skills/dotmark-knowledge/SKILL.md desde GitHub. Colócala en tu carpeta de skills (p. ej. ~/.agents/skills/dotmark-knowledge/).',
    viewSkillOnGithubButton: 'Ver en GitHub',
    downloadSkillButton: 'Descargar Skill',
    downloadingSkillButton: 'Descargando…',
    skillDownloadSuccess: 'SKILL.md descargado desde GitHub. Colócalo en ~/.agents/skills/dotmark-knowledge/.',
    skillDownloadFailed: 'No se pudo descargar SKILL.md desde GitHub. Comprueba tu conexión o usa «Ver en GitHub» para guardarlo manualmente.',
    docsHintPrefix: 'Consulta ',
    docsHintLinkLabel: 'mcp/README.md',
    docsHintSuffix: ' para las guías de Claude Code, Codex, Cursor, Antigravity y exclusión de Obsidian.',
  },
};
