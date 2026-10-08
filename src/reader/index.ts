import * as vscode from 'vscode';
import type { Chapter, LastChapterData } from '../treeView/Chapter';
import type { Book } from '../treeView/Book';
import { getState, setState } from '../util/util';
import * as webView from '../webView';
import * as inline from './inline';
import { getNovelLookSetting } from '../config';

/** 三种阅读呈现方式，共用同一份章节和位置。 */
export type ReaderMode = 'webview' | 'statusBar' | 'comment';
/** 与排版像素无关的章节内位置。 */
export interface ReadingPosition {
	/** 章节正文去除空行、首尾空白后的行索引，从 0 开始。 */
	lineOffset: number;
	/** 当前行内的 UTF-16 字符偏移，支持长行分段和自动折行。 */
	characterOffset: number;
}
/** 保存在扩展全局状态中、可参与 WebDAV 合并的阅读进度。 */
export interface ReadingProgress extends LastChapterData, ReadingPosition {
	version: 1;
	/** 当前 TXT 的内容哈希；旧版本机记录可能没有此字段。 */
	bookHash?: string;
	updatedAt?: number;
	deviceId?: string;
}
/** 发给 Webview 的章节快照；sessionId 用于拒绝旧页面消息。 */
export interface ReaderPage {
	title: string;
	list: string[];
	sessionId: number;
	position: ReadingPosition;
}

/** 当前阅读章节；章节切换和关闭阅读时由阅读入口更新。 */
export let currentChapter: Chapter | undefined;
/** 当前章节的排版内容和阅读位置，供三种阅读模式共享。 */
export let currentPage: ReaderPage | undefined;
/** 当前阅读会话对应的 TXT 哈希；保存位置时直接复用，不再访问文件系统。 */
let currentBookHash: string | undefined;
/** 当前阅读呈现模式，决定使用 Webview、状态栏还是注释。 */
export let mode: ReaderMode = 'webview';
/** 阅读视图是否对用户可见，自动同步据此启停。 */
export let visible = false;
/** 递增的章节请求号，用于丢弃过期的异步打开结果。 */
let requestId = 0;
/** 阅读位置发生变化时通知同步调度。 */
const progressSaved = new vscode.EventEmitter<void>();
export const onProgressSaved = progressSaved.event;
/** 阅读视图显示状态变化时通知同步调度。 */
const visibilityChanged = new vscode.EventEmitter<boolean>();
export const onVisibilityChanged = visibilityChanged.event;

/** 恢复阅读模式，并注册状态栏、注释阅读及进度事件的生命周期。 */
export function initializeReader(context: vscode.ExtensionContext) {
	const saved = getState<ReaderMode>('readerMode');
	if (saved === 'statusBar' || saved === 'comment') mode = saved;
	inline.initializeInlineReading(context);
	context.subscriptions.push(progressSaved, visibilityChanged);
}

/** 将存储或页面传来的位置限制在当前章节正文范围内。 */
export function clampReadingPosition(lines: string[], position?: Partial<ReadingPosition>): ReadingPosition {
	const lineOffset = Number.isFinite(position?.lineOffset)
		? Math.max(0, Math.min(lines.length - 1, Math.floor(position!.lineOffset!))) : 0;
	const line = lines[lineOffset] || '';
	let characterOffset = Number.isFinite(position?.characterOffset)
		? Math.max(0, Math.min(Math.max(0, line.length - 1), Math.floor(position!.characterOffset!))) : 0;
	// 不能落在 Unicode 代理对的后半部分。
	if (characterOffset > 0 && /[\uDC00-\uDFFF]/.test(line[characterOffset])) characterOffset--;
	return { lineOffset, characterOffset };
}

/** 打开指定书前只拉取它的云端进度，失败时提示重试并继续本地阅读。 */
export async function syncBeforeOpen(book?: Book) {
	if (visible || !book) return;
	// sync 模块已依赖本模块的阅读状态和事件；经命令调用，避免双向静态导入。
	try { await vscode.commands.executeCommand('novel-look.syncBeforeOpen', book); } catch { /* 同步命令未注册时继续本地阅读 */ }
}

