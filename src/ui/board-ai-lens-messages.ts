import type { Language } from '../core/db/types';

const en = {
  toggleLabel: 'AI View',
  toggleTooltip: 'Non-destructive AI thematic layout',
  toggleLockedTooltip: 'Configure and test AI API in Settings first',
  bannerBadge: 'AI View',
  bannerNotice: 'Preview only — boards and order stay untouched.',
  regenerate: 'Regenerate',
  regenerating: 'Generating…',
  adoptAll: 'Adopt all',
  adoptGroup: 'Adopt',
  adopting: 'Adopting…',
  adoptedGroup: (name: string, count: number) => `Adopted “${name}” (${count} ${count === 1 ? 'page' : 'pages'}).`,
  adoptedAll: (groups: number, count: number) =>
    `Adopted ${groups} ${groups === 1 ? 'group' : 'groups'} (${count} ${count === 1 ? 'page' : 'pages'}).`,
  adoptFailed: 'Could not adopt group.',
  adoptUndone: 'Undone.',
  undo: 'Undo',
  fallbackGroupName: 'AI Group',
  backToClassic: 'Classic',
  loading: 'Grouping pages by theme…',
  empty: 'No pages to organize here.',
  errorDefault: 'Could not generate AI view.',
  errorQuota: 'AI API quota exceeded.',
  errorContext: 'Too much content for model context.',
  errorAuth: 'Invalid AI API key.',
  errorRateLimit: 'AI API rate limit reached.',
  checkApiAction: 'API settings',
  retryAction: 'Retry',
  cachedHint: 'Cached · 0 tokens',
  itemCount: (count: number) => `${count} ${count === 1 ? 'page' : 'pages'}`,
  openPage: 'Open',
  openNote: 'Note',
  reasonLabel: 'Why',
  adoptAllUnavailableHint: 'Creates sub-groups inside a board, or new boards in All view.',
  modeSwitchLabel: 'View mode',
  modeClassic: 'Classic',
  modeAi: 'AI',
  aiPerspectiveNotice: (assignedCount: number) =>
    assignedCount > 0
      ? `AI View · Sorted ${assignedCount} unsorted ${assignedCount === 1 ? 'page' : 'pages'} without changing your boards.`
      : 'AI View · Everything is already organized.',
  aiVirtualFolderBadge: 'AI',
  aiAssignedCardBadge: 'AI',
  adoptAllLabel: 'Adopt all',
  adoptFolderLabel: 'Save board',
  adoptedPerspective: (movedCount: number, createdFolders: number) =>
    createdFolders > 0
      ? `Adopted: moved ${movedCount} ${movedCount === 1 ? 'page' : 'pages'} and created ${createdFolders} ${createdFolders === 1 ? 'board' : 'boards'}.`
      : `Adopted: moved ${movedCount} ${movedCount === 1 ? 'page' : 'pages'}.`,
  reclassify: 'Reclassify',
  reclassifying: 'Classifying…',
  loadingUnsorted: 'Organizing unsorted pages…',
  aiFolderCount: (count: number) => `${count} AI ${count === 1 ? 'board' : 'boards'}`,
  bookmarkAiNotice: (looseCount: number) =>
    looseCount > 0
      ? `AI View · Sorted ${looseCount} unfiled ${looseCount === 1 ? 'bookmark' : 'bookmarks'} locally. Browser bookmarks untouched.`
      : 'AI View · No unfiled bookmarks. Browser bookmarks untouched.',
  bookmarkAiLoading: 'Sorting unfiled bookmarks…',
  bookmarkAiBadge: 'AI',
  bookmarkAiEmpty: 'No bookmarks here',
  bookmarkAiAllFolders: 'All folders',
  bookmarkAiPermission: 'Allow bookmark access to view favorites',
  bookmarkConsentDeclinedTitle: 'AI bookmark sorting is off',
  bookmarkConsentDeclinedBody: 'Nothing was sent to your AI provider. Turn it on to send bookmark titles, URLs, and folder names for a local-only view — your browser bookmarks stay untouched. Skip if you store private links.',
  bookmarkConsentRetryAction: 'Organize with AI',
};

