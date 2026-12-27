/* eslint-env browser */
import { log, sleep } from "./util.js";

import {
	//
	getState,
	setCache,
	cache,
	savePosition,
	setReadingPosition,
	flushPosition,
	postMsg,
	nextChapter,
	prevChapter,
} from "./vscodeApi.js";
import {
	//
	el,
	getScroll,
	setScroll,
	isPageEnd,
	scrollScreen,
	nextPageOrChapter,
	prevPageOrChapter,
	dispatchCustomEvent,
	getStyleRule,
	updateHeaderTime,
	updateBtn2Area,
} from "./dom.js";
import { autoScrollScreen, scrollFunc } from "./scroll.js";
import "./contextmenu.js";
import { getThemeStyleRule, showContextMenu } from "./contextmenu.js";
/** 每次重新渲染(调用render方法)加1 */
export let renderId = 0;
export const isFirstRender = () => renderId <= 1;

let themeSheetRuleIndex;

// 渲染id,其实就是渲染次数自增,用于判断是否重新渲染了以便于重新加载尺寸信息等
let fn = {
	undefined() {
		console.error("webView端找不到处理程序,无法执行");
	},
	/*设置一些公共设置,如行高,行间隔,字体大小等*/
	setting(data) {
		setCache("setting", data);
		// setCache('changeTheme', data);
		// 这里多一个.body,以达到更高匹配级别
		el.sheet.sheet.insertRule(`.body .main .content div{
				text-indent: ${data.lineIndent}em;
				font-size:1rem;
		}`);
		// 动态注入一些css变量
		el.sheet.sheet.insertRule(`:root:root{
			--rootFontSize: ${data.rootFontSize}px;
			--zoom: ${data.zoom};
		}`);
		// console.log('setting', sheetEl.sheet);
		// document.documentElement.style.fontSize = data.rootFontSize * data.zoom + 'px';
		this.changeTheme(data.theme.use);
		if (data.titleCenter) {
		} else {
			setInterval(updateHeaderTime, 1000);
			updateHeaderTime();
			el.nav.classList.add("left");
		}
		// window.focus()

		document.body.className = `body init screenDirection-${cache.setting.screenDirection}`;
	},
	/* 始终渲染扩展端给出的章节和位置；会话编号区分同名章节的不同打开请求。 */
	showChapter(data) {
		setCache('showChapter', data);
		render(data.title, data.list);
		setReadingPosition(data.position);
		updateBtn2Area();
		setTimeout(() => dispatchCustomEvent('showChapterAfter', data), 0);
	},
	// 扩展端切章或关闭前请求回传当前可见位置。
	flushProgress: flushPosition,
	// 只对当前章节应用跳行结果，避免旧弹窗移动已经切换的章节。
	goToLine(data) {
		if (data.sessionId === cache.showChapter?.sessionId) setReadingPosition(data.position);
	},
	changeTheme,
	// screenDirection (v) {
	// 	// screenDirection
	// 	console.log('screenDirection init');
	// 	// document.body.classList.add('screenDirection-'+v);
	// 	document.body.className=`body init screenDirection-${cache.setting.screenDirection}`
	// }
};

export function changeTheme(index) {
	console.warn("changeTheme", index);
	cache.setting.theme.use = index;
	const sheet = el.sheet.sheet;
	const rule = getStyleRule(":root:root:root");
	console.log({
		sheet,
		themeSheetRuleIndex,
		index,
		renderId,
	});
	console.log(isFirstRender(), renderId);

	// 使用系统默认主题
	if (index !== 0) {
		const themes = cache.setting.theme.custom;
		const theme = themes[index - 1];
		// console.log('使用主题', theme);
		const ruleContent = getThemeStyleRule(theme);
		// 使用自定义主题
		if (rule) rule.style = ruleContent;
		else {
			console.log(sheet, el.sheet);
			themeSheetRuleIndex = sheet.insertRule(
				`:root:root:root{${ruleContent}}`
			);
		}
	} else if (rule) {
		rule.style = "";
	}
}

/**
 * 把正文行写入可复用的节点；lineCount 排除旧章残留的隐藏节点。
 * @param {String} title
 * @param {Array<String>} lines
 */
function render(title, lines) {
	// console.log('render111', lines);
	el.title.innerText = title;
	el.navTitle.innerText = title;
	el.navTitle.title = title;
	el.content.dataset.lineCount = lines.length;
	let list = el.content.children;
	el.content.style.display = "none";
	if (list.length < lines.length) {
		addLine(lines.length - list.length);
	}

	// 比如不能再设置时获取属性,否则必须刷新(回流)
	// 循环添加数据
	for (let i = 0; i < list.length; i++) {
		if (i < lines.length) {
			list[i].innerText = lines[i];
			list[i].dataset.i = i;
			list[i].style = "";
		} else {
			list[i].style.display = "none";
		}
	}

	el.content.style.display = "block";
	// 修改渲染id,告诉其他人我重新渲染了
	renderId++;
	// console.log('子页面render', renderId);
}

