const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');

// 每个场景使用独立模块缓存，模拟 Extension Host 重启；仅替换 VS Code 和 Webview 边界。
function createHost({ bookPath = '/books/example.txt', history = true, title = '第二章 继续', state: savedState, text: bookText } = {}) {
	const root = path.resolve(__dirname, '../out');
	const modules = new Map();
	const commands = new Map();
	const messages = [];
	const opened = [];
	const reads = [];
	const dirs = new Map([['/books', []]]);
	const uri = value => ({ path: value, fsPath: value, scheme: 'file', toString: () => 'file://' + value });
	const providers = new Map();
	const state = savedState || new Map();
	if (history && !state.has('lastOpenChapter')) state.set('lastOpenChapter', { fullPath: bookPath, bookName: 'example', i: 2, title });
	const parts = bookPath.slice('/books/'.length).split('/');
	let parent = '/books';
	parts.forEach((part, i) => {
		const isDir = i < parts.length - 1;
		dirs.get(parent).push([part, isDir ? 2 : 1]);
		parent += '/' + part;
		if (isDir) dirs.set(parent, []);
	});
	const workspaceFs = {
		createDirectory: async () => {},
		readDirectory: async address => dirs.get(address.fsPath) || [],
		stat: async () => ({ mtime: 1, size: Buffer.byteLength(bookText || '第一章 开始\n开篇正文\n第二章 继续\n后续正文\n') }),
		readFile: async address => {
			reads.push(address.fsPath);
			return Buffer.from(bookText || '第一章 开始\n开篇正文\n第二章 继续\n后续正文\n');
		},
	};
	const statusItems = [];
	const settings = new Map();
	const secrets = new Map();
	const events = {};
	let treeProvider;
	const listen = name => callback => {
		const previous = events[name];
		events[name] = event => { previous?.(event); callback(event); };
		return { dispose() {} };
	};
	const vscode = {
		Uri: { from: parts => ({ ...parts, fsPath: parts.path, toString: () => parts.scheme + ':' + parts.path }), file: uri, joinPath: (base, ...rest) => uri(path.posix.join(base.path, ...rest)) },
		StatusBarAlignment: { Left: 1, Right: 2 },
		ProgressLocation: { Window: 10 },
		ThemeColor: class { constructor(id) { this.id = id; } },
		Range: class { constructor(start, end) { this.start = start; this.end = end; } },
		TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
		MarkdownString: class { appendText(value) { this.value = value; return this; } },
		FileType: { File: 1, Directory: 2 },
		TreeItem: class { constructor(label) { this.label = label; } },
		EventEmitter: class {
			listeners = new Set();
			event = callback => { this.listeners.add(callback); return { dispose: () => this.listeners.delete(callback) }; };
			fire(value) { this.listeners.forEach(callback => callback(value)); }
			dispose() { this.listeners.clear(); }
		},
		languages: { setTextDocumentLanguage: async (document, language) => { document.languageId = language; return document; } },
		workspace: {
			onDidCloseTextDocument: listen('documentClose'),
			registerTextDocumentContentProvider: (scheme, provider) => { providers.set(scheme, provider); return { dispose() {} }; },
			openTextDocument: async address => {
				const document = { uri: address.scheme ? address : uri('/example.ts'), languageId: address.language || 'typescript', getText: () => address.scheme ? providers.get(address.scheme).provideTextDocumentContent(address) : address.content };
				document.positionAt = offset => {
					const lines = document.getText().slice(0, offset).split('\n');
					return { line: lines.length - 1, character: lines[lines.length - 1].length };
				};
				return document;
			},
			fs: workspaceFs,
			onDidChangeTextDocument: listen('document'),
			onDidChangeConfiguration: listen('configuration'),
			getConfiguration: () => ({ get: (key, fallback) => {
				if (settings.has(key)) return settings.get(key);
				if (key === 'match.novelName') return '^.*\\.txt$';
				if (key === 'ignoreDir') return ['tmp', 'static'];
				return fallback;
			}, update: async (key, value) => {
				settings.set(key, value);
				events.configuration?.({ affectsConfiguration: section => ('novelLook.' + key).startsWith(section) });
			} }),
		},
		window: {
			get visibleTextEditors() { return this.activeTextEditor ? [this.activeTextEditor] : []; },
			withProgress: async (_options, task) => task({ report() {} }),
			showTextDocument: async document => {
				const editor = { document, visibleRanges: [{ start: { line: 0 }, end: { line: 99 } }], viewColumn: 1,
					setDecorations(_type, values) { this.decorations = values; }, revealRange(range) { this.revealed = range; } };
				vscode.window.activeTextEditor = editor; events.editor?.(); return editor;
			},
			showInformationMessage: message => messages.push(message),
			showErrorMessage: message => messages.push(message),
			showWarningMessage: async (_message, _options, ...items) => items[0],
			onDidChangeActiveTextEditor: listen('editor'),
			onDidChangeVisibleTextEditors: listen('visibleEditors'),
			onDidChangeTextEditorSelection: listen('selection'),
			onDidChangeTextEditorVisibleRanges: listen('visibleRanges'),
			createTextEditorDecorationType: () => ({ dispose() {} }),
			createStatusBarItem: (alignment, priority) => {
				const item = { alignment, priority, visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
				statusItems.push(item);
				return item;
			},
			showQuickPick: async items => items[0],
			createTreeView: (_id, options) => { treeProvider = options.treeDataProvider; return { dispose() {} }; },
		},
		commands: { executeCommand: async (name, ...args) => commands.get(name)?.(...args), registerCommand: (name, callback) => {
			commands.set(name, callback);
			return { dispose() {} };
		} },
	};
	function load(filename) {
		if (filename === path.join(root, 'webView.js')) {
			return { showChapter: data => opened.push({ ...data, lines: data.list }), closeWebView() {}, flushProgress: async () => {} };
		}
		if (modules.has(filename)) return modules.get(filename).exports;
		const mod = { exports: {} };
		modules.set(filename, mod);
		const localRequire = createRequire(filename);
		const sandbox = {
			exports: mod.exports, module: mod, Buffer,
			console: { log() {}, warn() {}, error() {} },
			setTimeout: (...args) => setTimeout(...args).unref(), clearInterval,
			require: name => {
				if (name === 'vscode') return vscode;
				const resolved = localRequire.resolve(name);
				return resolved.startsWith(root + path.sep) ? load(resolved) : localRequire(name);
			},
		};
		vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
		return mod.exports;
	}
	const context = {
		secrets: { get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); }, delete: async key => { secrets.delete(key); } },
		extension: { packageJSON: { version: 'test' } },
		extensionUri: uri('/extension'), globalStorageUri: uri('/books'), subscriptions: [],
		globalState: {
			get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
			update: async (key, value) => { state.set(key, value); }, setKeysForSync() {},
		},
	};
	return {
		activate: () => load(path.join(root, 'extension.js')).activate(context),
		open: () => commands.get('novel-look.openWebView')(),
		commands, messages, opened, reads, dirs, workspaceFs, state, statusItems, vscode, events,
		tree: () => treeProvider,
		context, settings, secrets,
		loadModule: name => load(require.resolve(path.join(root, name))),
		reader: () => load(path.join(root, 'reader/index.js')),
	};
}