export type BoardAiLensMessages = typeof en;

const zhCN: BoardAiLensMessages = {
  toggleLabel: 'AI 视图',
  toggleTooltip: 'AI 智能重排，不改动原看板',
  toggleLockedTooltip: '请先在设置中配置并测试 AI API',
  bannerBadge: 'AI 视图',
  bannerNotice: '仅重排预览，不影响原看板与排序',
  regenerate: '重新生成',
  regenerating: '生成中…',
  adoptAll: '全部采纳',
  adoptGroup: '采纳',
  adopting: '采纳中…',
  adoptedGroup: (name: string, count: number) => `已采纳「${name}」（${count} 篇）。`,
  adoptedAll: (groups: number, count: number) => `已采纳 ${groups} 个分组（${count} 篇）。`,
  adoptFailed: '采纳失败，请重试。',
  adoptUndone: '已撤销。',
  undo: '撤销',
  fallbackGroupName: 'AI 分组',
  backToClassic: '返回传统',
  loading: '正在分析并生成主题分组…',
  empty: '暂无可整理的页面。',
  errorDefault: '无法生成 AI 视图，请重试。',
  errorQuota: 'AI API 额度不足，请检查余额。',
  errorContext: '内容超出模型上下文上限。',
  errorAuth: 'AI API Key 无效或未授权。',
  errorRateLimit: 'AI API 请求受限，请稍后重试。',
  checkApiAction: '检查 API',
  retryAction: '重试',
  cachedHint: '本地缓存 · 零消耗',
  itemCount: (count: number) => `${count} 篇`,
  openPage: '打开',
  openNote: '笔记',
  reasonLabel: '理由',
  adoptAllUnavailableHint: '项目内建子分组，全局视图建新看板。',
  modeSwitchLabel: '视图模式',
  modeClassic: '传统',
  modeAi: 'AI',
  aiPerspectiveNotice: (assignedCount: number) =>
    assignedCount > 0
      ? `AI 视图 · 已整理 ${assignedCount} 条未归类内容，不影响原看板。`
      : 'AI 视图 · 暂无未整理内容。',
  aiVirtualFolderBadge: 'AI 新建',
  aiAssignedCardBadge: 'AI 归类',
  adoptAllLabel: '采纳分类',
  adoptFolderLabel: '采纳看板',
  adoptedPerspective: (movedCount: number, createdFolders: number) =>
    createdFolders > 0
      ? `已采纳：归类 ${movedCount} 篇，新建 ${createdFolders} 个看板。`
      : `已采纳：已归类 ${movedCount} 篇。`,
  reclassify: '重新分类',
  reclassifying: '分类中…',
  loadingUnsorted: '正在归类未整理网页…',
  aiFolderCount: (count: number) => `${count} 个 AI 看板`,
  bookmarkAiNotice: (looseCount: number) =>
    looseCount > 0
      ? `AI 视图 · 已本地整理 ${looseCount} 条散落书签，不改动浏览器书签。`
      : 'AI 视图 · 根目录暂无散落书签，不改动浏览器书签。',
  bookmarkAiLoading: '正在整理散落书签…',
  bookmarkAiBadge: 'AI',
  bookmarkAiEmpty: '暂无书签',
  bookmarkAiAllFolders: '全部目录',
  bookmarkAiPermission: '授权访问以查看书签',
  bookmarkConsentDeclinedTitle: 'AI 书签整理未开启',
  bookmarkConsentDeclinedBody: '尚未向 AI 发送任何书签。开启后将发送书签标题、链接和目录名以生成本地视图，不会修改浏览器书签（如含隐私链接请谨慎）。',
  bookmarkConsentRetryAction: 'AI 整理',
};

