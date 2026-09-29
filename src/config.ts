import * as vscode from 'vscode';
import { WorkspaceConfiguration } from 'vscode';

type ENV = 'production' | 'dev';

/** 当前运行环境，用于区分开发静态资源和正式静态资源。 */
let config = {
	env: 'production' as ENV,
};

/** 对外暴露的运行环境值，供文件资源路径选择使用。 */
export let env = config.env;
export const setEnv = (e: ENV) => {
	config.env = e;
	env = e;
};

/** 最近一次读取或写入的 VS Code 配置对象；读取设置时会刷新。 */
let configuration: WorkspaceConfiguration;
/**
 * 获取vscode设置
 */
export function get<T>(key: string, defaultValue: T): T {
	// 这里必须每次重新获取,否则拿到的不是最新的数据
	configuration = vscode.workspace.getConfiguration('novelLook');
	// let _=console.log
	// _('获取设置',key, t.get(key));
	return configuration.get<T>(key, defaultValue);
}
/**
 * 设置vscode设置
 * @param {*} key
 * @param {*} value
 */
export function set(key: string, value: any): Thenable<void> {
	configuration ??= vscode.workspace.getConfiguration('novelLook');
	return configuration.update(key, value, true);
}
