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
	/** 与本机保存的哈希配对，用于校验是否只在末尾追加了内容。 */
	bookBytes?: number;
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
/** 章名和空行只属于注释呈现；正文进度仍使用原文坐标，避免影响另外两种模式与同步。 */
let commentIntroPosition: ReadingPosition | undefined;
/** 为注释渲染和翻页提供同一份显示行，章名读完后映射回原正文位置。 */
export function getCommentPage() {
	if (!currentPage) return;
	return {
		list: [currentPage.title, '', ...currentPage.list],
		position: commentIntroPosition || { ...currentPage.position, lineOffset: currentPage.position.lineOffset + 2 },
	};
}
/** 当前阅读会话对应的 TXT 哈希；保存位置时直接复用，不再访问文件系统。 */
let currentBookHash: string | undefined;
let currentBookBytes: number | undefined;
/** 同步可见页面的进度时使用页面对应的版本，后台补读可能已发现新版 TXT。 */
export function getReadingBookHash(book: Book) {
	return currentChapter?.book === book ? currentBookHash : undefined;
}
/** 当前阅读呈现模式，决定使用 Webview、状态栏还是注释。 */
export let mode: ReaderMode = 'webview';
/** 阅读视图是否对用户可见，自动同步据此启停。 */
export let visible = false;
/** 统一的模式名称用于书架、模式入口和提示。 */
export function readerModeLabel() {
	if (mode === 'comment') return 'comment read';
	if (mode === 'statusBar') return 'bar read';
	return 'read';
}
/** 递增的章节请求号，用于丢弃过期的异步打开结果。 */
let requestId = 0;
/** 下载后阅读也在网络操作前领取请求号，较晚完成的旧下载不能抢走当前书。 */
export function beginReadingOpen() { return ++requestId; }
/** 关闭命令与面板关闭事件共享同一次收尾，避免重复请求。 */
let closing: Promise<void> | undefined;
/** 即使 flush 坐标未变，也必须等待已经发起的位置落盘。 */
let pendingPositionSave: Promise<void> = Promise.resolve();
/** 阅读位置发生变化时通知同步调度。 */
const progressSaved = new vscode.EventEmitter<void>();
export const onProgressSaved = progressSaved.event;
/** 阅读视图显示状态变化时通知同步调度。 */
const visibilityChanged = new vscode.EventEmitter<boolean>();
export const onVisibilityChanged = visibilityChanged.event;