/**
 * 在行不够用的情况下添加行
 */
function addLine(num) {
	// 因为前期肯定隐藏过了dom,这里不在隐藏
	for (var i = 0; i < num; i++) {
		el.content.appendChild(document.createElement("div"));
	}
}
window.addEventListener("DOMContentLoaded", function () {
	// 页面隐藏时尽量补报最后一个可见位置，扩展端仍会校验章节会话编号。
	document.addEventListener("visibilitychange", savePosition);
	window.addEventListener("pagehide", savePosition);
	window.addEventListener("message", function (e) {
		let data = e.data.data;
		let type = e.data.type;
		console.log("子页面-message", type, data);
		fn[type]?.(data);
		// postMsg('type'+'_end')
	});
	/**********************************
		  判断是否是隐藏后重新显示
	 **********************************/
	// 页面重建时由扩展发送最新进度，避免旧的 Webview 缓存覆盖其他模式的阅读位置。
	postMsg('ready');

	/*********************************
		换章和其他需要和拓展交互的功能
	**********************************/
	window.onkeydown = function (e) {
		if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && !e.isComposing && e.key.toLowerCase() === 'g') {
			e.preventDefault();
			postMsg('goToLine');
			return;
		}
		// console.log("KEY onkeyup ", e);
		const flag = e.altKey || e.shiftKey || e.ctrlKey || e.metaKey;
		switch (e.key.toLowerCase()) {
			//FIXME:手动处理tab事件
			// case 'Tab':
			// 	e.stopPropagation()
			// 	return false
			case "arrowright": //下一章
			case !flag && "d":
				return nextChapter();
			case "arrowleft": //上一章
			case !flag && "a":
				return prevChapter();
			case "arrowdown": //向下翻页
			case !flag && "s":
				// return scrollScreen(1, e);
				return nextPageOrChapter(e);
			case "arrowup": //向上翻页
			case !flag && "w":
				// return scrollScreen(-1, e);
				return prevPageOrChapter(e);
			//检查是否触底,如果触底,下一章,没有则向下
			// 空格是向下翻页,
			case " ":
				return nextPageOrChapter(e);
			case ".":
				// 多判断一下是不是数字键盘的.
				if (e.code === "NumpadDecimal") {
					let t = Date.now();
					let count = 60;
					let maxCount = count * 0.33;
					const fn = () => {
						let v = 5 * Math.min(count / maxCount, 1) * 1.05;
						console.log(v, count / maxCount);
						setScroll(getScroll() + v);
						if (count--) {
							requestAnimationFrame(fn);
						} else {
							console.log("动画完成,时间", Date.now() - t);
							savePosition();
						}
					};
					fn();
				}
				break;
		}
	};
	window.onmouseup = function (e) {
		// MouseEvent.button MDN https://developer.mozilla.org/en-US/docs/Web/API/MouseEvent/button
		// 0：按下主按钮，通常是向左按钮或未初始化状态
		// 1：按下辅助按钮，通常是滚轮按钮或中间按钮（如果有）
		// 2：按下辅助按钮，通常是右键
		// 3：第四个按钮，通常是“浏览器后退”按钮
		// 4：第五个按钮，通常是“浏览器前进”按钮
		switch (e.button) {
			case 1:
			case 4:
				return prevChapter();
			case 3:
				return nextChapter();
		}
	};

	document.querySelector(".footer .btn-box .prev").onclick = prevChapter;
	document.querySelector(".footer .btn-box .next").onclick = nextChapter;
	document.querySelector(".nav button.prev").onclick = prevChapter;
	document.querySelector(".nav button.next").onclick = nextChapter;
	el.content.ondblclick = autoScrollScreen;
	el.sideNextBtns.forEach((e) => {
		// TODO: 增加防抖???
		if (!e.onclick) e.onclick = nextPageOrChapter;
		// 暂时继续使用局部滚动
		e.onmousewheel = (e) => scrollFunc(e, true);
		// 拦截双击
		e.ondblclick = (e) => e.stopPropagation();
	});

	/**
	 * 这个东西,放哪里合适呢,
	 * scrollAntiShake里面包含了业务逻辑
	 */
	let scrollTimer;
	el.main.addEventListener("scroll", () => {
		savePosition();
		clearTimeout(scrollTimer);
		scrollTimer = setTimeout(scrollAntiShake, 50);
	});
	function scrollAntiShake() {
		// console.log('scroll=====');
		if (isPageEnd()) {
			el.sideNextBtns.forEach((e) => e.classList.add("right"));
		} else {
			el.sideNextBtns.forEach((e) => {
				e.classList.remove("right");
			});
		}
	}
});

function copy(obj) {
	return JSON.parse(JSON.stringify(obj));
}
