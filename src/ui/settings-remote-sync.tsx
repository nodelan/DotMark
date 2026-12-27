import { useEffect, useId, useRef, useState } from 'react';
import type { Language } from '../core/db/types';
import type { AiSyncFieldKey, ParsedAiSyncConfig } from '../core/sync/ai-setup-prompt';
import {
  DEFAULT_REMOTE_SYNC_SCOPE,
  disconnectRemoteProvider,
  getRemoteSyncConfig,
  getRequiredOriginPattern,
  requestRemoteConnectionTest,
  requestRemoteInitialInspect,
  requestRemoteSyncRun,
  saveGitConfig,
  saveWebDavConfig,
  type RemoteSyncConfigExportDraft,
} from '../core/sync/remote-sync';
import type {
  GitConfigInput,
  GitProviderKind,
  RemoteInitialSyncContext,
  RemoteProviderKind,
  RemoteSyncConfigState,
  RemoteSyncResult,
  RemoteSyncScope,
  WebDavConfigInput,
} from '../core/sync/remote-types';
import { settingsMessages, type SettingsMessages } from './board-messages';
import { useMountedRef } from './library-hooks';
import { InlineSvg, PopupIcon } from './popup-parts';
import { SettingsFeedbackLine, SettingsRow } from './settings-confirm-modal';
import { SettingsRemoteSyncAiHelper } from './settings-remote-sync-ai-helper';
import type { SettingsFeedback } from './settings-transfer-helpers';

const GIT_PLATFORMS: readonly GitProviderKind[] = ['github', 'gitea', 'gitlab'];
const GIT_DEFAULT_BASE_URLS: Record<GitProviderKind, string> = {
  github: 'https://api.github.com',
  gitea: '',
  gitlab: 'https://gitlab.com/api/v4',
};

function normalizedOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return '';
  }
}

function GitPlatformIcon({ kind }: { kind: GitProviderKind }) {
  if (kind === 'github') {
    return (
      <InlineSvg className="settings-platform-icon" strokeWidth={1.75}>
        <path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />
      </InlineSvg>
    );
  }
  if (kind === 'gitlab') {
    return (
      <InlineSvg className="settings-platform-icon" strokeWidth={1.75}>
        <path d="m22 13.3-10 7.2-10-7.2 2.6-8.8a.6.6 0 0 1 1.15 0L8 11h8l2.25-6.5a.6.6 0 0 1 1.15 0L22 13.3Z" />
      </InlineSvg>
    );
  }
  return (
    <InlineSvg className="settings-platform-icon" strokeWidth={1.75}>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="12" cy="18" r="2.5" />
      <path d="M8 7.5 10.7 15.8M16 7.5l-2.7 8.3" />
    </InlineSvg>
  );
}

export interface SettingsRemoteSyncTabProps {
  provider: RemoteProviderKind;
  locale: Language;
  config: RemoteSyncConfigState;
  busy: boolean;
  externalFeedback?: SettingsFeedback;
  configCopiedSignal?: number;
  onConfigChange: (next: RemoteSyncConfigState) => void;
  onBusyChange: (busy: boolean) => void;
  onRequestInitialChoice: (provider: RemoteProviderKind, context: RemoteInitialSyncContext) => void;
  onRequestExportConfig?: (
    provider: RemoteProviderKind,
    targetLabel: string,
    draft: RemoteSyncConfigExportDraft,
    trigger: HTMLButtonElement,
  ) => void;
}

export function formatRemoteSyncError(
  errorCode: string | undefined,
  detail: string | undefined,
  t: SettingsMessages,
  kind: 'test' | 'sync',
): string {
  switch (errorCode) {
    case 'E2EE_PASSPHRASE_REQUIRED':
      return t.remoteSyncErrorE2eeRequired;
    case 'E2EE_DECRYPT_FAILED':
      return t.remoteSyncErrorE2eeDecrypt;
    case 'AUTH_FAILED':
      return t.remoteSyncErrorAuthFailed;
    case 'NOT_FOUND':
    case 'REPO_NOT_FOUND':
      return t.remoteSyncErrorNotFound;
    case 'NETWORK_ERROR':
      return t.remoteSyncErrorNetwork;
    case 'INVALID_ENDPOINT':
      return t.remoteSyncValidationInvalidUrl;
    default:
      return kind === 'test'
        ? t.remoteSyncTestFailed(detail || errorCode)
        : t.remoteSyncFailed(detail || errorCode);
  }
}

export function formatRemoteSyncResult(result: RemoteSyncResult, t: SettingsMessages): SettingsFeedback {
  if (result.status === 'unchanged') return { kind: 'ok', text: t.remoteSyncUnchanged };
  if (result.status === 'busy') return { kind: 'ok', text: t.remoteSyncBusy };
  if (result.status === 'not-configured') return { kind: 'error', text: t.remoteSyncValidationRequired };
  if (result.status === 'error') {
    return { kind: 'error', text: formatRemoteSyncError(result.error, result.detail, t, 'sync') };
  }
  return {
    kind: 'ok',
    text: t.remoteSyncDoneSummary(
      result.boardPulled ?? 0,
      Boolean(result.boardPushed),
      result.bookmarksPulled ?? 0,
      Boolean(result.bookmarksPushed),
      result.boardNoteConflicts ?? 0,
    ),
  };
}

