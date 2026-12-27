import * as vscode from 'vscode';
import { currentChapter, currentPage, mode, visible, getStatusBarText, getCommentScrollLines, getCommentMaxCharacters, getCommentPage, moveSegment, readerModeLabel, hideReader, ReadingPosition } from './index';
import { getNovelLookSetting } from '../config';
import { getFileName } from '../file/fileUtil';

/** 状态栏阅读正文入口。 */
let text: vscode.StatusBarItem;
/** 状态栏只保留翻页、目录和隐藏，其他操作统一进入功能菜单。 */
const controls: vscode.StatusBarItem[] = [];
/** 功能菜单与四个常用按钮一起显示，不再额外显示模式名称。 */
let modeItem: vscode.StatusBarItem;
/** 原编辑器只装饰占位符，源文本及撤销历史保持不变。 */
let commentDecoration: vscode.TextEditorDecorationType;
let decoratedEditor: vscode.TextEditor | undefined;
/** 第一组正文槽位数；多行翻动未指定跨度时跟随它。 */
export let commentPageSize = 1;
/** 只读正文投影保留源文档；实际文本可参与编辑器换行，不写入源文件。 */
let commentSource: vscode.TextDocument | undefined;
let commentPreview: vscode.Uri | undefined;
let openingPreview = false;
let previewNeedsRender = false;
let previewContent = '';
/** 每个源文件的只读预览只启用一次换行，避免再次打开时反向切成关闭。 */
const wrappedPreviews = new Set<string>();
const commentChanged = new vscode.EventEmitter<vscode.Uri>();

/** 替换全部信息占位符和第一组正文槽位，余下文档原样显示。 */
export function renderCommentDocument(source: string, matches = findPlaceholderMatches(source)) {
	let offset = 0;
	let result = '';
	const page = getCommentPage();
	let index = page?.position.lineOffset || 0;
	for (const match of matches) {
		result += source.slice(offset, match.start);
		result += match.token === '$novel_read_content$'
			? page?.list[index++] || '' : commentPlaceholders[match.token]();
		offset = match.end;
	}
	return result + source.slice(offset);
}

/** 注释阅读支持的动态值。 */
const commentPlaceholders: Record<string, () => string> = {
	'$novel_read_book$': () => currentChapter?.book.label || '',
	'$novel_read_chapter$': () => currentPage?.title || '',
	'$novel_read_chapter_index$': () => currentChapter?.directoryIndex ? String(currentChapter.directoryIndex) : '',
	'$novel_read_chapter_count$': () => currentChapter ? String(currentChapter.directoryCount) : '',
	'$novel_read_chapter_progress$': () => {
		if (!currentPage?.list.length) return '';
		const percent = Math.floor((currentPage.position.lineOffset + 1) * 100 / currentPage.list.length);
		return `${percent}%`;
	},
	'$novel_read_line$': () => String((currentPage?.position.lineOffset || 0) + 1),
	'$novel_read_line_count$': () => String(currentPage?.list.length || 0),
	// 只读预览取整行；原编辑器按字符位置分段填入正文槽位。
	'$novel_read_content$': () => currentPage?.list[currentPage.position.lineOffset] || '',
};

/** 文档中一个可替换占位符的 UTF-16 范围。 */
interface PlaceholderMatch {
	token: string;
	start: number;
	end: number;
	/** 块注释同一行的结束标记需要在正文翻动时保持位置。 */
	blockComment?: boolean;
}

/** 占位符扫描器当前所处的词法区域。 */
type LexState = 'code' | 'string' | 'lineComment' | 'blockComment';

