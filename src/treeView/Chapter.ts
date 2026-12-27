import * as vscode from 'vscode';
import { Book } from './Book';

import { openChapter, ReaderMode } from '../reader';

/** 兼容书架对当前章节的引用；实际状态由共享阅读器维护。 */
export { currentChapter as curChapter } from '../reader';

export interface LastChapterData {
	title: string;
	i: number;
	bookName: string;

	fullPath: string;
}

export class ChapterGroup extends vscode.TreeItem {
	constructor(label: string, child: (ChapterGroup | Chapter)[]) {
		super(label);
		this.collapsibleState = 1; // 可展开,未展开
		if (label === '未读章节') {
			this.collapsibleState = 2;
		}
		this.child = child;
	}
	child: (ChapterGroup | Chapter)[] = [];

	async getChildren() {
		return this.child;
	}
}

/**
 * 章节
 */
export class Chapter extends vscode.TreeItem {
	label: string;
	title: string;
	/** 用于显示的目录顺序号，从 1 开始；0 表示无内容的虚拟头部，不是作者章号。 */
	directoryIndex = 0;
	/** 当前章节所属目录的条目数，空白头部不计入。 */
	directoryCount = 0;
	type = 'chapter' as const;
	/**
	 * 创建章节
	 * @param book 这个章节属于哪本书
	 * @param label 章节标题
	 * @param i 数组index
	 * @param txtIndex 在这本书的内容的开始下标
	 * @param size 长度
	 * @param isRead 是否已读
	 */
	constructor(
		public book: Book,
		label: string,
		public i: number,
		public txtIndex: number,
		public size: number,
		public isRead = false
	) {
		super(label.trim());
		this.label = label.trim();
		this.tooltip = `${this.label}---共${size}字`;
		this.collapsibleState = 0; // 不可折叠
		this.contextValue = 'novelLookChapter';
		// 4个自己用的
		this.title = label;
		this.i = i;
		// this.txtIndex = txtIndex;
		this.size = size;
		this.book = book;
		this.command = { title: '', command: 'novel-look.showChapter', arguments: [this] }; // 执行命令
		this.isRead = isRead;
	}

	/** 把章节交给共享阅读器，使用指定模式展示并记录进度。 */
	async openThis(mode?: ReaderMode) {
		await openChapter(this, mode);
	}

	/**
	 * 处理章节的内容,对于webView,不需要太多处理,给他数组就行,剩下的用css解决
	 */
	parseChapterTxt_WebView() {
		const text = this.book.txt.substring(this.txtIndex + this.title.length, this.txtIndex + this.size);
		let arr = text.split('\n');
		let res: string[] = [];
		arr.forEach(function (item) {
			item = item.trim();
			if (item && item.length) {
				res.push(item);
			}
		});
		return res;
	}
	/**
	 * 设置当前章节为已读章节
	 */
	setThisRead() {
		this.book.setReadChapter(this.i);
	}


	// 放着就行
	async getChildren() {
		return [];
	}
}
