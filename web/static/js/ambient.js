// ===== Cover Palette Extraction & Bokeh Canvas =====
const coverPaletteCache = new Map();

function boostColorVividness(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const avg = (r + g + b) / 3;
    const sat = max === 0 ? 0 : (max - min) / max;
    const boost = sat < 0.35 ? 1.45 : 1.18;
    let nr = Math.min(255, Math.max(0, Math.round(avg + (r - avg) * boost)));
    let ng = Math.min(255, Math.max(0, Math.round(avg + (g - avg) * boost)));
    let nb = Math.min(255, Math.max(0, Math.round(avg + (b - avg) * boost)));
    // Держим яркость в комфортном диапазоне: не слишком темно и без выжигания в белый
    const lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
    if (lum < 75 && lum > 1) {
        const k = 90 / lum;
        nr = Math.min(255, Math.round(nr * k));
        ng = Math.min(255, Math.round(ng * k));
        nb = Math.min(255, Math.round(nb * k));
    } else if (lum > 185) {
        const k = 175 / lum;
        nr = Math.round(nr * k);
        ng = Math.round(ng * k);
        nb = Math.round(nb * k);
    }
    return [nr, ng, nb];
}

const fpBgEl = fullPlayer.querySelector('.fp-bg');
const fpArtHaloEl = fullPlayer.querySelector('.fp-art-halo');

function writeAmbientPaletteVars(palette) {
    for (let i = 0; i < 4; i++) {
        const [r, g, b] = palette[i] || DEFAULT_AMBIENT_PALETTE[i];
        const val = `rgb(${r}, ${g}, ${b})`;
        if (fpBgEl) fpBgEl.style.setProperty(`--fp-c${i + 1}`, val);
        if (fpArtHaloEl) fpArtHaloEl.style.setProperty(`--fp-c${i + 1}`, val);
    }
}

function applyAmbientPalette(targetPalette, instant = false) {
    if (paletteMorphRafId !== null) {
        cancelAnimationFrame(paletteMorphRafId);
        paletteMorphRafId = null;
    }

    const normalizedTarget = Array.from({ length: 4 }, (_, i) => [
        ...(targetPalette[i] || DEFAULT_AMBIENT_PALETTE[i])
    ]);

    // CSS-переменные обновляем ОДИН раз за трек, чтобы мобильный GPU не перерисовывал
    // градиентные текстуры по 20–40 раз за время свайпа (это и вызывало глитчи/разрывы)
    writeAmbientPaletteVars(normalizedTarget);

    // Для Canvas-режимов («Боке» и «Дрейф») можно безопасно и плавно морфить цвета (без перерисовки CSS-слоёв)
    const isCanvasAmbient = userSettings.ambientStyle === 'bokeh' || userSettings.ambientStyle === 'drift';
    if (instant || userSettings.reducedMotion || !isFullPlayerOpen || !isCanvasAmbient) {
        currentAmbientPalette = normalizedTarget;
        return;
    }

    const startPalette = currentAmbientPalette.map(c => [...c]);
    const durationMs = 680;
    const startTime = performance.now();

    const step = (now) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        currentAmbientPalette = Array.from({ length: 4 }, (_, i) => [
            Math.round(startPalette[i][0] + (normalizedTarget[i][0] - startPalette[i][0]) * eased),
            Math.round(startPalette[i][1] + (normalizedTarget[i][1] - startPalette[i][1]) * eased),
            Math.round(startPalette[i][2] + (normalizedTarget[i][2] - startPalette[i][2]) * eased),
        ]);

        if (t < 1) {
            paletteMorphRafId = requestAnimationFrame(step);
        } else {
            paletteMorphRafId = null;
            currentAmbientPalette = normalizedTarget;
        }
    };

    paletteMorphRafId = requestAnimationFrame(step);
}