suite('Shortcut startup regression', () => {
	test('Alt+S explicitly activates the extension on the minimum supported VS Code', () => {
		const manifest = require('../package.json');
		const binding = manifest.contributes.keybindings.find(item => item.key === 'alt+s');
		assert.strictEqual(binding.command, 'novel-look.openBook');
		assert.ok(manifest.activationEvents.includes('onCommand:' + binding.command));
	});

	test('activation waits for both storage creation and the book scan before registering commands', async () => {
		const host = createHost();
		let finishStorage;
		let finishScan;
		host.workspaceFs.createDirectory = () => new Promise(resolve => { finishStorage = resolve; });
		const readDirectory = host.workspaceFs.readDirectory;
		host.workspaceFs.readDirectory = async address => {
			await new Promise(resolve => { finishScan = resolve; });
			return readDirectory(address);
		};
		let activated = false;
		const activation = host.activate().then(() => { activated = true; });
		await new Promise(setImmediate);
		assert.strictEqual(activated, false);
		assert.strictEqual(host.commands.size, 0);
		finishStorage();
		await new Promise(setImmediate);
		assert.strictEqual(activated, false);
		assert.strictEqual(host.commands.size, 0);
		finishScan();
		await activation;
		assert.strictEqual(host.reads.length, 0);
		await host.open();
		assert.strictEqual(host.opened[0].title, '第二章 继续');
		assert.ok(host.opened[0].lines.includes('后续正文'));
	});

	for (const bookPath of ['/books/example.txt', '/books/分类/子目录/example.txt']) {
		test(`restores saved chapter without expanding the tree: ${bookPath}`, async () => {
			const host = createHost({ bookPath });
			await host.activate();
			await host.open();
			assert.strictEqual(host.opened.length, 1);
			assert.strictEqual(host.opened[0].title, '第二章 继续');
			assert.strictEqual(host.reads[0], bookPath);
			await host.open();
			assert.strictEqual(host.opened.length, 2);
		});
	}

	for (const operation of ['createDirectory', 'readDirectory']) {
		test(`propagates ${operation} failure instead of leaving activation pending`, async () => {
			const host = createHost();
			const error = new Error('storage unavailable');
			host.workspaceFs[operation] = async () => { throw error; };
			await assert.rejects(host.activate(), failure => failure === error);
			assert.strictEqual(host.commands.size, 0);
		});
	}

	test('no history gives a message without reading or opening a book', async () => {
		const host = createHost({ history: false });
		await host.activate();
		await host.open();
		assert.strictEqual(host.opened.length, 0);
		assert.strictEqual(host.reads.length, 0);
		assert.ok(host.messages.some(message => message.includes('最近没有打开章节')));
	});

	test('a removed book does not open an unrelated chapter', async () => {
		const host = createHost();
		host.dirs.set('/books', []);
		await host.activate();
		await host.open();
		assert.strictEqual(host.opened.length, 0);
		assert.ok(host.messages.some(message => message.includes('最近没有打开章节')));
	});

	test('a changed chapter title does not restore the wrong chapter', async () => {
		const host = createHost({ title: '已失效的标题' });
		await host.activate();
		await host.open();
		assert.strictEqual(host.opened.length, 0);
		assert.ok(host.messages.some(message => message.includes('未找到对应的章节')));
	});
});

module.exports = { createHost };
