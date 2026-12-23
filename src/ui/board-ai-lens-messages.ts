import type { Language } from '../core/db/types';

const en = {
  toggleLabel: 'AI View',
  toggleTooltip: 'Switch to non-destructive AI thematic layout',
  toggleLockedTooltip: 'Configure and verify AI API in Settings first',
  bannerBadge: 'AI View',
  bannerNotice: 'Read-only thematic projection — your boards, groups and order remain untouched.',
  regenerate: 'Regenerate',
  regenerating: 'Generating…',
  adoptAll: 'Adopt as groups',
  adoptGroup: 'Adopt group',
  adopting: 'Adopting…',
  adoptedGroup: (name: string, count: number) => `Adopted “${name}” (${count} ${count === 1 ? 'page' : 'pages'}).`,
  adoptedAll: (groups: number, count: number) =>
    `Adopted ${groups} ${groups === 1 ? 'group' : 'groups'} (${count} ${count === 1 ? 'page' : 'pages'}).`,
  adoptFailed: 'Could not adopt AI group. Try again.',
  adoptUndone: 'Adoption undone.',
  undo: 'Undo',
  fallbackGroupName: 'AI Group',
  backToClassic: 'Classic view',
  loading: 'Analyzing pages and clustering by theme…',
  empty: 'No saved pages in this view to organize with AI.',
  errorDefault: 'Could not generate AI view. Try again.',
  errorQuota: 'AI API quota or balance exhausted.',
  errorContext: 'Too many pages or tokens for this model context.',
  errorAuth: 'AI API key is invalid or unauthorized.',
  errorRateLimit: 'AI API rate limit reached. Try again later.',
  checkApiAction: 'Check API',
  retryAction: 'Try again',
  cachedHint: 'Cached projection · 0 tokens used',
  itemCount: (count: number) => `${count} ${count === 1 ? 'page' : 'pages'}`,
  openPage: 'Open page',
  openNote: 'Open note',
  reasonLabel: 'AI rationale',
  adoptAllUnavailableHint: 'Open a specific project board to adopt as sub-groups, or adopt as new project boards.',
  modeSwitchLabel: 'Board mode',
  modeClassic: 'Classic',
  modeAi: 'AI',
  aiPerspectiveNotice: (assignedCount: number) =>
    assignedCount > 0
      ? `AI perspective · ${assignedCount} unsorted ${assignedCount === 1 ? 'page' : 'pages'} organized into project folders without changing your classic board.`
      : 'AI perspective · All pages are already organized into project folders.',
  aiVirtualFolderBadge: 'AI folder',
  aiAssignedCardBadge: 'AI classified',
  adoptAllLabel: 'Adopt classification',
  adoptFolderLabel: 'Save as real folder',
  adoptedPerspective: (movedCount: number, createdFolders: number) =>
    createdFolders > 0
      ? `Adopted AI classification: moved ${movedCount} ${movedCount === 1 ? 'page' : 'pages'} and created ${createdFolders} ${createdFolders === 1 ? 'project folder' : 'project folders'}.`
      : `Adopted AI classification: moved ${movedCount} ${movedCount === 1 ? 'page' : 'pages'} into existing project folders.`,
  reclassify: 'Reclassify',
  reclassifying: 'Classifying…',
  loadingUnsorted: 'Classifying unsorted pages into project folders…',
  aiFolderCount: (count: number) => `${count} AI ${count === 1 ? 'folder' : 'folders'}`,
  bookmarkAiNotice: (looseCount: number) =>
    looseCount > 0
      ? `AI perspective · Organized ${looseCount} loose root ${looseCount === 1 ? 'bookmark' : 'bookmarks'} locally. Browser bookmarks are untouched.`
      : 'AI perspective · No loose root bookmarks to organize. Local AI view is independent of browser bookmarks.',
  bookmarkAiLoading: 'Classifying loose bookmarks from Bookmarks bar & Other bookmarks…',
  bookmarkAiBadge: 'AI',
  bookmarkAiEmpty: 'No bookmarks in this folder',
  bookmarkAiAllFolders: 'All bookmark folders',
  bookmarkAiPermission: 'Allow browser bookmark access first to view favorites',
  bookmarkConsentTitle: 'Data security notice',
  bookmarkConsentBody: 'AI favorites organization sends your bookmark titles, URLs, and folder names to your configured AI provider for analysis. Your browser bookmarks will not be modified, but please proceed carefully if your favorites include internal, private, or sensitive links.',
  bookmarkConsentDecline: 'Not now',
  bookmarkConsentConfirm: 'Confirm & organize',
  bookmarkConsentDeclinedTitle: 'AI favorites organization not enabled for data security',
  bookmarkConsentDeclinedBody: 'No bookmark links have been sent to your AI provider. Your favorites stay strictly local.',
  bookmarkConsentRetryAction: 'Organize with AI again',
};

