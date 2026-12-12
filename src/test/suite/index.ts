import * as path from 'path';
import Mocha from 'mocha';
import { glob } from 'glob';

export function run(): Promise<void> {
	// Create the mocha test
	const mocha = new Mocha({
		ui: 'tdd',
		color: true,
		timeout: 30000
	});

	// Point to the root 'out' directory to find both co-located tests (out/*.test.js)
	// and integration tests (out/test/suite/*.test.js)
	const testsRoot = path.resolve(__dirname, '../..');

	return new Promise(async (c, e) => {
		try {
			// VS Code does not forward unknown launch arguments to the extension host, so the pattern comes via env.
			const testFilePattern = process.env.TEST_PATTERN || '**/**.test.js';

			const files = await glob(testFilePattern, { cwd: testsRoot });

			// Add files to the test suite
			files.forEach((f: string) => mocha.addFile(path.resolve(testsRoot, f)));

			// Run the mocha test
			mocha.run((failures: number) => {
				if (failures > 0) {
					e(new Error(`${failures} tests failed.`));
				} else {
					c();
				}
			});
		} catch (err) {
			e(err);
		}
	});
} 