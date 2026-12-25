import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const base = process.env.WEB_TEST_URL || 'http://127.0.0.1:5198';
const screenshotDir = process.env.WEB_SCREENSHOT_DIR;
let browser;
let server;

before(async () => {
    if (!process.env.WEB_TEST_URL) {
        server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', '5198', '--strictPort'], { stdio: 'pipe' });
        for (let i = 0; i < 100; i++) {
            if (server.exitCode !== null) throw new Error('Vite exited before starting');
            if (await fetch(base).then(r => r.ok).catch(() => false)) break;
            await delay(100);
        }
    }
    browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
        headless: true,
        args: ['--use-gl=angle', `--use-angle=${process.env.CHROMIUM_ANGLE_BACKEND || 'swiftshader'}`, '--enable-unsafe-swiftshader'],
    });
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
});

after(async () => {
    await browser?.close();
    server?.kill();
});

const uuid = n => ({ part1: 0, part2: 0, part3: 0, part4: n });
const id = n => `00000000-0000-0000-0000-${n.toString(16).padStart(12, '0')}`;
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fixture() {
    const machines = ['Amsterdam gateway', 'Build server', 'Office workstation', 'Storage node', 'Travel laptop', 'Windows desktop'].map((hostname, i) => ({
        client_url: `tcp://192.0.2.${i + 10}:11010`,
        public_ip: `192.0.2.${i + 10}`,
        online: false,
        info: { hostname, machine_id: uuid(i + 1), easytier_version: '2.4.5', report_time: '2026-09-13 12:00:00', running_network_instances: i === 0 ? [uuid(100)] : [] },
        location: { country: 'Netherlands', region: '', city: 'Amsterdam' },
        networks: [],
    }));
    const networks = ['Engineering', 'Home lab', 'Office network'].map((display_name, i) => ({
        network_id: `network-${i}`, display_name, network_name: `team-${i}`, networking_method: i === 0 ? 'Gateway' : 'Manual',
        online_member_count: 1, member_count: 2, network_secret: 'test-secret', peer_urls: i === 0 ? [] : ['tcp://192.0.2.1:11010'],
    }));
    const members = [{ member_id: id(101), device_id: id(1), hostname: 'Amsterdam gateway', hostname_override: null, virtual_ipv4: '10.126.126.1', online: true, running: true, version: '2.4.5', error_msg: null, runtime_virtual_ipv4: '10.126.126.1' }];
    return { machines, networks, members, memberConfig: {}, credentials: [], temporaryPeers: [], nodeRoutes: [], nodePeers: [], nodeAclStats: [], loggerConfig: { level: 'INFO' }, writes: [], requests: [], failures: new Set(), gatewayDelay: 0, gatewayEnabled: true, configServerHost: null,
        meshRecords: [], meshMembers: [], storage: {} };
}

const defaultListeners = ['tcp://0.0.0.0:11010', 'udp://0.0.0.0:11010'];

/** The console's view of a network: its own record, else what a central record says. */
function meshView(state, name) {
    const record = state.meshRecords.find(record => record.network_name === name);
    if (record) return record;
    const central = state.networks.find(network => network.network_name === name);
    if (!central) return undefined;
    const view = {
        network_name: name,
        core: { network_name: name, network_secret: central.network_secret, secure_mode: !!central.secure_mode, disable_encryption: false, encryption_algorithm: null, display_name: central.display_name },
        preset: { peers: [], listeners: [...defaultListeners], advanced: {} },
        auto_join: false,
    };
    state.meshRecords.push(view);
    return view;
}

async function open(t, route = '/h', options = {}, configure = () => {}) {
    const state = fixture();
    configure(state);
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, ...options });
    t.after(() => context.close());
    await context.addInitScript(storage => {
        localStorage.setItem('lang', 'en');
        for (const [key, value] of Object.entries(storage)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    }, state.storage);
    if (state.noRandomUUID) {
        await context.addInitScript(() => {
            // Remote HTTP exposes getRandomValues but not randomUUID.
            Object.defineProperty(crypto, 'randomUUID', { value: undefined });
            const getRandomValues = crypto.getRandomValues.bind(crypto);
            window.secureRandomCalls = 0;
            crypto.getRandomValues = values => {
                window.secureRandomCalls++;
                return getRandomValues(values);
            };
        });
    }
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, [], 'no uncaught browser errors'));
    await page.route('**/api_meta.js', route => route.fulfill({
        contentType: 'text/javascript',
        body: `window.apiMeta = ${JSON.stringify({ api_host: state.apiHost ?? '' })};`,
    }));
    await page.route('**/api/v1/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname.replace('/api/v1', '');
        const method = request.method();
        const payload = request.postDataJSON();
        state.requests.push({ path, method });
        if (method !== 'GET') state.writes.push({ path, method, payload });
        if (state.failures.has(path)) return route.fulfill({ status: 503, json: { message: 'Test unavailable' } });
        let result = {};
        if (path === '/summary') result = { device_count: state.machines.length };
        else if (path === '/console-info') result = { username: 'test-user', config_server_protocol: 'udp', config_server_port: 22020, config_server_host: state.configServerHost, webhook_auth: state.externalConsole ?? false };
        else if (path === '/derp-map') result = ['derp://relay.example:443', 'derp://relay.example:443'];
        else if (path === '/machines') result = { machines: state.machines };
        else if (path === '/networks/gateway-info') {
            await delay(state.gatewayDelay);
            result = { enabled: state.gatewayEnabled, peer_url: 'tcp://192.0.2.1:11010', relay_data: true };
        } else if (path === '/networks') {
            if (method === 'POST') {
                result = { ...payload.settings, network_id: `created-${state.networks.length}`, network_secret: payload.network_secret ?? 'new-secret', member_count: 0, online_member_count: 0 };
                result.network_name ??= `team-${state.networks.length}`;
                state.networks.push(result);
            } else result = { networks: state.networks };
        } else if (path === '/mesh/members') {
            result = { members: state.meshMembers };
        } else if (path === '/mesh/networks') {
            if (method === 'POST') {
                const core = { network_name: payload.network_name.trim(), network_secret: payload.network_secret ?? 'generated-secret', secure_mode: !!payload.secure_mode, disable_encryption: false, encryption_algorithm: null, display_name: payload.display_name ?? null };
                state.meshRecords.push({ network_name: core.network_name, core, preset: payload.preset, auto_join: false });
                result = { results: (payload.devices ?? []).map(device_id => ({ device_id, status: 'saved' })) };
            } else result = { networks: state.meshRecords };
        } else if (/^\/mesh\/networks\/[^/]+$/.test(path)) {
            const name = decodeURIComponent(path.split('/')[3]);
            if (method === 'DELETE') {
                state.meshRecords = state.meshRecords.filter(record => record.network_name !== name);
                state.networks = state.networks.filter(network => network.network_name !== name);
                result = { results: [] };
            } else {
                result = meshView(state, name);
                if (!result) return route.fulfill({ status: 404, json: { message: 'not found' } });
            }
        } else if (/^\/mesh\/networks\/[^/]+\/(preset|auto-join|join)$/.test(path)) {
            const [, , , encoded, action] = path.split('/');
            const view = meshView(state, decodeURIComponent(encoded));
            if (action === 'preset') view.preset = payload;
            if (action === 'auto-join') view.auto_join = payload.enabled;
            result = action === 'join' ? { results: payload.devices.map(device_id => ({ device_id, status: 'saved' })) } : view;
        } else if (path === '/mesh/core') {
            const view = meshView(state, payload.network_name);
            for (const [field, value] of Object.entries(payload.change)) {
                if (field === 'network_secret' || field === 'network_name' || field === 'secure_mode' || field === 'disable_encryption') view.core[field] = value;
                if (field === 'display_name') view.core.display_name = value || null;
                if (field === 'encryption_algorithm') view.core.encryption_algorithm = value || null;
                if (field === 'virtual_subnet') view.core.virtual_ipv4 = value;
            }
            if (payload.change.network_name) view.network_name = payload.change.network_name;
            result = { results: [] };
        } else if (path === '/mesh/advanced') {
            result = { results: state.meshMembers.filter(member => member.network_name === payload.network_name && !member.credential)
                .map(member => ({ device_id: member.device_id, instance_id: member.instance_id, status: member.locked ? 'locked' : 'saved' })) };
        } else if (/^\/networks\/[^/]+$/.test(path)) {
            const network = state.networks.find(n => n.network_id === path.split('/')[2]);
            if (method === 'PATCH') {
                const network_name = payload.settings.network_name ?? network.network_name;
                Object.assign(network, payload.settings, { network_name }, payload.network_secret !== undefined ? { network_secret: payload.network_secret } : {});
            }
            if (method === 'DELETE') state.networks = state.networks.filter(n => n !== network);
            result = network ?? {};
        } else if (/^\/networks\/[^/]+\/members$/.test(path)) {
            if (method === 'POST') payload.device_ids.forEach(device_id => state.members.push({ device_id, hostname: 'Added device', online: true }));
            result = { members: state.members, temporary_peers: state.temporaryPeers };
        } else if (/^\/networks\/[^/]+\/members\/[^/]+\/config$/.test(path)) {
            if (method === 'PUT') state.memberConfig = payload.config;
            result = method === 'GET' ? state.memberConfig : state.members[0];
        } else if (/^\/networks\/[^/]+\/members\//.test(path)) {
            const member = state.members.find(m => m.device_id === path.split('/').at(-1));
            if (method === 'PATCH') Object.assign(member, payload);
            if (method === 'DELETE') state.members = state.members.filter(m => m !== member);
            result = member ?? {};
        } else if (/^\/networks\/[^/]+\/credentials$/.test(path)) {
            result = { credentials: state.credentials };
        } else if (path.endsWith('/proxy-rpc')) {
            if (payload.method_name === 'list_route') result = { routes: state.nodeRoutes };
            else if (payload.method_name === 'list_peer') result = { peer_infos: state.nodePeers };
            else if (payload.method_name === 'get_acl_stats') result = { acl_stats: { rules: state.nodeAclStats } };
            else if (payload.method_name === 'get_logger_config') result = state.loggerConfig;
            else if (payload.method_name === 'set_logger_config') state.loggerConfig = { level: ['DISABLED', 'ERROR', 'WARNING', 'INFO', 'DEBUG', 'TRACE'][payload.payload.level] };
            else if (payload.method_name === 'show_node_info') result = { node_info: { config: '[instance]\nname = "Engineering"' } };
        } else if (/\/machines\/[^/]+\/networks$/.test(path)) result = { running_inst_ids: [uuid(100)], disabled_inst_ids: [] };
        else if (path.endsWith('/networks/info')) result = { info: { map: state.machineNetworkInfo ?? {} } };
        else if (path.endsWith('/networks/metas')) result = { metas: { [id(100)]: { network_name: 'Engineering', config_permission: 7 } } };
        else if (path.includes('/networks/info/')) result = { info: { map: { [id(100)]: { error_msg: 'Test device is reconnecting' } } } };
        else if (path.includes('/networks/config/')) result = { instance_id: id(100), network_name: 'Engineering', hostname: 'Amsterdam gateway', networking_method: 'Standalone' };
        await route.fulfill({ json: result });
    });
    const gatewayReady = state.waitForGateway
        ? page.waitForResponse(response => response.url().endsWith('/networks/gateway-info')).then(response => response.finished())
        : undefined;
    await page.goto(`${base}/#${route}`);
    await page.locator('.console-page').waitFor();
    await gatewayReady;
    return { page, state, context };
}

