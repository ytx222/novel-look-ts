import * as vscode from 'vscode';
import { currentChapter, currentPage, mode, visible, getStatusBarText } from './index';

/** 状态栏阅读正文入口。 */
let text: vscode.StatusBarItem;
/** 状态栏阅读的翻行、目录和隐藏按钮。 */
const controls: vscode.StatusBarItem[] = [];
/** 注释阅读使用的编辑器装饰类型。 */
let decoration: vscode.TextEditorDecorationType;
/** 当前被注释阅读装饰的编辑器，切换编辑器时先清理它。 */
let decoratedEditor: vscode.TextEditor | undefined;

/** 注释阅读支持的动态值；每个占位符只替换文档中第一个有效命中。 */
const commentPlaceholders: Record<string, () => string> = {
	'$novel_read_chapter$': () => currentPage?.title || '',
	'$novel_read_line$': () => String((currentPage?.position.lineOffset || 0) + 1),
	// 注释阅读取整行，跨模式保留的字符偏移不截断正文。
	'$novel_read_content$': () => currentPage?.list[currentPage.position.lineOffset] || '',
};

/** 文档中一个可替换占位符的 UTF-16 范围。 */
interface PlaceholderMatch {
	token: string;
	start: number;
	end: number;
}

/** 占位符扫描器当前所处的词法区域。 */
type LexState = 'code' | 'string' | 'lineComment' | 'blockComment';

/** 在字符串或注释中查找每种占位符的首个出现位置，忽略普通代码文本。 */
export function findPlaceholderMatches(source: string): PlaceholderMatch[] {
	const tokens = Object.keys(commentPlaceholders);
	const found = new Set<string>();
	const matches: PlaceholderMatch[] = [];
	let state: LexState = 'code';
	let quote = '';
	let tripleQuote = false;
	let blockEnd = '*/';

	// 每种 token 只记录一次；位置索引用于装饰原文，不修改文档。
	const record = (index: number) => {
		for (const token of tokens) {
			if (!found.has(token) && source.startsWith(token, index)) {
				found.add(token);
				matches.push({ token, start: index, end: index + token.length });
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

	for (let index = 0; index < source.length && found.size < tokens.length; index++) {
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
		} else if (char === '\\') index++;
		else if (char === quote) state = 'code';
		else record(index);
	}
	return matches;
}

/** 创建内联阅读控件，并在编辑器或配置变化时重新渲染装饰。 */
export function initializeInlineReading(context: vscode.ExtensionContext) {
	text = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10000);
	text.name = 'novel reader';
	text.command = 'novel-look.nextLine';
	context.subscriptions.push(text);
	const buttons = [
		['$(chevron-left)', '上一行', 'prevLine'],
		['$(chevron-right)', '下一行', 'nextLine'],
		['$(list-unordered)', '章节目录', 'selectReadingChapter'],
		['$(eye-closed)', '隐藏阅读', 'hideReader'],
	];
	buttons.forEach(([icon, label, command], i) => {
		const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 9999 - i);
		item.name = label;
		item.text = icon;
		item.tooltip = label;
		item.command = 'novel-look.' + command;
		controls.push(item);
		context.subscriptions.push(item);
	});
	decoration = vscode.window.createTextEditorDecorationType({
		// 隐藏占位符原文，再通过 before 附件显示动态值，避免修改文档内容。
		color: 'transparent',
	});
	// 装饰类型和事件监听由扩展统一释放，避免重复激活后留下旧监听。
	context.subscriptions.push(decoration,
		// 切换编辑器时清掉旧编辑器的占位符装饰，再检查新编辑器。
		vscode.window.onDidChangeActiveTextEditor(renderInlineReading),
		// 选区变化也会重绘；当前渲染不读取选区位置。
		vscode.window.onDidChangeTextEditorSelection(renderInlineReading),
		// 滚动或可见区域变化时，重新检查当前编辑器能否展示装饰。
		vscode.window.onDidChangeTextEditorVisibleRanges(renderInlineReading),
		// 文档内容变化后重新查找占位符，避免使用旧位置。
		vscode.workspace.onDidChangeTextDocument(renderInlineReading),
		// 阅读设置变化时刷新状态栏文字和提示内容。
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('novelLook.reader')) renderInlineReading();
		}),
	);
}

/** 收起内联阅读的状态栏控件，并移除上一个编辑器中的占位符装饰。 */
export function hideInlineReading() {
	text?.hide();
	controls.forEach(item => item.hide());
	if (decoratedEditor) decoratedEditor.setDecorations(decoration, []);
	decoratedEditor = undefined;
}

/** 根据当前模式显示状态栏正文，或在编辑器中展示注释占位符的动态值。 */
export function renderInlineReading() {
	hideInlineReading();
	if (!visible || mode === 'webview' || !currentPage || !currentChapter) return;
	const statusContent = getStatusBarText() || '（本章没有正文）';
	const lineContent = currentPage.list[currentPage.position.lineOffset] || '（本章没有正文）';
	const info = `${currentChapter.book.label} · ${currentPage.title} · 第 ${currentPage.position.lineOffset + 1}/${Math.max(1, currentPage.list.length)} 行`;
	// 小说中的 $(...) 必须按普通文字显示，不能解释成状态栏图标。
	text.text = mode === 'statusBar' ? statusContent.replace(/\$\(/g, '\\$(') : '$(book) 注释阅读';
	text.tooltip = mode === 'statusBar' ? `${info}\n${statusContent}\n点击阅读下一行` : `${info}\n${lineContent}\n点击阅读下一行`;
	text.show();
	controls.forEach(item => item.show());
	if (mode !== 'comment') return;
	const editor = vscode.window.activeTextEditor;
	if (!editor || !editor.visibleRanges.length) {
		text.text = '$(book) 注释阅读：请打开文本编辑器';
		return;
	}
	const matches = findPlaceholderMatches(editor.document.getText());
	if (!matches.length) {
		text.text = '$(book) 注释阅读：未找到有效阅读占位符';
		return;
	}
	const color = new vscode.ThemeColor('editorCodeLens.foreground');
	editor.setDecorations(decoration, matches.map(match => ({
		range: new vscode.Range(editor.document.positionAt(match.start), editor.document.positionAt(match.end)),
		renderOptions: { before: { contentText: commentPlaceholders[match.token](), color, fontStyle: 'italic' } },
	})));
	decoratedEditor = editor;
}
