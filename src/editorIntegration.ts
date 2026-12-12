/**
 * Editor Integration Builders
 *
 * Pure functions that turn an inspected Lando project into settings for other
 * extensions: Xdebug launch configurations, PHP version, PHPUnit, PHPStan and
 * the Symfony Language Tools config file.
 *
 * @module editorIntegration
 */

import * as path from 'path';
import type { LandoTooling } from './landoAppDetector';
import { PathMapping, sortMappings } from './landoProject';

export const XDEBUG_LAUNCH_NAME = 'Listen for Xdebug (Lando)';

/** Extension ids whose settings this module writes */
export const EXTENSIONS = {
  devsense: 'DEVSENSE.phptools-vscode',
  intelephense: 'bmewburn.vscode-intelephense-client',
  phpunit: 'recca0120.vscode-phpunit',
  phpstan: 'SanderRonde.phpstan-vscode',
} as const;

export interface LaunchConfiguration {
  name: string;
  type: string;
  request: string;
  [key: string]: unknown;
}

/** A host path as VS Code variable when it lies inside the workspace folder */
export function toWorkspaceExpression(localPath: string, workspaceRoot: string): string {
  const relative = path.relative(workspaceRoot, localPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return localPath;
  }
  return relative ? `\${workspaceFolder}/${relative.split(path.sep).join('/')}` : '${workspaceFolder}';
}

/** Xdebug pathMappings: container path to host path */
export function buildPathMappings(mappings: PathMapping[], workspaceRoot: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const mapping of sortMappings(mappings)) {
    result[mapping.remote] = toWorkspaceExpression(mapping.local, workspaceRoot);
  }
  return result;
}

/** A launch configuration both the DEVSENSE and the Xdebug PHP Debug adapter understand */
export function buildXdebugLaunchConfiguration(
  mappings: PathMapping[],
  workspaceRoot: string,
  port: number
): LaunchConfiguration {
  return {
    name: XDEBUG_LAUNCH_NAME,
    type: 'php',
    request: 'launch',
    port,
    pathMappings: buildPathMappings(mappings, workspaceRoot),
  };
}

/** Replaces the configuration with the same name, or appends it */
export function upsertLaunchConfiguration(
  configurations: LaunchConfiguration[],
  configuration: LaunchConfiguration
): LaunchConfiguration[] {
  const index = configurations.findIndex(c => c.name === configuration.name);
  if (index === -1) {
    return [...configurations, configuration];
  }
  const result = [...configurations];
  result[index] = configuration;
  return result;
}

/** `8.3.12` becomes `8.3` */
export function minorVersion(version: string): string {
  return version.split('.').slice(0, 2).join('.');
}

/** Settings that tell the PHP language servers which version the container runs */
export function phpVersionSettings(
  version: string,
  installed: { devsense: boolean; intelephense: boolean }
): Record<string, string> {
  const settings: Record<string, string> = {};
  if (installed.devsense) {
    settings['php.version'] = minorVersion(version);
  }
  if (installed.intelephense) {
    settings['intelephense.environment.phpVersion'] = version.replace(/[^0-9.].*$/, '');
  }
  return settings;
}

