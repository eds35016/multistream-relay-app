'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  clipboard,
  dialog,
  shell,
  safeStorage,
  powerSaveBlocker,
} = require('electron');
const { RelayManager } = require('../core/relay-manager');
const { ChatManager } = require('../chat/chat-manager');
const { publicChatPlatforms } = require('../chat/platforms');
const { ConfigStore } = require('./config-store');
const { PRESETS } = require('./presets');

// ---- data location -----------------------------------------------------------
// Windows portable build: keep settings next to the .exe so they travel with it.
// RELAY_USER_DATA lets developers/tests use a throwaway profile.
if (process.env.RELAY_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.RELAY_USER_DATA));
} else if (process.env.PORTABLE_EXECUTABLE_DIR) {
  app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'MultistreamRelay-data'));
}

// Dev screenshots: a background window that Windows reports as covered stops
// repainting, which would capture a stale frame.
if (process.env.RELAY_SCREENSHOT) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
const ASSETS = path.join(__dirname, '..', 'assets');
const RENDERER = path.join(__dirname, '..', 'renderer', 'index.html');

let win = null;
let tray = null;
let manager = null;
let chat = null;
let store = null;
let lastStatus = null;
let sleepBlocker = null;
let quitting = false;
let shutdownDone = false;
let trayHintShown = false;
const logs = [];

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(start);
}

async function start() {
  if (process.platform === 'win32') app.setAppUserModelId('io.github.multistreamrelay');
  setupMenu();

  store = new ConfigStore({ dir: app.getPath('userData'), safeStorage });
  await store.init();
  await store.load();

  manager = new RelayManager();
  manager.on('status', onStatus);
  manager.on('log', (entry) => {
    logs.push(entry);
    if (logs.length > 500) logs.shift();
    send('log', entry);
  });

  chat = new ChatManager();
  chat.on('events', (batch) => send('chat:events', batch));
  chat.on('status', (statuses) => send('chat:status', statuses));

  registerIpc();
  createWindow();
  createTray();
  chat.configure(store.chatRuntimeSources(), store.chatSettings());
  await manager.configure(store.runtimeConfig());
}

// ---- window, tray, menu ------------------------------------------------------

