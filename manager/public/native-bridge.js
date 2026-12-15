/**
 * Tauri v2 Native Bridge Shim for Cubirium
 * Maps window.webkit.messageHandlers.* to Tauri invoke commands on both macOS and Windows
 * so manager/public/app.js works seamlessly without rewriting existing native handler calls.
 */
(function () {
  function getTauriInvoke() {
    if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function') {
      return window.__TAURI__.core.invoke;
    }
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
      return window.__TAURI_INTERNALS__.invoke;
    }
    return null;
  }

  const invoke = getTauriInvoke();
  if (!invoke) return;

  window.webkit = window.webkit || {};
  const handlers = window.webkit.messageHandlers || {};

  handlers.openFinder = {
    postMessage: function (targetPath) {
      invoke('open_in_file_manager', { path: String(targetPath || '') }).catch(console.error);
    }
  };

  handlers.chooseFolder = {
    postMessage: function () {
      invoke('choose_folder')
        .then(function (chosen) {
          if (chosen && typeof window.onFolderChosen === 'function') {
            window.onFolderChosen(chosen);
          }
        })
        .catch(console.error);
    }
  };

  handlers.chooseImportPath = {
    postMessage: function () {
      invoke('choose_import_path')
        .then(function (chosen) {
          if (chosen && typeof window.onImportPathChosen === 'function') {
            window.onImportPathChosen(chosen);
          }
        })
        .catch(console.error);
    }
  };

  handlers.chooseModsPath = {
    postMessage: function () {
      invoke('choose_mods_paths')
        .then(function (paths) {
          if (Array.isArray(paths) && paths.length > 0 && typeof window.onModsPathsChosen === 'function') {
            window.onModsPathsChosen(paths);
          }
        })
        .catch(console.error);
    }
  };

  handlers.openExternalUrl = {
    postMessage: function (url) {
      invoke('open_external_url', { url: String(url || '') }).catch(console.error);
    }
  };

  handlers.openAboutWindow = {
    postMessage: function () {
      invoke('open_about_window').catch(console.error);
    }
  };

  handlers.closeAboutWindow = {
    postMessage: function () {
      invoke('close_about_window').catch(console.error);
    }
  };

  handlers.startAboutDrag = {
    postMessage: function () {
      invoke('start_about_drag').catch(console.error);
    }
  };

  handlers.openWelcomeWindow = {
    postMessage: function () {
      invoke('open_welcome_window').catch(console.error);
    }
  };

  handlers.closeWelcomeWindow = {
    postMessage: function (payload) {
      const startWalkthrough = !!(payload && payload.startWalkthrough);
      invoke('close_welcome_window', { startWalkthrough: startWalkthrough }).catch(console.error);
    }
  };

  handlers.startWelcomeDrag = {
    postMessage: function () {
      invoke('start_welcome_drag').catch(console.error);
    }
  };

  handlers.terminateApp = {
    postMessage: function () {
      invoke('terminate_app').catch(console.error);
    }
  };

  handlers.uninstallApp = {
    postMessage: function (options) {
      invoke('uninstall_app', { options: options || {} }).catch(console.error);
    }
  };

  window.webkit.messageHandlers = handlers;
})();
