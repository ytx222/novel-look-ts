import * as vscode from 'vscode';
import { createTreeView, treeViewCommands } from './treeView/TreeViewProvider';
import { setEnv } from './config';
import { fileCommands, initializeFileStorage } from './file/file';
import { setExtensionContext } from './util/util';
import { initializeReader } from './reader';
import { initializeSync, syncCommands } from './sync';

/** 扩展初始化完成后共享的上下文，供各功能模块读取资源和全局状态。 */
let content: vscode.ExtensionContext;

/**
 * 按依赖顺序初始化扩展的状态、文件存储、书架、阅读器和同步服务。
 * @param  _context vscode拓展上下文
 */
export async function initializeExtension(_context: vscode.ExtensionContext) {
	content = _context;

	let isDev = content.extension.packageJSON.isUnderDevelopment;
	console.log('setEnv', isDev ? 'dev' : 'production');
	setEnv(isDev ? 'dev' : 'production');
	// 工具类,优先初始化,其他地方很有可能用
	setExtensionContext(content);
	await initializeFileStorage(content);
	await createTreeView();
	initializeReader(content);
	// 同步订阅阅读进度与可见性事件，必须在阅读器初始化之后注册。
	await initializeSync(content);
	// 这个数据是否需要被当前用户的其他设备同步
	// content.globalState.setKeysForSync(["configuration", "extensions",""]);
}

/**
 * 获取扩展激活时保存的上下文。
 * @return {vscode.ExtensionContext}
 */
export function getExtensionContext() {
	return content;
}
/** 扩展激活时统一注册到 VS Code 的命令集合。 */
export const extensionCommands = {
	...fileCommands,
	...treeViewCommands,
	...syncCommands,
};
