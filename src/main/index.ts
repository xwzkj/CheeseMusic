import { app, BrowserWindow, ipcMain, session, screen } from 'electron'
import open from 'open'
import { join, dirname } from 'path'
import os from 'os'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import ElectronStore from 'electron-store'
// const fs = require('fs')
import * as fs from 'fs'
// @ts-ignore 增强版接口库没有提供默认导出的类型声明
import netease from '@neteasecloudmusicapienhanced/api'
// @ts-ignore 同上
import generateConfig from '@neteasecloudmusicapienhanced/api/generateConfig.js'

console.log('奶酪音乐 ©丸子');

const NETEASE_ANONYMOUS_TOKEN_PATH = join(os.tmpdir(), 'anonymous_token')
const NETEASE_XEAPI_KEY_PATH = join(os.tmpdir(), 'xeapi_public_key')
let neteaseConfigReady: Promise<void> | null = null
let neteaseConfigRunning = false

function readAnonymousToken() {
  try {
    return fs.readFileSync(NETEASE_ANONYMOUS_TOKEN_PATH, 'utf-8').trim()
  } catch {
    return ''
  }
}

/**
 * 增强版接口库请求播放地址时依赖临时目录里的 anonymous_token 和
 * xeapi_public_key，首次运行（或临时目录被清空后）需要自行生成。
 */
async function prepareNeteaseConfig() {
  if (neteaseConfigRunning) return
  neteaseConfigRunning = true
  try {
    const hasKey = () => fs.existsSync(NETEASE_XEAPI_KEY_PATH)
    if (hasKey()) return
    await generateConfig()
    // 首次生成可能受网络波动影响，失败时再补一次
    if (!hasKey()) {
      await generateConfig()
    }
    if (!hasKey()) {
      console.warn('[netease] 缺少 xeapi_public_key，播放地址可能不可用')
    }
  } catch (e) {
    console.log('wyyapi config', e)
  } finally {
    neteaseConfigRunning = false
  }
}

function ensureNeteaseConfig() {
  if (!neteaseConfigReady) {
    neteaseConfigReady = prepareNeteaseConfig().catch(() => {})
  }
  return neteaseConfigReady
}

/**
 * 接口库会在首次加载请求模块时缓存当时的游客 token；这里每次请求都从文件
 * 读取最新值，未登录时显式带上 MUSIC_A，避免缓存到空 token 后无法直链。
 */
function attachAnonymousToken(data: any) {
  const token = readAnonymousToken()
  if (!token) return data
  const args = data ?? {}
  if (typeof args.cookie === 'string') {
    if (!/(?:^|;\s*)(?:MUSIC_U|MUSIC_A)=/.test(args.cookie)) {
      return { ...args, cookie: args.cookie ? `${args.cookie}; MUSIC_A=${token}` : `MUSIC_A=${token}` }
    }
    return args
  }
  if (args.cookie && typeof args.cookie === 'object') {
    if (!args.cookie.MUSIC_U && !args.cookie.MUSIC_A) {
      return { ...args, cookie: { ...args.cookie, MUSIC_A: token } }
    }
    return args
  }
  return { ...args, cookie: `MUSIC_A=${token}` }
}


