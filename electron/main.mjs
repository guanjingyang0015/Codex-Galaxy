import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, Notification, safeStorage, screen, shell, Tray } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultPaths, captureCurrent, liveProfileMatch, setOfficialWindowsSandboxFallback, switchProfile as applyProfile } from "../codex.js";
import { runtimePaths, loadProfiles, publicProfiles, saveProfile, profileForSwitch, recordProfileTest, setCurrent, setResolvedModel, setModelCatalog, deleteProfile, clearApiKey, reorderProfiles } from "../profiles.js";
import { syncConversations, readLibrary, readLocalProjects, readThreadDetail } from "../sync.js";
import { setPlatformSecretProvider } from "../vault.js";
import { buildMacTerminalArgs, buildResumeArgs, formatResumeCommand, waitForSpawn } from "../launcher.js";
import { findCodexCli } from "../cli-discovery.js";
import { switchAccountTransaction } from "../account-switch.js";
import { findCodexDesktopWindows, findCodexWriterProcesses, stopCodexDesktopAndWait } from "../desktop-process.js";
import { codexOverlayBounds, CODEX_VERSION_OVERLAY_SIZE, selectCodexOverlayTarget } from "./codex-overlay.mjs";
import { modelCanResolveVariants, prepareGatewayRuntime, ResponsesGateway } from "../responses-gateway.js";
import { handoffGatewayToHost, readGatewayHostState, stopOwnedGatewayHost } from "./gateway-host.mjs";
import { relayResponsesBase } from "../relay-protocol.js";
import { recentThreadModels, targetProviderForProfile } from "../provider-sync.js";
import { addMarketplace, expandMarketplace, installLocalPlugin, listLocalPlugins } from "../plugin-manager.js";
import { cleanupCompletedAutomations, getAutomationSettings, previewCompletedAutomations, setAutomationSettings } from "../automation-cleanup.js";
import { cleanupInvalidProjects, previewInvalidProjects } from "../project-cleanup.js";
import { AppUpdater } from "../app-updater.js";
import { diagnoseThreadRollout, repairThreadRollout } from "../thread-repair.js";
import { testApiProfile, auditApiProfile, auditRelay } from "../relay-connection.js";
import { fetchRelayRankings, submitAuditForRanking } from "../relay-ranking.js";
import { inspectCodexActivity, latestCodexThreadId } from "../codex-activity.js";
import { releaseHistory } from "../release-info.js";
import { createDiagnosticLogger, diagnosticLogPath, readDiagnosticLog } from "../diagnostics.js";
import { fetchOpenAIStatus, OPENAI_STATUS_PAGE, setOpenAIStatusSettings } from "../openai-status.js";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const codexPaths = defaultPaths();
const dataPaths = runtimePaths();
const diagnostics = createDiagnosticLogger(dataPaths.root, () => app.getVersion());
if (process.env.CODEX_GALAXY_HOME || process.env.GALAXY_CHANNEL_HOME) app.setPath("userData", dataPaths.root);
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const gatewayLoginArgs = ["--restore-api-gateway"];
const gatewayOnlyLaunch = process.argv.includes(gatewayLoginArgs[0]);
let switching = false;
let refreshing = false;
let cleaning = false;
let repairing = false;
let launching = false;
let mainWindow = null;
let tray = null;
let quitting = false;
let gatewayStartupError = null;
let gatewayHandoffCompleted = false;
let switchConfirmationSequence = 0;
const pendingSwitchConfirmations = new Map();
const auditTasks = new Map();
const auditQueue = [];
const MAX_CONCURRENT_AUDITS = 3;
let runningAuditTasks = 0;
let auditTaskSequence = 0;
let auditCompletionPending = false;
let auditPersistence = Promise.resolve();
let codexVersionOverlay = null;
let codexVersionOverlayReady = false;
let codexVersionOverlayTimer = null;
let codexVersionOverlayRefreshing = false;
let codexVersionOverlayIntervalMs = 0;
let nativeCodexWindowApiPromise = null;
let nativeCodexWindowApi = null;
let updateCheckTimer = null;
let gatewayStartup = null;
const responsesGateway = new ResponsesGateway({
  fetchUpstream: (url, options) => net.fetch(url, options),
  onModelResolved: ({ profileId, configuredModel, resolvedModel }) => setResolvedModel(profileId, configuredModel, resolvedModel, dataPaths),
});
const appUpdater = new AppUpdater({
  currentVersion: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  fetcher: (url, options) => net.fetch(url, options),
  openRelease: (url) => shell.openExternal(url),
  launchInstaller: launchVerifiedInstaller,
  onStatus: broadcastUpdateStatus,
});

function result(task, operation = "ipc") {
  return Promise.resolve()
    .then(task)
    .then((value) => ({ ok: true, value }))
    .catch(async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      await diagnostics.error("operation-failed", error, { operation });
      return { ok: false, error: message };
    });
}

async function getState() {
  const profiles = await publicProfiles(dataPaths);
  return {
    version: app.getVersion(),
    profiles,
    codex: { home: codexPaths.home },
    gateway: { ...responsesGateway.status, starting: Boolean(gatewayStartup), error: gatewayStartupError },
    audits: [...auditTasks.entries()].map(([taskId, task]) => ({ taskId, status: task.status, ...(task.progress || {}) })),
    releases: releaseHistory(app.getVersion()),
    update: { ...appUpdater.status },
  };
}

async function getLocalProjects() {
  const [library, projects] = await Promise.all([readLibrary(dataPaths.library), readLocalProjects(codexPaths.home)]);
  return { syncedAt: library.syncedAt, threads: library.threads.map(({ messages, ...thread }) => thread), projects };
}

function broadcastUpdateStatus(status) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("codex-galaxy:update-status", status);
  }
}

