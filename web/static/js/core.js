const tg = window.Telegram.WebApp;
tg.expand();

let _tgReadySignaled = false;
window.signalAppReady = function signalAppReady() {
    if (_tgReadySignaled) return;
    _tgReadySignaled = true;
    try { tg.ready(); } catch (e) {}
};

// Если экран-заставка с графом отсутствует, сообщаем Telegram о готовности сразу.
// Иначе intro.js вызовет signalAppReady() после предзагрузки обложек (с резервным таймаутом).
if (!document.getElementById('introStage')) {
    window.signalAppReady();
} else {
    setTimeout(window.signalAppReady, 2200);
}

const SETTINGS_STORAGE_KEY = 'spotyboty_settings_v1';
const LAST_TRACK_STORAGE_KEY = 'spotyboty_last_track_v1';

const ACCENT_PALETTES = {
    cool: {
        spotify: { accent: '#74d4a7', hover: '#8be0b8' }, // Cool Mint
        telegram: { accent: 'var(--tg-theme-button-color, #89b4fa)', hover: 'color-mix(in srgb, var(--tg-theme-button-color, #89b4fa) 85%, #ffffff 15%)' },
        purple: { accent: '#b4befe', hover: '#c7cfff' },  // Catppuccin Lavender
        pink: { accent: '#c6a0f6', hover: '#d5b7f9' },    // Catppuccin Cool Mauve
        orange: { accent: '#74c7ec', hover: '#8dd3f1' },  // Catppuccin Sapphire
        cyan: { accent: '#89dceb', hover: '#a1e5f0' },    // Catppuccin Sky
    },
    warm: {
        spotify: { accent: '#a6e3a1', hover: '#b8ebb4' }, // Catppuccin Mocha Green
        telegram: { accent: 'var(--tg-theme-button-color, #89b4fa)', hover: 'color-mix(in srgb, var(--tg-theme-button-color, #89b4fa) 85%, #ffffff 15%)' },
        purple: { accent: '#cba6f7', hover: '#d7b9fa' },  // Catppuccin Mocha Mauve
        pink: { accent: '#f38ba8', hover: '#f6a2b9' },    // Catppuccin Mocha Rose
        orange: { accent: '#fab387', hover: '#fbc4a1' },  // Catppuccin Mocha Peach
        cyan: { accent: '#94e2d5', hover: '#aae9de' },    // Catppuccin Mocha Teal
    },
};

function getActiveAccentPresets() {
    return ACCENT_PALETTES[userSettings.accentTone] || ACCENT_PALETTES.cool;
}

const FONT_PRESETS = {
    manrope: {
        family: "'Manrope', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        href: null, // уже подключён в <head>
    },
    jakarta: {
        family: "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        href: 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap',
    },
    space: {
        family: "'Space Grotesk', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        href: 'https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&display=swap',
    },
    unbounded: {
        family: "'Unbounded', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        href: 'https://fonts.googleapis.com/css2?family=Unbounded:wght@400;500;600;700&display=swap',
    },
    golos: {
        family: "'Golos Text', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        href: 'https://fonts.googleapis.com/css2?family=Golos+Text:wght@400;500;600;700&display=swap',
    },
    jbmono: {
        family: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
        href: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&display=swap',
    },
};

const loadedFontKeys = new Set(['manrope']);

function ensureFontLoaded(fontKey) {
    const preset = FONT_PRESETS[fontKey];
    if (!preset || !preset.href || loadedFontKeys.has(fontKey)) return;
    loadedFontKeys.add(fontKey);
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = preset.href;
    document.head.appendChild(link);
}

