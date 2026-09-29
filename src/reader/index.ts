import * as vscode from 'vscode';
import type { Chapter, LastChapterData } from '../treeView/Chapter';
import { getState, setState } from '../util/util';
import * as webView from '../webView';
import * as inline from './inline';
import { get } from '../config';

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

/** 阅读入口在选择章节前先拉取云端进度，失败时提示重试并继续本地阅读。 */
export async function syncBeforeOpen() {
	if (visible) return;
	// sync 模块已依赖本模块的阅读状态和事件；经命令调用，避免双向静态导入。
	try { await vscode.commands.executeCommand('novel-look.syncBeforeOpen'); } catch { /* 同步命令未注册时继续本地阅读 */ }
}
export let currentChapter: Chapter | undefined;
/** 当前章节的排版内容和阅读位置，供三种阅读模式共享。 */
export let currentPage: ReaderPage | undefined;
/** 当前阅读呈现模式，决定使用 Webview、状态栏还是注释。 */
export let mode: ReaderMode = 'webview';
/** 阅读视图是否对用户可见，自动同步据此启停。 */
export let visible = false;
