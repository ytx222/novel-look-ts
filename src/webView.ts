import * as vscode from "vscode";
import { clearTimeout } from "timers";
import * as file from "./file/file";

import * as config from "./config";
import {
	getExtensionUri,
	sleep,
	formatTime,
} from "./util/util";
import { treeViewCommands } from "./treeView/TreeViewProvider";
import { getTargetStaticDir } from "./file/file";
import { ReaderPage, ReadingPosition, updateReadingPosition, mode, hideReader, currentPage, visible } from "./reader";

/** 面板尚未 ready 时暂存的最后一个阅读页面，ready 后由 initWebView 展示。 */
let latestPage: ReaderPage | undefined;
/** Webview 已完成初始化并能接收消息。 */
let pageReady = false;
/** flush 请求序号，用来匹配 Webview 返回的进度消息。 */
let flushId = 0;
/** 等待 Webview 返回 flush 结果的请求，超时、返回或面板关闭时完成。 */
const pendingFlushes = new Map<number, () => void>();
/** 当前扩展上下文，用于资源路径和订阅 Webview 事件。 */
let content: vscode.ExtensionContext;

/** 当前阅读 Webview 面板；面板关闭后恢复为 null。 */
let panel: vscode.WebviewPanel | null = null;

// TODO: 暂时放这里
/** 是否已由阅读器切换到 Zen Mode。 */
let isZenMode = false;

/** 当前章节标题，用于更新面板标题。 */
let curChapterTitle = "";
/** Zen Mode 下的标题更新定时器。 */
let titleTimer: NodeJS.Timeout;

function updateTitle() {
	// // console.log('updateTitle', isZenMode, !!panel);
	// if (!panel) return;
	// if (isZenMode) {
	// 	panel.title = `${formatTime()} ${curChapterTitle}`;
	// 	return;
	// }
	// if (panel?.title !== '阅读') {
	// 	panel!.title = '阅读';
	// }
	clearInterval(titleTimer);
}

/** 展示章节；面板尚未 ready 时只保存最新快照，待页面初始化后发送。 */
export async function showChapter(data: ReaderPage) {
	latestPage = data;
	if (!panel) {
		await createWebView();
		return;
	}
	if (!panel.visible) panel.reveal();
	if (pageReady) await postMsg('showChapter', data);
}

/** 当前章节内按正文行号跳转；弹窗期间换章或隐藏后，旧输入不能覆盖新会话。 */
export async function goToReadingLine() {
	if (!visible || mode !== 'webview' || !currentPage || !panel || !pageReady) return;
	const page = currentPage;
	const line = await vscode.window.showInputBox({
		title: 'Read: Go to line',
		prompt: `正文行号（1–${page.list.length}）`,
		value: String(page.position.lineOffset + 1),
		validateInput: value => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= page.list.length ? undefined : `请输入 1–${page.list.length} 的整数`,
	});
	if (line === undefined || !/^\d+$/.test(line) || Number(line) < 1 || Number(line) > page.list.length) return;
	if (!visible || mode !== 'webview' || currentPage?.sessionId !== page.sessionId || !panel || !pageReady) return;
	const position = { lineOffset: Number(line) - 1, characterOffset: 0 };
	await updateReadingPosition(page.sessionId, position);
	if (visible && mode === 'webview' && currentPage?.sessionId === page.sessionId) await postMsg('goToLine', { sessionId: page.sessionId, position });
}

/** 切章、切模式或关闭前，请存活的页面上报最终位置；最多等待 250 毫秒。 */
export async function flushProgress() {
	if (!panel || !pageReady) return;
	const id = ++flushId;
	await new Promise<void>(resolve => {
		const timer = setTimeout(() => {
			pendingFlushes.delete(id);
			resolve();
		}, 250);
		pendingFlushes.set(id, () => {
			clearTimeout(timer);
			pendingFlushes.delete(id);
			resolve();
		});
		void postMsg('flushProgress', id);
	});
}

