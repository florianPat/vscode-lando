/**
 * Editor Integration Commands
 *
 * Xdebug launch configuration and toggle, settings for PHP language servers,
 * PHPUnit, PHPStan and Symfony Language Tools, and database import, export
 * and connection.
 *
 * @module commands/editorIntegration
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { CommandDependencies } from "../types";
import { LandoApp } from "../landoAppDetector";
import { getLandoAvailableTooling, runLandoToolingCommand } from "../helpers/lando";
import {
  LandoProject,
  PhpRuntime,
  DEFAULT_XDEBUG_PORT,
  dockerExecArgs,
  inspectLandoProject,
  isStepDebuggingOn,
  probePhp,
  toRemotePath,
} from "../landoProject";
import {
  EXTENSIONS,
  LaunchConfiguration,
  SymfonyProject,
  buildSymfonyLspConfig,
  buildXdebugLaunchConfiguration,
  detectKernelEntryPoint,
  devsensePhpunitSettings,
  phpVersionSettings,
  phpstanSettings,
  phpunitSettings,
  requiresSymfonyFramework,
  toolingCommandName,
  upsertLaunchConfiguration,
  xdebugToolingSnippet,
} from "../editorIntegration";
import { generateConnectionStrings, isSupportedDatabaseType } from "../connectionString";

function isInstalled(id: string): boolean {
  return vscode.extensions.getExtension(id) !== undefined;
}

async function inspectActiveApp(deps: CommandDependencies): Promise<LandoProject | undefined> {
  const app = deps.getActiveApp();
  if (!app) {
    vscode.window.showErrorMessage("No active Lando app selected");
    return undefined;
  }
  try {
    return await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Inspecting Lando app ${app.name}…` },
      () => inspectLandoProject(app, vscode.workspace.getConfiguration("lando").get<string>("php.service") || undefined)
    );
  } catch (error) {
    deps.outputChannel.appendLine(`Could not inspect ${app.name}: ${error}`);
    vscode.window.showErrorMessage(`Could not read lando info for ${app.name}. See the Lando output for details.`);
    return undefined;
  }
}

async function requireRunningPhp(deps: CommandDependencies): Promise<LandoProject | undefined> {
  const project = await inspectActiveApp(deps);
  if (!project) {
    return undefined;
  }
  if (!project.phpService) {
    vscode.window.showErrorMessage(
      `No PHP service found in ${project.app.name}. Set lando.php.service to the service that runs PHP.`
    );
    return undefined;
  }
  if (!project.container) {
    vscode.window.showErrorMessage(`Start ${project.app.name} first: the PHP container is not running.`);
    return undefined;
  }
  return project;
}

async function tryProbePhp(project: LandoProject, deps: CommandDependencies): Promise<PhpRuntime | undefined> {
  if (!project.container) {
    return undefined;
  }
  try {
    return await probePhp(project);
  } catch (error) {
    deps.outputChannel.appendLine(`Could not read PHP settings in ${project.container}: ${error}`);
    return undefined;
  }
}

async function writeXdebugLaunchConfiguration(project: LandoProject, runtime: PhpRuntime | undefined): Promise<void> {
  const folder = project.app.workspaceFolder;
  const port = runtime?.clientPort ?? DEFAULT_XDEBUG_PORT;
  const launch = vscode.workspace.getConfiguration("launch", folder.uri);
  const configurations = launch.get<LaunchConfiguration[]>("configurations") ?? [];
  const configuration = buildXdebugLaunchConfiguration(project.mappings, folder.uri.fsPath, port);
  await launch.update(
    "configurations",
    upsertLaunchConfiguration(configurations, configuration),
    vscode.ConfigurationTarget.WorkspaceFolder
  );
  if (!launch.get("version")) {
    await launch.update("version", "0.2.0", vscode.ConfigurationTarget.WorkspaceFolder);
  }
}

function describeRuntime(runtime: PhpRuntime | undefined): string {
  if (!runtime) {
    return "PHP settings unknown";
  }
  if (!runtime.xdebugLoaded) {
    return `PHP ${runtime.version}, Xdebug not loaded`;
  }
  return `PHP ${runtime.version}, Xdebug mode "${runtime.xdebugMode || "off"}" on port ${runtime.clientPort}`;
}

async function availableToolingNames(app: LandoApp, deps: CommandDependencies): Promise<Set<string>> {
  const custom = (app.tooling ?? []).map(t => toolingCommandName(t.name));
  const provided = (await getLandoAvailableTooling(app.rootPath, deps.outputChannel)).map(t => toolingCommandName(t.name));
  return new Set([...custom, ...provided]);
}

/** Finds Symfony applications at the app root and at every mounted directory */
function findSymfonyProjects(project: LandoProject, workspaceRoot: string, phpCommandFor: (remoteRoot: string) => string[]): SymfonyProject[] {
  const candidates = [project.app.rootPath, ...project.mappings.map(m => m.local)]
    .filter((dir, index, all) => all.indexOf(dir) === index);
  const projects: SymfonyProject[] = [];
  for (const dir of candidates) {
    const composerPath = path.join(dir, "composer.json");
    const remoteRoot = toRemotePath(dir, project.mappings);
    if (!remoteRoot || !fs.existsSync(composerPath)) {
      continue;
    }
    if (!requiresSymfonyFramework(fs.readFileSync(composerPath, "utf8"))) {
      continue;
    }
    const relativeRoot = path.relative(workspaceRoot, dir).split(path.sep).join("/") || ".";
    const read = (relative: string) => {
      try {
        return fs.readFileSync(path.join(dir, relative), "utf8");
      } catch {
        return undefined;
      }
    };
    projects.push({ relativeRoot, remoteRoot, phpCommand: phpCommandFor(remoteRoot), kernel: detectKernelEntryPoint(read) });
  }
  return projects;
}