async function refresh(page) {
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
}

/**
 * Move the pointer onto a globe label at its screen coordinates. Globe labels
 * are pointer-events:none, so Playwright's actionability checks cannot target
 * them with locator.hover(), even though the user pointer is over them.
 */
async function movePointerTo(page, locator) {
    const bounds = await locator.evaluate(element => {
        element.scrollIntoView({ block: 'center', inline: 'center' });
        return element.getBoundingClientRect().toJSON();
    });
    assert.ok(bounds.width > 0 && bounds.height > 0, 'a globe label has a laid-out pointer target');
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    const viewport = page.viewportSize();
    assert.ok(x > 0 && y > 0 && x < viewport.width && y < viewport.height,
        `the globe label center (${x}, ${y}) is inside the viewport for pointer input`);
    await page.mouse.move(x, y);
    return { x, y, bounds };
}

test('overview uses real counts and recovers from partial refresh failures', async t => {
    const { page, state } = await open(t);
    await page.waitForFunction(() => document.querySelectorAll('.summary-value')[2]?.textContent.trim() === '3');
    assert.deepEqual(await page.locator('.summary-value').allTextContents().then(values => values.map(s => s.trim())), ['6', '0', '3', '1']);
    state.machines[0].online = true;
    await refresh(page);
    await page.waitForFunction(() => document.querySelectorAll('.summary-value')[1]?.textContent.trim() === '1');
    assert.equal(await page.locator('.dashboard-device-card').count(), 6);
    // The online device's own network is recognized alongside central ones.
    await page.waitForFunction(() => document.querySelectorAll('.summary-value')[2]?.textContent.trim() === '4');
    const networkCount = 4;
    state.failures.add('/networks');
    state.machines.pop();
    // Device data fails over on the automatic refresh; recognized networks
    // are scanned more slowly, so ask for them.
    await refresh(page);
    await page.getByText('Unable to refresh data.', { exact: false }).waitFor();
    assert.equal(Number((await page.locator('.summary-value').nth(2).textContent()).trim()), networkCount, 'a failed read keeps the last networks');
    await page.waitForFunction(() => document.querySelector('.summary-value')?.textContent.trim() === '5');
    state.failures.clear();
    state.networks.pop();
    await refresh(page);
    await page.waitForFunction(count => document.querySelectorAll('.summary-value')[2]?.textContent.trim() === String(count), networkCount - 1);
    assert.equal(await page.getByText('Unable to refresh data.', { exact: false }).count(), 0);
});

for (const route of ['/h', '/h/deviceList']) {
    test(`refresh stays idle during background polling and shows manual progress on ${route}`, async t => {
        const { page, state } = await open(t, route);
        await page.waitForResponse(response => response.url().endsWith('/machines'));
        let releaseRequest;
        const heldRequest = new Promise(resolve => { releaseRequest = resolve; });
        await page.route('**/api/v1/machines', async request => {
            await heldRequest;
            await request.fulfill({ json: { machines: state.machines } });
        });
        try {
            await page.waitForRequest(request => request.url().endsWith('/machines'));
            const button = page.getByRole('button', { name: 'Refresh', exact: true });
            assert.equal(await button.isEnabled(), true, 'automatic requests keep the refresh button available');
            assert.equal(await button.locator('.p-button-loading-icon').count(), 0);
            await button.click();
            await button.locator('.p-button-loading-icon').waitFor();
            assert.equal(await button.isDisabled(), true, 'manual refresh shows progress for the active request');
            const finished = page.waitForResponse(response => response.url().endsWith('/machines'));
            releaseRequest();
            await (await finished).finished();
            await button.locator('.p-button-loading-icon').waitFor({ state: 'hidden' });
            assert.equal(await button.isEnabled(), true);
        } finally {
            releaseRequest();
        }
    });
}

test('dashboard devices default to compact cards, retain list choice and open the selected device', async t => {
    const { page, state } = await open(t);
    const devicePanel = page.locator('.overview-columns > section').first();
    const cards = devicePanel.locator('.dashboard-device-card');
    const rows = devicePanel.locator('.preview-row');
    const view = devicePanel.locator('.dashboard-device-view');
    await cards.first().waitFor();
    assert.equal(await cards.count(), 6);
    const names = state.machines.map(machine => machine.info.hostname);
    assert.deepEqual(await cards.locator('.preview-name').allTextContents(), names);
    for (let index = 0; index < names.length; index++) {
        assert.equal((await cards.nth(index).innerText()).replace(/\s+/g, ' ').trim(),
            `${names[index]} ${state.machines[index].public_ip}`,
            'dashboard cards show only the device name and public IP');
    }
    await view.getByRole('button', { name: 'List view', exact: true }).click();
    await rows.first().waitFor();
    assert.equal(await cards.count(), 0);
    assert.deepEqual(await rows.locator('.preview-name').allTextContents(), names);
    assert.equal(await rows.locator('.preview-number').count(), 6, 'list mode retains instance counts');
    await page.reload();
    await rows.first().waitFor();
    assert.deepEqual(await rows.locator('.preview-name').allTextContents(), names, 'list choice survives reload');
    await view.getByRole('button', { name: 'Card view', exact: true }).click();
    await cards.first().waitFor();
    assert.equal(await rows.count(), 0);
    await cards.first().click();
    await page.waitForURL(`**/#/h?device=${id(1)}&instance=${id(100)}`);
    await page.locator('.console-device-drawer h2').filter({ hasText: names[0] }).waitFor();
    await page.goBack();
    await cards.first().waitFor();
    assert.deepEqual(await cards.locator('.preview-name').allTextContents(), names, 'returning to the dashboard retains cards');
});

test('dashboard limits device previews to six list entries or five responsive card rows', async t => {
    const { page, state } = await open(t, '/h', {}, state => {
        const machine = state.machines[0];
        state.machines = Array.from({ length: 100 }, (_, index) => ({
            ...machine,
            public_ip: `192.0.2.${index + 1}`,
            info: { ...machine.info, hostname: `Device ${String(index + 1).padStart(3, '0')}`,
                machine_id: uuid(index + 1), running_network_instances: [] },
        }));
    });
    const devicePanel = page.locator('.overview-columns > section').first();
    const view = devicePanel.locator('.dashboard-device-view');
    const rows = devicePanel.locator('.preview-row');
    const expectedNames = state.machines.map(machine => machine.info.hostname);
    const assertCards = async width => {
        await page.waitForFunction(total => {
            const grid = document.querySelector('.dashboard-device-grid');
            if (!grid) return false;
            const columns = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
            return grid.children.length === Math.min(total, columns * 5);
        }, state.machines.length);
        const layout = await devicePanel.evaluate(panel => {
            const grid = panel.querySelector('.dashboard-device-grid');
            const cards = [...grid.children];
            const panelBounds = panel.getBoundingClientRect();
            return {
                columns: getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length,
                rows: new Set(cards.map(card => Math.round(card.getBoundingClientRect().top))).size,
                names: cards.map(card => card.querySelector('.preview-name').textContent),
                contained: cards.every(card => {
                    const bounds = card.getBoundingClientRect();
                    return bounds.left >= panelBounds.left && bounds.right <= panelBounds.right
                        && bounds.bottom <= panelBounds.bottom;
                }),
            };
        });
        assert.equal(layout.rows, 5, `${width}: card preview fills exactly five rows`);
        assert.deepEqual(layout.names, expectedNames.slice(0, layout.columns * 5), `${width}: cards retain the sorted prefix`);
        assert.ok(layout.contained, `${width}: every card is inside its panel`);
    };
    for (const width of [1440, 1101, 1100, 1024, 390, 280, 1440]) {
        await page.setViewportSize({ width, height: 960 });
        await assertCards(width);
        const [devices, networks] = await page.locator('.overview-columns > section').evaluateAll(panels => panels.map(panel => {
            const bounds = panel.getBoundingClientRect();
            return { top: bounds.top, bottom: bounds.bottom, left: bounds.left, width: bounds.width };
        }));
        if (width > 1100) {
            assert.ok(Math.abs(devices.bottom - networks.bottom) <= 1, `${width}: panel bottoms align`);
            assert.ok(Math.abs(devices.width - networks.width * 1.5) <= 1, `${width}: device panel is three fifths of the available width`);
        } else {
            assert.ok(networks.top > devices.bottom, `${width}: panels stack vertically`);
            assert.ok(Math.abs(devices.left - networks.left) <= 1 && Math.abs(devices.width - networks.width) <= 1,
                `${width}: stacked panels use the same width`);
        }
    }
    await view.getByRole('button', { name: 'List view', exact: true }).click();
    await rows.first().waitFor();
    assert.deepEqual(await rows.locator('.preview-name').allTextContents(), expectedNames.slice(0, 6));
    const bottoms = await page.locator('.overview-columns > section').evaluateAll(panels => panels.map(panel => panel.getBoundingClientRect().bottom));
    assert.ok(Math.abs(bottoms[0] - bottoms[1]) <= 1, 'list mode keeps panel bottoms aligned');
    await page.setViewportSize({ width: 390, height: 960 });
    assert.equal(await rows.count(), 6, 'list limit is independent of the available width');
    await view.getByRole('button', { name: 'Card view', exact: true }).click();
    await assertCards(390);
    await page.setViewportSize({ width: 1440, height: 960 });
    await assertCards(1440);
    assert.equal(await devicePanel.getByRole('link', { name: 'View all', exact: true }).count(), 1);
});

test('dashboard panels stay aligned with empty or short device and network previews', async t => {
    const { page, state } = await open(t);
    await page.locator('.dashboard-device-card').first().waitFor();
    const machines = state.machines;
    const networks = state.networks;
    for (const [deviceCount, networkCount] of [[0, 0], [2, 0], [0, 3]]) {
        state.machines = machines.slice(0, deviceCount);
        state.networks = networks.slice(0, networkCount);
        await refresh(page);
        await page.waitForFunction(({ deviceCount, networkCount }) => {
            const panels = document.querySelectorAll('.overview-columns > section');
            return panels.length === 2
                && panels[0].querySelectorAll('.dashboard-device-card').length === deviceCount
                && panels[1].querySelectorAll('.preview-row').length === networkCount
                && panels[0].querySelectorAll('.console-empty-state').length === Number(deviceCount === 0)
                && panels[1].querySelectorAll('.console-empty-state').length === Number(networkCount === 0);
        }, { deviceCount, networkCount });
        const layout = await page.locator('.overview-columns > section').evaluateAll(panels => panels.map(panel => {
            const bounds = panel.getBoundingClientRect();
            return { bottom: bounds.bottom, contained: [...panel.children].every(child => child.getBoundingClientRect().bottom <= bounds.bottom) };
        }));
        assert.ok(Math.abs(layout[0].bottom - layout[1].bottom) <= 1, `${deviceCount}/${networkCount}: panel bottoms align`);
        assert.ok(layout.every(panel => panel.contained), `${deviceCount}/${networkCount}: panel content is not clipped`);
    }
});