let mainWindow: BrowserWindow;
let lyricWindow: BrowserWindow;
let store: ElectronStore<conf>;
let primaryDisplay: Electron.Display;
let lyricWindowLocked: boolean;
function mkdirIfUnexist(dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
function pathToAbsolute(filePath: string) {
  return join(dirname(app.getPath('exe')), filePath);
}
function lockLyricWindow(isLock: boolean) {
  if (isLock) {
    lyricWindow.setIgnoreMouseEvents(true, { forward: true })
    lyricWindowLocked = true
  } else {
    lyricWindow.setIgnoreMouseEvents(false)
    lyricWindowLocked = false
  }
  store.set('lyricWindow.locked', lyricWindowLocked)
}

if (is.dev) {
  //更改数据目录到程序文件夹内
  mkdirIfUnexist(pathToAbsolute('./data/userData'));
  app.setPath('userData', pathToAbsolute('./data/userData'));
  mkdirIfUnexist(pathToAbsolute('./data/sessionData'));
  app.setPath('sessionData', pathToAbsolute('./data/sessionData'));
  console.log('调试模式 运行目录', app.getPath('exe'))
}
//////////////////////////////////////////////////////////////////////////////////////////////ready
app.on('ready', async () => {
  //防多开 主要是多开有问题
  let singleRunKey = { key: 'com.xwzkj.music' }
  if (is.dev) {
    singleRunKey.key += '.dev'
  }
  if (!app.requestSingleInstanceLock(singleRunKey)) {
    app.quit()
  }


  primaryDisplay = screen.getPrimaryDisplay();
  store = new ElectronStore<conf>()
  // 提前生成增强版接口库需要的临时配置，避免首次播放时才等待
  void ensureNeteaseConfig()
  // 监听 cookie 变化，用于登录
  session.defaultSession.cookies.on("changed", (event, cookie, cause, removed) => {
    if (cookie.domain == '.music.163.com' && cookie.name == 'MUSIC_U' && !removed) {
      mainWindow.webContents.send('cookie', cookie.name + '=' + cookie.value)
      console.log('cookie变化：', event, cookie, cause, removed);
    }
  });
  // 前端直接找咱要cookie
  ipcMain.handle('getCookie', async () => {
    let ck = await session.defaultSession.cookies.get({ domain: '.music.163.com', name: 'MUSIC_U' })
    let res = ''
    for (let i = 0; i < ck.length; i++) {
      res += ck[i].name + '=' + ck[i].value + ';'
    }
    console.log('getCookie:', res);
    return res
  })

  // 往亦晕音乐api 本地处理
  ipcMain.handle('netease', async (_, path, data) => {
    try {
      await ensureNeteaseConfig()
      const api = netease as unknown as Record<string, Function>
      let func = api[path]
      if (typeof func !== 'function') {
        throw new Error(`未知的网易云 API：${path}`)
      }
      let res = await func(attachAnonymousToken(data))
      return { data: res.body };
    } catch (e) {
      console.log('wyyapi', e);
      return { data: e }
    }
  })
  // 桌面歌词传递
  ipcMain.on('lyric', (_, data) => {
    // console.log('lyric: ', data);

    if (lyricWindow) {
      lyricWindow.webContents.send('lyric', data)
    }
  })
  // 主题色传递
  ipcMain.on('themeColors', (_, data) => {
    // console.log('theme: ', data);
    if (lyricWindow) {
      lyricWindow.webContents.send('themeColors', data)
    }
  })
  // 桌面歌词窗口打开关闭
  ipcMain.on('lyricWindowShow', (_, data) => {
    // console.log('lyricWindowShow: ', data);
    if (data) {
      lyricWindow.show()
    } else {
      lyricWindow.hide()
    }
  })
  // 桌面歌词窗口锁定（鼠标穿透
  lyricWindowLocked = store.get('lyricWindow.locked')
  ipcMain.on('lyricWindowLock', (_, islock) => {
    // console.log('lyricWindowLock:', islock);
    lockLyricWindow(islock)
  })
  ipcMain.handle('isLyricWindowLocked', () => {
    // console.log('isLyricWindowLocked:', lyricWindowLocked);
    return lyricWindowLocked
  })

  ipcMain.handle('getAppVersion', () => {
    return app.getVersion();
  })
  // 浏览器打开url
  ipcMain.handle('openUrl', async (_, url) => {
    await open(url)
    return true;
  })
  ipcMain.on('window-close', () => {
    mainWindow.close()
  })
  //加载devTool插件
  if (os.platform() == 'win32' && is.dev) {
    if (fs.existsSync("E:/code/web/vue-devtools")) {
      console.log('devtools exists');
    } else {
      console.log('devtools not exists');
      return
    }
    await session.defaultSession.loadExtension("E:/code/web/vue-devtools")
  }
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.xwzkj.music')
  createWindow()
  app.on('second-instance', (event, commandLine, workingDirectory, additionalData) => {
    console.log(additionalData, commandLine)
    //试图运行第二个实例，将第一个实例窗口聚焦
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
})
app.on('window-all-closed', () => {
  app.quit()
})

function createWindow() {
  // Create the browser window.
  mainWindow = new BrowserWindow({
    width: 1150,
    minWidth: 900,
    height: 800,
    minHeight: 600,
    autoHideMenuBar: true,
    frame: false,
    icon: join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: false,
      // webSecurity: false,
    }
  })
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
  if (is.dev) {
    mainWindow.webContents.openDevTools()
  }
  // 使用 session API 设置 CORS 头
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    delete details.responseHeaders!['access-control-allow-origin']
    details.responseHeaders!['Access-Control-Allow-Origin'] = ['*']
    // console.log(details.responseHeaders);
    callback({
      responseHeaders: details.responseHeaders
    })
  })

  lyricWindow = new BrowserWindow({
    width: 1000,
    height: 160,
    autoHideMenuBar: true,
    icon: join(__dirname, '../../resources/icon.png'),
    titleBarStyle: 'hidden',
    alwaysOnTop: true,
    transparent: true,
    webPreferences: {
      preload: join(__dirname, '../preload/lyric.mjs'),
      sandbox: false,
    }
  })
  lyricWindow.setAlwaysOnTop(true, 'screen-saver')
  // 先隐藏 然后通过主窗口控制显示状态
  lyricWindow.hide();
  //开始读取配置
  console.log(store.get('lyricWindow'));
  // 设置窗口大小
  let temp: any = store.get('lyricWindow.size', [1000, 160])
  if (temp[0] >= primaryDisplay.workAreaSize.width || temp[1] > primaryDisplay.workAreaSize.height - 100) {
    temp = [1000, 160]
  }
  lyricWindow.setSize(temp[0], temp[1])
  // 设置位置
  temp = store.get('lyricWindow.position', [0, primaryDisplay.workAreaSize.height - 160])
  if (temp[0] < 0 || temp[0] > primaryDisplay.workAreaSize.width - 50 || temp[1] < 0 || temp[1] > primaryDisplay.workAreaSize.height - 50) {
    temp = [0, primaryDisplay.workAreaSize.height - 160]
  }
  lyricWindow.setPosition(temp[0], temp[1])
  //设置锁定
  temp = store.get('lyricWindow.locked', false)
  lockLyricWindow(temp)

  //加载页面
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    lyricWindow.loadURL(process.env['ELECTRON_RENDERER_URL'] + '/desktopLyric.html')
  } else {
    lyricWindow.loadFile(join(__dirname, '../renderer/desktopLyric.html'))
  }

  lyricWindow.setSkipTaskbar(true)


  // 窗口事件
  // 歌词窗口 保存位置
  lyricWindow.on('moved', () => {
    store.set('lyricWindow.position', lyricWindow.getPosition())
  })
  // 歌词窗口 保存大小
  lyricWindow.on('resized', () => {
    store.set('lyricWindow.size', lyricWindow.getSize())
  })
  mainWindow.on('close', (e) => {
    if (lyricWindow) {
      lyricWindow.close()
    }
  })
}
