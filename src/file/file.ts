/**
 * file不提供工具方法,只提供和文件相关的,工具方法的封装调用
 */

import * as vscode from 'vscode';
import * as util from './fileUtil';
import * as config from '../config';
import { FileTreeItem, getDir, readBookDirTerr } from './fileUtil';

import { closeWebView, showChapter } from '../webView';

/** 扩展内置静态资源目录，阅读页会复制到扩展存储目录。 */
const staticDir = '/static/';
// export const targetStaticDir = '/static/2.0.7';
/** 按扩展版本和运行环境选择阅读页资源目录。 */
export const getTargetStaticDir = () => {
	// 动态获取当前版本号
	return `/static/${context.extension.packageJSON.version}${config.env === 'dev' ? '.dev' : ''}`;
};

/** 书架和阅读页静态资源的扩展存储目录。 */
let uri: vscode.Uri;

/** 当前使用的 VS Code 文件系统接口，初始化时注入。 */
let _fs: vscode.FileSystem;
// /**
//  * @type {vscode.ExtensionContext}
//  */
/** 扩展上下文，提供资源目录、版本号和订阅管理。 */
let context: vscode.ExtensionContext;
/** 保存扩展文件系统上下文，并确保书架存储目录存在。 */
export async function initializeFileStorage(_context: vscode.ExtensionContext){
	// console.warn("init----file");
	// 初始化变量
	context = context || _context;
	uri = uri || context.globalStorageUri;
	_fs = _fs || vscode.workspace.fs;
	// 先创建一遍,如果已存在,不会做操作
	await _fs.createDirectory(uri);
	// return await getBookList();

}

/**
 * 获取书架中书的列表
 * @returns
 */
export async function getBookList(): Promise<FileTreeItem[]> {
	// return await util.readDir(uri, {isFilterText:true});
	return await readBookDirTerr(uri);
}

/**
 * 获取webView的html内容
 * @returns
 */
export async function getWebViewHtml() {
	// 拓展安装目录 里的静态文件目录()
	const dirSrc = vscode.Uri.joinPath(context.extensionUri, staticDir);
	// 要拷贝到的地址的目录
	const targetDirSrc = vscode.Uri.joinPath(uri, getTargetStaticDir());
	const file = vscode.Uri.joinPath(dirSrc, 'webView.html');
	let complete = await util.isDir(targetDirSrc);
	if (complete) {
		// 目录存在不代表上次复制成功，检查运行必需的每个文件后才能复用。
		for (const resource of await util.readDir(dirSrc)) {
			try { await _fs.stat(vscode.Uri.joinPath(targetDirSrc, resource.path.slice(dirSrc.path.length))); }
			catch (error) {
				if ((error as vscode.FileSystemError).code !== 'FileNotFound') throw error;
				complete = false;
				break;
			}
		}
	}
	// 开发环境,始终从拓展目录(开发目录)拷贝一份最新的文件
	// 正式环境,则判断文件不存在时拷贝一份
	if (config.env === 'dev' || !complete) {
		await copyDir(dirSrc, targetDirSrc);
	}

	return (await util.readFile(file)) as string;
}

async function refreshStaticFile() {
	// 先走阅读器的保存和收尾，再替换资源并恢复，避免直接销毁页面丢位置。
	await vscode.commands.executeCommand('novel-look.hideReader');
	// 拓展安装目录()
	const dirSrc = vscode.Uri.joinPath(context.extensionUri, staticDir);
	// 要拷贝到的地址的目录
	const targetDirSrc = vscode.Uri.joinPath(uri, getTargetStaticDir());
	await copyDir(dirSrc, targetDirSrc);
	// vscode.window.showInformationMessage('刷新完成');
	console.log('刷新完成');

	// 重启视图
	await vscode.commands.executeCommand('novel-look.openWebView');
}

/**
 * 复制文件夹
 * @param src 源
 * @param dist 目标
 */
async function copyDir(src: vscode.Uri, dist: vscode.Uri) {
	// 复制文件夹的逻辑
	let files = await util.readDir(src);
	// console.log('copyDir files', files);
	// console.warn('=========');
	// 这里文件不多,没有必要用多进程同步进行,for循环单进程读写文件即可
	for (var i = 0; i < files.length; i++) {
		// console.log(files[i]);
		// 目标文件的路径,可能是文件名(index.html),或者相对地址(/js/a.js)
		const filePath = files[i].path.replace(src.path, '');
		let toFileUrl = vscode.Uri.joinPath(dist, filePath);
		let s = await util.readFile(files[i], { binary: true });
		// console.log(s);
		await util.writeFile(toFileUrl, s, true);
	}
}
/**
 * 打开资源管理器
 * @param {*} url
 */
function openExplorer(url = uri.fsPath) {
	return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(url));
}

/**
 * 打开资源管理器-webView文件所在的目录
 */
async function openWebViewDir() {
	const folder = vscode.Uri.joinPath(uri, getTargetStaticDir());
	await _fs.createDirectory(folder);
	return openExplorer(folder.fsPath);
}

/** 将用户选中的 TXT 复制到书架，同名文件不覆盖并在结束后刷新视图。 */
async function importBooks() {
	const files = await vscode.window.showOpenDialog({ canSelectMany: true, canSelectFolders: false,
		filters: { 'TXT 电子书': ['txt'] }, openLabel: '导入书架' });
	if (!files?.length) return;
	let imported = 0;
	let skipped = 0;
	for (const source of files) {
		if (!/\.txt$/i.test(source.path)) { skipped++; continue; }
		const target = vscode.Uri.joinPath(uri, util.getFileName(source) + '.txt');
		try { await _fs.copy(source, target, { overwrite: false }); imported++; }
		catch (error) {
			if ((error as vscode.FileSystemError).code !== 'FileExists') throw error;
			skipped++;
		}
	}
	await vscode.commands.executeCommand('novel-look.refreshFile', true);
	vscode.window.showInformationMessage(`已导入 ${imported} 本，跳过 ${skipped} 本（同名文件保留原书，请重命名后导入）。`);
}

/** 注册到 VS Code 的文件和静态资源命令。 */
export const fileCommands = {
	importBooks,
	openWebViewDir,
	openExplorer,
	refreshStaticFile,
};

/** 获取书架存储目录的 URI。 */
export function getBookStorageUri() {
	return uri;
}

/** 读取文件 */
// export const readFile = util.readFile;
export { readFile, getFileName } from './fileUtil';
/** 获取文件名称 */
// export const getFileName = util.getFileName;
