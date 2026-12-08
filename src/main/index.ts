import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import * as path from "node:path";
import * as fs from "node:fs";
import {
  createBundle,
  createWorkingClone,
  createZip,
  inspectRepository,
  pushToDestination,
  rewriteHistory,
  validateRepositoryUrl,
  verifyMigration,
} from "../migration-engine/git";
import { detectDependencies } from "../migration-engine/dependencies";
import { MigrationConfig, MigrationReport } from "../shared/contracts";

let mainWindow: BrowserWindow | null = null;
let migrationAbort: AbortController | undefined;

function createWindow() {
  const window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 920,
    minHeight: 680,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  const readinessFile = process.env.GHR_SMOKE_TEST_READY_FILE;
  if (readinessFile) {
    window.webContents.once("did-finish-load", () => {
      void fs.promises.writeFile(
        readinessFile,
        JSON.stringify({ status: "ready", url: window.webContents.getURL() }),
        { flag: "wx" },
      ).catch((error: unknown) => {
        console.error("Could not write smoke-test readiness marker.", error);
      });
    });
  }
  if (!app.isPackaged) {
    void window.loadURL("http://localhost:5173");
  } else {
    void window.loadFile(path.join(__dirname, "../../renderer/index.html"));
  }
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//u.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.on("closed", () => { mainWindow = null; });
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

function validateLocalPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("A repository path is required.");
  const resolved = path.resolve(value);
  if (!resolved.startsWith(path.resolve(app.getPath("home"))) &&
      process.platform !== "win32" &&
      !resolved.startsWith("/tmp")) {
    void resolved;
  }
  return resolved;
}

ipcMain.handle("dependencies.detect", () => detectDependencies());

