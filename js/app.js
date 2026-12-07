// Main application controller: wires modules, Live Firebase collaboration (24h TTL), Lazy Loading, Anchor & Cross-Account Clipboard

import {
  BG_LINE_COLORS,
  CLIPBOARD_MARKER_PREFIX,
  DEFAULT_BG_STYLE,
  DRAW_COLORS,
  DRAW_WIDTHS,
  MARKER_COLORS,
  STORAGE_KEYS,
  isFirebaseConfigured,
  loadFirebaseConfig,
  loadGitHubConfig,
  saveFirebaseConfig,
  saveGitHubConfig,
  uid
} from './config.js';
import { StorageService } from './storage.js';
import { HistoryManager } from './history.js';
import { ViewportController } from './viewport.js';
import { ObjectsManager } from './objects.js';
import { DrawingManager } from './drawing.js';
import { SelectionManager, decodeObjPayload } from './selection.js';
import { BoardsManager } from './boards.js';
import { LiveSessionManager } from './live.js';

const $ = (id) => document.getElementById(id);

const AUTOSAVE_DEBOUNCE_MS = 4000;
const INDEX_TOUCH_INTERVAL_MS = 3 * 60 * 1000;
const AUTO_RETRY_SAVE_MS = 15000;

class WhiteboardApp {
  constructor() {
    this.ghConfig = loadGitHubConfig();
    this.fbConfig = loadFirebaseConfig();
    this.storage = new StorageService(this.ghConfig);

    this.currentTool = 'select';
    this.defaultFont = localStorage.getItem(STORAGE_KEYS.DEFAULT_FONT) || 'sans';
    this.currentBoard = null;
    this.isDirty = false;
    this.isSaving = false;
    this.saveQueued = false;
    this.saveQueuedManual = false;
    this._saveVersion = 0;
    this._lastIndexTouchAt = 0;
    this._activeSavePromise = null;
    this.autosaveTimer = null;
    this.retrySaveTimer = null;
    this.modalBoardMode = 'create';
    this.modalBoardEditId = null;
    this.modalMarkerEditId = null;
    this.modalMarkerColor = MARKER_COLORS[0];
    this.teleportHistory = [];
    this.draggingMarkerId = null;

    // Track cursor position inside viewport so Ctrl+V always pastes right under the cursor
    this.lastPointerClient = null;
    this.isPointerInViewport = false;
    this._lastPasteKey = '';
    this._consecutivePasteAtSameSpot = 0;

    // Detect if opened via student invite link (?room=...&db=...)
    const params = new URLSearchParams(window.location.search);
    this.inviteRoomId = params.get('room');
    this.inviteDbUrl = params.get('db');
    this.isStudentMode = Boolean(this.inviteRoomId && this.inviteDbUrl);
    this.studentPerm = 'edit';
    this.lastRemoteCamera = null;

    // Multi-touch tracker for 2-finger pinch-to-zoom & pan on tablets/phones
    this.activeTouches = new Map();
    this.pinchCooldown = false;
    this.activeDrawPointerId = null;

    this._initModules();
    this._initUI();
    this._bindEvents();

    if (this.isStudentMode) {
      this._bootStudent();
    } else {
      this._bootTeacher();
    }
  }

  getNextZIndex() {
    let maxZ = 0;
    for (const o of this.objects.getObjects()) {
      if ((o.zIndex ?? 0) > maxZ) maxZ = o.zIndex ?? 0;
    }
    for (const s of this.drawing.getStrokes()) {
      if ((s.zIndex ?? 0) > maxZ) maxZ = s.zIndex ?? 0;
    }
    return maxZ + 1;
  }

  getMinZIndex() {
    let minZ = Infinity;
    for (const o of this.objects.getObjects()) {
      if ((o.zIndex ?? 0) < minZ) minZ = o.zIndex ?? 0;
    }
    for (const s of this.drawing.getStrokes()) {
      if ((s.zIndex ?? 0) < minZ) minZ = s.zIndex ?? 0;
    }
    return isFinite(minZ) ? minZ - 1 : 0;
  }

  _canDraw() {
    if (!this.isStudentMode) return true;
    return this.studentPerm === 'draw' || this.studentPerm === 'edit';
  }

  _canWriteText() {
    if (!this.isStudentMode) return true;
    return this.studentPerm === 'draw' || this.studentPerm === 'edit';
  }

  _canEditObjects() {
    if (!this.isStudentMode) return true;
    return this.studentPerm === 'edit';
  }

  _initModules() {
    this.viewport = new ViewportController(
      $('viewport'),
      $('world'),
      (zoom) => {
        $('btn-zoom-reset').textContent = `${Math.round(zoom * 100)}%`;
      },
      () => {
        if (this.objects) this.objects.scheduleViewportSync();
        if (this.live && this.live.isActive() && this.live.isTeacher() && this.live.followCamera) {
          this.live.pushCamera(this.viewport.getCameraState(), false);
        }
      }
    );

    this.history = new HistoryManager(60, () => {
      $('btn-undo').disabled = !this.history.canUndo();
      $('btn-redo').disabled = !this.history.canRedo();
    });

    this.objects = new ObjectsManager({
      layerEl: $('objects-layer'),
      viewport: this.viewport,
      storage: this.storage,
      getNextZIndex: () => this.getNextZIndex(),
      getSelectedIds: () => (this.selection ? this.selection.selectedIds : new Set()),
      getAnchorObjectId: () => this.currentBoard?.anchorObjectId || null,
      onMarkersChange: () => this._renderMarkersUI(),
      onLiveObjectUpdate: (id) => this._pushLiveDeltaOnly({ changedObjectIds: [id] }),
      onMutate: (reason, meta) => this._onBoardMutated(reason, meta),
      onEditStateChange: () => {
        if (this.selection) this.selection.render();
      }
    });

    this.drawing = new DrawingManager({
      strokesLayer: $('strokes-layer'),
      activeGroup: $('active-stroke-group'),
      remoteActiveGroup: $('remote-active-strokes-group'),
      viewport: this.viewport,
      getNextZIndex: () => this.getNextZIndex(),
      onLiveStroke: (s) => this.live && this.live.pushLiveStroke(s),
      onMutate: (reason, meta) => this._onBoardMutated(reason, meta)
    });

    this.selection = new SelectionManager({
      viewportEl: $('viewport'),
      selectionBoxEl: $('selection-box'),
      outlinesEl: $('selection-items-outlines'),
      marqueeEl: $('marquee-box'),
      toolbarEl: $('object-toolbar'),
      viewport: this.viewport,
      objects: this.objects,
      drawing: this.drawing,
      storage: this.storage,
      isTeacher: () => !this.isStudentMode,
      canEditObjects: () => this._canEditObjects(),
      canWriteText: () => this._canWriteText(),
      getNextZIndex: () => this.getNextZIndex(),
      getMinZIndex: () => this.getMinZIndex(),
      getCurrentBoardId: () => this.currentBoard?.id || null,
      getAnchorObjectId: () => this.currentBoard?.anchorObjectId || null,
      onToggleAnchor: (id) => this._toggleAnchorObject(id),
      onEditMarker: (id) => this._openMarkerModal(id),
      onSendSelectedToMarker: (markerId) => this.sendSelectedToMarker(markerId),
      onOpenMarkersMenu: () => this._openMarkersSidebar(true),
      onSelectionChange: () => {
        if (!this.isStudentMode) {
          this._renderMarkersUI();
        }
      },
      onLiveTransform: (meta) => this._pushLiveDeltaOnly(meta),
      onMutate: (reason, meta) => this._onBoardMutated(reason, meta),
      onToast: (msg) => this.toast(msg)
    });

    this.boards = new BoardsManager({
      listEl: $('boards-list'),
      filtersEl: $('folder-filters'),
      searchEl: $('board-search'),
      datalistEl: $('folders-datalist'),
      storage: this.storage,
      onSelectBoard: (id) => this.openBoard(id),
      onToast: (msg) => this.toast(msg)
    });

    this.live = new LiveSessionManager({
      cursorsLayerEl: $('cursors-layer'),
      onRemoteObjects: (remoteMap) => this._applyRemoteObjects(remoteMap),
      onRemoteStrokes: (remoteMap) => this._applyRemoteStrokes(remoteMap),
      onRemoteLiveStrokes: (map, myId) => this.drawing.renderRemoteActiveStrokes(map, myId),
      onRemoteMeta: (meta, effPerm) => this._applyRemoteMeta(meta, effPerm),
      onRemoteCamera: (cam) => {
        this.lastRemoteCamera = cam;
        this.viewport.fitWorldRect(cam.cx, cam.cy, cam.viewW, cam.viewH, cam.zoom || 1);
        this.objects.scheduleViewportSync();
      },
      onStudentsChange: (students) => this._renderStudentsList(students),
      onSessionEnded: () => {
        $('modal-session-ended').classList.remove('hidden');
      },
      onAutoExpired: () => {
        $('live-bar').classList.add('hidden');
        const btn = $('btn-live-toggle');
        btn.classList.remove('is-live');
        btn.textContent = '📡 Спільний урок';
        this.toast('⏰ Спільний урок автоматично завершено (минуло 24 години)');
      },
      onToast: (msg) => this.toast(msg)
    });

    this.storage.setRemoteAssetResolver((path) => this.live.resolveRoomAsset(path));
    this.storage.setRateLimitHandler((mins) => {
      this.toast(`⏳ Ліміт GitHub тимчасово вичерпано. Кешовані фото працюють, нові завантажаться через ~${mins} хв.`, 6500);
    });
  }

