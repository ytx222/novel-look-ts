import * as vscode from 'vscode';
import { createHash, randomBytes } from 'crypto';
import { setTimeout, clearTimeout, setInterval, clearInterval } from 'timers';
import { getNovelLookSetting, setNovelLookSetting } from '../config';
import { currentChapter, onProgressSaved, onVisibilityChanged, visible } from '../reader';
import { WebDavClient, validateEndpoint, directoryParts } from './webdav';
import { uploadBookItem, downloadBookItem, BookItem } from './library';
import { syncReadingProgress } from './progress';
import type { Book } from '../treeView/Book';

/** WebDAV 同步使用的扩展上下文。 */
let context: vscode.ExtensionContext;
/** 同步状态栏项目，显示最近一次同步状态。 */
let status: vscode.StatusBarItem;
/** 复用中的 WebDAV 客户端；配置变化或停用时销毁。 */
let client: WebDavClient | undefined;
/** 当前正在执行的同步任务，防止并发重复同步。 */
let pending: Promise<void> | undefined;
/** 阅读暂停 30 秒后触发的延迟同步定时器。 */
let timer: NodeJS.Timeout | undefined;
/** 阅读期间每 3 分钟触发的周期同步定时器。 */
let interval: NodeJS.Timeout | undefined;
/** 配置变化时递增，用于让旧同步任务失效。 */
let generation = 0;
/** 同步服务是否已停用，停用后不再创建网络请求。 */
let stopped = false;

/** 两种独立同步操作的提示方式和数据方向。 */
interface RunSyncOptions {
	/** 进度只涉及当前书；TXT 操作只在书架右键手动触发。 */
	kind: 'progress' | 'books';
	/** 手动入口显示结果提示，自动入口默认静默。 */
	notify?: boolean;
	/** 打开前只拉取云端进度。 */
	pullOnly?: boolean;
	/** 阅读进度所属的书，身份由书名和内容哈希决定。 */
	book?: Book;
	/** TXT 操作对应的选中节点及方向。 */
	item?: BookItem;
	direction?: 'upload' | 'download';
}

/** 为 WebDAV 地址和用户名生成本机密码存储键。 */
export function getWebDavSecretKey(endpoint: string, username: string) {
	return 'webdav.password.' + createHash('sha256').update(validateEndpoint(endpoint).toString() + '\n' + username).digest('hex');
}

/** 初始化同步状态、事件监听和状态栏入口。 */
export async function initializeSync(syncContext: vscode.ExtensionContext) {
	context = syncContext;
	if (!context.globalState.get('webdavDeviceId')) await context.globalState.update('webdavDeviceId', randomBytes(16).toString('hex'));
	status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 5);
	status.name = '阅读 WebDAV 同步';
	status.command = 'novel-look.syncProgressNow';
	context.subscriptions.push(status,
		onProgressSaved(() => schedule()),
		onVisibilityChanged(isVisible => {
			if (isVisible) {
				startReadingSync();
				return;
			}
			stopReadingSync();
			void runSync({ kind: 'progress', book: currentChapter?.book });
		}),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('novelLook.webdav')) reset();
		}),
		{ dispose: disposeSync },
	);
	reset();
}

/** 根据最新配置重建客户端并更新状态栏和定时器。 */
function reset() {
	generation++;
	client?.dispose();
	client = undefined;
	stopReadingSync();
	if (stopped || !getNovelLookSetting('webdav.enabled', false)) { status.hide(); return; }
	status.text = '$(cloud) 阅读同步';
	status.tooltip = '点击立即同步当前书的阅读进度；TXT 请在书架文件或文件夹上右键上传/下载';
	status.show();
	if (getNovelLookSetting('webdav.autoSync', true) && visible) startReadingSync();
}

/** 在阅读位置变化后安排一次 30 秒后的同步。 */
function schedule() {
	if (!visible || stopped || !getNovelLookSetting('webdav.enabled', false) || !getNovelLookSetting('webdav.autoSync', true)) return;
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => void runSync({ kind: 'progress', book: currentChapter?.book }), 30000);
}

/** 清理阅读暂停和固定间隔两个同步定时器。 */
function stopReadingSync() {
	if (timer) clearTimeout(timer);
	if (interval) clearInterval(interval);
	timer = undefined;
	interval = undefined;
}

/** 仅在阅读视图可见且开启自动同步时启动固定间隔任务。 */
function startReadingSync() {
	if (stopped || !visible || !getNovelLookSetting('webdav.enabled', false) || !getNovelLookSetting('webdav.autoSync', true)) return;
	if (!interval) {
		// 固定间隔只在阅读视图打开时运行，避免闲置时消耗 WebDAV 流量。
		interval = setInterval(() => {
			if (visible) void runSync({ kind: 'progress', book: currentChapter?.book });
			else stopReadingSync();
		}, 3 * 60 * 1000);
	}
}

