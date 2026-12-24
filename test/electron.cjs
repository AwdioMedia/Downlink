'use strict';
// Stands in for Electron, which Downlink uses only to open links in the browser.
module.exports = { shell: { openExternal() {} }, remote: {}, ipcRenderer: { on() {}, send() {} } };
