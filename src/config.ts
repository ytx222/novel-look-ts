import * as vscode from 'vscode';
import { WorkspaceConfiguration } from 'vscode';

type ENV = 'production' | 'dev';

/** 当前运行环境，用于区分开发静态资源和正式静态资源。 */
let config = {
	env: 'production' as ENV,
};

/** 对外暴露的运行环境值，供文件资源路径选择使用。 */
export let env = config.env;
/** 同步切换内部与对外的运行环境标记。 */
export const setEnv = (e: ENV) => {
	config.env = e;
	env = e;
};

/** 最近一次读取或写入的 VS Code 配置对象；读取设置时会刷新。 */
let configuration: WorkspaceConfiguration;
/** 从 VS Code 实时读取 novelLook 命名空间下的设置。 */
export function getNovelLookSetting<T>(key: string, defaultValue: T): T {
	// 这里必须每次重新获取,否则拿到的不是最新的数据
	configuration = vscode.workspace.getConfiguration('novelLook');
	// let _=console.log
	// _('获取设置',key, t.get(key));
	return configuration.get<T>(key, defaultValue);
}
/**
 * 写入 novelLook 设置，并返回更新结果供配置流程等待。
 * @param {*} key
 * @param {*} value
 */
export function setNovelLookSetting(key: string, value: any): Thenable<void> {
	configuration ??= vscode.workspace.getConfiguration('novelLook');
	return configuration.update(key, value, true);
}