function createWindow() {
  win = new BrowserWindow({
    width: 1140,
    height: 800,
    minWidth: 820,
    minHeight: 600,
    show: false,
    title: 'Multistream Relay',
    backgroundColor: '#0e1014',
    icon: path.join(ASSETS, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.loadFile(RENDERER);
  win.once('ready-to-show', () => {
    if (process.env.RELAY_SCREENSHOT) return captureAndQuit(process.env.RELAY_SCREENSHOT);
    win.show();
  });
  win.on('close', onWindowClose);
  win.on('closed', () => {
    win = null;
  });
  // Never navigate away from the app or open windows; send https links to the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function setupMenu() {
  if (IS_MAC) {
    // macOS needs an Edit menu for copy/paste shortcuts to work in text fields.
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  } else {
    Menu.setApplicationMenu(null);
  }
}

function createTray() {
  try {
    // macOS: monochrome "Template" image that adapts to light/dark menu bars.
    const img = IS_MAC
      ? nativeImage.createFromPath(path.join(ASSETS, 'trayTemplate.png'))
      : nativeImage.createFromPath(path.join(ASSETS, 'icon.png')).resize({ width: 16, height: 16, quality: 'best' });
    tray = new Tray(img);
  } catch {
    tray = null; // some Linux desktops have no tray
    return;
  }
  tray.setToolTip('Multistream Relay');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Multistream Relay', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
  tray.on('click', showWindow);
}

function activeDestinations() {
  if (!lastStatus) return 0;
  return Object.values(lastStatus.targets).filter((t) => t.state !== 'idle' && t.state !== 'error').length;
}

async function onWindowClose(e) {
  if (quitting) return;
  e.preventDefault();
  const active = activeDestinations();
  const canHide = !!tray && !IS_LINUX; // Linux trays are unreliable; minimise instead
  if (IS_MAC && active === 0) {
    win.hide(); // macOS convention: closing the window keeps the app running
    return;
  }
  if (active === 0) {
    app.quit();
    return;
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: [canHide ? 'Keep relaying in the background' : 'Keep relaying (minimise)', 'Stop all streams and quit', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    message: `You are live on ${active} destination${active === 1 ? '' : 's'}.`,
    detail: 'Quitting ends the broadcast on every platform.',
  });
  if (response === 0) {
    if (canHide) {
      win.hide();
      if (!trayHintShown && tray && process.platform === 'win32') {
        trayHintShown = true;
        tray.displayBalloon({ title: 'Still relaying', content: 'Multistream Relay keeps running in the notification area.' });
      }
    } else {
      win.minimize();
    }
  } else if (response === 1) {
    app.quit();
  }
}

app.on('activate', showWindow); // macOS dock click

app.on('window-all-closed', () => {
  // Quitting is handled explicitly (onWindowClose / tray / Cmd+Q).
});

app.on('before-quit', (e) => {
  quitting = true;
  if (chat) chat.shutdown();
  if (shutdownDone || !manager) return;
  e.preventDefault();
  const timeout = new Promise((r) => setTimeout(r, 4000));
  Promise.race([manager.shutdown(), timeout]).finally(() => {
    shutdownDone = true;
    app.quit();
  });
});

// ---- status ------------------------------------------------------------------

function onStatus(status) {
  lastStatus = status;
  send('status', status);
  const broadcasting = status.ingest.status === 'live' || status.ingest.status === 'reconnecting';
  // Keep the OS from suspending the app (App Nap, sleep) while relaying.
  if (broadcasting && sleepBlocker === null) sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!broadcasting && sleepBlocker !== null) {
    powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = null;
  }
  if (tray) {
    const live = Object.values(status.targets).filter((t) => t.state === 'live').length;
    tray.setToolTip(broadcasting ? `Multistream Relay: live on ${live} destination${live === 1 ? '' : 's'}` : 'Multistream Relay: waiting for encoder');
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---- IPC ---------------------------------------------------------------------

function fromApp(e) {
  const url = e.senderFrame && e.senderFrame.url;
  return typeof url === 'string' && url.startsWith('file://');
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!fromApp(e)) throw new Error('Untrusted sender');
    return fn(...args);
  });
}

let mutationQueue = Promise.resolve();

/**
 * Run a config mutation (serialised), re-apply it to the relay or to chat,
 * and report the result to the UI.
 */
function mutate(fn, { target = 'relay' } = {}) {
  const run = async () => {
    try {
      await fn();
    } catch (err) {
      return { ok: false, error: err.message };
    }
    const config = store.publicView();
    send('config', config);
    if (target === 'chat') chat.configure(store.chatRuntimeSources(), store.chatSettings());
    else await manager.configure(store.runtimeConfig());
    return { ok: true, config };
  };
  const result = mutationQueue.then(run, run);
  mutationQueue = result.catch(() => {});
  return result;
}

function registerIpc() {
  handle('app:init', () => ({
    config: store.publicView(),
    status: lastStatus || manager.snapshot(),
    logs,
    presets: PRESETS,
    chatPlatforms: publicChatPlatforms(),
    chat: chat.snapshot(),
    platform: process.platform,
    version: app.getVersion(),
    portable: !!process.env.PORTABLE_EXECUTABLE_DIR,
  }));
  handle('chat:save-source', (input) => mutate(() => store.saveChatSource(input), { target: 'chat' }));
  handle('chat:delete-source', (id) => mutate(() => store.deleteChatSource(String(id)), { target: 'chat' }));
  handle('chat:set-enabled', (id, enabled) => mutate(() => store.setChatSourceEnabled(String(id), !!enabled), { target: 'chat' }));
  handle('chat:save-settings', (input) => mutate(() => store.saveChatSettings(input), { target: 'chat' }));
  handle('dest:save', (input) => mutate(() => store.saveDestination(input)));
  handle('dest:delete', (id) => mutate(() => store.deleteDestination(String(id))));
  handle('dest:set-enabled', (id, enabled) => mutate(() => store.setEnabled(String(id), !!enabled)));
  handle('dest:reveal-key', (id) => store.revealKey(String(id)));
  handle('settings:save', (input) => mutate(() => store.saveSettings(input)));
  handle('settings:regenerate-key', () => mutate(() => store.regenerateIngestKey()));
  handle('settings:pick-file', async (title) => {
    const res = await dialog.showOpenDialog(win, {
      title: String(title || 'Choose file'),
      properties: ['openFile'],
      filters: [
        { name: 'PEM files', extensions: ['pem', 'crt', 'cer', 'key'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    return res.canceled ? null : res.filePaths[0];
  });
  handle('clipboard:write', (text) => {
    clipboard.writeText(String(text));
    return true;
  });
  handle('app:open-data-folder', () => shell.openPath(app.getPath('userData')));
}

// ---- dev: headless screenshot -----------------------------------------------

async function captureAndQuit(file) {
  const delay = Number(process.env.RELAY_SCREENSHOT_DELAY || 2500);
  win.setBounds({ width: 1140, height: 800 });
  win.showInactive();
  await new Promise((r) => setTimeout(r, delay));
  if (process.env.RELAY_SCREENSHOT_SCRIPT) {
    const result = await win.webContents.executeJavaScript(process.env.RELAY_SCREENSHOT_SCRIPT, true);
    console.log('screenshot script result:', JSON.stringify(result));
    await new Promise((r) => setTimeout(r, 600));
  }
  const img = await win.webContents.capturePage();
  fs.writeFileSync(file, img.toPNG());
  quitting = true;
  app.quit();
}