/** 创建阅读面板并注册消息、关闭事件；页面 ready 后再发送待展示章节。 */
export async function createWebView() {
	const { getExtensionContext } = await import("./index");
	content = getExtensionContext();
	// 存储panel相关文件的目录
	let uri = vscode.Uri.joinPath(
		content.globalStorageUri,
		getTargetStaticDir()
	);

	panel = vscode.window.createWebviewPanel(
		"novel", // 标识webview的类型。在内部使用
		"read", // 标题
		vscode.ViewColumn.Active, // 编辑器列以显示新的webview面板。
		{
			// enableCommandUris: true,
			// // 可以加载资源的路径
			// // localResourceRoots: [vscode.Uri.file(url),uri],
			localResourceRoots: [uri],
			// // 启用javascript
			enableScripts: true,
			// // 查找
			enableFindWidget: true,
			// 关闭时保留上下文,我这个当然不需要
			// retainContextWhenHidden: true,
		}
	);
	pageReady = false;
	let webview = panel.webview;
	panel.iconPath = vscode.Uri.joinPath(getExtensionUri(), "/img/fish2.png");

	// 关闭事件
	panel.onDidDispose(onDidDispose, null, content.subscriptions);
	// 消息事件
	webview.onDidReceiveMessage(onMessage, null, content.subscriptions);
	try { webview.html = await getWebviewContent(uri); }
	catch (error) {
		// 资源读取或复制失败时销毁空面板，让打开入口显示明确的失败消息。
		panel.dispose();
		throw error;
	}
	// 初始化完成后,设置style
	// initWebView();
	// 此方法结束后会继续执行showChapter
	webview.cspSource;
}
/** 页面 ready 后发送阅读设置和最后一个待展示章节。 */
async function initWebView() {
	const readSetting = config.getNovelLookSetting('readSetting', {});
	const theme = config.getNovelLookSetting('theme', { use: 0, custom: [] as Record<string, string | number>[] });
	await postMsg('setting', { ...readSetting, theme });
	if (latestPage) await postMsg('showChapter', latestPage);
}

/**
 * 获取panel的内容
 * @return {Promise<String>}
 */
async function getWebviewContent(uri: vscode.Uri) {
	let s = "";
	// 读取文件,显示
	s = await file.getWebViewHtml();
	// 替换某些特定的值(路径)
	s = s.replace(/(#csp)/g, (_m, _$1, $2) => {
		return panel!.webview.cspSource;
	});
	// @ts-ignore
	s = s.replace(/(@)(.+?)/g, (_m, _$1, $2) => {
		// console.warn(panel!.webview.cspSource);
		return panel!.webview.asWebviewUri(vscode.Uri.joinPath(uri, $2));
	});
	return s;
}

/**
 * 发送消息
 * @param {String} type 操作类型
 * @param {Object} data  数据
 */
async function postMsg(type: string, data: any) {
	//console.log('postMsg---', type, data);
	// 当钩子用了
	if (type === "showChapter") curChapterTitle = data.title;
	try {
		//FIXME: 删除这里的await 或者限制最长50ms? ""
		// FIXME: message id?
		await Promise.race([
			// 发送消息
			panel!.webview.postMessage({ type, data }),
			// 最多等待10ms
			sleep(5),
		]);
		// vscode.window
	} catch (error) {
		console.log(1111);
		console.error(error);
	}
}
/** 面板被用户关闭时结束挂起的 flush，并收起 Webview 阅读模式。 */
async function onDidDispose() {
	// 执行这个的时候webView已经不可用
	panel = null;
	pageReady = false;
	for (const resolve of pendingFlushes.values()) resolve();
	if (mode === 'webview') await hideReader();
	console.log("已关闭panel");
}

/**
 * 类型,只支持上下 效果是切换上下章
 */
type chapterToggleType = "next" | "prev";
/**
 * 对于webView消息的响应函数
 */
// let webViewMessageHandlers = new Map<string, Function>([
// 	[
// 		'chapterToggle',
// 		function chapterToggle(type: chapterToggleType) {
// 			const provider = require('./TreeViewProvider');
// 			try {
// 				provider[type + 'Chapter']();
// 			} catch (error) {
// 				console.error(error);
// 				console.log(type + 'Chapter');
// 				console.log(provider);
// 				console.log(provider[type + 'Chapter']);
// 				vscode.window.showInformationMessage(`切换章节操作${type}不存在`);
// 			}
// 		},
// 	],
// ]);

