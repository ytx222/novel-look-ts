const assert = require('assert');
const vscode = require('vscode');
const waitFor = async (condition, message) => {
	const deadline = Date.now() + 12000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(message);
		await new Promise(resolve => setTimeout(resolve, 100));
	}
};
exports.run = async api => {
	const { context, reader } = api || await vscode.extensions.getExtension('local.novel-reader-host').activate();
	const execute = name => vscode.commands.executeCommand('novel-look.' + name);
	await execute('openWebView');
	await waitFor(() => context.globalState.get('lastOpenChapter').lineOffset === 4, 'Webview did not restore line progress');
	const restored = context.globalState.get('lastOpenChapter');
	assert.strictEqual(restored.version, 1);
	assert.ok(Number.isInteger(restored.characterOffset));
	console.log('PASS real Webview bridge and line progress', restored.lineOffset, restored.characterOffset);
	await execute('openStatusBar');
	assert.strictEqual(reader.mode, 'statusBar');
	assert.strictEqual(reader.currentPage.position.lineOffset, restored.lineOffset);
	const before = reader.getStatusBarText();
	await execute('nextLine');
	assert.notStrictEqual(reader.getStatusBarText(), before);
	console.log('PASS real status bar and next-line command');
	const doc = await vscode.workspace.openTextDocument({ language: 'typescript', content: 'const line = "$novel_read_line$";\n// $novel_read_chapter$\n' });
	const editor = await vscode.window.showTextDocument(doc);
	const original = doc.getText();
	const dirtyBefore = doc.isDirty;
	await execute('openComment');
	editor.selection = new vscode.Selection(1, 0, 1, 0);
	await execute('nextLine');
	assert.strictEqual(reader.mode, 'comment');
	assert.strictEqual(doc.getText(), original);
	assert.strictEqual(doc.isDirty, dirtyBefore);
	console.log('PASS real editor decorations do not modify source');
	const saved = { ...reader.currentPage.position };
	await execute('openWebView');
	await new Promise(resolve => setTimeout(resolve, 800));
	assert.deepStrictEqual(reader.currentPage.position, saved);
	await execute('hideReader');
	assert.strictEqual(reader.visible, false);
	await execute('toggleReader');
	assert.strictEqual(reader.visible, true);
	await execute('hideReader');
	if (api) {
		await vscode.window.showTextDocument(doc);
		await execute('openComment');
	}
	else context.subscriptions.forEach(disposable => disposable.dispose());
	console.log('PASS mode switching, hide and restore');
	console.log('VS CODE INTEGRATION: ALL PASSED');
};
