/**
 * Lando Project Inspection
 *
 * Reads what an editor needs to know about a Lando app from Lando and Docker
 * themselves: the PHP service and its container, the user Lando runs commands
 * as, and how host paths map into the container. Works for recipe apps and for
 * compose-only apps (app_mount disabled, per-service mounts).
 *
 * @module landoProject
 */

import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import type { LandoApp } from './landoAppDetector';

const execFile = promisify(childProcess.execFile);

/** One host directory and where it appears inside the container */
export interface PathMapping {
  local: string;
  remote: string;
}

/** A service entry of `lando info --format json` (only the fields used here) */
export interface LandoInfoService {
  service: string;
  type?: string;
  meUser?: string | null;
  appMount?: string | null;
  urls?: string[];
  external_connection?: { host?: string; port?: string | number | boolean } | null;
  creds?: { database?: string; password?: string; user?: string } | null;
}

/** An entry of `lando list --format json` */
export interface LandoListEntry {
  service: string;
  name: string;
  app: string;
  src?: string[];
  running?: boolean;
}

/** A mount entry of `docker inspect` */
export interface DockerMount {
  Type: string;
  Source: string;
  Destination: string;
}

/** PHP runtime facts read inside the container */
export interface PhpRuntime {
  version: string;
  xdebugLoaded: boolean;
  xdebugMode: string;
  clientPort: number;
  startWithRequest: string;
}

/** Everything the editor integration needs about one app */
export interface LandoProject {
  app: LandoApp;
  services: LandoInfoService[];
  phpService?: LandoInfoService;
  container?: string;
  user?: string;
  /** Most specific first */
  mappings: PathMapping[];
  /** True when the app is not running and mappings come from `lando info` alone */
  mappingsApproximate: boolean;
}

export const DEFAULT_XDEBUG_PORT = 9003;

/** Prints a JSON object with the PHP version and the effective Xdebug settings */
export const PHP_PROBE_CODE =
  "echo json_encode(['version' => PHP_VERSION, 'xdebug' => extension_loaded('xdebug'), " +
  "'mode' => getenv('XDEBUG_MODE') !== false ? getenv('XDEBUG_MODE') : (string) ini_get('xdebug.mode'), " +
  "'port' => (string) (ini_get('xdebug.client_port') ?: ini_get('xdebug.remote_port')), " +
  "'start' => (string) ini_get('xdebug.start_with_request')]);";

/**
 * Extracts the JSON document from Lando output.
 * Lando may print build or pull logs before the JSON when it has to prepare images.
 */
export function parseLandoJson<T>(output: string): T {
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) {
      continue;
    }
    try {
      return JSON.parse(lines.slice(i).join('\n')) as T;
    } catch {
      // A log line that merely starts with a bracket; keep looking.
    }
  }
  throw new Error('No JSON found in Lando output');
}

/**
 * Picks the PHP service: the configured one, else `php`, else `appserver`,
 * else the first service whose type mentions php.
 */
export function selectPhpService(
  services: LandoInfoService[],
  configured?: string
): LandoInfoService | undefined {
  if (configured) {
    return services.find(s => s.service === configured);
  }
  return (
    services.find(s => s.service === 'php') ??
    services.find(s => s.service === 'appserver') ??
    services.find(s => /(^|[-:])php/.test(s.type ?? ''))
  );
}

/**
 * Finds the container of a service of the app defined by `landofilePath`.
 * Matching by Landofile path keeps two apps with the same name apart.
 */
export function findServiceContainer(
  entries: LandoListEntry[],
  landofilePath: string,
  service: string
): LandoListEntry | undefined {
  const p = pathFor(landofilePath);
  const key = (file: string) => (p === path.win32 ? p.resolve(file).toLowerCase() : p.resolve(file));
  const target = key(landofilePath);
  return entries.find(e => e.service === service && (e.src ?? []).some(src => key(src) === target));
}

/**
 * Turns a bind mount source as Docker reports it into a host path.
 * Docker Desktop prefixes macOS paths with /host_mnt and shows Windows drives
 * as /run/desktop/mnt/host/<drive>/.
 */
export function normalizeMountSource(source: string): string {
  if (source.startsWith('/host_mnt/')) {
    return source.slice('/host_mnt'.length);
  }
  const windows = /^\/run\/desktop\/mnt\/host\/([a-zA-Z])(\/.*)?$/.exec(source);
  if (windows) {
    return `${windows[1].toLowerCase()}:${(windows[2] ?? '/').replace(/\//g, '\\')}`;
  }
  return source;
}

function isWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p);
}

function pathFor(p: string): path.PlatformPath {
  return isWindowsPath(p) ? path.win32 : path.posix;
}

function isWithin(child: string, parent: string): boolean {
  const relative = pathFor(parent).relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !pathFor(parent).isAbsolute(relative));
}

/**
 * Turns the bind mounts of a container into path mappings for the app root.
 * Only directories at or below the app root count; Lando's own mounts
 * (scripts, certificates) and named volumes are left out.
 */
