import * as vscode from "vscode";
import * as file from "../file/file";
import { splitBookChapters } from "../split";
import { FileTreeItem, getFileName } from "../file/fileUtil";
import {
	getState,
	setState,
	setSync,
	getExtensionUri,
	getStateDefault,
} from "../util/util";
import { Book } from "./Book";
import { Chapter, ChapterGroup, LastChapterData } from "./Chapter";
import { BookDir } from "./BookDir";
import * as reader from "../reader";
import { CloudBook } from './CloudBook';
import { cloudDownloadDirectory } from '../sync/library';
import { showCommentExample, focusReadingKeys, configureReading, showReadingActions } from '../reader/inline';

/**
 * 子节点类型
 */
type TreeItem = BookDir | Book | Chapter | ChapterGroup | CloudBook | vscode.TreeItem;

/** 最近一次打开的章节，用于书架排序和快捷键恢复。 */
export let lastChapter: LastChapterData;

/** 构造书架树，并把嵌套目录中的书一并登记到路径索引。 */
export const parseTree = (arr: FileTreeItem[], map?: Map<string, Book>) => {
	let res = arr.map((item) => {
		if (item.type === vscode.FileType.Directory) {
			// 递归收集子目录内的书,保证 bookMap 包含所有层级的书
			// (否则最近阅读的书如果在子目录内, openWebView 时会找不到)
			map && parseTree(item.child || [], map);
			return new BookDir(item, map);
		}
		// 如果是
		const book = map?.get(item.item.fsPath) || new Book(item.item);
		map?.set(item.item.fsPath, book);
		return book;
	});
	// BookDir排序在最前面,剩余的按照默认排序
	res.sort((a, b) => {
		if (a.type === "dir" && b.type !== "dir") {
			return -1;
		}
		if (
			a instanceof Book &&
			a.fullPath === lastChapter?.fullPath &&
			b.type !== "dir"
		) {
			return -1;
		}

		return a.label! > b.label! ? 1 : -1;
	});

	return res;
};

/**
 * 书架,数据提供者
 */
export class Bookrack implements vscode.TreeDataProvider<TreeItem> {
	/**
	 * 初始化书架
	 * @param arr 书的地址列表
	 */
	constructor(arr: FileTreeItem[]) {
		this.rebuildBookTree(arr);
	}

	/** 重新建立书架树及完整路径索引，供最近阅读章节直接定位。 */
	rebuildBookTree(arr: FileTreeItem[]) {
		// 初始化之前阅读的书
		lastChapter = getState<LastChapterData>("lastOpenChapter")!;
		// 初始化数据
		this.bookMap = new Map<string, Book>();
		this.child = parseTree(arr, this.bookMap);
	}

	/**
	 * 刷新需要的
	 */
	private _onDidChangeTreeData: vscode.EventEmitter<TreeItem | null> =
		new vscode.EventEmitter<TreeItem | null>();
	readonly onDidChangeTreeData: vscode.Event<TreeItem | null> =
		this._onDidChangeTreeData.event;
	// TODO: 以后使用hash?,这样可以在文件重命名后仍然保留
	// 但是过渡的为用户(我自己?)的修改行为买单十分有意义
	/**
	 * 书架列表
	 * 存储所有书的指针,使用书的完整地址作为key
	 */
	bookMap: Map<string, Book> = new Map();
	child: (Book | BookDir)[] = [];
	/**
	 * 根据书的地址列表,取出对应的信息,格式化
	 * @param arr
	 * @returns
	 */

	/**
	 *
	 */
	refresh(arr: FileTreeItem[]): void {
		this.rebuildBookTree(arr);
		//FIXME: 这里目前使用了最简单的方法,即完全重新初始化,这样毕竟干净,但是更消耗性能,
		// let arr = uris.map(e => e.fsPath);
		// // console.warn('执行刷新', arr);
		// // 对比差异,目录顺序是固定的,所以返回的也应该是固定的
		// if (this.list.length) {
		// 	for (var i = 0; i < this.list.length; i++) {
		// 		if (this.list[i].fullPath === arr[i]) {
		// 			// 相等的,也执行一些刷新逻辑,比如清除txt,重新读取文件
		// 			this.list[i].txt = '';
		// 		} else {
		// 			//如果不相等,首先判断是否是被删除了
		// 			if (arr.includes(this.list[i].fullPath)) {
		// 				//新增
		// 				this.list.splice(i, 0, new Book(uris[i]));
		// 			} else {
		// 				//被删除了
		// 				this.list.splice(i--, 1);
		// 			}
		// 		}
		// 	}
		// } else {
		// 	console.warn('没有书,则直接使用新数据,不差量更新');
		// 	console.warn(arr);
		// 	this.list = this.parseTree(uris);
		// }
		// console.warn('新list', this.list);
		// 通知更新
		this._onDidChangeTreeData.fire(null);
	}