test('dashboard topology shares the panel heading inset and documentation links open this fork', async t => {
    const { page } = await open(t, '/h', {}, state => { state.machines = []; });
    const repository = 'https://github.com/225284228a-droid/EasyTier-Custom';
    await page.locator('.overview-columns .console-empty-state a.entity-link').waitFor();
    assert.equal(await page.locator('.console-docs').getAttribute('href'), repository);
    assert.equal(await page.locator('.overview-columns .console-empty-state a.entity-link').getAttribute('href'), repository);
    await page.locator('.dashboard .topology-header').waitFor();
    assert.equal(await page.locator('.globe-legend').count(), 0, 'the globe legend is removed');
    assert.equal(await page.locator('.page-footnote').count(), 0, 'the automatic refresh footnote is removed');
    assert.deepEqual(await page.locator('.dashboard h2').allTextContents(), ['Node Connections'], 'the globe adds no second title');
    assert.match(await page.locator('.dashboard-summary').innerText(), /Running Networks: 0\s+Nodes: 0\s+Connections: 0/);
    const [summaryBox, toolsBox] = await Promise.all([page.locator('.dashboard-summary').boundingBox(), page.locator('.topology-tools').boundingBox()]);
    assert.ok(Math.abs((summaryBox.y + summaryBox.height / 2) - (toolsBox.y + toolsBox.height / 2)) < 4, 'the counts share a row with the globe tools');
    for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 960 });
        const bounds = await page.locator('.dashboard').evaluate(panel => {
            const outer = panel.getBoundingClientRect();
            const heading = panel.querySelector('.section-heading h2').getBoundingClientRect();
            const summary = panel.querySelector('.dashboard-summary').getBoundingClientRect();
            const toolbar = panel.querySelector('.topology-header').getBoundingClientRect();
            return { outer: { left: outer.left, right: outer.right }, heading: heading.left,
                summary: { left: summary.left, right: summary.right }, toolbar: toolbar.left };
        });
        assert.ok(Math.abs(bounds.summary.left - bounds.heading) <= 1,
            `${width}: running-network summary is not aligned with the panel heading`);
        assert.ok(Math.abs(bounds.toolbar - bounds.heading) <= 1,
            `${width}: topology title and controls are not aligned with the panel heading`);
        assert.ok(bounds.summary.left > bounds.outer.left + 8 && bounds.summary.right < bounds.outer.right - 8,
            `${width}: topology content touches the panel edges`);
    }
});

test('dashboard globe cards zoom without scrolling and load only complete rows', async t => {
    const { page, state } = await open(t, '/h', {}, state => {
        state.machines = state.machines.slice(0, 1);
        state.machines[0].online = true;
        state.machines[0].info.running_network_instances = Array.from({ length: 24 }, (_, index) => uuid(100 + index));
        state.machineNetworkInfo = Object.fromEntries(Array.from({ length: 24 }, (_, index) => [id(100 + index), {
            running: true, network_name: 'wheel-test',
            my_node_info: { peer_id: index + 1, hostname: `Globe node ${String(index + 1).padStart(2, '0')}` },
            node_location: { country: 'China', city: 'Hong Kong', latitude: 22.3, longitude: 114.17 },
            peers: [], routes: [],
        }]));
    });
    page.setDefaultTimeout(60_000);
    const canvas = page.locator('.globe-stage canvas');
    await canvas.waitFor();
    await page.waitForFunction(() => Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) > 0);
    await page.getByRole('button', { name: 'Pause Rotation', exact: true }).click();
    await page.locator('.node-row').first().click();
    const nodeKind = page.locator('.node-detail .node-kind');
    await nodeKind.waitFor();
    assert.equal((await nodeKind.innerText()).trim(), 'Managed', 'selected node detail shows its kind');
    assert.ok(await nodeKind.locator('i').evaluate(element => getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)'),
        'selected node kind keeps its colored marker');
    // Put the globe in view with room to scroll both ways, whatever the
    // exact height of the page.
    const scrollToGlobe = () => page.evaluate(() => {
        const stage = document.querySelector('.globe-stage').getBoundingClientRect();
        const lowest = document.documentElement.scrollHeight - innerHeight;
        window.scrollTo(0, Math.min(stage.top + window.scrollY - 400, lowest - 100));
    });
    await scrollToGlobe();
    const settleWheel = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const distance = () => canvas.evaluate(element => Number(element.dataset.globeDistance));
    const scrollY = () => page.evaluate(() => window.scrollY);
    const hoverCanvas = () => canvas.hover({ position: { x: 20, y: 20 } });
    const initialScroll = await scrollY();
    const initialDistance = await distance();
    const [minimum, maximum] = await canvas.evaluate(element => [Number(element.dataset.globeMinDistance), Number(element.dataset.globeMaxDistance)]);
    assert.ok(initialScroll > 100, 'the page can scroll upward while the globe is visible');
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY > 20),
        'the page can also scroll downward while the globe is visible');
    await hoverCanvas();
    await page.mouse.wheel(0, -250);
    await page.waitForFunction(before => Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) < before, initialDistance);
    const nearerDistance = await distance();
    assert.ok(nearerDistance > minimum, 'ordinary zoom stays within the zoom range');
    await page.mouse.wheel(0, 150);
    await page.waitForFunction(before => Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) > before, nearerDistance);
    assert.equal(await scrollY(), initialScroll, 'ordinary globe zoom does not scroll the page');
    await page.mouse.wheel(0, -5000);
    await page.waitForFunction(min => Math.abs(Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) - min) < 1e-6, minimum);
    await page.mouse.wheel(0, -300);
    await settleWheel();
    assert.equal(await scrollY(), initialScroll, 'further zoom-in at the canvas limit does not scroll the page');
    assert.ok(Math.abs(await distance() - minimum) < 1e-6);

    const stack = page.locator('.globe-node-stack:visible');
    await stack.waitFor();
    const assertCompleteCards = async () => {
        const cards = await page.locator('.globe-labels').evaluate(layer => {
            const stacks = [...layer.querySelectorAll('.globe-label-stack')];
            return { count: layer.querySelectorAll('.globe-node-label').length,
                diagnostics: stacks.map(element => {
                    const outer = element.getBoundingClientRect();
                    return { bounds: outer.toJSON(), scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
                        clipped: [...element.children].flatMap(child => {
                            const row = child.getBoundingClientRect();
                            return row.top < outer.top - 0.1 || row.bottom > outer.bottom + 0.1
                                || row.left < outer.left - 0.1 || row.right > outer.right + 0.1
                                ? [{ text: child.textContent, bounds: row.toJSON() }] : [];
                        }).slice(0, 3) };
                }),
                complete: [...layer.querySelectorAll('.globe-node-label, .globe-traffic-label')]
                    .every(card => getComputedStyle(card).display !== 'none' && card.closest('.globe-label-stack'))
                    && stacks.every(element => {
                    const outer = element.getBoundingClientRect();
                    return getComputedStyle(element).display !== 'none'
                        && element.scrollHeight <= element.clientHeight
                        && [...element.children].every(child => {
                            const row = child.getBoundingClientRect();
                            return getComputedStyle(child).display !== 'none' && row.height > 0
                                && row.top >= outer.top - 0.1 && row.bottom <= outer.bottom + 0.1
                                && row.left >= outer.left - 0.1 && row.right <= outer.right + 0.1;
                        });
                }) };
        });
        assert.ok(cards.complete, `every mounted card fits completely without internal scrolling or hidden cards: ${JSON.stringify(cards.diagnostics)}`);
        return cards.count;
    };
    await assertCompleteCards();
    const card = stack.locator('.globe-node-label').first();
    await movePointerTo(page, card);
    const cardLimitScroll = await scrollY();
    await page.mouse.wheel(0, -300);
    await settleWheel();
    assert.equal(await scrollY(), cardLimitScroll, 'card zoom-in at the minimum does not scroll the page');
    assert.ok(Math.abs(await distance() - minimum) < 1e-6);
    await movePointerTo(page, card);
    const cardOutScroll = await scrollY();
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(min => Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) > min, minimum);
    const cardDistance = await distance();
    assert.equal(await scrollY(), cardOutScroll, 'node card zoom-out does not scroll the page');
    await movePointerTo(page, card);
    const cardInScroll = await scrollY();
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(before => Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) < before, cardDistance);
    assert.equal(await scrollY(), cardInScroll, 'node card zoom-in does not scroll the page');

    await hoverCanvas();
    await page.mouse.wheel(0, -5000);
    await page.waitForFunction(min => Math.abs(Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) - min) < 1e-6, minimum);
    const desktopCount = await assertCompleteCards();
    await page.setViewportSize({ width: 390, height: 960 });
    await page.waitForFunction(previous => document.querySelectorAll('.globe-node-label').length < previous, desktopCount);
    const mobileCount = await assertCompleteCards();
    assert.ok(mobileCount > 0 && mobileCount < 24, 'crowded mobile labels load a complete subset of the fixture');
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.waitForFunction(previous => document.querySelectorAll('.globe-node-label').length > previous, mobileCount);
    await assertCompleteCards();
    await scrollToGlobe();

    state.machines[0].info.running_network_instances = [uuid(100)];
    state.machineNetworkInfo = { [id(100)]: state.machineNetworkInfo[id(100)] };
    await page.waitForFunction(() => {
        const stack = document.querySelector('.globe-node-stack');
        return stack?.children.length === 1 && stack.scrollHeight === stack.clientHeight;
    });
    await assertCompleteCards();
    await movePointerTo(page, stack.locator('.globe-node-label').first());
    const singleDistance = await distance();
    const singleScroll = await scrollY();
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(before => Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) > before, singleDistance);
    assert.equal(await scrollY(), singleScroll, 'a single card zooms without scrolling the page');

    await hoverCanvas();
    const limitScroll = await scrollY();
    await page.mouse.wheel(0, 5000);
    await page.waitForFunction(max => Math.abs(Number(document.querySelector('.globe-stage canvas')?.dataset.globeDistance) - max) < 1e-6, maximum);
    await page.mouse.wheel(0, 300);
    await settleWheel();
    assert.equal(await scrollY(), limitScroll, 'further zoom-out at the canvas limit does not scroll the page');
    assert.ok(Math.abs(await distance() - maximum) < 1e-6);
    const canvasBounds = await canvas.boundingBox();
    await page.mouse.move(canvasBounds.x - 12, canvasBounds.y + 40);
    await page.mouse.wheel(0, -250);
    await page.waitForFunction(before => window.scrollY < before, limitScroll);
    assert.ok(Math.abs(await distance() - maximum) < 1e-6, 'scrolling outside the globe leaves the zoom unchanged');
});

