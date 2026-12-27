import type { Language } from '../core/db/types';

export interface SettingsMcpMessages {
  sectionTitle: string;
  sectionDescription: string;
  privacyBadgeDefault: string;
  privacyBadgeCounts: (privateBoards: number, privateFolders: number) => string;
  exportCardTitle: string;
  exportCardBadge: string;
  exportRowLabel: string;
  exportRowDescription: string;
  exportButton: string;
  exportingButton: string;
  exportSuccess: (
    items: number,
    boards: number,
    notes: number,
    bookmarks: number,
    skippedBoards: number,
    skippedFolders: number,
  ) => string;
  exportSuccessBookmarksOmitted: (
    items: number,
    boards: number,
    notes: number,
    skippedBoards: number,
    skippedFolders: number,
  ) => string;
  exportFailed: string;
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
  skillHint: string;
}

export const settingsMcpMessages: Record<Language, SettingsMcpMessages> = {
  'zh-CN': {
    sectionTitle: 'AI 知识库与 MCP / Skills',
    sectionDescription: '通过本地只读 MCP 服务与 Agent Skill 让 AI 安全学习并使用你的非隐私收藏与笔记，全程零云端上传。',
    privacyBadgeDefault: '已开启隐私隔离 · 自动排除隐私目录',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `已排除 ${privateBoards} 个隐私看板 · ${privateFolders} 个隐私书签夹`,
    exportCardTitle: 'AI 知识快照',
    exportCardBadge: 'dotmark-ai-knowledge.json',
    exportRowLabel: '导出脱敏知识包',
    exportRowDescription: '包含非隐私看板、网页、Markdown 笔记、段落高亮与非隐私书签；自动剔除隐私模式目录、阅读位置与本地密钥。',
    exportButton: '导出知识快照',
    exportingButton: '导出中…',
    exportSuccess: (items, boards, notes, bookmarks, skippedBoards, skippedFolders) =>
      `已导出 ${items} 个网页、${boards} 个看板、${notes} 篇笔记与 ${bookmarks} 条书签（已自动跳过 ${skippedBoards} 个隐私看板、${skippedFolders} 个隐私书签夹）。`,
    exportSuccessBookmarksOmitted: (items, boards, notes, skippedBoards, skippedFolders) =>
      `已导出 ${items} 个网页、${boards} 个看板与 ${notes} 篇笔记（因未授予书签权限以核验 ${skippedFolders} 个隐私书签夹，已安全跳过书签导出，并跳过 ${skippedBoards} 个隐私看板）。`,
    exportFailed: '导出 AI 知识快照失败，请重试。',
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
    skillHint: '配套 Agent Skill 位于 skills/dotmark-knowledge/SKILL.md，完整客户端配置与 Obsidian 排除说明见 mcp/README.md。',
  },
  'zh-TW': {
    sectionTitle: 'AI 知識庫與 MCP / Skills',
    sectionDescription: '透過本機唯讀 MCP 服務與 Agent Skill 讓 AI 安全學習並使用你的非隱私收藏與筆記，全程零雲端上傳。',
    privacyBadgeDefault: '已開啟隱私隔離 · 自動排除隱私目錄',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `已排除 ${privateBoards} 個隱私看板 · ${privateFolders} 個隱私書籤夾`,
    exportCardTitle: 'AI 知識快照',
    exportCardBadge: 'dotmark-ai-knowledge.json',
    exportRowLabel: '匯出安全知識包',
    exportRowDescription: '包含非隱私看板、網頁、Markdown 筆記、段落高亮與非隱私書籤；自動剔除隱私模式目錄、閱讀位置與本機金鑰。',
    exportButton: '匯出知識快照',
    exportingButton: '匯出中…',
    exportSuccess: (items, boards, notes, bookmarks, skippedBoards, skippedFolders) =>
      `已匯出 ${items} 個網頁、${boards} 個看板、${notes} 篇筆記與 ${bookmarks} 筆書籤（已自動略過 ${skippedBoards} 個隱私看板、${skippedFolders} 個隱私書籤夾）。`,
    exportSuccessBookmarksOmitted: (items, boards, notes, skippedBoards, skippedFolders) =>
      `已匯出 ${items} 個網頁、${boards} 個看板與 ${notes} 篇筆記（因未授予書籤權限以核驗 ${skippedFolders} 個隱私書籤夾，已安全略過書籤匯出，並略過 ${skippedBoards} 個隱私看板）。`,
    exportFailed: '匯出 AI 知識快照失敗，請重試。',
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
    skillHint: '配套 Agent Skill 位於 skills/dotmark-knowledge/SKILL.md，完整用戶端設定與 Obsidian 排除說明見 mcp/README.md。',
  },
  en: {
    sectionTitle: 'AI Knowledge & MCP / Skills',
    sectionDescription: 'Let AI assistants learn from your non-private boards, notes, highlights, and bookmarks through a local read-only MCP server and Agent Skill.',
    privacyBadgeDefault: 'Privacy Wall Active · Auto-excludes private folders',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `Excluding ${privateBoards} private board${privateBoards === 1 ? '' : 's'} · ${privateFolders} private bookmark folder${privateFolders === 1 ? '' : 's'}`,
    exportCardTitle: 'AI Knowledge Snapshot',
    exportCardBadge: 'dotmark-ai-knowledge.json',
    exportRowLabel: 'Export sanitized knowledge pack',
    exportRowDescription: 'Includes non-private boards, pages, Markdown notes, highlights, and bookmarks. Automatically strips Privacy Mode folders, scroll positions, and local secrets.',
    exportButton: 'Export snapshot',
    exportingButton: 'Exporting…',
    exportSuccess: (items, boards, notes, bookmarks, skippedBoards, skippedFolders) =>
      `Exported ${items} pages, ${boards} boards, ${notes} notes, and ${bookmarks} bookmarks (auto-excluded ${skippedBoards} private boards, ${skippedFolders} private bookmark folders).`,
    exportSuccessBookmarksOmitted: (items, boards, notes, skippedBoards, skippedFolders) =>
      `Exported ${items} pages, ${boards} boards, and ${notes} notes (bookmarks omitted safely because browser bookmark access is required to verify ${skippedFolders} private folders; excluded ${skippedBoards} private boards).`,
    exportFailed: 'Failed to export AI knowledge snapshot. Please try again.',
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
    skillHint: 'Install the companion Agent Skill from skills/dotmark-knowledge/SKILL.md; see mcp/README.md for Claude Code, Codex, Cursor, and Antigravity guides.',
  },
  ja: {
    sectionTitle: 'AI ナレッジ連携（MCP / Skills）',
    sectionDescription: 'ローカル読み取り専用の MCP サーバーと Agent Skill により、非プライベートのボード・ノート・ブックマークを AI に安全に共有できます。',
    privacyBadgeDefault: 'プライバシー隔離有効 · 非公開フォルダ自動除外',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `非公開ボード ${privateBoards} 件・非公開ブックマークフォルダ ${privateFolders} 件を自動除外`,
    exportCardTitle: 'AI ナレッジスナップショット',
    exportCardBadge: 'dotmark-ai-knowledge.json',
    exportRowLabel: 'サニタイズ済みナレッジパックを書き出す',
    exportRowDescription: '非プライベートのボード・ページ・Markdown ノート・ハイライト・ブックマークを含みます。プライバシーモード項目や読書位置・ローカル秘密情報は自動除外されます。',
    exportButton: 'スナップショットを書き出す',
    exportingButton: '書き出し中…',
    exportSuccess: (items, boards, notes, bookmarks, skippedBoards, skippedFolders) =>
      `${items} ページ・${boards} ボード・${notes} ノート・${bookmarks} ブックマークを書き出しました（非公開ボード ${skippedBoards} 件・非公開フォルダ ${skippedFolders} 件を自動除外）。`,
    exportSuccessBookmarksOmitted: (items, boards, notes, skippedBoards, skippedFolders) =>
      `${items} ページ・${boards} ボード・${notes} ノートを書き出しました（非公開フォルダ ${skippedFolders} 件を検証できないためブックマークは安全に省略、非公開ボード ${skippedBoards} 件を除外）。`,
    exportFailed: 'AI ナレッジスナップショットの書き出しに失敗しました。',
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
    skillHint: '付属の Agent Skill は skills/dotmark-knowledge/SKILL.md、詳細な設定手順は mcp/README.md を参照してください。',
  },
  es: {
    sectionTitle: 'Conocimiento IA y MCP / Skills',
    sectionDescription: 'Permite que los asistentes de IA aprendan de tus tableros, notas, destacados y marcadores no privados mediante un servidor MCP local de solo lectura y Agent Skill.',
    privacyBadgeDefault: 'Muro de privacidad activo · Excluye carpetas privadas',
    privacyBadgeCounts: (privateBoards, privateFolders) =>
      `Excluyendo ${privateBoards} tablero${privateBoards === 1 ? '' : 's'} privado${privateBoards === 1 ? '' : 's'} · ${privateFolders} carpeta${privateFolders === 1 ? '' : 's'} privada${privateFolders === 1 ? '' : 's'}`,
    exportCardTitle: 'Instantánea de conocimiento IA',
    exportCardBadge: 'dotmark-ai-knowledge.json',
    exportRowLabel: 'Exportar paquete de conocimiento filtrado',
    exportRowDescription: 'Incluye tableros, páginas, notas Markdown, destacados y marcadores no privados. Excluye automáticamente el Modo Privado, posiciones de lectura y secretos locales.',
    exportButton: 'Exportar instantánea',
    exportingButton: 'Exportando…',
    exportSuccess: (items, boards, notes, bookmarks, skippedBoards, skippedFolders) =>
      `Exportados ${items} páginas, ${boards} tableros, ${notes} notas y ${bookmarks} marcadores (excluidos automáticamente ${skippedBoards} tableros privados y ${skippedFolders} carpetas privadas).`,
    exportSuccessBookmarksOmitted: (items, boards, notes, skippedBoards, skippedFolders) =>
      `Exportados ${items} páginas, ${boards} tableros y ${notes} notas (marcadores omitidos por seguridad al requerir permiso para verificar ${skippedFolders} carpetas privadas; excluidos ${skippedBoards} tableros privados).`,
    exportFailed: 'No se pudo exportar la instantánea de conocimiento IA. Inténtalo de nuevo.',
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
    skillHint: 'El Agent Skill está en skills/dotmark-knowledge/SKILL.md; consulta mcp/README.md para guías de Claude Code, Codex, Cursor y Antigravity.',
  },
};
