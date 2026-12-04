import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, safeStorage, session, shell, Tray, webFrameMain } from 'electron'
import { computeFileSha1, evaluateRemoteResourceUpdate, fileLinksFromHtml, probeMoodleResource, resolveMoodleDownloads, saveMoodleDownload, scanStorageDirectory } from './downloads.mjs'
import { AuthCoordinator, AUTH_TIMING, SERVICE_URLS, inspectAuthPage, serviceForUrl } from './auth-flow.mjs'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir as mkdirAsync, rename as renameAsync, writeFile as writeFileAsync } from 'node:fs/promises'
import http from 'node:http'
import crypto from 'node:crypto'
import { dirname, extname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
if (process.env.MYHKU_ELECTRON_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', process.env.MYHKU_ELECTRON_DEBUG_PORT)
// Electron can read assets from app.asar, but a child Node process cannot
// execute a script whose path is inside the archive. electron-builder
// unpacks the bridge directory and the packaged app points at that real path.
const root = app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked') : join(here, '..')
const bridgeFile = join(root, 'bridge', 'server.mjs')
const preloadFile = join(here, 'preload.cjs')
const sourceRoot = app.isPackaged ? join(process.resourcesPath, 'app.asar') : root
const connectorFile = join(sourceRoot, 'extension', 'content.js')
const dashboardFile = join(sourceRoot, 'dist', 'index.html')
const legalVersion = JSON.parse(readFileSync(join(sourceRoot, 'dist', 'legal', 'agreements.json'), 'utf8')).version
let servicesStarted = false
function hasLegalConsent() {
  try { return JSON.parse(readFileSync(join(app.getPath('userData'), 'myhku-legal-consent.json'), 'utf8')).version === legalVersion }
  catch { return false }
}
function startConsentedServices() {
  if (servicesStarted || !hasLegalConsent()) return
  startBridge()
  servicesStarted = true
  if (readAccount() || forceOpenLoginOnStartup) beginLogin(forceOpenLoginOnStartup)
}
const bridgePort = process.env.MYHKU_BRIDGE_PORT || '17321'
const uiPort = process.env.MYHKU_UI_PORT || '17322'
const devUrl = process.env.MYHKU_DEV_SERVER_URL
const forceOpenLoginOnStartup = process.env.MYHKU_OPEN_LOGIN_ON_STARTUP === '1'
const allowedHosts = new Set([
  'moodle.hku.hk', 'studentportal.hku.hk', 'hkuportal.hku.hk', 'sis-main.hku.hk', 'sweb.hku.hk', 'intraweb.hku.hk', 'adfs.connect.hku.hk',
  // Official Microsoft identity hosts used by HKU Entra redirects.
  'login.microsoftonline.com', 'login.microsoft.com', 'login.windows.net',
  'login.live.com', 'account.live.com', 'account.microsoft.com',
])
let bridgeProcess
let uiServer
let activeUiPort = Number(uiPort) || 17322
let dashboard
const authWindows = new Set()
const sessionDownloadedPaths = new Set()
const downloadedIndexByUrl = new Map()
const downloadedMetaByUrl = new Map()
let downloadedIndexLoaded = false
const downloadedIndexFile = () => join(app.getPath('userData'), 'myhku-cache-downloads.json')
const downloadedMetaFile = () => join(app.getPath('userData'), 'myhku-cache-downloads-meta.json')

function ensureDownloadedIndexLoaded() {
  if (downloadedIndexLoaded) return
  downloadedIndexLoaded = true
  try {
    const raw = JSON.parse(readFileSync(downloadedIndexFile(), 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [url, list] of Object.entries(raw)) {
        if (!Array.isArray(list)) continue
        const valid = list.filter(p => typeof p === 'string' && p.length > 0 && existsSync(p))
        if (valid.length) {
          downloadedIndexByUrl.set(url, valid)
          for (const p of valid) sessionDownloadedPaths.add(p)
        }
      }
    }
  } catch {
    /* no persisted download index yet */
  }
  try {
    const rawMeta = JSON.parse(readFileSync(downloadedMetaFile(), 'utf8'))
    if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
      for (const [url, meta] of Object.entries(rawMeta)) {
        if (!meta || typeof meta !== 'object') continue
        const paths = Array.isArray(meta.paths) ? meta.paths.filter(p => typeof p === 'string' && p.length > 0 && existsSync(p)) : []
        downloadedMetaByUrl.set(url, { ...meta, paths })
        for (const p of paths) sessionDownloadedPaths.add(p)
      }
    }
  } catch {
    /* no persisted download meta yet */
  }
}

let persistDownloadsTimer = null
let downloadedIndexDirty = false
let persistDownloadsGeneration = 0

function flushDownloadedIndexSync() {
  if (persistDownloadsTimer) {
    clearTimeout(persistDownloadsTimer)
    persistDownloadsTimer = null
  }
  if (!downloadedIndexDirty) return
  downloadedIndexDirty = false
  try {
    mkdirSync(app.getPath('userData'), { recursive: true })
    const out = Object.fromEntries(downloadedIndexByUrl.entries())
    const temp = `${downloadedIndexFile()}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(out), { mode: 0o600 })
    renameSync(temp, downloadedIndexFile())
    const metaOut = Object.fromEntries(downloadedMetaByUrl.entries())
    const metaTemp = `${downloadedMetaFile()}.${process.pid}.tmp`
    writeFileSync(metaTemp, JSON.stringify(metaOut), { mode: 0o600 })
    renameSync(metaTemp, downloadedMetaFile())
  } catch {
    /* non-fatal cache write */
  }
}

function persistDownloadedIndex() {
  downloadedIndexDirty = true
  if (persistDownloadsTimer) return
  const gen = persistDownloadsGeneration
  persistDownloadsTimer = setTimeout(async () => {
    persistDownloadsTimer = null
    if (!downloadedIndexDirty || gen !== persistDownloadsGeneration) return
    downloadedIndexDirty = false
    try {
      await mkdirAsync(app.getPath('userData'), { recursive: true })
      const stamp = `${process.pid}.${Date.now()}`
      const outJson = JSON.stringify(Object.fromEntries(downloadedIndexByUrl.entries()))
      const metaJson = JSON.stringify(Object.fromEntries(downloadedMetaByUrl.entries()))
      if (gen !== persistDownloadsGeneration) return
      const temp = `${downloadedIndexFile()}.${stamp}.tmp`
      await writeFileAsync(temp, outJson, { mode: 0o600 })
      await renameAsync(temp, downloadedIndexFile())
      const metaTemp = `${downloadedMetaFile()}.${stamp}.tmp`
      await writeFileAsync(metaTemp, metaJson, { mode: 0o600 })
      await renameAsync(metaTemp, downloadedMetaFile())
    } catch {
      /* non-fatal cache write */
    }
  }, 600)
}
let tray = null
let desktopPrefsCache
const traySummary = { nextClass: '', nextDdl: '' }
const desktopPrefsFile = () => join(app.getPath('userData'), 'myhku-cache-prefs.json')

function normalizeOrganizeMode(value) {
  return ['bglis', 'course', 'flat'].includes(value) ? value : 'bglis'
}

function readDesktopPrefs() {
  if (desktopPrefsCache !== undefined) return desktopPrefsCache
  try {
    const raw = JSON.parse(readFileSync(desktopPrefsFile(), 'utf8'))
    desktopPrefsCache = {
      minimizeToTray: Boolean(raw?.minimizeToTray),
      storageDir: typeof raw?.storageDir === 'string' ? raw.storageDir.trim().slice(0, 512) : '',
      organizeMode: normalizeOrganizeMode(raw?.organizeMode),
    }
  } catch {
    desktopPrefsCache = { minimizeToTray: false, storageDir: '', organizeMode: 'bglis' }
  }
  return desktopPrefsCache
}

function saveDesktopPrefs(next) {
  const current = readDesktopPrefs()
  const prefs = {
    minimizeToTray: next?.minimizeToTray !== undefined ? Boolean(next.minimizeToTray) : current.minimizeToTray,
    storageDir: typeof next?.storageDir === 'string' ? next.storageDir.trim().slice(0, 512) : current.storageDir,
    organizeMode: next?.organizeMode !== undefined ? normalizeOrganizeMode(next.organizeMode) : current.organizeMode,
  }
  desktopPrefsCache = prefs
  try {
    mkdirSync(app.getPath('userData'), { recursive: true })
    const temp = `${desktopPrefsFile()}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(prefs), { mode: 0o600 })
    renameSync(temp, desktopPrefsFile())
  } catch {
    /* ignore non-fatal preference write */
  }
  refreshTrayMenu()
  return prefs
}