test('removed local configuration page falls back to the dashboard without a navigation entry', async t => {
    const { page, state } = await open(t, '/h/local-configs');
    await page.waitForURL(url => url.hash === '#/h');
    await page.locator('.summary-value').first().waitFor();
    assert.equal(await page.getByRole('link', { name: 'Local configurations', exact: true }).count(), 0);
    assert.equal(state.requests.some(request => request.path === '/local-configs'), false);
});

test('central node detail uses live directional bandwidth and combined traffic totals', async t => {
    const { page } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.networks[0].network_id = id(100);
        state.storage['networkMembers.viewMode'] = 'table';
        state.nodePeers = [{ peer_id: 2, conns: [{ conn_id: 'live', tunnel: { tunnel_type: 'wss' }, stats: { latency_us: '1000', bandwidth_estimate_version: 2, estimated_tx_bps: '1000000', tx_bytes: '2048', rx_bytes: '1024' } },
            { conn_id: 'old', is_closed: true, stats: { bandwidth_estimate_version: 2, estimated_rx_bps: '9000000' } }] }];
    });
    await page.getByRole('button', { name: 'Node Detail', exact: true }).click();
    const peers = page.locator('.node-drawer-desktop-peers');
    await peers.getByText('Upload: 1.00 Mbit/s', { exact: true }).waitFor();
    await peers.getByText('Download: --', { exact: true }).waitFor();
    await peers.getByText('Upload: 2.0 KiB', { exact: true }).waitFor();
    await peers.getByText('Download: 1.0 KiB', { exact: true }).waitFor();
});

test('enrollment command uses the console info response', async t => {
    const { page } = await open(t);
    await page.getByRole('button', { name: 'Device Enrollment', exact: true }).click();
    await page.getByText('easytier-core --config-server udp://127.0.0.1:22020/test-user').waitFor();
});

for (const [apiHost, hostname] of [
    ['https://api.example.test:8443/', 'api.example.test'],
    ['http://[2001:db8::1]:8848/', '[2001:db8::1]'],
    ['.', '127.0.0.1'],
]) {
    test(`enrollment command uses the configured API hostname for ${apiHost}`, async t => {
        const { page } = await open(t, '/h', {}, state => { state.apiHost = apiHost; });
        await page.getByRole('button', { name: 'Device Enrollment', exact: true }).click();
        await page.getByText(`easytier-core --config-server udp://${hostname}:22020/test-user`).waitFor();
    });
}

for (const [configured, expected] of [
    ['et.example.com', 'udp://et.example.com:22020'],
    ['et.example.com:8443', 'udp://et.example.com:8443'],
    ['udp://et.example.com', 'udp://et.example.com:22020'],
    ['tcp://et.example.com:11010', 'tcp://et.example.com:11010'],
]) {
    test(`enrollment command advertises the configured config server address ${configured}`, async t => {
        const { page } = await open(t, '/h', {}, state => { state.configServerHost = configured; });
        await page.getByRole('button', { name: 'Device Enrollment', exact: true }).click();
        await page.getByText(`easytier-core --config-server ${expected}/test-user`).waitFor();
    });
}