async function updateSettings(folder: vscode.WorkspaceFolder, settings: Record<string, unknown>): Promise<void> {
  for (const [key, value] of Object.entries(settings)) {
    const dot = key.indexOf(".");
    await vscode.workspace
      .getConfiguration(key.slice(0, dot), folder.uri)
      .update(key.slice(dot + 1), value, vscode.ConfigurationTarget.WorkspaceFolder);
  }
}

interface IntegrationItem extends vscode.QuickPickItem {
  apply: () => Promise<void>;
  /** Items for the same extension exclude each other */
  tool?: string;
}

async function configureEditorIntegration(deps: CommandDependencies): Promise<void> {
  const project = await requireRunningPhp(deps);
  if (!project) {
    return;
  }
  const folder = project.app.workspaceFolder;
  const workspaceRoot = folder.uri.fsPath;
  const appRoot = project.app.rootPath;
  const runtime = await tryProbePhp(project, deps);
  const items: IntegrationItem[] = [];

  items.push({
    label: "Xdebug launch configuration",
    description: `port ${runtime?.clientPort ?? DEFAULT_XDEBUG_PORT}, ${project.mappings.length} path mapping(s)`,
    picked: true,
    apply: () => writeXdebugLaunchConfiguration(project, runtime),
  });

  const installed = { devsense: isInstalled(EXTENSIONS.devsense), intelephense: isInstalled(EXTENSIONS.intelephense) };
  if (runtime && (installed.devsense || installed.intelephense)) {
    const settings = phpVersionSettings(runtime.version, installed);
    items.push({
      label: "PHP version for the language server",
      description: Object.entries(settings).map(([k, v]) => `${k}: ${v}`).join(", "),
      picked: true,
      apply: () => updateSettings(folder, settings),
    });
  }

  // One PHPUnit and one PHPStan setting per workspace folder: offer each directory that has the tool.
  const toolRoots = [appRoot, ...project.mappings.map(m => m.local)].filter((d, i, all) => all.indexOf(d) === i);
  const wrapperActive = /[\\/]bin[\\/]php(\.bat)?$/.test(vscode.workspace.getConfiguration("php", folder.uri).get<string>("executablePath") ?? "");
  const tools: Array<{
    label: string;
    id: string;
    group: string;
    bin: string;
    env: Record<string, string>;
    note?: string;
    build: typeof phpunitSettings;
  }> = [
    { label: "PHPUnit test explorer (recca0120)", id: EXTENSIONS.phpunit, group: "phpunit", bin: "vendor/bin/phpunit", env: {}, build: phpunitSettings },
    {
      label: "PHPUnit test explorer (DEVSENSE)",
      id: EXTENSIONS.devsense,
      group: "phpunit",
      bin: "vendor/bin/phpunit",
      env: {},
      note: wrapperActive ? "through the Lando PHP wrapper" : "needs the Lando PHP interpreter enabled",
      build: (_exec, _remote, root, dir) => devsensePhpunitSettings(root, dir),
    },
    { label: "PHPStan", id: EXTENSIONS.phpstan, group: "phpstan", bin: "vendor/bin/phpstan", env: { XDEBUG_MODE: "off" }, build: phpstanSettings },
  ];
  for (const tool of tools) {
    if (!isInstalled(tool.id)) {
      continue;
    }
    const roots = toolRoots.filter(dir => toRemotePath(dir, project.mappings) && fs.existsSync(path.join(dir, tool.bin)));
    for (const dir of roots) {
      const remote = toRemotePath(dir, project.mappings)!;
      const relative = path.relative(workspaceRoot, dir);
      items.push({
        label: relative ? `${tool.label} (${relative})` : tool.label,
        description: `runs in ${project.container}${tool.note ? ` ${tool.note}` : ""}${roots.length > 1 ? " — pick one directory" : ""}`,
        picked: roots.length === 1 && (tool.id !== EXTENSIONS.devsense || (wrapperActive && !isInstalled(EXTENSIONS.phpunit))),
        tool: tool.group,
        apply: () => updateSettings(folder, tool.build(dockerExecArgs(project, { workdir: remote, env: tool.env }), remote, workspaceRoot, dir)),
      });
    }
  }

  const symfonyProjects = findSymfonyProjects(project, workspaceRoot, root =>
    [...dockerExecArgs(project, { workdir: root }), "php"]
  );
  if (symfonyProjects.length > 0) {
    const target = path.join(workspaceRoot, ".symfony-lsp.json");
    const exists = fs.existsSync(target);
    items.push({
      label: "Symfony Language Tools (.symfony-lsp.json)",
      description: `${symfonyProjects.map(p => p.relativeRoot).join(", ")}${exists ? " — replaces the existing file" : ""}`,
      picked: !exists,
      apply: async () => {
        await fs.promises.writeFile(target, JSON.stringify(buildSymfonyLspConfig(symfonyProjects), null, 2) + "\n");
      },
    });
  }

  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: `Configure editor integration for ${project.app.name}`,
    placeHolder: project.mappingsApproximate
      ? "Path mappings are approximate: the container mounts could not be read"
      : "Settings go to this workspace folder",
  });
  if (!picked || picked.length === 0) {
    return;
  }
  const pickedTools = picked.map(item => item.tool).filter(Boolean);
  if (new Set(pickedTools).size !== pickedTools.length) {
    vscode.window.showErrorMessage("PHPUnit and PHPStan can each be set up once per workspace folder: pick one entry of each.");
    return;
  }
  for (const item of picked) {
    await item.apply();
    deps.outputChannel.appendLine(`Configured: ${item.label}`);
  }
  vscode.window.showInformationMessage(`Configured ${picked.length} integration(s) for ${project.app.name}.`);
}

