/**
 * StemTube Mobile - Main Application Class
 * MobileApp: navigation, search, library, mixer, chords, lyrics, jam session
 * Depends on: mobile-constants.js, mobile-guitar-diagram.js, mobile-neumorphic-dial.js
 */

// Restore theme from localStorage immediately (before API call)
(function() {
    try {
        var saved = localStorage.getItem('stemtube_theme');
        if (saved && saved !== 'dark') {
            document.body.classList.add(saved);
        }
    } catch (e) { /* localStorage unavailable */ }
})();

// Volume boost constants — slider 75% = unity gain (1.0), 100% = max boost
const VOLUME_UNITY_SLIDER = 0.75;
const VOLUME_MAX_GAIN = 1.5;

function sliderToGain(slider) {
    const norm = slider / 100;
    if (norm <= VOLUME_UNITY_SLIDER) return norm / VOLUME_UNITY_SLIDER;
    return 1.0 + (norm - VOLUME_UNITY_SLIDER) / (1.0 - VOLUME_UNITY_SLIDER) * (VOLUME_MAX_GAIN - 1.0);
}

function gainToSlider(gain) {
    if (gain <= 1.0) return gain * VOLUME_UNITY_SLIDER * 100;
    return (VOLUME_UNITY_SLIDER + (gain - 1.0) / (VOLUME_MAX_GAIN - 1.0) * (1.0 - VOLUME_UNITY_SLIDER)) * 100;
}

class MobileApp {
    constructor() {
        console.log('[MobileApp] Initializing Android-first architecture...');

        // Audio primitives are delegated to the POC engine through the
        // MobilePOC bridge (static/js/mixer/mobile-poc-engine.js):
        // `audioContext` and `stems` are getters over the engine (see below).
        this._noEngineStems = {};   // fallback stems map when the bridge is missing
        this.masterGainNode = null; // = MobilePOC.engine.master once the engine is ready
        this.workletLoaded = false;
        this._pocReady = false;
        
        this.isPlaying = false;
        this.currentTime = 0;
        this.duration = 0;
        this.startTime = 0;
        this.animationFrameId = null;
        
        this.originalBPM = 120;
        this.currentBPM = 120;
        this.currentPitchShift = 0;
        this.originalKey = 'C major';
        this.cachedTempoRatio = 1.0;
        this.cachedPitchRatio = 1.0;
        this.cachedPlaybackRate = 1.0;
        this.cachedSyncRatio = 1.0;
        this.playbackPosition = 0;
        this.lastAudioTime = null;
        
        this.currentExtractionId = null;
        this.currentExtractionVideoId = null;
        this.currentExtractionData = null;
        this.currentExtractionItem = null;
        this.masterAudioBuffer = null;
        this.masterAudioSource = null;
        this.cleanupRunning = null;
        this.currentPage = 'library';  // Default page: My Library
        this.currentMixerTab = 'controls';
        this.currentLibraryTab = 'my';  // Track library sub-tab (my/global)

        this.socket = null;
        this.jamClient = null;
        this.chords = [];
        this.chordSegments = [];
        this.chordElements = [];
        this.chordScrollContainer = null;
        this.chordTrackElement = null;
        this.lyrics = [];
        this.lyricsContainer = null;
        this.lyricLineElements = [];
        this.activeLyricIndex = -1;
        this.lyricsScrollAnimation = null;
        this.lyricsAutoScrolling = false;
        this.lyricsPastPreviewCount = 2;
        this.lyricsFuturePreviewCount = 3;
        this.lyricsUserScrolling = false;
        this.lyricsScrollResumeTimer = null;
        this.lyricsScrollHandlers = null;
        this.fullscreenLyricsOpen = false;
        this.fullscreenLyricElements = [];
        // Grid View 2 properties
        this.gridView2Open = false;
        this.gridView2Beats = [];
        this.lastGridView2BeatIndex = -1;
        this.lastGridView2ControlSync = 0;
        this.gridView2PopupInitialized = false;
        this.gridView2ControlsInitialized = false;
        this.playheadIndicator = null;
        this.myLibraryVideoIds = new Set(); // Track user's library video IDs
        this.libraryRefreshTimer = null;
        this.libraryPollingInterval = 6000;
        this.libraryLoading = false;
        this.pendingLibraryRefresh = false;
        this.extractionStatusCache = new Map();
        this.beatsPerBar = 4;
        this.chordPxPerBeat = 40;
        this.chordBPM = 120;
        this.beatOffset = 0;
        this.loadingOverlay = null;
        this.loadingText = null;
        this.chordDiagramMode = 'guitar';
        this.chordDiagramEl = null;
        this.chordDiagramPrevEl = null;
        this.chordDiagramNextEl = null;
        this.chordInstrumentButtons = [];
        this.currentChordSymbol = null;
        this.prevChordSymbol = null;
        this.nextChordSymbol = null;
        this.masterAudioCache = new Map();
        this.masterAudioCacheLimit = 4;
        this.chordDataCache = new Map();
        this.chordDataCacheLimit = 12;
        this.guitarDiagramCache = new Map();
        this.guitarDiagramCacheLimit = 20;
        this.guitarDiagramBuilder = null;
        this.chordRegenerating = false;
        this.wakeLock = null;
        this.wakeLockRequestPending = false;
        this.wakeLockVisibilityHandler = null;
        this.wakeLockSupported = typeof navigator !== 'undefined' && 'wakeLock' in navigator;
        this.recordingEngine = null;

        this.init();
    }

    async init() {
        this.log('[MobileApp] Starting initialization...');
        this.initSocket();
        this.setupNavigation();
        this.setupSearch();
        this.setupUpload();
        this.setupMixerControls();
        this.setupRefreshButtons();
        this.setupExtractionModal();
        this.setupDownloadSheet();
        this.setupMediaPlayer();
        this.setupExportModal();
        this.setupLoadingOverlay();
        this.setupBrowserLogging();
        this.setupSettings();
        this.loadTheme();

        this.initJamClient();
        this.initRecordingEngine();

        document.addEventListener('touchstart', () => {
            if (!this.audioContext) this.initAudioContext();
        }, { once: true });

        // Check for Jam Guest Mode
        if (window.JAM_GUEST_MODE) {
            console.log('[MobileApp] JAM GUEST MODE detected');
            // Set initial page to mixer for guests
            this.currentPage = 'mixer';
            await this.initJamGuestMode();
            this.log('[MobileApp] Jam guest initialization complete');
            return; // Skip normal library loading for guests
        }

        await this.loadLibrary();

        // Restore state from localStorage after library is loaded
        this.restoreState();

        this.log('[MobileApp] Initialization complete');
    }

    setupBrowserLogging() {
        // Override console methods to send logs to backend
        const originalLog = console.log;
        const originalError = console.error;
        const originalWarn = console.warn;

        console.log = (...args) => {
            originalLog.apply(console, args);
            this.sendLogToBackend('info', args.join(' '));
        };

        console.error = (...args) => {
            originalError.apply(console, args);
            this.sendLogToBackend('error', args.join(' '));
        };

        console.warn = (...args) => {
            originalWarn.apply(console, args);
            this.sendLogToBackend('warn', args.join(' '));
        };
    }

    sendLogToBackend(level, message) {
        // Batch logs and send every 2 seconds to avoid overwhelming server
        if (!this.logQueue) this.logQueue = [];
        this.logQueue.push({ level, message, timestamp: Date.now() });

        if (!this.logTimer) {
            this.logTimer = setTimeout(() => {
                if (this.logQueue.length > 0) {
                    fetch('/api/logs/browser', {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({ logs: this.logQueue })
                    }).catch(() => {}); // Silent fail - don't break app if logging fails
                    this.logQueue = [];
                }
                this.logTimer = null;
            }, 2000);
        }
    }

    log(message) {
        console.log(message);
    }

    initSocket() {
        this.socket = io({
            transports: ['polling', 'websocket'],
            upgrade: true,
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            timeout: 20000
        });
        this.socket.on('connect', () => console.log('[Socket] Connected, id:', this.socket.id));
        this.socket.on('connect_error', (err) => {
            console.error('[Socket] Connect error:', err.message, err.description || '', err.context || '');
        });
        this.socket.on('disconnect', (reason) => {
            console.warn('[Socket] Disconnected:', reason);
        });
        this.socket.on('reconnect', (attemptNumber) => {
            console.log('[Socket] Reconnected after', attemptNumber, 'attempts');
        });
        this.socket.on('download_progress', (data) => this.onDownloadProgress(data));
        this.socket.on('download_complete', (data) => this.onDownloadComplete(data));
        this.socket.on('download_error', (data) => this.onDownloadError(data));
        this.socket.on('extraction_progress', (data) => this.onExtractionProgress(data));
        this.socket.on('extraction_complete', (data) => this.onExtractionComplete(data));
        this.socket.on('extraction_completed_global', () => {
            // Only refresh if no active extraction timer (avoid DOM rebuild mid-extraction)
            if (!this._extractionTimers || Object.keys(this._extractionTimers).length === 0) {
                clearTimeout(this._extractionRefreshTimer);
                this._extractionRefreshTimer = setTimeout(() => this.loadLibrary(), 500);
            }
        });
        this.socket.on('extraction_refresh_needed', () => {
            if (!this._extractionTimers || Object.keys(this._extractionTimers).length === 0) {
                clearTimeout(this._extractionRefreshTimer);
                this._extractionRefreshTimer = setTimeout(() => this.loadLibrary(), 500);
            }
        });
        this.socket.on('extraction_error', (data) => this.onExtractionError(data));
        this.socket.on('lyrics_progress', (data) => this.onLyricsProgress(data));

        // Leaving or backgrounding the app: send the pending mixer settings now
        window.addEventListener('pagehide', () => this.flushSongState());
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') this.flushSongState();
        });

        // iOS: reconnect socket when app returns to foreground
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.socket && !this.socket.connected) {
                console.log('[Socket] Page visible again — reconnecting');
                this.socket.connect();
            }
        });
    }

    // ── POC engine bridge accessors ─────────────────────────────────────
    // The AudioContext is owned by the POC engine (MobilePOC.engine.ctx). It is
    // exposed read-only here so mobile-recording.js and the rest of this file
    // keep using `app.audioContext`; assignments are ignored.
    get audioContext() {
        return (window.MobilePOC && MobilePOC.engine && MobilePOC.engine.ctx) || null;
    }
    set audioContext(_v) { /* owned by MobilePOC.engine — ignored */ }

    // `stems` ALWAYS mirrors the engine's live map (POC record shape:
    // {name, buffer, source, soundTouch, gain, panNode, muted, solo, vol, pan}).
    // engine.unload()/setStems() replace that map, so a getter (rather than a
    // cached reference) keeps this.stems in sync. Clearing = MobilePOC.unload().
    get stems() {
        return window.MobilePOC ? MobilePOC.stems : this._noEngineStems;
    }
    set stems(_v) { /* owned by MobilePOC.engine — ignored */ }

    async initAudioContext() {
        if (typeof MobilePOC === 'undefined') {
            console.error('[Audio] MobilePOC bridge not loaded (static/js/mixer/mobile-poc-engine.js)');
            return;
        }
        if (this._pocReady && this.audioContext && this.audioContext.state !== 'closed') {
            console.log('[Audio] AudioContext already exists (state:', this.audioContext.state + ')');
            return;
        }

        console.log('[Audio] Initializing POC engine AudioContext...');

        try {
            const ctx = MobilePOC.audioContext;   // created lazily by the engine
            console.log('[Audio] AudioContext ready (state:', ctx.state + ')');
            // SoundTouch worklet (tempo/pitch) — loaded once by the engine
            this.workletLoaded = !!(await MobilePOC.engine.loadWorklet());
            if (!this.workletLoaded) console.warn('[SoundTouch] Worklet unavailable — tempo/pitch disabled');
            // Master bus: recording tracks connect here (mobile-recording.js)
            this.masterGainNode = MobilePOC.engine.master || null;
            this._installEngineHooks();
            this._pocReady = true;
        } catch (error) {
            console.error('[Audio] Failed:', error);
        }
    }

    /**
     * Wire mobile-specific hooks into the POC engine (once).
     * Solo unification: a soloed RECORDING track must duck the stems too, so the
     * engine's anySolo() also probes the recording engine's tracks.
     */
    _installEngineHooks() {
        if (typeof MobilePOC === 'undefined' || !MobilePOC.engine) return;
        MobilePOC.engine.extraSoloProbe = () => !!(
            this.recordingEngine && this.recordingEngine.tracks &&
            this.recordingEngine.tracks.some(t => t.solo)
        );
    }

    setupNavigation() {
        document.querySelectorAll('.mobile-nav-btn').forEach(btn => {
            btn.addEventListener('click', () => this.navigateTo(btn.dataset.page));
        });

        const backBtn = document.getElementById('mobileMixerBack');
        if (backBtn) backBtn.addEventListener('click', () => {
            this.navigateTo('library');
            // Cleanup is handled by navigateTo()
        });

        document.querySelectorAll('.mobile-mixer-tab').forEach(tab => {
            tab.addEventListener('click', () => this.switchMixerTab(tab.dataset.mixerTab));
        });

        // Library sub-tabs
        document.querySelectorAll('.mobile-library-tab').forEach(tab => {
            tab.addEventListener('click', () => this.switchLibraryTab(tab.dataset.libraryTab));
        });

        // Logout button
        document.getElementById('mobileLogoutBtn')?.addEventListener('click', () => {
            if (confirm('Are you sure you want to logout?')) {
                window.location.href = '/logout';
            }
        });
    }

    switchLibraryTab(tabName) {
        document.querySelectorAll('.mobile-library-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.mobile-library-content').forEach(c => c.classList.remove('active'));

        const tab = document.querySelector('.mobile-library-tab[data-library-tab="' + tabName + '"]');
        const content = document.getElementById('mobile' + (tabName === 'my' ? 'MyLibraryContent' : 'GlobalLibraryContent'));

        if (tab) tab.classList.add('active');
        if (content) content.classList.add('active');

        this.currentLibraryTab = tabName;

        // Load the appropriate library
        if (tabName === 'my') this.loadLibrary();
        else if (tabName === 'global') this.loadGlobalLibrary();

        // Save state
        this.saveState();
    }

    async navigateTo(page) {
        console.log('[Nav]', page);

        // Clean up mixer when leaving for an unrelated page (NOT jam — mixer stays alive during jam)
        if (this.currentPage === 'mixer' && page !== 'mixer' && page !== 'jam') {
            // If jam session is active as host, keep mixer alive regardless
            const isJamHost = this.jamClient && this.jamClient.isActive() && this.jamClient.getRole() === 'host';
            if (!isJamHost) {
                console.log('[Nav] Leaving mixer, cleaning up...');
                try {
                    await this.cleanupMixer();
                } catch (e) {
                    console.warn('[Nav] Cleanup error:', e);
                }
            } else {
                console.log('[Nav] Jam active as host — keeping mixer alive');
            }
        }

        document.querySelectorAll('.mobile-page').forEach(p => p.classList.remove('active'));
        document.querySelectorAll('.mobile-nav-btn').forEach(b => b.classList.remove('active'));

        const targetPage = document.getElementById('mobile' + page.charAt(0).toUpperCase() + page.slice(1) + 'Page');
        if (targetPage) targetPage.classList.add('active');

        const targetBtn = document.querySelector('.mobile-nav-btn[data-page="' + page + '"]');
        if (targetBtn) targetBtn.classList.add('active');

        this.currentPage = page;

        // When navigating to library page, use saved sub-tab or default to "My Library"
        if (page === 'library') {
            this.switchLibraryTab(this.currentLibraryTab || 'my');
        }

        // When navigating to admin page, load users
        if (page === 'admin' && window.mobileAdmin) {
            window.mobileAdmin.loadUsers();
        }

        // When navigating to settings page, load cache stats
        if (page === 'settings') {
            this.loadSettingsPage();
        }

        // When navigating to jam page, render jam UI
        if (page === 'jam') {
            this.renderJamPage();
        }

        // Save state
        this.saveState();
    }

    switchMixerTab(tabName) {
        document.querySelectorAll('.mobile-mixer-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.mobile-mixer-content').forEach(c => c.classList.remove('active'));

        const tab = document.querySelector('.mobile-mixer-tab[data-mixer-tab="' + tabName + '"]');
        const content = document.getElementById('mobileMixer' + tabName.charAt(0).toUpperCase() + tabName.slice(1));

        if (tab) tab.classList.add('active');
        if (content) content.classList.add('active');
        this.currentMixerTab = tabName;

        // Save state
        this.saveState();
    }

    setupSearch() {
        const btn = document.getElementById('mobileSearchBtn');
        const input = document.getElementById('mobileSearchInput');
        if (btn) btn.addEventListener('click', () => this.performSearch());
        if (input) input.addEventListener('keypress', e => {
            if (e.key === 'Enter') this.performSearch();
        });
    }

    setupUpload() {
        const uploadBtn = document.getElementById('mobileUploadBtn');
        const fileInput = document.getElementById('mobileFileInput');

        if (uploadBtn && fileInput) {
            uploadBtn.addEventListener('click', () => fileInput.click());
            fileInput.addEventListener('change', (e) => this.handleFileUpload(e));
        }
        const extractAllBtn = document.getElementById('mobileExtractAllBtn');
        if (extractAllBtn) extractAllBtn.addEventListener('click', () => this.openBatchExtraction());
    }

    async handleFileUpload(event) {
        // Several files may be picked at once: they are uploaded one after the other
        const files = Array.from(event.target.files || []);
        event.target.value = ''; // Reset file input
        if (!files.length) return;
        if (this.uploadInProgress) {
            this.showToast('An upload is already running', 'warning');
            return;
        }
        this.uploadInProgress = true;

        const progressContainer = document.getElementById('mobileUploadProgress');
        const progressFill = document.getElementById('mobileUploadProgressFill');
        const progressText = document.getElementById('mobileUploadProgressText');
        if (progressContainer) progressContainer.style.display = 'block';

        const total = files.length;
        const failed = [];
        for (let i = 0; i < total; i++) {
            const file = files[i];
            const prefix = total > 1 ? `${i + 1}/${total}: ` : '';
            const result = await this.uploadOneFile(file, (frac) => {
                if (progressFill) progressFill.style.width = `${((i + frac) / total) * 100}%`;
                if (progressText) {
                    progressText.textContent = frac < 1
                        ? `Uploading ${prefix}${file.name} (${Math.round(frac * 100)}%)`
                        : `Converting ${prefix}${file.name}`;
                }
            });
            if (!result.ok) failed.push(`${file.name}: ${result.error}`);
            await this.loadLibrary();
        }

        if (progressContainer) progressContainer.style.display = 'none';
        if (progressFill) progressFill.style.width = '0%';
        this.uploadInProgress = false;

        if (!failed.length) {
            this.showToast(total > 1 ? `${total} files uploaded` : `Uploaded: ${files[0].name}`, 'success');
        } else {
            this.showToast(`${total - failed.length} of ${total} uploaded. Failed: ${failed.join('; ')}`, 'error');
        }
    }

    uploadOneFile(file, onProgress) {
        return new Promise((resolve) => {
            const formData = new FormData();
            formData.append('file', file);
            const xhr = new XMLHttpRequest();
            xhr.upload.addEventListener('progress', (e) => {
                if (e.lengthComputable) onProgress(e.loaded / e.total);
            });
            xhr.addEventListener('load', () => {
                let data = {};
                try { data = JSON.parse(xhr.responseText); } catch (e) { /* non-JSON reply */ }
                if (xhr.status === 200 && !data.error) resolve({ ok: true });
                else resolve({ ok: false, error: data.error || `HTTP ${xhr.status}` });
            });
            xhr.addEventListener('error', () => resolve({ ok: false, error: 'Network error' }));
            xhr.open('POST', '/api/upload-file');
            xhr.send(formData);
        });
    }

    // Show toast notification for mobile
    showToast(message, type = 'info') {
        // Remove any existing toast
        const existingToast = document.querySelector('.mobile-toast');
        if (existingToast) {
            existingToast.remove();
        }

        const toast = document.createElement('div');
        toast.className = `mobile-toast mobile-toast-${type}`;
        toast.textContent = message;
        document.body.appendChild(toast);

        // Trigger animation
        setTimeout(() => toast.classList.add('show'), 10);

        // Auto-hide after 3 seconds
        setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 300);
        }, 3000);
    }

    // State Persistence: Save current state to localStorage
    saveState() {
        try {
        const state = {
            currentPage: this.currentPage,
            currentLibraryTab: this.currentLibraryTab,
            currentMixerTab: this.currentMixerTab,
            currentExtractionId: this.currentExtractionId,
            currentExtractionVideoId: this.currentExtractionVideoId,
                currentTime: this.currentTime,
                isPlaying: false,  // ALWAYS save as paused - user must press play after refresh
                currentPitchShift: this.currentPitchShift,
                currentBPM: this.currentBPM,
                timestamp: Date.now()
            };
            localStorage.setItem('mobileAppState', JSON.stringify(state));
            console.log('[State] Saved:', state);
            if (this.currentPage === 'mixer') this.scheduleSongStateSave();
        } catch (error) {
            console.warn('[State] Failed to save:', error);
        }
    }

    // State Persistence: Restore state from localStorage
    async restoreState() {
        try {
            const stateJson = localStorage.getItem('mobileAppState');
            if (!stateJson) {
                console.log('[State] No saved state found, using defaults');
                // Navigate to default page (library)
                this.navigateTo('library');
                this.updatePlayPauseButtons();
                return;
            }

            const state = JSON.parse(stateJson);
            console.log('[State] Restoring:', state);

            // Check if state is too old (> 24 hours)
            const age = Date.now() - (state.timestamp || 0);
            if (age > 24 * 60 * 60 * 1000) {
                console.log('[State] State too old, using defaults');
                this.navigateTo('library');
                this.updatePlayPauseButtons();
                return;
            }

            // Restore library tab
            if (state.currentLibraryTab) {
                this.currentLibraryTab = state.currentLibraryTab;
            }

            // Restore mixer state if user was in mixer
            if (state.currentPage === 'mixer' && state.currentExtractionId) {
                console.log('[State] Restoring mixer:', state.currentExtractionId);

                // Try to reopen mixer
                try {
                    const res = await fetch('/api/extractions/' + state.currentExtractionId);
                    const data = await res.json();

                    if (!data.error) {
                        // CRITICAL: Clean up any previous mixer state first (and WAIT)
                        await this.cleanupMixer();

                        this.currentExtractionId = state.currentExtractionId;
                        this.currentExtractionVideoId = state.currentExtractionVideoId || null;
                        this.currentExtractionData = data;

                        // Check Skip Intro for restored track
                        if (this._skipIntroPendingCheck) this._skipIntroPendingCheck();

                        if (!this.audioContext) await this.initAudioContext();
                        await this.loadMixerData(data, { extractionId: state.currentExtractionId });

                        // Restore playback position
                        if (state.currentTime > 0) {
                            this.currentTime = state.currentTime;
                            this.seek(state.currentTime);
                        }

                        // Restore pitch/tempo
                        if (state.currentPitchShift !== undefined) {
                            this.currentPitchShift = state.currentPitchShift;
                            this.syncPitchValue(state.currentPitchShift);
                            this.setPitch(state.currentPitchShift);
                        }

                        if (state.currentBPM !== undefined) {
                            this.currentBPM = state.currentBPM;
                            const tempoRatio = this.currentBPM / this.originalBPM;
                            this.syncTempoValue(tempoRatio);
                            this.setTempo(tempoRatio);
                        }

                        // Settings saved on the server (this or another device) win
                        await this.loadSongState();

                        // Show mixer navigation button
                        const nav = document.getElementById('mobileNavMixer');
                        if (nav) nav.style.display = 'flex';

                        // Navigate to mixer
                        this.navigateTo('mixer');

                        // Restore mixer tab
                        if (state.currentMixerTab) {
                            this.switchMixerTab(state.currentMixerTab);
                        }

                        console.log('[State] Mixer restored successfully');
                        this.updatePlayPauseButtons();
                        return;
                    }
                } catch (error) {
                    console.warn('[State] Failed to restore mixer:', error);
                }
            }

            // Fallback: restore page (search/library)
            this.navigateTo(state.currentPage || 'library');
            this.updatePlayPauseButtons();

        } catch (error) {
            console.error('[State] Failed to restore state:', error);
            this.navigateTo('library');
            this.updatePlayPauseButtons();
        }
    }

    async performSearch() {
        const query = document.getElementById('mobileSearchInput').value.trim();
        if (!query) return alert('Enter search query');
        
        const results = document.getElementById('mobileSearchResults');
        results.innerHTML = '<p class="mobile-text-center">Searching...</p>';
        
        try {
            const searchParams = new URLSearchParams({
                query,
                max_results: '10'
            });
            const res = await fetch('/api/search?' + searchParams.toString());
            const data = await res.json();
            if (!res.ok || data.error) {
                throw new Error(data.error || ('Search failed with status ' + res.status));
            }
            this.displaySearchResults(data);
        } catch (error) {
            results.innerHTML = '<p class="mobile-text-muted">Search failed: ' + error.message + '</p>';
        }
    }

    displaySearchResults(resultsData) {
        const container = document.getElementById('mobileSearchResults');
        container.innerHTML = '';

        const items = Array.isArray(resultsData)
            ? resultsData
            : (resultsData?.items || resultsData?.results || []);

        if (!items.length) {
            container.innerHTML = '<p class="mobile-text-muted">No results</p>';
            return;
        }

        items.forEach(item => {
            const videoId = this.extractVideoId(item);
            if (!videoId) return;

            const title = item.snippet?.title || item.title || 'Unknown Title';
            const channel = item.snippet?.channelTitle || item.channelTitle || item.channel?.name || 'Unknown Channel';
            const thumbnail = this.getThumbnailUrl(item);
            const duration = this.formatDuration(item.contentDetails?.duration || item.duration || '');

            const div = document.createElement('div');
            div.className = 'mobile-search-result';
            div.innerHTML =
                '<img src="' + (thumbnail || '/static/img/default-thumb.svg') + '" class="mobile-result-thumbnail" alt="' + this.escapeHtml(title) + '">' +
                '<div class="mobile-result-info">' +
                    '<div class="mobile-result-title">' + this.escapeHtml(title) + '</div>' +
                    '<div class="mobile-result-meta">' + this.escapeHtml(channel) + (duration ? ' · ' + duration : '') + '</div>' +
                '</div>' +
                '<button class="mobile-btn mobile-btn-icon" title="Download"><i class="fas fa-download"></i></button>';

            div.querySelector('button').addEventListener('click', () => this.downloadVideo({
                id: videoId,
                title,
                thumbnail
            }));
            container.appendChild(div);
        });
    }

    extractVideoId(item) {
        if (!item) return '';
        if (typeof item.id === 'string') return item.id;
        if (item.id?.videoId) return item.id.videoId;
        if (item.videoId) return item.videoId;
        return '';
    }

    getThumbnailUrl(item) {
        if (item?.snippet?.thumbnails) {
            const thumbs = item.snippet.thumbnails;
            return (thumbs.medium && thumbs.medium.url) ||
                (thumbs.default && thumbs.default.url) ||
                '';
        }

        if (Array.isArray(item?.thumbnails) && item.thumbnails.length) {
            const medium = item.thumbnails.find(t => t.width >= 200 && t.width <= 400);
            return (medium && medium.url) || item.thumbnails[0].url || '';
        }

        return item?.thumbnail || '';
    }

    formatDuration(duration) {
        if (!duration) return '';
        if (typeof duration === 'number') {
            const minutes = Math.floor(duration / 60);
            const seconds = Math.floor(duration % 60).toString().padStart(2, '0');
            return minutes + ':' + seconds;
        }

        if (typeof duration === 'string' && duration.startsWith('PT')) {
            const matchHours = duration.match(/(\d+)H/);
            const matchMinutes = duration.match(/(\d+)M/);
            const matchSeconds = duration.match(/(\d+)S/);
            const totalSeconds =
                (matchHours ? parseInt(matchHours[1], 10) * 3600 : 0) +
                (matchMinutes ? parseInt(matchMinutes[1], 10) * 60 : 0) +
                (matchSeconds ? parseInt(matchSeconds[1], 10) : 0);
            if (!totalSeconds) return '';
            const minutes = Math.floor(totalSeconds / 60);
            const seconds = Math.floor(totalSeconds % 60).toString().padStart(2, '0');
            return (matchHours ? Math.floor(totalSeconds / 3600) + ':' + (Math.floor(totalSeconds / 60) % 60).toString().padStart(2, '0') : minutes) + ':' + seconds;
        }

        return duration;
    }

    async downloadVideo(video) {
        const videoId = this.extractVideoId(video);
        if (!videoId) {
            alert('Invalid video reference');
            return;
        }

        const thumbnailUrl = video.thumbnail ||
            video.thumbnail_url ||
            `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

        const payload = {
            video_id: videoId,
            title: video.title || 'Untitled',
            thumbnail_url: thumbnailUrl,
            download_type: 'audio',
            quality: 'best'
        };

        try {
            const res = await fetch('/api/downloads', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!res.ok || data.error) {
                throw new Error(data.error || ('Download failed with status ' + res.status));
            }

            const message = data.existing
                ? (data.global ? 'Track already available globally. Added to your library.' : 'Track already in your library.')
                : 'Download started! Check your library for progress.';
            alert(message);
            this.loadLibrary();
            this.navigateTo('library');
        } catch (error) {
            alert('Download failed: ' + error.message);
        }
    }

    setupRefreshButtons() {
        const lib = document.getElementById('mobileRefreshLibrary');
        const glob = document.getElementById('mobileRefreshGlobal');
        if (lib) lib.addEventListener('click', () => this.loadLibrary());
        if (glob) glob.addEventListener('click', () => this.loadGlobalLibrary());
    }

    setupLoadingOverlay() {
        this.loadingOverlay = document.getElementById('mobileLoadingOverlay');
        this.loadingText = document.getElementById('mobileLoadingText');
        if (this.loadingOverlay) {
            this.loadingOverlay.style.display = 'none';
        }
    }

    // ========================================
    // User Settings Page
    // ========================================

    applyTheme(theme, customColor, customBgColor, customTextColor) {
        clearCustomThemeVariables(document.body);
        document.body.classList.remove('light-theme', 'neumorphic-white', 'neumorphic-anthracite', 'neumorphic-custom', 'glassmorphism', 'cyberpunk-neon');
        if (theme && theme !== 'dark') {
            document.body.classList.add(theme);
        }
        if (theme === 'neumorphic-custom') {
            var accent = customColor || '#e63950';
            var bg = customBgColor || '#2a2d35';
            var txt = customTextColor || '#e0e0e0';
            applyCustomThemeVariables(document.body, accent, bg, txt);
        }
        const sel = document.getElementById('mobileThemeSelect');
        if (sel) sel.value = theme || 'dark';
        this._currentTheme = theme || 'dark';
        this._customThemeColor = customColor || null;
        this._customThemeBgColor = customBgColor || null;
        this._customThemeTextColor = customTextColor || null;

        // Persist to localStorage for instant restore across sessions
        try {
            localStorage.setItem('stemtube_theme', theme || 'dark');
            if (theme === 'neumorphic-custom') {
                localStorage.setItem('stemtube_custom_color', customColor || '#e63950');
                localStorage.setItem('stemtube_custom_bg', customBgColor || '#2a2d35');
                localStorage.setItem('stemtube_custom_text', customTextColor || '#e0e0e0');
            }
        } catch (e) { /* localStorage unavailable */ }

        // Show/hide color picker
        const customColorRow = document.getElementById('mobileCustomColorRow');
        if (customColorRow) {
            customColorRow.style.display = (theme === 'neumorphic-custom') ? 'block' : 'none';
        }
        const colorInput = document.getElementById('mobileCustomThemeColor');
        if (colorInput && customColor) colorInput.value = customColor;
        const bgColorInput = document.getElementById('mobileCustomThemeBgColor');
        if (bgColorInput && customBgColor) bgColorInput.value = customBgColor;
        const textColorInput = document.getElementById('mobileCustomThemeTextColor');
        if (textColorInput && customTextColor) textColorInput.value = customTextColor;

        // Sync spectrum pickers if they exist
        if (this._mobileAccentPicker && customColor) this._mobileAccentPicker.setColor(customColor);
        if (this._mobileBgPicker && customBgColor) this._mobileBgPicker.setColor(customBgColor);
        if (this._mobileTextPicker && customTextColor) this._mobileTextPicker.setColor(customTextColor);
    }

    async loadTheme() {
        try {
            const res = await fetch('/api/config');
            if (res.ok) {
                const data = await res.json();
                this.megaAvailable = Boolean(data.mega_available);
                this.applyTheme(data.theme || 'dark', data.custom_theme_color || null, data.custom_theme_bg_color || null, data.custom_theme_text_color || null);
            }
        } catch (err) {
            console.warn('[Theme] Failed to load theme:', err);
        }
    }

    async saveTheme(theme, customColor, customBgColor, customTextColor) {
        this.applyTheme(theme, customColor, customBgColor, customTextColor);
        try {
            const body = { theme };
            if (theme === 'neumorphic-custom') {
                body.custom_theme_color = customColor || '#e63950';
                body.custom_theme_bg_color = customBgColor || '#2a2d35';
                body.custom_theme_text_color = customTextColor || '#e0e0e0';
            }
            const res = await fetch('/api/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            if (res.ok) {
                this.showToast('Theme saved', 'success');
            } else {
                console.error('[Theme] Server rejected save:', res.status);
                this.showToast('Failed to save theme', 'error');
            }
        } catch (err) {
            console.error('[Theme] Failed to save theme:', err);
            this.showToast('Failed to save theme', 'error');
        }
    }

    setupSettings() {
        // Theme selector
        const themeSelect = document.getElementById('mobileThemeSelect');
        if (themeSelect) {
            themeSelect.addEventListener('change', () => {
                const colorInput = document.getElementById('mobileCustomThemeColor');
                const bgColorInput = document.getElementById('mobileCustomThemeBgColor');
                const textColorInput = document.getElementById('mobileCustomThemeTextColor');
                const color = colorInput ? colorInput.value : '#e63950';
                const bgColor = bgColorInput ? bgColorInput.value : '#2a2d35';
                const textColor = textColorInput ? textColorInput.value : '#e0e0e0';
                if (themeSelect.value === 'neumorphic-custom') {
                    this.saveTheme(themeSelect.value, color, bgColor, textColor);
                } else {
                    this.saveTheme(themeSelect.value, null, null, null);
                }
                // Show/hide color picker
                const row = document.getElementById('mobileCustomColorRow');
                if (row) row.style.display = (themeSelect.value === 'neumorphic-custom') ? 'block' : 'none';
            });
        }
        // Spectrum pickers: live preview + auto-save
        const colorInput = document.getElementById('mobileCustomThemeColor');
        const bgColorInput = document.getElementById('mobileCustomThemeBgColor');
        const textColorInput = document.getElementById('mobileCustomThemeTextColor');
        const self = this;

        function mobileLivePreview() {
            if (self._currentTheme === 'neumorphic-custom') {
                var accent = colorInput ? colorInput.value : '#e63950';
                var bg = bgColorInput ? bgColorInput.value : '#2a2d35';
                var txt = textColorInput ? textColorInput.value : '#e0e0e0';
                applyCustomThemeVariables(document.body, accent, bg, txt);
            }
        }

        // Debounced save (saves 500ms after last change)
        var _saveTimer = null;
        function mobileDebouncedSave() {
            clearTimeout(_saveTimer);
            _saveTimer = setTimeout(function() {
                if (self._currentTheme === 'neumorphic-custom') {
                    var accent = colorInput ? colorInput.value : '#e63950';
                    var bg = bgColorInput ? bgColorInput.value : '#2a2d35';
                    var txt = textColorInput ? textColorInput.value : '#e0e0e0';
                    self.saveTheme('neumorphic-custom', accent, bg, txt);
                }
            }, 500);
        }

        // Instantiate spectrum pickers
        if (typeof SpectrumPicker !== 'undefined') {
            var accentContainer = document.getElementById('mobileAccentPickerContainer');
            if (accentContainer) {
                this._mobileAccentPicker = new SpectrumPicker(accentContainer, {
                    color: (colorInput && colorInput.value) || '#e63950',
                    onChange: function(hex) {
                        if (colorInput) colorInput.value = hex;
                        mobileLivePreview();
                        mobileDebouncedSave();
                    }
                });
            }
            var bgContainer = document.getElementById('mobileBgPickerContainer');
            if (bgContainer) {
                this._mobileBgPicker = new SpectrumPicker(bgContainer, {
                    color: (bgColorInput && bgColorInput.value) || '#2a2d35',
                    onChange: function(hex) {
                        if (bgColorInput) bgColorInput.value = hex;
                        mobileLivePreview();
                        mobileDebouncedSave();
                    }
                });
            }
            var textContainer = document.getElementById('mobileTextPickerContainer');
            if (textContainer) {
                this._mobileTextPicker = new SpectrumPicker(textContainer, {
                    color: (textColorInput && textColorInput.value) || '#e0e0e0',
                    onChange: function(hex) {
                        if (textColorInput) textColorInput.value = hex;
                        mobileLivePreview();
                        mobileDebouncedSave();
                    }
                });
            }
        }

        // Build preset pastilles (mobile)
        if (typeof buildPresetPastilles === 'function') {
            buildPresetPastilles(document.getElementById('mobilePresetPastilles'), (preset) => {
                if (colorInput) colorInput.value = preset.accent;
                if (bgColorInput) bgColorInput.value = preset.bg;
                if (textColorInput) textColorInput.value = preset.text;
                if (this._mobileAccentPicker) this._mobileAccentPicker.setColor(preset.accent);
                if (this._mobileBgPicker) this._mobileBgPicker.setColor(preset.bg);
                if (this._mobileTextPicker) this._mobileTextPicker.setColor(preset.text);
                mobileLivePreview();
                mobileDebouncedSave();
            });
        }

        const cacheEnabledToggle = document.getElementById('cacheEnabled');
        const maxCacheSizeSelect = document.getElementById('maxCacheSize');
        const clearCacheBtn = document.getElementById('clearCacheBtn');
        const refreshCacheListBtn = document.getElementById('refreshCacheList');

        // Load saved settings
        if (window.StemCache) {
            const settings = window.StemCache.getSettings();
            if (cacheEnabledToggle) cacheEnabledToggle.checked = settings.cacheEnabled;
            if (maxCacheSizeSelect) maxCacheSizeSelect.value = settings.maxCacheSizeMB.toString();
        }

        // Enable/disable cache toggle
        if (cacheEnabledToggle) {
            cacheEnabledToggle.addEventListener('change', () => {
                const settings = window.StemCache.getSettings();
                settings.cacheEnabled = cacheEnabledToggle.checked;
                window.StemCache.saveSettings(settings);
                this.showToast(settings.cacheEnabled ? 'Offline cache enabled' : 'Offline cache disabled', 'info');
            });
        }

        // Max cache size change
        if (maxCacheSizeSelect) {
            maxCacheSizeSelect.addEventListener('change', () => {
                const settings = window.StemCache.getSettings();
                settings.maxCacheSizeMB = parseInt(maxCacheSizeSelect.value);
                window.StemCache.saveSettings(settings);
                this.loadSettingsPage(); // Refresh display
                this.showToast(`Max cache set to ${maxCacheSizeSelect.value} MB`, 'info');
            });
        }

        // Clear cache button
        if (clearCacheBtn) {
            clearCacheBtn.addEventListener('click', async () => {
                if (!confirm('Clear all cached songs? This cannot be undone.')) return;

                clearCacheBtn.disabled = true;
                clearCacheBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Clearing...';

                try {
                    await window.StemCache.clearAll();
                    this.showToast('Cache cleared', 'success');
                    this.loadSettingsPage();
                } catch (err) {
                    this.showToast('Failed to clear cache', 'error');
                } finally {
                    clearCacheBtn.disabled = false;
                    clearCacheBtn.innerHTML = '<i class="fas fa-trash"></i> Clear All Cache';
                }
            });
        }

        // Refresh cache list button
        if (refreshCacheListBtn) {
            refreshCacheListBtn.addEventListener('click', () => {
                this.loadSettingsPage();
            });
        }
    }

    async loadSettingsPage() {
        // Sync theme selector with current theme
        const themeSelect = document.getElementById('mobileThemeSelect');
        if (themeSelect) themeSelect.value = this._currentTheme || 'dark';
        // Show/hide color picker based on current theme
        const customColorRow = document.getElementById('mobileCustomColorRow');
        if (customColorRow) {
            customColorRow.style.display = (this._currentTheme === 'neumorphic-custom') ? 'block' : 'none';
        }
        const colorInput = document.getElementById('mobileCustomThemeColor');
        if (colorInput && this._customThemeColor) colorInput.value = this._customThemeColor;
        const bgColorInput = document.getElementById('mobileCustomThemeBgColor');
        if (bgColorInput && this._customThemeBgColor) bgColorInput.value = this._customThemeBgColor;
        const textColorInput = document.getElementById('mobileCustomThemeTextColor');
        if (textColorInput && this._customThemeTextColor) textColorInput.value = this._customThemeTextColor;

        // Sync spectrum pickers
        if (this._mobileAccentPicker && this._customThemeColor) this._mobileAccentPicker.setColor(this._customThemeColor);
        if (this._mobileBgPicker && this._customThemeBgColor) this._mobileBgPicker.setColor(this._customThemeBgColor);
        if (this._mobileTextPicker && this._customThemeTextColor) this._mobileTextPicker.setColor(this._customThemeTextColor);

        if (!window.StemCache) {
            console.warn('[Settings] StemCache not available');
            return;
        }

        try {
            // Get cache stats
            const stats = await window.StemCache.getStats();
            const settings = window.StemCache.getSettings();
            const maxSize = settings.maxCacheSizeMB * 1024 * 1024;
            const usagePercent = maxSize > 0 ? Math.min(100, (stats.totalSize / maxSize) * 100) : 0;

            // Update usage display
            const usageText = document.getElementById('cacheUsageText');
            const progressFill = document.getElementById('cacheProgressFill');
            const songCount = document.getElementById('cacheSongCount');

            if (usageText) {
                usageText.textContent = `${window.StemCache.formatSize(stats.totalSize)} / ${settings.maxCacheSizeMB} MB`;
            }
            if (progressFill) {
                progressFill.style.width = `${usagePercent}%`;
                // Change color if near limit
                if (usagePercent > 90) {
                    progressFill.style.background = 'linear-gradient(90deg, #ff6b6b, #ff8e8e)';
                } else if (usagePercent > 70) {
                    progressFill.style.background = 'linear-gradient(90deg, #ffd93d, #ffe066)';
                } else {
                    progressFill.style.background = 'linear-gradient(90deg, var(--mobile-primary), #4ade80)';
                }
            }
            if (songCount) {
                songCount.textContent = `${stats.songCount} song${stats.songCount !== 1 ? 's' : ''} cached`;
            }

            // Update cached songs list
            await this.updateCachedSongsList(stats.songs);

            // Update storage quota info
            const quotaEl = document.getElementById('storageQuota');
            if (quotaEl) {
                const quota = await window.StemCache.getQuota();
                if (quota.quota > 0) {
                    quotaEl.textContent = `${window.StemCache.formatSize(quota.usage)} / ${window.StemCache.formatSize(quota.quota)} (${quota.usagePercent}%)`;
                } else {
                    quotaEl.textContent = 'Not available';
                }
            }
        } catch (err) {
            console.error('[Settings] Error loading cache stats:', err);
        }
    }

    async updateCachedSongsList(songs) {
        const listEl = document.getElementById('cachedSongsList');
        if (!listEl) return;

        if (!songs || songs.length === 0) {
            listEl.innerHTML = '<div class="cached-songs-empty">No songs cached yet</div>';
            return;
        }

        // Build list HTML
        let html = '';
        for (const song of songs) {
            // Try to get song title from library
            const title = await this.getSongTitleById(song.songId) || song.songId;
            html += `
                <div class="cached-song-item" data-song-id="${song.songId}">
                    <div class="cached-song-info">
                        <span class="cached-song-title">${this.escapeHtml(title)}</span>
                        <span class="cached-song-size">${song.stemCount} stems • ${window.StemCache.formatSize(song.size)}</span>
                    </div>
                    <button class="cached-song-remove" data-song-id="${song.songId}" title="Remove from cache">
                        <i class="fas fa-trash"></i>
                    </button>
                </div>
            `;
        }
        listEl.innerHTML = html;

        // Add remove listeners
        listEl.querySelectorAll('.cached-song-remove').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const songId = e.currentTarget.dataset.songId;
                await this.removeSongFromCache(songId);
            });
        });
    }

    async getSongTitleById(songId) {
        // Try to find in library
        if (this.libraryData) {
            for (const song of this.libraryData) {
                if (song.id === songId || song.video_id === songId) {
                    return song.title || song.name;
                }
            }
        }
        return null;
    }

    async removeSongFromCache(songId) {
        try {
            await window.StemCache.removeSong(songId);
            this.showToast('Removed from cache', 'success');
            this.loadSettingsPage();
        } catch (err) {
            this.showToast('Failed to remove from cache', 'error');
        }
    }

    escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    // Cache a song for offline use (called from library)
    async cacheSongForOffline(songId, title, itemData = null) {
        console.log('[Cache] cacheSongForOffline called with songId:', songId, 'title:', title);

        if (!window.StemCache || !window.StemCache.isEnabled()) {
            this.showToast('Offline cache is disabled', 'info');
            return false;
        }

        this.showToast(`Caching "${title}"...`, 'info');

        try {
            // Extraction record: offline, openMixer() hands it to loadMixerData(), which
            // needs stems_paths (plus BPM/key/chords/lyrics for the UI).
            let fullExtractionData = null;
            try {
                const res = await fetch('/api/extractions/' + songId);
                if (res.ok) {
                    const json = await res.json();
                    if (json && !json.error) fullExtractionData = json;
                }
            } catch (e) {
                console.warn('[Cache] Could not fetch extraction data:', e);
            }
            const dataToStore = fullExtractionData || itemData || {};
            if (!dataToStore.stems_paths) {
                this.showToast('Song data unavailable - cannot save for offline', 'error');
                return false;
            }

            // songId is the job id the mixer opens the song with (see openMixer), so the
            // cache holds exactly the /poc-mixer/* URLs the POC engine will request.
            let lastLogged = -1;
            const result = await window.StemCache.cacheSong(songId, {
                title,
                onProgress: (stage, pct) => {
                    const step = Math.floor((pct || 0) / 25);
                    if (step !== lastLogged) {
                        lastLogged = step;
                        console.log(`[Cache] ${songId}: ${stage} (${Math.round(pct || 0)}%)`);
                    }
                }
            });
            console.log('[Cache] Result:', result);

            if (result.success) {
                dataToStore.title = title;
                this.saveOfflineSongMetadata(songId, dataToStore);
                this.showToast(`"${title}" saved for offline`, 'success');
                return true;
            } else {
                this.showToast(result.error || 'Failed to cache', 'error');
                return false;
            }
        } catch (err) {
            console.error('[Cache] Error caching song:', err);
            this.showToast('Failed to cache song', 'error');
            return false;
        }
    }

    // Store song metadata in localStorage for offline library display
    saveOfflineSongMetadata(songId, itemData) {
        try {
            const offlineSongs = JSON.parse(localStorage.getItem('stemtube_offline_songs') || '{}');
            offlineSongs[songId] = {
                ...itemData,
                cached_at: new Date().toISOString(),
                offline_id: songId
            };
            localStorage.setItem('stemtube_offline_songs', JSON.stringify(offlineSongs));
            console.log('[Offline] Saved metadata for:', songId);
        } catch (err) {
            console.warn('[Offline] Failed to save metadata:', err);
        }
    }

    // Remove song metadata from localStorage
    removeOfflineSongMetadata(songId) {
        try {
            const offlineSongs = JSON.parse(localStorage.getItem('stemtube_offline_songs') || '{}');
            delete offlineSongs[songId];
            localStorage.setItem('stemtube_offline_songs', JSON.stringify(offlineSongs));
            console.log('[Offline] Removed metadata for:', songId);
        } catch (err) {
            console.warn('[Offline] Failed to remove metadata:', err);
        }
    }

    // Get all offline songs metadata
    getOfflineSongsMetadata() {
        try {
            const offlineSongs = JSON.parse(localStorage.getItem('stemtube_offline_songs') || '{}');
            return Object.values(offlineSongs);
        } catch (err) {
            console.warn('[Offline] Failed to get metadata:', err);
            return [];
        }
    }

    // Update save offline button state based on cache status
    async updateSaveOfflineButton(btn, item) {
        if (!window.StemCache) return;

        // Use same ID format as openMixer for stems API
        const songId = item.extraction_id || (item.download_id ? `download_${item.download_id}` : null) || item.video_id;
        if (!songId) return;
        // A save in progress survives a list rebuild (extraction progress redraws the rows):
        // the fresh button shows the spinner and gets its final state when the save ends.
        if (this._offlineBusy && this._offlineBusy.has(songId)) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i><span>Offline</span>';
            return;
        }

        try {
            const isCached = await window.StemCache.isSongCached(songId);
            if (isCached) {
                btn.classList.add('cached');
                btn.innerHTML = '<i class="fas fa-check"></i><span>Offline</span>';
                btn.title = 'Saved offline';
            } else {
                btn.classList.remove('cached');
                btn.innerHTML = '<i class="fas fa-cloud-download-alt"></i><span>Offline</span>';
                btn.title = 'Save for offline';
            }
        } catch (err) {
            console.warn('[SaveOffline] Error checking cache status:', err);
        }
    }

    // Handle save offline button click
    async handleSaveOffline(btn, item) {
        if (!window.StemCache) {
            this.showToast('Offline cache not available', 'error');
            return;
        }

        // Use same ID format as openMixer for stems API
        const songId = item.extraction_id || (item.download_id ? `download_${item.download_id}` : null) || item.video_id;
        const title = item.title || item.name || 'Unknown';

        console.log('[SaveOffline] Item:', item);
        console.log('[SaveOffline] Using songId:', songId);

        if (!songId) {
            this.showToast('Cannot identify song', 'error');
            return;
        }

        // Check if already cached
        const isCached = await window.StemCache.isSongCached(songId);
        this._offlineBusy = this._offlineBusy || new Set();
        this._offlineBusy.add(songId);
        try {

        if (isCached) {
            // Ask to remove from cache
            if (confirm(`Remove "${title}" from offline cache?`)) {
                btn.disabled = true;
                btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i><span>Offline</span>';

                try {
                    await window.StemCache.removeSong(songId);
                    this.removeOfflineSongMetadata(songId);
                    this.showToast('Removed from offline cache', 'success');
                    btn.classList.remove('cached');
                    btn.innerHTML = '<i class="fas fa-cloud-download-alt"></i><span>Offline</span>';
                    btn.title = 'Save for offline';
                } catch (err) {
                    this.showToast('Failed to remove from cache', 'error');
                    btn.innerHTML = '<i class="fas fa-check"></i><span>Offline</span>';
                } finally {
                    btn.disabled = false;
                }
            }
        } else {
            // Save to cache
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i><span>Offline</span>';

            try {
                const success = await this.cacheSongForOffline(songId, title, item);
                if (success) {
                    btn.classList.add('cached');
                    btn.innerHTML = '<i class="fas fa-check"></i><span>Offline</span>';
                    btn.title = 'Saved offline';
                } else {
                    btn.innerHTML = '<i class="fas fa-cloud-download-alt"></i><span>Offline</span>';
                }
            } catch (err) {
                btn.innerHTML = '<i class="fas fa-cloud-download-alt"></i><span>Offline</span>';
            } finally {
                btn.disabled = false;
            }
        }
        } finally {
            this._offlineBusy.delete(songId);
            // The row may have been rebuilt meanwhile: update every button that stands for this song now.
            document.querySelectorAll('.mobile-library-item').forEach((row) => {
                const it = row.__libraryItem;
                if (!it) return;
                const id = it.extraction_id || (it.download_id ? `download_${it.download_id}` : null) || it.video_id;
                const b = row.querySelector('.save-offline-btn');
                if (id === songId && b) { b.disabled = false; this.updateSaveOfflineButton(b, it); }
            });
        }
    }

    setupExtractionModal() {
        this.extractionModal = document.getElementById('mobileExtractionModal');
        if (!this.extractionModal) return;

        this.extractionModalShade = this.extractionModal;
        this.extractionTitleEl = document.getElementById('mobileExtractionTitle');
        this.extractionPathEl = document.getElementById('mobileExtractionPath');
        this.extractionModelSelect = document.getElementById('mobileExtractionModel');
        this.extractionModelDescription = document.getElementById('mobileExtractionModelDescription');
        this.extractionStemsContainer = document.getElementById('mobileExtractionStems');
        this.twoStemCheckbox = document.getElementById('mobileTwoStemMode');
        this.primaryStemContainer = document.getElementById('mobilePrimaryStemContainer');
        this.primaryStemSelect = document.getElementById('mobilePrimaryStem');
        this.extractionStartBtn = document.getElementById('mobileExtractionStartBtn');
        this.extractionCloseBtn = document.getElementById('mobileExtractionClose');

        this.extractionModelDescriptions = {
            htdemucs: 'Balanced 4-stem separation (recommended).',
            htdemucs_ft: 'Fine-tuned variant with smoother vocals.',
            htdemucs_6s: '6-stem separation (vocals, drums, bass, guitar, piano, other).',
            mdx_extra: 'Enhanced vocal focus (slower but cleaner vocals).',
            mdx_extra_q: 'High quality MDX (requires diffq).',
            mvsep_mega_fine: 'Fine stems (Demucs + DrumSep + MVSep Mega): lead/backing vocals, drum kit split into kick/snare/toms/cymbals, electric/acoustic guitar, piano, organ, synth, brass, winds, strings. Unchecked stems go into "Other". GPU required, ~1-2 min.'
        };

        if (this.extractionModelSelect) {
            this.extractionModelSelect.addEventListener('change', () => {
                this.handleExtractionModelChange();
            });
        }

        if (this.twoStemCheckbox) {
            this.twoStemCheckbox.addEventListener('change', () => this.togglePrimaryStemVisibility());
        }

        if (this.extractionStartBtn) {
            this.extractionStartBtn.addEventListener('click', () => this.submitExtractionFromModal());
        }

        if (this.extractionCloseBtn) {
            this.extractionCloseBtn.addEventListener('click', () => this.closeExtractionModal());
        }

        this.extractionModal.addEventListener('click', (event) => {
            if (event.target === this.extractionModal) {
                this.closeExtractionModal();
            }
        });
    }

    handleExtractionModelChange() {
        if (!this.extractionModelSelect) return;
        const option = this.extractionModelSelect.selectedOptions[0];
        const stems = option?.dataset?.stems ? option.dataset.stems.split(',').map(s => s.trim()) : ['vocals', 'drums', 'bass', 'other'];
        this.renderStemCheckboxes(stems);
        this.updateExtractionModelDescription();
        this.populatePrimaryStemOptions(stems);
    }

    renderStemCheckboxes(stems, preselected = null) {
        if (!this.extractionStemsContainer) return;
        const selectedSet = new Set((preselected && preselected.length ? preselected : stems).map(s => s.trim()));
        this.extractionStemsContainer.innerHTML = '';
        stems.forEach(stem => {
            const normalized = stem.trim();
            const wrapper = document.createElement('label');
            wrapper.className = 'mobile-stem-option';

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = normalized;
            checkbox.checked = selectedSet.has(normalized);

            const span = document.createElement('span');
            span.textContent = this.formatStemLabel(normalized);

            wrapper.appendChild(checkbox);
            wrapper.appendChild(span);
            this.extractionStemsContainer.appendChild(wrapper);
        });
    }

    // "electric_guitar" -> "Electric guitar"
    formatStemLabel(stem) {
        const text = String(stem).replace(/_/g, ' ');
        return text.charAt(0).toUpperCase() + text.slice(1);
    }

    populatePrimaryStemOptions(stems) {
        if (!this.primaryStemSelect) return;
        this.primaryStemSelect.innerHTML = '';
        stems.forEach(stem => {
            const opt = document.createElement('option');
            opt.value = stem;
            opt.textContent = this.formatStemLabel(stem);
            this.primaryStemSelect.appendChild(opt);
        });
        if (stems.includes('vocals')) {
            this.primaryStemSelect.value = 'vocals';
        }
    }

    updateExtractionModelDescription() {
        if (!this.extractionModelDescription || !this.extractionModelSelect) return;
        const value = this.extractionModelSelect.value;
        this.extractionModelDescription.textContent = this.extractionModelDescriptions[value] || '';
    }

    togglePrimaryStemVisibility() {
        if (!this.primaryStemContainer || !this.twoStemCheckbox) return;
        this.primaryStemContainer.style.display = this.twoStemCheckbox.checked ? 'block' : 'none';
    }

    // Every My Library song that shows an Extract button, queued with one set of options
    openBatchExtraction() {
        const rows = document.querySelectorAll('#mobileLibraryList .mobile-library-item');
        const items = Array.from(rows)
            .filter(row => row.querySelector('.extract-btn') && row.__libraryItem && row.__libraryItem.file_path)
            .map(row => row.__libraryItem);
        if (!items.length) {
            this.showToast('Every song is already extracted or still downloading', 'info');
            return;
        }
        if (!this.extractionModal) {
            this.runBatchExtraction(items, {});
            return;
        }
        this.openExtractionModal(items[0]);
        this.batchExtractionItems = items;
        if (this.extractionTitleEl) this.extractionTitleEl.textContent = items.length === 1 ? '1 song' : `${items.length} songs`;
        if (this.extractionPathEl) this.extractionPathEl.textContent = items.map(it => it.title || 'Untitled').join(' · ');
        const heading = this.extractionModal.querySelector('h2');
        if (heading) heading.textContent = 'Extract All';
    }

    async runBatchExtraction(items, config) {
        this.showToast(`Queueing ${items.length} extraction${items.length === 1 ? '' : 's'}…`, 'info');
        const counts = { queued: 0, existing: 0, busy: 0, failed: 0 };
        for (const item of items) {
            const outcome = await this.startExtractionRequest(item, config, { quiet: true });
            counts[outcome] = (counts[outcome] || 0) + 1;
        }
        const parts = [`${counts.queued} queued`];
        if (counts.existing) parts.push(`${counts.existing} already extracted`);
        if (counts.busy) parts.push(`${counts.busy} already running`);
        if (counts.failed) parts.push(`${counts.failed} failed`);
        this.showToast(`Extraction: ${parts.join(', ')}`, counts.failed ? 'error' : 'success');
        await this.loadLibrary();
    }

    openExtractionModal(item) {
        this.batchExtractionItems = null;
        if (!this.extractionModal) {
            // fallback: no modal available, run extraction directly
            this.startExtractionRequest(item);
            return;
        }
        if (!item?.file_path) {
            alert('Please wait until the download finishes before extracting.');
            return;
        }

        this.currentExtractionItem = item;
        if (this.extractionTitleEl) {
            this.extractionTitleEl.textContent = item.title || 'Untitled track';
        }
        if (this.extractionPathEl) {
            // Re-extraction: say what is there now and that it gets replaced, rather than the file path
            const current = item.force_reextract && (item.current_model || item.model_name);
            this.extractionPathEl.textContent = item.force_reextract
                ? `Current stems: ${current || 'unknown model'} - they will be replaced by the new extraction.`
                : item.file_path;
        }
        const heading = this.extractionModal.querySelector('h2');
        if (heading) heading.textContent = item.force_reextract ? 'Extract Again' : 'Extraction Options';

        if (this.extractionModelSelect) {
            // MVSep Mega needs a CUDA GPU: hide it when the server cannot run it
            const megaOption = this.extractionModelSelect.querySelector('option[value="mvsep_mega_fine"]');
            if (megaOption) megaOption.hidden = megaOption.disabled = !this.megaAvailable;

            const desiredModel = item.extraction_model || 'htdemucs';
            if (Array.from(this.extractionModelSelect.options).some(opt => opt.value === desiredModel && !opt.disabled)) {
                this.extractionModelSelect.value = desiredModel;
            } else {
                this.extractionModelSelect.value = 'htdemucs';
            }
        }

        this.handleExtractionModelChange();
        this.togglePrimaryStemVisibility();
        this.extractionModal.classList.add('visible');
    }

    closeExtractionModal() {
        if (this.extractionModal) {
            this.extractionModal.classList.remove('visible');
        }
    }

    // ========================================
    // Download Bottom Sheet
    // ========================================

    setupDownloadSheet() {
        this.downloadSheet = document.getElementById('mobileDownloadSheet');
        if (!this.downloadSheet) return;

        this.downloadSheetTitle = document.getElementById('mobileDownloadTitle');
        this.downloadOriginalBtn = document.getElementById('mobileDownloadOriginal');
        this.downloadZipBtn = document.getElementById('mobileDownloadZip');
        this.downloadStemsList = document.getElementById('mobileDownloadStemsList');
        this.removeFromLibraryBtn = document.getElementById('mobileRemoveFromLibrary');

        // Close on backdrop click
        const backdrop = this.downloadSheet.querySelector('.mobile-bottom-sheet-backdrop');
        if (backdrop) {
            backdrop.addEventListener('click', () => this.closeDownloadSheet());
        }

        // Original download button
        if (this.downloadOriginalBtn) {
            this.downloadOriginalBtn.addEventListener('click', () => this.downloadOriginal());
        }

        // ZIP download button
        if (this.downloadZipBtn) {
            this.downloadZipBtn.addEventListener('click', () => this.downloadZip());
        }

        // Remove from library button
        if (this.removeFromLibraryBtn) {
            this.removeFromLibraryBtn.addEventListener('click', () => this.removeFromLibrary());
        }
    }

    openDownloadSheet(item) {
        if (!this.downloadSheet || !item) return;

        this.currentDownloadItem = item;

        // Set title
        if (this.downloadSheetTitle) {
            this.downloadSheetTitle.textContent = item.title || 'Download';
        }

        // Parse stems paths
        const stemsPaths = typeof item.stems_paths === 'string'
            ? JSON.parse(item.stems_paths)
            : item.stems_paths;

        // Populate stems list
        if (this.downloadStemsList && stemsPaths) {
            this.downloadStemsList.innerHTML = '';

            const stemIcons = {
                vocals: 'fa-microphone',
                drums: 'fa-drum',
                bass: 'fa-guitar',
                guitar: 'fa-guitar',
                piano: 'fa-piano',
                other: 'fa-music',
                backing_vocals: 'fa-microphone-alt',
                kick: 'fa-drum', snare: 'fa-drum', toms: 'fa-drum', hihat: 'fa-drum',
                cymbals: 'fa-drum',
                electric_guitar: 'fa-guitar', acoustic_guitar: 'fa-guitar',
                organ: 'fa-music', synth: 'fa-wave-square',
                brass: 'fa-music', winds: 'fa-wind', strings: 'fa-music'
            };

            const stemLabels = {
                vocals: 'Vocals',
                drums: 'Drums',
                bass: 'Bass',
                guitar: 'Guitar',
                piano: 'Piano',
                other: 'Other'
            };

            Object.entries(stemsPaths).forEach(([stemName, stemPath]) => {
                const btn = document.createElement('button');
                btn.className = 'mobile-stem-download';
                btn.dataset.stem = stemName;
                btn.dataset.path = stemPath;

                const icon = stemIcons[stemName] || 'fa-music';
                const label = stemLabels[stemName] || this.formatStemLabel(stemName);

                btn.innerHTML = `<i class="fas ${icon}"></i><span>${label}</span>`;
                btn.addEventListener('click', () => this.downloadStem(stemName, stemPath));

                this.downloadStemsList.appendChild(btn);
            });
        }

        // Show/hide original download based on file_path availability
        if (this.downloadOriginalBtn) {
            this.downloadOriginalBtn.style.display = item.file_path ? 'flex' : 'none';
        }

        // Show the sheet
        this.downloadSheet.classList.add('active');
    }

    closeDownloadSheet() {
        if (this.downloadSheet) {
            this.downloadSheet.classList.remove('active');
        }
    }

    // ── Media Player ─────────────────────────────────────────

    setupMediaPlayer() {
        this.mediaPlayerSheet = document.getElementById('mobileMediaPlayerSheet');
        if (!this.mediaPlayerSheet) return;
        this.mediaPlayerTitle = document.getElementById('mobileMediaPlayerTitle');
        this.mediaPlayerBody = document.getElementById('mobileMediaPlayerBody');

        const backdrop = this.mediaPlayerSheet.querySelector('.mobile-bottom-sheet-backdrop');
        if (backdrop) {
            backdrop.addEventListener('click', () => this.closeMediaPlayer());
        }
    }

    openMediaPlayer(item) {
        if (!this.mediaPlayerSheet || !item?.file_path) return;

        if (this.mediaPlayerTitle) {
            this.mediaPlayerTitle.textContent = item.title || 'Now Playing';
        }

        if (this.mediaPlayerBody) {
            this.mediaPlayerBody.innerHTML = '';
            const streamUrl = `/api/stream-audio?file_path=${encodeURIComponent(item.file_path)}`;
            const mediaType = item.type || item.media_type || 'audio';

            if (mediaType === 'video') {
                const video = document.createElement('video');
                video.controls = true;
                video.setAttribute('playsinline', '');
                video.src = streamUrl;
                this.mediaPlayerBody.appendChild(video);
            } else {
                const audio = document.createElement('audio');
                audio.controls = true;
                audio.src = streamUrl;
                this.mediaPlayerBody.appendChild(audio);
            }
        }

        this.mediaPlayerSheet.classList.add('active');
    }

    closeMediaPlayer() {
        if (this.mediaPlayerBody) {
            const media = this.mediaPlayerBody.querySelector('audio, video');
            if (media) {
                media.pause();
                media.removeAttribute('src');
                media.load();
            }
            this.mediaPlayerBody.innerHTML = '';
        }
        if (this.mediaPlayerSheet) {
            this.mediaPlayerSheet.classList.remove('active');
        }
    }

    downloadOriginal() {
        if (!this.currentDownloadItem?.file_path) {
            alert('Original audio not available');
            return;
        }

        const url = '/api/download-file?file_path=' + encodeURIComponent(this.currentDownloadItem.file_path);
        this.triggerDownload(url);
        this.closeDownloadSheet();
    }

    async downloadZip() {
        if (!this.currentDownloadItem) return;

        const item = this.currentDownloadItem;
        const zipPath = item.stems_zip_path || item.zip_path;

        if (zipPath) {
            // ZIP already exists
            const url = '/api/download-file?file_path=' + encodeURIComponent(zipPath);
            this.triggerDownload(url);
            this.closeDownloadSheet();
            return;
        }

        // Need to create ZIP first
        const extractionId = item.extraction_id || item.id;
        if (!extractionId) {
            alert('Cannot create ZIP: extraction ID not found');
            return;
        }

        // Show loading state
        if (this.downloadZipBtn) {
            this.downloadZipBtn.classList.add('loading');
            this.downloadZipBtn.querySelector('span').textContent = 'Creating ZIP...';
        }

        try {
            const res = await fetch(`/api/extractions/${encodeURIComponent(extractionId)}/create-zip`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': this.csrfToken
                }
            });

            const data = await res.json();

            if (data.success && data.zip_path) {
                // Update item with zip path for future use
                item.stems_zip_path = data.zip_path;
                const url = '/api/download-file?file_path=' + encodeURIComponent(data.zip_path);
                this.triggerDownload(url);
                this.closeDownloadSheet();
            } else {
                alert(data.error || 'Failed to create ZIP');
            }
        } catch (err) {
            console.error('Error creating ZIP:', err);
            alert('Error creating ZIP file');
        } finally {
            // Reset button state
            if (this.downloadZipBtn) {
                this.downloadZipBtn.classList.remove('loading');
                this.downloadZipBtn.querySelector('span').textContent = 'All Stems (ZIP)';
            }
        }
    }

    downloadStem(stemName, stemPath) {
        if (!stemPath) {
            alert(`${stemName} stem not available`);
            return;
        }

        const url = '/api/download-file?file_path=' + encodeURIComponent(stemPath);
        this.triggerDownload(url);
        this.closeDownloadSheet();
    }

    triggerDownload(url) {
        // Use hidden link to trigger download
        const link = document.createElement('a');
        link.href = url;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    }

    async confirmRemoveFromLibrary(item) {
        if (!item) return;
        this.currentDownloadItem = item;
        await this.removeFromLibrary();
    }

    async removeFromLibrary() {
        if (!this.currentDownloadItem) return;

        const item = this.currentDownloadItem;
        const title = item.title || 'this track';

        if (!confirm(`Remove "${title}" from your library?\n\nThis will not delete the actual files.`)) {
            return;
        }

        this.closeDownloadSheet();

        const videoId = item.video_id;
        if (!videoId) {
            alert('Cannot remove: video ID not found');
            return;
        }

        try {
            // Remove download access
            const downloadRes = await fetch(`/api/user/downloads/${encodeURIComponent(videoId)}/remove-from-list`, {
                method: 'DELETE',
                headers: {
                    'X-CSRF-Token': this.csrfToken
                }
            });

            // Also remove extraction access if exists
            const extractionRes = await fetch(`/api/user/extractions/${encodeURIComponent(videoId)}/remove-from-list`, {
                method: 'DELETE',
                headers: {
                    'X-CSRF-Token': this.csrfToken
                }
            });

            const downloadData = await downloadRes.json();

            if (downloadData.success) {
                // Remove item from local tracking
                this.myLibraryVideoIds.delete(videoId);

                // Remove from DOM
                const element = this.findLibraryItem(null, videoId);
                if (element) {
                    element.remove();
                }

                // Show success message
                this.showToast('Removed from library', 'success');

                // Refresh library to ensure sync
                await this.loadLibrary();
            } else {
                throw new Error(downloadData.error || 'Remove failed');
            }
        } catch (err) {
            console.error('Error removing from library:', err);
            this.showToast('Error removing from library', 'error');
        }
    }

    // ========================================
    // Export Mix Modal
    // ========================================

    setupExportModal() {
        this.exportModal = document.getElementById('mobileExportModal');
        if (!this.exportModal) return;

        this.exportFilenameInput = document.getElementById('mobileExportFilename');
        this.exportStemsCount = document.getElementById('mobileExportStemsCount');
        this.exportTempoDisplay = document.getElementById('mobileExportTempo');
        this.exportPitchDisplay = document.getElementById('mobileExportPitch');
        this.exportProgress = document.getElementById('mobileExportProgress');
        this.exportProgressBar = document.getElementById('mobileExportProgressBar');
        this.exportStatus = document.getElementById('mobileExportStatus');
        this.exportStartBtn = document.getElementById('mobileExportStart');
        this.exportCancelBtn = document.getElementById('mobileExportCancel');
        this.exportCloseBtn = document.getElementById('mobileExportClose');

        // Export button in mixer header
        const exportBtn = document.getElementById('mobileMixerExport');
        if (exportBtn) {
            exportBtn.addEventListener('click', () => this.openExportModal());
        }

        // Modal buttons
        if (this.exportStartBtn) {
            this.exportStartBtn.addEventListener('click', () => this.startExport());
        }
        if (this.exportCancelBtn) {
            this.exportCancelBtn.addEventListener('click', () => this.closeExportModal());
        }
        if (this.exportCloseBtn) {
            this.exportCloseBtn.addEventListener('click', () => this.closeExportModal());
        }

        // Close on backdrop click
        this.exportModal.addEventListener('click', (e) => {
            if (e.target === this.exportModal) {
                this.closeExportModal();
            }
        });
    }

    openExportModal() {
        if (!this.exportModal) return;

        // Generate default filename from current track title
        const title = document.getElementById('mobileMixerTitle')?.textContent || 'mix';
        const safeTitle = title.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 50);
        if (this.exportFilenameInput) {
            this.exportFilenameInput.value = `${safeTitle}_mix`;
        }

        // Count active stems
        const activeStems = Object.values(this.stems || {}).filter(s => !s.muted && s.buffer);
        if (this.exportStemsCount) {
            this.exportStemsCount.textContent = `${activeStems.length} active`;
        }

        // Show tempo
        const tempoRatio = this.currentBPM && this.originalBPM
            ? (this.currentBPM / this.originalBPM)
            : 1.0;
        if (this.exportTempoDisplay) {
            this.exportTempoDisplay.textContent = `${Math.round(tempoRatio * 100)}%`;
            if (this.currentBPM) {
                this.exportTempoDisplay.textContent += ` (${Math.round(this.currentBPM)} BPM)`;
            }
        }

        // Show pitch
        const pitchSemitones = this.currentPitchShift || 0;
        if (this.exportPitchDisplay) {
            this.exportPitchDisplay.textContent = pitchSemitones >= 0
                ? `+${pitchSemitones} st`
                : `${pitchSemitones} st`;
        }

        // Reset progress
        if (this.exportProgress) this.exportProgress.style.display = 'none';
        if (this.exportProgressBar) this.exportProgressBar.style.width = '0%';
        if (this.exportStartBtn) {
            this.exportStartBtn.disabled = false;
            this.exportStartBtn.classList.remove('exporting');
            this.exportStartBtn.innerHTML = '<i class="fas fa-download"></i> Export';
        }

        // Show modal
        this.exportModal.classList.add('visible');
    }

    closeExportModal() {
        if (this.exportModal) {
            this.exportModal.classList.remove('visible');
        }
    }

    async startExport() {
        if (!this.stems || Object.keys(this.stems).length === 0) {
            this.showToast('No stems loaded', 'error');
            return;
        }

        const filename = this.exportFilenameInput?.value?.trim() || 'mix';

        // Collect mixer state
        const mixerState = {
            stems: {},
            tempo: this.currentBPM && this.originalBPM
                ? (this.currentBPM / this.originalBPM)
                : 1.0,
            pitch: this.currentPitchShift || 0,
            title: filename
        };

        // Collect stem states (POC record fields). `volume` is the EFFECTIVE gain
        // (vol × mute/solo routing, like the old live gainNode value) so an export
        // matches what is heard.
        const engine = window.MobilePOC ? MobilePOC.engine : null;
        for (const [name, stem] of Object.entries(this.stems)) {
            if (stem.buffer) {
                mixerState.stems[name] = {
                    buffer: stem.buffer,
                    volume: engine ? engine.gainFor(stem) : (stem.vol ?? 1.0),
                    pan: stem.pan ?? 0,
                    muted: stem.muted || false
                };
            }
        }

        // Show progress
        if (this.exportProgress) this.exportProgress.style.display = 'block';
        if (this.exportStartBtn) {
            this.exportStartBtn.disabled = true;
            this.exportStartBtn.classList.add('exporting');
            this.exportStartBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Exporting...';
        }

        try {
            const exporter = new MixExporter({
                sampleRate: 44100,
                bitRate: 192,
                onProgress: (percent, status) => {
                    if (this.exportProgressBar) {
                        this.exportProgressBar.style.width = `${percent}%`;
                    }
                    if (this.exportStatus) {
                        this.exportStatus.textContent = status;
                    }
                }
            });

            const mp3Blob = await exporter.exportMix(mixerState);

            // Download
            exporter.downloadBlob(mp3Blob, `${filename}.mp3`);

            this.showToast('Mix exported successfully!', 'success');
            this.closeExportModal();

        } catch (error) {
            console.error('Export error:', error);
            this.showToast(`Export failed: ${error.message}`, 'error');

            // Reset button
            if (this.exportStartBtn) {
                this.exportStartBtn.disabled = false;
                this.exportStartBtn.classList.remove('exporting');
                this.exportStartBtn.innerHTML = '<i class="fas fa-download"></i> Export';
            }
        }
    }

    getSelectedStemsFromModal() {
        if (!this.extractionStemsContainer) return [];
        const inputs = this.extractionStemsContainer.querySelectorAll('input[type="checkbox"]');
        const selected = [];
        inputs.forEach(input => {
            if (input.checked) selected.push(input.value);
        });
        return selected;
    }

    async submitExtractionFromModal() {
        if (!this.currentExtractionItem) {
            this.closeExtractionModal();
            return;
        }
        const selectedStems = this.getSelectedStemsFromModal();
        if (!selectedStems.length) {
            alert('Please select at least one stem to extract.');
            return;
        }

        const config = {
            model_name: this.extractionModelSelect ? this.extractionModelSelect.value : 'htdemucs',
            selected_stems: selectedStems,
            two_stem_mode: this.twoStemCheckbox ? this.twoStemCheckbox.checked : false,
            primary_stem: this.primaryStemSelect ? this.primaryStemSelect.value : 'vocals'
        };

        this.closeExtractionModal();
        if (this.batchExtractionItems) {
            const items = this.batchExtractionItems;
            this.batchExtractionItems = null;
            await this.runBatchExtraction(items, config);
            return;
        }
        await this.startExtractionRequest(this.currentExtractionItem, config);
    }

    async loadLibrary() {
        if (this.libraryLoading) {
            this.pendingLibraryRefresh = true;
            return;
        }

        this.libraryLoading = true;
        try {
            const res = await fetch('/api/downloads');
            const items = await res.json();
            const normalized = Array.isArray(items) ? items : [];

            this.myLibraryVideoIds.clear();
            normalized.forEach(item => {
                if (item.video_id) this.myLibraryVideoIds.add(item.video_id);
            });

            this.displayLibrary(normalized, 'mobileLibraryList', false);
            this.updateLibraryAutoRefresh(normalized);
        } catch (error) {
            console.error('[Library]', error);
            // Offline mode: show cached songs
            if (!navigator.onLine) {
                console.log('[Library] Offline - showing cached songs');
                const offlineSongs = this.getOfflineSongsMetadata();
                if (offlineSongs.length > 0) {
                    this.displayLibrary(offlineSongs, 'mobileLibraryList', false, true);
                    this.showToast('Showing offline songs', 'info');
                } else {
                    const container = document.getElementById('mobileLibraryList');
                    if (container) {
                        container.innerHTML = '<p class="mobile-text-muted">No cached songs. Save songs for offline while connected.</p>';
                    }
                }
            }
            this.updateLibraryAutoRefresh([]);
        } finally {
            this.libraryLoading = false;
            if (this.pendingLibraryRefresh) {
                this.pendingLibraryRefresh = false;
                this.loadLibrary();
            }
        }
    }

    async loadGlobalLibrary() {
        try {
            const res = await fetch('/api/library');
            const data = await res.json();
            this.displayLibrary(data.items || [], 'mobileGlobalList', true);
        } catch (error) {
            console.error('[GlobalLibrary]', error);
            // Offline mode: show cached songs in global library too
            if (!navigator.onLine) {
                console.log('[GlobalLibrary] Offline - showing cached songs');
                const offlineSongs = this.getOfflineSongsMetadata();
                this.displayLibrary(offlineSongs, 'mobileGlobalList', true, true);
            }
        }
    }

    displayLibrary(items, containerId, isGlobal, isOffline = false) {
        const container = document.getElementById(containerId);
        if (!container) return;
        container.innerHTML = '';

        if (!items.length) {
            container.innerHTML = isOffline
                ? '<p class="mobile-text-muted">No cached songs available offline</p>'
                : '<p class="mobile-text-muted">No items</p>';
            return;
        }

        // Show offline banner if in offline mode
        if (isOffline) {
            const banner = document.createElement('div');
            banner.className = 'mobile-offline-banner';
            banner.innerHTML = '<i class="fas fa-wifi-slash"></i> Offline Mode - Showing cached songs only';
            container.appendChild(banner);
        }

        if (!this.chordDiagramEl) {
            this.chordDiagramEl = document.getElementById('mobileChordDiagram');
        }
        this.setupChordInstrumentToggle();

        items.forEach(item => {
            const hasStems = isOffline ? true : (item.extracted || item.has_extraction || item.user_has_extraction_access);
            const alreadyInLibrary = this.myLibraryVideoIds.has(item.video_id);
            const div = document.createElement('div');
            div.className = 'mobile-library-item' + (isOffline ? ' offline-item' : '');
            const statusInfo = this.getStatusInfo(item, hasStems, isGlobal, alreadyInLibrary);

            if (statusInfo.downloadId) div.dataset.downloadId = statusInfo.downloadId;
            if (item.video_id) div.dataset.videoId = item.video_id;
            if (statusInfo.extractionId) div.dataset.extractionId = statusInfo.extractionId;
            // For offline items, use the stored offline_id
            if (isOffline && item.offline_id) {
                div.dataset.extractionId = item.offline_id;
            }
            div.dataset.status = statusInfo.statusKey;
            if (isOffline) div.dataset.offline = 'true';

            // Play button (available whenever the file exists)
            const canPlay = item.file_path || (item.has_download && item.file_path);
            const playBtn = canPlay ? this.libraryButton('play-btn', 'fa-play', 'Play') : '';

            let actions = '';
            if (isOffline) {
                // Offline mode: only show Mix button for cached songs
                actions = '<div class="mobile-library-extracted"><i class="fas fa-cloud"></i> Cached</div>' +
                          this.libraryButton('mix-btn', 'fa-sliders-h', 'Open in the mixer', 'Mix', true);
            } else if (isGlobal) {
                if (alreadyInLibrary) {
                    actions = playBtn + '<div class="mobile-library-status"><i class="fas fa-check"></i> In Library</div>';
                } else if (hasStems) {
                    actions = playBtn + this.libraryButton('add-btn', 'fa-plus', 'Add to my library', 'Add', true);
                } else {
                    actions = playBtn + '<div class="mobile-library-status">Not extracted</div>';
                }
            } else {
                actions = this.libraryActionsHtml(item, statusInfo.statusKey, hasStems);
            }

            const actionsHtml = '<div class="mobile-library-actions">' + (actions || '') + '</div>';
            const statusDetail = statusInfo.detail ? '<span class="mobile-status-detail">' + this.escapeHtml(statusInfo.detail) + '</span>' : '';
            const progressMeta = statusInfo.meta ? this.escapeHtml(statusInfo.meta) : '';
            const progressClass = statusInfo.showProgress ? 'mobile-progress-container' : 'mobile-progress-container is-hidden';
            const thumbnail = item.thumbnail_url || item.thumbnail || '/static/img/default-thumb.svg';

            div.innerHTML = `
                <img src="${thumbnail}" class="mobile-library-thumbnail" alt="${this.escapeHtml(item.title || 'Track')}">
                <div class="mobile-library-info">
                    <div class="mobile-library-title">${this.escapeHtml(item.title || 'Untitled')}</div>
                    <div class="mobile-library-status-line">
                        <span class="mobile-status-pill ${statusInfo.statusClass}">${this.escapeHtml(statusInfo.statusText)}</span>
                        ${statusDetail}
                    </div>
                    <div class="${progressClass}">
                        <div class="mobile-progress-track">
                            <div class="mobile-progress-fill" style="width: ${statusInfo.progressPercent}%"></div>
                        </div>
                        <div class="mobile-progress-meta">
                            <span class="mobile-progress-value">${statusInfo.progressPercent}%</span>
                            <span class="mobile-progress-extra">${progressMeta}</span>
                        </div>
                    </div>
                </div>
                ${actionsHtml}
            `;
            div.__libraryItem = item;
            
            // Play button (available in both global and my library)
            const playBtnEl = div.querySelector('.play-btn');
            if (playBtnEl) playBtnEl.addEventListener('click', e => { e.stopPropagation(); this.openMediaPlayer(item); });

            if (isGlobal) {
                const btn = div.querySelector('.add-btn');
                if (btn) btn.addEventListener('click', e => { e.stopPropagation(); this.addToMyLibrary(item); });
            } else {
                this.bindLibraryActions(div, item);
            }

            container.appendChild(div);
        });

        // Batch fetch extraction statuses for items without stems (instead of individual calls)
        if (!isGlobal) {
            const videoIdsToCheck = items
                .filter(item => !item.extracted && !item.has_extraction && !item.user_has_extraction_access && item.video_id)
                .map(item => item.video_id);
            if (videoIdsToCheck.length > 0) {
                this.batchFetchExtractionStatuses(videoIdsToCheck, container);
            }
        }
    }

    async batchFetchExtractionStatuses(videoIds, container) {
        try {
            const res = await fetch('/api/downloads/batch-extraction-status', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ video_ids: videoIds })
            });
            if (!res.ok) return;
            const data = await res.json();
            const statuses = data.statuses || {};

            for (const videoId of videoIds) {
                const status = statuses[videoId];
                if (!status) continue;
                const element = container.querySelector(`[data-video-id="${videoId}"]`);
                if (!element) continue;
                const item = element.__libraryItem;

                if (status.status === 'extracted') {
                    this.markItemReady(element, item, status);
                } else if (status.status === 'extracted_no_access') {
                    this.markItemNeedsAccess(element, item, status);
                }
            }
        } catch (err) {
            console.warn('[Library] Batch extraction status check failed:', err);
        }
    }
    
    getStatusInfo(item, hasStems, isGlobal, alreadyInLibrary) {
        const downloadId = item.download_id || item.id || '';
        const extractionId = item.extraction_id || '';
        let statusKey = '';
        if (item.status) {
            if (typeof item.status === 'string') statusKey = item.status.toLowerCase();
            else if (item.status.value) statusKey = item.status.value.toLowerCase();
        }

        let statusText = 'Idle';
        if (isGlobal) {
            if (alreadyInLibrary) {
                statusKey = 'ready';
                statusText = 'In Library';
            } else if (hasStems) {
                statusKey = 'ready';
                statusText = 'Ready Globally';
            } else {
                statusKey = 'not-extracted';
                statusText = 'Not extracted';
            }
        } else {
            switch (statusKey) {
                case 'downloading':
                case 'active':
                    statusKey = 'downloading';
                    statusText = 'Downloading';
                    break;
                case 'queued':
                    statusText = 'Queued';
                    break;
                case 'extracting':
                    statusText = 'Extracting';
                    break;
                case 'failed':
                case 'error':
                    statusKey = 'failed';
                    statusText = 'Failed';
                    break;
                case 'completed':
                    statusKey = hasStems ? 'ready' : 'completed';
                    statusText = hasStems ? 'Ready' : 'Downloaded';
                    break;
                case 'cancelled':
                    statusText = 'Cancelled';
                    break;
                default:
                    statusKey = hasStems ? 'ready' : 'idle';
                    statusText = hasStems ? 'Ready' : 'Idle';
            }
        }

        let baseProgress = this.normalizeProgress(item.progress);
        // If a timer is running for this item, use the timer's progress instead of backend value
        const vid = item.video_id || '';
        if (this._extractionTimers && vid && this._extractionTimers[vid]) {
            baseProgress = this._extractionTimers[vid].progress || baseProgress;
        }
        const showProgress = !isGlobal && (this.statusNeedsProgress(statusKey) || (baseProgress > 0 && baseProgress < 100));
        const metaParts = [];
        if (item.speed) metaParts.push(item.speed);
        if (item.eta) metaParts.push(item.eta);
        if (!metaParts.length && item.status_message) metaParts.push(item.status_message);
        const metaText = metaParts.join(' • ');

        return {
            downloadId,
            extractionId,
            statusKey,
            statusText,
            statusClass: 'status-' + statusKey,
            showProgress,
            progressPercent: this.formatProgressPercent(showProgress ? baseProgress : 0),
            meta: showProgress ? metaText : '',
            detail: showProgress ? '' : metaText
        };
    }

    statusNeedsProgress(statusKey) {
        return ['downloading', 'queued', 'extracting', 'processing', 'active'].includes(statusKey);
    }

    normalizeProgress(value) {
        const num = Number(value);
        if (!Number.isFinite(num)) return 0;
        return Math.min(100, Math.max(0, num));
    }

    formatProgressPercent(value) {
        const rounded = Math.round(value);
        if (!Number.isFinite(rounded)) return 0;
        return Math.min(100, Math.max(0, rounded));
    }

    ensureExtractionStatusForItem(element, item, statusInfo) {
        if (!item?.video_id) return;
        if (statusInfo.statusKey === 'ready') return;
        if (['downloading', 'queued', 'extracting'].includes(statusInfo.statusKey)) return;
        this.fetchExtractionStatus(item.video_id)
            .then(status => {
                if (!status) return;
                if (status.status === 'extracted') {
                    this.markItemReady(element, item, status);
                } else if (status.status === 'extracted_no_access') {
                    this.markItemNeedsAccess(element, item, status);
                }
            })
            .catch(err => console.warn('[Library] Extraction status check failed:', err));
    }

    fetchExtractionStatus(videoId) {
        if (!videoId) return Promise.resolve(null);
        if (!this.extractionStatusCache) this.extractionStatusCache = new Map();
        if (this.extractionStatusCache.has(videoId)) {
            return this.extractionStatusCache.get(videoId);
        }
        const promise = fetch(`/api/downloads/${encodeURIComponent(videoId)}/extraction-status`)
            .then(async res => {
                if (!res.ok) return null;
                return res.json();
            })
            .finally(() => {
                // Keep cache only briefly to avoid hammering API on repeated renders
                setTimeout(() => this.extractionStatusCache.delete(videoId), 5000);
            });
        this.extractionStatusCache.set(videoId, promise);
        return promise;
    }

    // ---- My Library action row: one look for every button (44 px squares, icon + tiny label) ----
    libraryButton(cls, icon, title, label = '', primary = false) {
        const text = label || title.split(' ')[0];
        return `<button class="lib-btn ${cls}${primary ? ' lib-btn-primary' : ''}" title="${this.escapeHtml(title)}" aria-label="${this.escapeHtml(title)}">` +
               `<i class="fas ${icon}"></i><span>${this.escapeHtml(text)}</span></button>`;
    }

    libraryActionsHtml(item, statusKey, hasStems) {
        const canPlay = item.file_path || (item.has_download && item.file_path);
        const play = canPlay ? this.libraryButton('play-btn', 'fa-play', 'Play') : '';
        const remove = this.libraryButton('remove-btn', 'fa-trash-alt', 'Remove from library', 'Remove');
        if (['extracting', 'queued', 'processing'].includes(statusKey)) return remove;
        if (hasStems) {
            return play +
                this.libraryButton('mix-btn', 'fa-sliders-h', 'Open in the mixer', 'Mix', true) +
                this.libraryButton('save-offline-btn', 'fa-cloud-download-alt', 'Save for offline', 'Offline') +
                this.libraryButton('download-btn', 'fa-download', 'Download stems', 'Files') +
                this.libraryButton('reextract-btn', 'fa-redo', 'Extract again with another model', 'Re-extract') +
                remove;
        }
        return play + this.libraryButton('extract-btn', 'fa-magic', 'Extract stems', 'Extract', true) + remove;
    }

    bindLibraryActions(element, item) {
        const on = (sel, fn) => { const el = element.querySelector(sel); if (el) el.addEventListener('click', e => { e.stopPropagation(); fn(el); }); };
        on('.play-btn', () => this.openMediaPlayer(item));
        on('.extract-btn', () => this.extractStems(item));
        on('.mix-btn', () => this.openMixer(item));
        on('.download-btn', () => this.openDownloadSheet(item));
        on('.remove-btn', () => this.confirmRemoveFromLibrary(item));
        // Re-extract: same modal as a first extraction, the current stems are replaced when it completes
        on('.reextract-btn', () => this.openExtractionModal({ ...item, current_model: item.extraction_model || item.model_name, extraction_model: null, force_reextract: true }));
        const saveOffline = element.querySelector('.save-offline-btn');
        if (saveOffline) {
            this.updateSaveOfflineButton(saveOffline, item);
            saveOffline.addEventListener('click', e => { e.stopPropagation(); this.handleSaveOffline(saveOffline, item); });
        }
    }

    markItemReady(element, item, status) {
        const record = element.__libraryItem || item || {};
        element.__libraryItem = record;
        element.dataset.status = 'ready';
        const pill = element.querySelector('.mobile-status-pill');
        if (pill) {
            pill.textContent = 'Ready';
            pill.className = 'mobile-status-pill status-ready';
        }
        const detail = element.querySelector('.mobile-status-detail');
        if (detail) {
            detail.textContent = status?.extraction_model || 'Stems available';
        }
        const progress = element.querySelector('.mobile-progress-container');
        if (progress) progress.classList.add('is-hidden');

        const actions = element.querySelector('.mobile-library-actions') || element.appendChild(document.createElement('div'));
        actions.classList.add('mobile-library-actions');
        actions.innerHTML = this.libraryActionsHtml(record, 'ready', true);
        this.bindLibraryActions(element, record);

        if (status?.extraction_id) element.dataset.extractionId = status.extraction_id;
        if (record) {
            record.extracted = true;
            record.has_extraction = true;
        }
    }

    markItemNeedsAccess(element, item, status) {
        const record = element.__libraryItem || item || {};
        element.__libraryItem = record;
        element.dataset.status = 'needs-access';
        const pill = element.querySelector('.mobile-status-pill');
        if (pill) {
            pill.textContent = 'Extracted';
            pill.className = 'mobile-status-pill status-queued';
        }
        const detail = element.querySelector('.mobile-status-detail');
        if (detail) detail.textContent = 'Tap to request access';
        const progress = element.querySelector('.mobile-progress-container');
        if (progress) progress.classList.add('is-hidden');

        const actions = element.querySelector('.mobile-library-actions') || element.appendChild(document.createElement('div'));
        actions.classList.add('mobile-library-actions');
        actions.innerHTML = '';

        const requestBtn = document.createElement('button');
        requestBtn.className = 'mobile-btn mobile-btn-small';
        requestBtn.textContent = 'Request Access';
        requestBtn.addEventListener('click', e => {
            e.stopPropagation();
            this.requestExtractionAccess(record?.video_id, actions, element);
        });
        actions.appendChild(requestBtn);
    }

    async requestExtractionAccess(videoId, container, element) {
        if (!videoId) return;
        try {
            container.classList.add('mobile-loading');
            container.innerHTML = '<span class="mobile-text-muted">Requesting access...</span>';
            const res = await fetch('/api/extractions', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({ video_id: videoId, grant_access_only: true })
            });
            const data = await res.json();
            if (!res.ok || data.error) throw new Error(data.error || 'Failed');
            alert(data.message || 'Access granted!');
            this.loadLibrary();
        } catch (error) {
            alert('Access request failed: ' + error.message);
            container.innerHTML = '';
            const retry = document.createElement('button');
            retry.className = 'mobile-btn mobile-btn-small';
            retry.textContent = 'Retry Access';
            retry.addEventListener('click', e => {
                e.stopPropagation();
                this.requestExtractionAccess(videoId, container, element);
            });
            container.appendChild(retry);
        } finally {
            container.classList.remove('mobile-loading');
        }
    }

    updateLibraryAutoRefresh(items) {
        // Don't auto-refresh while extraction timer is running — it rebuilds DOM
        // and destroys the smooth timer-driven progress bar
        if (this._extractionTimers && Object.keys(this._extractionTimers).length > 0) {
            this.clearLibraryAutoRefresh();
            return;
        }
        const needsRefresh = items.some(item => {
            const rawStatus = (item.status && item.status.value) ? item.status.value : (item.status || '');
            return this.statusNeedsProgress(rawStatus.toString().toLowerCase());
        });
        if (needsRefresh) {
            if (!this.libraryRefreshTimer) {
                this.libraryRefreshTimer = setInterval(() => this.loadLibrary(), this.libraryPollingInterval);
            }
        } else {
            this.clearLibraryAutoRefresh();
        }
    }

    clearLibraryAutoRefresh() {
        if (this.libraryRefreshTimer) {
            clearInterval(this.libraryRefreshTimer);
            this.libraryRefreshTimer = null;
        }
    }

    findLibraryItem(downloadId, videoId, extractionId) {
        const items = document.querySelectorAll('.mobile-library-item');
        let found = null;
        items.forEach(el => {
            if (found) return;
            if (downloadId && el.dataset.downloadId === String(downloadId)) found = el;
            else if (videoId && el.dataset.videoId === String(videoId)) found = el;
            else if (extractionId && el.dataset.extractionId === String(extractionId)) found = el;
        });
        return found;
    }

    showProgressContainer(element) {
        if (!element) return;
        const container = element.querySelector('.mobile-progress-container');
        if (container) container.classList.remove('is-hidden');
    }

    updateProgressElements(element, progress, meta) {
        if (!element) return;
        this.showProgressContainer(element);
        const fill = element.querySelector('.mobile-progress-fill');
        const value = element.querySelector('.mobile-progress-value');
        const extra = element.querySelector('.mobile-progress-extra');
        const newVal = this.formatProgressPercent(progress);
        // Regression guard: allow reset to 0, otherwise only move forward
        const currentWidth = parseFloat(fill?.style.width) || 0;
        const displayVal = newVal < 1 ? newVal : Math.max(currentWidth, newVal);
        if (fill) fill.style.width = displayVal + '%';
        if (value) value.textContent = displayVal + '%';
        if (extra) extra.textContent = meta || '';
    }

    updateStatusPill(element, statusKey, text, detail) {
        if (!element) return;
        element.dataset.status = statusKey;
        const pill = element.querySelector('.mobile-status-pill');
        if (pill) {
            pill.textContent = text;
            pill.className = 'mobile-status-pill status-' + statusKey;
        }
        const detailEl = element.querySelector('.mobile-status-detail');
        if (detailEl) detailEl.textContent = detail || '';

        // Hide/show Extract button based on extraction status
        const extractBtn = element.querySelector('.extract-btn');
        if (extractBtn) {
            const isExtractionInProgress = ['extracting', 'queued', 'processing'].includes(statusKey);
            extractBtn.style.display = isExtractionInProgress ? 'none' : '';
        }
    }

    formatSpeedEta(speed, eta) {
        const parts = [];
        if (speed) parts.push(speed);
        if (eta) parts.push(eta);
        return parts.join(' • ');
    }

    onDownloadProgress(data) {
        const element = this.findLibraryItem(data.download_id, data.video_id);
        if (!element) {
            this.loadLibrary();
            return;
        }
        const progress = this.normalizeProgress(data.progress);
        const meta = this.formatSpeedEta(data.speed, data.eta) || 'Downloading...';
        this.updateStatusPill(element, 'downloading', 'Downloading', '');
        this.updateProgressElements(element, progress, meta);
    }

    onDownloadComplete() {
        this.loadLibrary();
    }

    onDownloadError(data) {
        const element = this.findLibraryItem(data.download_id);
        if (!element) {
            this.loadLibrary();
            return;
        }
        this.updateStatusPill(element, 'failed', 'Failed', data.error_message || 'Download failed');
        this.updateProgressElements(element, 0, data.error_message || '');
    }

    onExtractionProgress(data) {
        const videoId = data.video_id || data.extraction_id;
        const element = this.findLibraryItem(data.download_id, data.video_id, data.extraction_id);
        if (!element) {
            // Don't call loadLibrary() here — it rebuilds DOM and kills timer references
            console.log('[MOBILE EXTRACTION] Element not found for', videoId, '— skipping');
            return;
        }
        const meta = data.message || data.status_message || 'Extracting...';

        // Real 100% from backend = truly complete
        if (data.progress >= 100) {
            this._stopExtractionTimer(videoId);
            this.updateStatusPill(element, 'extracting', 'Extracting', 'Extraction completed');
            // Directly set 100% bypassing regression guard
            const fill = element.querySelector('.mobile-progress-fill');
            const pct = element.querySelector('.mobile-progress-value');
            const extra = element.querySelector('.mobile-progress-extra');
            if (fill) fill.style.width = '100%';
            if (pct) pct.textContent = '100%';
            if (extra) extra.textContent = 'Extraction completed';
            return;
        }

        // First event (progress ~0): reset bar and start timer
        if (data.progress < 1) {
            this._stopExtractionTimer(videoId);
            // Reset bar to 0% directly
            const fill = element.querySelector('.mobile-progress-fill');
            const pct = element.querySelector('.mobile-progress-value');
            const extra = element.querySelector('.mobile-progress-extra');
            if (fill) fill.style.width = '0%';
            if (pct) pct.textContent = '0%';
            if (extra) extra.textContent = 'Starting extraction...';
            this.showProgressContainer(element);
            this._startExtractionTimer(element, videoId);
        } else if (!this._extractionTimers?.[videoId]) {
            // Timer not running (e.g. page reload mid-extraction) — start it
            this._startExtractionTimer(element, videoId);
        }

        // Backend events update status TEXT only — timer drives the bar percentage
        this.updateStatusPill(element, 'extracting', 'Extracting', meta);
        const extraEl = element.querySelector('.mobile-progress-extra');
        if (extraEl) extraEl.textContent = meta;

        if (data.extraction_id) element.dataset.extractionId = data.extraction_id;
    }

    _startExtractionTimer(element, videoId) {
        if (!this._extractionTimers) this._extractionTimers = {};
        if (this._extractionTimers[videoId]) return;

        const estimatedSec = 180;
        const intervalMs = 500;
        const totalTicks = estimatedSec * 1000 / intervalMs;
        const state = { progress: 0, tick: 0, videoId: videoId };

        state.interval = setInterval(() => {
            state.tick++;
            // Asymptotic curve: approaches 99% but never stops
            state.progress = 99 * (1 - Math.exp(-2.5 * state.tick / totalTicks));
            // Re-find element each tick (DOM may be rebuilt by loadLibrary)
            const el = this.findLibraryItem(null, videoId);
            if (el) {
                const fill = el.querySelector('.mobile-progress-fill');
                const pct = el.querySelector('.mobile-progress-value');
                if (fill) fill.style.width = state.progress + '%';
                if (pct) pct.textContent = Math.round(state.progress) + '%';
            }
        }, intervalMs);

        this._extractionTimers[videoId] = state;
    }

    _stopExtractionTimer(videoId) {
        if (!this._extractionTimers) return;
        const state = this._extractionTimers[videoId];
        if (state) {
            clearInterval(state.interval);
            delete this._extractionTimers[videoId];
        }
    }

    onExtractionComplete(data) {
        // Stop timer for this extraction
        const videoId = data?.video_id || data?.extraction_id;
        if (videoId) this._stopExtractionTimer(videoId);
        clearTimeout(this._extractionRefreshTimer);
        this._extractionRefreshTimer = setTimeout(() => this.loadLibrary(), 500);
    }

    onExtractionError(data) {
        const element = this.findLibraryItem(null, null, data.extraction_id);
        if (!element) {
            this.loadLibrary();
            return;
        }
        this.updateStatusPill(element, 'failed', 'Extraction failed', data.error_message || '');
        this.updateProgressElements(element, 0, data.error_message || '');
    }

    async addToMyLibrary(item) {
        if (!item || !item.id) {
            alert('Unable to add this item right now.');
            return;
        }

        const userHasDownload = Boolean(item.user_has_download_access);
        const userHasExtraction = Boolean(item.user_has_extraction_access);
        const downloadAvailable = Boolean(item.can_add_download || item.has_download || item.file_path);
        const extractionAvailable = Boolean(item.can_add_extraction || item.has_extraction || item.extracted);

        const actions = [];

        if (downloadAvailable && !userHasDownload) {
            actions.push({
                type: 'download',
                url: `/api/library/${item.id}/add-download`
            });
        }

        if (extractionAvailable && !userHasExtraction) {
            actions.push({
                type: 'extraction',
                url: `/api/library/${item.id}/add-extraction`
            });
        }

        if (!actions.length) {
            alert('This track is already in your library.');
            return;
        }

        try {
            for (const action of actions) {
                const res = await fetch(action.url, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'}
                });

                let data = {};
                try {
                    data = await res.json();
                } catch (_) {
                    data = {};
                }

                if (!res.ok || data.error) {
                    throw new Error(data.error || `Unable to add ${action.type}`);
                }
            }

            alert('Added!');
            await this.loadLibrary();
            await this.loadGlobalLibrary();
        } catch (error) {
            console.error('[AddToLibrary]', error);
            alert('Failed: ' + error.message);
        }
    }

    async extractStems(item) {
        if (!item || !item.file_path) {
            alert('Please wait for the download to finish before extracting.');
            return;
        }
        this.openExtractionModal(item);
    }

    // options.quiet (batch): no alerts, no library reload; resolves with the outcome
    // ('queued', 'existing', 'busy' or 'failed')
    async startExtractionRequest(item, config = {}, options = {}) {
        const quiet = Boolean(options.quiet);
        if (!item || !item.file_path) {
            if (!quiet) alert('Please wait for the download to finish before extracting.');
            return 'failed';
        }

        const fallbackStems = Array.isArray(item.selected_stems) && item.selected_stems.length
            ? item.selected_stems
            : ['vocals', 'drums', 'bass', 'other'];

        const payload = {
            video_id: item.video_id,
            audio_path: item.file_path,
            model_name: config.model_name || item.model_name || 'htdemucs',
            selected_stems: Array.isArray(config.selected_stems) && config.selected_stems.length ? config.selected_stems : fallbackStems,
            two_stem_mode: Boolean(config.two_stem_mode || (item.two_stem_mode && item.two_stem_mode !== 'false')),
            primary_stem: config.primary_stem || item.primary_stem || 'vocals',
            title: item.title || '',
            force_reextract: Boolean(item.force_reextract)
        };

        try {
            const res = await fetch('/api/extractions', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!res.ok || data.error) {
                throw new Error(data.error || ('Extraction failed with status ' + res.status));
            }

            const downloadId = item.download_id || item.id || '';
            const libraryItem = this.findLibraryItem(downloadId, item.video_id);

            if (data.in_progress && data.extraction_id === 'in_progress') {
                if (!quiet) alert(data.message || 'Extraction already running by another user. We will refresh when it completes.');
                if (libraryItem) {
                    this.updateStatusPill(libraryItem, 'queued', 'Queued', 'Waiting for existing extraction...');
                    this.updateProgressElements(libraryItem, 0, 'Waiting...');
                }
                if (!quiet) this.loadLibrary();
                return 'busy';
            }

            if (libraryItem) {
                this.updateStatusPill(libraryItem, 'queued', 'Queued', 'Preparing extraction…');
                this.updateProgressElements(libraryItem, 0, 'Queued');
                if (data.extraction_id) {
                    libraryItem.dataset.extractionId = data.extraction_id;
                }
            }

            if (data.existing) {
                if (quiet) return 'existing';
                alert(data.message || 'Stems already available. Added to your library.');
                await this.loadLibrary();
                return 'existing';
            }

            if (quiet) return 'queued';
            alert('Extraction started! This card will update as it processes.');
            await this.loadLibrary();
            return 'queued';
        } catch (error) {
            if (!quiet) alert('Extraction failed: ' + error.message);
            return 'failed';
        }
    }

    async openMixer(item) {
        this.showLoading('Loading stems…');
        try {
            // Use extraction_id (download_X format) if available, otherwise construct from download_id
            // For offline items, use offline_id
            const id = item.offline_id || item.extraction_id || (item.download_id ? `download_${item.download_id}` : null) || item.video_id;

            let data;

            // Check if we should use offline mode
            const isOfflineItem = item.offline_id || !navigator.onLine;

            if (isOfflineItem) {
                // Try to get data from offline storage first
                const offlineData = this.getOfflineSongData(id);
                if (offlineData) {
                    console.log('[Mixer] Using offline data for:', id);
                    data = offlineData;
                } else if (!navigator.onLine) {
                    throw new Error('This song is not available offline');
                }
            }

            // If not offline or no offline data, fetch from API
            if (!data) {
                const res = await fetch('/api/extractions/' + id);
                data = await res.json();
                if (data.error) throw new Error(data.error);
            }

            // Clean up previous mixer — keep AudioContext alive if jam session is active
            const isJamHost = this.jamClient && this.jamClient.isActive() && this.jamClient.getRole() === 'host';
            if (isJamHost) {
                // Light cleanup: stop playback and clear stems but keep AudioContext
                await this.lightMixerCleanup();
            } else {
                await this.cleanupMixer();
            }

            this.currentExtractionId = id;
            this.currentExtractionData = data;

            // Check if Skip Intro should be shown now that extraction data is available
            if (this._skipIntroPendingCheck) this._skipIntroPendingCheck();

            if (!this.audioContext) await this.initAudioContext();
            await this.loadMixerData(data, { showLoader: false, extractionId: id });
            await this.loadSongState();

            const nav = document.getElementById('mobileNavMixer');
            if (nav) nav.style.display = 'flex';
            this.navigateTo('mixer');

            // Save state after opening mixer
            this.saveState();

            // Jam session: broadcast track load and current tempo to guests
            this._jamBroadcastTrackLoad();
            this._jamBroadcastTempo(this.currentBPM, this.originalBPM, 1.0);
        } catch (error) {
            alert('Failed: ' + error.message);
        } finally {
            this.hideLoading();
        }
    }

    // Get offline song data for mixer
    getOfflineSongData(songId) {
        try {
            const offlineSongs = JSON.parse(localStorage.getItem('stemtube_offline_songs') || '{}');
            return offlineSongs[songId] || null;
        } catch (err) {
            console.warn('[Offline] Failed to get song data:', err);
            return null;
        }
    }

    async cleanupMixer() {
        if (this.cleanupRunning) {
            return this.cleanupRunning;
        }
        this.cleanupRunning = this.performMixerCleanup().finally(() => {
            this.cleanupRunning = null;
        });
        return this.cleanupRunning;
    }

    async performMixerCleanup() {
        console.log('[Cleanup] ========== Starting COMPLETE mixer cleanup ==========');
        // Save the outgoing song's settings while its stems still exist
        this.flushSongState();
        this._songStateReady = false;

        // Stop playback animation FIRST
        this.stopPlaybackAnimation();
        this.isPlaying = false;
        this.updatePlayPauseButtons();
        console.log('[Cleanup] Playback stopped');

        // Release the engine's stems (stops sources, drops buffers, resets loop).
        // The AudioContext is kept alive — closing and recreating it on iOS causes
        // the new context to be permanently suspended (created outside user gesture).
        const stemNames = Object.keys(this.stems);
        console.log('[Cleanup] Cleaning up', stemNames.length, 'stems:', stemNames);
        if (window.MobilePOC) MobilePOC.unload();
        this.masterAudioBuffer = null;
        this.masterAudioSource = null;
        console.log('[Cleanup] All stems cleared (AudioContext preserved, state:', this.audioContext?.state || 'null', ')');

        // Reset playback state
        this.currentTime = 0;
        this.duration = 0;
        this.startTime = 0;

        // Clear chords and lyrics
        this.chords = [];
        this.lyrics = [];
        this.playheadIndicator = null;

        // Clear track controls UI
        const tracksContainer = document.getElementById('mobileTracksContainer');
        if (tracksContainer) {
            tracksContainer.innerHTML = '';
        }

        // Clear waveform
        const waveformCanvas = document.getElementById('mobileWaveformCanvas');
        if (waveformCanvas) {
            const ctx = waveformCanvas.getContext('2d');
            if (ctx) {
                ctx.clearRect(0, 0, waveformCanvas.width, waveformCanvas.height);
            }
        }
        const timeline = document.getElementById('mobileWaveformTimeline');
        if (timeline) timeline.innerHTML = '';

        this.currentChordSymbol = null;
        if (this.chordDiagramEl) {
            this.setChordDiagramMessage(DEFAULT_CHORD_MESSAGE);
        }
        // reset mixer metadata to avoid stale reloads
        this._songStateReady = false;
        this._songState = null;
        this.currentExtractionId = null;
        this.currentExtractionVideoId = null;
        this.currentExtractionData = null;
        this.currentExtractionItem = null;
        this.currentPitchShift = 0;
        this.originalBPM = 120;
        this.currentBPM = 120;
        this.originalKey = 'C major';
        this.saveState();

        console.log('[Cleanup] ========== COMPLETE mixer cleanup finished ==========');
    }

    /**
     * Light cleanup for jam sessions: stops playback and disconnects stems,
     * but keeps AudioContext alive so new stems can load without user gesture.
     */
    async lightMixerCleanup() {
        console.log('[Cleanup] Light cleanup (preserving AudioContext)');
        // Save the outgoing song's settings while its stems still exist
        this.flushSongState();
        this._songStateReady = false;

        // Stop playback
        this.stopPlaybackAnimation();
        this.isPlaying = false;
        this.updatePlayPauseButtons();

        // Release the engine's stems (AudioContext preserved)
        if (window.MobilePOC) MobilePOC.unload();
        this.masterAudioBuffer = null;
        this.masterAudioSource = null;

        // Reset playback state
        this.currentTime = 0;
        this.startTime = 0;

        // Clear UI but keep AudioContext
        const tracksContainer = document.getElementById('mobileTracksContainer');
        if (tracksContainer) tracksContainer.innerHTML = '';

        const waveformCanvas = document.getElementById('mobileWaveformCanvas');
        if (waveformCanvas) {
            const ctx = waveformCanvas.getContext('2d');
            if (ctx) ctx.clearRect(0, 0, waveformCanvas.width, waveformCanvas.height);
        }

        console.log('[Cleanup] Light cleanup done — AudioContext preserved');
    }

    async loadMixerData(data, options = {}) {
        const showLoader = options.showLoader !== false;
        const cacheKey = options.extractionId || this.currentExtractionId;
        if (showLoader) this.showLoading('Loading stems…');
        try {
            console.log('[LoadMixer] Starting with data:', data);
            document.getElementById('mobileMixerTitle').textContent = data.title || 'Unknown';

            if (data.detected_bpm) {
                this.originalBPM = data.detected_bpm;
                this.currentBPM = data.detected_bpm;
                console.log('[LoadMixer] BPM set to:', this.originalBPM);
            }
            this.syncTempoValueBPM(this.currentBPM);

            if (data.detected_key) {
                this.originalKey = data.detected_key;
                console.log('[LoadMixer] Key set to:', this.originalKey);
            }
            this.syncKeyDisplay();

        const stemsPaths = typeof data.stems_paths === 'string' ? JSON.parse(data.stems_paths) : data.stems_paths;
        console.log('[LoadMixer] Stems paths:', stemsPaths);

        if (!stemsPaths) {
            console.error('[LoadMixer] No stems paths found!');
            throw new Error('No stems');
        }

        if (typeof MobilePOC === 'undefined') throw new Error('Audio engine bridge (MobilePOC) not loaded');
        if (!this.audioContext) await this.initAudioContext();

        // Drop the previous song's stems from the engine (this.stems mirrors it)
        MobilePOC.unload();
        const container = document.getElementById('mobileTracksContainer');
        if (container) {
            container.innerHTML = '';
            console.log('[LoadMixer] Cleared tracks container');
        } else {
            console.error('[LoadMixer] Tracks container not found!');
        }

        console.log('[LoadMixer] Requested stems:', Object.keys(stemsPaths));

        // POC engine: server prepares the per-user cache (stems + sample-locked
        // metronome WAVs), then the bridge loads every stem incl. 'metronome'.
        const loadStart = performance.now();
        const jobId = options.extractionId || this.currentExtractionId;
        const meta = await MobilePOC.loadAll(jobId, (stage, pct) => {
            const label = `Loading stems… ${stage ? stage + ' ' : ''}${Math.round(pct || 0)}%`;
            if (showLoader) this.showLoading(label);
            else console.log('[LoadMixer]', label);
        });
        this.pocMeta = meta;
        this._adoptPocBase(meta);
        if (MobilePOC.measureOutputLatency) MobilePOC.measureOutputLatency();
        console.log(`[LoadMixer] All stems loaded in ${(performance.now() - loadStart).toFixed(0)}ms`);

        // this.stems === MobilePOC.stems (engine map, POC order: metronome, drums, bass, ...)
        const loadedStems = Object.keys(this.stems);
        console.log('[LoadMixer] Loaded stems:', loadedStems);
        loadedStems.forEach(name => this.createTrackControl(name));

        this.duration = MobilePOC.duration;
        if (!(this.duration > 0)) {
            const durations = Object.values(this.stems).map(s => s.buffer ? s.buffer.duration : 0).filter(d => d > 0);
            if (durations.length) this.duration = Math.max(...durations);
        }
        if (this.duration > 0) {
            console.log('[LoadMixer] Duration set to:', this.duration);
        } else {
            console.error('[LoadMixer] No valid durations found!');
        }

        // The engine keeps its tempo/pitch across songs: align it with the
        // mobile state for THIS song (BPM just set from data, current pitch).
        this.applyTempoPitchTargets(this.calculateTempoPitchTargets());

        // The prepared meta already carries server-side peaks for the mix, so skip
        // downloading and decoding the whole original track (~9 MB) just to draw one
        // waveform. Older prepared songs have no "mix" peaks → keep the old path.
        if (!(this.pocMeta && this.pocMeta.waveforms && this.pocMeta.waveforms.mix)) {
            await this.ensureMasterAudioBuffer(data);
        }

        // Render waveform and re-render on resize/orientation change
        console.log('[LoadMixer] Rendering waveform...');
        this.renderWaveform();
        if (!this._waveformResizeHandler) {
            this._waveformResizeHandler = () => { if ((this.pocMeta && this.pocMeta.waveforms && this.pocMeta.waveforms.mix) || this.masterAudioBuffer || Object.values(this.stems).some(s => s.buffer)) this.renderWaveform(); };
            window.addEventListener('resize', this._waveformResizeHandler);
        }

        if (typeof data.beat_offset === 'number') {
            this.beatOffset = data.beat_offset;
        } else {
            this.beatOffset = 0;
        }
        this.beatsPerBar = data.beats_per_bar || data.time_signature?.beats || 4;
        this.chordBPM = this.currentBPM || this.originalBPM || 120;

        const chordPayload = data.chords_data ?? data.chords ?? null;
        this.currentExtractionVideoId = data.video_id || this.currentExtractionVideoId || null;
        let parsedChords = null;
        if (chordPayload) {
            try {
                parsedChords = typeof chordPayload === 'string' ? JSON.parse(chordPayload) : chordPayload;
            } catch (err) {
                console.warn('[LoadMixer] Failed to parse chords payload:', err);
            }
            if (parsedChords && !Array.isArray(parsedChords) && Array.isArray(parsedChords.chords)) {
                parsedChords = parsedChords.chords;
            }
        }

        this.setupChordDetailToggle();
        if (Array.isArray(parsedChords)) {
            this.setChordList(parsedChords);
            if (cacheKey) this.setChordCache(cacheKey, parsedChords);
            console.log('[LoadMixer] Loaded', this.chords.length, 'chords');
            this.preloadChordDiagrams();
            this.displayChords();
            this.initGridView2Popup();
        } else if (cacheKey && this.chordDataCache.has(cacheKey)) {
            this.setChordList(this.cloneChordArray(this.chordDataCache.get(cacheKey)));
            console.log('[LoadMixer] Loaded chords from cache:', this.chords.length);
            this.preloadChordDiagrams();
            this.displayChords();
            this.initGridView2Popup();
        } else {
            this.chords = [];
            console.log('[LoadMixer] No chords data');
            this.displayChords();
            this.initGridView2Popup();
        }

        // Backend can return either 'lyrics' or 'lyrics_data'
        const lyricsData = data.lyrics || data.lyrics_data;

        if (lyricsData) {
            this.lyrics = typeof lyricsData === 'string' ? JSON.parse(lyricsData) : lyricsData;
            console.log('[LoadMixer] Loaded', this.lyrics.length, 'lyrics');
            this.displayLyrics();
        } else {
            this.lyrics = [];
            console.log('[LoadMixer] No lyrics data');
        }

            this.updateTimeDisplay();

            // Metronome: now a server-rendered stem ('metronome') played by the
            // engine — no client-side JamMetronome to initialise.
            this.initMetronome(data);

            // Load existing recordings from server
            if (this.recordingEngine && this.currentExtractionId) {
                this.recordingEngine.clearTracks();
                this.recordingEngine.loadFromServer(this.currentExtractionId);
            }

            console.log('[LoadMixer] Complete!');
        } finally {
            if (showLoader) this.hideLoading();
        }
    }

    initMetronome(data) {
        // The metronome is now a server-rendered stem ('metronome', served by
        // /poc-mixer/audio) played by the POC engine like any other stem, and the
        // count-in is the baked WAV handled by poc/precount.js. There is no
        // client-side JamMetronome any more; the method is kept for callers.
        this.metronome = null;
    }

    // loadStem()/createAudioNodesForStem() were the inline engine's per-stem
    // fetch/decode/graph builders. Loading is now MobilePOC.loadAll() (see
    // loadMixerData) and the graph is built by the engine at play time.

    createTrackControl(name) {
        const container = document.getElementById('mobileTracksContainer');
        if (!container) return;
        
        const div = document.createElement('div');
        div.className = 'mobile-track';
        div.innerHTML = '<div class="mobile-track-header"><span class="mobile-track-name">' + name + '</span><div class="mobile-track-buttons"><button class="mobile-track-btn mute-btn" data-track="' + name + '">MUTE</button><button class="mobile-track-btn solo-btn" data-track="' + name + '">SOLO</button></div></div><div class="mobile-track-controls"><div class="mobile-track-control"><span class="mobile-track-label">Volume</span><input type="range" class="mobile-track-slider volume-slider" data-track="' + name + '" min="0" max="100" value="75"><span class="mobile-track-value">100%</span></div><div class="mobile-track-control"><span class="mobile-track-label">Pan</span><input type="range" class="mobile-track-slider pan-slider" data-track="' + name + '" min="-100" max="100" value="0"><span class="mobile-track-value">0</span></div></div>';

        div.querySelector('.volume-slider').addEventListener('input', e => {
            const v = parseInt(e.target.value);
            const gain = sliderToGain(v);
            e.target.nextElementSibling.textContent = Math.round(gain * 100) + '%';
            this.setVolume(name, gain);
        });
        
        div.querySelector('.pan-slider').addEventListener('input', e => {
            const p = parseInt(e.target.value);
            e.target.nextElementSibling.textContent = p;
            this.setPan(name, p / 100);
        });
        div.querySelectorAll('.mobile-track-slider').forEach(el => {
            el.addEventListener('change', () => this.scheduleSongStateSave());
        });
        
        // Reflect the engine's real state instead of blind-toggling the class: the
        // metronome starts muted, so a blind toggle would light the button up while
        // actually UNmuting the track.
        const muteBtn = div.querySelector('.mute-btn');
        const syncMute = () => {
            const s = this.stems[name];
            muteBtn.classList.toggle('active', !!(s && s.muted));
        };
        syncMute();
        muteBtn.addEventListener('click', () => {
            this.toggleMute(name);
            syncMute();
            this.scheduleSongStateSave();
        });
        
        div.querySelector('.solo-btn').addEventListener('click', () => {
            this.toggleSolo(name);
            this.updateSoloButtons();
            this.scheduleSongStateSave();
        });
        
        container.appendChild(div);
    }

    setupMixerControls() {
        this.setupMasterVolume();
        // Setup play/stop buttons for all three tabs (Mix, Chords, Lyrics)
        const playBtnIds = ['mobilePlayBtn', 'mobilePlayBtnChords', 'mobilePlayBtnLyrics'];
        const stopBtnIds = ['mobileStopBtn', 'mobileStopBtnChords', 'mobileStopBtnLyrics'];

        playBtnIds.forEach(id => {
            const btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', () => this.togglePlayback());
        });

        stopBtnIds.forEach(id => {
            const btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', () => this.stop());
        });

        // Skip Intro button
        this._initMobileSkipIntro();

        // Seek bar (interactive scrubbing)
        const seekBar = document.getElementById('mobileSeekBar');
        if (seekBar) {
            seekBar.addEventListener('touchstart', e => this.handleSeekTouch(e));
            seekBar.addEventListener('touchmove', e => this.handleSeekTouch(e));
            seekBar.addEventListener('click', e => this.handleSeekClick(e));
        }

        // Setup neumorphic tempo/pitch popups (replaces all tempo/pitch sliders)
        this.setupNeumorphicDialControls();

        // Lyrics regeneration (LRCLIB + Whisper alignment)
        const regenerateLyrics = document.getElementById('mobileRegenerateLyrics');
        if (regenerateLyrics) regenerateLyrics.addEventListener('click', () => this.regenerateLyrics());

        // Fullscreen Lyrics popup
        const fullscreenLyricsBtn = document.getElementById('mobileFullScreenLyrics');
        if (fullscreenLyricsBtn) fullscreenLyricsBtn.addEventListener('click', () => this.openFullscreenLyrics());

        const closeFullscreenLyricsBtn = document.getElementById('fullscreen-lyrics-popup-close');
        if (closeFullscreenLyricsBtn) closeFullscreenLyricsBtn.addEventListener('click', () => this.closeFullscreenLyrics());

        // Close fullscreen lyrics popup on overlay click
        const fullscreenLyricsPopup = document.getElementById('fullscreen-lyrics-popup');
        if (fullscreenLyricsPopup) {
            fullscreenLyricsPopup.addEventListener('click', (e) => {
                if (e.target === fullscreenLyricsPopup) this.closeFullscreenLyrics();
            });
        }

        // Fullscreen lyrics size slider
        const fullscreenSizeSlider = document.getElementById('fullscreenLyricsSizeSlider');
        if (fullscreenSizeSlider) {
            fullscreenSizeSlider.addEventListener('input', (e) => this.applyFullscreenLyricsScale(parseFloat(e.target.value)));
        }

        // Setup fullscreen lyrics controls
        this.initFullscreenLyricsControls();

        // Setup grid view 2 controls
        this.initGridView2Controls();

        const regenerateChordsBtn = document.getElementById('mobileRegenerateChords');
        if (regenerateChordsBtn) regenerateChordsBtn.addEventListener('click', () => this.regenerateChords());
        const chartPdfBtn = document.getElementById('mobileChordChartPdfBtn');
        if (chartPdfBtn) chartPdfBtn.addEventListener('click', () => {
            const id = this.currentExtractionId || (this.currentExtractionData && this.currentExtractionData.extraction_id);
            if (!id) { this.showToast && this.showToast('Load a track first'); return; }
            const url = `/api/extractions/${encodeURIComponent(id)}/chart.pdf?detail=${this.getChordDetail()}&transpose=${Math.round(this.currentPitchShift || 0)}`;
            window.open(url, '_blank', 'noopener');
        });

        // Ensure initial button state matches playback flag
        this.updatePlayPauseButtons();
    }

    _initMobileSkipIntro() {
        const btns = document.querySelectorAll('.mobile-skip-intro');
        if (!btns.length) return;

        this._skipIntroBtns = btns;
        this._musicStartTime = 0;

        // Called when extraction data changes — show/hide all skip intro buttons
        this._skipIntroPendingCheck = () => {
            const musicStart = parseFloat(this.currentExtractionData?.music_start_time || 0);
            console.log(`[SkipIntro] Checking music_start_time=${musicStart}, data keys:`, Object.keys(this.currentExtractionData || {}));
            if (musicStart >= 3.0) {
                this._musicStartTime = musicStart;
                this._skipIntroBtns.forEach(b => {
                    b.style.display = '';
                    b.title = `Skip to ${this.formatTime(musicStart)}`;
                });
            } else {
                this._musicStartTime = 0;
                this._skipIntroBtns.forEach(b => b.style.display = 'none');
            }
        };

        // Direct engine seek without pause/play cycle — synchronous inside the
        // gesture (MobilePOC.seek is sync; the engine keeps playing if it was).
        // Avoids iOS AudioContext suspension issue from async play() outside gesture
        btns.forEach(btn => {
            btn.addEventListener('click', () => {
                if (!this._musicStartTime) return;
                const target = this._musicStartTime;
                console.log(`[SkipIntro] Seeking to ${target.toFixed(2)}s`);

                if (this.recordingEngine) this.recordingEngine.stopAllTracks();
                if (window.MobilePOC) MobilePOC.seek(target);
                this.setPlaybackPosition(target);
                if (this.isPlaying && this.recordingEngine) this.recordingEngine.playAllTracks(target);

                this.updateTimeDisplay();
                this.updateProgressBar();
                this.showToast(`Skipped to ${this.formatTime(target)}`);
            });
        });
    }

    setupNeumorphicDialControls() {
        // Tempo trigger button and popup
        const tempoTrigger = document.getElementById('mobileTempoTrigger');
        const tempoPopup = document.getElementById('mobileTempoPopup');
        const tempoPopupClose = document.getElementById('tempoPopupClose');
        const tempoDialElement = document.getElementById('tempoDialControl');
        const tempoResetBtn = document.getElementById('tempoResetBtn');

        // Pitch trigger button and popup
        const pitchTrigger = document.getElementById('mobilePitchTrigger');
        const pitchPopup = document.getElementById('mobilePitchPopup');
        const pitchPopupClose = document.getElementById('pitchPopupClose');
        const pitchDialElement = document.getElementById('pitchDialControl');
        const pitchResetBtn = document.getElementById('pitchResetBtn');

        // Initialize Tempo dial (BPM mode)
        if (tempoDialElement) {
            this.tempoDial = new NeumorphicDial(tempoDialElement, {
                formatValue: (v) => Math.round(v) + ' BPM',
                onChange: (bpm) => {
                    const ratio = bpm / this.originalBPM;
                    this.syncTempoValueBPM(bpm);
                    this.setTempo(ratio);
                },
                onChangeEnd: () => this.saveState()
            });
        }

        // Initialize Pitch dial
        if (pitchDialElement) {
            this.pitchDial = new NeumorphicDial(pitchDialElement, {
                formatValue: (v) => (v >= 0 ? '+' : '') + Math.round(v),
                onChange: (value) => {
                    const rounded = Math.round(value);
                    this.syncPitchValue(rounded);
                    this.setPitch(rounded);
                },
                onChangeEnd: () => this.saveState()
            });
        }

        // Tempo popup open from ANY trigger button with .tempo-popup-trigger class
        document.querySelectorAll('.tempo-popup-trigger').forEach(trigger => {
            trigger.addEventListener('click', () => {
                // Update dial value to current BPM before opening
                if (this.tempoDial) {
                    this.tempoDial.setValue(this.currentBPM || 120);
                }
                tempoPopup.classList.add('active');
                tempoPopup.setAttribute('aria-hidden', 'false');
            });
        });

        // Tempo popup close
        if (tempoPopupClose && tempoPopup) {
            tempoPopupClose.addEventListener('click', () => {
                tempoPopup.classList.remove('active');
                tempoPopup.setAttribute('aria-hidden', 'true');
            });
        }
        if (tempoPopup) {
            tempoPopup.addEventListener('click', (e) => {
                if (e.target === tempoPopup) {
                    tempoPopup.classList.remove('active');
                    tempoPopup.setAttribute('aria-hidden', 'true');
                }
            });
        }

        // Pitch popup open from ANY trigger button with .pitch-popup-trigger class
        document.querySelectorAll('.pitch-popup-trigger').forEach(trigger => {
            trigger.addEventListener('click', () => {
                // Update dial value to current pitch before opening
                if (this.pitchDial) {
                    this.pitchDial.setValue(this.currentPitchShift || 0);
                }
                pitchPopup.classList.add('active');
                pitchPopup.setAttribute('aria-hidden', 'false');
            });
        });

        // Pitch popup close
        if (pitchPopupClose && pitchPopup) {
            pitchPopupClose.addEventListener('click', () => {
                pitchPopup.classList.remove('active');
                pitchPopup.setAttribute('aria-hidden', 'true');
            });
        }
        if (pitchPopup) {
            pitchPopup.addEventListener('click', (e) => {
                if (e.target === pitchPopup) {
                    pitchPopup.classList.remove('active');
                    pitchPopup.setAttribute('aria-hidden', 'true');
                }
            });
        }

        // Reset buttons
        if (tempoResetBtn) {
            tempoResetBtn.addEventListener('click', () => {
                const defaultBPM = this.originalBPM || 120;
                if (this.tempoDial) this.tempoDial.setValue(defaultBPM);
                this.syncTempoValueBPM(defaultBPM);
                this.setTempo(1.0);
                this.saveState();
            });
        }
        if (pitchResetBtn) {
            pitchResetBtn.addEventListener('click', () => {
                const defaultPitch = 0;
                if (this.pitchDial) this.pitchDial.setValue(defaultPitch);
                this.syncPitchValue(defaultPitch);
                this.setPitch(defaultPitch);
                this.saveState();
            });
        }
    }

    syncTempoValueBPM(bpm) {
        // Synchronize tempo BPM value across all displays
        const roundedBPM = Math.round(bpm);

        // Update all elements with .tempo-bpm-display class
        document.querySelectorAll('.tempo-bpm-display').forEach(el => {
            el.textContent = roundedBPM + ' BPM';
        });

        // Update neumorphic dial
        if (this.tempoDial) this.tempoDial.setValue(roundedBPM);

        // Update dial value display
        const tempoDialValue = document.getElementById('tempoDialValue');
        if (tempoDialValue) tempoDialValue.textContent = roundedBPM + ' BPM';

        // Update popup BPM sliders (fullscreen lyrics, gridview2) - legacy support
        document.querySelectorAll('.popup-tempo-bpm-sync').forEach(slider => {
            slider.value = roundedBPM;
        });
        document.querySelectorAll('.popup-tempo-bpm-value-sync').forEach(el => {
            el.textContent = roundedBPM + ' BPM';
        });
    }

    // Legacy function for ratio-based sync (kept for backward compatibility)
    syncTempoValue(ratio) {
        const bpm = Math.round(this.originalBPM * ratio);
        this.syncTempoValueBPM(bpm);
    }

    syncPitchValue(value) {
        // Synchronize pitch/key across all displays
        const rounded = Math.round(value);

        // Update dial position
        if (this.pitchDial) this.pitchDial.setValue(rounded);

        // Update key display (tonality) - syncKeyDisplay updates all .key-display elements
        this.syncKeyDisplay();
    }

    syncKeyDisplay() {
        // Synchronize key/tonality display across all displays
        // Format: "G major" -> "G" or "A minor" -> "Am"
        if (!this.originalKey) {
            document.querySelectorAll('.key-display').forEach(el => {
                el.textContent = 'C';
            });
            return;
        }

        const parts = this.originalKey.split(' ');
        const root = parts[0] || 'C';
        const mode = parts[1] || 'major';

        // Convert to chord format for transposition (e.g., "Am" for minor)
        const chordFormat = mode === 'minor' ? root + 'm' : root;
        const transposed = this.transposeChord(chordFormat, this.currentPitchShift);

        document.querySelectorAll('.key-display').forEach(el => {
            el.textContent = transposed;
        });
    }

    togglePlayback() {
        this.isPlaying ? this.pause() : this.play();
    }

    updatePlayPauseButtons() {
        const iconClass = this.isPlaying ? 'fa-pause' : 'fa-play';
        const playBtnIds = ['mobilePlayBtn', 'mobilePlayBtnChords', 'mobilePlayBtnLyrics', 'gridview2PlayBtn', 'fullscreenLyricsPlayBtn'];
        playBtnIds.forEach(id => {
            const btn = document.getElementById(id);
            if (btn) {
                btn.innerHTML = `<i class="fas ${iconClass}"></i>`;
            }
        });
    }

    async requestWakeLock() {
        if (!this.wakeLockSupported || this.wakeLockRequestPending) return false;

        this.wakeLockRequestPending = true;
        try {
            this.wakeLock = await navigator.wakeLock.request('screen');
            this.wakeLock.addEventListener('release', () => {
                this.wakeLock = null;
                if (this.isPlaying && typeof document !== 'undefined' && document.visibilityState === 'visible') {
                    this.requestWakeLock().catch(err => {
                        console.warn('[WakeLock] Failed to re-acquire after release:', err);
                    });
                }
            });

            if (!this.wakeLockVisibilityHandler && typeof document !== 'undefined') {
                this.wakeLockVisibilityHandler = async () => {
                    if (document.visibilityState === 'visible' && this.isPlaying) {
                        await this.requestWakeLock();
                    }
                };
                document.addEventListener('visibilitychange', this.wakeLockVisibilityHandler);
            }

            console.log('[WakeLock] Screen wake lock acquired');
            return true;
        } catch (error) {
            console.warn('[WakeLock] Failed to acquire screen wake lock:', error);
            this.wakeLock = null;
            return false;
        } finally {
            this.wakeLockRequestPending = false;
        }
    }

    releaseWakeLock() {
        if (this.wakeLockVisibilityHandler && typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this.wakeLockVisibilityHandler);
            this.wakeLockVisibilityHandler = null;
        }

        if (this.wakeLock) {
            const lock = this.wakeLock;
            this.wakeLock = null;
            lock.release().catch(() => {});
        }
    }

    async play() {
        if (this.isPlaying || this._playPending) return;

        if (typeof MobilePOC === 'undefined') {
            console.error('[Play] MobilePOC bridge not loaded');
            return;
        }

        // Ensure audio context is ready (critical for mobile)
        if (!this.audioContext) {
            console.error('[Play] AudioContext not initialized');
            return;
        }

        console.log('[Play] Starting playback, AudioContext state:', this.audioContext.state);

        // Resume audio context if suspended (required for mobile autoplay policy)
        if (this.audioContext.state === 'suspended') {
            try {
                await this.audioContext.resume();
                console.log('[Play] AudioContext resumed');
            } catch (error) {
                console.error('[Play] Failed to resume AudioContext:', error);
                return;
            }
        }

        // Check if we have stems loaded
        const stemCount = Object.keys(this.stems).length;
        if (stemCount === 0) {
            console.error('[Play] No stems loaded');
            alert('No audio loaded. Please wait for stems to load.');
            return;
        }

        // Guard against a second tap while a count-in is being prepared
        // (playWithPrecount may await a server-side bake before starting).
        this._playPending = true;
        try {
            const startPos = Math.max(0, Math.min(this.currentTime || 0, this.duration || Infinity));

            // Count-in = the baked precount WAV (poc/precount.js), sample-locked to
            // the metronome stem and played by the same engine. Only used when
            // starting from the top (at/near PreCount's Start marker); elsewhere
            // playback simply starts at the current position.
            const precountBeats = MobilePOC.precountBeats || 0;
            const pcStart = (window.PreCount && typeof PreCount.startTime === 'number') ? PreCount.startTime : 0;
            let usedPrecount = false;
            if (precountBeats > 0 && startPos <= pcStart + 0.05) {
                console.log(`[Play] Count-in: ${precountBeats} beats (baked metronome WAV)`);
                await MobilePOC.playWithPrecount();
                usedPrecount = MobilePOC.playing;
                if (!usedPrecount) MobilePOC.startAll(startPos);   // no count-in available → plain start
            } else {
                MobilePOC.startAll(startPos);
            }
            this._precountBeatsUsed = usedPrecount ? precountBeats : 0;

            // Same post-start orchestration as a plain start
            this._startPlaybackInternal();
        } finally {
            this._playPending = false;
        }
    }

    /**
     * Post-start orchestration shared by play() and the jam guest path.
     * Starts the engine at the current position if a caller has not already
     * done so (count-in / jam precount), then wires UI, recording engine,
     * wake lock and jam broadcast.
     */
    _startPlaybackInternal() {
        console.log('[Play] Starting', Object.keys(this.stems).length, 'stems');

        // Audio core
        if (window.MobilePOC && !MobilePOC.playing) {
            MobilePOC.startAll(Math.max(0, Math.min(this.currentTime || 0, this.duration || Infinity)));
        }

        // Mirror the engine position. It can be NEGATIVE during a count-in
        // lead-in (the song has not reached 0 yet): display max(0, pos), but
        // hand the raw value to the recording tracks so they are delayed alike.
        const enginePos = window.MobilePOC ? MobilePOC.pos() : (this.currentTime || 0);
        this.playbackPosition = this.currentTime = Math.max(0, enginePos);
        this.lastAudioTime = this.audioContext ? this.audioContext.currentTime : null;

        if (this.recordingEngine) {
            this.recordingEngine.playAllTracks(enginePos);
            // Resume paused recording when playback resumes
            if (this.recordingEngine.isPaused) {
                this.recordingEngine.resumeRecording();
            }
        }

        this.isPlaying = true;
        this.updatePlayPauseButtons();
        this.syncPopupControlsState();

        this.startPlaybackAnimation();

        // Initial scroll to current lyric position on playback start
        if (this.activeLyricIndex >= 0) {
            this.scrollLyricsToIndex(this.activeLyricIndex, true);
        }
        // Also scroll fullscreen popup if open
        if (this.fullscreenLyricsOpen && this.activeLyricIndex >= 0) {
            this.scrollToFullscreenLyric(this.activeLyricIndex, true);
        }

        if (this.wakeLockSupported) {
            this.requestWakeLock().catch(error => {
                console.warn('[WakeLock] Unable to keep screen awake:', error);
            });
        }

        // Jam session: broadcast play command. With a count-in, tell guests how
        // many beats were used AND the wall-clock lead-in (seconds before song
        // time 0 is reached) so they can delay their own start identically.
        const extra = {};
        if (this._precountBeatsUsed > 0) {
            extra.precount_beats = this._precountBeatsUsed;
            const syncRatio = (window.MobilePOC && MobilePOC.engine && MobilePOC.engine.syncRatio) || 1;
            extra.precount_seconds = enginePos < 0 ? (-enginePos) / syncRatio : 0;
        }
        this._jamBroadcastPlayback('play', Math.max(0, enginePos), extra);
        this._jamStartSyncHeartbeat();
    }

    pause() {
        if (!this.isPlaying) {
            this.updatePlayPauseButtons();
            return;
        }

        // Freeze the position from the engine before stopping it
        this.updatePlaybackClock();

        // Audio core: pause the engine (position kept)
        if (window.MobilePOC) MobilePOC.stopAll();

        if (this.recordingEngine) {
            this.recordingEngine.stopAllTracks();
            // Pause active recording when playback is paused
            if (this.recordingEngine.isRecording && !this.recordingEngine.isPaused) {
                this.recordingEngine.pauseRecording();
            }
        }

        this.isPlaying = false;
        this.updatePlayPauseButtons();
        this.syncPopupControlsState();

        this.stopPlaybackAnimation();
        this.releaseWakeLock();

        // Jam session: broadcast pause command
        this._jamBroadcastPlayback('pause', this.currentTime || 0);
        this._jamStopSyncHeartbeat();

        // Save state when pausing
        this.saveState();
    }

    async stop() {
        // Stop active recording first (finalize and save)
        if (this.recordingEngine && this.recordingEngine.isRecording) {
            await this.recordingEngine.stop();
        }
        this.pause();
        // Rewind the engine to the top (plain seek: no restart, no count-in re-trigger)
        if (window.MobilePOC) MobilePOC.seek(0);
        this.setPlaybackPosition(0);
        this.updateTimeDisplay();
        this.updateProgressBar();
        // Jam session: broadcast stop command
        this._jamBroadcastPlayback('stop', 0);
        this._jamStopSyncHeartbeat();
        // Save state when stopping
        this.saveState();
    }

    seek(time) {
        const newTime = Math.max(0, Math.min(time, this.duration));
        this._engineSeek(newTime);

        // Jam session: broadcast seek command
        this._jamBroadcastPlayback('seek', newTime);

        // Save state after seeking
        this.saveState();
    }

    seekToPosition(time) {
        // Seek without broadcasting — used by jam guests receiving commands
        const newTime = Math.max(0, Math.min(time, this.duration || Infinity));
        this._engineSeek(newTime);
    }

    /**
     * Audio core of seek()/seekToPosition(): the engine keeps playing if it was
     * (no stop/restart, so no count-in re-trigger); the recording tracks are
     * re-aligned to the new position when playing.
     */
    _engineSeek(newTime) {
        if (window.MobilePOC) MobilePOC.seek(newTime);
        this.setPlaybackPosition(newTime);
        this.updateTimeDisplay();
        this.updateProgressBar();
        if (this.isPlaying && this.recordingEngine) {
            this.recordingEngine.stopAllTracks();
            this.recordingEngine.playAllTracks(newTime);
        }
    }

    handleSeekTouch(e) {
        e.preventDefault();
        if (this.duration <= 0) return;

        const touch = e.touches[0];
        const bar = document.getElementById('mobileSeekBar');
        const rect = bar.getBoundingClientRect();
        const x = touch.clientX - rect.left;
        const percent = Math.max(0, Math.min(1, x / rect.width));
        this.seek(percent * this.duration);
    }

    handleSeekClick(e) {
        e.preventDefault();
        if (this.duration <= 0) return;

        const bar = document.getElementById('mobileSeekBar');
        const rect = bar.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const percent = Math.max(0, Math.min(1, x / rect.width));
        this.seek(percent * this.duration);
    }

    startPlaybackAnimation() {
        this.stopPlaybackAnimation();
        this.lastStateSave = Date.now();  // Track last save time

        const animate = () => {
            if (this.isPlaying) {
                // The mobile flag mirrors the engine: if the engine stopped
                // underneath us (unload, external stop), treat it as a pause.
                if (window.MobilePOC && !MobilePOC.playing) {
                    this.pause();
                    return;
                }
                this.updatePlaybackClock();
                if (this.currentTime >= this.duration) {
                    this.stop();
                    return;
                }
                this.updateTimeDisplay();
                this.updateProgressBar();
                this.syncChordPlayhead();
                this.updateActiveLyric();

                // Save state every 5 seconds during playback
                const now = Date.now();
                if (now - this.lastStateSave > 5000) {
                    this.saveState();
                    this.lastStateSave = now;
                }

                this.animationFrameId = requestAnimationFrame(animate);
            }
        };
        this.animationFrameId = requestAnimationFrame(animate);
    }

    updatePlaybackClock() {
        if (!this.audioContext) return this.currentTime;

        if (this.isPlaying && window.MobilePOC) {
            // Drift-free, tempo-aware engine position (anchor-based). It is
            // negative during a count-in lead-in: display max(0, pos).
            let pos = MobilePOC.pos();
            if (!(pos >= 0)) pos = 0;   // also guards NaN
            const maxDuration = (typeof this.duration === 'number' && this.duration > 0) ? this.duration : null;
            if (maxDuration !== null) pos = Math.min(pos, maxDuration);
            this.playbackPosition = this.currentTime = pos;
        }

        this.lastAudioTime = this.audioContext.currentTime;
        return this.currentTime;
    }

    // Plain state setter (currentTime / playbackPosition / lastAudioTime). It
    // does NOT move the engine: callers that need an audio seek call
    // MobilePOC.seek() explicitly (see _engineSeek / skip-intro).
    setPlaybackPosition(position) {
        const maxDuration = (typeof this.duration === 'number' && this.duration > 0) ? this.duration : null;
        const clamped = maxDuration !== null ? Math.min(position, maxDuration) : position;
        this.playbackPosition = Math.max(0, clamped);
        this.currentTime = this.playbackPosition;
        this.lastAudioTime = this.audioContext ? this.audioContext.currentTime : null;
    }

    stopPlaybackAnimation() {
        if (this.animationFrameId) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = null;
        }
    }

    async ensureMasterAudioBuffer(data) {
        const sourcePath = data?.audio_path || data?.file_path;
        if (!sourcePath) {
            this.masterAudioBuffer = null;
            this.masterAudioSource = null;
            return;
        }
        if (this.masterAudioBuffer && this.masterAudioSource === sourcePath) {
            return;
        }
        await this.loadMasterAudio(sourcePath);
    }

    async loadMasterAudio(filePath) {
        try {
            if (this.masterAudioCache.has(filePath)) {
                console.log('[MasterAudio] Using cached buffer for', filePath);
                this.masterAudioBuffer = this.masterAudioCache.get(filePath);
                this.masterAudioSource = filePath;
                return;
            }

            console.log('[MasterAudio] Loading original audio from', filePath);
            const url = '/api/download-file?file_path=' + encodeURIComponent(filePath);
            const res = await fetch(url);
            if (!res.ok) {
                throw new Error('HTTP ' + res.status);
            }
            const arrayBuffer = await res.arrayBuffer();
            const audioBuffer = await this.audioContext.decodeAudioData(arrayBuffer);
            this.masterAudioBuffer = audioBuffer;
            this.masterAudioSource = filePath;
            this.storeInCache(this.masterAudioCache, filePath, audioBuffer, this.masterAudioCacheLimit);
            console.log('[MasterAudio] Loaded master audio. Duration:', audioBuffer.duration);
        } catch (error) {
            console.warn('[MasterAudio] Failed to load original audio:', error);
            this.masterAudioBuffer = null;
            this.masterAudioSource = null;
        }
    }

    updateProgressBar() {
        const percent = this.duration > 0 ? (this.currentTime / this.duration) * 100 : 0;

        // Update vertical playhead
        const playhead = document.getElementById('mobilePlayhead');
        if (playhead) {
            playhead.style.left = percent + '%';
        }

        // Update seek bar progress
        const seekProgress = document.getElementById('mobileSeekProgress');
        const seekHandle = document.getElementById('mobileSeekHandle');
        if (seekProgress) seekProgress.style.width = percent + '%';
        if (seekHandle) seekHandle.style.left = percent + '%';
    }

    updateTimeDisplay() {
        // Update time displays across all three tabs
        const currIds = ['mobileCurrentTime', 'mobileCurrentTimeChords', 'mobileCurrentTimeLyrics'];
        const durIds = ['mobileDuration', 'mobileDurationChords', 'mobileDurationLyrics'];

        currIds.forEach(id => {
            const elem = document.getElementById(id);
            if (elem) elem.textContent = this.formatTime(this.currentTime);
        });

        durIds.forEach(id => {
            const elem = document.getElementById(id);
            if (elem) elem.textContent = this.formatTime(this.duration);
        });
    }

    getLyricsAdjustedTime() {
        // SoundTouch modifies playback speed without changing AudioContext.currentTime rate
        // Lyrics timestamps are from the ORIGINAL audio
        //
        // At tempo 0.8x (slower): After 12.5s of playback, we've played 10s of original content
        //   → lyricTime = 12.5 * 0.8 = 10s ✓
        //
        // At tempo 1.2x (faster): After 8.33s of playback, we've played 10s of original content
        //   → lyricTime = 8.33 * 1.2 = 10s ✓
        //
        // Formula: adjustedTime = currentTime * tempoRatio
        const tempoRatio = this.currentBPM / this.originalBPM;
        const adjustedTime = this.currentTime * tempoRatio;

        // Debug log to understand what's happening
        if (Math.floor(this.currentTime * 10) % 10 === 0) {  // Log every second
            console.log('[Lyrics Tempo] currentTime:', this.currentTime.toFixed(2),
                       'originalBPM:', this.originalBPM, 'currentBPM:', this.currentBPM,
                       'ratio:', tempoRatio.toFixed(3), 'adjustedTime:', adjustedTime.toFixed(2));
        }

        return adjustedTime;
    }

    setTempo(ratio) {
        // Calculate actual BPM from ratio
        const newBPM = this.originalBPM * ratio;
        this.currentBPM = Math.max(50, Math.min(300, newBPM));

        // Recalculate actual ratio based on clamped BPM
        const actualRatio = this.currentBPM / this.originalBPM;

        console.log('[Tempo] Setting tempo - ratio:', ratio, 'originalBPM:', this.originalBPM, 'newBPM:', this.currentBPM, 'actualRatio:', actualRatio);

        const targets = this.calculateTempoPitchTargets();
        console.log('[Tempo] Targets → playbackRate:', targets.playbackRate.toFixed(3), 'SoundTouch tempo:', targets.soundTouchTempo.toFixed(3), 'SoundTouch pitch:', targets.soundTouchPitch.toFixed(3), 'mode:', targets.isAcceleration ? 'hybrid-accel' : 'stretch');
        this.applyTempoPitchTargets(targets);

        // The metronome stem follows the tempo inside the engine (never pitched)

        // Jam session: broadcast tempo change
        this._jamBroadcastTempo(this.currentBPM, this.originalBPM, actualRatio);
    }

    setPitch(semitones) {
        this.currentPitchShift = Math.max(-12, Math.min(12, semitones));
        const targets = this.calculateTempoPitchTargets();
        console.log('[Pitch] Setting pitch:', semitones, 'semitones → SoundTouch pitch:', targets.soundTouchPitch.toFixed(3), 'playbackRate:', targets.playbackRate.toFixed(3));
        this.applyTempoPitchTargets(targets);
        this.updateChordLabels();
        this.updateLyricsChordTransposition();
        this.updateGridView2Chords();
        this.updateFullscreenLyricsChords();

        // Jam session: broadcast pitch change
        const keyEl = document.getElementById('mobileCurrentKey');
        this._jamBroadcastPitch(this.currentPitchShift, keyEl?.textContent || 'C');
    }

    // Kept only to feed the cached* fields (readers: lyrics/chords sync helpers,
    // logs). The engine computes the same hybrid split itself
    // (AudioEngine.computeParams) when applyTempoPitch() is called.
    calculateTempoPitchTargets() {
        const tempoRatio = this.currentBPM / this.originalBPM;
        const pitchRatio = Math.pow(2, this.currentPitchShift / 12);
        const isAcceleration = tempoRatio > 1.0 + 0.001;
        const playbackRate = isAcceleration ? tempoRatio : 1.0;
        const soundTouchTempo = isAcceleration ? 1.0 : tempoRatio;
        let soundTouchPitch = pitchRatio / playbackRate;
        soundTouchPitch = Math.max(0.25, Math.min(4.0, soundTouchPitch));

        return {
            tempoRatio,
            pitchRatio,
            isAcceleration,
            playbackRate,
            soundTouchTempo,
            soundTouchPitch,
            syncRatio: isAcceleration ? playbackRate : soundTouchTempo
        };
    }

    // Audio core: the engine applies tempo/pitch to every stem (live nodes and
    // future sources) and re-anchors its position so the playhead does not jump.
    applyTempoPitchTargets(targets) {
        if (window.MobilePOC) {
            MobilePOC.applyTempoPitch(targets.tempoRatio, this.currentPitchShift);
            const eng = MobilePOC.engine;
            this.cachedPlaybackRate = eng.playbackRate;
            this.cachedSyncRatio = eng.syncRatio;
            this.cachedTempoRatio = eng.soundTouchTempo;
            this.cachedPitchRatio = eng.soundTouchPitch;
        } else {
            this.cachedPlaybackRate = targets.playbackRate;
            this.cachedSyncRatio = targets.syncRatio;
            this.cachedTempoRatio = targets.soundTouchTempo;
            this.cachedPitchRatio = targets.soundTouchPitch;
        }
        this.playbackPosition = this.currentTime;
        this.lastAudioTime = this.audioContext ? this.audioContext.currentTime : null;
    }

    // Master volume (0…1.5 linear gain on the engine's master bus, kept per browser)
    setupMasterVolume() {
        const slider = document.getElementById('mobileMasterVol');
        const label = document.getElementById('mobileMasterVolVal');
        if (!slider || !window.MobilePOC) return;
        const engine = MobilePOC.engine;
        const show = (g) => {
            if (label) label.textContent = g <= 0.001 ? '-∞ dB' : `${(20 * Math.log10(g)).toFixed(1)} dB`;
        };
        const set = (g) => { engine.setMasterVolume(g); slider.value = Math.round(g * 100); show(g); };
        set(engine.masterVolume());
        slider.addEventListener('input', () => {
            engine.setMasterVolume(slider.value / 100);
            show(slider.value / 100);
        });
        if (label) label.addEventListener('dblclick', () => set(1));
    }

    // ── Per-song mixer settings, saved on the server (shared with the desktop mixer) ──
    // GET/PUT /poc-mixer/state/<extraction_id>: one record per user and song holding
    // pitch, tempo (as a ratio: the two mixers round the base BPM differently), track
    // volume/pan/mute/solo and the playhead. Fields only the desktop uses (zoom, loop,
    // count-in) are kept as they are.
    _songStateEnabled() {
        return Boolean(this.currentExtractionId) && !window.JAM_GUEST_MODE && navigator.onLine;
    }

    async loadSongState() {
        this._songStateReady = false;
        this._songState = null;
        const id = this.currentExtractionId;
        if (!this._songStateEnabled()) return;
        let st = null;
        try {
            const res = await fetch('/poc-mixer/state/' + encodeURIComponent(id));
            if (res.ok) st = (await res.json()).state;
        } catch (e) { /* offline: nothing to restore */ }
        if (id !== this.currentExtractionId) return;   // another song was opened meanwhile
        this._songState = (st && typeof st === 'object') ? st : {};
        if (st && typeof st === 'object') this.applySongState(st);
        this._songStateReady = true;
    }

    applySongState(st) {
        if (st.tracks && window.MobilePOC) {
            Object.entries(st.tracks).forEach(([name, t]) => {
                if (!this.stems[name] || !t) return;
                if (typeof t.vol === 'number') MobilePOC.setVol(name, Math.max(0, Math.min(VOLUME_MAX_GAIN, t.vol)));
                if (typeof t.pan === 'number') MobilePOC.setPan(name, Math.max(-1, Math.min(1, t.pan)));
                MobilePOC.setMute(name, !!t.muted);
                MobilePOC.setSolo(name, !!t.solo);
            });
            this.syncTrackControls();
        }
        if (typeof st.pitchSemitones === 'number') {
            this.currentPitchShift = st.pitchSemitones;
            this.syncPitchValue(st.pitchSemitones);
            this.setPitch(st.pitchSemitones);
        }
        let ratio = st.tempoRatio;
        if (typeof ratio !== 'number' && typeof st.bpmTarget === 'number' && st.bpmBase > 0) {
            ratio = st.bpmTarget / st.bpmBase;
        }
        if (typeof ratio === 'number' && ratio > 0) {
            this.syncTempoValue(ratio);
            this.setTempo(ratio);
        }
        if (typeof st.pos === 'number' && st.pos > 0 && st.pos < (this.duration || Infinity)) {
            this.currentTime = st.pos;
            this.seek(st.pos);
        }
    }

    // Reflect the engine's per-stem state on the track rows
    syncTrackControls() {
        document.querySelectorAll('#mobileTracksContainer .mobile-track').forEach(row => {
            const volEl = row.querySelector('.volume-slider');
            const name = volEl && volEl.dataset.track;
            const s = name && this.stems[name];
            if (!s) return;
            volEl.value = Math.round(gainToSlider(s.vol));
            volEl.nextElementSibling.textContent = Math.round(s.vol * 100) + '%';
            const panEl = row.querySelector('.pan-slider');
            if (panEl) {
                panEl.value = Math.round((s.pan || 0) * 100);
                panEl.nextElementSibling.textContent = panEl.value;
            }
            const muteBtn = row.querySelector('.mute-btn');
            if (muteBtn) muteBtn.classList.toggle('active', !!s.muted);
        });
        this.updateSoloButtons();
    }

    scheduleSongStateSave() {
        if (!this._songStateReady || !this._songStateEnabled()) return;
        clearTimeout(this._songStateTimer);
        this._songStateTimer = setTimeout(() => this.flushSongState(), 1000);
        this._songStatePending = true;
    }

    flushSongState() {
        clearTimeout(this._songStateTimer);
        if (!this._songStatePending || !this._songStateReady || !this._songStateEnabled()) return;
        this._songStatePending = false;
        const tracks = Object.assign({}, (this._songState && this._songState.tracks) || {});
        Object.values(this.stems).forEach(s => {
            tracks[s.name] = { muted: !!s.muted, solo: !!s.solo, vol: s.vol, pan: s.pan || 0 };
        });
        const prev = this._songState || {};
        const state = Object.assign({}, prev, {
            tracks,
            pitchSemitones: this.currentPitchShift,
            tempoRatio: this.originalBPM > 0 ? this.currentBPM / this.originalBPM : 1,
            pos: this.currentTime || 0
        });
        // Only a real change is sent (with a new savedAt): re-sending unchanged settings
        // would overwrite a newer change made on another device. The playhead alone
        // does not count.
        const content = (st) => {
            const { pos, savedAt, label, ...rest } = st || {};
            return JSON.stringify(rest);
        };
        if (content(state) === content(prev)) return;
        state.savedAt = Date.now();
        this._songState = state;
        fetch('/poc-mixer/state/' + encodeURIComponent(this.currentExtractionId), {
            method: 'PUT',
            keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(state)
        }).catch(() => {});
    }

    setVolume(name, vol) {
        const s = this.stems[name];
        if (!s || !window.MobilePOC) return;
        MobilePOC.setVol(name, Math.max(0, Math.min(VOLUME_MAX_GAIN, vol)));
    }

    setPan(name, pan) {
        const s = this.stems[name];
        if (!s || !window.MobilePOC) return;
        MobilePOC.setPan(name, Math.max(-1, Math.min(1, pan)));
    }

    toggleMute(name) {
        const s = this.stems[name];
        if (!s || !window.MobilePOC) return;
        MobilePOC.setMute(name, !s.muted);
    }

    toggleSolo(name) {
        const s = this.stems[name];
        if (!s || !window.MobilePOC) return;
        MobilePOC.setSolo(name, !s.solo);
        // Recording tracks share the solo bus (engine.extraSoloProbe covers the reverse)
        if (this.recordingEngine && this.recordingEngine.updateAllTrackGains) {
            this.recordingEngine.updateAllTrackGains();
        }
    }

    hasAnySolo() {
        const stemSolo = Object.values(this.stems).some(x => x.solo);
        const recSolo = this.recordingEngine ? this.recordingEngine.tracks.some(t => t.solo) : false;
        return stemSolo || recSolo;
    }

    // Gain routing (vol × mute/solo) lives in the engine (gainFor/applyGains).
    // These two are kept for callers (recording engine solo/delete buttons).
    updateStemGain(name) {
        if (window.MobilePOC && this.stems[name]) MobilePOC.engine.applyGains();
    }

    updateAllGains() {
        if (window.MobilePOC) MobilePOC.engine.applyGains();
        if (this.recordingEngine) this.recordingEngine.updateAllTrackGains();
    }

    initRecordingEngine() {
        if (typeof MobileRecordingEngine === 'undefined') return;
        this.recordingEngine = new MobileRecordingEngine(this);
        this.recordingEngine.setup();
        console.log('[MobileApp] Recording engine initialized');
    }

    updateSoloButtons() {
        document.querySelectorAll('.solo-btn').forEach(btn => {
            const name = btn.dataset.track;
            const s = this.stems[name];
            if (s && s.solo) btn.classList.add('active');
            else btn.classList.remove('active');
        });
    }

    showLoading(message = 'Loading…') {
        if (!this.loadingOverlay || !this.loadingText) return;
        this.loadingText.textContent = message;
        this.loadingOverlay.style.display = 'flex';
    }

    hideLoading() {
        if (this.loadingOverlay) {
            this.loadingOverlay.style.display = 'none';
        }
    }

    displayChords() {
        const container = document.getElementById('mobileChordTimeline');
        if (!container || !this.chords.length) {
            if (container) container.innerHTML = '<p class="mobile-text-muted">No chords detected</p>';
            this.setChordDiagramMessage('No chord data available.');
            this.chordSegments = [];
            return;
        }

        if (!this.chordDiagramEl) {
            this.chordDiagramEl = document.getElementById('mobileChordDiagram');
        }
        this.setupChordInstrumentToggle();

        const bpm = this.chordBPM || this.currentBPM || this.originalBPM || 120;
        const beatsPerBar = Math.max(2, Math.min(12, this.beatsPerBar || 4));
        const beatDuration = 60 / bpm;
        const measureSeconds = beatDuration * beatsPerBar;

        this.chordPxPerBeat = 100; // Fixed width per beat for grid
        this.chordBPM = bpm;
        this.chordSegments = [];
        this.chordElements = [];
        this.beatElements = []; // All beat elements including empty ones
        this.currentChordIndex = -1;

        // Apply beatOffset to align chord timestamps with the beat grid
        const offset = this.beatOffset || 0;

        // Quantize chords to nearest STRONG beat (1 or 3) with beatOffset
        const quantizedChords = [...this.chords].map(chord => {
            const originalTime = (chord.timestamp || 0) - offset;

            // Find the measure this chord belongs to
            const measureIndex = Math.floor(Math.max(0, originalTime) / measureSeconds);
            const measureStart = measureIndex * measureSeconds;

            // Strong beats are at 0 (beat 1) and 2*beatDuration (beat 3)
            const beat1Time = measureStart;
            const beat3Time = measureStart + (2 * beatDuration);

            // Check distance to each strong beat
            const distToBeat1 = Math.abs(originalTime - beat1Time);
            const distToBeat3 = Math.abs(originalTime - beat3Time);

            // Tolerance: snap to strong beat if within 0.7 of a beat duration
            const strongBeatTolerance = beatDuration * 0.7;

            let quantizedTime;
            if (distToBeat1 <= strongBeatTolerance) {
                quantizedTime = beat1Time;
            } else if (distToBeat3 <= strongBeatTolerance) {
                quantizedTime = beat3Time;
            } else {
                // Fall back to nearest beat
                quantizedTime = Math.round(originalTime / beatDuration) * beatDuration;
            }

            return {
                ...chord,
                timestamp: Math.max(0, quantizedTime),
                originalTimestamp: chord.timestamp
            };
        }).sort((a, b) => a.timestamp - b.timestamp);

        // Build chordSegments for diagram display
        quantizedChords.forEach((chord, index) => {
            this.chordSegments.push({
                chord: chord.chord || '',
                start: chord.timestamp,
                end: quantizedChords[index + 1]?.timestamp ?? this.duration,
                sourceIndex: index
            });
        });

        // Calculate total measures needed
        const totalDuration = this.duration || 180;
        const totalMeasures = Math.ceil(totalDuration / measureSeconds);

        // Create ALL measures with beat slots
        const measures = [];
        let lastActiveChord = '';
        let chordIndex = 0;

        for (let measureNum = 0; measureNum < totalMeasures; measureNum++) {
            const measureStartTime = measureNum * measureSeconds;
            const measure = {
                number: measureNum + 1,
                startTime: measureStartTime,
                beats: []
            };

            for (let beat = 0; beat < beatsPerBar; beat++) {
                const beatTime = measureStartTime + (beat * beatDuration);

                // Find chord active at this beat
                while (chordIndex < quantizedChords.length - 1 &&
                       quantizedChords[chordIndex + 1].timestamp <= beatTime + 0.01) {
                    chordIndex++;
                }

                const activeChord = quantizedChords[chordIndex];
                const chordName = activeChord?.chord || '';

                // Check if chord changes at this beat
                if (chordName && chordName !== lastActiveChord) {
                    measure.beats.push({
                        chord: chordName,
                        timestamp: beatTime,
                        index: chordIndex,
                        sourceIndex: chordIndex,
                        empty: false
                    });
                    lastActiveChord = chordName;
                } else {
                    measure.beats.push({
                        empty: true,
                        currentChord: lastActiveChord,
                        timestamp: beatTime
                    });
                }
            }

            measures.push(measure);
        }

        // Render the linear grid view
        container.innerHTML = '';
        const scroll = document.createElement('div');
        scroll.className = 'chord-linear-scroll';

        const track = document.createElement('div');
        track.className = 'chord-linear-track';
        const measuresRow = document.createElement('div');
        measuresRow.className = 'chord-linear-measures';

        measures.forEach((measure, measureIndex) => {
            const measureEl = document.createElement('div');
            measureEl.className = 'chord-linear-measure';
            measureEl.dataset.measureNumber = measure.number;
            measureEl.dataset.startTime = measure.startTime;

            // Chord grid row
            const chordRow = document.createElement('div');
            chordRow.className = 'chord-linear-chord-row';

            measure.beats.forEach((beat, beatIndex) => {
                const beatEl = document.createElement('div');
                beatEl.className = 'chord-linear-beat';

                // Calculate beat timestamp
                const beatDuration = measureSeconds / beatsPerBar;
                const beatTimestamp = measure.startTime + (beatIndex * beatDuration);

                beatEl.dataset.beatTime = beatTimestamp;
                beatEl.dataset.measureIndex = measureIndex;
                beatEl.dataset.beatIndex = beatIndex;

                if (beat.empty) {
                    beatEl.classList.add('empty');
                    beatEl.innerHTML = '<div class="chord-linear-beat-name">—</div>';
                    // Store the current chord for empty beats
                    beatEl.dataset.currentChord = beat.currentChord || '';
                } else {
                    beatEl.dataset.index = beat.sourceIndex;
                    beatEl.dataset.timestamp = beat.timestamp;
                    beatEl.dataset.currentChord = beat.chord;
                    const transposedChord = this.transposeChord(beat.chord, this.currentPitchShift);
                    beatEl.innerHTML = `<div class="chord-linear-beat-name">${transposedChord}</div>`;

                    this.chordElements.push(beatEl);
                }

                beatEl.addEventListener('click', () => this.seek(beatTimestamp));
                this.beatElements.push(beatEl);

                chordRow.appendChild(beatEl);
            });

            measureEl.appendChild(chordRow);
            measuresRow.appendChild(measureEl);
        });
        track.appendChild(measuresRow);

        // Lyrics: one lane under the chord cells, each word where it is sung on the
        // same clock as the beat cells (real time minus the beat offset).
        const lane = this.buildLyricsLane(this.flattenLyricWords(this.lyrics || []), {
            className: 'chord-linear-lyrics-lane',
            timeOf: (t) => t - (this.beatOffset || 0),   // the cells' clock (dataset.beatTime)
            beatsOf: () => this.beatElements,           // words sit under the REAL cell positions
            rows: 2,
        });
        track.appendChild(lane);

        // Add playhead
        this.playheadIndicator = document.createElement('div');
        this.playheadIndicator.className = 'chord-linear-playhead';
        track.appendChild(this.playheadIndicator);

        scroll.appendChild(track);
        container.appendChild(scroll);

        this.chordScrollContainer = scroll;
        this.chordTrackElement = track;

        console.log(`[Chords] Grid: ${this.beatElements.length} beats, BPM=${bpm}, offset=${this.beatOffset || 0}`);

        // Block manual horizontal scroll while allowing code-controlled scrollTo()
        this.preventManualHorizontalScroll(scroll);

        this.layoutLyricsLane(lane);
        this.syncChordPlayhead(true);
        const firstSegmentChord = this.chordSegments[0]?.chord || this.chords[0]?.chord || '';
        const thirdSegmentChord = this.chordSegments[2]?.chord || this.chords[2]?.chord || ''; // Anticipate 2 beats ahead
        const initialChordSymbol = this.currentChordSymbol || this.transposeChord(firstSegmentChord, this.currentPitchShift);
        const initialNextSymbol = this.transposeChord(thirdSegmentChord, this.currentPitchShift);
        this.renderChordDiagramCarousel('', initialChordSymbol, initialNextSymbol);
    }

    // ---- Lyrics lane under the chord timeline (same mechanism as the desktop mixer) ----
    flattenLyricWords(lyricsArray) {
        const words = [];
        (lyricsArray || []).forEach((seg) => {
            if (Array.isArray(seg.words) && seg.words.length) {
                seg.words.forEach((w) => {
                    const txt = String(w.word || w.text || '').trim();
                    if (txt && w.start != null) words.push({ text: txt, start: +w.start || 0 });
                });
                return;
            }
            const parts = String(seg.text || '').split(/\s+/).filter(Boolean);
            if (!parts.length || seg.start == null) return;
            const st = +seg.start || 0;
            const span = Math.max(0.5, (+seg.end || st + parts.length * 0.4) - st);
            const step = span / parts.length;
            parts.forEach((pp, i) => words.push({ text: pp, start: st + i * step }));
        });
        return words.sort((a, b) => a.start - b.start);
    }

    buildLyricsLane(lyricWords, opts) {
        const lane = document.createElement('div');
        lane.className = 'lyrics-lane ' + (opts.className || '');
        if (opts.width) lane.style.width = opts.width + 'px';
        lane.dataset.rows = String(opts.rows || 2);
        if (opts.spill) lane.dataset.spill = String(opts.spill);
        const words = [];
        (lyricWords || []).forEach((w) => {
            const gt = opts.timeOf ? opts.timeOf(w.start) : w.start;
            if (gt < 0) return;
            if (opts.from !== undefined && (gt < opts.from || gt >= opts.to)) return;
            const el = document.createElement('span');
            el.className = 'lyrics-lane-word';
            el.textContent = w.text;
            el.dataset.t = w.start.toFixed(3);
            el.dataset.gt = gt.toFixed(3);
            el.addEventListener('click', () => this.seek(w.start));
            lane.appendChild(el);
            words.push(el);
        });
        lane._words = words;
        lane._beatsOf = opts.beatsOf;
        lane._needsLayout = true;
        return lane;
    }

    // x (px, lane-relative) of a cell-clock time, interpolated between the on-screen
    // beat cells, so a word lands under the cell of its beat whatever the cell width.
    xFromBeats(beatEls, laneLeft) {
        const lefts = beatEls.map((el) => el.getBoundingClientRect().left - laneLeft);
        const times = beatEls.map((el) => parseFloat(el.dataset.beatTime));
        const n = beatEls.length;
        const cellW = n > 1 ? lefts[1] - lefts[0] : beatEls[0].getBoundingClientRect().width;
        const bd = n > 1 ? times[1] - times[0] : 1;
        return (t) => {
            if (t <= times[0]) return lefts[0] - (times[0] - t) / bd * cellW;
            let lo = 0, hi = n - 1;
            while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (times[mid] <= t) lo = mid; else hi = mid; }
            if (lo >= n - 1) return lefts[n - 1] + (t - times[n - 1]) / bd * cellW;
            return lefts[lo] + (t - times[lo]) / (times[hi] - times[lo] || bd) * (lefts[hi] - lefts[lo]);
        };
    }

    layoutLyricsLane(lane) {
        if (!lane || !lane._words || !lane._words.length) return;
        if (!lane.offsetWidth) { lane._needsLayout = true; return; }
        const beatEls = lane._beatsOf ? (lane._beatsOf() || []).filter((el) => el.offsetParent) : [];
        if (lane._beatsOf && beatEls.length < 2) { lane._needsLayout = true; return; }
        if (beatEls.length) {
            const laneLeft = lane.getBoundingClientRect().left;
            const xOf = this.xFromBeats(beatEls, laneLeft);
            lane._words.forEach((el) => { el.style.left = xOf(parseFloat(el.dataset.gt)).toFixed(1) + 'px'; });
        }
        const gap = 5;
        const ROW_PENALTY = 30;
        const rows = parseInt(lane.dataset.rows || '2', 10);
        const right = new Array(rows).fill(-Infinity);
        const laneRect = lane.getBoundingClientRect();
        const laneW = laneRect.width;
        // A word ending a bar may run a little past the lane (into the bar's padding)
        // rather than drop to the second row.
        const spill = parseFloat(lane.dataset.spill || '1');
        lane._words.forEach((el) => { el.style.transform = ''; el.dataset.row = '0'; });
        lane._words.forEach((el) => {
            const rect = el.getBoundingClientRect();
            const x = rect.left - laneRect.left;
            const w = rect.width;
            let best = null;
            for (let row = 0; row < rows; row++) {
                const shift = Math.max(0, right[row] + gap - x);
                if (x + shift + w > laneW + spill) continue;
                const cost = shift + row * ROW_PENALTY;
                if (!best || cost < best.cost) best = { row, shift, cost };
            }
            if (!best) {
                const row = right.indexOf(Math.min(...right));
                best = { row, shift: Math.min(0, laneW - w - x) };
            }
            el.dataset.row = String(best.row);
            if (best.shift) el.style.transform = `translateX(${best.shift.toFixed(1)}px)`;
            right[best.row] = x + best.shift + w;
        });
        lane._needsLayout = false;
    }

    syncLyricsLanes(root, time) {
        if (!root) return;
        root.querySelectorAll('.lyrics-lane').forEach((lane) => {
            if (lane._needsLayout) this.layoutLyricsLane(lane);
            const words = lane._words || [];
            let active = -1, lo = 0, hi = words.length - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (parseFloat(words[mid].dataset.t) <= time) { active = mid; lo = mid + 1; } else hi = mid - 1;
            }
            if (lane._active === active) return;
            if (lane._active >= 0 && words[lane._active]) words[lane._active].classList.remove('active');
            if (active >= 0) words[active].classList.add('active');
            lane._active = active;
        });
    }

    // Prevent manual horizontal scroll while allowing programmatic scrollTo()
    preventManualHorizontalScroll(scrollContainer) {
        if (!scrollContainer) return;

        // Block horizontal wheel scroll
        scrollContainer.addEventListener('wheel', (e) => {
            // If scrolling horizontally (shift+wheel or trackpad horizontal swipe)
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
                e.preventDefault();
            }
        }, { passive: false });

        // Block horizontal touch scroll on mobile
        let touchStartX = 0;
        let touchStartY = 0;

        scrollContainer.addEventListener('touchstart', (e) => {
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
        }, { passive: true });

        scrollContainer.addEventListener('touchmove', (e) => {
            if (!e.touches.length) return;

            const touchX = e.touches[0].clientX;
            const touchY = e.touches[0].clientY;
            const deltaX = Math.abs(touchX - touchStartX);
            const deltaY = Math.abs(touchY - touchStartY);

            // If horizontal swipe is stronger than vertical
            if (deltaX > deltaY && deltaX > 10) {
                e.preventDefault();
            }
        }, { passive: false });
    }

    preloadChordDiagrams(maxChords = 40) {
        if (!Array.isArray(this.chords) || !this.chords.length) return;
        const seen = new Set();
        const tasks = [];
        for (const entry of this.chords) {
            if (tasks.length >= maxChords) break;
            const symbol = (entry?.chord || '').trim();
            if (!symbol || seen.has(symbol)) continue;
            const parsed = this.parseChordSymbol(symbol);
            if (!parsed) continue;
            const root = this.normalizeNoteName(parsed.root);
            const suffixCandidates = Array.isArray(parsed.suffixCandidates) && parsed.suffixCandidates.length
                ? parsed.suffixCandidates
                : [this.getSuffixForQuality(parsed.quality)];
            seen.add(symbol);
            tasks.push(
                this.loadGuitarChordPositions(root, suffixCandidates).catch(() => {})
            );
        }
        if (tasks.length) {
            Promise.allSettled(tasks).catch(() => {});
        }
    }

    isChordTimelineVisible() {
        if (!this.chordScrollContainer) return true;
        const rect = this.chordScrollContainer.getBoundingClientRect();
        const viewHeight = window.innerHeight || document.documentElement.clientHeight || 0;
        return rect.bottom > 0 && rect.top < viewHeight * 0.7;
    }

    syncChordPlayhead(force = false) {
        if (!this.beatElements || !this.beatElements.length) return;

        // Find current beat based on actual time (no tempo adjustment needed - timestamps are in original time)
        const currentTime = this.currentTime - (this.beatOffset || 0);
        this.syncLyricsLanes(this.chordTrackElement, this.currentTime);
        const beatIdx = this.getBeatIndexForTime(currentTime);
        if (beatIdx === -1) return;

        // Highlight the beat
        if (force || beatIdx !== this.currentChordIndex) {
            this.currentChordIndex = beatIdx;
            this.highlightBeat(beatIdx);
            if (beatIdx !== this._lastLoggedBeat) {
                this._lastLoggedBeat = beatIdx;
                console.log(`[ChordSync] t=${this.currentTime.toFixed(2)}, beatIdx=${beatIdx}, beatTime=${this.beatElements[beatIdx]?.dataset.beatTime}`);
            }
        }

        // Scroll to keep highlighted beat in 2nd position (using actual DOM position)
        if (this.chordScrollContainer) {
            const activeBeat = this.beatElements[beatIdx];
            if (activeBeat) {
                // Get the actual position of the beat element in the DOM
                const beatLeft = activeBeat.offsetLeft;

                // Fixed position at 2nd beat (80px from left edge of viewport for mobile)
                // 0-indexed: box 0, 1 = 2nd box - better for anticipating chord changes on mobile
                const fixedPlayheadPos = 1 * 80;

                // Scroll so the active beat appears at the fixed position
                const targetScroll = Math.max(0, beatLeft - fixedPlayheadPos);

                this.chordScrollContainer.scrollTo({
                    left: targetScroll,
                    behavior: 'auto'
                });
            }
        }

        // Sync Grid View if open
        this.syncGridView2();
    }

    getBeatIndexForTime(time) {
        if (!this.beatElements || !this.beatElements.length) return -1;

        // Find which beat element contains this time
        for (let i = 0; i < this.beatElements.length; i++) {
            const beatEl = this.beatElements[i];
            const beatTime = parseFloat(beatEl.dataset.beatTime);
            const nextBeatTime = i < this.beatElements.length - 1
                ? parseFloat(this.beatElements[i + 1].dataset.beatTime)
                : this.duration;

            if (time >= beatTime && time < nextBeatTime) {
                return i;
            }
        }

        // Return last beat if time is beyond all beats
        return this.beatElements.length - 1;
    }

    getChordIndexForTime(time) {
        const segments = this.chordSegments.length ? this.chordSegments : null;
        if (!segments || !segments.length) return -1;
        const offsetTime = time - (this.beatOffset || 0);
        for (let i = segments.length - 1; i >= 0; i--) {
            const start = segments[i].start || 0;
            const end = segments[i].end ?? this.duration;
            if (offsetTime >= start && offsetTime < end) return i;
        }
        return segments.length - 1;
    }

    highlightBeat(beatIndex) {
        if (!this.beatElements || !this.beatElements.length) return;

        const active = this.beatElements[beatIndex];
        if (!active) return;

        // Remove active class from all beats
        this.beatElements.forEach(el => el.classList.remove('active'));
        active.classList.add('active');

        // Highlight parent measure
        const measures = this.chordTrackElement?.querySelectorAll('.chord-linear-measure');
        if (measures) {
            measures.forEach(m => m.classList.remove('active'));
            const parentMeasure = active.closest('.chord-linear-measure');
            if (parentMeasure) parentMeasure.classList.add('active');
        }

        // Get current, previous and next chord names for the carousel
        const currentChordName = active.dataset.currentChord || '';
        const prevBeat = this.beatElements[beatIndex - 1];
        const nextBeat = this.beatElements[beatIndex + 2]; // Anticipate 2 beats ahead

        const prevChordName = prevBeat ? (prevBeat.dataset.currentChord || '') : '';
        const nextChordName = nextBeat ? (nextBeat.dataset.currentChord || '') : '';

        // Transpose all chords
        const transposedCurrent = this.transposeChord(currentChordName, this.currentPitchShift);
        const transposedPrev = this.transposeChord(prevChordName, this.currentPitchShift);
        const transposedNext = this.transposeChord(nextChordName, this.currentPitchShift);

        this.currentChordSymbol = transposedCurrent;
        this.prevChordSymbol = transposedPrev;
        this.nextChordSymbol = transposedNext;

        // Render the carousel with all three diagrams
        this.renderChordDiagramCarousel(transposedPrev, transposedCurrent, transposedNext);
    }

    highlightChord(index) {
        if (!this.chordElements || !this.chordElements.length) return;

        // Don't highlight if this is an empty slot
        const active = this.chordElements[index];
        if (!active || active.classList.contains('empty')) return;

        this.chordElements.forEach(el => el.classList.remove('active'));
        active.classList.add('active');

        // Highlight parent measure
        const measures = this.chordTrackElement?.querySelectorAll('.chord-linear-measure');
        if (measures) {
            measures.forEach(m => m.classList.remove('active'));
            const parentMeasure = active.closest('.chord-linear-measure');
            if (parentMeasure) parentMeasure.classList.add('active');
        }

        // Get current, previous and next chords
        const chordSource = this.chordSegments[index] || this.chords[index] || null;
        const prevSource = this.chordSegments[index - 1] || this.chords[index - 1] || null;
        const nextSource = this.chordSegments[index + 2] || this.chords[index + 2] || null; // Anticipate 2 ahead

        const currentChordName = this.transposeChord(chordSource?.chord || '', this.currentPitchShift);
        const prevChordName = this.transposeChord(prevSource?.chord || '', this.currentPitchShift);
        const nextChordName = this.transposeChord(nextSource?.chord || '', this.currentPitchShift);

        this.currentChordSymbol = currentChordName;
        this.prevChordSymbol = prevChordName;
        this.nextChordSymbol = nextChordName;

        this.renderChordDiagramCarousel(prevChordName, currentChordName, nextChordName);
    }

    updateChordLabels() {
        this.setupChordInstrumentToggle();
        if (!this.chordElements || !this.chordElements.length) {
            const firstChord = this.chordSegments[0]?.chord || this.chords[0]?.chord;
            const thirdChord = this.chordSegments[2]?.chord || this.chords[2]?.chord; // Anticipate 2 ahead
            if (firstChord) {
                const chordName = this.transposeChord(firstChord, this.currentPitchShift);
                const nextChordName = thirdChord ? this.transposeChord(thirdChord, this.currentPitchShift) : '';
                this.currentChordSymbol = chordName;
                this.nextChordSymbol = nextChordName;
                this.prevChordSymbol = '';
                this.renderChordDiagramCarousel('', chordName, nextChordName);
            } else {
                this.setChordDiagramMessage(DEFAULT_CHORD_MESSAGE);
            }
            return;
        }
        if (!this.chordElements) return;
        this.chordElements.forEach((el, idx) => {
            const chord = this.chordSegments[idx]?.chord || el.dataset.chord || el.dataset.currentChord || '';
            const name = el.querySelector('.chord-linear-beat-name');
            if (name) name.textContent = this.transposeChord(chord, this.currentPitchShift);
        });
        if (typeof this.currentChordIndex === 'number' && this.currentChordIndex >= 0) {
            const idx = this.currentChordIndex;
            const chordData = this.chordSegments[idx] || this.chords[idx];
            const prevData = this.chordSegments[idx - 1] || this.chords[idx - 1];
            const nextData = this.chordSegments[idx + 2] || this.chords[idx + 2]; // Anticipate 2 ahead

            const currentChordName = this.transposeChord(chordData?.chord || '', this.currentPitchShift);
            const prevChordName = this.transposeChord(prevData?.chord || '', this.currentPitchShift);
            const nextChordName = this.transposeChord(nextData?.chord || '', this.currentPitchShift);

            this.currentChordSymbol = currentChordName;
            this.prevChordSymbol = prevChordName;
            this.nextChordSymbol = nextChordName;

            this.renderChordDiagramCarousel(prevChordName, currentChordName, nextChordName);
        }
    }

    transposeChord(chord, semitones) {
        if (!chord || !semitones) return chord || '';

        const rootMatch = chord.match(/^([A-G][#b]?)/);
        if (!rootMatch) return chord;

        const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
        const root = rootMatch[1];
        const quality = chord.substring(root.length);

        const normalized = root
            .replace('Db', 'C#')
            .replace('Eb', 'D#')
            .replace('Gb', 'F#')
            .replace('Ab', 'G#')
            .replace('Bb', 'A#');

        const idx = noteNames.indexOf(normalized);
        if (idx === -1) return chord;

        let nextIdx = (idx + semitones) % 12;
        if (nextIdx < 0) nextIdx += 12;

        return noteNames[nextIdx] + quality;
    }

    setupChordInstrumentToggle() {
        if (!this.chordDiagramEl) {
            this.chordDiagramEl = document.getElementById('mobileChordDiagram');
        }
        if (this.chordInstrumentButtons.length === 0) {
            const buttons = document.querySelectorAll('[data-chord-instrument]');
            if (!buttons.length) return;
            this.chordInstrumentButtons = Array.from(buttons);
            this.chordInstrumentButtons.forEach(btn => {
                btn.addEventListener('click', () => {
                    const mode = btn.dataset.chordInstrument;
                    if (!mode || mode === this.chordDiagramMode) return;
                    this.chordDiagramMode = mode;
                    this.chordInstrumentButtons.forEach(b => b.classList.toggle('active', b.dataset.chordInstrument === this.chordDiagramMode));
                    // Refresh the carousel with current chords
                    if (this.currentChordSymbol) {
                        this.renderChordDiagramCarousel(this.prevChordSymbol || '', this.currentChordSymbol, this.nextChordSymbol || '');
                    }
                });
            });
        }
        this.chordInstrumentButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.chordInstrument === this.chordDiagramMode));
    }

    setChordDiagramMessage(message) {
        if (!this.chordDiagramEl) {
            this.chordDiagramEl = document.getElementById('mobileChordDiagram');
        }
        if (!this.chordDiagramEl) return;
        this.currentChordSymbol = null;
        this.chordDiagramEl.innerHTML = `<p class="mobile-text-muted">${message}</p>`;
        this.setupChordInstrumentToggle();
    }

    renderChordDiagram(chordName) {
        this.setupChordInstrumentToggle();
        if (!this.chordDiagramEl) {
            this.chordDiagramEl = document.getElementById('mobileChordDiagram');
        }
        if (!this.chordDiagramEl) return;
        if (!chordName) {
            this.setChordDiagramMessage(DEFAULT_CHORD_MESSAGE);
            return;
        }
        this.currentChordSymbol = chordName;
        const parsed = this.parseChordSymbol(chordName);
        if (!parsed) {
            this.setChordDiagramMessage('Diagram unavailable for this chord.');
            return;
        }
        if (this.chordDiagramMode === 'piano') {
            this.renderPianoDiagram(parsed, chordName);
        } else {
            this.renderGuitarDiagram(parsed, chordName);
        }
    }

    renderChordDiagramCarousel(prevChordName, currentChordName, nextChordName) {
        this.setupChordInstrumentToggle();

        // Initialize diagram elements if not already done
        if (!this.chordDiagramEl) {
            this.chordDiagramEl = document.getElementById('mobileChordDiagram');
        }
        if (!this.chordDiagramPrevEl) {
            this.chordDiagramPrevEl = document.getElementById('mobileChordDiagramPrev');
        }
        if (!this.chordDiagramNextEl) {
            this.chordDiagramNextEl = document.getElementById('mobileChordDiagramNext');
        }

        // Render current chord (center, large)
        if (currentChordName) {
            const parsed = this.parseChordSymbol(currentChordName);
            if (parsed) {
                this.currentChordSymbol = currentChordName;
                if (this.chordDiagramMode === 'piano') {
                    this.renderPianoDiagramInElement(parsed, currentChordName, this.chordDiagramEl);
                } else {
                    this.renderGuitarDiagramInElement(parsed, currentChordName, this.chordDiagramEl);
                }
            } else if (this.chordDiagramEl) {
                this.chordDiagramEl.innerHTML = '<p class="mobile-text-muted">—</p>';
            }
        } else if (this.chordDiagramEl) {
            this.chordDiagramEl.innerHTML = '<p class="mobile-text-muted">—</p>';
        }

        // Render previous chord (left, small)
        if (prevChordName && this.chordDiagramPrevEl) {
            const parsed = this.parseChordSymbol(prevChordName);
            if (parsed) {
                this.prevChordSymbol = prevChordName;
                if (this.chordDiagramMode === 'piano') {
                    this.renderPianoDiagramInElement(parsed, prevChordName, this.chordDiagramPrevEl);
                } else {
                    this.renderGuitarDiagramInElement(parsed, prevChordName, this.chordDiagramPrevEl);
                }
            } else {
                this.chordDiagramPrevEl.innerHTML = '<p class="mobile-text-muted">—</p>';
            }
        } else if (this.chordDiagramPrevEl) {
            this.chordDiagramPrevEl.innerHTML = '<p class="mobile-text-muted">—</p>';
        }

        // Render next chord (right, small)
        if (nextChordName && this.chordDiagramNextEl) {
            const parsed = this.parseChordSymbol(nextChordName);
            if (parsed) {
                this.nextChordSymbol = nextChordName;
                if (this.chordDiagramMode === 'piano') {
                    this.renderPianoDiagramInElement(parsed, nextChordName, this.chordDiagramNextEl);
                } else {
                    this.renderGuitarDiagramInElement(parsed, nextChordName, this.chordDiagramNextEl);
                }
            } else {
                this.chordDiagramNextEl.innerHTML = '<p class="mobile-text-muted">—</p>';
            }
        } else if (this.chordDiagramNextEl) {
            this.chordDiagramNextEl.innerHTML = '<p class="mobile-text-muted">—</p>';
        }
    }

    parseChordSymbol(chord) {
        if (!chord) return null;
        const match = chord.match(/^([A-G][#b]?)(.*)$/);
        if (!match) return null;
        const rawRoot = match[1];
        const normalizedRoot = this.normalizeNoteName(rawRoot);
        const remainder = this.sanitizeChordSuffix(match[2] || '');
        const { baseSuffix, bassNote } = this.extractSuffixParts(remainder);
        const quality = this.getQualityFromSuffix(baseSuffix);
        const qualitySuffix = this.getSuffixForQuality(quality);
        const suffixCandidates = this.buildSuffixCandidates(baseSuffix, bassNote, qualitySuffix);
        return {
            root: normalizedRoot,
            quality,
            suffixCandidates,
            baseSuffix,
            bassNote
        };
    }

    sanitizeChordSuffix(value) {
        if (!value) return '';
        let result = value
            .replace(/♭/g, 'b')
            .replace(/♯/g, '#')
            .replace(/–|−/g, '-')
            .replace(/Δ/g, 'maj')
            .replace(/Ø/g, 'm7b5')
            .replace(/ø/g, 'm7b5')
            .replace(/°/g, 'dim')
            .replace(/^\+/, 'aug')
            .replace(/\s+/g, '')
            .replace(/[()]/g, '');

        if (/^M(?=[0-9A-Za-z#b+\-])/.test(result)) {
            result = 'maj' + result.slice(1);
        }
        if (/^Maj/.test(result)) {
            result = 'maj' + result.slice(3);
        }
        result = result.toLowerCase();

        if (/^mi(?=[a-z0-9#b+\-])/.test(result)) {
            result = 'm' + result.slice(2);
        }
        if (/^min(?=[a-z0-9#b+\-])/.test(result)) {
            result = 'm' + result.slice(3);
        }

        return result;
    }

    extractSuffixParts(suffix) {
        if (!suffix) {
            return { baseSuffix: 'major', bassNote: '' };
        }
        const [base, bass] = suffix.split('/');
        return {
            baseSuffix: this.normalizeSuffixBase(base),
            bassNote: this.normalizeBassNote(bass)
        };
    }

    normalizeSuffixBase(token) {
        if (!token) return 'major';
        const lowered = token.toLowerCase();
        if (!lowered || lowered === 'maj') return 'major';
        if (['m', 'min', 'minor', '-'].includes(lowered)) return 'minor';
        if (lowered === 'sus') return 'sus4';
        if (lowered === 'dom7') return '7';
        if (lowered === 'dom9') return '9';
        if (lowered === 'dom11') return '11';
        if (lowered === 'dom13') return '13';
        return lowered;
    }

    normalizeBassNote(note) {
        if (!note) return '';
        const cleaned = note.replace(/[^A-G#b]/gi, '');
        if (!cleaned) return '';
        const normalized = this.normalizeNoteName(cleaned);
        return normalized ? normalized.toLowerCase() : '';
    }

    buildSuffixCandidates(baseSuffix, bassNote, fallbackSuffix) {
        const candidates = [];
        const pushCandidate = (suffix, includeBass = true) => {
            if (!suffix) return;
            const normalized = suffix.toLowerCase();
            if (includeBass && bassNote) {
                const withBass = `${normalized}_${bassNote}`;
                if (!candidates.includes(withBass)) candidates.push(withBass);
            }
            if (!candidates.includes(normalized)) candidates.push(normalized);
        };

        if (baseSuffix) pushCandidate(baseSuffix, true);
        if (fallbackSuffix) pushCandidate(fallbackSuffix, true);
        if (baseSuffix) pushCandidate(baseSuffix, false);
        if (fallbackSuffix && fallbackSuffix !== baseSuffix) pushCandidate(fallbackSuffix, false);

        if (baseSuffix !== 'major') pushCandidate('major', false);
        if (baseSuffix !== 'minor' && fallbackSuffix !== 'minor') {
            pushCandidate('minor', false);
        }

        return candidates.filter(Boolean);
    }

    getQualityFromSuffix(suffix) {
        const target = (suffix || '').toLowerCase();
        for (const pattern of CHORD_QUALITY_MAP) {
            if (pattern.match.test(target)) {
                return pattern.key;
            }
        }
        if (!target || target === 'major') return 'major';
        if (target === 'minor') return 'minor';
        return target || 'major';
    }

    getSuffixForQuality(quality) {
        if (!quality) return 'major';
        return QUALITY_TO_SUFFIX[quality] || quality || 'major';
    }

    shouldPreferBarreVoicing(chord, label) {
        if (!chord) return false;
        const root = chord.root || '';
        const normalizedLabel = (label || '').trim();
        const openChordList = [
            'A', 'C', 'D', 'E', 'G',
            'Am', 'Dm', 'Em',
            'A7', 'B7', 'C7', 'D7', 'E7', 'G7',
            'Amaj7', 'Cmaj7', 'Dmaj7', 'Emaj7', 'Gmaj7',
            'Am7', 'Dm7', 'Em7',
            'E9', 'G9',
            'Aadd9', 'Cadd9', 'Dadd9', 'Eadd9', 'Gadd9',
            'Asus2', 'Dsus2', 'Esus2', 'Gsus2',
            'Asus4', 'Csus4', 'Dsus4', 'Esus4', 'Gsus4',
            'A6', 'C6', 'D6', 'E6', 'G6',
            'Adim', 'Ddim', 'Edim',
            'Eaug', 'Caug'
        ];
        const forcedBarreRoots = ['F', 'F#', 'G#', 'A#', 'Bb', 'B', 'C#', 'D#', 'Eb', 'Ab'];

        if (openChordList.includes(normalizedLabel)) {
            return false;
        }

        const normalizedRoot = this.normalizeNoteName(root);
        if (forcedBarreRoots.includes(normalizedRoot)) {
            return true;
        }

        if (/#|b/.test(root)) return true;
        const suffix = chord.baseSuffix || '';
        return /(add9|9|11|13|dim|aug|m7b5|sus2sus4)/.test(suffix);
    }

    normalizeNoteName(note) {
        if (!note) return '';
        const replaced = note.replace('♭', 'b');
        const normalized = replaced.length > 1
            ? replaced[0].toUpperCase() + replaced.slice(1)
            : replaced.toUpperCase();
        return FLAT_TO_SHARP[normalized] || normalized;
    }

    getNoteIndex(note) {
        return NOTE_NAMES.indexOf(note);
    }

    getGuitarDiagramBuilder() {
        if (!this.guitarDiagramBuilder) {
            this.guitarDiagramBuilder = new GuitarDiagramBuilder();
        }
        return this.guitarDiagramBuilder;
    }

    hasCachedGuitarDiagram(root, suffixCandidates = []) {
        if (!root || !this.guitarDiagramCache) return false;
        const candidates = Array.isArray(suffixCandidates) && suffixCandidates.length
            ? suffixCandidates
            : ['major'];
        for (const suffix of candidates) {
            if (!suffix) continue;
            const key = `${root}_${suffix.toLowerCase()}`;
            if (this.guitarDiagramCache.has(key)) return true;
        }
        return false;
    }

    async loadGuitarChordPositions(root, suffixCandidates = []) {
        if (!root) return { positions: [], suffix: null };
        const candidates = Array.isArray(suffixCandidates) && suffixCandidates.length
            ? suffixCandidates
            : ['major'];
        const tried = new Set();

        for (const suffix of candidates) {
            if (!suffix) continue;
            const normalized = suffix.toLowerCase();
            if (tried.has(normalized)) continue;
            tried.add(normalized);
            const cacheKey = `${root}_${normalized}`;
            if (this.guitarDiagramCache.has(cacheKey)) {
                const cached = this.guitarDiagramCache.get(cacheKey);
                if (cached.length) return { positions: cached, suffix: normalized };
                continue;
            }

            const positions = await this.fetchGuitarChordPositions(root, normalized);
            if (positions.length) {
                this.storeInCache(this.guitarDiagramCache, cacheKey, positions, this.guitarDiagramCacheLimit);
                return { positions, suffix: normalized };
            }
        }

        return { positions: [], suffix: null };
    }

    async fetchGuitarChordPositions(root, suffix) {
        const encodedRoot = encodeURIComponent(root);
        const encodedSuffix = encodeURIComponent(suffix);
        const path = `/static/js/datas/guitar-chords-db-json/${encodedRoot}/${encodedSuffix}.json`;
        try {
            const res = await fetch(path);
            if (!res.ok) {
                if (res.status === 404) {
                    return [];
                }
                throw new Error(`Failed to load chord diagram (${res.status})`);
            }
            const json = await res.json();
            return Array.isArray(json?.positions) ? json.positions : [];
        } catch (err) {
            console.warn('[ChordDiagram] Load failed:', err);
            return [];
        }
    }

    renderGuitarDiagram(chord, label) {
        if (!this.chordDiagramEl) {
            this.chordDiagramEl = document.getElementById('mobileChordDiagram');
        }
        if (!this.chordDiagramEl) return;

        const root = this.normalizeNoteName(chord.root);
        const suffixCandidates = Array.isArray(chord.suffixCandidates) && chord.suffixCandidates.length
            ? chord.suffixCandidates
            : [this.getSuffixForQuality(chord.quality)];
        const preferBarre = this.shouldPreferBarreVoicing(chord, label);
        if (!this.hasCachedGuitarDiagram(root, suffixCandidates)) {
            this.chordDiagramEl.innerHTML = '<p class="mobile-text-muted">Loading chord diagram…</p>';
        }

        this.loadGuitarChordPositions(root, suffixCandidates)
            .then(({ positions }) => {
                if (!positions.length) {
                    this.setChordDiagramMessage('Diagram unavailable for this chord.');
                    return;
                }

                const selection = this.pickGuitarPosition(positions, { preferBarre, label });
                if (!selection) {
                    this.setChordDiagramMessage('Diagram unavailable for this chord.');
                    return;
                }

                const { position, frets, minFret, maxFret } = selection;
                if (!frets || frets.length !== 6) {
                    this.setChordDiagramMessage('Diagram unavailable for this chord.');
                    return;
                }

                const { baseFret, rows } = this.determineFretWindow(frets, position, minFret, maxFret);
                const fingers = this.parseFingerString(position.fingers);

                const relativeFrets = frets.map(fret => {
                    if (fret <= 0) return fret;
                    return Math.max(1, fret - baseFret + 1);
                });

                const builder = this.getGuitarDiagramBuilder();
                const svg = builder.build({
                    frets: relativeFrets,
                    fingers,
                    baseFret
                }, { rows });

                const wrapper = document.createElement('div');
                wrapper.className = 'guitar-diagram';

                const labelEl = document.createElement('div');
                labelEl.className = 'mobile-chord-diagram-label';
                labelEl.textContent = label;
                wrapper.appendChild(labelEl);

                const svgContainer = document.createElement('div');
                svgContainer.className = 'guitar-svg-wrapper';
                svgContainer.appendChild(svg);
                wrapper.appendChild(svgContainer);

                const fretLabelEl = document.createElement('div');
                fretLabelEl.className = 'guitar-fret-label';
                fretLabelEl.textContent = baseFret > 1 ? `Fret ${baseFret}` : 'Open position';
                wrapper.appendChild(fretLabelEl);

                this.chordDiagramEl.innerHTML = '';
                this.chordDiagramEl.appendChild(wrapper);
            })
            .catch(err => {
                console.warn('[ChordDiagram] Guitar render failed:', err);
                this.setChordDiagramMessage('Diagram unavailable for this chord.');
            });
    }

    renderPianoDiagram(chord, label) {
        const rootIndex = this.getNoteIndex(chord.root);
        if (rootIndex === -1) {
            this.setChordDiagramMessage('Diagram unavailable for this chord.');
            return;
        }
        const intervals = PIANO_INTERVALS[chord.quality] || PIANO_INTERVALS.major;
        const notes = intervals.map(offset => (rootIndex + offset) % 12);

        const whiteKeysHTML = WHITE_KEYS.map(note => {
            const noteIndex = NOTE_NAMES.indexOf(note);
            const active = notes.includes(noteIndex);
            return `<div class="piano-white-key${active ? ' active' : ''}"><span>${note}</span></div>`;
        }).join('');

        const whiteWidth = 100 / WHITE_KEYS.length;
        const blackKeysHTML = BLACK_KEYS.map(entry => {
            const noteIndex = NOTE_NAMES.indexOf(entry.note);
            if (noteIndex === -1) return '';
            const active = notes.includes(noteIndex);
            const left = ((entry.anchor + 1) * whiteWidth) - (whiteWidth * 0.35);
            return `<div class="piano-black-key${active ? ' active' : ''}" style="left:${left}%"></div>`;
        }).join('');

        this.chordDiagramEl.innerHTML = `
            <div class="mobile-chord-diagram-label">${label}</div>
            <div class="piano-diagram">
                <div class="piano-wrapper">
                    <div class="piano-white-keys">${whiteKeysHTML}</div>
                    <div class="piano-black-keys">${blackKeysHTML}</div>
                </div>
            </div>
        `;
    }

    renderGuitarDiagramInElement(chord, label, targetElement) {
        if (!targetElement) return;

        const root = this.normalizeNoteName(chord.root);
        const suffixCandidates = Array.isArray(chord.suffixCandidates) && chord.suffixCandidates.length
            ? chord.suffixCandidates
            : [this.getSuffixForQuality(chord.quality)];
        const preferBarre = this.shouldPreferBarreVoicing(chord, label);

        if (!this.hasCachedGuitarDiagram(root, suffixCandidates)) {
            targetElement.innerHTML = '<p class="mobile-text-muted">Loading…</p>';
        }

        this.loadGuitarChordPositions(root, suffixCandidates)
            .then(({ positions }) => {
                if (!positions.length) {
                    targetElement.innerHTML = '<p class="mobile-text-muted">—</p>';
                    return;
                }

                const selection = this.pickGuitarPosition(positions, { preferBarre, label });
                if (!selection) {
                    targetElement.innerHTML = '<p class="mobile-text-muted">—</p>';
                    return;
                }

                const { position, frets, minFret, maxFret } = selection;
                if (!frets || frets.length !== 6) {
                    targetElement.innerHTML = '<p class="mobile-text-muted">—</p>';
                    return;
                }

                const { baseFret, rows } = this.determineFretWindow(frets, position, minFret, maxFret);
                const fingers = this.parseFingerString(position.fingers);

                const relativeFrets = frets.map(fret => {
                    if (fret <= 0) return fret;
                    return Math.max(1, fret - baseFret + 1);
                });

                const builder = this.getGuitarDiagramBuilder();
                const svg = builder.build({
                    frets: relativeFrets,
                    fingers,
                    baseFret
                }, { rows });

                const wrapper = document.createElement('div');
                wrapper.className = 'guitar-diagram';

                const labelEl = document.createElement('div');
                labelEl.className = 'mobile-chord-diagram-label';
                labelEl.textContent = label;
                wrapper.appendChild(labelEl);

                const svgContainer = document.createElement('div');
                svgContainer.className = 'guitar-svg-wrapper';
                svgContainer.appendChild(svg);
                wrapper.appendChild(svgContainer);

                const fretLabelEl = document.createElement('div');
                fretLabelEl.className = 'guitar-fret-label';
                fretLabelEl.textContent = baseFret > 1 ? `Fret ${baseFret}` : 'Open position';
                wrapper.appendChild(fretLabelEl);

                targetElement.innerHTML = '';
                targetElement.appendChild(wrapper);
            })
            .catch(err => {
                console.warn('[ChordDiagram] Guitar render failed:', err);
                targetElement.innerHTML = '<p class="mobile-text-muted">—</p>';
            });
    }

    renderPianoDiagramInElement(chord, label, targetElement) {
        if (!targetElement) return;

        const rootIndex = this.getNoteIndex(chord.root);
        if (rootIndex === -1) {
            targetElement.innerHTML = '<p class="mobile-text-muted">—</p>';
            return;
        }
        const intervals = PIANO_INTERVALS[chord.quality] || PIANO_INTERVALS.major;
        const notes = intervals.map(offset => (rootIndex + offset) % 12);

        const whiteKeysHTML = WHITE_KEYS.map(note => {
            const noteIndex = NOTE_NAMES.indexOf(note);
            const active = notes.includes(noteIndex);
            return `<div class="piano-white-key${active ? ' active' : ''}"><span>${note}</span></div>`;
        }).join('');

        const whiteWidth = 100 / WHITE_KEYS.length;
        const blackKeysHTML = BLACK_KEYS.map(entry => {
            const noteIndex = NOTE_NAMES.indexOf(entry.note);
            if (noteIndex === -1) return '';
            const active = notes.includes(noteIndex);
            const left = ((entry.anchor + 1) * whiteWidth) - (whiteWidth * 0.35);
            return `<div class="piano-black-key${active ? ' active' : ''}" style="left:${left}%"></div>`;
        }).join('');

        targetElement.innerHTML = `
            <div class="mobile-chord-diagram-label">${label}</div>
            <div class="piano-diagram">
                <div class="piano-wrapper">
                    <div class="piano-white-keys">${whiteKeysHTML}</div>
                    <div class="piano-black-keys">${blackKeysHTML}</div>
                </div>
            </div>
        `;
    }

    storeInCache(map, key, value, limit = 10) {
        if (!map) return;
        if (map.has(key)) map.delete(key);
        map.set(key, value);
        while (map.size > limit) {
            const oldest = map.keys().next().value;
            map.delete(oldest);
        }
    }

    setChordCache(key, chords) {
        if (!key || !Array.isArray(chords)) return;
        this.storeInCache(this.chordDataCache, key, this.cloneChordArray(chords), this.chordDataCacheLimit);
    }

    cloneChordArray(arr) {
        return Array.isArray(arr) ? arr.map(ch => ({ ...ch })) : [];
    }

    // ---- Chord naming: simple triads or the detailed names (A7, Bm7...) ----
    // The server stores both names on every segment ({chord, simple}) with the same
    // boundaries, so switching never changes where chords fall.
    getChordDetail() {
        try { return localStorage.getItem('stemtube_chord_detail') === 'detailed' ? 'detailed' : 'simple'; }
        catch (e) { return 'simple'; }
    }

    setChordList(list) {
        this.rawChords = Array.isArray(list) ? list : [];
        const simple = this.getChordDetail() === 'simple';
        const out = [];
        this.rawChords.forEach(entry => {
            const name = (simple && entry.simple) ? entry.simple : entry.chord;
            if (out.length && out[out.length - 1].chord === name) return;
            out.push({ ...entry, chord: name });
        });
        this.chords = out;
    }

    setupChordDetailToggle() {
        const btn = document.getElementById('mobileChordDetailBtn');
        if (!btn) return;
        const refresh = () => {
            btn.innerHTML = '<i class="fas fa-music"></i> ' + (this.getChordDetail() === 'simple' ? 'Simple' : 'Detailed');
        };
        if (!this._chordDetailWired) {
            this._chordDetailWired = true;
            btn.addEventListener('click', () => {
                const next = this.getChordDetail() === 'simple' ? 'detailed' : 'simple';
                try { localStorage.setItem('stemtube_chord_detail', next); } catch (e) {}
                refresh();
                if (this.rawChords && this.rawChords.length) {
                    this.setChordList(this.rawChords);
                    this.preloadChordDiagrams();
                    this.displayChords();
                }
            });
        }
        refresh();
    }

    parseFrets(fretsString) {
        if (!fretsString) return null;
        const result = [];
        for (let i = 0; i < fretsString.length && result.length < 6; i++) {
            const char = fretsString[i];
            if (char === 'x' || char === 'X') {
                result.push(-1);
            } else if (/[0-9]/.test(char)) {
                result.push(parseInt(char, 10));
            } else if (/[a-z]/i.test(char)) {
                result.push(this.fretLetterToNumber(char));
            }
        }
        while (result.length < 6) result.push(0);
        return result;
    }

    fretLetterToNumber(char) {
        if (!char) return 0;
        const lower = char.toLowerCase();
        const code = lower.charCodeAt(0);
        if (code < 97 || code > 122) return 0;
        return 10 + (code - 97);
    }

    parseFingerString(fingerString) {
        if (!fingerString) return Array(6).fill(0);
        const result = [];
        for (let i = 0; i < fingerString.length && result.length < 6; i++) {
            const char = fingerString[i];
            result.push(/[0-9]/.test(char) ? parseInt(char, 10) : 0);
        }
        while (result.length < 6) result.push(0);
        return result;
    }

    pickGuitarPosition(positions, options = {}) {
        if (!Array.isArray(positions) || !positions.length) return null;
        let best = null;
        let bestScore = Infinity;
        const preferBarre = Boolean(options.preferBarre);
        const label = (options.label || '').trim().toLowerCase();
        const forceBarreLabel = ['bm', 'f#m', 'g#m', 'bbm', 'abm', 'b#m'].includes(label);

        positions.forEach(position => {
            const frets = this.parseFrets(position.frets);
            if (!Array.isArray(frets) || frets.length !== 6) return;
            const positive = frets.filter(f => f > 0);
            if (!positive.length) return;
            const minFret = Math.min(...positive);
            const maxFret = Math.max(...positive);
            const span = maxFret - minFret;
            const effectiveBase = Math.min(this.getBaseFret(position, minFret), minFret);
            const muted = frets.filter(f => f < 0).length;
            const open = frets.filter(f => f === 0).length;
            const hasBarre = typeof position.barres !== 'undefined';
            let score = (span * 3) + effectiveBase + (muted * 0.25) - (open * 0.1);
            if (preferBarre || forceBarreLabel) {
                score += open * 1.5;
                if (effectiveBase < 2) score += 3;
                if (effectiveBase < 4) score += 2;
                if (!hasBarre) score += 6;
                if ((open > 0 || effectiveBase <= 2) && !hasBarre) score += 4;
                if (hasBarre) score -= 2;
            } else {
                score -= open * 0.2;
            }
            if (score < bestScore) {
                bestScore = score;
                best = { position, frets, minFret, maxFret };
            }
        });

        if (best) return best;
        const fallback = positions[0];
        return fallback ? { position: fallback, frets: this.parseFrets(fallback.frets) || [], minFret: 1, maxFret: 4 } : null;
    }

    getBaseFret(position, fallback = null) {
        const raw = parseInt(position?.baseFret || position?.basefret || 'NaN', 10);
        if (Number.isFinite(raw) && raw > 0) return raw;
        if (Number.isFinite(fallback) && fallback > 0) return fallback;
        return 1;
    }

    determineFretWindow(frets, position, minFret = null, maxFret = null) {
        const positive = frets.filter(f => f > 0);
        if (!positive.length) return { baseFret: 1, rows: 4 };
        const minVal = Number.isFinite(minFret) ? minFret : Math.min(...positive);
        const maxVal = Number.isFinite(maxFret) ? maxFret : Math.max(...positive);
        const rawBase = this.getBaseFret(position, minVal) || minVal;
        let baseFret = Math.min(rawBase, minVal);
        const maxRows = 6;
        const minRows = 4;

        while ((maxVal - baseFret + 1) > maxRows) {
            baseFret += 1;
        }

        let rows = maxVal - baseFret + 1;
        if (rows < minRows) rows = minRows;
        if (rows > maxRows) rows = maxRows;
        return { baseFret, rows };
    }

    async regenerateChords() {
        const targetId = this.currentExtractionVideoId || this.currentExtractionId;
        if (!targetId) {
            return alert('Load a track before regenerating chords.');
        }
        if (this.chordRegenerating) return;
        const btn = document.getElementById('mobileRegenerateChords');
        const original = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Regenerating...';
        }
        this.chordRegenerating = true;
        try {
            const url = `/api/extractions/${targetId}/chords/regenerate`;
            const res = await fetch(url, { method: 'POST' });
            const data = await res.json();
            if (!res.ok || data.error) {
                throw new Error(data.error || ('HTTP ' + res.status));
            }
            const payload = Array.isArray(data.chords) ? data.chords : data.chords_data;
            let parsed = payload;
            if (typeof payload === 'string') {
                parsed = JSON.parse(payload);
            }
            if (!Array.isArray(parsed)) {
                throw new Error('Chord data missing from response');
            }
            this.setChordList(parsed);
            if (typeof data.beat_offset === 'number') {
                this.beatOffset = data.beat_offset;
            }
            if (this.currentExtractionData) {
                this.currentExtractionData.chords_data = JSON.stringify(parsed);
                if (typeof data.beat_offset === 'number') {
                    this.currentExtractionData.beat_offset = data.beat_offset;
                }
            }
            if (this.currentExtractionId) {
                this.setChordCache(this.currentExtractionId, parsed);
            }
            this.displayChords();
            this.initGridView2Popup();
            alert('Chords regenerated successfully!');
        } catch (error) {
            console.error('[Chords] Regeneration failed:', error);
            alert('Chord regeneration failed: ' + error.message);
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = original;
            }
            this.chordRegenerating = false;
        }
    }

    /**
     * Parse a video title into artist and track components
     */
    parseTitle(title) {
        if (!title) return { artist: '', track: '' };

        let cleanTitle = title;

        // Remove common YouTube suffixes
        const patterns = [
            /\s*[\(\[]\s*(Official\s*)?(Music\s*)?(Video|Audio|Lyrics?|Visualizer|Clip)\s*[\)\]]/gi,
            /\s*[\(\[]\s*(HD|HQ|4K|1080p|720p)\s*[\)\]]/gi,
            /\s*[\(\[]\s*(Live|Acoustic|Remix|Cover|Version)\s*[\)\]]/gi,
            /\s*[\(\[]\s*\d{4}\s*[\)\]]/gi
        ];

        for (const pattern of patterns) {
            cleanTitle = cleanTitle.replace(pattern, '');
        }

        cleanTitle = cleanTitle.trim();

        // Split on " - "
        if (cleanTitle.includes(' - ')) {
            const parts = cleanTitle.split(' - ', 2);
            return {
                artist: parts[0].trim(),
                track: parts[1].trim()
            };
        }

        // No separator - return full title as track
        return { artist: '', track: cleanTitle };
    }

    /**
     * Show two-phase dialog for lyrics regeneration (mobile version).
     * Phase 1: Search form (artist/track inputs)
     * Phase 2: Track selection from LRCLIB results
     */
    showLyricsDialog() {
        return new Promise((resolve) => {
            const title = this.currentExtractionData?.title || '';
            const parsed = this.parseTitle(title);

            const overlay = document.createElement('div');
            overlay.className = 'lyrics-dialog-overlay';
            document.body.appendChild(overlay);

            const stopPropagation = (e) => { e.stopPropagation(); };
            overlay.addEventListener('keydown', stopPropagation);
            overlay.addEventListener('keyup', stopPropagation);
            overlay.addEventListener('keypress', stopPropagation);

            const cleanup = () => {
                overlay.removeEventListener('keydown', stopPropagation);
                overlay.removeEventListener('keyup', stopPropagation);
                overlay.removeEventListener('keypress', stopPropagation);
                overlay.remove();
            };

            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) {
                    cleanup();
                    resolve(null);
                }
            });

            let selectedTrackId = null;

            // --- Phase 1: Search form ---
            const showPhase1 = (prefillArtist, prefillTrack) => {
                overlay.innerHTML = `
                    <div class="lyrics-dialog">
                        <h3>Regenerate Lyrics</h3>
                        <p class="lyrics-dialog-hint">Edit artist and track to search LRCLIB:</p>

                        <div class="lyrics-dialog-field">
                            <label for="lyrics-artist-m">Artist</label>
                            <input type="text" id="lyrics-artist-m" value="${this.escapeHtml(prefillArtist)}" placeholder="e.g. The Police">
                        </div>

                        <div class="lyrics-dialog-field">
                            <label for="lyrics-track-m">Track</label>
                            <input type="text" id="lyrics-track-m" value="${this.escapeHtml(prefillTrack)}" placeholder="e.g. So Lonely">
                        </div>

                        <div class="lyrics-dialog-buttons">
                            <button class="lyrics-dialog-btn lyrics-dialog-cancel">Cancel</button>
                            <button class="lyrics-dialog-btn lyrics-dialog-whisper">Whisper Only</button>
                            <button class="lyrics-dialog-btn lyrics-dialog-search primary">Search LRCLIB</button>
                        </div>
                    </div>
                `;

                setTimeout(() => {
                    const artistInput = overlay.querySelector('#lyrics-artist-m');
                    if (artistInput) artistInput.focus();
                }, 100);

                overlay.querySelector('.lyrics-dialog-cancel').addEventListener('click', () => {
                    cleanup();
                    resolve(null);
                });

                overlay.querySelector('.lyrics-dialog-whisper').addEventListener('click', () => {
                    cleanup();
                    resolve({ artist: '', track: '', forceWhisper: true, lrclibId: null, syncWithWhisper: true });
                });

                const doSearch = () => {
                    const artist = overlay.querySelector('#lyrics-artist-m').value.trim();
                    const track = overlay.querySelector('#lyrics-track-m').value.trim();
                    if (!artist && !track) return;
                    showSearching(artist, track);
                };

                overlay.querySelector('.lyrics-dialog-search').addEventListener('click', doSearch);

                const handleKeydown = (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        doSearch();
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cleanup();
                        resolve(null);
                    }
                };
                overlay.addEventListener('keydown', handleKeydown);
            };

            // --- Searching state ---
            const showSearching = async (artist, track) => {
                const query = (artist + ' ' + track).trim();
                overlay.innerHTML = `
                    <div class="lyrics-dialog">
                        <h3>Searching LRCLIB</h3>
                        <div class="lyrics-dialog-spinner">
                            <i class="fas fa-spinner fa-spin"></i>
                            <span>Searching for: ${this.escapeHtml(query)}</span>
                        </div>
                    </div>
                `;

                try {
                    const headers = { 'Content-Type': 'application/json' };
                    if (this.csrfToken) headers['X-CSRF-Token'] = this.csrfToken;

                    const response = await fetch('/api/lyrics/search', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers,
                        body: JSON.stringify({ artist, track })
                    });

                    if (!response.ok) {
                        const errText = await response.text();
                        throw new Error('HTTP ' + response.status + ': ' + errText);
                    }

                    const data = await response.json();
                    if (data.error) throw new Error(data.error);

                    showPhase2(artist, track, data.results || []);

                } catch (err) {
                    overlay.innerHTML = `
                        <div class="lyrics-dialog">
                            <h3>Search Failed</h3>
                            <p class="lyrics-dialog-hint" style="color: #f44336;">${this.escapeHtml(err.message)}</p>
                            <div class="lyrics-dialog-buttons">
                                <button class="lyrics-dialog-btn lyrics-dialog-back">Back</button>
                            </div>
                        </div>
                    `;
                    overlay.querySelector('.lyrics-dialog-back').addEventListener('click', () => {
                        showPhase1(artist, track);
                    });
                }
            };

            // --- Phase 2: Track selection ---
            const showPhase2 = (artist, track, results) => {
                selectedTrackId = null;

                const badgeHtml = (r) => {
                    if (r.has_synced) return '<span class="lyrics-dialog-track-badge badge-synced" title="Line-synced lyrics">L</span>';
                    if (r.has_plain) return '<span class="lyrics-dialog-track-badge badge-plain" title="Text only - timed by Whisper">T</span>';
                    return '<span class="lyrics-dialog-track-badge badge-unknown" title="Unknown">?</span>';
                };

                const formatDuration = (seconds) => {
                    const total = Math.round(Number(seconds) || 0);
                    if (total <= 0) return '';
                    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
                };

                const detailsHtml = (r) => {
                    const parts = [];
                    if (r.album_name) parts.push(this.escapeHtml(r.album_name));
                    const duration = formatDuration(r.duration);
                    if (duration) parts.push(duration);
                    return parts.length ? '<span class="lyrics-dialog-track-album">' + parts.join(' · ') + '</span>' : '';
                };

                let resultsHtml = '';
                if (results.length === 0) {
                    resultsHtml = '<p class="lyrics-dialog-hint">No results found. Try different search terms, or transcribe with Whisper only.</p>';
                } else {
                    resultsHtml = '<div class="lyrics-dialog-results">';
                    results.forEach((r, i) => {
                        resultsHtml += `
                            <div class="lyrics-dialog-track${i === 0 ? ' selected' : ''}" data-track-id="${r.track_id}" data-synced="${r.has_synced ? '1' : '0'}">
                                <span class="lyrics-dialog-track-radio">${i === 0 ? '\u25CF' : '\u25CB'}</span>
                                <div class="lyrics-dialog-track-info">
                                    <span class="lyrics-dialog-track-name">${this.escapeHtml(r.track_name)}</span>
                                    <span class="lyrics-dialog-track-artist">${this.escapeHtml(r.artist_name)}</span>
                                    ${detailsHtml(r)}
                                </div>
                                ${badgeHtml(r)}
                            </div>
                        `;
                    });
                    resultsHtml += '</div>';
                    selectedTrackId = results[0].track_id;
                }

                const buttonsHtml = results.length === 0
                    ? `
                            <button class="lyrics-dialog-btn lyrics-dialog-back">Back</button>
                            <button class="lyrics-dialog-btn lyrics-dialog-whisper primary">Whisper Only</button>`
                    : `
                            <button class="lyrics-dialog-btn lyrics-dialog-back">Back</button>
                            <button class="lyrics-dialog-btn lyrics-dialog-lrclib-timing"${results[0].has_synced ? '' : ' disabled'} title="Use LRCLIB line timing, words spread inside each line">LRCLIB timing</button>
                            <button class="lyrics-dialog-btn lyrics-dialog-submit primary" title="Align LRCLIB text on Whisper word timings">LRCLIB + Whisper sync</button>`;

                overlay.innerHTML = `
                    <div class="lyrics-dialog lyrics-dialog-phase2">
                        <h3>Select Track</h3>
                        <p class="lyrics-dialog-hint">Results for: ${this.escapeHtml(artist)} - ${this.escapeHtml(track)}</p>
                        ${resultsHtml}
                        <div class="lyrics-dialog-buttons">${buttonsHtml}
                        </div>
                    </div>
                `;

                const lrclibTimingBtn = overlay.querySelector('.lyrics-dialog-lrclib-timing');
                const submitBtn = overlay.querySelector('.lyrics-dialog-submit');
                const whisperBtn = overlay.querySelector('.lyrics-dialog-whisper');

                overlay.querySelectorAll('.lyrics-dialog-track').forEach(row => {
                    row.addEventListener('click', () => {
                        overlay.querySelectorAll('.lyrics-dialog-track').forEach(r => {
                            r.classList.remove('selected');
                            r.querySelector('.lyrics-dialog-track-radio').textContent = '\u25CB';
                        });
                        row.classList.add('selected');
                        row.querySelector('.lyrics-dialog-track-radio').textContent = '\u25CF';
                        selectedTrackId = parseInt(row.dataset.trackId);
                        // LRCLIB line timing only exists for synced records
                        if (lrclibTimingBtn) lrclibTimingBtn.disabled = row.dataset.synced !== '1';
                    });
                });

                overlay.querySelector('.lyrics-dialog-back').addEventListener('click', () => {
                    showPhase1(artist, track);
                });

                if (lrclibTimingBtn) {
                    lrclibTimingBtn.addEventListener('click', () => {
                        if (!selectedTrackId || lrclibTimingBtn.disabled) return;
                        cleanup();
                        resolve({ artist, track, forceWhisper: false, lrclibId: selectedTrackId, syncWithWhisper: false });
                    });
                }

                if (submitBtn) {
                    submitBtn.addEventListener('click', () => {
                        if (!selectedTrackId) return;
                        cleanup();
                        resolve({ artist, track, forceWhisper: false, lrclibId: selectedTrackId, syncWithWhisper: true });
                    });
                }

                if (whisperBtn) {
                    whisperBtn.addEventListener('click', () => {
                        cleanup();
                        resolve({ artist, track, forceWhisper: true, lrclibId: null, syncWithWhisper: true });
                    });
                }

                const handleKeydown = (e) => {
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        cleanup();
                        resolve(null);
                    }
                };
                overlay.addEventListener('keydown', handleKeydown);
            };

            showPhase1(parsed.artist, parsed.track);
        });
    }

    /**
     * Map source identifiers to human-readable labels
     */
    getSourceLabel(source) {
        const labels = {
            'lrclib+whisper': 'LRCLIB + Whisper',
            'lrclib': 'LRCLIB (line timing)',
            'whisper': 'Whisper AI'
        };
        return labels[source] || source;
    }

    /**
     * Handle lyrics progress updates from SocketIO
     */
    onLyricsProgress(data) {
        if (!this.lyricsRegenerating) return;
        const btn = document.getElementById('mobileRegenerateLyrics');
        if (!btn) return;
        // Server messages are already human-readable (e.g. "Searching LRCLIB: A - T");
        // the raw step name is only a fallback
        const display = data.message || data.step || '';
        btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${this.escapeHtml(display)}`;
    }

    /**
     * Regenerate lyrics with LRCLIB search dialog and progress feedback
     */
    async regenerateLyrics() {
        if (!this.currentExtractionId) {
            console.error('[Lyrics] No extraction ID');
            return alert('No track loaded');
        }

        const btn = document.getElementById('mobileRegenerateLyrics');
        if (!btn) {
            console.error('[Lyrics] Button not found');
            return;
        }

        // Show dialog to get artist/track and source preference
        const dialogResult = await this.showLyricsDialog();
        if (!dialogResult) {
            console.log('[Lyrics] Dialog cancelled');
            return;
        }

        console.log('[Lyrics] Regenerating lyrics with:', dialogResult);

        const orig = btn.innerHTML;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Regenerating...';
        btn.disabled = true;
        this.lyricsRegenerating = true;

        try {
            const url = '/api/extractions/' + this.currentExtractionId + '/lyrics/regenerate';
            console.log('[Lyrics] Fetching:', url);

            const res = await fetch(url, {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': this.csrfToken
                },
                body: JSON.stringify({
                    artist: dialogResult.artist,
                    track: dialogResult.track,
                    force_whisper: dialogResult.forceWhisper,
                    lrclib_id: dialogResult.lrclibId || null,
                    sync_with_whisper: dialogResult.syncWithWhisper
                })
            });

            console.log('[Lyrics] Response status:', res.status);

            if (!res.ok) {
                const errorText = await res.text();
                throw new Error('HTTP ' + res.status + ': ' + errorText);
            }

            const data = await res.json();
            console.log('[Lyrics] Response data:', data);

            if (data.error) throw new Error(data.error);

            const lyricsData = data.lyrics || data.lyrics_data;

            if (lyricsData) {
                this.lyrics = typeof lyricsData === 'string' ? JSON.parse(lyricsData) : lyricsData;
                const source = data.source || 'unknown';
                console.log('[Lyrics] Loaded', this.lyrics.length, 'segments from source:', source);
                this.displayLyrics();
                // Update extraction data so jam guests get lyrics on join
                if (this.currentExtractionData) {
                    this.currentExtractionData.lyrics_data = this.lyrics;
                }

                // Build success message with source info and alignment stats
                const sourceLabel = this.getSourceLabel(source);
                let message = `Lyrics loaded (${sourceLabel}): ${this.lyrics.length} segments`;
                if (data.language) {
                    message += `\nLanguage: ${data.language}`;
                }

                const stats = data.alignment_stats;
                if (stats && stats.match_rate !== undefined) {
                    message += `\n\nSync statistics:`;
                    message += `\n- Words matched: ${stats.matched_words}/${stats.total_words}`;
                    message += `\n- Match rate: ${stats.match_rate}%`;
                }

                alert(message);
            } else {
                console.warn('[Lyrics] No lyrics data in response');
                alert('Lyrics regeneration completed but no data returned');
            }
        } catch (error) {
            console.error('[Lyrics] Regeneration failed:', error);
            alert('Lyrics regeneration failed: ' + error.message);
        } finally {
            this.lyricsRegenerating = false;
            btn.innerHTML = orig;
            btn.disabled = false;
        }
    }

    displayLyrics() {
        // The chord timeline carries the lyrics lane: rebuild it when lyrics arrive after
        // the chords (load order) or change (regeneration).
        if (this.chords && this.chords.length && this.chordTrackElement) {
            try { this.displayChords(); } catch (e) { console.warn('[Chords] lane refresh failed:', e); }
        }
        const container = document.getElementById('mobileLyricsDisplay');
        if (!container) {
            console.warn('[Lyrics] Container not found');
            return;
        }

        this.lyricsContainer = container;

        if (!this.lyrics.length) {
            container.innerHTML = '<p class="mobile-lyrics-placeholder">No lyrics available. Generate lyrics to see them here.</p>';
            this.detachLyricsScrollHandlers();
            this.lyricLineElements = [];
            this.activeLyricIndex = -1;
            this.lyricsUserScrolling = false;
            if (this.lyricsScrollResumeTimer) {
                clearTimeout(this.lyricsScrollResumeTimer);
                this.lyricsScrollResumeTimer = null;
            }
            return;
        }

        console.log('[Lyrics] Rendering', this.lyrics.length, 'segments with word-level timing');
        container.innerHTML = '';
        this.lyricLineElements = [];
        this.activeLyricIndex = -1;
        this.cancelLyricsScrollAnimation();
        this.attachLyricsScrollHandlers();

        // Reset scroll position
        container.scrollTop = 0;

        // Build chord lookup for songbook display
        const chordLookup = this.buildChordLookupForLyrics();

        // Create a line for each segment
        this.lyrics.forEach((segment, index) => {
            const lineDiv = document.createElement('div');
            lineDiv.className = 'mobile-lyrics-line';
            lineDiv.dataset.index = index;
            lineDiv.dataset.start = segment.start || 0;
            lineDiv.dataset.end = segment.end || 0;

            // Add timestamp
            const timeSpan = document.createElement('span');
            timeSpan.className = 'mobile-lyrics-time';
            timeSpan.textContent = this.formatTime(segment.start || 0);
            lineDiv.appendChild(timeSpan);

            // Add text container for words with chord annotations (songbook style)
            const textContainer = document.createElement('div');
            textContainer.className = 'mobile-lyrics-text songbook-style';

            // If we have word-level timestamps, render words with chord annotations
            if (segment.words && segment.words.length > 0) {
                segment.words.forEach((wordData, wordIndex) => {
                    const wordWrapper = document.createElement('span');
                    wordWrapper.className = 'mobile-lyrics-word-wrapper';

                    // Check if there's a chord change at this word
                    const chordInfo = this.findChordAtTime(wordData.start, chordLookup);
                    if (chordInfo && chordInfo.isChange) {
                        const chordLabel = document.createElement('span');
                        chordLabel.className = 'mobile-lyrics-chord';
                        chordLabel.dataset.originalChord = chordInfo.chord;
                        chordLabel.dataset.chordTime = chordInfo.timestamp;
                        chordLabel.textContent = this.transposeChord(chordInfo.chord, this.currentPitchShift);
                        wordWrapper.appendChild(chordLabel);
                    }

                    const wordSpan = document.createElement('span');
                    wordSpan.className = 'mobile-lyrics-word';
                    wordSpan.dataset.wordIndex = wordIndex;
                    wordSpan.dataset.start = wordData.start || 0;
                    wordSpan.dataset.end = wordData.end || 0;
                    wordSpan.textContent = wordData.word;

                    wordWrapper.appendChild(wordSpan);
                    textContainer.appendChild(wordWrapper);
                });
                console.log('[Lyrics] Line', index, 'rendered with', segment.words.length, 'words (songbook style)');
            } else {
                // Fallback: no word timestamps, check for chord at line start
                const chordInfo = this.findChordAtTime(segment.start, chordLookup);
                if (chordInfo) {
                    const chordLabel = document.createElement('span');
                    chordLabel.className = 'mobile-lyrics-chord';
                    chordLabel.dataset.originalChord = chordInfo.chord;
                    chordLabel.textContent = this.transposeChord(chordInfo.chord, this.currentPitchShift);
                    textContainer.appendChild(chordLabel);
                }
                const textSpan = document.createElement('span');
                textSpan.textContent = segment.text || '';
                textContainer.appendChild(textSpan);
                console.log('[Lyrics] Line', index, 'rendered without word timing (fallback)');
            }

            lineDiv.appendChild(textContainer);

            // Click to seek
            lineDiv.addEventListener('click', () => {
                console.log('[Lyrics] Seek to', segment.start);
                this.seek(segment.start || 0);
            });

            container.appendChild(lineDiv);
        });

        this.lyricLineElements = Array.from(container.querySelectorAll('.mobile-lyrics-line'));
        this.applyLyricLineStates(this.activeLyricIndex);
        console.log('[Lyrics] Rendered', this.lyrics.length, 'lines with songbook-style chord annotations');
    }

    buildChordLookupForLyrics() {
        // Build a sorted list of chord changes with timestamps
        if (!this.chords || this.chords.length === 0) return [];

        const lookup = [];
        let lastChord = null;

        this.chords.forEach(chord => {
            const chordName = chord.chord || '';
            const timestamp = chord.timestamp || 0;

            // Only add if it's a new chord (chord change)
            if (chordName && chordName !== lastChord) {
                lookup.push({
                    chord: chordName,
                    timestamp: timestamp,
                    isChange: true
                });
                lastChord = chordName;
            }
        });

        return lookup;
    }

    findChordAtTime(time, chordLookup) {
        if (!chordLookup || chordLookup.length === 0) return null;

        // Find the chord that starts closest to (and before or at) this time
        // with a tolerance window for matching
        const tolerance = 0.5; // 500ms tolerance

        for (let i = chordLookup.length - 1; i >= 0; i--) {
            const chordInfo = chordLookup[i];
            const diff = time - chordInfo.timestamp;

            // Chord starts within tolerance before or at the word
            if (diff >= -tolerance && diff <= tolerance) {
                // Mark as already used to avoid duplicates
                if (!chordInfo.used) {
                    chordInfo.used = true;
                    return chordInfo;
                }
            }
        }

        return null;
    }

    updateLyricsChordTransposition() {
        // Update all chord labels in lyrics when pitch changes
        const chordLabels = document.querySelectorAll('.mobile-lyrics-chord');
        chordLabels.forEach(label => {
            const originalChord = label.dataset.originalChord;
            if (originalChord) {
                label.textContent = this.transposeChord(originalChord, this.currentPitchShift);
            }
        });
    }

    updateActiveLyric() {
        if (!this.lyrics.length || !this.lyricsContainer) return;

        const currentTime = this.currentTime;
        const segmentIndex = this.findCurrentLyricIndex(currentTime);

        if (segmentIndex === -1) {
            if (this.activeLyricIndex !== -1) {
                this.clearWordHighlights(this.activeLyricIndex);
                this.activeLyricIndex = -1;
            }
            return;
        }

        if (segmentIndex !== this.activeLyricIndex) {
            this.clearWordHighlights(this.activeLyricIndex);
            this.activeLyricIndex = segmentIndex;
            this.applyLyricLineStates(segmentIndex);
            this.scrollLyricsToIndex(segmentIndex);
        }

        this.highlightLyricWords(segmentIndex, currentTime);

        // Update fullscreen lyrics if open
        this.updateFullscreenLyrics();
    }

    findCurrentLyricIndex(currentTime) {
        if (!this.lyrics.length) return -1;

        const tolerance = 0.2;
        const activeIndex = this.activeLyricIndex;

        if (activeIndex >= 0) {
            const activeSeg = this.lyrics[activeIndex];
            if (activeSeg && currentTime >= (activeSeg.start - tolerance) && currentTime <= (activeSeg.end + tolerance)) {
                return activeIndex;
            }

            if (activeSeg && currentTime > activeSeg.end) {
                for (let i = activeIndex + 1; i < this.lyrics.length; i++) {
                    const seg = this.lyrics[i];
                    if (!seg) continue;
                    if (currentTime < seg.start - tolerance) break;
                    if (currentTime <= seg.end + tolerance) {
                        return i;
                    }
                }
            } else if (activeSeg && currentTime < activeSeg.start) {
                for (let i = activeIndex - 1; i >= 0; i--) {
                    const seg = this.lyrics[i];
                    if (!seg) continue;
                    if (currentTime >= seg.start - tolerance && currentTime <= seg.end + tolerance) {
                        return i;
                    }
                    if (currentTime > seg.end) break;
                }
            }
        }

        for (let i = 0; i < this.lyrics.length; i++) {
            const seg = this.lyrics[i];
            if (!seg) continue;
            if (currentTime >= (seg.start - tolerance) && currentTime <= (seg.end + tolerance)) {
                return i;
            }
            if (currentTime < seg.start) break;
        }

        const lastSegment = this.lyrics[this.lyrics.length - 1];
        if (lastSegment && currentTime > lastSegment.end) {
            return this.lyrics.length - 1;
        }

        return -1;
    }

    applyLyricLineStates(activeIndex) {
        if (!this.lyricLineElements.length) return;

        const pastPreview = this.lyricsPastPreviewCount;
        const futurePreview = this.lyricsFuturePreviewCount;

        this.lyricLineElements.forEach((line, i) => {
            line.classList.remove('recent-past', 'hidden-past', 'hidden-future', 'up-next', 'active', 'past', 'future');

            if (activeIndex === -1) {
                if (i === 0) {
                    line.classList.add('up-next', 'future');
                } else {
                    line.classList.add('future');
                }
                return;
            }

            if (i === activeIndex) {
                line.classList.add('active');
                return;
            }

            if (i < activeIndex) {
                line.classList.add('past');
                if (i >= activeIndex - pastPreview) {
                    line.classList.add('recent-past');
                } else {
                    line.classList.add('hidden-past');
                }
                return;
            }

            line.classList.add('future');
            if (i <= activeIndex + futurePreview) {
                line.classList.add('up-next');
            } else {
                line.classList.add('hidden-future');
            }
        });
    }

    scrollLyricsToIndex(index, immediate = false) {
        if (!this.lyricsContainer || index < 0 || !this.lyricLineElements[index]) return;
        if (window.FollowScroll) {
            // Manual scrolling pauses the follow until the "Now" button is tapped.
            FollowScroll.onResume(this.lyricsContainer, () => { if (this.activeLyricIndex >= 0) this.scrollLyricsToIndex(this.activeLyricIndex, true); });
            if (immediate) FollowScroll.resume(this.lyricsContainer);
            else if (FollowScroll.isPaused(this.lyricsContainer)) return;
        }
        if (!immediate && this.isPlaying && this.lyricsUserScrolling) return;

        const container = this.lyricsContainer;
        const line = this.lyricLineElements[index];

        // Position the active line at 35% from top (slightly above center)
        // This allows users to see upcoming lyrics while keeping current line visible
        const containerHeight = container.clientHeight;
        const targetOffset = containerHeight * 0.35;

        // Calculate target scroll position
        const lineTop = line.offsetTop;
        const lineHeight = line.clientHeight;
        const lineCenterY = lineTop + (lineHeight / 2);

        // Target position to place line center at 35% of viewport
        let targetTop = lineCenterY - targetOffset;

        // Clamp to valid scroll range
        const maxScroll = Math.max(0, container.scrollHeight - containerHeight);
        const clampedTarget = Math.max(0, Math.min(targetTop, maxScroll));

        if (immediate) {
            this.cancelLyricsScrollAnimation();
            this.lyricsAutoScrolling = true;
            if (window.FollowScroll) FollowScroll.scroll(container, clampedTarget); else container.scrollTop = clampedTarget;
            this.lyricsAutoScrolling = false;
            return;
        }

        if (Math.abs(container.scrollTop - clampedTarget) < 1) return;
        this.animateLyricsScroll(clampedTarget);
    }

    animateLyricsScroll(target) {
        if (!this.lyricsContainer) return;

        this.cancelLyricsScrollAnimation();
        this.lyricsAutoScrolling = true;

        const container = this.lyricsContainer;
        const start = container.scrollTop;
        const distance = target - start;

        if (Math.abs(distance) < 0.5) {
            container.scrollTop = target;
            this.lyricsAutoScrolling = false;
            return;
        }

        // Smooth, gentle scroll animation
        const duration = 600;
        const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
        const startTime = performance.now();

        const step = (now) => {
            const progress = Math.min(1, (now - startTime) / duration);
            const eased = easeOutCubic(progress);
            if (window.FollowScroll) {
                if (!FollowScroll.scroll(container, start + distance * eased)) { this.lyricsScrollAnimation = null; this.lyricsAutoScrolling = false; return; }
            } else {
                container.scrollTop = start + distance * eased;
            }

            if (progress < 1) {
                this.lyricsScrollAnimation = requestAnimationFrame(step);
            } else {
                this.lyricsScrollAnimation = null;
                this.lyricsAutoScrolling = false;
            }
        };

        this.lyricsScrollAnimation = requestAnimationFrame(step);
    }

    cancelLyricsScrollAnimation() {
        if (this.lyricsScrollAnimation) {
            cancelAnimationFrame(this.lyricsScrollAnimation);
            this.lyricsScrollAnimation = null;
        }
        this.lyricsAutoScrolling = false;
    }

    clearWordHighlights(index) {
        if (index < 0 || !this.lyricLineElements[index]) return;

        const line = this.lyricLineElements[index];
        const wordSpans = line.querySelectorAll('.mobile-lyrics-word');

        wordSpans.forEach((wordSpan) => {
            wordSpan.classList.remove('word-past', 'word-current', 'word-future');
            wordSpan.style.background = '';
            wordSpan.style.webkitBackgroundClip = '';
            wordSpan.style.backgroundClip = '';
            wordSpan.style.webkitTextFillColor = '';
        });
    }

    highlightLyricWords(segmentIndex, currentTime) {
        if (segmentIndex < 0 || !this.lyricLineElements[segmentIndex]) return;

        const line = this.lyricLineElements[segmentIndex];
        const wordSpans = line.querySelectorAll('.mobile-lyrics-word');

        wordSpans.forEach((wordSpan) => {
            const wordStart = parseFloat(wordSpan.dataset.start) || 0;
            const wordEnd = parseFloat(wordSpan.dataset.end) || 0;

            wordSpan.classList.remove('word-past', 'word-current', 'word-future');

            if (currentTime < wordStart) {
                wordSpan.classList.add('word-future');
                wordSpan.style.background = '';
                wordSpan.style.webkitBackgroundClip = '';
                wordSpan.style.backgroundClip = '';
                wordSpan.style.webkitTextFillColor = '';
            } else if (currentTime >= wordStart && currentTime <= wordEnd) {
                wordSpan.classList.add('word-current');
                const progress = wordEnd > wordStart ? (currentTime - wordStart) / (wordEnd - wordStart) : 1;
                const fillPercent = Math.min(100, Math.max(0, progress * 100));
                wordSpan.style.background = `linear-gradient(to right, var(--mobile-primary) ${fillPercent}%, rgba(255, 255, 255, 0.6) ${fillPercent}%)`;
                wordSpan.style.webkitBackgroundClip = 'text';
                wordSpan.style.backgroundClip = 'text';
                wordSpan.style.webkitTextFillColor = 'transparent';
            } else {
                wordSpan.classList.add('word-past');
                wordSpan.style.background = 'var(--mobile-primary)';
                wordSpan.style.webkitBackgroundClip = 'text';
                wordSpan.style.backgroundClip = 'text';
                wordSpan.style.webkitTextFillColor = 'transparent';
            }
        });
    }

    attachLyricsScrollHandlers() {
        if (!this.lyricsContainer) return;

        this.detachLyricsScrollHandlers();

        const pointerDownHandler = () => this.onLyricsManualScrollStart();
        const pointerReleaseHandler = () => this.onLyricsManualScrollEnd();
        const wheelHandler = () => {
            this.onLyricsManualScrollStart();
            this.onLyricsManualScrollEnd(1500);
        };
        const touchMoveHandler = () => this.onLyricsManualScrollStart();
        const scrollHandler = () => {
            if (this.lyricsAutoScrolling || !this.isPlaying) return;
            this.onLyricsManualScrollStart();
            this.onLyricsManualScrollEnd(1500);
        };

        this.lyricsContainer.addEventListener('pointerdown', pointerDownHandler);
        this.lyricsContainer.addEventListener('pointerup', pointerReleaseHandler);
        this.lyricsContainer.addEventListener('pointercancel', pointerReleaseHandler);
        this.lyricsContainer.addEventListener('pointerleave', pointerReleaseHandler);
        this.lyricsContainer.addEventListener('wheel', wheelHandler, { passive: true });
        this.lyricsContainer.addEventListener('touchmove', touchMoveHandler, { passive: true });
        this.lyricsContainer.addEventListener('scroll', scrollHandler, { passive: true });

        this.lyricsScrollHandlers = {
            pointerDownHandler,
            pointerReleaseHandler,
            wheelHandler,
            touchMoveHandler,
            scrollHandler
        };
    }

    detachLyricsScrollHandlers() {
        if (!this.lyricsContainer || !this.lyricsScrollHandlers) return;

        const handlers = this.lyricsScrollHandlers;
        this.lyricsContainer.removeEventListener('pointerdown', handlers.pointerDownHandler);
        this.lyricsContainer.removeEventListener('pointerup', handlers.pointerReleaseHandler);
        this.lyricsContainer.removeEventListener('pointercancel', handlers.pointerReleaseHandler);
        this.lyricsContainer.removeEventListener('pointerleave', handlers.pointerReleaseHandler);
        this.lyricsContainer.removeEventListener('wheel', handlers.wheelHandler);
        this.lyricsContainer.removeEventListener('touchmove', handlers.touchMoveHandler);
        this.lyricsContainer.removeEventListener('scroll', handlers.scrollHandler);
        this.lyricsScrollHandlers = null;
        if (this.lyricsScrollResumeTimer) {
            clearTimeout(this.lyricsScrollResumeTimer);
            this.lyricsScrollResumeTimer = null;
        }
    }

    onLyricsManualScrollStart() {
        if (!this.isPlaying) return;

        if (!this.lyricsUserScrolling) {
            this.lyricsUserScrolling = true;
            this.cancelLyricsScrollAnimation();
        }

        if (this.lyricsScrollResumeTimer) {
            clearTimeout(this.lyricsScrollResumeTimer);
            this.lyricsScrollResumeTimer = null;
        }
    }

    onLyricsManualScrollEnd(delay = 1500) {
        if (!this.lyricsUserScrolling) return;

        if (!this.isPlaying) {
            this.lyricsUserScrolling = false;
            return;
        }

        if (this.lyricsScrollResumeTimer) {
            clearTimeout(this.lyricsScrollResumeTimer);
        }

        // Auto-follow resumes from the "Now" button (FollowScroll), not on a timer:
        // the timer snapped the view back while the user was still reading.
        this.lyricsScrollResumeTimer = setTimeout(() => { this.lyricsUserScrolling = false; }, delay);
    }

    renderWaveform() {
        const canvas = document.getElementById('mobileWaveformCanvas');
        if (!canvas) {
            console.warn('[Waveform] Canvas not found');
            return;
        }

        const ctx = canvas.getContext('2d');

        // Lock display size from CSS layout, then match buffer to it
        const rect = canvas.getBoundingClientRect();
        const width = Math.round(rect.width) || Math.min(window.innerWidth - 24, 800);
        const height = Math.round(rect.height) || 120;

        canvas.style.width = width + 'px';
        canvas.style.height = height + 'px';
        canvas.width = width;
        canvas.height = height;

        const pointCount = Math.max(500, width);
        let data = null;

        const mixPeaks = this.pocMeta && this.pocMeta.waveforms && this.pocMeta.waveforms.mix;
        if (mixPeaks && mixPeaks.min && mixPeaks.min.length) {
            data = this.buildWaveformDataFromPeaks(mixPeaks, pointCount);
        }

        if (!data && this.masterAudioBuffer) {
            data = this.buildWaveformDataFromBuffer(this.masterAudioBuffer, pointCount);
        }

        if (!data || !data.length) {
            // (the metronome stem is a click track — leave it out of the mix waveform)
            const stemBuffers = Object.values(this.stems).filter(s => s.name !== 'metronome').map(s => s.buffer).filter(Boolean);
            if (!stemBuffers.length) {
                console.warn('[Waveform] No audio buffers available for waveform rendering');
                return;
            }
            data = this.buildMasterWaveformData(stemBuffers, pointCount);
        }

        if (!data || !data.length) {
            console.warn('[Waveform] Unable to render waveform - no data');
            return;
        }

        ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--mobile-bg-tertiary').trim() || '#282828';
        ctx.fillRect(0, 0, width, height);

        // Find actual peak amplitude to normalize waveform
        let peakAmp = 0;
        for (let i = 0; i < data.length; i++) {
            const abs = Math.abs(data[i]);
            if (abs > peakAmp) peakAmp = abs;
        }
        if (peakAmp === 0) peakAmp = 1;

        // Scale so peaks reach 2px from container edge
        const padding = 2;
        const drawHeight = height - padding * 2;
        const center = height / 2;
        const scale = (drawHeight / 2) / peakAmp;
        const ratio = data.length / width;

        ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--mobile-primary').trim() || '#4b82c8';
        ctx.globalAlpha = 0.6;

        for (let i = 0; i < width; i++) {
            const start = Math.floor(i * ratio);
            const end = Math.min(Math.floor((i + 1) * ratio), data.length);
            if (start >= data.length) break;

            let min = data[start];
            let max = data[start];

            for (let j = start + 1; j < end; j++) {
                if (data[j] < min) min = data[j];
                if (data[j] > max) max = data[j];
            }

            const yTop = center - max * scale;
            const yBottom = center - min * scale;

            ctx.fillRect(i, yTop, 1, Math.max(1, yBottom - yTop));
        }

        ctx.globalAlpha = 1.0;
        console.log('[Waveform] Rendered master waveform:', width + 'x' + height);

        // Render timeline markers
        this.renderTimeline();
    }

    buildWaveformDataFromBuffer(buffer, pointCount = 1000) {
        if (!buffer || !pointCount) return null;
        const channel = buffer.getChannelData(0);
        const length = channel.length;
        if (!length) return null;

        const data = new Float32Array(pointCount);
        const blockSize = Math.floor(length / pointCount);
        if (!blockSize) return Array.from(channel.slice(0, pointCount));

        for (let i = 0; i < pointCount; i++) {
            const start = i * blockSize;
            let sum = 0;
            for (let j = 0; j < blockSize && (start + j) < length; j++) {
                sum += channel[start + j];
            }
            data[i] = sum / blockSize;
        }

        let maxVal = 0;
        for (let i = 0; i < pointCount; i++) {
            const abs = Math.abs(data[i]);
            if (abs > maxVal) maxVal = abs;
        }

        if (maxVal > 0) {
            for (let i = 0; i < pointCount; i++) {
                data[i] /= maxVal;
            }
        }

        return Array.from(data);
    }

    // Server-side min/max peaks (meta.waveforms.mix) → a signal-like array the renderer
    // can scan: two points per bucket (max then min) preserve the envelope.
    buildWaveformDataFromPeaks(peaks, pointCount = 1000) {
        const n = Math.min(peaks.min.length, peaks.max.length);
        if (!n) return null;
        const points = Math.max(pointCount, n * 2);
        const out = new Float32Array(points);
        const buckets = points / 2;
        for (let i = 0; i < buckets; i++) {
            const b = Math.min(n - 1, Math.floor(i * n / buckets));
            out[i * 2] = peaks.max[b];
            out[i * 2 + 1] = peaks.min[b];
        }
        return Array.from(out);
    }

    buildMasterWaveformData(buffers, pointCount = 1000) {
        if (!buffers.length || pointCount <= 0) return null;
        const maxSamples = Math.max(...buffers.map(b => b.length));
        if (!maxSamples) return null;

        const data = new Float32Array(pointCount);
        const counts = new Uint32Array(pointCount);

        buffers.forEach(buffer => {
            if (!buffer.numberOfChannels) return;
            const channel = buffer.getChannelData(0);
            const len = channel.length;
            for (let i = 0; i < len; i++) {
                const bucket = Math.min(pointCount - 1, Math.floor((i / maxSamples) * pointCount));
                data[bucket] += channel[i];
                counts[bucket]++;
            }
        });

        let maxVal = 0;
        for (let i = 0; i < pointCount; i++) {
            if (counts[i] > 0) {
                data[i] /= counts[i];
            }
            const abs = Math.abs(data[i]);
            if (abs > maxVal) maxVal = abs;
        }

        if (maxVal > 0) {
            for (let i = 0; i < pointCount; i++) {
                data[i] /= maxVal;
            }
        }

        return Array.from(data);
    }

    renderTimeline() {
        const timeline = document.getElementById('mobileWaveformTimeline');
        if (!timeline || this.duration <= 0) {
            console.warn('[Timeline] Cannot render - timeline element or duration missing');
            return;
        }

        timeline.innerHTML = '';

        // Determine interval based on duration
        let interval;
        if (this.duration < 90) {
            interval = 15; // 15s for songs < 1.5min
        } else if (this.duration < 300) {
            interval = 30; // 30s for songs < 5min
        } else if (this.duration < 600) {
            interval = 60; // 1min for songs < 10min
        } else {
            interval = 120; // 2min for longer songs
        }

        console.log('[Timeline] Rendering with', interval, 's interval for duration', this.duration);

        // Generate markers
        const markers = [];
        for (let time = 0; time <= this.duration; time += interval) {
            markers.push(time);
        }

        // Always include the end time if it's not already there
        if (markers[markers.length - 1] < this.duration) {
            markers.push(Math.floor(this.duration));
        }

        console.log('[Timeline] Creating', markers.length, 'markers:', markers);

        // Create marker elements
        markers.forEach(time => {
            const marker = document.createElement('div');
            marker.className = 'mobile-timeline-marker';

            const tick = document.createElement('div');
            tick.className = 'mobile-timeline-tick';

            const label = document.createElement('div');
            label.className = 'mobile-timeline-label';
            label.textContent = this.formatTime(time);

            marker.appendChild(tick);
            marker.appendChild(label);
            timeline.appendChild(marker);
        });

        console.log('[Timeline] Rendered', markers.length, 'markers');
    }

    formatTime(s) {
        if (isNaN(s) || s < 0) return '0:00';
        const m = Math.floor(s / 60);
        const sec = Math.floor(s % 60);
        return m + ':' + sec.toString().padStart(2, '0');
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    syncPopupControlsState() {
        try {
        // Sync play button state (include both popup and mobile sync classes)
        const playBtns = document.querySelectorAll('.popup-play-sync, .mobile-play-sync');
        playBtns.forEach(btn => {
            const icon = btn.querySelector('i');
            if (icon) {
                icon.className = this.isPlaying ? 'fas fa-pause' : 'fas fa-play';
            }
            btn.classList.toggle('playing', this.isPlaying);
        });

        // Sync time display
        const timeDisplays = document.querySelectorAll('.popup-time-sync');
        timeDisplays.forEach(el => {
            el.textContent = this.formatTime(this.currentTime);
        });

        const durationDisplays = document.querySelectorAll('.popup-duration-sync');
        durationDisplays.forEach(el => {
            el.textContent = this.formatTime(this.duration);
        });

        // Sync tempo displays (BPM-based)
        const currentBPM = this.currentBPM || 120;

        // Update all BPM displays
        document.querySelectorAll('.tempo-bpm-display').forEach(el => {
            if (isFinite(currentBPM) && currentBPM > 0) {
                el.textContent = Math.round(currentBPM) + ' BPM';
            }
        });

        // Update dial if exists
        if (this.tempoDial) {
            this.tempoDial.setValue(Math.round(currentBPM));
        }

        // Sync pitch displays
        const pitch = this.currentPitchShift || 0;
        const pitchFormatted = (pitch >= 0 ? '+' : '') + Math.round(pitch);

        document.querySelectorAll('.pitch-display').forEach(el => {
            el.textContent = pitchFormatted;
        });

        // Update dial if exists
        if (this.pitchDial) {
            this.pitchDial.setValue(Math.round(pitch));
        }

        // Legacy sync for popup sliders (if any remain)
        document.querySelectorAll('.popup-pitch-sync').forEach(slider => {
            slider.value = pitch;
        });
        document.querySelectorAll('.popup-pitch-value-sync').forEach(el => {
            el.textContent = pitchFormatted;
        });
        } catch (err) {
            console.error('[syncPopupControlsState] Error:', err);
        }
    }

    // ============================================
    // GRID VIEW - MODERN CHORDS GRID POPUP
    // ============================================

    initGridView2Popup() {
        // Prevent duplicate initialization
        if (this.gridView2PopupInitialized) return;

        const openBtn = document.getElementById('mobileGridView2Btn');
        const closeBtn = document.getElementById('gridview2-popup-close');
        const popup = document.getElementById('gridview2-popup');

        if (!openBtn || !closeBtn || !popup) return;

        openBtn.addEventListener('click', () => this.openGridView2Popup());
        closeBtn.addEventListener('click', () => this.closeGridView2Popup());

        // Close on overlay click
        popup.addEventListener('click', (e) => {
            if (e.target === popup) this.closeGridView2Popup();
        });

        // Close on ESC key
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && popup.getAttribute('aria-hidden') === 'false') {
                this.closeGridView2Popup();
            }
        });

        // Mark as initialized to prevent duplicate event listeners
        this.gridView2PopupInitialized = true;
    }

    initGridView2Controls() {
        // Prevent duplicate initialization
        if (this.gridView2ControlsInitialized) return;

        const playBtn = document.getElementById('gridview2PlayBtn');
        const stopBtn = document.getElementById('gridview2StopBtn');

        // Use togglePlayback for consistent behavior
        if (playBtn) {
            playBtn.addEventListener('click', () => this.togglePlayback());
        }

        if (stopBtn) {
            stopBtn.addEventListener('click', () => this.stop());
        }

        // Note: Tempo/Pitch sliders have been replaced with neumorphic trigger buttons
        // The triggers are handled in setupNeumorphicDialControls()
        this.gridView2ControlsInitialized = true;
    }

    openGridView2Popup() {
        const popup = document.getElementById('gridview2-popup');
        const content = document.getElementById('gridview2-content');

        if (!popup || !content) {
            console.warn('[GridView2] Missing popup elements');
            return;
        }

        if (!this.chords || this.chords.length === 0) {
            alert('No chords available. Generate chords first.');
            return;
        }

        // Render the grid
        this.renderGridView2(content);

        // Open popup
        popup.setAttribute('aria-hidden', 'false');
        document.body.style.overflow = 'hidden';
        this.gridView2Open = true;

        // Sync controls state
        this.syncPopupControlsState();

        // IMMEDIATE positioning on current beat - NO ANIMATION
        const currentBeatIdx = this.getBeatIndexForTime(this.currentTime - (this.beatOffset || 0));
        if (currentBeatIdx >= 0) {
            // Use setTimeout to ensure DOM is rendered
            setTimeout(() => {
                this.highlightGridView2Beat(currentBeatIdx, true);
            }, 0);
        }

        console.log('[GridView2] Opened with', this.gridView2Beats.length, 'beats');
    }

    closeGridView2Popup() {
        const popup = document.getElementById('gridview2-popup');
        if (!popup) return;

        popup.setAttribute('aria-hidden', 'true');
        document.body.style.overflow = '';
        this.gridView2Open = false;
        this.gridView2Beats = [];

        console.log('[GridView2] Closed');
    }

    renderGridView2(container) {
        container.innerHTML = '';
        this.gridView2Beats = [];

        if (!this.chords || this.chords.length === 0) {
            container.innerHTML = `
                <div class="gridview2-empty">
                    <i class="fas fa-music"></i>
                    <p>No chords available</p>
                </div>
            `;
            return;
        }

        // Calculate timing based on BPM
        const bpm = this.chordBPM || this.currentBPM || this.originalBPM || 120;
        const beatsPerBar = Math.max(2, Math.min(12, this.beatsPerBar || 4));
        const beatDuration = 60 / bpm; // Duration of one beat in seconds
        const measureDuration = beatDuration * beatsPerBar;

        // Calculate total number of measures needed
        const totalDuration = this.duration || 180; // fallback to 3 minutes
        const totalMeasures = Math.ceil(totalDuration / measureDuration);

        // Build a chord lookup: for each beat position, what chord is active?
        // Apply beatOffset to align chord timestamps with the beat grid
        const offset = this.beatOffset || 0;

        // Sort chords by timestamp and QUANTIZE to nearest STRONG beat (1 or 3)
        const sortedChords = [...this.chords]
            .map(chord => {
                // Apply beat offset to align with grid
                const originalTime = (chord.timestamp || 0) - offset;

                // Find the measure this chord belongs to
                const measureIndex = Math.floor(originalTime / measureDuration);
                const measureStart = measureIndex * measureDuration;
                const timeInMeasure = originalTime - measureStart;

                // Strong beats are at 0 (beat 1) and 2*beatDuration (beat 3)
                const beat1Time = measureStart;
                const beat3Time = measureStart + (2 * beatDuration);
                const beat2Time = measureStart + beatDuration;
                const beat4Time = measureStart + (3 * beatDuration);

                // Check distance to each strong beat first
                const distToBeat1 = Math.abs(originalTime - beat1Time);
                const distToBeat3 = Math.abs(originalTime - beat3Time);

                // Tolerance: snap to strong beat if within 0.7 of a beat duration
                const strongBeatTolerance = beatDuration * 0.7;

                let quantizedTime;
                if (distToBeat1 <= strongBeatTolerance) {
                    quantizedTime = beat1Time;
                } else if (distToBeat3 <= strongBeatTolerance) {
                    quantizedTime = beat3Time;
                } else {
                    // Fall back to nearest beat
                    quantizedTime = Math.round(originalTime / beatDuration) * beatDuration;
                }

                return {
                    ...chord,
                    timestamp: quantizedTime,
                    originalTimestamp: originalTime
                };
            })
            .sort((a, b) => a.timestamp - b.timestamp);

        // Lyrics: one lane per measure row, words under the cell of their beat.
        const lyricWords = this.flattenLyricWords(this.lyrics || []);
        const lanes = [];

        // Create ALL measures from start to end
        let lastShownChord = ''; // Track what chord name was shown on previous beat
        let chordIndex = 0;

        for (let measureNum = 0; measureNum < totalMeasures; measureNum++) {
            const measureStartTime = measureNum * measureDuration;
            const measureDiv = document.createElement('div');
            measureDiv.className = 'gridview2-measure';

            // Add measure number badge
            const measureNumEl = document.createElement('span');
            measureNumEl.className = 'gridview2-measure-number';
            measureNumEl.textContent = `M${measureNum + 1}`;
            measureDiv.appendChild(measureNumEl);

            // Create exactly beatsPerBar beats for this measure
            for (let beatInMeasure = 0; beatInMeasure < beatsPerBar; beatInMeasure++) {
                const beatTime = measureStartTime + (beatInMeasure * beatDuration);

                // Find the chord that is active at this beat time
                // (the most recent chord that started before or at this time)
                while (chordIndex < sortedChords.length - 1 &&
                       (sortedChords[chordIndex + 1].timestamp || 0) <= beatTime + 0.01) {
                    chordIndex++;
                }

                // Get current chord at this beat time
                const activeChord = sortedChords[chordIndex];
                const chordName = activeChord?.chord || '';

                const beatDiv = document.createElement('div');
                beatDiv.className = 'gridview2-beat';
                beatDiv.dataset.beatTime = beatTime;
                beatDiv.dataset.measure = measureNum;
                beatDiv.dataset.beat = beatInMeasure;
                beatDiv.dataset.globalIndex = this.gridView2Beats.length;
                beatDiv.dataset.currentChord = chordName;

                // Show chord name if it's different from the previous beat
                if (chordName && chordName !== lastShownChord) {
                    const transposedChord = this.transposeChord(chordName, this.currentPitchShift);
                    beatDiv.textContent = transposedChord;
                    lastShownChord = chordName;
                } else {
                    // Continuation beat - show dash
                    beatDiv.classList.add('is-empty');
                    beatDiv.textContent = '—';
                }

                // Click to seek
                beatDiv.addEventListener('click', () => this.seek(beatTime));

                this.gridView2Beats.push(beatDiv);
                measureDiv.appendChild(beatDiv);
            }

            if (lyricWords.length) {
                const lane = this.buildLyricsLane(lyricWords, {
                    className: 'gridview2-lyrics',
            spill: 22,
                    timeOf: (t) => t - offset,
                    from: measureStartTime, to: measureStartTime + measureDuration,
                    beatsOf: () => Array.from(measureDiv.querySelectorAll('.gridview2-beat')),
                    rows: 2,
                });
                measureDiv.appendChild(lane);
                lanes.push(lane);
            }
            container.appendChild(measureDiv);
        }
        lanes.forEach((lane) => this.layoutLyricsLane(lane));
    }

    highlightGridView2Beat(beatIndex, immediate = false) {
        if (!this.gridView2Open) return;
        if (!this.gridView2Beats || !this.gridView2Beats.length) return;

        const activeBeat = this.gridView2Beats[beatIndex];
        if (!activeBeat) return;

        // Update classes for all beats (past/active/future)
        this.gridView2Beats.forEach((beat, idx) => {
            beat.classList.remove('active', 'past', 'future');
            if (idx < beatIndex) {
                beat.classList.add('past');
            } else if (idx > beatIndex) {
                beat.classList.add('future');
            }
        });

        // Highlight active beat
        activeBeat.classList.add('active');

        // Scroll to show the MEASURE at the top of viewport
        const content = document.getElementById('gridview2-content');
        if (!content) return;

        // Get the measure element containing the active beat
        const measureEl = activeBeat.parentElement;
        if (!measureEl) return;

        const measureRect = measureEl.getBoundingClientRect();
        const contentRect = content.getBoundingClientRect();

        // Position measure at top of content area (with padding for transport bar)
        const paddingTop = 100; // Space from top of content
        const measureTop = measureRect.top - contentRect.top;
        const targetScrollTop = measureEl.offsetTop - paddingTop;

        // Scroll to position the measure at the top (unless the user is browsing)
        if (Math.abs(content.scrollTop - targetScrollTop) > 10) {
            if (window.FollowScroll) {
                FollowScroll.onResume(content, () => this.syncGridView2());
                FollowScroll.scroll(content, targetScrollTop);
            } else {
                content.scrollTop = targetScrollTop;
            }
        }
    }

    syncGridView2() {
        if (!this.gridView2Open) return;
        if (!this.gridView2Beats || !this.gridView2Beats.length) return;

        this.syncLyricsLanes(document.getElementById('gridview2-content'), this.currentTime);
        const currentTime = this.currentTime - (this.beatOffset || 0);

        // Find the correct beat index based on beatTime
        let beatIdx = -1;
        for (let i = 0; i < this.gridView2Beats.length; i++) {
            const beatTime = parseFloat(this.gridView2Beats[i].dataset.beatTime);
            const nextBeatTime = i < this.gridView2Beats.length - 1
                ? parseFloat(this.gridView2Beats[i + 1].dataset.beatTime)
                : this.duration;

            if (currentTime >= beatTime && currentTime < nextBeatTime) {
                beatIdx = i;
                break;
            }
        }

        // Fallback to last beat if past all beats
        if (beatIdx === -1 && currentTime >= parseFloat(this.gridView2Beats[this.gridView2Beats.length - 1].dataset.beatTime)) {
            beatIdx = this.gridView2Beats.length - 1;
        }

        if (beatIdx >= 0 && beatIdx !== this.lastGridView2BeatIndex) {
            this.highlightGridView2Beat(beatIdx);
            this.lastGridView2BeatIndex = beatIdx;
        }

        // Throttle syncPopupControlsState to max once per 200ms (prevents mobile crash)
        const now = Date.now();
        if (!this.lastGridView2ControlSync || (now - this.lastGridView2ControlSync) > 200) {
            this.syncPopupControlsState();
            this.lastGridView2ControlSync = now;
        }
    }

    updateGridView2Chords() {
        if (!this.gridView2Open || !this.gridView2Beats || !this.gridView2Beats.length) return;

        let lastShownChord = '';
        this.gridView2Beats.forEach(beatDiv => {
            const originalChord = beatDiv.dataset.currentChord;
            if (originalChord && !beatDiv.classList.contains('is-empty')) {
                // Only update beats that show chords (not continuation dashes)
                if (originalChord !== lastShownChord) {
                    const transposed = this.transposeChord(originalChord, this.currentPitchShift);
                    beatDiv.textContent = transposed;
                    lastShownChord = originalChord;
                }
            }
        });
    }

    updateFullscreenLyricsChords() {
        document.querySelectorAll('.fs-lyrics-chord').forEach(el => {
            const original = el.dataset.originalChord;
            if (original) {
                el.textContent = this.transposeChord(original, this.currentPitchShift);
            }
        });
    }

    // ============================================
    // FULLSCREEN LYRICS POPUP
    // ============================================

    openFullscreenLyrics() {
        const popup = document.getElementById('fullscreen-lyrics-popup');
        const content = document.getElementById('fullscreen-lyrics-content');

        if (!popup || !content) {
            console.warn('[FullscreenLyrics] Missing popup elements');
            return;
        }

        if (!this.lyrics || this.lyrics.length === 0) {
            alert('No lyrics available. Generate lyrics first.');
            return;
        }

        // Render lyrics fresh (not clone) with own element structure
        this.renderFullscreenLyrics(content);

        // Open popup
        popup.classList.add('active');
        popup.setAttribute('aria-hidden', 'false');
        document.body.style.overflow = 'hidden';
        this.fullscreenLyricsOpen = true;

        // Apply current state
        if (this.activeLyricIndex >= 0) {
            this.applyFullscreenLyricStates(this.activeLyricIndex);
            this.scrollToFullscreenLyric(this.activeLyricIndex, true);
        }

        // Sync controls state
        this.syncPopupControlsState();
        console.log('[FullscreenLyrics] Opened with', this.lyrics.length, 'lines');
    }

    closeFullscreenLyrics() {
        const popup = document.getElementById('fullscreen-lyrics-popup');
        if (!popup) return;

        popup.classList.remove('active');
        popup.setAttribute('aria-hidden', 'true');
        document.body.style.overflow = '';
        this.fullscreenLyricsOpen = false;
        this.fullscreenLyricElements = [];

        // Reset size slider
        const sizeSlider = document.getElementById('fullscreenLyricsSizeSlider');
        if (sizeSlider) sizeSlider.value = '1';

        // Reset content transform
        const content = document.getElementById('fullscreen-lyrics-content');
        if (content) {
            content.style.removeProperty('transform');
            content.style.removeProperty('transform-origin');
        }

        console.log('[FullscreenLyrics] Closed');
    }

    renderFullscreenLyrics(container) {
        container.innerHTML = '';
        this.fullscreenLyricElements = [];

        // Build chord lookup for display
        const chordLookup = this.buildChordLookupForLyrics();

        this.lyrics.forEach((segment, index) => {
            const lineDiv = document.createElement('div');
            lineDiv.className = 'fs-lyrics-line';
            lineDiv.dataset.index = index;
            lineDiv.dataset.start = segment.start || 0;
            lineDiv.dataset.end = segment.end || 0;

            // Text container
            const textContainer = document.createElement('div');
            textContainer.className = 'fs-lyrics-text';

            if (segment.words && segment.words.length > 0) {
                segment.words.forEach((wordData, wordIndex) => {
                    const wordWrapper = document.createElement('span');
                    wordWrapper.className = 'fs-lyrics-word-wrapper';

                    // Check for chord at this word
                    const chordInfo = this.findChordAtTime(wordData.start, chordLookup);
                    if (chordInfo && chordInfo.isChange) {
                        const chordLabel = document.createElement('span');
                        chordLabel.className = 'fs-lyrics-chord';
                        chordLabel.dataset.originalChord = chordInfo.chord;
                        chordLabel.textContent = this.transposeChord(chordInfo.chord, this.currentPitchShift);
                        wordWrapper.appendChild(chordLabel);
                    }

                    const wordSpan = document.createElement('span');
                    wordSpan.className = 'fs-lyrics-word';
                    wordSpan.dataset.wordIndex = wordIndex;
                    wordSpan.dataset.start = wordData.start || 0;
                    wordSpan.dataset.end = wordData.end || 0;
                    wordSpan.textContent = wordData.word;

                    wordWrapper.appendChild(wordSpan);
                    textContainer.appendChild(wordWrapper);
                });
            } else {
                // Fallback for segments without word timing
                const textSpan = document.createElement('span');
                textSpan.className = 'fs-lyrics-word';
                textSpan.textContent = segment.text || '';
                textContainer.appendChild(textSpan);
            }

            lineDiv.appendChild(textContainer);

            // Click to seek
            lineDiv.addEventListener('click', () => {
                this.seek(segment.start || 0);
            });

            container.appendChild(lineDiv);
        });

        this.fullscreenLyricElements = Array.from(container.querySelectorAll('.fs-lyrics-line'));
    }

    applyFullscreenLyricStates(activeIndex) {
        if (!this.fullscreenLyricElements || this.fullscreenLyricElements.length === 0) return;

        const pastPreview = 2;
        const futurePreview = 3;

        this.fullscreenLyricElements.forEach((line, i) => {
            line.classList.remove('active', 'past', 'recent-past', 'hidden-past', 'future', 'up-next', 'hidden-future');

            if (i === activeIndex) {
                line.classList.add('active');
            } else if (i < activeIndex) {
                if (i >= activeIndex - pastPreview) {
                    line.classList.add('recent-past');
                } else {
                    line.classList.add('hidden-past');
                }
                line.classList.add('past');
            } else {
                if (i <= activeIndex + futurePreview) {
                    line.classList.add('up-next');
                } else {
                    line.classList.add('hidden-future');
                }
                line.classList.add('future');
            }
        });
    }

    scrollToFullscreenLyric(index, immediate = false) {
        if (!this.fullscreenLyricElements || index < 0 || index >= this.fullscreenLyricElements.length) return;

        const content = document.getElementById('fullscreen-lyrics-content');
        const line = this.fullscreenLyricElements[index];
        if (!content || !line) return;

        const containerHeight = content.clientHeight;

        // Validate container is laid out
        if (containerHeight < 50) {
            setTimeout(() => this.scrollToFullscreenLyric(index, immediate), 100);
            return;
        }

        // Position line at 25% from top (like desktop but with more margin for mobile controls)
        const topMargin = containerHeight * 0.25;

        // Use getBoundingClientRect for accurate positioning (like desktop)
        const lineRect = line.getBoundingClientRect();
        const containerRect = content.getBoundingClientRect();
        const lineTopInContainer = lineRect.top - containerRect.top + content.scrollTop;

        let targetTop = lineTopInContainer - topMargin;
        const maxScroll = Math.max(0, content.scrollHeight - containerHeight);
        targetTop = Math.max(0, Math.min(targetTop, maxScroll));

        if (window.FollowScroll) {
            FollowScroll.onResume(content, () => this.scrollToFullscreenLyric(index, true));
            if (immediate) FollowScroll.resume(content);
            else if (FollowScroll.isPaused(content)) return;
        }
        if (immediate) {
            if (window.FollowScroll) FollowScroll.scroll(content, targetTop); else content.scrollTop = targetTop;
            this.lastFullscreenScrollTime = Date.now();
            this.lastFullscreenScrollIndex = index;
            return;
        }

        // Skip if already at position
        if (Math.abs(content.scrollTop - targetTop) < 5) return;

        // Throttle smooth scrolls to max once per 300ms to avoid overwhelming mobile browsers
        const now = Date.now();
        if (this.lastFullscreenScrollTime && (now - this.lastFullscreenScrollTime) < 300 && this.lastFullscreenScrollIndex === index) {
            return;
        }

        this.lastFullscreenScrollTime = now;
        this.lastFullscreenScrollIndex = index;
        if (window.FollowScroll) FollowScroll.scroll(content, targetTop); else content.scrollTop = targetTop; // immediate, not smooth, on mobile
    }

    highlightFullscreenWords(segmentIndex, currentTime) {
        if (!this.fullscreenLyricElements || segmentIndex < 0 || segmentIndex >= this.fullscreenLyricElements.length) return;

        const line = this.fullscreenLyricElements[segmentIndex];
        if (!line) return;

        const wordSpans = line.querySelectorAll('.fs-lyrics-word');

        wordSpans.forEach((wordSpan) => {
            const wordStart = parseFloat(wordSpan.dataset.start);
            const wordEnd = parseFloat(wordSpan.dataset.end);

            // Clear previous states
            wordSpan.classList.remove('word-future', 'word-current', 'word-past');
            wordSpan.style.background = '';
            wordSpan.style.webkitBackgroundClip = '';
            wordSpan.style.backgroundClip = '';
            wordSpan.style.webkitTextFillColor = '';

            if (isNaN(wordStart) || isNaN(wordEnd)) return;

            if (currentTime < wordStart) {
                // Future word
                wordSpan.classList.add('word-future');
            } else if (currentTime >= wordStart && currentTime <= wordEnd) {
                // Current word - gradient fill effect (like desktop)
                wordSpan.classList.add('word-current');
                const duration = wordEnd - wordStart;
                if (duration > 0) {
                    const progress = (currentTime - wordStart) / duration;
                    const fillPercent = Math.min(100, Math.max(0, progress * 100));
                    wordSpan.style.background = `linear-gradient(to right, var(--mobile-primary) ${fillPercent}%, rgba(255, 255, 255, 0.6) ${fillPercent}%)`;
                    wordSpan.style.webkitBackgroundClip = 'text';
                    wordSpan.style.backgroundClip = 'text';
                    wordSpan.style.webkitTextFillColor = 'transparent';
                }
            } else {
                // Past word - fully highlighted
                wordSpan.classList.add('word-past');
                wordSpan.style.background = 'var(--mobile-primary)';
                wordSpan.style.webkitBackgroundClip = 'text';
                wordSpan.style.backgroundClip = 'text';
                wordSpan.style.webkitTextFillColor = 'transparent';
            }
        });
    }

    updateFullscreenLyrics() {
        try {
            if (!this.fullscreenLyricsOpen || !this.fullscreenLyricElements || this.fullscreenLyricElements.length === 0) return;

            // Update line states
            this.applyFullscreenLyricStates(this.activeLyricIndex);

            // Highlight words in current line
            if (this.activeLyricIndex >= 0) {
                this.highlightFullscreenWords(this.activeLyricIndex, this.currentTime);
            }

            // Scroll to active line
            this.scrollToFullscreenLyric(this.activeLyricIndex);
        } catch (err) {
            console.error('[updateFullscreenLyrics] Error:', err);
        }
    }

    applyFullscreenLyricsScale(scale) {
        const content = document.getElementById('fullscreen-lyrics-content');
        if (!content) return;

        const clamped = Math.min(1.6, Math.max(0.8, scale || 1));

        content.style.setProperty('transform', `scale(${clamped})`, 'important');
        content.style.setProperty('transform-origin', 'top left', 'important');

        // Update size display
        const sizeValue = document.getElementById('fullscreenLyricsSizeValue');
        if (sizeValue) {
            sizeValue.textContent = clamped.toFixed(1) + 'x';
        }

        // Refocus on active line
        if (this.activeLyricIndex >= 0) {
            setTimeout(() => this.scrollToFullscreenLyric(this.activeLyricIndex, true), 100);
        }
    }

    initFullscreenLyricsControls() {
        const playBtn = document.getElementById('fullscreenLyricsPlayBtn');
        const stopBtn = document.getElementById('fullscreenLyricsStopBtn');

        if (playBtn) {
            playBtn.addEventListener('click', () => this.togglePlayback());
        }

        if (stopBtn) {
            stopBtn.addEventListener('click', () => this.stop());
        }

        // Note: Tempo/Pitch sliders have been replaced with neumorphic trigger buttons
        // The triggers are handled in setupNeumorphicDialControls()
    }

    // ============================================
    // Jam Session Methods
    // ============================================

    initJamClient() {
        if (!this.socket || typeof JamClient === 'undefined') {
            console.warn('[Jam] Socket or JamClient not available, retrying...');
            setTimeout(() => this.initJamClient(), 500);
            return;
        }

        this.jamClient = new JamClient(this.socket);

        this.jamClient.onCreated((data) => {
            if (data.error) {
                console.error('[Jam] Session creation failed:', data.error);
                this.showToast(data.error, 'error');
                return;
            }
            console.log('[Jam] Session created:', data.code);
            this.renderJamPage();
            // Broadcast current track and tempo if one is loaded
            if (this.currentExtractionId && this.currentExtractionData) {
                console.log('[Jam] Broadcasting current track after session creation');
                this._jamBroadcastTrackLoad();
                this._jamBroadcastTempo(this.currentBPM, this.originalBPM, this.currentBPM / this.originalBPM);
            }
        });

        this.jamClient.onParticipantUpdate((data) => {
            this.updateJamParticipantList(data.participants);
        });

        this.jamClient.onSessionEnded((data) => {
            this.showToast('Jam session ended', 'info');
            this.renderJamPage();
        });

        console.log('[Jam] Mobile JamClient initialized');

        // Auto-reclaim active session on page reload (e.g. pull-to-refresh).
        // NEVER in guest mode: a guest page opened in a browser that also holds
        // the host's login (same phone/PC, shared cookie) would otherwise
        // 'reclaim' the host's session and steal the host role - the real
        // host's play/pause would then be silently ignored by the server.
        if (!window.JAM_GUEST_MODE) this._autoReclaimJamSession();
    }

    async _autoReclaimJamSession() {
        try {
            const resp = await fetch('/api/jam/my-session');
            if (!resp.ok) return;
            const data = await resp.json();
            if (data.active) {
                console.log('[Jam] Active session found, auto-reclaiming:', data.code);
                this.jamClient.createSession();
            }
        } catch (e) {
            // Ignore — non-critical
        }
    }

    async initJamGuestMode() {
        console.log('[Jam Guest] Initializing guest mode...');
        console.log('[Jam Guest] Code:', window.JAM_CODE);
        console.log('[Jam Guest] Name:', window.JAM_GUEST_NAME);
        console.log('[Jam Guest] Extraction data:', window.JAM_EXTRACTION_DATA);

        // Show ON STAGE banner
        const banner = document.getElementById('onStageBanner');
        if (banner) {
            banner.style.display = 'flex';
            const text = banner.querySelector('.on-stage-text');
            if (text) text.textContent = `ON STAGE - ${window.JAM_CODE}`;
        }

        // Start socket/jamClient connection in parallel (no user gesture needed)
        const clientReady = this._waitForJamClient();

        // iOS Safari requires AudioContext creation INSIDE a user gesture.
        // Show "Tap to Enter" overlay and wait for the user to tap.
        const overlay = document.getElementById('jamGuestEntryOverlay');
        if (overlay) {
            await new Promise((resolve) => {
                const btn = document.getElementById('jamGuestEntryBtn');
                if (!btn) { resolve(); return; }
                const handler = async (e) => {
                    e.preventDefault();
                    btn.removeEventListener('click', handler);
                    btn.removeEventListener('touchend', handler);
                    btn.textContent = 'Connecting...';
                    btn.disabled = true;

                    // Create and resume AudioContext INSIDE user gesture
                    await this.initAudioContext();
                    if (this.audioContext && this.audioContext.state === 'suspended') {
                        try { await this.audioContext.resume(); } catch (err) {
                            console.warn('[Jam Guest] AudioContext resume failed:', err);
                        }
                    }
                    console.log('[Jam Guest] AudioContext state after gesture:', this.audioContext?.state);

                    overlay.style.display = 'none';
                    resolve();
                };
                btn.addEventListener('touchend', handler, { passive: false });
                btn.addEventListener('click', handler);
            });
        } else {
            // Fallback: no overlay (desktop or template issue)
            await this.initAudioContext();
            if (this.audioContext && this.audioContext.state === 'suspended') {
                try { await this.audioContext.resume(); } catch (err) {
                    console.warn('[Jam Guest] AudioContext resume failed:', err);
                }
            }
        }

        // Wait for jam client to be ready (may already be done)
        await clientReady;

        if (!this.jamClient) {
            this.showToast('Connection failed - please refresh', 'error');
            return;
        }

        // Hide transport controls for jam guests (host controls playback)
        this._hideGuestTransportControls();

        // Setup guest listeners using jamClient callbacks
        this._setupJamGuestListeners();

        // Join the jam session using jamClient
        console.log('[Jam Guest] Joining session:', window.JAM_CODE);
        this._installAudioResumeWatch();
        this.jamClient.joinSession(window.JAM_CODE);

        // If extraction data is provided, load it immediately
        if (window.JAM_EXTRACTION_DATA && Object.keys(window.JAM_EXTRACTION_DATA).length > 0) {
            console.log('[Jam Guest] Loading provided extraction data');
            await this._loadJamGuestTrack(window.JAM_EXTRACTION_DATA);
        } else {
            console.log('[Jam Guest] No extraction data, waiting for host to load track');
            this.showLoading('Waiting for host to load a track...');
        }
    }

    _hideGuestTransportControls() {
        // Hide play/stop buttons across all tabs and popups
        document.querySelectorAll(
            '.mobile-play-sync, .mobile-stop-sync, ' +
            '#fullscreenLyricsPlayBtn, #fullscreenLyricsStopBtn, ' +
            '#gridview2PlayBtn, #gridview2StopBtn'
        ).forEach(el => el.style.display = 'none');

        // Make tempo/pitch triggers read-only
        document.querySelectorAll('.tempo-popup-trigger, .pitch-popup-trigger').forEach(el => {
            el.style.pointerEvents = 'none';
            el.style.opacity = '0.5';
        });

        // Hide regenerate buttons only (keep Grid View and Fullscreen Lyrics buttons)
        document.querySelectorAll(
            '#mobileRegenerateChords, #mobileRegenerateLyrics'
        ).forEach(el => el.style.display = 'none');

        console.log('[Jam Guest] Transport controls hidden');
    }

    async _waitForJamClient() {
        let attempts = 0;
        const maxAttempts = 40; // 10 seconds total
        while (!this.jamClient && attempts < maxAttempts) {
            await new Promise(r => setTimeout(r, 250));
            attempts++;
        }
        if (!this.jamClient) {
            console.error(`[Jam Guest] JamClient not available after ${maxAttempts * 250}ms`);
        } else {
            console.log(`[Jam Guest] JamClient ready after ${attempts * 250}ms`);
        }
    }

    _setupJamGuestListeners() {
        console.log('[Jam Guest] Setting up guest listeners via jamClient');

        // Track loaded by host
        this.jamClient.onTrackLoaded(async (data) => {
            console.log('[Jam Guest] Track loaded by host:', data);
            if (data.extraction_data) {
                await this._loadJamGuestTrack(data.extraction_data);
            }
        });

        // Playback commands from host
        this.jamClient.onPlayback((data) => {
            console.log('[Jam Guest] Playback command:', data);
            this._handleJamPlaybackCommand(data);
        });

        // Tempo change from host
        this.jamClient.onTempo((data) => {
            console.log('[Jam Guest] Tempo change:', data);
            // The host sends its reference tempo too: adopt it so our ratio
            // (bpm / originalBPM) matches the host's exactly.
            if (data.original_bpm && Number.isFinite(+data.original_bpm) && +data.original_bpm > 0) {
                this.originalBPM = +data.original_bpm;
            }
            if (data.bpm) {
                this.currentBPM = data.bpm;
                this.syncTempoValueBPM(data.bpm);
                this._applyTempoChange(data.bpm);
            }
        });

        // Pitch change from host
        this.jamClient.onPitch((data) => {
            console.log('[Jam Guest] Pitch change:', data);
            if (data.pitch_shift !== undefined) {
                this.currentPitchShift = data.pitch_shift;
                this.syncKeyDisplay();
                this._applyPitchChange(data.pitch_shift);
            }
        });

        // Sync from host (periodic sync)
        this.jamClient.onSync((data) => {
            this._handleJamSync(data);
        });

        // Join confirmation
        this.jamClient.onJoined((data) => {
            console.log('[Jam Guest] Joined session:', data);
            if (data.error) {
                console.error('[Jam Guest] Join error:', data.error);
                this.showToast(`Failed to join: ${data.error}`, 'error');
                setTimeout(() => {
                    window.location.href = '/';
                }, 2000);
                return;
            }
            // If extraction data comes with join, load it (may already be loading from JAM_EXTRACTION_DATA)
            if (data.extraction_data && Object.keys(data.extraction_data).length > 0 && !this.currentExtractionData) {
                this._loadJamGuestTrack(data.extraction_data);
            }
            // Apply pending state if provided
            if (data.state) {
                this._pendingJamState = data.state;
            }
        });

        // Session ended
        this.jamClient.onSessionEnded(() => {
            console.log('[Jam Guest] Session ended by host');
            this.showToast('Jam session ended by host', 'info');
            // Redirect to home after a delay
            setTimeout(() => {
                window.location.href = '/';
            }, 2000);
        });

        // Host disconnect/reconnect handling
        this._jamHostDisconnectTimer = null;
        this.jamClient.onHostStatus((data) => {
            if (data.status === 'disconnected') {
                // Pause playback immediately
                if (this.isPlaying) {
                    this.pause();
                }

                // Show disconnect overlay with countdown
                this._showJamHostDisconnectOverlay(data.timeout || 10);

            } else if (data.status === 'reconnected') {
                // Hide overlay, clear timer
                this._hideJamHostDisconnectOverlay();

                // Resync state from host (host just reloaded — stopped)
                const state = data.state;
                if (state) {
                    if (state.bpm) {
                        this.currentBPM = state.bpm;
                        this.syncTempoValueBPM(state.bpm);
                    }
                    if (state.pitch_shift !== undefined) {
                        this.currentPitchShift = state.pitch_shift;
                        this.syncKeyDisplay();
                    }
                    // Stay stopped — host will send play command when ready
                    if (this.isPlaying) {
                        this.pause();
                    }
                }
                console.log('[Jam Guest] Host reconnected, waiting for host to resume playback');
            }
        });
    }

    async _loadJamGuestTrack(extractionData) {
        console.log('[Jam Guest] Loading track:', extractionData.title);
        this.showLoading(`Loading: ${extractionData.title || 'Track'}...`);

        // Stop current playback and clean up old audio nodes before loading new track
        await this.lightMixerCleanup();

        // Store extraction data
        this.currentExtractionData = extractionData;
        this.currentExtractionId = extractionData.extraction_id || extractionData.id || `jam_${Date.now()}`;
        this.currentExtractionVideoId = extractionData.video_id || null;

        // Set up stem URL prefix for jam stems
        const jamCode = window.JAM_CODE.replace('JAM-', '');
        window.JAM_STEM_URL_PREFIX = `/api/jam/stems/${jamCode}`;
        window.JAM_STEM_CACHE_BUSTER = `?eid=${encodeURIComponent(this.currentExtractionId)}`;

        // Parse stem paths (could be string or object)
        let stemPaths = extractionData.output_paths || extractionData.stems_paths;
        if (typeof stemPaths === 'string') {
            try {
                stemPaths = JSON.parse(stemPaths);
            } catch (e) {
                console.error('[Jam Guest] Failed to parse stem paths:', e);
                stemPaths = {};
            }
        }

        if (!stemPaths || Object.keys(stemPaths).length === 0) {
            // Fallback: fetch extraction data from server
            console.warn('[Jam Guest] No stem paths in initial data, fetching from server...');
            try {
                const jamCode = window.JAM_CODE.replace('JAM-', '');
                const resp = await fetch(`/api/jam/extraction/${jamCode}`);
                if (resp.ok) {
                    const serverData = await resp.json();
                    stemPaths = serverData.output_paths || serverData.stems_paths;
                    if (typeof stemPaths === 'string') {
                        stemPaths = JSON.parse(stemPaths);
                    }
                    // Merge any missing fields from server response
                    if (!extractionData.title && serverData.title) extractionData.title = serverData.title;
                    if (!extractionData.detected_bpm && serverData.detected_bpm) extractionData.detected_bpm = serverData.detected_bpm;
                    if (!extractionData.detected_key && serverData.detected_key) extractionData.detected_key = serverData.detected_key;
                    if (!extractionData.chords && serverData.chords) extractionData.chords = serverData.chords;
                    if (!extractionData.chords_data && serverData.chords_data) extractionData.chords_data = serverData.chords_data;
                    if (!extractionData.lyrics && serverData.lyrics) extractionData.lyrics = serverData.lyrics;
                    if (!extractionData.lyrics_data && serverData.lyrics_data) extractionData.lyrics_data = serverData.lyrics_data;
                    console.log('[Jam Guest] Got stem paths from server:', stemPaths);
                }
            } catch (fetchErr) {
                console.error('[Jam Guest] Server fallback failed:', fetchErr);
            }
        }

        if (!stemPaths || Object.keys(stemPaths).length === 0) {
            console.error('[Jam Guest] No stem paths available (initial data + server fallback)');
            this.hideLoading();
            this.showToast('No stems available', 'error');
            return;
        }

        console.log('[Jam Guest] Stem paths:', stemPaths);

        // Navigate to mixer
        this.navigateTo('mixer');

        // Set title
        const titleEl = document.getElementById('mobileMixerTitle');
        if (titleEl) titleEl.textContent = extractionData.title || 'Jam Session';

        // Show the mixer nav button
        const mixerNav = document.getElementById('mobileNavMixer');
        if (mixerNav) mixerNav.style.display = 'flex';

        // Set original BPM and key
        this.originalBPM = extractionData.detected_bpm || extractionData.bpm || 120;
        this.currentBPM = this.originalBPM;
        this.originalKey = extractionData.detected_key || extractionData.key || 'C major';
        this.beatOffset = extractionData.beat_offset || 0;

        // Update displays
        this.syncTempoValueBPM(this.currentBPM);
        this.syncKeyDisplay();

        // Load stems
        try {
            await this.loadStemsForJamGuest(stemPaths);
            console.log('[Jam Guest] Stems loaded successfully');

            // Load chords if available
            if (extractionData.chords || extractionData.chords_data) {
                const chordPayload = extractionData.chords_data || extractionData.chords;
                let parsedChords = null;
                try {
                    parsedChords = typeof chordPayload === 'string' ? JSON.parse(chordPayload) : chordPayload;
                    if (parsedChords && !Array.isArray(parsedChords) && Array.isArray(parsedChords.chords)) {
                        parsedChords = parsedChords.chords;
                    }
                } catch (e) {
                    console.warn('[Jam Guest] Failed to parse chords:', e);
                }
                if (Array.isArray(parsedChords)) {
                    this.setupChordDetailToggle();
                    this.setChordList(parsedChords);
                    this.beatsPerBar = extractionData.beats_per_bar || 4;
                    this.chordBPM = this.currentBPM;
                    this.displayChords();
                    this.initGridView2Popup();
                }
            }

            // Load lyrics if available
            if (extractionData.lyrics || extractionData.lyrics_data) {
                const lyricsPayload = extractionData.lyrics_data || extractionData.lyrics;
                let parsedLyrics = null;
                try {
                    parsedLyrics = typeof lyricsPayload === 'string' ? JSON.parse(lyricsPayload) : lyricsPayload;
                    // Handle wrapped format: {lyrics: [...]} or {words: [...]}
                    if (parsedLyrics && !Array.isArray(parsedLyrics)) {
                        if (Array.isArray(parsedLyrics.lyrics)) parsedLyrics = parsedLyrics.lyrics;
                        else if (Array.isArray(parsedLyrics.words)) parsedLyrics = parsedLyrics.words;
                        else if (Array.isArray(parsedLyrics.segments)) parsedLyrics = parsedLyrics.segments;
                    }
                } catch (e) {
                    console.warn('[Jam Guest] Failed to parse lyrics:', e);
                }
                if (Array.isArray(parsedLyrics) && parsedLyrics.length > 0) {
                    this.lyrics = parsedLyrics;
                    this.displayLyrics();
                    console.log('[Jam Guest] Loaded', parsedLyrics.length, 'lyrics segments');
                } else {
                    console.warn('[Jam Guest] Lyrics data found but not an array:', typeof parsedLyrics);
                }
            } else {
                console.log('[Jam Guest] No lyrics in extraction data');
            }

            // Metronome: guests have no client-side metronome any more (the host's
            // metronome is a stem; the jam stems route has no metronome stem yet).
            this.initMetronome(extractionData);

            // Apply pending state if any (convert state to playback command)
            if (this._pendingJamState) {
                console.log('[Jam Guest] Applying pending state:', this._pendingJamState);
                setTimeout(() => {
                    this._applyJamState(this._pendingJamState);
                    this._pendingJamState = null;
                }, 500);
            }
        } catch (error) {
            console.error('[Jam Guest] Failed to load stems:', error && error.stack || error);
            // Surface the REAL cause on the device: a phone has no console.
            this.showToast('Load failed: ' + ((error && error.message) || error), 'error', 8000);
        }

        this.hideLoading();
    }

    async loadStemsForJamGuest(stemPaths) {
        console.log('[Jam Guest] Loading host mix via POC jam routes...');
        if (typeof MobilePOC === 'undefined') throw new Error('Audio engine bridge (MobilePOC) not loaded');

        // AudioContext should already be initialized via user gesture in initJamGuestMode
        if (!this.audioContext || this.audioContext.state === 'closed') {
            console.warn('[Jam Guest] AudioContext not ready — reinitializing');
            await this.initAudioContext();
        }

        MobilePOC.unload();
        const container = document.getElementById('mobileTracksContainer');
        if (container) container.innerHTML = '';

        // Same POC pipeline as the host, through /api/jam/poc/* (host's cache):
        // real stems + metronome (all resolutions) + the host's baked count-in.
        // stemPaths (legacy jam payload) is no longer needed for audio.
        const meta = await MobilePOC.loadAllFromJam(window.JAM_CODE, (stage, pct) => {
            console.log('[Jam Guest] ' + stage + ' ' + pct + '%');
        });
        this.pocMeta = meta;
        this._adoptPocBase(meta);
        // Measure this device's real output latency (Safari reports none) so
        // jam anchors land right on iOS too. Best-effort, silent, 200 ms.
        if (MobilePOC.measureOutputLatency) MobilePOC.measureOutputLatency();
        Object.keys(this.stems).forEach((name) => this.createTrackControl(name));
        this.duration = MobilePOC.duration;
        console.log('[Jam Guest] Loaded', Object.keys(this.stems).length, 'stems (metronome incl.), duration', this.duration);

        // Refresh waveform if available
        if (this.renderWaveform) this.renderWaveform();
        this.updateTimeDisplay();
    }

    _handleJamPlaybackCommand(data) {
        if (!this.stems || Object.keys(this.stems).length === 0) {
            console.warn('[Jam Guest] Cannot handle playback - no stems loaded');
            this._pendingJamState = data;
            return;
        }

        // Ensure AudioContext is running (defensive for iOS)
        if (this.audioContext && this.audioContext.state === 'suspended') {
            console.warn('[Jam Guest] AudioContext suspended during playback — attempting resume');
            this.audioContext.resume().catch(e => console.error('[Jam Guest] Resume failed:', e));
        }

        const command = data.command;
        const position = data.position || 0;

        console.log(`[Jam Guest] Handling playback command: ${command} at ${position}s`);

        switch (command) {
            case 'play': {
                this.currentTime = position;
                this.playbackPosition = position;
                if (this.isPlaying && window.MobilePOC) MobilePOC.stopAll();
                this.isPlaying = false;
                // Anchored start (no count-in): schedule so the same sample is
                // heard at the same wall-clock instant as on the host.
                if (!(data.precount_beats > 0) && Number.isFinite(data.anchor_server_time)) {
                    const r = this._startAtAnchor(data);
                    console.log(`[Jam Guest] anchored start (${r.scheduled ? 'scheduled in ' + r.delayMs.toFixed(0) + 'ms' : 'catch-up ' + r.delayMs.toFixed(0) + 'ms'})`);
                    this._precountBeatsUsed = 0;
                    this._startPlaybackInternal();
                    break;
                }
                // Host used a count-in: play the SAME baked count-in WAV (the
                // host's plan was loaded from its POC cache), so guests hear the
                // identical clicks, sample-locked, and start together. Falls back
                // to a uniform start delay if the plan is unavailable.
                if (data.precount_beats > 0 && window.MobilePOC) {
                    if (window.PreCount && PreCount.plan && PreCount.plan.files) {
                        // Same baked count-in as the host. The host's anchor is
                        // the instant the SONG (post count-in) starts, so we
                        // wait until it is our turn to begin the lead-in: the
                        // count-in itself then lands in sync too.
                        PreCount.setBeats(data.precount_beats);
                        const leadSec = (typeof data.precount_seconds === 'number' && data.precount_seconds >= 0)
                            ? data.precount_seconds : 0;
                        const jc = this.jamClient;
                        let waitMs = 0;
                        if (jc && Number.isFinite(data.anchor_server_time) && typeof jc.serverNow === 'function') {
                            // anchor = when the song starts on the host; our lead-in
                            // must begin leadSec earlier.
                            waitMs = Math.max(0, (data.anchor_server_time - leadSec * 1000) - jc.serverNow());
                        }
                        const startCountIn = () => MobilePOC.playWithPrecount().then(() => this._startPlaybackInternal());
                        if (waitMs > 5) setTimeout(startCountIn, waitMs); else startCountIn();
                        this._precountBeatsUsed = 0;
                        break;
                    }
                    const bpm = this.currentBPM || 120;
                    const precountDuration = (typeof data.precount_seconds === 'number' && data.precount_seconds >= 0)
                        ? data.precount_seconds
                        : data.precount_beats * 60 / bpm;
                    console.log(`[Jam Guest] Precount (no host plan): sources delayed ${precountDuration.toFixed(3)}s`);
                    MobilePOC.engine.staticPos = Math.max(0, Math.min(position, this.duration || Infinity));
                    MobilePOC.engine.play(precountDuration);
                }
                this._precountBeatsUsed = 0;
                this._startPlaybackInternal();
                break;
            }
            case 'pause':
                this.pause();
                break;
            case 'stop':
                this.stop();
                break;
            case 'seek':
                this.seekToPosition(position);
                break;
        }
    }

    _applyJamState(state) {
        if (!this.stems || Object.keys(this.stems).length === 0) {
            console.warn('[Jam Guest] Cannot apply state — no stems loaded');
            this._pendingJamState = state;
            return;
        }

        console.log('[Jam Guest] Applying jam state:', state);

        // Apply tempo if different
        if (state.bpm && state.bpm !== this.currentBPM) {
            this.currentBPM = state.bpm;
            this.syncTempoValueBPM(state.bpm);
            this._applyTempoChange(state.bpm);
        }

        // Apply pitch if different
        if (state.pitch_shift !== undefined && state.pitch_shift !== this.currentPitchShift) {
            this.currentPitchShift = state.pitch_shift;
            this._applyPitchChange(state.pitch_shift);
        }

        // Seek to position and start playback if host is playing
        const position = state.position || 0;
        if (state.is_playing) {
            this.currentTime = position;
            this.playbackPosition = position;
            this.play();
        } else if (position > 0) {
            this.seekToPosition(position);
        }
    }

    /**
     * iOS/Safari suspends the AudioContext whenever the page is backgrounded
     * (or the screen locks) and resumes it out of step with the wall clock:
     * playback keeps its own drifted timeline while the host moved on. Watch
     * visibility and the context state, resume, and force an immediate resync
     * on the next heartbeat instead of waiting up to 5 s.
     */
    _installAudioResumeWatch() {
        if (this._audioResumeWatchInstalled) return;
        this._audioResumeWatchInstalled = true;
        const resync = async (why) => {
            try {
                const ctx = MobilePOC.audioContext;
                if (ctx && ctx.state === 'suspended') {
                    await ctx.resume();
                    console.log('[Jam Guest] AudioContext resumed after', why);
                }
                if (MobilePOC.measureOutputLatency) MobilePOC.measureOutputLatency();
                // Ask the host for a fresh anchor right away.
                if (this.jamClient && this.jamClient.socket && this.jamClient.isActive()) {
                    this.jamClient.socket.emit('jam_resync_request', { code: this.jamClient.getCode() });
                }
                this._forceHardResync = true;   // next heartbeat: seek, don't nudge
            } catch (e) { /* best effort */ }
        };
        document.addEventListener('visibilitychange', () => { if (!document.hidden) resync('visibility'); });
        window.addEventListener('focus', () => resync('focus'));
        window.addEventListener('pageshow', () => resync('pageshow'));
        const ctx = MobilePOC.audioContext;
        if (ctx && ctx.addEventListener) ctx.addEventListener('statechange', () => { if (ctx.state === 'running') resync('statechange'); });
    }

    // ── Jam clock helpers ────────────────────────────────────────────
    //
    // The host stamps every play/heartbeat with a TIME ANCHOR: the song
    // position `anchor_pos` and the SERVER-clock instant it is heard at
    // (`anchor_server_time`). jam-client keeps a running NTP-style estimate of
    // the server clock, so we can project where the host is RIGHT NOW on our
    // own clock - and, more importantly, schedule our own start so the same
    // sample is heard at the same wall-clock instant on every device.

    /** Host song position projected to this instant (null if no anchor). */
    _hostPosNow(data) {
        const jc = this.jamClient;
        if (!jc || typeof jc.elapsedSince !== 'function') return null;
        const anchorTs = data.anchor_server_time;
        const anchorPos = (typeof data.anchor_pos === 'number') ? data.anchor_pos : data.position;
        if (!Number.isFinite(anchorTs) || !Number.isFinite(anchorPos)) return null;
        const rate = Number.isFinite(data.rate) && data.rate > 0 ? data.rate : 1;
        // Host position as HEARD now; our own reading (engine.pos()) is what we
        // schedule, so compare like with like by adding our output latency.
        const outLat = MobilePOC.outputLatency ? MobilePOC.outputLatency() : 0;
        return anchorPos + jc.elapsedSince(anchorTs) * rate + outLat * rate;
    }

    /**
     * Start playback so that song position `anchorPos` is heard exactly at the
     * host's anchor instant. If that instant is already past (slow network),
     * start now from where the host is by then. Uses the POC engine's
     * play(whenDelay) - a sample-accurate scheduled start, not a "start now".
     */
    _startAtAnchor(data) {
        // A fresh start re-bases everything: drop the learned clock trim.
        if (MobilePOC.engine.setRateTrim) MobilePOC.engine.setRateTrim(1);
        this._trim = 1; this._trimBias = 1; this._lastDrift = null; this._lastDriftAt = null;
        const jc = this.jamClient;
        const anchorTs = data.anchor_server_time;
        const anchorPos = (typeof data.anchor_pos === 'number') ? data.anchor_pos : (data.position || 0);
        const rate = Number.isFinite(data.rate) && data.rate > 0 ? data.rate : 1;
        if (!jc || !Number.isFinite(anchorTs) || typeof jc.serverNow !== 'function') {
            MobilePOC.engine.staticPos = Math.max(0, anchorPos);
            MobilePOC.engine.play();
            return { scheduled: false, delayMs: 0 };
        }
        // The anchor is when the host HEARS the sample. We must SCHEDULE ours
        // that much earlier than our own output latency, so both speakers emit
        // it at the same instant.
        const outLatMs = (MobilePOC.outputLatency ? MobilePOC.outputLatency() : 0) * 1000;
        const aheadMs = (anchorTs - outLatMs) - jc.serverNow();   // >0: still time to schedule
        const SAFETY = 0.06;                            // engine's default scheduling margin
        if (aheadMs > 5) {
            MobilePOC.engine.staticPos = Math.max(0, anchorPos);
            MobilePOC.engine.play(aheadMs / 1000 + SAFETY);
            return { scheduled: true, delayMs: aheadMs };
        }
        // Anchor already passed: jump to where the host will be once we start.
        const catchUp = (-aheadMs) / 1000 * rate + SAFETY * rate;
        MobilePOC.engine.staticPos = Math.max(0, anchorPos + catchUp);
        MobilePOC.engine.play(SAFETY);
        return { scheduled: false, delayMs: aheadMs };
    }

    /**
     * Continuous drift correction. Small errors are absorbed silently by
     * nudging our anchor (no audible artefact); only a gross desync justifies
     * a re-seek, which is audible.
     */
    _correctDrift(hostPos) {
        const e = MobilePOC.engine;
        // After an iOS suspend/resume the timeline can be seconds off: snap.
        if (this._forceHardResync) {
            this._forceHardResync = false;
            const outLat0 = MobilePOC.outputLatency ? MobilePOC.outputLatency() : 0;
            MobilePOC.seek(Math.max(0, hostPos - outLat0));
            return { drift: e.pos() + outLat0 - hostPos, action: 'hard-resync' };
        }
        // hostPos is what the host HEARS now; e.pos() is what we SCHEDULE now.
        // Compare like with like: add our own output latency to our reading,
        // otherwise every device sits its own latency behind the host.
        const outLat = MobilePOC.outputLatency ? MobilePOC.outputLatency() : 0;
        const heardHere = e.pos() + outLat;
        const drift = heardHere - hostPos;            // >0 = we are ahead
        const abs = Math.abs(drift);

        // Gross desync (a real glitch, a suspend, a seek we missed): snap.
        if (abs >= 0.35) {
            MobilePOC.seek(Math.max(0, hostPos - outLat));
            if (e.setRateTrim) e.setRateTrim(1);
            this._trim = 1;
            return { drift, action: 'seek' };
        }

        // CLOCK SLAVING. Two sound cards never run at exactly the same speed
        // (tens of ppm apart), so a guest that starts aligned still slides by
        // tens of ms per minute - "in sync until the bridge". Nudging the
        // reported position hides the error without fixing the audio; a seek
        // is audible. Instead run imperceptibly faster/slower until the error
        // is absorbed, and keep the residual speed correction afterwards.
        //
        // Proportional term brings the current error to zero over ~8 s;
        // integral term learns the device's constant clock offset so the
        // correction survives between heartbeats.
        const CORRECTION_WINDOW = 8;                  // seconds to absorb the error
        this._trimBias = this._trimBias || 1;         // learned clock ratio
        if (abs > 0.02) {
            // measured slope since the last correction = our clock error
            const now = performance.now() / 1000;
            if (this._lastDriftAt && this._lastDrift != null) {
                const dt = now - this._lastDriftAt;
                if (dt > 0.5 && dt < 30) {
                    const slope = (drift - this._lastDrift) / dt;       // s per s
                    this._trimBias = Math.max(0.99, Math.min(1.01, this._trimBias - slope));
                }
            }
            this._lastDrift = drift; this._lastDriftAt = now;
        } else {
            this._lastDrift = drift; this._lastDriftAt = performance.now() / 1000;
        }
        const proportional = -drift / CORRECTION_WINDOW;                // catch up the offset
        const trim = Math.max(0.985, Math.min(1.015, this._trimBias + proportional));
        this._trim = trim;
        if (e.setRateTrim) e.setRateTrim(trim);
        if (abs < 0.012) return { drift, action: 'none' };
        return { drift, action: 'trim ' + ((trim - 1) * 100).toFixed(3) + '%' };
    }

    _handleJamSync(data) {
        if (!this.stems || Object.keys(this.stems).length === 0) return;

        // Sync tempo if host BPM differs
        if (data.bpm && data.bpm !== this.currentBPM) {
            this.currentBPM = data.bpm;
            this.syncTempoValueBPM(data.bpm);
            this._applyTempoChange(data.bpm);
        }

        // Where the host is RIGHT NOW (heartbeats travel: the raw position in
        // the payload is already stale by the one-way delay).
        const hostPosition = this._hostPosNow(data);
        const hostRaw = data.position || 0;
        const hostIsPlaying = data.is_playing;

        // If host is playing but guest is not, join at the projected position
        if (hostIsPlaying && !this.isPlaying) {
            const target = (hostPosition != null) ? hostPosition : hostRaw;
            console.log(`[Jam Guest] Host playing, guest not - joining at ${target.toFixed(2)}s`);
            this._startAtAnchor({ anchor_server_time: data.anchor_server_time, anchor_pos: data.position, rate: data.rate });
            this._startPlaybackInternal();
            return;
        }

        // If host stopped but guest is still playing, stop
        if (!hostIsPlaying && this.isPlaying) {
            console.log('[Jam Guest] Host stopped — stopping guest');
            this.pause();
            return;
        }

        // Continuous drift correction while both play
        if (hostIsPlaying && this.isPlaying && hostPosition != null) {
            const r = this._correctDrift(hostPosition);
            if (r.action !== 'none') {
                console.log(`[Jam Guest] drift ${(r.drift * 1000).toFixed(0)}ms -> ${r.action}`);
            }
        }
    }

    // The POC meta is the shared source of truth for the song's ORIGINAL tempo
    // and key (same values the desktop host derives its ratios from). The DB
    // fields (detected_bpm/detected_key) can be null for uploads, which left
    // originalBPM at 120 and turned every host tempo broadcast into a wrong
    // ratio on guests (bpm/120 instead of bpm/median). Keep the CURRENT tempo/
    // pitch state (a jam guest may have joined mid-change), re-anchor the base.
    _adoptPocBase(meta) {
        if (!meta) return;
        const base = Number(meta.median_bpm);
        if (Number.isFinite(base) && base > 0) {
            const hadCurrent = this.currentBPM && this.originalBPM && this.currentBPM !== this.originalBPM;
            const keepBpm = hadCurrent ? this.currentBPM : base;
            this.originalBPM = base;
            this.currentBPM = keepBpm;
        }
        if (meta.key_tonic) {
            this.originalKey = meta.key_tonic + (meta.key_mode ? ' ' + meta.key_mode : '');
        }
        if (typeof this.syncTempoValueBPM === 'function') this.syncTempoValueBPM(this.currentBPM);
        if (typeof this.syncKeyDisplay === 'function') this.syncKeyDisplay();
    }

    _applyTempoChange(bpm) {
        // Use the same setTempo path as the host for full audio pipeline update
        const ratio = bpm / this.originalBPM;
        this.setTempo(ratio);
    }

    _applyPitchChange(semitones) {
        // Use the same setPitch path as the host for full audio pipeline update
        this.setPitch(semitones);
    }

    _jamBroadcastPlayback(command, position, extra = {}) {
        if (this.jamClient && this.jamClient.isActive() && this.jamClient.getRole() === 'host') {
            this.jamClient.sendPlayback(command, position, extra);
        }
    }

    _jamBroadcastTrackLoad() {
        if (!this.jamClient || !this.jamClient.isActive() || this.jamClient.getRole() !== 'host') {
            console.log('[Jam] Not broadcasting track — conditions not met:', {
                hasClient: !!this.jamClient,
                isActive: this.jamClient?.isActive(),
                role: this.jamClient?.getRole()
            });
            return;
        }
        if (!this.currentExtractionId || !this.currentExtractionData) {
            console.log('[Jam] Not broadcasting track — no data:', {
                id: this.currentExtractionId,
                hasData: !!this.currentExtractionData
            });
            return;
        }
        console.log('[Jam] Broadcasting track:', {
            id: this.currentExtractionId,
            title: this.currentExtractionData?.title,
            hasStemsPaths: !!this.currentExtractionData?.stems_paths
        });
        this.jamClient.loadTrack(this.currentExtractionId, this.currentExtractionData);
    }

    _jamBroadcastTempo(bpm, originalBpm, syncRatio) {
        if (this.jamClient && this.jamClient.isActive() && this.jamClient.getRole() === 'host') {
            this.jamClient.sendTempo(bpm, originalBpm, syncRatio);
        }
    }

    _jamBroadcastPitch(pitchShift, currentKey) {
        if (this.jamClient && this.jamClient.isActive() && this.jamClient.getRole() === 'host') {
            this.jamClient.sendPitch(pitchShift, currentKey);
        }
    }

    _jamStartSyncHeartbeat() {
        this._jamStopSyncHeartbeat();
        if (!this.jamClient || !this.jamClient.isActive() || this.jamClient.getRole() !== 'host') return;
        this._jamSyncInterval = setInterval(() => {
            if (!this.isPlaying || !this.jamClient || !this.jamClient.isActive()) {
                this._jamStopSyncHeartbeat();
                return;
            }
            this.jamClient.socket.emit('jam_sync', {
                code: this.jamClient.getCode(),
                position: this.currentTime || 0,
                bpm: this.currentBPM || 120,
                is_playing: true,
                timestamp: Date.now()
            });
        }, 5000);
    }

    _jamStopSyncHeartbeat() {
        if (this._jamSyncInterval) {
            clearInterval(this._jamSyncInterval);
            this._jamSyncInterval = null;
        }
    }

    _showJamHostDisconnectOverlay(timeout) {
        // Create overlay if it doesn't exist
        let overlay = document.getElementById('jamHostDisconnectedOverlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'jamHostDisconnectedOverlay';
            overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.85);display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;text-align:center;padding:20px;';
            overlay.innerHTML = `
                <i class="fas fa-wifi" style="font-size:40px;color:#ff6b6b;margin-bottom:16px;opacity:0.8;"></i>
                <h2 style="margin:0 0 8px;font-size:1.3rem;">Host Disconnected</h2>
                <p style="color:#aaa;margin:0 0 20px;font-size:0.9rem;">Waiting for the host to reconnect...</p>
                <div id="jamDisconnectCountdown" style="font-size:48px;font-weight:700;color:#ff6b6b;font-family:monospace;margin-bottom:20px;">${timeout}</div>
                <p id="jamDisconnectMessage" style="color:#888;font-size:0.8rem;margin:0 0 16px;">Session will close if host doesn't return</p>
                <button id="jamDisconnectLeaveBtn" style="background:rgba(220,53,69,0.15);color:#dc3545;border:1px solid rgba(220,53,69,0.3);padding:10px 24px;border-radius:8px;cursor:pointer;font-size:0.9rem;">
                    <i class="fas fa-sign-out-alt"></i> Leave Now
                </button>`;
            document.body.appendChild(overlay);
            document.getElementById('jamDisconnectLeaveBtn').addEventListener('click', () => {
                window.location.href = '/mobile';
            });
        }

        overlay.style.display = 'flex';
        const countdownEl = document.getElementById('jamDisconnectCountdown');
        const messageEl = document.getElementById('jamDisconnectMessage');
        let remaining = timeout;
        countdownEl.textContent = remaining;
        messageEl.textContent = 'Session will close if host doesn\'t return';

        if (this._jamHostDisconnectTimer) clearInterval(this._jamHostDisconnectTimer);
        this._jamHostDisconnectTimer = setInterval(() => {
            remaining--;
            if (remaining <= 0) {
                clearInterval(this._jamHostDisconnectTimer);
                this._jamHostDisconnectTimer = null;
                countdownEl.textContent = '...';
                messageEl.textContent = 'Still waiting for host — you can leave anytime';
            } else {
                countdownEl.textContent = remaining;
            }
        }, 1000);
    }

    _hideJamHostDisconnectOverlay() {
        if (this._jamHostDisconnectTimer) {
            clearInterval(this._jamHostDisconnectTimer);
            this._jamHostDisconnectTimer = null;
        }
        const overlay = document.getElementById('jamHostDisconnectedOverlay');
        if (overlay) overlay.style.display = 'none';
    }

    renderJamPage() {
        const container = document.getElementById('mobileJamContent');
        if (!container) return;

        if (this.jamClient && this.jamClient.isActive()) {
            this.showJamActiveView(container);
        } else {
            this.showJamCreateView(container);
        }
    }

    showJamCreateView(container) {
        window._jamStartSession = () => {
            if (!this.jamClient) {
                this.showToast('Jam not ready — try refreshing', 'error');
                return;
            }
            this.jamClient.createSession();
        };

        container.innerHTML = `
            <div class="mobile-jam-create-section">
                <div class="mobile-jam-icon"><i class="fas fa-users"></i></div>
                <h2>Jam Session</h2>
                <p class="mobile-jam-description">
                    Create a jam session and invite others to listen along in sync.
                    Share via QR code or link — no login required for guests.
                </p>
                <button type="button" class="mobile-jam-create-btn" id="mobileJamCreateBtn"
                        onclick="window._jamStartSession()">
                    <i class="fas fa-play-circle"></i> Start Jam Session
                </button>
            </div>
        `;
    }

    showJamActiveView(container) {
        const code = this.jamClient.getCode();
        const shareUrl = `${window.location.origin}/jam/${code.replace('JAM-', '')}`;

        container.innerHTML = `
            <div class="mobile-jam-active-section">
                <div class="mobile-jam-code-label">SESSION CODE</div>
                <div class="mobile-jam-code-display">${code}</div>

                <div class="mobile-jam-qr-container" id="mobileJamQR"></div>

                <div class="mobile-jam-share-row">
                    <input class="mobile-jam-url-input" type="text" value="${shareUrl}" readonly id="mobileJamUrl">
                    <button class="mobile-jam-copy-btn" id="mobileJamCopyBtn">
                        <i class="fas fa-copy"></i>
                    </button>
                </div>

                <div class="mobile-jam-share-buttons">
                    <button class="mobile-jam-share-btn jam-share-whatsapp" id="mobileJamShareWhatsapp">
                        <i class="fab fa-whatsapp"></i> WhatsApp
                    </button>
                    <button class="mobile-jam-share-btn jam-share-email" id="mobileJamShareEmail">
                        <i class="fas fa-envelope"></i> Email
                    </button>
                    <button class="mobile-jam-share-btn jam-share-sms" id="mobileJamShareSms">
                        <i class="fas fa-sms"></i> SMS
                    </button>
                </div>

                <div class="mobile-jam-participants" id="mobileJamParticipants">
                    <h3>Participants</h3>
                    <div class="mobile-jam-participants-list" id="mobileJamParticipantsList"></div>
                </div>

                <button class="mobile-jam-end-btn" id="mobileJamEndBtn"
                        style="touch-action:manipulation;">
                    <i class="fas fa-times-circle"></i> End Session
                </button>
                <button class="mobile-jam-newcode-btn" id="mobileJamNewCodeBtn"
                        style="touch-action:manipulation;">
                    <i class="fas fa-sync-alt"></i> Get New Code
                </button>
            </div>
        `;

        // Generate QR code
        this.generateJamQRCode(shareUrl);

        // Use requestAnimationFrame + dual touchend/click for iOS reliability
        requestAnimationFrame(() => {
            // Copy button
            const copyBtn = document.getElementById('mobileJamCopyBtn');
            if (copyBtn) {
                let copyFired = false;
                const copyHandler = (e) => {
                    e.preventDefault();
                    if (copyFired) return;
                    copyFired = true;
                    setTimeout(() => { copyFired = false; }, 500);
                    const urlInput = document.getElementById('mobileJamUrl');
                    navigator.clipboard.writeText(urlInput.value).then(() => {
                        this.showToast('Link copied!', 'success');
                    }).catch(() => {
                        urlInput.select();
                        document.execCommand('copy');
                        this.showToast('Link copied!', 'success');
                    });
                };
                copyBtn.addEventListener('touchend', copyHandler, { passive: false });
                copyBtn.addEventListener('click', copyHandler);
            }

            // Share buttons
            const msg = `Join my jam session on StemTube! ${shareUrl}`;

            const whatsappBtn = document.getElementById('mobileJamShareWhatsapp');
            if (whatsappBtn) {
                let wFired = false;
                const wHandler = (e) => {
                    e.preventDefault();
                    if (wFired) return;
                    wFired = true;
                    setTimeout(() => { wFired = false; }, 500);
                    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank');
                };
                whatsappBtn.addEventListener('touchend', wHandler, { passive: false });
                whatsappBtn.addEventListener('click', wHandler);
            }

            const emailBtn = document.getElementById('mobileJamShareEmail');
            if (emailBtn) {
                let eFired = false;
                const eHandler = (e) => {
                    e.preventDefault();
                    if (eFired) return;
                    eFired = true;
                    setTimeout(() => { eFired = false; }, 500);
                    window.location.href = `mailto:?subject=${encodeURIComponent('Join my Jam Session')}&body=${encodeURIComponent(msg)}`;
                };
                emailBtn.addEventListener('touchend', eHandler, { passive: false });
                emailBtn.addEventListener('click', eHandler);
            }

            const smsBtn = document.getElementById('mobileJamShareSms');
            if (smsBtn) {
                let sFired = false;
                const sHandler = (e) => {
                    e.preventDefault();
                    if (sFired) return;
                    sFired = true;
                    setTimeout(() => { sFired = false; }, 500);
                    window.location.href = `sms:?body=${encodeURIComponent(msg)}`;
                };
                smsBtn.addEventListener('touchend', sHandler, { passive: false });
                smsBtn.addEventListener('click', sHandler);
            }

            // End session button
            const endBtn = document.getElementById('mobileJamEndBtn');
            if (endBtn) {
                let endFired = false;
                const endHandler = (e) => {
                    e.preventDefault();
                    if (endFired) return;
                    endFired = true;
                    setTimeout(() => { endFired = false; }, 500);
                    this.endJamSession();
                };
                endBtn.addEventListener('touchend', endHandler, { passive: false });
                endBtn.addEventListener('click', endHandler);
            }

            // Get New Code button
            const newCodeBtn = document.getElementById('mobileJamNewCodeBtn');
            if (newCodeBtn) {
                let ncFired = false;
                const ncHandler = (e) => {
                    e.preventDefault();
                    if (ncFired) return;
                    ncFired = true;
                    setTimeout(() => { ncFired = false; }, 500);
                    this._handleGetNewCode();
                };
                newCodeBtn.addEventListener('touchend', ncHandler, { passive: false });
                newCodeBtn.addEventListener('click', ncHandler);
            }
        });

        // Update participant list with current data
        if (this.jamClient.participants.length > 0) {
            this.updateJamParticipantList(this.jamClient.participants);
        }
    }

    updateJamParticipantList(participants) {
        const listEl = document.getElementById('mobileJamParticipantsList');
        if (!listEl) return;

        listEl.innerHTML = participants.map(p => `
            <div class="mobile-jam-participant ${p.role === 'host' ? 'mobile-jam-participant-host' : ''}">
                <i class="fas ${p.role === 'host' ? 'fa-crown' : 'fa-user'} jam-participant-icon"></i>
                <span class="jam-participant-name">${p.name}</span>
            </div>
        `).join('');
    }

    endJamSession() {
        if (!confirm('End this jam session? All participants will be disconnected.')) return;
        if (this.jamClient) {
            this.jamClient.endSession();
        }
        this.renderJamPage();
    }

    _handleGetNewCode() {
        if (!confirm('Delete your current jam code and get a new one?\nAll guests with the old QR code will need the new one.')) return;
        if (this.jamClient) {
            this.jamClient.endSession();
            this.jamClient.socket.emit('jam_delete_code', {});
            this.jamClient.socket.once('jam_code_deleted', () => {
                this.showToast('Code deleted. Start a new session to get a fresh code.', 'success');
                this.renderJamPage();
            });
            // Fallback if no response within 3s
            setTimeout(() => {
                this.renderJamPage();
            }, 3000);
        }
    }

    async generateJamQRCode(url) {
        const container = document.getElementById('mobileJamQR');
        if (!container) return;

        // Load QRCode library dynamically if not loaded
        if (typeof QRCode === 'undefined') {
            try {
                await this._loadQRScript('https://cdn.jsdelivr.net/npm/qrcode@1.4.4/build/qrcode.min.js');
            } catch (e) {
                console.warn('[Jam] QRCode library failed to load');
                container.innerHTML = `<div class="jam-qr-fallback">${url}</div>`;
                return;
            }
        }

        try {
            const canvas = document.createElement('canvas');
            await QRCode.toCanvas(canvas, url, {
                width: 180,
                margin: 2,
                color: { dark: '#ffffff', light: '#00000000' }
            });
            container.innerHTML = '';
            container.appendChild(canvas);
        } catch (e) {
            console.error('[Jam] QR generation error:', e);
            container.innerHTML = `<div class="jam-qr-fallback">${url}</div>`;
        }
    }

    _loadQRScript(src) {
        return new Promise((resolve, reject) => {
            if (document.querySelector(`script[src="${src}"]`)) {
                resolve();
                return;
            }
            const script = document.createElement('script');
            script.src = src;
            script.onload = resolve;
            script.onerror = reject;
            document.head.appendChild(script);
        });
    }
}

document.addEventListener('DOMContentLoaded', () => {
    console.log('[MobileApp] DOM ready');
    window.mobileApp = new MobileApp();
});