test('device search, sort, expansion and routed drawer survive reload and history', async t => {
    const { page } = await open(t, '/h/deviceList');
    await page.locator('.device-cards .entity-card').first().waitFor();
    await page.locator('.view-toggle .pi-table').click();
    const table = page.locator('.desktop-list');
    await table.getByText('Amsterdam gateway', { exact: true }).waitFor();
    await page.getByRole('textbox', { name: 'Search name or address' }).fill('192.0.2.10');
    assert.equal(await table.locator('tbody > tr').count(), 1);
    await page.getByRole('textbox', { name: 'Search name or address' }).fill('');
    // 无静态 sortField：离线排最后的预排序是默认视图；点击 hostname 列头一次升序、再点一次降序
    await page.getByRole('columnheader', { name: 'Hostname' }).click(); // 升序
    await page.getByRole('columnheader', { name: 'Hostname' }).click(); // 降序
    assert.match(await table.locator('tbody > tr').first().textContent(), /Windows desktop/);
    await table.locator('tbody > tr').first().getByRole('button').first().click();
    await table.locator('.device-details').waitFor();
    await page.getByRole('textbox', { name: 'Search name or address' }).fill('192.0.2.');
    const tableElement = await table.elementHandle();
    await table.locator('tbody > tr').filter({ hasText: 'Amsterdam gateway' }).getByRole('button', { name: 'Status', exact: true }).click();
    await page.locator('.console-device-drawer').waitFor();
    assert.ok(page.url().endsWith(`/deviceList?device=${id(1)}&instance=${id(100)}`));
    assert.ok(await tableElement.evaluate(element => element === document.querySelector('.desktop-list')), 'opening a device preserves the list');
    assert.equal(await page.getByRole('textbox', { name: 'Search name or address' }).inputValue(), '192.0.2.');
    assert.match(await table.locator('tbody > tr').first().textContent(), /Windows desktop/);
    assert.equal(await table.locator('.device-details').count(), 1);
    await page.reload();
    await page.locator('.console-device-drawer h2').filter({ hasText: 'Amsterdam gateway' }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForURL('**/#/h/deviceList');
    await page.goBack();
    await page.locator('.console-device-drawer').waitFor();
});

test('switching the viewed network and device preserves the list and open drawer', async t => {
    const { page } = await open(t, '/h/deviceList');
    await page.route('**/machines/*/networks', route => route.fulfill({ json: {
        running_inst_ids: [uuid(100), uuid(101)], disabled_inst_ids: [],
    } }));
    await page.route('**/machines/*/networks/metas', route => route.fulfill({ json: { metas: {
        [id(100)]: { network_name: 'Engineering', config_permission: 7 },
        [id(101)]: { network_name: 'Home lab', config_permission: 7 },
    } } }));
    const table = page.locator('.desktop-list');
    await page.locator('.device-cards .entity-card').first().waitFor();
    await page.locator('.view-toggle .pi-table').click();
    await table.locator('tbody > tr').filter({ hasText: 'Amsterdam gateway' }).getByRole('button', { name: 'Status', exact: true }).click();
    const drawer = page.locator('.console-device-drawer');
    await drawer.waitFor();
    const tableElement = await table.elementHandle();
    const drawerElement = await drawer.elementHandle();
    await drawer.locator('#dd-inst-id').click();
    await page.getByRole('option').filter({ hasText: id(101) }).click();
    await page.waitForURL(`**/deviceList?device=${id(1)}&instance=${id(101)}`);
    assert.ok(await tableElement.evaluate(element => element === document.querySelector('.desktop-list')), 'switching instances preserves the list');
    assert.ok(await drawerElement.evaluate(element => element === document.querySelector('.console-device-drawer')), 'switching instances preserves the open drawer');

    // Direct navigation also reuses the drawer while replacing its device content.
    await page.evaluate(hash => { location.hash = hash; }, `/h/deviceList/device/${id(2)}/${id(100)}`);
    await drawer.locator('h2').filter({ hasText: 'Build server' }).waitFor();
    assert.ok(await tableElement.evaluate(element => element === document.querySelector('.desktop-list')), 'switching devices preserves the list');
    assert.ok(await drawerElement.evaluate(element => element === document.querySelector('.console-device-drawer')), 'switching devices preserves the open drawer');
    await page.goBack();
    await drawer.locator('h2').filter({ hasText: 'Amsterdam gateway' }).waitFor();
    assert.ok(await drawerElement.evaluate(element => element === document.querySelector('.console-device-drawer')), 'history navigation preserves the open drawer');
});

test('device list defaults to cards and persists both view modes across reload', async t => {
    const { page, state } = await open(t, '/h/deviceList');
    const cards = page.locator('.device-cards .entity-card');
    await cards.first().waitFor();
    assert.equal(await cards.count(), 6);
    assert.equal(await page.locator('.desktop-list').count(), 0, 'device list defaults to cards');
    await page.locator('.view-toggle .pi-table').click();
    const table = page.locator('.desktop-list');
    await table.getByText('Amsterdam gateway', { exact: true }).waitFor();
    assert.equal(await table.locator('tbody > tr').count(), 6);
    await page.reload();
    await table.getByText('Amsterdam gateway', { exact: true }).waitFor();
    assert.equal(await cards.count(), 0, 'table selection survives a reload');
    await page.locator('.view-toggle .pi-th-large').click();
    await cards.first().waitFor();
    assert.equal(await cards.count(), 6);
    await page.reload();
    await cards.first().waitFor();
    assert.equal(await cards.count(), 6);
    assert.equal(await table.count(), 0, 'card selection survives a reload');

    // Clicking a name renames the device; Escape leaves it alone.
    // Cards keep their order while one is edited, so find it by position.
    const card = cards.nth(1);
    await card.getByText('Build server', { exact: true }).waitFor();
    await card.getByRole('button', { name: 'Build server', exact: true }).click();
    const input = card.getByRole('textbox', { name: 'Rename', exact: true });
    await input.fill('Ignored');
    await input.press('Escape');
    await card.getByRole('button', { name: 'Build server', exact: true }).click();
    await input.fill('  Build box  ');
    await input.press('Enter');
    await input.waitFor({ state: 'detached' });
    assert.deepEqual(state.writes.filter(write => write.path.endsWith('/alias')),
        [{ path: `/machines/${id(2)}/alias`, method: 'PUT', payload: { alias: 'Build box' } }]);
    assert.deepEqual(await card.locator('.entity-card-foot button').allTextContents(), ['Status', 'Edit', 'Delete']);
});

test('network list defaults to cards and a new network needs only its name', async t => {
    const { page, state } = await open(t, '/h/networks');
    const cards = page.locator('.network-card');
    await cards.filter({ hasText: 'Engineering' }).waitFor();
    assert.equal(await page.locator('.console-table').count(), 0, 'networks default to cards');
    await page.locator('.view-toggle .pi-table').click();
    await page.locator('.console-table').getByRole('button', { name: 'Engineering', exact: true }).waitFor();
    await page.reload();
    await page.locator('.console-table').getByRole('button', { name: 'Engineering', exact: true }).waitFor();
    await page.locator('.view-toggle .pi-th-large').click();
    await cards.first().waitFor();
    await page.getByRole('textbox', { name: 'Search networks' }).fill('no-match');
    await page.getByText('No matching results', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Clear search' }).click();

    await page.getByRole('button', { name: 'New network', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Confirm', exact: true });
    assert.ok(await confirm.isDisabled(), 'a network needs a name');
    await page.locator('#create-network-name').fill('team-1');
    await dialog.getByText('A network with this name already exists', { exact: true }).waitFor();
    assert.ok(await confirm.isDisabled());
    await page.locator('#create-network-name').fill(' research ');
    assert.equal(await page.locator('#create-network-secret').inputValue(), '');
    // The subnet is optional; a typed one needs its prefix length.
    await page.locator('#create-virtual-subnet').fill('10.20.30.0');
    assert.ok(await confirm.isDisabled(), 'a subnet needs its prefix length');
    await page.locator('#create-virtual-subnet').fill('10.20.30.9/24');
    await confirm.click();
    await page.waitForURL('**/networks/view/research');
    const created = state.writes.find(write => write.path === '/mesh/networks').payload;
    assert.equal(created.network_name, 'research');
    assert.equal(Object.hasOwn(created, 'network_secret'), false, 'an empty secret is generated by the console');
    assert.deepEqual(created.preset, { peers: ['tcp://192.0.2.1:11010'], listeners: defaultListeners, advanced: {} });
    assert.deepEqual(created.devices, []);
    assert.equal(created.virtual_subnet, '10.20.30.0/24');
    assert.equal(state.writes.some(write => write.path === '/networks'), false, 'no central record is created');
});

test('network creation keeps manual secrets and cancelled drafts apart', async t => {
    const { page, state } = await open(t, '/h/networks');
    const dialog = page.getByRole('dialog');
    const secret = page.locator('#create-network-secret');
    await page.getByRole('button', { name: 'New network', exact: true }).click();
    await secret.fill('cancelled draft');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'New network', exact: true }).click();
    assert.equal(await secret.inputValue(), '');
    await page.locator('#create-network-name').fill('manual');
    await page.locator('#create-display-name').fill('Manual password');
    await secret.fill('  shared password  ');
    await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.waitForURL('**/networks/view/manual');
    const created = state.writes.filter(write => write.path === '/mesh/networks').at(-1).payload;
    assert.equal(created.network_secret, 'shared password');
    assert.equal(created.display_name, 'Manual password');
});

for (const noRandomUUID of [false, true]) {
    test(`network creation generates an editable secure secret with randomUUID ${!noRandomUUID}`, async t => {
        const { page, state } = await open(t, '/h/networks', {}, state => { state.noRandomUUID = noRandomUUID; });
        await page.getByRole('button', { name: 'New network', exact: true }).click();
        const secret = page.locator('#create-network-secret');
        await page.getByRole('button', { name: 'Generate network secret', exact: true }).click();
        const generated = await secret.inputValue();
        assert.match(generated, uuidV4Pattern);
        assert.equal(state.writes.length, 0, 'generation only changes the draft');
        if (noRandomUUID) assert.ok(await page.evaluate(() => window.secureRandomCalls) > 0);
        await secret.fill('editable generated draft');
        await page.getByRole('button', { name: 'Generate network secret', exact: true }).click();
        const submitted = await secret.inputValue();
        assert.match(submitted, uuidV4Pattern);
        assert.notEqual(submitted, generated);
        await page.locator('#create-network-name').fill('generated');
        await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click();
        await page.waitForURL('**/networks/view/generated');
        assert.equal(state.writes.find(write => write.path === '/mesh/networks').payload.network_secret, submitted);
    });
}

test('network creation presets support all initial-node protocols and preserve URLs', async t => {
    const { page, state } = await open(t, '/h/networks', {}, state => { state.gatewayEnabled = false; });
    await page.getByRole('button', { name: 'New network', exact: true }).click();
    await page.locator('#create-network-name').fill('peer-protocols');
    const peers = [
        'tcp://peers.example:11010',
        'udp://peers.example:11010',
        'wg://peers.example:11011',
        'ws://peers.example:11011/peers',
        'wss://peers.example:11012/peers',
        'quic://peers.example:11012',
        'faketcp://peers.example:11013',
        'derp://peers.example:443',
        'http://peers.example:80/peers',
        'https://peers.example:443/peers',
        'txt://peers.example',
        'srv://_easytier._tcp.peers.example',
    ];
    const nodes = page.locator('#create-peers');
    for (const peer of peers) {
        const url = new URL(peer);
        const protocol = url.protocol.slice(0, -1);
        const rowIndex = await nodes.locator('.url-input-full').count();
        await nodes.getByText('Add Initial Node', { exact: true }).click();
        const row = nodes.locator('.url-input-full').nth(rowIndex);
        await row.locator('.p-autocomplete-dropdown').click();
        const options = page.locator(`#${await row.getByRole('combobox').getAttribute('aria-controls')}`);
        await options.getByRole('option', { name: protocol, exact: true }).click();
        await row.locator('input.grow').first().fill(url.hostname);
        if (url.pathname) await row.getByPlaceholder('/mypath').fill(url.pathname);
        // The port field leaves on the next render for DNS-record protocols.
        if (['txt', 'srv'].includes(protocol)) await row.getByRole('spinbutton').waitFor({ state: 'detached' });
        else assert.equal(await row.getByRole('spinbutton').count(), 1);
    }
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.waitForURL('**/networks/view/peer-protocols');
    assert.deepEqual(state.writes.find(write => write.path === '/mesh/networks').payload.preset.peers, peers);
    await page.getByRole('link', { name: 'Preset for new devices' }).click();
    await page.locator('#preset-peers .url-input-full').nth(peers.length - 1).waitFor();
    assert.equal(await page.locator('#preset-peers .url-input-full').count(), peers.length);
});

test('network preset appends DERP map nodes only after explicit input', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/preset');
    await page.getByRole('button', { name: 'Add DERP map' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add DERP map' });
    const source = dialog.getByRole('textbox');
    const add = dialog.getByRole('button', { name: 'Add nodes' });
    assert.equal(await source.inputValue(), '');
    assert.equal(await add.isDisabled(), true);
    assert.equal(await dialog.getByRole('button', { name: 'Copy URL' }).count(), 0);
    await dialog.getByText(/Tailscale DERP protocol/).waitFor();
    assert.equal(state.requests.some(request => request.path === '/derp-map'), false);

    await source.fill('https://example.org/map');
    await add.click();
    await dialog.getByText('DERP nodes added: 1. Duplicates skipped: 1.').waitFor();
    assert.deepEqual(state.writes.at(-1), {
        path: '/derp-map', method: 'POST', payload: { source: 'https://example.org/map' },
    });
    await dialog.getByText('Close', { exact: true }).click();
    const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/mesh/networks/team-0/preset'));
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await saved;
    assert.deepEqual(state.writes.at(-1).payload.peers, ['derp://relay.example:443']);
});

test('the virtual subnet moves static members and keeps their host parts', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/settings', {}, state => {
        const member = (n, virtual_ipv4) => ({ device_id: id(n), instance_id: id(100 + n), network_name: 'team-0', online: true, pending: false, credential: false, virtual_ipv4 });
        state.meshMembers = [member(1, '10.126.126.5/24'), member(2, '10.126.126.133/24'), member(3, null)];
        state.meshRecords.push({
            network_name: 'team-0',
            core: { network_name: 'team-0', network_secret: 'test-secret', secure_mode: false, disable_encryption: false, encryption_algorithm: null, display_name: null, virtual_ipv4: '10.126.126.0/24' },
            preset: { peers: [], listeners: [...defaultListeners], advanced: {} },
            auto_join: false,
        });
    });
    const field = page.locator('#settings-virtual-subnet');
    await field.waitFor();
    assert.equal(await field.inputValue(), '10.126.126.0/24');
    const apply = page.getByRole('button', { name: 'Save and apply', exact: true });
    await field.fill('10.20.30');
    assert.ok(await apply.isDisabled(), 'a subnet needs its prefix length');
    await page.getByText('Enter a subnet such as 10.126.126.0/24 (prefix length 1–30)').waitFor();
    // Narrower than both host parts allow: they would share one address.
    await field.fill('10.20.30.0/25');
    await page.locator('.subnet-preview').getByText('Duplicate address').first().waitFor();
    assert.ok(await apply.isDisabled(), 'duplicate addresses are not sent');
    await field.fill('10.20.30.0/24');
    const preview = page.locator('.subnet-preview');
    await preview.getByText('10.126.126.5/24 → 10.20.30.5/24').waitFor();
    await preview.getByText('10.126.126.133/24 → 10.20.30.133/24').waitFor();
    await preview.getByText('1 DHCP members: running ones restart their network').waitFor();
    await apply.click();
    await page.waitForFunction(() => document.querySelector('.p-toast-message'));
    assert.deepEqual(state.writes.find(write => write.path === '/mesh/core').payload, { network_name: 'team-0', change: { virtual_subnet: '10.20.30.0/24' } });
});

test('network pages share one shell and the settings apply only changed core fields', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0');
    await page.getByRole('heading', { name: /Engineering/ }).waitFor();
    // The open network lists its pages in the sidebar; the page has no menu of its own.
    const sections = page.locator('.console-sidebar .nav-network.open .nav-sections');
    for (const section of ['Overview', 'Members', 'Network settings', 'Advanced settings', 'Preset for new devices', 'Temporary devices']) {
        assert.equal(await sections.getByRole('link', { name: section }).count(), 1, `${section} is a sub-page`);
    }
    assert.equal(await page.locator('.console-sidebar .nav-sections').count(), 1, 'only the open network lists its pages');
    await sections.getByRole('link', { name: 'Network settings' }).click();
    await page.waitForURL('**/networks/view/team-0/settings');
    const apply = page.getByRole('button', { name: 'Save and apply', exact: true });
    await page.locator('#settings-network-secret').waitFor();
    assert.equal(await page.locator('#settings-network-secret').inputValue(), 'test-secret');
    assert.ok(await apply.isDisabled(), 'nothing changed yet');
    await page.locator('#settings-display-name').fill('Engineering HQ');
    await apply.click();
    await page.waitForFunction(() => document.querySelector('.p-toast-message'));
    assert.deepEqual(state.writes.find(write => write.path === '/mesh/core').payload, { network_name: 'team-0', change: { display_name: 'Engineering HQ' } });

    await page.getByRole('button', { name: 'Generate network secret', exact: true }).click();
    const secret = await page.locator('#settings-network-secret').inputValue();
    assert.match(secret, uuidV4Pattern);
    await page.locator('#settings-network-name').fill('team-renamed');
    await apply.click();
    await page.waitForURL('**/networks/view/team-renamed/settings');
    assert.deepEqual(state.writes.filter(write => write.path === '/mesh/core').at(-1).payload.change, { network_name: 'team-renamed', network_secret: secret });

    const deleteButton = page.locator('.danger-panel').getByRole('button', { name: 'Delete network', exact: true });
    await deleteButton.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('alertdialog').waitFor({ state: 'detached' });
    assert.equal(state.writes.some(write => write.method === 'DELETE'), false);
    await deleteButton.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete network', exact: true }).click();
    await page.waitForURL('**/#/h/networks');
    assert.equal(state.writes.find(write => write.method === 'DELETE').path, '/mesh/networks/team-renamed');
});

