const { app, BrowserWindow, utilityProcess } = require('electron');
const path = require('path');

let mainWindow;
let serverProcess;

function startBackend() {
  const serverPath = path.join(__dirname, 'server.cjs');
  console.log('[Electron Main] Starting backend server at:', serverPath);
  
  // Start the server.cjs in a separate child process using utilityProcess to support ASAR
  serverProcess = utilityProcess.fork(serverPath, [], {
    stdio: 'pipe',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      ...(app.isPackaged ? { PORT: '0', BIM_BAM_HOST: '127.0.0.1', BIM_BAM_DATA_DIR: app.getPath('userData') } : {})
    }
  });

  if (app.isPackaged) serverProcess.once('message', (port) => createWindow(port));

  serverProcess.on('error', (err) => {
    console.error('[Electron Main] Backend process failed to spawn:', err);
  });

  serverProcess.stdout.on('data', (data) => {
    console.log(`[Backend STDOUT]: ${data.toString().trim()}`);
  });

  serverProcess.stderr.on('data', (data) => {
    console.error(`[Backend STDERR]: ${data.toString().trim()}`);
  });

  serverProcess.on('exit', (code) => {
    console.log(`[Electron Main] Backend process exited with code ${code}`);
  });
}

function createWindow(port) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: "BIM BAM - BIM Viewer",
    icon: path.join(__dirname, 'public', 'favicon.ico'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });

  // Hide default menu bar for a clean desktop app look
  mainWindow.setMenuBarVisibility(false);

  const isDev = !app.isPackaged;
  if (isDev) {
    // In dev, load Vite development server
    mainWindow.loadURL('http://localhost:3000');
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadURL(`http://127.0.0.1:${port}`);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  startBackend();
  if (!app.isPackaged) createWindow();
});

app.on('window-all-closed', () => {
  // Terminate backend server process
  if (serverProcess) {
    serverProcess.kill();
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('quit', () => {
  if (serverProcess) {
    serverProcess.kill();
  }
});