	/**
	 * 实现这个来返回在视图中显示的元素的UI表示形式(TreeItem)。
	 * @param  element
	 * @return 其实只会是book
	 */
	/** 状态和模式变化只刷新节点展示，不重建 Book 的哈希缓存。 */
	refreshNodes() { this._onDidChangeTreeData.fire(null); }

	getTreeItem(element: TreeItem): TreeItem {
		if (element instanceof Book) {
			const current = reader.currentChapter?.book.fullPath === element.fullPath;
			element.description = current ? reader.readerModeLabel() + (reader.visible ? '' : ' · hidden') : '';
		}
		return element;
	}

	/**
	 * 实现这个以返回给定元素或根的子元素(如果没有传递元素)。
	 * @param  element 应该是一个书对象
	 * @return 字类型(章节)数组
	 */
	//
	async getChildren(element: TreeItem): Promise<TreeItem[]> {
		// 返回根元素的子元素(书)
		if (!element) {
			const cloudUri = vscode.Uri.joinPath(file.getBookStorageUri(), cloudDownloadDirectory);
			const children = [...this.child];
			if (!children.some(item => item.fullPath === cloudUri.fsPath)) children.push(new BookDir({ item: cloudUri, type: vscode.FileType.Directory, child: [] }, this.bookMap));
			return [...children, new CloudBook('', 'dir')];
		}
		// 返回某个元素的子元素,在这里必定的书的子元素,章节
		if (!(element instanceof Book || element instanceof BookDir || element instanceof Chapter || element instanceof ChapterGroup || element instanceof CloudBook)) return [];
		let t = await element.getChildren();
		return Promise.resolve(t);

		// return Promise.resolve([]);
	}
}

/** 点击书架章节时先拉取云端进度，再打开选中的章节。 */
async function showChapter(e: TreeItem | null | undefined): Promise<void> {
	//是对章执行的命令
	if (e && e instanceof Chapter) {
		// console.log("showChapter---执行");
		// 打开章节
		await openReader(reader.mode, e);
	} else if (e && e instanceof Book) {
		// 对书执行
		await openBook(e);
	} else {
		vscode.window.showInformationMessage(
			"未提供正确的参数,请点击某一章节打开"
		);
	}
}
/** 交给共享阅读器切换到下一章。 */
export async function nextChapter() {
	console.warn("nextChapter=========");
	// 对一个章节进行下一章命令时,会记录当前章节已读
	await reader.moveChapter(1);
}
/** 交给共享阅读器切换到上一章。 */
export async function prevChapter() {
	console.warn("prevChapter=========");
	await reader.moveChapter(-1);
}
/** 兼容原有关闭命令，同时执行阅读器的进度保存和收尾同步。 */
async function closeWebView() {
	await reader.hideReader();
}
/** 打开指定阅读模式；先同步进度，再按最近记录恢复章节。 */
async function openReader(mode: reader.ReaderMode, item?: TreeItem) {
	if (item instanceof Chapter) return vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Window, title: `正在打开 ${item.label}` }, () => reader.openChapter(item, mode));
	if (item instanceof Book) return openBook(item, mode);
	const local = getState<LastChapterData>('lastOpenChapter');
	const book = bookrack.bookMap.get(local?.fullPath || '');
	if (book) return openBook(book, mode);
	vscode.window.showInformationMessage('您最近没有打开章节，请从书架选择书籍继续阅读');
}

/** 所选书优先恢复自己的进度，无记录时直接打开首个非空章节。 */
async function openBook(item?: Book, targetMode = reader.mode, preparedRequest?: number) {
	// 刷新后使用新的 Book，避免继续引用旧文本和旧哈希。
	const book = bookrack.bookMap.get(item?.fullPath || getState<LastChapterData>('lastOpenChapter')?.fullPath || '');
	if (!book) { vscode.window.showInformationMessage(item ? '书籍已不在书架中，请刷新后重新选择' : '您最近没有打开章节，请从书架选择书籍继续阅读'); return; }
	try {
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `正在打开《${book.label}》` }, () => reader.openBook(book, targetMode, preparedRequest));
	} catch (error) { vscode.window.showErrorMessage(`打开书籍失败：${(error as Error).message}`); }
}

/** 在当前书/章节或最近阅读上选择模式，明确展示已使用的模式。 */
async function chooseReaderMode(item?: TreeItem) {
	const modes: { label: string; value: reader.ReaderMode; description: string }[] = [
		{ label: 'read', value: 'webview', description: 'Full view' },
		{ label: 'bar read', value: 'statusBar', description: 'Status bar' },
		{ label: 'comment read', value: 'comment', description: 'Editor or preview' },
	];
	const selected = await vscode.window.showQuickPick(modes.map(mode => ({ ...mode, description: mode.value === reader.mode ? 'Current · ' + mode.description : mode.description })), { placeHolder: 'Read mode' });
	if (selected) await openReader(selected.value, item);
}

