const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { createContext, runInContext } = require('node:vm');

const root = process.env.PM_SOURCE_DIR || resolve(__dirname, '..');
const read = path => readFileSync(resolve(root, path), 'utf8');
const html = read('frontend/index.html');
const app = read('frontend/assets/js/app.js');
const clickPattern = /onclick="(showSection\('([^']+)'\))"/;
const origin = 'https://pm.example.invalid';

function element(classes = '', dataset = {}) {
    const tokens = new Set(classes.split(/\s+/).filter(Boolean));
    return {
        dataset, children: [], textContent: '',
        classList: {
            contains: token => tokens.has(token),
            add: token => tokens.add(token),
            remove: token => tokens.delete(token),
            toggle(token, enabled) {
                return enabled ? (tokens.add(token), true) : (tokens.delete(token), false);
            }
        },
        set innerHTML(value) { this.markup = value; this.children = []; },
        get innerHTML() { return this.markup || ''; },
        appendChild(child) { this.children.push(child); },
        addEventListener() {}
    };
}

async function setup() {
    const nav = new Map();
    const nodes = new Map();
    const panels = new Map();
    for (const [, className, attributes] of html.matchAll(/<button class="(nav-btn[^"]*)"([^>]*)>/g)) {
        const [, handler, id] = attributes.match(clickPattern);
        const data = attributes.match(/data-section="([^"]+)"/)?.[1];
        nav.set(id, { handler, button: element(className, { section: data }) });
    }
    for (const [, id, className] of html.matchAll(/<div id="([^"]+)" class="(content-section[^"]*)">/g)) {
        const panel = element(className);
        panels.set(id, panel);
        nodes.set(id, panel);
    }
    for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
        if (!nodes.has(id)) nodes.set(id, element());
    }
    assert.match(html, /<table[^>]+id="projectTable"/);
    const projectTableBody = element();
    const calls = [];
    const listeners = new Map();
    const data = {
        '/api/projects': [{ projectCode: 'DEMO', name: 'Fixture project', status: 'active' }],
        '/api/progress': [{ projectCode: 'DEMO', reporter: 'Fixture user', content: 'Fixture report' }],
        '/api/dashboard/stats': { totalProjects: 1 }
    };
    const context = createContext({
        window: { location: { origin } },
        document: {
            getElementById: id => nodes.get(id) ?? null,
            querySelector: selector => selector === '#projectTable tbody' ? projectTableBody : null,
            querySelectorAll: selector => selector === '.nav-btn'
                ? [...nav.values()].map(({ button }) => button)
                : selector === '.content-section' ? [...panels.values()] : [],
            createElement: () => element(),
            addEventListener: (name, handler) => listeners.set(name, handler)
        },
        console: { log() {}, error(...args) { throw Error(args.join(' ')); } },
        fetch: async url => {
            assert.ok(url.startsWith(origin + '/'), 'no external requests');
            const path = url.slice(origin.length);
            calls.push(path);
            const payload = data[path.split('?')[0]];
            assert.notEqual(payload, undefined, 'unexpected fetch: ' + path);
            return { ok: true, json: async () => payload };
        }
    });
    runInContext(app, context);
    const settle = () => new Promise(resolve => setImmediate(resolve));
    listeners.get('DOMContentLoaded')();
    await settle();
    const boot = calls.splice(0);
    assert.deepEqual(boot, ['/api/projects', '/api/dashboard/stats', '/api/progress?limit=5']);
    assert.equal(nodes.get('totalProjects').textContent, 1);

    return {
        calls, nodes, panels, nav, data, settle, context,
        active: () => ({
            panels: [...panels].filter(([, el]) => el.classList.contains('active')).map(([id]) => id),
            nav: [...nav].filter(([, { button }]) => button.classList.contains('active')).map(([id]) => id)
        }),
        async click(id, target = nav.get(id).button) {
            // Evaluate the HTML's real handler, with a browser-like click event.
            context.event = { target };
            try { runInContext(nav.get(id).handler, context); }
            finally { delete context.event; }
            await settle();
        }
    };
}

test('Progress opens with an available project option', async () => {
    const ui = await setup();
    await ui.click('progress');
    assert.deepEqual(ui.active(), { panels: ['progress'], nav: ['progress'] });
    assert.deepEqual(ui.nodes.get('progressProjectCode').children.map(option => option.value), ['DEMO']);
});

test('Reports loads a card on entry, not on repeated clicks', async () => {
    const ui = await setup();
    await ui.click('reports');
    await ui.click('reports');
    assert.deepEqual(ui.calls, ['/api/progress']);
    assert.match(ui.nodes.get('progressReports').children[0].innerHTML, /Fixture report/);
});

test('Projects reloads the project list on entry', async () => {
    const ui = await setup();
    await ui.click('projects');
    assert.deepEqual(ui.calls, ['/api/projects']);
});

test('Dashboard refreshes when returning from another panel', async () => {
    const ui = await setup();
    await ui.click('progress');
    ui.data['/api/dashboard/stats'].totalProjects = 2;
    await ui.click('dashboard');
    assert.deepEqual(ui.calls, ['/api/dashboard/stats', '/api/progress?limit=5']);
    assert.equal(ui.nodes.get('totalProjects').textContent, 2);
});

test('A nested click highlights the parent button', async () => {
    const ui = await setup();
    const nested = element();
    await ui.click('reports', nested);
    assert.deepEqual(ui.active(), { panels: ['reports'], nav: ['reports'] });
    assert.equal(nested.classList.contains('active'), false);
});

test('Programmatic navigation needs no implicit browser event', async () => {
    const ui = await setup();
    runInContext("showSection('reports')", ui.context);
    await ui.settle();
    assert.deepEqual(ui.calls, ['/api/progress']);
    assert.deepEqual(ui.active(), { panels: ['reports'], nav: ['reports'] });
});

test('An invalid panel leaves state intact', async () => {
    const ui = await setup();
    runInContext("showSection('totalProjects')", ui.context);
    await ui.settle();
    assert.deepEqual(ui.active(), { panels: ['dashboard'], nav: ['dashboard'] });
    assert.deepEqual(ui.calls, []);
});
