import * as assert from 'assert';
import { suite, test } from 'mocha';
import {
  DockerMount,
  encodePathMap,
  LandoInfoService,
  LandoListEntry,
  findServiceContainer,
  isStepDebuggingOn,
  mappingsFromMounts,
  normalizeMountSource,
  parseLandoJson,
  parsePhpProbe,
  selectPhpService,
  toRemotePath,
} from './landoProject';

suite('Lando Project Inspection', () => {
  suite('parseLandoJson', () => {
    test('reads plain JSON', () => {
      assert.deepStrictEqual(parseLandoJson('[{"service":"php"}]'), [{ service: 'php' }]);
    });

    test('skips build output printed before the JSON', () => {
      const output = [
        '#1 [internal] load build definition from Dockerfile',
        '#1 transferring dockerfile: 1.2kB done',
        '[+] Building 3.1s (12/12) FINISHED',
        '[{"service":"php","appMount":"/app"}]',
      ].join('\n');
      assert.deepStrictEqual(parseLandoJson(output), [{ service: 'php', appMount: '/app' }]);
    });

    test('fails when there is no JSON', () => {
      assert.throws(() => parseLandoJson('Error: app not found'));
    });
  });

  suite('selectPhpService', () => {
    const services: LandoInfoService[] = [
      { service: 'database', type: 'mariadb' },
      { service: 'appserver', type: 'lamp-php' },
      { service: 'php', type: 'lando-compose' },
    ];

    test('prefers the configured service', () => {
      assert.strictEqual(selectPhpService(services, 'appserver')?.service, 'appserver');
    });

    test('finds nothing for a configured service that does not exist', () => {
      assert.strictEqual(selectPhpService(services, 'web'), undefined);
    });

    test('prefers php over appserver', () => {
      assert.strictEqual(selectPhpService(services)?.service, 'php');
    });

    test('falls back to a PHP-typed service', () => {
      assert.strictEqual(selectPhpService([{ service: 'web', type: 'php:8.3' }, { service: 'db', type: 'mysql' }])?.service, 'web');
    });
  });

  suite('findServiceContainer', () => {
    const entries: LandoListEntry[] = [
      { service: 'php', name: 'shop-php-1', app: 'shop', src: ['/work/old-shop/.lando.yml'], running: false },
      { service: 'php', name: 'shop-php-1', app: 'shop', src: ['/work/shop/.lando.yml'], running: true },
      { service: 'database', name: 'shop-database-1', app: 'shop', src: ['/work/shop/.lando.yml'], running: true },
    ];

    test('matches the service of the app with the same Landofile', () => {
      const entry = findServiceContainer(entries, '/work/shop/.lando.yml', 'php');
      assert.strictEqual(entry?.running, true);
    });

    test('returns nothing for another Landofile', () => {
      assert.strictEqual(findServiceContainer(entries, '/work/blog/.lando.yml', 'php'), undefined);
    });
  });

  suite('mappingsFromMounts', () => {
    const lando: DockerMount[] = [
      { Type: 'bind', Source: '/host_mnt/Users/dev/.lando/scripts', Destination: '/helpers' },
      { Type: 'volume', Source: '/var/lib/docker/volumes/x/_data', Destination: '/var/www/.composer' },
    ];

    test('maps a whole-project mount', () => {
      const mounts = [...lando, { Type: 'bind', Source: '/host_mnt/Users/dev/shop', Destination: '/app' }];
      assert.deepStrictEqual(mappingsFromMounts(mounts, ['/Users/dev/shop']), [{ local: '/Users/dev/shop', remote: '/app' }]);
    });

    test('maps several partial mounts, most specific first', () => {
      const mounts: DockerMount[] = [
        ...lando,
        { Type: 'bind', Source: '/host_mnt/Users/dev/portal/app/api', Destination: '/var/www/html/api' },
        { Type: 'bind', Source: '/host_mnt/Users/dev/portal/app/cms', Destination: '/var/www/html/cms' },
        { Type: 'bind', Source: '/host_mnt/Users/dev/portal/deploy', Destination: '/app/deploy' },
        { Type: 'bind', Source: '/Users/dev/portal-shared', Destination: '/shared' },
      ];
      assert.deepStrictEqual(mappingsFromMounts(mounts, ['/Users/dev/portal']), [
        { local: '/Users/dev/portal/app/api', remote: '/var/www/html/api' },
        { local: '/Users/dev/portal/app/cms', remote: '/var/www/html/cms' },
        { local: '/Users/dev/portal/deploy', remote: '/app/deploy' },
      ]);
    });

    test('leaves out file mounts', () => {
      const mounts: DockerMount[] = [
        { Type: 'bind', Source: '/Users/dev/shop', Destination: '/app' },
        { Type: 'bind', Source: '/Users/dev/shop/php.ini', Destination: '/usr/local/etc/php/conf.d/zz.ini' },
      ];
      const isDirectory = (p: string) => !p.endsWith('.ini');
      assert.deepStrictEqual(mappingsFromMounts(mounts, ['/Users/dev/shop'], isDirectory), [{ local: '/Users/dev/shop', remote: '/app' }]);
    });

    test('reports paths under the known root when Docker shows the resolved path', () => {
      const mounts: DockerMount[] = [{ Type: 'bind', Source: '/private/tmp/shop/src', Destination: '/app/src' }];
      assert.deepStrictEqual(mappingsFromMounts(mounts, ['/tmp/shop', '/private/tmp/shop']), [{ local: '/tmp/shop/src', remote: '/app/src' }]);
    });
  });

  suite('Windows hosts', () => {
    test('turns Docker Desktop drive paths into Windows paths', () => {
      assert.strictEqual(normalizeMountSource('/run/desktop/mnt/host/c/Users/dev/shop'), 'c:\\Users\\dev\\shop');
      assert.strictEqual(normalizeMountSource('/host_mnt/Users/dev/shop'), '/Users/dev/shop');
      assert.strictEqual(normalizeMountSource('/srv/shop'), '/srv/shop');
    });

    test('maps mounts under a Windows app root, ignoring the drive letter case', () => {
      const mounts: DockerMount[] = [
        { Type: 'bind', Source: '/run/desktop/mnt/host/c/Users/dev/portal/app/api', Destination: '/var/www/html/api' },
        { Type: 'bind', Source: '/run/desktop/mnt/host/c/Users/dev/.lando/scripts', Destination: '/helpers' },
      ];
      assert.deepStrictEqual(mappingsFromMounts(mounts, ['C:\\Users\\dev\\portal']), [
        { local: 'C:\\Users\\dev\\portal\\app\\api', remote: '/var/www/html/api' },
      ]);
    });

    test('translates Windows paths into the container', () => {
      const mappings = [{ local: 'c:\\Users\\dev\\portal', remote: '/app' }];
      assert.strictEqual(toRemotePath('C:\\Users\\dev\\portal\\src\\Kernel.php', mappings), '/app/src/Kernel.php');
      assert.strictEqual(toRemotePath('c:\\Users\\dev\\portal-2\\x.php', mappings), undefined);
    });

    test('matches the Landofile path regardless of case', () => {
      const entries: LandoListEntry[] = [{ service: 'php', name: 'portal-php-1', app: 'portal', src: ['C:\\Users\\dev\\portal\\.lando.yml'] }];
      assert.strictEqual(findServiceContainer(entries, 'c:\\Users\\dev\\portal\\.lando.yml', 'php')?.name, 'portal-php-1');
    });
  });

  suite('toRemotePath', () => {
    const mappings = [
      { local: '/Users/dev/portal', remote: '/app' },
      { local: '/Users/dev/portal/app/api', remote: '/var/www/html/api' },
    ];

    test('uses the most specific mapping', () => {
      assert.strictEqual(toRemotePath('/Users/dev/portal/app/api/src/Kernel.php', mappings), '/var/www/html/api/src/Kernel.php');
      assert.strictEqual(toRemotePath('/Users/dev/portal/composer.json', mappings), '/app/composer.json');
    });

    test('maps the mount root itself', () => {
      assert.strictEqual(toRemotePath('/Users/dev/portal', mappings), '/app');
    });

    test('does not match a sibling with the same prefix', () => {
      assert.strictEqual(toRemotePath('/Users/dev/portal-2/x.php', mappings), undefined);
    });
  });

  suite('parsePhpProbe', () => {
    test('reads version and Xdebug settings', () => {
      const runtime = parsePhpProbe('{"version":"8.3.12","xdebug":true,"mode":"debug,develop","port":"9003","start":"trigger"}');
      assert.deepStrictEqual(runtime, {
        version: '8.3.12',
        xdebugLoaded: true,
        xdebugMode: 'debug,develop',
        clientPort: 9003,
        startWithRequest: 'trigger',
      });
      assert.ok(isStepDebuggingOn(runtime));
    });

    test('defaults the port when Xdebug is missing', () => {
      const runtime = parsePhpProbe('{"version":"8.2.1","xdebug":false,"mode":"","port":"","start":""}');
      assert.strictEqual(runtime.clientPort, 9003);
      assert.ok(!isStepDebuggingOn(runtime));
    });

    test('sees a mode without debug as off', () => {
      assert.ok(!isStepDebuggingOn(parsePhpProbe('{"version":"8.4.0","xdebug":true,"mode":"coverage","port":"9000","start":""}')));
    });
  });

  test('encodes path mappings for the PHP wrapper, most specific first', () => {
    assert.strictEqual(
      encodePathMap([
        { local: '/w/portal', remote: '/app' },
        { local: '/w/portal/app/api', remote: '/var/www/html/api' },
      ]),
      '/w/portal/app/api|/var/www/html/api;/w/portal|/app'
    );
  });
});