/** 在字符串或注释中查找所有信息占位符及第一组连续正文槽位。 */
export function findPlaceholderMatches(source: string): PlaceholderMatch[] {
	const tokens = Object.keys(commentPlaceholders);
	const matches: PlaceholderMatch[] = [];
	let state: LexState = 'code';
	let quote = '';
	let tripleQuote = false;
	let blockEnd = '*/';

	const record = (index: number) => {
		if (source[index] !== '$' || index < (matches[matches.length - 1]?.end ?? 0)) return;
		for (const token of tokens) {
			if (source.startsWith(token, index)) {
				matches.push({ token, start: index, end: index + token.length, blockComment: state === 'blockComment' && blockEnd === '*/' });
				return;
			}
		}
	};
	// # 只在行首或空白之后作为注释起点，避免误认普通代码字符。
	const isHashComment = (index: number) => {
		if (source[index] !== '#') return false;
		const lineStart = source.lastIndexOf('\n', index - 1) + 1;
		const prefix = source.slice(lineStart, index);
		return prefix.trim() === '' || /\s$/.test(prefix);
	};

	for (let index = 0; index < source.length; index++) {
		const char = source[index];
		const next = source[index + 1];
		if (state === 'code') {
			if (char === '/' && next === '/') {
				state = 'lineComment';
				index++;
				continue;
			}
			if (char === '/' && next === '*') {
				state = 'blockComment';
				blockEnd = '*/';
				index++;
				continue;
			}
			if (char === '<' && source.startsWith('<!--', index)) {
				state = 'blockComment';
				blockEnd = '-->';
				index += 3;
				continue;
			}
			if (char === '#' && isHashComment(index)) {
				state = 'lineComment';
				continue;
			}
			if (char === '"' || char === "'" || char === '`') {
				state = 'string';
				quote = char;
				tripleQuote = source.startsWith(char + char + char, index);
				if (tripleQuote) index += 2;
				continue;
			}
			continue;
		}
		if (state === 'lineComment') {
			if (char === '\n' || char === '\r') state = 'code';
			else record(index);
			continue;
		}
		if (state === 'blockComment') {
			if (source.startsWith(blockEnd, index)) {
				state = 'code';
				index += blockEnd.length - 1;
			} else record(index);
			continue;
		}
		if (tripleQuote) {
			if (source.startsWith(quote + quote + quote, index)) {
				state = 'code';
				tripleQuote = false;
				index += 2;
			} else if (char === '\\') index++;
			else record(index);
		} else if (char === '\\') index++;
		else if (char === quote) state = 'code';
		else record(index);
	}
	// 正文只保留第一组连续行；普通代码或空行会结束该组。
	const content = matches.filter(match => match.token === '$novel_read_content$');
	const group = new Set<PlaceholderMatch>();
	let previousLine = -1;
	for (const match of content) {
		const line = source.slice(0, match.start).split('\n').length - 1;
		if (previousLine >= 0 && line !== previousLine + 1) break;
		group.add(match);
		previousLine = line;
	}
	return matches.filter(match => match.token !== '$novel_read_content$' || group.has(match));
}

/** 创建内联阅读控件，原编辑器装饰与可选只读预览共用占位符和进度。 */
export function initializeInlineReading(context: vscode.ExtensionContext) {
	// 透明只能隐藏字形；同时收起原占位符宽度，避免计数和正文后留下一段空白。
	commentDecoration = vscode.window.createTextEditorDecorationType({ color: 'transparent', letterSpacing: '-1em' });
	context.subscriptions.push(commentDecoration, commentChanged, vscode.workspace.registerTextDocumentContentProvider('novel-comment', {
		onDidChange: commentChanged.event,
		provideTextDocumentContent: () => previewContent,
	}));
	text = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10000);
	text.name = 'read';
	modeItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
	modeItem.command = 'novel-look.showReadingActions';
	modeItem.name = 'Read actions';
	context.subscriptions.push(modeItem);
	context.subscriptions.push(text);
	const buttons = [
		['$(chevron-up)', 'Previous lines', 'prevScreen'],
		['$(chevron-down)', 'Next lines', 'nextScreen'],
		['$(list-unordered)', 'Contents', 'selectReadingChapter'],
		['$(eye-closed)', 'Hide read', 'hideReader'],
	];
	buttons.forEach(([icon, label, command], i) => {
		const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99 - i);
		item.name = label;
		item.text = icon;
		item.tooltip = label;
		item.command = 'novel-look.' + command;
		controls.push(item);
		context.subscriptions.push(item);
	});
	// 源文档与阅读事件共用更新入口；只读预览自己的内容变化不再触发更新。
	context.subscriptions.push(
		// 切换编辑器时按新的源文档检查占位符。
		vscode.window.onDidChangeActiveTextEditor(() => {
			// 等本轮关闭事件先结束，手动关闭预览时不再自动把它打开。
			setTimeout(() => { void renderInlineReading(); }, 0);
		}),
		vscode.workspace.onDidCloseTextDocument(document => {
			if (document.uri.toString() === commentPreview?.toString() && !openingPreview && visible && mode === 'comment') void hideReader();
		}),
		vscode.window.onDidChangeVisibleTextEditors(editors => {
			// 关闭标签不一定关闭文档模型，以可见编辑器作为阅读呈现的结束边界。
			if (!openingPreview && commentPreview && visible && mode === 'comment'
				&& !editors.some(editor => editor.document.uri.scheme === 'novel-comment')) void hideReader();
		}),
		// 选区变化也会重绘；当前渲染不读取选区位置。
		vscode.window.onDidChangeTextEditorSelection(renderInlineReading),
		// 滚动或可见区域变化时，重新检查当前编辑器能否展示正文。
		vscode.window.onDidChangeTextEditorVisibleRanges(renderInlineReading),
		// 文档内容变化后重新查找占位符，避免使用旧位置。
		vscode.workspace.onDidChangeTextDocument(event => {
			if (event?.document.uri.scheme !== 'novel-comment') void renderInlineReading();
		}),
		// 阅读设置变化时刷新状态栏文字和提示内容。
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('novelLook.reader')) void renderInlineReading();
		}),
	);
}

