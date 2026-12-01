const { contextBridge, ipcRenderer } = require('electron');

// Exponer de forma segura las APIs de escritorio al renderer
contextBridge.exposeInMainWorld('electronAPI', {
  isDesktop: true,
  platform: process.platform,

  // Firewall de Windows y Reparación de Red Institucional
  checkFirewallStatus: (port = 7496) => {
    return ipcRenderer.invoke('firewall:check-status', port);
  },
  repairNetworkConfig: (port = 7496) => {
    return ipcRenderer.invoke('firewall:repair-network', port);
  },

  // Comunicación y Diagnóstico ZKTeco Standalone (TCP 7496 inicial / 4370 alternativo)
  diagnoseZkDevice: (ip, port = 7496, timeoutMs = 3000, model = 'G3-id', serial = '', commKey = 0) => {
    return ipcRenderer.invoke('zk:diagnose-device', { ip, port, timeoutMs, model, serial, commKey });
  },
  readZkDevicePunches: (ip, port = 7496, timeoutMs = 5000, commKey = 0, model = 'ZKTeco G3', serial = 'AEH2223460040') => {
    return ipcRenderer.invoke('zk:read-punches', { ip, port, timeoutMs, commKey, model, serial });
  },
  runIndependentDiagnostics: (ip, port = 7496, timeoutMs = 3000, model = 'G3-id', serial = '', commKey = 0) => {
    return ipcRenderer.invoke('zk:run-independent-diagnostics', { ip, port, timeoutMs, model, serial, commKey });
  },
  pingZkDevice: (ip, port = 7496, timeoutMs = 3000) => {
    return ipcRenderer.invoke('zk:ping-device', { ip, port, timeoutMs });
  },

  // Persistencia y Gestión Directa de Marcadores Biométricos
  getDevices: () => {
    return ipcRenderer.invoke('device:get-all');
  },
  updateDevice: (id, payload) => {
    return ipcRenderer.invoke('device:update', { id, payload });
  },
  createDevice: (payload) => {
    return ipcRenderer.invoke('device:create', payload);
  },
  deleteDevice: (id) => {
    return ipcRenderer.invoke('device:delete', id);
  },
  onDeviceConfigChanged: (callback) => {
    const handler = (_event, device) => callback(device);
    ipcRenderer.on('device:config-changed', handler);
    return () => ipcRenderer.removeListener('device:config-changed', handler);
  },

  // Integración BioTime Platform Service Console / BioTime PRO
  checkBioTimeStatus: (params = {}) => {
    return ipcRenderer.invoke('biotime:check-status', params);
  },
  inspectBioTimeDatabase: (params = {}) => {
    return ipcRenderer.invoke('biotime:inspect-database', params);
  },
  syncBioTimePunches: (params = {}) => {
    return ipcRenderer.invoke('biotime:sync-punches', params);
  },
  getBioTimeConfig: () => {
    return ipcRenderer.invoke('biotime:get-config');
  },
  saveBioTimeConfig: (config = {}) => {
    return ipcRenderer.invoke('biotime:save-config', config);
  },
  detectBioTimePorts: (params = {}) => {
    return ipcRenderer.invoke('biotime:detect-ports', params);
  },
  testBioTimeConnection: (params = {}) => {
    return ipcRenderer.invoke('biotime:test-connection', params);
  },
  queryBioTimeDevices: (params = {}) => {
    return ipcRenderer.invoke('biotime:query-devices', params);
  },
  downloadBioTimePunches: (params = {}) => {
    return ipcRenderer.invoke('biotime:download-punches', params);
  },
  queryZkDeviceUsers: (params = {}) => {
    return ipcRenderer.invoke('zk:query-device-users', params);
  },
  getDeviceUsersStore: () => {
    return ipcRenderer.invoke('zk:get-device-users-store');
  },
  saveDeviceUsersStore: (payload = {}) => {
    return ipcRenderer.invoke('zk:save-device-users-store', payload);
  },
  setZkDeviceUserName: (params = {}) => {
    return ipcRenderer.invoke('zk:set-device-user-name', params);
  },
  getRawPunches: () => {
    return ipcRenderer.invoke('punches:get-all');
  },
  saveRawPunches: (punches = []) => {
    return ipcRenderer.invoke('punches:save-all', punches);
  },

  // Hardware y Sistema Operativo
  getSystemInfo: () => {
    return ipcRenderer.invoke('system:get-info');
  },

  // Turnos, Horarios y Asignaciones
  getTurnos: () => ipcRenderer.invoke('turnos:get-all'),
  saveTurno: (turno) => ipcRenderer.invoke('turnos:save', turno),
  deleteTurno: (id) => ipcRenderer.invoke('turnos:delete', id),

  getHorarios: () => ipcRenderer.invoke('horarios:get-all'),
  saveHorario: (horario) => ipcRenderer.invoke('horarios:save', horario),
  deleteHorario: (id) => ipcRenderer.invoke('horarios:delete', id),

  getAsignaciones: () => ipcRenderer.invoke('asignaciones:get-all'),
  saveAsignacion: (asignacion) => ipcRenderer.invoke('asignaciones:save', asignacion),
  deleteAsignacion: (id) => ipcRenderer.invoke('asignaciones:delete', id),

  // Colector Automático en Segundo Plano (Fase 3)
  getCollectorConfig: () => ipcRenderer.invoke('collector:get-config'),
  saveCollectorConfig: (config = {}) => ipcRenderer.invoke('collector:save-config', config),
  getCollectorStatus: () => ipcRenderer.invoke('collector:get-status'),
  flushCollectorOutbox: () => ipcRenderer.invoke('collector:flush-outbox'),
  syncDeviceClock: (deviceIdOrSn) => ipcRenderer.invoke('collector:sync-device-clock', deviceIdOrSn),
  retryCollectorQuarantine: () => ipcRenderer.invoke('collector:retry-quarantine'),
  onCollectorNewPunches: (callback) => {
    const handler = (_event, punches) => callback(punches);
    ipcRenderer.on('collector:new-punches', handler);
    return () => ipcRenderer.removeListener('collector:new-punches', handler);
  },
  onCollectorStatus: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('collector:status', handler);
    return () => ipcRenderer.removeListener('collector:status', handler);
  },

  // Controles de ventana
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
});