const DEFAULT_SETTINGS = {
    accent: 'spotify',
    accentTone: 'cool', // 'cool' | 'warm'
    accentFgMode: 'auto', // 'auto' | 'light' | 'dark'
    fontFamily: 'manrope', // 'manrope' | 'jakarta' | 'space' | 'unbounded' | 'golos' | 'jbmono'
    fpTheme: 'auto', // 'auto' | 'dark' | 'light'
    sortOrder: 'newest', // 'newest' | 'oldest' | 'title' | 'artist'
    density: 'normal', // 'normal' | 'compact'
    listStyle: 'flat', // 'flat' | 'cards'
    swipeMode: 'playlists', // 'playlists' | 'tracks'
    coverStyle: 'square', // 'square' | 'vinyl'
    ambientStyle: 'mesh', // 'mesh' | 'aurora' | 'bokeh' | 'parallax' | 'drift' | 'static'
    ambientMotion: 'medium', // 'off' | 'soft' | 'medium' | 'vivid'
    coverHalo: true,
    coverBeat: false,
    waveformSeek: false,
    waveformStyle: 'ribbon', // 'ribbon' | 'bars' | 'mountain'
    playbackRate: 1,
    volume: 1,
    audioFade: true,
    autoNext: true,
    eqEnabled: false,
    eqPreset: 'flat',
    eqBands: [0, 0, 0, 0, 0, 0],
    loudnessNorm: false,
    equalizer: true,
    ambientBg: true,
    hideSendBtn: false,
    hideDeleteBtn: false,
    dragReorder: false,
    autoOpenPlayer: false,
    rememberLastTrack: true,
    autoScroll: true,
    marquee: true,
    reducedMotion: false,
    haptic: true,
    mobileFullscreen: true,
};

function loadUserSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
        if (!raw) return { ...DEFAULT_SETTINGS };
        const parsed = JSON.parse(raw);
        if (parsed.hideSendBtn === undefined && typeof parsed.showSendBtn === 'boolean') {
            parsed.hideSendBtn = !parsed.showSendBtn;
        }
        delete parsed.showSendBtn;
        return { ...DEFAULT_SETTINGS, ...parsed };
    } catch (e) {
        return { ...DEFAULT_SETTINGS };
    }
}

let userSettings = loadUserSettings();
let isSettingsOpen = false;

function saveUserSettings() {
    try {
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(userSettings));
    } catch (e) {}
}

function getEffectiveFullPlayerTheme() {
    if (userSettings.fpTheme === 'dark' || userSettings.fpTheme === 'light') {
        return userSettings.fpTheme;
    }
    return tg.colorScheme || 'dark';
}

const DEFAULT_AMBIENT_PALETTE = [
    [29, 185, 84],
    [37, 99, 235],
    [168, 85, 247],
    [236, 72, 153],
];
let currentAmbientPalette = DEFAULT_AMBIENT_PALETTE.map(c => [...c]);

let lastAppliedTgHeaderColor = null;
const IS_DESKTOP_TG = ['tdesktop', 'macos', 'web', 'weba', 'webk'].includes(String(tg.platform || '').toLowerCase());
let tgBackButtonVisible = false;
let tgClosingConfirmEnabled = false;

if (!IS_DESKTOP_TG) {
    try { tg.disableVerticalSwipes?.(); } catch (e) {}
    try { tg.lockOrientation?.(); } catch (e) {}
}

function syncTelegramClosingConfirmation(active) {
    const shouldEnable = Boolean(active);
    if (shouldEnable === tgClosingConfirmEnabled) return;
    tgClosingConfirmEnabled = shouldEnable;
    try {
        if (shouldEnable) tg.enableClosingConfirmation?.();
        else tg.disableClosingConfirmation?.();
    } catch (e) {}
}

function syncTelegramSafeArea() {
    if (IS_DESKTOP_TG) {
        document.documentElement.style.setProperty('--tg-top-inset', '0px');
        document.body.classList.remove('tg-fullscreen');
        return;
    }
    const isFs = Boolean(tg.isFullscreen);
    document.body.classList.toggle('tg-fullscreen', isFs);
    if (!isFs) {
        document.documentElement.style.setProperty('--tg-top-inset', '0px');
        return;
    }
    const safeTop = Number(tg.safeAreaInset?.top) || 0;
    const contentTop = Number(tg.contentSafeAreaInset?.top) || 0;
    const totalTop = (safeTop + contentTop) > 0 ? (safeTop + contentTop) : 84;
    document.documentElement.style.setProperty('--tg-top-inset', `${totalTop}px`);
}

