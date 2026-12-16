// ===== Minimalist Editorial Sound Graph Intro =====
(function initSoundGraphIntro() {
    const stageEl = document.getElementById('introStage');
    const canvasEl = document.getElementById('introCanvas');
    const graphLayerEl = document.getElementById('introGraphLayer');
    const subtitleEl = document.getElementById('introSubtitle');
    const hintEl = document.getElementById('introHint');
    const hintTextEl = document.getElementById('introHintText');

    if (!stageEl || !canvasEl || !graphLayerEl) return;

    // Пропускаем заставку, если Mini App открыт по invite-ссылке в Jam-комнату или по ссылке на трек
    const sp = new URLSearchParams(window.location.search);
    const startParam = (typeof tg !== 'undefined' && tg?.initDataUnsafe?.start_param)
        || sp.get('tgWebAppStartParam')
        || sp.get('room')
        || sp.get('track')
        || '';
    if (
        String(startParam).startsWith('room_')
        || String(startParam).startsWith('track_')
        || sp.has('room')
        || sp.has('track')
    ) {
        stageEl.remove();
        return;
    }

    const STATS_CACHE_KEY = 'spotyboty_intro_stats_v1';
    const forceOnboardingPreview = sp.get('intro') === 'new';

    const ctx = canvasEl.getContext('2d');
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let width = window.innerWidth;
    let height = window.innerHeight;
    let rafId = null;
    let dismissed = false;
    let dismissPulse = 0;
    let hintTimer = null;
    let swipeStartY = null;
    let pointerDownAt = 0;
    let pointerMoved = false;

    let nodes = [];
    let edges = []; // [0, idx] — только радиальные связи с центром
    let graphSignature = '';
    let graphBuiltAt = 0;

    function resizeCanvas() {
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        width = window.innerWidth;
        height = window.innerHeight;
        canvasEl.width = Math.round(width * dpr);
        canvasEl.height = Math.round(height * dpr);
        canvasEl.style.width = `${width}px`;
        canvasEl.style.height = `${height}px`;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function scheduleHint() {
        if (hintTimer) clearTimeout(hintTimer);
        if (hintEl) hintEl.classList.remove('visible');
        hintTimer = setTimeout(() => {
            if (!dismissed && hintEl) hintEl.classList.add('visible');
        }, 2400);
    }

    function isCoverUrlExpired(url) {
        if (!url) return true;
        try {
            const parsed = new URL(url, window.location.origin);
            const exp = Number(parsed.searchParams.get('exp') || 0);
            if (exp > 0 && exp <= Math.floor(Date.now() / 1000) + 30) {
                return true;
            }
        } catch (e) {}
        return false;
    }

    function playIntroTrackSafely(targetFileId) {
        if (!targetFileId || typeof playTrackById !== 'function') return;
        if (typeof allTracks !== 'undefined' && Array.isArray(allTracks) && allTracks.some(t => t.file_id === targetFileId)) {
            playTrackById(targetFileId, true);
            return;
        }
        // Если пользователь тапнул раньше, чем allTracks догрузился — ждём до 1.8 сек
        let tries = 0;
        const timer = setInterval(() => {
            tries += 1;
            if (typeof allTracks !== 'undefined' && Array.isArray(allTracks) && allTracks.some(t => t.file_id === targetFileId)) {
                clearInterval(timer);
                playTrackById(targetFileId, true);
            } else if (tries >= 18) {
                clearInterval(timer);
            }
        }, 100);
    }

    function buildGraphNodes(items, kind) {
        const sig = kind + ':' + (items || []).map(i => `${i.file_id || i.id}:${i.plays || 0}`).join(',');
        if (sig === graphSignature) {
            // Состав треков тот же — тихо обновим cover_url на месте (если в кэше были протухшие подписи)
            if (Array.isArray(items) && items.length && nodes.length) {
                items.slice(0, 7).forEach((track, idx) => {
                    const node = nodes[idx];
                    if (!node || !node.el || !track.cover_url) return;
                    const freshSrc = `${track.cover_url}&w=256`;
                    const circle = node.el.querySelector('.sg-node-circle');
                    const fb = node.el.querySelector('.sg-node-fallback');
                    let img = node.el.querySelector('.sg-node-circle img');
                    if (!img && circle) {
                        img = document.createElement('img');
                        img.alt = '';
                        img.loading = 'eager';
                        img.onerror = function () {
                            this.style.display = 'none';
                            if (fb) fb.style.display = 'flex';
                        };
                        circle.insertBefore(img, circle.firstChild);
                    }
                    if (img && img.getAttribute('src') !== freshSrc) {
                        img.style.display = 'block';
                        if (fb) fb.style.display = 'none';
                        img.src = freshSrc;
                    }
                });
            }
            return;
        }
        graphSignature = sig;

        graphLayerEl.innerHTML = '';
        nodes = [];
        edges = [];
        graphBuiltAt = performance.now();

        const minSide = Math.min(width, height);
        const orbitBase = Math.min(minSide * 0.34, 146);
        const distPattern = [0.92, 1.1, 0.86, 1.12, 0.96, 1.05];

        if (kind === 'onboarding' || !items || !items.length) {
            if (subtitleEl) subtitleEl.textContent = 'SPOTYBOTY';
            if (hintTextEl) hintTextEl.textContent = 'Tap + to add your first track';

            const centerEl = document.createElement('button');
            centerEl.type = 'button';
            centerEl.className = 'sg-node sg-node-center sg-node-add';
            centerEl.setAttribute('aria-label', 'Add your first track');
            centerEl.innerHTML = `
                <span class="sg-node-circle sg-add-circle">
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
                </span>
                <span class="sg-node-label">Add track</span>
            `;
            centerEl.addEventListener('click', (e) => {
                e.stopPropagation();
                dismissIntro(() => {
                    if (typeof openDiscoverModal === 'function') openDiscoverModal();
                });
            });
            graphLayerEl.appendChild(centerEl);
            nodes.push({
                isCenter: true,
                size: 84,
                baseAngle: 0,
                baseDist: 0,
                driftSpeed: 0.35,
                driftAmp: 1.5,
                phase: 0,
                revealDelay: 40,
                x: width * 0.5,
                y: height * 0.49,
                el: centerEl,
            });

            const ghostCount = 5;
            for (let i = 0; i < ghostCount; i++) {
                const angle = -Math.PI / 2 + 0.52 + (i * Math.PI * 2) / ghostCount + (i % 2 ? 0.12 : -0.09);
                const dist = orbitBase * distPattern[i % distPattern.length];
                const ghostEl = document.createElement('div');
                ghostEl.className = 'sg-node sg-node-ghost';
                ghostEl.innerHTML = `<span class="sg-node-circle sg-ghost-circle"></span>`;
                graphLayerEl.appendChild(ghostEl);
                nodes.push({
                    isCenter: false,
                    size: 42,
                    baseAngle: angle,
                    baseDist: dist,
                    driftSpeed: 0.3 + i * 0.05,
                    driftAmp: 2.5,
                    phase: i * 1.2,
                    revealDelay: 150 + i * 100,
                    x: width * 0.5,
                    y: height * 0.49,
                    el: ghostEl,
                });
                edges.push([0, i + 1]);
            }
            return;
        }

        const slice = items.slice(0, 7);
        const maxPlays = Math.max(1, ...slice.map(t => Number(t.plays) || 0));

        if (subtitleEl) {
            subtitleEl.textContent = kind === 'stats' ? 'MOST PLAYED' : 'YOUR LIBRARY';
        }
        if (hintTextEl) {
            hintTextEl.textContent = 'Tap a track or swipe up';
        }

        const satellites = slice.length - 1;
        // Смещаем базовый угол (~33°) + лёгкая органическая асимметрия, чтобы узлы не выстраивались в крест "+"
        const angleOffset = satellites === 4 ? 0.62 : 0.48;
        slice.forEach((track, idx) => {
            const isCenter = idx === 0;
            const plays = Number(track.plays) || 0;
            const weight = kind === 'stats' && plays > 0 ? (plays / maxPlays) : (1 - idx * 0.1);
            const size = isCenter ? 92 : Math.round(54 + weight * 18);
            const satIdx = idx - 1;
            const jitter = satIdx % 2 === 0 ? 0.13 : -0.10;
            const angle = isCenter
                ? 0
                : (-Math.PI / 2 + angleOffset + (satIdx * Math.PI * 2) / Math.max(1, satellites) + jitter);
            const dist = isCenter
                ? 0
                : orbitBase * distPattern[satIdx % distPattern.length];

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `sg-node ${isCenter ? 'sg-node-center' : ''}`;
            btn.style.setProperty('--sg-size', `${size}px`);
            btn.style.opacity = '0';
            btn.setAttribute('aria-label', `Play ${track.title || 'track'}`);

            const coverSrc = (track.cover_url && !isCoverUrlExpired(track.cover_url))
                ? `${track.cover_url}&w=256`
                : '';

            btn.innerHTML = `
                <span class="sg-node-circle">
                    ${coverSrc
                        ? `<img src="${coverSrc}" alt="" loading="eager" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';"><span class="sg-node-fallback" style="display:none;">♪</span>`
                        : `<span class="sg-node-fallback">♪</span>`}
                </span>
                <span class="sg-node-label">${escapeHtml(track.title || track.name || 'Untitled')}</span>
            `;

            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const targetFileId = track.file_id;
                dismissIntro(() => {
                    playIntroTrackSafely(targetFileId);
                });
            });
            btn.addEventListener('pointerdown', (e) => e.stopPropagation());

            graphLayerEl.appendChild(btn);
            nodes.push({
                isCenter,
                fileId: track.file_id,
                size,
                baseAngle: angle,
                baseDist: dist,
                driftSpeed: 0.28 + idx * 0.04,
                driftAmp: isCenter ? 1.5 : 2.8,
                phase: idx * 1.1,
                revealDelay: isCenter ? 40 : 160 + satIdx * 115,
                x: width * 0.5,
                y: height * 0.49,
                el: btn,
            });

            if (!isCenter) {
                edges.push([0, idx]);
            }
        });
    }

    function renderFrame(now) {
        const t = now * 0.001;
        const elapsed = Math.max(0, now - graphBuiltAt);
        const cx = width * 0.5;
        const cy = height * 0.49;

        if (dismissed) {
            dismissPulse = Math.min(1, dismissPulse + 0.09);
        }
        const expand = 1 + dismissPulse * 0.16;

        for (const n of nodes) {
            const rawP = Math.max(0, Math.min(1, (elapsed - (n.revealDelay || 0)) / 420));
            const eased = 1 - Math.pow(1 - rawP, 3);
            const scale = 0.72 + 0.28 * eased;

            const a = n.baseAngle + Math.sin(t * 0.22 + n.phase) * 0.025;
            const d = n.baseDist * expand + Math.sin(t * n.driftSpeed + n.phase) * n.driftAmp;
            n.x = cx + Math.cos(a) * d;
            n.y = cy + Math.sin(a) * d;
            if (n.el) {
                n.el.style.opacity = eased.toFixed(3);
                n.el.style.transform = `translate3d(${n.x.toFixed(1)}px, ${n.y.toFixed(1)}px, 0) translate(-50%, -50%) scale(${scale.toFixed(3)})`;
            }
        }

        // Чистые тонкие радиальные линии 1px, плавно вытягивающиеся к каждому узлу по очереди
        ctx.clearRect(0, 0, width, height);
        const fade = 1 - dismissPulse;

        ctx.lineWidth = 1;
        for (const [ia, ib] of edges) {
            const a = nodes[ia];
            const b = nodes[ib];
            if (!a || !b) continue;
            const lineStart = Math.max(0, (b.revealDelay || 0) - 70);
            const lp = Math.max(0, Math.min(1, (elapsed - lineStart) / 360));
            if (lp <= 0) continue;
            const le = 1 - Math.pow(1 - lp, 3);
            const ex = a.x + (b.x - a.x) * le;
            const ey = a.y + (b.y - a.y) * le;

            ctx.strokeStyle = `rgba(255, 255, 255, ${(0.14 * le * fade).toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(ex, ey);
            ctx.stroke();
        }

        if (!dismissed || dismissPulse < 1) {
            rafId = requestAnimationFrame(renderFrame);
        } else {
            rafId = null;
        }
    }

    function dismissIntro(afterCb) {
        if (dismissed) return;
        dismissed = true;
        if (hintTimer) {
            clearTimeout(hintTimer);
            hintTimer = null;
        }
        if (typeof haptic === 'function') haptic('light');
        stageEl.classList.add('leaving');

        // Блокируем мобильный ghost-click, чтобы тап по фону заставки не проваливался в трек под ней
        const swallowGhostClick = (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
        };
        window.addEventListener('click', swallowGhostClick, true);
        setTimeout(() => {
            window.removeEventListener('click', swallowGhostClick, true);
        }, 420);

        if (typeof afterCb === 'function') {
            setTimeout(afterCb, 120);
        }
        setTimeout(() => {
            if (rafId) cancelAnimationFrame(rafId);
            window.removeEventListener('resize', resizeCanvas);
            stageEl.remove();
        }, 360);
    }

    function loadInitialFromCache() {
        try {
            const raw = localStorage.getItem(STATS_CACHE_KEY);
            if (raw) {
                const cached = JSON.parse(raw);
                if (Array.isArray(cached) && cached.length >= 2) {
                    buildGraphNodes(cached, 'stats');
                    return true;
                }
            }
        } catch (e) {}
        return false;
    }

    async function hydrateGraphData() {
        if (navigator.onLine) {
            try {
                const headers = typeof authHeaders === 'function' ? authHeaders() : {};
                let topTracks = [];

                for (const period of ['30d', 'all']) {
                    const res = await fetch(`/api/stats?period=${period}`, { headers, credentials: 'same-origin' });
                    if (!res.ok) break;
                    const data = await res.json();
                    const inLib = (data.top_tracks || []).filter(t => t.in_library && t.file_id);
                    if (inLib.length >= 2) {
                        topTracks = inLib;
                        break;
                    }
                    if (inLib.length > topTracks.length) topTracks = inLib;
                }

                if (topTracks.length >= 2) {
                    try { localStorage.setItem(STATS_CACHE_KEY, JSON.stringify(topTracks.slice(0, 7))); } catch (e) {}
                    if (!dismissed) buildGraphNodes(topTracks, 'stats');
                    return;
                }
            } catch (e) {}
        }

        const tryLibrary = () => {
            if (dismissed) return true;
            if (typeof allTracks !== 'undefined' && Array.isArray(allTracks) && allTracks.length > 0) {
                buildGraphNodes(allTracks.slice(0, 7), 'library');
                return true;
            }
            return false;
        };

        if (!tryLibrary()) {
            let attempts = 0;
            const poll = setInterval(() => {
                attempts += 1;
                if (tryLibrary() || dismissed) {
                    clearInterval(poll);
                } else if (attempts >= 8) {
                    clearInterval(poll);
                    if (!dismissed && nodes.length === 0) {
                        buildGraphNodes([], 'onboarding');
                    }
                }
            }, 150);
        }
    }

    stageEl.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.sg-node')) return;
        swipeStartY = e.clientY;
        pointerDownAt = performance.now();
        pointerMoved = false;
    });

    stageEl.addEventListener('pointermove', (e) => {
        if (swipeStartY !== null) {
            const dy = e.clientY - swipeStartY;
            if (Math.abs(dy) > 12) pointerMoved = true;
            if (dy < -48) {
                swipeStartY = null;
                dismissIntro();
            }
        }
    });

    stageEl.addEventListener('pointerup', (e) => {
        if (e.target.closest('.sg-node')) return;
        const dt = performance.now() - pointerDownAt;
        swipeStartY = null;
        if (!pointerMoved && dt < 450) {
            if (e.cancelable) e.preventDefault();
            dismissIntro();
        }
    });

    stageEl.addEventListener('pointercancel', () => {
        swipeStartY = null;
    });

    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);

    if (forceOnboardingPreview) {
        buildGraphNodes([], 'onboarding');
        stageEl.classList.add('open');
        scheduleHint();
        rafId = requestAnimationFrame(renderFrame);
        return;
    }

    if (!loadInitialFromCache()) {
        if (typeof allTracks !== 'undefined' && Array.isArray(allTracks) && allTracks.length > 0) {
            buildGraphNodes(allTracks.slice(0, 7), 'library');
        }
    }

    stageEl.classList.add('open');
    scheduleHint();
    rafId = requestAnimationFrame(renderFrame);
    hydrateGraphData();
})();
