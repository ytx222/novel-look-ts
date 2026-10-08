import { initEl } from './dom';
import type { fn } from './../../src/webView';
/**
 *
 *
 *
 */

type NotNull<T> = {
	[P in keyof T]: T[P] & {};
};
declare global {
	/** dom元素 */

	type WebviewElements = NotNull<ReturnType<typeof initEl>>;

	// type WebviewElements = {
	// 	[k in keyof ReturnType<typeof initEl>]: Element;
	// };

	type PostMessageTypes = keyof typeof fn;
	type PostMessageFn = <T extends PostMessageTypes>(type:T,data: Parameters<(typeof fn)[T]>[0] ) => void;

	interface ThemeItem {
		name: string;
		bg: string;
		color: string;
		btnBg: string;
		btnColor: string;
		btnActive: string;
		btnActiveBorder: string;
		navBg?: string;
		textColor?: string;
	}

	/** 缓存数据 */
	interface WebviewCache {
		setting: {
			zoom: number;
			rootFontSize: number;
			lineIndent: number;
			theme: {
				use: number;
				custom: ThemeItem[];
			};
			titleCenter: boolean;
			screenDirection:1|2|3|4
		};
		showChapter: {
			title: string;
			list: string[];
			/** 区分先后打开的章节，避免旧页面消息覆盖当前进度。 */
			sessionId: number;
			/** 扩展端保存的章节内行和字符位置。 */
			position: { lineOffset: number; characterOffset: number };
		};
		/** Webview 的临时位置缓存，最终进度由扩展端保存。 */
		readPosition: { lineOffset: number; characterOffset: number } | null;
		// screenDirection:1|2|3|4
		// theme: {
		// 	use: number;
		// 	custom: ThemeItem[];
		// };
	}
	type CustomEvents = 'chapterToggle' | '';
}

export {};
