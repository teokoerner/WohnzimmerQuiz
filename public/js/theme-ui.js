/* ==========================================================================
   WohnzimmerQuiz — Presentational Theme Helper (Zero Game Logic)
   Handles theme-aware SVG icons, decorative snowfall / fairy lights,
   and color palettes for charts & confetti.
   ========================================================================== */
(function (window) {
    'use strict';

    const ICONS = {
        normal: {
            brand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" fill="currentColor" fill-opacity="0.22"/></svg>',
            admin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
            tv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="14" rx="2.5"/><path d="M8 21h8M12 18v3"/></svg>',
            spark: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2L12 2z"/></svg>'
        },
        christmas: {
            brand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l-4 6h2.5L7 13h2.8L6 18h12l-3.8-5H17l-3.5-5H16l-4-6z" fill="currentColor" fill-opacity="0.28"/><path d="M12 18v4"/></svg>',
            admin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l-4 6h2.5L7 13h2.8L6 18h12l-3.8-5H17l-3.5-5H16l-4-6z" fill="currentColor" fill-opacity="0.28"/><path d="M12 18v4"/></svg>',
            tv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="14" rx="2.5"/><path d="M8 21h8M12 18v3"/></svg>',
            spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2v20M2 12h20M4.9 4.9l14.2 14.2M19.1 4.9L4.9 19.1"/></svg>'
        }
    };

    const PALETTES = {
        normal: {
            confetti: ['#fbbf24', '#38bdf8', '#22c55e', '#818cf8', '#f97316', '#f43f5e', '#ffffff'],
            bars: [
                'rgba(56, 189, 248, 0.88)',
                'rgba(249, 115, 22, 0.88)',
                'rgba(34, 197, 94, 0.88)',
                'rgba(167, 139, 250, 0.88)',
                'rgba(244, 63, 94, 0.88)',
                'rgba(251, 191, 36, 0.88)',
                'rgba(20, 184, 166, 0.88)',
                'rgba(244, 114, 182, 0.88)'
            ],
            chartTitle: '#fbbf24',
            chartTick: '#e2e8f0',
            chartGrid: 'rgba(148, 163, 184, 0.14)'
        },
        christmas: {
            confetti: ['#f5c542', '#e14658', '#2ecc71', '#fff3c4', '#ffffff', '#d94657', '#34d399'],
            bars: [
                'rgba(245, 197, 66, 0.9)',
                'rgba(225, 70, 88, 0.9)',
                'rgba(46, 204, 113, 0.9)',
                'rgba(192, 132, 252, 0.88)',
                'rgba(52, 211, 153, 0.88)',
                'rgba(251, 146, 60, 0.88)',
                'rgba(248, 113, 113, 0.88)',
                'rgba(253, 230, 138, 0.9)'
            ],
            chartTitle: '#f5c542',
            chartTick: '#f5efe0',
            chartGrid: 'rgba(245, 197, 66, 0.14)'
        }
    };

    function buildSnowLayer(count) {
        const layer = document.getElementById('snow-layer');
        if (!layer || layer.dataset.initialized === 'true') return;
        layer.dataset.initialized = 'true';

        const total = count || 34;
        for (let i = 0; i < total; i++) {
            const flake = document.createElement('div');
            const isStar = i % 7 === 0;
            flake.className = isStar ? 'snowflake star' : 'snowflake';
            if (isStar) {
                flake.textContent = '❄';
                flake.style.fontSize = `${10 + Math.random() * 8}px`;
            } else {
                const size = 2.5 + Math.random() * 4.5;
                flake.style.width = `${size}px`;
                flake.style.height = `${size}px`;
            }
            flake.style.left = `${Math.random() * 100}%`;
            flake.style.opacity = `${0.28 + Math.random() * 0.55}`;
            flake.style.animationDuration = `${8 + Math.random() * 12}s`;
            flake.style.animationDelay = `-${Math.random() * 16}s`;
            layer.appendChild(flake);
        }
    }

    function buildFairyLights(count) {
        const bar = document.getElementById('fairy-lights');
        if (!bar || bar.dataset.initialized === 'true') return;
        bar.dataset.initialized = 'true';

        const total = count || 22;
        for (let i = 0; i < total; i++) {
            const bulb = document.createElement('span');
            bulb.className = 'fairy-bulb';
            bar.appendChild(bulb);
        }
    }

    function normalizeTheme(theme) {
        if (typeof theme === 'boolean') {
            return theme ? 'christmas' : 'normal';
        }
        if (typeof theme === 'string' && theme.trim()) {
            const clean = theme.trim().toLowerCase();
            if (/^[a-z0-9-]+$/.test(clean)) return clean;
        }
        return 'normal';
    }

    function applyIcons(mode) {
        const set = ICONS[mode] || ICONS.normal;
        document.querySelectorAll('[data-theme-icon]').forEach((el) => {
            const key = el.getAttribute('data-theme-icon');
            if (set[key]) {
                el.innerHTML = set[key];
            }
        });
    }

    let currentTheme = 'normal';

    const ThemeUI = {
        DEFAULT_THEME: 'normal',
        init(options) {
            const opts = options || {};
            buildSnowLayer(opts.snowCount);
            buildFairyLights(opts.lightCount);
            document.body.dataset.theme = currentTheme;
            applyIcons(currentTheme);
        },
        resolveFromSettings(settings) {
            if (!settings || typeof settings !== 'object') return 'normal';
            if (typeof settings.theme === 'string' && settings.theme.trim()) {
                return normalizeTheme(settings.theme);
            }
            if (settings.christmasTheme === true) return 'christmas';
            return 'normal';
        },
        apply(theme) {
            const next = normalizeTheme(theme);
            document.body.dataset.theme = next;
            document.body.classList.toggle('christmas-theme', next === 'christmas');
            if (currentTheme !== next) {
                currentTheme = next;
                applyIcons(next);
            } else {
                // Ensure icons are populated on first call
                document.querySelectorAll('[data-theme-icon]').forEach((el) => {
                    if (!el.innerHTML.trim()) {
                        const key = el.getAttribute('data-theme-icon');
                        const set = ICONS[next] || ICONS.normal;
                        if (set[key]) el.innerHTML = set[key];
                    }
                });
            }
            return next;
        },
        getTheme() {
            return currentTheme;
        },
        getPalette() {
            return PALETTES[currentTheme] || PALETTES.normal;
        },
        isChristmas() {
            return currentTheme === 'christmas';
        }
    };

    window.ThemeUI = ThemeUI;
})(window);
