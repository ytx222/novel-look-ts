import * as vscode from 'vscode';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { WebDavClient } from './webdav';

/** 书架右键菜单传入的文件或目录节点。 */
export type BookItem = { source: 'local'; fullPath: string; type: 'book' | 'dir' }
	| { source: 'remote'; relativePath: string; type: 'book' | 'dir' };
/** 远程下载统一进入本地云同步目录，名称前缀不参与远端路径。 */
export const cloudDownloadDirectory = '云同步';
/** 部分传输失败保留原节点和错误，重试只触碰失败文件。 */
export interface TransferFailure { item: BookItem; message: string }

/** 只允许操作书架目录内的节点；远端路径保留本地目录层级和原始文件名。 */
function selectedPath(context: vscode.ExtensionContext, item: BookItem, direction: 'upload' | 'download') {
	if (direction === 'upload' && item.source !== 'local') throw new Error('只能上传本地书籍或文件夹');
	if (direction === 'download' && item.source !== 'remote') throw new Error('请在云书籍中选择下载目标');
	let relative = item.source === 'remote' ? item.relativePath
		: path.posix.relative(context.globalStorageUri.path, vscode.Uri.file(item.fullPath).path);
	if (item.source === 'local' && relative.startsWith(cloudDownloadDirectory + '/')) relative = relative.slice(cloudDownloadDirectory.length + 1);
	if (item.source === 'local' && relative === cloudDownloadDirectory && item.type === 'dir') return '';
	if (item.source === 'remote' && relative === '' && item.type === 'dir') return '';
	if (!relative || relative === '..' || relative.startsWith('../') || relative.split('/').some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) {
		throw new Error('只能同步书架内的文件或文件夹');
	}
	if (item.type !== 'book' && item.type !== 'dir') throw new Error('请选择书籍或文件夹');
	return relative;
}

/** 只递归枚举所选文件夹中的 TXT，不扫描书架其他位置。 */
async function localFiles(uri: vscode.Uri, relative: string, files: { uri: vscode.Uri; relative: string }[], directories: string[]) {
	directories.push(relative);
	for (const [name, type] of await vscode.workspace.fs.readDirectory(uri)) {
		const child = vscode.Uri.joinPath(uri, name);
		const childPath = [relative, name].filter(Boolean).join('/');
		if (type === vscode.FileType.Directory) await localFiles(child, childPath, files, directories);
		else if (type === vscode.FileType.File && /\.txt$/i.test(name)) files.push({ uri: child, relative: childPath });
	}
}

/** 手动上传选中的 TXT 或文件夹；同路径远端文件只在确认后条件覆盖。 */
export async function uploadBookItem(client: WebDavClient, context: vscode.ExtensionContext, item: BookItem, maxBytes: number) {
	const relative = selectedPath(context, item, 'upload');
	if (item.source !== 'local') throw new Error('只能上传本地节点');
	const files: { uri: vscode.Uri; relative: string }[] = [];
	const directories: string[] = [];
	if (item.type === 'dir') {
		try { await localFiles(vscode.Uri.file(item.fullPath), relative, files, directories); }
		catch (error) {
			// 尚未下载任何书时云同步仅有展示节点，没有本地目录可上传。
			if (relative || (error as vscode.FileSystemError).code !== 'FileNotFound') throw error;
		}
	}
	else if (/\.txt$/i.test(relative)) files.push({ uri: vscode.Uri.file(item.fullPath), relative });
	const result = { uploaded: 0, skipped: 0, conflicts: 0, failures: [] as TransferFailure[] };
	const candidates: { uri: vscode.Uri; relative: string; exists: boolean; etag?: string }[] = [];
	for (const file of files) {
		try {
			if ((await vscode.workspace.fs.stat(file.uri)).size > maxBytes) { result.skipped++; continue; }
			const response = await client.request('HEAD', 'books/' + file.relative);
			client.check(response, [200, 404]);
			candidates.push({ ...file, exists: response.status === 200, etag: response.etag });
			if (response.status === 200) result.conflicts++;
		} catch (error) {
			if (files.length === 1) throw error;
			result.failures.push({ item: { source: 'local', fullPath: file.uri.fsPath, type: 'book' }, message: (error as Error).message });
		}
	}
	let overwrite = false;
	if (result.conflicts) {
		const answer = await vscode.window.showWarningMessage(
			`云端已有 ${result.conflicts} 个同路径文件，是否覆盖？`, { modal: true }, '覆盖', '跳过已有文件', '取消');
		if (!answer || answer === '取消') return result;
		overwrite = answer === '覆盖';
	}
	if (!directories.length && !candidates.length) return result;
	await client.ensureBooksDirectory();
	// WebDAV 需要逐层 MKCOL；已存在目录返回 405。
	const created = new Set<string>();
	for (const directory of directories.concat(candidates.map(file => path.posix.dirname(file.relative)))) {
		const parts = !directory || directory === '.' ? [] : directory.split('/');
		for (let index = 1; index <= parts.length; index++) {
			const resource = parts.slice(0, index).join('/');
			if (created.has(resource)) continue;
			client.check(await client.request('MKCOL', 'books/' + resource), [201, 405]);
			created.add(resource);
		}
	}
	for (const file of candidates) {
		try {
			if (file.exists && !overwrite) { result.skipped++; continue; }
			if (file.exists && (!file.etag || file.etag.startsWith('W/'))) throw new Error('远端文件缺少 ETag，无法安全覆盖');
			const data = await vscode.workspace.fs.readFile(file.uri);
			if (data.byteLength > maxBytes) { result.skipped++; continue; }
			const response = await client.request('PUT', 'books/' + file.relative, data,
				file.exists ? { 'If-Match': file.etag! } : { 'If-None-Match': '*' });
			client.check(response, [200, 201, 204]);
			result.uploaded++;
		} catch (error) {
			if (files.length === 1) throw error;
			result.failures.push({ item: { source: 'local', fullPath: file.uri.fsPath, type: 'book' }, message: (error as Error).message });
		}
	}
	return result;
}