async function configureXdebug(deps: CommandDependencies): Promise<void> {
  const project = await inspectActiveApp(deps);
  if (!project) {
    return;
  }
  if (project.mappings.length === 0) {
    vscode.window.showErrorMessage(`Start ${project.app.name} first: its PHP service is a compose service, so only the running container shows the mounts.`);
    return;
  }
  const runtime = await tryProbePhp(project, deps);
  await writeXdebugLaunchConfiguration(project, runtime);
  const note = project.mappingsApproximate ? " Path mappings are approximate: start the app and run this again." : "";
  vscode.window.showInformationMessage(`Added "Listen for Xdebug (Lando)" to launch.json (${describeRuntime(runtime)}).${note}`);
}

async function toggleXdebug(deps: CommandDependencies): Promise<void> {
  const project = await requireRunningPhp(deps);
  if (!project) {
    return;
  }
  const runtime = await tryProbePhp(project, deps);
  const tooling = await availableToolingNames(project.app, deps);
  const enable = !(runtime && isStepDebuggingOn(runtime));
  const command = enable ? "xdebug-on" : "xdebug-off";

  if (tooling.has(command)) {
    await runLandoToolingCommand(project.app, command, deps.outputChannel);
    return;
  }
  if (tooling.has("xdebug")) {
    await runLandoToolingCommand(project.app, "xdebug", deps.outputChannel, enable ? "debug" : "off");
    return;
  }

  const copy = "Copy tooling snippet";
  const choice = await vscode.window.showInformationMessage(
    `${project.app.name} has no xdebug-on/xdebug-off tooling (${describeRuntime(runtime)}). ` +
      "Add it to the Landofile to switch Xdebug without a rebuild.",
    copy
  );
  if (choice === copy) {
    await vscode.env.clipboard.writeText(xdebugToolingSnippet(project.phpService!.service));
  }
}

