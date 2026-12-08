'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, cb) {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('relay', {
  init: () => ipcRenderer.invoke('app:init'),
  saveDestination: (dest) => ipcRenderer.invoke('dest:save', dest),
  deleteDestination: (id) => ipcRenderer.invoke('dest:delete', id),
  setDestinationEnabled: (id, enabled) => ipcRenderer.invoke('dest:set-enabled', id, enabled),
  revealStreamKey: (id) => ipcRenderer.invoke('dest:reveal-key', id),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  regenerateIngestKey: () => ipcRenderer.invoke('settings:regenerate-key'),
  pickFile: (title) => ipcRenderer.invoke('settings:pick-file', title),
  copy: (text) => ipcRenderer.invoke('clipboard:write', text),
  openDataFolder: () => ipcRenderer.invoke('app:open-data-folder'),
  saveChatSource: (source) => ipcRenderer.invoke('chat:save-source', source),
  deleteChatSource: (id) => ipcRenderer.invoke('chat:delete-source', id),
  setChatSourceEnabled: (id, enabled) => ipcRenderer.invoke('chat:set-enabled', id, enabled),
  saveChatSettings: (settings) => ipcRenderer.invoke('chat:save-settings', settings),
  onStatus: (cb) => subscribe('status', cb),
  onLog: (cb) => subscribe('log', cb),
  onConfig: (cb) => subscribe('config', cb),
  onChatEvents: (cb) => subscribe('chat:events', cb),
  onChatStatus: (cb) => subscribe('chat:status', cb),
});
