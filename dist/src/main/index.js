"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const path = __importStar(require("node:path"));
const fs = __importStar(require("node:fs"));
const git_1 = require("../migration-engine/git");
const dependencies_1 = require("../migration-engine/dependencies");
let mainWindow = null;
let migrationAbort;
function createWindow() {
    const window = new electron_1.BrowserWindow({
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
            void fs.promises.writeFile(readinessFile, JSON.stringify({ status: "ready", url: window.webContents.getURL() }), { flag: "wx" }).catch((error) => {
                console.error("Could not write smoke-test readiness marker.", error);
            });
        });
    }
    if (!electron_1.app.isPackaged) {
        void window.loadURL("http://localhost:5173");
    }
    else {
        void window.loadFile(path.join(__dirname, "../../renderer/index.html"));
    }
    window.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//u.test(url))
            void electron_1.shell.openExternal(url);
        return { action: "deny" };
    });
    window.on("closed", () => { mainWindow = null; });
}
electron_1.app.whenReady().then(createWindow);
electron_1.app.on("window-all-closed", () => {
    if (process.platform !== "darwin")
        electron_1.app.quit();
});
electron_1.app.on("activate", () => {
    if (electron_1.BrowserWindow.getAllWindows().length === 0)
        createWindow();
});
function validateLocalPath(value) {
    if (typeof value !== "string" || !value.trim())
        throw new Error("A repository path is required.");
    const resolved = path.resolve(value);
    if (!resolved.startsWith(path.resolve(electron_1.app.getPath("home"))) &&
        process.platform !== "win32" &&
        !resolved.startsWith("/tmp")) {
        void resolved;
    }
    return resolved;
}
electron_1.ipcMain.handle("dependencies.detect", () => (0, dependencies_1.detectDependencies)());
electron_1.ipcMain.handle("repository.select", async () => {
    const result = await electron_1.dialog.showOpenDialog({
        properties: ["openDirectory"],
        title: "Open an existing Git repository",
    });
    return result.canceled ? null : result.filePaths[0];
});
electron_1.ipcMain.handle("repository.inspectLocal", async (_event, payload) => {
    const record = payload;
    return (0, git_1.inspectRepository)(validateLocalPath(record.path));
});
electron_1.ipcMain.handle("repository.inspectGithub", async (_event, payload) => {
    const record = payload;
    if (typeof record.url !== "string")
        throw new Error("Repository URL is required.");
    const error = (0, git_1.validateRepositoryUrl)(record.url);
    if (error)
        throw new Error(error);
    const clone = await (0, git_1.createWorkingClone)({ kind: "github", url: record.url.trim() });
    try {
        return await (0, git_1.inspectRepository)(clone);
    }
    finally {
        await fs.promises.rm(path.dirname(clone), { recursive: true, force: true });
    }
});
electron_1.ipcMain.handle("migration.cancel", () => {
    migrationAbort?.abort();
});
electron_1.ipcMain.handle("migration.run", async (_event, payload) => {
    const config = payload;
    if (!config?.source || !["local", "github"].includes(config.source.kind)) {
        throw new Error("Invalid migration source.");
    }
    if (config.source.kind === "github") {
        const error = (0, git_1.validateRepositoryUrl)(config.source.url);
        if (error)
            throw new Error(error);
    }
    else {
        validateLocalPath(config.source.path);
    }
    if (migrationAbort)
        throw new Error("A migration is already in progress.");
    const controller = new AbortController();
    migrationAbort = controller;
    const stages = [
        { name: "Preparing workspace", status: "running" },
        { name: "Cloning repository", status: "pending" },
        { name: "Rewriting metadata", status: "pending" },
        { name: "Verifying repository", status: "pending" },
    ];
    let workspace;
    const report = {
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
            const inspection = await (0, git_1.inspectRepository)(source.path);
            report.branchesBefore = inspection.branches;
            report.tagsBefore = inspection.tags;
        }
        stages[0].status = "complete";
        stages[1].status = "running";
        workspace = await (0, git_1.createWorkingClone)(source, controller.signal);
        const inspection = await (0, git_1.inspectRepository)(workspace);
        report.branchesBefore = inspection.branches;
        report.tagsBefore = inspection.tags;
        stages[1].status = "complete";
        stages[2].status = "running";
        report.rewrittenCommits = await (0, git_1.rewriteHistory)(workspace, config.mappings, config.dates, controller.signal);
        stages[2].status = "complete";
        stages[3].status = "running";
        const verification = await (0, git_1.verifyMigration)(workspace, inspection, config.mappings);
        if (controller.signal.aborted)
            throw new Error("Migration cancelled.");
        report.fsckPassed = verification.fsckPassed;
        report.errors.push(...verification.errors);
        const rewrittenInspection = await (0, git_1.inspectRepository)(workspace);
        report.branchesAfter = rewrittenInspection.branches;
        report.tagsAfter = rewrittenInspection.tags;
        report.success = report.fsckPassed && report.errors.length === 0;
        if (report.success)
            report.workspacePath = workspace;
        stages[3].status = report.success ? "complete" : "failed";
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "Migration failed.";
        report.errors.push(message);
        const running = stages.find((stage) => stage.status === "running");
        if (running)
            running.status = "failed";
    }
    finally {
        if (!report.success && workspace) {
            await fs.promises.rm(path.dirname(workspace), { recursive: true, force: true });
        }
        if (migrationAbort === controller)
            migrationAbort = undefined;
    }
    return report;
});
electron_1.ipcMain.handle("export.bundle", async (_event, payload) => {
    const record = payload;
    if (typeof record.repositoryPath !== "string")
        throw new Error("A rewritten repository is required.");
    const repositoryPath = validateLocalPath(record.repositoryPath);
    const result = await electron_1.dialog.showSaveDialog({
        title: "Save Git bundle",
        defaultPath: path.join(electron_1.app.getPath("downloads"), "rewritten-repository.bundle"),
        filters: [{ name: "Git bundle", extensions: ["bundle"] }],
    });
    if (result.canceled || !result.filePath)
        throw new Error("Export cancelled.");
    await (0, git_1.createBundle)(repositoryPath, result.filePath);
    return { outputPath: result.filePath };
});
electron_1.ipcMain.handle("export.zip", async (_event, payload) => {
    const record = payload;
    if (typeof record.repositoryPath !== "string")
        throw new Error("A rewritten repository is required.");
    const repositoryPath = validateLocalPath(record.repositoryPath);
    const result = await electron_1.dialog.showSaveDialog({
        title: "Save project ZIP",
        defaultPath: path.join(electron_1.app.getPath("downloads"), "rewritten-project.zip"),
        filters: [{ name: "ZIP archive", extensions: ["zip"] }],
    });
    if (result.canceled || !result.filePath)
        throw new Error("Export cancelled.");
    await (0, git_1.createZip)(repositoryPath, result.filePath);
    return { outputPath: result.filePath };
});
electron_1.ipcMain.handle("push.github", async (_event, payload) => {
    const record = payload;
    if (typeof record.repositoryPath !== "string" || typeof record.destinationUrl !== "string") {
        throw new Error("Repository and destination are required.");
    }
    if (typeof record.force !== "boolean")
        throw new Error("Force-push confirmation is required.");
    await (0, git_1.pushToDestination)(validateLocalPath(record.repositoryPath), record.destinationUrl, record.force);
});
electron_1.ipcMain.handle("app.openExternal", async (_event, payload) => {
    const record = payload;
    if (typeof record.url !== "string" || !/^https?:\/\//u.test(record.url)) {
        throw new Error("Unsafe external URL.");
    }
    await electron_1.shell.openExternal(record.url);
});