function revealDashboardWindow() {
  if (!dashboard || dashboard.isDestroyed()) createDashboard()
  if (dashboard.isMinimized()) dashboard.restore()
  dashboard.show()
  dashboard.focus()
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed?.()) return
  const prefs = readDesktopPrefs()
  const classLine = traySummary.nextClass || '下一节课：暂无近期课程'
  const ddlLine = traySummary.nextDdl || '近期截止：暂无待办事项'
  tray.setToolTip(`MyHKU · ${classLine}`)
  const menu = Menu.buildFromTemplate([
    { label: 'MyHKU 学习助手', enabled: false },
    { label: classLine.slice(0, 90), enabled: false },
    { label: ddlLine.slice(0, 90), enabled: false },
    { type: 'separator' },
    { label: '打开 / 显示主窗口', click: () => revealDashboardWindow() },
    {
      label: '立即同步 HKU 数据',
      click: () => {
        if (hasLegalConsent() && readAccount()) {
          for (const site of Object.keys(SERVICE_URLS)) auth.request(site, { refresh: true })
        }
        revealDashboardWindow()
      },
    },
    {
      label: '关闭窗口时最小化到托盘',
      type: 'checkbox',
      checked: prefs.minimizeToTray,
      click: item => {
        saveDesktopPrefs({ minimizeToTray: item.checked })
      },
    },
    { type: 'separator' },
    {
      label: '退出 MyHKU',
      click: () => {
        quitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)
}

function setupTray() {
  if (tray || process.env.MYHKU_DISABLE_TRAY === '1' || String(devUrl || '').startsWith('data:')) return
  try {
    const iconPath = join(sourceRoot, 'dist', 'brand', 'icon-512.png')
    if (!existsSync(iconPath)) return
    const img = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    if (img.isEmpty()) return
    tray = new Tray(img)
    tray.on('click', () => revealDashboardWindow())
    refreshTrayMenu()
  } catch {
    tray = null
  }
}

const windowFlows = new WeakMap()
const auth = new AuthCoordinator(startServiceLogin, publishAuthStatus)
let quitting = false
let accountCache
let changingAccount = false
const accountFile = () => join(app.getPath('userData'), 'myhku-account.enc')

function readAccount() {
  if (accountCache !== undefined) return accountCache
  accountCache = null
  try {
    if (!safeStorage.isEncryptionAvailable()) return accountCache
    const raw = JSON.parse(readFileSync(accountFile(), 'utf8'))
    const value = JSON.parse(safeStorage.decryptString(Buffer.from(raw.data, 'base64')))
    if (value?.version !== 1 || typeof value.email !== 'string' || typeof value.password !== 'string') return accountCache
    accountCache = { localUsername: typeof value.localUsername === 'string' ? value.localUsername : '', email: value.email, password: value.password }
  } catch { accountCache = null }
  return accountCache
}

function saveAccount(value) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法保存账号')
  const account = { localUsername: String(value.localUsername || '').trim().slice(0, 120), email: String(value.email || '').trim().slice(0, 240), password: String(value.password || '') }
  if (!account.localUsername || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account.email) || !account.password) throw new Error('请填写本地用户名、HKU 邮箱和密码')
  mkdirSync(app.getPath('userData'), { recursive: true })
  const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, ...account }))
  const temp = `${accountFile()}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify({ version: 1, data: encrypted.toString('base64') }), { mode: 0o600 })
  // Rename is atomic on the same filesystem and avoids a partially written secret.
  renameSync(temp, accountFile())
  accountCache = account
  return { localUsername: account.localUsername, email: account.email }
}

function clearAccount() {
  accountCache = null
  try { unlinkSync(accountFile()) } catch { /* already removed */ }
}

async function resetAccountSessions() {
  // Destroy old documents before clearing cookies: a late callback must not
  // recreate the signed-out account's session or update a replacement record.
  auth.reset()
  persistDownloadsGeneration += 1
  downloadedIndexDirty = false
  if (persistDownloadsTimer) { clearTimeout(persistDownloadsTimer); persistDownloadsTimer = null }
  cachedStorageScan = null
  verifiedExistsCache.clear()
  sessionDownloadedPaths.clear()
  downloadedIndexByUrl.clear()
  downloadedMetaByUrl.clear()
  downloadedIndexLoaded = true
  traySummary.nextClass = ''
  traySummary.nextDdl = ''
  refreshTrayMenu()
  for (const win of authWindows) if (!win.isDestroyed()) win.destroy()
  const official = (await import('electron')).session.fromPartition('persist:myhku-hku')
  await official.clearStorageData()
  await official.clearAuthCache()
  for (const name of ['myhku-cache.enc.json', 'myhku-cache.key', 'myhku-cache-downloads.json', 'myhku-cache-downloads-meta.json']) {
    try { unlinkSync(join(app.getPath('userData'), name)) } catch { /* already absent */ }
  }
  if (servicesStarted) {
    await fetch(`http://127.0.0.1:${bridgePort}/api/reset`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
    }).catch(() => { /* bridge may still be starting */ })
  }
}

function notifyAuthStatus(payload) {
  if (!dashboard || dashboard.isDestroyed()) return
  try { dashboard.webContents.send('myhku-auth-status', payload) } catch { /* dashboard may be closing */ }
}

function publishAuthStatus() {
  notifyAuthStatus(authStatus())
}

function authStatus() {
  const sessions = auth.snapshot()
  const values = Object.values(sessions)
  const manual = values.find(item => ['needs_2fa', 'manual_required'].includes(item.state))
  const pending = values.some(item => ['checking', 'queued'].includes(item.state))
  const state = manual?.state || (pending ? 'checking' : values.every(item => item.state === 'connected') ? 'connected' : 'ready')
  return { state, configured: Boolean(readAccount()), detail: manual?.detail || (pending ? '正在自动恢复 HKU 连接…' : ''), sessions }
}

function isAllowedUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && allowedHosts.has(url.hostname.toLowerCase())
  } catch { return false }
}

function authTrace(event, value, detail = '') {
  try {
    const url = new URL(value)
    const safe = `${url.origin}${url.pathname}`
    const file = join(app.getPath('userData'), 'auth-navigation.log')
    appendFileSync(file, `${new Date().toISOString()} ${event} ${safe}${detail ? ` ${detail}` : ''}\n`, { mode: 0o600 })
  } catch { /* diagnostics must never affect login */ }
}

function startBridge() {
  if (!existsSync(bridgeFile)) throw new Error(`Missing bridge: ${bridgeFile}`)
  const cacheFile = join(app.getPath('userData'), 'myhku-cache.enc.json')
  const keyFile = join(app.getPath('userData'), 'myhku-cache.key')
  let cacheKey
  try {
    mkdirSync(app.getPath('userData'), { recursive: true })
    if (safeStorage.isEncryptionAvailable()) {
      let encryptedKey
      if (existsSync(keyFile)) encryptedKey = readFileSync(keyFile)
      else {
        encryptedKey = safeStorage.encryptString(crypto.randomBytes(32).toString('base64'))
        writeFileSync(keyFile, encryptedKey, { mode: 0o600 })
      }
      cacheKey = Buffer.from(safeStorage.decryptString(encryptedKey), 'base64')
      if (cacheKey.length !== 32) cacheKey = undefined
    }
  } catch { cacheKey = undefined }
  // The bridge stores normalized, non-secret data only. It is a child process
  // bound to loopback and is terminated with the desktop app. If Electron's
  // OS-backed safeStorage is available, the normalized cache is encrypted by
  // the bridge with a key protected by Windows DPAPI/macOS Keychain.
  bridgeProcess = spawn(process.execPath, [bridgeFile], {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MYHKU_BRIDGE_PORT: bridgePort, MYHKU_BRIDGE_CACHE_FILE: cacheFile, ...(cacheKey ? { MYHKU_BRIDGE_CACHE_KEY: cacheKey.toString('base64') } : {}) },
    stdio: 'ignore',
    windowsHide: true,
  })
  bridgeProcess.once('error', error => dialog.showErrorBox('MyHKU bridge', error.message))
}

function connectorScript({ coursesOnly = false } = {}) {
  const source = readFileSync(connectorFile, 'utf8').trim().replace(/;$/, '')
  // The extension script self-selects the current HKU host and only reads
  // rendered DOM fields. Suppress browser-side loopback POST in Electron and
  // forward the resolved normalized payload from the Node main process so
  // multi-course payloads (>64 KiB) never hit Chromium fetch keepalive/CSP/LNA limits.
  return `(async () => {
    const prevSkip = globalThis.__MYHKU_SKIP_POST__;
    const prevCoursesOnly = globalThis.__MYHKU_COURSES_ONLY__;
    globalThis.__MYHKU_SKIP_POST__ = true;
    globalThis.__MYHKU_COURSES_ONLY__ = ${coursesOnly ? 'true' : 'false'};
    try {
      const result = await (\n${source}\n);
      return result;
    } finally {
      if (prevSkip === undefined) delete globalThis.__MYHKU_SKIP_POST__;
      else globalThis.__MYHKU_SKIP_POST__ = prevSkip;
      if (prevCoursesOnly === undefined) delete globalThis.__MYHKU_COURSES_ONLY__;
      else globalThis.__MYHKU_COURSES_ONLY__ = prevCoursesOnly;
    }
  })()\n//# sourceURL=myhku-hku-connector.js`
}