  _initUI() {
    $('select-default-font').value = this.defaultFont;

    const swatchesEl = $('color-swatches');
    DRAW_COLORS.forEach((col) => {
      const btn = document.createElement('button');
      btn.className = `swatch-btn ${col === this.drawing.color ? 'active' : ''}`;
      btn.style.backgroundColor = col;
      btn.title = col;
      btn.addEventListener('click', () => {
        btn.blur();
        this.drawing.setColor(col);
        swatchesEl.querySelectorAll('.swatch-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
      swatchesEl.appendChild(btn);
    });

    const widthsEl = $('width-swatches');
    DRAW_WIDTHS.forEach((w) => {
      const btn = document.createElement('button');
      btn.className = `width-btn ${w.size === this.drawing.width ? 'active' : ''}`;
      btn.title = `Товщина ${w.id.toUpperCase()}`;
      const dot = document.createElement('span');
      dot.className = 'width-dot';
      dot.style.width = `${w.dot}px`;
      dot.style.height = `${w.dot}px`;
      btn.appendChild(dot);
      btn.addEventListener('click', () => {
        btn.blur();
        this.drawing.setWidth(w.size);
        widthsEl.querySelectorAll('.width-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
      widthsEl.appendChild(btn);
    });

    const bgSwatchesEl = $('bg-line-swatches');
    BG_LINE_COLORS.forEach((c) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bg-line-swatch';
      btn.dataset.color = c.value;
      btn.title = c.label;
      if (c.value) {
        btn.style.backgroundColor = c.value;
      } else {
        btn.textContent = 'A';
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._updateBgStyle({ color: c.value });
      });
      bgSwatchesEl.appendChild(btn);
    });

    // Restore right markers sidebar collapsed preference
    if (!this.isStudentMode) {
      const savedCollapsed = localStorage.getItem(STORAGE_KEYS.MARKERS_PANEL_COLLAPSED);
      const startCollapsed = savedCollapsed === null
        ? window.innerWidth <= 960
        : savedCollapsed === '1';
      this._setMarkersSidebarCollapsed(startCollapsed, false);
    }
  }

  _bindEvents() {
    const toggleSidebar = (e) => {
      e?.currentTarget?.blur();
      $('sidebar').classList.toggle('collapsed');
      setTimeout(() => this.objects.scheduleViewportSync(), 220);
    };
    $('btn-open-sidebar').addEventListener('click', toggleSidebar);
    $('btn-toggle-sidebar-inner').addEventListener('click', toggleSidebar);

    document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        btn.blur();
        this.setTool(btn.dataset.tool);
      });
    });

    $('select-default-font').addEventListener('change', (e) => {
      this.defaultFont = e.target.value;
      localStorage.setItem(STORAGE_KEYS.DEFAULT_FONT, this.defaultFont);
      e.target.blur();
    });

    $('btn-undo').addEventListener('click', (e) => { e.currentTarget.blur(); this.undo(); });
    $('btn-redo').addEventListener('click', (e) => { e.currentTarget.blur(); this.redo(); });

    $('btn-upload-image').addEventListener('click', (e) => {
      e.currentTarget.blur();
      $('image-file-input').click();
    });
    $('image-file-input').addEventListener('change', async (e) => {
      const files = [...(e.target.files || [])];
      e.target.value = '';
      for (const file of files) {
        await this._handleImageInsert(file);
      }
    });

    $('btn-zoom-in').addEventListener('click', (e) => { e.currentTarget.blur(); this.viewport.zoomCenter(1.25); });
    $('btn-zoom-out').addEventListener('click', (e) => { e.currentTarget.blur(); this.viewport.zoomCenter(1 / 1.25); });
    $('btn-zoom-reset').addEventListener('click', (e) => { e.currentTarget.blur(); this.viewport.resetZoom(); });
    $('btn-zoom-home').addEventListener('click', (e) => { e.currentTarget.blur(); this.focusAnchorPhoto(); });
    $('btn-zoom-fit').addEventListener('click', (e) => { e.currentTarget.blur(); this.fitContent(); });
    $('btn-teleport-back').addEventListener('click', (e) => { e.currentTarget.blur(); this.returnFromTeleport(); });

    // Right Markers Sidebar & Modal
    $('btn-markers-menu').addEventListener('click', (e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      const isCollapsed = $('markers-sidebar').classList.contains('collapsed');
      this._setMarkersSidebarCollapsed(!isCollapsed, true);
    });
    $('btn-collapse-markers').addEventListener('click', (e) => {
      e.currentTarget.blur();
      this._setMarkersSidebarCollapsed(true, true);
    });
    $('btn-open-markers-tab').addEventListener('click', (e) => {
      e.currentTarget.blur();
      this._setMarkersSidebarCollapsed(false, true);
    });
    const addMarkerFromSidebar = () => {
      if (this.isStudentMode) return;
      const inp = $('input-new-marker');
      const label = inp.value.trim() || this.objects.getNextMarkerLabel();
      const center = this.viewport.getCenterWorld();
      const created = this.objects.addMarkerAt(center, label);
      inp.value = '';
      this.setTool('select', { keepSelection: true });
      this.selection.selectOnly([created.id]);
      this.toast(`🚩 Мітку «${created.label}» поставлено (її можна перетягувати)`);
    };
    $('btn-add-marker-here').addEventListener('click', (e) => {
      e.currentTarget.blur();
      addMarkerFromSidebar();
    });
    $('input-new-marker').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addMarkerFromSidebar();
      }
    });
    $('btn-confirm-marker').addEventListener('click', () => this._confirmMarkerModal());
    $('input-marker-label').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._confirmMarkerModal();
    });

    // Background Line Style Popover (Color, Contrast, Thickness)
    $('btn-bg-style').addEventListener('click', (e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      const pop = $('bg-style-popover');
      const willOpen = pop.classList.contains('hidden');
      if (willOpen) {
        this._syncBgStyleControlsUI();
        pop.classList.remove('hidden');
      } else {
        pop.classList.add('hidden');
      }
    });
    $('bg-style-popover').addEventListener('click', (e) => e.stopPropagation());
    window.addEventListener('click', (e) => {
      if (!e.target.closest('.bg-style-wrap')) {
        $('bg-style-popover').classList.add('hidden');
      }
    });
    $('input-bg-line-color').addEventListener('input', (e) => {
      this._updateBgStyle({ color: e.target.value });
    });
    $('range-bg-opacity').addEventListener('input', (e) => {
      this._updateBgStyle({ opacity: Number(e.target.value) / 100 });
    });
    $('range-bg-thickness').addEventListener('input', (e) => {
      this._updateBgStyle({ thickness: Number(e.target.value) });
    });
    $('btn-bg-style-reset').addEventListener('click', () => {
      this._updateBgStyle({ ...DEFAULT_BG_STYLE });
      this.toast('Налаштування ліній фону скинуто');
    });

    $('btn-bg-theme').addEventListener('click', (e) => {
      e.currentTarget.blur();
      if (!this.currentBoard || this.isStudentMode) return;
      this.currentBoard.bgTheme = this.currentBoard.bgTheme === 'light' ? 'dark' : 'light';
      this._applyBoardBgUI();
      this.live.syncBoardMeta({ bgTheme: this.currentBoard.bgTheme });
      this._markDirty();
    });

    $('select-bg-pattern').addEventListener('change', (e) => {
      e.currentTarget.blur();
      if (!this.currentBoard || this.isStudentMode) return;
      this.currentBoard.bgPattern = e.target.value;
      this._applyBoardBgUI();
      this.live.syncBoardMeta({ bgPattern: this.currentBoard.bgPattern });
      this._markDirty();
    });

    $('current-board-title').addEventListener('change', async (e) => {
      if (!this.currentBoard || this.isStudentMode) return;
      const val = e.target.value.trim() || 'Без назви';
      this.currentBoard.title = val;
      e.target.value = val;
      await this.boards.updateBoardMeta(this.currentBoard.id, { title: val });
      this.live.syncBoardMeta({ title: val });
      this._markDirty();
    });

    $('btn-save-now').addEventListener('click', (e) => { e.currentTarget.blur(); this.saveCurrentBoard(true); });
    $('sync-status').addEventListener('click', () => {
      if ($('sync-status').classList.contains('status-error') && !this.isStudentMode) {
        this.saveCurrentBoard(true);
      }
    });
    $('btn-clear-drawings').addEventListener('click', (e) => {
      e.currentTarget.blur();
      if (this.drawing.clearAllDrawings()) {
        this.selection.pruneMissing();
        this.toast('Малюнки очищено (Ctrl+Z щоб повернути)');
      }
    });

    // Live Session Teacher Controls
    $('btn-live-toggle').addEventListener('click', (e) => {
      e.currentTarget.blur();
      this._toggleLiveSession();
    });
    $('btn-live-copy-link').addEventListener('click', (e) => {
      e.currentTarget.blur();
      this._copyInviteLink();
    });
    $('live-perm-group').querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.blur();
        const perm = btn.dataset.perm;
        $('live-perm-group').querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        await this.live.setGlobalPermission(perm);
        const labels = { view: '👁️ Учні лише дивляться', draw: '✏️ Учні можуть малювати і писати текст', edit: '🖐️ Повний доступ для учнів' };
        this.toast(labels[perm]);
      });
    });
    $('btn-live-call').addEventListener('click', async (e) => {
      e.currentTarget.blur();
      await this.live.pushCamera(this.viewport.getCameraState(), true);
      this.toast('📍 Екрани учнів перенесено до вас');
    });
    $('btn-live-follow').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.blur();
      const next = !this.live.followCamera;
      btn.classList.toggle('follow-active', next);
      await this.live.setFollowCamera(next, this.viewport.getCameraState());
      this.toast(next ? '🧲 Екрани учнів прив’язано до вашого' : 'Екрани учнів відв’язано');
    });
    $('btn-live-students').addEventListener('click', (e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      $('live-students-popover').classList.toggle('hidden');
    });
    window.addEventListener('click', (e) => {
      if (!e.target.closest('.live-students-wrap')) {
        $('live-students-popover').classList.add('hidden');
      }
    });
    $('btn-live-stop').addEventListener('click', (e) => {
      e.currentTarget.blur();
      this._stopLiveSession();
    });

    // Boards modal
    $('btn-new-board').addEventListener('click', () => this._openBoardModal('create'));
    window.addEventListener('open-board-modal', (e) => {
      this._openBoardModal(e.detail.mode, e.detail.board);
    });
    $('btn-confirm-board').addEventListener('click', () => this._confirmBoardModal());
    $('input-board-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._confirmBoardModal();
    });

    // Settings modal + Tabs (GitHub / Firebase)
    $('btn-open-settings').addEventListener('click', () => this._openSettingsModal('tab-github'));
    document.querySelectorAll('.modal-tab').forEach((tab) => {
      tab.addEventListener('click', () => this._switchSettingsTab(tab.dataset.tab));
    });
    $('btn-test-github').addEventListener('click', () => this._testGitHubFromModal());
    $('btn-save-settings').addEventListener('click', () => this._saveSettingsFromModal());
    $('btn-test-firebase').addEventListener('click', () => this._testFirebaseFromModal());
    $('btn-save-firebase').addEventListener('click', () => this._saveFirebaseFromModal());

    // Student Join Modal
    $('btn-student-enter').addEventListener('click', () => this._enterStudentRoom());
    $('input-student-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._enterStudentRoom();
    });

    document.querySelectorAll('.modal-close').forEach((btn) => {
      btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
    });

    if (!this.isStudentMode && window.innerWidth <= 960) {
      $('sidebar').classList.add('collapsed');
    }

    window.addEventListener('resize', () => {
      if (this.isStudentMode && this.lastRemoteCamera && this.live.followCamera) {
        const c = this.lastRemoteCamera;
        this.viewport.fitWorldRect(c.cx, c.cy, c.viewW, c.viewH, c.zoom || 1);
      }
      this.objects.scheduleViewportSync();
    });

    const vp = $('viewport');
    vp.addEventListener('pointerenter', (e) => {
      this.isPointerInViewport = true;
      this.lastPointerClient = { x: e.clientX, y: e.clientY };
    });
    vp.addEventListener('pointermove', (e) => {
      this.isPointerInViewport = true;
      this.lastPointerClient = { x: e.clientX, y: e.clientY };
    });
    vp.addEventListener('pointerleave', () => {
      this.isPointerInViewport = false;
    });
    vp.addEventListener('pointerdown', (e) => {
      this.isPointerInViewport = true;
      this.lastPointerClient = { x: e.clientX, y: e.clientY };
      this._onViewportPointerDown(e);
    });
    window.addEventListener('pointermove', (e) => this._onViewportPointerMove(e));
    window.addEventListener('pointerup', (e) => this._onViewportPointerUp(e));
    window.addEventListener('pointercancel', (e) => this._onViewportPointerUp(e));

    // Drag & Drop images (Teacher only)
    vp.addEventListener('dragover', (e) => e.preventDefault());
    vp.addEventListener('drop', async (e) => {
      e.preventDefault();
      if (this.isStudentMode) return;
      const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
      const pt = this.viewport.screenToWorld(e.clientX, e.clientY);
      for (const f of files) {
        await this._handleImageInsert(f, pt);
      }
    });

    // Native Copy / Cut / Paste (Cross-Monitor & Cross-Account)
    window.addEventListener('copy', (e) => {
      if (this._isTypingInInput(document.activeElement) || this.objects.isEditing()) return;
      if (this._canEditObjects() && this.selection.selectedIds.size > 0) {
        this._copyHandled = true;
        this.selection.copySelected(e);
      }
    });

    window.addEventListener('cut', (e) => {
      if (this._isTypingInInput(document.activeElement) || this.objects.isEditing()) return;
      if (this._canEditObjects() && this.selection.selectedIds.size > 0) {
        this._cutHandled = true;
        this.selection.cutSelected(e);
      }
    });

    window.addEventListener('paste', async (e) => {
      if (this._isTypingInInput(document.activeElement) || this.objects.isEditing()) return;
      if (!this._canEditObjects()) return;
      this._pasteHandled = true;
      await this._handlePasteEvent(e);
    });

    window.addEventListener('keydown', (e) => this._onKeyDown(e));
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this.viewport.spacePressed = false;
        this._updateViewportCursor();
      }
    });

    window.addEventListener('beforeunload', (e) => {
      if (!this.isStudentMode && (this.isDirty || this.isSaving)) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  _getPasteWorldPoint() {
    const base = (this.isPointerInViewport && this.lastPointerClient)
      ? this.viewport.screenToWorld(this.lastPointerClient.x, this.lastPointerClient.y)
      : this.viewport.getCenterWorld();

    const key = `${Math.round(base.x)}_${Math.round(base.y)}`;
    if (key === this._lastPasteKey) {
      this._consecutivePasteAtSameSpot += 1;
    } else {
      this._lastPasteKey = key;
      this._consecutivePasteAtSameSpot = 0;
    }

    const step = 22 * this._consecutivePasteAtSameSpot;
    return {
      x: Math.round(base.x + step),
      y: Math.round(base.y + step)
    };
  }

  async _handlePasteEvent(e) {
    const html = e.clipboardData?.getData('text/html') || '';
    const plain = e.clipboardData?.getData('text/plain') || '';
    const items = [...(e.clipboardData?.items || [])];
    const imgItem = items.find((it) => it.type.startsWith('image/'));

    // 1) Whiteboard Image with metadata (same account = zero duplicate upload; different account = upload PNG!)
    const imgMetaMatch = html.match(/data-wb-img="([^"]+)"/);
    if (imgMetaMatch && !this.isStudentMode) {
      const meta = decodeObjPayload(imgMetaMatch[1]);
      if (meta && meta.assetPath && meta.repoKey === this.storage.getRepoKey()) {
        e.preventDefault();
        const pt = this._getPasteWorldPoint();
        const newObj = {
          id: uid('img'),
          type: 'image',
          x: Math.round(pt.x - (meta.w || 360) / 2),
          y: Math.round(pt.y - (meta.h || 260) / 2),
          w: meta.w || 360,
          h: meta.h || 260,
          rotation: meta.rotation || 0,
          zIndex: this.getNextZIndex(),
          locked: false,
          assetPath: meta.assetPath,
          aspectRatio: meta.aspectRatio || 1
        };
        this.objects.addRawObjects([newObj]);
        this.setTool('select', { keepSelection: true });
        this.selection.selectOnly([newObj.id]);
        this._onBoardMutated('paste-image', { changedObjectIds: [newObj.id] });
        this.toast('🖼️ Фото вставлено під курсор');
        return;
      }
    }

    // 2) Any Image from OS clipboard (screenshot, photo copied from another account/browser, etc.)
    if (imgItem && !this.isStudentMode) {
      e.preventDefault();
      const file = imgItem.getAsFile();
      if (file) await this._handleImageInsert(file, this._getPasteWorldPoint());
      return;
    }

    // 3) Whiteboard Single Text / Note with preserved font & style -> ALWAYS paste under cursor!
    const objMetaMatch = html.match(/data-wb-obj="([^"]+)"/);
    if (objMetaMatch) {
      const parsed = decodeObjPayload(objMetaMatch[1]);
      if (parsed && parsed.obj) {
        e.preventDefault();
        this.selection.pasteInternal(
          { objects: [parsed.obj], strokes: [] },
          { targetPoint: this._getPasteWorldPoint() }
        );
        this.setTool('select', { keepSelection: true });
        this.toast('Вставлено під курсор');
        return;
      }
    }

    // 4) Multi-item Whiteboard clipboard (same board or cross-tab) -> ALWAYS paste under cursor!
    const multiMatch = html.match(/data-wb-multi="([^"]+)"/);
    const markerStamp = multiMatch ? multiMatch[1] : (plain.startsWith(CLIPBOARD_MARKER_PREFIX) ? plain.trim() : null);
    if (markerStamp) {
      let shared = null;
      try {
        const raw = localStorage.getItem(STORAGE_KEYS.SHARED_CLIPBOARD);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.stamp === markerStamp && parsed.payload) {
            shared = parsed;
          }
        }
      } catch {}

      if (shared) {
        e.preventDefault();
        const sameRepo = shared.repoKey === this.storage.getRepoKey();
        const payload = shared.payload;
        if (!sameRepo && (payload.objects || []).some((o) => o.type === 'image')) {
          const nonImgs = (payload.objects || []).filter((o) => o.type !== 'image');
          if (nonImgs.length || (payload.strokes || []).length) {
            this.selection.pasteInternal(
              { objects: nonImgs, strokes: payload.strokes || [] },
              { targetPoint: this._getPasteWorldPoint() }
            );
          }
          this.toast('Між різними акаунтами фото копіюйте по одному (Ctrl+C -> Ctrl+V)');
          return;
        }
        this.selection.pasteInternal(payload, { targetPoint: this._getPasteWorldPoint() });
        this.setTool('select', { keepSelection: true });
        return;
      }

      if (this.selection.hasClipboard()) {
        e.preventDefault();
        this.selection.pasteInternal(null, { targetPoint: this._getPasteWorldPoint() });
        return;
      }
    }

    // 5) Plain text / link / file path from anywhere -> paste under cursor!
    if (plain.trim()) {
      e.preventDefault();
      const defColor = this.currentBoard?.bgTheme === 'light' ? '#18202c' : '#f3f5f9';
      const obj = this.objects.addTextAt(this._getPasteWorldPoint(), defColor, plain.trim(), this.defaultFont);
      this.setTool('select', { keepSelection: true });
      this.selection.selectOnly([obj.id]);
      this.toast('Текст вставлено під курсор');
      return;
    }

    if (this.selection.hasClipboard()) {
      e.preventDefault();
      this.selection.pasteInternal(null, { targetPoint: this._getPasteWorldPoint() });
    }
  }

  // --- ANCHOR PHOTO ("Return to central photo") ---

  _toggleAnchorObject(objId) {
    if (!this.currentBoard || this.isStudentMode) return;
    const isSame = this.currentBoard.anchorObjectId === objId;
    this.currentBoard.anchorObjectId = isSame ? null : objId;
    this.objects.refreshAnchorBadges();
    this.selection.render();
    this._markDirty();
    this.toast(isSame ? 'Якір знято (кнопка 🎯 повертатиме до центрального фото)' : '🎯 Це фото закріплено як головне (кнопка 🎯 повертатиме сюди)');
  }

  focusAnchorPhoto() {
    if (this.viewport.cameraLocked) return;
    const found = this.objects.findCentralAnchorObject(this.currentBoard?.anchorObjectId || null);
    if (found && found.obj) {
      const o = found.obj;
      this.viewport.focusOnRect(o.x, o.y, o.w, o.h, {
        maxZoom: 1.0,
        minTargetZoom: 0.25,
        fillRatio: 0.5
      });
      this.objects.scheduleViewportSync();
      this.toast(found.isPinned ? '🎯 Повернуто до закріпленого фото' : '🎯 Повернуто до центрального фото');
      return;
    }

    const strokeBounds = this.drawing.getBounds();
    if (strokeBounds) {
      this.viewport.fitBounds(strokeBounds);
      this.toast('🎯 Повернуто до малюнків');
      return;
    }

    this.viewport.centerOnOrigin();
  }


  // --- MOVABLE MARKERS RIGHT SIDEBAR & TELEPORT WITH SELECTION ---

  _setMarkersSidebarCollapsed(collapsed, persist = true) {
    const sidebar = $('markers-sidebar');
    const edgeTab = $('btn-open-markers-tab');
    const topBtn = $('btn-markers-menu');
    if (!sidebar) return;

    sidebar.classList.toggle('collapsed', Boolean(collapsed));
    if (edgeTab) edgeTab.classList.toggle('hidden', !collapsed);
    if (topBtn) topBtn.classList.toggle('panel-open', !collapsed);

    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEYS.MARKERS_PANEL_COLLAPSED, collapsed ? '1' : '0');
      } catch {}
    }
    setTimeout(() => this.objects.scheduleViewportSync(), 220);
  }

  _openMarkersSidebar(focusInput = false) {
    if (this.isStudentMode) return;
    this._setMarkersSidebarCollapsed(false, true);
    this._renderMarkersUI();
    if (focusInput) {
      const inp = $('input-new-marker');
      if (inp) setTimeout(() => inp.focus(), 60);
    }
  }

  _clearMarkerDragClasses() {
    const listEl = $('markers-sidebar-list');
    if (!listEl) return;
    listEl.querySelectorAll('.marker-row').forEach((el) => {
      el.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom');
    });
  }

  _renderMarkersUI() {
    if (this.isStudentMode) return;
    const markers = this.objects ? this.objects.getMarkers() : [];
    const countStr = String(markers.length);
    const countEl = $('markers-count');
    if (countEl) countEl.textContent = countStr;
    const sideCountEl = $('markers-sidebar-count');
    if (sideCountEl) sideCountEl.textContent = countStr;
    const btnMenu = $('btn-markers-menu');
    if (btnMenu) btnMenu.classList.toggle('has-markers', markers.length > 0);

    const inp = $('input-new-marker');
    if (inp && document.activeElement !== inp) {
      const nextLbl = this.objects.getNextMarkerLabel();
      inp.placeholder = `Номер або назва (${nextLbl})...`;
    }

    const listEl = $('markers-sidebar-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (!markers.length) {
      const empty = document.createElement('div');
      empty.className = 'markers-empty';
      empty.textContent = 'Натисніть «+ Тут», щоб поставити першу мітку. Усі мітки будуть видні в цьому списку, їх можна перетягувати в потрібному порядку.';
      listEl.appendChild(empty);
      return;
    }

    const selectedMovable = this.selection
      ? this.selection.getSelectedItems().filter((i) => !i.data.locked && !(i.kind === 'object' && i.data.type === 'marker'))
      : [];

    for (const m of markers) {
      const row = document.createElement('div');
      row.className = 'marker-row';
      row.dataset.markerId = m.id;
      row.draggable = true;

      const grip = document.createElement('span');
      grip.className = 'marker-drag-handle';
      grip.textContent = '⋮⋮';
      grip.title = 'Потягніть, щоб змінити порядок мітки';

      const jumpBtn = document.createElement('button');
      jumpBtn.className = 'marker-jump-btn';
      jumpBtn.draggable = false;
      jumpBtn.title = `Перейти до мітки «${m.label}»`;

      const dot = document.createElement('span');
      dot.className = 'marker-dot';
      dot.style.backgroundColor = m.color || '#ef4444';

      const lbl = document.createElement('span');
      lbl.className = 'marker-jump-label';
      lbl.textContent = m.label || '1';

      jumpBtn.append(dot, lbl);
      jumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.jumpToMarker(m.id);
      });

      const actions = document.createElement('div');
      actions.className = 'marker-row-actions';

      if (selectedMovable.length > 0 && !this.selection.selectedIds.has(m.id)) {
        const sendBtn = document.createElement('button');
        sendBtn.className = 'marker-send-mini';
        sendBtn.draggable = false;
        sendBtn.textContent = '📦';
        sendBtn.title = `Перенести виділене (${selectedMovable.length}) до мітки «${m.label}»`;
        sendBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.sendSelectedToMarker(m.id);
        });
        actions.appendChild(sendBtn);
      }

      const editBtn = document.createElement('button');
      editBtn.className = 'board-mini-btn';
      editBtn.draggable = false;
      editBtn.textContent = '✏️';
      editBtn.title = 'Перейменувати / змінити колір мітки';
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._openMarkerModal(m.id);
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'board-mini-btn danger';
      delBtn.draggable = false;
      delBtn.textContent = '🗑️';
      delBtn.title = 'Видалити мітку';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = m.id;
        this.objects.removeIds(new Set([id]));
        this.selection.selectedIds.delete(id);
        this.selection.render();
        this._onBoardMutated('delete-marker', { deletedObjectIds: [id] });
        this._renderMarkersUI();
      });

      actions.append(editBtn, delBtn);
      row.append(grip, jumpBtn, actions);

      // Drag & drop handlers for custom marker sequence
      row.addEventListener('dragstart', (e) => {
        if (e.target && e.target.closest && e.target.closest('.marker-row-actions')) {
          e.preventDefault();
          return;
        }
        this.draggingMarkerId = m.id;
        row.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', m.id);
        }
      });

      row.addEventListener('dragover', (e) => {
        if (!this.draggingMarkerId || this.draggingMarkerId === m.id) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        const rect = row.getBoundingClientRect();
        const isTop = e.clientY < rect.top + rect.height / 2;
        row.classList.toggle('drag-over-top', isTop);
        row.classList.toggle('drag-over-bottom', !isTop);
      });

      row.addEventListener('dragleave', () => {
        row.classList.remove('drag-over-top', 'drag-over-bottom');
      });

      row.addEventListener('drop', (e) => {
        e.preventDefault();
        const draggedId = this.draggingMarkerId || e.dataTransfer?.getData('text/plain');
        if (!draggedId || draggedId === m.id) {
          this._clearMarkerDragClasses();
          return;
        }
        const rect = row.getBoundingClientRect();
        const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        this.draggingMarkerId = null;
        this._clearMarkerDragClasses();
        if (this.objects.reorderMarker(draggedId, m.id, pos)) {
          if (this.selection) this.selection.render();
          this.toast('Порядок міток збережено');
        }
      });

      row.addEventListener('dragend', () => {
        this.draggingMarkerId = null;
        this._clearMarkerDragClasses();
      });

      listEl.appendChild(row);
    }
  }

  _updateTeleportBackUI() {
    const btn = $('btn-teleport-back');
    if (!btn) return;
    const count = this.teleportHistory.length;
    btn.disabled = count === 0;
    btn.classList.toggle('is-ready', count > 0);
    btn.textContent = count > 1 ? `⬅️ Повернутись (${count})` : '⬅️ Повернутись';
    btn.title = count > 0
      ? 'Повернутись точно на те місце, звідки ви перейшли по мітці'
      : 'Спочатку перейдіть або перенесіть об’єкт до мітки';
  }

  _saveTeleportReturnView() {
    const cam = this.viewport.getCameraState();
    this.teleportHistory.push({
      cx: cam.cx,
      cy: cam.cy,
      zoom: cam.zoom
    });
    if (this.teleportHistory.length > 25) {
      this.teleportHistory.shift();
    }
    this._updateTeleportBackUI();
  }

  jumpToMarker(markerId) {
    const marker = this.objects.getById(markerId);
    if (!marker || marker.type !== 'marker') return;
    this._saveTeleportReturnView();
    const targetZ = Math.min(1.0, Math.max(0.45, this.viewport.zoom));
    const rect = $('viewport').getBoundingClientRect();
    const cx = marker.x + marker.w / 2;
    const cy = marker.y + marker.h / 2 + 120;
    this.viewport.setView(rect.width / 2 - cx * targetZ, rect.height / 2 - cy * targetZ, targetZ, true);
    this.objects.syncVisibleObjects();
    this.toast(`🚩 Перехід до мітки «${marker.label}»`);
  }

  sendSelectedToMarker(markerId) {
    if (this.isStudentMode) return;
    const marker = this.objects.getById(markerId);
    if (!marker || marker.type !== 'marker') return;

    const movable = this.selection
      .getSelectedItems()
      .filter((i) => !i.data.locked && !(i.kind === 'object' && i.data.id === markerId));

    if (!movable.length) {
      this.toast('Немає розблокованих об’єктів для перенесення');
      return;
    }

    this._saveTeleportReturnView();

    const bounds = this.selection.getSelectionBounds(movable);
    if (!bounds) return;

    const selW = bounds.maxX - bounds.minX;
    const selH = bounds.maxY - bounds.minY;
    const dx = Math.round((marker.x + marker.w / 2) - (bounds.minX + selW / 2));
    const dy = Math.round((marker.y + marker.h + 24) - bounds.minY);

    const changedObjectIds = [];
    const changedStrokeIds = [];

    for (const it of movable) {
      if (it.kind === 'object') {
        it.data.x = Math.round(it.data.x + dx);
        it.data.y = Math.round(it.data.y + dy);
        this.objects.ensureMounted(it.data);
        changedObjectIds.push(it.data.id);
      } else {
        this.drawing.translateStrokeInPlace(it.data, dx, dy);
        this.drawing.updateStrokeEl(it.data);
        changedStrokeIds.push(it.data.id);
      }
    }

    // Frame both the marker and the newly arrived items cleanly on screen
    const combMinX = Math.min(marker.x, bounds.minX + dx);
    const combMaxX = Math.max(marker.x + marker.w, bounds.maxX + dx);
    const combMinY = Math.min(marker.y, bounds.minY + dy);
    const combMaxY = Math.max(marker.y + marker.h, bounds.maxY + dy);

    this.viewport.focusOnRect(
      combMinX,
      combMinY,
      Math.max(180, combMaxX - combMinX),
      Math.max(180, combMaxY - combMinY),
      { maxZoom: 0.95, minTargetZoom: 0.22, fillRatio: 0.62 }
    );
    this.objects.syncVisibleObjects();
    this.selection.render();
    this._onBoardMutated('move-to-marker', { changedObjectIds, changedStrokeIds });
    this.toast(`🚩 Перенесено до мітки «${marker.label}» — розставте й натисніть «⬅️ Повернутись» угорі`);
  }

  returnFromTeleport() {
    if (!this.teleportHistory.length) {
      this._updateTeleportBackUI();
      return;
    }
    const v = this.teleportHistory.pop();
    this._updateTeleportBackUI();
    this.selection.clear();
    const rect = $('viewport').getBoundingClientRect();
    const z = v.zoom || 1;
    this.viewport.setView(rect.width / 2 - v.cx * z, rect.height / 2 - v.cy * z, z, true);
    this.objects.syncVisibleObjects();
    this.toast('⬅️ Повернуто на місце до переходу по мітці');
  }

  _openMarkerModal(markerId) {
    const marker = this.objects.getById(markerId);
    if (!marker || marker.type !== 'marker') return;
    this.modalMarkerEditId = markerId;
    this.modalMarkerColor = marker.color || MARKER_COLORS[0];
    $('input-marker-label').value = marker.label || '';

    const colorsEl = $('modal-marker-colors');
    colorsEl.innerHTML = '';
    MARKER_COLORS.forEach((col) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `marker-color-swatch ${col === this.modalMarkerColor ? 'active' : ''}`;
      btn.style.backgroundColor = col;
      btn.addEventListener('click', () => {
        this.modalMarkerColor = col;
        colorsEl.querySelectorAll('.marker-color-swatch').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
      colorsEl.appendChild(btn);
    });

    $('modal-marker').classList.remove('hidden');
    setTimeout(() => {
      const inp = $('input-marker-label');
      inp.focus();
      inp.select();
    }, 40);
  }

  _confirmMarkerModal() {
    $('modal-marker').classList.add('hidden');
    if (!this.modalMarkerEditId) return;
    const label = $('input-marker-label').value.trim();
    this.objects.updateMarkerProps(this.modalMarkerEditId, {
      label: label || this.objects.getNextMarkerLabel(),
      color: this.modalMarkerColor
    });
    this.selection.render();
    this.modalMarkerEditId = null;
  }

  // --- BOOT MODES ---

  async _bootTeacher() {
    this.setStatus(this.storage.isCloudReady() ? 'saving' : 'local',
      this.storage.isCloudReady() ? 'Завантаження...' : 'Локальний режим');

    // Background cleanup of any forgotten Live sessions older than 24 hours
    this.live.cleanupExpiredRooms(this.fbConfig.databaseURL || '').catch(() => {});

    try {
      const list = await this.boards.loadList();
      if (list.length === 0) {
        const first = await this.boards.createBoard('Моя перша дошка', '');
        await this.openBoard(first.id, first);
      } else {
        const lastId = localStorage.getItem(STORAGE_KEYS.LAST_BOARD);
        const target = list.find((b) => b.id === lastId) ? lastId : list[0].id;
        await this.openBoard(target);
      }
      if (!this.storage.isCloudReady()) {
        this._openSettingsModal('tab-github');
      }
    } catch (err) {
      console.error(err);
      this.setStatus('error', 'Помилка GitHub', err.message);
      this.toast(`Помилка підключення: ${err.message}`, 7000);
      this._openSettingsModal('tab-github');
    }
  }

  _bootStudent() {
    document.body.classList.add('student-mode');
    $('current-board-title').readOnly = true;
    $('student-mode-badge').classList.remove('hidden');
    $('student-perm-pill').classList.remove('hidden');

    const savedName = sessionStorage.getItem('wb_student_name') || '';
    $('input-student-name').value = savedName;
    $('modal-student-join').classList.remove('hidden');
    setTimeout(() => $('input-student-name').focus(), 60);
  }

  async _enterStudentRoom() {
    const name = $('input-student-name').value.trim() || 'Учень';
    sessionStorage.setItem('wb_student_name', name);
    $('btn-student-enter').disabled = true;
    $('btn-student-enter').textContent = 'Підключення...';

    try {
      const meta = await this.live.joinRoom({
        databaseURL: this.inviteDbUrl,
        roomId: this.inviteRoomId,
        studentName: name
      });
      $('modal-student-join').classList.add('hidden');
      $('student-mode-badge').textContent = `👤 ${name}`;
      this.currentBoard = {
        id: this.inviteRoomId,
        title: meta.boardTitle || 'Урок',
        bgTheme: meta.bgTheme || 'dark',
        bgPattern: meta.bgPattern || 'dots',
        bgStyle: meta.bgStyle || null
      };
      $('current-board-title').value = this.currentBoard.title;
      this._applyBoardBgUI();
      this.toast('Ти на дошці уроку!');
    } catch (err) {
      alert(err.message);
      $('btn-student-enter').disabled = false;
      $('btn-student-enter').textContent = 'Увійти на дошку';
    }
  }

  // --- LIVE SESSION HOSTING (TEACHER) ---

  async _toggleLiveSession() {
    if (this.live.isActive()) {
      this._copyInviteLink();
      return;
    }
    if (!isFirebaseConfigured(this.fbConfig)) {
      this.toast('Спочатку вкажіть посилання Firebase Realtime Database');
      this._openSettingsModal('tab-firebase');
      return;
    }
    if (!this.currentBoard) return;

    const imgCount = this.objects.getObjects().filter((o) => o.type === 'image').length;
    if (imgCount > 120) {
      const proceed = confirm(
        `На цій дошці дуже багато фото (${imgCount}).\n\n` +
        `Запуск спільного уроку на базі-бібліотеці може швидко витратити ліміт Firebase. ` +
        `Краще копіювати потрібні картинки на окрему дошку учня.\n\n` +
        `Ви точно хочете запустити спільний урок саме на цій дошці?`
      );
      if (!proceed) return;
    }

    const btn = $('btn-live-toggle');
    btn.disabled = true;
    btn.textContent = '📡 Запуск...';

    try {
      await this.live.startHosting({
        databaseURL: this.fbConfig.databaseURL,
        board: {
          ...this.currentBoard,
          objects: this.objects.getObjects(),
          strokes: this.drawing.getStrokes()
        },
        storage: this.storage,
        cameraState: this.viewport.getCameraState()
      });

      $('live-bar').classList.remove('hidden');
      btn.classList.add('is-live');
      btn.textContent = '📡 В ефірі';
      $('btn-live-follow').classList.remove('follow-active');
      $('live-perm-group').querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.perm === 'edit');
      });
      this._copyInviteLink();
    } catch (err) {
      console.error(err);
      this.toast(`Не вдалося запустити урок: ${err.message}`, 6000);
      btn.textContent = '📡 Спільний урок';
    } finally {
      btn.disabled = false;
    }
  }

  async _stopLiveSession() {
    await this.live.stopHosting();
    $('live-bar').classList.add('hidden');
    const btn = $('btn-live-toggle');
    btn.classList.remove('is-live');
    btn.textContent = '📡 Спільний урок';
    this.toast('Спільний урок завершено');
  }

  _copyInviteLink() {
    const link = this.live.getInviteUrl();
    if (!link) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(() => {
        this.toast('🔗 Посилання для учнів скопійовано! (Автозакриття через 24 год)');
      }).catch(() => {
        prompt('Скопіюйте посилання для учнів:', link);
      });
    } else {
      prompt('Скопіюйте посилання для учнів:', link);
    }
  }

  _renderStudentsList(studentsMap) {
    const entries = Object.entries(studentsMap || {});
    const btn = $('btn-live-students');
    if (entries.length === 1) {
      btn.textContent = `👤 ${entries[0][1].name || 'Учень'}`;
    } else {
      btn.textContent = `👥 Учні (${entries.length})`;
    }

    const pop = $('live-students-popover');
    pop.innerHTML = '';

    if (!entries.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'padding: 8px; color: var(--ui-text-muted); font-size: 12px; text-align: center;';
      empty.textContent = 'Поки ніхто не підключився. Надішліть посилання учням.';
      pop.appendChild(empty);
      return;
    }

    for (const [id, stu] of entries) {
      const row = document.createElement('div');
      row.className = 'student-row';

      const nameWrap = document.createElement('div');
      nameWrap.className = 'student-row-name';
      const dot = document.createElement('span');
      dot.className = 'student-color-dot';
      dot.style.background = stu.color || '#5b8def';
      const txt = document.createElement('span');
      txt.textContent = stu.name || 'Учень';
      nameWrap.append(dot, txt);

      const muted = stu.permOverride === 'view';
      const btnMute = document.createElement('button');
      btnMute.className = `ctx-btn ${muted ? 'active' : ''}`;
      btnMute.textContent = muted ? '🔇 Повернути' : '👁️ Забрати права';
      btnMute.title = muted ? 'Повернути загальні права цьому учню' : 'Вимкнути керування лише цьому учню';
      btnMute.addEventListener('click', (e) => {
        e.stopPropagation();
        this.live.setStudentOverride(id, muted ? null : 'view');
      });

      row.append(nameWrap, btnMute);
      pop.appendChild(row);
    }
  }

  // --- REMOTE SYNC HANDLERS ---

  _applyRemoteObjects(remoteMap) {
    const skipIds = this.selection.getActiveInteractionIds();
    this.objects.applyRemoteMap(remoteMap, { skipIds, isTeacher: !this.isStudentMode });
    this.selection.pruneMissing();
    if (!this.isStudentMode && this.live.isActive()) {
      this._markDirty();
    }
  }

  _applyRemoteStrokes(remoteMap) {
    const skipIds = this.selection.getActiveInteractionIds();
    this.drawing.applyRemoteMap(remoteMap, { skipIds });
    this.selection.pruneMissing();
    if (!this.isStudentMode && this.live.isActive()) {
      this._markDirty();
    }
  }

  _applyRemoteMeta(meta, effPerm) {
    if (!this.isStudentMode) return;
    if (this.currentBoard) {
      if (meta.boardTitle) {
        this.currentBoard.title = meta.boardTitle;
        $('current-board-title').value = meta.boardTitle;
      }
      if (meta.bgTheme) this.currentBoard.bgTheme = meta.bgTheme;
      if (meta.bgPattern) this.currentBoard.bgPattern = meta.bgPattern;
      if (meta.bgStyle !== undefined) this.currentBoard.bgStyle = meta.bgStyle;
      this._applyBoardBgUI();
    }

    const prevPerm = this.studentPerm;
    this.studentPerm = effPerm;
    const permChanged = prevPerm !== effPerm;
    const follow = Boolean(meta.followCamera);
    this.viewport.setCameraLocked(follow);
    $('student-follow-banner').classList.toggle('hidden', !follow);
    $('zoom-controls').classList.toggle('hidden', follow);

    const pill = $('student-perm-pill');
    const pillMap = {
      view: { text: '👁️ Тільки перегляд', cls: 'status-error' },
      draw: { text: '✏️ Малювання і текст', cls: 'status-dirty' },
      edit: { text: '🖐️ Можна малювати і рухати', cls: 'status-saved' }
    };
    const info = pillMap[effPerm] || pillMap.edit;
    pill.className = `sync-status ${info.cls}`;
    pill.textContent = info.text;

    const dock = $('dock-wrap');
    const drawTools = ['pen', 'highlighter', 'eraser', 'line', 'arrow', 'rect', 'ellipse', 'text'];

    if (effPerm === 'view') {
      this.selection.clear();
      this.objects.stopEditing();
      this.setTool('pan');
      dock.classList.toggle('hidden', follow);
    } else {
      dock.classList.remove('hidden');
    }

    document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
      const t = btn.dataset.tool;
      let allow = true;
      if (effPerm === 'view') {
        allow = t === 'pan' && !follow;
      } else if (effPerm === 'draw') {
        allow = drawTools.includes(t) || (t === 'pan' && !follow);
      } else {
        allow = !(t === 'pan' && follow);
      }
      btn.classList.toggle('perm-hidden', !allow);
    });

    const divNav = document.querySelector('[data-div="nav"]');
    const divDraw = document.querySelector('[data-div="draw"]');
    const divShapes = document.querySelector('[data-div="shapes"]');
    if (divNav) divNav.classList.toggle('hidden', effPerm === 'view' || (effPerm === 'draw' && follow));
    if (divDraw) divDraw.classList.toggle('hidden', effPerm === 'view');
    if (divShapes) divShapes.classList.toggle('hidden', effPerm === 'view');

    if (effPerm === 'draw') {
      this.selection.clear();
      if (!drawTools.includes(this.currentTool)) {
        if (this.currentTool !== 'pan' || follow || permChanged) {
          this.setTool('pen');
        }
      }
    } else if (effPerm === 'edit' && (permChanged || follow) && this.currentTool === 'pan') {
      this.setTool('select');
    }

    this.selection.render();
  }

  // --- BOARD OPEN / SAVE / HISTORY ---

  async openBoard(boardId, preloadedData = null) {
    clearTimeout(this.autosaveTimer);
    clearTimeout(this.retrySaveTimer);

    if (this.live.isActive() && this.live.isTeacher()) {
      await this._stopLiveSession();
    }
    if (this._activeSavePromise) {
      await this._activeSavePromise;
    }
    if (this.currentBoard && this.isDirty) {
      await this.saveCurrentBoard(false, { syncIndex: true });
    }

    this.saveQueued = false;
    this.saveQueuedManual = false;
    this.setStatus('saving', 'Відкриття...');
    try {
      const data = preloadedData || (await this.storage.loadBoard(boardId));
      if (!data) {
        this.toast('Не вдалося знайти файл дошки');
        return;
      }

      this.currentBoard = data;
      localStorage.setItem(STORAGE_KEYS.LAST_BOARD, boardId);
      this.boards.setActiveId(boardId);

      $('current-board-title').value = data.title || 'Без назви';
      const folderBadge = $('current-board-folder');
      if (data.folder) {
        folderBadge.textContent = `📁 ${data.folder}`;
        folderBadge.classList.remove('hidden');
      } else {
        folderBadge.classList.add('hidden');
      }

      this._applyBoardBgUI();

      // Apply viewport BEFORE mounting virtualized objects so only visible items load!
      if (data.viewport) {
        this.viewport.setView(data.viewport.x, data.viewport.y, data.viewport.zoom, false);
      } else {
        this.viewport.centerOnOrigin();
      }

      this.objects.setObjects(data.objects || []);
      const maxObjZ = this.objects.getObjects().reduce((m, o) => Math.max(m, o.zIndex || 0), 0);
      this.drawing.setStrokes(data.strokes || [], maxObjZ);
      this.selection.clear();

      // Avoid heavy cloning of 10,000+ item library boards into undo stack until an edit happens
      const isHugeBoard = (data.objects?.length || 0) > 500;
      this.history.maxSteps = isHugeBoard ? 10 : 60;
      this.history.reset(this._getSnapshot());
      this.isDirty = false;
      this._saveVersion = 0;
      this._lastIndexTouchAt = Date.now();
      this.teleportHistory = [];
      this._updateTeleportBackUI();
      $('bg-style-popover').classList.add('hidden');
      this._renderMarkersUI();

      this.setStatus(this.storage.isCloudReady() ? 'saved' : 'local',
        this.storage.isCloudReady() ? 'Збережено ✓' : 'Локально');
    } catch (err) {
      console.error(err);
      this.setStatus('error', 'Помилка завантаження', err.message);
      this.toast(`Не вдалося відкрити дошку: ${err.message}`, 7000);
    }
  }

  _getEffectiveBgStyle() {
    const s = this.currentBoard?.bgStyle || {};
    return {
      color: typeof s.color === 'string' ? s.color : DEFAULT_BG_STYLE.color,
      opacity: typeof s.opacity === 'number' ? s.opacity : DEFAULT_BG_STYLE.opacity,
      thickness: typeof s.thickness === 'number' ? s.thickness : DEFAULT_BG_STYLE.thickness
    };
  }

  _syncBgStyleControlsUI() {
    const style = this._getEffectiveBgStyle();
    const pattern = this.currentBoard?.bgPattern || 'dots';
    const btn = $('btn-bg-style');
    if (btn) {
      btn.classList.toggle('hidden', pattern === 'none');
    }
    if (pattern === 'none') {
      $('bg-style-popover')?.classList.add('hidden');
    }

    const opPct = Math.round(style.opacity * 100);
    const rOp = $('range-bg-opacity');
    const vOp = $('val-bg-opacity');
    if (rOp) rOp.value = String(opPct);
    if (vOp) vOp.textContent = `${opPct}%`;

    const rTh = $('range-bg-thickness');
    const vTh = $('val-bg-thickness');
    if (rTh) rTh.value = String(style.thickness);
    if (vTh) vTh.textContent = `${style.thickness} px`;

    const colInp = $('input-bg-line-color');
    if (colInp && /^#[0-9a-fA-F]{6}$/.test(style.color)) {
      colInp.value = style.color;
    }

    const swWrap = $('bg-line-swatches');
    if (swWrap) {
      swWrap.querySelectorAll('.bg-line-swatch').forEach((b) => {
        b.classList.toggle('active', (b.dataset.color || '') === (style.color || ''));
      });
    }
  }

  _updateBgStyle(patch) {
    if (!this.currentBoard || this.isStudentMode) return;
    const next = { ...this._getEffectiveBgStyle(), ...patch };
    this.currentBoard.bgStyle = next;
    this._applyBoardBgUI();
    this.live.syncBoardMeta({ bgStyle: next });
    this._markDirty();
  }

  _applyBoardBgUI() {
    const theme = this.currentBoard?.bgTheme || 'dark';
    const pattern = this.currentBoard?.bgPattern || 'dots';
    const bgStyle = this._getEffectiveBgStyle();
    this.viewport.setBackground(theme, pattern, bgStyle);
    $('btn-bg-theme').textContent = theme === 'light' ? '☀️ Світлий' : '🌑 Темний';
    $('select-bg-pattern').value = pattern;
    if (!this.isStudentMode) {
      this._syncBgStyleControlsUI();
    }
  }

  _getSnapshot() {
    return {
      objects: this.objects.getObjects(),
      strokes: this.drawing.getStrokes()
    };
  }

  _buildStateMaps() {
    const objectsMap = {};
    this.objects.getObjects().forEach((o) => { objectsMap[o.id] = o; });
    const strokesMap = {};
    this.drawing.getStrokes().forEach((s) => { strokesMap[s.id] = s; });
    return { objectsMap, strokesMap };
  }

  _restoreSnapshot(snap) {
    if (!snap) return;
    this.objects.setObjects(snap.objects);
    this.drawing.setStrokes(snap.strokes);
    this.selection.pruneMissing();
    this._markDirty();
    if (this.live.isActive()) {
      const maps = this._buildStateMaps();
      this.live.pushMutation({ ...maps, fullSync: true });
    }
  }

  undo() {
    if (this.isStudentMode) return;
    const prev = this.history.undo();
    if (prev) this._restoreSnapshot(prev);
  }

  redo() {
    if (this.isStudentMode) return;
    const next = this.history.redo();
    if (next) this._restoreSnapshot(next);
  }

  _pushLiveDeltaOnly(meta) {
    if (!this.live.isActive() || !meta) return;
    const maps = this._buildStateMaps();
    this.live.pushMutation({ ...maps, ...meta }).catch(() => {});
  }

  _onBoardMutated(reason, meta = null) {
    if (!this.isStudentMode) {
      this.history.push(this._getSnapshot());
      this._markDirty();
    }

    if (this.live.isActive()) {
      const maps = this._buildStateMaps();
      const syncNow = async () => {
        if (this.live.isTeacher() && meta?.changedObjectIds?.length) {
          for (const id of meta.changedObjectIds) {
            const obj = maps.objectsMap[id];
            if (obj && obj.type === 'image' && obj.assetPath) {
              const dataUrl = await this.storage.getAssetDataUrl(obj.assetPath, obj.inlineDataUrl);
              if (dataUrl) await this.live.publishAssetIfNeeded(obj.assetPath, dataUrl);
            }
          }
        }
        if (meta) {
          await this.live.pushMutation({ ...maps, ...meta });
        } else {
          await this.live.pushMutation({ ...maps, fullSync: true });
        }
      };
      syncNow().catch((err) => console.error('Live sync error:', err));
    }
  }

  _markDirty() {
    if (this.isStudentMode) return;
    this.isDirty = true;
    this._saveVersion += 1;
    clearTimeout(this.retrySaveTimer);
    if (!this.isSaving) {
      this.setStatus('dirty', 'Є зміни...');
    }
    clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => {
      this.saveCurrentBoard(false);
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  async saveCurrentBoard(manual = false, { syncIndex = false } = {}) {
    if (!this.currentBoard || this.isStudentMode) return;

    if (this.isSaving) {
      this.saveQueued = true;
      if (manual) this.saveQueuedManual = true;
      return this._activeSavePromise;
    }

    clearTimeout(this.autosaveTimer);
    clearTimeout(this.retrySaveTimer);
    this.isSaving = true;
    this.setStatus('saving', 'Збереження...');

    const boardToSave = this.currentBoard;
    const startedVersion = this._saveVersion;

    const runSave = async () => {
      try {
        boardToSave.objects = this.objects.getObjects();
        boardToSave.strokes = this.drawing.getStrokes();
        boardToSave.viewport = {
          x: Math.round(this.viewport.x),
          y: Math.round(this.viewport.y),
          zoom: Number(this.viewport.zoom.toFixed(3))
        };
        boardToSave.updatedAt = new Date().toISOString();

        await this.storage.saveBoard(boardToSave);

        // Update sidebar timestamp immediately; only commit index.json to GitHub periodically or on manual/switch save
        const now = Date.now();
        const shouldSyncIndex =
          !this.storage.isCloudReady() ||
          manual ||
          syncIndex ||
          now - this._lastIndexTouchAt >= INDEX_TOUCH_INTERVAL_MS;

        try {
          await this.boards.touchBoard(boardToSave.id, { syncCloud: shouldSyncIndex });
          if (shouldSyncIndex) this._lastIndexTouchAt = now;
        } catch (touchErr) {
          // Non-fatal: the board file itself is already safely saved
          console.warn('Index timestamp update skipped:', touchErr);
        }

        if (this.currentBoard === boardToSave) {
          if (this._saveVersion === startedVersion) {
            this.isDirty = false;
            this.setStatus(
              this.storage.isCloudReady() ? 'saved' : 'local',
              this.storage.isCloudReady() ? 'Збережено ✓' : 'Збережено локально'
            );
            if (manual) this.toast('Дошку збережено!');
          } else {
            // New edits occurred while saving — queue a follow-up save so nothing is lost
            this.isDirty = true;
            this.saveQueued = true;
          }
        }
      } catch (err) {
        console.error('Save error:', err);
        if (this.currentBoard === boardToSave) {
          this.isDirty = true;
          const msg = err?.message || String(err);
          this.setStatus('error', 'Помилка збереження', `${msg} (натисніть, щоб повторити)`);
          this.toast(`Помилка збереження: ${msg}`, 7000);

          // Automatically retry once after 15s unless it's an invalid/expired token (401)
          if (!msg.includes('(401)')) {
            clearTimeout(this.retrySaveTimer);
            this.retrySaveTimer = setTimeout(() => {
              if (this.currentBoard === boardToSave && this.isDirty && !this.isSaving) {
                this.saveCurrentBoard(false);
              }
            }, AUTO_RETRY_SAVE_MS);
          }
        }
      } finally {
        this.isSaving = false;
        this._activeSavePromise = null;

        if (this.saveQueued && this.currentBoard === boardToSave) {
          const nextManual = this.saveQueuedManual;
          this.saveQueued = false;
          this.saveQueuedManual = false;
          this.autosaveTimer = setTimeout(() => {
            if (this.currentBoard === boardToSave && (this.isDirty || nextManual)) {
              this.saveCurrentBoard(nextManual);
            }
          }, 400);
        }
      }
    };

    this._activeSavePromise = runSave();
    return this._activeSavePromise;
  }

  async _handleImageInsert(file, worldPoint = null) {
    if (this.isStudentMode) return;
    try {
      this.toast('Вставляю картинку...');
      const { obj, uploadPromise } = await this.objects.addImageFromFile(file, worldPoint);
      this.setTool('select', { keepSelection: true });
      this.selection.selectOnly([obj.id]);

      if (this.storage.isCloudReady()) {
        await uploadPromise;
        this.toast('Картинку збережено в хмару ✓');
      }
    } catch (err) {
      console.error(err);
      this.toast(`Помилка вставки картинки: ${err.message}`, 7000);
    }
  }

  setTool(tool, { keepSelection = false } = {}) {
    if (this.isStudentMode) {
      if (this.studentPerm === 'view' && tool !== 'pan') return;
      if (this.studentPerm === 'draw' && ['select', 'note'].includes(tool)) return;
    }

    this.currentTool = tool;
    if (tool !== 'select' && !keepSelection) {
      this.selection.clear();
    }
    document.querySelectorAll('.tool-btn[data-tool]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tool === tool);
    });
    const showDrawOpts = ['pen', 'highlighter', 'line', 'arrow', 'rect', 'ellipse'].includes(tool);
    $('draw-options').classList.toggle('hidden', !showDrawOpts);
    $('text-options').classList.toggle('hidden', tool !== 'text' && tool !== 'note');
    this._updateViewportCursor();
  }

  _updateViewportCursor() {
    const vp = $('viewport');
    vp.classList.remove('cursor-pan', 'cursor-draw', 'cursor-eraser', 'cursor-text');
    if (this.viewport.spacePressed || this.currentTool === 'pan') {
      vp.classList.add('cursor-pan');
    } else if (['pen', 'highlighter', 'line', 'arrow', 'rect', 'ellipse'].includes(this.currentTool)) {
      vp.classList.add('cursor-draw');
    } else if (this.currentTool === 'eraser') {
      vp.classList.add('cursor-eraser');
    } else if (this.currentTool === 'text' || this.currentTool === 'note') {
      vp.classList.add('cursor-text');
    }
  }

  _onViewportPointerDown(e) {
    if (e.target.closest('#object-toolbar')) return;
    if (e.target.closest('.board-obj.editing .board-obj-editable')) return;

    if (e.pointerType === 'touch') {
      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activeTouches.size >= 2) {
        if (this._isDrawingPointer) {
          this._isDrawingPointer = false;
          this.activeDrawPointerId = null;
          this.drawing.cancelActivePointer();
        }
        this.selection.cancelActiveInteraction();
        this.pinchCooldown = true;
        const pts = [...this.activeTouches.values()];
        this.viewport.startPinch(pts[0], pts[1]);
        return;
      }
    }

    if (e._handledBySelectionBox) return;

    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }

    if (e.button === 1 || e.button === 2 || this.viewport.spacePressed || this.currentTool === 'pan') {
      e.preventDefault();
      this.viewport.startPan(e.clientX, e.clientY, e.pointerId, e.button === 2);
      return;
    }

    if (e.button !== 0) return;

    const worldPt = this.viewport.screenToWorld(e.clientX, e.clientY);

    if (this.currentTool === 'text') {
      if (!this._canWriteText()) return;
      e.preventDefault();
      if (this.objects.isEditing()) {
        this.objects.stopEditing();
        return;
      }
      const hitExisting = this.objects.hitTest(worldPt.x, worldPt.y);
      if (hitExisting && hitExisting.type === 'text' && !hitExisting.locked) {
        if (this._canEditObjects()) {
          this.setTool('select', { keepSelection: true });
          this.selection.selectOnly([hitExisting.id]);
        }
        this.objects.startEditing(hitExisting.id);
        return;
      }
      const defColor = this.currentBoard?.bgTheme === 'light' ? '#18202c' : '#f3f5f9';
      const obj = this.objects.addTextAt(worldPt, defColor, '', this.defaultFont);
      if (this._canEditObjects()) {
        this.setTool('select', { keepSelection: true });
        this.selection.selectOnly([obj.id]);
      }
      this.objects.startEditing(obj.id);
      return;
    }

    if (this.currentTool === 'note') {
      if (!this._canEditObjects()) return;
      e.preventDefault();
      const obj = this.objects.addNoteAt(worldPt, this.defaultFont);
      this.setTool('select', { keepSelection: true });
      this.selection.selectOnly([obj.id]);
      this.objects.startEditing(obj.id);
      return;
    }

    if (this.currentTool === 'select') {
      this.selection.handleViewportPointerDown(e);
      return;
    }

    if (!this._canDraw()) return;
    this._isDrawingPointer = true;
    this.activeDrawPointerId = e.pointerId;
    this.drawing.startPointer(this.currentTool, worldPt);
  }

  _onViewportPointerMove(e) {
    if (e.pointerType === 'touch' && this.activeTouches.has(e.pointerId)) {
      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.viewport.isPinching && this.activeTouches.size >= 2) {
        const pts = [...this.activeTouches.values()];
        this.viewport.movePinch(pts[0], pts[1]);
        return;
      }
      if (this.pinchCooldown) return;
    }

    if (this.live.isActive() && !this.viewport.isPinching) {
      const worldPt = this.viewport.screenToWorld(e.clientX, e.clientY);
      this.live.sendCursor(worldPt);
    }

    if (this.viewport.isPanning) {
      this.viewport.movePan(e.clientX, e.clientY, e.pointerId);
      return;
    }
    if (this._isDrawingPointer && (this.activeDrawPointerId === null || e.pointerId === this.activeDrawPointerId)) {
      const worldPt = this.viewport.screenToWorld(e.clientX, e.clientY);
      this.drawing.movePointer(worldPt);
    }
  }

  _onViewportPointerUp(e) {
    if (e && e.pointerType === 'touch') {
      this.activeTouches.delete(e.pointerId);
      if (this.viewport.isPinching && this.activeTouches.size < 2) {
        this.viewport.endPinch();
      }
      if (this.activeTouches.size === 0) {
        this.pinchCooldown = false;
      }
    }

    if (this.viewport.isPanning) {
      this.viewport.endPan(e ? e.pointerId : null);
      return;
    }
    if (this._isDrawingPointer && (!e || this.activeDrawPointerId === null || e.pointerId === this.activeDrawPointerId)) {
      this._isDrawingPointer = false;
      this.activeDrawPointerId = null;
      this.drawing.endPointer();
    }
  }

  fitContent() {
    const b1 = this.objects.getBounds();
    const b2 = this.drawing.getBounds();
    if (!b1 && !b2) {
      this.viewport.centerOnOrigin();
      return;
    }
    const merged = {
      minX: Math.min(b1?.minX ?? Infinity, b2?.minX ?? Infinity),
      minY: Math.min(b1?.minY ?? Infinity, b2?.minY ?? Infinity),
      maxX: Math.max(b1?.maxX ?? -Infinity, b2?.maxX ?? -Infinity),
      maxY: Math.max(b1?.maxY ?? -Infinity, b2?.maxY ?? -Infinity)
    };
    this.viewport.fitBounds(merged);
  }

  _isTypingInInput(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  _onKeyDown(e) {
    if (e.key === 'Escape') {
      if (this.objects.isEditing()) {
        this.objects.stopEditing();
        return;
      }
      this.selection.clear();
      $('modal-settings').classList.add('hidden');
      $('modal-board').classList.add('hidden');
      $('modal-marker').classList.add('hidden');
      $('bg-style-popover').classList.add('hidden');
      return;
    }

    if (this._isTypingInInput(e.target) || this.objects.isEditing()) return;

    const ctrl = e.ctrlKey || e.metaKey;

    if (!this.isStudentMode) {
      if (ctrl && e.code === 'KeyS') {
        e.preventDefault();
        this.saveCurrentBoard(true);
        return;
      }
      if (ctrl && e.code === 'KeyZ') {
        e.preventDefault();
        if (e.shiftKey) this.redo();
        else this.undo();
        return;
      }
      if (ctrl && e.code === 'KeyY') {
        e.preventDefault();
        this.redo();
        return;
      }
      if (e.code === 'Tab') {
        e.preventDefault();
        $('sidebar').classList.toggle('collapsed');
        setTimeout(() => this.objects.scheduleViewportSync(), 220);
        return;
      }
    }

    if (this._canEditObjects()) {
      if (ctrl && e.code === 'KeyD') {
        e.preventDefault();
        this.selection.duplicateSelected();
        return;
      }
      if (ctrl && e.code === 'KeyA') {
        e.preventDefault();
        this.setTool('select', { keepSelection: true });
        this.selection.selectAll();
        return;
      }
      if (ctrl && e.code === 'KeyG') {
        e.preventDefault();
        if (e.shiftKey) this.selection.ungroupSelected();
        else this.selection.groupSelected();
        return;
      }
      if (ctrl && e.code === 'KeyC') {
        if (this.selection.selectedIds.size > 0) {
          this._copyHandled = false;
          setTimeout(() => {
            if (!this._copyHandled) this.selection.copySelected(null);
          }, 0);
        }
        return;
      }
      if (ctrl && e.code === 'KeyX') {
        if (this.selection.selectedIds.size > 0) {
          this._cutHandled = false;
          setTimeout(() => {
            if (!this._cutHandled) this.selection.cutSelected(null);
          }, 0);
        }
        return;
      }
      if (ctrl && e.code === 'KeyV') {
        this._pasteHandled = false;
        setTimeout(() => {
          if (!this._pasteHandled && this.selection.hasClipboard()) {
            this.selection.pasteInternal(null, { targetPoint: this._getPasteWorldPoint() });
          }
        }, 40);
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace' || e.code === 'Delete') {
        if (this.selection.deleteSelected()) {
          e.preventDefault();
        }
        return;
      }
      if (e.key === 'Enter' && this.selection.selectedIds.size === 1) {
        const items = this.selection.getSelectedItems();
        if (items[0].kind === 'object' && items[0].data.type === 'marker' && !items[0].data.locked && !this.isStudentMode) {
          e.preventDefault();
          this._openMarkerModal(items[0].data.id);
          return;
        }
        if (items[0].kind === 'object' && (items[0].data.type === 'text' || items[0].data.type === 'note') && !items[0].data.locked) {
          e.preventDefault();
          this.objects.startEditing(items[0].data.id);
          return;
        }
      }
    }

    if (e.code === 'Space') {
      e.preventDefault();
      this.viewport.spacePressed = true;
      this._updateViewportCursor();
      return;
    }

    const toolMap = {
      KeyV: 'select',
      KeyH: 'pan',
      KeyP: 'pen',
      KeyM: 'highlighter',
      KeyE: 'eraser',
      KeyL: 'line',
      KeyA: 'arrow',
      KeyR: 'rect',
      KeyO: 'ellipse',
      KeyT: 'text',
      KeyN: 'note'
    };

    if (!ctrl && toolMap[e.code]) {
      this.setTool(toolMap[e.code]);
    }
  }

  // --- MODALS ---

  _openBoardModal(mode, board = null) {
    this.modalBoardMode = mode;
    this.modalBoardEditId = board ? board.id : null;
    $('modal-board-heading').textContent = mode === 'edit' ? 'Редагувати дошку' : 'Нова дошка';
    $('input-board-name').value = board ? board.title : '';
    $('input-board-folder').value = board ? (board.folder || '') : '';
    $('modal-board').classList.remove('hidden');
    setTimeout(() => $('input-board-name').focus(), 40);
  }

  async _confirmBoardModal() {
    const title = $('input-board-name').value.trim() || 'Нова дошка';
    const folder = $('input-board-folder').value.trim();
    $('modal-board').classList.add('hidden');

    if (this.modalBoardMode === 'edit' && this.modalBoardEditId) {
      await this.boards.updateBoardMeta(this.modalBoardEditId, { title, folder });
      if (this.currentBoard && this.currentBoard.id === this.modalBoardEditId) {
        this.currentBoard.title = title;
        this.currentBoard.folder = folder;
        $('current-board-title').value = title;
        const badge = $('current-board-folder');
        badge.textContent = folder ? `📁 ${folder}` : '';
        badge.classList.toggle('hidden', !folder);
        this.live.syncBoardMeta({ title });
        await this.saveCurrentBoard(false, { syncIndex: true });
      }
      this.toast('Дані дошки оновлено');
    } else {
      if (this.currentBoard && this.isDirty) {
        await this.saveCurrentBoard(false, { syncIndex: true });
      }
      const created = await this.boards.createBoard(title, folder);
      await this.openBoard(created.id, created);
      this.toast('Нову дошку створено!');
    }
  }

  _switchSettingsTab(tabId) {
    document.querySelectorAll('.modal-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.tab === tabId);
    });
    document.querySelectorAll('.modal-tab-panel').forEach((p) => {
      p.classList.toggle('hidden', p.id !== tabId);
    });
  }

  _openSettingsModal(initialTab = 'tab-github') {
    $('cfg-owner').value = this.ghConfig.owner || '';
    $('cfg-repo').value = this.ghConfig.repo || '';
    $('cfg-branch').value = this.ghConfig.branch || 'main';
    $('cfg-token').value = this.ghConfig.token || '';
    $('cfg-fb-url').value = this.fbConfig.databaseURL || '';

    $('settings-test-result').classList.add('hidden');
    $('fb-test-result').classList.add('hidden');
    this._switchSettingsTab(initialTab);
    $('modal-settings').classList.remove('hidden');
  }

  _readSettingsForm() {
    return {
      owner: $('cfg-owner').value.trim(),
      repo: $('cfg-repo').value.trim(),
      branch: $('cfg-branch').value.trim() || 'main',
      token: $('cfg-token').value.trim()
    };
  }

  async _testGitHubFromModal() {
    const resEl = $('settings-test-result');
    resEl.className = 'test-result';
    resEl.textContent = 'Перевіряю зв’язок...';
    resEl.classList.remove('hidden');

    const res = await this.storage.testConnection(this._readSettingsForm());
    resEl.className = `test-result ${res.ok ? 'ok' : 'err'}`;
    resEl.textContent = res.message;
  }

  async _saveSettingsFromModal() {
    const nextCfg = this._readSettingsForm();
    const resEl = $('settings-test-result');
    resEl.className = 'test-result';
    resEl.textContent = 'Перевіряю та підключаю...';
    resEl.classList.remove('hidden');

    const test = await this.storage.testConnection(nextCfg);
    if (!test.ok) {
      resEl.className = 'test-result err';
      resEl.textContent = test.message;
      return;
    }

    this.ghConfig = saveGitHubConfig(nextCfg);
    this.storage.setConfig(this.ghConfig);
    $('modal-settings').classList.add('hidden');
    this.toast('GitHub підключено! Завантажую дошки...');
    await this._bootTeacher();
  }

  async _testFirebaseFromModal() {
    const resEl = $('fb-test-result');
    resEl.className = 'test-result';
    resEl.textContent = 'Перевіряю Firebase...';
    resEl.classList.remove('hidden');

    const res = await this.live.testConnection($('cfg-fb-url').value);
    resEl.className = `test-result ${res.ok ? 'ok' : 'err'}`;
    resEl.textContent = res.message;
  }

  async _saveFirebaseFromModal() {
    const resEl = $('fb-test-result');
    resEl.className = 'test-result';
    resEl.textContent = 'Перевіряю та зберігаю...';
    resEl.classList.remove('hidden');

    const rawUrl = $('cfg-fb-url').value;
    const res = await this.live.testConnection(rawUrl);
    if (!res.ok) {
      resEl.className = 'test-result err';
      resEl.textContent = res.message;
      return;
    }

    this.fbConfig = saveFirebaseConfig(rawUrl);
    $('cfg-fb-url').value = this.fbConfig.databaseURL;
    $('modal-settings').classList.add('hidden');
    this.toast('🔥 Firebase підключено! Тепер можна натискати «📡 Спільний урок».');
  }

  setStatus(kind, text, detail = '') {
    const el = $('sync-status');
    el.className = `sync-status status-${kind}`;
    el.textContent = text;
    el.title = detail || (kind === 'error' ? 'Натисніть, щоб спробувати зберегти ще раз' : 'Статус збереження');
    el.style.cursor = kind === 'error' ? 'pointer' : '';
  }

  toast(msg, duration = 2900) {
    const container = $('toast-container');
    const div = document.createElement('div');
    div.className = 'toast';
    div.textContent = msg;
    container.appendChild(div);
    setTimeout(() => div.remove(), duration);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new WhiteboardApp();
});