function syncTelegramMobileFullscreen() {
    if (IS_DESKTOP_TG) return;
    try {
        if (userSettings.mobileFullscreen) {
            if (typeof tg.requestFullscreen === 'function' && !tg.isFullscreen) {
                tg.requestFullscreen();
            }
        } else {
            if (typeof tg.exitFullscreen === 'function' && tg.isFullscreen) {
                tg.exitFullscreen();
            }
        }
        tg.disableVerticalSwipes?.();
    } catch (e) {}
    syncTelegramSafeArea();
}

try {
    tg.onEvent?.('fullscreenChanged', syncTelegramSafeArea);
    tg.onEvent?.('safeAreaChanged', syncTelegramSafeArea);
    tg.onEvent?.('contentSafeAreaChanged', syncTelegramSafeArea);
} catch (e) {}

function syncTelegramBackButton() {
    if (IS_DESKTOP_TG) return;
    const shouldShow = Boolean(
        isFullPlayerOpen || isSettingsOpen || isStatsOpen ||
        isPlActionsOpen || isPlModalOpen || isAddTracksModalOpen ||
        isTrackPlaylistsModalOpen || isTrackActionsOpen ||
        (typeof isRoomModalOpen !== 'undefined' && isRoomModalOpen) ||
        (typeof isDiscoverOpen !== 'undefined' && isDiscoverOpen)
    );
    if (shouldShow === tgBackButtonVisible) return;
    tgBackButtonVisible = shouldShow;
    try {
        if (shouldShow) tg.BackButton?.show();
        else tg.BackButton?.hide();
    } catch (e) {}
}