function notifyDashboard() {
  if (!dashboard || dashboard.isDestroyed()) return
  dashboard.webContents.send('myhku-hku-updated', { at: new Date().toISOString() })
}

async function postBridgeIngest(site, payload) {
  if (!site || !payload || typeof payload !== 'object') return false
  const body = JSON.stringify(payload)
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${bridgePort}/api/ingest/${site}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(15_000),
      })
      return response.ok
    } catch {
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 150))
    }
  }
  return false
}

const activeFramePublishes = new WeakMap()

async function publishPage(frame) {
  if (!frame) return
  const existing = activeFramePublishes.get(frame)
  if (existing) {
    existing.rerun = true
    return existing.promise
  }
  const state = { rerun: false, promise: null }
  const runOnce = async () => {
    const site = serviceForUrl(frame.url)
    if (!site) return
    if (site === 'moodle') {
      try {
        const quick = await frame.executeJavaScript(connectorScript({ coursesOnly: true }), true)
        if (quick && typeof quick === 'object' && await postBridgeIngest(site, quick)) {
          notifyDashboard()
        }
      } catch { /* fall through to full crawl */ }
    }
    const payload = await frame.executeJavaScript(connectorScript({ coursesOnly: false }), true)
    if (payload && typeof payload === 'object' && await postBridgeIngest(site, payload)) {
      notifyDashboard()
    }
  }
  state.promise = (async () => {
    try {
      do {
        state.rerun = false
        try {
          await runOnce()
        } catch { /* navigation can destroy the old document; rerun if queued */ }
      } while (state.rerun)
    } finally {
      activeFramePublishes.delete(frame)
    }
  })()
  activeFramePublishes.set(frame, state)
  return state.promise
}

async function inspectFrame(frame, code) {
  let timer
  try {
    return await Promise.race([
      frame.executeJavaScript(code, true),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Auth inspection timed out')), AUTH_TIMING.inspect) }),
    ])
  } finally { clearTimeout(timer) }
}

function serviceFrames(win, site) {
  const frames = [...win.webContents.mainFrame.frames]
  const matching = []
  for (const frame of frames) {
    try {
      frames.push(...frame.frames)
      if (isAllowedUrl(frame.url) && serviceForUrl(frame.url) === site) matching.push(frame)
    } catch { /* detached frame */ }
  }
  return matching
}

function attachConnector(win, record) {
  let generation = 0
  let documentReady = false
  let startedAt = Date.now()
  let busy = null
  let proof = null
  let published = false
  let publishedFinal = false
  let resumedService = false
  let allowCredentials = true
  let lastInspection = ''
  let confirmationTimer
  const attempts = new Map()
  const currentRecord = () => !win.isDestroyed() && (!record || auth.records.get(record.site) === record)
  const invalidate = () => {
    generation++
    busy = null
    proof = null
    published = false
    publishedFinal = false
    clearTimeout(confirmationTimer)
  }
  const requireManual = (state, detail) => {
    if (state === 'manual_required') allowCredentials = false
    if (record.state === state && record.detail === detail) return
    auth.update(record.site, state, detail)
    if (!win.isVisible()) win.show()
  }
  const check = async () => {
    if (!currentRecord()) return
    // A hung document or renderer cannot monopolize the SSO queue.
    if (record && auth.active === record.site && record.state === 'checking' && Date.now() - startedAt >= AUTH_TIMING.timeout) {
      requireManual('manual_required', '登录页面长时间未完成，请查看官方窗口提示；其他服务将继续连接')
    }
    if (busy || !documentReady || record?.state === 'queued') return
    const token = busy = {}
    const version = generation
    const valid = () => currentRecord() && version === generation && busy === token
    try {
      const current = win.webContents.getURL()
      if (!isAllowedUrl(current)) return
      const account = record && allowCredentials && !serviceForUrl(current) ? readAccount() : null
      // Read-only inspection needs only an account hint. Send the password
      // solely when this record owns the automatic action queue.
      const hint = account ? { email: account.email } : null
      const script = `(${inspectAuthPage.toString()})`
      const target = JSON.stringify(record?.site || null)
      const mainFrame = win.webContents.mainFrame
      const primary = inspectFrame(mainFrame, `${script}(${JSON.stringify(hint)}, false, ${target})`)
      let result
      if (record && serviceForUrl(current) === record.site) {
        const children = serviceFrames(win, record.site)
        if (children.length) {
          // Start child checks together. A slow sibling must not hide a
          // usable PeopleSoft frame, but a top-level login form wins over
          // leftover content in an embedded frame.
          const evidence = Promise.any(children.map(async frame => {
            const child = await inspectFrame(frame, `${script}(null, false)`)
            if (child.state !== 'authenticated') throw new Error('No session evidence')
            return child
          }))
          const childResult = evidence.catch(() => null)
          const top = await primary.catch(() => ({ state: 'waiting' }))
          result = top.state === 'waiting' ? (await childResult) || top : top
        } else result = await primary
      } else result = await primary
      if (!valid()) return
      const inspection = `${record?.site || 'browse'} ${result.state} ${result.action || ''}`.trim()
      if (inspection !== lastInspection) {
        lastInspection = inspection
        authTrace('auth-inspection', current, inspection)
      }
      const ownService = result.state === 'authenticated' && (!record || serviceForUrl(current) === record.site)
      if (ownService) {
        if (!proof || proof.url !== current) proof = { url: current, at: Date.now() }
        const remaining = AUTH_TIMING.settle - (Date.now() - proof.at)
        if (remaining > 0) {
          clearTimeout(confirmationTimer)
          confirmationTimer = setTimeout(check, remaining)
          return
        }
        if (record && record.state !== 'connected') {
          record.signedOut = false
          auth.update(record.site, 'connected', '已验证官方登录会话')
          if (!record.browse && win.isVisible()) win.hide()
        }
        if (!win.isVisible() && !win.webContents.isLoading()) {
          try { win.webContents.setBackgroundThrottling(true) } catch { /* ignore */ }
        }
        // Use the student's official MyWeekly timetable after Portal/SIS SSO.
        // PeopleSoft's weekly view can contain a different set of meetings.
        if (record?.site === 'sis' && !record.browse && new URL(current).hostname === 'sis-main.hku.hk') {
          await win.loadURL(SERVICE_URLS.sis)
          return
        }
        const finishedLoading = !win.webContents.isLoading()
        if (!published || (finishedLoading && !publishedFinal)) {
          published = true
          if (finishedLoading) publishedFinal = true
          void publishPage(mainFrame)
          const activeSite = record?.site || serviceForUrl(current)
          if (activeSite && activeSite !== 'moodle') {
            for (const frame of serviceFrames(win, activeSite)) void publishPage(frame)
          }
        }
        // SIS login is already complete. Opening its timetable must never
        // keep Moodle waiting or turn a connected session back into checking.
        if (result.action === 'sis-timetable' && !record?.browse && (attempts.get(result.action) || 0) < 2) {
          attempts.set(result.action, (attempts.get(result.action) || 0) + 1)
          await inspectFrame(mainFrame, `${script}(null, true, ${target})`)
        }
        return
      }
      proof = null
      if (!record) return
      if (result.state === 'signed_out') {
        allowCredentials = false
        record.signedOut = true
        auth.update(record.site, 'disconnected', result.detail)
        return
      }
      // An explicit logout must not immediately refill the saved password
      // on the destination login page. Only a new connection request resumes.
      if (record.signedOut) return
      const serviceNavigation = ['portal', 'sis-portal', 'sis-entry', 'moodle-cas', 'stay-signed-in'].includes(result.action)
      const resumeService = result.state === 'sso_authenticated' || result.state === 'authenticated'
      const actionable = result.state === 'automatic' && (allowCredentials || serviceNavigation)
      if (record.state === 'connected') {
        // Empty/loading pages are not proof of expiry. Keep a verified
        // session through ordinary navigation; reauthenticate on a challenge.
        if (!['automatic', 'manual_required', 'needs_2fa', 'sso_authenticated'].includes(result.state)) return
        record.revalidate = true
        auth.request(record.site, { refresh: true })
        return
      }
      if (record.state === 'error' && !resumeService && !(actionable && serviceNavigation)) return
      if ((actionable || resumeService) && auth.active !== record.site) {
        auth.request(record.site, { resume: true })
        return
      }
      if (resumeService) {
        if (!resumedService) {
          resumedService = true
          win.loadURL(record.site === 'sis' ? SERVICE_URLS.portal : SERVICE_URLS[record.site]).catch(() => {})
        } else if (Date.now() - startedAt >= AUTH_TIMING.manual) {
          requireManual('manual_required', '身份验证已完成，目标服务尚未返回，请查看官方窗口')
        }
        return
      }
      if (actionable && auth.active === record.site) {
        const count = attempts.get(result.action) || 0
        if (count >= 2) {
          requireManual('manual_required', '官方登录反复返回同一步，请查看窗口提示后继续')
          return
        }
        attempts.set(result.action, count + 1)
        const credentials = account ? { email: account.email, password: account.password } : null
        result = await inspectFrame(mainFrame, `${script}(${JSON.stringify(credentials)}, true, ${target})`)
        if (!valid()) return
      }
      if (result.state === 'needs_2fa' || (result.state === 'manual_required' &&
        (result.immediate || Date.now() - startedAt >= AUTH_TIMING.manual))) {
        requireManual(result.state, result.detail)
      }
    } catch {
      if (!valid()) return
      proof = null
      authTrace('auth-inspection-interrupted', win.webContents.getURL(), record?.site || 'browse')
    } finally {
      if (busy === token) busy = null
    }
  }
  win.webContents.on('did-start-navigation', (_event, url, inPlace, mainFrame) => {
    if (!mainFrame) return
    invalidate()
    if (!inPlace) documentReady = false
    if (record && currentRecord() && isAllowedUrl(url)) {
      const target = new URL(url)
      if (/(?:\/logout(?:\/|\.|$)|\/signout(?:\/|\.|$)|\/Account\/Login\/LogOff(?:\/|$)|\/PortalLogout$|\.PortalLogout$)/i.test(target.pathname) || target.searchParams.get('cmd')?.toLowerCase() === 'logout') {
        allowCredentials = false
        record.signedOut = true
        auth.update(record.site, 'disconnected', '已退出官方登录，请重新连接')
      }
    }
  })
  win.webContents.on('did-navigate', () => { documentReady = true; void check() })
  win.webContents.on('dom-ready', () => { documentReady = true; void check() })
  win.webContents.on('did-navigate-in-page', () => { void check() })
  win.webContents.on('did-finish-load', () => { documentReady = true; void check() })
  win.webContents.on('did-stop-loading', () => { documentReady = true; void check() })
  win.webContents.on('did-frame-finish-load', (_event, mainFrame, processId, routingId) => {
    void check()
    if (mainFrame || !currentRecord() || record?.state !== 'connected') return
    const frame = webFrameMain.fromId(processId, routingId)
    if (frame && isAllowedUrl(frame.url) && serviceForUrl(frame.url) === record.site) void publishPage(frame)
  })
  let lastIdlePollAt = 0
  const timer = setInterval(() => {
    const isIdleConnected =
      record?.state === 'connected' &&
      !win.isDestroyed() &&
      !win.isVisible() &&
      !win.webContents.isLoading() &&
      auth.active !== record.site &&
      !record.revalidate
    if (isIdleConnected) {
      const now = Date.now()
      if (now - lastIdlePollAt < Math.max(AUTH_TIMING.poll * 4, 2000)) return
      lastIdlePollAt = now
    }
    void check()
  }, AUTH_TIMING.poll)
  win.on('show', () => {
    try { win.webContents.setBackgroundThrottling(false) } catch { /* ignore */ }
  })
  windowFlows.set(win, {
    restart({ resume = false } = {}) {
      invalidate()
      startedAt = Date.now()
      try { win.webContents.setBackgroundThrottling(false) } catch { /* ignore */ }
      if (!resume) { resumedService = false; allowCredentials = true; attempts.clear() }
      // Do not inspect synchronously: startServiceLogin may still navigate.
      queueMicrotask(check)
    },
  })
  win.once('closed', () => { clearInterval(timer); clearTimeout(confirmationTimer) })
}