/** 收起内联阅读控件，并清除原编辑器的正文装饰。 */
export function hideInlineReading() {
	text?.hide();
	modeItem?.hide();
	controls.forEach(item => item.hide());
	decoratedEditor?.setDecorations(commentDecoration, []);
	decoratedEditor = undefined;
}

/** 离开注释模式时回到源编辑器；只读预览不留在用户的编辑位置。 */
export async function closeCommentPreview() {
	if (commentPreview) {
		// 先结束预览身份，配置切换主动关闭标签时不触发整段阅读会话的收尾。
		commentPreview = undefined;
		const previewEditor = vscode.window.visibleTextEditors.find(editor => editor.document.uri.scheme === 'novel-comment');
		if (!previewEditor) return;
		const active = vscode.window.activeTextEditor;
		const restore = active?.document.uri.scheme === 'novel-comment' ? commentSource : active?.document;
		// 预览在另一列或后台时也要关掉，不能在隐藏后留下可见正文。
		await vscode.window.showTextDocument(previewEditor.document, { preview: true, viewColumn: previewEditor.viewColumn });
		await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
		if (restore) {
			const source = restore.isClosed ? await vscode.workspace.openTextDocument(restore.uri) : restore;
			await vscode.window.showTextDocument(source, { preview: false, viewColumn: active?.viewColumn });
		}
	}
	commentPreview = undefined;
}