type scrollInfo = {
	key: string;
	value: number;
};
// : {
// [key in string]: Function;
// }
/** Webview 消息处理器表，键名对应前端发送的消息类型。 */
export let webViewMessageHandlers = {
	goToLine: goToReadingLine,
	/** 根据页面请求切换章节；等待旧进度完成保存。 */
	async chapterToggle(type: chapterToggleType) {
		console.log("chapterToggle执行", type);
		try {
			if (type === "next") {
				await treeViewCommands.nextChapter();
			} else {
				await treeViewCommands.prevChapter();
			}
		} catch (error) {
			console.error(error);
			console.log(type + "Chapter");
			console.log(treeViewCommands);
			// console.log(treeViewCommands[type + 'Chapter']);
			vscode.window.showInformationMessage(`切换章节操作${type}不存在`);
		}
	},
	zoom(v: number) {
		config.setNovelLookSetting("readSetting.zoom", v);
	},
	/**
	 * 更新阅读设置
	 * @param setting
	 */
	updateReadSetting(
		// setting: Record<string, number | string>
		{
			key,
			value,
		}: {
			key: string;
			value: number | string;
		}
	) {
		console.log("updateReadSetting", { key, value });

		// let readSetting = config.getNovelLookSetting('readSetting', {});
		// let newSetting = Object.assign(readSetting, setting);
		config.setNovelLookSetting(key, value);
	},

	/** Webview 完成初始化后调用；开放消息发送并补发设置与待展示章节。 */
	async ready() {
		pageReady = true;
		await initWebView();
	},
	/** Webview 正常滚动或翻页时上报当前位置。 */
	async savePosition(data: { sessionId: number; position: ReadingPosition }) {
		await updateReadingPosition(data.sessionId, data.position);
	},
	/** 响应 flushProgress 的最终位置上报，并结束对应的等待请求。 */
	async flushed(data: { id: number; sessionId: number; position: ReadingPosition }) {
		await updateReadingPosition(data.sessionId, data.position);
		pendingFlushes.get(data.id)?.();
	},
	/** 切换禅模式 */
	toggleZenMode({ onlyNotice = false } = {}) {
		if (!onlyNotice) {
			vscode.commands.executeCommand("workbench.action.toggleZenMode");
		}
		console.warn("toggleZenMode");
		isZenMode = !isZenMode;
		if (isZenMode) {
			titleTimer = setInterval(updateTitle, 1000);
		}
	},
	/**
	 * 更改使用的主题
	 */
	changeUseTheme(data: number) {
		config.setNovelLookSetting("theme.use", data);
	},
	/**
	 * 编辑主题
	 */
	editTheme(data: scrollInfo) {
		// key之前是章名,现在改成书名,因为在一本书中切换章节没有意义保存
		// scroll.set(data.key, data.value);
		// scroll.set(data.key, data.value);
	},
};

type MessageHandle = typeof webViewMessageHandlers;

export type MessageTypes = keyof MessageHandle;
type MessageData = { [K in MessageTypes]: Parameters<MessageHandle[K]>[0] };

/** 用同一个消息键关联处理器和参数。 */
function dispatch<Data, K extends keyof Data>(
	handlers: { [P in keyof Data]: (data: Data[P]) => void | Promise<void> },
	message: { type: K; data: Data[K] }
) {
	return handlers[message.type]?.(message.data);
}

/** 将 Webview 消息分发给对应处理器，并统一报告阅读操作错误。 */
async function onMessage<T extends MessageTypes>(e: { type: T; data: MessageData[T] }) {
	// TODO: 日志
	console.log("收到webView message:  ", e);
	try {
		await dispatch<MessageData, T>(webViewMessageHandlers, e);
	} catch (error) {
		console.error(error);
		vscode.window.showErrorMessage(`阅读操作失败：${String(error)}`);
	}
}

/** 主动销毁阅读面板，供阅读模式切换和关闭流程调用。 (没有初始化则不销毁,随便调用) */
export async function closeWebView() {
	if (panel) {
		panel.dispose();
		panel = null;
	}
}