function startServiceLogin(record) {
  record.signedOut = false
  let win = record.window
  if (!win || win.isDestroyed()) {
    // The SIS deep link displays a blocking JavaScript dialog when its
    // session has expired. Always establish it through the Portal entry.
    win = createAuthWindow(record.site === 'sis' ? SERVICE_URLS.portal : SERVICE_URLS[record.site], false, record)
    record.window = win
  } else {
    windowFlows.get(win)?.restart({ resume: record.resume })
    if (!record.revalidate && !record.resume) {
      const current = win.webContents.getURL()
      const url = record.site === 'sis' ? SERVICE_URLS.portal : record.refresh && serviceForUrl(current) === record.site ? current : SERVICE_URLS[record.site]
      win.loadURL(url).catch(() => {})
    }
  }
  if (record.openWhenStarted) { record.openWhenStarted = false; win.show() }
  record.revalidate = false
  record.resume = false
  record.refresh = false
}

const downloadSessions = new WeakSet()
function attachDownloadHandler(win) {
  if (downloadSessions.has(win.webContents.session)) return
  downloadSessions.add(win.webContents.session)
  win.webContents.session.on('will-download', (_event, item) => {
    // Downloads are user initiated by clicking a Moodle resource. Electron
    // keeps the authenticated session for the request and writes only the
    // chosen file to the normal Downloads directory.
    item.setSaveDialogOptions({ defaultPath: join(app.getPath('downloads'), item.getFilename()) })
  })
}

function createAuthWindow(url, show = true, record = null) {
  if (!isAllowedUrl(url)) return null
  const win = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 720,
    minHeight: 560,
    show,
    title: 'MyHKU · HKU 登录',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      partition: 'persist:myhku-hku',
    },
  })
  authWindows.add(win)
  win.on('close', event => {
    if (!quitting && record && auth.records.get(record.site) === record) {
      event.preventDefault()
      record.browse = false
      win.hide()
    }
  })
  win.once('closed', () => {
    authWindows.delete(win)
    if (!quitting && record && auth.records.get(record.site) === record) {
      record.window = null
      auth.update(record.site, 'disconnected', '官方窗口已关闭，连接检查已停止')
    }
  })
  win.webContents.setWindowOpenHandler(({ url: childUrl, referrer, postBody }) => {
    if (isAllowedUrl(childUrl)) {
      // Keep the same flow identity and persistent partition through popups.
      // SIS validates that its entry was opened from Portal. Preserve the
      // browser's referrer policy and any official form POST through popups.
      win.loadURL(childUrl, {
        httpReferrer: referrer,
        ...(postBody ? {
          postData: postBody.data,
          extraHeaders: `Content-Type: ${postBody.contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ''}`,
        } : {}),
      }).catch(() => {})
      return { action: 'deny' }
    }
    shell.openExternal(childUrl).catch(() => {})
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, nextUrl) => {
    if (!isAllowedUrl(nextUrl)) {
      authTrace('blocked-navigation', nextUrl)
      event.preventDefault()
    } else authTrace('will-navigate', nextUrl)
  })
  win.webContents.on('will-redirect', (event, nextUrl) => {
    if (!isAllowedUrl(nextUrl)) event.preventDefault()
  })
  win.webContents.on('did-navigate', (_event, nextUrl) => authTrace('did-navigate', nextUrl))
  win.webContents.on('did-finish-load', () => authTrace('did-finish-load', win.webContents.getURL()))
  win.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, mainFrame) => {
    authTrace('did-fail-load', validatedURL, String(errorCode))
    if (mainFrame && errorCode !== -3 && record && auth.records.get(record.site) === record) auth.update(record.site, 'error', '官方页面加载失败，请检查网络后重试')
  })
  win.webContents.on('render-process-gone', () => {
    if (record && auth.records.get(record.site) === record) auth.update(record.site, 'error', '官方页面已停止响应，请重试连接')
  })
  attachConnector(win, record)
  attachDownloadHandler(win)
  win.loadURL(url).catch(() => { /* did-fail-load reports real errors, excluding cancelled redirects */ })
  return win
}

function createDashboard() {
  dashboard = new BrowserWindow({
    icon: join(sourceRoot, 'dist', 'brand', 'icon-512.png'),
    width: 1440,
    height: 940,
    minWidth: 980,
    minHeight: 680,
    title: 'MyHKU',
    backgroundColor: '#f6f8fc',
    webPreferences: {
      preload: preloadFile,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  dashboard.on('close', event => {
    if (!quitting && readDesktopPrefs().minimizeToTray && tray) {
      event.preventDefault()
      dashboard.hide()
    }
  })
  dashboard.on('closed', () => {
    dashboard = null
    // Hidden authenticated windows must not leave a second app/bridge behind
    // when the user closes the Windows dashboard and launches MyHKU again.
    if (process.platform === 'win32' && !quitting && !(readDesktopPrefs().minimizeToTray && tray)) app.quit()
  })
  dashboard.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) {
      const site = serviceForUrl(url)
      const record = site && auth.request(site)
      if (record?.window && !record.window.isDestroyed()) {
        // A page opened to finish login should disappear on success. Keep
        // windows open only when the user is browsing a connected service.
        record.browse = record.state === 'connected'
        record.window.show()
        if (record.state === 'connected') record.window.loadURL(url).catch(() => {})
      } else if (record) record.openWhenStarted = true
      else if (!site) createAuthWindow(url)
      return { action: 'deny' }
    }
    shell.openExternal(url).catch(() => {})
    return { action: 'deny' }
  })
  attachDownloadHandler(dashboard)
  if (devUrl) dashboard.loadURL(devUrl)
  else dashboard.loadURL(`http://127.0.0.1:${activeUiPort}/`)
}