async function launchVerifiedInstaller(installerPath) {
  if (process.platform !== "win32") throw new Error("当前平台不支持直接启动更新安装包。");
  const child = spawn(installerPath, [], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  await waitForSpawn(child);
  child.unref();
  setTimeout(() => {
    quitting = true;
    responsesGateway.stop()
      .catch(() => {})
      .finally(() => app.quit());
  }, 500).unref?.();
}

function startUpdateChecks() {
  appUpdater.check().catch(() => {});
  updateCheckTimer = setInterval(() => {
    appUpdater.check().catch(() => {});
  }, 6 * 60 * 60 * 1000);
  updateCheckTimer.unref?.();
}

function showMainWindow() {
  if (!app.isReady() || quitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else focusMainWindow(mainWindow);
  if (auditCompletionPending) {
    auditCompletionPending = false;
    updateGatewayTray();
  }
}

function focusMainWindow(window) {
  if (window.isDestroyed() || quitting) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (!window.webContents.isDestroyed()) window.webContents.focus();
}

function hideCodexVersionOverlay() {
  if (codexVersionOverlay && !codexVersionOverlay.isDestroyed() && codexVersionOverlay.isVisible()) codexVersionOverlay.hide();
}

function destroyCodexVersionOverlay() {
  if (codexVersionOverlayTimer) {
    clearInterval(codexVersionOverlayTimer);
    codexVersionOverlayTimer = null;
  }
  codexVersionOverlayIntervalMs = 0;
  codexVersionOverlayReady = false;
  if (codexVersionOverlay && !codexVersionOverlay.isDestroyed()) codexVersionOverlay.destroy();
  codexVersionOverlay = null;
}

function overlayDipBounds(target) {
  const physical = codexOverlayBounds(target, CODEX_VERSION_OVERLAY_SIZE);
  try {
    return screen.screenToDipRect(null, physical);
  } catch {
    return physical;
  }
}

async function loadNativeCodexWindowApi() {
  if (process.platform !== "win32") return null;
  if (!nativeCodexWindowApiPromise) {
    nativeCodexWindowApiPromise = import("./windows-codex-window.mjs")
      .then((module) => { nativeCodexWindowApi = module; return module; })
      .catch(() => null);
  }
  return nativeCodexWindowApiPromise;
}

async function stopCodexDesktopSafely() {
  if (process.platform !== "win32") return stopCodexDesktopAndWait();
  const nativeApi = await loadNativeCodexWindowApi();
  return stopCodexDesktopAndWait({
    gracefulTerminate: nativeApi?.requestCodexDesktopClose
      ? () => nativeApi.requestCodexDesktopClose()
      : null,
  });
}

async function refreshCodexVersionOverlay() {
  if (process.platform !== "win32" || !codexVersionOverlayReady || !codexVersionOverlay || codexVersionOverlay.isDestroyed() || codexVersionOverlayRefreshing) return;
  codexVersionOverlayRefreshing = true;
  try {
    const nativeApi = await loadNativeCodexWindowApi();
    const nextIntervalMs = nativeApi ? 350 : 1600;
    if (codexVersionOverlayIntervalMs !== nextIntervalMs) {
      if (codexVersionOverlayTimer) clearInterval(codexVersionOverlayTimer);
      codexVersionOverlayIntervalMs = nextIntervalMs;
      codexVersionOverlayTimer = setInterval(() => { refreshCodexVersionOverlay().catch(() => {}); }, nextIntervalMs);
      codexVersionOverlayTimer.unref?.();
    }
    const windows = nativeApi ? nativeApi.findCodexWindows() : await findCodexDesktopWindows("win32");
    const target = selectCodexOverlayTarget(windows);
    if (!target) {
      hideCodexVersionOverlay();
      return;
    }
    const nativeDpi = nativeApi ? nativeApi.getCodexWindowDpi(target.hwnd) : 96;
    const nativeScale = nativeApi ? Math.max(0.5, nativeDpi / 96) : 1;
    const physicalBounds = codexOverlayBounds(target, CODEX_VERSION_OVERLAY_SIZE, nativeScale);
    if (nativeApi) {
      codexVersionOverlay.setAlwaysOnTop(false);
      const placed = nativeApi.placeOverlayWindow(
        nativeApi.nativeWindowHandleFromBuffer(codexVersionOverlay.getNativeWindowHandle()),
        target.hwnd,
        physicalBounds,
      );
      if (placed) codexVersionOverlay.showInactive();
      else hideCodexVersionOverlay();
    } else {
      codexVersionOverlay.setAlwaysOnTop(false);
      codexVersionOverlay.setBounds(overlayDipBounds(target), false);
      codexVersionOverlay.showInactive();
    }
  } catch {
    hideCodexVersionOverlay();
  } finally {
    codexVersionOverlayRefreshing = false;
  }
}

function startCodexVersionOverlay() {
  if (process.platform !== "win32" || process.env.CODEX_GALAXY_SKIP_OVERLAY === "1" || codexVersionOverlay) return;
  const overlay = new BrowserWindow({
    ...CODEX_VERSION_OVERLAY_SIZE,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: false,
    backgroundColor: "#00000000",
    title: "Codex Galaxy",
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  overlay.setIgnoreMouseEvents(true, { forward: true });
  overlay.on("closed", () => {
    if (codexVersionOverlay === overlay) {
      codexVersionOverlay = null;
      codexVersionOverlayReady = false;
    }
  });
  overlay.webContents.once("did-finish-load", () => {
    if (overlay.isDestroyed()) return;
    overlay.webContents.executeJavaScript(`document.getElementById("version").textContent = ${JSON.stringify(app.getVersion())};`).catch(() => {});
    codexVersionOverlayReady = true;
    refreshCodexVersionOverlay().catch(() => {});
  });
  overlay.loadFile(path.join(appRoot, "public", "codex-overlay.html")).catch(() => hideCodexVersionOverlay());
  codexVersionOverlay = overlay;
  codexVersionOverlayIntervalMs = 1600;
  codexVersionOverlayTimer = setInterval(() => { refreshCodexVersionOverlay().catch(() => {}); }, codexVersionOverlayIntervalMs);
  codexVersionOverlayTimer.unref?.();
}

let exitPending = false;
async function quitFromTray({ allowDirectQuit = false } = {}) {
  if (exitPending || quitting) return;
  if (switching || cleaning || repairing || launching || refreshing) {
    await dialog.showMessageBox({ message: "请等待账号切换或本地数据操作完成后再退出 Galaxy。" });
    return;
  }
  exitPending = true;
  try {
    await gatewayStartup;
    const detached = await readGatewayHostState(dataPaths.root);
    const gatewayMode = responsesGateway.status.running || detached?.status === "ready";
    const auditRunning = auditTasks.size > 0;
    if (!gatewayMode && !auditRunning) {
      updateGatewayLoginItem(false);
      quitting = true;
      app.quit();
      return;
    }
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    if (auditRunning) {
      const options = {
        type: "warning",
        title: "退出 Codex Galaxy",
        message: "后台 API 检测尚未完成，确定停止检测并退出吗？",
        detail: gatewayMode
          ? "退出后正在执行的 API 检测会停止；若本地 API 网关正在运行，Galaxy 会自动保留网关让 Codex 继续联网。"
          : "退出会停止正在执行的 API 检测，不会关闭 Codex 或修改登录状态。",
        buttons: ["取消", "停止检测并退出"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      };
      const choice = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
      if (choice.response === 0) return;
    }
    if (gatewayMode) {
      updateGatewayLoginItem(true);
      if (responsesGateway.status.running) {
        const handedOff = await handoffGatewayToHost({ gateway: responsesGateway, root: dataPaths.root }).catch((error) => ({ handedOff: false, error }));
        if (!handedOff.handedOff) {
          updateGatewayTray();
          if (!allowDirectQuit && owner && owner.isVisible()) {
            owner.hide();
            auditNotification(
              "Codex Galaxy 已转入托盘运行",
              handedOff.reason === "busy"
                ? "Codex 正在生成回复，Galaxy 自动保留后台网关避免断连。"
                : "Galaxy 已在后台继续保持本地网关运行，确保 Codex 正常联网。",
            );
            return;
          }
          if (handedOff.reason === "busy") {
            auditNotification(
              "Codex 正在生成回复",
              "为避免当前回复中断，Galaxy 继续在托盘保留本地网关。",
            );
            return;
          }
          await stopOwnedGatewayHost(dataPaths.root, { force: true }).catch(() => {});
          await responsesGateway.stop({ force: true }).catch(() => {});
          quitting = true;
          app.quit();
          return;
        }
        gatewayHandoffCompleted = true;
      }
      quitting = true;
      app.quit();
      return;
    }
    quitting = true;
    app.quit();
  } catch {
    dialog.showErrorBox("暂时无法退出 Galaxy", "后台工作尚未安全停止，请稍后重试。");
  } finally {
    exitPending = false;
  }
}

function updateGatewayTray() {
  const gatewayStatus = responsesGateway.status;
  const gatewayMode = gatewayStatus.running && gatewayStatus.runtimeMode !== "direct";
  const auditRunning = auditTasks.size > 0;
  if (!gatewayMode && !auditRunning && !auditCompletionPending) {
    tray?.destroy();
    tray = null;
    return;
  }
  if (!tray) {
    tray = new Tray(path.join(appRoot, "build", "icon.png"));
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "打开 Codex Galaxy", click: showMainWindow },
      { type: "separator" },
      { label: "退出", click: () => { quitFromTray({ allowDirectQuit: true }).catch(() => {}); } },
    ]));
    tray.on("double-click", showMainWindow);
  }
  tray.setToolTip(auditRunning
    ? "Codex Galaxy - API 检测在后台运行"
    : auditCompletionPending
      ? "Codex Galaxy - API 检测已完成"
      : "Codex Galaxy - 本地 Responses 网关运行中");
}

function updateGatewayLoginItem(openAtLogin) {
  if (process.platform === "win32" && app.isPackaged && !process.env.CODEX_GALAXY_HOME && !process.env.GALAXY_CHANNEL_HOME) {
    app.setLoginItemSettings({ openAtLogin, path: process.execPath, args: gatewayLoginArgs, name: "CodexGalaxyApiGateway" });
  }
}

async function matchIndependentApi(profile) {
  if (profile.relayProtocol !== "auto" || profile.runtimeMode !== "gateway") return null;
  let baseUrl;
  try { baseUrl = relayResponsesBase(profile.baseUrl); } catch { return null; }
  const direct = { ...profile, baseUrl, runtimeMode: "direct" };
  return (await liveProfileMatch(codexPaths, direct, dataPaths.vault)).matches ? direct : null;
}

async function prepareProfileRuntime(profile, { keepGateway = false } = {}) {
  const wasGatewayRunning = responsesGateway.status.running;
  let preferredModels = [];
  const needsModelDiscovery = profile.kind === "api"
    && (profile.runtimeMode === "gateway" || !String(profile.model || "").trim() || modelCanResolveVariants(profile.model));
  if (needsModelDiscovery) {
    const [providerModels, recentModels] = await Promise.all([
      recentThreadModels(codexPaths.home, targetProviderForProfile(profile)),
      recentThreadModels(codexPaths.home),
    ]);
    preferredModels = [...new Set([...providerModels, ...recentModels])];
  }
  const runtime = await prepareGatewayRuntime(responsesGateway, profile, { preferredModels, keepGateway });
  gatewayStartupError = null;
  updateGatewayTray();
  return {
    ...runtime,
    commit: async () => {
      await runtime.commit?.();
      if (profile.kind === "api" && runtime.profile?.modelResolved) {
        await setResolvedModel(profile.id, profile.model, runtime.profile.model, dataPaths);
      }
      if (profile.kind === "api" && Array.isArray(runtime.profile?.modelCatalog)) {
        await setModelCatalog(profile.id, profile.model, profile.baseUrl, runtime.profile.modelCatalog, dataPaths);
      }
      if (runtime.profile?.runtimeMode !== "gateway") {
        await stopOwnedGatewayHost(dataPaths.root).catch(() => {});
      }
      updateGatewayLoginItem(runtime.profile?.runtimeMode === "gateway");
      updateGatewayTray();
    },
    rollback: async () => {
      await runtime.rollback?.();
      updateGatewayLoginItem(wasGatewayRunning);
      updateGatewayTray();
    },
  };
}

async function restoreCurrentApiGateway() {
  const { data } = await loadProfiles(dataPaths);
  if (!data.currentId) {
    updateGatewayLoginItem(false);
    await stopOwnedGatewayHost(dataPaths.root).catch(() => {});
    return;
  }
  const profile = await profileForSwitch(data.currentId, dataPaths);
  if (profile.kind !== "api") {
    updateGatewayLoginItem(false);
    await stopOwnedGatewayHost(dataPaths.root).catch(() => {});
    return;
  }
  if (profile.runtimeMode !== "gateway") {
    updateGatewayLoginItem(false);
    await stopOwnedGatewayHost(dataPaths.root).catch(() => {});
    await responsesGateway.stop().catch(() => {});
    updateGatewayTray();
    return;
  }
  if (await matchIndependentApi(profile)) {
    updateGatewayLoginItem(false);
    return;
  }
  const live = await liveProfileMatch(codexPaths, profile, dataPaths.vault);
  if (!live.matches && !live.recoverableConfig) { updateGatewayLoginItem(false); return; }
  const runtime = await prepareProfileRuntime(profile, { keepGateway: true });
  try {
    if (!(await liveProfileMatch(codexPaths, runtime.profile, dataPaths.vault)).matches) await applyProfile(codexPaths, runtime.profile, dataPaths.vault);
    await runtime.commit?.();
  } catch (error) {
    await runtime.rollback?.();
    throw error;
  }
  updateGatewayTray();
}

async function currentProfile() {
  const { data } = await loadProfiles(dataPaths);
  if (!data.currentId) throw new Error("请先选择要使用的账号。");
  return profileForSwitch(data.currentId, dataPaths);
}

async function libraryThread(id) {
  const library = await readLibrary(dataPaths.library);
  const thread = library.threads.find((item) => item.id === id);
  if (!thread) throw new Error("找不到该项目线程，请先刷新项目。");
  return thread;
}

function assertThreadLaunchable(health) {
  if (health.status === "repairable") {
    throw new Error("这个旧会话不符合新版 Codex 的会话格式。请先点“查看详情”，关闭 Codex 后使用“备份并修复旧会话”。");
  }
  if (health.status === "blocked") {
    throw new Error("这个旧会话缺少可验证的真实会话元数据，Galaxy 已阻止直接继续，以免损坏聊天。请保留原文件和错误截图进行人工恢复。");
  }
}

async function launchableThread(id) {
  const thread = await libraryThread(id);
  const health = await diagnoseThreadRollout({ codexHome: codexPaths.home, thread });
  assertThreadLaunchable(health);
  return thread;
}

async function launchThread(id, selectedProfile = null) {
  const thread = await launchableThread(id);
  let profile = selectedProfile || await currentProfile();
  profile = await matchIndependentApi(profile) || profile;
  if (profile.kind === "api") {
    const live = await liveProfileMatch(codexPaths, profile, dataPaths.vault);
    const requiresGateway = profile.runtimeMode === "gateway";
    if ((requiresGateway && responsesGateway.status.profileId !== profile.id) || !live.matches) {
      const runtime = await prepareProfileRuntime(profile);
      await applyProfile(codexPaths, runtime.profile, dataPaths.vault);
      const verified = await liveProfileMatch(codexPaths, runtime.profile, dataPaths.vault);
      if (!verified.matches) {
        await runtime.rollback?.();
        throw new Error(`中转 API 配置未能完整写入（${verified.reason || "状态不一致"}），已阻止 Codex 使用残缺配置启动。`);
      }
      await runtime.commit?.();
    }
  }
  const cli = await findCodexCli();
  if (cli) {
    const cwd = thread.cwd && await fs.stat(thread.cwd).then((item) => item.isDirectory()).catch(() => false)
      ? thread.cwd
      : os.homedir();
    const resumeModel = profile.kind === "official" ? profile.model : null;
    const resumeArgs = buildResumeArgs(id, resumeModel);
    const executable = process.platform === "darwin" ? "/usr/bin/osascript" : cli;
    const args = process.platform === "darwin" ? buildMacTerminalArgs(cli, resumeArgs, cwd) : resumeArgs;
    const child = spawn(executable, args, {
      cwd,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    await waitForSpawn(child);
    child.unref();
    const activeModel = profile.kind === "api"
      ? (profile.runtimeMode === "gateway"
        ? responsesGateway.status.model || profile.resolvedModel || "自动发现"
        : profile.resolvedModel || profile.model || "自动发现")
      : profile.model;
    return { method: "cli", command: formatResumeCommand(id, resumeModel), profileId: profile.id, model: activeModel };
  }
  throw new Error("未找到 Codex CLI。请先安装 Codex，或在 CODEX_CLI_PATH 中指定可执行文件。");
}

async function openCodexDesktop(threadId = null) {
  if (process.env.CODEX_GALAXY_SKIP_LAUNCH === "1") return { method: "skipped-for-test" };
  const targetUrl = threadId
    ? `codex://threads/${encodeURIComponent(String(threadId))}`
    : "codex://";
  try {
    await shell.openExternal(targetUrl);
    return { method: "codex-protocol" };
  } catch (protocolError) {
    if (threadId) throw protocolError;
    const fallback = process.platform === "win32"
      ? { command: "explorer.exe", args: ["shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App"] }
      : process.platform === "darwin"
        ? { command: "/usr/bin/open", args: ["-a", "Codex"] }
        : null;
    if (!fallback) throw protocolError;
    const child = spawn(fallback.command, fallback.args, { detached: true, stdio: "ignore", windowsHide: true });
    await waitForSpawn(child);
    child.unref();
    return { method: "platform-fallback" };
  }
}

async function resumeThreadInCodex(profile, threadId) {
  if (!threadId) return openCodexDesktop();
  try {
    return await openCodexDesktop(threadId);
  } catch {
    return launchThread(threadId, profile);
  }
}

async function waitForCodexDesktopWindow(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const windows = await findCodexDesktopWindows("win32");
    if (windows.length) return windows[0];
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  } while (Date.now() <= deadline);
  throw new Error("官方 Codex 未能进入使用页面，账号和本地聊天数据未被继续改写。");
}

async function bootstrapOfficialCodex(profile) {
  let launched = await openCodexDesktop();
  if (process.platform !== "win32" || profile?.kind !== "official") return launched;
  try {
    await waitForCodexDesktopWindow();
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    let choice = owner
      ? await dialog.showMessageBox(owner, {
        type: "info",
        title: "请先完成官方 Codex 初始化",
        message: "请在刚打开的 Codex 窗口中完成 Windows 设置或官方登录。",
        detail: "确认 Codex 已经进入正常使用页面、能够看到项目列表后，再回到这里点击“已完成，继续同步”。如果 elevated Windows 沙盒设置被本机策略阻止，可选择“兼容模式重试”；Galaxy 只会在你明确选择后改用 unelevated 后端。",
        buttons: ["取消切换", "已完成，继续同步", "兼容模式重试"],
        defaultId: 1,
        cancelId: 0,
        noLink: true,
      })
      : { response: 1 };
    if (choice.response === 2) {
      await stopCodexDesktopSafely();
      await setOfficialWindowsSandboxFallback(codexPaths);
      launched = await openCodexDesktop();
      await waitForCodexDesktopWindow();
      choice = owner
        ? await dialog.showMessageBox(owner, {
          type: "info",
          title: "已使用 Windows 兼容模式",
          message: "请完成官方登录，并确认 Codex 已进入正常使用页面。",
          detail: "兼容模式使用 unelevated Windows 沙盒。看到项目列表后点击“已完成，继续同步”；如仍无法进入，请取消，Galaxy 会恢复切换前的账号和聊天状态。",
          buttons: ["取消切换", "已完成，继续同步"],
          defaultId: 1,
          cancelId: 0,
          noLink: true,
        })
        : { response: 1 };
    }
    if (choice.response !== 1) {
      await stopCodexDesktopSafely();
      return { ...launched, cancelled: true };
    }
    return launched;
  } catch (error) {
    await stopCodexDesktopSafely().catch(() => {});
    throw error;
  }
}

async function exclusiveSwitch(task) {
  if (exitPending) throw new Error("Galaxy 正在退出，请取消退出后再切换账号。");
  if (switching) throw new Error("另一个账号切换仍在进行，请等待完成。");
  if (refreshing) throw new Error("项目刷新仍在进行，请等待完成后再切换账号。");
  if (cleaning) throw new Error("数据清理仍在进行，请等待完成后再切换账号。");
  if (repairing) throw new Error("旧会话修复仍在进行，请等待完成后再切换账号。");
  if (launching) throw new Error("Codex 正在启动，请等待完成后再切换账号。");
  switching = true;
  try {
    await gatewayStartup;
    return await task();
  } finally {
    switching = false;
  }
}

async function exclusiveRefresh(task) {
  if (exitPending) throw new Error("Galaxy 正在退出。");
  if (switching) throw new Error("账号切换仍在进行，请等待完成后再刷新项目。");
  if (refreshing) throw new Error("另一个项目刷新仍在进行，请等待完成。");
  if (cleaning) throw new Error("数据清理仍在进行，请等待完成后再刷新项目。");
  if (repairing) throw new Error("旧会话修复仍在进行，请等待完成后再刷新项目。");
  if (launching) throw new Error("Codex 正在启动，请等待完成后再刷新项目。");
  refreshing = true;
  try {
    return await task();
  } finally {
    refreshing = false;
  }
}

async function exclusiveCleanup(task) {
  if (exitPending) throw new Error("Galaxy 正在退出。");
  if (switching) throw new Error("账号切换仍在进行，请等待完成后再清理数据。");
  if (refreshing) throw new Error("项目刷新仍在进行，请等待完成后再清理数据。");
  if (cleaning) throw new Error("另一个数据清理仍在进行，请等待完成。");
  if (repairing) throw new Error("旧会话修复仍在进行，请等待完成后再清理数据。");
  if (launching) throw new Error("Codex 正在启动，请等待完成后再清理数据。");
  cleaning = true;
  try {
    return await task();
  } finally {
    cleaning = false;
  }
}

async function exclusiveRepair(task) {
  if (exitPending) throw new Error("Galaxy 正在退出。");
  if (switching) throw new Error("账号切换仍在进行，请等待完成后再修复旧会话。");
  if (refreshing) throw new Error("项目刷新仍在进行，请等待完成后再修复旧会话。");
  if (cleaning) throw new Error("数据清理仍在进行，请等待完成后再修复旧会话。");
  if (repairing) throw new Error("另一个旧会话修复仍在进行，请等待完成。");
  if (launching) throw new Error("Codex 正在启动，请等待完成后再修复旧会话。");
  repairing = true;
  try {
    return await task();
  } finally {
    repairing = false;
  }
}

async function exclusiveLaunch(task) {
  if (exitPending) throw new Error("Galaxy 正在退出。");
  if (switching) throw new Error("账号切换仍在进行，请等待完成后再打开项目。");
  if (refreshing) throw new Error("项目刷新仍在进行，请等待完成后再打开项目。");
  if (cleaning) throw new Error("数据清理仍在进行，请等待完成后再打开项目。");
  if (repairing) throw new Error("旧会话修复仍在进行，请等待完成后再打开项目。");
  if (launching) throw new Error("另一个 Codex 启动操作仍在进行，请等待完成。");
  launching = true;
  try {
    await gatewayStartup;
    return await task();
  } finally {
    launching = false;
  }
}

async function assertCodexWritersStopped() {
  const running = await findCodexWriterProcesses();
  if (running.length) {
    const names = [...new Set(running.map((item) => item.name).filter(Boolean))].join("、");
    throw new Error(`检测到 Codex 仍在运行（${names || "Codex 进程"}）。请先完成当前任务并彻底退出 Codex，再修复旧会话。`);
  }
}

function progressReporter(event, operationId, channel = "codex-galaxy:switch-progress") {
  return (progress) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, { operationId, ...progress });
  };
}

