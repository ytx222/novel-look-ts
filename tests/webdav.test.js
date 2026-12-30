const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const { createHash } = require('crypto');
const { createHost } = require('./startup.test');
const { WebDavClient, validateEndpoint, directoryParts } = require('../out/sync/webdav');
const digest = data => createHash('sha256').update(data).digest('hex');
const progressKey = (name, data) => digest(name + '\0' + digest(data));
const text = '第一章 开始\n开篇正文\n第二章 继续\n' + '后续正文：'.repeat(60) + '\n第三章 最后\n结尾正文\n';
const maxBytes = 1024 * 1024;

// 使用真实 HTTP、条件请求和临时磁盘；只替换 VS Code 的 API 边界。
suite('WebDAV book and progress sync', function () {
	this.timeout(10000);
	let root, server, url, files, directories, requests, revision, intercept, hosts, clients;
	const store = (resource, data) => files.set(resource, { data: Buffer.from(data), etag: '"' + (++revision) + '"' });
	const progressPath = '/dav/novel-look/progress/reading-progress.json';
	const bookPath = name => `/dav/novel-look/books/${name.split('/').map(encodeURIComponent).join('/')}`;
	const readingProgress = () => JSON.parse(files.get(progressPath).data);
	const remoteProgress = (name, data) => readingProgress().entries[progressKey(name, data)]?.progress;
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
		host.book = filename => new (host.loadModule('treeView/Book').Book)(host.vscode.Uri.file(path.join(dir, filename)));
		host.syncProgress = (filename, dav = client(), options = {}) => host.loadModule('sync/progress').syncReadingProgress(dav, host.context, host.book(filename), options);
		host.upload = (filename, dav = client(), limit = maxBytes, type = 'book') => host.loadModule('sync/library').uploadBookItem(
			dav, host.context, { source: 'local', fullPath: path.join(dir, filename), type }, limit);
		host.download = (filename, dav = client(), limit = maxBytes, type = 'book') => host.loadModule('sync/library').downloadBookItem(
			dav, host.context, { source: 'remote', relativePath: filename, type }, limit);
		host.sync = async (dav = client()) => {
			const last = host.state.get('lastOpenChapter');
			const reading = last && last.fullPath.startsWith(dir + path.sep)
				? await host.syncProgress(path.relative(dir, last.fullPath), dav) : { progress: 0 };
			return { progress: reading.progress };
		};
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
			if (req.method === 'PROPFIND') {
				if (req.headers.depth !== '1') { res.writeHead(207); res.end('<multistatus/>'); return; }
				const prefix = req.url.replace(/\/+$/, '') + '/';
				if (!directories.has(prefix)) { res.writeHead(404); res.end(); return; }
				const children = [prefix, ...[...directories].filter(name => name.startsWith(prefix) && name !== prefix && !name.slice(prefix.length).replace(/\/$/, '').includes('/')),
					...[...files.keys()].filter(name => name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))];
				res.writeHead(207, { 'Content-Type': 'application/xml' });
				res.end('<d:multistatus xmlns:d="DAV:">' + children.map(name => `<d:response><d:href>${name.replace(/&/g, '&amp;')}</d:href><d:propstat><d:prop><d:resourcetype>${directories.has(name) ? '<d:collection/>' : ''}</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('') + '</d:multistatus>');
				return;
			}
			if (req.method === 'MKCOL') {
				const parent = req.url.slice(0, req.url.slice(0, -1).lastIndexOf('/') + 1);
				const status = directories.has(req.url) ? 405 : directories.has(parent) ? 201 : 409;
				if (status === 201) directories.add(req.url);
				res.writeHead(status); res.end(); return;
			}
			const existing = files.get(req.url);
			if (req.method === 'GET' || req.method === 'HEAD') { res.writeHead(existing ? 200 : 404, existing ? { ETag: existing.etag } : {}); res.end(req.method === 'GET' ? existing?.data : undefined); return; }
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
		for (const host of hosts) host.loadModule('sync').disposeSync();
		for (const dav of clients) dav.dispose();
		server.closeAllConnections?.();
		await new Promise(resolve => server.close(resolve));
		await fs.rm(root, { recursive: true, force: true });
	});

	test('two devices share identical TXT bytes and portable progress; newer rewind wins', async () => {
		const a = await device('mac', { '分组/example.txt': text });
		progress(a, '分组/example.txt', 100, 30);
		const first = await a.upload('分组', client(), maxBytes, 'dir');
		await a.sync();
		assert.strictEqual(first.uploaded, 1);
		assert.ok(directories.has('/dav/novel-look/books/'));
		assert.ok(directories.has('/dav/novel-look/progress/'));
		assert.deepStrictEqual([...files.keys()].sort(), [bookPath('分组/example.txt'), progressPath].sort());
		assert.deepStrictEqual(files.get(bookPath('分组/example.txt')).data, Buffer.from(text));
		assert.ok(directories.has('/dav/novel-look/books/' + encodeURIComponent('分组') + '/'));
		assert.strictEqual(readingProgress().lastRead.key, progressKey('example.txt', text));
		assert.ok(!JSON.stringify(readingProgress()).includes(root));
		const b = await device('windows', { '分组/example.txt': text });
		const beforeBookReads = requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length;
		await b.sync();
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

	test('progress matches exact filename and hash across directories without uploading TXT', async () => {
		const source = await device('progress-source', { 'first/example.txt': text });
		progress(source, 'first/example.txt', 100, 30);
		await source.syncProgress('first/example.txt');
		assert.strictEqual(remoteProgress('example.txt', text).characterOffset, 30);
		assert.strictEqual(Object.keys(readingProgress().entries).length, 1);
		assert.strictEqual(files.has('/dav/novel-look/library.json'), false);
		assert.strictEqual(directories.has('/dav/novel-look/books/'), false);
		assert.ok(!requests.some(r => r.url.includes('/books/')));

		const target = await device('progress-target', {
			'second/example.txt': text,
			'renamed.txt': text,
			'different/example.txt': text + ' changed',
		});
		const pull = filename => target.syncProgress(filename, client(), { pullOnly: true });
		await pull('second/example.txt');
		assert.strictEqual(target.state.get('readingProgress:' + path.join(target.context.globalStorageUri.fsPath, 'second/example.txt')).characterOffset, 30);
		await pull('renamed.txt');
		await pull('different/example.txt');
		assert.strictEqual(target.state.get('readingProgress:' + path.join(target.context.globalStorageUri.fsPath, 'renamed.txt')), undefined);
		assert.strictEqual(target.state.get('readingProgress:' + path.join(target.context.globalStorageUri.fsPath, 'different/example.txt')), undefined);
	});

	test('progress uses only the selected Book and writes under the progress directory', async () => {
		const a = await device('single-book', { 'one.txt': text, 'two.txt': text + 'other' });
		progress(a, 'one.txt', 100, 30);
		const readFiles = [];
		const readFile = a.workspaceFs.readFile;
		a.workspaceFs.readFile = async uri => { readFiles.push(uri.fsPath); return readFile(uri); };
		a.workspaceFs.readDirectory = async () => { throw new Error('progress must not scan the bookcase'); };
		await a.syncProgress('one.txt');
		assert.deepStrictEqual(readFiles, [path.join(a.context.globalStorageUri.fsPath, 'one.txt')]);
		assert.deepStrictEqual([...files.keys()], [progressPath]);
		assert.ok(directories.has('/dav/novel-look/progress/'));
		assert.ok(!directories.has('/dav/novel-look/books/'));
	});

	test('a changed TXT at the same local path does not inherit its old hash progress', async () => {
		const a = await device('changed-content', { 'example.txt': text });
		const old = progress(a, 'example.txt', 100, 30);
		a.state.set('readingProgress:' + old.fullPath, { ...old, bookHash: digest(text) });
		a.state.set('lastOpenChapter', { ...old, bookHash: digest(text) });
		await fs.writeFile(old.fullPath, text + '\nchanged');
		await a.syncProgress('example.txt');
		assert.strictEqual(files.has(progressPath), false);
		await a.open();
		assert.strictEqual(a.reader().currentPage.position.characterOffset, 0);
		assert.strictEqual(a.state.get('lastOpenChapter').bookHash, digest(text + '\nchanged'));
	});

	test('hash-only lookup reuses the last hash without stat or another read', async () => {
		const a = await device('hash-cache', { 'example.txt': text });
		const book = a.book('example.txt');
		let reads = 0;
		const readFile = a.workspaceFs.readFile;
		a.workspaceFs.readFile = async uri => { reads++; return readFile(uri); };
		a.workspaceFs.stat = async () => { throw new Error('hash lookup must not stat'); };
		const [first, concurrent] = await Promise.all([book.getContentHash(), book.getContentHash()]);
		assert.strictEqual(first, digest(text));
		assert.strictEqual(concurrent, first);
		assert.strictEqual(reads, 1);
		await fs.writeFile(path.join(a.context.globalStorageUri.fsPath, 'example.txt'), text + '\nchanged');
		assert.strictEqual(await book.getContentHash(), first);
		assert.strictEqual(reads, 1);
		assert.strictEqual(await a.book('example.txt').getContentHash(), digest(text + '\nchanged'));
		assert.strictEqual(reads, 2);
	});

	test('saving each reading position reuses the opened session hash without file I/O', async () => {
		const a = await device('persist-cache', { 'example.txt': text });
		progress(a, 'example.txt', 100, 0);
		await a.open();
		const reader = a.reader();
		a.workspaceFs.stat = async () => { throw new Error('persist must not stat'); };
		a.workspaceFs.readFile = async () => { throw new Error('persist must not read TXT'); };
		await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 0, characterOffset: 5 });
		assert.strictEqual(a.state.get('lastOpenChapter').characterOffset, 5);
		assert.strictEqual(a.state.get('lastOpenChapter').bookHash, digest(text));
	});

	test('pulling a newer position preserves local append metadata without uploading it', async () => {
		const a = await device('local-append', { 'example.txt': text });
		progress(a, 'example.txt', 100, 5);
		await a.open();
		await a.sync();
		assert.ok(!('bookBytes' in remoteProgress('example.txt', text)));
		const b = await device('remote-append', { 'example.txt': text });
		progress(b, 'example.txt', a.state.get('lastOpenChapter').updatedAt + 100, 15);
		await b.sync();
		await a.sync();
		const saved = a.state.get('lastOpenChapter');
		assert.equal(saved.characterOffset, 15);
		assert.equal(saved.bookBytes, Buffer.byteLength(text));
		await a.reader().hideReader();
		await fs.appendFile(saved.fullPath, '第四章 更新\n新增正文\n');
		await a.commands.get('novel-look.refreshFile')();
		await a.open();
		assert.equal(a.reader().currentPage.position.characterOffset, 15);
	});

	test('pre-open pull reads and updates only its target book', async () => {
		const source = await device('scoped-source', { 'one.txt': text, 'two.txt': text + 'two' });
		progress(source, 'one.txt', 100, 30);
		progress(source, 'two.txt', 200, 40);
		await source.syncProgress('one.txt');
		await source.syncProgress('two.txt');
		const target = await device('scoped-target', { 'one.txt': text, 'two.txt': text + 'two' });
		progress(target, 'one.txt', 10, 1);
		const untouched = progress(target, 'two.txt', 10, 2);
		const readFiles = [];
		const readFile = target.workspaceFs.readFile;
		target.workspaceFs.readFile = async uri => { readFiles.push(uri.fsPath); return readFile(uri); };
		const before = requests.length;
		await target.syncProgress('one.txt', client(), { pullOnly: true });
		assert.deepStrictEqual(readFiles, [path.join(target.context.globalStorageUri.fsPath, 'one.txt')]);
		assert.strictEqual(target.state.get('readingProgress:' + path.join(target.context.globalStorageUri.fsPath, 'one.txt')).characterOffset, 30);
		assert.strictEqual(target.state.get('readingProgress:' + untouched.fullPath), untouched);
		assert.strictEqual(target.state.get('lastOpenChapter'), untouched);
		assert.ok(requests.slice(before).every(r => r.method === 'GET' && r.url.endsWith('reading-progress.json')));
	});

	test('two local paths with the same filename and hash keep the newer position', async () => {
		const a = await device('duplicate-paths', { 'first/example.txt': text, 'second/example.txt': text });
		progress(a, 'first/example.txt', 200, 70);
		progress(a, 'second/example.txt', 100, 10);
		await a.syncProgress('first/example.txt');
		await a.syncProgress('second/example.txt');
		assert.strictEqual(Object.keys(readingProgress().entries).length, 1);
		assert.strictEqual(remoteProgress('example.txt', text).characterOffset, 70);
		assert.strictEqual(a.state.get('lastOpenChapter').characterOffset, 70);
		assert.strictEqual(readingProgress().lastRead.updatedAt, 200);
	});

	test('progress sync never reads a damaged TXT index', async () => {
		const a = await device('independent-progress', { 'example.txt': text });
		progress(a, 'example.txt', 100, 25);
		store('/dav/novel-look/library.json', '{broken index');
		await a.syncProgress('example.txt');
		assert.strictEqual(remoteProgress('example.txt', text).characterOffset, 25);
		assert.ok(!requests.some(r => r.method === 'GET' && r.url.endsWith('library.json')));
		assert.ok(!requests.some(r => r.url.includes('/books/')));
	});

	test('upload touches only the selected file or folder and preserves original paths and bytes', async () => {
		const a = await device('a', { 'example.txt': text, 'nested/example.txt': text, 'nested/deep/renamed.txt': text, 'untouched.txt': 'local only' });
		assert.strictEqual((await a.upload('example.txt')).uploaded, 1);
		assert.strictEqual((await a.upload('nested', client(), maxBytes, 'dir')).uploaded, 2);
		assert.deepStrictEqual([...files.keys()].sort(), [bookPath('example.txt'), bookPath('nested/example.txt'), bookPath('nested/deep/renamed.txt')].sort());
		assert.deepStrictEqual(files.get(bookPath('nested/deep/renamed.txt')).data, Buffer.from(text));
		assert.ok(!files.has(bookPath('untouched.txt')));
	});

	test('uploaded TXT preserves a Unicode original filename', async () => {
		const name = '中文 空格#%.txt';
		const a = await device('unicode-name', { [name]: text });
		await a.upload(name);
		assert.deepStrictEqual(files.get(bookPath(name)).data, Buffer.from(text));
	});

	test('upload asks before replacing an existing remote path', async () => {
		const a = await device('confirm', { 'confirm.txt': text });
		await a.upload('confirm.txt');
		await fs.writeFile(path.join(a.context.globalStorageUri.fsPath, 'confirm.txt'), 'new content');
		a.vscode.window.showWarningMessage = async () => '跳过已有文件';
		assert.strictEqual((await a.upload('confirm.txt')).uploaded, 0);
		assert.deepStrictEqual(files.get(bookPath('confirm.txt')).data, Buffer.from(text));
		a.vscode.window.showWarningMessage = async () => '覆盖';
		assert.strictEqual((await a.upload('confirm.txt')).uploaded, 1);
		assert.deepStrictEqual(files.get(bookPath('confirm.txt')).data, Buffer.from('new content'));
	});

	test('folder download restores nested remote TXT without scanning another cloud folder', async () => {
		const source = await device('folder-source', { '分类/one.txt': text, '分类/子目录/two.txt': '第二本', '别处/other.txt': 'not selected' });
		await source.upload('分类', client(), maxBytes, 'dir');
		await source.upload('别处', client(), maxBytes, 'dir');
		const target = await device('folder-target');
		await fs.mkdir(path.join(target.context.globalStorageUri.fsPath, '分类'));
		const before = requests.length;
		const result = await target.download('分类', client(), maxBytes, 'dir');
		assert.strictEqual(result.downloaded, 2);
		assert.strictEqual(await fs.readFile(path.join(target.context.globalStorageUri.fsPath, '云同步/分类/one.txt'), 'utf8'), text);
		assert.strictEqual(await fs.readFile(path.join(target.context.globalStorageUri.fsPath, '云同步/分类/子目录/two.txt'), 'utf8'), '第二本');
		assert.ok(requests.slice(before).every(request => !request.url.includes(encodeURIComponent('别处'))));
		await assert.rejects(fs.stat(path.join(target.context.globalStorageUri.fsPath, '别处/other.txt')), { code: 'ENOENT' });
	});

	test('download asks before replacing a local TXT and preserves it when skipped', async () => {
		const source = await device('download-source', { 'same.txt': text });
		await source.upload('same.txt');
		const target = await device('download-target', { '云同步/same.txt': 'local content' });
		target.vscode.window.showWarningMessage = async () => '跳过已有文件';
		assert.strictEqual((await target.download('same.txt')).downloaded, 0);
		assert.strictEqual(await fs.readFile(path.join(target.context.globalStorageUri.fsPath, '云同步/same.txt'), 'utf8'), 'local content');
		target.vscode.window.showWarningMessage = async () => '覆盖';
		assert.strictEqual((await target.download('same.txt')).downloaded, 1);
		assert.strictEqual(await fs.readFile(path.join(target.context.globalStorageUri.fsPath, '云同步/same.txt'), 'utf8'), text);
	});

	test('download does not overwrite a local file created during GET', async () => {
		const source = await device('new-source', { 'book.txt': text });
		await source.upload('book.txt');
		const target = await device('new-target');
		const folder = path.join(target.context.globalStorageUri.fsPath, '云同步');
		await fs.mkdir(folder, { recursive: true });
		const file = path.join(folder, 'book.txt');
		intercept = async req => {
			if (req.method === 'GET' && req.url === bookPath('book.txt')) await fs.writeFile(file, 'new local text');
			return false;
		};
		await assert.rejects(target.download('book.txt'), /本地文件/);
		assert.equal(await fs.readFile(file, 'utf8'), 'new local text');
		assert.deepEqual(await fs.readdir(folder), ['book.txt']);
	});

	test('folder download preserves edits after confirmation and retries only the changed file', async () => {
		const source = await device('edited-source', { '分类/a.txt': text, '分类/b.txt': text });
		await source.upload('分类', client(), maxBytes, 'dir');
		const target = await device('edited-target', { '云同步/分类/a.txt': 'original' });
		const folder = path.join(target.context.globalStorageUri.fsPath, '云同步/分类');
		const file = path.join(folder, 'a.txt');
		target.vscode.window.showWarningMessage = async () => '覆盖';
		intercept = async req => {
			if (req.method === 'GET' && req.url === bookPath('分类/a.txt')) await fs.writeFile(file, 'edited after confirmation');
			return false;
		};
		const result = await target.download('分类', client(), maxBytes, 'dir');
		assert.equal(result.downloaded, 1);
		assert.deepEqual(result.failures.map(f => f.item.relativePath), ['分类/a.txt']);
		assert.equal(await fs.readFile(file, 'utf8'), 'edited after confirmation');
		assert.equal(await fs.readFile(path.join(folder, 'b.txt'), 'utf8'), text);
		intercept = undefined;
		await target.loadModule('sync/library').downloadBookItem(client(), target.context, result.failures[0].item, maxBytes);
		assert.equal(await fs.readFile(file, 'utf8'), text);
	});

	test('failed writes remove the incomplete download', async () => {
		const source = await device('partial-write-source', { 'book.txt': text });
		await source.upload('book.txt');
		const target = await device('partial-write-target');
		target.workspaceFs.writeFile = async uri => {
			await fs.writeFile(uri.fsPath, 'partial');
			throw new Error('disk full');
		};
		await assert.rejects(target.download('book.txt'), /disk full/);
		assert.deepEqual(await fs.readdir(path.join(target.context.globalStorageUri.fsPath, '云同步')), []);
	});

	test('selected item and remote href cannot escape the bookshelf directory', async () => {
		const target = await device('safe-target');
		await assert.rejects(target.upload('../outside.txt'), /只能同步书架/);
		await fs.mkdir(path.join(target.context.globalStorageUri.fsPath, '分类'));
		await client().ensureBooksDirectory();
		const dav = client();
		await dav.request('MKCOL', 'books/分类');
		intercept = (req, res) => {
			if (req.method !== 'PROPFIND') return false;
			res.writeHead(207);
			res.end('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/novel-look/books/%2e%2e/escape.txt</d:href></d:response></d:multistatus>');
			return true;
		};
		await assert.rejects(target.download('分类', dav, maxBytes, 'dir'), /目录外/);
	});

	test('local and remote items expose transfer actions by source', async () => {
		const manifest = require('../package.json');
		const menus = manifest.contributes.menus['view/item/context'];
		assert.match(menus.find(item => item.command.endsWith('.uploadBookItem')).when, /novelLookLocalBook/);
		assert.ok(!menus.find(item => item.command.endsWith('.uploadBookItem')).when.includes('novelLookRemote'));
		assert.match(menus.find(item => item.command.endsWith('.downloadBookItem')).when, /novelLookRemoteBook/);
		const a = await device('wrong-source', { 'example.txt': text });
		await assert.rejects(a.loadModule('sync/library').downloadBookItem(client(), a.context, a.book('example.txt'), maxBytes), /云书籍/);
	});

	test('identical local and remote progress does not upload or refresh its timestamp', async () => {
		const bookText = text + '\nprogress-equality-book';
		const a = await device('same-progress', { 'same.txt': bookText });
		const local = progress(a, 'same.txt', 123, 7);
		await a.sync();
		const remoteBefore = { ...remoteProgress('same.txt', bookText) };
		const progressWrites = requests.filter(r => r.method === 'PUT' && r.url.endsWith('reading-progress.json')).length;
		await a.sync();
		assert.strictEqual(requests.filter(r => r.method === 'PUT' && r.url.endsWith('reading-progress.json')).length, progressWrites);
		assert.deepStrictEqual(remoteProgress('same.txt', bookText), remoteBefore);
		assert.strictEqual(a.state.get('lastOpenChapter').updatedAt, local.updatedAt);
	});

	test('ETag conflict retries and retains newer progress without coupling TXT upload', async () => {
		const a = await device('a', { 'example.txt': text });
		const b = await device('b', { 'other.txt': 'another book' });
		progress(a, 'example.txt', 100);
		progress(b, 'other.txt', 200);
		await Promise.all([a.sync(), b.sync()]);
		assert.strictEqual([...files.keys()].filter(name => name.includes('/books/')).length, 0);
		assert.strictEqual(remoteProgress('example.txt', text).updatedAt, 100);
		assert.strictEqual(remoteProgress('other.txt', 'another book').updatedAt, 200);
		assert.ok(requests.some(r => r.status === 412), 'must exercise a real conditional write conflict');
		assert.ok(!requests.some(r => r.url.includes('/books/')));
	});

	test('progress written during network I/O is not overwritten by an older remote position', async () => {
		const a = await device('a', { 'example.txt': text });
		progress(a, 'example.txt', 200); await a.sync();
		const b = await device('b', { 'example.txt': text });
		progress(b, 'example.txt', 100);
		intercept = (req) => { if (req.method === 'GET' && req.url.endsWith('reading-progress.json')) progress(b, 'example.txt', 300, 80); return false; };
		await b.sync();
		assert.strictEqual(b.state.get('lastOpenChapter').updatedAt, 300);
		assert.strictEqual(remoteProgress('example.txt', text).characterOffset, 80);
	});

	test('a remote response for the old TXT cannot overwrite a newer local version', async () => {
		const source = await device('old-version-source', { 'example.txt': text });
		progress(source, 'example.txt', 200, 30);
		await source.sync();
		const target = await device('old-version-target', { 'example.txt': text });
		const old = progress(target, 'example.txt', 100, 10);
		const key = 'readingProgress:' + old.fullPath;
		old.bookHash = digest(text);
		const revised = { ...old, bookHash: digest(text + 'new'), i: 3, characterOffset: 0, updatedAt: 300 };
		intercept = request => {
			if (request.method === 'GET' && request.url === progressPath) {
				target.state.set(key, revised);
				target.state.set('lastOpenChapter', revised);
			}
			return false;
		};
		await target.sync();
		assert.strictEqual(target.state.get(key), revised);
		assert.strictEqual(target.state.get('lastOpenChapter'), revised);
		intercept = undefined;
		await target.syncProgress('example.txt', client(), { bookHash: old.bookHash });
		assert.strictEqual(target.state.get(key), revised, 'a queued sync pinned to the old version must also preserve the new one');
	});

	test('failed book upload leaves no partial TXT; retry recovers', async () => {
		const a = await device('a', { 'example.txt': text });
		intercept = (req, res) => { if (req.method === 'PUT' && req.url.includes('/books/')) { res.writeHead(503); res.end(); return true; } return false; };
		await assert.rejects(a.upload('example.txt'), /503/);
		assert.strictEqual(files.has(bookPath('example.txt')), false);
		intercept = undefined;
		await a.upload('example.txt'); assert.ok(files.has(bookPath('example.txt')));
	});

	test('invalid progress and missing ETag fail without losing local progress; TXT remains independent', async () => {
		const a = await device('a', { 'example.txt': text });
		const saved = progress(a, 'example.txt', 100);
		store(progressPath, '{bad json');
		await assert.rejects(a.syncProgress('example.txt'), /JSON/);
		assert.strictEqual(a.state.get('lastOpenChapter'), saved);
		intercept = (req, res) => { if (req.method === 'GET' && req.url === progressPath) { res.writeHead(200); res.end('{"version":1,"entries":{}}'); return true; } return false; };
		await assert.rejects(a.syncProgress('example.txt'), /ETag/);
		intercept = undefined;
		store('/dav/novel-look/library.json', '{old broken index');
		store(bookPath('legacy.txt'), 'corrupted');
		const beforeBookReads = requests.filter(r => r.method === 'GET' && r.url.includes('/books/')).length;
		await a.upload('example.txt');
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

	test('persistent progress conflicts stop after bounded retries without replacing remote state', async () => {
		const a = await device('a', { 'example.txt': text });
		progress(a, 'example.txt', 100);
		intercept = (req, res) => {
			if (req.method === 'PUT' && req.url === progressPath) { res.writeHead(412); res.end(); return true; }
			return false;
		};
		await assert.rejects(a.syncProgress('example.txt'), /同时同步阅读进度/);
		assert.strictEqual(requests.filter(r => r.method === 'PUT' && r.url === progressPath).length, 4);
		assert.strictEqual(files.has(progressPath), false);
		intercept = undefined;
	});

	test('remote books remain cloud-only while matching local books still receive progress', async () => {
		const a = await device('a', { 'example.txt': text, 'new.txt': 'new cloud book' });
		progress(a, 'example.txt', 200, 40); await a.sync(); await a.upload('new.txt');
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
		await client({ directory: '小说/我的书' }).ensureBooksDirectory();
		assert.ok(directories.has('/dav/' + encodeURIComponent('小说') + '/' + encodeURIComponent('我的书') + '/books/'));
		assert.throws(() => validateEndpoint('http://example.com/dav/'), /HTTPS/);
		assert.throws(() => validateEndpoint('https://user:password@example.com/dav/'), /账号/);
		assert.throws(() => directoryParts('../escape'), /同步目录/);
	});

	test('oversized local books are skipped and existing local files are never replaced by remote books', async () => {
		const largeText = text + '\nlarge unique content';
		const a = await device('a', { 'large.txt': largeText });
		assert.strictEqual((await a.upload('large.txt', client(), 5)).skipped, 1);
		assert.ok(!files.has(bookPath('large.txt')));
		await a.upload('large.txt');
		const id = digest(largeText);
		const b = await device('b', { 'large.txt': 'keep original' });
		await b.sync();
		assert.strictEqual(await fs.readFile(path.join(b.context.globalStorageUri.fsPath, 'large.txt'), 'utf8'), 'keep original');
		assert.ok(!(await fs.readdir(b.context.globalStorageUri.fsPath)).some(name => name.includes(id)));
	});

	test('disabled startup and manual command never connect; configuration stores password only in SecretStorage', async () => {
		const a = await device('a', { 'example.txt': text });
		await a.commands.get('novel-look.syncBooksNow')();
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
		await a.commands.get('novel-look.syncBooksNow')();
		assert.ok(!files.has(bookPath('example.txt')));
		await a.commands.get('novel-look.uploadBookItem')({ source: 'local', fullPath: path.join(a.context.globalStorageUri.fsPath, 'example.txt'), type: 'book' });
		assert.ok(files.has(bookPath('example.txt')));
		assert.ok(a.messages.some(message => message.includes('同步完成')));
		await a.commands.get('novel-look.clearWebDAVPassword')();
		assert.strictEqual(a.secrets.size, 0);
		assert.strictEqual(a.settings.get('webdav.enabled'), false);
	});

	test('manual TXT and current-book progress commands do not trigger each other', async () => {
		const a = await device('separate-commands', { 'example.txt': text });
		progress(a, 'example.txt', 100, 30);
		a.settings.set('webdav.autoSync', false);
		const inputs = [url, 'fixture-user', 'novel-look', 'fixture-password'];
		a.vscode.window.showInputBox = async options => {
			const value = inputs.shift();
			assert.strictEqual(options.validateInput(value), undefined);
			return value;
		};
		await a.commands.get('novel-look.configureWebDAV')();
		store('/dav/novel-look/library.json', '{legacy index');
		await a.commands.get('novel-look.syncBooksNow')();
		assert.strictEqual(a.commands.get('novel-look.syncNow'), a.commands.get('novel-look.syncBooksNow'));
		assert.ok(!files.has(bookPath('example.txt')));
		await a.commands.get('novel-look.uploadBookItem')({ source: 'local', fullPath: path.join(a.context.globalStorageUri.fsPath, 'example.txt'), type: 'book' });
		assert.ok(files.has(bookPath('example.txt')));
		assert.ok(!files.has(progressPath));
		assert.strictEqual(files.get('/dav/novel-look/library.json').data.toString(), '{legacy index');
		const bookWrites = requests.filter(r => r.method === 'PUT' && r.url.includes('/books/')).length;
		await a.open();
		await a.commands.get('novel-look.syncProgressNow')();
		assert.ok(files.has(progressPath));
		assert.strictEqual(requests.filter(r => r.method === 'PUT' && r.url.includes('/books/')).length, bookWrites);
		assert.ok([...files.keys()].filter(name => name.includes('/books/')).every(name => name.endsWith('.txt')));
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
		assert.ok(files.has(progressPath));
		assert.ok(!files.has('/dav/novel-look/library.json'));
		assert.ok(!requests.some(r => r.url.includes('/books/')));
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
		progress(a, 'example.txt', 400, 12);
		await a.open();
		const beforeHide = requests.length;
		await a.commands.get('novel-look.hideReader')();
		assert.ok(requests.length > beforeHide, 'closing the reader must still perform the final sync');
		assert.ok(files.has(progressPath));
		assert.ok(!files.has('/dav/novel-look/library.json'));
		assert.ok(!requests.some(r => r.url.includes('/books/')));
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
		assert.strictEqual(remoteProgress('example.txt', pullText).characterOffset, 30);
	});

	test('failed pre-open sync keeps local reading available and offers a pull-only retry', async () => {
		const target = await device('pull-retry', { 'example.txt': text });
		progress(target, 'example.txt', 100, 5);
		const inputs = [url, 'fixture-user', 'novel-look', 'fixture-password'];
		target.vscode.window.showInputBox = async options => {
			const value = inputs.shift();
			assert.strictEqual(options.validateInput(value), undefined);
			return value;
		};
		await target.commands.get('novel-look.configureWebDAV')();
		let failed = false;
		intercept = (_request, response) => {
			if (failed) return false;
			failed = true;
			response.writeHead(503);
			response.end('temporary failure');
			return true;
		};
		let prompt;
		target.vscode.window.showErrorMessage = async (message, ...actions) => {
			prompt = { message, actions };
			return '重新同步';
		};
		const commandName = 'novel-look.syncBeforeOpen';
		const syncBeforeOpen = target.commands.get(commandName);
		let attempts = 0;
		const paths = [];
		let finishRetry;
		const retried = new Promise(resolve => { finishRetry = resolve; });
		target.commands.set(commandName, async (...args) => {
			attempts++;
			paths.push(args[0]);
			const result = await syncBeforeOpen(...args);
			if (attempts === 2) finishRetry();
			return result;
		});

		await target.open();
		await retried;
		assert.strictEqual(target.opened.length, 1, 'sync failure must not block local reading');
		assert.match(prompt.message, /打开阅读前同步失败/);
		assert.deepStrictEqual(prompt.actions, ['重新同步']);
		assert.strictEqual(attempts, 2);
		assert.deepStrictEqual(paths.map(book => book.fullPath), Array(2).fill(path.join(target.context.globalStorageUri.fsPath, 'example.txt')));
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
		await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 0, characterOffset: 20 });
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
	/** 使用模拟服务配置真实同步入口，不触碰用户账号。 */
	function connectHost(host) {
		host.settings.set('webdav.enabled', true);
		host.settings.set('webdav.url', url);
		host.settings.set('webdav.username', 'fixture-user');
		host.secrets.set(host.loadModule('sync').getWebDavSecretKey(url, 'fixture-user'), 'fixture-password');
	}

	test('empty local shelf browses remote folders and downloads selected book before reading', async () => {
		const source = await device('cloud-source', { '分类/example.txt': text });
		await source.upload('分类', client(), maxBytes, 'dir');
		const target = await device('cloud-target'); connectHost(target);
		const roots = await target.tree().getChildren();
		const remote = roots.find(item => item.source === 'remote');
		assert.equal(target.tree().bookMap.size, 0);
		const folders = await remote.getChildren();
		const books = await folders[0].getChildren();
		assert.equal(books[0].relativePath, '分类/example.txt');
		await target.commands.get('novel-look.downloadAndRead')(books[0]);
		assert.equal(target.reader().currentChapter.book.fullPath, path.join(target.context.globalStorageUri.fsPath, '云同步/分类/example.txt'));
		assert.equal(await fs.readFile(target.reader().currentChapter.book.fullPath, 'utf8'), text);
		await target.upload('云同步/分类/example.txt');
		assert.ok(!files.has(bookPath('云同步/分类/example.txt')));
	});

	test('switching books settles old progress and pulls the target book first', async () => {
		const source = await device('switch-source', { 'B.txt': text });
		progress(source, 'B.txt', 300, 60); await source.syncProgress('B.txt');
		const target = await device('switch-target', { 'A.txt': text, 'B.txt': text }); connectHost(target);
		await target.commands.get('novel-look.openStatusBar')(target.book('A.txt'));
		await target.reader().moveLine(1);
		const aProgress = { ...target.state.get('lastOpenChapter') };
		await target.commands.get('novel-look.openStatusBar')(target.book('B.txt'));
		assert.equal(remoteProgress('A.txt', text).lineOffset, aProgress.lineOffset);
		assert.equal(remoteProgress('A.txt', text).characterOffset, aProgress.characterOffset);
		assert.equal(target.reader().currentPage.position.characterOffset, 60);
		assert.equal(target.state.get('lastOpenChapter').updatedAt, 300);
	});

	test('concurrent hide and deactivate settle once before disposing sync', async () => {
		const target = await device('close-once', { 'example.txt': text }); connectHost(target);
		await target.commands.get('novel-look.openStatusBar')(target.book('example.txt'));
		await target.reader().moveLine(1);
		const before = requests.filter(req => req.method === 'GET' && req.url === progressPath).length;
		await Promise.all([target.reader().hideReader(), target.loadModule('extension').deactivate()]);
		const after = requests.filter(req => req.method === 'GET' && req.url === progressPath).length;
		assert.equal(after - before, 1);
		assert.equal(remoteProgress('example.txt', text).characterOffset, target.state.get('lastOpenChapter').characterOffset);
	});

	test('same-name different-content books have independent read groups', async () => {
		const target = await device('read-identity', { 'one/example.txt': text, 'two/example.txt': text + '\n第二份' });
		const one = target.book('one/example.txt'); await one.getChapterList(); one.setReadChapter(2);
		const two = target.book('two/example.txt'); await two.getChapterList();
		assert.equal(two.readList[2], undefined);
		assert.equal((await target.book('one/example.txt').getChapterList())[0].child.length, 1);
	});

	test('folder transfer continues after a failed file and preserves only failed retry targets', async () => {
		const source = await device('partial-source', { '分类/one.txt': text, '分类/two.txt': text });
		intercept = (req, res) => {
			if (req.method === 'PUT' && req.url.endsWith('one.txt')) { res.writeHead(503); res.end(); return true; }
			return false;
		};
		const upload = await source.upload('分类', client(), maxBytes, 'dir');
		assert.equal(upload.uploaded, 1); assert.equal(upload.failures.length, 1);
		assert.equal(upload.failures[0].item.fullPath, path.join(source.context.globalStorageUri.fsPath, '分类/one.txt'));
		intercept = undefined;
		await source.loadModule('sync/library').uploadBookItem(client(), source.context, upload.failures[0].item, maxBytes);
		const target = await device('partial-target');
		intercept = (req, res) => {
			if (req.method === 'GET' && req.url.endsWith('one.txt')) { res.writeHead(503); res.end(); return true; }
			return false;
		};
		const downloaded = await target.download('分类', client(), maxBytes, 'dir');
		assert.equal(downloaded.downloaded, 1); assert.equal(downloaded.failures[0].item.relativePath, '分类/one.txt');
		intercept = undefined;
		await target.loadModule('sync/library').downloadBookItem(client(), target.context, downloaded.failures[0].item, maxBytes);
		assert.equal(await fs.readFile(path.join(target.context.globalStorageUri.fsPath, '云同步/分类/one.txt'), 'utf8'), text);
	});

	test('oversized remote TXT is skipped without writing a partial local file', async () => {
		const source = await device('large-source', { 'large.txt': text }); await source.upload('large.txt');
		const target = await device('large-target');
		const result = await target.download('large.txt', client(), 5);
		assert.equal(result.skipped, 1); assert.equal(result.downloaded, 0);
		await assert.rejects(fs.stat(path.join(target.context.globalStorageUri.fsPath, '云同步/large.txt')), { code: 'ENOENT' });
	});

	test('uploading the local cloud-download root maps only its contents to books root', async () => {
		const source = await device('download-root', { '云同步/分类/book.txt': text, 'other.txt': 'not selected' });
		const result = await source.upload('云同步', client(), maxBytes, 'dir');
		assert.equal(result.uploaded, 1);
		assert.ok(files.has(bookPath('分类/book.txt')));
		assert.ok(!files.has(bookPath('云同步/分类/book.txt')));
		assert.ok(!files.has(bookPath('other.txt')));
	});

	test('the selected remote root downloads TXT into cloud-download root without a path prefix', async () => {
		const source = await device('remote-root-source', { '分类/book.txt': text });
		await source.upload('分类', client(), maxBytes, 'dir');
		const target = await device('remote-root-target');
		const result = await target.download('', client(), maxBytes, 'dir');
		assert.equal(result.downloaded, 1);
		assert.equal(await fs.readFile(path.join(target.context.globalStorageUri.fsPath, '云同步/分类/book.txt'), 'utf8'), text);
	});

});