export type BoardAiLensMessages = typeof en;

const zhCN: BoardAiLensMessages = {
  toggleLabel: 'AI 视图',
  toggleTooltip: '切换为 AI 智能排版视图（不影响原有看板与排序）',
  toggleLockedTooltip: '请先在设置中配置并测试连通 AI API',
  bannerBadge: 'AI 视图',
  bannerNotice: '仅智能重排展示，不影响原有看板与排序',
  regenerate: '重新生成',
  regenerating: '生成中…',
  adoptAll: '采纳为真实分组',
  adoptGroup: '采纳此分组',
  adopting: '采纳中…',
  adoptedGroup: (name: string, count: number) => `已采纳「${name}」（${count} 篇）。`,
  adoptedAll: (groups: number, count: number) => `已采纳 ${groups} 个分组（共 ${count} 篇）。`,
  adoptFailed: '采纳分组失败，请稍后重试。',
  adoptUndone: '已撤销采纳。',
  undo: '撤销',
  fallbackGroupName: 'AI 分组',
  backToClassic: '返回传统视图',
  loading: '正在分析当前页面并生成 AI 主题分组…',
  empty: '当前视图暂无可分析的收藏页面。',
  errorDefault: '无法生成 AI 视图，请稍后重试。',
  errorQuota: 'AI API 余额或额度不足，请检查账号余额。',
  errorContext: '当前页面内容超出模型 Token 上下文上限。',
  errorAuth: 'AI API Key 失效或未授权，请重新检查配置。',
  errorRateLimit: 'AI API 请求频率受限，请稍后再试。',
  checkApiAction: '去检查 API',
  retryAction: '重试',
  cachedHint: '已命中本地缓存 · 零 Token 消耗',
  itemCount: (count: number) => `${count} 篇`,
  openPage: '打开网页',
  openNote: '打开笔记',
  reasonLabel: '归类理由',
  adoptAllUnavailableHint: '在具体项目内将创建虚线子分组，在全局视图将创建项目看板。',
  modeSwitchLabel: '视图模式',
  modeClassic: '传统',
  modeAi: 'AI',
  aiPerspectiveNotice: (assignedCount: number) =>
    assignedCount > 0
      ? `AI 视角 · 已将 ${assignedCount} 条未整理内容智能归类到项目文件夹，不影响原看板数据。`
      : 'AI 视角 · 当前暂无未整理内容，全部项目已整齐归类。',
  aiVirtualFolderBadge: 'AI 生成',
  aiAssignedCardBadge: 'AI 归类',
  adoptAllLabel: '采纳分类',
  adoptFolderLabel: '采纳为真实项目',
  adoptedPerspective: (movedCount: number, createdFolders: number) =>
    createdFolders > 0
      ? `已采纳 AI 分类：归类 ${movedCount} 篇网页，并新建 ${createdFolders} 个项目文件夹。`
      : `已采纳 AI 分类：已将 ${movedCount} 篇网页归入现有项目文件夹。`,
  reclassify: '重新分类',
  reclassifying: '分类中…',
  loadingUnsorted: '正在将未整理网页智能归类到项目文件夹…',
  aiFolderCount: (count: number) => `${count} 个 AI 文件夹`,
  bookmarkAiNotice: (looseCount: number) =>
    looseCount > 0
      ? `AI 视角 · 已本地整理 ${looseCount} 条散落书签，与浏览器收藏夹完全独立，不会改动浏览器书签。`
      : 'AI 视角 · 书签栏与其他书签根目录暂无散落书签（与浏览器收藏夹独立）。',
  bookmarkAiLoading: '正在本地整理书签栏与其他书签的散落书签…',
  bookmarkAiBadge: 'AI 归类',
  bookmarkAiEmpty: '当前文件夹暂无书签',
  bookmarkAiAllFolders: '全部书签目录',
  bookmarkAiPermission: '请先授予浏览器书签权限以查看收藏夹',
  bookmarkConsentTitle: '数据安全提醒',
  bookmarkConsentBody: 'AI 整理收藏夹需要将书签标题、链接及文件夹名称发送给你所配置的 AI 服务商进行分析。此操作不会修改浏览器原有书签，但如果收藏夹中包含公司内网、账号凭证或隐私链接，请谨慎开启。',
  bookmarkConsentDecline: '暂不使用',
  bookmarkConsentConfirm: '确认并整理',
  bookmarkConsentDeclinedTitle: '已因数据安全暂未启用 AI 收藏夹整理',
  bookmarkConsentDeclinedBody: '未向 AI 服务商发送任何书签链接，你的收藏夹数据完全保留在本地。',
  bookmarkConsentRetryAction: '再次 AI 整理',
};

export const boardAiLensMessages: Record<Language, BoardAiLensMessages> = {
  en,
  'zh-CN': zhCN,
};