function extractCoverPalette(img, coverUrl) {
    if (coverPaletteCache.has(coverUrl)) {
        applyAmbientPalette(coverPaletteCache.get(coverUrl));
        return;
    }
    try {
        const canvas = document.createElement('canvas');
        canvas.width = 16;
        canvas.height = 16;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;

        const candidates = [];
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
            if (a < 180) continue;
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (lum < 22 || lum > 242) continue;
            const sat = max === 0 ? 0 : (max - min) / max;
            const score = sat * 2.2 + (1 - Math.abs(lum - 135) / 135);
            candidates.push({ r, g, b, score });
        }

        candidates.sort((a, b) => b.score - a.score);
        const picked = [];
        for (const c of candidates) {
            const distinct = picked.every(p => {
                const dr = p[0] - c.r, dg = p[1] - c.g, db = p[2] - c.b;
                return (dr * dr + dg * dg + db * db) > 3600;
            });
            if (distinct) {
                picked.push(boostColorVividness(c.r, c.g, c.b));
                if (picked.length === 4) break;
            }
        }

        while (picked.length < 4) {
            if (picked.length > 0) {
                const base = picked[picked.length - 1];
                picked.push([base[2], base[0], base[1]]);
            } else {
                picked.push([...DEFAULT_AMBIENT_PALETTE[picked.length]]);
            }
        }

        coverPaletteCache.set(coverUrl, picked);
        if (coverPaletteCache.size > 60) {
            const firstKey = coverPaletteCache.keys().next().value;
            coverPaletteCache.delete(firstKey);
        }
        applyAmbientPalette(picked);
    } catch (e) {
        applyAmbientPalette(DEFAULT_AMBIENT_PALETTE);
    }
}

const BOKEH_COUNT = 26;
const DRIFT_SHAPE_COUNT = 14;
const DRIFT_SHAPE_KINDS = ['blob', 'pebble', 'squircle', 'pill'];
let driftShapes = [];

function spawnDriftShape(w, h, colorIdx, randomLife = false) {
    const depth = 0.45 + Math.random() * 0.75; // параллакс-глубина
    const size = (68 + Math.random() * 112) * (0.78 + depth * 0.38); // крупные пятна ~60–185px
    const angle = Math.random() * Math.PI * 2;
    const speed = (0.14 + Math.random() * 0.28) * depth;
    const kind = DRIFT_SHAPE_KINDS[Math.floor(Math.random() * DRIFT_SHAPE_KINDS.length)];
    const lobes = kind === 'pebble' ? 5 : 7;
    const lobeRadii = Array.from({ length: lobes }, () => 0.76 + Math.random() * 0.36);
    const lobePhases = Array.from({ length: lobes }, () => Math.random() * Math.PI * 2);
    return {
        x: Math.random() * w,
        y: Math.random() * h,
        vx: Math.cos(angle) * speed * 0.75,
        vy: -Math.abs(Math.sin(angle) * speed) - 0.1 * depth,
        size,
        kind,
        lobes,
        lobeRadii,
        lobePhases,
        aspect: 0.58 + Math.random() * 0.34,
        hasRim: Math.random() < 0.38,
        rot: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 0.008 * depth,
        swayPhase: Math.random() * Math.PI * 2,
        swaySpeed: 0.006 + Math.random() * 0.01,
        morphPhase: Math.random() * Math.PI * 2,
        life: randomLife ? Math.random() : 0,
        lifeSpeed: 0.00075 + Math.random() * 0.001, // ~15–28 сек жизни
        baseAlpha: (0.16 + Math.random() * 0.22) * (0.7 + depth * 0.3),
        colorIdx: colorIdx % 4,
    };
}

function initDriftShapes(w, h) {
    driftShapes = Array.from({ length: DRIFT_SHAPE_COUNT }, (_, idx) =>
        spawnDriftShape(w, h, idx, true)
    );
}

function traceOrganicBlob(ctx, rad, lobeRadii, lobePhases, morphPhase, aspect) {
    const n = lobeRadii.length;
    const pts = new Array(n);
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const wobble = 1 + 0.1 * Math.sin(morphPhase + lobePhases[i]);
        const r = rad * lobeRadii[i] * wobble;
        pts[i] = { x: Math.cos(a) * r, y: Math.sin(a) * r * aspect };
    }
    ctx.beginPath();
    const last = pts[n - 1];
    const first = pts[0];
    ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
    for (let i = 0; i < n; i++) {
        const p0 = pts[i];
        const p1 = pts[(i + 1) % n];
        ctx.quadraticCurveTo(p0.x, p0.y, (p0.x + p1.x) * 0.5, (p0.y + p1.y) * 0.5);
    }
    ctx.closePath();
}

