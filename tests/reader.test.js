const assert = require('assert');
const { createHash } = require('crypto');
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
		const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
		await host.vscode.window.showTextDocument(document);
		await host.commands.get('novel-look.openComment')();
		assert.deepStrictEqual(position(reader), { lineOffset: 1, characterOffset: 2 });
		assert.ok(host.statusItems[0].tooltip.includes('下一个正文行'));
		await host.commands.get('novel-look.hideReader')();
		assert.ok(host.statusItems.filter(item => item.name !== 'read mode').every(item => !item.visible));
		const restarted = createHost({ text, state: host.state });
		await restarted.activate();
		await restarted.open();
		assert.deepStrictEqual(position(restarted.reader()), { lineOffset: 1, characterOffset: 2 });
	});

	test('comment preview displays the first consecutive group without modifying source', async () => {
		const host = createHost({ text });
		host.settings.set('reader.commentDisplay', 'preview');
		host.settings.set('reader.commentMaxCharacters', 4);
		const source = 'const outside = $novel_read_content$;\n// $novel_read_chapter$ 第 $novel_read_line$ 行\n// $novel_read_content$\n// $novel_read_content$\n// $novel_read_content$\n\n// $novel_read_content$';
		const document = { uri: host.vscode.Uri.file('/source.ts'), languageId: 'typescript', getText: () => source };
		host.vscode.window.activeTextEditor = { document, visibleRanges: [{ start: { line: 0 }, end: { line: 99 } }] };
		await host.activate(); await host.open();
		const reader = host.reader();
		await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 0, characterOffset: 5 });
		await host.commands.get('novel-look.openComment')();
		const preview = host.vscode.window.activeTextEditor.document;
		assert.equal(preview.uri.scheme, 'novel-comment');
		assert.equal(preview.uri.path, '/source.ts read');
		assert.ok(preview.getText().includes('长段落😀'.repeat(32)));
		assert.ok(preview.getText().includes('// 下一个正文行\n// 结尾正文'));
		assert.equal(preview.getText().match(/\$novel_read_content\$/g).length, 2);
		assert.equal(document.getText(), source);
		assert.equal(host.loadModule('reader/inline').commentPageSize, 3);
		await reader.moveLine(1, true);
		assert.equal(reader.currentPage.title, '第三章 之后');
		await reader.hideReader();
		assert.strictEqual(host.vscode.window.activeTextEditor.document, document);
	});

	test('comments stay in the source editor and clear decorations on switch and hide', async () => {
		const host = createHost({ text });
		host.settings.set('reader.commentMaxCharacters', 4);
		const source = 'const outside = $novel_read_content$;\n// $novel_read_chapter$ 第 $novel_read_line$ 行\n// $novel_read_content$\n// $novel_read_content$\n// $novel_read_content$\n\n// $novel_read_content$';
		const document = await host.vscode.workspace.openTextDocument({ content: source });
		const editor = await host.vscode.window.showTextDocument(document);
		await host.activate();
		await host.commands.get('novel-look.openComment')();
		assert.strictEqual(host.vscode.window.activeTextEditor, editor);
		assert.strictEqual(document.getText(), source);
		assert.equal(editor.decorations.length, 5);
		assert.deepStrictEqual(Array.from(editor.decorations.slice(2), item => item.renderOptions.before.contentText), ['第二章 ', '继续', '']);
		await host.commands.get('novel-look.nextScreen')();
		assert.deepStrictEqual(Array.from(editor.decorations.slice(2), item => item.renderOptions.before.contentText), ['长段落😀', '长段落😀', '长段落😀']);
		assert.equal(editor.revealed, undefined, 'opening and paging must not reveal a source range');
		await host.commands.get('novel-look.nextLine')();
		assert.deepStrictEqual(position(host.reader()), { lineOffset: 0, characterOffset: 5 });
		const other = await host.vscode.workspace.openTextDocument({ content: '// 没有正文占位符' });
		await host.vscode.window.showTextDocument(other);
		await host.loadModule('reader/inline').renderInlineReading();
		assert.equal(editor.decorations.length, 0);
		assert.ok(host.statusItems[0].tooltip.includes('$novel_read_content$'));
		host.vscode.window.activeTextEditor = editor;
		await host.loadModule('reader/inline').renderInlineReading();
		await host.reader().hideReader();
		assert.equal(editor.decorations.length, 0);
		assert.strictEqual(host.vscode.window.activeTextEditor, editor);
		assert.strictEqual(document.getText(), source);
	});

	test('comment character limit inherits the bar setting, overrides it independently and updates in place', async () => {
		const host = createHost({ text });
		const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
		const editor = await host.vscode.window.showTextDocument(document);
		await host.activate(); await host.commands.get('novel-look.openComment')();
		await host.commands.get('novel-look.nextLine')();
		await host.commands.get('novel-look.nextLine')();
		const content = () => editor.decorations[0].renderOptions.before.contentText;
		const config = host.vscode.workspace.getConfiguration('novelLook');
		assert.equal(Array.from(content()).length, 45);
		await config.update('reader.maxCharacters', 10);
		await new Promise(setImmediate);
		assert.equal(Array.from(content()).length, 10);
		await config.update('reader.commentMaxCharacters', 4);
		await new Promise(setImmediate);
		assert.equal(content(), '长段落😀');
		await host.commands.get('novel-look.nextLine')();
		const saved = position(host.reader());
		await config.update('reader.maxCharacters', 20);
		await new Promise(setImmediate);
		assert.equal(content(), '长段落😀');
		await config.update('reader.commentMaxCharacters', 0);
		await new Promise(setImmediate);
		assert.equal(content(), '长段落😀'.repeat(5));
		assert.deepStrictEqual(position(host.reader()), saved);
		assert.equal(host.reader().getStatusBarPageSize(), 20);
		assert.strictEqual(host.vscode.window.activeTextEditor, editor);
	});

	test('comment slots consume every Unicode segment and navigate across source lines and chapters', async () => {
		const body = '第一章 开始\n开篇正文\n第二章 继续\n甲乙😀丁戊己庚辛壬癸子丑\n末行😀结束丙丁戊己\n第三章 之后\n新的正文';
		const host = createHost({ text: body });
		host.settings.set('reader.commentMaxCharacters', 4);
		const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$\n// $novel_read_content$\n// $novel_read_content$' });
		const editor = await host.vscode.window.showTextDocument(document);
		await host.activate(); await host.commands.get('novel-look.openComment')();
		const reader = host.reader();
		const chunks = () => Array.from(editor.decorations, item => item.renderOptions.before.contentText);
		assert.deepStrictEqual(chunks(), ['第二章 ', '继续', '']);
		await host.commands.get('novel-look.nextScreen')();
		assert.deepStrictEqual(chunks(), ['甲乙😀丁', '戊己庚辛', '壬癸子丑']);
		const read = [];
		for (let i = 0; i < 6; i++) {
			read.push(chunks()[0]);
			await host.commands.get('novel-look.nextLine')();
		}
		assert.deepStrictEqual(read, ['甲乙😀丁', '戊己庚辛', '壬癸子丑', '末行😀结', '束丙丁戊', '己']);
		assert.equal(reader.currentPage.title, '第三章 之后');
		await host.commands.get('novel-look.prevLine')();
		assert.deepStrictEqual(position(reader), { lineOffset: 1, characterOffset: 9 });
		assert.deepStrictEqual(chunks(), ['己', '', '']);
		await host.commands.get('novel-look.prevLine')();
		assert.deepStrictEqual(chunks(), ['束丙丁戊', '己', '']);
		await host.commands.get('novel-look.prevLine')();
		await host.commands.get('novel-look.prevLine')();
		assert.deepStrictEqual(chunks(), ['壬癸子丑', '末行😀结', '束丙丁戊']);
		await reader.moveChapter(1);
		await host.commands.get('novel-look.prevScreen')();
		assert.deepStrictEqual(chunks(), ['末行😀结', '束丙丁戊', '己']);
		await host.commands.get('novel-look.nextScreen')();
		host.settings.set('reader.commentScrollLines', 5);
		await host.commands.get('novel-look.prevScreen')();
		assert.deepStrictEqual(position(reader), { lineOffset: 0, characterOffset: 5 });
		assert.deepStrictEqual(chunks(), ['戊己庚辛', '壬癸子丑', '末行😀结']);
		await host.commands.get('novel-look.nextScreen')();
		assert.equal(reader.currentPage.title, '第三章 之后');
	});

	test('comment fragment progress survives changing width, switching modes and restarting', async () => {
		const host = createHost({ text });
		host.settings.set('reader.commentMaxCharacters', 4);
		const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
		await host.vscode.window.showTextDocument(document);
		await host.activate(); await host.commands.get('novel-look.openComment')();
		for (let i = 0; i < 3; i++) await host.commands.get('novel-look.nextLine')();
		await host.commands.get('novel-look.nextLine')();
		const saved = { lineOffset: 0, characterOffset: 5 };
		assert.deepStrictEqual(position(host.reader()), saved);
		assert.equal(host.state.get('lastOpenChapter').characterOffset, 5);
		await host.vscode.workspace.getConfiguration('novelLook').update('reader.commentMaxCharacters', 7);
		await host.commands.get('novel-look.openStatusBar')();
		assert.deepStrictEqual(position(host.reader()), saved);
		await host.commands.get('novel-look.openWebView')();
		assert.deepStrictEqual(position(host.reader()), saved);
		await host.commands.get('novel-look.openComment')();
		assert.deepStrictEqual(position(host.reader()), saved);
		assert.equal(host.vscode.window.activeTextEditor.decorations[0].renderOptions.before.contentText, '长段落😀长段落');
		await host.reader().hideReader();
		const restarted = createHost({ text, state: host.state });
		restarted.settings.set('reader.commentMaxCharacters', 7);
		const restoredDocument = await restarted.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
		const restoredEditor = await restarted.vscode.window.showTextDocument(restoredDocument);
		await restarted.activate(); await restarted.commands.get('novel-look.openComment')();
		assert.deepStrictEqual(position(restarted.reader()), saved);
		assert.equal(restoredEditor.decorations[0].renderOptions.before.contentText, '长段落😀长段落');
	});

	test('hiding while the preview editor is opening leaves no visible preview', async () => {
		const host = createHost({ text });
		host.settings.set('reader.commentDisplay', 'preview');
		const source = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
		await host.vscode.window.showTextDocument(source);
		await host.activate();
		const show = host.vscode.window.showTextDocument;
		let finishOpening;
		host.vscode.window.showTextDocument = async document => {
			if (document.uri.scheme === 'novel-comment' && !finishOpening) await new Promise(resolve => { finishOpening = resolve; });
			return show(document);
		};
		const opening = host.commands.get('novel-look.openComment')();
		await new Promise(setImmediate);
		assert.ok(finishOpening);
		await host.reader().hideReader();
		finishOpening(); await opening;
		assert.equal(host.reader().visible, false);
		assert.strictEqual(host.vscode.window.activeTextEditor.document, source);
	});

	test('a preview that is still opening picks up a chapter change', async () => {
		const host = createHost({ text });
		host.settings.set('reader.commentDisplay', 'preview');
		const source = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_chapter$\n// $novel_read_content$' });
		await host.vscode.window.showTextDocument(source);
		await host.activate();
		const show = host.vscode.window.showTextDocument;
		let finishOpening;
		host.vscode.window.showTextDocument = async document => {
			if (document.uri.scheme === 'novel-comment' && !finishOpening) await new Promise(resolve => { finishOpening = resolve; });
			return show(document);
		};
		const opening = host.commands.get('novel-look.openComment')();
		await new Promise(setImmediate);
		assert.ok(finishOpening);
		await host.reader().moveChapter(1);
		finishOpening();
		await opening;
		assert.equal(host.vscode.window.activeTextEditor.document.getText(), '// 第三章 之后\n// 第三章 之后');
		await host.reader().hideReader();
	});

	test('previous chapter stops at the first real chapter unless the preface has content', async () => {
		for (const preface of ['', '序言正文😀\n']) {
			const host = createHost({ text: preface + text, history: false });
			await host.activate();
			const book = host.tree().bookMap.get('/books/example.txt');
			await book.getChapterList();
			const first = book.chapterList[1];
			const reader = host.reader();
			await reader.openChapter(first, 'statusBar');
			await reader.moveLine(-1);
			assert.equal(reader.getStatusBarText(), preface ? '序言正文😀' : '开篇正文');
			if (!preface) assert.ok(host.messages.includes('已经是第一章'));
			await reader.hideReader();
		}
	});

	test('single-line and configurable multi-line commands are independent and settings apply immediately', async () => {
		const body = '第一章 开始\n开篇正文\n第二章 继续\n' + Array.from({ length: 14 }, (_, i) => '正文行' + i).join('\n') + '\n第三章 结束\n结束正文';
		const host = createHost({ text: body });
		const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$\n// $novel_read_content$\n// $novel_read_content$' });
		await host.vscode.window.showTextDocument(document);
		await host.activate(); await host.commands.get('novel-look.openComment')();
		const reader = host.reader();
		await host.commands.get('novel-look.nextLine')();
		await host.commands.get('novel-look.nextLine')();
		await host.commands.get('novel-look.nextScreen')();
		assert.equal(reader.currentPage.position.lineOffset, 3);
		host.settings.set('reader.commentScrollLines', 5);
		await host.commands.get('novel-look.nextLine')();
		assert.equal(reader.currentPage.position.lineOffset, 4);
		await host.commands.get('novel-look.nextScreen')();
		assert.equal(reader.currentPage.position.lineOffset, 9);
		assert.equal(host.loadModule('reader/inline').commentPageSize, 3);
		assert.ok(host.statusItems.find(item => item.command === 'novel-look.nextScreen').tooltip.includes('5 lines'));
		await host.commands.get('novel-look.prevScreen')();
		assert.equal(reader.currentPage.position.lineOffset, 4);
		await host.commands.get('novel-look.prevLine')();
		assert.equal(reader.currentPage.position.lineOffset, 3);
		for (const invalid of [0, -1, 1.5, NaN]) {
			host.settings.set('reader.commentScrollLines', invalid);
			assert.equal(reader.getCommentScrollLines(), 3);
		}
		host.settings.set('reader.commentScrollLines', 20);
		await host.commands.get('novel-look.nextScreen')();
		assert.equal(reader.currentPage.title, '第三章 结束');
		await host.commands.get('novel-look.prevLine')();
		assert.equal(reader.currentPage.position.lineOffset, 13);
		await host.commands.get('novel-look.nextLine')();
		host.settings.set('reader.commentScrollLines', 5);
		await host.commands.get('novel-look.prevScreen')();
		assert.equal(reader.currentPage.position.lineOffset, 9);
		await host.commands.get('novel-look.openStatusBar')();
		const before = position(reader);
		await host.commands.get('novel-look.nextScreen')();
		assert.deepStrictEqual(position(reader), before);
	});

	test('continue reading is available in the book context menu and command palette', async () => {
		const manifest = require('../package.json');
		const entries = manifest.contributes.menus['view/item/context'].filter(item => item.command === 'novel-look.openBook');
		assert.ok(entries.some(item => item.group === 'inline'));
		assert.ok(entries.some(item => item.group !== 'inline' && item.when.includes('viewItem == novelLookLocalBook')));
		const host = createHost({ text }); await host.activate();
		await host.commands.get('novel-look.openStatusBar')();
		await host.reader().moveLine(1);
		const saved = position(host.reader());
		await host.reader().hideReader();
		await host.commands.get('novel-look.openBook')();
		assert.equal(host.reader().mode, 'statusBar');
		assert.deepStrictEqual(position(host.reader()), saved);
		const empty = createHost({ history: false }); await empty.activate();
		await empty.commands.get('novel-look.openBook')();
		assert.ok(empty.messages.some(message => message.includes('最近没有打开章节')));
	});

	test('book context menu selection arguments cannot replace the current reading mode', async () => {
		const host = createHost({ text });
		const document = await host.vscode.workspace.openTextDocument({ content: '/* $novel_read_content$ */' });
		await host.vscode.window.showTextDocument(document);
		await host.activate();
		await host.commands.get('novel-look.openComment')();
		await host.reader().hideReader();
		const book = host.tree().bookMap.get('/books/example.txt');
		await host.commands.get('novel-look.openBook')(book, [book]);
		assert.equal(host.reader().mode, 'comment');
		assert.equal(host.state.get('readerMode'), 'comment');
		assert.equal(host.opened.length, 0);
		await host.reader().hideReader();
		await host.commands.get('novel-look.openBook')();
		assert.equal(host.reader().mode, 'comment');
	});

	test('Alt+S restores each reading mode and Alt+D disables its navigation without losing progress', async () => {
		const bindings = require('../package.json').contributes.keybindings;
		const show = bindings.find(item => item.key === 'alt+s').command;
		const hide = bindings.find(item => item.key === 'alt+d').command;
		for (const [command, mode] of [['openWebView', 'webview'], ['openStatusBar', 'statusBar'], ['openComment', 'comment']]) {
			const host = createHost({ text });
			const contexts = new Map();
			host.commands.set('setContext', (key, value) => contexts.set(key, value));
			const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
			await host.vscode.window.showTextDocument(document);
			await host.activate(); await host.commands.get('novel-look.' + command)();
			const reader = host.reader();
			if (mode === 'webview') await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 0, characterOffset: 5 });
			else await host.commands.get('novel-look.nextLine')();
			const saved = position(reader);
			await host.commands.get(hide)();
			assert.equal(reader.visible, false);
			assert.equal(contexts.get('novelLook.inlineReading'), false);
			await host.commands.get(show)();
			assert.equal(reader.mode, mode);
			assert.equal(reader.visible, true);
			assert.deepStrictEqual(position(reader), saved);
			assert.equal(contexts.get('novelLook.inlineReading'), mode !== 'webview');
			await host.commands.get(show)();
			assert.equal(reader.visible, true, 'Alt+S shows rather than toggling');
			assert.deepStrictEqual(position(reader), saved);
			await host.commands.get(hide)();
			const restarted = createHost({ text, state: host.state });
			const restoredDocument = await restarted.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
			await restarted.vscode.window.showTextDocument(restoredDocument);
			await restarted.activate(); await restarted.commands.get(show)();
			assert.equal(restarted.reader().mode, mode, 'Alt+S must also restore the mode after restart');
			assert.deepStrictEqual(position(restarted.reader()), saved);
			assert.equal(restarted.opened.length, mode === 'webview' ? 1 : 0);
		}
	});

	test('reading keys use single segments or comment pages and are scoped to focused reading', () => {
		const manifest = require('../package.json');
		const bindings = manifest.contributes.keybindings;
		const base = 'novelLook.inlineReading && config.novelLook.reader.singleKeyShortcuts && (editorTextFocus || statusBarFocused) && !suggestWidgetVisible && !renameInputVisible && !inSnippetMode && !isComposing';
		for (const mode of ['comment', 'statusBar']) {
			for (const [keys, command] of [
				[['w', 'up', '[Numpad8]'], 'prevLine'],
				[['s', 'down', '[Numpad2]'], 'nextLine'],
				[['q', '[Numpad7]'], 'prevChapter'],
				[['e', '[Numpad9]'], 'nextChapter'],
				[['a', 'left', '[Numpad4]', '[Numpad1]', '1', '-', '[NumpadSubtract]'], mode === 'comment' ? 'prevScreen' : 'prevLine'],
				[['d', 'right', '[Numpad6]', '[Numpad3]', '2', 'shift+=', '[NumpadAdd]'], mode === 'comment' ? 'nextScreen' : 'nextLine'],
			]) {
				for (const key of keys) {
					const matches = bindings.filter(item => item.key === key && (item.when === base || item.when === base + ' && novelLook.readerMode == ' + mode));
					assert.equal(matches.length, 1, key + ' in ' + mode);
					assert.equal(matches[0].command, 'novel-look.' + command);
					assert.ok(manifest.activationEvents.includes('onCommand:' + matches[0].command));
				}
			}
		}
		assert.ok(!bindings.some(item => ['3', '4', '6', '8'].includes(item.key)), 'other top-row digits remain available for typing');
	});

	test('one comment slot reads the chapter heading, blank line and complete body without moving source', async () => {
		for (const display of ['editor', 'preview']) {
			const host = createHost({ text });
			host.settings.set('reader.commentDisplay', display);
			const source = '// $novel_read_line$/$novel_read_line_count$\n// $novel_read_content$';
			const document = await host.vscode.workspace.openTextDocument({ content: source });
			const editor = await host.vscode.window.showTextDocument(document);
			await host.activate(); await host.commands.get('novel-look.openComment')();
			const content = () => display === 'editor' ? editor.decorations[2].renderOptions.before.contentText : host.loadModule('reader/inline').renderCommentDocument(source).split('\n')[1].slice(3);
			assert.equal(content(), '第二章 继续');
			await host.commands.get('novel-look.nextLine')();
			assert.equal(content(), '');
			await host.commands.get('novel-look.nextLine')();
			assert.ok(content().startsWith('长段落😀'));
			assert.deepStrictEqual(position(host.reader()), { lineOffset: 0, characterOffset: 0 });
			assert.equal(host.loadModule('reader/inline').renderCommentDocument(source).split('\n')[0], '// 1/3');
			assert.equal(editor.revealed, undefined);
			assert.equal(document.getText(), source);
		}
	});

	test('chapter index follows the parsed directory, including extras and nonempty prefaces', async () => {
		const chapters = '第100章 开端\n正文甲\n番外 侧记\n正文乙\n第1章 新卷\n正文丙';
		for (const display of ['editor', 'preview']) {
			for (const [body, expected] of [[' \n' + chapters, ['', '1', '2', '3']], ['序言正文\n' + chapters, ['1', '2', '3', '4']], ['没有分章的完整正文😀', ['1']]]) {
				const host = createHost({ text: body, history: false });
				host.settings.set('reader.commentDisplay', display);
				host.settings.set('match.chapterName', '^(?:第\\d+章 .+|番外 .+)$');
				const source = '/* $novel_read_chapter_index$ */\n// $novel_read_content$\n// $novel_read_chapter_index$/$novel_read_chapter_count$';
				const document = await host.vscode.workspace.openTextDocument({ content: source });
				await host.vscode.window.showTextDocument(document);
				await host.activate();
				const book = host.tree().bookMap.get('/books/example.txt');
				await book.getChapterList();
				assert.equal(book.chapterList.length, expected.length);
				for (let i = 0; i < expected.length; i++) {
					await host.reader().openChapter(book.chapterList[i], 'comment');
					const rendered = host.loadModule('reader/inline').renderCommentDocument(source);
					assert.equal(rendered.split('\n')[0], '/* ' + expected[i] + ' */');
					assert.equal(rendered.split('\n')[2], '// ' + expected[i] + '/' + expected[expected.length - 1]);
					if (display === 'editor') assert.equal(host.vscode.window.activeTextEditor.decorations[0].renderOptions.before.contentText, expected[i]);
					else assert.equal(host.vscode.window.activeTextEditor.document.getText().split('\n')[0], '/* ' + expected[i] + ' */');
				}
				book.clearTxt();
				await host.loadModule('reader/inline').renderInlineReading();
				assert.equal(host.loadModule('reader/inline').renderCommentDocument(source).split('\n')[0], '/* ' + expected[expected.length - 1] + ' */');
				assert.equal(document.getText(), source);
				await host.reader().hideReader();
			}
		}
	});

	test('all repeated comment metadata is rendered and can be used without a body slot', async () => {
		for (const display of ['editor', 'preview']) {
			const host = createHost({ text });
			host.settings.set('reader.commentDisplay', display);
			const metadata = '$novel_read_book$ · $novel_read_chapter$ · $novel_read_line$/$novel_read_line_count$ · $novel_read_chapter_progress$';
			const source = `// ${metadata}\nconst read = "${metadata}";\n/* ${metadata} */\n$novel_read_chapter$`;
			const document = await host.vscode.workspace.openTextDocument({ content: source });
			await host.vscode.window.showTextDocument(document);
			await host.activate();
			await host.open();
			const reader = host.reader();
			await reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 1, characterOffset: 0 });
			await host.commands.get('novel-look.openComment')();
			const inline = host.loadModule('reader/inline');
			const first = 'example · 第二章 继续 · 2/3 · 66%';
			const editor = host.vscode.window.activeTextEditor;
			if (display === 'editor') {
				const values = Array.from(editor.decorations, item => item.renderOptions.before.contentText);
				const expected = ['example', '第二章 继续', '2', '3', '66%'];
				assert.deepStrictEqual(values, [...expected, ...expected, ...expected]);
			} else {
				assert.equal(editor.document.getText(), `// ${first}\nconst read = "${first}";\n/* ${first} */\n$novel_read_chapter$`);
			}
			await reader.moveLine(1);
			assert.equal(inline.renderCommentDocument(source).match(/100%/g)?.length, 3);
			assert.equal(document.getText(), source);
			await reader.hideReader();
		}
	});

	test('paging renews the book cache and background reload is shared with chapter navigation', async () => {
		for (const mode of ['webview', 'statusBar', 'comment']) {
			const host = createHost({ text });
			const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
			await host.vscode.window.showTextDocument(document);
			await host.activate();
			await host.commands.get({ webview: 'novel-look.openWebView', statusBar: 'novel-look.openStatusBar', comment: 'novel-look.openComment' }[mode])();
			const reader = host.reader();
			const book = reader.currentChapter.book;
			const advance = () => mode === 'webview'
				? reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: reader.currentPage.position.lineOffset + 1, characterOffset: 0 }) : reader.moveLine(1);
			const previousTimer = book.timer;
			const reads = host.reads.length;
			await advance();
			assert.notStrictEqual(book.timer, previousTimer);
			assert.equal(previousTimer._destroyed, true, 'old expiry must be canceled');
			assert.equal(host.reads.length, reads, 'a warm cache must not read the book again');
			book.timer._onTimeout();
			assert.equal(book.txt, '');
			const readFile = host.workspaceFs.readFile;
			let complete;
			let reloads = 0;
			host.workspaceFs.readFile = uri => { reloads++; return new Promise(resolve => { complete = () => resolve(readFile(uri)); }); };
			await advance();
			assert.ok(complete, 'paging must start reloading an expired book');
			assert.equal(book.txt, '', 'paging must finish before the file read finishes');
			const pending = book.getContent();
			assert.strictEqual(book.getContent(), pending);
			const nextChapter = reader.moveChapter(1);
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(reloads, 1, 'navigation must reuse the background read');
			complete();
			await nextChapter;
			assert.ok(book.txt);
			assert.equal(reader.currentPage.title, '第三章 之后');
			await reader.hideReader();
		}
	});

	test('refresh makes appended chapters available to both the shelf and next chapter', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.commands.get('novel-look.openStatusBar')();
		await host.reader().moveChapter(1);
		assert.equal(host.reader().currentPage.title, '第三章 之后');
		host.workspaceFs.readFile = async () => Buffer.from(text + '第四章 更新\n最新正文\n');
		await host.commands.get('novel-look.refreshFile')();
		const book = host.tree().bookMap.get('/books/example.txt');
		await book.getChapterList();
		assert.equal(book.chapterList[4].label, '第四章 更新');
		await host.commands.get('novel-look.nextChapter')();
		assert.equal(host.reader().currentPage.title, '第四章 更新');
		assert.equal(host.reader().getStatusBarText(), '最新正文');
	});

	for (const action of ['restart', 'switch mode', 'hide and reopen']) {
		test('append-only TXT retains the exact local position on ' + action, async () => {
			const updated = text + '第四章 更新\n最新正文\n';
			let host = createHost({ text });
			await host.activate();
			await host.commands.get('novel-look.openStatusBar')();
			await host.reader().moveLine(1);
			const before = position(host.reader());
			assert.ok(before.characterOffset > 0);
			if (action === 'restart') {
				await host.reader().hideReader();
				host = createHost({ text: updated, state: host.state });
				await host.activate();
				await host.commands.get('novel-look.openBook')();
			} else {
				host.workspaceFs.readFile = async () => Buffer.from(updated);
				await host.commands.get('novel-look.refreshFile')();
				if (action === 'hide and reopen') await host.reader().hideReader();
				await host.commands.get(action === 'switch mode' ? 'novel-look.openWebView' : 'novel-look.openBook')();
			}
			assert.equal(host.reader().currentPage.title, '第二章 继续');
			assert.deepStrictEqual(position(host.reader()), before);
			const saved = host.state.get('lastOpenChapter');
			assert.equal(saved.bookHash, createHash('sha256').update(updated).digest('hex'));
			assert.equal(saved.bookBytes, Buffer.byteLength(updated));
		});
	}

	test('a longer replacement with the same chapter titles does not inherit local progress', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.commands.get('novel-look.openStatusBar')();
		await host.reader().moveLine(1);
		await host.reader().hideReader();
		const replacement = text.replace('开篇正文', '不同正文') + '第四章 更新\n最新正文\n';
		const restarted = createHost({ text: replacement, state: host.state });
		await restarted.activate();
		await restarted.commands.get('novel-look.openBook')();
		assert.equal(restarted.reader().currentPage.title, '第一章 开始');
		assert.deepStrictEqual(position(restarted.reader()), { lineOffset: 0, characterOffset: 0 });
	});

	test('a pending cache refill cannot restore an old directory after a shelf refresh', async () => {
		const host = createHost({ text });
		await host.activate();
		await host.commands.get('novel-look.openStatusBar')();
		await host.reader().moveChapter(1);
		const book = host.reader().currentChapter.book;
		book.clearTxt();
		let release;
		host.workspaceFs.readFile = () => new Promise(resolve => { release = resolve; });
		const pending = book.getContent();
		host.workspaceFs.readFile = async () => Buffer.from(text + '第四章 更新\n最新正文\n');
		await host.commands.get('novel-look.refreshFile')();
		release(Buffer.from(text));
		await pending;
		await host.commands.get('novel-look.nextChapter')();
		assert.equal(host.reader().currentPage.title, '第四章 更新');
	});

	test('chapter navigation resumes from the rebuilt directory after an in-place TXT replacement', async () => {
		const host = createHost({ text });
		await host.activate(); await host.commands.get('novel-look.openStatusBar')();
		const reader = host.reader();
		const book = reader.currentChapter.book;
		const previous = host.state.get('lastOpenChapter');
		const oldTarget = book.chapterList[3];
		const replacement = '新增序言😀。\n'.repeat(24) + text.replace('第三章 之后', '第二十章 插曲\n插入章节的正文。\n第三章 之后');
		const expectedHash = createHash('sha256').update(replacement).digest('hex');
		book.clearTxt();
		host.workspaceFs.readFile = async () => Buffer.from(replacement);
		await reader.moveChapter(1);
		assert.equal(reader.currentPage.title, '第二十章 插曲');
		assert.equal(reader.getStatusBarText(), '插入章节的正文。');
		assert.equal(host.state.get('lastOpenChapter').bookHash, expectedHash);
		assert.notEqual(previous.bookHash, expectedHash);
		assert.equal(book.chapterList[2].isRead, false, 'reading the old version must not mark the new version read');
		await reader.openChapter(oldTarget);
		assert.equal(reader.currentPage.title, '第三章 之后');
		assert.equal(reader.getStatusBarText(), '新的正文');
		assert.equal(host.state.get('lastOpenChapter').i, 4);
		await reader.hideReader();
	});

	test('chapter navigation preserves the current page when the updated chapter name is ambiguous', async () => {
		const host = createHost({ text });
		await host.activate(); await host.commands.get('novel-look.openStatusBar')();
		const reader = host.reader();
		const page = reader.currentPage;
		const saved = host.state.get('lastOpenChapter');
		reader.currentChapter.book.clearTxt();
		host.workspaceFs.readFile = async () => Buffer.from(text + '\n第二章 继续\n另一处同名的正文😀。');
		await reader.moveChapter(1);
		assert.strictEqual(reader.currentPage, page);
		assert.strictEqual(host.state.get('lastOpenChapter'), saved);
		assert.ok(host.messages.some(message => message.includes('请从目录重新选择章节')));
		await reader.hideReader();
	});

	test('failed background reload preserves the visible page and can retry', async () => {
		const host = createHost({ text });
		await host.activate(); await host.commands.get('novel-look.openStatusBar')();
		const reader = host.reader();
		const book = reader.currentChapter.book;
		const readFile = host.workspaceFs.readFile;
		book.clearTxt();
		host.workspaceFs.readFile = async () => { throw new Error('temporarily unavailable'); };
		await reader.moveLine(1);
		assert.equal(reader.visible, true);
		assert.ok(reader.getStatusBarText());
		assert.ok(reader.currentPage.position.characterOffset > 0);
		await assert.rejects(book.getContent(), /temporarily unavailable/);
		host.workspaceFs.readFile = readFile;
		await book.getContent();
		assert.ok(book.txt);
		await reader.hideReader();
	});

	test('only entering comment reading or explicitly focusing keys moves focus to controls', async () => {
		const host = createHost({ text });
		let focused = 0;
		host.commands.set('workbench.action.focusStatusBar', () => focused++);
		const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$' });
		await host.vscode.window.showTextDocument(document);
		await host.activate(); await host.commands.get('novel-look.openComment')();
		assert.equal(focused, 1);
		let hides = 0;
		for (const item of host.statusItems.filter(item => item.name !== 'read')) { const hide = item.hide; item.hide = () => { hides++; hide.call(item); }; }
		await host.reader().moveLine(1);
		await host.reader().moveChapter(1);
		await host.reader().moveChapter(-1);
		await host.commands.get('novel-look.openBook')();
		assert.equal(focused, 1, 'chapter navigation and continuing visible reading must preserve focus');
		assert.equal(hides, 0, 'reading controls must stay visible across chapter navigation');
		await host.commands.get('novel-look.focusReadingKeys')();
		assert.equal(focused, 2);
		await host.reader().hideReader();
		await host.commands.get('novel-look.openBook')();
		assert.equal(focused, 3, 'resuming hidden reading may focus controls again');
		host.settings.set('reader.commentKeyboardFocus', 'editor');
		await host.commands.get('novel-look.openBook')();
		assert.equal(focused, 3);
		let filter;
		host.commands.set('workbench.action.openGlobalKeybindings', value => { filter = value; });
		await host.commands.get('novel-look.configureReading')();
		assert.equal(filter, 'novel-look');
	});

	 test('scanner accepts block comments and triple quoted strings but not code', async () => {
		const host = createHost(); await host.activate();
		const scan = host.loadModule('reader/inline').findPlaceholderMatches;
		assert.equal(scan('/* $novel_read_content$\n$novel_read_content$\n$novel_read_content$ */').length, 3);
		assert.equal(scan('"""$novel_read_content$\n$novel_read_content$"""').length, 2);
		assert.equal(scan('$novel_read_content$;').length, 0);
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
		await host.open();
		assert.ok(host.messages.some(message => message.includes('missing file')));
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
	test('正文 has no click command and all navigation controls use the right side', async () => {
		const host = createHost(); await host.activate(); await host.commands.get('novel-look.openStatusBar')();
		assert.equal(host.statusItems[0].command, undefined);
		for (const item of host.statusItems.filter(item => item.command && item.command !== 'novel-look.syncProgressNow')) assert.equal(item.alignment, host.vscode.StatusBarAlignment.Right);
	});

	test('comment reading shows only five toolbar controls and moves secondary actions into its menu', async () => {
		const host = createHost({ text });
		const document = await host.vscode.workspace.openTextDocument({ content: '// $novel_read_content$\n// $novel_read_content$\n// $novel_read_content$' });
		await host.vscode.window.showTextDocument(document);
		await host.activate(); await host.commands.get('novel-look.openComment')();
		assert.equal(host.statusItems[0].visible, false);
		assert.deepStrictEqual(host.statusItems.filter(item => item.visible).map(item => item.command).sort(), [
			'novel-look.prevScreen', 'novel-look.nextScreen', 'novel-look.selectReadingChapter', 'novel-look.hideReader', 'novel-look.showReadingActions',
		].sort());
		let menu;
		let settingsOpened = false;
		host.commands.set('novel-look.configureReading', () => { settingsOpened = true; });
		host.vscode.window.showQuickPick = async items => { menu = items; return items.find(item => item.command === 'novel-look.configureReading'); };
		await host.commands.get('novel-look.showReadingActions')();
		assert.equal(settingsOpened, true);
		for (const command of ['prevLine', 'nextLine', 'prevChapter', 'nextChapter', 'chooseReaderMode', 'focusReadingKeys', 'showCommentExample', 'configureReading', 'configureWebDAV']) {
			assert.ok(menu.some(item => item.command === 'novel-look.' + command), command);
		}
		await host.commands.get('novel-look.hideReader')();
		assert.equal(host.statusItems.filter(item => item.visible).length, 0);
		await host.commands.get('novel-look.openStatusBar')();
		assert.equal(host.statusItems[0].visible, true, 'bar reading still displays its actual text');
		assert.equal(host.statusItems.filter(item => item.visible && item.command).length, 5);
	});

	test('sync menu preserves the exact failed targets and direction when retrying', async () => {
		const host = createHost(); await host.activate();
		const failed = [{ fullPath: '/books/failed.txt' }];
		host.commands.set('novel-look.getReadingSyncStatus', () => ({ label: 'Retry failed items', command: { command: 'novel-look.retryBookItems', arguments: [failed, 'upload'] } }));
		let retried;
		host.commands.set('novel-look.retryBookItems', (items, direction) => { retried = { items, direction }; });
		host.vscode.window.showQuickPick = async items => items.find(item => item.label === 'Retry failed items');
		await host.commands.get('novel-look.showReadingActions')();
		assert.strictEqual(retried.items, failed);
		assert.equal(retried.direction, 'upload');
	});

	test('hide cancels an unfinished book opening instead of reopening after the user hides', async () => {
		const host = createHost(); await host.activate();
		let complete;
		host.commands.set('novel-look.syncBeforeOpen', () => new Promise(resolve => { complete = resolve; }));
		const pending = host.open(); await new Promise(setImmediate);
		await host.reader().hideReader(); complete(); await pending;
		assert.equal(host.opened.length, 0); assert.equal(host.reader().visible, false);
	});

	test('latest book opening wins over an earlier slow request', async () => {
		const host = createHost(); await host.activate();
		const Book = host.loadModule('treeView/Book').Book;
		let complete;
		host.commands.set('novel-look.syncBeforeOpen', book => book.fullPath === '/books/A.txt' ? new Promise(resolve => { complete = resolve; }) : undefined);
		const earlier = host.reader().openBook(new Book(host.vscode.Uri.file('/books/A.txt')), 'statusBar');
		await new Promise(setImmediate);
		await host.reader().openBook(new Book(host.vscode.Uri.file('/books/B.txt')), 'statusBar');
		complete(); await earlier;
		assert.equal(host.reader().currentChapter.book.fullPath, '/books/B.txt');
	});

	test('final sync waits for a position update already being persisted', async () => {
		const host = createHost(); await host.activate(); await host.open();
		let complete;
		host.context.globalState.update = async (key, value) => {
			if (key.startsWith('readingProgress:')) await new Promise(resolve => { complete = resolve; });
			host.state.set(key, value);
		};
		let synced;
		host.commands.set('novel-look.syncProgressOnClose', book => { synced = host.state.get('readingProgress:' + book.fullPath).characterOffset; });
		const reader = host.reader();
		const saving = reader.updateReadingPosition(reader.currentPage.sessionId, { lineOffset: 0, characterOffset: 1 });
		const closing = reader.hideReader(); await new Promise(setImmediate);
		assert.equal(synced, undefined); complete(); await Promise.all([saving, closing]);
		assert.equal(synced, 1);
	});

	test('a TXT without chapter headings retains its complete ending including emoji', async () => {
		const body = '没有分章的正文结尾😀';
		const host = createHost({ history: false, text: body }); await host.activate();
		await host.commands.get('novel-look.openStatusBar')(host.tree().bookMap.get('/books/example.txt'));
		assert.equal(host.reader().currentPage.list[0], body);
	});

	test('expanding a cached Book reuses chapter objects and refreshes read-group flags', async () => {
		const host = createHost(); await host.activate();
		const book = host.tree().bookMap.get('/books/example.txt');
		await book.getChapterList(); const chapter = book.chapterList[1];
		book.setReadChapter(1); await book.getChapterList();
		assert.strictEqual(book.chapterList[1], chapter);
		assert.equal(chapter.isRead, true);
	});

	test('a chapter regex matching empty text fails clearly instead of looping forever', async () => {
		const host = createHost(); host.settings.set('match.chapterName', '^'); await host.activate();
		await assert.rejects(host.tree().bookMap.get('/books/example.txt').getChapterList(), /分章正则不能匹配空字符串/);
	});

});
