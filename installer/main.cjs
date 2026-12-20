// electron main.cjs http://127.0.0.1:PORT/... -> frameless window on the local installer; the page draws its own close button
const { app, BrowserWindow, shell } = require('electron');

const url = process.argv.find((a) => /^http:\/\/127\.0\.0\.1:\d+\//.test(a));
if (!url) { console.error('usage: electron main.cjs http://127.0.0.1:PORT/...'); process.exit(2); }
const origin = new URL(url).origin;

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 840, height: 620, minWidth: 560, minHeight: 420, frame: false, backgroundColor: '#000000',
    title: 'model-tools installer', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // sign-in pages go to the default browser, where the person is signed in; nothing else leaves the installer
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (u.startsWith('https://')) shell.openExternal(u);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, u) => { if (new URL(u).origin !== origin) e.preventDefault(); });
  win.loadURL(url);
});
app.on('window-all-closed', () => app.quit());