const zhTW: BoardAiLensMessages = {
  toggleLabel: 'AI 檢視',
  toggleTooltip: 'AI 智慧重排，不改動原看板',
  toggleLockedTooltip: '請先在設定中配置並測試 AI API',
  bannerBadge: 'AI 檢視',
  bannerNotice: '僅重排預覽，不影響原看板與排序',
  regenerate: '重新生成',
  regenerating: '生成中…',
  adoptAll: '全部採用',
  adoptGroup: '採用',
  adopting: '採用中…',
  adoptedGroup: (name: string, count: number) => `已採用「${name}」（${count} 篇）。`,
  adoptedAll: (groups: number, count: number) => `已採用 ${groups} 個分組（${count} 篇）。`,
  adoptFailed: '採用失敗，請重試。',
  adoptUndone: '已復原。',
  undo: '復原',
  fallbackGroupName: 'AI 分組',
  backToClassic: '返回傳統',
  loading: '正在分析並生成主題分組…',
  empty: '尚無可整理的頁面。',
  errorDefault: '無法生成 AI 檢視，請重試。',
  errorQuota: 'AI API 額度不足，請檢查餘額。',
  errorContext: '內容超出模型上下文上限。',
  errorAuth: 'AI API Key 無效或未授權。',
  errorRateLimit: 'AI API 請求受限，請稍後再試。',
  checkApiAction: '檢查 API',
  retryAction: '重試',
  cachedHint: '本機快取 · 零消耗',
  itemCount: (count: number) => `${count} 篇`,
  openPage: '開啟',
  openNote: '筆記',
  reasonLabel: '理由',
  adoptAllUnavailableHint: '專案內建子分組，全域檢視建新看板。',
  modeSwitchLabel: '檢視模式',
  modeClassic: '傳統',
  modeAi: 'AI',
  aiPerspectiveNotice: (assignedCount: number) =>
    assignedCount > 0
      ? `AI 檢視 · 已整理 ${assignedCount} 筆未歸類內容，不影響原看板。`
      : 'AI 檢視 · 尚無未整理內容。',
  aiVirtualFolderBadge: 'AI 新增',
  aiAssignedCardBadge: 'AI 歸類',
  adoptAllLabel: '採用分類',
  adoptFolderLabel: '採用看板',
  adoptedPerspective: (movedCount: number, createdFolders: number) =>
    createdFolders > 0
      ? `已採用：歸類 ${movedCount} 篇，新增 ${createdFolders} 個看板。`
      : `已採用：已歸類 ${movedCount} 篇。`,
  reclassify: '重新分類',
  reclassifying: '分類中…',
  loadingUnsorted: '正在歸類未整理網頁…',
  aiFolderCount: (count: number) => `${count} 個 AI 看板`,
  bookmarkAiNotice: (looseCount: number) =>
    looseCount > 0
      ? `AI 檢視 · 已本機整理 ${looseCount} 筆零散書籤，不改動瀏覽器書籤。`
      : 'AI 檢視 · 根目錄尚無零散書籤，不改動瀏覽器書籤。',
  bookmarkAiLoading: '正在整理零散書籤…',
  bookmarkAiBadge: 'AI',
  bookmarkAiEmpty: '尚無書籤',
  bookmarkAiAllFolders: '全部目錄',
  bookmarkAiPermission: '授權存取以檢視書籤',
  bookmarkConsentDeclinedTitle: 'AI 書籤整理未開啟',
  bookmarkConsentDeclinedBody: '尚未向 AI 傳送任何書籤。開啟後將傳送書籤標題、連結與目錄名以生成本機檢視，不會修改瀏覽器書籤（如含隱私連結請謹慎）。',
  bookmarkConsentRetryAction: 'AI 整理',
};

