const { contextBridge, ipcRenderer } = require('electron');

const subscribe = (channel, callback) => {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld(
  'desktopAPI',
  Object.freeze({
    closeMini: () => ipcRenderer.invoke('desktop:mini-close'),
    toggleMini: () => ipcRenderer.invoke('desktop:mini-toggle'),
    getMiniState: () => ipcRenderer.invoke('desktop:mini-state'),
    onMiniState: callback => subscribe('desktop:mini-state', callback),
    beginMiniGesture: (mode, point) => ipcRenderer.invoke('desktop:mini-gesture', mode, point),
    moveMiniGesture: point => ipcRenderer.invoke('desktop:mini-move-gesture', point),
    endMiniGesture: () => ipcRenderer.invoke('desktop:mini-end-gesture'),
    resetMiniSize: () => ipcRenderer.invoke('desktop:mini-reset-size'),
    resizeMiniBy: (dx, dy) => ipcRenderer.invoke('desktop:mini-resize-by', dx, dy),
    debugFrame: (kind, data) => ipcRenderer.invoke('desktop:debug-frame', kind, data),
    trace: value => ipcRenderer.invoke('desktop:trace', value),
    modelInfer: (kind, input) => ipcRenderer.invoke('desktop:model-infer', kind, input),
    prepareFrame: () => ipcRenderer.invoke('desktop:prepare-frame'),
    restoreFrame: id => ipcRenderer.invoke('desktop:restore-frame', id),
    startViewing: layout => ipcRenderer.invoke('desktop:view', layout),
    hideMain: () => ipcRenderer.invoke('desktop:hide'),
    openCaptureSettings: () => ipcRenderer.invoke('desktop:settings'),
    captureStill: (id, width, height) => ipcRenderer.invoke('desktop:still', id, width, height),
    sources: () => ipcRenderer.invoke('desktop:sources'),
    selectSource: id => ipcRenderer.invoke('desktop:select', id),
    occlusions: id => ipcRenderer.invoke('desktop:occlusions', id),
    updateSummary: value => ipcRenderer.invoke('desktop:summary', value),
    getSummary: () => ipcRenderer.invoke('desktop:get-summary'),
    openMini: () => ipcRenderer.invoke('desktop:mini'),
    showMain: () => ipcRenderer.invoke('desktop:show'),
    pause: () => ipcRenderer.invoke('desktop:pause'),
    stop: () => ipcRenderer.invoke('desktop:stop'),
    restart: () => ipcRenderer.invoke('desktop:restart'),
    setMySide: side => ipcRenderer.invoke('desktop:set-my-side', side),
    toggleArrow: () => ipcRenderer.invoke('desktop:toggle-arrow'),
    flipTurn: () => ipcRenderer.invoke('desktop:flip-turn'),
    onSummary: callback => subscribe('desktop:summary', callback),
    onCommand: callback => subscribe('desktop:command', callback),
    engineConfig: () => ipcRenderer.invoke('desktop:engine-config'),
    engineAnalyze: job => ipcRenderer.invoke('desktop:engine-analyze', job),
    engineStop: () => ipcRenderer.invoke('desktop:engine-stop'),
    engineReset: () => ipcRenderer.invoke('desktop:engine-reset'),
    enginePickExternal: () => ipcRenderer.invoke('desktop:engine-pick'),
    enginePickNnue: () => ipcRenderer.invoke('desktop:engine-pick-nnue'),
    engineUseBuiltin: () => ipcRenderer.invoke('desktop:engine-use-builtin'),
    onEngineEvent: callback => subscribe('desktop:engine-event', callback),
  })
);
