// ==UserScript==
// @name         WME Send to AU GovMap Beta
// @namespace    https://github.com/DeviateFromThePlan/WME-Send-to-AU-GovMap
// @version      2026.12.25.2
// @description  Opens your government's map to the coordinates currently in WME.
// @author       DeviateFromThePlan, maporaptor & lacmacca
// @license      MIT
// @match        *://*.waze.com/*editor*
// @match        *://*.qldglobe.information.qld.gov.au/*
// @match        *://*.nrmaps.nt.gov.au/nrmaps.htm*
// @match        *://mapshare.vic.gov.au/mapsharevic*
// @match        *://location.sa.gov.au/viewer*
// @match        *://www.arcgis.com/apps/mapviewer/*
// @match        *://actmapi-actgov.opendata.arcgis.com/*
// @exclude      *://*.waze.com/user/editor*
// @grant        none
// @require      https://cdnjs.cloudflare.com/ajax/libs/proj4js/2.7.5/proj4.js
// @require      https://greasyfork.org/scripts/24851-wazewrap/code/WazeWrap.js
// @homepage     https://www.waze.com/discuss/t/340375
// @downloadURL  https://github.com/DeviateFromThePlan/WME-Send-to-AU-GovMap/releases/latest/download/WME-Send-to-AU-GovMap.user.js
// @updateURL    https://github.com/DeviateFromThePlan/WME-Send-to-AU-GovMap/releases/latest/download/WME-Send-to-AU-GovMap.user.js
// @supportURL   https://github.com/DeviateFromThePlan/WME-Send-to-AU-GovMap/issues/new/choose
// @iconURL      https://i.ibb.co/k8RdMh0/image.png
// ==/UserScript==

/* global WazeWrap, proj4, getWmeSdk */