function quoteForShell(arg: string): string {
  return /^[A-Za-z0-9_\-./=:@]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** PHPUnit settings for recca0120.vscode-phpunit, running inside the container */
export function phpunitSettings(
  execArgs: string[],
  remoteRoot: string,
  workspaceRoot: string,
  appRoot: string
): Record<string, unknown> {
  return {
    'phpunit.command': `${execArgs.map(quoteForShell).join(' ')} /bin/sh -c "\${php} \${phpargs} \${phpunit} \${phpunitargs}"`,
    'phpunit.paths': { [toWorkspaceExpression(appRoot, workspaceRoot)]: remoteRoot },
  };
}

/**
 * PHPUnit settings for DEVSENSE. Its command has no path mapping, so it keeps the
 * default command, whose `${php}` is the Lando PHP wrapper that translates paths.
 */
export function devsensePhpunitSettings(workspaceRoot: string, appRoot: string): Record<string, unknown> {
  const relative = path.relative(workspaceRoot, path.join(appRoot, 'vendor', 'bin', 'phpunit'));
  return {
    'phpunit.phpunit': relative.split(path.sep).join('/'),
    'phpunit.command': undefined,
  };
}

/** PHPStan settings for SanderRonde.phpstan-vscode, running inside the container */
export function phpstanSettings(
  execArgs: string[],
  remoteRoot: string,
  workspaceRoot: string,
  appRoot: string
): Record<string, unknown> {
  return {
    'phpstan.binCommand': [...execArgs, 'vendor/bin/phpstan'],
    'phpstan.paths': { [toWorkspaceExpression(appRoot, workspaceRoot)]: remoteRoot },
  };
}

/** A Symfony application found below the workspace and where it lives in the container */
export interface SymfonyProject {
  /** Relative to the workspace root, `.` for the root itself */
  relativeRoot: string;
  remoteRoot: string;
  phpCommand: string[];
  /** Entry point to boot when bin/console is not a PHP script */
  kernel?: string;
}

/** Content of `.symfony-lsp.json` */
export function buildSymfonyLspConfig(projects: SymfonyProject[]): Record<string, unknown> {
  const settings = (p: SymfonyProject) => ({
    phpCommand: p.phpCommand,
    containerProjectRoot: p.remoteRoot,
    ...(p.kernel ? { kernel: p.kernel } : {}),
  });
  if (projects.length === 1 && projects[0].relativeRoot === '.') {
    return { version: 1, ...settings(projects[0]) };
  }
  return {
    version: 1,
    projectRoots: projects.map(p => p.relativeRoot),
    projects: Object.fromEntries(projects.map(p => [p.relativeRoot, settings(p)])),
  };
}

/** True if a composer.json requires the Symfony framework bundle */
export function requiresSymfonyFramework(composerJson: string): boolean {
  try {
    const composer = JSON.parse(composerJson) as { require?: Record<string, string> };
    return Boolean(composer.require?.['symfony/framework-bundle']);
  } catch {
    return false;
  }
}

function returnsApplicationClosure(source: string): boolean {
  return source.includes('autoload_runtime.php') && /return\s+(static\s+)?(function|fn)\b/.test(source);
}

/**
 * Finds the entry point Symfony Language Tools should boot when `bin/console`
 * is not a PHP script, for example a host wrapper that calls docker compose.
 * Prefers a PHP file the wrapper names, then the usual console locations, then
 * the front controller. Returns nothing when `bin/console` itself will do.
 *
 * @param read Returns a file's content by project-relative path, or undefined
 */
export function detectKernelEntryPoint(read: (relativePath: string) => string | undefined): string | undefined {
  const console = read('bin/console');
  if (console === undefined || console.includes('<?php')) {
    return undefined;
  }
  const named = [...console.matchAll(/[\w./-]+\.php\b/g)].map(m => m[0].replace(/^\.\//, ''));
  const candidates = [...named, 'bin/console.php', 'resources/console.php', 'public/index.php'];
  return candidates.find(candidate => {
    const source = read(candidate);
    return source !== undefined && returnsApplicationClosure(source);
  });
}

/** Tooling names as Lando lists them, without argument placeholders such as `<file>` */
export function toolingCommandName(name: string): string {
  return name.trim().split(/\s+/)[0];
}

/** A tooling snippet that switches Xdebug on and off in a Lando PHP service without a rebuild */
export function xdebugToolingSnippet(service: string): string {
  const reload = 'kill -USR2 $(pgrep -o php-fpm) 2>/dev/null || apachectl -k graceful';
  return [
    'tooling:',
    '  xdebug-on:',
    `    service: ${service}`,
    '    description: Enable Xdebug',
    '    user: root',
    `    cmd: docker-php-ext-enable xdebug && (${reload})`,
    '  xdebug-off:',
    `    service: ${service}`,
    '    description: Disable Xdebug',
    '    user: root',
    `    cmd: rm -f /usr/local/etc/php/conf.d/docker-php-ext-xdebug.ini && (${reload})`,
    '',
  ].join('\n');
}

/** Merges Landofile tooling with what Lando lists, the Landofile entry winning */
export function mergeTooling(custom: LandoTooling[], provided: LandoTooling[]): LandoTooling[] {
  const merged = new Map<string, LandoTooling>();
  for (const tool of [...provided, ...custom]) {
    merged.set(toolingCommandName(tool.name), { ...tool, name: toolingCommandName(tool.name) });
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}