async function startDashboardServer() {
  if (devUrl) return
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' }
  const createHandler = (req, res) => {
    try {
      const rawPath = decodeURIComponent(new URL(req.url || '/', `http://127.0.0.1:${activeUiPort}`).pathname)
      const relative = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '')
      if (relative.split('/').includes('..')) { res.writeHead(400); res.end('Bad path'); return }
      const candidate = join(sourceRoot, 'dist', relative)
      const file = existsSync(candidate) && statSync(candidate).isFile() ? candidate : dashboardFile
      const extension = extname(file).toLowerCase()
      res.writeHead(200, { 'Content-Type': mime[extension] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      res.end(readFileSync(file))
    } catch {
      res.writeHead(404); res.end('Not found')
    }
  }
  const listenOn = port => new Promise((resolve, reject) => {
    const srv = http.createServer(createHandler)
    srv.once('error', reject)
    srv.listen(port, '127.0.0.1', () => {
      srv.removeListener('error', reject)
      resolve(srv)
    })
  })
  try {
    uiServer = await listenOn(Number(uiPort) || 17322)
  } catch (error) {
    if (error?.code !== 'EADDRINUSE') throw error
    uiServer = await listenOn(0)
  }
  const addr = uiServer.address()
  if (addr && typeof addr === 'object') activeUiPort = addr.port
}

function handleDashboard(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!dashboard || dashboard.isDestroyed() || event.sender !== dashboard.webContents ||
      event.senderFrame !== dashboard.webContents.mainFrame) throw new Error('仅仪表盘可以管理本地账户和登录')
    if (changingAccount) throw new Error('正在切换账户，请稍后重试')
    if (!['myhku-legal-status', 'myhku-accept-legal', 'myhku-decline-legal'].includes(channel) && !hasLegalConsent()) throw new Error('请先阅读并同意使用协议')
    return handler(event, ...args)
  })
}

handleDashboard('myhku-legal-status', () => ({ accepted: hasLegalConsent(), version: legalVersion }))
handleDashboard('myhku-accept-legal', (_event, version) => {
  if (version !== legalVersion) throw new Error('协议版本已变化，请重新阅读')
  const file = join(app.getPath('userData'), 'myhku-legal-consent.json')
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify({ version, acceptedAt: new Date().toISOString() }), { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
  startConsentedServices()
})
handleDashboard('myhku-decline-legal', () => app.quit())

handleDashboard('myhku-account-status', async () => {
  const account = readAccount()
  const status = authStatus()
  return account ? { configured: true, localUsername: account.localUsername, email: account.email, authState: status.state, detail: status.detail, sessions: status.sessions } : { configured: false }
})

handleDashboard('myhku-save-account', async (_event, value) => {
  changingAccount = true
  try {
    const previous = readAccount()
    const saved = saveAccount(value || {})
    if (!previous || previous.email.toLowerCase() !== saved.email.toLowerCase() || previous.password !== String(value?.password || '')) {
      await resetAccountSessions()
    }
    notifyAuthStatus({ ...authStatus(), state: 'ready', detail: '账户已安全保存，请开始首次登录' })
    return { configured: true, ...saved }
  } finally { changingAccount = false }
})

handleDashboard('myhku-begin-login', async (_event, show = true) => {
  beginLogin(Boolean(show))
  return true
})

handleDashboard('myhku-clear-account', async () => {
  changingAccount = true
  try {
    clearAccount()
    await resetAccountSessions()
    notifyAuthStatus({ ...authStatus(), state: 'signed_out' })
    return true
  } finally { changingAccount = false }
})

function beginLogin(show = true) {
  for (const site of Object.keys(SERVICE_URLS)) auth.request(site, { show })
}

handleDashboard('myhku-auth-sessions', () => auth.snapshot())
handleDashboard('myhku-login-site', (_event, site) => {
  auth.request(site, { show: true })
  return auth.snapshot()
})

handleDashboard('myhku-refresh-hku', () => {
  if (readAccount()) {
    for (const site of Object.keys(SERVICE_URLS)) auth.request(site, { refresh: true })
  } else {
    for (const [site, record] of auth.records.entries()) {
      if (record.state === 'connected') auth.request(site, { refresh: true })
    }
  }
  return authWindows.size
})

function getStorageConfigState() {
  const prefs = readDesktopPrefs()
  const defaultDir = join(app.getPath('downloads'), 'MyHKU')
  const effectiveDir = prefs.storageDir || defaultDir
  return {
    storageDir: prefs.storageDir,
    defaultDir,
    effectiveDir,
    organizeMode: prefs.organizeMode,
    isCustom: Boolean(prefs.storageDir),
  }
}

function isAllowedMaterialFile(targetPath) {
  const raw = String(targetPath || '').trim()
  if (!raw) return false
  const resolved = resolvePath(raw)
  if (sessionDownloadedPaths.has(resolved) || sessionDownloadedPaths.has(raw)) return true
  const cfg = getStorageConfigState()
  const root = resolvePath(cfg.effectiveDir)
  const rel = relative(root, resolved)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

const activeDownloadControllers = new Map()
let cachedStorageScan = null
const verifiedExistsCache = new Map()

function fastPathExists(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false
  const now = Date.now()
  const hit = verifiedExistsCache.get(targetPath)
  if (hit && now - hit.at < 8_000) return hit.ok
  const ok = existsSync(targetPath)
  if (verifiedExistsCache.size > 4000) verifiedExistsCache.clear()
  verifiedExistsCache.set(targetPath, { at: now, ok })
  return ok
}

function markPathCreated(targetPath) {
  if (!targetPath) return
  const now = Date.now()
  verifiedExistsCache.set(targetPath, { at: now, ok: true })
  verifiedExistsCache.set(resolvePath(targetPath), { at: now, ok: true })
  cachedStorageScan = null
}

// Electron 44 session.fetch(..., { redirect: 'manual' }) aborts 3xx redirects
// with 'Error: Redirect was cancelled'. Use net.request with manual redirect
// interception so per-hop host verification and streaming bodies both work.
function createAuthenticatedFetcher(targetSession, timeoutMs = 120_000, parentController = null) {
  return (targetUrl, reqOptions = {}) => new Promise((resolve, reject) => {
    const signal = parentController
      ? AbortSignal.any([parentController.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)
    if (signal.aborted) {
      const abortErr = new Error('已取消下载')
      abortErr.name = 'AbortError'
      abortErr.code = 'ABORT_ERR'
      reject(abortErr)
      return
    }
    const method = reqOptions?.method || 'GET'
    let req
    try {
      req = net.request({ url: targetUrl, method, session: targetSession, redirect: 'manual' })
    } catch (err) {
      reject(err)
      return
    }
    let settled = false
    let activeResp = null
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      try { req.abort() } catch { /* ignore */ }
      try { activeResp?.destroy?.() } catch { /* ignore */ }
      if (!settled) {
        settled = true
        cleanup()
        const abortErr = new Error(parentController?.signal.aborted ? '已取消下载' : '网络请求超时，请检查连接后重试')
        if (parentController?.signal.aborted) {
          abortErr.name = 'AbortError'
          abortErr.code = 'ABORT_ERR'
        }
        reject(abortErr)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const toHeaders = rawHeaders => {
      const headers = new Headers()
      for (const [k, v] of Object.entries(rawHeaders || {})) {
        if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === 'string') headers.append(k, item)
          }
        } else if (typeof v === 'string') {
          headers.set(k, v)
        }
      }
      return headers
    }

    req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return
      settled = true
      cleanup()
      const headers = toHeaders(responseHeaders)
      if (!headers.has('location') && redirectUrl) headers.set('location', redirectUrl)
      resolve({
        status: statusCode,
        ok: false,
        url: targetUrl,
        headers,
        body: { cancel: async () => {} },
        text: async () => '',
      })
      try { req.abort() } catch { /* ignore */ }
    })

    req.on('response', resp => {
      if (settled) {
        try { resp.destroy?.() } catch { /* ignore */ }
        return
      }
      settled = true
      activeResp = resp
      const status = resp.statusCode || 0
      const headers = toHeaders(resp.headers)
      let consumed = false
      const cancelBody = async () => {
        if (consumed) return
        consumed = true
        cleanup()
        try { resp.destroy?.() } catch { /* ignore */ }
      }
      resp.once('end', cleanup)
      resp.once('close', cleanup)
      resp.once('error', cleanup)
      resolve({
        status,
        ok: status >= 200 && status < 300,
        url: targetUrl,
        headers,
        nodeStream: resp,
        body: { cancel: cancelBody },
        text: async () => {
          if (consumed) return ''
          consumed = true
          try {
            const chunks = []
            let total = 0
            for await (const chunk of resp) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              total += buf.length
              if (total > 8 * 1024 * 1024) break
              chunks.push(buf)
            }
            return Buffer.concat(chunks).toString('utf8')
          } finally {
            cleanup()
          }
        },
      })
    })

    req.on('error', err => {
      if (settled) return
      settled = true
      cleanup()
      if (signal.aborted) {
        const abortErr = new Error(parentController?.signal.aborted ? '已取消下载' : '网络请求超时，请检查连接后重试')
        if (parentController?.signal.aborted) {
          abortErr.name = 'AbortError'
          abortErr.code = 'ABORT_ERR'
        }
        reject(abortErr)
        return
      }
      reject(err)
    })

    req.end()
  })
}

function canonicalMaterialUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl)
    u.searchParams.delete('forcedownload')
    u.searchParams.delete('redirect')
    u.hash = ''
    return u.toString()
  } catch {
    return String(rawUrl || '')
  }
}

function emitDownloadProgress(payload) {
  if (!dashboard || dashboard.isDestroyed()) return
  try { dashboard.webContents.send('myhku-download-progress', payload) } catch { /* dashboard closing */ }
}

async function waitForMoodleSessionReady(timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rec = auth.records.get('moodle')
    if (rec?.state === 'connected') return true
    if (rec?.state === 'needs_2fa' || rec?.state === 'manual_required' || rec?.state === 'error') return false
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return auth.records.get('moodle')?.state === 'connected'
}

async function performMoodleDownloadOnce(rawRequest, controller) {
  const isObjectReq = Boolean(rawRequest && typeof rawRequest === 'object')
  const taskId = isObjectReq && typeof rawRequest.taskId === 'string' ? rawRequest.taskId : ''
  const url = String(isObjectReq ? rawRequest.url : rawRequest || '')
  const cfg = getStorageConfigState()
  const legacyFlatCall = !isObjectReq && !cfg.isCustom
  const organizeMode = legacyFlatCall
    ? 'flat'
    : (isObjectReq && rawRequest.organizeMode ? normalizeOrganizeMode(rawRequest.organizeMode) : cfg.organizeMode)
  const directory = legacyFlatCall || (organizeMode === 'flat' && !cfg.isCustom)
    ? app.getPath('downloads')
    : cfg.effectiveDir
  const replaceExisting = Boolean(isObjectReq && rawRequest.replaceExisting)
  const safeTargetFile = replaceExisting && isObjectReq && rawRequest.targetFilePath && isAllowedMaterialFile(rawRequest.targetFilePath)
    ? resolvePath(rawRequest.targetFilePath)
    : undefined

  const authenticated = session.fromPartition('persist:myhku-hku')
  const fetchPage = createAuthenticatedFetcher(authenticated, 120_000, controller)
  if (taskId) {
    emitDownloadProgress({ taskId, url, phase: 'resolving', fileIndex: 0, fileCount: 0, transferredBytes: 0, targetDir: directory })
  }
  const urls = await resolveMoodleDownloads(url, fetchPage, fileLinksFromHtml)
  ensureDownloadedIndexLoaded()
  const paths = []
  const files = []
  let lastFailure = null
  let completedBytes = 0
  let lastEmitAt = 0
  let lastEmitBytes = -1
  let lastEmitFileIdx = -1
  for (let idx = 0; idx < urls.length; idx++) {
    if (controller?.signal.aborted) {
      const abortErr = new Error('已取消下载')
      abortErr.code = 'ABORT_ERR'
      throw abortErr
    }
    try {
      const detail = await saveMoodleDownload(urls[idx], directory, fetchPage, {
        course: isObjectReq ? rawRequest.course : '',
        title: isObjectReq ? rawRequest.title : '',
        organizeMode,
        replaceExisting,
        targetFilePath: urls.length === 1 && idx === 0 ? safeTargetFile : undefined,
        returnDetailed: true,
        signal: controller?.signal,
        onProgress: info => {
          if (!taskId) return
          const now = Date.now()
          const isCompleteChunk = Boolean(info.totalBytes && info.writtenBytes >= info.totalBytes)
          const isNewFile = lastEmitFileIdx !== idx
          if (!isNewFile && !isCompleteChunk) {
            if (now - lastEmitAt < 250 || info.writtenBytes - lastEmitBytes < 32 * 1024) return
          }
          lastEmitAt = now
          lastEmitBytes = info.writtenBytes
          lastEmitFileIdx = idx
          emitDownloadProgress({
            taskId,
            url,
            phase: 'downloading',
            fileIndex: idx + 1,
            fileCount: urls.length,
            currentFilename: info.filename,
            transferredBytes: completedBytes + info.writtenBytes,
            totalBytes: urls.length === 1 ? info.totalBytes : undefined,
            targetDir: info.targetDir || directory,
          })
        },
      })
      completedBytes += detail.size || 0
      sessionDownloadedPaths.add(detail.path)
      sessionDownloadedPaths.add(resolvePath(detail.path))
      markPathCreated(detail.path)
      paths.push(detail.path)
      files.push(detail)
    } catch (fileErr) {
      if (controller?.signal.aborted || fileErr?.name === 'AbortError' || fileErr?.code === 'ABORT_ERR') {
        const abortErr = new Error('已取消下载')
        abortErr.code = 'ABORT_ERR'
        throw abortErr
      }
      lastFailure = fileErr
      if (urls.length === 1) throw fileErr
    }
  }
  if (!paths.length && lastFailure) throw lastFailure
  const signature = files.map(f => f.signature || '').join(';;')
  if (paths.length) {
    const canonicalKey = canonicalMaterialUrlKey(url)
    downloadedIndexByUrl.set(url, paths)
    if (canonicalKey && canonicalKey !== url) downloadedIndexByUrl.set(canonicalKey, paths)
    const first = files[0] || {}
    const metaRecord = {
      paths,
      signature,
      files: files.map(f => ({
        path: f.path,
        filename: f.filename,
        canonicalUrl: f.canonicalUrl,
        ...(f.etag ? { etag: f.etag } : {}),
        ...(f.cleanEtag ? { cleanEtag: f.cleanEtag } : {}),
        ...(f.lastModified ? { lastModified: f.lastModified } : {}),
        ...(f.size !== undefined ? { size: f.size } : {}),
        ...(f.sha1 ? { sha1: f.sha1 } : {}),
        ...(f.revision !== undefined ? { revision: f.revision } : {}),
      })),
      ...(first.etag ? { etag: first.etag } : {}),
      ...(first.lastModified ? { lastModified: first.lastModified } : {}),
      ...(first.size !== undefined ? { contentLength: first.size } : {}),
      ...(first.revision !== undefined ? { revision: first.revision } : {}),
      ...(first.filename ? { filename: first.filename } : {}),
      updatedAt: new Date().toISOString(),
    }
    downloadedMetaByUrl.set(url, metaRecord)
    if (canonicalKey && canonicalKey !== url) downloadedMetaByUrl.set(canonicalKey, metaRecord)
    persistDownloadedIndex()
  }
  if (taskId) {
    emitDownloadProgress({
      taskId,
      url,
      phase: 'completed',
      fileIndex: files.length,
      fileCount: urls.length,
      transferredBytes: completedBytes,
      totalBytes: completedBytes,
      targetDir: directory,
    })
  }
  return {
    count: paths.length,
    paths,
    directory,
    signature,
    totalBytes: completedBytes,
    files: files.map(f => ({ path: f.path, filename: f.filename, courseFolder: f.courseFolder, categoryFolder: f.categoryFolder, size: f.size })),
  }
}

async function performMoodleDownload(rawRequest) {
  const isObjectReq = Boolean(rawRequest && typeof rawRequest === 'object')
  const taskId = isObjectReq && typeof rawRequest.taskId === 'string' && rawRequest.taskId ? rawRequest.taskId : ''
  const url = String(isObjectReq ? rawRequest.url : rawRequest || '')
  const controller = new AbortController()
  if (taskId) activeDownloadControllers.set(taskId, controller)
  try {
    try {
      return await performMoodleDownloadOnce(rawRequest, controller)
    } catch (error) {
      if (!controller.signal.aborted && error instanceof Error && /会话已过期/.test(error.message) && readAccount()) {
        auth.request('moodle', { refresh: true })
        const reconnected = await waitForMoodleSessionReady(12_000)
        if (reconnected && !controller.signal.aborted) {
          return await performMoodleDownloadOnce(rawRequest, controller)
        }
      }
      throw error
    }
  } catch (error) {
    if (taskId) {
      const isCancelled = controller.signal.aborted || error?.code === 'ABORT_ERR' || error?.name === 'AbortError'
      emitDownloadProgress({
        taskId,
        url,
        phase: isCancelled ? 'cancelled' : 'error',
        error: error instanceof Error ? error.message : '下载失败',
      })
    }
    throw error
  } finally {
    if (taskId) activeDownloadControllers.delete(taskId)
  }
}

handleDashboard('myhku-cancel-download', (_event, taskId) => {
  const key = String(taskId || '')
  const ctrl = activeDownloadControllers.get(key)
  if (!ctrl) return false
  ctrl.abort()
  activeDownloadControllers.delete(key)
  return true
})

handleDashboard('myhku-download-resource', async (_event, url) => {
  const result = await performMoodleDownload(String(url || ''))
  return result.count
})

handleDashboard('myhku-download-resource-detailed', async (_event, request) => performMoodleDownload(request))