/** 创建或复用 WebDAV 客户端；阅读前拉取使用独立的短超时客户端。 */
async function connection(timeoutMs?: number, isolated = false) {
	if (client && !isolated) return client;
	const endpoint = getNovelLookSetting('webdav.url', 'https://dav.jianguoyun.com/dav/').trim();
	const username = getNovelLookSetting('webdav.username', '').trim();
	const directory = getNovelLookSetting('webdav.directory', 'novel-look');
	if (!username) throw new Error('请先运行“配置 WebDAV 同步”，填写坚果云账号和应用密码');
	const password = await context.secrets.get(getWebDavSecretKey(endpoint, username));
	if (!password) throw new Error('本机尚未保存应用密码，请运行“配置 WebDAV 同步”');
	return new WebDavClient(endpoint, directory, username, password, timeoutMs);
}

/** 执行一条独立的同步链，并统一处理状态栏、超时和重试提示。 */
async function runSync({ kind, notify = false, pullOnly = false, book = currentChapter?.book, item, direction }: RunSyncOptions): Promise<void> {
	if (pending) {
		await pending;
		// 等待上一条任务后执行本条任务，避免不同入口复用同一个网络连接时相互覆盖。
		return runSync({ kind, notify, pullOnly, book, item, direction });
	}
	if (kind === 'progress' && !book) {
		if (notify) vscode.window.showInformationMessage('请先打开一本书，再同步阅读进度');
		return;
	}
	if (kind === 'books' && (!item || !direction)) {
		if (notify) vscode.window.showInformationMessage('请在书架的文件或文件夹上右键选择上传或下载');
		return;
	}
	if (stopped || !getNovelLookSetting('webdav.enabled', false)) {
		if (notify) vscode.window.showInformationMessage('WebDAV 同步未启用，请先运行“配置 WebDAV 同步”');
		return;
	}
	const epoch = generation;
	pending = (async () => {
		status.text = kind === 'books' ? '$(sync~spin) TXT 传输' : '$(sync~spin) 阅读同步';
		let dav: WebDavClient | undefined;
		let deadline: NodeJS.Timeout | undefined;
		try {
			// 打开阅读前只拉取云端状态，并限制等待时间；失败时继续本地阅读。
			dav = await connection(pullOnly ? 5000 : undefined, pullOnly);
			if (epoch !== generation || stopped) { dav.dispose(); return; }
			if (!pullOnly) client = dav;
			let message: string;
			let changedProgress = 0;
			if (kind === 'progress') {
				const operation = syncReadingProgress(dav, context, book!, { pullOnly });
				const result = pullOnly
					? await Promise.race([operation, new Promise<never>((_, reject) => {
						deadline = setTimeout(() => { dav?.dispose(); reject(new Error('打开阅读前读取云端状态超时')); }, 5000);
					})]) : await operation;
				changedProgress = result.progress;
				message = `更新 ${result.progress} 条当前书进度`;
			} else {
				const configured = getNovelLookSetting('webdav.maxBookSizeMB', 50);
				const maxBytes = Math.max(1, Math.min(500, Number.isFinite(configured) ? configured : 50)) * 1024 * 1024;
				if (direction === 'upload') {
					const result = await uploadBookItem(dav, context, item!, maxBytes);
					message = `上传 ${result.uploaded} 本，跳过 ${result.skipped} 本超限书籍，同路径文件 ${result.conflicts} 本`;
				} else {
					const result = await downloadBookItem(dav, context, item!, maxBytes);
					message = `下载 ${result.downloaded} 本，跳过 ${result.skipped} 本`;
					if (result.downloaded) await vscode.commands.executeCommand('novel-look.refreshFile', true);
				}
			}
			if (epoch !== generation || stopped) return;
			status.text = '$(cloud) 阅读同步';
			status.command = 'novel-look.syncProgressNow';
			status.tooltip = `最近同步：${new Date().toLocaleTimeString()}\n${message}`;
			if (notify) vscode.window.showInformationMessage('WebDAV 同步完成：' + message);
			else if (visible && changedProgress) vscode.window.showInformationMessage('已获取云端阅读进度，重新打开阅读模式即可继续；当前画面保持不变。');
		} catch (error) {
			if (epoch !== generation || stopped) return;
			status.text = '$(warning) 阅读同步';
			// 状态栏保留所选书架节点，点击后重试同一文件或文件夹。
			status.command = kind === 'books' ? {
				command: direction === 'upload' ? 'novel-look.uploadBookItem' : 'novel-look.downloadBookItem',
				title: '重新同步', arguments: [item],
			} : 'novel-look.syncProgressNow';
			const message = error instanceof Error ? error.message : '同步失败';
			status.tooltip = message + (pullOnly ? '\n本地阅读仍可使用，请在错误消息中点击“重新同步”' : '\n本地阅读仍可使用，点击重试');
			if (pullOnly || notify) {
				// 不阻塞本地阅读；用户点击后重试同一种同步。
				void (async () => {
					const action = await vscode.window.showErrorMessage(
						`${pullOnly ? '打开阅读前' : kind === 'books' ? 'TXT ' : '进度'}同步失败：${message}`,
						'重新同步',
					);
					if (action !== '重新同步') return;
					try {
						// 沿用已注册的同一入口重试，进度与 TXT 互不牵连。
						if (pullOnly) {
							await vscode.commands.executeCommand('novel-look.syncBeforeOpen', book);
						} else if (kind === 'progress') {
							await vscode.commands.executeCommand('novel-look.syncProgressNow');
						} else if (direction === 'upload') {
							await vscode.commands.executeCommand('novel-look.uploadBookItem', item);
						} else {
							await vscode.commands.executeCommand('novel-look.downloadBookItem', item);
						}
					} catch { /* 同步命令不可用时保持当前阅读 */ }
				})();
			}
		} finally {
			if (deadline) clearTimeout(deadline);
			if (pullOnly) dav?.dispose();
			pending = undefined;
		}
	})();
	return pending;
}

