'use strict';

const COOLDOWN_SECONDS = 15;
const READY_COLOR = 'rgba(0, 0, 0, 0.7)';
const SOLVED_STORAGE_KEY = 'nitectf-solved-v1';

let map;
let marker = null;
let guess = null;
let cooldownTimer = null;

const challengeId = location.pathname.split('/').filter(Boolean)[0] || '';
const submitUrl = '/' + challengeId + '/submit';

const $ = (id) => document.getElementById(id);

function setResult(text) {
    const el = $('chall-result');
    el.style.opacity = '0';
    setTimeout(() => {
        renderResult(el, text);
        el.style.opacity = '1';
    }, 200);
}

function renderResult(el, text) {
    const flagMatch = text.match(/nite\{[^}\r\n]+\}/);
    el.classList.toggle('has-flag', Boolean(flagMatch));
    $('hud').classList.toggle('has-flag', Boolean(flagMatch));
    if (!flagMatch) {
        el.textContent = text;
        return;
    }

    const message = document.createElement('span');
    message.className = 'result-message';
    message.textContent = 'Location found!';

    const row = document.createElement('span');
    row.className = 'flag-row';

    const flag = document.createElement('code');
    flag.className = 'challenge-flag';
    flag.textContent = flagMatch[0];

    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'copy-flag-btn';
    copyButton.textContent = 'Copy';
    copyButton.setAttribute('aria-label', 'Copy flag');
    copyButton.addEventListener('click', () => copyFlag(flagMatch[0], copyButton));

    row.append(flag, copyButton);
    el.replaceChildren(message, row);
}

async function copyFlag(flag, button) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(flag);
        } else {
            const input = document.createElement('textarea');
            input.value = flag;
            input.setAttribute('readonly', '');
            input.style.position = 'fixed';
            input.style.opacity = '0';
            document.body.appendChild(input);
            input.select();
            const copied = document.execCommand('copy');
            input.remove();
            if (!copied) throw new Error('Clipboard copy failed');
        }
        button.textContent = 'Copied';
    } catch {
        button.textContent = 'Copy failed';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
}

async function loadConfig() {
    const res = await fetch('/challs.json');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const all = await res.json();
    const id = decodeURIComponent(challengeId);
    for (const challs of Object.values(all)) {
        for (const [name, config] of Object.entries(challs)) {
            if (config.id === id) return { name, config };
        }
    }
    return null;
}

const VIEWER_DEFAULTS = {
    haov: 360, vaov: 180, vOffset: 0, yaw: 0, pitch: 0,
    northOffset: 180,
    hfov: 75, minHfov: 30, maxHfov: 120, friction: 0.15,
    autoLoad: true, showControls: true, compass: false,
};

const GEOMETRY_KEYS = ['haov', 'vaov', 'vOffset', 'northOffset'];

function showPanorama(config) {
    const viewerConfig = { ...VIEWER_DEFAULTS };
    for (const key of GEOMETRY_KEYS) {
        if (Number.isFinite(config[key])) viewerConfig[key] = config[key];
    }

    if (config.panoType === 'multires') {
        pannellum.viewer('pano', { ...viewerConfig, type: 'multires', multiRes: config.multiRes });
        return;
    }
    const src = /^https?:\/\//.test(config.pano) ? config.pano : '/img/challs/' + config.pano;
    pannellum.viewer('pano', { ...viewerConfig, type: 'equirectangular', panorama: src });
}

async function initialize() {
    $('chall-result').textContent = 'Result: ';

    let chall = null;
    try {
        chall = await loadConfig();
    } catch (err) {
        console.error('Failed to load config', err);
    }

    if (chall) {
        $('chall-title').textContent = chall.name;
        document.title = chall.name + ' | niteCTF';
        showPanorama(chall.config);
    } else {
        $('chall-title').textContent = 'Challenge not found';
        setResult('Could not load this challenge. Go back home and try again.');
    }

    map = L.map('map', { worldCopyJump: true }).setView([0, 0], 2);
    addBaseMap();

    map.on('click', (e) => placeMarker(e.latlng));
    $('toggle-overlays').addEventListener('click', toggleOverlays);
    $('toggle-map').addEventListener('click', toggleMapSize);
    $('submit').addEventListener('click', submit);
}

