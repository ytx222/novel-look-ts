import { getFileName } from '../file/fileUtil';
import decode from '../file/encoding';
import { splitBookChapters } from '../split';
import { getExtensionUri, getState, getStateDefault, setState } from '../util/util';
import * as vscode from 'vscode';
import { Chapter, ChapterGroup } from './Chapter';
import { lastChapter } from './TreeViewProvider';
import { createHash } from 'crypto';
import { clearTimeout } from 'timers';
import type { ReadingProgress } from '../reader';
import { getProgressKey } from '../sync/progress';
/**
 * 书
 */
export class Book extends vscode.TreeItem {
	label: string;
	fullPath: string;
	txt: string;
	// 所有章节列表
	chapterList: Chapter[] = [];
	/**未读章节 可能不会初始化 */
	unreadList: Chapter[] = [];
	/** 已读章节 可能不会初始化 */
	haveReadList: Chapter[] = [];
	// TODO:类型
	readList: number[] = [];
	timer?: NodeJS.Timeout;
	type = 'book' as const;
	source = 'local' as const;
	/** 已读状态与进度使用同一书籍身份，不受分类路径或同名书影响。 */
	private readKey?: string;
	/** 复用最近一次读到的字节哈希，补读正文时重新校验。 */
	private contentHash?: Promise<string>;
	/** 跟随当前解码版本，不保留原始字节。 */
	byteLength?: number;
	/** 仅本地续读使用，云端和已读分组仍以完整文件哈希为准。 */
	appendedFrom?: string;
	/** 翻页补读和切章共用一次读取，避免重复解码整本书。 */
	private contentLoading?: Promise<void>;
	/**
	 * 创建一本书
	 * @param  label 名称
	 * @param  fullPath 这本书的路径
	 */
	constructor(uri: vscode.Uri) {
		super(getFileName(uri));
		this.label = getFileName(uri);
		this.contextValue = 'novelLookLocalBook';
		this.tooltip = `${this.label}`;
		this.collapsibleState = 1; // 可展开,未展开
		// this.description = this.version;
		// console.log({ lastChapter, p: uri.fsPath, });
		if (lastChapter?.fullPath === uri.fsPath) {
			this.iconPath = vscode.Uri.joinPath(getExtensionUri(), 'img/book_read.png');
		} else {
			this.iconPath = vscode.Uri.joinPath(getExtensionUri(), 'img/book.png');
		}
		// 自己用的
		this.fullPath = uri.fsPath;
		this.txt = ''; //文件内容,暂时留空

		// 已读章节
		// console.warn(this.label);
		// console.warn(this.readList);
	}

	/** 按需计算并复用 TXT 原始字节哈希；并发请求共享首次读取，失败时允许重试。 */
	getContentHash(): Promise<string> {
		if (this.contentHash) return this.contentHash;
		if (this.contentLoading) return this.contentLoading.then(() => this.getContentHash());
		const hash = Promise.resolve(vscode.workspace.fs.readFile(vscode.Uri.file(this.fullPath)))
			.then(data => createHash('sha256').update(data).digest('hex'))
			.catch(error => {
				if (this.contentHash === hash) this.contentHash = undefined;
				throw error;
			});
		this.contentHash = hash;
		return hash;
	}

	async getChildren() {
		return await this.getChapterList();
	}

	async getChapterList() {
		await this.getContent();
		if (this.readKey) this.readList = getStateDefault<number[]>(this.readKey, []);
		for (const chapter of this.chapterList) chapter.isRead = !!this.readList[chapter.i];
		// console.timeEnd('获取章节内容时间');

		// 如果需要隐藏已读章节
		// console.warn('是否隐藏已读章节', !getStateDefault('isShowReadChapter', false));
		if (!getStateDefault('isShowReadChapter', false)) {
			// 多筛选一遍,并不怎么消耗性能,但是可以提高可维护性
			this.unreadList = this.chapterList.filter(e => !e.isRead);
			this.haveReadList = this.chapterList.filter(e => e.isRead);
			return [
				new ChapterGroup('已读章节', this.haveReadList),
				new ChapterGroup('未读章节', this.unreadList),
			]
		}
		// 如果要进一步做每多少章分组会有一个问题,其实我不知道这是第多少章..
		return this.chapterList;
	}

