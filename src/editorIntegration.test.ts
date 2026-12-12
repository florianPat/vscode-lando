import * as assert from 'assert';
import { suite, test } from 'mocha';
import {
  XDEBUG_LAUNCH_NAME,
  buildSymfonyLspConfig,
  buildXdebugLaunchConfiguration,
  detectKernelEntryPoint,
  mergeTooling,
  devsensePhpunitSettings,
  phpVersionSettings,
  phpstanSettings,
  phpunitSettings,
  requiresSymfonyFramework,
  toWorkspaceExpression,
  toolingCommandName,
  upsertLaunchConfiguration,
  xdebugToolingSnippet,
} from './editorIntegration';

suite('Editor Integration Builders', () => {
  test('expresses workspace paths with ${workspaceFolder}', () => {
    assert.strictEqual(toWorkspaceExpression('/w/shop', '/w/shop'), '${workspaceFolder}');
    assert.strictEqual(toWorkspaceExpression('/w/shop/app/api', '/w/shop'), '${workspaceFolder}/app/api');
    assert.strictEqual(toWorkspaceExpression('/w/other', '/w/shop'), '/w/other');
  });

  test('builds an Xdebug launch configuration with every mapping', () => {
    const config = buildXdebugLaunchConfiguration(
      [
        { local: '/w/portal/deploy', remote: '/app/deploy' },
        { local: '/w/portal/app/api', remote: '/var/www/html/api' },
      ],
      '/w/portal',
      9003
    );
    assert.deepStrictEqual(config, {
      name: XDEBUG_LAUNCH_NAME,
      type: 'php',
      request: 'launch',
      port: 9003,
      pathMappings: {
        '/var/www/html/api': '${workspaceFolder}/app/api',
        '/app/deploy': '${workspaceFolder}/deploy',
      },
    });
  });

  test('replaces its own launch configuration and keeps the others', () => {
    const other = { name: 'Node', type: 'node', request: 'launch' };
    const old = { name: XDEBUG_LAUNCH_NAME, type: 'php', request: 'launch', port: 9000 };
    const fresh = { name: XDEBUG_LAUNCH_NAME, type: 'php', request: 'launch', port: 9003 };
    assert.deepStrictEqual(upsertLaunchConfiguration([other, old], fresh), [other, fresh]);
    assert.deepStrictEqual(upsertLaunchConfiguration([other], fresh), [other, fresh]);
  });

  test('writes the PHP version only for installed language servers', () => {
    assert.deepStrictEqual(phpVersionSettings('8.3.12', { devsense: true, intelephense: false }), { 'php.version': '8.3' });
    assert.deepStrictEqual(phpVersionSettings('8.4.0RC1', { devsense: false, intelephense: true }), {
      'intelephense.environment.phpVersion': '8.4.0',
    });
  });

  test('runs PHPUnit and PHPStan inside the container', () => {
    const exec = ['docker', 'exec', '-i', '-u', 'www-data', '-w', '/app', 'shop-php-1'];
    assert.deepStrictEqual(phpunitSettings(exec, '/app', '/w/shop', '/w/shop'), {
      'phpunit.command': 'docker exec -i -u www-data -w /app shop-php-1 /bin/sh -c "${php} ${phpargs} ${phpunit} ${phpunitargs}"',
      'phpunit.paths': { '${workspaceFolder}': '/app' },
    });
    assert.deepStrictEqual(phpstanSettings(exec, '/app', '/w/shop', '/w/shop'), {
      'phpstan.binCommand': [...exec, 'vendor/bin/phpstan'],
      'phpstan.paths': { '${workspaceFolder}': '/app' },
    });
  });

  test('lets DEVSENSE run PHPUnit through the PHP wrapper', () => {
    assert.deepStrictEqual(devsensePhpunitSettings('/w/portal', '/w/portal/app/api'), {
      'phpunit.phpunit': 'app/api/vendor/bin/phpunit',
      'phpunit.command': undefined,
    });
  });

  suite('detectKernelEntryPoint', () => {
    const consoleScript = "<?php\nrequire __DIR__.'/../vendor/autoload_runtime.php';\nreturn function (array $context): Application {\n  return new Application(new Kernel('dev', true));\n};\n";
    const reader = (files: Record<string, string>) => (relative: string) => files[relative];

    test('needs nothing when bin/console is a PHP script', () => {
      assert.strictEqual(detectKernelEntryPoint(reader({ 'bin/console': '#!/usr/bin/env php\n' + consoleScript })), undefined);
    });

    test('follows a shell wrapper to the PHP file it runs', () => {
      const files = {
        'bin/console': '#!/bin/sh\ndocker compose run --rm php php resources/console.php "$@"\n',
        'resources/console.php': consoleScript,
      };
      assert.strictEqual(detectKernelEntryPoint(reader(files)), 'resources/console.php');
    });

    test('falls back to the front controller', () => {
      const files = {
        'bin/console': '#!/bin/sh\nexec lando console "$@"\n',
        'public/index.php': "<?php\nrequire_once dirname(__DIR__).'/vendor/autoload_runtime.php';\nreturn static fn (array $context) => new Kernel('dev', true);\n",
      };
      assert.strictEqual(detectKernelEntryPoint(reader(files)), 'public/index.php');
    });

    test('finds nothing when no candidate returns the application closure', () => {
      const files = { 'bin/console': '#!/bin/sh\nphp app.php\n', 'app.php': '<?php echo 1;' };
      assert.strictEqual(detectKernelEntryPoint(reader(files)), undefined);
    });
  });

  test('adds the kernel entry point to the Symfony config', () => {
    const phpCommand = ['docker', 'exec', '-i', 'api-php-1', 'php'];
    assert.deepStrictEqual(
      buildSymfonyLspConfig([{ relativeRoot: '.', remoteRoot: '/var/task', phpCommand, kernel: 'resources/console.php' }]),
      { version: 1, phpCommand, containerProjectRoot: '/var/task', kernel: 'resources/console.php' }
    );
  });

  test('writes a flat Symfony config for a single root application', () => {
    const phpCommand = ['docker', 'exec', '-i', 'shop-php-1', 'php'];
    assert.deepStrictEqual(buildSymfonyLspConfig([{ relativeRoot: '.', remoteRoot: '/app', phpCommand }]), {
      version: 1,
      phpCommand,
      containerProjectRoot: '/app',
    });
  });

  test('writes one project entry per application below the root', () => {
    const api = ['docker', 'exec', '-i', '-w', '/var/www/html/api', 'portal-php-1', 'php'];
    const cms = ['docker', 'exec', '-i', '-w', '/var/www/html/cms', 'portal-php-1', 'php'];
    assert.deepStrictEqual(
      buildSymfonyLspConfig([
        { relativeRoot: 'app/api', remoteRoot: '/var/www/html/api', phpCommand: api },
        { relativeRoot: 'app/cms', remoteRoot: '/var/www/html/cms', phpCommand: cms },
      ]),
      {
        version: 1,
        projectRoots: ['app/api', 'app/cms'],
        projects: {
          'app/api': { phpCommand: api, containerProjectRoot: '/var/www/html/api' },
          'app/cms': { phpCommand: cms, containerProjectRoot: '/var/www/html/cms' },
        },
      }
    );
  });

  test('detects the Symfony framework bundle in composer.json', () => {
    assert.ok(requiresSymfonyFramework('{"require":{"symfony/framework-bundle":"^7.3"}}'));
    assert.ok(!requiresSymfonyFramework('{"require":{"typo3/cms-core":"^13.4"}}'));
    assert.ok(!requiresSymfonyFramework('not json'));
  });

  test('strips argument placeholders from tooling names', () => {
    assert.strictEqual(toolingCommandName('db-import <file>'), 'db-import');
    assert.strictEqual(toolingCommandName('composer'), 'composer');
  });

  test('puts the service into the Xdebug tooling snippet', () => {
    const snippet = xdebugToolingSnippet('appserver');
    assert.ok(snippet.includes('xdebug-on:') && snippet.includes('xdebug-off:'));
    assert.strictEqual(snippet.match(/service: appserver/g)?.length, 2);
  });

  test('merges tooling, the Landofile entry winning and placeholders stripped', () => {
    const merged = mergeTooling(
      [{ name: 'db-import <file>', description: 'Import from the shared dump folder', isCustom: true }],
      [
        { name: 'composer', description: 'Runs composer commands', isCustom: false },
        { name: 'db-import', description: 'Imports a dump file', isCustom: false },
      ]
    );
    assert.deepStrictEqual(merged.map(t => [t.name, t.description]), [
      ['composer', 'Runs composer commands'],
      ['db-import', 'Import from the shared dump folder'],
    ]);
  });
});