/** 根据当前模式显示状态栏正文，或在编辑器中展示注释占位符的动态值。 */
export async function renderInlineReading() {
	if (openingPreview) {
		previewNeedsRender = true;
		return;
	}
	if (!visible || mode === 'webview' || !currentPage || !currentChapter) { hideInlineReading(); return; }
	// 重绘只替换装饰，避免先清空再添加造成宽度变化和滚动条闪动。
	if (decoratedEditor && (mode !== 'comment' || decoratedEditor !== vscode.window.activeTextEditor
		|| getNovelLookSetting<string>('reader.commentDisplay', 'editor') === 'preview')) hideInlineReading();
	const statusContent = getStatusBarText() || '(empty)';
	const lineContent = currentPage.list[currentPage.position.lineOffset] || '(empty)';
	const info = `${currentChapter.book.label} · ${currentPage.title} · ${currentPage.position.lineOffset + 1}/${Math.max(1, currentPage.list.length)}`;
	// 小说中的 $(...) 必须按普通文字显示，不能解释成状态栏图标。
	text.text = statusContent.replace(/\$\(/g, '\\$(');
	text.tooltip = mode === 'statusBar' ? `${info}\n${statusContent}` : `${info}\n${lineContent}`;
	if (mode === 'statusBar') text.show();
	else text.hide();
	renderReadingMode();
	controls[0].command = mode === 'comment' ? 'novel-look.prevScreen' : 'novel-look.prevLine';
	controls[1].command = mode === 'comment' ? 'novel-look.nextScreen' : 'novel-look.nextLine';
	controls[0].tooltip = mode === 'comment' ? `Previous ${getCommentScrollLines()} lines` : 'Previous segment';
	controls[1].tooltip = mode === 'comment' ? `Next ${getCommentScrollLines()} lines` : 'Next segment';
	controls.forEach(item => item.show());
	if (mode !== 'comment') return;
	const usePreview = getNovelLookSetting<string>('reader.commentDisplay', 'editor') === 'preview';
	const active = vscode.window.activeTextEditor;
	if (commentPreview && (!usePreview || (active && active.document.uri.scheme !== 'novel-comment' && active.document !== commentSource))) await closeCommentPreview();
	if (!visible || mode !== 'comment') return;
	commentPageSize = 1;
	const editor = vscode.window.activeTextEditor;
	if (!editor || !editor.visibleRanges.length) {
		controls.forEach(item => item.hide());
		text.tooltip = 'Open a text editor to use comment read.';
		modeItem.tooltip = text.tooltip;
		controls.filter(item => item.command === 'novel-look.hideReader').forEach(item => item.show());
		await vscode.commands.executeCommand('setContext', 'novelLook.inlineReading', false);
		return;
	}
	if (commentPreview && !openingPreview && editor.document.uri.scheme !== 'novel-comment'
		&& !vscode.window.visibleTextEditors.some(item => item.document.uri.scheme === 'novel-comment')) return;
	if (editor.document.uri.scheme !== 'novel-comment') commentSource = editor.document;
	const source = commentSource?.getText() || '';
	const matches = findPlaceholderMatches(source);
	commentPageSize = Math.max(1, matches.filter(match => match.token === '$novel_read_content$').length);
	if (!matches.length) {
		controls.forEach(item => item.hide());
		decoratedEditor?.setDecorations(commentDecoration, []);
		decoratedEditor = undefined;
		text.tooltip = 'Add a placeholder like $novel_read_content$ to a comment or string, or open the example.';
		modeItem.tooltip = text.tooltip;
		controls.filter(item => item.command === 'novel-look.hideReader').forEach(item => item.show());
		await vscode.commands.executeCommand('setContext', 'novelLook.inlineReading', false);
		return;
	}
	renderReadingMode();
	controls.forEach(item => {
		if (item.command === 'novel-look.prevScreen') item.tooltip = `Previous ${getCommentScrollLines()} lines (novelLook.reader.commentScrollLines)`;
		if (item.command === 'novel-look.nextScreen') item.tooltip = `Next ${getCommentScrollLines()} lines (novelLook.reader.commentScrollLines)`;
		item.show();
	});
	await vscode.commands.executeCommand('setContext', 'novelLook.inlineReading', true);
	if (!visible || mode !== 'comment') return;
	if (!usePreview) {
		if (editor !== vscode.window.activeTextEditor || editor.document.uri.scheme === 'novel-comment') return;
		const page = getCommentPage()!;
		const size = getCommentMaxCharacters();
		let position: ReadingPosition | undefined = page.position;
		editor.setDecorations(commentDecoration, matches.map(match => {
			let content = '';
			if (match.token !== '$novel_read_content$') content = commentPlaceholders[match.token]();
			else if (position) {
				// 一个槽位显示一个片段，读完原文这一行后才进入下一行。
				content = Array.from((page.list[position.lineOffset] || '').slice(position.characterOffset)).slice(0, size).join('');
				position = moveSegment(page.list, position, 1, size);
			}
			return {
				range: new vscode.Range(editor.document.positionAt(match.start), editor.document.positionAt(match.end)),
				hoverMessage: new vscode.MarkdownString().appendText(content),
				renderOptions: { before: {
					contentText: content,
					color: new vscode.ThemeColor('editor.foreground'),
					// 仅为块注释同行的正文槽位留出字符上限宽度，元信息和单行注释保持紧凑。
					width: match.token === '$novel_read_content$' && match.blockComment && /^\s*\*\//.test(source.slice(match.end).split('\n', 1)[0]) ? `${size}em` : undefined,
				} },
			};
		}));
		decoratedEditor = editor;
		return;
	}
	const rendered = renderCommentDocument(source, matches);
	if (editor.document.uri.scheme === 'novel-comment' && commentPreview) {
		if (rendered !== previewContent) { previewContent = rendered; commentChanged.fire(commentPreview); }
		return;
	}
	if (openingPreview || !commentSource) return;
	openingPreview = true;
	try {
		previewContent = rendered;
		// 始终复用一张预览，切换源文件不会留下多个仍显示小说的后台标签。
		const preview = vscode.Uri.from({ scheme: 'novel-comment', path: '/' + getFileName(commentSource.uri, true) + ' read' });
		commentPreview = preview;
		commentChanged.fire(preview);
		const document = await vscode.workspace.openTextDocument(preview);
		await vscode.languages.setTextDocumentLanguage(document, commentSource.languageId);
		if (!visible || mode !== 'comment') return;
		// 阅读不主动定位正文，用户自行决定当前视口和滚动位置。
		await vscode.window.showTextDocument(document, { preview: true, viewColumn: editor.viewColumn });
		// 显示编辑器期间也可能收到隐藏命令，必须收起刚刚出现的标签。
		if (!visible || mode !== 'comment') { commentPreview = preview; await closeCommentPreview(); return; }
		if (!wrappedPreviews.has(preview.toString()) && vscode.workspace.getConfiguration('editor', preview).get('wordWrap', 'off') === 'off') await vscode.commands.executeCommand('editor.action.toggleWordWrap');
		wrappedPreviews.add(preview.toString());
	} finally {
		openingPreview = false;
		// 打开期间的翻页或切章已更新共享进度，补画一次最新内容。
		if (previewNeedsRender) {
			previewNeedsRender = false;
			if (visible && mode === 'comment') await renderInlineReading();
		}
	}
}

/** 功能键只显示图标，当前模式放在提示与菜单内，避免重复占用状态栏。 */
export function renderReadingMode() {
	modeItem.text = '$(ellipsis)';
	modeItem.tooltip = `Read actions · ${readerModeLabel()}`;
	if (visible && mode !== 'webview') modeItem.show();
	else modeItem.hide();
}

/** 常驻栏之外的阅读操作共用原生菜单，保留同步失败后的原目标重试参数。 */
export async function showReadingActions() {
	const sync = await vscode.commands.executeCommand<{ label: string; detail?: string; command: string | vscode.Command }>('novel-look.getReadingSyncStatus');
	const items: { label: string; description?: string; detail?: string; command: string | vscode.Command }[] = [
		{ label: '$(chevron-left) Previous line', command: 'novel-look.prevLine' },
		{ label: '$(chevron-right) Next line', command: 'novel-look.nextLine' },
		{ label: '$(arrow-left) Previous chapter', command: 'novel-look.prevChapter' },
		{ label: '$(arrow-right) Next chapter', command: 'novel-look.nextChapter' },
		{ label: 'Read mode', description: readerModeLabel(), command: 'novel-look.chooseReaderMode' },
		{ label: '$(keyboard) Focus keys', command: 'novel-look.focusReadingKeys' },
		{ label: '$(code) Comment read example', command: 'novel-look.showCommentExample' },
		{ label: '$(gear) Read settings', command: 'novel-look.configureReading' },
	];
	if (sync) items.push(sync);
	const item = await vscode.window.showQuickPick(items, { placeHolder: 'Read actions' });
	if (!item) return;
	if (typeof item.command === 'string') { await vscode.commands.executeCommand(item.command); return; }
	await vscode.commands.executeCommand(item.command.command, ...(item.command.arguments || []));
}

/** 创建带书名、章节、进度和连续正文槽位的示例文档。 */
export async function showCommentExample() {
	const content = '// $novel_read_book$ · $novel_read_chapter$ ($novel_read_chapter_index$/$novel_read_chapter_count$)\n'
		+ '// $novel_read_line$/$novel_read_line_count$ · $novel_read_chapter_progress$\n'
		+ '// $novel_read_content$\n'.repeat(5);
	const document = await vscode.workspace.openTextDocument({ language: 'typescript', content });
	await vscode.window.showTextDocument(document);
	await renderInlineReading();
}

/** 非文本控件接收阅读按键，避免中文输入法在源码编辑器中开始组字。点击源码可恢复编辑。 */
export async function focusReadingKeys() {
	if (!visible || mode === 'webview') return;
	if (mode === 'comment' && !decoratedEditor && !commentPreview) return;
	if (!getNovelLookSetting('reader.singleKeyShortcuts', true)) return;
	await vscode.commands.executeCommand('workbench.action.focusStatusBar');
}

/** 阅读设置与快捷键共用一个原生入口，实际改绑仍由 VS Code 管理。 */
export async function configureReading() {
	const item = await vscode.window.showQuickPick([
		{ label: 'Read keys', description: '修改阅读快捷键', action: 'keys' },
		{ label: 'Comment read input', description: '中文输入法下使用阅读按键', action: 'input' },
		{ label: 'Read settings', description: '分段、翻动行数和注释显示方式', action: 'settings' },
	], { placeHolder: 'Read settings' });
	if (!item) return;
	if (item.action === 'keys') { await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', 'novel-look'); return; }
	await vscode.commands.executeCommand('workbench.action.openSettings', item.action === 'input' ? 'novelLook.reader.commentKeyboardFocus' : 'novelLook.reader');
}