/** 打开章节前保存旧页面位置，再按当前模式展示并持久化新章节进度。 */
export async function openChapter(chapter: Chapter, targetMode = mode, start?: 'start' | 'end') {
	const id = ++requestId;
	// 先等待旧 Webview 上报位置；异步读取期间若有新的打开请求，就丢弃本次结果。
	await webView.flushProgress();
	await chapter.getTxt();
	if (id !== requestId) return;
	const bookHash = await chapter.book.getContentHash();
	if (id !== requestId) return;
	const list = chapter.parseChapterTxt_WebView();
	const saved = getState<ReadingProgress>('readingProgress:' + chapter.book.fullPath)
		|| getState<ReadingProgress>('lastOpenChapter');
	const matches = saved?.version === 1 && saved.fullPath === chapter.book.fullPath && (!saved.bookHash || saved.bookHash === bookHash)
		&& saved.i === chapter.i && saved.title === chapter.label;
	let position = clampReadingPosition(list, matches ? saved : undefined);
	if (start === 'start') position = { lineOffset: 0, characterOffset: 0 };
	if (start === 'end') {
		const lineOffset = Math.max(0, list.length - 1);
		const chars = Array.from(list[lineOffset] || '');
		position = { lineOffset, characterOffset: chars.slice(0, Math.max(0, Math.floor((chars.length - 1) / getStatusBarPageSize()) * getStatusBarPageSize())).join('').length };
	}
	currentChapter = chapter;
	currentPage = { title: chapter.label, list, position, sessionId: id };
	currentBookHash = bookHash;
	mode = targetMode;
	const wasVisible = visible;
	visible = true;
	if (!wasVisible) visibilityChanged.fire(true);
	setState('readerMode', mode);
	vscode.commands.executeCommand('setContext', 'novelLook.inlineReading', mode !== 'webview');
	inline.hideInlineReading();
	if (mode === 'webview') {
		await persist();
		if (id !== requestId) return;
		await webView.showChapter(currentPage);
		return;
	}
	await webView.closeWebView();
	if (id !== requestId) return;
	await persist();
	if (id !== requestId) return;
	inline.renderInlineReading();
}

/** 将当前章节和行内位置写入扩展全局状态；位置未变时保留原更新时间。 */
async function persist() {
	if (!currentChapter || !currentPage || !currentBookHash) return;
	const chapter = currentChapter;
	const page = currentPage;
	const bookHash = currentBookHash;
	const previous = getState<ReadingProgress>('readingProgress:' + chapter.book.fullPath)
		|| getState<ReadingProgress>('lastOpenChapter');
	const unchanged = previous?.fullPath === chapter.book.fullPath && (!previous.bookHash || previous.bookHash === bookHash)
		&& previous.i === chapter.i && previous.title === chapter.label && previous.lineOffset === page.position.lineOffset
		&& previous.characterOffset === page.position.characterOffset;
	const progress: ReadingProgress = {
		version: 1, title: chapter.label, i: chapter.i,
		bookName: chapter.book.label, fullPath: chapter.book.fullPath, bookHash,
		...page.position,
		updatedAt: unchanged ? previous?.updatedAt || 0 : Math.max(Date.now(), (previous?.updatedAt || 0) + 1),
		deviceId: unchanged ? previous?.deviceId : getState<string>('webdavDeviceId'),
	};
	await Promise.all([
		setState('lastOpenChapter', progress),
		setState('readingProgress:' + progress.fullPath, progress),
	]);
	if (!unchanged) progressSaved.fire();
}

/** 接收 Webview 的位置更新，只采纳当前可见章节会话的有效坐标。 */
export async function updateReadingPosition(sessionId: number, position: ReadingPosition) {
	if (!visible || mode !== 'webview' || !currentPage || currentPage.sessionId !== sessionId) return;
	if (!Number.isInteger(position?.lineOffset) || !Number.isInteger(position?.characterOffset)) return;
	const next = clampReadingPosition(currentPage.list, position);
	if (next.lineOffset === currentPage.position.lineOffset
		&& next.characterOffset === currentPage.position.characterOffset) return;
	currentPage.position = next;
	await persist();
}

