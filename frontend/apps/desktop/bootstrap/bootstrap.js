// Bootstrap splash state machine:
//   docker checks -> starting (live progress, no time limit) -> ready (redirect)
//                                                            -> failed
//
// This page only ever talks to the app through Tauri IPC commands — it never
// makes an HTTP call itself (check_stack_status_command runs the health probe in
// Rust). See src-tauri/src/main.rs for the full command list and
// src-tauri/capabilities/default.json for why this page intentionally has no
// broader permissions: once healthy, window.location.replace() navigates away
// from this page entirely into the real CI-Server web app.
//
// `start_stack_command` returns immediately and the work reports through
// `get_startup_progress_command`. It used to be awaited, which meant the page
// was blocked for the entire cold start — every progress message and the whole
// timeout budget belonged to a phase that was already over by the time they
// could be shown.

const POLL_INTERVAL_MS = 1000;
// The app says so when a start fails, so a start still under way gets no time
// limit: its downloads can take hours on a slow connection. The limits below
// count polls rather than read the clock, so a computer that slept for a while
// has not used them up.
//
// About 3 minutes. An ordinary start is over by then, so say what takes long.
const SLOW_START_POLLS = 180;
const SLOW_START_NOTE =
  'Still working on it. The first start downloads a lot, which can take a long time on a slow connection. ' +
  'Keep Companion Memory open until it is done.';
// About 30 minutes. From here on the page offers Retry beside the wait, because
// not every start that ends tells it so (one made from the tray does not). Retry
// is safe during a download: a second start stands down while one is running.
const OFFER_RETRY_POLLS = 1800;
// About 5 minutes for Memory to answer once the start is over. The gateway comes
// up last, after the api is healthy, so this takes seconds. Nothing is running
// any more that could still bring Memory up later.
const MAX_SILENT_POLLS = 300;

const statusEl = document.getElementById('status');
const headlineEl = document.getElementById('headline');
const spinnerEl = document.getElementById('spinner');
const actionsEl = document.getElementById('actions');

function invoke(command, args) {
  return window.__TAURI_INTERNALS__.invoke(command, args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setStatus(message, { error = false } = {}) {
  // Only when it changes: the page asks every second, and a screen reader can
  // read the line out again each time it is set.
  if (statusEl.textContent !== message) {
    statusEl.textContent = message;
  }

  statusEl.classList.toggle('error', error);
}

function setHeadline(message) {
  headlineEl.textContent = message;
}

function setSpinning(spinning) {
  spinnerEl.classList.toggle('hidden', !spinning);
}

function showActions(buttons) {
  actionsEl.innerHTML = '';
  for (const button of buttons) {
    const el = document.createElement('button');
    el.textContent = button.label;
    el.className = button.primary ? 'primary' : '';
    el.addEventListener('click', button.onClick);
    actionsEl.appendChild(el);
  }

  actionsEl.classList.toggle('hidden', buttons.length === 0);
}

async function boot() {
  showActions([]);
  setSpinning(true);
  setHeadline('Waking up your memory.');
  setStatus('Checking Docker…');

  const dockerInstalled = await invoke('check_docker_installed_command');
  if (!dockerInstalled) {
    return fail('Docker was not found on this machine.', [
      { label: 'Install Docker', primary: true, onClick: () => invoke('open_docker_downloads_command') },
      { label: 'Retry', onClick: boot },
    ]);
  }

  const dockerRunning = await invoke('check_docker_available_command');
  if (!dockerRunning) {
    return fail('Docker is installed but not running. Start Docker, then try again.', [
      { label: 'Retry', primary: true, onClick: boot },
    ]);
  }

  setHeadline('Waking up your memory.');
  setStatus('Starting Companion Memory…');

  try {
    // Returns as soon as the work is scheduled; progress arrives through the poll.
    await invoke('start_stack_command');
  } catch (err) {
    return fail(String(err), [
      { label: 'Retry', primary: true, onClick: boot },
      { label: 'View Logs', onClick: () => invoke('open_logs_dir_command') },
    ]);
  }

  await waitForReady();
}

function fail(message, buttons) {
  setSpinning(false);
  setHeadline('Something went wrong.');
  setStatus(message, { error: true });
  showActions(buttons);
}

async function waitForReady() {
  const gatewayUrl = await invoke('get_gateway_url_command');
  let silentPolls = 0;

  for (let poll = 0; silentPolls < MAX_SILENT_POLLS; poll++) {
    if (await invoke('check_stack_status_command')) {
      setStatus('Ready — loading…');

      // After an upgrade the webview still holds the previous release's
      // service worker, which would serve the old frontend against the new
      // API. This is the last moment before that page loads, which is why it
      // is asked here and not at launch. The clear itself is asynchronous on
      // WebKit, so give it a beat before navigating into the origin it is
      // clearing; a failed call must not block the app.
      const cleared = await invoke('forget_stale_frontend_command').catch(() => false);
      if (cleared) {
        await sleep(1500);
      }

      window.location.replace(`${gatewayUrl}/`);

      return;
    }

    // The reason a start failed is known the moment compose exits; showing it
    // then is the whole point of the progress channel. Waiting out a timeout
    // first would turn an answerable failure back into a generic one.
    const progress = await invoke('get_startup_progress_command').catch(() => null);

    if (progress?.error) {
      return fail(progress.error, [
        { label: 'Retry', primary: true, onClick: boot },
        { label: 'View Logs', onClick: () => invoke('open_logs_dir_command') },
      ]);
    }

    const startIsOver = progress?.phase === 'ready';
    silentPolls = startIsOver ? silentPolls + 1 : 0;

    if (progress?.detail) {
      const isSlow = !startIsOver && poll >= SLOW_START_POLLS;
      setStatus(isSlow ? `${progress.detail}\n\n${SLOW_START_NOTE}` : progress.detail);
    }

    if (poll === OFFER_RETRY_POLLS) {
      showActions([
        // A fresh page rather than boot(), which would start a second wait beside this one.
        { label: 'Retry', onClick: () => window.location.reload() },
        { label: 'View Logs', onClick: () => invoke('open_logs_dir_command') },
      ]);
    }

    await sleep(POLL_INTERVAL_MS);
  }

  fail('Companion Memory is taking longer than expected to start.', [
    { label: 'Retry', primary: true, onClick: boot },
    { label: 'View Logs', onClick: () => invoke('open_logs_dir_command') },
  ]);
}

// A rejected IPC call used to freeze the page on whatever line was last set,
// with no buttons and no explanation.
boot().catch((err) => {
  fail(`Companion Memory could not start: ${err}`, [
    { label: 'Retry', primary: true, onClick: boot },
    { label: 'View Logs', onClick: () => invoke('open_logs_dir_command') },
  ]);
});