const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const isLatin = (e) => ['all',
    ['<=', ['slice', e, 0, 1], '\u024f'],
    ['<=', ['slice', e, ['-', ['length', e], 1]], '\u024f']];

const ENGLISH_LABEL = ['case',
    ['all', ['has', 'name:en'], isLatin(['get', 'name:en'])], ['get', 'name:en'],
    ['has', 'name:latin'], ['get', 'name:latin'],
    ''];

const LATIN_REF = isLatin(['coalesce', ['get', 'ref'], '']);

function addBaseMap() {
    try {
        const layer = L.maplibreGL({
            style: MAP_STYLE,
            attribution: '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> '
                + '&copy; <a href="https://www.openmaptiles.org/" target="_blank">OpenMapTiles</a> '
                + 'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
        }).addTo(map);
        const gl = layer.getMaplibreMap();
        gl.on('style.load', () => {
            for (const l of gl.getStyle().layers) {
                const field = JSON.stringify((l.layout && l.layout['text-field']) || '');
                if (field.includes('name')) {
                    gl.setLayoutProperty(l.id, 'text-field', ENGLISH_LABEL);
                } else if (field.includes('ref')) {
                    gl.setFilter(l.id, l.filter ? ['all', l.filter, LATIN_REF] : LATIN_REF);
                }
            }
        });
    } catch (err) {
        console.warn('Vector map unavailable, falling back to raster tiles', err);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        }).addTo(map);
    }
}

function placeMarker(latlng) {
    if (marker) map.removeLayer(marker);
    marker = L.marker(latlng).addTo(map);
    guess = [latlng.lat, latlng.lng];

    const btn = $('submit');
    if (!btn.disabled) {
        btn.style.backgroundColor = READY_COLOR;
        btn.textContent = 'Submit Guess';
    }
}

function generateToken(lat, lng) {
    return btoa('nite-' + (lat + lng) * 1337);
}

function startCooldown(btn, seconds = COOLDOWN_SECONDS) {
    clearInterval(cooldownTimer);
    btn.disabled = true;
    btn.style.backgroundColor = '#555';
    let left = seconds;
    btn.textContent = `Wait ${left}s...`;
    cooldownTimer = setInterval(() => {
        left--;
        if (left > 0) {
            btn.textContent = `Wait ${left}s...`;
            return;
        }
        clearInterval(cooldownTimer);
        btn.disabled = false;
        btn.textContent = 'Submit Guess';
        btn.style.backgroundColor = READY_COLOR;
    }, 1000);
}

async function submit() {
    const btn = $('submit');
    if (btn.disabled) return;
    if (!guess) {
        setResult('Click on the map to place a marker first.');
        return;
    }

    startCooldown(btn);

    let text;
    try {
        const res = await fetch(submitUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'X-Token': generateToken(guess[0], guess[1]),
            },
            body: JSON.stringify(guess),
        });
        if (res.status === 429) {
            const retryAfter = Number(res.headers.get('Retry-After')) || COOLDOWN_SECONDS;
            startCooldown(btn, retryAfter);
            text = `Too many guesses, wait ${retryAfter} seconds and try again.`;
        } else {
            text = await res.text();
        }
    } catch {
        text = 'Network error, please try again.';
    }

    setResult(text);
    if (text.includes('Congratulations')) {
        markSolved(challengeId);
        confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } });
    }
}

function markSolved(id) {
    try {
        const solved = new Set(JSON.parse(localStorage.getItem(SOLVED_STORAGE_KEY) || '[]'));
        solved.add(id);
        localStorage.setItem(SOLVED_STORAGE_KEY, JSON.stringify([...solved]));
    } catch (err) {
        console.warn('Could not save challenge progress', err);
    }
}

function toggleMapSize() {
    $('outer-map').classList.toggle('expanded');
    setTimeout(() => map.invalidateSize(), 300);
}

function toggleOverlays() {
    const hidden = document.body.classList.toggle('overlays-hidden');
    const button = $('toggle-overlays');
    button.classList.toggle('is-hidden', hidden);
    button.setAttribute('aria-pressed', String(hidden));
    button.setAttribute('aria-label', hidden ? 'Show challenge and map panels' : 'Hide challenge and map panels');
    button.title = hidden ? 'Show panels' : 'Hide panels';
}

window.addEventListener('load', initialize);