test('advanced settings send only touched settings and report locked members', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/advanced', {}, state => {
        state.meshMembers = [
            { device_id: id(1), instance_id: id(100), network_name: 'team-0', online: true, pending: false, credential: false, locked: false, advanced: { latency_first: true } },
            { device_id: id(2), instance_id: id(101), network_name: 'team-0', online: true, pending: false, credential: false, locked: true, advanced: {} },
        ];
    });
    const row = field => page.locator('.advanced-row').filter({ hasText: field });
    await row('Latency-First').getByText('On 1', { exact: true }).waitFor();
    await page.getByText('1 locked, skipped', { exact: true }).waitFor();
    // An untouched row shows what the members share; the default is offered as "Default".
    assert.equal(await row('Latency-First').getByRole('button', { name: 'On', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await row('Magic DNS').getByRole('button', { name: 'Default (Off)', exact: true }).getAttribute('aria-pressed'), 'true');
    const apply = page.getByRole('button', { name: /^Apply \d+ setting/ });
    assert.ok(await apply.isDisabled());
    await row('Latency-First').getByRole('button', { name: 'Default (Off)', exact: true }).click();
    await page.locator('#advanced-mtu').fill('1300');
    await page.locator('#advanced-mtu').press('Tab');
    const parallel = page.locator('.advanced-row').filter({ has: page.getByText('Parallel connections', { exact: true }) });
    await parallel.getByRole('button', { name: 'Default', exact: true }).click();
    await parallel.getByRole('button', { name: 'Undo change', exact: true }).click();
    await page.getByRole('button', { name: 'Apply 2 setting(s) to 1 member(s)', exact: true }).click();
    await page.getByText('Locked; skipped', { exact: true }).waitFor();
    assert.deepEqual(state.writes.find(write => write.path === '/mesh/advanced').payload, { network_name: 'team-0', change: { latency_first: null, mtu: 1300 } });
});

test('presets reach only joining devices and new devices may join on their own', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/preset');
    await page.locator('#preset-listeners .url-input-full').first().waitFor();
    const save = page.getByRole('button', { name: 'Save', exact: true });
    assert.ok(await save.isDisabled());
    await page.locator('.advanced-row').filter({ hasText: 'Magic DNS' }).getByText('On', { exact: true }).click();
    await save.click();
    await page.getByText('Config Saved', { exact: true }).waitFor();
    assert.deepEqual(state.writes.find(write => write.path === '/mesh/networks/team-0/preset').payload,
        { peers: [], listeners: defaultListeners, advanced: { enable_magic_dns: true } });
    await page.getByText('Devices that connect to the console for the first time join this network', { exact: true }).click();
    await page.getByText('Auto join', { exact: true }).waitFor();
    assert.deepEqual(state.writes.find(write => write.path === '/mesh/networks/team-0/auto-join').payload, { enabled: true });
});

test('access control loads the policy the members hold and offers clients as sources', async t => {
    const { page } = await open(t, '/h', {}, state => {
        state.machines[0].online = true;
        state.networks[0].network_name = 'Engineering';
        state.meshMembers = [{ device_id: id(1), instance_id: id(100), network_name: 'Engineering', online: true, pending: false, credential: false, locked: false }];
    });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/v1/topology/networks', route => route.fulfill({ json: { machines: { [id(1)]: { info: { info: { map: {
        [id(100)]: { running: true, my_node_info: { peer_id: 1 }, routes: [
            { peer_id: 32, inst_id: 'relayed', hostname: 'Relayed phone', ipv4_addr: { address: { addr: 0x0a7e7e33 }, network_length: 24 }, cost: 2, next_hop_peer_id: 31 },
        ] },
    } } } } } } }));
    await page.route('**/mesh/networks/Engineering/acl', route => route.fulfill({ json: { members: [], temporary: [], acl: {
        default_action: 'deny', groups: [{ name: 'admins', members: [id(100)] }],
        rules: [{ id: 'r1', name: 'Admins reach all', enabled: true, action: 'allow', sources: [{ type: 'address', cidr: '10.126.126.51/32' }],
            destinations: [{ type: 'all' }], protocols: [{ protocol: 'any', ports: [], stateful: false }] }],
    } } }));
    await page.goto(`${base}/#/h/networks/view/Engineering/acl`);
    await page.locator('.acl-row').first().waitFor();
    await page.getByText('Relayed phone · Client · 10.126.126.51', { exact: true }).waitFor();
    assert.deepEqual(errors, [], 'the reactive policy is copied without errors');
});

test('members default to cards, mark locked ones and open devices over the page', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/members', {}, state => {
        state.machines[0].online = true;
        state.meshMembers = [{ device_id: id(1), instance_id: id(100), network_name: 'Engineering', online: true, pending: false, credential: false, locked: true }];
        state.networks[0].network_name = 'Engineering';
    });
    await page.route('**/api/v1/topology/networks', route => route.fulfill({ json: { machines: { [id(1)]: { info: { info: { map: {
        [id(100)]: { running: true, my_node_info: { virtual_ipv4: { address: { addr: 0x0a7e7e05 }, network_length: 24 } } },
    } } } } } } }));
    // An editable configuration, so device management can open its form.
    await page.route('**/machines/*/networks/metas', route => route.fulfill({ json: { metas: {
        [id(100)]: { network_name: 'Engineering', config_permission: 0 },
    } } }));
    await page.goto(`${base}/#/h/networks/view/Engineering/members`);
    const card = page.locator('.member-cards .entity-card').filter({ hasText: 'Amsterdam gateway' });
    await card.getByText('10.126.126.5/24', { exact: true }).waitFor();
    assert.equal(await card.getByText(id(100).slice(0, 8)).count(), 0, 'instance ids are not shown');
    assert.equal(await card.getByText('192.0.2.', { exact: false }).count(), 0, 'public addresses are not shown');
    assert.ok(await card.getByRole('checkbox').isEnabled(), 'a locked member can still be picked');
    await card.locator('.entity-card-foot').getByRole('img', { name: 'Locked', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Add devices', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('No online device can be added', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await card.getByRole('button', { name: 'Amsterdam gateway' }).count(), 0, 'the name only names the member');
    await card.getByRole('button', { name: 'Status', exact: true }).click();
    await page.waitForURL(`**/networks/view/Engineering/members?device=${id(1)}&instance=${id(100)}`);
    await page.locator('.console-device-drawer h2').filter({ hasText: 'Amsterdam gateway' }).waitFor();
    await page.locator('.console-device-drawer').getByText('Network Status', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForURL('**/networks/view/Engineering/members');
    // Edit configuration opens the same network straight into its form.
    await card.getByRole('button', { name: 'Edit configuration', exact: true }).click();
    await page.waitForURL(`**/networks/view/Engineering/members?device=${id(1)}&instance=${id(100)}&edit=1`);
    await page.locator('.console-device-drawer').getByText('Edit Network', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForURL('**/networks/view/Engineering/members');
    await card.waitFor();
    assert.equal(state.writes.filter(write => write.path.startsWith('/mesh')).length, 0, 'looking changes nothing');
});

test('a late member configuration response cannot overwrite the next member', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table';
        state.members.push({ ...state.members[0], member_id: id(102), device_id: id(2), hostname: 'Build server' });
    });
    let releaseFirst;
    const firstResponse = new Promise(resolve => { releaseFirst = resolve; });
    t.after(() => releaseFirst());
    const firstPath = `/networks/network-0/members/${id(1)}/config`;
    await page.route('**/networks/network-0/members/*/config', async route => {
        if (route.request().method() !== 'GET') return route.fallback();
        const first = route.request().url().endsWith(firstPath);
        if (first) await firstResponse;
        await route.fulfill({ json: { hostname: first ? 'configuration-a' : 'configuration-b' } });
    });
    const firstRequested = page.waitForRequest(request => request.url().endsWith(firstPath));
    await page.getByRole('row').filter({ hasText: 'Amsterdam gateway' }).getByRole('button', { name: 'Edit Member' }).click();
    await firstRequested;
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await page.getByRole('row').filter({ hasText: 'Build server' }).getByRole('button', { name: 'Edit Member' }).click();
    await page.getByRole('dialog').getByRole('tab', { name: 'Advanced Config' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Advanced Settings', exact: true }).click();
    await page.locator('#hostname').waitFor();
    assert.equal(await page.locator('#hostname').inputValue(), 'configuration-b');
    const lateResponse = page.waitForResponse(response => response.url().endsWith(firstPath));
    releaseFirst();
    await (await lateResponse).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('#hostname').inputValue(), 'configuration-b');
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    const saved = state.writes.find(write => write.method === 'PUT' && write.path.endsWith('/config'));
    assert.equal(saved.path, `/networks/network-0/members/${id(2)}/config`);
    assert.equal(saved.payload.config.hostname, 'configuration-b');
});

test('settings wait for gateway discovery before exposing the save action', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table'; state.gatewayDelay = 1500; });
    await page.getByRole('tab', { name: 'Access settings', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 0);
    await page.locator('#settings-virtual-cidr').waitFor();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    for (let i = 0; i < 50 && !state.writes.some(w => w.method === 'PATCH'); i++) await delay(100);
    assert.equal(state.writes.find(w => w.method === 'PATCH').payload.settings.networking_method, 'Gateway');
});

test('editing an automatic member address keeps automatic assignment', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table';
        state.networks[0].virtual_cidr = '10.126.0.0/16';
        Object.assign(state.members[0], { virtual_ipv4: null, allocated_ipv4: '10.126.126.7', runtime_virtual_ipv4: null, online: false, running: false });
    });
    await page.locator('.desktop-list').getByText('10.126.126.7/16', { exact: true }).waitFor();
    await page.getByRole('row').filter({ hasText: 'Amsterdam gateway' }).getByRole('button', { name: 'Edit Member' }).click();
    assert.equal(await page.locator('#edit-virtual-ipv4').inputValue(), '');
    await page.locator('#edit-hostname-override').fill('automatic-member');
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(state.writes.find(write => write.method === 'PATCH').payload.virtual_ipv4, '');
});

