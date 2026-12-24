import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { isAiActionableErrorCode } from '../core/ai';
import type { AiOrganizeBoardMove, AiProjectGroupMove } from '../core/ai/types';
import type { BoardGroup, Item, Language, Project } from '../core/db/types';
import type { AiOrganizeModalState } from './ai-organize-modal';
import { computeTreeMultiSelect, usePaneMarqueeSelect, useRightPaneMultiDrag, useTreeConnector } from './ai-tree-connector';
import type { BoardMessages } from './board-messages';
import { useBackdropClose, useEscapeToClose, useOutsidePointerDismiss, useReturnFocus } from './library-hooks';
import { AiFolderIcon, MoveToFolderIcon, PopupIcon, sourceLabel } from './popup-parts';

const KEEP_TARGET_KEY = '__keep__';

interface ProposedAiBucket {
  key: string;
  name: string;
}

type TreeContextMenu =
  | { kind: 'folder'; key: string; x: number; y: number }
  | { kind: 'item'; itemIds: string[]; x: number; y: number };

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

  // Existing target containers (projects in 'board' mode, sub-groups in 'groups' mode) indexed in a single O(N) pass.
  const existingContainers = useMemo(() => {
    if (isGroupsMode) {
      const byGroup = new Map<string, Item[]>();
      for (const item of activeItems) {
        if (!item.groupId) continue;
        const list = byGroup.get(item.groupId) ?? [];
        list.push(item);
        byGroup.set(item.groupId, list);
      }
      return projectGroups.map(group => ({
        id: group.id,
        key: `existing:${group.id}`,
        name: group.name,
        existingItems: byGroup.get(group.id) ?? [],
      }));
    }
    const byProject = new Map<string, Item[]>();
    for (const item of activeItems) {
      if (!item.projectId) continue;
      const list = byProject.get(item.projectId) ?? [];
      list.push(item);
      byProject.set(item.projectId, list);
    }
    return projects.map(project => ({
      id: project.id,
      key: `existing:${project.id}`,
      name: project.name,
      existingItems: byProject.get(project.id) ?? [],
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
  const [selectedItemIds, setSelectedItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [hoveredItemId, setHoveredItemId] = useState<string>();
  const [leftExpanded, setLeftExpanded] = useState<Record<string, boolean>>({});
  const [rightExpanded, setRightExpanded] = useState<Record<string, boolean>>(() => initialPlanState.nextRightExpanded);
  const [renamingKey, setRenamingKey] = useState<string>();
  const [renameDraft, setRenameDraft] = useState('');
  const [contextMenu, setContextMenu] = useState<TreeContextMenu>();
  const [layoutRev, setLayoutRev] = useState(0);

  if (trackedPlan !== previewPlan) {
    setTrackedPlan(previewPlan);
    setAiBuckets(initialPlanState.newBuckets);
    setAssignments(initialPlanState.nextAssignments);
    setRightExpanded(initialPlanState.nextRightExpanded);
    setSelectedItemId(undefined);
    setSelectedItemIds(new Set());
    setRenamingKey(undefined);
    setContextMenu(undefined);
    setLayoutRev(r => r + 1);
  }

  useReturnFocus(true);
  useOutsidePointerDismiss(Boolean(contextMenu), '[data-ai-tree-menu]', () => setContextMenu(undefined));
  useEscapeToClose(Boolean(contextMenu), () => setContextMenu(undefined));
  useEscapeToClose(!renamingKey && !contextMenu && selectedItemIds.size > 0, () => {
    setSelectedItemIds(new Set());
    setSelectedItemId(undefined);
  }, applying);
  useEscapeToClose(!renamingKey && !contextMenu && selectedItemIds.size === 0, onClose, applying);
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

  const layoutKey = `${state.status}|${layoutRev}`;
  const { connectors, recompute: computeConnector, scrollCounterpartIntoView } = useTreeConnector({
    stageRef,
    leftBodyRef: leftPaneRef,
    rightBodyRef: rightPaneRef,
    selectedId: selectedItemId,
    selectedIds: selectedItemIds,
    hoveredId: hoveredItemId,
    leftAttr: 'data-left-item-id',
    rightAttr: 'data-right-item-id',
    layoutKey,
  });

  const expandTargetsFor = useCallback((ids: Iterable<string>) => {
    let changed = false;
    setRightExpanded(prev => {
      const next = { ...prev };
      for (const id of ids) {
        const targetKey = assignments[id];
        if (targetKey && targetKey !== KEEP_TARGET_KEY && !next[targetKey]) {
          next[targetKey] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    if (changed) setLayoutRev(r => r + 1);
  }, [assignments]);

  const leftMarquee = usePaneMarqueeSelect({
    paneRef: leftPaneRef,
    rowAttr: 'data-left-item-id',
    baseSelectedIds: selectedItemIds,
    disabled: applying,
    onSelectChange: (ids, lastId, finished) => {
      const nextSet = new Set(ids);
      setSelectedItemIds(nextSet);
      setSelectedItemId(lastId);
      if (ids.length > 0) expandTargetsFor(ids);
      if (finished && lastId) scrollCounterpartIntoView(lastId, 'left');
    },
  });

  const leftOrderedIds = useMemo(() => sourceItems.map(item => item.id), [sourceItems]);
  const rightOrderedIds = useMemo(() => {
    const ordered: string[] = [];
    for (const container of existingContainers) {
      if (rightExpanded[container.key]) {
        for (const item of assignedByTarget.get(container.key) ?? []) ordered.push(item.id);
      }
    }
    if (!isGroupsMode) {
      for (const bucket of aiBuckets) {
        if (rightExpanded[bucket.key]) {
          for (const item of assignedByTarget.get(bucket.key) ?? []) ordered.push(item.id);
        }
      }
    }
    for (const item of assignedByTarget.get(KEEP_TARGET_KEY) ?? []) ordered.push(item.id);
    return ordered;
  }, [aiBuckets, assignedByTarget, existingContainers, isGroupsMode, rightExpanded]);

  const selectItem = (
    itemId: string,
    side: 'left' | 'right',
    mode: 'single' | 'toggle' | 'range' = 'single',
  ) => {
    const ordered = side === 'left' ? leftOrderedIds : rightOrderedIds;
    const nextSelected = computeTreeMultiSelect(selectedItemIds, selectedItemId, itemId, ordered, mode);
    setSelectedItemIds(nextSelected);
    const nextActive = nextSelected.has(itemId) ? itemId : [...nextSelected].at(-1);
    setSelectedItemId(nextActive);
    if (nextSelected.size > 0) expandTargetsFor(nextSelected);
    if (nextActive) scrollCounterpartIntoView(nextActive, side);
  };

  const resolveEventSelectMode = (
    event: { shiftKey?: boolean },
  ): 'toggle' | 'range' => (event.shiftKey ? 'range' : 'toggle');

  const toggleGroupSelection = (targetKey: string, groupItems: readonly Item[]) => {
    if (applying || groupItems.length === 0) return;
    const ids = groupItems.map(item => item.id);
    const allChecked = ids.every(id => selectedItemIds.has(id));
    setSelectedItemIds(prev => {
      const next = new Set(prev);
      if (allChecked) {
        for (const id of ids) next.delete(id);
      } else {
        for (const id of ids) next.add(id);
      }
      return next;
    });
    if (allChecked) {
      setSelectedItemId(prev => (prev && ids.includes(prev) ? undefined : prev));
    } else {
      const lastId = ids[ids.length - 1];
      setSelectedItemId(lastId);
      setRightExpanded(prev => (prev[targetKey] ? prev : { ...prev, [targetKey]: true }));
      setLayoutRev(r => r + 1);
      if (lastId) scrollCounterpartIntoView(lastId, 'right');
    }
  };

  const moveItemsToTarget = (itemIds: readonly string[], targetKey: string) => {
    const validIds = itemIds.filter(id => sourceById.has(id));
    if (validIds.length === 0) return;
    setAssignments(prev => {
      const next = { ...prev };
      for (const id of validIds) next[id] = targetKey;
      return next;
    });
    if (targetKey !== KEEP_TARGET_KEY) {
      setRightExpanded(prev => ({ ...prev, [targetKey]: true }));
    }
    setLayoutRev(r => r + 1);
    setSelectedItemId(validIds[validIds.length - 1]);
    setSelectedItemIds(prev => {
      const next = new Set(prev);
      for (const id of validIds) next.add(id);
      return next;
    });
    setContextMenu(undefined);
  };

  const rightDrag = useRightPaneMultiDrag({
    paneRef: rightPaneRef,
    disabled: applying,
    onDrop: (ids, targetKey) => moveItemsToTarget(ids, targetKey),
  });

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
      setLayoutRev(r => r + 1);
    }
    setRenamingKey(undefined);
  };

  const movableItemIds = useMemo(
    () => sourceItems.filter(item => (assignments[item.id] ?? KEEP_TARGET_KEY) !== KEEP_TARGET_KEY).map(item => item.id),
    [assignments, sourceItems],
  );
  const allMovableSelected = movableItemIds.length > 0 && movableItemIds.every(id => selectedItemIds.has(id));

  const toggleSelectAll = useCallback(() => {
    if (applying || movableItemIds.length === 0) return;
    if (allMovableSelected) {
      setSelectedItemIds(new Set());
      setSelectedItemId(undefined);
      return;
    }
    setSelectedItemIds(new Set(movableItemIds));
    setSelectedItemId(movableItemIds[movableItemIds.length - 1]);
    expandTargetsFor(movableItemIds);
  }, [allMovableSelected, applying, expandTargetsFor, movableItemIds]);

  useEffect(() => {
    if (state.status !== 'preview' || applying || renamingKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'a') return;
      const target = event.target as HTMLElement | null;
      if (typeof target?.closest === 'function' && target.closest('input, textarea, [contenteditable="true"]')) return;
      if (movableItemIds.length === 0) return;
      event.preventDefault();
      setSelectedItemIds(new Set(movableItemIds));
      setSelectedItemId(movableItemIds[movableItemIds.length - 1]);
      expandTargetsFor(movableItemIds);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applying, expandTargetsFor, movableItemIds, renamingKey, state.status]);

  const plannedSummary = useMemo(() => {
    const existingByLower = new Map(existingContainers.map(c => [c.name.trim().toLowerCase(), c.id]));
    const newKeys = new Set<string>();
    let movedCount = 0;
    for (const [targetKey, list] of assignedByTarget) {
      if (!list.length || targetKey === KEEP_TARGET_KEY) continue;
      const selectedList = list.filter(item => selectedItemIds.has(item.id));
      if (selectedList.length === 0) continue;
      if (targetKey.startsWith('existing:')) {
        const id = targetKey.slice('existing:'.length);
        if (existingContainerById.has(id)) movedCount += selectedList.length;
        continue;
      }
      const bucket = aiBucketByKey.get(targetKey);
      const name = bucket?.name.trim() ?? '';
      if (!name) continue;
      if (!existingByLower.has(name.toLowerCase())) newKeys.add(name.toLowerCase());
      movedCount += selectedList.length;
    }
    return { movedCount, newFolderCount: newKeys.size };
  }, [aiBucketByKey, assignedByTarget, existingContainerById, existingContainers, selectedItemIds]);

  const handleConfirm = () => {
    if (applying || state.status !== 'preview' || plannedSummary.movedCount === 0) return;

    if (state.mode === 'groups') {
      const moves: AiProjectGroupMove[] = [];
      for (const [targetKey, list] of assignedByTarget) {
        if (!targetKey.startsWith('existing:')) continue;
        const selectedList = list.filter(item => selectedItemIds.has(item.id));
        if (selectedList.length === 0) continue;
        const groupId = targetKey.slice('existing:'.length);
        const container = existingContainerById.get(groupId);
        if (!container) continue;
        for (const item of selectedList) {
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
      if (moves.length > 0) void onApplyGroups(moves);
      return;
    }

    if (state.mode === 'board') {
      const existingByLower = new Map(existingContainers.map(c => [c.name.trim().toLowerCase(), c]));
      const moves: AiOrganizeBoardMove[] = [];
      for (const [targetKey, list] of assignedByTarget) {
        if (!list.length || targetKey === KEEP_TARGET_KEY) continue;
        const selectedList = list.filter(item => selectedItemIds.has(item.id));
        if (selectedList.length === 0) continue;
        if (targetKey.startsWith('existing:')) {
          const id = targetKey.slice('existing:'.length);
          const container = existingContainerById.get(id);
          if (!container) continue;
          for (const item of selectedList) {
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
          for (const item of selectedList) {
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
      if (moves.length > 0) void onApplyBoard(moves);
    }
  };

  const renderRightMovableItem = (item: Item, isMoved: boolean) => {
    const isSelected = selectedItemIds.has(item.id);
    const isUnchecked = isMoved && selectedItemIds.size > 0 && !isSelected;
    const isDraggingThis = Boolean(rightDrag.dragState?.ids.includes(item.id));
    const actionIds = isSelected && selectedItemIds.size > 1 ? [...selectedItemIds] : [item.id];
    return (
    <li key={item.id} className="ai-tree-node">
      <div
        className="ai-tree-bm-row"
        data-right-item-id={item.id}
        data-movable="true"
        data-moved={isMoved || undefined}
        data-selected={isSelected || undefined}
        data-unchecked={isUnchecked || undefined}
        data-dragging={isDraggingThis || undefined}
        title={item.url}
        onPointerDown={event => rightDrag.startRowDrag(event, item.id, item.title || item.url, selectedItemIds)}
        onPointerEnter={() => setHoveredItemId(item.id)}
        onPointerLeave={() => setHoveredItemId(prev => (prev === item.id ? undefined : prev))}
        onClick={event => {
          if (rightDrag.consumeSuppressedClick()) return;
          selectItem(item.id, 'right', resolveEventSelectMode(event));
        }}
        onContextMenu={event => {
          event.preventDefault();
          event.stopPropagation();
          if (!isSelected) {
            setSelectedItemId(item.id);
            setSelectedItemIds(new Set([item.id]));
          }
          setContextMenu({ kind: 'item', itemIds: actionIds, x: event.clientX, y: event.clientY });
        }}
      >
        <button
          type="button"
          className="ai-tree-check"
          role="checkbox"
          aria-checked={isSelected}
          aria-label={t.aiFolderSelectItem}
          data-testid={`ai-select-right-item-${item.id}`}
          onClick={event => {
            event.stopPropagation();
            selectItem(item.id, 'right', event.shiftKey ? 'range' : 'toggle');
          }}
        >
          <span className="ai-tree-check-box" aria-hidden="true">{isSelected && <PopupIcon name="check" />}</span>
        </button>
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
            if (!isSelected) {
              setSelectedItemId(item.id);
              setSelectedItemIds(new Set([item.id]));
            }
            setContextMenu({ kind: 'item', itemIds: actionIds, x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <MoveToFolderIcon />
        </button>
      </div>
    </li>
    );
  };

  const title = state.mode === 'groups'
    ? (state.status === 'preview'
      ? t.aiGroupProjectTitle(state.plan.projectName)
      : state.projectName ? t.aiGroupProjectTitle(state.projectName) : t.aiGroupProject)
    : t.aiOrganizeBoardTitle;
  const sourceGroupLabel = isGroupsMode ? t.ungroupedSection : t.inbox;
  const keepLabel = isGroupsMode ? t.aiGroupKeepUngrouped : t.aiBoardKeepInInbox;
  const keepItems = assignedByTarget.get(KEEP_TARGET_KEY) ?? [];
  const totalScopedCount = sourceItems.length + existingContainers.reduce((sum, c) => sum + c.existingItems.length, 0);
  const toggleLeft = (key: string) => {
    setLeftExpanded(prev => ({ ...prev, [key]: !prev[key] }));
    setLayoutRev(r => r + 1);
  };
  const toggleRight = (key: string) => {
    setRightExpanded(prev => ({ ...prev, [key]: !prev[key] }));
    setLayoutRev(r => r + 1);
  };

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
                  <div className="ai-folder-pane-head-actions">
                    {movableItemIds.length > 0 && (
                      <button
                        type="button"
                        className="ai-tree-batch-btn"
                        data-testid="ai-board-select-all-btn"
                        disabled={applying}
                        onClick={toggleSelectAll}
                      >
                        {allMovableSelected ? t.aiFolderClearSelected : t.aiOrganizeSelectAll}
                      </button>
                    )}
                    <span>{t.itemCount(totalScopedCount)}</span>
                  </div>
                </header>
                <div
                  className="ai-folder-pane-body"
                  ref={leftPaneRef}
                  data-marquee-active={leftMarquee.marquee ? 'true' : undefined}
                  onPointerDown={leftMarquee.handlePointerDown}
                  onScroll={computeConnector}
                >
                  {leftMarquee.marquee && (
                    <div
                      className="ai-tree-marquee-box"
                      data-testid="ai-board-marquee-box"
                      style={{
                        left: `${leftMarquee.marquee.left}px`,
                        top: `${leftMarquee.marquee.top}px`,
                        width: `${leftMarquee.marquee.width}px`,
                        height: `${leftMarquee.marquee.height}px`,
                      }}
                      aria-hidden="true"
                    />
                  )}
                  <div className="ai-tree-folder-row">
                    <PopupIcon name="inbox" />
                    <span className="ai-tree-folder-label">{sourceGroupLabel}</span>
                    <span className="ai-tree-count">{sourceItems.length}</span>
                  </div>
                  <ul className="ai-tree-list ai-tree-children">
                    {sourceItems.map(item => {
                      const moved = (assignments[item.id] ?? KEEP_TARGET_KEY) !== KEEP_TARGET_KEY;
                      const isSelected = selectedItemIds.has(item.id);
                      return (
                        <li key={item.id} className="ai-tree-node">
                          <div
                            className="ai-tree-bm-row"
                            data-left-item-id={item.id}
                            data-moved={moved || undefined}
                            data-selected={isSelected || undefined}
                            title={item.url}
                            onPointerEnter={() => setHoveredItemId(item.id)}
                            onPointerLeave={() => setHoveredItemId(prev => (prev === item.id ? undefined : prev))}
                            onClick={event => {
                              if (leftMarquee.consumeSuppressedClick()) return;
                              selectItem(item.id, 'left', resolveEventSelectMode(event));
                            }}
                          >
                            <button
                              type="button"
                              className="ai-tree-check"
                              role="checkbox"
                              aria-checked={isSelected}
                              aria-label={t.aiFolderSelectItem}
                              data-testid={`ai-select-left-item-${item.id}`}
                              onClick={event => {
                                event.stopPropagation();
                                selectItem(item.id, 'left', event.shiftKey ? 'range' : 'toggle');
                              }}
                            >
                              <span className="ai-tree-check-box" aria-hidden="true">{isSelected && <PopupIcon name="check" />}</span>
                            </button>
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

              {connectors.length > 0 && (
                <svg className="ai-folder-connector-svg" data-testid="ai-board-connector-svg" aria-hidden="true">
                  {connectors.map(line => (
                    <g key={line.id} data-connector-id={line.id} data-active={line.active || undefined}>
                      <path
                        className="ai-folder-connector-path"
                        data-active={line.active || undefined}
                        data-dimmed={line.dimmed || undefined}
                        d={`M ${line.x1} ${line.y1} C ${line.x1 + 36} ${line.y1}, ${line.x2 - 36} ${line.y2}, ${line.x2} ${line.y2}`}
                      />
                      <circle className="ai-folder-connector-dot" data-active={line.active || undefined} data-dimmed={line.dimmed || undefined} cx={line.x1} cy={line.y1} r={line.active ? 3.5 : 2.8} />
                      <circle className="ai-folder-connector-dot" data-active={line.active || undefined} data-dimmed={line.dimmed || undefined} cx={line.x2} cy={line.y2} r={line.active ? 3.5 : 2.8} />
                    </g>
                  ))}
                </svg>
              )}

              <section className="ai-folder-pane" aria-label={t.aiFolderProposedPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderProposedPane}</h3>
                  {selectedItemIds.size > 0 ? (
                    <div className="ai-tree-batch-bar" data-testid="ai-board-batch-bar">
                      <span className="ai-tree-batch-count">{t.selected(selectedItemIds.size)}</span>
                      <button
                        type="button"
                        className="ai-tree-batch-btn"
                        data-testid="ai-board-batch-move-btn"
                        disabled={applying}
                        onClick={event => {
                          const rect = event.currentTarget.getBoundingClientRect();
                          setContextMenu({ kind: 'item', itemIds: [...selectedItemIds], x: rect.left, y: rect.bottom + 4 });
                        }}
                      >
                        <MoveToFolderIcon />
                        <span>{t.aiFolderMoveTo}</span>
                      </button>
                      <button
                        type="button"
                        className="ai-tree-batch-btn"
                        data-testid="ai-board-batch-clear-btn"
                        disabled={applying}
                        onClick={() => { setSelectedItemIds(new Set()); setSelectedItemId(undefined); }}
                      >
                        {t.aiFolderClearSelected}
                      </button>
                    </div>
                  ) : (
                    <span>{t.itemCount(totalScopedCount)}</span>
                  )}
                </header>
                <div className="ai-folder-pane-body" ref={rightPaneRef} onScroll={computeConnector}>
                  <ul className="ai-tree-list">
                    {existingContainers.map(container => {
                      const addedItems = assignedByTarget.get(container.key) ?? [];
                      const selectedAddedCount = selectedItemIds.size > 0
                        ? addedItems.filter(item => selectedItemIds.has(item.id)).length
                        : addedItems.length;
                      const expanded = Boolean(rightExpanded[container.key]);
                      const isOver = rightDrag.dragState?.overTargetKey === container.key;
                      return (
                        <li
                          key={container.key}
                          className="ai-tree-node"
                          data-ai-proposed-group={container.key}
                          data-drop-target-key={container.key}
                          data-drop-over={isOver || undefined}
                        >
                          <div
                            className="ai-tree-folder-row"
                            data-ai-added={selectedAddedCount > 0 || undefined}
                            data-drop-over={isOver || undefined}
                            onClick={() => toggleRight(container.key)}
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(container.key); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            {addedItems.length > 0 && (() => {
                              const checkedInContainer = addedItems.filter(item => selectedItemIds.has(item.id)).length;
                              const checkState = checkedInContainer === 0 ? false : checkedInContainer === addedItems.length ? true : 'mixed';
                              return (
                                <button
                                  type="button"
                                  className="ai-tree-check ai-tree-folder-check"
                                  role="checkbox"
                                  aria-checked={checkState}
                                  aria-label={t.aiFolderSelectGroup}
                                  data-testid={`ai-select-group-${container.key}`}
                                  onClick={e => { e.stopPropagation(); toggleGroupSelection(container.key, addedItems); }}
                                >
                                  <span className="ai-tree-check-box" aria-hidden="true">
                                    {checkState === true ? <PopupIcon name="check" /> : checkState === 'mixed' ? <span className="ai-tree-check-mixed" /> : null}
                                  </span>
                                </button>
                              );
                            })()}
                            <PopupIcon name="folder" />
                            <span className="ai-tree-folder-label">{container.name}</span>
                            <span className="board-nav-trailing">
                              {selectedAddedCount > 0 && (
                                <span className="ai-bookmark-added-badge">+{selectedAddedCount}</span>
                              )}
                              <span className="ai-tree-count">{container.existingItems.length + selectedAddedCount}</span>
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
                      const selectedInBucket = items.filter(item => selectedItemIds.has(item.id)).length;
                      const isUncheckedGroup = selectedItemIds.size > 0 && selectedInBucket === 0;
                      const expanded = Boolean(rightExpanded[bucket.key]);
                      const isRenaming = renamingKey === bucket.key;
                      const isOver = rightDrag.dragState?.overTargetKey === bucket.key;
                      return (
                        <li
                          key={bucket.key}
                          className="ai-tree-node"
                          data-ai-proposed-group={bucket.key}
                          data-drop-target-key={bucket.key}
                          data-drop-over={isOver || undefined}
                        >
                          <div
                            className="ai-tree-folder-row"
                            data-ai-folder="true"
                            data-unchecked={isUncheckedGroup || undefined}
                            data-drop-over={isOver || undefined}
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
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(bucket.key); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            {items.length > 0 && (() => {
                              const checkState = selectedInBucket === 0 ? false : selectedInBucket === items.length ? true : 'mixed';
                              return (
                                <button
                                  type="button"
                                  className="ai-tree-check ai-tree-folder-check"
                                  role="checkbox"
                                  aria-checked={checkState}
                                  aria-label={t.aiFolderSelectGroup}
                                  data-testid={`ai-select-group-${bucket.key}`}
                                  onClick={e => { e.stopPropagation(); toggleGroupSelection(bucket.key, items); }}
                                  onDoubleClick={e => e.stopPropagation()}
                                >
                                  <span className="ai-tree-check-box" aria-hidden="true">
                                    {checkState === true ? <PopupIcon name="check" /> : checkState === 'mixed' ? <span className="ai-tree-check-mixed" /> : null}
                                  </span>
                                </button>
                              );
                            })()}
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
                            <span className="ai-tree-count">
                              {selectedItemIds.size > 0 && selectedInBucket !== items.length
                                ? `${selectedInBucket}/${items.length}`
                                : items.length}
                            </span>
                          </div>
                          {expanded && items.length > 0 && (
                            <ul className="ai-tree-list ai-tree-children">
                              {items.map(item => renderRightMovableItem(item, true))}
                            </ul>
                          )}
                        </li>
                      );
                    })}

                    <li
                      className="ai-tree-node"
                      data-ai-proposed-group={KEEP_TARGET_KEY}
                      data-drop-target-key={KEEP_TARGET_KEY}
                      data-drop-over={rightDrag.dragState?.overTargetKey === KEEP_TARGET_KEY || undefined}
                    >
                      <div
                        className="ai-tree-folder-row"
                        data-drop-over={rightDrag.dragState?.overTargetKey === KEEP_TARGET_KEY || undefined}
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
                {movableItemIds.length === 0
                  ? (isGroupsMode ? t.aiGroupProjectEmpty : t.aiOrganizeEmpty)
                  : plannedSummary.movedCount === 0
                    ? t.aiBoardSelectPrompt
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

      {rightDrag.dragState && (
        <div
          className="ai-tree-drag-ghost liquid-glass-panel"
          data-testid="ai-tree-drag-ghost"
          style={{ left: `${rightDrag.dragState.x + 14}px`, top: `${rightDrag.dragState.y + 12}px` }}
          aria-hidden="true"
        >
          <span className="ai-tree-drag-ghost-title">{rightDrag.dragState.label}</span>
          {rightDrag.dragState.ids.length > 1 && (
            <span className="ai-tree-drag-ghost-count">{t.selected(rightDrag.dragState.ids.length)}</span>
          )}
        </div>
      )}

      {contextMenu && (
        <div
          className="ai-tree-context-menu liquid-glass-panel"
          data-ai-tree-menu="true"
          role="menu"
          style={{ left: Math.min(contextMenu.x, Math.max(12, (window.innerWidth || 1280) - 220)), top: Math.min(contextMenu.y, Math.max(12, (window.innerHeight || 800) - 280)) }}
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
              <span className="ai-tree-context-label">
                {contextMenu.itemIds.length > 1
                  ? t.aiFolderMoveSelectedLabel(contextMenu.itemIds.length)
                  : t.aiFolderMoveTo}
              </span>
              <button
                type="button"
                role="menuitem"
                data-move-target={KEEP_TARGET_KEY}
                onClick={() => moveItemsToTarget(contextMenu.itemIds, KEEP_TARGET_KEY)}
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
                  onClick={() => moveItemsToTarget(contextMenu.itemIds, container.key)}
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
                  onClick={() => moveItemsToTarget(contextMenu.itemIds, bucket.key)}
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
