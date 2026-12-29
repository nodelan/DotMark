import { useEffect, useId, useRef, useState } from 'react';
import type { Language } from '../core/db/types';
import type { AiSyncFieldKey, ParsedAiSyncConfig } from '../core/sync/ai-setup-prompt';
import {
  DEFAULT_GITHUB_OAUTH_CLIENT_ID,
  DEFAULT_REMOTE_SYNC_SCOPE,
  disconnectRemoteProvider,
  getGitHubDeviceFlowOriginPatterns,
  getGitHubOAuthClientId,
  getRemoteSyncConfig,
  getRequiredOriginPattern,
  requestGitHubDeviceFlowPoll,
  requestGitHubDeviceFlowStart,
  requestGitSyncBootstrap,
  requestRemoteConnectionTest,
  requestRemoteInitialInspect,
  requestRemoteSyncRun,
  saveGitConfig,
  saveGitHubOAuthClientId,
  saveWebDavConfig,
  type GitHubDeviceFlowStart,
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
import {
  buildSyncProfileLabel,
  inspectSyncProfileInput,
  type SyncProfilePayload,
} from '../core/sync/sync-profile-file';
import { settingsMessages, type SettingsMessages } from './board-messages';
import { useMountedRef } from './library-hooks';
import { InlineSvg, PopupIcon } from './popup-parts';
import { SettingsFeedbackLine, SettingsRow } from './settings-confirm-modal';
import { SettingsRemoteSyncAiHelper } from './settings-remote-sync-ai-helper';
import { settingsSyncPromptMessages } from './settings-sync-prompt-messages';
import type { SettingsFeedback } from './settings-transfer-helpers';

const GIT_PLATFORMS: readonly GitProviderKind[] = ['github', 'gitea', 'gitlab'];
const GIT_DEFAULT_BASE_URLS: Record<GitProviderKind, string> = {
  github: 'https://api.github.com',
  gitea: '',
  gitlab: 'https://gitlab.com/api/v4',
};
const GITHUB_NEW_OAUTH_APP_URL = 'https://github.com/settings/applications/new';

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

const ImportFileIcon = () => (
  <InlineSvg className="settings-ai-helper-btn-icon" strokeWidth={1.85}>
    <path d="M12 3v12" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 20h14" />
  </InlineSvg>
);

const SaveFileIcon = () => (
  <InlineSvg className="settings-ai-helper-btn-icon" strokeWidth={1.85}>
    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" />
    <path d="M17 21v-8H7v8" />
    <path d="M7 3v5h8" />
  </InlineSvg>
);

const KeyIcon = () => (
  <InlineSvg className="settings-ai-helper-btn-icon" strokeWidth={1.85}>
    <circle cx="8" cy="15" r="4" />
    <path d="m10.85 12.15 8.15-8.15" />
    <path d="m16 7 2 2" />
    <path d="m19 4 2 2" />
  </InlineSvg>
);

export interface ImportedSyncProfileSignal {
  id: number;
  provider: RemoteProviderKind;
  payload?: SyncProfilePayload;
  parsed?: ParsedAiSyncConfig;
  label?: string;
}

export interface SettingsRemoteSyncTabProps {
  provider: RemoteProviderKind;
  locale: Language;
  config: RemoteSyncConfigState;
  busy: boolean;
  externalFeedback?: SettingsFeedback;
  configCopiedSignal?: number;
  importedProfile?: ImportedSyncProfileSignal;
  onConfigChange: (next: RemoteSyncConfigState) => void;
  onBusyChange: (busy: boolean) => void;
  onRequestInitialChoice: (provider: RemoteProviderKind, context: RemoteInitialSyncContext) => void;
  onRequestExportConfig?: (
    provider: RemoteProviderKind,
    targetLabel: string,
    draft: RemoteSyncConfigExportDraft,
    trigger: HTMLButtonElement,
  ) => void;
  onRequestExportProfile?: (
    provider: RemoteProviderKind,
    targetLabel: string,
    draft: RemoteSyncConfigExportDraft,
    trigger: HTMLButtonElement,
  ) => void;
  onRequestUnlockProfile?: (
    rawText: string,
    provider: RemoteProviderKind,
    label: string,
    trigger: HTMLElement | null,
  ) => void;
  onImportCrossProviderProfile?: (
    targetProvider: RemoteProviderKind,
    data: { payload?: SyncProfilePayload; parsed?: ParsedAiSyncConfig; label?: string },
  ) => void;
}

interface ActiveDeviceFlowState extends GitHubDeviceFlowStart {
  clientId: string;
  status: 'waiting' | 'bootstrapping';
  codeCopied: boolean;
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

/**
 * Requests host permissions directly inside a user click handler before any await so Chrome
 * preserves the user gesture. Falls back to `contains` only if `request` is unavailable.
 */
function requestRemoteOriginsPermission(origins: readonly string[]): Promise<boolean> {
  const perms = globalThis.chrome?.permissions;
  if (!perms) return Promise.resolve(true);
  const uniqueOrigins = [...new Set(origins.filter(Boolean))];
  if (uniqueOrigins.length === 0) return Promise.resolve(true);
  if (typeof perms.request === 'function') {
    try {
      return Promise.resolve(perms.request({ origins: uniqueOrigins })).then(Boolean, () => false);
    } catch {
      return Promise.resolve(false);
    }
  }
  if (typeof perms.contains === 'function') {
    try {
      return Promise.resolve(perms.contains({ origins: uniqueOrigins })).then(Boolean, () => false);
    } catch {
      return Promise.resolve(false);
    }
  }
  return Promise.resolve(true);
}

function openExternalVerificationTab(url: string): void {
  const tabsCreate = globalThis.chrome?.tabs?.create;
  if (typeof tabsCreate === 'function') {
    try {
      void tabsCreate({ url });
      return;
    } catch {
      // Fall through to window.open
    }
  }
  try {
    globalThis.window?.open?.(url, '_blank', 'noopener,noreferrer');
  } catch {
    // User can still click the explicit link inside the panel.
  }
}

export function SettingsRemoteSyncTab({
  provider,
  locale,
  config,
  busy,
  externalFeedback,
  configCopiedSignal = 0,
  importedProfile,
  onConfigChange,
  onBusyChange,
  onRequestInitialChoice,
  onRequestExportConfig,
  onRequestExportProfile,
  onRequestUnlockProfile,
  onImportCrossProviderProfile,
}: SettingsRemoteSyncTabProps) {
  const t = settingsMessages[locale];
  const m = settingsSyncPromptMessages[locale];
  const mountedRef = useMountedRef();
  const dirtyRef = useRef(false);
  const busyRef = useRef(false);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const lastProviderRef = useRef<RemoteProviderKind>(provider);
  const lastAppliedImportIdRef = useRef<number>(0);

  const importInputRef = useRef<HTMLInputElement>(null);
  const importButtonRef = useRef<HTMLButtonElement>(null);

  const deviceFlowSeqRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const codeCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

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
  const quickTokenId = useId();
  const quickBaseUrlId = useId();
  const clientIdInputId = useId();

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

  // Quick Connect state
  const [githubClientId, setGithubClientId] = useState(DEFAULT_GITHUB_OAUTH_CLIENT_ID);
  const [clientIdLoaded, setClientIdLoaded] = useState(Boolean(DEFAULT_GITHUB_OAUTH_CLIENT_ID));
  const [clientIdPanelOpen, setClientIdPanelOpen] = useState(false);
  const [clientIdDraft, setClientIdDraft] = useState('');
  const [deviceFlow, setDeviceFlow] = useState<ActiveDeviceFlowState>();
  const [tokenQuickOpen, setTokenQuickOpen] = useState(false);
  const [quickToken, setQuickToken] = useState('');
  const [bootstrapSucceeded, setBootstrapSucceeded] = useState(false);
  const [profileSaved, setProfileSaved] = useState(false);
  const [isDirty, setIsDirty] = useState(false);

  // Shared options state
  const [scope, setScope] = useState<RemoteSyncScope>(() => ({
    ...DEFAULT_REMOTE_SYNC_SCOPE,
    ...(provider === 'webdav' ? config.webdav.scope : config.git.scope),
  }));
  const [e2eePassphrase, setE2eePassphrase] = useState('');
  const [e2eeCleared, setE2eeCleared] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [actionMode, setActionMode] = useState<'test' | 'sync' | 'disconnect' | 'github-start' | 'bootstrap'>();
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [aiHelperResetSignal, setAiHelperResetSignal] = useState(0);

  function stopDeviceFlowPolling() {
    deviceFlowSeqRef.current += 1;
    if (pollTimerRef.current !== undefined) {
      globalThis.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
    if (codeCopiedTimerRef.current !== undefined) {
      globalThis.clearTimeout(codeCopiedTimerRef.current);
      codeCopiedTimerRef.current = undefined;
    }
  }

  function cancelDeviceFlow(clearStatus = false) {
    stopDeviceFlowPolling();
    setDeviceFlow(undefined);
    if (clearStatus) setFeedback(undefined);
  }

  // Load saved GitHub OAuth Client ID on mount so click handler can stay synchronous before permission request.
  useEffect(() => {
    let alive = true;
    void getGitHubOAuthClientId()
      .then(id => {
        if (!alive) return;
        setGithubClientId(id);
        setClientIdLoaded(true);
      })
      .catch(() => {
        if (alive) setClientIdLoaded(true);
      });
    return () => { alive = false; };
  }, []);

  useEffect(() => () => {
    stopDeviceFlowPolling();
    if (busyRef.current) {
      busyRef.current = false;
      onBusyChangeRef.current(false);
    }
  }, []);

  useEffect(() => {
    if (externalFeedback) {
      setFeedback(undefined);
    }
  }, [externalFeedback]);

  useEffect(() => {
    const switched = lastProviderRef.current !== provider;
    if (switched) {
      lastProviderRef.current = provider;
      dirtyRef.current = false;
      setIsDirty(false);
      stopDeviceFlowPolling();
      setDeviceFlow(undefined);
      setClientIdPanelOpen(false);
      setTokenQuickOpen(false);
      setQuickToken('');
      setBootstrapSucceeded(false);
      setProfileSaved(false);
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
    setIsDirty(true);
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
    cancelDeviceFlow(false);
    setClientIdPanelOpen(false);
    setTokenQuickOpen(false);
    setQuickToken('');
    setBootstrapSucceeded(false);
    setProfileSaved(false);
    setFeedback(undefined);
    setGitProvider(next);
    setApiBaseUrl(GIT_DEFAULT_BASE_URLS[next]);
    if (detailsOpen) {
      dirtyRef.current = true;
      setIsDirty(true);
    }
  }

  function applySyncProfilePayload(payload: SyncProfilePayload, label?: string) {
    cancelDeviceFlow(false);
    setClientIdPanelOpen(false);
    dirtyRef.current = true;
    setIsDirty(true);

    if (payload.provider === 'webdav') {
      setEndpoint(payload.endpoint);
      setUsername(payload.username);
      setRemoteDir(payload.remoteDir);
      setPassword(payload.password ?? '');
      setScope({
        ...DEFAULT_REMOTE_SYNC_SCOPE,
        ...payload.scope,
        e2eeEnabled: payload.e2eeEnabled,
      });
      if (payload.e2eeEnabled) {
        setE2eePassphrase(payload.e2eePassphrase ?? '');
        setE2eeCleared(!payload.e2eePassphrase);
      } else {
        setE2eePassphrase('');
        setE2eeCleared(true);
      }
    } else {
      setGitProvider(payload.platform);
      setApiBaseUrl(payload.apiBaseUrl);
      setOwner(payload.owner);
      setRepo(payload.repo);
      setBranch(payload.branch);
      setPathPrefix(payload.pathPrefix);
      setToken(payload.token);
      setScope({
        ...DEFAULT_REMOTE_SYNC_SCOPE,
        ...payload.scope,
        e2eeEnabled: payload.e2eeEnabled,
      });
      if (payload.e2eeEnabled) {
        setE2eePassphrase(payload.e2eePassphrase ?? '');
        setE2eeCleared(!payload.e2eePassphrase);
      } else {
        setE2eePassphrase('');
        setE2eeCleared(true);
      }
    }

    setFeedback({
      kind: 'ok',
      text: m.profileImportSuccess(label?.trim() || buildSyncProfileLabel(payload)),
    });
  }

  function handleApplyAiConfig(
    parsed: ParsedAiSyncConfig,
    options?: { ignoreDraftSecrets?: boolean },
  ): AiSyncFieldKey[] {
    const applied: AiSyncFieldKey[] = [];
    const allowOverwriteSecrets = parsed.portable === true;
    const ignoreDraftSecrets = options?.ignoreDraftSecrets === true;
    let nextPassword = ignoreDraftSecrets ? '' : password;
    let nextToken = ignoreDraftSecrets ? '' : token;
    let nextE2eePassphrase = ignoreDraftSecrets ? '' : e2eePassphrase;
    let nextHasSavedPassword = effectiveHasSavedPassword;
    let nextHasSavedToken = effectiveHasSavedToken;
    let nextHasSavedE2ee = ignoreDraftSecrets ? Boolean(providerMeta.hasE2eePassphrase) : hasSavedE2eePassphrase;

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

  // Apply imported profile delivered from parent (unlocked encrypted file or cross-provider tab switch).
  // Declared after the provider-reset effect so cross-provider imports always run after tab switch reset.
  const applyImportedProfileRef = useRef<(signal: ImportedSyncProfileSignal) => void>(() => {});
  applyImportedProfileRef.current = signal => {
    if (signal.payload) {
      applySyncProfilePayload(signal.payload, signal.label);
    } else if (signal.parsed) {
      const applied = handleApplyAiConfig(signal.parsed, { ignoreDraftSecrets: true });
      if (applied.length > 0) {
        setFeedback({
          kind: 'ok',
          text: m.profileImportSuccess(signal.label || m.tabLabels[provider]),
        });
      } else {
        setFeedback({ kind: 'error', text: m.errorNoValidFields });
      }
    }
  };

  useEffect(() => {
    if (!importedProfile) return;
    if (importedProfile.provider !== provider) return;
    if (importedProfile.id === lastAppliedImportIdRef.current) return;
    lastAppliedImportIdRef.current = importedProfile.id;
    applyImportedProfileRef.current(importedProfile);
  }, [importedProfile, provider]);

  function isClientIdConfigError(code: string | undefined): boolean {
    return code === 'INVALID_CLIENT_ID' || code === 'MISSING_CLIENT_ID' || code === 'DEVICE_FLOW_DISABLED';
  }

  function mapDeviceFlowErrorMessage(code: string | undefined, detail?: string): string {
    if (code === 'DEVICE_FLOW_DISABLED') return m.githubDeviceFlowDisabled;
    if (code === 'INVALID_CLIENT_ID' || code === 'MISSING_CLIENT_ID') return m.githubDeviceFlowInvalidClientId;
    if (code === 'NETWORK_ERROR') return t.remoteSyncErrorNetwork;
    return m.githubDeviceFlowError(detail || code);
  }

  async function executeGitBootstrap(
    targetPlatform: GitProviderKind,
    targetBaseUrl: string,
    accessToken: string,
  ): Promise<boolean> {
    const res = await requestGitSyncBootstrap({
      provider: targetPlatform,
      apiBaseUrl: targetBaseUrl,
      token: accessToken,
      pathPrefix: pathPrefix.trim() || 'dotmark',
    });
    if (!mountedRef.current) return false;

    if (!res.ok) {
      if (res.owner) {
        setOwner(res.owner);
        dirtyRef.current = true;
      }
      if (res.error === 'REPO_CREATE_PERMISSION_DENIED') {
        setDetailsOpen(true);
        setFeedback({ kind: 'error', text: m.gitBootstrapPermissionDenied(res.owner) });
      } else if (res.error === 'AUTH_FAILED') {
        setFeedback({ kind: 'error', text: t.remoteSyncErrorAuthFailed });
      } else if (res.error === 'RATE_LIMITED') {
        setFeedback({ kind: 'error', text: m.gitBootstrapRateLimited });
      } else if (res.error === 'INVALID_ENDPOINT') {
        setFeedback({ kind: 'error', text: t.remoteSyncValidationInvalidUrl });
      } else if (res.error === 'NETWORK_ERROR') {
        setFeedback({ kind: 'error', text: t.remoteSyncErrorNetwork });
      } else {
        setFeedback({ kind: 'error', text: t.remoteSyncTestFailed(res.detail || res.error) });
      }
      return false;
    }

    const input: GitConfigInput = {
      provider: res.provider,
      apiBaseUrl: res.apiBaseUrl,
      owner: res.owner,
      repo: res.repo,
      branch: res.branch,
      pathPrefix: res.pathPrefix,
      token: accessToken,
      ...(!scope.e2eeEnabled ? { clearE2eePassphrase: true } : e2eePassphrase ? { e2eePassphrase } : {}),
      scope: { ...scope },
    };
    const saved = await saveGitConfig(input);
    if (!mountedRef.current) return false;

    setGitProvider(res.provider);
    setApiBaseUrl(res.apiBaseUrl);
    setOwner(res.owner);
    setRepo(res.repo);
    setBranch(res.branch);
    setPathPrefix(res.pathPrefix);
    setToken('');
    setQuickToken('');
    setE2eePassphrase('');
    setE2eeCleared(false);
    dirtyRef.current = false;
    setIsDirty(false);
    setTokenQuickOpen(false);
    setProfileSaved(false);
    setBootstrapSucceeded(true);
    onConfigChange(saved);

    const slug = `${res.owner}/${res.repo}`;
    const baseMsg = res.mode === 'recovered'
      ? (res.hasExistingData
        ? m.gitBootstrapRecoveredWithData(slug)
        : m.gitBootstrapRecoveredEmpty(slug))
      : m.gitBootstrapCreated(slug);

    // Automatically inspect & run initial sync so 1-click connect completes end-to-end.
    setActionMode('sync');
    try {
      const inspect = await requestRemoteInitialInspect('git');
      if (!mountedRef.current) return true;
      if (inspect.needsChoice) {
        setFeedback({ kind: 'ok', text: baseMsg });
        onRequestInitialChoice('git', inspect);
        return true;
      }

      const syncResult = await requestRemoteSyncRun('git', { mode: 'merge', source: 'manual' });
      if (!mountedRef.current) return true;
      const refreshed = await getRemoteSyncConfig().catch(() => saved);
      if (!mountedRef.current) return true;
      onConfigChange(refreshed);

      if (syncResult.status === 'synced' || syncResult.status === 'unchanged') {
        const formatted = formatRemoteSyncResult(syncResult, t);
        setFeedback({ kind: 'ok', text: `${baseMsg} ${formatted.text}` });
      } else if (syncResult.status === 'error') {
        if (syncResult.error === 'E2EE_PASSPHRASE_REQUIRED' || syncResult.error === 'E2EE_DECRYPT_FAILED') {
          setDetailsOpen(true);
        }
        setFeedback(formatRemoteSyncResult(syncResult, t));
      } else {
        setFeedback({ kind: 'ok', text: baseMsg });
      }
    } catch (err) {
      if (mountedRef.current) {
        const code = err instanceof Error ? err.message : undefined;
        if (code === 'E2EE_PASSPHRASE_REQUIRED' || code === 'E2EE_DECRYPT_FAILED') {
          setDetailsOpen(true);
        }
        setFeedback({ kind: 'error', text: formatRemoteSyncError(code, undefined, t, 'sync') });
      }
    }
    return true;
  }

  function scheduleDeviceFlowPoll(
    seq: number,
    clientId: string,
    deviceCode: string,
    intervalSec: number,
  ) {
    if (pollTimerRef.current !== undefined) {
      globalThis.clearTimeout(pollTimerRef.current);
    }
    const delayMs = Math.max(1, intervalSec) * 1000;
    pollTimerRef.current = globalThis.setTimeout(() => {
      pollTimerRef.current = undefined;
      void (async () => {
        if (!mountedRef.current || deviceFlowSeqRef.current !== seq) return;
        let poll;
        try {
          poll = await requestGitHubDeviceFlowPoll(clientId, deviceCode, intervalSec);
        } catch (err) {
          if (!mountedRef.current || deviceFlowSeqRef.current !== seq) return;
          stopDeviceFlowPolling();
          setDeviceFlow(undefined);
          const code = err instanceof Error ? err.message : undefined;
          setFeedback({ kind: 'error', text: mapDeviceFlowErrorMessage(code) });
          return;
        }
        if (!mountedRef.current || deviceFlowSeqRef.current !== seq) return;

        if (poll.status === 'pending') {
          const nextInterval = poll.interval ?? intervalSec;
          setDeviceFlow(curr => (curr ? { ...curr, interval: nextInterval } : curr));
          scheduleDeviceFlowPoll(seq, clientId, deviceCode, nextInterval);
          return;
        }
        if (poll.status === 'slow_down') {
          setDeviceFlow(curr => (curr ? { ...curr, interval: poll.interval } : curr));
          scheduleDeviceFlowPoll(seq, clientId, deviceCode, poll.interval);
          return;
        }
        if (poll.status === 'expired') {
          stopDeviceFlowPolling();
          setDeviceFlow(undefined);
          setFeedback({ kind: 'error', text: m.githubDeviceFlowExpired });
          return;
        }
        if (poll.status === 'denied') {
          stopDeviceFlowPolling();
          setDeviceFlow(undefined);
          setFeedback({ kind: 'error', text: m.githubDeviceFlowDenied });
          return;
        }
        if (poll.status === 'error') {
          stopDeviceFlowPolling();
          setDeviceFlow(undefined);
          if (isClientIdConfigError(poll.error)) {
            setClientIdDraft(clientId);
            setClientIdPanelOpen(true);
          }
          setFeedback({ kind: 'error', text: mapDeviceFlowErrorMessage(poll.error, poll.detail) });
          return;
        }

        // Authorized -> bootstrap GitHub sync repo immediately unless another operation is already running.
        stopDeviceFlowPolling();
        if (busyRef.current) {
          setDeviceFlow(undefined);
          return;
        }
        setDeviceFlow(curr => (curr ? { ...curr, status: 'bootstrapping' } : curr));
        busyRef.current = true;
        setActionMode('bootstrap');
        onBusyChangeRef.current(true);
        try {
          await executeGitBootstrap('github', GIT_DEFAULT_BASE_URLS.github, poll.accessToken);
        } catch (err) {
          if (mountedRef.current) {
            const code = err instanceof Error ? err.message : undefined;
            setFeedback({ kind: 'error', text: formatRemoteSyncError(code, undefined, t, 'test') });
          }
        } finally {
          busyRef.current = false;
          if (mountedRef.current) {
            setDeviceFlow(undefined);
            setActionMode(undefined);
          }
          onBusyChangeRef.current(false);
        }
      })();
    }, delayMs);
  }

  async function startDeviceFlowWithPermission(
    clientId: string,
    permissionPromise: Promise<boolean>,
    persistClientId = false,
  ) {
    if (busy || busyRef.current) return;
    cancelDeviceFlow(false);
    busyRef.current = true;
    setActionMode('github-start');
    setFeedback(undefined);
    onBusyChangeRef.current(true);

    try {
      const granted = await permissionPromise;
      if (!mountedRef.current) return;
      if (!granted) {
        setFeedback({ kind: 'error', text: t.remoteSyncPermissionDenied });
        return;
      }

      // Verify Device Flow starts cleanly BEFORE persisting Client ID or closing the setup panel.
      const started = await requestGitHubDeviceFlowStart(clientId);
      if (!mountedRef.current) return;

      if (persistClientId) {
        const savedId = await saveGitHubOAuthClientId(clientId);
        if (!mountedRef.current) return;
        setGithubClientId(savedId);
        setClientIdLoaded(true);
      }
      setClientIdPanelOpen(false);

      let codeCopied = false;
      try {
        const writeText = globalThis.navigator?.clipboard?.writeText;
        if (typeof writeText === 'function') {
          await writeText.call(globalThis.navigator.clipboard, started.userCode);
          codeCopied = true;
        }
      } catch {
        // Clipboard write optional; user can click Copy code button.
      }
      if (!mountedRef.current) return;

      openExternalVerificationTab(started.verificationUri);

      const seq = ++deviceFlowSeqRef.current;
      setDeviceFlow({
        ...started,
        clientId,
        status: 'waiting',
        codeCopied,
      });
      scheduleDeviceFlowPoll(seq, clientId, started.deviceCode, started.interval);
    } catch (err) {
      if (mountedRef.current) {
        const code = err instanceof Error ? err.message : undefined;
        if (isClientIdConfigError(code)) {
          setClientIdDraft(clientId);
          setClientIdPanelOpen(true);
        }
        setFeedback({ kind: 'error', text: mapDeviceFlowErrorMessage(code) });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setActionMode(undefined);
      onBusyChangeRef.current(false);
    }
  }

  function handleGitHubQuickConnect() {
    if (busy || busyRef.current || !clientIdLoaded || deviceFlow) return;
    setAiHelperResetSignal(count => count + 1);
    setTokenQuickOpen(false);

    const cachedClientId = githubClientId.trim();
    if (!cachedClientId) {
      setClientIdDraft('');
      setClientIdPanelOpen(true);
      setFeedback(undefined);
      return;
    }

    // Request GitHub Device Flow origins synchronously in the click turn before any await.
    const permissionPromise = requestRemoteOriginsPermission(getGitHubDeviceFlowOriginPatterns());
    void startDeviceFlowWithPermission(cachedClientId, permissionPromise, false);
  }

  function handleSaveClientIdAndStart() {
    if (busy || busyRef.current) return;
    const trimmed = clientIdDraft.trim();
    if (!trimmed) {
      setFeedback({ kind: 'error', text: m.githubClientIdRequired });
      return;
    }
    // Request GitHub Device Flow origins synchronously before any await.
    const permissionPromise = requestRemoteOriginsPermission(getGitHubDeviceFlowOriginPatterns());
    void startDeviceFlowWithPermission(trimmed, permissionPromise, true);
  }

  async function handleCopyDeviceUserCode() {
    if (!deviceFlow) return;
    try {
      const writeText = globalThis.navigator?.clipboard?.writeText;
      if (typeof writeText !== 'function') return;
      await writeText.call(globalThis.navigator.clipboard, deviceFlow.userCode);
      if (!mountedRef.current) return;
      setDeviceFlow(curr => (curr ? { ...curr, codeCopied: true } : curr));
      if (codeCopiedTimerRef.current !== undefined) {
        globalThis.clearTimeout(codeCopiedTimerRef.current);
      }
      codeCopiedTimerRef.current = globalThis.setTimeout(() => {
        setDeviceFlow(curr => (curr ? { ...curr, codeCopied: false } : curr));
        codeCopiedTimerRef.current = undefined;
      }, 2200);
    } catch {
      // Ignore clipboard write failure; code is displayed prominently in monospace.
    }
  }

  async function handleQuickTokenBootstrap() {
    if (busy || busyRef.current) return;
    cancelDeviceFlow(false);
    setAiHelperResetSignal(count => count + 1);

    const trimmedToken = quickToken.trim();
    if (!trimmedToken) {
      setFeedback({ kind: 'error', text: m.tokenQuickRequired });
      return;
    }
    const baseUrl = effectiveGitBaseUrl;
    if (!baseUrl) {
      setFeedback({ kind: 'error', text: m.tokenQuickServerRequired });
      return;
    }
    const originPattern = getRequiredOriginPattern('git', { gitProvider, apiBaseUrl: baseUrl });
    if (!originPattern) {
      setFeedback({ kind: 'error', text: t.remoteSyncValidationInvalidUrl });
      return;
    }

    // Request host permission synchronously inside the click handler before any await.
    const permissionPromise = requestRemoteOriginsPermission([originPattern]);
    busyRef.current = true;
    setFeedback(undefined);
    setActionMode('bootstrap');
    onBusyChangeRef.current(true);
    try {
      const granted = await permissionPromise;
      if (!mountedRef.current) return;
      if (!granted) {
        setFeedback({ kind: 'error', text: t.remoteSyncPermissionDenied });
        return;
      }
      await executeGitBootstrap(gitProvider, baseUrl, trimmedToken);
    } catch (err) {
      if (mountedRef.current) {
        const code = err instanceof Error ? err.message : undefined;
        setFeedback({ kind: 'error', text: formatRemoteSyncError(code, undefined, t, 'test') });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setActionMode(undefined);
      onBusyChangeRef.current(false);
    }
  }

  async function handleImportProfileFile(file: File | undefined) {
    if (!file || busy || busyRef.current) return;
    cancelDeviceFlow(false);
    setAiHelperResetSignal(count => count + 1);
    setFeedback(undefined);

    let rawText: string;
    try {
      rawText = await file.text();
    } catch {
      if (mountedRef.current) setFeedback({ kind: 'error', text: m.profileImportErrorInvalid });
      return;
    }
    if (!mountedRef.current) return;

    const inspected = inspectSyncProfileInput(rawText, provider);
    if (!inspected.ok) {
      const errorText = inspected.error === 'UNSUPPORTED_VERSION'
        ? m.profileImportErrorUnsupportedVersion
        : inspected.error === 'INCOMPLETE_CONFIG'
          ? m.profileImportErrorIncomplete
          : m.profileImportErrorInvalid;
      setFeedback({ kind: 'error', text: errorText });
      return;
    }

    if (inspected.kind === 'encrypted') {
      if (onRequestUnlockProfile) {
        onRequestUnlockProfile(rawText, inspected.provider, inspected.label, importButtonRef.current);
      } else {
        setFeedback({ kind: 'error', text: m.profileImportErrorInvalid });
      }
      return;
    }

    if (inspected.kind === 'plain') {
      if (inspected.payload.provider !== provider) {
        if (onImportCrossProviderProfile) {
          onImportCrossProviderProfile(inspected.payload.provider, {
            payload: inspected.payload,
            label: inspected.label,
          });
        } else {
          setFeedback({ kind: 'error', text: m.errorProviderMismatch(m.tabLabels[provider]) });
        }
        return;
      }
      applySyncProfilePayload(inspected.payload, inspected.label);
      return;
    }

    // Legacy dotmark-sync-config text block
    if (inspected.provider !== provider) {
      if (onImportCrossProviderProfile) {
        onImportCrossProviderProfile(inspected.provider, {
          parsed: inspected.parsed,
          label: m.tabLabels[inspected.provider],
        });
      } else {
        setFeedback({ kind: 'error', text: m.errorProviderMismatch(m.tabLabels[provider]) });
      }
      return;
    }

    const applied = handleApplyAiConfig(inspected.parsed);
    if (applied.length === 0) {
      setFeedback({ kind: 'error', text: m.errorNoValidFields });
    } else {
      setFeedback({ kind: 'ok', text: m.profileImportSuccess(m.tabLabels[provider]) });
    }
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
    cancelDeviceFlow(false);
    setAiHelperResetSignal(count => count + 1);
    const validation = validateDraft();
    if (!validation.ok) {
      setDetailsOpen(true);
      setFeedback({ kind: 'error', text: validation.error });
      return;
    }

    // Request minimal host permission directly from the user click handler.
    const permissionPromise = requestRemoteOriginsPermission([validation.originPattern]);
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
      setIsDirty(false);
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
        setBootstrapSucceeded(true);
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
    cancelDeviceFlow(false);
    setAiHelperResetSignal(count => count + 1);
    const validation = validateDraft();
    if (!validation.ok) {
      setDetailsOpen(true);
      setFeedback({ kind: 'error', text: validation.error });
      return;
    }

    // Request minimal host permission directly from the user click handler.
    const permissionPromise = requestRemoteOriginsPermission([validation.originPattern]);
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
      setIsDirty(false);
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
      if (result.status === 'synced' || result.status === 'unchanged') {
        setBootstrapSucceeded(true);
      }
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
    cancelDeviceFlow(false);
    setAiHelperResetSignal(count => count + 1);
    setBootstrapSucceeded(false);
    setProfileSaved(false);
    busyRef.current = true;
    setFeedback(undefined);
    setActionMode('disconnect');
    onBusyChangeRef.current(true);
    try {
      const next = await disconnectRemoteProvider(provider);
      if (!mountedRef.current) return;
      dirtyRef.current = false;
      setIsDirty(false);
      setPassword('');
      setToken('');
      setQuickToken('');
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
  const isProviderConfigured = provider === 'webdav'
    ? Boolean(config.webdav.enabled && config.webdav.endpoint)
    : Boolean(
      config.git.enabled
      && config.git.provider === gitProvider
      && config.git.owner
      && config.git.repo
      && config.git.hasToken,
    );
  const statusBadge = activeConnected
    ? t.boardSyncConnected
    : (isProviderConfigured ? m.statusReady : t.boardSyncNotConnected);
  const canExportConfig = provider === 'webdav'
    ? Boolean(
      endpoint.trim()
      && (Boolean(password.trim()) || sameSavedWebDavHost || (!config.webdav.hasPassword && !username.trim())),
    )
    : Boolean(owner.trim() && repo.trim() && effectiveGitBaseUrl && (token.trim() || effectiveHasSavedToken));

  const activeTargetLabel = provider === 'webdav' ? m.providerLabels.webdav : m.providerLabels[gitProvider];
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

  const showFooter = isProviderConfigured || detailsOpen || isDirty || canDisconnect;
  const showTestButton = detailsOpen || isDirty;
  const showTokenQuickPanel = provider === 'git' && !isProviderConfigured && (gitProvider !== 'github' || tokenQuickOpen);
  const showRecoveryTip = Boolean(bootstrapSucceeded && !profileSaved && canExportConfig);

  function buildExportDraft(): RemoteSyncConfigExportDraft {
    if (provider === 'webdav') {
      return {
        endpoint: endpoint.trim(),
        username: username.trim(),
        remoteDir: remoteDir.trim() || 'DotMark',
        ...(password ? { password } : {}),
        e2eeEnabled: scope.e2eeEnabled,
        ...(e2eePassphrase ? { e2eePassphrase } : {}),
        scope: { ...scope },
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
      scope: { ...scope },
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

      <div className="settings-sync-hero" data-testid="remote-sync-hero-card">
        <input
          ref={importInputRef}
          data-testid="remote-sync-import-profile-input"
          className="settings-sr-only"
          type="file"
          accept=".json,.dotmark-sync.json,application/json,text/plain"
          aria-label={m.importProfileButton}
          disabled={busy}
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            void handleImportProfileFile(file);
          }}
        />

        <div className="settings-sync-hero-head">
          <div className="settings-sync-quickbar-title-group">
            <div className="settings-inset-header">
              <h4>{headingTitle}</h4>
              <span className="settings-status" data-active={(activeConnected || isProviderConfigured) || undefined}>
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

        {isProviderConfigured ? (
          <div className="settings-sync-hero-primary">
            <div className="settings-sync-hero-cta-row" data-testid="remote-sync-recovery-row">
              {onRequestExportProfile && (
                <button
                  className="settings-button"
                  type="button"
                  data-testid="remote-sync-export-profile-btn"
                  disabled={busy || !canExportConfig}
                  title={canExportConfig ? undefined : m.exportProfileDisabledHint}
                  onClick={event => {
                    setFeedback(undefined);
                    setProfileSaved(true);
                    onRequestExportProfile(provider, activeTargetLabel, buildExportDraft(), event.currentTarget);
                  }}
                >
                  <SaveFileIcon />
                  {m.exportProfileButton}
                </button>
              )}

              <button
                ref={importButtonRef}
                className="settings-button"
                type="button"
                data-testid="remote-sync-import-profile-btn"
                disabled={busy}
                onClick={() => {
                  if (importInputRef.current) {
                    importInputRef.current.value = '';
                    importInputRef.current.click();
                  }
                }}
              >
                <ImportFileIcon />
                {m.importProfileButton}
              </button>

              {provider === 'git' && gitProvider === 'github' && (
                <button
                  className="settings-button"
                  type="button"
                  data-testid="github-quick-connect-btn"
                  disabled={busy || !clientIdLoaded || Boolean(deviceFlow)}
                  onClick={handleGitHubQuickConnect}
                >
                  <GitPlatformIcon kind="github" />
                  {busy && actionMode === 'github-start' ? m.githubDeviceFlowStarting : m.githubReconnectButton}
                </button>
              )}
            </div>
          </div>
        ) : provider === 'git' && gitProvider === 'github' ? (
          <div className="settings-sync-hero-primary">
            <div className="settings-sync-hero-cta-row" data-testid="remote-sync-recovery-row">
              <button
                className={`settings-button ${!showFooter ? 'settings-primary' : ''}`.trim()}
                type="button"
                data-testid="github-quick-connect-btn"
                disabled={busy || !clientIdLoaded || Boolean(deviceFlow)}
                onClick={handleGitHubQuickConnect}
              >
                <GitPlatformIcon kind="github" />
                {busy && actionMode === 'github-start'
                  ? m.githubDeviceFlowStarting
                  : m.githubQuickConnectButton}
              </button>

              <button
                ref={importButtonRef}
                className="settings-button"
                type="button"
                data-testid="remote-sync-import-profile-btn"
                disabled={busy}
                onClick={() => {
                  if (importInputRef.current) {
                    importInputRef.current.value = '';
                    importInputRef.current.click();
                  }
                }}
              >
                <ImportFileIcon />
                {m.importProfileButton}
              </button>

              {canExportConfig && onRequestExportProfile && (
                <button
                  className="settings-button"
                  type="button"
                  data-testid="remote-sync-export-profile-btn"
                  disabled={busy}
                  onClick={event => {
                    setFeedback(undefined);
                    setProfileSaved(true);
                    onRequestExportProfile(provider, activeTargetLabel, buildExportDraft(), event.currentTarget);
                  }}
                >
                  <SaveFileIcon />
                  {m.exportProfileButton}
                </button>
              )}
            </div>

            <div className="settings-sync-alt-row">
              <button
                className="settings-link-button"
                type="button"
                data-testid="git-token-quick-toggle"
                aria-expanded={tokenQuickOpen}
                disabled={busy}
                onClick={() => {
                  cancelDeviceFlow(false);
                  setClientIdPanelOpen(false);
                  setTokenQuickOpen(open => !open);
                }}
              >
                <KeyIcon />
                {tokenQuickOpen ? m.githubHideTokenSwitch : m.githubUseTokenAlt}
              </button>
            </div>
          </div>
        ) : null}

        {provider === 'git' && gitProvider === 'github' && clientIdPanelOpen && !deviceFlow && (
          <div className="settings-device-panel" data-testid="github-client-id-panel">
            <div className="settings-device-panel-head">
              <strong>{m.githubClientIdTitle}</strong>
              <a
                className="settings-hint-link"
                href={GITHUB_NEW_OAUTH_APP_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="github-client-id-create-link"
              >
                {m.githubClientIdCreateLink}
              </a>
            </div>
            <p className="settings-meta-line settings-sync-quickbar-sub">{m.githubClientIdDesc}</p>
            <div className="settings-quick-token-row">
              <label className="settings-sr-only" htmlFor={clientIdInputId}>{m.githubClientIdTitle}</label>
              <input
                id={clientIdInputId}
                data-testid="github-client-id-input"
                className="settings-input"
                type="text"
                value={clientIdDraft}
                placeholder={m.githubClientIdPlaceholder}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onChange={event => {
                  setClientIdDraft(event.currentTarget.value);
                  setFeedback(undefined);
                }}
              />
              <button
                className="settings-button settings-primary"
                type="button"
                data-testid="github-client-id-save-btn"
                disabled={busy}
                onClick={handleSaveClientIdAndStart}
              >
                {m.githubClientIdSaveContinue}
              </button>
            </div>
            <div className="settings-device-panel-actions">
              <button
                className="settings-mini-button"
                type="button"
                data-testid="github-client-id-use-token-btn"
                disabled={busy}
                onClick={() => {
                  setClientIdPanelOpen(false);
                  setTokenQuickOpen(true);
                  setFeedback(undefined);
                }}
              >
                {m.githubUseTokenSwitch}
              </button>
              <button
                className="settings-mini-button"
                type="button"
                disabled={busy}
                onClick={() => setClientIdPanelOpen(false)}
              >
                {m.githubDeviceFlowCancel}
              </button>
            </div>
          </div>
        )}

        {provider === 'git' && gitProvider === 'github' && deviceFlow && (
          <div className="settings-device-panel" data-testid="github-device-flow-panel">
            <div className="settings-device-panel-head">
              <strong>{m.githubDeviceFlowTitle}</strong>
              <a
                className="settings-hint-link"
                data-testid="github-device-open-link"
                href={deviceFlow.verificationUri}
                target="_blank"
                rel="noopener noreferrer"
              >
                {m.githubDeviceFlowOpenPage}
              </a>
            </div>
            <p className="settings-meta-line settings-sync-quickbar-sub">{m.githubDeviceFlowHint}</p>
            <div className="settings-device-code-box">
              <code className="settings-device-user-code" data-testid="github-device-user-code">
                {deviceFlow.userCode}
              </code>
              <button
                className="settings-button"
                type="button"
                data-testid="github-device-copy-code-btn"
                disabled={busy}
                onClick={() => void handleCopyDeviceUserCode()}
              >
                {deviceFlow.codeCopied ? m.githubDeviceFlowCopiedCode : m.githubDeviceFlowCopyCode}
              </button>
            </div>
            <div className="settings-device-panel-foot">
              <span className="settings-meta-line settings-sync-quickbar-sub" data-testid="github-device-status" role="status">
                {deviceFlow.status === 'bootstrapping'
                  ? m.githubDeviceFlowBootstrapping
                  : m.githubDeviceFlowWaiting}
              </span>
              <button
                className="settings-mini-button"
                type="button"
                data-testid="github-device-cancel-btn"
                disabled={busy}
                onClick={() => cancelDeviceFlow(true)}
              >
                {m.githubDeviceFlowCancel}
              </button>
            </div>
          </div>
        )}

        {showTokenQuickPanel && (
          <div className="settings-quick-token-panel" data-testid="git-token-quick-panel">
            {gitProvider === 'gitea' && (
              <div className="settings-field">
                <label className="settings-sr-only" htmlFor={quickBaseUrlId}>{t.gitApiBaseUrl}</label>
                <input
                  id={quickBaseUrlId}
                  data-testid="git-quick-base-url-input"
                  className="settings-input"
                  type="url"
                  value={apiBaseUrl}
                  placeholder={m.tokenQuickServerPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={event => {
                    markDirty();
                    setApiBaseUrl(event.currentTarget.value);
                  }}
                />
              </div>
            )}
            <div className="settings-quick-token-row">
              <label className="settings-sr-only" htmlFor={quickTokenId}>{m.tokenQuickLabel}</label>
              <input
                id={quickTokenId}
                data-testid="git-quick-token-input"
                className="settings-input"
                type="password"
                value={quickToken}
                placeholder={m.tokenQuickPlaceholder(activeTargetLabel)}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onChange={event => {
                  setQuickToken(event.currentTarget.value);
                  setFeedback(undefined);
                }}
              />
              <button
                className={`settings-button ${!showFooter && gitProvider !== 'github' ? 'settings-primary' : ''}`.trim()}
                type="button"
                data-testid="git-quick-bootstrap-btn"
                disabled={busy}
                onClick={() => void handleQuickTokenBootstrap()}
              >
                {busy && actionMode === 'bootstrap' ? m.tokenQuickBootstrapping : m.tokenQuickBootstrapButton}
              </button>
            </div>
          </div>
        )}

        {!isProviderConfigured && !(provider === 'git' && gitProvider === 'github') && (
          <div className="settings-sync-recovery-row" data-testid="remote-sync-recovery-row">
            <button
              ref={importButtonRef}
              className="settings-button"
              type="button"
              data-testid="remote-sync-import-profile-btn"
              disabled={busy}
              onClick={() => {
                if (importInputRef.current) {
                  importInputRef.current.value = '';
                  importInputRef.current.click();
                }
              }}
            >
              <ImportFileIcon />
              {m.importProfileButton}
            </button>

            {canExportConfig && onRequestExportProfile && (
              <button
                className="settings-button"
                type="button"
                data-testid="remote-sync-export-profile-btn"
                disabled={busy}
                onClick={event => {
                  setFeedback(undefined);
                  setProfileSaved(true);
                  onRequestExportProfile(provider, activeTargetLabel, buildExportDraft(), event.currentTarget);
                }}
              >
                <SaveFileIcon />
                {m.exportProfileButton}
              </button>
            )}
          </div>
        )}

        {showRecoveryTip && (
          <p className="settings-meta-line settings-sync-recovery-tip" data-testid="remote-sync-recovery-tip" role="note">
            {m.postConnectRecoveryTip}
          </p>
        )}
      </div>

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

            <SettingsRemoteSyncAiHelper
              provider={provider}
              gitProvider={gitProvider}
              locale={locale}
              busy={busy}
              header={(
                <div className="settings-ai-helper-head">
                  <div className="settings-ai-helper-title">
                    <h4>{m.aiHelperSubpanelTitle}</h4>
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

            <p className="settings-muted">{t.remoteSyncPrivacyNote}</p>
          </div>
        )}
      </div>

      {showFooter && (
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
          {showTestButton && (
            <button
              className="settings-button"
              type="button"
              data-testid="remote-sync-test-btn"
              disabled={busy}
              onClick={() => void handleSaveAndTest()}
            >
              {busy && actionMode === 'test' ? t.remoteSyncTesting : t.remoteSyncSaveAndTest}
            </button>
          )}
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
      )}

      <SettingsFeedbackLine feedback={displayedFeedback} spaced />
    </div>
  );
}