test('member editing, adding and removal keep existing request semantics', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table'; state.networks[0].secure_mode = true; });
    await page.getByRole('row').filter({ hasText: 'Amsterdam gateway' }).getByRole('button', { name: 'Edit Member' }).click();
    await page.locator('#edit-hostname-override').fill('gateway-west');
    await page.locator('#edit-virtual-ipv4').fill('10.126.126.20');
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('row').filter({ hasText: 'gateway-west' }).waitFor();
    assert.equal(state.members[0].virtual_ipv4, '10.126.126.20');
    await page.getByRole('button', { name: 'Add Devices' }).click();
    await page.getByRole('dialog').getByRole('row').filter({ hasText: 'Build server' }).getByRole('checkbox').check();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.getByRole('row').filter({ hasText: 'Added device' }).waitFor();
    const added = state.writes.find(w => w.method === 'POST' && w.path.endsWith('/members')).payload;
    assert.deepEqual(added.device_ids, [id(2)]);
    // Permanent members run the network from their own files; only temporary ones are added here.
    assert.equal(added.temporary, true);
    await page.getByRole('row').filter({ hasText: 'Added device' }).getByRole('button', { name: 'Remove Device' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.getByRole('row').filter({ hasText: 'Added device' }).waitFor({ state: 'detached' });
    assert.equal(state.members.length, 1);
});

test('central member WireGuard clients stay editable through the member configuration', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table';
        state.memberConfig = {
            proxy_cidrs: ['192.168.20.0/24'],
            vpn_portal_config: {
                enabled: true,
                wireguard_listen: '0.0.0.0:22022',
                wireguard_private_key: 'KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio=',
                clients: [{ name: 'phone', virtual_ip: '10.126.126.2/24', groups: [] }],
            },
        };
    });
    const key = state.memberConfig.vpn_portal_config.wireguard_private_key;
    const edit = async () => {
        await page.getByRole('button', { name: 'Edit Member' }).click();
        await page.getByRole('dialog').getByRole('tab', { name: 'Advanced Config' }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Advanced Settings', exact: true }).click();
        await page.locator('#vpn_portal_client_name_0').waitFor();
    };
    await edit();
    await page.getByRole('dialog').getByRole('button', { name: 'Add device', exact: true }).click();
    await page.locator('#vpn_portal_client_virtual_ip_1').fill('10.126.126.3/24');
    const generatedName = await page.locator('#vpn_portal_client_name_1').inputValue();
    assert.match(generatedName, /^device-[a-f0-9]{8}$/);
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(state.memberConfig.vpn_portal_config.clients.length, 2);
    assert.equal(state.memberConfig.vpn_portal_config.wireguard_private_key, key);
    assert.deepEqual(state.memberConfig.proxy_cidrs, ['192.168.20.0/24']);

    await edit();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete device', exact: true }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.deepEqual(state.memberConfig.vpn_portal_config.clients.map(client => client.name), [generatedName]);
    assert.equal(state.writes.filter(write => write.method === 'PUT' && write.path.endsWith('/config')).length, 2);
    assert.equal(state.writes.some(write => write.path.endsWith('/vpn-portal-clients') || write.payload?.method_name === 'patch_config'), false);
});

test('the first temporary devices create the central record only when confirmed', async t => {
    const { page, state } = await open(t, '/h/networks', {}, state => {
        state.meshRecords.push({ network_name: 'lab', core: { network_name: 'lab', network_secret: 's1', secure_mode: true, disable_encryption: false, encryption_algorithm: null, display_name: null },
            preset: { peers: [], listeners: [], advanced: {} }, auto_join: false });
    });
    await page.goto(`${base}/#/h/networks/view/lab/temporary`);
    const addButton = page.getByRole('button', { name: 'Add temporary devices', exact: true });
    const dialog = page.getByRole('dialog');
    await addButton.click();
    await dialog.getByRole('row', { name: /Build server/ }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(state.writes.some(write => write.path === '/networks'), false, 'cancelling creates nothing');

    await addButton.click();
    await dialog.getByRole('row', { name: /Build server/ }).getByRole('checkbox').click();
    await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    const created = state.writes.find(write => write.path === '/networks');
    assert.equal(created.payload.settings.network_name, 'lab');
    assert.equal(created.payload.network_secret, 's1');
    const added = state.writes.find(write => /^\/networks\/created-\d+\/members$/.test(write.path));
    assert.deepEqual(added.payload, { device_ids: [id(2)], temporary: true, ttl_seconds: 7 * 24 * 3600 });
});

test('credentials tab and temporary devices render', async t => {
    const { page } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table';
        state.networks[0].secure_mode = true;
        const peers = [
            {
                peer_id: 42, credential_id: 'cred-1234567890abcdef', credential_expiry_unix: 1893456000,
                hostname: 'Visitor laptop', ipv4: '10.126.126.50', version: '2.4.5',
            },
            {
                peer_id: 99, credential_id: 'cred-1234567890abcdef', credential_expiry_unix: 1893456000,
                hostname: 'Visitor phone', ipv4: '10.126.126.51', version: '2.4.5',
            },
        ];
        state.credentials = [{
            credential_id: 'cred-1234567890abcdef', credential_secret: 'test-credential-secret',
            expiry_unix: 1893456000, reusable: true, online_peers: peers,
        }];
        state.temporaryPeers = peers;
    });
    await page.getByRole('tab', { name: 'Credentials', exact: true }).click();
    await page.getByRole('button', { name: 'Generate Credential', exact: true }).waitFor();
    await page.getByRole('cell', { name: /cred-1234/ }).waitFor();
    await page.getByText('Visitor laptop').waitFor();
    await page.getByText('Visitor phone').waitFor();
    await page.getByRole('tab', { name: 'Members', exact: true }).click();
    await page.locator('.temporary-devices').getByText('Temporary Devices').first().waitFor();
    await page.getByRole('cell', { name: /Visitor laptop/ }).waitFor();
    await page.getByRole('cell', { name: /Visitor phone/ }).waitFor();
});

test('temporary devices can be added for good or for a custom time', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table';
        state.networks[0].secure_mode = true;
        state.credentials = [{
            credential_id: 'cred-forever', credential_secret: 'test-credential-secret',
            expiry_unix: 253402300799, reusable: true, online_peers: [],
        }];
    });
    const dialog = page.getByRole('dialog');
    // Each round adds another device, since added ones are no longer offered.
    const devices = ['Build server', 'Office workstation', 'Storage node'];
    const addWith = async choose => {
        await page.getByRole('button', { name: 'Add Devices' }).click();
        await dialog.getByRole('row').filter({ hasText: devices.shift() }).getByRole('checkbox').check();
        await choose();
        await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
        await dialog.waitFor({ state: 'detached' });
        return state.writes.filter(w => w.method === 'POST' && w.path.endsWith('/members')).at(-1).payload.ttl_seconds;
    };
    assert.equal(await addWith(() => dialog.getByRole('button', { name: 'Permanent', exact: true }).click()), 0);
    assert.equal(await addWith(async () => {
        await dialog.getByRole('button', { name: 'Custom', exact: true }).click();
        await dialog.getByRole('spinbutton', { name: 'Custom' }).fill('12');
        await dialog.getByRole('spinbutton', { name: 'Custom' }).blur();
    }), 12 * 24 * 3600, 'custom amounts start in days');
    assert.equal(await addWith(async () => {
        await dialog.getByRole('button', { name: 'Custom', exact: true }).click();
        await dialog.getByRole('combobox', { name: 'Unit' }).click();
        await page.getByRole('option', { name: 'hours' }).click();
        await dialog.getByRole('spinbutton', { name: 'Custom' }).fill('5');
        await dialog.getByRole('spinbutton', { name: 'Custom' }).blur();
    }), 5 * 3600);

    await page.getByRole('tab', { name: 'Credentials', exact: true }).click();
    await page.getByRole('row').filter({ hasText: 'cred-forever' }).getByText('Permanent').waitFor();
});

for (const [secureMode, hint] of [
    [false, 'Enable secure mode in the network settings before adding temporary nodes'],
    [true, 'Networks with a DERP initial node do not support temporary credentials, so temporary nodes cannot be added'],
]) {
    test(`temporary devices stay disabled for DERP peers (secure mode ${secureMode})`, async t => {
        const { page } = await open(t, '/h/networks/view/lab/temporary', {}, state => {
            state.meshRecords.push({
                network_name: 'lab',
                core: { network_name: 'lab', network_secret: 's1', secure_mode: secureMode, disable_encryption: false, encryption_algorithm: null, display_name: null },
                preset: { peers: ['derp://relay.example.com:443'], listeners: [], advanced: {} },
                auto_join: false,
            });
        });
        await page.getByText(hint, { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: 'Add temporary devices', exact: true }).count(), 0);
    });
}

test('DERP networks explain that credentials are unsupported', async t => {
    const { page } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table';
        Object.assign(state.networks[0], {
            secure_mode: true, networking_method: 'Manual',
            peer_urls: ['derp://relay.example.com:443'],
        });
        state.credentials = [{
            credential_id: 'cred-existing', credential_secret: 'test-credential-secret',
            expiry_unix: 1893456000, reusable: true, online_peers: [],
        }];
    });
    await page.getByRole('tab', { name: 'Credentials', exact: true }).click();
    await page.getByText('Networks with a DERP initial node do not support credentials; revoke existing credentials before using DERP', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Generate Credential', exact: true }).count(), 0);
    await page.getByRole('cell', { name: 'cred-existing', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Show join command', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Revoke', exact: true }).waitFor();
});

