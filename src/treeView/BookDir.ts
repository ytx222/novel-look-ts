import * as vscode from 'vscode';
import { FileTreeItem, getFileName } from '../file/fileUtil';
import { getExtensionUri } from '../util/util';
import { parseTree } from './TreeViewProvider';
import type { Book } from './Book';

/** 懒加载书架目录；展开时复用路径索引中的 Book，保留内容哈希缓存。 */
export class BookDir extends vscode.TreeItem {
	/** 保存目录项和共享书籍索引，展开后不重复创建同一本书。 */
	constructor(item: FileTreeItem, private readonly bookMap?: Map<string, Book>) {
		super(getFileName(item.item));
		this.label = this.tooltip = getFileName(item.item);
		this.fullPath = item.item.fsPath;
		this.contextValue = 'novelLookLocalDirectory';
		this.collapsibleState = 1; // 可展开,未展开
		this.iconPath = vscode.Uri.joinPath(getExtensionUri(), 'img/dir.png');

		// 先存下来,等访问时再初始化
		this.child = item.child || [];
	}
	type = 'dir' as const;
	source = 'local' as const;
	/** 本地书架目录路径，供右键上传和下载定位。 */
	fullPath: string;
	child: FileTreeItem[] = [];

	/** 将当前目录项转换成树节点，并复用已登记的 Book 对象。 */
	async getChildren() {
		return parseTree(this.child, this.bookMap);
	}
}