function sendAuditProgress(sender, taskId, progress) {
  const task = auditTasks.get(taskId);
  if (task) task.progress = { ...progress };
  if (!sender || sender.isDestroyed()) return;
  sender.send("codex-galaxy:audit-progress", { taskId, ...progress });
}

function auditEstimateMs() {
  return 5 * 12_000 + 3 * 120_000 + 8_000;
}

function auditNotification(title, body) {
  if (Notification.isSupported()) {
    const notification = new Notification({ title, body });
    notification.on("click", showMainWindow);
    notification.show();
  } else if (process.platform === "win32" && tray) {
    tray.displayBalloon({ title, content: body, iconType: "info" });
  }
}

function persistAuditResults(items) {
  auditPersistence = auditPersistence.catch(() => {}).then(async () => {
    for (const item of items) {
      if (item.profileId && item.result) await recordProfileTest(item.profileId, item.result, dataPaths);
    }
  });
  return auditPersistence;
}

async function runAuditTask(sender, taskId, request) {
  const startedAt = Date.now();
  try {
    const safeProfiles = (await publicProfiles(dataPaths)).profiles;
    const profileId = String(request?.profileId || "");
    const descriptor = profileId
      ? (() => {
        const profile = safeProfiles.find((item) => item.id === profileId);
        if (!profile || profile.kind !== "api") throw new Error(`找不到可检测的 API 账号：${profileId}`);
        return { id: profile.id, name: profile.name, homepage: profile.homepage || "" };
      })()
      : { id: "temporary", name: request?.providerName || "临时 API", homepage: request?.homepage || "" };
    const descriptors = [descriptor];
    const itemState = new Map(descriptors.map((item) => [item.id, {
      profileId: item.id === "temporary" ? null : item.id,
      name: item.name,
      percent: 0,
      stage: "prepare",
      message: "等待开始",
      estimatedRemainingMs: auditEstimateMs(),
    }]));
    const report = (changedId, progress) => {
      itemState.set(changedId, { ...itemState.get(changedId), ...progress });
      const items = [...itemState.values()];
      const percent = Math.round(items.reduce((sum, item) => sum + (Number(item.percent) || 0), 0) / Math.max(1, items.length));
      const remaining = Math.max(...items.map((item) => Number(item.estimatedRemainingMs) || 0), 0);
      const completed = items.filter((item) => item.done).length;
      sendAuditProgress(sender, taskId, {
        percent,
        stage: completed === items.length ? "complete" : "batch",
        message: progress.message,
        completed,
        total: descriptors.length,
        estimatedTotalMs: auditEstimateMs(),
        estimatedRemainingMs: remaining,
        startedAt,
        items,
      });
    };
    const items = await Promise.all(descriptors.map(async (descriptor) => {
      const probeReport = (progress) => report(descriptor.id, {
        ...progress,
        percent: Math.min(90, Math.round((Number(progress.percent) || 0) * 0.9)),
        estimatedRemainingMs: Math.max(0, Number(progress.estimatedRemainingMs) || 0) + 8_000,
      });
      try {
        const result = descriptor.id === "temporary"
          ? await auditRelay(request?.input || {}, {
            fetcher: (url, options) => net.fetch(url, options),
            onProgress: probeReport,
          })
          : await auditApiProfile(descriptor.id, dataPaths, {
            fetcher: (url, options) => net.fetch(url, options),
            onProgress: probeReport,
            persist: false,
          });
        report(descriptor.id, {
          percent: 94,
          stage: "ranking",
          message: "正在保存脱敏检测结果",
          estimatedRemainingMs: 8_000,
        });
        let ranking = { skipped: true };
        if (result?.status === "ok" && result?.model && result?.baseHost) {
          ranking = await submitAuditForRanking(result, {
            providerName: descriptor.name || result?.profile?.name || "",
            homepage: descriptor.homepage || result?.profile?.homepage || "",
            fetcher: (url, options) => net.fetch(url, options),
          }).catch((error) => ({ error: String(error?.message || error).slice(0, 220) }));
        }
        const item = { profileId: descriptor.id === "temporary" ? null : descriptor.id, name: descriptor.name, result, ranking };
        report(descriptor.id, {
          percent: 100,
          stage: "complete",
          message: "检测完成",
          estimatedRemainingMs: 0,
          done: true,
          resultSummary: {
            score: result?.score?.total ?? null,
            assessment: result?.assessment || null,
            modelVerdict: result?.modelVerdict || null,
          },
        });
        return item;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report(descriptor.id, {
          percent: 100,
          stage: "error",
          message,
          estimatedRemainingMs: 0,
          done: true,
          error: message,
        });
        return { profileId: descriptor.id === "temporary" ? null : descriptor.id, name: descriptor.name, error: message };
      }
    }));
    await persistAuditResults(items);
    const value = { items, ...(items.length === 1 ? { result: items[0].result, ranking: items[0].ranking } : {}) };
    sendAuditProgress(sender, taskId, {
      percent: 100,
      stage: "complete",
      message: `${items.filter((item) => item.result).length}/${items.length} 个 API 检测完成`,
      completed: items.length,
      total: items.length,
      elapsedMs: Date.now() - startedAt,
      estimatedRemainingMs: 0,
      done: true,
      value,
    });
    const successes = items.filter((item) => item.result).length;
    auditCompletionPending = !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible();
    const english = request?.language === "en";
    auditNotification(
      english ? "Codex Galaxy API audit complete" : "Codex Galaxy API 检测完成",
      english ? `${successes}/${items.length} API audits completed.` : `${successes}/${items.length} 个 API 检测已完成。`,
    );
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendAuditProgress(sender, taskId, {
      percent: 100,
      stage: "error",
      message,
      completed: 0,
      total: 1,
      elapsedMs: Date.now() - startedAt,
      estimatedRemainingMs: 0,
      done: true,
      error: message,
    });
    auditCompletionPending = !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible();
    auditNotification(request?.language === "en" ? "Codex Galaxy API audit failed" : "Codex Galaxy API 检测失败", message);
    throw error;
  }
}