	/** 文本换版后只按唯一章名定位，避免把旧目录下标用于新正文。 */
	resolveChapter(chapter: Chapter): Chapter | undefined {
		if (this.chapterList[chapter.i] === chapter) return chapter;
		const matches = this.chapterList.filter(candidate => candidate.label === chapter.label);
		return matches.length === 1 ? matches[0] : undefined;
	}

	//
	/**
	 * 获取这本书的内容,为了节省内存,设置计时器在多少时间后删除文本(自动回收)
	 * 重复调用这个方法可以重置这个时间
	 */
	getContent(): Promise<void> {
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => this.clearTxt(), 1000 * 60 * 10);
		if (this.txt) return Promise.resolve();
		if (this.contentLoading) return this.contentLoading;
		const uri = vscode.Uri.file(this.fullPath);
		const loading: Promise<void> = Promise.resolve(vscode.workspace.fs.readFile(uri)).then(async bytes => {
			const hash = createHash('sha256').update(bytes).digest('hex');
			const txt = await decode(bytes);
			// 刷新书架可能发生在读取或解码期间。旧请求不能把过期目录写回缓存。
			if (this.contentLoading !== loading) return this.getContent();
			const readKey = 'bookRead:' + getProgressKey(getFileName(uri, true), hash);
			if (this.readKey !== readKey) {
				const entries = splitBookChapters(txt);
				const hasPreface = txt.slice(0, entries[0].txtIndex + entries[0].size).trim().length > 0;
				const directoryCount = entries.length - (hasPreface ? 0 : 1);
				const readList = getStateDefault<number[]>(readKey, []);
				this.chapterList = entries.map((entry, index) => {
					const chapter = new Chapter(this, entry.s, entry.i, entry.txtIndex, entry.size, !!readList[entry.i]);
					chapter.directoryIndex = index + (hasPreface ? 1 : 0);
					chapter.directoryCount = directoryCount;
					return chapter;
				});
				this.readKey = readKey;
				this.readList = readList;
			}
			const saved = getState<ReadingProgress>('readingProgress:' + this.fullPath);
			const size = saved?.bookBytes;
			this.appendedFrom = undefined;
			if (saved?.bookHash && saved.bookHash !== hash && size && Number.isSafeInteger(size) && size > 0 && size < bytes.byteLength) {
				// 只有旧 TXT 的每个字节都还在原位，才允许沿用追加章节前的位置。
				const prefix = createHash('sha256').update(bytes.subarray(0, size)).digest('hex');
				if (prefix === saved.bookHash) this.appendedFrom = prefix;
			}
			this.byteLength = bytes.byteLength;
			this.txt = txt;
			this.contentHash = Promise.resolve(hash);
		}).catch(error => {
			console.error(error);
			vscode.window.showInformationMessage('获取书内容失败,错误信息已打印到控制台');
			// 让阅读入口终止本次打开，保留已保存的阅读进度。
			throw error;
		}).finally(() => { if (this.contentLoading === loading) this.contentLoading = undefined; });
		this.contentLoading = loading;
		return loading;
	}

	/**
	 * 设置某个章节为已读章节
	 * @param  i 章节下标
	 */
	setReadChapter(i: number) {
		this.readList[i] = 1; //数据转化为json,所以1应该比true更合适
		if (this.readKey) void setState(this.readKey, this.readList);
		// console.warn(this.readList);
		// TODO:
		// 已读属于本机书籍身份；绝对路径进度不交给 Settings Sync。
	}

	async clearReadChapter() {
		if (!this.readKey) await this.getChapterList();
		this.readList = [];
		if (this.readKey) await setState(this.readKey, []);
	}

	clearTxt() {
		console.log('清除txt', this.label);
		this.txt = '';
		this.contentLoading = undefined;
	}
}