export function mappingsFromMounts(
  mounts: DockerMount[],
  appRoots: string[],
  isDirectory: (localPath: string) => boolean = () => true
): PathMapping[] {
  const mappings: PathMapping[] = [];
  for (const mount of mounts) {
    if (mount.Type !== 'bind') {
      continue;
    }
    const source = normalizeMountSource(mount.Source);
    const root = appRoots.find(r => isWithin(source, r));
    if (!root || !isDirectory(source)) {
      continue;
    }
    // Report paths under the root the caller knows, not a resolved symlink target.
    const p = pathFor(appRoots[0]);
    const local = p.join(appRoots[0], pathFor(root).relative(root, source));
    if (!mappings.some(m => m.local === local)) {
      mappings.push({ local, remote: mount.Destination });
    }
  }
  return sortMappings(mappings);
}

export function sortMappings(mappings: PathMapping[]): PathMapping[] {
  return [...mappings].sort((a, b) => b.local.length - a.local.length);
}

/** Encodes mappings for the PHP wrapper script: `local|remote;local|remote`, most specific first */
export function encodePathMap(mappings: PathMapping[]): string {
  return sortMappings(mappings).map(m => `${m.local}|${m.remote}`).join(';');
}

/** Translates a host path into the container, using the most specific mapping */
export function toRemotePath(localPath: string, mappings: PathMapping[]): string | undefined {
  for (const mapping of sortMappings(mappings)) {
    if (isWithin(localPath, mapping.local)) {
      const relative = pathFor(mapping.local).relative(mapping.local, localPath);
      return relative ? path.posix.join(mapping.remote, ...relative.split(/[\\/]/)) : mapping.remote;
    }
  }
  return undefined;
}

/** Parses the output of {@link PHP_PROBE_CODE} */
export function parsePhpProbe(output: string): PhpRuntime {
  const raw = parseLandoJson<{ version: string; xdebug: boolean; mode: string; port: string; start: string }>(output);
  const port = parseInt(raw.port, 10);
  return {
    version: raw.version,
    xdebugLoaded: raw.xdebug === true,
    xdebugMode: raw.mode ?? '',
    clientPort: Number.isFinite(port) && port > 0 ? port : DEFAULT_XDEBUG_PORT,
    startWithRequest: raw.start ?? '',
  };
}

/** True if Xdebug is loaded and its mode includes step debugging */
export function isStepDebuggingOn(runtime: PhpRuntime): boolean {
  return runtime.xdebugLoaded && runtime.xdebugMode.split(',').map(m => m.trim()).includes('debug');
}

async function run(command: string, args: string[], cwd: string, timeout = 120000): Promise<string> {
  const { stdout } = await execFile(command, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function isDirectorySync(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Inspects an app. Needs the Lando CLI; the container part also needs Docker
 * and a running app, otherwise the mappings fall back to `lando info`.
 */
export async function inspectLandoProject(app: LandoApp, configuredService?: string): Promise<LandoProject> {
  const services = parseLandoJson<LandoInfoService[]>(
    await run('lando', ['info', '--format', 'json'], app.rootPath)
  );
  const phpService = selectPhpService(services, configuredService);
  const project: LandoProject = {
    app,
    services,
    phpService,
    user: phpService?.meUser ?? undefined,
    mappings: [],
    mappingsApproximate: true,
  };
  if (!phpService) {
    return project;
  }

  try {
    const entries = parseLandoJson<LandoListEntry[]>(await run('lando', ['list', '--format', 'json'], app.rootPath, 30000));
    const entry = findServiceContainer(entries, app.configPath, phpService.service);
    if (entry?.running) {
      project.container = entry.name;
      const mounts = JSON.parse(
        await run('docker', ['inspect', '--format', '{{json .Mounts}}', entry.name], app.rootPath, 30000)
      ) as DockerMount[];
      const roots = [app.rootPath, realpathOrSelf(app.rootPath)].filter((r, i, a) => a.indexOf(r) === i);
      project.mappings = mappingsFromMounts(mounts, roots, isDirectorySync);
      project.mappingsApproximate = false;
    }
  } catch {
    // Docker or lando list unavailable: fall through to the approximation.
  }

  // A compose service reports a single appMount, which need not cover the app root when it mounts several directories.
  const isComposeService = /compose/.test(phpService.type ?? '');
  if (project.mappings.length === 0 && !isComposeService && phpService.appMount && phpService.appMount !== '/') {
    project.mappings = [{ local: app.rootPath, remote: phpService.appMount }];
    project.mappingsApproximate = true;
  }
  return project;
}

/** The docker exec prefix for running a command in the PHP container */
export function dockerExecArgs(
  project: LandoProject,
  options: { workdir?: string; env?: Record<string, string>; interactive?: boolean } = {}
): string[] {
  if (!project.container) {
    throw new Error('The PHP container is not running');
  }
  const args = ['docker', 'exec'];
  if (options.interactive !== false) {
    args.push('-i');
  }
  if (project.user) {
    args.push('-u', project.user);
  }
  if (options.workdir) {
    args.push('-w', options.workdir);
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    args.push('-e', `${key}=${value}`);
  }
  args.push(project.container);
  return args;
}

/** Reads the PHP version and Xdebug settings inside the running PHP container */
export async function probePhp(project: LandoProject): Promise<PhpRuntime> {
  const [command, ...args] = dockerExecArgs(project, { interactive: false });
  return parsePhpProbe(await run(command, [...args, 'php', '-r', PHP_PROBE_CODE], project.app.rootPath, 30000));
}

/** The container directory that corresponds to the app root, if any */
export function remoteAppRoot(project: LandoProject): string | undefined {
  return toRemotePath(project.app.rootPath, project.mappings);
}