const ja: BoardAiLensMessages = {
  toggleLabel: 'AI ビュー',
  toggleTooltip: '元のボードを変えずに AI でテーマ別表示',
  toggleLockedTooltip: '先に設定で AI API を構成・テストしてください',
  bannerBadge: 'AI ビュー',
  bannerNotice: 'プレビュー表示のみ・元のボードと並び順は変更されません。',
  regenerate: '再生成',
  regenerating: '生成中…',
  adoptAll: 'すべて採用',
  adoptGroup: '採用',
  adopting: '採用中…',
  adoptedGroup: (name: string, count: number) => `「${name}」を採用しました（${count} 件）。`,
  adoptedAll: (groups: number, count: number) => `${groups} 個のグループ（${count} 件）を採用しました。`,
  adoptFailed: 'グループを採用できませんでした。',
  adoptUndone: '取り消しました。',
  undo: '元に戻す',
  fallbackGroupName: 'AI グループ',
  backToClassic: '通常ビュー',
  loading: 'テーマ別に整理しています…',
  empty: '整理対象のページがありません。',
  errorDefault: 'AI ビューを生成できませんでした。',
  errorQuota: 'AI API の残高・上限に達しました。',
  errorContext: '内容がモデルのトークン上限を超えています。',
  errorAuth: 'AI API キーが無効です。',
  errorRateLimit: 'AI API のレート制限に達しました。',
  checkApiAction: 'API 設定',
  retryAction: '再試行',
  cachedHint: 'キャッシュ済み · 0 トークン',
  itemCount: (count: number) => `${count} 件`,
  openPage: '開く',
  openNote: 'メモ',
  reasonLabel: '理由',
  adoptAllUnavailableHint: 'ボード内ではサブグループ、全体表示では新規ボードとして採用します。',
  modeSwitchLabel: '表示モード',
  modeClassic: '通常',
  modeAi: 'AI',
  aiPerspectiveNotice: (assignedCount: number) =>
    assignedCount > 0
      ? `AI ビュー · 未整理の ${assignedCount} 件を仮分類しました（元データは変更なし）。`
      : 'AI ビュー · 未整理のページはありません。',
  aiVirtualFolderBadge: 'AI 新規',
  aiAssignedCardBadge: 'AI 分類',
  adoptAllLabel: '分類を採用',
  adoptFolderLabel: 'ボード作成',
  adoptedPerspective: (movedCount: number, createdFolders: number) =>
    createdFolders > 0
      ? `採用完了：${movedCount} 件を移動し、${createdFolders} 個のボードを作成しました。`
      : `採用完了：${movedCount} 件を既存のボードに移動しました。`,
  reclassify: '再分類',
  reclassifying: '分類中…',
  loadingUnsorted: '未整理のページを分類しています…',
  aiFolderCount: (count: number) => `${count} 個の AI ボード`,
  bookmarkAiNotice: (looseCount: number) =>
    looseCount > 0
      ? `AI ビュー · 未分類のブックマーク ${looseCount} 件をローカル整理しました（ブラウザ側は変更なし）。`
      : 'AI ビュー · 未分類のブックマークはありません（ブラウザ側は変更なし）。',
  bookmarkAiLoading: '未分類のブックマークを整理しています…',
  bookmarkAiBadge: 'AI',
  bookmarkAiEmpty: 'ブックマークはありません',
  bookmarkAiAllFolders: 'すべてのフォルダ',
  bookmarkAiPermission: '表示にはブックマークへのアクセス許可が必要です',
  bookmarkConsentDeclinedTitle: 'AI ブックマーク整理はオフです',
  bookmarkConsentDeclinedBody: 'ブックマーク情報は送信されていません。有効にするとタイトル・URL・フォルダ名を AI に送信してローカル表示を作成します（ブラウザ側は変更なし）。機密リンクがある場合はオフのままにしてください。',
  bookmarkConsentRetryAction: 'AI 整理',
};

