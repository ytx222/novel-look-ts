import * as vscode from 'vscode';
import { getNovelLookSetting } from '../config';
import { cloudDownloadDirectory } from '../sync/library';
import { getBookStorageUri } from '../file/file';

/** 远程节点只有 books/ 相对路径；展开时经同步服务列举，不伪造本机书籍对象。 */
export class CloudBook extends vscode.TreeItem {
	source = 'remote' as const;
	constructor(public relativePath: string, public type: 'book' | 'dir') {
		super(relativePath.split('/').pop() || '云书籍');
		this.contextValue = type === 'book' ? 'novelLookRemoteBook' : 'novelLookRemoteDirectory';
		if (!relativePath) this.contextValue = 'novelLookRemoteRoot';
		this.collapsibleState = type === 'dir' ? 1 : 0;
		this.tooltip = relativePath ? `云端 books/${relativePath}` : '浏览远程目录，手动下载到本地云同步目录';
		if (type === 'book') this.command = { command: 'novel-look.downloadAndRead', title: '下载后阅读', arguments: [this] };
	}
	async getChildren(): Promise<vscode.TreeItem[]> {
		if (!getNovelLookSetting('webdav.enabled', false)) return [this.message('未配置 WebDAV，点击配置', 'configureWebDAV')];
		try {
			const entries = await vscode.commands.executeCommand<{ name: string; isDirectory: boolean }[]>('novel-look.listCloudDirectory', this.relativePath);
			const children = (entries || []).filter(entry => entry.isDirectory || /\.txt$/i.test(entry.name))
				.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
			if (!children.length) return [this.message('云端目录为空，请从本地书架上传')];
			const result = children.map(entry => new CloudBook([this.relativePath, entry.name].filter(Boolean).join('/'), entry.isDirectory ? 'dir' : 'book'));
			for (const child of result) {
				if (child.type !== 'book') continue;
				try {
					await vscode.workspace.fs.stat(vscode.Uri.joinPath(getBookStorageUri(), cloudDownloadDirectory, child.relativePath));
					child.description = '已下载';
				} catch (error) {
					if ((error as vscode.FileSystemError).code !== 'FileNotFound') throw error;
				}
			}
			return result;
		} catch (error) { return [this.message(`加载失败：${(error as Error).message}，点击重试`, 'refreshCloudBooks')]; }
	}
	/** 空与失败节点使用原生命令，可通过鼠标或键盘操作。 */
	private message(label: string, command?: string) {
		const item = new vscode.TreeItem(label, 0);
		if (command) item.command = { command: 'novel-look.' + command, title: label };
		return item;
	}
}
