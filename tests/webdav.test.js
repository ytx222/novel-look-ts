const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const { createHash } = require('crypto');
const { createHost } = require('./startup.test');
const { WebDavClient, validateEndpoint, directoryParts } = require('../out/sync/webdav');
const digest = data => createHash('sha256').update(data).digest('hex');
const text = '第一章 开始\n开篇正文\n第二章 继续\n' + '后续正文：'.repeat(60) + '\n第三章 最后\n结尾正文\n';
const maxBytes = 1024 * 1024;

// 使用真实 HTTP、条件请求和临时磁盘；只替换 VS Code 的 API 边界。
suite('WebDAV book and progress sync', function () {
	this.timeout(10000);
	let root, server, url, files, directories, requests, revision, intercept, hosts, clients;
	const store = (resource, data) => files.set(resource, { data: Buffer.from(data), etag: '"' + (++revision) + '"' });
	const manifest = () => JSON.parse(files.get('/dav/novel-look/library.json').data);
	const client = (options = {}) => {
		const dav = new WebDavClient(url, options.directory || 'novel-look', 'fixture-user', options.password || 'fixture-password', options.timeout || 500);
		clients.push(dav);
		return dav;
	};
	async function device(name, books = {}) {
		const dir = path.join(root, name);
		await fs.mkdir(dir, { recursive: true });
		for (const [name, data] of Object.entries(books)) {
			await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
			await fs.writeFile(path.join(dir, name), data);
		}
		const host = createHost({ history: false });
		host.context.globalStorageUri = host.vscode.Uri.file(dir);
		host.state.set('webdavDeviceId', name);
		const adapt = operation => async (...args) => {
			try { return await operation(...args); }
			catch (error) {
				if (error.code === 'ENOENT') error.code = 'FileNotFound';
				if (error.code === 'EEXIST') error.code = 'FileExists';
				throw error;
			}
		};
		Object.assign(host.workspaceFs, {
			createDirectory: adapt(uri => fs.mkdir(uri.fsPath, { recursive: true })),
			readDirectory: adapt(async uri => (await fs.readdir(uri.fsPath, { withFileTypes: true })).map(item => [item.name, item.isDirectory() ? 2 : 1])),
			stat: adapt(async uri => { const stat = await fs.stat(uri.fsPath); return { size: stat.size, mtime: stat.mtimeMs }; }),
			readFile: adapt(uri => fs.readFile(uri.fsPath)),
			writeFile: adapt((uri, data) => fs.writeFile(uri.fsPath, data)),
			delete: adapt(uri => fs.unlink(uri.fsPath)),
			copy: adapt((src, dest, options) => fs.copyFile(src.fsPath, dest.fsPath, options.overwrite ? 0 : 1)),
			rename: adapt(async (src, dest, options) => {
				assert.strictEqual(options.overwrite, false);
				await fs.link(src.fsPath, dest.fsPath);
				await fs.unlink(src.fsPath);
			}),
		});
		await host.activate();
		host.sync = (dav = client(), limit = maxBytes) => host.loadModule('sync/library').syncLibrary(dav, host.context, limit);
		hosts.push(host);
		return host;
	}
	function progress(host, filename, time, position = 20) {
		const fullPath = path.join(host.context.globalStorageUri.fsPath, filename);
		const value = { version: 1, fullPath, bookName: path.basename(filename, '.txt'), i: 2, title: '第二章 继续', lineOffset: 0, characterOffset: position, updatedAt: time, deviceId: host.state.get('webdavDeviceId') };
		host.state.set('readingProgress:' + fullPath, value);
		host.state.set('lastOpenChapter', value);
		return value;
	}
	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-webdav-'));
		files = new Map(); directories = new Set(['/dav/']); requests = []; revision = 0; intercept = undefined; hosts = []; clients = [];
		server = http.createServer(async (req, res) => {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
			requests.push(request);
			res.on('finish', () => { request.status = res.statusCode; });
			if (req.headers.authorization !== 'Basic ' + Buffer.from('fixture-user:fixture-password').toString('base64')) {
				res.writeHead(401); res.end('fixture-password must never appear in an error'); return;
			}
			if (intercept && await intercept(request, res)) return;
			if (req.method === 'PROPFIND') { res.writeHead(207); res.end('<multistatus/>'); return; }
			if (req.method === 'MKCOL') {
				const parent = req.url.slice(0, req.url.slice(0, -1).lastIndexOf('/') + 1);
				const status = directories.has(req.url) ? 405 : directories.has(parent) ? 201 : 409;
				if (status === 201) directories.add(req.url);
				res.writeHead(status); res.end(); return;
			}
			const existing = files.get(req.url);
			if (req.method === 'GET') { res.writeHead(existing ? 200 : 404, existing ? { ETag: existing.etag } : {}); res.end(existing?.data); return; }
			if (req.method === 'PUT') {
				if ((req.headers['if-none-match'] === '*' && existing) || (req.headers['if-match'] && req.headers['if-match'] !== existing?.etag)) {
					res.writeHead(412); res.end(); return;
				}
				store(req.url, request.body); res.writeHead(existing ? 204 : 201); res.end(); return;
			}
			res.writeHead(405); res.end();
		});
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		url = `http://127.0.0.1:${server.address().port}/dav/`;
	});
	teardown(async () => {
		for (const host of hosts) host.loadModule('sync').dispose();
		for (const dav of clients) dav.dispose();
		server.closeAllConnections?.();
		await new Promise(resolve => server.close(resolve));
		await fs.rm(root, { recursive: true, force: true });
	});

	test('two devices share identical TXT bytes and portable progress; newer rewind wins', async () => {
		const a = await device('mac', { '分组/example.txt': text });
		progress(a, '分组/example.txt', 100, 30);
		const first = await a.sync();
		assert.strictEqual(first.uploaded, 1);
		const id = digest(text);
		assert.strictEqual(manifest().lastRead.bookId, id);
		assert.ok(!JSON.stringify(manifest()).includes(root));
		const b = await device('windows', { '分组/example.txt': text });
		const beforeBookReads = requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length;
		assert.strictEqual((await b.sync()).downloaded, 0);
		assert.strictEqual(requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length, beforeBookReads);
		const downloaded = progress(b, '分组/example.txt', 200, 5);
		assert.strictEqual(downloaded.characterOffset, 5);
		await b.sync(); await a.sync();
		assert.strictEqual(a.state.get('lastOpenChapter').characterOffset, 5);
		assert.strictEqual(a.state.get('lastOpenChapter').updatedAt, 200);
		const count = requests.filter(r => r.method === 'PUT').length;
		await a.sync(); await b.sync();
		assert.strictEqual(requests.filter(r => r.method === 'PUT').length, count);
	});

	test('same content with different paths is one book; same name with different content is preserved', async () => {
		const a = await device('a', { 'example.txt': text, 'nested/renamed.txt': text });
		const b = await device('b', { 'example.txt': text + 'different bytes' });
		await a.sync(); await b.sync(); await a.sync();
		assert.strictEqual(Object.keys(manifest().books).length, 2);
		assert.strictEqual(await fs.readFile(path.join(b.context.globalStorageUri.fsPath, 'example.txt'), 'utf8'), text + 'different bytes');
		assert.strictEqual(await fs.readFile(path.join(a.context.globalStorageUri.fsPath, 'example.txt'), 'utf8'), text);
		assert.strictEqual(requests.filter(r => r.method === 'PUT' && r.url.includes('/books/')).length, 2);
	});

	test('a new local hash requires confirmation before upload, then uploads after approval', async () => {
		const bookText = text + '\nconfirmation-only-book';
		const a = await device('confirm', { 'confirm.txt': bookText });
		a.vscode.window.showWarningMessage = async () => '跳过';
		const writesBefore = requests.filter(r => r.method === 'MKCOL' || r.method === 'PUT').length;
		const skipped = await a.sync();
		assert.strictEqual(skipped.uploaded, 0);
		assert.strictEqual(skipped.awaitingConfirmation, 1);
		assert.strictEqual(requests.filter(r => r.method === 'MKCOL' || r.method === 'PUT').length, writesBefore);
		assert.ok(!files.get('/dav/novel-look/library.json')?.data.toString().includes(digest(bookText)));
		a.vscode.window.showWarningMessage = async () => '上传';
		const uploaded = await a.sync();
		assert.strictEqual(uploaded.uploaded, 1);
		assert.ok(manifest().books[digest(bookText)]);
	});

	test('identical local and remote progress does not upload or refresh its timestamp', async () => {
		const bookText = text + '\nprogress-equality-book';
		const a = await device('same-progress', { 'same.txt': bookText });
		const local = progress(a, 'same.txt', 123, 7);
		await a.sync();
		const remoteBefore = { ...manifest().books[digest(bookText)].progress };
		const libraryWrites = requests.filter(r => r.method === 'PUT' && r.url.endsWith('library.json')).length;
		await a.sync();
		assert.strictEqual(requests.filter(r => r.method === 'PUT' && r.url.endsWith('library.json')).length, libraryWrites);
		assert.deepStrictEqual(manifest().books[digest(bookText)].progress, remoteBefore);
		assert.strictEqual(a.state.get('lastOpenChapter').updatedAt, local.updatedAt);
	});

	test('ETag conflict retries and retains concurrently added books and newer progress', async () => {
		const a = await device('a', { 'example.txt': text });
		const b = await device('b', { 'other.txt': 'another book' });
		progress(a, 'example.txt', 100);
		await Promise.all([a.sync(), b.sync()]);
		assert.strictEqual(Object.keys(manifest().books).length, 2);
		assert.strictEqual(manifest().books[digest(text)].progress.updatedAt, 100);
		assert.ok(requests.some(r => r.status === 412), 'must exercise a real conditional write conflict');
		assert.ok(requests.filter(r => r.method === 'PUT' && r.url.endsWith('library.json')).every(r => r.headers['if-match'] || r.headers['if-none-match'] === '*'));
	});

	test('progress written during network I/O is not overwritten by an older remote position', async () => {
		const a = await device('a', { 'example.txt': text });
		progress(a, 'example.txt', 200); await a.sync();
		const b = await device('b', { 'example.txt': text });
		progress(b, 'example.txt', 100);
		intercept = (req) => { if (req.method === 'GET' && req.url.endsWith('library.json')) progress(b, 'example.txt', 300, 80); return false; };
		await b.sync();
		assert.strictEqual(b.state.get('lastOpenChapter').updatedAt, 300);
		assert.strictEqual(manifest().books[digest(text)].progress.characterOffset, 80);
	});

	test('failed book upload never publishes an index referencing missing content; retry recovers', async () => {
		const a = await device('a', { 'example.txt': text });
		intercept = (req, res) => { if (req.method === 'PUT' && req.url.includes('/books/')) { res.writeHead(503); res.end(); return true; } return false; };
		await assert.rejects(a.sync(), /503/);
		assert.strictEqual(files.has('/dav/novel-look/library.json'), false);
		intercept = undefined;
		await a.sync(); assert.strictEqual(Object.keys(manifest().books).length, 1);
	});

	test('invalid index and missing ETag fail without losing local progress; remote books are never downloaded', async () => {
		const a = await device('a', { 'example.txt': text });
		const saved = progress(a, 'example.txt', 100);
		store('/dav/novel-look/library.json', '{bad json');
		await assert.rejects(a.sync(), /JSON/);
		assert.strictEqual(a.state.get('lastOpenChapter'), saved);
		intercept = (req, res) => { if (req.method === 'GET' && req.url.endsWith('library.json')) { res.writeHead(200); res.end('{"version":1,"books":{}}'); return true; } return false; };
		await assert.rejects(a.sync(), /ETag/);
		intercept = undefined;
		const id = digest('expected content');
		store('/dav/novel-look/library.json', JSON.stringify({ version: 1, books: { [id]: { name: '../../escape' } } }));
		store(`/dav/novel-look/books/${id}.txt`, 'corrupted');
		const beforeBookReads = requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length;
		await a.sync();
		assert.strictEqual(requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length, beforeBookReads);
		assert.strictEqual(a.state.get('lastOpenChapter'), saved);
		await assert.rejects(fs.stat(path.join(a.context.globalStorageUri.fsPath, 'WebDAV')), { code: 'ENOENT' });
	});

	test('bounded requests reject auth, redirects, oversized responses and timeouts without leaking passwords', async () => {
		await assert.rejects(client({ password: 'wrong' }).testConnection(), error => /401/.test(error.message) && !/fixture-password/.test(error.message));
		intercept = (req, res) => { res.writeHead(302, { Location: 'https://example.invalid/' }); res.end(); return true; };
		await assert.rejects(client().testConnection(), /重定向/);
		intercept = (req, res) => { res.writeHead(200); res.end(Buffer.alloc(1024)); return true; };
		await assert.rejects(client().request('GET', 'large', undefined, {}, 10), /RESPONSE_TOO_LARGE/);
		intercept = () => true;
		await assert.rejects(client({ timeout: 40 }).testConnection(), /TIMEOUT/);
	});

	test('canceling an in-flight request and a broken response reject without an uncaught exception', async () => {
		let started;
		const received = new Promise(resolve => { started = resolve; });
		intercept = () => { started(); return true; };
		const dav = client();
		const work = assert.rejects(dav.testConnection(), /CANCELED/);
		await received; dav.dispose(); await work;
		intercept = (req, res) => {
			res.writeHead(200, { 'Content-Length': '1000' }); res.write('partial');
			setImmediate(() => res.destroy()); return true;
		};
		await assert.rejects(client().request('GET', 'broken'), /RESPONSE_INTERRUPTED|ECONNRESET/);
	});

	test('persistent concurrent writes stop after bounded retries without replacing remote state', async () => {
		const a = await device('a', { 'example.txt': text });
		intercept = (req, res) => {
			if (req.method === 'PUT' && req.url.endsWith('library.json')) { res.writeHead(412); res.end(); return true; }
			return false;
		};
		await assert.rejects(a.sync(), /合并重试次数/);
		assert.strictEqual(requests.filter(r => r.method === 'PUT' && r.url.endsWith('library.json')).length, 4);
		assert.strictEqual(files.has('/dav/novel-look/library.json'), false);
		intercept = undefined;
	});

	test('remote books remain cloud-only while matching local books still receive progress', async () => {
		const a = await device('a', { 'example.txt': text, 'new.txt': 'new cloud book' });
		progress(a, 'example.txt', 200, 40); await a.sync();
		const b = await device('b', { 'example.txt': text });
		progress(b, 'example.txt', 100, 10);
		const beforeBookReads = requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length;
		await b.sync();
		assert.strictEqual(b.state.get('lastOpenChapter').updatedAt, 200);
		assert.strictEqual(b.state.get('lastOpenChapter').characterOffset, 40);
		assert.strictEqual(requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length, beforeBookReads);
		await assert.rejects(fs.stat(path.join(b.context.globalStorageUri.fsPath, 'new.txt')), { code: 'ENOENT' });
	});

	test('connection check is read-only, validates endpoints and encodes folder names', async () => {
		await client().testConnection();
		assert.deepStrictEqual(requests.map(r => r.method), ['PROPFIND']);
		assert.strictEqual(requests[0].headers.depth, '0');
		await client({ directory: '小说/我的书' }).ensureDirectories();
		assert.ok(directories.has('/dav/' + encodeURIComponent('小说') + '/' + encodeURIComponent('我的书') + '/books/'));
		assert.throws(() => validateEndpoint('http://example.com/dav/'), /HTTPS/);
		assert.throws(() => validateEndpoint('https://user:password@example.com/dav/'), /账号/);
		assert.throws(() => directoryParts('../escape'), /同步目录/);
	});

	test('oversized local books are skipped and existing local files are never replaced by remote books', async () => {
		const largeText = text + '\nlarge unique content';
		const a = await device('a', { 'large.txt': largeText });
		assert.strictEqual((await a.sync(client(), 5)).skipped, 1);
		assert.ok(!files.get('/dav/novel-look/library.json')?.data.toString().includes(digest(largeText)));
		await a.sync();
		const id = digest(largeText);
		const b = await device('b', { 'large.txt': 'keep original' });
		await b.sync();
		assert.strictEqual(await fs.readFile(path.join(b.context.globalStorageUri.fsPath, 'large.txt'), 'utf8'), 'keep original');
		assert.ok(!(await fs.readdir(b.context.globalStorageUri.fsPath)).some(name => name.includes(id)));
	});

	test('disabled startup and manual command never connect; configuration stores password only in SecretStorage', async () => {
		const a = await device('a', { 'example.txt': text });
		await a.commands.get('novel-look.syncNow')();
		assert.strictEqual(requests.length, 0);
		a.settings.set('webdav.autoSync', false);
		const inputs = [url, 'fixture-user', 'novel-look', 'fixture-password'];
		a.vscode.window.showInputBox = async options => { const value = inputs.shift(); assert.strictEqual(options.validateInput(value), undefined); return value; };
		await a.commands.get('novel-look.configureWebDAV')();
		assert.strictEqual(a.settings.get('webdav.enabled'), true);
		assert.deepStrictEqual([...a.secrets.values()], ['fixture-password']);
		assert.ok(!JSON.stringify([...a.settings]).includes('fixture-password'));
		await a.commands.get('novel-look.testWebDAV')();
		assert.deepStrictEqual(requests.map(r => r.method), ['PROPFIND']);
		await a.commands.get('novel-look.syncNow')();
		assert.strictEqual(Object.keys(manifest().books).length, 1);
		assert.ok(a.messages.some(message => message.includes('同步完成')));
		await a.commands.get('novel-look.clearWebDAVPassword')();
		assert.strictEqual(a.secrets.size, 0);
		assert.strictEqual(a.settings.get('webdav.enabled'), false);
	});

	test('automatic sync stays idle outside reading, starts when opened, and flushes once when hidden', async () => {
		const a = await device('lifecycle', { 'example.txt': text });
		const inputs = [url, 'fixture-user', 'novel-look', 'fixture-password'];
		a.vscode.window.showInputBox = async options => {
			const value = inputs.shift();
			assert.strictEqual(options.validateInput(value), undefined);
			return value;
		};
		await a.commands.get('novel-look.configureWebDAV')();
		const beforeOpen = requests.length;
		await new Promise(resolve => setTimeout(resolve, 2200));
		assert.strictEqual(requests.length, beforeOpen, 'hidden reader must not start the initial timer');
		progress(a, 'example.txt', 400, 12);
		await a.open();
		await new Promise(resolve => setTimeout(resolve, 2200));
		const whileReading = requests.length;
		assert.ok(whileReading > beforeOpen, 'opening a reader should permit the initial sync');
		await a.commands.get('novel-look.hideReader')();
		const afterHide = requests.length;
		assert.ok(afterHide > whileReading, 'hiding a reader must await a final sync');
		await new Promise(resolve => setTimeout(resolve, 2200));
		assert.strictEqual(requests.length, afterHide, 'hidden reader must cancel subsequent automatic timers');
	});

	test('disabling the interval still flushes the final reading sync on hide', async () => {
		const a = await device('manual-only-final', { 'example.txt': text });
		a.settings.set('webdav.autoSync', false);
		const inputs = [url, 'fixture-user', 'novel-look', 'fixture-password'];
		a.vscode.window.showInputBox = async options => {
			const value = inputs.shift();
			assert.strictEqual(options.validateInput(value), undefined);
			return value;
		};
		await a.commands.get('novel-look.configureWebDAV')();
		await a.open();
		const beforeHide = requests.length;
		await a.commands.get('novel-look.hideReader')();
		assert.ok(requests.length > beforeHide, 'closing the reader must still perform the final sync');
		assert.ok(files.has('/dav/novel-look/library.json'));
	});

	test('reader pulls newer remote progress before constructing the chapter and does not overwrite it on open', async () => {
		const pullText = text + '\n云端读取专用内容';
		const source = await device('pull-source', { 'example.txt': pullText });
		progress(source, 'example.txt', 100, 30);
		await source.sync();
		const target = await device('pull-target', { 'example.txt': pullText });
		progress(target, 'example.txt', 50, 5);
		const inputs = [url, 'fixture-user', 'novel-look', 'fixture-password'];
		target.vscode.window.showInputBox = async options => {
			const value = inputs.shift();
			assert.strictEqual(options.validateInput(value), undefined);
			return value;
		};
		await target.commands.get('novel-look.configureWebDAV')();
		await target.open();
		const reader = target.reader();
		assert.strictEqual(reader.currentPage.position.characterOffset, 30);
		assert.strictEqual(target.state.get('lastOpenChapter').updatedAt, 100);
		assert.strictEqual(manifest().books[digest(pullText)].progress.characterOffset, 30);
	});

	test('reopening stale local view does not replace cloud progress; shortcut resumes synced chapter', async () => {
		const a = await device('a', { 'example.txt': text });
		progress(a, 'example.txt', 100);
		await a.open();
		const reader = a.reader();
		await a.open();
		assert.strictEqual(a.state.get('lastOpenChapter').updatedAt, 100);
		const remote = { ...a.state.get('lastOpenChapter'), characterOffset: 80, updatedAt: 200, deviceId: 'b' };
		a.state.set('readingProgress:' + remote.fullPath, remote);
		a.state.set('lastOpenChapter', remote);
		await reader.updatePosition(reader.currentPage.sessionId, { lineOffset: 0, characterOffset: 20 });
		assert.strictEqual(a.state.get('lastOpenChapter').updatedAt, 200);
		await a.open();
		assert.strictEqual(reader.currentPage.position.characterOffset, 80);
		const next = { ...remote, i: 3, title: '第三章 最后', characterOffset: 0, updatedAt: 300 };
		a.state.set('readingProgress:' + next.fullPath, next); a.state.set('lastOpenChapter', next);
		await a.open();
		assert.strictEqual(reader.currentPage.title, '第三章 最后');
		await a.commands.get('novel-look.openStatusBar')();
		await reader.moveChapter(-1);
		assert.ok(a.state.get('lastOpenChapter').updatedAt > 300);
	});

	test('explicitly returning to another book keeps identical progress timestamp', async () => {
		const a = await device('a', { 'example.txt': text });
		progress(a, 'example.txt', 100);
		await a.open();
		a.state.set('lastOpenChapter', { ...a.state.get('lastOpenChapter'), fullPath: '/another/book.txt', updatedAt: 200 });
		await a.reader().openChapter(a.reader().currentChapter);
		assert.strictEqual(a.state.get('lastOpenChapter').updatedAt, 100);
	});

	test('book import uses no-overwrite copy and directory reveal is platform neutral', async () => {
		const a = await device('a', { 'example.txt': 'original' });
		const external = path.join(root, 'example.txt'); await fs.writeFile(external, 'replacement');
		a.vscode.window.showOpenDialog = async () => [a.vscode.Uri.file(external)];
		await a.commands.get('novel-look.importBooks')();
		assert.strictEqual(await fs.readFile(path.join(a.context.globalStorageUri.fsPath, 'example.txt'), 'utf8'), 'original');
		const upperCase = path.join(root, 'other.TXT'); await fs.writeFile(upperCase, text);
		a.vscode.window.showOpenDialog = async () => [a.vscode.Uri.file(upperCase)];
		await a.commands.get('novel-look.importBooks')();
		assert.strictEqual(await fs.readFile(path.join(a.context.globalStorageUri.fsPath, 'other.txt'), 'utf8'), text);
		let revealed;
		a.commands.set('revealFileInOS', uri => { revealed = uri.fsPath; });
		await a.commands.get('novel-look.openExplorer')();
		assert.strictEqual(revealed, a.context.globalStorageUri.fsPath);
	});
});