test('PublicServer credential exports use the configured public server', async t => {
    const peer = 'tcp://public.example.test:11010';
    const { page } = await open(t, '/h/networks/view/team-0/temporary', {}, state => {
        state.storage['networkMembers.viewMode'] = 'table';
        Object.assign(state.networks[0], {
            secure_mode: true, networking_method: 'PublicServer', public_server_url: peer,
            peer_urls: [],
        });
        state.credentials = [{
            credential_id: 'cred-1234567890abcdef', credential_secret: 'test-credential-secret',
            expiry_unix: 1893456000, reusable: true, online_peers: [],
        }];
    });
    await page.getByRole('tab', { name: 'Credentials', exact: true }).click();
    await page.getByRole('button', { name: 'Show join command', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Temporary device join command' });
    assert.equal(await dialog.locator('pre').textContent(),
        `easytier-core --network-name team-0 --secure-mode --credential test-credential-secret -p ${peer}`);
    await dialog.getByRole('button', { name: 'Config file', exact: true }).click();
    assert.equal(await dialog.locator('pre').textContent(), [
        '[network_identity]', 'network_name = "team-0"', '',
        '[[peer]]', `uri = "${peer}"`, '',
        '[secure_mode]', 'enabled = true', 'local_private_key = "test-credential-secret"',
    ].join('\n'));
});

test('node detail gives empty peers a clear home and keeps actions separate', async t => {
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => { state.networks[0].network_id = id(100); state.storage['networkMembers.viewMode'] = 'table'; });
    await page.getByRole('button', { name: 'Node Detail' }).click();
    const drawer = page.locator('.console-node-drawer');
    await drawer.getByText('No other nodes yet').waitFor();
    await page.waitForFunction(() => Math.abs(document.querySelector('.console-node-drawer').getBoundingClientRect().right - innerWidth) < 1);
    assert.equal(await drawer.getByRole('columnheader').count(), 0);
    assert.ok(await drawer.locator('.node-drawer-empty').evaluate(el => el.getBoundingClientRect().height < 60));
    assert.ok(await drawer.locator('.node-drawer-summary').evaluate(el => el.getBoundingClientRect().height < 60));
    assert.deepEqual(await drawer.locator('.node-drawer-metric strong').allTextContents().then(values => values.map(s => s.trim())), ['Running', '0', '0', '0']);
    assert.equal(await drawer.locator('.node-drawer-title').textContent(), 'Amsterdam gateway');
    assert.equal(await drawer.locator('.node-drawer-title').count(), 1);
    if (screenshotDir) await drawer.screenshot({ path: `${screenshotDir}/node-detail-empty.png`, animations: 'disabled' });
    await drawer.getByRole('tab', { name: 'Settings & actions' }).click();
    await drawer.getByText('Log Level', { exact: true }).waitFor();
    await drawer.getByRole('button', { name: 'Export Config' }).click();
    await page.getByText('[instance]', { exact: false }).waitFor();
    assert.ok(state.requests.some(r => r.path.endsWith('/proxy-rpc')));
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await page.getByRole('button', { name: 'Switch language' }).click();
    await page.getByRole('button', { name: '节点详情' }).click();
    await drawer.getByText('暂无其他节点').waitFor();
    await page.waitForFunction(() => Math.abs(document.querySelector('.console-node-drawer').getBoundingClientRect().right - innerWidth) < 1);
    if (screenshotDir) await drawer.screenshot({ path: `${screenshotDir}/node-detail-empty-cn-dark.png`, animations: 'disabled' });
});

test('logger levels decode protobuf responses, persist selections and translate labels', async t => {
    const labels = ['Disabled', 'Error', 'Warning', 'Info', 'Debug', 'Trace'];
    const { page, state } = await open(t, '/h/networks/view/team-0/temporary', {}, state => { state.networks[0].network_id = id(100); state.storage['networkMembers.viewMode'] = 'table'; });
    const drawer = page.locator('.console-node-drawer');
    const select = drawer.getByRole('combobox');
    const openSettings = async () => {
        await page.getByRole('button', { name: 'Node Detail', exact: true }).click();
        await drawer.getByRole('tab', { name: 'Settings & actions', exact: true }).click();
    };
    // Disabled is omitted by protobuf JSON; named and numeric values are valid.
    for (const [level, label] of [[undefined, 'Disabled'], ...labels.map(label => [label.toUpperCase(), label]), [3, 'Info']]) {
        state.loggerConfig = level === undefined ? {} : { level };
        await openSettings();
        await select.getByText(label, { exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await drawer.waitFor({ state: 'hidden' });
    }
    await openSettings();
    for (const [level, label] of labels.entries()) {
        await select.click();
        assert.deepEqual(await page.getByRole('option').allTextContents(), labels);
        await page.getByRole('option', { name: label, exact: true }).click();
        await page.waitForFunction(() => !document.querySelector('.console-node-drawer .p-select').classList.contains('p-disabled'));
        assert.equal(state.writes.filter(write => write.payload?.method_name === 'set_logger_config').at(-1).payload.payload.level, level);
        await select.getByText(label, { exact: true }).waitFor();
        await page.reload();
        await openSettings();
        await select.getByText(label, { exact: true }).waitFor();
    }
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Switch language', exact: true }).click();
    await page.getByRole('button', { name: '节点详情', exact: true }).click();
    await drawer.getByRole('tab').nth(1).click();
    await select.getByText('跟踪', { exact: true }).waitFor();
    await select.click();
    assert.deepEqual(await page.getByRole('option').allTextContents(), ['禁用', '错误', '警告', '信息', '调试', '跟踪']);
});

test('node detail groups populated peers, routes, connections and ACL stats', async t => {
    const { page } = await open(t, '/h/networks/view/team-0/temporary', { viewport: { width: 390, height: 844 }, colorScheme: 'dark' }, state => {
        state.networks[0].network_id = id(100);
        state.nodeRoutes = [{ peer_id: 2, hostname: 'Build server', ipv4_addr: { address: { addr: 175005442 }, network_length: 24 }, cost: 1, path_latency: 8, proxy_cidrs: [], version: '2.4.5', next_hop_peer_id: 2 }];
        state.nodePeers = [{ peer_id: 2, conns: [
            { conn_id: 'conn-1', tunnel: { tunnel_type: 'tcp', remote_addr: { url: 'tcp://192.0.2.11:11010' } }, stats: { latency_us: 8000, rx_bytes: 1024, tx_bytes: 2048 } },
            { conn_id: 'conn-2', tunnel: { tunnel_type: 'udp', remote_addr: { url: 'udp://192.0.2.11:11010' } }, stats: { latency_us: 9000 }, loss_rate: 0.125 },
        ] }];
        state.nodeAclStats = [{ rule: { name: 'Allow build server' }, stat: { packet_count: 42, byte_count: 4096 } }];
    });
    await page.locator('.mobile-list').getByRole('button', { name: 'Node Detail' }).click();
    const drawer = page.locator('.console-node-drawer');
    await drawer.locator('.node-drawer-mobile-peer').getByText('Build server').waitFor();
    await page.waitForFunction(() => Math.abs(document.querySelector('.console-node-drawer').getBoundingClientRect().right - innerWidth) < 1);
    assert.deepEqual(await drawer.locator('.node-drawer-metric strong').allTextContents().then(values => values.map(s => s.trim())), ['Running', '1', '1', '2']);
    assert.equal(await drawer.getByRole('tab').count(), 2);
    const drawerWidth = await drawer.evaluate(el => ({ drawer: el.getBoundingClientRect().width, viewport: innerWidth }));
    assert.ok(drawerWidth.drawer <= drawerWidth.viewport + 1, JSON.stringify(drawerWidth));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (screenshotDir) await drawer.screenshot({ path: `${screenshotDir}/node-detail-populated-mobile-dark.png`, animations: 'disabled' });
    await page.setViewportSize({ width: 1024, height: 844 });
    await drawer.getByRole('cell', { name: 'Build server' }).waitFor();
    await drawer.locator('details').filter({ hasText: 'Routes' }).locator('summary').click();
    await drawer.getByText('10.110.95.2/24').first().waitFor();
    await drawer.locator('details').filter({ hasText: 'Connections' }).locator('summary').click();
    await drawer.getByRole('cell', { name: '0.0%', exact: true }).waitFor();
    await drawer.getByRole('cell', { name: '12.5%', exact: true }).waitFor();
    await drawer.locator('details').filter({ hasText: 'ACL Stats' }).locator('summary').click();
    await drawer.getByRole('cell', { name: 'Allow build server' }).waitFor();
});

test('empty and failed lists recover without presenting an empty result as success', async t => {
    const { page, state } = await open(t, '/h/deviceList');
    state.machines = [];
    await refresh(page);
    await page.getByRole('heading', { name: 'No devices yet' }).waitFor();
    state.failures.add('/machines');
    await page.reload();
    await page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'No devices yet' }).count(), 0);
    state.failures.clear();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.getByRole('heading', { name: 'No devices yet' }).waitFor();
});

test('responsive layouts, localization, dark mode and mobile drawer', async t => {
    const { page, state } = await open(t);
    const sidebar = page.locator('.console-sidebar').getByRole('navigation', { name: 'Navigation' });
    await sidebar.getByRole('link', { name: 'Device List', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForURL('**/#/h/deviceList');
    assert.equal(await sidebar.locator('[aria-current="page"]').textContent(), 'Device List');
    await sidebar.getByRole('link', { name: /^Engineering/ }).click();
    await page.waitForURL('**/networks/view/team-0');
    await sidebar.locator('.nav-network.open .nav-sections [aria-current="page"]', { hasText: 'Overview' }).waitFor();
    assert.deepEqual(await page.locator('.console-breadcrumb > span').allTextContents(), ['Networks', 'Engineering', 'Overview']);
    for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        for (const width of [1440, 1024, 390]) {
            await page.setViewportSize({ width, height: 960 });
            for (const language of ['en', 'cn']) {
                for (const [name, route] of [['overview', '/h'], ['devices', '/h/deviceList'], ['networks', '/h/networks'], ['network', '/h/networks/view/team-0'], ['members', '/h/networks/view/team-0/members'], ['create-network', '/h/networks'], ['network-settings', '/h/networks/view/team-0/settings'], ['advanced', '/h/networks/view/team-0/advanced'], ['preset', '/h/networks/view/team-0/preset'], ['temporary', '/h/networks/view/team-0/temporary']]) {
                    await page.goto(`${base}/#${route}`);
                    await page.locator('.console-page').waitFor();
                    if (await page.evaluate(() => localStorage.getItem('lang')) !== language) {
                        await page.getByRole('button', { name: /Switch language|切换语言/ }).click();
                    }
                    await page.locator('.p-skeleton').first().waitFor({ state: 'detached' });
                    if (name === 'create-network') {
                        await page.getByRole('button', { name: language === 'en' ? 'New network' : '新建网络', exact: true }).click();
                        await page.locator('#create-network-secret').waitFor();
                    } else if (name === 'network-settings') {
                        await page.locator('#settings-network-secret').waitFor();
                    }
                    assert.equal(await page.locator('.web-console').evaluate(el => getComputedStyle(el).backgroundColor), colorScheme === 'light' ? 'rgb(247, 248, 249)' : 'rgb(16, 23, 30)');
                    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${name} ${width} ${colorScheme} must not overflow`);
                    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/${name}-${language}-${colorScheme}-${width}.png`, fullPage: true, animations: 'disabled' });
                }
            }
        }
    }
    state.machines[0].info.hostname = 'A-very-long-device-hostname-that-must-wrap-without-breaking-the-layout.example.internal';
    await page.setViewportSize({ width: 390, height: 960 });
    await page.goto(`${base}/#/h/deviceList`);
    await page.locator('.mobile-list .mobile-actions button').first().click();
    await page.locator('.console-device-drawer').waitFor();
    await page.waitForFunction(() => Math.abs(document.querySelector('.console-device-drawer').getBoundingClientRect().left) < 1);
    assert.ok(await page.locator('.console-device-drawer').evaluate(el => el.getBoundingClientRect().width <= innerWidth));
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/device-drawer-mobile.png`, animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.locator('.mobile-nav-toggle').click();
    await page.locator('.console-mobile-nav').getByRole('navigation', { name: '导航' }).waitFor();
    await page.locator('.console-mobile-nav').getByRole('link', { name: '设备列表', exact: true }).click();
    await page.locator('.console-mobile-nav').waitFor({ state: 'detached' });
    await page.locator('.mobile-nav-toggle').click();
    await page.locator('.console-mobile-nav').getByRole('link').first().click();
    await page.locator('.console-mobile-nav').waitFor({ state: 'detached' });
});


test('external Console keeps the device dashboard without central requests or navigation', async t => {
    const { page, state } = await open(t, '/h', {}, state => {
        state.externalConsole = true;
        state.failures.add('/networks');
    });
    await page.getByText('Amsterdam gateway', { exact: true }).waitFor();
    await delay(2500);
    assert.deepEqual(state.requests.filter(request => request.path.startsWith('/networks')).map(request => request.path), []);
    // Recognized networks need no central service; central network pages do.
    assert.equal(await page.locator('a[href*="/networks/network-"]').count(), 0);
    assert.equal(await page.locator('.p-message-warn').count(), 0);
    for (const width of [1440, 1024, 390]) {
        await page.setViewportSize({ width, height: 960 });
        // Recognized networks work without the central service, so their panel stays.
        assert.equal(await page.locator('.overview-columns > section').count(), 2);
    }
});
