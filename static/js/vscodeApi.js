/* eslint-env browser */

import { dispatchCustomEvent, el } from './dom.js';
import { getVisiblePosition, setPosition } from './position.js';

/** VS Code Webview API 桥接对象，用于读写状态并向扩展端发消息。 */
// eslint-disable-next-line no-undef
const vscode = acquireVsCodeApi();

/**
 * Webview 自身的临时状态；阅读进度的权威持久化由扩展端负责。
 * @type {WebviewCache}
 */
export let cache = {
	setting: {},
	showChapter: {},

	// screenDirection: 1,
	// theme: {},
};
// 方便调试
/** 暴露给调试控制台的当前 Webview 缓存对象。 */
window.cache = cache;

/** 读取 VS Code 为当前 Webview 保存的状态。 */
export function getState() {
	return vscode.getState();
}


/**
 * 设置缓存 ,本来的vscode.setState是简单的对象.我自己封装一下成键值对
 * 既然官方说了高性能,那么这样损耗应该不大(性价比高)
 * <T extends keyof AAA>(key:T, value:AAA[T])
 * @param {keyof WebviewCache} key 键
 * @param {Object} value  值
 */
export function setCache(key, value) {
	cache[key] = value;
	vscode.setState(cache);
}

/** 正在设置阅读位置时为 true，避免设置过程触发保存。 */
let settingPosition = false;
/** 当前排队的位置设置动画帧，用于章节切换时取消过期设置。 */
let positionFrame = 0;
/** 折行或章末可能无法把目标字符置顶，记录定位后的实际滚动位置。 */
let restoredScrollTop;

/** 计算并保存视口内第一个可见正文位置，然后通知扩展端。 */
export function savePosition() {
	if (settingPosition || !cache.showChapter?.sessionId || !el?.content) return;
	if (document.hidden || !el.main.clientWidth || !el.main.clientHeight) return;
	if (el.main.scrollTop === restoredScrollTop) return;
	restoredScrollTop = undefined;
	const position = getVisiblePosition(el.main, el.content, cache.setting.screenDirection);
	const previous = cache.readPosition;
	if (previous?.lineOffset === position.lineOffset && previous?.characterOffset === position.characterOffset) return;
	setCache('readPosition', position);
	postMsg('savePosition', { sessionId: cache.showChapter.sessionId, position });
}

/** 等待正文完成布局后，按行索引和行内字符偏移设置位置。 */
export function setReadingPosition(position) {
	settingPosition = true;
	cancelAnimationFrame(positionFrame);
	setCache('readPosition', position);
	positionFrame = requestAnimationFrame(() => {
		setPosition(el.main, el.content, position, cache.setting.screenDirection);
		restoredScrollTop = el.main.scrollTop;
		positionFrame = requestAnimationFrame(() => {
			settingPosition = false;
		});
	});
}

/** 重新应用缓存中的阅读位置，供缩放、旋转等布局变化后调用。 */
export function preserveReadingPosition() {
	if (cache.readPosition) setReadingPosition(cache.readPosition);
}

/** 切换模式或关闭页面前，保存第一个可见位置并回传给扩展端。 */
export function flushPosition(id) {
	savePosition();
	if (cache.readPosition && cache.showChapter?.sessionId) {
		postMsg('flushed', { id, sessionId: cache.showChapter.sessionId, position: cache.readPosition });
	}
}

/** 向扩展端发送 Webview 消息。 */
export function postMsg(type, data) {
	console.log('子页面-postMsg', type, data);
	vscode.postMessage({ type, data });
}

/**
 * 切换章节必须走的方法
 * @param {'next' | 'prev'} type
 */
export const chapterToggle = type => {
	postMsg('chapterToggle', type);
	// 旧章节缓存留给 flush；新位置由新章节的 showChapter 消息设置。
	// 清空选择
	document.getSelection()?.empty();
	dispatchCustomEvent('chapterToggle', { toggleType: type });
};
/** 下一章 */
export const nextChapter = () => void chapterToggle('next');
/** 上一章 */
export const prevChapter = () => void chapterToggle('prev');