/** 打开阅读入口前只拉取指定文件名和哈希的进度，不读取其他书籍正文。 */
async function syncBeforeOpen(book: Book) {
	await runSync({ kind: 'progress', notify: false, pullOnly: true, book });
}

/** 交互式保存 WebDAV 地址、账号、目录和本机应用密码。 */
async function configureWebDAV() {
	const endpoint = await vscode.window.showInputBox({ title: 'WebDAV 服务器地址', value: getNovelLookSetting('webdav.url', 'https://dav.jianguoyun.com/dav/'),
		validateInput: value => { try { validateEndpoint(value.trim()); return undefined; } catch (error) { return (error as Error).message; } } });
	if (endpoint === undefined) return;
	const username = await vscode.window.showInputBox({ title: 'WebDAV 用户名（坚果云账号邮箱）', value: getNovelLookSetting('webdav.username', ''), validateInput: value => value.trim() ? undefined : '请输入用户名' });
	if (username === undefined) return;
	const directory = await vscode.window.showInputBox({ title: '云端同步目录', value: getNovelLookSetting('webdav.directory', 'novel-look'),
		validateInput: value => { try { directoryParts(value); return undefined; } catch (error) { return (error as Error).message; } } });
	if (directory === undefined) return;
	const password = await vscode.window.showInputBox({ title: 'WebDAV 应用密码', prompt: '坚果云请填写第三方应用密码。密码仅保存在本机 VS Code 安全存储中。', password: true, ignoreFocusOut: true, validateInput: value => value ? undefined : '请输入应用密码' });
	if (password === undefined) return;
	await setNovelLookSetting('webdav.enabled', false);
	await context.secrets.store(getWebDavSecretKey(endpoint.trim(), username.trim()), password);
	await setNovelLookSetting('webdav.url', validateEndpoint(endpoint.trim()).toString());
	await setNovelLookSetting('webdav.username', username.trim());
	await setNovelLookSetting('webdav.directory', directoryParts(directory).join('/'));
	await setNovelLookSetting('webdav.enabled', true);
	vscode.window.showInformationMessage('WebDAV 配置已保存。进度可单独同步；TXT 请在书架的文件或文件夹上右键上传/下载。');
}

/** 只读测试 WebDAV 根目录连接和认证。 */
async function testWebDAV() {
	let dav: WebDavClient | undefined;
	try {
		dav = await connection();
		await dav.testConnection();
		vscode.window.showInformationMessage('WebDAV 连接成功（尚未验证书籍上传和多设备合并）');
	} catch (error) { vscode.window.showErrorMessage((error as Error).message); }
	finally { if (dav !== client) dav?.dispose(); }
}

/** 删除本机保存的 WebDAV 密码并停用同步，保留云端数据。 */
async function clearWebDAVPassword() {
	await setNovelLookSetting('webdav.enabled', false);
	await context.secrets.delete(getWebDavSecretKey(getNovelLookSetting('webdav.url', 'https://dav.jianguoyun.com/dav/'), getNovelLookSetting('webdav.username', '').trim()));
	vscode.window.showInformationMessage('已删除本机 WebDAV 应用密码并停用同步，云端文件保留。');
}

/** 停止定时器、取消请求并释放同步服务资源。 */
export function disposeSync() {
	stopped = true;
	generation++;
	stopReadingSync();
	client?.dispose();
	status?.hide();
}

/** 旧命令不再扫描整个书架，提示用户在目标节点上右键操作。 */
const syncBooksNow = () => vscode.window.showInformationMessage('请在书架的文件或文件夹上右键选择上传或下载');
/** 注册 WebDAV 配置、测试、当前书进度同步和选中书籍传输命令。 */
export const syncCommands = {
	configureWebDAV,
	testWebDAV,
	syncBooksNow,
	/** 保留旧命令 ID，但不再批量上传整个书架。 */
	syncNow: syncBooksNow,
	/** 只操作被右键选中的文件或文件夹。 */
	uploadBookItem: (item: BookItem) => runSync({ kind: 'books', direction: 'upload', item, notify: true }),
	downloadBookItem: (item: BookItem) => runSync({ kind: 'books', direction: 'download', item, notify: true }),
	syncProgressNow: () => runSync({ kind: 'progress', notify: true }),
	syncProgressOnClose: () => runSync({ kind: 'progress', book: currentChapter?.book }),
	syncBeforeOpen,
	clearWebDAVPassword,
};