function pumpAuditQueue() {
  while (runningAuditTasks < MAX_CONCURRENT_AUDITS && auditQueue.length) {
    const taskId = auditQueue.shift();
    const task = auditTasks.get(taskId);
    if (!task) continue;
    runningAuditTasks += 1;
    task.status = "running";
    sendAuditProgress(task.sender, taskId, { ...task.progress, status: "running", message: "正在开始检测" });
    void runAuditTask(task.sender, taskId, task.request)
      .catch(() => {})
      .finally(() => {
        auditTasks.delete(taskId);
        runningAuditTasks = Math.max(0, runningAuditTasks - 1);
        updateGatewayTray();
        pumpAuditQueue();
      });
  }
}

async function confirmRunningCodexSwitch(event) {
  const running = await findCodexWriterProcesses();
  if (!running.length) return true;
  const owner = BrowserWindow.fromWebContents(event.sender) || undefined;
  if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return false;
  const activity = await inspectCodexActivity(codexPaths.home);
  const canContinue = activity.active === false;
  const requestId = `switch-${process.pid}-${Date.now()}-${++switchConfirmationSequence}`;
  owner.show();
  owner.focus();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingSwitchConfirmations.delete(requestId);
      resolve(false);
    }, 120000);
    pendingSwitchConfirmations.set(requestId, { sender: owner.webContents, timer, resolve, canContinue, taskIds: activity.tasks.map(task => task.id) });
    owner.webContents.send("codex-galaxy:confirm-switch", {
      requestId,
      canContinue,
      tasks: activity.tasks,
      title: canContinue ? "Codex 当前处于空闲状态" : "当前回复尚未完成",
      message: canContinue
        ? "检测到 Codex 正在运行，但没有发现尚未完成的回复。"
        : "检测到 Codex 仍有未完成的回复或无法确认回复已经写入本地。",
      detail: canContinue
        ? "继续切换会先请求 Codex 正常关闭，并等待本地线程记录写入完成。"
        : "为防止当前回复丢失，Galaxy 已阻止切换。请回到 Codex，等待回复完成后再切换；不要强制结束 Codex，也不要删除 config.toml。",
    });
  });
}