function rgbToHex(r, g, b) {
    const toHex = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function parseHexColor(hex) {
    if (!hex || typeof hex !== 'string') return null;
    const clean = hex.trim().replace(/^#/, '');
    if (clean.length === 3) {
        return [
            parseInt(clean[0] + clean[0], 16),
            parseInt(clean[1] + clean[1], 16),
            parseInt(clean[2] + clean[2], 16),
        ];
    }
    if (clean.length === 6) {
        const r = parseInt(clean.slice(0, 2), 16);
        const g = parseInt(clean.slice(2, 4), 16);
        const b = parseInt(clean.slice(4, 6), 16);
        if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
    }
    return null;
}

let tgHeaderMorphRafId = null;
let currentTgHeaderRgb = null;

function setTelegramHeaderColorSmooth(targetHex, instant = false) {
    if (tgHeaderMorphRafId !== null) {
        cancelAnimationFrame(tgHeaderMorphRafId);
        tgHeaderMorphRafId = null;
    }
    const targetRgb = parseHexColor(targetHex);
    if (!targetRgb || instant || userSettings.reducedMotion || !currentTgHeaderRgb) {
        currentTgHeaderRgb = targetRgb;
        try {
            tg.setHeaderColor?.(targetHex);
            tg.setBackgroundColor?.(targetHex);
            tg.setBottomBarColor?.(targetHex);
        } catch (e) {}
        return;
    }

    const startRgb = [...currentTgHeaderRgb];
    if (startRgb[0] === targetRgb[0] && startRgb[1] === targetRgb[1] && startRgb[2] === targetRgb[2]) {
        return;
    }

    const durationMs = 340;
    const startTime = performance.now();
    let lastTick = 0;

    const step = (now) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        const cur = [
            Math.round(startRgb[0] + (targetRgb[0] - startRgb[0]) * eased),
            Math.round(startRgb[1] + (targetRgb[1] - startRgb[1]) * eased),
            Math.round(startRgb[2] + (targetRgb[2] - startRgb[2]) * eased),
        ];
        currentTgHeaderRgb = cur;

        if (t >= 1 || now - lastTick >= 32) {
            lastTick = now;
            const hex = rgbToHex(cur[0], cur[1], cur[2]);
            try {
                tg.setHeaderColor?.(hex);
                tg.setBackgroundColor?.(hex);
                tg.setBottomBarColor?.(hex);
            } catch (e) {}
        }

        if (t < 1) {
            tgHeaderMorphRafId = requestAnimationFrame(step);
        } else {
            tgHeaderMorphRafId = null;
            currentTgHeaderRgb = [...targetRgb];
        }
    };

    tgHeaderMorphRafId = requestAnimationFrame(step);
}

function isIntroStageActive() {
    const el = document.getElementById('introStage');
    return Boolean(el && !el.classList.contains('leaving'));
}

function applyTelegramTheme(instant = false) {
    const scheme = tg.colorScheme || 'dark';
    const fpTheme = getEffectiveFullPlayerTheme();
    document.documentElement.dataset.theme = scheme;
    document.documentElement.dataset.fpTheme = fpTheme;
    if (typeof computeAccentFg === 'function') {
        document.documentElement.style.setProperty('--accent-fg', computeAccentFg(userSettings.accent));
    }
    const bgColor = tg.themeParams?.bg_color || (scheme === 'light' ? '#ffffff' : '#0f0f13');
    const targetColor = isIntroStageActive()
        ? '#0a0a0d'
        : isFullPlayerOpen
            ? (fpTheme === 'light' ? '#ffffff' : '#0f0f13')
            : bgColor;
    setTelegramHeaderColorSmooth(targetColor, instant);
}

function computeAccentFg(accentKey) {
    const mode = userSettings.accentFgMode || 'auto';
    if (mode === 'light') return '#ffffff';
    if (mode === 'dark') return '#11111b';
    const presets = getActiveAccentPresets();
    let hex = null;
    if (accentKey === 'telegram') {
        hex = tg.themeParams?.button_color || '#89b4fa';
    } else {
        hex = (presets[accentKey] || presets.spotify).accent;
    }
    const rgb = parseHexColor(hex);
    if (!rgb) return '#ffffff';
    const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
    return lum >= 170 ? '#11111b' : '#ffffff';
}

function applyUserSettings() {
    const presets = getActiveAccentPresets();
    const preset = presets[userSettings.accent] || presets.spotify;
    document.documentElement.style.setProperty('--accent', preset.accent);
    document.documentElement.style.setProperty('--accent-hover', preset.hover);
    document.documentElement.style.setProperty('--accent-fg', computeAccentFg(userSettings.accent));
    if (typeof accentPalette !== 'undefined' && accentPalette) {
        accentPalette.querySelectorAll('.accent-swatch').forEach((btn) => {
            const p = presets[btn.dataset.accent];
            if (p) btn.style.setProperty('--swatch', p.accent);
        });
    }
    const fontKey = FONT_PRESETS[userSettings.fontFamily] ? userSettings.fontFamily : 'manrope';
    ensureFontLoaded(fontKey);
    document.documentElement.style.setProperty('--app-font', FONT_PRESETS[fontKey].family);
    document.body.dataset.font = fontKey;
    document.body.classList.toggle('no-equalizer', !userSettings.equalizer);
    document.body.classList.toggle('no-ambient-bg', !userSettings.ambientBg);
    document.body.dataset.ambientStyle = userSettings.ambientStyle || 'mesh';
    document.body.dataset.ambientMotion = userSettings.ambientMotion || 'medium';
    document.body.classList.toggle('cover-halo', Boolean(userSettings.coverHalo));
    document.body.classList.toggle('cover-beat', Boolean(userSettings.coverBeat) && !userSettings.reducedMotion);
    document.body.classList.toggle('waveform-seek', Boolean(userSettings.waveformSeek));
    if (typeof scheduleWaveformFrame === 'function') scheduleWaveformFrame();
    document.body.classList.toggle('hide-send-btn', Boolean(userSettings.hideSendBtn));
    document.body.classList.toggle('hide-delete-btn', Boolean(userSettings.hideDeleteBtn));
    document.body.classList.toggle('compact-list', userSettings.density === 'compact');
    document.body.classList.toggle('cards-list', userSettings.listStyle === 'cards');
    document.body.classList.toggle('vinyl-cover', userSettings.coverStyle === 'vinyl');
    document.body.classList.toggle('no-marquee', !userSettings.marquee);
    document.body.classList.toggle('reduced-motion', Boolean(userSettings.reducedMotion));
    applyTelegramTheme();
    if (typeof syncAmbientRuntime === 'function') syncAmbientRuntime();
}

const initData = tg.initData || '';
const authHeaders = () => (initData ? { 'X-Telegram-Init-Data': initData } : {});

let allTracks = [];
let filteredTracks = [];
let userPlaylists = []; // [{ id, name, emoji, track_ids: [...] }]
let activePlaylistId = 'all'; // 'all' | number
let playbackQueueIds = []; // Очередь воспроизведения той вкладки, откуда запустили трек
let shuffledIds = [];
let currentFileId = null;
let isRepeat = false;
let isShuffle = false;
let isSeeking = false;
let isFullPlayerOpen = false;
let isSwitchingTrack = false;
let isPlActionsOpen = false;
let isPlModalOpen = false;
let isAddTracksModalOpen = false;
let isTrackPlaylistsModalOpen = false;
let isTrackActionsOpen = false;
let isStatsOpen = false;
let statsPeriod = 'all';
let listenSession = { fileId: null, accumSec: 0, lastResumeAt: null, duration: 0 };
let trackPlaylistsTargetFileId = null;
let trackActionsTargetFileId = null;
let pendingAddFileIdAfterCreate = null;
let editingPlaylistId = null;
let selectedModalEmoji = '🎧';
let pickerSelectedIds = new Set();
let suppressNextTrackClick = false;
let suppressNextTabClick = false;
let bokehParticles = [];
let ambientRafId = null;
let lastAmbientFrameTime = 0;
let paletteMorphRafId = null;

function haptic(style = 'light') {
    if (!userSettings.haptic) return;
    try {
        tg.HapticFeedback?.impactOccurred(style);
    } catch (e) {}
}

function getBaseQueueIds() {
    if (playbackQueueIds.length > 0) {
        const allSet = new Set(allTracks.map(t => t.file_id));
        const valid = playbackQueueIds.filter(id => allSet.has(id));
        if (valid.length > 0) return valid;
    }
    return filteredTracks.map(t => t.file_id);
}

function rebuildShuffleQueue() {
    const ids = [...getBaseQueueIds()];
    for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    if (currentFileId) {
        const idx = ids.indexOf(currentFileId);
        if (idx > 0) {
            ids.splice(idx, 1);
            ids.unshift(currentFileId);
        }
    }
    shuffledIds = ids;
}

function getActiveOrderIds() {
    const baseIds = getBaseQueueIds();
    if (isShuffle) {
        const validSet = new Set(baseIds);
        const cleaned = shuffledIds.filter(id => validSet.has(id));
        if (cleaned.length !== baseIds.length) {
            rebuildShuffleQueue();
            return shuffledIds;
        }
        return cleaned;
    }
    return baseIds;
}

function getCurrentIndex() {
    if (!currentFileId) return -1;
    return getActiveOrderIds().indexOf(currentFileId);
}

const audio = document.getElementById('audioElement');
const headerEl = document.getElementById('headerEl');
const playlistTabs = document.getElementById('playlistTabs');
const plActionsBackdrop = document.getElementById('plActionsBackdrop');
const plActionsTitle = document.getElementById('plActionsTitle');
const plActionsCloseBtn = document.getElementById('plActionsCloseBtn');
const plAddTracksBtn = document.getElementById('plAddTracksBtn');
const plEditBtn = document.getElementById('plEditBtn');
const plDeleteBtn = document.getElementById('plDeleteBtn');
const plModalBackdrop = document.getElementById('plModalBackdrop');
const plModalSheet = document.getElementById('plModalSheet');
const plModalTitle = document.getElementById('plModalTitle');
const plModalCloseBtn = document.getElementById('plModalCloseBtn');
const plEmojiPicker = document.getElementById('plEmojiPicker');
const plNameInput = document.getElementById('plNameInput');
const plModalSaveBtn = document.getElementById('plModalSaveBtn');
const addTracksBackdrop = document.getElementById('addTracksBackdrop');
const addTracksSheet = document.getElementById('addTracksSheet');
const addTracksTitle = document.getElementById('addTracksTitle');
const addTracksCloseBtn = document.getElementById('addTracksCloseBtn');
const addTracksSearch = document.getElementById('addTracksSearch');
const addTracksList = document.getElementById('addTracksList');
const addTracksSaveBtn = document.getElementById('addTracksSaveBtn');
const trackPlaylistsBackdrop = document.getElementById('trackPlaylistsBackdrop');
const trackPlaylistsSubtitle = document.getElementById('trackPlaylistsSubtitle');
const trackPlaylistsCloseBtn = document.getElementById('trackPlaylistsCloseBtn');
const trackPlaylistsList = document.getElementById('trackPlaylistsList');
const trackPlaylistsCreateBtn = document.getElementById('trackPlaylistsCreateBtn');
const trackActionsBackdrop = document.getElementById('trackActionsBackdrop');
const trackActionsTitle = document.getElementById('trackActionsTitle');
const trackActionsSubtitle = document.getElementById('trackActionsSubtitle');
const trackActionsCloseBtn = document.getElementById('trackActionsCloseBtn');
const trackActPlaylistBtn = document.getElementById('trackActPlaylistBtn');
const trackActSendBtn = document.getElementById('trackActSendBtn');
const trackActDeleteBtn = document.getElementById('trackActDeleteBtn');
const trackActDeleteLabel = document.getElementById('trackActDeleteLabel');
const scrollTopBtn = document.getElementById('scrollTopBtn');
const trackListEl = document.getElementById('trackList');
const searchInput = document.getElementById('searchInput');
const mobileSearchSlot = document.getElementById('mobileSearchSlot');
const searchToggleBtn = document.getElementById('searchToggleBtn');
const desktopSearchWrap = document.getElementById('desktopSearchWrap');
const searchCloseBtn = document.getElementById('searchCloseBtn');
let isDesktopSearchOpen = false;

document.body.classList.toggle('is-desktop', IS_DESKTOP_TG);

function openDesktopSearch() {
    if (!IS_DESKTOP_TG || !desktopSearchWrap) return;
    isDesktopSearchOpen = true;
    desktopSearchWrap.classList.add('open');
    if (searchToggleBtn) searchToggleBtn.classList.add('active');
    setTimeout(() => searchInput.focus(), 60);
}

function closeDesktopSearch() {
    if (!IS_DESKTOP_TG || !desktopSearchWrap || !isDesktopSearchOpen) return;
    isDesktopSearchOpen = false;
    desktopSearchWrap.classList.remove('open');
    if (searchToggleBtn) searchToggleBtn.classList.remove('active');
    searchInput.blur();
    if (searchInput.value) {
        searchInput.value = '';
        applySearchFilter();
    }
}

if (searchToggleBtn) {
    searchToggleBtn.addEventListener('click', () => {
        if (isDesktopSearchOpen) closeDesktopSearch();
        else openDesktopSearch();
    });
}
if (searchCloseBtn) {
    searchCloseBtn.addEventListener('click', closeDesktopSearch);
}

if (!IS_DESKTOP_TG && mobileSearchSlot && searchInput) {
    mobileSearchSlot.appendChild(searchInput);
    mobileSearchSlot.classList.add('active');
}
const playerBar = document.getElementById('playerBar');
const playerTitle = document.getElementById('playerTitle');
const playerArtist = document.getElementById('playerArtist');
const playerCover = document.getElementById('playerCover');
const playPauseBtn = document.getElementById('playPauseBtn');
const playIcon = document.getElementById('playIcon');
const pauseIcon = document.getElementById('pauseIcon');
const shuffleBtn = document.getElementById('shuffleBtn');
const prevBtn = document.getElementById('prevBtn');
const nextBtn = document.getElementById('nextBtn');
const repeatBtn = document.getElementById('repeatBtn');
const volumeMuteBtn = document.getElementById('volumeMuteBtn');
const volHighIcon = document.getElementById('volHighIcon');
const volMuteIcon = document.getElementById('volMuteIcon');
const volumeSlider = document.getElementById('volumeSlider');
const playerTrackTrigger = document.getElementById('playerTrackTrigger');
const seekWrapper = document.getElementById('seekWrapper');
const seekFill = document.getElementById('seekFill');
const seekThumb = document.getElementById('seekThumb');
const seekSlider = document.getElementById('seekSlider');
const currentTimeEl = document.getElementById('currentTime');
const totalTimeEl = document.getElementById('totalTime');

const fullPlayer = document.getElementById('fullPlayer');
const fpBgImgs = [document.getElementById('fpBgImgA'), document.getElementById('fpBgImgB')];
const fpBgAlts = [document.getElementById('fpBgAltA'), document.getElementById('fpBgAltB')];
const fpBokehCanvas = document.getElementById('fpBokehCanvas');
const fpCollapseBtn = document.getElementById('fpCollapseBtn');
const fpArtBox = document.getElementById('fpArtBox');
const fpCovers = [document.getElementById('fpCoverA'), document.getElementById('fpCoverB')];
const fpCoverFallback = document.getElementById('fpCoverFallback');
let fpActiveLayer = 0;
let fpCoverSeq = 0;
const fpTitle = document.getElementById('fpTitle');
const fpArtist = document.getElementById('fpArtist');
const fpSeekWrapper = document.getElementById('fpSeekWrapper');
const fpSeekFill = document.getElementById('fpSeekFill');
const fpSeekThumb = document.getElementById('fpSeekThumb');
const fpSeekSlider = document.getElementById('fpSeekSlider');
const fpCurrentTime = document.getElementById('fpCurrentTime');
const fpTotalTime = document.getElementById('fpTotalTime');
const fpShuffleBtn = document.getElementById('fpShuffleBtn');
const fpPrevBtn = document.getElementById('fpPrevBtn');
const fpPlayPauseBtn = document.getElementById('fpPlayPauseBtn');
const fpPlayIcon = document.getElementById('fpPlayIcon');
const fpPauseIcon = document.getElementById('fpPauseIcon');
const fpNextBtn = document.getElementById('fpNextBtn');
const fpRepeatBtn = document.getElementById('fpRepeatBtn');
const undoToast = document.getElementById('undoToast');
const undoToastText = document.getElementById('undoToastText');
const undoDeleteBtn = document.getElementById('undoDeleteBtn');
const settingsBtn = document.getElementById('settingsBtn');
const statsBtn = document.getElementById('statsBtn');
const statsBackdrop = document.getElementById('statsBackdrop');
const statsSheet = document.getElementById('statsSheet');
const statsCloseBtn = document.getElementById('statsCloseBtn');
const statsPeriodSegment = document.getElementById('statsPeriodSegment');
const statsBody = document.getElementById('statsBody');
const settingsBackdrop = document.getElementById('settingsBackdrop');
const settingsSheet = document.getElementById('settingsSheet');
const settingsCloseBtn = document.getElementById('settingsCloseBtn');
const accentPalette = document.getElementById('accentPalette');
const fpThemeSegment = document.getElementById('fpThemeSegment');
const sortSegment = document.getElementById('sortSegment');
const densitySegment = document.getElementById('densitySegment');
const swipeModeSegment = document.getElementById('swipeModeSegment');
const coverStyleSegment = document.getElementById('coverStyleSegment');
const ambientStyleSegment = document.getElementById('ambientStyleSegment');
const ambientMotionSegment = document.getElementById('ambientMotionSegment');
const sleepSegment = document.getElementById('sleepSegment');
const sleepTimerBadge = document.getElementById('sleepTimerBadge');
const speedSegment = document.getElementById('speedSegment');
const optAudioFade = document.getElementById('optAudioFade');
const optAutoNext = document.getElementById('optAutoNext');
const optEqualizer = document.getElementById('optEqualizer');
const optAmbientBg = document.getElementById('optAmbientBg');
const optCoverHalo = document.getElementById('optCoverHalo');
const optHideSendBtn = document.getElementById('optHideSendBtn');
const optHideDeleteBtn = document.getElementById('optHideDeleteBtn');
const optDragReorder = document.getElementById('optDragReorder');
const optAutoOpenPlayer = document.getElementById('optAutoOpenPlayer');
const optRememberLast = document.getElementById('optRememberLast');
const optAutoScroll = document.getElementById('optAutoScroll');
const optMarquee = document.getElementById('optMarquee');
const optReducedMotion = document.getElementById('optReducedMotion');
const optHaptic = document.getElementById('optHaptic');
const optMobileFullscreen = document.getElementById('optMobileFullscreen');
const settingsResetBtn = document.getElementById('settingsResetBtn');