const es: BoardAiLensMessages = {
  toggleLabel: 'Vista IA',
  toggleTooltip: 'Vista temática con IA sin alterar tus tableros',
  toggleLockedTooltip: 'Configura y prueba tu API de IA en Ajustes',
  bannerBadge: 'Vista IA',
  bannerNotice: 'Solo vista previa: tus tableros y orden no cambian.',
  regenerate: 'Regenerar',
  regenerating: 'Generando…',
  adoptAll: 'Adoptar todo',
  adoptGroup: 'Adoptar',
  adopting: 'Adoptando…',
  adoptedGroup: (name: string, count: number) => `“${name}” adoptado (${count} ${count === 1 ? 'página' : 'páginas'}).`,
  adoptedAll: (groups: number, count: number) =>
    `${groups} ${groups === 1 ? 'grupo adoptado' : 'grupos adoptados'} (${count} ${count === 1 ? 'página' : 'páginas'}).`,
  adoptFailed: 'No se pudo adoptar el grupo.',
  adoptUndone: 'Deshecho.',
  undo: 'Deshacer',
  fallbackGroupName: 'Grupo IA',
  backToClassic: 'Clásica',
  loading: 'Agrupando páginas por tema…',
  empty: 'No hay páginas para organizar.',
  errorDefault: 'No se pudo generar la vista IA.',
  errorQuota: 'Cuota de API de IA agotada.',
  errorContext: 'Demasiado contenido para el contexto del modelo.',
  errorAuth: 'Clave de API de IA inválida.',
  errorRateLimit: 'Límite de solicitudes de IA alcanzado.',
  checkApiAction: 'Ajustes de API',
  retryAction: 'Reintentar',
  cachedHint: 'En caché · 0 tokens',
  itemCount: (count: number) => `${count} ${count === 1 ? 'página' : 'páginas'}`,
  openPage: 'Abrir',
  openNote: 'Nota',
  reasonLabel: 'Motivo',
  adoptAllUnavailableHint: 'Crea subgrupos dentro de un tablero o tableros nuevos en Todo.',
  modeSwitchLabel: 'Modo de vista',
  modeClassic: 'Clásica',
  modeAi: 'IA',
  aiPerspectiveNotice: (assignedCount: number) =>
    assignedCount > 0
      ? `Vista IA · ${assignedCount} ${assignedCount === 1 ? 'página sin clasificar organizada' : 'páginas sin clasificar organizadas'} sin alterar tus tableros.`
      : 'Vista IA · Todo está organizado.',
  aiVirtualFolderBadge: 'Nueva IA',
  aiAssignedCardBadge: 'IA',
  adoptAllLabel: 'Adoptar todo',
  adoptFolderLabel: 'Crear tablero',
  adoptedPerspective: (movedCount: number, createdFolders: number) =>
    createdFolders > 0
      ? `Adoptado: ${movedCount} ${movedCount === 1 ? 'página movida' : 'páginas movidas'} y ${createdFolders} ${createdFolders === 1 ? 'tablero creado' : 'tableros creados'}.`
      : `Adoptado: ${movedCount} ${movedCount === 1 ? 'página movida' : 'páginas movidas'}.`,
  reclassify: 'Reclasificar',
  reclassifying: 'Clasificando…',
  loadingUnsorted: 'Clasificando páginas sin clasificar…',
  aiFolderCount: (count: number) => `${count} ${count === 1 ? 'tablero IA' : 'tableros IA'}`,
  bookmarkAiNotice: (looseCount: number) =>
    looseCount > 0
      ? `Vista IA · ${looseCount} ${looseCount === 1 ? 'marcador suelto organizado' : 'marcadores sueltos organizados'} en local. Tus marcadores no cambian.`
      : 'Vista IA · Sin marcadores sueltos. Tus marcadores no cambian.',
  bookmarkAiLoading: 'Organizando marcadores sueltos…',
  bookmarkAiBadge: 'IA',
  bookmarkAiEmpty: 'Sin marcadores aquí',
  bookmarkAiAllFolders: 'Todas las carpetas',
  bookmarkAiPermission: 'Permite acceso para ver tus marcadores',
  bookmarkConsentDeclinedTitle: 'Organización IA de marcadores desactivada',
  bookmarkConsentDeclinedBody: 'No se ha enviado nada a tu proveedor de IA. Actívalo para analizar títulos, URL y carpetas en una vista local sin alterar tus marcadores. Omítelo si guardas enlaces privados.',
  bookmarkConsentRetryAction: 'Organizar con IA',
};

export const boardAiLensMessages: Record<Language, BoardAiLensMessages> = {
  en,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  ja,
  es,
};