/** 新文件先写到同目录，再无覆盖地改名；覆盖前复查已有文件的大小和修改时间。 */
async function saveDownload(root: vscode.Uri, file: string, data: Uint8Array, approved?: vscode.FileStat) {
	const fs = vscode.workspace.fs;
	const target = vscode.Uri.joinPath(root, file);
	const directory = vscode.Uri.joinPath(root, path.posix.dirname(file));
	await fs.createDirectory(directory);
	if (approved) {
		const current = await fs.stat(target);
		if (current.size !== approved.size || current.mtime !== approved.mtime) {
			throw new Error('本地文件在确认后已更改，请重新下载');
		}
		await fs.writeFile(target, data);
		return;
	}
	const temporary = vscode.Uri.joinPath(directory, '.novel-look-' + randomBytes(16).toString('hex') + '.tmp');
	try {
		await fs.writeFile(temporary, data);
		await fs.rename(temporary, target, { overwrite: false });
	} catch (error) {
		try { await fs.delete(temporary); } catch { /* 临时文件可能尚未创建，保留原始错误。 */ }
		if ((error as vscode.FileSystemError).code === 'FileExists') throw new Error('下载期间出现同名本地文件，请重新下载');
		throw error;
	}
}

/** 手动下载选中的文件或文件夹；文件夹只列出对应远端目录。 */
export async function downloadBookItem(client: WebDavClient, context: vscode.ExtensionContext, item: BookItem, maxBytes: number) {
	const relative = selectedPath(context, item, 'download');
	const targetRoot = vscode.Uri.joinPath(context.globalStorageUri, cloudDownloadDirectory);
	const files: string[] = [];
	const directories: string[] = [];
	if (item.type === 'book') {
		client.check(await client.request('HEAD', 'books/' + relative), [200]);
		files.push(relative);
	}
	else {
		/** Depth:1 逐层列举，兼容不支持无限深度请求的 WebDAV 服务。 */
		async function collect(directory: string) {
			directories.push(directory);
			for (const child of await client.listDirectory('books/' + directory)) {
				const childPath = [directory, child.name].filter(Boolean).join('/');
				if (child.isDirectory) await collect(childPath);
				else if (/\.txt$/i.test(child.name)) files.push(childPath);
			}
		}
		await collect(relative);
	}
	const existing = new Map<string, vscode.FileStat>();
	for (const file of files) {
		try { existing.set(file, await vscode.workspace.fs.stat(vscode.Uri.joinPath(targetRoot, file))); }
		catch (error) { if ((error as vscode.FileSystemError).code !== 'FileNotFound') throw error; }
	}
	let overwrite = false;
	if (existing.size) {
		const answer = await vscode.window.showWarningMessage(
			`本地已有 ${existing.size} 个同路径文件，是否覆盖？`, { modal: true }, '覆盖', '跳过已有文件', '取消');
		if (!answer || answer === '取消') return { downloaded: 0, skipped: files.length, failures: [] as TransferFailure[] };
		overwrite = answer === '覆盖';
	}
	const failures: TransferFailure[] = [];
	let downloaded = 0;
	let skipped = 0;
	for (const directory of directories) await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(targetRoot, directory));
	for (const file of files) {
		try {
			if (existing.has(file) && !overwrite) { skipped++; continue; }
			const response = await client.request('GET', 'books/' + file, undefined, {}, maxBytes);
			client.check(response, [200]);
			await saveDownload(targetRoot, file, response.body, existing.get(file));
			downloaded++;
		} catch (error) {
			if ((error as Error).message.includes('RESPONSE_TOO_LARGE')) { skipped++; continue; }
			if (files.length === 1) throw error;
			failures.push({ item: { source: 'remote', relativePath: file, type: 'book' }, message: (error as Error).message });
		}
	}
	return { downloaded, skipped, failures };
}
