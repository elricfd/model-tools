// WebKit window for installer/window.mjs, run by osascript -l JavaScript. No browser or download needed.
ObjC.import('Cocoa');
ObjC.import('WebKit');

function item(menu, title, action, key) {
  menu.addItem($.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($(title), action, $(key)));
}

function submenu(bar, title) {
  const holder = $.NSMenuItem.alloc.init;
  const menu = $.NSMenu.alloc.initWithTitle($(title));
  holder.submenu = menu;
  bar.addItem(holder);
  return menu;
}

function run() {
  const url = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('MODEL_TOOLS_WINDOW_URL'));
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy(0);

  // Command shortcuts such as paste reach the page through the menu bar.
  const bar = $.NSMenu.alloc.init;
  item(submenu(bar, 'model-tools'), 'Quit model-tools', 'terminate:', 'q');
  const edit = submenu(bar, 'Edit');
  for (const [title, action, key] of [['Undo', 'undo:', 'z'], ['Cut', 'cut:', 'x'], ['Copy', 'copy:', 'c'], ['Paste', 'paste:', 'v'], ['Select All', 'selectAll:', 'a']]) {
    item(edit, title, action, key);
  }
  const windows = submenu(bar, 'Window');
  item(windows, 'Minimize', 'performMiniaturize:', 'm');
  item(windows, 'Close', 'performClose:', 'w');
  app.mainMenu = bar;

  ObjC.registerSubclass({
    name: 'ModelToolsWindow',
    superclass: 'NSObject',
    protocols: ['NSWindowDelegate', 'WKNavigationDelegate'],
    methods: {
      'windowWillClose:': { types: ['void', ['id']], implementation: () => app.terminate(null) },
      'webView:didFailProvisionalNavigation:withError:': {
        types: ['void', ['id', 'id', 'id']],
        implementation: () => $.exit(1),
      },
    },
  });
  const delegate = $.ModelToolsWindow.alloc.init;

  const frame = $.NSMakeRect(0, 0, 900, 680);
  // titled, closable, miniaturizable, resizable
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(frame, 1 | 2 | 4 | 8, 2, false);
  win.title = $('model-tools installer');
  win.titleVisibility = 1;
  win.titlebarAppearsTransparent = true;
  win.backgroundColor = $.NSColor.blackColor;
  win.appearance = $.NSAppearance.appearanceNamed($('NSAppearanceNameDarkAqua'));
  win.minSize = $.NSMakeSize(420, 420);
  win.releasedWhenClosed = false;
  win.delegate = delegate;

  const config = $.WKWebViewConfiguration.alloc.init;
  config.websiteDataStore = $.WKWebsiteDataStore.nonPersistentDataStore;
  const view = $.WKWebView.alloc.initWithFrameConfiguration(frame, config);
  view.navigationDelegate = delegate;
  win.contentView = view;
  view.loadRequest($.NSURLRequest.requestWithURL($.NSURL.URLWithString($(url))));

  win.center;
  win.makeKeyAndOrderFront(null);
  win.makeFirstResponder(view);
  app.activateIgnoringOtherApps(true);
  app.run;
}
