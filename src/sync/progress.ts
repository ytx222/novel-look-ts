import * as vscode from 'vscode';
import { createHash } from 'crypto';
import { Buffer } from 'buffer';
import type { ReadingProgress } from '../reader';
import type { Book } from '../treeView/Book';
import { WebDavClient } from './webdav';

/** 云端只保存章节和行内位置，不保存本地路径或 TXT 正文。 */
export interface RemoteProgress {
	i: number;
	title: string;
	lineOffset: number;
	characterOffset: number;
	updatedAt: number;
	deviceId: string;
}
/** 文件名与内容哈希共同定义阅读进度身份，目录不参与匹配。 */
interface ProgressEntry { fileName: string; hash: string; progress: RemoteProgress }
interface LastRead { key: string; updatedAt: number; deviceId: string }
interface ProgressManifest { version: 1; entries: Record<string, ProgressEntry>; lastRead?: LastRead }
/** 阅读前只拉取指定书籍；其他入口也只同步传入书籍。 */
export interface ProgressSyncOptions { pullOnly?: boolean; bookHash?: string }

const isHash = (value: string) => /^[a-f0-9]{64}$/.test(value);
const isCounter = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isRemoteProgress = (value: any): value is RemoteProgress => !!value && isCounter(value.i)
	&& typeof value.title === 'string' && value.title.length <= 2000
	&& isCounter(value.lineOffset) && isCounter(value.characterOffset) && isCounter(value.updatedAt)
	&& typeof value.deviceId === 'string' && value.deviceId.length <= 100;

/** 精确匹配完整文件名与内容哈希，避免同名不同内容或同内容不同名串进度。 */
export function getProgressKey(fileName: string, hash: string) {
	return createHash('sha256').update(fileName + '\0' + hash).digest('hex');
}

/** 按时间和设备 ID 比较两份进度，确定多设备冲突的胜者。 */
function isNewer(a?: { updatedAt: number; deviceId: string }, b?: { updatedAt: number; deviceId: string }) {
	if (!a) return false;
	if (!b) return true;
	return a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.deviceId > b.deviceId);
}

/** 相同章节和位置不刷新远端时间戳。 */
function samePosition(a?: RemoteProgress, b?: RemoteProgress) {
	return !!a && !!b && a.i === b.i && a.title === b.title
		&& a.lineOffset === b.lineOffset && a.characterOffset === b.characterOffset;
}

/** 拒绝身份键不匹配或位置越界的远端进度索引。 */
function parseProgressManifest(data: Buffer): ProgressManifest {
	let value: ProgressManifest;
	try { value = JSON.parse(data.toString('utf8')); } catch { throw new Error('远端阅读进度不是有效 JSON，已停止同步'); }
	if (!value || value.version !== 1 || !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries)) {
		throw new Error('远端阅读进度版本或格式不兼容，已停止同步');
	}
	for (const [key, entry] of Object.entries(value.entries)) {
		if (!entry || typeof entry.fileName !== 'string' || !entry.fileName || entry.fileName.length > 300
			|| !isHash(entry.hash) || key !== getProgressKey(entry.fileName, entry.hash)
			|| !isRemoteProgress(entry.progress)) throw new Error('远端阅读进度无效');
	}
	const last = value.lastRead;
	if (last && (!isHash(last.key) || !Object.prototype.hasOwnProperty.call(value.entries, last.key) || !isCounter(last.updatedAt)
		|| typeof last.deviceId !== 'string' || last.deviceId.length > 100)) throw new Error('远端最近阅读记录无效');
	return value;
}

/** 读取这本书的本地进度；路径只用于本机状态定位，不参与云端身份。 */
function localProgress(state: vscode.Memento, book: Book, hash: string, deviceId: string): RemoteProgress | undefined {
	const p = state.get<ReadingProgress>('readingProgress:' + book.fullPath)
		|| state.get<ReadingProgress>('lastOpenChapter');
	if (!p || p.version !== 1 || p.fullPath !== book.fullPath || (p.bookHash && p.bookHash !== hash)) return;
	return { i: p.i, title: p.title, lineOffset: p.lineOffset, characterOffset: p.characterOffset,
		updatedAt: p.updatedAt || 0, deviceId: p.deviceId || deviceId };
}

