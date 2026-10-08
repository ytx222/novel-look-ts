/* eslint-env browser */
// 将旋转后的屏幕坐标换回阅读方向上的纵坐标，供行和字符定位共用。
function blockRect(rect, viewport, direction) {
	if (direction === 2) return { top: viewport.right - rect.right, bottom: viewport.right - rect.left };
	if (direction === 3) return { top: viewport.bottom - rect.bottom, bottom: viewport.bottom - rect.top };
	if (direction === 4) return { top: rect.left - viewport.left, bottom: rect.right - viewport.left };
	return { top: rect.top - viewport.top, bottom: rect.bottom - viewport.top };
}

/**
 * 返回当前排版内容中视口内的第一个可见位置。
 * 行索引对应 content.children 的正文行，字符偏移用于长行折行后保持文字锚点。
 */
export function getVisiblePosition(main, content, direction = 1) {
	const lines = content.children;
	const count = Number(content.dataset.lineCount || lines.length);
	if (!count) return { lineOffset: 0, characterOffset: 0 };
	const viewport = main.getBoundingClientRect();
	let low = 0;
	let high = count - 1;
	// 行节点按阅读方向映射到统一的纵向坐标，二分查找第一行可见内容。
	while (low < high) {
		const mid = (low + high) >> 1;
		if (blockRect(lines[mid].getBoundingClientRect(), viewport, direction).bottom > 0) high = mid;
		else low = mid + 1;
	}
	const lineOffset = low;
	const node = lines[lineOffset].firstChild;
	if (!node || !node.textContent.length) return { lineOffset, characterOffset: 0 };
	const range = document.createRange();
	low = 0;
	high = node.textContent.length - 1;
	// 长行可能被折成多行，二分查找该行内第一个可见字符。
	while (low < high) {
		const mid = (low + high) >> 1;
		range.setStart(node, mid);
		range.setEnd(node, mid + 1);
		if (blockRect(range.getBoundingClientRect(), viewport, direction).bottom > 0) high = mid;
		else low = mid + 1;
	}
	if (low > 0 && /[\uDC00-\uDFFF]/.test(node.textContent[low])) low--;
	return { lineOffset, characterOffset: low };
}

/** 按行索引和行内字符偏移设置正文位置，并适配当前阅读方向。 */
export function setPosition(main, content, position, direction = 1) {
	const line = content.children[position.lineOffset];
	if (!line || line.style.display === 'none') return;
	if (position.lineOffset === 0 && position.characterOffset === 0) {
		main.scrollTop = 0;
		return;
	}
	const node = line.firstChild;
	if (!node || !node.textContent.length) return;
	const offset = Math.max(0, Math.min(position.characterOffset, node.textContent.length - 1));
	const range = document.createRange();
	range.setStart(node, offset);
	range.setEnd(node, offset + 1);
	const rect = blockRect(range.getBoundingClientRect(), main.getBoundingClientRect(), direction);
	main.scrollTop += rect.top;
}