/** 读取状态栏每次显示的字符数，并限制在支持的范围内。 */
export function getStatusBarPageSize() {
	const size = getNovelLookSetting('reader.maxCharacters', 45);
	return Number.isFinite(size) ? Math.max(10, Math.min(120, Math.floor(size))) : 45;
}

/** 从共享阅读位置截取状态栏当前段落，保留 Unicode 字符完整性。 */
export function getStatusBarText() {
	if (!currentPage) return '';
	const { lineOffset, characterOffset } = currentPage.position;
	return Array.from((currentPage.list[lineOffset] || '').slice(characterOffset)).slice(0, getStatusBarPageSize()).join('');
}

/** 在内联阅读中前后移动：注释模式按行，状态栏模式按字符段，跨界时切章。 */
export async function moveLine(direction: number) {
	if (!visible || !currentPage || mode === 'webview') return;
	const { list, position } = currentPage;
	let { lineOffset, characterOffset } = position;
	if (mode === 'comment') {
		// 注释阅读始终展示当前整行正文，因此一次移动对应一整行。
		const nextLine = lineOffset + (direction > 0 ? 1 : -1);
		if (nextLine >= list.length) return moveChapter(1);
		if (nextLine < 0) return moveChapter(-1, 'end');
		currentPage.position = { lineOffset: nextLine, characterOffset: 0 };
		await persist();
		inline.renderInlineReading();
		return;
	}
	// 状态栏按最大字符数分段；前移时从当前行的前一段重新计算起点。
	if (direction > 0) {
		characterOffset += getStatusBarText().length;
		if (characterOffset >= (list[lineOffset] || '').length) {
			lineOffset++;
			characterOffset = 0;
		}
		if (lineOffset >= list.length) return moveChapter(1);
	} else if (characterOffset > 0) {
		const before = Array.from(list[lineOffset].slice(0, characterOffset));
		characterOffset = before.slice(0, Math.max(0, before.length - getStatusBarPageSize())).join('').length;
	} else {
		if (lineOffset === 0) return moveChapter(-1, 'end');
		lineOffset--;
		const chars = Array.from(list[lineOffset]);
		characterOffset = chars.slice(0, Math.max(0, Math.floor((chars.length - 1) / getStatusBarPageSize()) * getStatusBarPageSize())).join('').length;
	}
	currentPage.position = { lineOffset, characterOffset };
	await persist();
	inline.renderInlineReading();
}

/** 切换到相邻章节；到达书籍边界时提示，向后翻章时标记旧章已读。 */
export async function moveChapter(direction: number, start: 'start' | 'end' = 'start') {
	if (!currentChapter) return;
	const target = currentChapter.book.chapterList[currentChapter.i + direction];
	if (!target) {
		vscode.window.showInformationMessage(direction > 0 ? '已经是最后一章' : '已经是第一章');
		return;
	}
	if (direction > 0) currentChapter.setThisRead();
	await openChapter(target, mode, start);
}

/** 关闭阅读呈现、保存 Webview 最终位置，并等待最后一次静默同步。 */
export async function hideReader() {
	++requestId;
	await webView.flushProgress();
	visible = false;
	inline.hideInlineReading();
	await webView.closeWebView();
	await vscode.commands.executeCommand('setContext', 'novelLook.inlineReading', false);
	visibilityChanged.fire(false);
	// 关闭前只同步最后一次进度；经命令调用以避免与 sync 模块双向导入。
	try { await vscode.commands.executeCommand('novel-look.syncProgressOnClose'); } catch { /* 命令可能尚未注册 */ }
}

/** 列出当前书的章节，选择后继续使用当前阅读模式。 */
export async function selectChapter() {
	if (!currentChapter) return;
	const items = currentChapter.book.chapterList.map(chapter => ({ label: chapter.label, chapter }));
	const item = await vscode.window.showQuickPick(items, { placeHolder: '选择阅读章节' });
	if (item) await openChapter(item.chapter);
}