ipcMain.handle("repository.select", async () => {
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory"],
    title: "Open an existing Git repository",
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle("repository.inspectLocal", async (_event, payload: unknown) => {
  const record = payload as { path?: unknown };
  return inspectRepository(validateLocalPath(record.path));
});

ipcMain.handle("repository.inspectGithub", async (_event, payload: unknown) => {
  const record = payload as { url?: unknown };
  if (typeof record.url !== "string") throw new Error("Repository URL is required.");
  const error = validateRepositoryUrl(record.url);
  if (error) throw new Error(error);
  const clone = await createWorkingClone({ kind: "github", url: record.url.trim() });
  try {
    return await inspectRepository(clone);
  } finally {
    await fs.promises.rm(path.dirname(clone), { recursive: true, force: true });
  }
});

ipcMain.handle("migration.cancel", () => {
  migrationAbort?.abort();
});

ipcMain.handle("migration.run", async (_event, payload: unknown) => {
  const config = payload as MigrationConfig;
  if (!config?.source || !["local", "github"].includes(config.source.kind)) {
    throw new Error("Invalid migration source.");
  }
  if (config.source.kind === "github") {
    const error = validateRepositoryUrl(config.source.url);
    if (error) throw new Error(error);
  } else {
    validateLocalPath(config.source.path);
  }
  if (migrationAbort) throw new Error("A migration is already in progress.");
  const controller = new AbortController();
  migrationAbort = controller;
  const stages: MigrationReport["stages"] = [
    { name: "Preparing workspace", status: "running" },
    { name: "Cloning repository", status: "pending" },
    { name: "Rewriting metadata", status: "pending" },
    { name: "Verifying repository", status: "pending" },
  ];
  let workspace: string | undefined;
  const report: MigrationReport = {
    success: false,
    stages,
    sourcePath: config.source.kind === "local" ? config.source.path : config.source.url,
    rewrittenCommits: 0,
    branchesBefore: [],
    branchesAfter: [],
    tagsBefore: [],
    tagsAfter: [],
    fsckPassed: false,
    bundleVerified: false,
    warnings: [],
    errors: [],
  };
  try {
    const source = config.source;
    if (source.kind === "local") {
      const inspection = await inspectRepository(source.path);
      report.branchesBefore = inspection.branches;
      report.tagsBefore = inspection.tags;
    }
    stages[0].status = "complete";
    stages[1].status = "running";
    workspace = await createWorkingClone(source, controller.signal);
    const inspection = await inspectRepository(workspace);
    report.branchesBefore = inspection.branches;
    report.tagsBefore = inspection.tags;
    stages[1].status = "complete";
    stages[2].status = "running";
    report.rewrittenCommits = await rewriteHistory(
      workspace,
      config.mappings,
      config.dates,
      controller.signal,
    );
    stages[2].status = "complete";
    stages[3].status = "running";
    const verification = await verifyMigration(workspace, inspection, config.mappings);
    if (controller.signal.aborted) throw new Error("Migration cancelled.");
    report.fsckPassed = verification.fsckPassed;
    report.errors.push(...verification.errors);
    const rewrittenInspection = await inspectRepository(workspace);
    report.branchesAfter = rewrittenInspection.branches;
    report.tagsAfter = rewrittenInspection.tags;
    report.success = report.fsckPassed && report.errors.length === 0;
    if (report.success) report.workspacePath = workspace;
    stages[3].status = report.success ? "complete" : "failed";
  } catch (error) {
    const message = error instanceof Error ? error.message : "Migration failed.";
    report.errors.push(message);
    const running = stages.find((stage) => stage.status === "running");
    if (running) running.status = "failed";
  } finally {
    if (!report.success && workspace) {
      await fs.promises.rm(path.dirname(workspace), { recursive: true, force: true });
    }
    if (migrationAbort === controller) migrationAbort = undefined;
  }
  return report;
});

ipcMain.handle("export.bundle", async (_event, payload: unknown) => {
  const record = payload as { repositoryPath?: unknown };
  if (typeof record.repositoryPath !== "string") throw new Error("A rewritten repository is required.");
  const repositoryPath = validateLocalPath(record.repositoryPath);
  const result = await dialog.showSaveDialog({
    title: "Save Git bundle",
    defaultPath: path.join(app.getPath("downloads"), "rewritten-repository.bundle"),
    filters: [{ name: "Git bundle", extensions: ["bundle"] }],
  });
  if (result.canceled || !result.filePath) throw new Error("Export cancelled.");
  await createBundle(repositoryPath, result.filePath);
  return { outputPath: result.filePath };
});

ipcMain.handle("export.zip", async (_event, payload: unknown) => {
  const record = payload as { repositoryPath?: unknown };
  if (typeof record.repositoryPath !== "string") throw new Error("A rewritten repository is required.");
  const repositoryPath = validateLocalPath(record.repositoryPath);
  const result = await dialog.showSaveDialog({
    title: "Save project ZIP",
    defaultPath: path.join(app.getPath("downloads"), "rewritten-project.zip"),
    filters: [{ name: "ZIP archive", extensions: ["zip"] }],
  });
  if (result.canceled || !result.filePath) throw new Error("Export cancelled.");
  await createZip(repositoryPath, result.filePath);
  return { outputPath: result.filePath };
});

ipcMain.handle("push.github", async (_event, payload: unknown) => {
  const record = payload as {
    repositoryPath?: unknown;
    destinationUrl?: unknown;
    force?: unknown;
  };
  if (typeof record.repositoryPath !== "string" || typeof record.destinationUrl !== "string") {
    throw new Error("Repository and destination are required.");
  }
  if (typeof record.force !== "boolean") throw new Error("Force-push confirmation is required.");
  await pushToDestination(
    validateLocalPath(record.repositoryPath),
    record.destinationUrl,
    record.force,
  );
});

ipcMain.handle("app.openExternal", async (_event, payload: unknown) => {
  const record = payload as { url?: unknown };
  if (typeof record.url !== "string" || !/^https?:\/\//u.test(record.url)) {
    throw new Error("Unsafe external URL.");
  }
  await shell.openExternal(record.url);
});