/** 恢复阅读模式，并注册状态栏、注释阅读及进度事件的生命周期。 */
export function initializeReader(context: vscode.ExtensionContext) {
	// 注册集合会替换旧集合，避免先前版本留下的绝对路径进度继续参与 Settings Sync。
	context.globalState.setKeysForSync(['isShowReadChapter']);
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
async function syncBeforeOpen(book: Book, id: number) {
	if (closing) await closing;
	if (id !== requestId) return;
	await webView.flushProgress();
	if (id !== requestId) return;
	if (visible && currentChapter && currentChapter.book.fullPath !== book.fullPath) {
		// 捕获旧书，停掉其定时器并收尾；新书读取失败时仍保留旧阅读画面。
		visibilityChanged.fire(false);
		await vscode.commands.executeCommand('novel-look.syncProgressOnClose', currentChapter.book);
	}
	await book.getContent();
	if (id !== requestId || (visible && currentChapter?.book === book)) return;
	// sync 模块已依赖本模块的阅读状态和事件；经命令调用，避免双向静态导入。
	try { await vscode.commands.executeCommand('novel-look.syncBeforeOpen', book); } catch { /* 同步命令未注册时继续本地阅读 */ }
}

/** 先使用当前版本的进度。纯追加时，只允许恢复同一路径的旧位置。 */
function savedPosition(book: Book, hash: string) {
	const saved = getState<ReadingProgress>('readingProgress:' + book.fullPath) || getState<ReadingProgress>('lastOpenChapter');
	if (saved?.fullPath !== book.fullPath) return;
	return !saved.bookHash || saved.bookHash === hash || saved.bookHash === book.appendedFrom ? saved : undefined;
}

/** 所选书先同步，再恢复其自身记录；异步选章与章节打开共享请求号。 */
export async function openBook(book: Book, targetMode = mode, preparedRequest?: number) {
	const id = preparedRequest ?? beginReadingOpen();
	if (id !== requestId) return;
	try {
		await syncBeforeOpen(book, id);
		if (id !== requestId) return;
		const bookHash = await book.getContentHash();
		if (id !== requestId) return;
		const saved = savedPosition(book, bookHash);
		let chapter: Chapter | undefined;
		if (saved) {
			chapter = book.chapterList[saved.i];
			if (chapter?.label !== saved.title) { vscode.window.showInformationMessage('未找到对应的章节，请从目录重新选择'); return; }
		} else {
			if (visible && currentChapter?.book === book) {
				chapter = book.resolveChapter(currentChapter);
				if (!chapter) { vscode.window.showInformationMessage('TXT 已更新，请从目录重新选择章节'); return; }
			} else {
				chapter = book.chapterList.find(candidate => candidate.parseChapterTxt_WebView().length);
			}
		}
		if (!chapter) { vscode.window.showInformationMessage('本书没有可阅读正文'); return; }
		await openChapter(chapter, targetMode, undefined, id);
	} finally {
		// 打开失败仍保留旧画面时，恢复旧会话的自动同步。
		if (id === requestId && visible) visibilityChanged.fire(true);
	}
}

/** 打开章节前保存旧页面位置，再按当前模式展示并持久化新章节进度。 */
export async function openChapter(chapter: Chapter, targetMode = mode, start?: 'start' | 'end', preparedRequest?: number, endLines = 1) {
	const id = preparedRequest ?? ++requestId;
	try {
		if (!preparedRequest) await syncBeforeOpen(chapter.book, id);
		if (id !== requestId) return;
		const bookHash = await chapter.book.getContentHash();
		if (id !== requestId) return;
		const resolvedChapter = chapter.book.resolveChapter(chapter);
		if (!resolvedChapter) {
			void vscode.commands.executeCommand('novel-look.refreshCloudBooks');
			vscode.window.showInformationMessage('TXT 已更新，请从目录重新选择章节');
			return;
		}
		chapter = resolvedChapter;
		const list = chapter.parseChapterTxt_WebView();
		const saved = savedPosition(chapter.book, bookHash);
		const matches = saved?.version === 1 && saved.i === chapter.i && saved.title === chapter.label;
		let position = clampReadingPosition(list, matches ? saved : undefined);
		if (start === 'start') position = { lineOffset: 0, characterOffset: 0 };
		// 注释的章名与空行参与正常翻页，即使只有一个占位符也不会跳过正文。
		const readingList = targetMode === 'comment' ? [chapter.label, '', ...list] : list;
		if (targetMode === 'comment') position = {
			...position,
			lineOffset: position.lineOffset === 0 && position.characterOffset === 0 ? 0 : position.lineOffset + 2,
		};
		if (start === 'end') {
			if (targetMode === 'comment' && getNovelLookSetting<string>('reader.commentDisplay', 'editor') === 'preview') {
				position = { lineOffset: Math.max(0, readingList.length - endLines), characterOffset: 0 };
			} else {
				// 分段阅读回退到上一章时，以末尾片段为起点，按显示行数倒推。
				const size = targetMode === 'comment' ? getCommentMaxCharacters() : getStatusBarPageSize();
				const lineOffset = Math.max(0, readingList.length - 1);
				const chars = Array.from(readingList[lineOffset] || '');
				position = { lineOffset, characterOffset: chars.slice(0, Math.max(0, Math.floor((chars.length - 1) / size) * size)).join('').length };
				for (let i = 1; i < endLines; i++) {
					const previous = moveSegment(readingList, position, -1, size);
					if (!previous) break;
					position = previous;
				}
			}
		}
		const enteringMode = !visible || mode !== targetMode;
		currentChapter = chapter;
		commentIntroPosition = targetMode === 'comment' && position.lineOffset < 2 ? position : undefined;
		if (targetMode === 'comment') position = { lineOffset: Math.max(0, position.lineOffset - 2), characterOffset: commentIntroPosition ? 0 : position.characterOffset };
		currentPage = { title: chapter.label, list, position, sessionId: id };
		currentBookHash = bookHash;
		currentBookBytes = chapter.book.byteLength;
		mode = targetMode;
		visible = true;
		visibilityChanged.fire(true);
		setState('readerMode', mode);
		vscode.commands.executeCommand('setContext', 'novelLook.inlineReading', mode !== 'webview');
		vscode.commands.executeCommand('setContext', 'novelLook.readerMode', mode);
		if (enteringMode) inline.hideInlineReading();
		if (mode !== 'comment') await inline.closeCommentPreview();
		inline.renderReadingMode();
		void vscode.commands.executeCommand('novel-look.refreshCloudBooks');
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
		await inline.renderInlineReading();
		if (id === requestId && visible && enteringMode && mode === 'comment'
			&& getNovelLookSetting('reader.commentKeyboardFocus', 'controls') === 'controls') await inline.focusReadingKeys();
	} finally {
		// 打开失败仍保留旧画面时，恢复旧会话的自动同步。
		if (id === requestId && visible) visibilityChanged.fire(true);
	}
}

/** 将当前章节和行内位置写入扩展全局状态；位置未变时保留原更新时间。 */
async function persist() {
	if (!currentChapter || !currentPage || !currentBookHash) return;
	const chapter = currentChapter;
	const page = currentPage;
	const bookHash = currentBookHash;
	// 翻页续期；已回收时后台补读，不让当前章节的显示等待整本 TXT。
	void chapter.book.getContent().catch(() => {});
	const previous = getState<ReadingProgress>('readingProgress:' + chapter.book.fullPath)
		|| getState<ReadingProgress>('lastOpenChapter');
	const unchanged = previous?.fullPath === chapter.book.fullPath && (!previous.bookHash || previous.bookHash === bookHash)
		&& previous.i === chapter.i && previous.title === chapter.label && previous.lineOffset === page.position.lineOffset
		&& previous.characterOffset === page.position.characterOffset;
	const progress: ReadingProgress = {
		version: 1, title: chapter.label, i: chapter.i,
		bookName: chapter.book.label, fullPath: chapter.book.fullPath, bookHash, bookBytes: currentBookBytes,
		...page.position,
		updatedAt: unchanged ? previous?.updatedAt || 0 : Math.max(Date.now(), (previous?.updatedAt || 0) + 1),
		deviceId: unchanged ? previous?.deviceId : getState<string>('webdavDeviceId'),
	};
	pendingPositionSave = Promise.all([
		setState('lastOpenChapter', progress),
		setState('readingProgress:' + progress.fullPath, progress),
	]).then(() => undefined);
	await pendingPositionSave;
	if (!unchanged) progressSaved.fire();
}

/** 接收 Webview 的位置更新，只采纳当前可见章节会话的有效坐标。 */
export async function updateReadingPosition(sessionId: number, position: ReadingPosition) {
	if (!visible || mode !== 'webview' || !currentPage || currentPage.sessionId !== sessionId) return;
	if (!Number.isInteger(position?.lineOffset) || !Number.isInteger(position?.characterOffset)) return;
	const next = clampReadingPosition(currentPage.list, position);
	if (next.lineOffset === currentPage.position.lineOffset
		&& next.characterOffset === currentPage.position.characterOffset) { await pendingPositionSave; return; }
	currentPage.position = next;
	await persist();
}

/** 读取状态栏每次显示的字符数，并限制在支持的范围内。 */
export function getStatusBarPageSize() {
	const size = getNovelLookSetting('reader.maxCharacters', 45);
	return Number.isFinite(size) ? Math.max(10, Math.min(120, Math.floor(size))) : 45;
}

/** 原编辑器可单独设置分段长度；未设置或为 0 时沿用状态栏设置。 */
export function getCommentMaxCharacters() {
	const size = getNovelLookSetting('reader.commentMaxCharacters', 0);
	return Number.isInteger(size) && size > 0 ? size : getStatusBarPageSize();
}

/** 从共享阅读位置截取状态栏当前段落，保留 Unicode 字符完整性。 */
export function getStatusBarText() {
	if (!currentPage) return '';
	const { lineOffset, characterOffset } = currentPage.position;
	return Array.from((currentPage.list[lineOffset] || '').slice(characterOffset)).slice(0, getStatusBarPageSize()).join('');
}

/** 多行翻动默认跟随正文槽位数；设置正整数时使用用户指定的跨度。 */
export function getCommentScrollLines() {
	const lines = getNovelLookSetting('reader.commentScrollLines', 0);
	return Number.isInteger(lines) && lines > 0 ? lines : inline.commentPageSize;
}

/** 状态栏与原编辑器共用片段导航；返回原文 UTF-16 坐标，越过章节边界返回 undefined。 */
export function moveSegment(lines: string[], position: ReadingPosition, direction: number, size: number): ReadingPosition | undefined {
	let { lineOffset, characterOffset } = position;
	if (direction > 0) {
		characterOffset += Array.from((lines[lineOffset] || '').slice(characterOffset)).slice(0, size).join('').length;
		if (characterOffset >= (lines[lineOffset] || '').length) {
			lineOffset++;
			characterOffset = 0;
		}
		if (lineOffset >= lines.length) return;
	} else if (characterOffset > 0) {
		const before = Array.from(lines[lineOffset].slice(0, characterOffset));
		characterOffset = before.slice(0, Math.max(0, before.length - size)).join('').length;
	} else {
		if (lineOffset === 0) return;
		lineOffset--;
		const chars = Array.from(lines[lineOffset]);
		characterOffset = chars.slice(0, Math.max(0, Math.floor((chars.length - 1) / size) * size)).join('').length;
	}
	return { lineOffset, characterOffset };
}

/** 原编辑器和状态栏按片段移动，只读注释预览按原正文行移动，跨界时切章。 */
export async function moveLine(direction: number, screen = false) {
	if (!visible || !currentPage || mode === 'webview') return;
	if (screen && mode !== 'comment') return;
	const { list, position } = mode === 'comment' ? getCommentPage()! : currentPage;
	const step = screen ? getCommentScrollLines() : 1;
	if (mode === 'comment' && getNovelLookSetting<string>('reader.commentDisplay', 'editor') === 'preview') {
		// 单行与多行命令独立，显示的槽位数不随翻动跨度改变。
		const nextLine = position.lineOffset + (direction > 0 ? step : -step);
		if (nextLine >= list.length) return moveChapter(1);
		if (nextLine < 0) return moveChapter(-1, 'end', step);
		commentIntroPosition = nextLine < 2 ? { lineOffset: nextLine, characterOffset: 0 } : undefined;
		currentPage.position = { lineOffset: Math.max(0, nextLine - 2), characterOffset: 0 };
		await persist();
		await inline.renderInlineReading();
		return;
	}
	const size = mode === 'comment' ? getCommentMaxCharacters() : getStatusBarPageSize();
	let next = position;
	for (let i = 0; i < step; i++) {
		const moved = moveSegment(list, next, direction, size);
		if (!moved) return direction > 0 ? moveChapter(1) : moveChapter(-1, 'end', step);
		next = moved;
	}
	commentIntroPosition = mode === 'comment' && next.lineOffset < 2 ? next : undefined;
	currentPage.position = mode === 'comment'
		? { lineOffset: Math.max(0, next.lineOffset - 2), characterOffset: commentIntroPosition ? 0 : next.characterOffset } : next;
	await persist();
	await inline.renderInlineReading();
}

/** 切换到相邻章节；到达书籍边界时提示，向后翻章时标记旧章已读。 */
export async function moveChapter(direction: number, start: 'start' | 'end' = 'start', endLines = 1) {
	if (!currentChapter) return;
	const chapter = currentChapter;
	const book = chapter.book;
	const id = beginReadingOpen();
	try {
		await syncBeforeOpen(book, id);
		if (id !== requestId) return;
		const resolvedChapter = book.resolveChapter(chapter);
		if (!resolvedChapter) {
			void vscode.commands.executeCommand('novel-look.refreshCloudBooks');
			vscode.window.showInformationMessage('TXT 已更新，请从目录重新选择章节');
			return;
		}
		const target = book.chapterList[resolvedChapter.i + direction];
		if (!target || target.directoryIndex === 0) {
			vscode.window.showInformationMessage(direction > 0 ? '已经是最后一章' : '已经是第一章');
			return;
		}
		// 新版文件的已读记录只由实际打开了新版正文的阅读会话更新。
		if (direction > 0 && resolvedChapter === chapter) chapter.setThisRead();
		await openChapter(target, mode, start, id, endLines);
	} finally {
		if (id === requestId && visible) visibilityChanged.fire(true);
	}
}

/** 关闭阅读呈现、保存 Webview 最终位置，并等待最后一次静默同步。 */
export async function hideReader(options?: { focusEditor?: boolean }) {
	if (options?.focusEditor) await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
	if (closing) return closing;
	++requestId;
	if (!visible) return;
	closing = (async () => {
		++requestId;
		await webView.flushProgress();
		await pendingPositionSave;
		const book = currentChapter?.book;
		visible = false;
		inline.hideInlineReading();
		await inline.closeCommentPreview();
		inline.renderReadingMode();
		await webView.closeWebView();
		await vscode.commands.executeCommand('setContext', 'novelLook.inlineReading', false);
		visibilityChanged.fire(false);
		// 只有此入口发起最终同步；可见性事件仅管理定时器。
		try { await vscode.commands.executeCommand('novel-look.syncProgressOnClose', book); } catch { /* 命令可能尚未注册 */ }
	})();
	try { await closing; } finally { closing = undefined; }
}

/** 列出当前书的章节，选择后继续使用当前阅读模式。 */
export async function selectChapter() {
	if (!currentChapter) return;
	const chapter = currentChapter;
	await chapter.book.getContent();
	if (currentChapter !== chapter) return;
	const items = chapter.book.chapterList.map(chapter => ({ label: chapter.label, chapter }));
	const item = await vscode.window.showQuickPick(items, { placeHolder: '选择阅读章节' });
	if (item) await openChapter(item.chapter);
}
