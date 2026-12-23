import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isAiActionableErrorCode } from '../core/ai';
import type { AiOrganizeBoardMove, AiProjectGroupMove } from '../core/ai/types';
import type { BoardGroup, Item, Language, Project } from '../core/db/types';
import type { AiOrganizeModalState } from './ai-organize-modal';
import type { BoardMessages } from './board-messages';
import { useBackdropClose, useEscapeToClose, useOutsidePointerDismiss } from './library-hooks';
import { AiFolderIcon, PopupIcon, sourceLabel } from './popup-parts';

const KEEP_TARGET_KEY = '__keep__';

interface ProposedAiBucket {
  key: string;
  name: string;
}

type TreeContextMenu =
  | { kind: 'folder'; key: string; x: number; y: number }
  | { kind: 'item'; itemId: string; x: number; y: number };

interface ConnectorLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function openAiSettingsPage() {
  const url = typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
    ? chrome.runtime.getURL('options.html#ai')
    : 'options.html#ai';
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
    void chrome.tabs.create({ url }).catch(() => {
      void chrome.runtime?.openOptionsPage?.();
    });
    return;
  }
  void chrome.runtime?.openOptionsPage?.();
}

export function BoardAiTreeModal({
  state,
  locale,
  projects,
  projectGroups,
  activeItems,
  sourceItems,
  messages: t,
  applying = false,
  applyError,
  onClose,
  onApplyBoard,
  onApplyGroups,
}: {
  state: AiOrganizeModalState;
  locale: Language;
  projects: readonly Project[];
  projectGroups: readonly BoardGroup[];
  activeItems: readonly Item[];
  sourceItems: readonly Item[];
  messages: BoardMessages;
  applying?: boolean;
  applyError?: string;
  onClose: () => void;
  onApplyBoard: (moves: AiOrganizeBoardMove[]) => void | Promise<void>;
  onApplyGroups: (moves: AiProjectGroupMove[]) => void | Promise<void>;
}) {
  const titleId = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  const leftPaneRef = useRef<HTMLDivElement>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  const isGroupsMode = state.mode === 'groups';
  const previewPlan = state.status === 'preview' ? state.plan : undefined;

  const sourceById = useMemo(() => new Map(sourceItems.map(item => [item.id, item])), [sourceItems]);

  // Existing target containers (projects in 'board' mode, sub-groups in 'groups' mode).
  const existingContainers = useMemo(() => {
    if (isGroupsMode) {
      return projectGroups.map(group => ({
        id: group.id,
        key: `existing:${group.id}`,
        name: group.name,
        existingItems: activeItems.filter(item => item.groupId === group.id),
      }));
    }
    return projects.map(project => ({
      id: project.id,
      key: `existing:${project.id}`,
      name: project.name,
      existingItems: activeItems.filter(item => item.projectId === project.id),
    }));
  }, [activeItems, isGroupsMode, projectGroups, projects]);

  const existingContainerById = useMemo(
    () => new Map(existingContainers.map(container => [container.id, container])),
    [existingContainers],
  );

  // Derive initial right-tree folders & item assignments when preview plan changes.
  const initialPlanState = useMemo(() => {
    const newBuckets: ProposedAiBucket[] = [];
    const newBucketKeyByLower = new Map<string, string>();
    const nextAssignments: Record<string, string> = {};
    const nextRightExpanded: Record<string, boolean> = {};
    const reasons = new Map<string, string>();

    if (state.status === 'preview' && state.mode === 'board') {
      for (const move of state.plan.moves) {
        if (!sourceById.has(move.itemId)) continue;
        reasons.set(move.itemId, move.reason);
        if (!move.createProject && move.toProjectId && existingContainerById.has(move.toProjectId)) {
          const targetKey = `existing:${move.toProjectId}`;
          nextAssignments[move.itemId] = targetKey;
          nextRightExpanded[targetKey] = true;
        } else {
          const name = move.toProjectName.trim();
          if (!name) continue;
          const lower = name.toLowerCase();
          let key = newBucketKeyByLower.get(lower);
          if (!key) {
            key = `new:${lower}`;
            newBucketKeyByLower.set(lower, key);
            newBuckets.push({ key, name });
          }
          nextAssignments[move.itemId] = key;
          nextRightExpanded[key] = true;
        }
      }
    } else if (state.status === 'preview' && state.mode === 'groups') {
      for (const move of state.plan.moves) {
        if (!sourceById.has(move.itemId) || !existingContainerById.has(move.toGroupId)) continue;
        reasons.set(move.itemId, move.reason);
        const targetKey = `existing:${move.toGroupId}`;
        nextAssignments[move.itemId] = targetKey;
        nextRightExpanded[targetKey] = true;
      }
    }

    for (const item of sourceItems) {
      if (!(item.id in nextAssignments)) nextAssignments[item.id] = KEEP_TARGET_KEY;
    }

    return { newBuckets, nextAssignments, nextRightExpanded, reasons };
  }, [existingContainerById, sourceById, sourceItems, state]);

  const [trackedPlan, setTrackedPlan] = useState<unknown>(previewPlan);
  const [aiBuckets, setAiBuckets] = useState<ProposedAiBucket[]>(() => initialPlanState.newBuckets);
  const [assignments, setAssignments] = useState<Record<string, string>>(() => initialPlanState.nextAssignments);
  const [selectedItemId, setSelectedItemId] = useState<string>();
  const [leftExpanded, setLeftExpanded] = useState<Record<string, boolean>>({});
  const [rightExpanded, setRightExpanded] = useState<Record<string, boolean>>(() => initialPlanState.nextRightExpanded);
  const [renamingKey, setRenamingKey] = useState<string>();
  const [renameDraft, setRenameDraft] = useState('');
  const [draggingItemId, setDraggingItemId] = useState<string>();
  const [dropTargetKey, setDropTargetKey] = useState<string>();
  const [contextMenu, setContextMenu] = useState<TreeContextMenu>();
  const [connector, setConnector] = useState<ConnectorLine | null>(null);

  if (trackedPlan !== previewPlan) {
    setTrackedPlan(previewPlan);
    setAiBuckets(initialPlanState.newBuckets);
    setAssignments(initialPlanState.nextAssignments);
    setRightExpanded(initialPlanState.nextRightExpanded);
    setSelectedItemId(undefined);
    setRenamingKey(undefined);
    setContextMenu(undefined);
  }

  useOutsidePointerDismiss(Boolean(contextMenu), '[data-ai-tree-menu]', () => setContextMenu(undefined));
  useEscapeToClose(!renamingKey && !contextMenu, onClose, applying);
  const backdropClose = useBackdropClose(onClose, applying);

  useEffect(() => {
    if (renamingKey) {
      renameInputRef.current?.focus?.();
      renameInputRef.current?.select?.();
    }
  }, [renamingKey]);

  const aiBucketByKey = useMemo(() => new Map(aiBuckets.map(bucket => [bucket.key, bucket])), [aiBuckets]);

  const assignedByTarget = useMemo(() => {
    const map = new Map<string, Item[]>();
    for (const item of sourceItems) {
      const key = assignments[item.id] ?? KEEP_TARGET_KEY;
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return map;
  }, [assignments, sourceItems]);

  const computeConnector = useCallback(() => {
    if (!selectedItemId || !stageRef.current || !leftPaneRef.current || !rightPaneRef.current) {
      setConnector(null);
      return;
    }
    const leftEl = stageRef.current.querySelector<HTMLElement>(`[data-left-item-id="${selectedItemId}"]`);
    const rightEl = stageRef.current.querySelector<HTMLElement>(`[data-right-item-id="${selectedItemId}"]`);
    if (!leftEl || !rightEl) {
      setConnector(null);
      return;
    }
    const stageRect = stageRef.current.getBoundingClientRect();
    const leftPaneRect = leftPaneRef.current.getBoundingClientRect();
    const rightPaneRect = rightPaneRef.current.getBoundingClientRect();
    const leftRect = leftEl.getBoundingClientRect();
    const rightRect = rightEl.getBoundingClientRect();
    if (stageRect.width === 0 || leftRect.height === 0 || rightRect.height === 0) {
      setConnector(null);
      return;
    }
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    const y1 = clamp(leftRect.top + leftRect.height / 2, leftPaneRect.top + 8, leftPaneRect.bottom - 8) - stageRect.top;
    const y2 = clamp(rightRect.top + rightRect.height / 2, rightPaneRect.top + 8, rightPaneRect.bottom - 8) - stageRect.top;
    const x1 = leftPaneRect.right - stageRect.left;
    const x2 = rightPaneRect.left - stageRect.left;
    setConnector({ x1, y1, x2, y2 });
  }, [selectedItemId]);

  useLayoutEffect(() => {
    computeConnector();
  }, [computeConnector, assignments, leftExpanded, rightExpanded, aiBuckets, state]);

  useEffect(() => {
    if (!selectedItemId) return;
    const onResize = () => computeConnector();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [computeConnector, selectedItemId]);

  const selectItem = (itemId: string, side: 'left' | 'right') => {
    setSelectedItemId(itemId);
    const targetKey = assignments[itemId];
    if (targetKey && targetKey !== KEEP_TARGET_KEY) {
      setRightExpanded(prev => (prev[targetKey] ? prev : { ...prev, [targetKey]: true }));
    }
    const schedule = typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame
      : (cb: () => void) => setTimeout(cb, 0);
    schedule(() => {
      const selector = side === 'left'
        ? `[data-right-item-id="${itemId}"]`
        : `[data-left-item-id="${itemId}"]`;
      const counterpart = stageRef.current?.querySelector<HTMLElement>(selector);
      if (counterpart && typeof counterpart.scrollIntoView === 'function') {
        counterpart.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      computeConnector();
    });
  };

  const moveItemToTarget = (itemId: string, targetKey: string) => {
    if (!sourceById.has(itemId)) return;
    setAssignments(prev => ({ ...prev, [itemId]: targetKey }));
    if (targetKey !== KEEP_TARGET_KEY) {
      setRightExpanded(prev => ({ ...prev, [targetKey]: true }));
    }
    setSelectedItemId(itemId);
    setContextMenu(undefined);
    setDropTargetKey(undefined);
    setDraggingItemId(undefined);
  };

  const startRenameBucket = (key: string) => {
    const target = aiBucketByKey.get(key);
    if (!target || applying) return;
    setContextMenu(undefined);
    setRenamingKey(key);
    setRenameDraft(target.name);
  };

  const commitRenameBucket = () => {
    if (!renamingKey) return;
    const trimmed = renameDraft.trim();
    if (trimmed) {
      setAiBuckets(prev => prev.map(b => (b.key === renamingKey ? { ...b, name: trimmed } : b)));
    }
    setRenamingKey(undefined);
  };

  const plannedSummary = useMemo(() => {
    const existingByLower = new Map(existingContainers.map(c => [c.name.trim().toLowerCase(), c.id]));
    const newKeys = new Set<string>();
    let movedCount = 0;
    for (const [targetKey, list] of assignedByTarget) {
      if (!list.length || targetKey === KEEP_TARGET_KEY) continue;
      if (targetKey.startsWith('existing:')) {
        const id = targetKey.slice('existing:'.length);
        if (existingContainerById.has(id)) movedCount += list.length;
        continue;
      }
      const bucket = aiBucketByKey.get(targetKey);
      const name = bucket?.name.trim() ?? '';
      if (!name) continue;
      if (!existingByLower.has(name.toLowerCase())) newKeys.add(name.toLowerCase());
      movedCount += list.length;
    }
    return { movedCount, newFolderCount: newKeys.size };
  }, [aiBucketByKey, assignedByTarget, existingContainerById, existingContainers]);

  const handleConfirm = () => {
    if (applying || state.status !== 'preview' || plannedSummary.movedCount === 0) return;

    if (state.mode === 'groups') {
      const moves: AiProjectGroupMove[] = [];
      for (const [targetKey, list] of assignedByTarget) {
        if (!targetKey.startsWith('existing:')) continue;
        const groupId = targetKey.slice('existing:'.length);
        const container = existingContainerById.get(groupId);
        if (!container) continue;
        for (const item of list) {
          moves.push({
            itemId: item.id,
            title: item.title,
            url: item.url,
            toGroupId: container.id,
            toGroupName: container.name,
            reason: initialPlanState.reasons.get(item.id) ?? '',
          });
        }
      }
      void onApplyGroups(moves);
      return;
    }

    if (state.mode === 'board') {
      const existingByLower = new Map(existingContainers.map(c => [c.name.trim().toLowerCase(), c]));
      const moves: AiOrganizeBoardMove[] = [];
      for (const [targetKey, list] of assignedByTarget) {
        if (!list.length || targetKey === KEEP_TARGET_KEY) continue;
        if (targetKey.startsWith('existing:')) {
          const id = targetKey.slice('existing:'.length);
          const container = existingContainerById.get(id);
          if (!container) continue;
          for (const item of list) {
            moves.push({
              itemId: item.id,
              title: item.title,
              url: item.url,
              fromProjectId: null,
              toProjectId: container.id,
              toProjectName: container.name,
              createProject: false,
              reason: initialPlanState.reasons.get(item.id) ?? '',
            });
          }
        } else {
          const bucket = aiBucketByKey.get(targetKey);
          const name = bucket?.name.trim() ?? '';
          if (!name) continue;
          const matchedExisting = existingByLower.get(name.toLowerCase());
          for (const item of list) {
            moves.push({
              itemId: item.id,
              title: item.title,
              url: item.url,
              fromProjectId: null,
              toProjectId: matchedExisting?.id ?? null,
              toProjectName: matchedExisting?.name ?? name,
              createProject: !matchedExisting,
              reason: initialPlanState.reasons.get(item.id) ?? '',
            });
          }
        }
      }
      void onApplyBoard(moves);
    }
  };

  const dropHandlers = (targetKey: string) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!draggingItemId) return;
      event.preventDefault();
      if (dropTargetKey !== targetKey) setDropTargetKey(targetKey);
    },
    onDragLeave: () => {
      if (dropTargetKey === targetKey) setDropTargetKey(undefined);
    },
    onDrop: (event: React.DragEvent) => {
      event.preventDefault();
      const itemId = draggingItemId || event.dataTransfer?.getData('text/plain');
      if (itemId) moveItemToTarget(itemId, targetKey);
    },
  });

  const renderRightMovableItem = (item: Item, isMoved: boolean) => (
    <li key={item.id} className="ai-tree-node">
      <div
        className="ai-tree-bm-row"
        data-right-item-id={item.id}
        data-movable="true"
        data-moved={isMoved || undefined}
        data-selected={selectedItemId === item.id || undefined}
        draggable={!applying}
        title={item.url}
        onClick={() => selectItem(item.id, 'right')}
        onContextMenu={event => {
          event.preventDefault();
          event.stopPropagation();
          setSelectedItemId(item.id);
          setContextMenu({ kind: 'item', itemId: item.id, x: event.clientX, y: event.clientY });
        }}
        onDragStart={event => {
          setDraggingItemId(item.id);
          setSelectedItemId(item.id);
          event.dataTransfer?.setData('text/plain', item.id);
        }}
        onDragEnd={() => {
          setDraggingItemId(undefined);
          setDropTargetKey(undefined);
        }}
      >
        <span className="ai-tree-bm-dot" aria-hidden="true" />
        <span className="ai-folder-bm-title">{item.title || item.url}</span>
        {isMoved && <span className="ai-bookmark-added-badge">{t.aiFolderMovedBadge}</span>}
        <span className="ai-folder-bm-domain">{sourceLabel(item.url)}</span>
        <button
          type="button"
          className="ai-tree-move-btn"
          data-testid={`ai-move-item-${item.id}`}
          aria-label={t.aiFolderMoveTo}
          title={t.aiFolderMoveTo}
          onClick={event => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            setSelectedItemId(item.id);
            setContextMenu({ kind: 'item', itemId: item.id, x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <PopupIcon name="drive_file_move" />
        </button>
      </div>
    </li>
  );

  const title = state.mode === 'groups'
    ? (state.status === 'preview'
      ? t.aiGroupProjectTitle(state.plan.projectName)
      : state.projectName ? t.aiGroupProjectTitle(state.projectName) : t.aiGroupProject)
    : t.aiOrganizeBoardTitle;
  const sourceGroupLabel = isGroupsMode ? t.ungroupedSection : t.inbox;
  const keepLabel = isGroupsMode ? t.aiGroupKeepUngrouped : t.aiBoardKeepInInbox;
  const keepItems = assignedByTarget.get(KEEP_TARGET_KEY) ?? [];
  const totalScopedCount = sourceItems.length + existingContainers.reduce((sum, c) => sum + c.existingItems.length, 0);
  const toggleLeft = (key: string) => setLeftExpanded(prev => ({ ...prev, [key]: !prev[key] }));
  const toggleRight = (key: string) => setRightExpanded(prev => ({ ...prev, [key]: !prev[key] }));

  return (
    <div className="ai-organize-backdrop" role="presentation" {...backdropClose}>
      <div
        id="ai-organize-modal"
        className="ai-organize-modal ai-folder-modal liquid-glass-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={state.status === 'loading' || applying}
        data-ai-organize-mode={state.mode}
        data-ai-organize-status={state.status}
      >
        <div className="ai-organize-header">
          <div className="ai-organize-heading">
            <PopupIcon name="auto_awesome" />
            <h2 id={titleId}>{title}</h2>
          </div>
          <button
            type="button"
            className="popup-panel-icon popup-dialog-close"
            aria-label={t.close}
            title={t.close}
            disabled={applying}
            onClick={() => { if (!applying) onClose(); }}
          >
            <PopupIcon name="close" />
          </button>
        </div>

        {state.status === 'loading' && (
          <>
            <div className="ai-organize-state" role="status">
              <span className="board-loader" aria-hidden="true" />
              <p>{t.aiOrganizeLoading}</p>
            </div>
            <div className="ai-organize-footer">
              <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose}>
                {t.cancel}
              </button>
            </div>
          </>
        )}

        {state.status === 'error' && (
          <>
            <div className="ai-organize-state ai-organize-state-error" role="alert">
              <PopupIcon name="error" />
              <p>{state.message}</p>
              {state.detail && <p data-testid="ai-organize-error-detail">{state.detail}</p>}
            </div>
            <div className="ai-organize-footer">
              <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose}>
                {t.close}
              </button>
              {isAiActionableErrorCode(state.errorCode) && (
                <button
                  type="button"
                  className="popup-panel-button popup-panel-primary"
                  data-testid="ai-error-check-api-btn"
                  onClick={openAiSettingsPage}
                >
                  {t.aiCheckApi}
                </button>
              )}
            </div>
          </>
        )}

        {state.status === 'empty' && (
          <>
            <div className="ai-organize-state" role="status">
              <PopupIcon name="check_circle" />
              <p>{isGroupsMode ? t.aiGroupProjectEmpty : t.aiOrganizeEmpty}</p>
            </div>
            <div className="ai-organize-footer">
              <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose}>
                {t.close}
              </button>
            </div>
          </>
        )}

        {state.status === 'preview' && (
          <>
            <p className="ai-folder-header-hint">{isGroupsMode ? t.aiGroupTreeHint : t.aiBoardTreeHint}</p>
            <div className="ai-folder-stage" ref={stageRef} data-locale={locale}>
              <section className="ai-folder-pane" aria-label={t.aiFolderCurrentPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderCurrentPane}</h3>
                  <span>{t.itemCount(totalScopedCount)}</span>
                </header>
                <div className="ai-folder-pane-body" ref={leftPaneRef} onScroll={computeConnector}>
                  <div className="ai-tree-folder-row">
                    <PopupIcon name="inbox" />
                    <span className="ai-tree-folder-label">{sourceGroupLabel}</span>
                    <span className="ai-tree-count">{sourceItems.length}</span>
                  </div>
                  <ul className="ai-tree-list ai-tree-children">
                    {sourceItems.map(item => {
                      const moved = (assignments[item.id] ?? KEEP_TARGET_KEY) !== KEEP_TARGET_KEY;
                      return (
                        <li key={item.id} className="ai-tree-node">
                          <div
                            className="ai-tree-bm-row"
                            data-left-item-id={item.id}
                            data-moved={moved || undefined}
                            data-selected={selectedItemId === item.id || undefined}
                            title={item.url}
                            onClick={() => selectItem(item.id, 'left')}
                          >
                            <span className="ai-tree-bm-dot" aria-hidden="true" />
                            <span className="ai-folder-bm-title">{item.title || item.url}</span>
                            <span className="ai-folder-bm-domain">{sourceLabel(item.url)}</span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>

                  {existingContainers.length > 0 && (
                    <ul className="ai-tree-list">
                      {existingContainers.map(container => {
                        const expanded = Boolean(leftExpanded[container.key]);
                        return (
                          <li key={container.key} className="ai-tree-node">
                            <div className="ai-tree-folder-row" onClick={() => toggleLeft(container.key)}>
                              <button
                                type="button"
                                className="ai-tree-toggle"
                                aria-expanded={expanded}
                                onClick={e => { e.stopPropagation(); toggleLeft(container.key); }}
                              >
                                <PopupIcon name="expand_more" />
                              </button>
                              <PopupIcon name="folder" />
                              <span className="ai-tree-folder-label">{container.name}</span>
                              <span className="ai-tree-count">{container.existingItems.length}</span>
                            </div>
                            {expanded && container.existingItems.length > 0 && (
                              <ul className="ai-tree-list ai-tree-children">
                                {container.existingItems.map(item => (
                                  <li key={item.id} className="ai-tree-node">
                                    <div className="ai-tree-bm-row" data-muted="true" title={item.url}>
                                      <span className="ai-tree-bm-dot" aria-hidden="true" />
                                      <span className="ai-folder-bm-title">{item.title || item.url}</span>
                                      <span className="ai-folder-bm-domain">{sourceLabel(item.url)}</span>
                                    </div>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </section>

              <div className="ai-folder-gutter" aria-hidden="true" />

              {connector && (
                <svg className="ai-folder-connector-svg" data-testid="ai-board-connector-svg" aria-hidden="true">
                  <path
                    className="ai-folder-connector-path"
                    d={`M ${connector.x1} ${connector.y1} C ${connector.x1 + 36} ${connector.y1}, ${connector.x2 - 36} ${connector.y2}, ${connector.x2} ${connector.y2}`}
                  />
                  <circle className="ai-folder-connector-dot" cx={connector.x1} cy={connector.y1} r={3.5} />
                  <circle className="ai-folder-connector-dot" cx={connector.x2} cy={connector.y2} r={3.5} />
                </svg>
              )}

              <section className="ai-folder-pane" aria-label={t.aiFolderProposedPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderProposedPane}</h3>
                  <span>{t.itemCount(totalScopedCount)}</span>
                </header>
                <div className="ai-folder-pane-body" ref={rightPaneRef} onScroll={computeConnector}>
                  <ul className="ai-tree-list">
                    {existingContainers.map(container => {
                      const addedItems = assignedByTarget.get(container.key) ?? [];
                      const expanded = Boolean(rightExpanded[container.key]);
                      return (
                        <li key={container.key} className="ai-tree-node" data-ai-proposed-group={container.key}>
                          <div
                            className="ai-tree-folder-row"
                            data-ai-added={addedItems.length > 0 || undefined}
                            data-drop-target-key={container.key}
                            data-drop-over={dropTargetKey === container.key || undefined}
                            onClick={() => toggleRight(container.key)}
                            {...dropHandlers(container.key)}
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(container.key); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            <PopupIcon name="folder" />
                            <span className="ai-tree-folder-label">{container.name}</span>
                            <span className="board-nav-trailing">
                              {addedItems.length > 0 && (
                                <span className="ai-bookmark-added-badge">+{addedItems.length}</span>
                              )}
                              <span className="ai-tree-count">{container.existingItems.length + addedItems.length}</span>
                            </span>
                          </div>
                          {expanded && (
                            <ul className="ai-tree-list ai-tree-children">
                              {addedItems.map(item => renderRightMovableItem(item, true))}
                              {container.existingItems.map(item => (
                                <li key={item.id} className="ai-tree-node">
                                  <div className="ai-tree-bm-row" data-muted="true" title={item.url}>
                                    <span className="ai-tree-bm-dot" aria-hidden="true" />
                                    <span className="ai-folder-bm-title">{item.title || item.url}</span>
                                    <span className="ai-folder-bm-domain">{sourceLabel(item.url)}</span>
                                  </div>
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      );
                    })}

                    {!isGroupsMode && aiBuckets.map(bucket => {
                      const items = assignedByTarget.get(bucket.key) ?? [];
                      const expanded = Boolean(rightExpanded[bucket.key]);
                      const isRenaming = renamingKey === bucket.key;
                      return (
                        <li key={bucket.key} className="ai-tree-node" data-ai-proposed-group={bucket.key}>
                          <div
                            className="ai-tree-folder-row"
                            data-ai-folder="true"
                            data-drop-target-key={bucket.key}
                            data-drop-over={dropTargetKey === bucket.key || undefined}
                            title={t.aiFolderRenameHint}
                            onClick={() => { if (!isRenaming) toggleRight(bucket.key); }}
                            onDoubleClick={event => {
                              event.stopPropagation();
                              startRenameBucket(bucket.key);
                            }}
                            onContextMenu={event => {
                              event.preventDefault();
                              event.stopPropagation();
                              setContextMenu({ kind: 'folder', key: bucket.key, x: event.clientX, y: event.clientY });
                            }}
                            {...dropHandlers(bucket.key)}
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(bucket.key); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            <AiFolderIcon />
                            {isRenaming ? (
                              <input
                                ref={renameInputRef}
                                type="text"
                                className="ai-folder-name-input"
                                data-testid="ai-board-folder-name-input"
                                aria-label={t.aiFolderRenameLabel}
                                placeholder={t.aiFolderRenamePlaceholder}
                                maxLength={28}
                                value={renameDraft}
                                onClick={e => e.stopPropagation()}
                                onChange={e => setRenameDraft(e.currentTarget.value)}
                                onBlur={commitRenameBucket}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') { e.preventDefault(); commitRenameBucket(); }
                                  else if (e.key === 'Escape') { e.preventDefault(); setRenamingKey(undefined); }
                                }}
                              />
                            ) : (
                              <span className="ai-tree-folder-label" data-ai-folder-label={bucket.key}>
                                {bucket.name}
                              </span>
                            )}
                            <span className="ai-tree-count">{items.length}</span>
                          </div>
                          {expanded && items.length > 0 && (
                            <ul className="ai-tree-list ai-tree-children">
                              {items.map(item => renderRightMovableItem(item, true))}
                            </ul>
                          )}
                        </li>
                      );
                    })}

                    <li className="ai-tree-node" data-ai-proposed-group={KEEP_TARGET_KEY}>
                      <div
                        className="ai-tree-folder-row"
                        data-drop-target-key={KEEP_TARGET_KEY}
                        data-drop-over={dropTargetKey === KEEP_TARGET_KEY || undefined}
                        {...dropHandlers(KEEP_TARGET_KEY)}
                      >
                        <PopupIcon name="inbox" />
                        <span className="ai-tree-folder-label">{sourceGroupLabel}</span>
                        <span className="ai-tree-count">{keepItems.length}</span>
                      </div>
                      {keepItems.length > 0 && (
                        <ul className="ai-tree-list ai-tree-children">
                          {keepItems.map(item => renderRightMovableItem(item, false))}
                        </ul>
                      )}
                    </li>
                  </ul>
                </div>
              </section>
            </div>

            {applyError && <p className="popup-panel-error ai-organize-apply-error" role="alert">{applyError}</p>}

            <div className="ai-organize-footer">
              <span className="ai-folder-footer-hint">
                {plannedSummary.movedCount === 0
                  ? (isGroupsMode ? t.aiGroupProjectEmpty : t.aiOrganizeEmpty)
                  : isGroupsMode
                    ? t.aiGroupTreeSummary(plannedSummary.movedCount)
                    : t.aiBoardTreeSummary(plannedSummary.movedCount, plannedSummary.newFolderCount)}
              </span>
              <div className="ai-folder-footer-actions">
                <button
                  type="button"
                  className="popup-panel-button popup-panel-secondary"
                  disabled={applying}
                  onClick={onClose}
                >
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="popup-panel-button popup-panel-primary"
                  disabled={applying || plannedSummary.movedCount === 0}
                  onClick={handleConfirm}
                >
                  {applying ? t.aiOrganizeApplying : t.aiOrganizeApply(plannedSummary.movedCount)}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {contextMenu && (
        <div
          className="ai-tree-context-menu liquid-glass-panel"
          data-ai-tree-menu="true"
          role="menu"
          style={{ left: Math.min(contextMenu.x, Math.max(12, window.innerWidth - 220)), top: Math.min(contextMenu.y, Math.max(12, window.innerHeight - 280)) }}
        >
          {contextMenu.kind === 'folder' ? (
            <button
              type="button"
              role="menuitem"
              data-testid="ai-board-folder-context-rename"
              onClick={() => startRenameBucket(contextMenu.key)}
            >
              <PopupIcon name="edit" />
              <span>{t.renameAction}</span>
            </button>
          ) : (
            <>
              <span className="ai-tree-context-label">{t.aiFolderMoveTo}</span>
              <button
                type="button"
                role="menuitem"
                data-move-target={KEEP_TARGET_KEY}
                onClick={() => moveItemToTarget(contextMenu.itemId, KEEP_TARGET_KEY)}
              >
                <PopupIcon name="inbox" />
                <span>{keepLabel}</span>
              </button>
              {existingContainers.map(container => (
                <button
                  type="button"
                  key={container.key}
                  role="menuitem"
                  data-move-target={container.key}
                  onClick={() => moveItemToTarget(contextMenu.itemId, container.key)}
                >
                  <PopupIcon name="folder" />
                  <span>{container.name}</span>
                </button>
              ))}
              {!isGroupsMode && aiBuckets.map(bucket => (
                <button
                  type="button"
                  key={bucket.key}
                  role="menuitem"
                  data-move-target={bucket.key}
                  onClick={() => moveItemToTarget(contextMenu.itemId, bucket.key)}
                >
                  <AiFolderIcon />
                  <span>{bucket.name}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
