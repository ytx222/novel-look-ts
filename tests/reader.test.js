const assert = require('assert');
const { createHost } = require('./startup.test');

const text = '第一章 开始\n开篇正文\n\n第二章 继续\n' + '长段落😀'.repeat(32) + '\n   下一个正文行   \n\n结尾正文\n第三章 之后\n新的正文\n';
const position = reader => JSON.parse(JSON.stringify(reader.currentPage.position));

suite('Shared reading progress', () => {
	test('status bar opens cold without a Webview and reads every segment of a long Unicode line', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.commands.get('novel-look.openStatusBar')();
		assert.strictEqual(host.opened.length, 0);
		assert.ok(host.statusItems[0].visible);
		const reader = host.reader();
		let result = '';
		while (reader.currentPage.position.lineOffset === 0) {
			const chunk = reader.getText();
			assert.ok(Array.from(chunk).length <= 45);
			assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk));
			result += chunk;
			await reader.moveLine(1);
		}
		assert.strictEqual(result, '长段落😀'.repeat(32));
		assert.strictEqual(reader.getText(), '下一个正文行');
		assert.strictEqual(host.state.get('lastOpenChapter').lineOffset, 1);
		assert.strictEqual(host.state.get('lastOpenChapter').version, 1);
	});

	test('webview, status bar, comments and restart share the same position', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.open();
		const reader = host.reader();
		await reader.updatePosition(reader.currentPage.sessionId, { lineOffset: 1, characterOffset: 2 });
		await host.commands.get('novel-look.openStatusBar')();
		assert.deepStrictEqual(position(reader), { lineOffset: 1, characterOffset: 2 });
		assert.strictEqual(reader.getText(), '个正文行');
		await host.commands.get('novel-look.openComment')();
		assert.deepStrictEqual(position(reader), { lineOffset: 1, characterOffset: 2 });
		await host.commands.get('novel-look.hideReader')();
		assert.ok(host.statusItems.every(item => !item.visible));
		const restarted = createHost({ text, state: host.state });
		await restarted.activate();
		await restarted.open();
		assert.deepStrictEqual(position(restarted.reader()), { lineOffset: 1, characterOffset: 2 });
	});

	test('comments follow the active visible editor line without modifying document content', async () => {
		const host = createHost({ text });
		const applied = [];
		const editor = {
			selection: { active: { line: 3 } }, visibleRanges: [{ start: { line: 1 }, end: { line: 8 } }],
			document: { lineAt: line => ({ range: { end: { line, character: 12 } } }) },
			setDecorations: (_, options) => applied.push(options),
		};
		host.vscode.window.activeTextEditor = editor;
		await host.activate();
		await host.commands.get('novel-look.openComment')();
		assert.strictEqual(applied.at(-1)[0].range.start.line, 3);
		assert.ok(applied.at(-1)[0].renderOptions.after.contentText.startsWith('// 长段落'));
		editor.selection.active.line = 99;
		host.events.selection();
		assert.strictEqual(applied.at(-1)[0].range.start.line, 1);
		host.vscode.window.activeTextEditor = undefined;
		host.events.editor();
		assert.strictEqual(applied.at(-1).length, 0);
		assert.ok(host.statusItems[0].text.includes('请打开文本编辑器'));
		await host.reader().hide();
		assert.ok(host.statusItems.every(item => !item.visible));
	});

	test('stale messages from the previous chapter or hidden view cannot overwrite progress', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.open();
		const reader = host.reader();
		const oldSession = reader.currentPage.sessionId;
		await reader.moveChapter(1);
		await reader.updatePosition(oldSession, { lineOffset: 12, characterOffset: 0 });
		assert.deepStrictEqual(position(reader), { lineOffset: 0, characterOffset: 0 });
		const session = reader.currentPage.sessionId;
		await reader.hide();
		await reader.updatePosition(session, { lineOffset: 8, characterOffset: 0 });
		assert.strictEqual(host.state.get('lastOpenChapter').title, '第三章 之后');
		assert.strictEqual(host.state.get('lastOpenChapter').lineOffset, 0);
	});

	test('next/previous line crosses chapters and preserves the last page at book boundaries', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.commands.get('novel-look.openStatusBar')();
		const reader = host.reader();
		await reader.moveLine(-1);
		assert.strictEqual(reader.currentPage.title, '第一章 开始');
		assert.strictEqual(reader.getText(), '开篇正文');
		await reader.moveLine(1);
		assert.strictEqual(reader.currentPage.title, '第二章 继续');
		await reader.moveChapter(1);
		await reader.moveLine(1);
		assert.strictEqual(reader.getText(), '新的正文');
		assert.ok(host.messages.includes('已经是最后一章'));
	});

	test('bad offsets are clamped and invalid messages rejected', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.open();
		const reader = host.reader();
		await reader.updatePosition(reader.currentPage.sessionId, { lineOffset: 999, characterOffset: 999 });
		assert.deepStrictEqual(position(reader), { lineOffset: 2, characterOffset: 3 });
		await reader.updatePosition(reader.currentPage.sessionId, { lineOffset: NaN, characterOffset: -1 });
		assert.deepStrictEqual(position(reader), { lineOffset: 2, characterOffset: 3 });
		assert.deepStrictEqual(JSON.parse(JSON.stringify(reader.clampPosition([], { lineOffset: 999 }))), { lineOffset: 0, characterOffset: 0 });
	});

	test('old pixel progress is sent to Webview for one-time migration without being overwritten', async () => {
		const host = createHost({ text });
		host.state.set('saveScroll', { key: 'catch_第二章 继续', value: 420 });
		await host.activate();
		await host.open();
		assert.strictEqual(host.opened[0].legacyScroll, 420);
		assert.strictEqual(host.state.has('readingProgress:/books/example.txt'), false);
		const reader = host.reader();
		await reader.updatePosition(reader.currentPage.sessionId, { lineOffset: 1, characterOffset: 0 });
		await host.open();
		assert.strictEqual(host.opened.at(-1).legacyScroll, undefined);
		assert.strictEqual(host.opened.at(-1).position.lineOffset, 1);
	});

	test('a read error preserves saved progress and does not show an empty book', async () => {
		const host = createHost();
		await host.activate();
		host.workspaceFs.readFile = async () => { throw new Error('missing file'); };
		const before = JSON.stringify(host.state.get('lastOpenChapter'));
		await assert.rejects(host.open(), /missing file/);
		assert.strictEqual(JSON.stringify(host.state.get('lastOpenChapter')), before);
		assert.strictEqual(host.opened.length, 0);
	});

	test('all reading entry commands activate on VS Code 1.59; movement shortcuts are scoped', () => {
		const manifest = require('../package.json');
		for (const name of ['openStatusBar', 'openComment', 'toggleReader', 'hideReader', 'nextLine', 'prevLine']) {
			assert.ok(manifest.activationEvents.includes('onCommand:novel-look.' + name));
			assert.ok(manifest.contributes.commands.some(command => command.command === 'novel-look.' + name));
		}
		const binding = manifest.contributes.keybindings.find(item => item.command === 'novel-look.nextLine');
		assert.strictEqual(binding.when, 'novelLook.inlineReading');
	});
});
