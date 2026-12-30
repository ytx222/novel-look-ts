/* Test-only VS Code bridge. Real production HTML, CSS and modules are used. */
let messages = [];
let localState;
const settings = { rootFontSize: 20, zoom: 1, lineIndent: 2, titleCenter: true, screenDirection: 1, scrollSpeed: 96, scrollEndTime: 3000, scrollStartTime: 3000, theme: { use: 0, custom: [] } };
const lines = Array.from({ length: 45 }, (_, i) => `正文第${i + 1}行。` + '这是一段用来验证阅读位置的示例文字，窗口宽度改变后应当回到相同的文字。😀'.repeat(12));
let sessionId = 1;
const send = (type, data) => window.postMessage({ type, data }, '*');
window.acquireVsCodeApi = () => ({
	getState: () => localState,
	setState: value => { localState = structuredClone(value); },
	postMessage: message => {
		messages.push(message);
		if (message.type === 'ready') {
			send('setting', settings);
			send('showChapter', { sessionId, title: '第一章 行进度测试', list: lines, position: { lineOffset: 0, characterOffset: 0 } });
		}
	},
});
window.addEventListener('DOMContentLoaded', () => {
	document.documentElement.classList.add('vscodeDefault');
	const box = document.createElement('aside');
	box.style = 'position:fixed;right:10px;bottom:10px;z-index:99999;max-width:360px;padding:12px;background:#142336;color:#fff;font:13px monospace;';
	box.innerHTML = '<button id="run-layout-tests">运行排版回归</button><pre id="test-results">等待测试</pre>';
	document.body.append(box);
	document.getElementById('run-layout-tests').onclick = async () => {
		const results = document.getElementById('test-results');
		results.textContent = '测试中';
		const { getVisiblePosition } = await import('/static/js/position.js');
		const { cache, savePosition, preserveReadingPosition, setCache } = await import('/static/js/vscodeApi.js');
		const { updateZoom } = await import('/static/js/scroll.js');
		const main = document.querySelector('.main');
		const content = document.querySelector('.main .content');
		const frames = async () => { for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame); };
		const reports = [];
		const assert = (condition, name) => { if (!condition) throw new Error(name); reports.push('PASS ' + name); };
		const checkFlush = async (expected, name) => {
			const id = messages.length + 1;
			send('flushProgress', id);
			await frames();
			const reply = messages.find(message => message.type === 'flushed' && message.data.id === id)?.data;
			assert(reply?.sessionId === sessionId && reply.position.lineOffset === expected.lineOffset
				&& reply.position.characterOffset === expected.characterOffset, name);
		};
		try {
			await frames();
			send('showChapter', { sessionId: ++sessionId, title: '第一章 行进度测试', list: lines, position: { lineOffset: 8, characterOffset: 0 } });
			await frames();
			assert(getVisiblePosition(main, content).lineOffset === 8, '恢复第 9 行');
			main.scrollTop += 125;
			await frames();
			savePosition();
			const saved = { ...cache.readPosition };
			assert(saved.lineOffset === 8 && saved.characterOffset > 0, '记录长段落内的首个可见字符');
			const checkAnchor = direction => {
				const actual = getVisiblePosition(main, content, direction);
				return actual.lineOffset === saved.lineOffset && actual.characterOffset <= saved.characterOffset && saved.characterOffset - actual.characterOffset < 120;
			};
			content.style.width = '45%';
			preserveReadingPosition();
			await frames();
			assert(checkAnchor(1), '窄窗口保持文字位置');
			updateZoom(1.5);
			await frames();
			assert(checkAnchor(1), '放大字体保持文字位置');
			await checkFlush(saved, '缩放后未滚动时保留原字符位置');
			for (const direction of [2, 3, 4, 1]) {
				setCache('setting', { ...cache.setting, screenDirection: direction });
				document.body.className = `body init screenDirection-${direction}`;
				preserveReadingPosition();
				await frames();
				assert(checkAnchor(direction), `阅读方向 ${direction} 保持文字位置`);
				await checkFlush(saved, `阅读方向 ${direction} 不改写原进度`);
			}
			content.style.width = '';
			updateZoom(1);
			await frames();
			send('showChapter', { sessionId: ++sessionId, title: '直接行进度', list: lines, position: { lineOffset: 12, characterOffset: 4 } });
			await frames();
			assert(getVisiblePosition(main, content).lineOffset === 12, '直接按行索引恢复进度');
			await checkFlush({ lineOffset: 12, characterOffset: 4 }, '行内位置未滚动时精确回传');
			const nearEnd = { lineOffset: 2, characterOffset: 1 };
			send('showChapter', { sessionId: ++sessionId, title: '短章', list: ['第一行', '第二行', '第三行'], position: nearEnd });
			await frames();
			await checkFlush(nearEnd, '短章无法将目标行置顶时保留原进度');
			send('showChapter', { sessionId: ++sessionId, title: '同名章节', list: ['另一部书的内容', ...lines], position: { lineOffset: 0, characterOffset: 0 } });
			await frames();
			send('showChapter', { sessionId: ++sessionId, title: '同名章节', list: ['新内容已加载', ...lines], position: { lineOffset: 0, characterOffset: 0 } });
			await frames();
			assert(content.children[0].textContent === '新内容已加载', '同名章节刷新正文');
			main.scrollTop = 1200;
			await frames();
			const scrolled = getVisiblePosition(main, content);
			assert(scrolled.lineOffset > 0, '已滚动到后续正文行');
			await checkFlush(scrolled, '切章并滚动后同步首个可见字符');
			const beforeHide = JSON.stringify(cache.readPosition);
			main.style.display = 'none';
			savePosition();
			assert(JSON.stringify(cache.readPosition) === beforeHide, '隐藏布局不会跳到章节结尾');
			main.style.display = '';

			results.textContent = reports.join('\n') + '\n全部通过';
		} catch (error) {
			results.textContent = reports.join('\n') + '\nFAIL ' + error.message;
			console.error(error);
		}
	};
});