handleDashboard('myhku-get-downloaded-index', async () => {
  ensureDownloadedIndexLoaded()
  const out = {}
  for (const [key, list] of downloadedIndexByUrl.entries()) {
    const valid = list.filter(p => fastPathExists(p))
    if (valid.length) out[key] = valid
  }
  return out
})

handleDashboard('myhku-get-storage-config', () => getStorageConfigState())

handleDashboard('myhku-set-storage-config', (_event, value) => {
  const next = {}
  if (typeof value?.storageDir === 'string') {
    const trimmed = value.storageDir.trim()
    if (trimmed) {
      if (!isAbsolute(trimmed)) throw new Error('储存目录必须是完整的本地绝对路径')
      mkdirSync(trimmed, { recursive: true })
    }
    next.storageDir = trimmed
    cachedStorageScan = null
  }
  if (value?.organizeMode !== undefined) {
    next.organizeMode = normalizeOrganizeMode(value.organizeMode)
  }
  saveDesktopPrefs(next)
  return getStorageConfigState()
})

handleDashboard('myhku-choose-storage-dir', async (_event, options) => {
  const current = getStorageConfigState()
  const startPath = current.storageDir && existsSync(current.storageDir)
    ? current.storageDir
    : app.getPath('documents') || app.getPath('downloads')
  const picked = await dialog.showOpenDialog(dashboard && !dashboard.isDestroyed() ? dashboard : undefined, {
    title: '选择 MyHKU 课程资料储存目录',
    defaultPath: startPath,
    buttonLabel: '设为课程资料目录',
    properties: ['openDirectory', 'createDirectory'],
  })
  if (picked.canceled || !picked.filePaths?.[0]) {
    return { ...current, canceled: true }
  }
  const chosenDir = resolvePath(picked.filePaths[0])
  mkdirSync(chosenDir, { recursive: true })
  cachedStorageScan = null
  if (options?.apply !== false) {
    saveDesktopPrefs({
      storageDir: chosenDir,
      ...(options?.organizeMode ? { organizeMode: normalizeOrganizeMode(options.organizeMode) } : {}),
    })
  }
  return { ...getStorageConfigState(), storageDir: chosenDir, effectiveDir: chosenDir, isCustom: true, canceled: false }
})

handleDashboard('myhku-open-storage-dir', async () => {
  const cfg = getStorageConfigState()
  mkdirSync(cfg.effectiveDir, { recursive: true })
  const errorMessage = await shell.openPath(cfg.effectiveDir)
  if (errorMessage) throw new Error(errorMessage)
  return true
})

handleDashboard('myhku-scan-storage-dir', async () => {
  ensureDownloadedIndexLoaded()
  const cfg = getStorageConfigState()
  const now = Date.now()
  let scanned
  if (cachedStorageScan && cachedStorageScan.dir === cfg.effectiveDir && now - cachedStorageScan.at < 4_000) {
    scanned = cachedStorageScan.result
  } else {
    scanned = await scanStorageDirectory(cfg.effectiveDir)
    cachedStorageScan = { dir: cfg.effectiveDir, at: Date.now(), result: scanned }
  }
  for (const item of scanned.files) {
    sessionDownloadedPaths.add(item.path)
    sessionDownloadedPaths.add(resolvePath(item.path))
    verifiedExistsCache.set(item.path, { at: now, ok: true })
  }
  const downloadedMeta = {}
  for (const [url, meta] of downloadedMetaByUrl.entries()) {
    const validPaths = Array.isArray(meta.paths) ? meta.paths.filter(p => fastPathExists(p)) : []
    downloadedMeta[url] = { ...meta, paths: validPaths }
  }
  return { ...scanned, downloadedMeta }
})

handleDashboard('myhku-check-resource-updates', async (_event, rawItems) => {
  ensureDownloadedIndexLoaded()
  const items = Array.isArray(rawItems) ? rawItems.filter(i => i && typeof i.url === 'string' && i.url).slice(0, 250) : []
  if (!items.length) return {}
  const probeTargets = items.filter(entry => {
    const canonical = canonicalMaterialUrlKey(entry.url)
    const savedMeta = downloadedMetaByUrl.get(entry.url) || downloadedMetaByUrl.get(canonical)
    const indexedPaths = downloadedIndexByUrl.get(entry.url) || downloadedIndexByUrl.get(canonical)
    const hasValidSavedPath = (Array.isArray(savedMeta?.paths) && savedMeta.paths.some(p => fastPathExists(p))) ||
      (Array.isArray(indexedPaths) && indexedPaths.some(p => fastPathExists(p)))
    const hasDiskMatch = Boolean(entry.hasLocalCopy || typeof entry.localSize === 'number' || typeof entry.localMtimeMs === 'number')
    return hasValidSavedPath || hasDiskMatch
  })
  if (!probeTargets.length) return {}

  const authenticated = session.fromPartition('persist:myhku-hku')
  const fetchPage = createAuthenticatedFetcher(authenticated, 20_000)
  const out = {}
  let dirtyMeta = false
  const queue = [...probeTargets]
  const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
    while (queue.length) {
      while (activeDownloadControllers.size > 0) {
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      const entry = queue.shift()
      if (!entry) break
      try {
        const canonical = canonicalMaterialUrlKey(entry.url)
        const savedMeta = downloadedMetaByUrl.get(entry.url) || downloadedMetaByUrl.get(canonical)
        const probe = await probeMoodleResource(entry.url, fetchPage, fileLinksFromHtml)
        const first = probe.files[0] || {}
        let localSha1
        if (!savedMeta && probe.files.length === 1 && entry.localPath && isAllowedMaterialFile(entry.localPath) && fastPathExists(entry.localPath)) {
          if (first.cleanEtag && /^[0-9a-f]{40}$/i.test(first.cleanEtag)) {
            localSha1 = await computeFileSha1(resolvePath(entry.localPath))
          }
        }
        const verdict = evaluateRemoteResourceUpdate({
          probe,
          savedMeta,
          localFile: (typeof entry.localSize === 'number' || typeof entry.localMtimeMs === 'number' || localSha1)
            ? { path: entry.localPath, size: entry.localSize, mtimeMs: entry.localMtimeMs, sha1: localSha1 }
            : undefined,
        })
        if (verdict.verifiedIdentical && entry.localPath && isAllowedMaterialFile(entry.localPath)) {
          const resolvedLocal = resolvePath(entry.localPath)
          const backfilled = {
            paths: [resolvedLocal],
            signature: probe.signature,
            files: [{
              path: resolvedLocal,
              filename: first.filename,
              canonicalUrl: first.canonicalUrl,
              ...(first.etag ? { etag: first.etag } : {}),
              ...(first.cleanEtag ? { cleanEtag: first.cleanEtag } : {}),
              ...(first.lastModified ? { lastModified: first.lastModified } : {}),
              ...(typeof entry.localSize === 'number' ? { size: entry.localSize } : {}),
              ...(localSha1 ? { sha1: localSha1 } : {}),
              ...(first.revision !== undefined ? { revision: first.revision } : {}),
            }],
            updatedAt: probe.checkedAt,
          }
          downloadedMetaByUrl.set(entry.url, backfilled)
          if (canonical && canonical !== entry.url) downloadedMetaByUrl.set(canonical, backfilled)
          dirtyMeta = true
        }
        out[entry.id || entry.url] = {
          signature: probe.signature,
          ...(first.filename ? { filename: first.filename } : {}),
          ...(first.revision !== undefined ? { revision: first.revision } : {}),
          ...(first.lastModified ? { lastModified: first.lastModified } : {}),
          ...(first.contentLength !== undefined ? { contentLength: first.contentLength } : {}),
          hasRemoteUpdate: Boolean(verdict.hasRemoteUpdate),
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          checkedAt: probe.checkedAt,
        }
      } catch {
        /* individual unreachable or non-file URL skipped */
      }
    }
  })
  await Promise.all(workers)
  if (dirtyMeta) persistDownloadedIndex()
  return out
})

handleDashboard('myhku-open-downloaded-file', async (_event, targetPath) => {
  ensureDownloadedIndexLoaded()
  const resolved = String(targetPath || '')
  if (!isAllowedMaterialFile(resolved) || !existsSync(resolved)) {
    throw new Error('找不到该已下载文件，可能已被移动或删除')
  }
  const errorMessage = await shell.openPath(resolved)
  if (errorMessage) throw new Error(errorMessage)
  return true
})

handleDashboard('myhku-reveal-downloaded-file', async (_event, targetPath) => {
  ensureDownloadedIndexLoaded()
  const resolved = String(targetPath || '')
  if (!isAllowedMaterialFile(resolved) || !existsSync(resolved)) {
    throw new Error('找不到该已下载文件，可能已被移动或删除')
  }
  shell.showItemInFolder(resolved)
  return true
})
// end download ipc