async function ensureRemoteOriginPermission(originPattern: string): Promise<boolean> {
  const perms = globalThis.chrome?.permissions;
  if (!perms) return true;
  if (typeof perms.contains === 'function') {
    try {
      const already = await perms.contains({ origins: [originPattern] });
      if (already) return true;
    } catch {
      // Proceed to request when contains check fails.
    }
  }
  if (typeof perms.request === 'function') {
    try {
      return await perms.request({ origins: [originPattern] });
    } catch {
      return false;
    }
  }
  return true;
}

export function SettingsRemoteSyncTab({
  provider,
  locale,
  config,
  busy,
  externalFeedback,
  configCopiedSignal = 0,
  onConfigChange,
  onBusyChange,
  onRequestInitialChoice,
  onRequestExportConfig,
}: SettingsRemoteSyncTabProps) {
  const t = settingsMessages[locale];
  const mountedRef = useMountedRef();
  const dirtyRef = useRef(false);
  const busyRef = useRef(false);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const lastProviderRef = useRef<RemoteProviderKind>(provider);

  const endpointId = useId();
  const remoteDirId = useId();
  const usernameId = useId();
  const passwordId = useId();
  const gitBaseUrlId = useId();
  const gitOwnerId = useId();
  const gitRepoId = useId();
  const gitBranchId = useId();
  const gitPrefixId = useId();
  const gitTokenId = useId();
  const e2eePassphraseId = useId();

  // WebDAV form state
  const [endpoint, setEndpoint] = useState(config.webdav.endpoint);
  const [remoteDir, setRemoteDir] = useState(config.webdav.remoteDir || 'DotMark');
  const [username, setUsername] = useState(config.webdav.username);
  const [password, setPassword] = useState('');

  // Git form state (defaults to GitHub as the preferred first choice)
  const [gitProvider, setGitProvider] = useState<GitProviderKind>(config.git.provider || 'github');
  const [apiBaseUrl, setApiBaseUrl] = useState(
    config.git.apiBaseUrl || GIT_DEFAULT_BASE_URLS[config.git.provider || 'github'],
  );
  const [owner, setOwner] = useState(config.git.owner);
  const [repo, setRepo] = useState(config.git.repo);
  const [branch, setBranch] = useState(config.git.branch || 'main');
  const [pathPrefix, setPathPrefix] = useState(config.git.pathPrefix || 'dotmark');
  const [token, setToken] = useState('');

  // Shared options state
  const [scope, setScope] = useState<RemoteSyncScope>(() => ({
    ...DEFAULT_REMOTE_SYNC_SCOPE,
    ...(provider === 'webdav' ? config.webdav.scope : config.git.scope),
  }));
  const [e2eePassphrase, setE2eePassphrase] = useState('');
  const [e2eeCleared, setE2eeCleared] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [actionMode, setActionMode] = useState<'test' | 'sync' | 'disconnect'>();
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [aiHelperResetSignal, setAiHelperResetSignal] = useState(0);

  useEffect(() => () => {
    if (busyRef.current) {
      busyRef.current = false;
      onBusyChangeRef.current(false);
    }
  }, []);

  useEffect(() => {
    const switched = lastProviderRef.current !== provider;
    if (switched) {
      lastProviderRef.current = provider;
      dirtyRef.current = false;
      setFeedback(undefined);
      setPassword('');
      setToken('');
      setE2eePassphrase('');
      setE2eeCleared(false);
      setDetailsOpen(false);
    }
    if (switched || !dirtyRef.current) {
      setE2eeCleared(false);
      if (provider === 'webdav') {
        setEndpoint(config.webdav.endpoint);
        setRemoteDir(config.webdav.remoteDir || 'DotMark');
        setUsername(config.webdav.username);
        setScope({ ...DEFAULT_REMOTE_SYNC_SCOPE, ...config.webdav.scope });
      } else {
        const nextGitProvider = config.git.provider || 'github';
        setGitProvider(nextGitProvider);
        setApiBaseUrl(config.git.apiBaseUrl || GIT_DEFAULT_BASE_URLS[nextGitProvider]);
        setOwner(config.git.owner);
        setRepo(config.git.repo);
        setBranch(config.git.branch || 'main');
        setPathPrefix(config.git.pathPrefix || 'dotmark');
        setScope({ ...DEFAULT_REMOTE_SYNC_SCOPE, ...config.git.scope });
      }
    }
  }, [provider, config]);

  const providerMeta = provider === 'webdav' ? config.webdav : config.git;
  const effectiveGitBaseUrl = apiBaseUrl.trim() || GIT_DEFAULT_BASE_URLS[gitProvider];
  const savedWebDavOrigin = normalizedOrigin(config.webdav.endpoint);
  const draftWebDavOrigin = normalizedOrigin(endpoint);
  const sameSavedWebDavHost = Boolean(savedWebDavOrigin && draftWebDavOrigin && savedWebDavOrigin === draftWebDavOrigin);
  const effectiveHasSavedPassword = Boolean(config.webdav.hasPassword && sameSavedWebDavHost);
  const savedGitProvider = config.git.provider || 'github';
  const savedGitOrigin = normalizedOrigin(config.git.apiBaseUrl || GIT_DEFAULT_BASE_URLS[savedGitProvider]);
  const draftGitOrigin = normalizedOrigin(effectiveGitBaseUrl);
  const sameSavedGitHost = Boolean(
    gitProvider === savedGitProvider && savedGitOrigin && draftGitOrigin && savedGitOrigin === draftGitOrigin,
  );
  const effectiveHasSavedToken = Boolean(config.git.hasToken && sameSavedGitHost);
  const hasSavedE2eePassphrase = Boolean(providerMeta.hasE2eePassphrase && !e2eeCleared);
  const canDisconnect = provider === 'webdav'
    ? Boolean(config.webdav.connected || config.webdav.enabled || config.webdav.hasPassword)
    : Boolean(config.git.connected || config.git.enabled || config.git.hasToken);

  function markDirty() {
    dirtyRef.current = true;
    setFeedback(undefined);
  }

  function updateScope(patch: Partial<RemoteSyncScope>) {
    markDirty();
    if (patch.e2eeEnabled === false) {
      setE2eePassphrase('');
      setE2eeCleared(true);
    }
    setScope(prev => ({ ...prev, ...patch }));
  }

  function handleGitPlatformChange(next: GitProviderKind) {
    markDirty();
    setGitProvider(next);
    setApiBaseUrl(GIT_DEFAULT_BASE_URLS[next]);
  }

  function handleApplyAiConfig(parsed: ParsedAiSyncConfig): AiSyncFieldKey[] {
    const applied: AiSyncFieldKey[] = [];
    const allowOverwriteSecrets = parsed.portable === true;
    let nextPassword = password;
    let nextToken = token;
    let nextE2eePassphrase = e2eePassphrase;
    let nextHasSavedPassword = effectiveHasSavedPassword;
    let nextHasSavedToken = effectiveHasSavedToken;
    let nextHasSavedE2ee = hasSavedE2eePassphrase;

    if (provider === 'webdav' && parsed.webdav) {
      const patch = parsed.webdav;
      if (patch.endpoint !== undefined) {
        setEndpoint(patch.endpoint);
        applied.push('endpoint');
        const nextOrigin = normalizedOrigin(patch.endpoint);
        nextHasSavedPassword = Boolean(config.webdav.hasPassword && savedWebDavOrigin && nextOrigin === savedWebDavOrigin);
      }
      if (patch.username !== undefined) {
        setUsername(patch.username);
        applied.push('username');
      }
      if (patch.remoteDir !== undefined) {
        setRemoteDir(patch.remoteDir);
        applied.push('remoteDir');
      }
      if (patch.password !== undefined && (allowOverwriteSecrets || (!nextPassword.trim() && !nextHasSavedPassword))) {
        nextPassword = patch.password;
        setPassword(patch.password);
        applied.push('password');
      }
      if (patch.e2eeEnabled !== undefined) {
        setScope(prev => ({ ...prev, e2eeEnabled: patch.e2eeEnabled! }));
        applied.push('e2eeEnabled');
        if (!patch.e2eeEnabled) {
          nextE2eePassphrase = '';
          nextHasSavedE2ee = false;
          setE2eePassphrase('');
          setE2eeCleared(true);
        }
      }
      if (
        patch.e2eePassphrase !== undefined
        && (allowOverwriteSecrets || (!nextE2eePassphrase.trim() && !nextHasSavedE2ee))
      ) {
        nextE2eePassphrase = patch.e2eePassphrase;
        setE2eePassphrase(patch.e2eePassphrase);
        setE2eeCleared(false);
        applied.push('e2eePassphrase');
      }
    } else if (provider === 'git' && parsed.git) {
      const patch = parsed.git;
      const nextPlatform = patch.provider ?? gitProvider;
      const nextBaseUrl = patch.apiBaseUrl !== undefined
        ? patch.apiBaseUrl
        : (patch.provider !== undefined && patch.provider !== gitProvider
          ? GIT_DEFAULT_BASE_URLS[patch.provider]
          : apiBaseUrl);
      const nextOrigin = normalizedOrigin(nextBaseUrl.trim() || GIT_DEFAULT_BASE_URLS[nextPlatform]);
      nextHasSavedToken = Boolean(
        config.git.hasToken && nextPlatform === savedGitProvider && savedGitOrigin && nextOrigin === savedGitOrigin,
      );

      if (patch.provider !== undefined) {
        setGitProvider(patch.provider);
        applied.push('provider');
        if (patch.apiBaseUrl === undefined && patch.provider !== gitProvider) {
          setApiBaseUrl(GIT_DEFAULT_BASE_URLS[patch.provider]);
        }
      }
      if (patch.apiBaseUrl !== undefined) {
        setApiBaseUrl(patch.apiBaseUrl);
        applied.push('apiBaseUrl');
      }
      if (patch.owner !== undefined) {
        setOwner(patch.owner);
        applied.push('owner');
      }
      if (patch.repo !== undefined) {
        setRepo(patch.repo);
        applied.push('repo');
      }
      if (patch.branch !== undefined) {
        setBranch(patch.branch);
        applied.push('branch');
      }
      if (patch.pathPrefix !== undefined) {
        setPathPrefix(patch.pathPrefix);
        applied.push('pathPrefix');
      }
      if (patch.token !== undefined && (allowOverwriteSecrets || (!nextToken.trim() && !nextHasSavedToken))) {
        nextToken = patch.token;
        setToken(patch.token);
        applied.push('token');
      }
      if (patch.e2eeEnabled !== undefined) {
        setScope(prev => ({ ...prev, e2eeEnabled: patch.e2eeEnabled! }));
        applied.push('e2eeEnabled');
        if (!patch.e2eeEnabled) {
          nextE2eePassphrase = '';
          nextHasSavedE2ee = false;
          setE2eePassphrase('');
          setE2eeCleared(true);
        }
      }
      if (
        patch.e2eePassphrase !== undefined
        && (allowOverwriteSecrets || (!nextE2eePassphrase.trim() && !nextHasSavedE2ee))
      ) {
        nextE2eePassphrase = patch.e2eePassphrase;
        setE2eePassphrase(patch.e2eePassphrase);
        setE2eeCleared(false);
        applied.push('e2eePassphrase');
      }
    }
    if (applied.length > 0) {
      markDirty();
      const needsManualInput = parsed.missingFields.length > 0 || parsed.requiredSecrets.some(secret => (
        secret === 'password' ? !nextPassword.trim() && !nextHasSavedPassword
          : secret === 'token' ? !nextToken.trim() && !nextHasSavedToken
            : !nextE2eePassphrase.trim() && !nextHasSavedE2ee
      ));
      if (needsManualInput) setDetailsOpen(true);
    }
    return applied;
  }

  function validateDraft(): { ok: true; originPattern: string } | { ok: false; error: string } {
    if (!scope.syncBoard && !scope.syncBookmarks) {
      return { ok: false, error: t.remoteSyncValidationNoDomain };
    }
    if (scope.e2eeEnabled && !e2eePassphrase.trim() && !hasSavedE2eePassphrase) {
      return { ok: false, error: t.remoteSyncValidationPassphraseRequired };
    }
    if (provider === 'webdav') {
      const trimmedEndpoint = endpoint.trim();
      if (!trimmedEndpoint) return { ok: false, error: t.remoteSyncValidationRequired };
      const originPattern = getRequiredOriginPattern('webdav', { endpoint: trimmedEndpoint });
      if (!originPattern) return { ok: false, error: t.remoteSyncValidationInvalidUrl };
      if (config.webdav.hasPassword && !sameSavedWebDavHost && !password.trim()) {
        return { ok: false, error: t.remoteSyncValidationRequired };
      }
      return { ok: true, originPattern };
    }
    const trimmedOwner = owner.trim();
    const trimmedRepo = repo.trim();
    if (!trimmedOwner || !trimmedRepo || !effectiveGitBaseUrl || (!token.trim() && !effectiveHasSavedToken)) {
      return { ok: false, error: t.remoteSyncValidationRequired };
    }
    const originPattern = getRequiredOriginPattern('git', { gitProvider, apiBaseUrl: effectiveGitBaseUrl });
    if (!originPattern) return { ok: false, error: t.remoteSyncValidationInvalidUrl };
    return { ok: true, originPattern };
  }

  async function saveDraftToStore(): Promise<RemoteSyncConfigState> {
    if (provider === 'webdav') {
      const input: WebDavConfigInput = {
        endpoint: endpoint.trim(),
        username: username.trim(),
        ...(password ? { password } : {}),
        remoteDir: remoteDir.trim() || 'DotMark',
        ...(!scope.e2eeEnabled ? { clearE2eePassphrase: true } : e2eePassphrase ? { e2eePassphrase } : {}),
        scope: { ...scope },
      };
      return saveWebDavConfig(input);
    }
    const input: GitConfigInput = {
      provider: gitProvider,
      apiBaseUrl: effectiveGitBaseUrl,
      owner: owner.trim(),
      repo: repo.trim(),
      branch: branch.trim() || 'main',
      pathPrefix: pathPrefix.trim() || 'dotmark',
      ...(token ? { token } : {}),
      ...(!scope.e2eeEnabled ? { clearE2eePassphrase: true } : e2eePassphrase ? { e2eePassphrase } : {}),
      scope: { ...scope },
    };
    return saveGitConfig(input);
  }

  async function handleSaveAndTest() {
    if (busy || busyRef.current) return;
    setAiHelperResetSignal(count => count + 1);
    const validation = validateDraft();
    if (!validation.ok) {
      setDetailsOpen(true);
      setFeedback({ kind: 'error', text: validation.error });
      return;
    }

    // Request minimal host permission directly from the user click handler.
    const permissionPromise = ensureRemoteOriginPermission(validation.originPattern);
    busyRef.current = true;
    setFeedback(undefined);
    setActionMode('test');
    onBusyChangeRef.current(true);
    try {
      const granted = await permissionPromise;
      if (!mountedRef.current) return;
      if (!granted) {
        setFeedback({ kind: 'error', text: t.remoteSyncPermissionDenied });
        return;
      }
      const saved = await saveDraftToStore();
      if (!mountedRef.current) return;
      dirtyRef.current = false;
      setPassword('');
      setToken('');
      setE2eePassphrase('');
      setE2eeCleared(false);
      onConfigChange(saved);

      const testResult = await requestRemoteConnectionTest(provider);
      if (!mountedRef.current) return;
      const refreshed = await getRemoteSyncConfig().catch(() => saved);
      if (!mountedRef.current) return;
      onConfigChange(refreshed);

      if (testResult.ok) {
        setFeedback({ kind: 'ok', text: t.remoteSyncTestSuccess });
      } else {
        setFeedback({ kind: 'error', text: formatRemoteSyncError(testResult.error, testResult.detail, t, 'test') });
      }
    } catch (error) {
      if (mountedRef.current) {
        const message = error instanceof Error ? error.message : undefined;
        setFeedback({ kind: 'error', text: formatRemoteSyncError(message, undefined, t, 'test') });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setActionMode(undefined);
      onBusyChangeRef.current(false);
    }
  }

  async function handleSyncNow() {
    if (busy || busyRef.current) return;
    setAiHelperResetSignal(count => count + 1);
    const validation = validateDraft();
    if (!validation.ok) {
      setDetailsOpen(true);
      setFeedback({ kind: 'error', text: validation.error });
      return;
    }

    // Request minimal host permission directly from the user click handler.
    const permissionPromise = ensureRemoteOriginPermission(validation.originPattern);
    busyRef.current = true;
    setFeedback(undefined);
    setActionMode('sync');
    onBusyChangeRef.current(true);
    try {
      const granted = await permissionPromise;
      if (!mountedRef.current) return;
      if (!granted) {
        setFeedback({ kind: 'error', text: t.remoteSyncPermissionDenied });
        return;
      }
      const saved = await saveDraftToStore();
      if (!mountedRef.current) return;
      dirtyRef.current = false;
      setPassword('');
      setToken('');
      setE2eePassphrase('');
      setE2eeCleared(false);
      onConfigChange(saved);

      const inspect = await requestRemoteInitialInspect(provider);
      if (!mountedRef.current) return;
      if (inspect.needsChoice) {
        onRequestInitialChoice(provider, inspect);
        return;
      }

      const result = await requestRemoteSyncRun(provider, { mode: 'merge', source: 'manual' });
      if (!mountedRef.current) return;
      const refreshed = await getRemoteSyncConfig().catch(() => saved);
      if (!mountedRef.current) return;
      onConfigChange(refreshed);
      setFeedback(formatRemoteSyncResult(result, t));
    } catch (error) {
      if (mountedRef.current) {
        const message = error instanceof Error ? error.message : undefined;
        setFeedback({ kind: 'error', text: formatRemoteSyncError(message, undefined, t, 'sync') });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setActionMode(undefined);
      onBusyChangeRef.current(false);
    }
  }

  async function handleDisconnect() {
    if (busy || busyRef.current) return;
    setAiHelperResetSignal(count => count + 1);
    busyRef.current = true;
    setFeedback(undefined);
    setActionMode('disconnect');
    onBusyChangeRef.current(true);
    try {
      const next = await disconnectRemoteProvider(provider);
      if (!mountedRef.current) return;
      dirtyRef.current = false;
      setPassword('');
      setToken('');
      setE2eePassphrase('');
      setE2eeCleared(false);
      onConfigChange(next);
      setFeedback({ kind: 'ok', text: t.remoteSyncDisconnected });
    } catch (error) {
      if (mountedRef.current) {
        const message = error instanceof Error ? error.message : undefined;
        setFeedback({ kind: 'error', text: formatRemoteSyncError(message, undefined, t, 'sync') });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setActionMode(undefined);
      onBusyChangeRef.current(false);
    }
  }

  const displayedFeedback = feedback ?? externalFeedback;
  const activeConnected = providerMeta.connected;
  const statusBadge = activeConnected ? t.boardSyncConnected : t.boardSyncNotConnected;
  const canExportConfig = provider === 'webdav'
    ? Boolean(endpoint.trim() && (!config.webdav.hasPassword || sameSavedWebDavHost || password.trim()))
    : Boolean(owner.trim() && repo.trim() && effectiveGitBaseUrl && (token.trim() || effectiveHasSavedToken));

  const headingTitle = provider === 'webdav' ? t.webdavTab : t.gitPlatforms[gitProvider];
  const headingDescription = provider === 'webdav'
    ? (endpoint.trim() ? `${endpoint.trim()} · ${remoteDir.trim() || 'DotMark'}` : t.webdavDescription)
    : (owner.trim() && repo.trim()
      ? `${owner.trim()}/${repo.trim()} · ${branch.trim() || 'main'}`
      : t.gitDescription);
  const detailSummaryParts: string[] = [];
  if (scope.syncBoard) detailSummaryParts.push(t.remoteSyncSummaryBoards);
  if (scope.syncBookmarks) detailSummaryParts.push(t.remoteSyncSummaryBookmarks);
  if (scope.e2eeEnabled) detailSummaryParts.push('E2EE');
  const detailsSummary = detailSummaryParts.join(' · ');

  function buildExportDraft(): RemoteSyncConfigExportDraft {
    if (provider === 'webdav') {
      return {
        endpoint: endpoint.trim(),
        username: username.trim(),
        remoteDir: remoteDir.trim() || 'DotMark',
        ...(password ? { password } : {}),
        e2eeEnabled: scope.e2eeEnabled,
        ...(e2eePassphrase ? { e2eePassphrase } : {}),
      };
    }
    return {
      gitProvider,
      apiBaseUrl: effectiveGitBaseUrl,
      owner: owner.trim(),
      repo: repo.trim(),
      branch: branch.trim() || 'main',
      pathPrefix: pathPrefix.trim() || 'dotmark',
      ...(token.trim() ? { token: token.trim() } : {}),
      e2eeEnabled: scope.e2eeEnabled,
      ...(e2eePassphrase ? { e2eePassphrase } : {}),
    };
  }

  return (
    <div className="settings-rows" role="tabpanel" data-testid={`remote-sync-panel-${provider}`}>
      {provider === 'git' && (
        <div
          className="settings-git-platform-grid"
          data-testid="git-platform-select"
          role="group"
          aria-label={t.gitPlatform}
        >
          {GIT_PLATFORMS.map(kind => {
            const selected = gitProvider === kind;
            return (
              <button
                key={kind}
                type="button"
                value={kind}
                aria-pressed={selected}
                disabled={busy}
                className={`settings-platform-card ${selected ? 'is-selected' : ''}`.trim()}
                onClick={() => handleGitPlatformChange(kind)}
              >
                <span className="settings-platform-card-head">
                  <GitPlatformIcon kind={kind} />
                  <span className="settings-platform-dot" aria-hidden="true" />
                </span>
                <strong className="settings-platform-card-title">{t.gitPlatforms[kind]}</strong>
                <span className="settings-platform-card-hint">{t.gitPlatformHints[kind]}</span>
              </button>
            );
          })}
        </div>
      )}

      <SettingsRemoteSyncAiHelper
        provider={provider}
        gitProvider={gitProvider}
        locale={locale}
        busy={busy}
        header={(
          <div className="settings-sync-quickbar-head">
            <div className="settings-sync-quickbar-title-group">
              <div className="settings-inset-header">
                <h4>{headingTitle}</h4>
                <span className="settings-status" data-active={activeConnected || undefined}>
                  {statusBadge}
                </span>
              </div>
              <p className="settings-meta-line settings-sync-quickbar-sub">
                {headingDescription}
                {providerMeta.lastSyncedAt && activeConnected
                  ? ` · ${t.remoteSyncLastSynced(new Date(providerMeta.lastSyncedAt).toLocaleString(locale))}`
                  : ''}
              </p>
            </div>
          </div>
        )}
        draft={provider === 'webdav'
          ? { endpoint, username, remotePath: remoteDir }
          : { apiBaseUrl: effectiveGitBaseUrl, owner, repo, branch, remotePath: pathPrefix }}
        canExportConfig={canExportConfig}
        configCopiedSignal={configCopiedSignal}
        resetSignal={aiHelperResetSignal}
        existingSecrets={{
          password: Boolean(password.trim() || effectiveHasSavedPassword),
          token: Boolean(token.trim() || effectiveHasSavedToken),
          e2eePassphrase: Boolean(e2eePassphrase.trim() || hasSavedE2eePassphrase),
        }}
        onApplyParsed={handleApplyAiConfig}
        onRequestExportConfig={onRequestExportConfig
          ? (targetLabel, trigger) => onRequestExportConfig(provider, targetLabel, buildExportDraft(), trigger)
          : undefined}
      />

      <div className="settings-disclosure">
        <button
          type="button"
          className="settings-disclosure-trigger"
          data-testid="remote-sync-details-toggle"
          aria-expanded={detailsOpen}
          disabled={busy}
          onClick={() => setDetailsOpen(open => !open)}
        >
          <span className="settings-disclosure-label">{t.remoteSyncDetailsToggle}</span>
          <span className="settings-disclosure-meta">
            {detailsSummary && <span className="settings-muted">{detailsSummary}</span>}
            <PopupIcon name="expand_more" className="settings-disclosure-chevron" />
          </span>
        </button>

        {detailsOpen && (
          <div className="settings-disclosure-body" data-testid="remote-sync-details-panel">
            {provider === 'webdav' ? (
              <div className="settings-remote-form">
                <div className="settings-field">
                  <label htmlFor={endpointId}>{t.webdavEndpoint}</label>
                  <input
                    id={endpointId}
                    data-testid="webdav-endpoint-input"
                    className="settings-input"
                    type="url"
                    value={endpoint}
                    placeholder={t.webdavEndpointPlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={event => { markDirty(); setEndpoint(event.currentTarget.value); }}
                  />
                </div>

                <div className="settings-remote-grid">
                  <div className="settings-field">
                    <label htmlFor={remoteDirId}>{t.webdavRemoteDir}</label>
                    <input
                      id={remoteDirId}
                      data-testid="webdav-remote-dir-input"
                      className="settings-input"
                      type="text"
                      value={remoteDir}
                      placeholder={t.webdavRemoteDirPlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy}
                      onChange={event => { markDirty(); setRemoteDir(event.currentTarget.value); }}
                    />
                  </div>

                  <div className="settings-field">
                    <label htmlFor={usernameId}>{t.webdavUsername}</label>
                    <input
                      id={usernameId}
                      data-testid="webdav-username-input"
                      className="settings-input"
                      type="text"
                      value={username}
                      placeholder={t.webdavUsernamePlaceholder}
                      autoComplete="username"
                      spellCheck={false}
                      disabled={busy}
                      onChange={event => { markDirty(); setUsername(event.currentTarget.value); }}
                    />
                  </div>
                </div>

                <div className="settings-field">
                  <label htmlFor={passwordId}>{t.webdavPassword}</label>
                  <input
                    id={passwordId}
                    data-testid="webdav-password-input"
                    className="settings-input"
                    type="password"
                    value={password}
                    placeholder={effectiveHasSavedPassword ? t.remoteSecretSavedPlaceholder : t.webdavPasswordPlaceholder}
                    autoComplete="current-password"
                    spellCheck={false}
                    disabled={busy}
                    onChange={event => { markDirty(); setPassword(event.currentTarget.value); }}
                  />
                </div>
              </div>
            ) : (
              <div className="settings-remote-form">
                <div className="settings-field">
                  <label htmlFor={gitBaseUrlId}>{t.gitApiBaseUrl}</label>
                  <input
                    id={gitBaseUrlId}
                    data-testid="git-api-base-url-input"
                    className="settings-input"
                    type="url"
                    value={apiBaseUrl}
                    placeholder={GIT_DEFAULT_BASE_URLS[gitProvider] || t.gitApiBaseUrlPlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={event => { markDirty(); setApiBaseUrl(event.currentTarget.value); }}
                  />
                </div>

                <div className="settings-remote-grid">
                  <div className="settings-field">
                    <label htmlFor={gitOwnerId}>{t.gitOwner}</label>
                    <input
                      id={gitOwnerId}
                      data-testid="git-owner-input"
                      className="settings-input"
                      type="text"
                      value={owner}
                      placeholder={t.gitOwnerPlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy}
                      onChange={event => { markDirty(); setOwner(event.currentTarget.value); }}
                    />
                  </div>

                  <div className="settings-field">
                    <label htmlFor={gitRepoId}>{t.gitRepo}</label>
                    <input
                      id={gitRepoId}
                      data-testid="git-repo-input"
                      className="settings-input"
                      type="text"
                      value={repo}
                      placeholder={t.gitRepoPlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy}
                      onChange={event => { markDirty(); setRepo(event.currentTarget.value); }}
                    />
                  </div>
                </div>

                <div className="settings-remote-grid">
                  <div className="settings-field">
                    <label htmlFor={gitBranchId}>{t.gitBranch}</label>
                    <input
                      id={gitBranchId}
                      data-testid="git-branch-input"
                      className="settings-input"
                      type="text"
                      value={branch}
                      placeholder={t.gitBranchPlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy}
                      onChange={event => { markDirty(); setBranch(event.currentTarget.value); }}
                    />
                  </div>

                  <div className="settings-field">
                    <label htmlFor={gitPrefixId}>{t.gitPathPrefix}</label>
                    <input
                      id={gitPrefixId}
                      data-testid="git-path-prefix-input"
                      className="settings-input"
                      type="text"
                      value={pathPrefix}
                      placeholder={t.gitPathPrefixPlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy}
                      onChange={event => { markDirty(); setPathPrefix(event.currentTarget.value); }}
                    />
                  </div>
                </div>

                <div className="settings-field">
                  <label htmlFor={gitTokenId}>{t.gitToken}</label>
                  <input
                    id={gitTokenId}
                    data-testid="git-token-input"
                    className="settings-input"
                    type="password"
                    value={token}
                    placeholder={effectiveHasSavedToken ? t.remoteSecretSavedPlaceholder : t.gitTokenPlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={event => { markDirty(); setToken(event.currentTarget.value); }}
                  />
                  <p className="settings-meta-line settings-remote-field-hint">{t.gitTokenHint}</p>
                </div>
              </div>
            )}

            <div className="settings-inset settings-remote-options">
              <div className="settings-inset-header">
                <h4>{t.remoteSyncOptionsTitle}</h4>
              </div>
              <div className="settings-remote-toggles">
                <SettingsRow label={t.remoteSyncBoardToggle} description={t.remoteSyncBoardDesc}>
                  <input
                    data-testid="remote-scope-board"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-label={t.remoteSyncBoardToggle}
                    checked={scope.syncBoard}
                    disabled={busy}
                    onChange={event => updateScope({ syncBoard: event.currentTarget.checked })}
                  />
                </SettingsRow>

                <SettingsRow label={t.remoteSyncBookmarksToggle} description={t.remoteSyncBookmarksDesc}>
                  <input
                    data-testid="remote-scope-bookmarks"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-label={t.remoteSyncBookmarksToggle}
                    checked={scope.syncBookmarks}
                    disabled={busy}
                    onChange={event => updateScope({ syncBookmarks: event.currentTarget.checked })}
                  />
                </SettingsRow>

                <SettingsRow label={t.remoteSyncExcludePrivateToggle} description={t.remoteSyncExcludePrivateDesc}>
                  <input
                    data-testid="remote-scope-exclude-private"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-label={t.remoteSyncExcludePrivateToggle}
                    checked={scope.excludePrivateFolders}
                    disabled={busy}
                    onChange={event => updateScope({ excludePrivateFolders: event.currentTarget.checked })}
                  />
                </SettingsRow>

                <SettingsRow label={t.remoteSyncAutoSyncToggle} description={t.remoteSyncAutoSyncDesc}>
                  <input
                    data-testid="remote-scope-auto-sync"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-label={t.remoteSyncAutoSyncToggle}
                    checked={scope.autoSync}
                    disabled={busy}
                    onChange={event => updateScope({ autoSync: event.currentTarget.checked })}
                  />
                </SettingsRow>

                <SettingsRow label={t.remoteSyncE2eeToggle} description={t.remoteSyncE2eeDesc}>
                  <input
                    data-testid="remote-scope-e2ee"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-label={t.remoteSyncE2eeToggle}
                    checked={scope.e2eeEnabled}
                    disabled={busy}
                    onChange={event => updateScope({ e2eeEnabled: event.currentTarget.checked })}
                  />
                </SettingsRow>
              </div>

              {scope.e2eeEnabled && (
                <div className="settings-remote-e2ee-box" data-testid="remote-e2ee-section">
                  <div className="settings-field">
                    <label htmlFor={e2eePassphraseId}>{t.remoteSyncE2eePassphrase}</label>
                    <input
                      id={e2eePassphraseId}
                      data-testid="remote-e2ee-passphrase-input"
                      className="settings-input"
                      type="password"
                      value={e2eePassphrase}
                      placeholder={hasSavedE2eePassphrase ? t.remoteSecretSavedPlaceholder : t.remoteSyncE2eePassphrasePlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy}
                      onChange={event => { markDirty(); setE2eePassphrase(event.currentTarget.value); }}
                    />
                  </div>
                  <p className="settings-hint settings-meta-line" role="note">{t.remoteSyncE2eeNotice}</p>
                </div>
              )}
            </div>

            <p className="settings-muted">{t.remoteSyncPrivacyNote}</p>
          </div>
        )}
      </div>

      <div className="settings-modal-footer">
        {canDisconnect && (
          <button
            className="settings-button"
            type="button"
            data-testid="remote-sync-disconnect-btn"
            disabled={busy}
            onClick={() => void handleDisconnect()}
          >
            {t.remoteSyncDisconnect}
          </button>
        )}
        <button
          className="settings-button"
          type="button"
          data-testid="remote-sync-test-btn"
          disabled={busy}
          onClick={() => void handleSaveAndTest()}
        >
          {busy && actionMode === 'test' ? t.remoteSyncTesting : t.remoteSyncSaveAndTest}
        </button>
        <button
          className="settings-button settings-primary"
          type="button"
          data-testid="remote-sync-now-btn"
          disabled={busy}
          onClick={() => void handleSyncNow()}
        >
          {busy && actionMode === 'sync' ? t.remoteSyncSyncing : t.remoteSyncNow}
        </button>
      </div>

      <SettingsFeedbackLine feedback={displayedFeedback} spaced />
    </div>
  );
}