/** 只同步指定 Book 的进度；不扫描书架，也不触碰云端 books 目录。 */
export async function syncReadingProgress(client: WebDavClient, context: vscode.ExtensionContext, book: Book, options: ProgressSyncOptions = {}) {
	const { pullOnly = false } = options;
	const state = context.globalState;
	const deviceId = state.get<string>('webdavDeviceId')!;
	const positionKey = 'readingProgress:' + book.fullPath;
	const initialHash = state.get<ReadingProgress>(positionKey)?.bookHash;
	const hash = options.bookHash ?? await book.getContentHash();
	const fileName = book.fullPath.split(/[\\/]/).pop()!;
	const key = getProgressKey(fileName, hash);
	const result = { progress: 0 };
	let merged: ProgressManifest | undefined;
	// 与 TXT 上传独立地使用强 ETag 合并进度，412 时重新读取再比较。
	for (let attempt = 0; attempt < 4; attempt++) {
		const response = await client.request('GET', 'progress/reading-progress.json');
		client.check(response, [200, 404]);
		if (!pullOnly && response.status === 200 && (!response.etag || response.etag.startsWith('W/'))) {
			throw new Error('WebDAV 服务未提供强 ETag，无法安全合并阅读进度');
		}
		const remote: ProgressManifest = response.status === 404
			? { version: 1, entries: {} } : parseProgressManifest(response.body);
		if (pullOnly) { merged = remote; break; }
		const next: ProgressManifest = { ...remote, entries: { ...remote.entries } };
		const progress = localProgress(state, book, hash, deviceId);
		const existing = next.entries[key]?.progress;
		const winner = samePosition(progress, existing) ? existing : isNewer(progress, existing) ? progress : existing;
		if (winner) next.entries[key] = { fileName, hash, progress: winner };
		const last = state.get<ReadingProgress>('lastOpenChapter');
		if (last?.fullPath === book.fullPath && winner) {
			const candidate = { key, updatedAt: winner.updatedAt, deviceId: winner.deviceId };
			if (isNewer(candidate, next.lastRead)) next.lastRead = candidate;
		}
		if (JSON.stringify(next) === JSON.stringify(remote)) { merged = next; break; }
		const data = Buffer.from(JSON.stringify(next));
		if (data.byteLength > 5 * 1024 * 1024) throw new Error('远端阅读进度超过 5MB');
		if (response.status === 404) await client.ensureProgressDirectory();
		const headers: Record<string, string> = response.status === 404 ? { 'If-None-Match': '*' } : { 'If-Match': response.etag! };
		const put = await client.request('PUT', 'progress/reading-progress.json', data, { ...headers, 'Content-Type': 'application/json' });
		if (put.status === 412) continue;
		client.check(put);
		merged = next;
		break;
	}
	if (!merged) throw new Error('多设备正在同时同步阅读进度，请稍后重试');
	// 网络期间本地可能继续翻页；应用云端结果前再次比较当前本地时间。
	const incoming = merged.entries[key]?.progress;
	const latest = state.get<ReadingProgress>(positionKey);
	const latestHash = latest?.bookHash;
	if (latestHash && latestHash !== hash && (options.bookHash || latestHash !== initialHash)) return result;
	if (incoming && isNewer(incoming, localProgress(state, book, hash, deviceId))) {
		const progress: ReadingProgress = {
			...incoming, version: 1, fullPath: book.fullPath, bookName: book.label, bookHash: hash,
			// 文件长度只取本机同一版本的记录，不从云端导入。
			bookBytes: latestHash === hash ? latest?.bookBytes : undefined,
		};
		await state.update(positionKey, progress);
		const lastLocal = state.get<ReadingProgress>('lastOpenChapter');
		const stored = state.get<ReadingProgress>(positionKey);
		if (lastLocal?.fullPath === book.fullPath && stored?.bookHash === hash
			&& stored.updatedAt === progress.updatedAt && stored.deviceId === progress.deviceId) {
			await state.update('lastOpenChapter', progress);
		}
		result.progress++;
	}
	return result;
}
