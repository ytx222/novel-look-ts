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
			const chunk = reader.getStatusBarText();
			assert.ok(Array.from(chunk).length <= 45);
			assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk));
			result += chunk;
			await reader.moveLine(1);
		}
		assert.strictEqual(result, '长段落😀'.repeat(32));
		assert.strictEqual(reader.getStatusBarText(), '下一个正文行');
		assert.strictEqual(host.state.get('lastOpenChapter').lineOffset, 1);
		assert.strictEqual(host.state.get('lastOpenChapter').version, 1);
	});

	test('webview, status bar, comments and restart share the same position', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.open();
		const reader = host.reader();
		await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 1, characterOffset: 2 });
		await host.commands.get('novel-look.openStatusBar')();
		assert.deepStrictEqual(position(reader), { lineOffset: 1, characterOffset: 2 });
		assert.strictEqual(reader.getStatusBarText(), '个正文行');
		await host.commands.get('novel-look.openComment')();
		assert.deepStrictEqual(position(reader), { lineOffset: 1, characterOffset: 2 });
		assert.ok(host.statusItems[0].tooltip.includes('下一个正文行'));
		await host.commands.get('novel-look.hideReader')();
		assert.ok(host.statusItems.every(item => !item.visible));
		const restarted = createHost({ text, state: host.state });
		await restarted.activate();
		await restarted.open();
		assert.deepStrictEqual(position(restarted.reader()), { lineOffset: 1, characterOffset: 2 });
	});

	test('comments replace the first placeholder in a string or comment without modifying the document', async () => {
		const host = createHost({ text });
		const applied = [];
		const source = [
			'const outside = $novel_read_line$;',
			'const line = "$novel_read_line$ $novel_read_line$";',
			'// chapter: $novel_read_chapter$ $novel_read_chapter$',
			'/* content: $novel_read_content$ */',
		].join('\n');
		const sourceLines = source.split('\n');
		const lineStarts = sourceLines.reduce((starts, line, i) => {
			starts.push((starts[i - 1] || 0) + (i ? sourceLines[i - 1].length + 1 : 0));
			return starts;
		}, []);
		const editor = {
			selection: { active: { line: 3 } }, visibleRanges: [{ start: { line: 1 }, end: { line: 8 } }],
			document: {
				languageId: 'typescript',
				getText: () => source,
				positionAt: offset => {
					let line = 0;
					while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line++;
					return { line, character: offset - lineStarts[line] };
				},
				lineAt: line => ({ range: { end: { line, character: sourceLines[line].length } } }),
			},
			setDecorations: (_, options) => applied.push(options),
		};
		host.vscode.window.activeTextEditor = editor;
		await host.activate();
		await host.open();
		const reader = host.reader();
		await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 0, characterOffset: 5 });
		await host.commands.get('novel-look.openComment')();
		const options = applied.at(-1);
		assert.strictEqual(options.length, 3);
		assert.deepStrictEqual(Array.from(options, option => option.range.start.line), [1, 2, 3]);
		assert.strictEqual(options[0].renderOptions.before.contentText, '1');
		assert.strictEqual(options[1].renderOptions.before.contentText, '第二章 继续');
		assert.strictEqual(options[2].renderOptions.before.contentText, '长段落😀'.repeat(32));
		assert.ok(options[2].renderOptions.before.contentText.length > 45);
		assert.ok(host.statusItems[0].tooltip.includes('长段落😀'.repeat(32)));
		assert.ok(!options.some(option => option.range.start.line === 0));
		assert.strictEqual(editor.document.getText(), source);
		await host.reader().moveLine(1);
		assert.deepStrictEqual(position(host.reader()), { lineOffset: 1, characterOffset: 0 });
		editor.selection.active.line = 99;
		host.events.selection();
		assert.deepStrictEqual(Array.from(applied.at(-1), option => option.range.start.line), [1, 2, 3]);
		host.vscode.window.activeTextEditor = undefined;
		host.events.editor();
		assert.strictEqual(applied.at(-1).length, 0);
		assert.ok(host.statusItems[0].text.includes('请打开文本编辑器'));
		await host.reader().hideReader();
		assert.ok(host.statusItems.every(item => !item.visible));
	});

	test('stale messages from the previous chapter or hidden view cannot overwrite progress', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.open();
		const reader = host.reader();
		const oldSession = reader.currentPage.sessionId;
		await reader.moveChapter(1);
		await reader.updateReadingPosition(oldSession, { lineOffset: 12, characterOffset: 0 });
		assert.deepStrictEqual(position(reader), { lineOffset: 0, characterOffset: 0 });
		const session = reader.currentPage.sessionId;
		await reader.hideReader();
		await reader.updateReadingPosition(session, { lineOffset: 8, characterOffset: 0 });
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
		assert.strictEqual(reader.getStatusBarText(), '开篇正文');
		await reader.moveLine(1);
		assert.strictEqual(reader.currentPage.title, '第二章 继续');
		await reader.moveChapter(1);
		await reader.moveLine(1);
		assert.strictEqual(reader.getStatusBarText(), '新的正文');
		assert.ok(host.messages.includes('已经是最后一章'));
	});

	test('bad offsets are clamped and invalid messages rejected', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.open();
		const reader = host.reader();
		await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 999, characterOffset: 999 });
		assert.deepStrictEqual(position(reader), { lineOffset: 2, characterOffset: 3 });
		await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: NaN, characterOffset: -1 });
		assert.deepStrictEqual(position(reader), { lineOffset: 2, characterOffset: 3 });
		assert.deepStrictEqual(JSON.parse(JSON.stringify(reader.clampReadingPosition([], { lineOffset: 999 }))), { lineOffset: 0, characterOffset: 0 });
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