function registerHandlers() {
  ipcMain.on("codex-galaxy:respond-switch-confirmation", (event, payload) => {
    const requestId = String(payload?.requestId || "");
    const pending = pendingSwitchConfirmations.get(requestId);
    if (!pending || pending.sender !== event.sender) return;
    pendingSwitchConfirmations.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(pending.canContinue && payload?.confirmed === true);
  });
  ipcMain.handle("codex-galaxy:open-active-task", (event, request) => result(async () => {
    const pending = pendingSwitchConfirmations.get(String(request?.requestId || ""));
    const id = String(request?.id || "");
    if (!pending || pending.sender !== event.sender || !pending.taskIds.includes(id) || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("任务提示已过期，请重新尝试切换以刷新任务列表。");
    await shell.openExternal('codex://threads/' + id);
    return { opened: true };
  }, "open-active-task"));
  ipcMain.handle("codex-galaxy:reorder-profiles", (_, ids) => result(() => reorderProfiles(ids, dataPaths), "reorder-profiles"));
  ipcMain.handle("codex-galaxy:get-state", () => result(getState, "get-state"));
  ipcMain.handle("codex-galaxy:get-local-projects", () => result(getLocalProjects, "get-local-projects"));
  ipcMain.handle("codex-galaxy:get-plugin-state", () => result(async () => {
    const [plugins, settings] = await Promise.all([listLocalPlugins(codexPaths.home), getAutomationSettings(dataPaths.settings)]);
    return { plugins, settings };
  }, "get-plugin-state"));
  ipcMain.handle("codex-galaxy:check-update", () => result(() => appUpdater.check(), "check-update"));
  ipcMain.handle("codex-galaxy:install-update", (event, request) => result(async () => {
    const status = appUpdater.status.available
      ? { ...appUpdater.status }
      : await appUpdater.check();
    if (!status.available) return { current: true, status };
    if (status.action === "open-release") return appUpdater.act();

    const english = request?.language === "en";
    const owner = BrowserWindow.fromWebContents(event.sender) || undefined;
    const options = {
      type: "warning",
      title: english ? "Update Codex Galaxy" : "更新 Codex Galaxy",
      message: english
        ? `Download and install Codex Galaxy ${status.latestVersion}?`
        : `下载并安装 Codex Galaxy ${status.latestVersion}？`,
      detail: english
        ? "Setup will close Galaxy and its local API gateway. Finish any active Codex response first; otherwise the current request may be interrupted. Local profiles and chats are retained."
        : "安装程序会关闭 Galaxy 和本地 API 网关。若 Codex 正在生成回复，请先等待当前回复完成，否则请求可能中断；本地账号配置和聊天记录会保留。",
      buttons: english ? ["Cancel", "Download and install"] : ["取消", "下载并安装"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const choice = owner && !owner.isDestroyed()
      ? await dialog.showMessageBox(owner, options)
      : await dialog.showMessageBox(options);
    if (choice.response !== 1) return { cancelled: true, status };
    return appUpdater.act();
  }, "install-update"));
  ipcMain.handle("codex-galaxy:sync", (event, request) => result(() => exclusiveRefresh(async () => {
    const { data } = await loadProfiles(dataPaths);
    const report = progressReporter(event, request?.operationId, "codex-galaxy:sync-progress");
    report({ percent: 2, stage: "prepare", message: "正在准备扫描本地项目", completed: 0, total: 0 });
    const synced = await syncConversations({
      codexHome: codexPaths.home,
      libraryFile: dataPaths.library,
      accountId: data.currentId,
      preserveLocalProjects: true,
      onProgress: ({ phase, completed, total }) => {
        const percent = phase === "complete" ? 100 : phase === "write" ? 96 : total ? 5 + Math.floor((completed / total) * 88) : 5;
        const message = phase === "complete"
          ? "项目刷新完成"
          : phase === "write"
            ? "正在写入本地项目库"
            : total
              ? `正在扫描本地项目 ${completed}/${total}`
              : "未发现待扫描条目";
        report({ percent, stage: phase, message, completed, total });
      },
    });
    const removedMessage = synced.removed ? `，已从列表隐藏 ${synced.removed} 条归档或失效记录` : "";
    report({ percent: 100, stage: "complete", message: `刷新完成，共发现 ${synced.threads} 条有效项目${removedMessage}`, completed: synced.threads, total: synced.threads });
    return synced;
  }), "sync"));
  ipcMain.handle("codex-galaxy:save-profile", (_, profile) => result(async () => {
    const saved = await saveProfile(profile, dataPaths);
    const profiles = await publicProfiles(dataPaths);
    return { profile: profiles.profiles.find((item) => item.id === saved.id) };
  }, "save-profile"));
  ipcMain.handle("codex-galaxy:delete-profile", (_, id) => result(async () => {
    const deleted = await deleteProfile(id, dataPaths);
    return { ...deleted, profiles: await publicProfiles(dataPaths) };
  }, "delete-profile"));
  ipcMain.handle("codex-galaxy:clear-profile-key", (_, id) => result(async () => {
    const cleared = await clearApiKey(id, dataPaths);
    return { ...cleared, profiles: await publicProfiles(dataPaths) };
  }, "clear-profile-key"));
  ipcMain.handle("codex-galaxy:test-profile", (_, id) => result(() => testApiProfile(id, dataPaths, {
    fetcher: (url, options) => net.fetch(url, options),
  }), "test-profile"));
  ipcMain.handle("codex-galaxy:start-audit", (event, request) => result(() => {
    const taskId = `audit-${process.pid}-${Date.now()}-${++auditTaskSequence}`;
    const sender = event.sender;
    const queuedAhead = auditQueue.length + runningAuditTasks;
    const estimatedTotalMs = auditEstimateMs() * (Math.floor(queuedAhead / MAX_CONCURRENT_AUDITS) + 1);
    auditTasks.set(taskId, {
      sender,
      request,
      status: "queued",
      progress: {
        percent: 0,
        stage: "queued",
        message: queuedAhead >= MAX_CONCURRENT_AUDITS ? "已加入后台检测队列" : "正在准备后台检测",
        estimatedRemainingMs: estimatedTotalMs,
      },
    });
    auditQueue.push(taskId);
    auditCompletionPending = false;
    updateGatewayTray();
    pumpAuditQueue();
    return { taskId, estimatedTotalMs, queued: queuedAhead >= MAX_CONCURRENT_AUDITS };
  }, "start-audit"));
  ipcMain.handle("codex-galaxy:get-rankings", (_, request) => result(() => fetchRelayRankings({
    sort: request?.sort,
    model: request?.model,
    fetcher: (url, options) => net.fetch(url, options),
  }), "get-rankings"));
  ipcMain.handle("codex-galaxy:get-openai-status", () => result(() => fetchOpenAIStatus({ settingsFile: dataPaths.settings, fetcher: (url, options) => net.fetch(url, options) }), "get-openai-status"));
  ipcMain.handle("codex-galaxy:set-openai-status-pinned", (_, component) => result(() => setOpenAIStatusSettings(dataPaths.settings, component), "set-openai-status-pinned"));
  ipcMain.handle("codex-galaxy:open-openai-status", () => result(() => shell.openExternal(OPENAI_STATUS_PAGE), "open-openai-status"));
  ipcMain.handle("codex-galaxy:capture-profile", (_, id) => result(async () => {
    const captured = await captureCurrent(codexPaths, await profileForSwitch(id, dataPaths), dataPaths.vault);
    await setCurrent(id, dataPaths);
    return captured;
  }, "capture-profile"));
  ipcMain.handle("codex-galaxy:switch-profile", (event, request) => result(() => exclusiveSwitch(async () => {
    const id = typeof request === "string" ? request : request?.profileId;
    if (!id) throw new Error("请选择要切换的账号。");
    const report = progressReporter(event, request?.operationId);
    if (!await confirmRunningCodexSwitch(event)) return { cancelled: true };
    const threadId = await latestCodexThreadId(codexPaths.home);
    return switchAccountTransaction({
      profileId: id,
      threadId,
      codexPaths,
      dataPaths,
      stopCodexDesktop: stopCodexDesktopSafely,
      launch: (profile, resumeThreadId) => resumeThreadInCodex(profile, resumeThreadId),
      bootstrapOfficial: bootstrapOfficialCodex,
      restoreLaunch: (profile, resumeThreadId) => resumeThreadInCodex(profile, resumeThreadId),
      prepareRuntime: prepareProfileRuntime,
      launchVerificationDelayMs: 500,
      launchVerificationTimeoutMs: 8000,
      launchVerificationPollIntervalMs: 100,
      onProgress: report,
    });
  }), "switch-profile"));
  ipcMain.handle("codex-galaxy:get-diagnostic-log", () => result(() => readDiagnosticLog(dataPaths.root), "get-diagnostic-log"));
  ipcMain.handle("codex-galaxy:open-diagnostic-log", () => result(async () => {
    const file = diagnosticLogPath(dataPaths.root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "", { encoding: "utf8", flag: "a" });
    const openError = await shell.openPath(file);
    if (openError) throw new Error("无法打开本地日志文件。");
    return { path: file };
  }, "open-diagnostic-log"));
  ipcMain.handle("codex-galaxy:get-thread", (_, id) => result(async () => {
    const thread = await libraryThread(id);
    const health = await diagnoseThreadRollout({ codexHome: codexPaths.home, thread });
    const detail = health.status === "repairable" || health.status === "blocked"
      ? { ...thread, messages: [] }
      : await readThreadDetail(thread, codexPaths.home);
    return { ...detail, health, codexRunning: (await findCodexWriterProcesses()).length > 0 };
  }));
  ipcMain.handle("codex-galaxy:repair-thread", (_, id) => result(() => exclusiveRepair(async () => {
    await assertCodexWritersStopped();
    const thread = await libraryThread(id);
    const repaired = await repairThreadRollout({
      codexHome: codexPaths.home,
      thread,
      onBeforeCommit: assertCodexWritersStopped,
    });
    const detail = await readThreadDetail(thread, codexPaths.home);
    return {
      thread: { ...detail, health: repaired.diagnosis },
      backupFile: repaired.backupFile,
      warning: repaired.warning || null,
    };
  })));
  ipcMain.handle("codex-galaxy:launch-thread", (_, id) => result(() => exclusiveLaunch(() => launchThread(id))));
  ipcMain.handle("codex-galaxy:switch-and-launch", (event, request) => result(() => exclusiveSwitch(async () => {
    if (!request?.profileId || !request?.threadId) throw new Error("账号和线程不能为空。");
    await launchableThread(request.threadId);
    const report = progressReporter(event, request.operationId);
    if (!await confirmRunningCodexSwitch(event)) return { cancelled: true };
    return switchAccountTransaction({
      profileId: request.profileId,
      threadId: request.threadId,
      codexPaths,
      dataPaths,
      stopCodexDesktop: stopCodexDesktopSafely,
      launch: (profile) => resumeThreadInCodex(profile, request.threadId),
      bootstrapOfficial: bootstrapOfficialCodex,
      restoreLaunch: (profile, resumeThreadId) => resumeThreadInCodex(profile, resumeThreadId),
      prepareRuntime: prepareProfileRuntime,
      launchMessage: "正在打开该项目线程",
      launchVerificationDelayMs: 500,
      launchVerificationTimeoutMs: 8000,
      launchVerificationPollIntervalMs: 100,
      onProgress: report,
    });
  }), "switch-and-launch"));
  ipcMain.handle("codex-galaxy:copy-text", (_, text) => result(() => clipboard.writeText(String(text))));
  ipcMain.handle("codex-galaxy:install-local-plugin", async (event) => result(async () => {
    const owner = BrowserWindow.fromWebContents(event.sender) || undefined;
    const picked = await dialog.showOpenDialog(owner, { title: "选择 Codex 插件目录", properties: ["openDirectory"] });
    if (picked.canceled || !picked.filePaths[0]) return { cancelled: true };
    const installed = await installLocalPlugin(codexPaths.home, picked.filePaths[0]);
    return { installed };
  }));
  ipcMain.handle("codex-galaxy:expand-plugin-marketplace", async (event) => result(async () => {
    const owner = BrowserWindow.fromWebContents(event.sender) || undefined;
    const picked = await dialog.showOpenDialog(owner, {
      title: "选择本地插件市场目录",
      properties: ["openDirectory"],
    });
    if (picked.canceled || !picked.filePaths[0]) return { cancelled: true };
    return expandMarketplace(codexPaths.home, picked.filePaths[0]);
  }));
  ipcMain.handle("codex-galaxy:add-plugin-marketplace", (_, source) => result(async () => addMarketplace({ codexHome: codexPaths.home, cli: await findCodexCli(), source })));
  ipcMain.handle("codex-galaxy:automation-preview", () => result(() => previewCompletedAutomations(codexPaths.home)));
  ipcMain.handle("codex-galaxy:automation-cleanup", () => result(() => cleanupCompletedAutomations(codexPaths.home, dataPaths.settings, { force: true })));
  ipcMain.handle("codex-galaxy:automation-settings", (_, patch) => result(() => setAutomationSettings(dataPaths.settings, patch)));
  ipcMain.handle("codex-galaxy:data-cleanup-preview", () => result(async () => {
    const [projects, automations, running] = await Promise.all([
      previewInvalidProjects(codexPaths.home, dataPaths.library),
      previewCompletedAutomations(codexPaths.home),
      findCodexWriterProcesses(),
    ]);
    return { projects, automations, codexRunning: running.length > 0 };
  }));
  ipcMain.handle("codex-galaxy:data-cleanup", (event, request) => result(() => exclusiveCleanup(async () => {
    const cleanProjects = request?.projects === true;
    const cleanAutomations = request?.automations === true;
    if (!cleanProjects && !cleanAutomations) throw new Error("请选择至少一种要清理的数据。");
    const report = progressReporter(event, request?.operationId, "codex-galaxy:cleanup-progress");
    const running = cleanProjects ? await findCodexWriterProcesses() : [];
    const reopenCodex = running.length > 0;
    let reopenedCodex = false;
    if (reopenCodex) {
      report({ percent: 2, stage: "stop", message: "正在安全关闭 Codex，准备清理项目数据库" });
      await stopCodexDesktopSafely();
    }
    try {
      let automationResult = null;
      let projectResult = null;
      if (cleanAutomations) {
        report({ percent: cleanProjects ? 5 : 15, stage: "automations", message: "正在备份并清理已完成自动化历史" });
        automationResult = await cleanupCompletedAutomations(codexPaths.home, dataPaths.settings, { force: true });
      }
      if (cleanProjects) {
        projectResult = await cleanupInvalidProjects(codexPaths.home, dataPaths.library, {
          onProgress: (progress) => {
            let percent = 12;
            let message = "正在备份项目数据库";
            if (progress.phase === "compress") {
              const ratio = progress.bytesTotal ? Math.min(1, Number(progress.bytesCompleted || 0) / Number(progress.bytesTotal)) : 0;
              percent = 12 + Math.floor(ratio * 58);
              message = `正在压缩备份归档会话${progress.current ? `：${progress.current}` : ""}`;
            } else if (progress.phase === "database") {
              percent = 76;
              message = `正在清理数据库索引${progress.current ? `：${progress.current}` : ""}`;
            } else if (progress.phase === "index") {
              percent = 84;
              message = "正在清理 Codex 项目名称索引";
            } else if (progress.phase === "library") {
              percent = 88;
              message = "正在清理 Galaxy 项目列表";
            } else if (progress.phase === "remove") {
              percent = 92;
              message = `正在删除已完成备份的归档文件${progress.current ? `：${progress.current}` : ""}`;
            } else if (progress.phase === "complete") {
              percent = 94;
              message = "无效项目数据清理完成";
            }
            report({ percent, stage: progress.phase, message });
          },
        });
        const { data } = await loadProfiles(dataPaths);
        report({ percent: 95, stage: "refresh", message: "正在重建有效项目列表" });
        await syncConversations({
          codexHome: codexPaths.home,
          libraryFile: dataPaths.library,
          accountId: data.currentId,
        });
      }
      if (reopenCodex) {
        report({ percent: 98, stage: "launch", message: "清理完成，正在重新打开 Codex" });
        await openCodexDesktop();
        reopenedCodex = true;
      }
      report({ percent: 100, stage: "complete", message: "数据清理完成" });
      return { projects: projectResult, automations: automationResult, reopenedCodex };
    } catch (error) {
      if (reopenCodex && !reopenedCodex) {
        try {
          report({ percent: 98, stage: "launch", message: "清理未完成，正在恢复打开 Codex" });
          await openCodexDesktop();
          reopenedCodex = true;
        } catch (launchError) {
          throw new Error(`${error instanceof Error ? error.message : String(error)}；Codex 重新打开失败：${launchError instanceof Error ? launchError.message : String(launchError)}`);
        }
      }
      throw error;
    }
  })));
}

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  const window = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: "#090c12",
    title: "Codex Galaxy",
    icon: path.join(appRoot, "build", "icon.png"),
    webPreferences: {
      preload: path.join(appRoot, "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.removeMenu();
  mainWindow = window;
  window.once("ready-to-show", () => {
    if (!window.isVisible()) focusMainWindow(window);
  });
  window.loadFile(path.join(appRoot, "public", "index.html")).then(() => {
    if (!window.isDestroyed() && !window.isVisible()) focusMainWindow(window);
  }).catch(() => {
    if (!window.isDestroyed() && !quitting) {
      dialog.showErrorBox("Codex Galaxy 启动失败", "无法加载主窗口，请重新启动或覆盖安装。");
      window.destroy();
    }
  });
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      void quitFromTray();
    }
  });
  window.on("closed", () => { if (mainWindow === window) mainWindow = null; });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  return window;
}

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (!argv.includes(gatewayLoginArgs[0])) showMainWindow();
  });
  app.whenReady().then(async () => {
    if (safeStorage.isEncryptionAvailable()) {
      setPlatformSecretProvider({
        scheme: process.platform === "darwin" ? "keychain" : "os-crypt",
        encrypt: (value) => safeStorage.encryptString(value).toString("base64"),
        decrypt: (value) => safeStorage.decryptString(Buffer.from(value, "base64")),
      });
    }
    registerHandlers();
    gatewayStartup = (async () => {
      const stopped = await stopOwnedGatewayHost(dataPaths.root);
      if (stopped.timedOut) throw new Error("原有后台网关尚未退出，未启动第二个网关。");
      await restoreCurrentApiGateway();
    })().catch((error) => {
      gatewayStartupError = error instanceof Error ? error.message : String(error);
    }).finally(() => {
      gatewayStartup = null;
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send("codex-galaxy:gateway-ready");
      }
    });
    void diagnostics.info("app-started", "Codex Galaxy started", {
      platform: process.platform,
      arch: process.arch,
    }).catch(() => {});
    if (!gatewayOnlyLaunch) {
      createWindow();
      startCodexVersionOverlay();
    } else {
      await gatewayStartup;
      if (!responsesGateway.status.running && !mainWindow) { app.quit(); return; }
    }
    startUpdateChecks();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox("Codex Galaxy 启动失败", message);
    app.quit();
  });
}

app.on("before-quit", (event) => {
  if (hasSingleInstanceLock && !quitting && (mainWindow || gatewayStartup || responsesGateway.status.running || auditTasks.size)) {
    event.preventDefault();
    void quitFromTray();
    return;
  }
  quitting = true;
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
    updateCheckTimer = null;
  }
  destroyCodexVersionOverlay();
});

app.on("will-quit", () => {
  if (!gatewayHandoffCompleted) responsesGateway.stop().catch(() => {});
});

app.on("window-all-closed", () => {
  if (auditTasks.size > 0 || (responsesGateway.status.running && responsesGateway.status.runtimeMode === "gateway")) return;
  if (process.platform !== "darwin") app.quit();
});