/** 用户明确点击云端书后，下载缺失副本并继续阅读；已有副本直接打开。 */
async function downloadAndRead(item: CloudBook) {
	if (!(item instanceof CloudBook) || item.type !== 'book') return;
	const request = reader.beginReadingOpen();
	const uri = vscode.Uri.joinPath(file.getBookStorageUri(), cloudDownloadDirectory, item.relativePath);
	try { await vscode.workspace.fs.stat(uri); }
	catch (error) {
		if ((error as vscode.FileSystemError).code !== 'FileNotFound') throw error;
		await vscode.commands.executeCommand('novel-look.downloadBookItem', item);
		try { await vscode.workspace.fs.stat(uri); } catch { return; }
	}
	await refreshFile(true);
	const book = bookrack.bookMap.get(uri.fsPath);
	if (book) await openBook(book, reader.mode, request);
}

/** 刷新远程树只发出重绘通知，下次展开时才列举网络目录。 */
function refreshCloudBooks() { bookrack.refreshNodes(); }

/** 在 Webview 中继续阅读。 */
async function openWebView(item?: TreeItem) {
	await openReader('webview', item);
}
/** 在状态栏中继续阅读。 */
async function openStatusBar(item?: TreeItem) {
	await openReader('statusBar', item);
}
/** 在编辑器注释占位符中继续阅读。 */
async function openComment(item?: TreeItem) {
	await openReader('comment', item);
}
/** 根据当前可见状态关闭或恢复上次使用的阅读模式。 */
async function toggleReader() {
	if (reader.visible) await reader.hideReader();
	else await openReader(reader.mode);
}

/*
	对于treeView的
*/

/** VS Code 书架视图实例，创建后复用。 */
let treeView: vscode.TreeView<TreeItem>;
/** 书架数据提供者，维护书籍树和刷新操作。 */
let bookrack: Bookrack;

/** 初始化书架视图一次，后续刷新复用同一个提供者。 */
export async function createTreeView() {
	if (treeView) return;
	let fileList = await file.getBookList();
	console.log("createTreeView 执行", fileList);
	// vscode.window.registerTreeDataProvider("novelLookTreeView", new Bookrack(t));
	bookrack = new Bookrack(fileList);
	treeView = vscode.window.createTreeView<TreeItem>("novelLookTreeView", {
		treeDataProvider: bookrack,
	});
}
/** 重新扫描书籍并刷新树视图；自动同步时可关闭完成提示。 */
async function refreshFile(isNotMsg = false) {
	// console.log("执行刷新");
	let list = await file.getBookList();
	bookrack.refresh(list);
	// 书架已重建，正在阅读的章节仍引用旧 Book。保留当前页面，下次切章时读取新目录。
	reader.currentChapter?.book.clearTxt();
	if (!isNotMsg) {
		vscode.window.showInformationMessage("刷新完成");
	}
	return list;
}

async function showReadChapter() {
	setState("isShowReadChapter", true);
	await refreshFile();
}
async function hideReadChapter() {
	setState("isShowReadChapter", false);
	await refreshFile();
}
async function clearReadChapter(e: vscode.TreeItem): Promise<void> {
	//是对章执行的命令
	console.log("clearReadChapter---执行");
	if (e && e instanceof Chapter) {
		vscode.window.showInformationMessage("无法对章节进行此操作");
	} else if (e && e instanceof Book) {
		// 对书执行
		// e.collapsibleState = 2;
		await e.clearReadChapter();
		await refreshFile();
	}
}

/** 注册到 VS Code 的书架、阅读模式和章节导航命令。 */
export const treeViewCommands = {
	// 树节点命令还会传入选中节点数组；只接受书节点，不能把额外参数当成阅读模式。
	openBook: (item?: Book) => openBook(item),
	chooseReaderMode, downloadAndRead, refreshCloudBooks, showCommentExample, focusReadingKeys, configureReading, showReadingActions,
	goToReadingLine: () => import('../webView').then(view => view.goToReadingLine()),
	nextScreen: () => reader.moveLine(1, true),
	prevScreen: () => reader.moveLine(-1, true),
	showChapter,
	nextChapter,
	prevChapter,
	closeWebView,
	openWebView,
	openStatusBar,
	openComment,
	toggleReader,
	hideReader: reader.hideReader,
	nextLine: () => reader.moveLine(1),
	prevLine: () => reader.moveLine(-1),
	selectReadingChapter: reader.selectChapter,
	refreshFile, // 刷新treeView显示
	showReadChapter,
	hideReadChapter,
	clearReadChapter,
};
