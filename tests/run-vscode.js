const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests } = require('vscode-test');
const { spawn } = require('child_process');
// 默认保留窗口；只有显式要求自动退出时才使用会关闭窗口的 VS Code 测试入口。
const keepOpen = !process.argv.includes('--auto-exit');

(async () => {
	const root = path.resolve(__dirname, '..');
	const fixtureArgument = process.argv.indexOf('--fixture');
	const fixture = fixtureArgument >= 0 ? path.resolve(process.argv[fixtureArgument + 1]) : fs.mkdtempSync(path.join(os.tmpdir(), 'novel-reader-vscode-'));
	// 重跑时沿用同一隔离窗口及用户目录，避免每次打开新窗口。
	fs.rmSync(path.join(fixture, 'extension/result.json'), { force: true });
	const extensionPath = path.join(fixture, 'extension');
	fs.mkdirSync(path.join(fixture, 'user/User'), { recursive: true });
	fs.writeFileSync(path.join(fixture, 'user/User/settings.json'), JSON.stringify({ 'update.mode': 'none', 'window.title': '小说阅读 · 隔离测试', 'telemetry.telemetryLevel': 'off' }));
	fs.mkdirSync(extensionPath, { recursive: true });
	fs.cpSync(path.join(root, 'out'), path.join(extensionPath, 'out'), { recursive: true });
	if (!fs.existsSync(path.join(extensionPath, 'node_modules'))) fs.symlinkSync(path.join(root, 'node_modules'), path.join(extensionPath, 'node_modules'), 'dir');
	fs.writeFileSync(path.join(extensionPath, 'package.json'), JSON.stringify({
		name: 'novel-reader-host', publisher: 'local', version: '1.0.0', engines: { vscode: '^1.59.0' },
		main: './extension.js', activationEvents: ['*'], contributes: require('../package.json').contributes,
	}));
	fs.writeFileSync(path.join(extensionPath, 'extension.js'), `
const vscode = require('vscode');
const path = require('path');
const root = ${JSON.stringify(root)};
exports.activate = async context => {
	const bookUri = vscode.Uri.joinPath(context.globalStorageUri, 'nested', 'example.txt');
	await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(context.globalStorageUri, 'nested'));
	const text = '第一章 开始\\n开篇正文\\n第二章 继续\\n' + Array.from({ length: 60 }, (_, i) => '正文行 ' + i + '：' + '用于实际窗口的阅读进度验证。'.repeat(20)).join('\\n') + '\\n第三章 最后\\n结尾正文';
	await vscode.workspace.fs.writeFile(bookUri, Buffer.from(text));
	await context.globalState.update('lastOpenChapter', { fullPath: bookUri.fsPath, bookName: 'example', i: 2, title: '第二章 继续' });
	await context.globalState.update('readingProgress:' + bookUri.fsPath, {
		version: 1, fullPath: bookUri.fsPath, bookName: 'example', i: 2, title: '第二章 继续',
		lineOffset: 4, characterOffset: 0, updatedAt: 1,
	});
	const testContext = Object.create(context, { extensionUri: { value: vscode.Uri.file(root) }, extension: { value: { packageJSON: { ...require(path.join(root, 'package.json')), isUnderDevelopment: true } } } });
	await require('./out/extension').activate(testContext);
	const api = { context: testContext, reader: require('./out/reader'), webView: require('./out/webView') };
	if (${keepOpen}) setTimeout(async () => {
		try {
			await require(path.join(root, 'tests/vscode-suite')).run(api);
			require('fs').writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify({ passed: true, time: new Date().toISOString() }));
		} catch (error) {
			require('fs').writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify({ passed: false, error: error.stack }));
			console.error('INTEGRATION FAILED', error);
		}
	}, 100);
	return api;
};
`);
	console.log('Isolated VS Code test directory:', fixture);
	const macOSBin = '/Applications/Visual Studio Code.app/Contents/MacOS';
	const executable = process.env.VSCODE_EXECUTABLE
		|| [path.join(macOSBin, 'Code'), path.join(macOSBin, 'Electron')].find(candidate => fs.existsSync(candidate));
	if (!executable) throw new Error('VS Code executable not found. Set VSCODE_EXECUTABLE to its path.');
	const launchArgs = ['--user-data-dir', path.join(fixture, 'user'), '--extensions-dir', path.join(fixture, 'extensions'), '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-extensions'];
	if (keepOpen) {
		const child = spawn(executable, [...launchArgs, '--extensionDevelopmentPath=' + extensionPath], { stdio: 'inherit' });
		await new Promise((resolve, reject) => {
			child.once('error', reject);
			child.once('exit', (code, signal) => {
				if (code === 0) resolve();
				else reject(new Error(`VS Code exited with ${signal || `code ${code}`}`));
			});
		});
		return;
	}
	await runTests({
		vscodeExecutablePath: executable,
		extensionDevelopmentPath: extensionPath,
		extensionTestsPath: path.join(__dirname, 'vscode-suite.js'),
		launchArgs,
	});
})().catch(error => { console.error(error); process.exitCode = 1; });