function drawDriftShape(ctx, s, r, g, b, alpha) {
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.rotate(s.rot);

    // Плавный scale при спавне и растворении
    const spawnT = Math.min(1, s.life / 0.2);
    const fadeOutT = s.life > 0.76 ? Math.max(0, (1 - s.life) / 0.24) : 1;
    const scale = 0.58 + 0.42 * (1 - Math.pow(1 - spawnT, 3)) * (0.88 + 0.12 * fadeOutT);
    ctx.scale(scale, scale);

    const rad = s.size * 0.5;

    if (s.kind === 'blob' || s.kind === 'pebble') {
        traceOrganicBlob(ctx, rad, s.lobeRadii, s.lobePhases, s.morphPhase, s.kind === 'pebble' ? s.aspect : 0.92);
    } else if (s.kind === 'pill') {
        const w = rad * 2.05;
        const h = rad * (0.85 + s.aspect * 0.35);
        const corner = h * 0.5;
        ctx.beginPath();
        ctx.moveTo(-w * 0.5 + corner, -h * 0.5);
        ctx.arcTo(w * 0.5, -h * 0.5, w * 0.5, h * 0.5, corner);
        ctx.arcTo(w * 0.5, h * 0.5, -w * 0.5, h * 0.5, corner);
        ctx.arcTo(-w * 0.5, h * 0.5, -w * 0.5, -h * 0.5, corner);
        ctx.arcTo(-w * 0.5, -h * 0.5, w * 0.5, -h * 0.5, corner);
        ctx.closePath();
    } else {
        // Очень мягкий скруглённый squircle
        const w = rad * 1.78;
        const h = rad * (1.42 + s.aspect * 0.36);
        const corner = Math.min(w, h) * 0.44;
        ctx.beginPath();
        ctx.moveTo(-w * 0.5 + corner, -h * 0.5);
        ctx.arcTo(w * 0.5, -h * 0.5, w * 0.5, h * 0.5, corner);
        ctx.arcTo(w * 0.5, h * 0.5, -w * 0.5, h * 0.5, corner);
        ctx.arcTo(-w * 0.5, h * 0.5, -w * 0.5, -h * 0.5, corner);
        ctx.arcTo(-w * 0.5, -h * 0.5, w * 0.5, -h * 0.5, corner);
        ctx.closePath();
    }

    // Мягкий объёмный радиальный градиент внутри пятна
    const grad = ctx.createRadialGradient(-rad * 0.22, -rad * 0.22, rad * 0.08, 0, 0, rad * 1.15);
    grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${Math.min(0.62, alpha * 1.35).toFixed(3)})`);
    grad.addColorStop(0.65, `rgba(${r}, ${g}, ${b}, ${Math.min(0.42, alpha * 0.78).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.14).toFixed(3)})`);
    ctx.fillStyle = grad;
    ctx.fill();

    if (s.hasRim) {
        ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${Math.min(0.45, alpha * 0.95).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
    }

    ctx.restore();
}

function initBokehParticles(w, h) {
    bokehParticles = Array.from({ length: BOKEH_COUNT }, (_, idx) => ({
        x: Math.random() * w,
        y: Math.random() * h,
        r: 16 + Math.random() * 44,
        vy: -(0.22 + Math.random() * 0.55),
        vx: (Math.random() - 0.5) * 0.3,
        phase: Math.random() * Math.PI * 2,
        twinkleSpeed: 0.008 + Math.random() * 0.018,
        alpha: 0.16 + Math.random() * 0.28,
        colorIdx: idx % 4,
    }));
}

function resizeBokehCanvas() {
    if (!fpBokehCanvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = fpBokehCanvas.clientWidth || window.innerWidth;
    const h = fpBokehCanvas.clientHeight || window.innerHeight;
    if (fpBokehCanvas.width !== Math.round(w * dpr) || fpBokehCanvas.height !== Math.round(h * dpr)) {
        fpBokehCanvas.width = Math.round(w * dpr);
        fpBokehCanvas.height = Math.round(h * dpr);
        initBokehParticles(w, h);
        initDriftShapes(w, h);
    } else if (driftShapes.length === 0) {
        initDriftShapes(w, h);
    }
}

window.addEventListener('resize', () => {
    if (isFullPlayerOpen && (userSettings.ambientStyle === 'bokeh' || userSettings.ambientStyle === 'drift')) {
        resizeBokehCanvas();
    }
});

function stopAmbientRuntime() {
    if (ambientRafId !== null) {
        cancelAnimationFrame(ambientRafId);
        ambientRafId = null;
    }
    const st = userSettings.ambientStyle;
    const isCanvasStyle = st === 'bokeh' || st === 'drift';
    if (fpBokehCanvas && (!isCanvasStyle || userSettings.ambientMotion === 'off' || !userSettings.ambientBg)) {
        const ctx = fpBokehCanvas.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, fpBokehCanvas.width, fpBokehCanvas.height);
    }
}

function syncAmbientRuntime() {
    if (typeof syncCoverBeatRuntime === 'function') syncCoverBeatRuntime();
    const style = userSettings.ambientStyle || 'mesh';
    const motion = userSettings.ambientMotion || 'medium';
    const bgEnabled = Boolean(userSettings.ambientBg) && !userSettings.reducedMotion;
    const isPlayingOrSwitching = !audio.paused || isSwitchingTrack;
    const needsCanvas = isFullPlayerOpen && isPlayingOrSwitching && !document.hidden && bgEnabled && (style === 'bokeh' || style === 'drift') && motion !== 'off';

    if (!needsCanvas) {
        stopAmbientRuntime();
        return;
    }

    resizeBokehCanvas();

    if (ambientRafId !== null) return;
    lastAmbientFrameTime = performance.now();

    const step = (now) => {
        const dt = Math.min(48, now - lastAmbientFrameTime) / 16.67;
        lastAmbientFrameTime = now;

        const curStyle = userSettings.ambientStyle || 'mesh';
        const curMotion = userSettings.ambientMotion || 'medium';
        const curBgOn = Boolean(userSettings.ambientBg) && !userSettings.reducedMotion;
        const activePlay = !audio.paused || isSwitchingTrack;
        const doCanvas = isFullPlayerOpen && activePlay && !document.hidden && curBgOn && (curStyle === 'bokeh' || curStyle === 'drift') && curMotion !== 'off';

        if (!doCanvas) {
            stopAmbientRuntime();
            return;
        }

        if (fpBokehCanvas) {
            const ctx = fpBokehCanvas.getContext('2d');
            if (ctx) {
                const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
                const w = fpBokehCanvas.width / dpr;
                const h = fpBokehCanvas.height / dpr;
                ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
                ctx.clearRect(0, 0, w, h);

                const mul = curMotion === 'soft' ? 0.55 : (curMotion === 'vivid' ? 1.65 : 1);

                if (curStyle === 'drift') {
                    if (driftShapes.length === 0) initDriftShapes(w, h);
                    const isLight = document.documentElement.dataset.fpTheme === 'light';
                    const themeAlphaMul = isLight ? 0.78 : 1.0;

                    for (let i = 0; i < driftShapes.length; i++) {
                        const s = driftShapes[i];
                        s.life += s.lifeSpeed * mul * dt;
                        s.swayPhase += s.swaySpeed * mul * dt;
                        s.morphPhase += 0.016 * mul * dt;
                        s.x += (s.vx + Math.sin(s.swayPhase) * 0.26) * mul * dt;
                        s.y += s.vy * mul * dt;
                        s.rot += s.rotSpeed * mul * dt;

                        const outOfBounds =
                            s.x < -s.size * 1.5 ||
                            s.x > w + s.size * 1.5 ||
                            s.y < -s.size * 1.5 ||
                            s.y > h + s.size * 1.5;

                        if (s.life >= 1 || outOfBounds) {
                            driftShapes[i] = spawnDriftShape(w, h, i, false);
                            continue;
                        }

                        // Плавное появление (0..0.18) и растворение (0.78..1.0)
                        const fadeIn = Math.min(1, s.life / 0.18);
                        const fadeOut = s.life > 0.78 ? Math.max(0, (1 - s.life) / 0.22) : 1;
                        const alpha = s.baseAlpha * fadeIn * fadeOut * themeAlphaMul;
                        if (alpha <= 0.005) continue;

                        const [r, g, b] = currentAmbientPalette[s.colorIdx] || DEFAULT_AMBIENT_PALETTE[0];
                        drawDriftShape(ctx, s, r, g, b, alpha);
                    }
                } else {
                    for (const p of bokehParticles) {
                        p.y += p.vy * mul * dt;
                        p.phase += p.twinkleSpeed * mul * dt;
                        p.x += (p.vx + Math.sin(p.phase) * 0.28) * mul * dt;

                        if (p.y < -p.r * 1.5) {
                            p.y = h + p.r * 1.2;
                            p.x = Math.random() * w;
                        }
                        if (p.x < -p.r * 1.5) p.x = w + p.r;
                        if (p.x > w + p.r * 1.5) p.x = -p.r;

                        const [r, g, b] = currentAmbientPalette[p.colorIdx] || DEFAULT_AMBIENT_PALETTE[0];
                        const twinkle = 0.65 + 0.35 * Math.sin(p.phase * 1.6);
                        const a = Math.min(0.75, p.alpha * twinkle);

                        const grad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r);
                        grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`);
                        grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, ${(a * 0.42).toFixed(3)})`);
                        grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

                        ctx.fillStyle = grad;
                        ctx.beginPath();
                        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
                        ctx.fill();
                    }
                }
            }
        }

        ambientRafId = requestAnimationFrame(step);
    };

    ambientRafId = requestAnimationFrame(step);
}

document.addEventListener('visibilitychange', syncAmbientRuntime);

const preloadedCovers = new Map();

function preloadNeighborCovers() {
    const order = getActiveOrderIds();
    if (order.length < 2 || !currentFileId) return;
    const idx = order.indexOf(currentFileId);
    if (idx === -1) return;

    const offsets = [1, 2, -1, -2];
    for (const off of offsets) {
        const neighborId = order[(idx + off + order.length) % order.length];
        const t = allTracks.find(item => item.file_id === neighborId);
        if (t && t.cover_url && !preloadedCovers.has(t.cover_url)) {
            const img = new Image();
            img.decoding = 'async';
            img.src = t.cover_url;
            if (typeof img.decode === 'function') {
                img.decode().catch(() => {});
            }
            preloadedCovers.set(t.cover_url, img);
            if (preloadedCovers.size > 40) {
                const firstKey = preloadedCovers.keys().next().value;
                preloadedCovers.delete(firstKey);
            }
        }
    }
}

function crossfadeFullPlayerCover(coverUrl, instantCover = false) {
    const seq = ++fpCoverSeq;
    const prevIdx = fpActiveLayer;
    const nextIdx = 1 - fpActiveLayer;

    const prevCover = fpCovers[prevIdx];
    const nextCover = fpCovers[nextIdx];
    const prevBg = fpBgImgs[prevIdx];
    const nextBg = fpBgImgs[nextIdx];
    const prevAlt = fpBgAlts[prevIdx];
    const nextAlt = fpBgAlts[nextIdx];

    prevCover.style.zIndex = '1';
    nextCover.style.zIndex = '2';
    prevBg.style.zIndex = '1';
    nextBg.style.zIndex = '2';
    prevAlt.style.zIndex = '1';
    nextAlt.style.zIndex = '2';

    hideLayerInstantly(nextCover);
    hideLayerInstantly(nextBg);
    hideLayerInstantly(nextAlt);

    let applied = false;
    let fallbackTimer = null;

    const applyLoadedCover = (imgEl) => {
        if (applied || seq !== fpCoverSeq) return;
        applied = true;
        if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
        fpCoverFallback.style.display = 'none';
        nextCover.src = coverUrl;
        nextBg.src = coverUrl;
        nextAlt.src = coverUrl;
        extractCoverPalette(imgEl, coverUrl);

        if (instantCover) {
            nextCover.style.transition = 'none';
            nextCover.classList.add('visible');
            hideLayerInstantly(prevCover);
            requestAnimationFrame(() => {
                if (seq === fpCoverSeq) nextCover.style.transition = '';
            });
        }

        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                if (seq !== fpCoverSeq) return;
                if (!instantCover) {
                    nextCover.classList.add('visible');
                }
                nextBg.classList.add('visible');
                nextAlt.classList.add('visible');
                fpActiveLayer = nextIdx;
                setTimeout(() => {
                    if (seq === fpCoverSeq && fpActiveLayer === nextIdx) {
                        if (!instantCover) hideLayerInstantly(prevCover);
                        hideLayerInstantly(prevBg);
                        hideLayerInstantly(prevAlt);
                    }
                }, 700);
            });
        });
    };

    const cachedImg = preloadedCovers.get(coverUrl);
    if (cachedImg && cachedImg.complete && cachedImg.naturalWidth > 0) {
        applyLoadedCover(cachedImg);
        return;
    }

    const preload = cachedImg || new Image();
    preload.decoding = 'async';
    preload.onload = () => applyLoadedCover(preload);
    preload.onerror = () => {
        if (seq !== fpCoverSeq) return;
        if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
        hideLayerInstantly(prevCover);
        hideLayerInstantly(nextCover);
        hideLayerInstantly(prevBg);
        hideLayerInstantly(nextBg);
        hideLayerInstantly(prevAlt);
        hideLayerInstantly(nextAlt);
        applyAmbientPalette(DEFAULT_AMBIENT_PALETTE);
        fpCoverFallback.style.display = 'block';
    };
    if (!cachedImg) {
        preload.src = coverUrl;
        preloadedCovers.set(coverUrl, preload);
    }

    if (preload.complete && preload.naturalWidth > 0) {
        applyLoadedCover(preload);
    } else if (instantCover) {
        // Ждём 90 мс перед показом заглушки 🎵, чтобы кэшированные обложки никогда не мигали
        hideLayerInstantly(prevCover);
        fallbackTimer = setTimeout(() => {
            fallbackTimer = null;
            if (!applied && seq === fpCoverSeq) {
                fpCoverFallback.style.display = 'block';
            }
        }, 90);
    }
}

playerTrackTrigger.addEventListener('click', openFullPlayer);

// Свайп вверх по мини-плееру на телефоне -> открыть полноэкранный плеер
let miniSwipeStartX = 0;
let miniSwipeStartY = 0;
let miniSwipeStartTime = 0;
let miniSwipeDeltaY = 0;
let miniSwipeActive = false;

playerBar.addEventListener('touchstart', (e) => {
    if (isFullPlayerOpen || !currentFileId || e.touches.length !== 1) return;
    if (e.target.closest('.seek-wrapper, button, input')) return;
    miniSwipeStartX = e.touches[0].clientX;
    miniSwipeStartY = e.touches[0].clientY;
    miniSwipeStartTime = Date.now();
    miniSwipeDeltaY = 0;
    miniSwipeActive = true;
}, { passive: true });

playerBar.addEventListener('touchmove', (e) => {
    if (!miniSwipeActive) return;
    const dx = e.touches[0].clientX - miniSwipeStartX;
    const dy = e.touches[0].clientY - miniSwipeStartY;
    if (Math.abs(dx) > Math.abs(dy) * 1.2 && Math.abs(dx) > 10) {
        miniSwipeActive = false;
        return;
    }
    if (dy < -8) {
        if (e.cancelable) e.preventDefault();
        miniSwipeDeltaY = -dy;
    }
}, { passive: false });

function endMiniPlayerSwipe() {
    if (!miniSwipeActive) return;
    miniSwipeActive = false;
    const elapsed = Math.max(1, Date.now() - miniSwipeStartTime);
    const vy = miniSwipeDeltaY / elapsed;
    if (miniSwipeDeltaY > 36 || (miniSwipeDeltaY > 18 && vy > 0.35)) {
        openFullPlayer();
    }
    miniSwipeDeltaY = 0;
}

playerBar.addEventListener('touchend', endMiniPlayerSwipe);
playerBar.addEventListener('touchcancel', endMiniPlayerSwipe);
fpCollapseBtn.addEventListener('click', () => {
    haptic('light');
    closeFullPlayer();
});

// Gestures in fullscreen player: 60fps GPU-accelerated vertical swipe-down to close & horizontal cover swipe to skip
let swipeStartX = 0;
let swipeStartY = 0;
let swipeStartTime = 0;
let swipeDeltaX = 0;
let swipeDeltaY = 0;
let swipeMode = null; // 'vertical' | 'horizontal' | null
let swipeStartedOnArt = false;
let swipeActive = false;
let swipeRafId = null;

function renderSwipeFrame() {
    swipeRafId = null;
    if (!swipeActive) return;
    if (swipeMode === 'horizontal') {
        const clampedX = Math.max(-220, Math.min(220, swipeDeltaX));
        const rot = clampedX * 0.032;
        const op = Math.max(0.35, 1 - Math.abs(clampedX) / 300);
        const baseScale = audio.paused ? 0.92 : 1;
        fpArtBox.style.transform = `translate3d(${clampedX}px, 0, 0) rotate(${rot}deg) scale(${baseScale})`;
        fpArtBox.style.opacity = `${op}`;
    } else if (swipeMode === 'vertical') {
        const dy = Math.max(0, swipeDeltaY);
        fullPlayer.style.transform = `translate3d(0, ${dy}px, 0)`;
    }
}

let nextCoverInstant = false;
let artSwipeTimer = null;

function animateArtSwipeChange(direction) {
    // direction: -1 (swipe left -> next track), +1 (swipe right -> prev track)
    if (artSwipeTimer) {
        clearTimeout(artSwipeTimer);
        artSwipeTimer = null;
    }
    const baseScale = audio.paused ? 0.92 : 1;
    fpArtBox.classList.remove('swiping');
    fpArtBox.classList.add('swipe-out');
    fpArtBox.style.transform = `translate3d(${direction * 110}%, 0, 0) rotate(${direction * 5}deg) scale(${baseScale * 0.95})`;
    fpArtBox.style.opacity = '0';

    artSwipeTimer = setTimeout(() => {
        artSwipeTimer = null;
        nextCoverInstant = true;
        if (direction < 0) {
            playNextTrack();
        } else {
            playPrevTrack();
        }
        nextCoverInstant = false;

        fpArtBox.classList.remove('swipe-out');
        fpArtBox.classList.add('swiping');
        fpArtBox.style.transform = `translate3d(${-direction * 54}px, 0, 0) scale(0.94)`;
        fpArtBox.style.opacity = '0';

        // Двойной rAF вместо синхронного offsetWidth — чистый 60fps вход без forced reflow
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                fpArtBox.classList.remove('swiping');
                fpArtBox.style.transform = '';
                fpArtBox.style.opacity = '';
            });
        });
    }, 150);
}

fullPlayer.addEventListener('touchstart', (e) => {
    if (!isFullPlayerOpen || e.touches.length !== 1) return;
    if (e.target.closest('.seek-wrapper') || e.target.closest('button')) return;
    swipeStartX = e.touches[0].clientX;
    swipeStartY = e.touches[0].clientY;
    swipeStartTime = Date.now();
    swipeDeltaX = 0;
    swipeDeltaY = 0;
    swipeMode = null;
    swipeStartedOnArt = Boolean(e.target.closest('#fpArtBox'));
    swipeActive = true;
}, { passive: true });

fullPlayer.addEventListener('touchmove', (e) => {
    if (!swipeActive) return;
    const dx = e.touches[0].clientX - swipeStartX;
    const dy = e.touches[0].clientY - swipeStartY;

    if (!swipeMode) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (swipeStartedOnArt && Math.abs(dx) > Math.abs(dy)) {
            swipeMode = 'horizontal';
            fpArtBox.classList.remove('swipe-out');
            fpArtBox.classList.add('swiping');
        } else {
            swipeMode = 'vertical';
            fullPlayer.classList.add('dragging');
        }
    }

    if (swipeMode === 'horizontal') {
        if (e.cancelable) e.preventDefault();
        swipeDeltaX = dx;
    } else if (swipeMode === 'vertical') {
        swipeDeltaY = Math.max(0, dy);
    }

    if (swipeRafId === null) {
        swipeRafId = requestAnimationFrame(renderSwipeFrame);
    }
}, { passive: false });

function endFullPlayerSwipe() {
    if (!swipeActive) return;
    swipeActive = false;
    if (swipeRafId !== null) {
        cancelAnimationFrame(swipeRafId);
        swipeRafId = null;
    }
    const elapsed = Math.max(1, Date.now() - swipeStartTime);

    if (swipeMode === 'horizontal') {
        const vx = Math.abs(swipeDeltaX) / elapsed;
        if (Math.abs(swipeDeltaX) > 65 || vx > 0.45) {
            haptic('light');
            animateArtSwipeChange(swipeDeltaX < 0 ? -1 : 1);
        } else {
            fpArtBox.classList.remove('swiping', 'swipe-out');
            fpArtBox.style.transform = '';
            fpArtBox.style.opacity = '';
        }
    } else if (swipeMode === 'vertical') {
        fullPlayer.classList.remove('dragging');
        const vy = swipeDeltaY / elapsed;
        if (swipeDeltaY > 90 || vy > 0.55) {
            closeFullPlayer();
        } else {
            fullPlayer.style.transform = '';
        }
    }
    swipeMode = null;
}

fullPlayer.addEventListener('touchend', endFullPlayerSwipe);
fullPlayer.addEventListener('touchcancel', endFullPlayerSwipe);

let smoothScrollRafId = null;

function cancelSmoothScroll() {
    if (smoothScrollRafId !== null) {
        cancelAnimationFrame(smoothScrollRafId);
        smoothScrollRafId = null;
    }
}

window.addEventListener('touchstart', cancelSmoothScroll, { passive: true });
window.addEventListener('wheel', cancelSmoothScroll, { passive: true });

function smoothScrollToY(targetY) {
    cancelSmoothScroll();
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const clampedTarget = Math.max(0, Math.min(targetY, maxScroll));
    const startY = window.scrollY || document.documentElement.scrollTop || 0;
    const distance = clampedTarget - startY;

    if (Math.abs(distance) < 6) return;

    if (userSettings.reducedMotion) {
        window.scrollTo(0, clampedTarget);
        return;
    }

    // Ультраплавная длительность (620–1150 мс) + мягкая S-кривая easeInOutQuint
    const duration = Math.min(1150, Math.max(620, Math.abs(distance) * 0.65));
    const startTime = performance.now();

    function step(now) {
        const elapsed = now - startTime;
        const progress = Math.min(1, elapsed / duration);
        const eased = progress < 0.5
            ? 16 * Math.pow(progress, 5)
            : 1 - Math.pow(-2 * progress + 2, 5) / 2;
        window.scrollTo(0, startY + distance * eased);

        if (progress < 1) {
            smoothScrollRafId = requestAnimationFrame(step);
        } else {
            smoothScrollRafId = null;
        }
    }

    smoothScrollRafId = requestAnimationFrame(step);
}

function syncActiveTrackInDOM() {
    const prevItems = trackListEl.querySelectorAll('.track-item.active');
    prevItems.forEach((el) => {
        if (el.dataset.fileId !== currentFileId) {
            el.classList.remove('active');
            const eq = el.querySelector('.eq-overlay');
            if (eq) eq.remove();
        }
    });

    if (!currentFileId) return;
    const nextWrap = Array.from(trackListEl.children).find(
        (el) => el.dataset && el.dataset.fileId === currentFileId
    );
    const nextItem = nextWrap ? (nextWrap.querySelector('.track-item') || nextWrap) : null;
    if (!nextItem) return;

    nextItem.classList.add('active');
    const coverWrap = nextItem.querySelector('.cover-wrapper');
    if (coverWrap && !coverWrap.querySelector('.eq-overlay')) {
        const eq = document.createElement('div');
        eq.className = `eq-overlay ${audio.paused ? 'paused' : ''}`;
        eq.innerHTML = '<span></span><span></span><span></span>';
        coverWrap.appendChild(eq);
    }
}

function scrollToActiveTrack() {
    if (isFullPlayerOpen || !userSettings.autoScroll) return;
    requestAnimationFrame(() => {
        const activeItem = trackListEl.querySelector('.track-item.active');
        if (!activeItem) return;

        const viewTop = headerEl ? Math.max(0, headerEl.getBoundingClientRect().bottom) : 0;
        const playerVisible = playerBar.classList.contains('visible');
        let viewBottom = window.innerHeight;
        if (playerVisible) {
            const pRect = playerBar.getBoundingClientRect();
            const pH = playerBar.offsetHeight || 125;
            viewBottom = Math.min(window.innerHeight - pH, pRect.top > 0 ? pRect.top : window.innerHeight - pH);
        }
        const visibleHeight = Math.max(120, viewBottom - viewTop);

        const rect = activeItem.getBoundingClientRect();
        // Комфортная «безопасная зона»: трек должен быть виден ЦЕЛИКОМ с запасом от шапки и мини-плеера
        const edgePad = Math.max(20, Math.min(64, visibleHeight * 0.14));
        const safeTop = viewTop + edgePad;
        const safeBottom = viewBottom - edgePad;

        if (rect.top >= safeTop && rect.bottom <= safeBottom) {
            return;
        }

        const currentScrollY = window.scrollY || document.documentElement.scrollTop || 0;
        const itemAbsTop = rect.top + currentScrollY;

        let targetTop;
        if (rect.top < safeTop && rect.bottom > viewTop - rect.height * 2) {
            // Сверху обрезан или прижат к шапке — опускаем с комфортным отступом
            targetTop = itemAbsTop - viewTop - Math.min(84, visibleHeight * 0.22);
        } else if (rect.bottom > safeBottom && rect.top < viewBottom + rect.height * 2) {
            // Снизу обрезан мини-плеером или краем экрана — поднимаем целиком над плеером с запасом
            targetTop = itemAbsTop - viewTop - (visibleHeight - rect.height - Math.min(84, visibleHeight * 0.22));
        } else {
            // Далеко за экраном (например, в Shuffle) — плавно центрируем
            targetTop = itemAbsTop - viewTop - (visibleHeight - rect.height) / 2;
        }

        smoothScrollToY(Math.max(0, targetTop));
    });
}

let scrollTicking = false;
window.addEventListener('scroll', () => {
    if (scrollTicking) return;
    scrollTicking = true;
    requestAnimationFrame(() => {
        const y = window.scrollY || document.documentElement.scrollTop || 0;
        headerEl.classList.toggle('scrolled', y > 12);
        scrollTopBtn.classList.toggle('visible', y > 280);
        scrollTicking = false;
    });
}, { passive: true });

scrollTopBtn.addEventListener('click', () => {
    haptic('light');
    smoothScrollToY(0);
});