async function waitForSisIdle(sisWindow, timeoutMs = 15_000) {
  if (!sisWindow || sisWindow.isDestroyed() || !sisWindow.webContents.isLoading()) return
  await new Promise(resolve => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sisWindow.webContents.removeListener('did-stop-loading', done)
      sisWindow.webContents.removeListener('did-finish-load', done)
      resolve()
    }
    const timer = setTimeout(done, timeoutMs)
    sisWindow.webContents.once('did-stop-loading', done)
    sisWindow.webContents.once('did-finish-load', done)
  })
}

async function publishSisWindow(sisWindow) {
  if (!sisWindow || sisWindow.isDestroyed()) return
  const activeFrames = [sisWindow.webContents.mainFrame, ...serviceFrames(sisWindow, 'sis')]
  for (const frame of activeFrames) {
    if (frame && isAllowedUrl(frame.url)) await publishPage(frame)
  }
  notifyDashboard()
}

async function readRenderedSisWeekStart(sisWindow) {
  if (!sisWindow || sisWindow.isDestroyed()) return null
  const weekScript = `(() => {
    const iso = (d, m, y) => \`\${y}-\${String(m).padStart(2, '0')}-\${String(d).padStart(2, '0')}\`
    const scan = (root, seen = new Set()) => {
      if (!root || seen.has(root)) return null
      seen.add(root)
      const raw = String(root.body?.textContent || root.documentElement?.textContent || '')
      const dmy = raw.match(/Week\\s+of\\s+(\\d{1,2})\\/(\\d{1,2})\\/(\\d{4})/i)
      if (dmy) return iso(Number(dmy[1]), Number(dmy[2]), Number(dmy[3]))
      const ymd = raw.match(/Week\\s+of\\s+(\\d{4}-\\d{2}-\\d{2})/i)
      if (ymd) return ymd[1]
      for (const frame of Array.from(root.querySelectorAll?.('iframe, frame') || [])) {
        try { const hit = scan(frame.contentDocument, seen); if (hit) return hit } catch {}
      }
      return null
    }
    return scan(document)
  })()`
  const framesToTry = [sisWindow.webContents.mainFrame, ...serviceFrames(sisWindow, 'sis')]
  for (const frame of framesToTry) {
    try {
      const hit = await frame.executeJavaScript(weekScript, true)
      if (typeof hit === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(hit)) return hit
    } catch { /* try next frame */ }
  }
  return null
}

async function stepSisWeekOnce(sisWindow, direction, previousWeekStart) {
  const control = direction > 0 ? 'DERIVED_CLASS_S_SSR_NEXT_WEEK' : 'DERIVED_CLASS_S_SSR_PREV_WEEK'
  const patternSource = direction > 0 ? 'next\\s*week|下一?周|下週|next\\s*7' : 'prev(?:ious)?\\s*week|上一?周|上週|prev\\s*7'
  const clickScript = `(() => {
    const pattern = new RegExp(${JSON.stringify(patternSource)}, 'i')
    const docs = [document]
    for (const doc of docs) {
      for (const frame of Array.from(doc.querySelectorAll('iframe, frame'))) {
        try { if (frame.contentDocument && !docs.includes(frame.contentDocument)) docs.push(frame.contentDocument) } catch {}
      }
    }
    for (const doc of docs) {
      const button = doc.querySelector('[name="${control}"]') ||
        Array.from(doc.querySelectorAll('button, input[type="button"], input[type="submit"], a[href]'))
          .find(node => pattern.test(\`\${node.textContent || ''} \${node.value || ''} \${node.getAttribute('aria-label') || ''} \${node.getAttribute('title') || ''}\`))
      if (button) { button.click(); return true }
    }
    return false
  })()`
  let navStarted = false
  const onStartNav = () => { navStarted = true }
  sisWindow.webContents.on('did-start-navigation', onStartNav)
  try {
    const framesToTry = [sisWindow.webContents.mainFrame, ...serviceFrames(sisWindow, 'sis')]
    let clicked = false
    for (const frame of framesToTry) {
      try {
        if (await frame.executeJavaScript(clickScript, true)) { clicked = true; break }
      } catch { /* try next frame */ }
    }
    if (!clicked) throw new Error('当前 SIS 页面未找到上/下周切换按钮')
    const deadline = Date.now() + 12_000
    await new Promise(resolve => setTimeout(resolve, 250))
    while (!sisWindow.isDestroyed() && Date.now() < deadline) {
      if (sisWindow.webContents.isLoading()) {
        await waitForSisIdle(sisWindow, Math.max(500, deadline - Date.now()))
        break
      }
      if (navStarted) break
      const currentWeek = await readRenderedSisWeekStart(sisWindow)
      if (previousWeekStart && currentWeek && currentWeek !== previousWeekStart) break
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    await waitForSisIdle(sisWindow, 5_000)
  } finally {
    if (!sisWindow.isDestroyed()) sisWindow.webContents.removeListener('did-start-navigation', onStartNav)
  }
}

handleDashboard('myhku-schedule-week', async (_event, rawRequest) => {
  const rawOffset = rawRequest && typeof rawRequest === 'object' ? rawRequest.offset : rawRequest
  const targetStartIso = rawRequest && typeof rawRequest === 'object' && typeof rawRequest.targetStartIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawRequest.targetStartIso)
    ? rawRequest.targetStartIso
    : ''
  const offset = Math.max(-1, Math.min(1, Number(rawOffset) || 0))
  const record = auth.request('sis')
  const sisWindow = record.window
  if (!sisWindow || sisWindow.isDestroyed() || record.state !== 'connected') {
    throw new Error('SIS 正在自动连接，完成后即可切换周次')
  }
  await waitForSisIdle(sisWindow)
  if (offset === 0 && !targetStartIso) {
    await sisWindow.loadURL(SERVICE_URLS.sis)
    await waitForSisIdle(sisWindow)
    await publishSisWindow(sisWindow)
    return true
  }
  if (offset === 0 && !sisWindow.webContents.getURL().includes('/MyWeekly/showTimetable')) {
    await sisWindow.loadURL(SERVICE_URLS.sis)
    await waitForSisIdle(sisWindow)
  }
  let currentWeekStart = await readRenderedSisWeekStart(sisWindow)
  if (targetStartIso && currentWeekStart === targetStartIso) {
    await publishSisWindow(sisWindow)
    return true
  }
  if (targetStartIso && currentWeekStart) {
    const maxSteps = 8
    for (let step = 0; step < maxSteps && currentWeekStart && currentWeekStart !== targetStartIso; step++) {
      const direction = targetStartIso > currentWeekStart ? 1 : -1
      await stepSisWeekOnce(sisWindow, direction, currentWeekStart)
      await publishSisWindow(sisWindow)
      const nextWeekStart = await readRenderedSisWeekStart(sisWindow)
      if (!nextWeekStart || nextWeekStart === currentWeekStart) break
      if ((direction > 0 && nextWeekStart > targetStartIso) || (direction < 0 && nextWeekStart < targetStartIso)) break
      currentWeekStart = nextWeekStart
    }
    return true
  }
  if (offset === 0) {
    await sisWindow.loadURL(SERVICE_URLS.sis)
    await waitForSisIdle(sisWindow)
    await publishSisWindow(sisWindow)
    return true
  }
  await stepSisWeekOnce(sisWindow, offset, currentWeekStart)
  await publishSisWindow(sisWindow)
  return true
})

handleDashboard('myhku-get-desktop-prefs', () => ({
  ...readDesktopPrefs(),
  trayAvailable: Boolean(tray),
}))

handleDashboard('myhku-set-desktop-prefs', (_event, value) => ({
  ...saveDesktopPrefs(value || {}),
  trayAvailable: Boolean(tray),
}))

handleDashboard('myhku-update-tray-summary', (_event, value) => {
  if (value && typeof value === 'object') {
    const nextClass = typeof value.nextClass === 'string' ? value.nextClass.slice(0, 120) : ''
    const nextDdl = typeof value.nextDdl === 'string' ? value.nextDdl.slice(0, 120) : ''
    if (nextClass !== traySummary.nextClass || nextDdl !== traySummary.nextDdl) {
      traySummary.nextClass = nextClass
      traySummary.nextDdl = nextDdl
      refreshTrayMenu()
    }
  }
  return true
})

const ownsInstance = app.requestSingleInstanceLock()
if (!ownsInstance) app.quit()
app.on('second-instance', () => {
  revealDashboardWindow()
})

if (ownsInstance) app.whenReady().then(async () => {
  app.setAppUserModelId('hk.my.myhku')
  await startDashboardServer()
  createDashboard()
  setupTray()
  startConsentedServices()
  app.on('activate', () => { revealDashboardWindow() })
}).catch(error => dialog.showErrorBox('MyHKU 启动失败', error.stack || error.message))

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !(readDesktopPrefs().minimizeToTray && tray && !quitting)) app.quit()
})
app.on('before-quit', () => {
  quitting = true
  flushDownloadedIndexSync()
  if (tray) {
    try { tray.destroy() } catch { /* ignore */ }
    tray = null
  }
  if (bridgeProcess && !bridgeProcess.killed) bridgeProcess.kill()
  if (uiServer) uiServer.close()
})