async function importDatabase(deps: CommandDependencies): Promise<void> {
  const app = deps.getActiveApp();
  if (!app) {
    vscode.window.showErrorMessage("No active Lando app selected");
    return;
  }
  const files = await vscode.window.showOpenDialog({
    defaultUri: vscode.Uri.file(app.rootPath),
    canSelectMany: false,
    filters: { "SQL dumps": ["sql", "gz", "zip"], "All files": ["*"] },
    title: `Import a database dump into ${app.name}`,
  });
  if (!files || files.length === 0) {
    return;
  }
  const relative = path.relative(app.rootPath, files[0].fsPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    vscode.window.showErrorMessage("lando db-import reads the dump inside the container: pick a file inside the app folder.");
    return;
  }
  await runLandoToolingCommand(app, "db-import", deps.outputChannel, JSON.stringify(relative.split(path.sep).join("/")));
}

async function exportDatabase(deps: CommandDependencies): Promise<void> {
  const app = deps.getActiveApp();
  if (!app) {
    vscode.window.showErrorMessage("No active Lando app selected");
    return;
  }
  await runLandoToolingCommand(app, "db-export", deps.outputChannel);
}

async function openDatabase(deps: CommandDependencies): Promise<void> {
  const project = await inspectActiveApp(deps);
  if (!project) {
    return;
  }
  const candidates = project.services.flatMap(service => {
    const port = service.external_connection?.port;
    if (!isSupportedDatabaseType(service.type) || typeof port !== "string" && typeof port !== "number") {
      return [];
    }
    if (!/^\d+$/.test(String(port))) {
      return [];
    }
    return generateConnectionStrings({
      serviceName: service.service,
      serviceType: service.type,
      creds: service.creds ?? undefined,
      externalConnection: { host: service.external_connection?.host, port: String(port) },
    }).filter(c => c.type === "external");
  });

  if (candidates.length === 0) {
    vscode.window.showInformationMessage(
      `Lando reports no reachable database for ${project.app.name}. ` +
        "Compose services carry no credentials in lando info; start the app or forward the port with portforward."
    );
    return;
  }
  const pick = candidates.length === 1
    ? candidates[0]
    : (await vscode.window.showQuickPick(
        candidates.map(c => ({ label: c.serviceName, description: c.connectionString, candidate: c })),
        { title: "Open which database?" }
      ))?.candidate;
  if (!pick) {
    return;
  }
  const copy = "Copy URL";
  const opened = await vscode.env.openExternal(vscode.Uri.parse(pick.connectionString));
  if (!opened) {
    const choice = await vscode.window.showWarningMessage(`No app opens ${pick.protocol} URLs on this machine.`, copy);
    if (choice === copy) {
      await vscode.env.clipboard.writeText(pick.connectionString);
    }
  }
}

export function registerEditorIntegrationCommands(context: vscode.ExtensionContext, deps: CommandDependencies): void {
  const commands: Record<string, (deps: CommandDependencies) => Promise<void>> = {
    "extension.configureEditorIntegration": configureEditorIntegration,
    "extension.configureXdebug": configureXdebug,
    "extension.toggleXdebug": toggleXdebug,
    "extension.importDatabase": importDatabase,
    "extension.exportDatabase": exportDatabase,
    "extension.openDatabase": openDatabase,
  };
  for (const [id, handler] of Object.entries(commands)) {
    context.subscriptions.push(vscode.commands.registerCommand(id, () => handler(deps)));
  }
}
