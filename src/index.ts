import * as vscode from 'vscode';
import { createTreeView, command as viewCommand } from './treeView/TreeViewProvider';
import { setEnv } from './config';
import { command as fileCommand, init as initFile } from './file/file';
import { init as initUtil } from './util/util';
import { init as initReader } from './reader';
import { init as initSync, command as syncCommand } from './sync';

/** 扩展初始化完成后共享的上下文，供各功能模块读取资源和全局状态。 */
let content: vscode.ExtensionContext;

/**
 * 初始化
 * @param  _context vscode拓展上下文
 */
export async function init(_context: vscode.ExtensionContext) {
	content = _context;

	let isDev = content.extension.packageJSON.isUnderDevelopment;
	console.log('setEnv', isDev ? 'dev' : 'production');
	setEnv(isDev ? 'dev' : 'production');
	// 工具类,优先初始化,其他地方很有可能用
	initUtil(content);
	await initFile(content);
	await createTreeView();
	initReader(content);
	await initSync(content);
	// 这个数据是否需要被当前用户的其他设备同步
	// content.globalState.setKeysForSync(["configuration", "extensions",""]);
}

/**
 * 获取拓展上下文
 * @return {vscode.ExtensionContext}
 */
export function getContent() {
	return content;
}
/** 扩展激活时统一注册到 VS Code 的命令集合。 */
export const command = {
	...fileCommand,
	...viewCommand,
	...syncCommand,
};
