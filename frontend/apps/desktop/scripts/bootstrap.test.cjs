#!/usr/bin/env node
// Tests for how long the start page (bootstrap/bootstrap.js) waits for Companion Memory.
//
// The first start downloads the images and the local model. The page used to give up after 30
// minutes and showed an error while that download went on, which on a slow connection is the
// normal case. It may only report a failure when the start has failed, or when it is over and
// Memory still does not answer.
//
// Dependency-free, like the other suite here. Run it from the REPO ROOT with:
//   node --test 'frontend/apps/desktop/scripts/*.test.cjs'

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT = path.join(__dirname, '../bootstrap/bootstrap.js');
const GATEWAY_URL = 'http://127.0.0.1:8642';

const minutes = (count) => count * 60 * 1000;
const hours = (count) => minutes(count * 60);

// What get_startup_progress_command answers in each state (StartupProgress in stack_manager.rs).
const underWay = (phase, detail) => ({ phase, detail, error: null, done: false });
const failed = (error) => ({ phase: 'failed', detail: error, error, done: false });
const READY = { phase: 'ready', detail: 'Ready', error: null, done: true };

function fakeElement() {
  const classes = new Set();
  const texts = [];

  return {
    // Every text that was put on the page here, in order.
    texts,
    children: [],
    classes,
    get textContent() {
      return texts.at(-1) ?? '';
    },
    set textContent(text) {
      texts.push(text);
    },
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    set innerHTML(_html) {
      this.children = [];
    },
    appendChild(child) {
      this.children.push(child);
    },
    addEventListener(_type, listener) {
      this.click = listener;
    },
  };
}

// Runs the page's own script against a stand-in for the window and for the app behind it, up to
// `until` on a clock of its own: the page's pauses are what moves it, so hours pass in a moment.
// `progress` and `healthy` say what the app answers at a given time.
async function startPageAfter(until, { progress, healthy = () => false }) {
  const elements = Object.fromEntries(
    ['status', 'headline', 'spinner', 'actions'].map((id) => [id, fakeElement()]),
  );
  const visited = [];
  let elapsed = 0;
  let pause = null;

  const app = {
    check_docker_installed_command: () => true,
    check_docker_available_command: () => true,
    start_stack_command: () => null,
    get_gateway_url_command: () => GATEWAY_URL,
    forget_stale_frontend_command: () => false,
    check_stack_status_command: () => healthy(elapsed),
    get_startup_progress_command: () => progress(elapsed),
  };

  vm.runInNewContext(fs.readFileSync(SCRIPT, 'utf8'), {
    window: {
      __TAURI_INTERNALS__: { invoke: async (command) => app[command]() },
      location: { replace: (url) => visited.push(url), reload: () => visited.push('reload') },
    },
    document: { getElementById: (id) => elements[id], createElement: fakeElement },
    setTimeout: (callback, ms) => {
      pause = { callback, ms };
    },
  });

  // Every answer above is there at once, so one turn takes the page to its next pause. A page that
  // is done, or has given up, makes no further one.
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  await turn();

  while (pause && elapsed + pause.ms <= until) {
    const { callback, ms } = pause;

    pause = null;
    elapsed += ms;
    callback();
    await turn();
  }

  return {
    minutes: elapsed / minutes(1),
    headline: elements.headline.textContent,
    status: elements.status.textContent,
    statuses: elements.status.texts,
    failed: elements.status.classes.has('error'),
    buttons: elements.actions.children.map((button) => button.textContent),
    press: (label) => elements.actions.children.find((button) => button.textContent === label).click(),
    visited,
  };
}

// The last image a first start waits for, as the app reports it: the others have arrived.
const downloading = () => underWay('starting', 'Downloaded api');

test('a download that takes hours is not reported as a failure', async () => {
  const steps = {
    'the local model, before the app reports a first step': underWay('preflight', 'Checking your machine…'),
    'the first image': underWay('pulling', 'Starting Docker services…'),
    'the other images': downloading(),
  };

  for (const [step, progress] of Object.entries(steps)) {
    const page = await startPageAfter(hours(4), { progress: () => progress });

    assert.equal(page.failed, false, `${step}: the page says "${page.status}"`);
    assert.equal(page.headline, 'Waking up your memory.', step);
    assert.ok(page.status.startsWith(progress.detail), `${step}: the page says "${page.status}"`);
  }
});

test('Companion Memory opens when a download of hours is done', async () => {
  const page = await startPageAfter(hours(5), {
    progress: (elapsed) => (elapsed < hours(3) ? downloading() : READY),
    healthy: (elapsed) => elapsed > hours(3),
  });

  assert.deepEqual(page.visited, [`${GATEWAY_URL}/`]);
});

test('after a few minutes the page says that it is still going and why, once', async () => {
  const early = await startPageAfter(minutes(1), { progress: downloading });
  const later = await startPageAfter(minutes(20), { progress: downloading });
  const toStart = ['Checking Docker…', 'Starting Companion Memory…', 'Downloaded api'];

  assert.deepEqual(early.statuses, toStart);
  assert.deepEqual(later.statuses.slice(0, -1), toStart);
  assert.match(later.status, /^Downloaded api\n\nStill working on it\. .*downloads a lot.*slow connection/);
  assert.deepEqual(later.buttons, []);
});

test('a start that fails is reported at once, with its reason, however long it took', async () => {
  const page = await startPageAfter(hours(3), {
    progress: (elapsed) => (elapsed < hours(2) ? downloading() : failed('no space left on device')),
  });

  assert.equal(page.minutes, 120);
  assert.equal(page.failed, true);
  assert.equal(page.status, 'no space left on device');
  assert.deepEqual(page.buttons, ['Retry', 'View Logs']);
});

test('a start that is over without Memory answering is reported within minutes', async () => {
  const page = await startPageAfter(hours(3), {
    progress: (elapsed) => (elapsed < hours(1) ? downloading() : READY),
  });

  assert.equal(page.minutes, 65);
  assert.equal(page.failed, true);
  assert.match(page.status, /taking longer than expected/);
  assert.deepEqual(page.buttons, ['Retry', 'View Logs']);
});

// A start made from the tray reports nothing to the page, so its failure looks like a download that
// goes on. The person must not be left without a way out of that.
test('a wait of half an hour offers Retry without calling it a failure', async () => {
  const page = await startPageAfter(minutes(31), { progress: downloading });

  assert.equal(page.failed, false);
  assert.deepEqual(page.buttons, ['Retry', 'View Logs']);

  page.press('Retry');
  assert.deepEqual(page.visited, ['reload']);
});