(function () {
    'use strict';

    const ScriptName = (typeof GM_info !== 'undefined' && GM_info.script?.name) || 'WME Send to AU GovMap';
    const ScriptVersion = (typeof GM_info !== 'undefined' && GM_info.script?.version) || '2026.12.25.2';
    const BUTTON_ID = 'WME-showState';
    const DEFAULT_TIMEOUT_MS = 20000;

    function log(...parts) {
        console.log(`${ScriptName}:`, ...parts);
    }

    // ------------------------------------------------------------------
    //  Shared DOM helpers
    // ------------------------------------------------------------------

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function isVisible(el) {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    /**
     * Resolves with the first truthy value returned by `probe`.
     * Uses a MutationObserver so it reacts immediately, with a slow interval as
     * a backstop for changes the observer cannot see (e.g. pure style updates).
     * Observer callbacks are coalesced to one probe per animation frame: map
     * pages mutate constantly, and probing (which measures layout) on every
     * mutation slows the page down.
     */
    function waitUntil(probe, { timeout = DEFAULT_TIMEOUT_MS, label = 'condition' } = {}) {
        return new Promise((resolve, reject) => {
            let settled = false;
            let frameQueued = false;

            const cleanup = () => {
                observer.disconnect();
                clearInterval(ticker);
                clearTimeout(timer);
            };

            const attempt = () => {
                if (settled) return true;
                let value = null;
                try {
                    value = probe();
                } catch (err) {
                    value = null;
                }
                if (value) {
                    settled = true;
                    cleanup();
                    resolve(value);
                    return true;
                }
                return false;
            };

            const observer = new MutationObserver(() => {
                if (frameQueued || settled) return;
                frameQueued = true;
                requestAnimationFrame(() => {
                    frameQueued = false;
                    attempt();
                });
            });
            const ticker = setInterval(attempt, 250);
            const timer = setTimeout(() => {
                settled = true;
                cleanup();
                reject(new Error(`timed out waiting for ${label}`));
            }, timeout);

            if (!attempt()) {
                observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
            }
        });
    }

    /**
     * Waits for an element. `selectors` is tried in the order given, so the
     * first *selector* wins - unlike `querySelector('a, b')`, which returns
     * whichever match happens to come first in document order.
     */
    function waitFor(selectors, { visible = false, ...opts } = {}) {
        const list = Array.isArray(selectors) ? selectors : [selectors];
        const probe = () => {
            for (const selector of list) {
                if (visible) {
                    for (const el of document.querySelectorAll(selector)) {
                        if (isVisible(el)) return el;
                    }
                } else {
                    const el = document.querySelector(selector);
                    if (el) return el;
                }
            }
            return null;
        };
        return waitUntil(probe, { label: list.join(' | '), ...opts });
    }

    /** Same as waitFor, but resolves to null instead of throwing on timeout. */
    const waitForOptional = (selectors, opts) => waitFor(selectors, opts).catch(() => null);

    /**
     * Finds the innermost element whose trimmed text matches. Matching on
     * `textContent` alone would also match every wrapper around the real
     * control, and clicking a wrapper usually does nothing.
     */
    function findByText(selectors, needle, { exact = true } = {}) {
        const wanted = needle.trim().toUpperCase();
        for (const selector of selectors) {
            const matches = Array.from(document.querySelectorAll(selector)).filter((el) => {
                const text = (el.textContent || '').trim().toUpperCase();
                return exact ? text === wanted : text.includes(wanted);
            });
            const innermost = matches.find((el) => !matches.some((other) => other !== el && el.contains(other)));
            if (innermost) return innermost;
        }
        return null;
    }

    /**
     * Sets an input's value through the native setter so frameworks that patch
     * the value property (React and friends) still see the change.
     */
    function setInputValue(el, value, { blur = false } = {}) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor && descriptor.set) {
            descriptor.set.call(el, value);
        } else {
            el.value = value;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        // ExtJS text fields read their value on blur.
        if (blur) el.dispatchEvent(new Event('blur', { bubbles: true }));
    }

    /**
     * Picks an option in an ExtJS combo. Setting .value is not enough: the
     * component keeps its own value and only updates it when a list item is
     * chosen, so the form still submits the old selection.
     */
    async function selectExtComboOption(input, matcher) {
        const wrap = input.parentElement;
        const trigger = wrap && wrap.querySelector('.x-form-trigger');
        if (!trigger) throw new Error('combo has no trigger');
        trigger.click();

        const item = await waitUntil(() => {
            const list = [...document.querySelectorAll('.x-combo-list')].find((l) => isVisible(l));
            if (!list) return null;
            return [...list.querySelectorAll('.x-combo-list-item')].find((i) => matcher(i.textContent.trim())) || null;
        }, { timeout: 8000, label: 'a combo option' });

        item.click();
        await sleep(300);
    }

    function pressEnter(el) {
        for (const type of ['keydown', 'keypress', 'keyup']) {
            el.dispatchEvent(new KeyboardEvent(type, {
                key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
            }));
        }
    }

    /** Parses a "lat,lon" string. Returns null if it is missing or malformed. */
    function parseLatLon(value) {
        if (!value) return null;
        const parts = String(value).split(',');
        if (parts.length !== 2) return null;
        const lat = parseFloat(parts[0]);
        const lon = parseFloat(parts[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        return { lat, lon };
    }

    function getHashParams() {
        const params = new URLSearchParams(window.location.hash.substring(1));
        return { center: params.get('center'), scale: params.get('scale') };
    }

    function onDocumentReady(fn) {
        if (document.readyState === 'complete') {
            fn();
        } else {
            window.addEventListener('load', fn, { once: true });
        }
    }

    // ------------------------------------------------------------------
    //  Allowed-layers views (shared by the government map pages)
    // ------------------------------------------------------------------

    const GUIDE_URL = 'https://www.waze.com/discuss/t/375455';
    const GUIDE_LINK = `<a href="${GUIDE_URL}" target="_blank" rel="noopener" style="color:#06c;text-decoration:underline">AU third-party data guide</a>`;
    const NOTE_STYLE = 'margin:6px;padding:6px 8px;border:1px solid #ccc;border-radius:4px;background:#f7f7f7;color:#222;font:12px system-ui,sans-serif;line-height:1.4;'
        + 'font:12px/1.4 Arial,Helvetica,sans-serif;text-align:left;';

    function readShowAll(key) {
        try {
            return window.localStorage.getItem(key) === '1';
        } catch (err) {
            return false;
        }
    }

    function saveShowAll(key, showAll) {
        try {
            window.localStorage.setItem(key, showAll ? '1' : '0');
        } catch (err) {
            // Storage blocked - the choice just won't be remembered.
        }
    }

    /**
     * The "only allowed layers are shown" note with its "Show all layers"
     * toggle, remembered per site. Its clicks are kept from reaching the page
     * underneath, since layer lists tend to treat any click as their own.
     */
    const STANDARD_NOTE_MESSAGE = `Only the layers Waze editors are allowed to use are shown, per the ${GUIDE_LINK}. Basemaps are for getting your bearings only &ndash; never copy data from them.`;
    function createAllowedLayersNote({ id, message = STANDARD_NOTE_MESSAGE, storageKey, onToggle, style = NOTE_STYLE }) {
        const note = document.createElement('div');
        note.id = id;
        note.style.cssText = style;
        const sentence = message.charAt(0).toUpperCase() + message.slice(1);
        note.innerHTML = `<b>WME Send to AU GovMap:</b> ${sentence}`
            + '<label style="display:block;margin-top:4px;cursor:pointer;font-weight:normal">'
            + '<input type="checkbox" style="vertical-align:middle;margin:0 4px 0 0">Show all layers</label>';
        const toggle = note.querySelector('input');
        toggle.checked = readShowAll(storageKey);
        toggle.addEventListener('change', () => {
            saveShowAll(storageKey, toggle.checked);
            onToggle(toggle.checked);
        });
        for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'keydown']) {
            note.addEventListener(type, (event) => event.stopPropagation());
        }
        return note;
    }

    /**
     * Runs `callback` (batched, shortly after) whenever elements are added or
     * removed under `target` - for pages that redraw their layer lists.
     * Only child-list changes are watched, so the callback hiding or showing
     * things can't trigger itself. Batched with a timer rather than an
     * animation frame, since these pages often open in a background tab,
     * where animation frames are paused.
     */
    function onDomChange(target, callback) {
        let queued = false;
        const observer = new MutationObserver(() => {
            if (queued) return;
            queued = true;
            setTimeout(() => {
                queued = false;
                callback();
            }, 50);
        });
        observer.observe(target, { childList: true, subtree: true });
        return observer;
    }

    // ------------------------------------------------------------------
    //  Waze Map Editor
    // ------------------------------------------------------------------

    const WGS_84 = '+proj=longlat +ellps=WGS84 +datum=WGS84 +no_defs';
    const VIC_GRID_94 = '+proj=tmerc +lat_0=-37 +lon_0=145 +k=1 +x_0=2500000 +y_0=2500000 +ellps=GRS80 +units=m +no_defs';

    // WME zoom levels run 12 (whole state) to 22 (house level).
    const WME_ZOOM_MIN = 12;
    const WME_ZOOM_MAX = 22;

    // MapShare Vic's basemap cache has 14 levels (8000016 down to 976.56);
    // anything past the last one renders blank, hence the clamp.
    const VIC_SCALE_MAX = 8000016.000032;
    const VIC_SCALE_MIN = 976.5644531289063;
    const VIC_SCALE_BASE_ZOOM = 6;

    // MapShare's own encoding of a layer set (basemap plus the Vicmap
    // Transport road and rail labels), copied from a MapShare share link. It is
    // already URL-encoded, so it must go into the URL as-is.
    const VIC_LAYERS = '3uXnvq2%2F7Gju1qBv%2BE1exh5B2QyE7X2NZLPj1qBv%2BE1exh5B2QyE7X1a%2BrRU3AktiU2j%2B9SY3nLu6D0poVnv0B8V8Z0nXUfb2808eE134Cfv1VC8SV30xOvX0XLQlK2apKdj1L5pnF1W2RMs1ANy%2BH3XikB50APgsK3pjUpZ3QwvSd2h3lEc0ocvat3AXBwk1dLxeM1Ynb9f19NEQ03Mkart0OgpII2AAqMk1%2F7fnZ2SSAmV2dVLLg29THcp0esJt%2B3uMwRb2TrpCK1Bcish3Mx7TY1G%2BZsm02oG%2F11MMMvH1qudLY1qy8pc3B5WKq1KMHS42KTwsK2g5CGb2t%2BJ931Bsloz0YFTf02Zt2Hh1CbU%2FB3S%2BNWC3T1u%2BD1nlgj30eqOPw3ZK6Qz0eKbZP1CcYxN2k2fBh3bvmsT1Pocd13MqwBP2FfPi62LopjD22G3%2Fq2ItfM72%2Fqiyk1di4QS0r76d50H35E51HhN5T35e37h3kPWGd03Tvip3kPW1a3kPVoY0SVzxl1XAOMo21DDRP0YBDmm1qhwxc';

    // Web Mercator scale denominator at zoom 20, used by QLD Globe and NR Maps.
    const SCALE_AT_ZOOM_20 = 564;

    const TAS_TOPO = 'https://services.thelist.tas.gov.au/arcgis/rest/services/Public/TopographyAndRelief/MapServer/7';
    const WA_ROAD_ASSETS = 'https://gisservices.mainroads.wa.gov.au/arcgis/rest/services/OpenData/RoadAssets_DataPortal/MapServer';

    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
    const webMercatorScale = (zoom) => Math.round(SCALE_AT_ZOOM_20 * Math.pow(2, 20 - zoom));

    /**
     * Builds a query string with the values left raw. Several of these viewers
     * take whole service URLs as parameters and are known to work with them
     * unencoded, so percent-encoding would be a needless change. Params with an
     * empty value are dropped rather than sent as "z=null".
     */
    function buildQuery(params) {
        return Object.entries(params)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([key, value]) => `${key}=${value}`)
            .join('&');
    }

    function buildUrl(base, params) {
        const query = buildQuery(params);
        return query ? `${base}?${query}` : base;
    }

    const arcgisViewerUrl = (params) => buildUrl('https://www.arcgis.com/apps/mapviewer/index.html', { ...params, govmap: 1 });

    // Each entry takes {lat, lon, zoom} and returns the URL to open.
    const STATE_MAPS = {
        'Victoria': ({ lat, lon, zoom }) => {
            const [x, y] = proj4(WGS_84, VIC_GRID_94, [lon, lat]);
            const scale = clamp(VIC_SCALE_MAX / Math.pow(2, zoom - VIC_SCALE_BASE_ZOOM), VIC_SCALE_MIN, VIC_SCALE_MAX);
            return buildUrl('https://mapshare.vic.gov.au/mapsharevic/', { layerTheme: 5, scale, basemap: '', center: `${x},${y}`, layers: VIC_LAYERS });
        },

        'South Australia': ({ lat, lon, zoom }) => buildUrl('https://location.sa.gov.au/viewer/', {
            map: 'satellite',
            x: lon,
            y: lat,
            z: zoom,
            uids: '135,136',
        }),

        'New South Wales': ({ lat, lon, zoom }) => arcgisViewerUrl({
            // https, not http - arcgis.com is https and blocks mixed content.
            basemapUrl: 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Base_Map/MapServer',
            center: `${lon},${lat}`,
            level: Math.min(zoom, 21), // the SIX basemap cache only has levels 0-21
        }),

        'Tasmania': ({ lat, lon, zoom }) => arcgisViewerUrl({
            url: TAS_TOPO,
            center: `${lon},${lat}`,
            level: Math.min(zoom, 16), // layer 7 visible to 1:5001
        }),

        // No basemapUrl here on purpose. The Main Roads service is a dynamic
        // service (singleFusedMapCache: false, no tileInfo, GDA94) - as a
        // basemap it gives the viewer no tiling scheme, so `level` has no LODs
        // to resolve against and the zoom is silently ignored. Left as an
        // operational layer over the default (tiled) basemap, `level` works.
        'Western Australia': ({ lat, lon, zoom }) => arcgisViewerUrl({
            url: `${WA_ROAD_ASSETS}/17`, // 17 = Road Network
            center: `${lon},${lat}`,
            level: zoom,
        }),

        'Australian Capital Territory': ({ lat, lon, zoom }) => arcgisViewerUrl({
            url: 'https://services1.arcgis.com/E5n4f1VY84i0xSjy/arcgis/rest/services/ACTGOV_ROAD_CENTRELINES/FeatureServer/0',
            center: `${lon},${lat}`,
            level: zoom,
        }),

        'Queensland': ({ lat, lon, zoom }) => buildUrl('https://qldglobe.information.qld.gov.au/', {
            center: `${lat.toFixed(5)},${lon.toFixed(5)}`,
            scale: webMercatorScale(zoom),
        }),

        'Northern Territory': ({ lat, lon, zoom }) => {
            const hash = buildQuery({
                center: `${lat.toFixed(5)},${lon.toFixed(5)}`,
                scale: webMercatorScale(zoom),
            });
            return `https://nrmaps.nt.gov.au/nrmaps.htm#${hash}`;
        },
    };

    const RELEASE_NOTES = '<br><a href="https://github.com/DeviateFromThePlan/WME-Send-to-AU-GovMap/releases" target="_blank"><img src="https://simpleicons.org/icons/github.svg" width=10> View Release Notes</a>';
    const UPDATE_NOTES = [
        '<h4><u>New features:</u></h4><ul>',
        '<li><b>WME Studio:</b> The right-click menu now includes "Open in GovMap" which will load the government map in the location where the cursor is.</li>',
        '</ul>',
        '<h4><u>Fixes:</u></h4><ul>',
        '<li>WME Studio:</b> The right-click button now uses the official API.</li>',
        '<li>The script has been converted to use async mode.</li>',
        '<li>Made sure that only allowed layers are shown, per AU third-party data guide.</li>',
        '</ul>',
    ].join('');

    let wmeSDK;
    let initialised = false;

    const warn = (message) => WazeWrap.Alerts.warning(ScriptName, message);

    /**
     * Click handler for the footer button. Anything that goes wrong is shown to
     * the user as a WazeWrap error rather than only landing in the console,
     * where most editors would never see it.
     */
    function getMapLink(event) {
        if (event) event.preventDefault();
        try {
            openGovMap().catch((err) => { log('Unexpected error opening the map:', err); WazeWrap.Alerts.error(ScriptName, `Something went wrong opening the government map: ${err && err.message ? err.message : err}`); });
        } catch (err) {
            log('Unexpected error opening the map:', err);
            WazeWrap.Alerts.error(
                ScriptName,
                `Something went wrong opening the government map: ${err && err.message ? err.message : err}`,
            );
        }
        return false;
    }

    async function openGovMap(position) {
        // Both getters return null when the map centre is over water, so check
        // for that before reading .name - and before the country check, or open
        // ocean gets reported as an unsupported country.
        if ((await wmeSDK.Map.getZoomLevel()) < 12) { warn('Zoom in to edit level (12+) and try again.'); return; }
        const earlyCenter = position || await wmeSDK.Map.getMapCenter().catch(()=>null); if (earlyCenter && (earlyCenter.lat < -44 || earlyCenter.lat > -10 || earlyCenter.lon < 112 || earlyCenter.lon > 154)) { warn("Sorry but we currently don't support loading maps from other countries but Australia."); return; }
        const pt=[earlyCenter.lon,earlyCenter.lat]; const inPoly=(ring)=>{let inside=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const xi=ring[i][0],yi=ring[i][1],xj=ring[j][0],yj=ring[j][1];if(((yi>pt[1])!==(yj>pt[1]))&&(pt[0]<(xj-xi)*(pt[1]-yi)/(yj-yi)+xi))inside=!inside;}return inside;}; const polys=[[[[145.397978, -40.792549], [146.364121, -41.137695], [146.908584, -41.000546], [147.689259, -40.808258], [148.289068, -40.875438], [148.359865, -42.062445], [148.017301, -42.407024], [147.914052, -43.211522], [147.564564, -42.937689], [146.870343, -43.634597], [146.663327, -43.580854], [146.048378, -43.549745], [145.43193, -42.693776], [145.29509, -42.03361], [144.718071, -41.162552], [144.743755, -40.703975], [145.397978, -40.792549]]], [[[143.561811, -13.763656], [143.922099, -14.548311], [144.563714, -14.171176], [144.894908, -14.594458], [145.374724, -14.984976], [145.271991, -15.428205], [145.48526, -16.285672], [145.637033, -16.784918], [145.888904, -16.906926], [146.160309, -17.761655], [146.063674, -18.280073], [146.387478, -18.958274], [147.471082, -19.480723], [148.177602, -19.955939], [148.848414, -20.39121], [148.717465, -20.633469], [149.28942, -21.260511], [149.678337, -22.342512], [150.077382, -22.122784], [150.482939, -22.556142], [150.727265, -22.402405], [150.899554, -23.462237], [151.609175, -24.076256], [152.07354, -24.457887], [152.855197, -25.267501], [153.136162, -26.071173], [153.161949, -26.641319], [153.092909, -27.2603], [153.569469, -28.110067], [153.512108, -28.995077], [153.339095, -29.458202], [153.069241, -30.35024], [153.089602, -30.923642], [152.891578, -31.640446], [152.450002, -32.550003], [151.709117, -33.041342], [151.343972, -33.816023], [151.010555, -34.31036], [150.714139, -35.17346], [150.32822, -35.671879], [150.075212, -36.420206], [149.946124, -37.109052], [149.997284, -37.425261], [149.423882, -37.772681], [148.304622, -37.809061], [147.381733, -38.219217], [146.922123, -38.606532], [146.317922, -39.035757], [145.489652, -38.593768], [144.876976, -38.417448], [145.032212, -37.896188], [144.485682, -38.085324], [143.609974, -38.809465], [142.745427, -38.538268], [142.17833, -38.380034], [141.606582, -38.308514], [140.638579, -38.019333], [139.992158, -37.402936], [139.806588, -36.643603], [139.574148, -36.138362], [139.082808, -35.732754], [138.120748, -35.612296], [138.449462, -35.127261], [138.207564, -34.384723], [137.71917, -35.076825], [136.829406, -35.260535], [137.352371, -34.707339], [137.503886, -34.130268], [137.890116, -33.640479], [137.810328, -32.900007], [136.996837, -33.752771], [136.372069, -34.094766], [135.989043, -34.890118], [135.208213, -34.47867], [135.239218, -33.947953], [134.613417, -33.222778], [134.085904, -32.848072], [134.273903, -32.617234], [132.990777, -32.011224], [132.288081, -31.982647], [131.326331, -31.495803], [129.535794, -31.590423], [128.240938, -31.948489], [127.102867, -32.282267], [126.148714, -32.215966], [125.088623, -32.728751], [124.221648, -32.959487], [124.028947, -33.483847], [123.659667, -33.890179], [122.811036, -33.914467], [122.183064, -34.003402], [121.299191, -33.821036], [120.580268, -33.930177], [119.893695, -33.976065], [119.298899, -34.509366], [119.007341, -34.464149], [118.505718, -34.746819], [118.024972, -35.064733], [117.295507, -35.025459], [116.625109, -35.025097], [115.564347, -34.386428], [115.026809, -34.196517], [115.048616, -33.623425], [115.545123, -33.487258], [115.714674, -33.259572], [115.679379, -32.900369], [115.801645, -32.205062], [115.689611, -31.612437], [115.160909, -30.601594], [114.997043, -30.030725], [115.040038, -29.461095], [114.641974, -28.810231], [114.616498, -28.516399], [114.173579, -28.118077], [114.048884, -27.334765], [113.477498, -26.543134], [113.338953, -26.116545], [113.778358, -26.549025], [113.440962, -25.621278], [113.936901, -25.911235], [114.232852, -26.298446], [114.216161, -25.786281], [113.721255, -24.998939], [113.625344, -24.683971], [113.393523, -24.384764], [113.502044, -23.80635], [113.706993, -23.560215], [113.843418, -23.059987], [113.736552, -22.475475], [114.149756, -21.755881], [114.225307, -22.517488], [114.647762, -21.82952], [115.460167, -21.495173], [115.947373, -21.068688], [116.711615, -20.701682], [117.166316, -20.623599], [117.441545, -20.746899], [118.229559, -20.374208], [118.836085, -20.263311], [118.987807, -20.044203], [119.252494, -19.952942], [119.805225, -19.976506], [120.85622, -19.683708], [121.399856, -19.239756], [121.655138, -18.705318], [122.241665, -18.197649], [122.286624, -17.798603], [122.312772, -17.254967], [123.012574, -16.4052], [123.433789, -17.268558], [123.859345, -17.069035], [123.503242, -16.596506], [123.817073, -16.111316], [124.258287, -16.327944], [124.379726, -15.56706], [124.926153, -15.0751], [125.167275, -14.680396], [125.670087, -14.51007], [125.685796, -14.230656], [126.125149, -14.347341], [126.142823, -14.095987], [126.582589, -13.952791], [127.065867, -13.817968], [127.804633, -14.276906], [128.35969, -14.86917], [128.985543, -14.875991], [129.621473, -14.969784], [129.4096, -14.42067], [129.888641, -13.618703], [130.339466, -13.357376], [130.183506, -13.10752], [130.617795, -12.536392], [131.223495, -12.183649], [131.735091, -12.302453], [132.575298, -12.114041], [132.557212, -11.603012], [131.824698, -11.273782], [132.357224, -11.128519], [133.019561, -11.376411], [133.550846, -11.786515], [134.393068, -12.042365], [134.678632, -11.941183], [135.298491, -12.248606], [135.882693, -11.962267], [136.258381, -12.049342], [136.492475, -11.857209], [136.95162, -12.351959], [136.685125, -12.887223], [136.305407, -13.29123], [135.961758, -13.324509], [136.077617, -13.724278], [135.783836, -14.223989], [135.428664, -14.715432], [135.500184, -14.997741], [136.295175, -15.550265], [137.06536, -15.870762], [137.580471, -16.215082], [138.303217, -16.807604], [138.585164, -16.806622], [139.108543, -17.062679], [139.260575, -17.371601], [140.215245, -17.710805], [140.875463, -17.369069], [141.07111, -16.832047], [141.274095, -16.38887], [141.398222, -15.840532], [141.702183, -15.044921], [141.56338, -14.561333], [141.63552, -14.270395], [141.519869, -13.698078], [141.65092, -12.944688], [141.842691, -12.741548], [141.68699, -12.407614], [141.928629, -11.877466], [142.118488, -11.328042], [142.143706, -11.042737], [142.51526, -10.668186], [142.79731, -11.157355], [142.866763, -11.784707], [143.115947, -11.90563], [143.158632, -12.325656], [143.522124, -12.834358], [143.597158, -13.400422], [143.561811, -13.763656]]]]; if (!polys.some(poly=>inPoly(poly[0]))) { warn('You are not over land. Pan the map over land and try again.'); return; }
        let country = await wmeSDK.DataModel.Countries.getTopCountry();
        let state = await wmeSDK.DataModel.States.getTopState();
        let loadingEl=null; if (!country || !state) { document.getElementById('govmap-loading')?.remove(); loadingEl=document.createElement('div'); loadingEl.id='govmap-loading'; loadingEl.textContent='WME Send to AU GovMap: Loading map data, please wait...'; loadingEl.style.cssText='position:fixed;top:60px;left:50%;transform:translateX(-50%);z-index:99999;background:#333;color:#fff;padding:8px 14px;border-radius:4px;font:14px sans-serif'; document.body.appendChild(loadingEl); }
        for (let i=0; i<30 && (!country || !state); i++) {
            await Promise.race([wmeSDK.Events.once({ eventName: 'wme-map-data-loaded' }), sleep(2000)]);
            country = await wmeSDK.DataModel.Countries.getTopCountry();
            state = await wmeSDK.DataModel.States.getTopState();
        }
        loadingEl?.remove();
        if (!country || !state || !state.name) {
            warn('You are not over land. Pan the map over land and try again.');
            return;
        }

        if (country.name !== 'Australia') {
            warn("Sorry but we currently don't support loading maps from other countries but Australia.");
            return;
        }

        const buildStateUrl = STATE_MAPS[state.name];
        if (!buildStateUrl) {
            warn('You are not over land. Pan the map over land and try again.');
            return;
        }

        const center = position || await wmeSDK.Map.getMapCenter();
        if (center && (center.lat < -44 || center.lat > -10 || center.lon < 112 || center.lon > 154)) { warn("Sorry but we currently don't support loading maps from other countries but Australia."); return; }
        if (!center || !Number.isFinite(center.lat) || !Number.isFinite(center.lon)) {
            warn('Could not read the current map position. Try panning the map and clicking again.');
            return;
        }

        const zoom = clamp(await wmeSDK.Map.getZoomLevel(), WME_ZOOM_MIN, WME_ZOOM_MAX);
        const url = buildStateUrl({ lat: center.lat, lon: center.lon, zoom });

        log(`Opening ${state.name}: ${url}`);
        if (!window.open(url, '_blank')) {
            warn('Your browser blocked the new tab. Allow pop-ups for waze.com and try again.');
        }
    }

    async function addFooterButton() {
        if (document.getElementById(BUTTON_ID)) return;

        const mousePosition = await waitForOptional('.wz-map-ol-control-mouse-position', { timeout: 30000 });
        if (!mousePosition || !mousePosition.parentNode) {
            log('Could not find the WME footer, so the GovMap button was not added.');
            return;
        }
        if (document.getElementById(BUTTON_ID)) return;

        const link = document.createElement('a');
        link.id = BUTTON_ID;
        link.classList.add('wz-map-black-link');
        link.innerText = '🇦🇺 GovMap';
        link.title = 'Open this location in your state/territory government map.';
        link.style.cursor = 'pointer';
        link.tabIndex = 0;
        link.addEventListener('click', getMapLink);
        link.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') getMapLink(event);
        });

        mousePosition.parentNode.insertBefore(link, mousePosition.nextSibling);
    }

    // WME Studio right-click menu (official API)
    function addStudioMenuItem() {
        const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
        const add = () => {
            const menu = page.WMEStudioMenu;
            if (!menu) return false;
            menu.add({
                id: 'govmap-open',
                text: 'Open in GovMap',
                script: 'WME Send to AU GovMap',
                title: 'Open this location in your state/territory government map.',
                icon: '🇦🇺',
                when: 'always',
                order: 0,
                run: (context) => {
                    openGovMap({ lat: context.lat, lon: context.lon }).catch((err) => log('Studio menu error:', err));
                },
            });
            return true;
        };
        if (!add()) document.addEventListener('wme-studio-menu-ready', add, { once: true });
    }

    function initWME() {
        if (initialised) return;
        initialised = true;
        log('Start');

        WazeWrap.Interface.ShowScriptUpdate(ScriptName, ScriptVersion, UPDATE_NOTES + RELEASE_NOTES, '');
        addFooterButton();
        addStudioMenuItem();

        log('Done');
    }

    function bootstrapWME() {
        if (typeof WazeWrap === 'undefined' || !WazeWrap.Ready || !WazeWrap.Interface) {
            setTimeout(bootstrapWME, 250);
            return;
        }
        if (wmeSDK.State.isReady) {
            initWME();
        } else {
            wmeSDK.Events.once({ eventName: 'wme-ready' }).then(initWME);
        }
    }

    function startWME() {
        if (!window.SDK_INITIALIZED) {
            log('WME SDK not found on this page - nothing to do.');
            return;
        }
        window.SDK_INITIALIZED.then(() => {
            wmeSDK = getWmeSdk({ scriptId: 'wme-send-to-AU-GovMap', scriptName: 'WME Send to AU GovMap', mode: 'async' });
            bootstrapWME();
        });
    }

    // ------------------------------------------------------------------
    //  QLD Globe automation
    // ------------------------------------------------------------------

    // The layers the AU community's third-party data guide recommends for
    // editing (https://www.waze.com/discuss/t/375455). These are QLD Globe's
    // own layer-list ids.
    const QLD_LAYER_TOC_IDS = [
        'toc-root-location-address', // Location > Address
        'toc-root-boundaries-localbdy', // Boundaries > Locality
        'toc-root-planning-parcels-road', // Planning cadastre > Road parcel
        'toc-root-planning-parcels-base', // Planning cadastre > Land parcel
    ];

    // Layers Waze can't use. QLD Globe's data is Creative Commons except what
    // its Data Licence Conditions page lists as used under licence from other
    // parties (https://qldglobe.information.qld.gov.au/help-info/Specific-data-conditions.html):
    // satellite imagery, tourism data (ATDW), postcode boundaries and
    // Commonwealth electoral boundaries. On top of that, some layers come
    // straight from other organisations' services rather than the State's:
    // NSW Spatial Services (the guide only authorises the NSW Base Map), the
    // National Native Title Tribunal, the NHVR, Energy Queensland (BYDA) and
    // Esri. Matched on the layer's service so new layers in those services are
    // caught too. The "Imagery" basemap (© 21AT, Earth-i, all rights reserved)
    // is deliberately left on, like the other states' basemaps: fine for
    // getting your bearings, never copy from it - the note says so.
    const QLD_EXCLUDED_SERVICES = new RegExp('^('
        + 'LateSat' // Planet satellite imagery, all rights reserved
        + '|Flood\\d' // historic flood imagery (natural disaster imagery includes Planet, all rights reserved)
        + '|atdw' // Australian Tourism Data Warehouse
        + '|nsw' // NSW Spatial Services layers
        + '|nntt' // National Native Title Tribunal
        + '|nhvr' // National Heavy Vehicle Regulator
        + '|byda_' // Energy Queensland network (Before You Dig)
        + '|esriLightGray' // Esri "World basemap grey"
        + ')');
    const QLD_EXCLUDED_IDS = [
        'toc-root-boundaries-postcodes', // PSMA postcode boundaries
        'toc-root-boundaries-electoral-fedelectoral', // Australian Electoral Commission
    ];
    const QLD_EXCLUDED_ID_PREFIXES = ['toc-root-imagery-QSAT']; // Queensland satellite imagery (Planet)
    // Switched on along with the recommended layers - QLD Globe remembers
    // layer choices, so it could otherwise stay off from an earlier visit.
    const QLD_IMAGERY_ID = 'toc-root-imagery-imag';
    const QLD_NOTE_ID = 'wme-govmap-qld-note';
    const QLD_STYLE_ID = 'wme-govmap-qld-hide';
    const QLD_SHOW_ALL_KEY = 'wme-govmap-qld-show-all';

    function findQLDToc() {
        const toc = window.app && window.app.userMapsController && window.app.userMapsController.TOC;
        if (!toc || typeof toc.findByTocId !== 'function' || !toc.tocModel) return null;
        try {
            return QLD_LAYER_TOC_IDS.some((id) => toc.findByTocId(id)) ? toc : null;
        } catch (err) {
            return null;
        }
    }

    /**
     * The ids of every layer and folder Waze can't use: layers matching the
     * rules above, plus folders holding nothing but those.
     */
    function qldExcludedIds(toc) {
        const excluded = new Set();
        const childrenOf = (node) => {
            const model = node.model || node;
            for (const key of ['children', 'nodes', 'items']) {
                if (Array.isArray(node[key]) && node[key].length) return node[key];
                if (model && Array.isArray(model[key]) && model[key].length) return model[key];
            }
            return [];
        };
        const visit = (node) => {
            const model = node.model || node;
            const id = model && model.tocId;
            const children = childrenOf(node);
            if (!children.length) {
                const hit = Boolean(id) && (
                    (model.serviceId && QLD_EXCLUDED_SERVICES.test(model.serviceId))
                    || QLD_EXCLUDED_IDS.includes(id)
                    || QLD_EXCLUDED_ID_PREFIXES.some((prefix) => id.startsWith(prefix)));
                if (hit) excluded.add(id);
                return hit;
            }
            const results = children.map(visit);
            const all = results.every(Boolean);
            if (all && id && id !== 'toc-root') excluded.add(id);
            return all;
        };
        visit(toc.tocModel);
        return excluded;
    }

    /**
     * Switches on the recommended layers and the Imagery basemap, and
     * switches off any layer Waze can't use (by default, just the Esri
     * "World basemap grey"). Fires the same
     * page event QLD Globe's own layer list fires when you tick a layer, and
     * only for layers that need changing.
     */
    async function setQLDLayers() {
        const toc = await waitUntil(findQLDToc, { timeout: 20000, label: 'the layer list' });
        const findNode = (id) => {
            try {
                return toc.findByTocId(id);
            } catch (err) {
                return null;
            }
        };
        const isSelected = (id) => {
            const node = findNode(id);
            return Boolean(node && node.model && node.model.selected);
        };

        const missing = QLD_LAYER_TOC_IDS.filter((id) => !findNode(id));
        if (missing.length) log(`QLD Globe: these layers no longer exist: ${missing.join(', ')}`);

        const turnOn = [...QLD_LAYER_TOC_IDS, QLD_IMAGERY_ID].filter((id) => findNode(id) && !isSelected(id));
        if (turnOn.length) {
            window.qldglobe.observer.publish('toc-item-select-update-array', { tocIds: turnOn, selected: true });
        }

        const turnOff = [...qldExcludedIds(toc)].filter(isSelected);
        if (turnOff.length) {
            window.qldglobe.observer.publish('toc-item-select-update-array', { tocIds: turnOff, selected: false });
        }
    }

    /**
     * Hides the layers Waze can't use from QLD Globe's layer lists (the
     * catalogue, the selected layers and search results), with a note and a
     * "Show all layers" toggle. QLD Globe draws every layer entry as
     * li[data-id="toc-..."], so a stylesheet does the hiding and keeps working
     * however often the lists are redrawn.
     */
    async function setupQLDLayerView() {
        // Long timeout: when QLD Globe is opened directly, the map (and its
        // layer list) only starts once the user gets past the terms screen.
        const toc = await waitUntil(findQLDToc, { timeout: 300000, label: 'the layer list' });
        if (document.getElementById(QLD_STYLE_ID)) return;

        const excluded = [...qldExcludedIds(toc)];
        const style = document.createElement('style');
        style.id = QLD_STYLE_ID;
        style.textContent = excluded.map((id) => `li[data-id="${id}"]`).join(',\n') + ' { display: none !important; }' + ' li[data-id]:not(:has(input:checked)):not(:has(.selected)) { }';
        document.head.appendChild(style);

        // Hiding a layer's row doesn't stop it being switched on: ticking a
        // folder in "All layers" (e.g. Boundaries) switches on everything in
        // it, hidden layers included. QLD Globe publishes "render-toc" once a
        // change has been applied, so after each one, switch back off any
        // layer Waze can't use - unless the user has chosen to see them all.
        // Switching them off publishes one more render-toc, which then finds
        // nothing to do.
        let showAll = readShowAll(QLD_SHOW_ALL_KEY);
        const isSelected = (id) => {
            try {
                const node = toc.findByTocId(id);
                return Boolean(node && node.model && node.model.selected);
            } catch (err) {
                return false;
            }
        };
        const switchOffExcluded = () => {
            if (showAll) return;
            const on = excluded.filter(isSelected);
            if (!on.length) return;
            log(`QLD Globe: switching off layers Waze can't use: ${on.join(', ')}`);
            window.qldglobe.observer.publish('toc-item-select-update-array', { tocIds: on, selected: false });
        };
        window.qldglobe.observer.subscribe('render-toc', () => {
            setTimeout(switchOffExcluded, 0);
            setTimeout(switchOffExcluded, 1500); // in case its layers were still loading
        });

        const applyView = (checked) => {
            showAll = checked;
            style.disabled = showAll;
            switchOffExcluded();
            setTimeout(()=>window.__govmapHideQLD?.(),0);
        };
        applyView(showAll);
        let qldAllow=false;
        const guardQLD=()=>{
          for(const el of document.querySelectorAll('*')){
            if(el.children.length===0 && /^Add layers/.test(el.textContent.trim()) && !el.dataset.govmapGuard){
              const target=el.closest('button,a,[role="button"],div')||el;
              target.dataset.govmapGuard='1';
              target.addEventListener('click',(event)=>{
                if(qldAllow||showAll) return;
                event.preventDefault();event.stopPropagation();event.stopImmediatePropagation();
                if(confirm('WME Send to AU GovMap\n\nOnly add layers Waze editors are allowed to use, per the AU third-party data guide.\n\nContinue to add layers?')){qldAllow=true;target.click();}
              },true);
            }
          }
        };
        guardQLD(); onDomChange(document.body,guardQLD);

        // One note in each of the Layers sidebar's lists (your layers, and
        // the full catalogue), inside the scrolling list so the panel's
        // header can't cover it. The two toggles stay in step.
        const notes = [];
        const makeNote = (suffix) => createAllowedLayersNote({
            id: `${QLD_NOTE_ID}-${suffix}`,
            storageKey: QLD_SHOW_ALL_KEY,
            onToggle: (checked) => {
                applyView(checked);
                for (const other of notes) other.querySelector('input').checked = checked;
            },
        });

        // The lists are drawn when the Layers panel is first opened and can
        // be redrawn, so keep the notes at the top of them.
        const placeNotes = () => {
            for (const [pane, suffix] of [['layers-my', 'my'], ['layers-all', 'all']]) {
                const list = document.querySelector(
                    `#sidebar-layers-inner .layers-tab-content.${pane} .sidebar-scroll-pane .mCSB_container`);
                if (!list) continue;
                let note = document.getElementById(`${QLD_NOTE_ID}-${suffix}`);
                if (!note) {
                    note = makeNote(suffix);
                    notes.push(note);
                }
                if (list.firstElementChild !== note) list.insertBefore(note, list.firstElementChild);
            }
        };
        const hideUnchecked=()=>{ const show=document.querySelector(`#${QLD_NOTE_ID}-all input,#${QLD_NOTE_ID}-my input`)?.checked ?? showAll; if(show){ for(const li of document.querySelectorAll('li[data-id]')) li.style.display=''; return; } for(const li of document.querySelectorAll('#sidebar-layers li[data-id]')){ if(QLD_LAYER_TOC_IDS.includes(li.dataset.id) || /Imagery|Map labels|Population centres|Road and rail/i.test(li.textContent)){li.style.display='';li.classList.remove('disabled');continue;} if(!QLD_LAYER_TOC_IDS.includes(li.dataset.id) && li.dataset.id!==QLD_IMAGERY_ID && !/Imagery|Map labels|Population centres|Road and rail|Address|Locality|Road parcel|Land parcel/i.test(li.textContent)){li.style.display='none';continue;} const cb=li.querySelector('input[type="checkbox"]'); const off=cb?!cb.checked:/off|unchecked|inactive/i.test(li.className); if(off && !li.querySelector('input:checked')) li.style.display='none'; } for(const li of document.querySelectorAll('#sidebar-layers li[data-id]')){ const kids=[...li.querySelectorAll(':scope li[data-id]')]; if(kids.length && kids.every(k=>k.style.display==='none' || k.offsetParent===null)) li.style.display='none'; } };
        placeNotes(); hideUnchecked(); window.__govmapHideQLD=hideUnchecked;
        onDomChange(document.getElementById('sidebar-layers') || document.body, hideUnchecked);
        onDomChange(document.getElementById('sidebar-layers') || document.body, placeNotes);
    }

    /**
     * Finds QLD Globe's main Esri MapView by walking the app object instead of
     * relying on a fixed property path. The page has two MapViews (the main map
     * and the overview map); the main one has the largest container. Returns
     * null if the page's internals no longer look like this.
     */
    function findQLDMapView() {
        const views = [];
        const seen = new WeakSet();
        (function walk(obj, depth) {
            if (!obj || typeof obj !== 'object' || seen.has(obj) || depth > 5) return;
            seen.add(obj);
            try {
                if (obj.declaredClass === 'esri.views.MapView') {
                    views.push(obj);
                    return;
                }
            } catch (err) {
                return;
            }
            let keys;
            try {
                keys = Object.keys(obj);
            } catch (err) {
                return;
            }
            for (const key of keys) {
                let value;
                try {
                    value = obj[key];
                } catch (err) {
                    continue;
                }
                if (value && typeof value === 'object' && !(value instanceof Node)) walk(value, depth + 1);
            }
        })(window.app, 0);

        const area = (view) => {
            const rect = view.container && view.container.getBoundingClientRect && view.container.getBoundingClientRect();
            return rect ? rect.width * rect.height : 0;
        };
        return views.sort((a, b) => area(b) - area(a))[0] || null;
    }

    /**
     * Keeps the map at the WME scale for a few seconds after we set it.
     *
     * QLD Globe can re-zoom the map on its own after we have moved it: the
     * search's zoom-to-result (which pads a point out to a minimum extent,
     * roughly 1:10000) can land after ours if the two start within a few ms,
     * and the view setup re-syncs the view a few seconds after load. Whenever
     * the scale drifts, move it back. Stops as soon as the user touches the map
     * so it never fights them.
     */
    function holdQLDView(view, scale, goThere, { holdMs = 6000 } = {}) {
        const userEvents = ['pointerdown', 'wheel', 'touchstart', 'keydown'];
        const container = view.container;
        let stopped = false;
        let pending = false;

        const stop = () => {
            if (stopped) return;
            stopped = true;
            clearInterval(ticker);
            clearTimeout(timer);
            if (container) userEvents.forEach((type) => container.removeEventListener(type, stop, true));
        };

        const check = () => {
            if (stopped || pending) return;
            if (Math.abs(Math.log(view.scale / scale)) < 0.02) return;
            pending = true;
            log(`QLD Globe: the page re-zoomed the map to 1:${Math.round(view.scale)}, putting it back.`);
            goThere().catch(() => {}).then(() => {
                pending = false;
            });
        };

        if (container) userEvents.forEach((type) => container.addEventListener(type, stop, true));
        const ticker = setInterval(check, 100);
        const timer = setTimeout(stop, holdMs);
        check();
    }

    /**
     * Moves the map to the target at the WME scale.
     *
     * Submitting a search starts QLD Globe's own zoom to the result, and
     * setting the scale box while that runs gets overwritten, which is why the
     * map landed on the right spot at the wrong zoom. A non-animated goTo on the
     * map view interrupts that zoom and applies centre and scale in one step,
     * then holdQLDView keeps it there. If the map view can't be found, fall
     * back to the scale box, but only after the page's own zoom has finished.
     */
    async function applyQLDScale(coords, scale, scaleBefore) {
        const view = findQLDMapView();
        if (view && typeof view.goTo === 'function') {
            const goThere = () => view.goTo({ center: [coords.lon, coords.lat], scale }, { animate: false })
                .catch((err) => {
                    if (err.name !== 'view:goto-interrupted') throw err;
                });
            try {
                await goThere();
                holdQLDView(view, scale, goThere);
                return;
            } catch (err) {
                log(`QLD Globe: could not move the map directly (${err.message}), using the scale box instead.`);
            }
        }

        const scaleInput = await waitFor('#scale-control input', { timeout: 5000 });

        // The box shows a new value once the fly-to lands; wait for that, then
        // for it to stop changing, before typing ours in.
        await waitUntil(() => scaleInput.value !== scaleBefore, { timeout: 8000, label: 'the search to finish zooming' })
            .catch(() => {});
        let last = scaleInput.value;
        let changedAt = Date.now();
        await waitUntil(() => {
            if (scaleInput.value !== last) {
                last = scaleInput.value;
                changedAt = Date.now();
            }
            return Date.now() - changedAt >= 300;
        }, { timeout: 5000, label: 'the map to settle' }).catch(() => {});

        setInputValue(scaleInput, scale);
        pressEnter(scaleInput);
    }

    async function runAutomationQLD() {
        const params = new URLSearchParams(window.location.search);
        const coords = parseLatLon(params.get('center'));
        const scale = params.get('scale');

        if (!coords) {
            log('QLD Globe: no coordinates in the URL, nothing to automate.');
            return;
        }
        const target = `${coords.lat.toFixed(5)},${coords.lon.toFixed(5)}`;

        // Every wait below is for something that is guaranteed to turn up. The
        // earlier version also waited for things that may never happen - the
        // splash appearing, the splash disappearing, a fixed pause before the
        // scale - and each of those sat out its full timeout, which is what
        // made it slow.
        try {
            // 1. Wait for the sidebar. The terms splash renders in the same pass,
            //    so once the sidebar is there the splash is either showing or
            //    not coming.
            const searchToggle = await waitFor([
                "a[href='#sidebar-search']",
                "a[aria-controls='sidebar-search']",
                'li.contains-icon-search a',
            ], { visible: true });

            // 2. Dismiss the splash if it is up. Do not wait for it to go away:
            //    its markup stays in the page at full size after it is
            //    dismissed, so a "wait until hidden" check never passes.
            const readCheck = document.querySelector('.read-check');
            if (isVisible(readCheck)) readCheck.click();
            const getStarted = findByText(['a', 'button'], 'GET STARTED');
            if (isVisible(getStarted)) getStarted.click();

            // The map (and its layer list) only starts once the splash is
            // dismissed. Switching the layers on runs alongside the search
            // rather than holding it up.
            setQLDLayers().catch((err) => log(`QLD Globe: could not set the layers: ${err.message}`));

            // 3. Open search and pick the lat/long mode, matched on its label
            //    ("Latitude and Longitude") with the old positional selector as
            //    a fallback.
            searchToggle.click();
            const coordinateMode = await waitUntil(() => {
                const items = [...document.querySelectorAll('#sidebar-search li')].filter(isVisible);
                return items.find((li) => /latitude/i.test(li.textContent))
                    || (items.length ? document.querySelector('#sidebar-search li:nth-of-type(6)') : null);
            }, { timeout: 10000, label: 'the Latitude and Longitude search option' });
            coordinateMode.click();

            // 4. Enter the coordinates and submit.
            const input = await waitFor(
                ['#sidebar-search input[type="text"]', '#sidebar-search input'],
                { timeout: 10000, visible: true },
            );
            setInputValue(input, target);

            const scaleBox = document.querySelector('#scale-control input');
            const scaleBefore = scaleBox ? scaleBox.value : null;

            const submit = document.querySelector('#sidebar-search div.form i')
                || document.querySelector('div.form i');
            if (isVisible(submit)) {
                submit.click();
            } else {
                pressEnter(input);
            }

            // 5. Match the WME zoom once the search has placed its result, so the
            //    search's own zoom can't land on top of ours.
            if (scale) {
                await waitUntil(
                    () => [...document.querySelectorAll('#sidebar-search .search-results li')]
                        .find((li) => isVisible(li) && li.textContent.includes(target)) || null,
                    { timeout: 8000, label: 'the search result' },
                ).catch(() => log('QLD Globe: no search result showed, setting the scale anyway.'));
                await applyQLDScale(coords, Math.round(Number(scale)), scaleBefore);
            }

            log('QLD Globe: done.');
        } catch (err) {
            log(`QLD Globe automation stopped: ${err.message}`);
        }
    }

    // ------------------------------------------------------------------
    //  NR Maps (NT) automation
    // ------------------------------------------------------------------

    // Nothing here keys off the ext-gen*/ext-comp-* ids. Those are assigned in
    // component creation order and shift whenever NR Maps is rebuilt, which is
    // what broke the previous version. The anchors used instead - the
    // .icon-coordzoom toolbar class, the lat-deg/lon-deg field names, the
    // <label for> pairings and the button captions - are all authored markup.

    /** The Coordinate Zoom dialog only offers these three widths. */
    function ntZoomWidth(zoom) {
        if (zoom >= 16) return /^1 Kilometre/i;
        if (zoom >= 14) return /^10 Kilometres/i;
        return /^25 Kilometres/i;
    }

    /** The map scale box sits in the toolbar under the map, next to "Scale 1:". */
    function findNTScaleInput() {
        const label = [...document.querySelectorAll('.xtb-text, div, span, label')]
            .find((el) => el.children.length === 0 && /^scale\s*1:\s*$/i.test((el.textContent || '').trim()));
        if (!label) return null;
        const row = label.closest('tr') || label.parentElement;
        const cells = [...row.children];
        for (let i = cells.findIndex((c) => c.contains(label)); i >= 0 && i < cells.length; i++) {
            const input = cells[i].querySelector('input');
            if (input) return input;
        }
        return null;
    }

    // Layers switched on when NR Maps opens: the ones the AU third-party data
    // guide (https://www.waze.com/discuss/t/375455) has ticked, plus Parcel
    // Numbers (NR Maps' default, and allowed) and the Coastline basemap. Keyed
    // on NR Maps' own layer names, which are stable.
    const NT_LAYERS_ON = [
        'ntlis:CADASTRE',
        'ntlis:GENERAL_TEXT',
        'ntlis:PARCEL_NUMBERS',
        'ntlis:MAJOR_TOWNS_NT_DISPLAY',
        'ntlis:PLACENAMES',
        'ntlis:RAILWAYS',
        'ntlis:ROAD_CENTRELINES',
        'ntlis:ROAD_LABELS',
        'ntlis:LOCALITIES',
        'ntlis:COASTLINE', // basemap
    ];

    // The top-level NR Maps folders the guide covers: Land Administration is
    // its "layers you can freely use" screenshot, Basemaps its "use with
    // caution" one (fine for getting your bearings, never copy data). Every
    // other folder is hidden unless the user asks to see all layers.
    const NT_ALLOWED_FOLDERS = ['Land Administration', 'Basemaps'];
    const NT_NOTE_ID = 'wme-govmap-nt-note';
    const NT_SHOW_ALL_KEY = 'wme-govmap-nt-show-all';

    const ntFolderName = (node) => (node.text || '').replace(/<[^>]+>/g, '').trim();

    function ntTopFolder(node) {
        let top = node;
        while (top.parentNode && !top.parentNode.isRoot) top = top.parentNode;
        return top;
    }

    /** True if every allowed folder is in the tree under its expected name. */
    function ntAllowedFoldersPresent(tree, { quiet = false } = {}) {
        const names = tree.getRootNode().childNodes.map(ntFolderName);
        const missing = NT_ALLOWED_FOLDERS.filter((name) => !names.includes(name));
        if (missing.length && !quiet) log(`NR Maps: couldn't find the ${missing.join(' and ')} folder(s).`);
        return missing.length === 0;
    }

    function findNTLayerTree() {
        const ext = window.Ext;
        if (!ext || !ext.ComponentMgr) return null;
        let tree = null;
        ext.ComponentMgr.all.each((component) => {
            if (!tree && component.getRootNode && component.root && /tocView/.test(component.id)) tree = component;
        });
        return tree;
    }

    /**
     * The names of the layers NR Maps is actually drawing, read from its map
     * request (whose layer ids index into the map engine's layer list). This
     * is more trustworthy than the layer list: the tree's own `checked` flag
     * isn't kept up to date, and a ticked layer inside an unticked folder
     * isn't drawn. Returns null if the request can't be read.
     */
    function ntDrawnLayers() {
        try {
            let map = null;
            window.Ext.ComponentMgr.all.each((component) => {
                if (!map && component.map && component.map.layers && component.map.getScale) map = component.map;
            });
            const engine = map.layers.find((layer) => layer.name === 'mapengine.geoserver');
            const ids = JSON.parse(engine.params['request.data']).map.layerids;
            return new Set(ids.map((i) => engine.layers[i] && engine.layers[i].id).filter(Boolean));
        } catch (err) {
            return null;
        }
    }

    /**
     * Clicks a layer's tick icon the way a user would. Folders opened to reach
     * it are closed again afterwards.
     */
    async function clickNTLayer(node) {
        const opened = [];
        for (let parent = node.parentNode; parent && !parent.isRoot; parent = parent.parentNode) {
            if (!parent.isExpanded()) opened.push(parent);
        }
        node.ensureVisible();

        const ui = node.getUI();
        const icon = await waitUntil(() => ui.iconNode, { timeout: 3000, label: `the ${node.attributes.layer} tick box` });
        for (const type of ['mousedown', 'mouseup', 'click']) {
            icon.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }

        // No animation: closing several nested folders at once with it on
        // cancels some of the animations and leaves those folders open.
        opened.forEach((folder) => folder.collapse(false, false));
    }

    /**
     * The layer-list node for each layer, split into those in the allowed
     * folders and the rest. The same layer can appear in more than one folder,
     * so the copy in an allowed folder is preferred.
     */
    function ntLayerNodes(tree) {
        const allowedNodes = new Map();
        const otherNodes = new Map();
        tree.getRootNode().cascade((node) => {
            const layer = node.attributes.layer;
            if (!layer || node.isRoot) return;
            const nodes = NT_ALLOWED_FOLDERS.includes(ntFolderName(ntTopFolder(node))) ? allowedNodes : otherNodes;
            if (!nodes.has(layer)) nodes.set(layer, node);
        });
        return { allowedNodes, otherNodes };
    }

    // Holds NR Maps' "Active Layer" selection tool, which is on by default.
    const NT_TOOL_FOLDERS = ['Selection'];

    /**
     * Switches off anything being drawn from outside the allowed folders.
     * The drawn list only covers NR Maps' main map service, so hidden folders
     * that are ticked are also unticked, which stops everything in them
     * whichever service it comes from.
     */
    async function switchOffNTOutsideAllowed() {
        const tree = findNTLayerTree();
        const drawn = ntDrawnLayers();
        if (!tree || !drawn || !ntAllowedFoldersPresent(tree)) return;
        const { allowedNodes, otherNodes } = ntLayerNodes(tree);
        for (const layer of drawn) {
            if (!allowedNodes.has(layer) && otherNodes.has(layer)) await clickNTLayer(otherNodes.get(layer));
        }
        for (const folder of tree.getRootNode().childNodes) {
            const name = ntFolderName(folder);
            if (NT_ALLOWED_FOLDERS.includes(name) || NT_TOOL_FOLDERS.includes(name)) continue;
            const icon = folder.getUI().iconNode;
            if (icon && /checkon/.test(icon.src)) await clickNTLayer(folder);
        }
    }

    /**
     * Switches on NT_LAYERS_ON, and switches off anything being drawn from
     * outside the allowed folders so nothing hidden by the allowed-layers view
     * is quietly on. Other allowed layers are left as they are.
     */
    async function setNTLayers() {
        const tree = await waitUntil(findNTLayerTree, { label: 'the layer list' });
        const drawn = await waitUntil(ntDrawnLayers, { timeout: 10000, label: 'the map layers' });
        const { allowedNodes, otherNodes } = ntLayerNodes(tree);

        for (const layer of NT_LAYERS_ON) {
            const node = allowedNodes.get(layer) || otherNodes.get(layer);
            if (!node) log(`NR Maps: layer ${layer} no longer exists.`);
            else if (!drawn.has(layer)) await clickNTLayer(node);
        }
        await switchOffNTOutsideAllowed();
    }

    /**
     * Trims NR Maps' layer list down to the allowed folders, with a note
     * explaining why and a "Show all layers" toggle (remembered between
     * visits). Leaves the list alone if the allowed folders can't be found.
     */
    async function setupNTLayerView() {
        // NR Maps builds its layer tree some time after the page loads (it can
        // take a while), so wait for the folders themselves, not just the tree.
        const readyTree = () => {
            const tree = findNTLayerTree();
            return tree && tree.body && ntAllowedFoldersPresent(tree, { quiet: true }) ? tree : null;
        };
        try {
            await waitUntil(readyTree, { timeout: 120000, label: 'the layer list' });
        } catch (err) {
            const tree = findNTLayerTree();
            if (tree) ntAllowedFoldersPresent(tree);
            throw err;
        }
        if (document.getElementById(NT_NOTE_ID)) return;

        let showAll = readShowAll(NT_SHOW_ALL_KEY);
        let note = null;
        const wrappedFilters = new WeakSet();

        // NR Maps can redraw or rebuild the tree after this runs, which drops
        // the note and un-hides the folders, so everything here is re-applied
        // against whatever tree is current whenever the page changes.
        const applyView = () => {
            const tree = readyTree();
            if (!tree) return;

            const body = tree.body.dom;
            if (body.firstChild !== note) body.insertBefore(note, body.firstChild);

            tree.getRootNode().cascade((node)=>{
                if(node.isRoot) return;
                const ui=node.getUI(); if(!ui.wrap) return;
                const layer=node.attributes.layer;
                let hasKeep=false; node.cascade(n=>{if(NT_LAYERS_ON.includes(n.attributes.layer))hasKeep=true;}); const keep = showAll || NT_LAYERS_ON.includes(layer) || hasKeep;
                ui.wrap.style.display = keep ? '' : 'none';
            });
            for (const folder of tree.getRootNode().childNodes) {
                const ui = folder.getUI();
                const show = showAll || NT_ALLOWED_FOLDERS.includes(ntFolderName(folder));
                const hidden = Boolean(ui.wrap && ui.wrap.style.display === 'none');
                if (show && hidden) ui.show();
                else if (!show && !hidden) ui.hide();
            }

            // NR Maps' "Search data" box filters the tree and re-shows the
            // folders of anything it matches, so re-apply the view after it.
            const filter = tree.filter;
            if (filter && !wrappedFilters.has(filter)
                && typeof filter.filterBy === 'function' && typeof filter.clear === 'function') {
                wrappedFilters.add(filter);
                const filterBy = filter.filterBy;
                const clear = filter.clear;
                filter.filterBy = function (...args) {
                    const result = filterBy.apply(this, args);
                    applyView();
                    return result;
                };
                filter.clear = function (...args) {
                    const result = clear.apply(this, args);
                    applyView();
                    return result;
                };
            }
        };

        note = createAllowedLayersNote({
            id: NT_NOTE_ID,
            storageKey: NT_SHOW_ALL_KEY,
            style: 'margin:4px;padding:5px 7px;border:1px solid #99bbe8;background:#dfe8f6;'
                + 'color:#15428b;font:11px tahoma,arial,helvetica,sans-serif;line-height:1.35;',
            onToggle: (checked) => {
                showAll = checked;
                applyView();
                // Hidden layers are also switched off, like QLD. Only done
                // here, not on every page change: NR Maps' tick boxes toggle,
                // so a second click before it updates would switch one back on.
                if (!checked) {
                    switchOffNTOutsideAllowed()
                        .catch((err) => log(`NR Maps: could not switch off hidden layers: ${err.message}`));
                }
            },
        });

        // The note goes at the top of the tree, which changes no panel sizes
        // (anything put in the panel's toolbar area upsets the sidebar layout).
        applyView();
        onDomChange(document.body, applyView);
    }

    async function runAutomationNT() {
        const { center, scale } = getHashParams();
        const coords = parseLatLon(center);
        if (!coords) {
            log('NR Maps: no coordinates in the URL, nothing to automate.');
            return;
        }
        const zoom = scale ? Math.round(20 - Math.log2(Number(scale) / SCALE_AT_ZOOM_20)) : 17;

        try {
            // 1. Open the "Coordinate Zoom" tool from the map toolbar.
            (await waitFor('button.icon-coordzoom', { visible: true })).click();

            const dialog = await waitUntil(
                () => [...document.querySelectorAll('.x-window')]
                    .find((w) => isVisible(w) && /Coordinate Zoom/i.test(w.textContent)) || null,
                { label: 'the Coordinate Zoom dialog' },
            );

            const labelledInput = (pattern) => {
                const label = [...dialog.querySelectorAll('label')].find((l) => pattern.test(l.textContent));
                return label ? document.getElementById(label.htmlFor) : null;
            };

            // 2. The lat/lon fields only exist while the decimal-degrees
            //    projection is selected, so make sure that is the one showing.
            const projection = labelledInput(/select projection/i);
            if (projection && !/GDA94.*DD/i.test(projection.value)) {
                await selectExtComboOption(projection, (text) => /GDA94.*\(DD\)/i.test(text));
            }

            // 3. Fill in the coordinates. Each name appears twice (the DMS panel
            //    keeps a hidden copy), so take the visible one.
            const visibleByName = (name) => waitUntil(
                () => [...dialog.querySelectorAll(`input[name="${name}"]`)].find(isVisible) || null,
                { label: `the ${name} field` },
            );
            setInputValue(await visibleByName('lat-deg'), coords.lat, { blur: true });
            setInputValue(await visibleByName('lon-deg'), coords.lon, { blur: true });

            // 4. Pick a zoom width. Only 1/10/25 km are on offer, so this is just
            //    a sane starting extent - step 6 sets the real scale.
            const widthCombo = labelledInput(/zoom width/i);
            if (widthCombo) {
                const wanted = ntZoomWidth(zoom);
                await selectExtComboOption(widthCombo, (text) => wanted.test(text));
            }

            // 5. Zoom, then close the dialog so it stops covering the map.
            const button = (caption) => [...dialog.querySelectorAll('button')]
                .find((b) => b.textContent.trim().toLowerCase() === caption);

            const zoomButton = button('zoom');
            if (!zoomButton) throw new Error('the Zoom button is missing');
            zoomButton.click();
            await sleep(2000);

            const closeButton = button('close');
            if (closeButton) closeButton.click();

            // 6. Match the WME zoom exactly via the scale box under the map.
            if (scale) {
                const scaleInput = await waitUntil(findNTScaleInput, { label: 'the map scale box' });
                scaleInput.focus();
                setInputValue(scaleInput, Math.round(Number(scale)), { blur: false });
                pressEnter(scaleInput);
            }

            // 7. Set the layers and basemap to match the guide. Done last so a
            //    problem here can never stop the map getting to the location.
            await setNTLayers()
                .catch((err) => log(`NR Maps: could not set the layers: ${err.message}`));

            log('NR Maps: done.');
        } catch (err) {
            log(`NR Maps automation stopped: ${err.message}`);
        }
    }

    // ------------------------------------------------------------------
    //  MapShare Vic
    // ------------------------------------------------------------------

    // MapShare layers Waze can't use. DEECA material is Creative Commons
    // (https://www.deeca.vic.gov.au/copyright) except third-party content, and
    // these layers' Metashare metadata records put them under the DELWP data
    // licence instead of CC-BY. Keyed on MapShare's service and layer ids.
    // (The Vicmap Basemaps - Cartographic, Aerial, Overlay - are also a
    // licensed service, but are left visible for getting your bearings.)
    const VIC_NOT_ALLOWED = [
        { service: '95', layers: ['0', '1', '2', '3', '4'] }, // Contour 100K-, 70-100K, 1-70K, 20m, 10m
        { service: '300', layers: ['5'] }, // Crown Parcel
    ];
    const VIC_NOTE_ID = 'wme-govmap-vic-note';
    const VIC_SHOW_ALL_KEY = 'wme-govmap-vic-show-all';

    function findVICMap() {
        const client = window.__geocortexNativeMessageClient;
        const map = client && client.app && client.app.site && client.app.site.essentialsMap;
        return map && Array.isArray(map.mapServices) && map.mapServices.length ? map : null;
    }

    function findVICLayer(map, serviceId, layerId) {
        const service = map.mapServices.find((s) => String(s.id) === serviceId);
        let found = null;
        const walk = (layers) => (layers || []).forEach((layer) => {
            if (found) return;
            if (String(layer.id) === layerId) found = layer;
            else walk(layer.subLayers);
        });
        if (service) walk(service.layers);
        return found;
    }

    /**
     * Switches off and hides the MapShare layers Waze can't use, with a note
     * and a "Show all layers" toggle. MapShare's layer list doesn't expose its
     * layers to the page, so entries are matched on the display names read
     * from the layer objects above.
     */
    async function setupVICLayerView() {
        const map = await waitUntil(findVICMap, { timeout: 30000, label: 'the MapShare map' });
        if (document.getElementById(VIC_NOTE_ID)) return;

        const names = new Set(['Contour','Contour Metro 1-5M','Property','Parcel','Property Proposed','Parcel Proposed','Property And Parcel']);
        const notAllowed = [];
        for (const { service, layers } of VIC_NOT_ALLOWED) {
            for (const id of layers) {
                const layer = findVICLayer(map, service, id);
                if (!layer) {
                    log(`MapShare: layer ${service}/${id} no longer exists.`);
                    continue;
                }
                names.add(String(layer.displayName).trim());
                notAllowed.push(layer);
            }
        }

        let showAll = readShowAll(VIC_SHOW_ALL_KEY);

        // Hidden layers are also switched off, like QLD - unless the user has
        // chosen to see everything. Switching off a layer that's already off
        // does nothing, so this is safe to run on every page change.
        const switchOffHidden = () => {
            if (showAll) return;
            for (const service of map.mapServices || []) for (const layer of service.layers || []) {
                const n=String(layer.displayName||'').trim();
                try {
                    if (names.has(n) && layer.isVisible()) layer.setVisibility(false);
                    if (/cartograph/i.test(n) && layer.isVisible()) layer.setVisibility(false);
                    if ((n==='Overlay'||n==='Aerial') && !layer.isVisible()) layer.setVisibility(true);
                } catch(e) {}
            }
            for (const layer of notAllowed) {
                try {
                    if (layer.isVisible()) layer.setVisibility(false);
                } catch (err) {
                    log(`MapShare: could not switch off ${layer.displayName}: ${err.message}`);
                }
            }
        };

        const applyView = () => {
            switchOffHidden();
            for (const item of document.querySelectorAll('.layer-list li.layer')) {
                // Only this entry's own label counts. MapShare wraps groups of
                // sub-layers in unlabelled entries, and taking the first label
                // inside one of those would hide the whole group.
                const label = [...item.querySelectorAll('.display-name')]
                    .find((span) => span.closest('li.layer') === item);
                const checkbox = item.querySelector('input[type="checkbox"]');
                const checked = checkbox ? checkbox.checked : item.classList.contains('checked');
                const hide = !showAll && label && (names.has(label.textContent.trim()) || !checked);
                item.style.display = hide ? 'none' : '';
            }
        };

        const note = createAllowedLayersNote({
            id: VIC_NOTE_ID,
            storageKey: VIC_SHOW_ALL_KEY,
            onToggle: (checked) => {
                showAll = checked;
                applyView();
            },
        });

        // The layer list is drawn when it is first opened and redrawn as
        // folders are expanded, so keep the note in place and re-apply. The
        // note goes inside the scrolling list itself: MapShare positions the
        // list at a fixed offset, so anything added above it is drawn over.
        const refresh = () => {
            const list = document.querySelector('.LayerListView .layer-list');
            if (list && list.firstElementChild !== note) list.insertBefore(note, list.firstElementChild);
            applyView();
        };
        refresh();
        onDomChange(document.body, refresh);
    }

    // ------------------------------------------------------------------
    //  Location SA Viewer
    // ------------------------------------------------------------------

    // The guide only allows the Roads dataset (and Road Route Numbers, ticked
    // in its screenshot) and the Satellite map; the Roads and Topographic maps
    // carry house numbers Waze isn't licensed for. Dataset tick boxes are
    // l<uid>, matching the viewer's uids= link parameter.
    const SA_ALLOWED_DATASETS = ['l135', 'l136']; // Road Route Numbers, Roads
    const SA_HIDDEN_BASEMAPS = ['roads', 'topographic'];
    const SA_NOTE_ID = 'wme-govmap-sa-note';
    const SA_SHOW_ALL_KEY = 'wme-govmap-sa-show-all';

    async function setupSALayerView() {
        const tree = await waitUntil(
            () => {
                const el = document.getElementById('legendTree');
                return el && el.querySelector('input[id^="l"]') ? el : null;
            },
            { timeout: 30000, label: 'the dataset list' },
        );
        if (document.getElementById(SA_NOTE_ID)) return;

        const allowedSelector = SA_ALLOWED_DATASETS.map((id) => `#${id}`).join(',');

        // The map currently shown, read from the viewer's own map list.
        const currentBasemap = () => {
            try {
                const tile = document.querySelector("[ng-click^='setBasemap(']");
                const scope = window.angular && tile && window.angular.element(tile).scope();
                const shown = scope && Array.isArray(scope.basemaps) && scope.basemaps.find((b) => b.visible);
                return shown ? shown.id : null;
            } catch (err) {
                return null;
            }
        };

        // Hidden datasets and maps are also switched off, like QLD: untick any
        // dataset that isn't allowed, and switch back to Satellite if a hidden
        // map is showing - unless the user has chosen to see everything. Runs
        // whenever the page changes, so it also catches datasets added through
        // Data Search.
        const switchOffHidden = () => {
            if (showAll) return;
            for (const box of tree.querySelectorAll('input[type="checkbox"][id^="l"]')) {
                if (box.checked && !SA_ALLOWED_DATASETS.includes(box.id)) box.click();
            }
            if (SA_HIDDEN_BASEMAPS.includes(currentBasemap())) {
                const satellite = document.querySelector("[ng-click=\"setBasemap('hybrid')\"]");
                if (satellite) satellite.click();
            }
        };

        let showAll = readShowAll(SA_SHOW_ALL_KEY);
        const applyView = () => {
            for (const item of tree.querySelectorAll('li[role="treeitem"]')) {
                item.style.display = showAll || item.querySelector(allowedSelector) ? '' : 'none';
            }
            for (const name of SA_HIDDEN_BASEMAPS) {
                for (const tile of document.querySelectorAll(`[ng-click="setBasemap('${name}')"]`)) {
                    tile.style.display = showAll ? '' : 'none';
                }
            }
            switchOffHidden();
        };

        const note = createAllowedLayersNote({
            id: SA_NOTE_ID,
            storageKey: SA_SHOW_ALL_KEY,
            onToggle: (checked) => {
                showAll = checked;
                applyView();
            },
        });
        tree.parentNode.insertBefore(note, tree);

        applyView();
        onDomChange(document.body, applyView);
    }


    function setupArcGISLayerGuard() {
        if (!new URLSearchParams(location.search).has('govmap') && !/six\.nsw|thelist\.tas|mainroads\.wa|actgov/i.test(location.href)) return;
        let allowAll = false;
        const note = createAllowedLayersNote({
            id: 'wme-govmap-arcgis-note', storageKey: 'wme-govmap-arcgis-show-all',
            onToggle: (checked) => { allowAll = checked; apply(); },
        });
        note.querySelector('label').lastChild.textContent = 'Allow all layers';
        note.style.cssText = 'display:block;margin:12px 16px;padding:12px;border:1px solid #d4d4d4;border-radius:4px;background:#fff;color:#151515;font:14px/1.4 sans-serif;box-sizing:border-box';
        const showPrompt = (original) => {
            document.getElementById('wme-govmap-prompt')?.remove();
            const box = document.createElement('div');
            box.id = 'wme-govmap-prompt';
            box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:99999;display:flex;align-items:center;justify-content:center';
            box.innerHTML = '<div style="background:#fff;color:#151515;max-width:420px;margin:16px;padding:20px;border-radius:6px;font:14px/1.5 sans-serif">'
                + `<b>WME Send to AU GovMap</b><p>${STANDARD_NOTE_MESSAGE}</p>`
                + '<button id="wme-govmap-continue" style="margin-right:8px;padding:8px 14px">Continue to add layers</button>'
                + '<button id="wme-govmap-decline" style="padding:8px 14px">Decline</button></div>';
            document.body.appendChild(box);
            box.querySelector('#wme-govmap-continue').onclick = () => { allowAll = true; note.querySelector('input').checked = true; box.remove(); setTimeout(() => { const t=document.querySelector('calcite-split-button'); (t?.shadowRoot?.querySelector('calcite-button,button')||t||original).click(); }, 50); };
            box.querySelector('#wme-govmap-decline').onclick = () => { box.remove(); document.querySelector('calcite-action[text="Layers"]')?.click(); };
        };
        const apply = () => {
            const notice = document.querySelector('.dynamic-content:has(.esri-layer-list) calcite-notice');
            if (notice && note.nextElementSibling !== notice) { note.removeAttribute('slot'); notice.before(note); }
            for (const el of document.querySelectorAll('calcite-action[text="Add"], calcite-split-button, calcite-dropdown-item, calcite-button')) {
                const text = (el.textContent || el.getAttribute('text') || '').trim();
                if ((el.tagName === 'CALCITE-ACTION' || /^\+?\s*add\b|browse layers|add layer/i.test(text)) && !el.dataset.govmapGuard) {
                    el.dataset.govmapGuard = '1';
                    el.addEventListener('click', (event) => {
                        if (allowAll) return;
                        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); showPrompt(el);
                    }, true);
                }
            }
        };
        apply(); onDomChange(document.body, apply);
    }

    // ------------------------------------------------------------------
    //  Entry point
    // ------------------------------------------------------------------

    const host = window.location.hostname;

    if (host === 'www.waze.com' || host === 'beta.waze.com') {
        startWME();
    } else if (host.endsWith('qldglobe.information.qld.gov.au')) {
        log('Detected Queensland Globe page.');
        onDocumentReady(() => {
            setupQLDLayerView().catch((err) => log(`QLD Globe: could not set up the layer list: ${err.message}`));
            runAutomationQLD();
        });
    } else if (host.endsWith('nrmaps.nt.gov.au')) {
        log('Detected NR Maps page.');
        onDocumentReady(() => {
            setupNTLayerView().catch((err) => log(`NR Maps: could not set up the layer list: ${err.message}`));
            runAutomationNT();
        });
    } else if (host.endsWith('mapshare.vic.gov.au')) {
        onDocumentReady(() => {
            const agree=setInterval(()=>{const b=[...document.querySelectorAll('form button,[role="dialog"] button')].find(x=>x.textContent.trim()==='Agree'&&x.offsetParent);if(b){b.click();clearInterval(agree);}},250);setTimeout(()=>clearInterval(agree),60000);
            setupVICLayerView().catch((err) => log(`MapShare: could not set up the layer list: ${err.message}`));
        });
    } else if (host.endsWith('arcgis.com')) {
        onDocumentReady(() => setupArcGISLayerGuard());
    } else if (host.endsWith('location.sa.gov.au')) {
        onDocumentReady(() => {
            setupSALayerView().catch((err) => log(`Location SA: could not set up the layer list: ${err.message}`));
        });
    }
})();
