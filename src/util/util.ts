import * as vscode from 'vscode';
/** 扩展上下文，统一提供全局状态、扩展目录和跨模块存储。 */
let content: vscode.ExtensionContext;

/** 保存扩展上下文，供全局状态读写和资源路径函数复用。 */
export function setExtensionContext(_content: vscode.ExtensionContext): void {
	content = _content;
}
/**
 * 写入扩展全局状态，并返回写入结果供阅读进度持久化流程等待。
 * @param {String} key 键
 * @param {Object} value 默认值
 */
export function setState(key: string, value: any): Thenable<void> {
	// console.warn('content.globalState',content.globalState);
	return content.globalState.update(key, value);
}
/**
 * 读取存储数据
 * @param {String} key 键
 * @param {Object} def 默认值
 */
export function getState<T>(key: string): T | undefined {
	return content.globalState.get(key);
}
/**
 * 读取存储数据
 * @param {String} key 键
 * @param {Object} def 默认值
 */
export function getStateDefault<T>(key: string, def: T): T {
	return content.globalState.get(key, def);
}
/**
 * 设置需要同步的值
 */
export function setSync(...keys: string[]): void {
	content.globalState.setKeysForSync(keys);
}

/**
 * 获取拓展的安装目录
 * @returns {vscode.Uri}
 */
export function getExtensionUri(): vscode.Uri {
	// console.warn('content.extensionUri',content.extensionUri);
	return content.extensionUri;
}

/** 延迟返回调用上下文和参数，供需要异步调度的调用方使用。 */
export function resolveContextAfterDelay<T>(this: T, ...args: T[]): Promise<{ this: T; args: T[] }> {
	return new Promise<{ this: T; args: T[] }>((resolve, reject) => {
		setTimeout(() => {
			resolve({ this: this, args });
		}, 1000);
	});
}

export async function sleep(ms = 10) {
	return new Promise<void>((resolve, reject) => {
		setTimeout(resolve, ms);
	});
}

/** 只有时分秒 */
export function formatTime(date?: Date, isDate = false): string {
	const _date = date || new Date();
	const year = _date.getFullYear();
	const month = _date.getMonth() + 1;
	const day = _date.getDate();
	const hour = _date.getHours();
	const minute = _date.getMinutes();
	const second = _date.getSeconds();
	let res = [hour, minute, second].map(formatNumber).join(':');
	if (isDate) res = [year, month, day].map(formatNumber).join('/') + ' ' + res;
	return res;
}

/**
 * @desc: 格式化数字
 * @return: n > 10 [eg: 12] => 12 | n < 10 [eg: 3] => '03'
 * @param {*} n
 */
export function formatNumber(v: string | number) {
	const num = v.toString();
	return num[1] ? num : '0' + num;
}
