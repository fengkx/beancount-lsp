import { pinyin } from 'pinyin-pro';

/**
 * Fast check whether a UTF-16 code unit (or code point) is a Chinese character.
 * Covers CJK Unified Ideographs (BMP + Extension A + Compatibility Ideographs)
 * and Extension B–F surrogate code points.
 */
function isChineseCodePoint(cp: number): boolean {
	return (cp >= 0x4E00 && cp <= 0x9FFF)
		|| (cp >= 0x3400 && cp <= 0x4DBF)
		|| (cp >= 0xF900 && cp <= 0xFAFF)
		|| (cp >= 0x20000 && cp <= 0x2CEAF);
}

/**
 * Fast O(N) check for whether a string contains any Chinese character.
 * Avoids regex overhead and allows pure-ASCII/Latin strings to skip pinyin-pro entirely.
 */
export function hasChineseChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x3400) continue;
		if (
			(code >= 0x4E00 && code <= 0x9FFF)
			|| (code >= 0x3400 && code <= 0x4DBF)
			|| (code >= 0xF900 && code <= 0xFAFF)
		) {
			return true;
		}
		if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
			const cp = text.codePointAt(i);
			if (cp !== undefined && isChineseCodePoint(cp)) return true;
			i++;
		}
	}
	return false;
}

/**
 * Checks if a character is a Chinese character
 * This covers the main CJK unified ideograph blocks
 *
 * @param char The character to check
 * @returns Whether the character is a Chinese character
 */
export function isChineseChar(char: string): boolean {
	if (!char) return false;
	const cp = char.codePointAt(0);
	return cp !== undefined && isChineseCodePoint(cp);
}

/**
 * Determines the script type of a character
 * Used for text segmentation in mixed language contexts
 *
 * @param char The character to check
 * @returns The script type: 'chinese', 'latin', or 'other'
 */
function getScriptTypeByCode(code: number, cp?: number): 'chinese' | 'latin' | 'other' {
	if (
		(code >= 0x61 && code <= 0x7A) // a-z
		|| (code >= 0x41 && code <= 0x5A) // A-Z
		|| (code >= 0x30 && code <= 0x39) // 0-9
	) {
		return 'latin';
	}
	if (code >= 0x3400 && isChineseCodePoint(cp ?? code)) {
		return 'chinese';
	}
	return 'other';
}

/**
 * Type representing a segment of text with its script type
 * Used to process mixed Chinese-English text appropriately
 */

export type TextSegment = {
	text: string;
	type: 'chinese' | 'latin' | 'other';
};

/**
 * Segments text into chunks of the same script type
 * This helps process mixed Chinese-English text appropriately
 *
 * For example, "华夏ETF基金" would be segmented into:
 * [
 *   { text: "华夏", type: "chinese" },
 *   { text: "ETF", type: "latin" },
 *   { text: "基金", type: "chinese" }
 * ]
 *
 * @param text The text to segment
 * @returns Array of text segments with their script types
 */
export function segmentText(text: string): TextSegment[] {
	if (!text) return [];

	const segments: TextSegment[] = [];
	let segStart = 0;
	let currentType: 'chinese' | 'latin' | 'other' | null = null;

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		let step = 1;
		let cp = code;
		if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
			const fullCp = text.codePointAt(i);
			if (fullCp !== undefined && fullCp > 0xFFFF) {
				cp = fullCp;
				step = 2;
			}
		}
		const type = getScriptTypeByCode(code, cp);

		if (currentType === null) {
			currentType = type;
			segStart = i;
		} else if (type !== currentType) {
			segments.push({ text: text.slice(segStart, i), type: currentType });
			segStart = i;
			currentType = type;
		}
		if (step === 2) i++;
	}

	if (currentType !== null && segStart < text.length) {
		segments.push({ text: text.slice(segStart), type: currentType });
	}

	return segments;
}

/**
 * Gets the first letter of each pinyin word for Chinese characters
 * and preserves Latin characters. This is crucial for filtering Chinese text.
 *
 * This function supports filtering by pinyin first letters and mixed Chinese-English text.
 *
 * Examples:
 * - "华夏恒生ETF联接A" → "hxhsetflja"
 * - "中证500ETF" → "zz500etf"
 * - "Alipay转账" → "alipayzz"
 * - "招商银行App" → "zsyhapp"
 *
 * @param text The text to process
 * @returns A string with pinyin first letters and preserved Latin text
 */
export function getPinyinFirstLetters(text: string): string {
	if (!text) return '';

	// Segment the text by script type
	const segments = segmentText(text);

	// Process each segment based on its type
	let result = '';

	for (const segment of segments) {
		if (segment.type === 'chinese') {
			// For Chinese characters, get pinyin first letters
			const pinyinSegment = pinyin(segment.text, { toneType: 'none', type: 'array' });
			for (const p of pinyinSegment) {
				if (p && p.length > 0) {
					result += p[0]?.toLowerCase() || '';
				}
			}
		} else if (segment.type === 'latin') {
			// For Latin script, preserve the characters
			result += segment.text.toLowerCase();
		} else if (segment.type === 'other' && segment.text.trim()) {
			// Handle other scripts/punctuation if needed
			// For spaces, add them only if meaningful
			if (!/^\s+$/.test(segment.text)) {
				result += segment.text;
			}
		}
	}

	return result;
}

/**
 * Processes a Chinese text segment to generate filter variations
 * Creates different representations of the text for flexible filtering
 *
 * @param text The Chinese text to process
 * @returns Array of filter strings for the Chinese text
 */
export function processChineseSegment(text: string): string[] {
	const pinyinArr = pinyin(text, { toneType: 'none', type: 'array' });
	let pinyinFull = '';
	let pinyinFirstLetters = '';
	for (let i = 0; i < pinyinArr.length; i++) {
		const p = pinyinArr[i]!.toLowerCase();
		pinyinFull += p;
		if (p.length > 0) {
			pinyinFirstLetters += p[0]!;
		}
	}
	return [pinyinFull, pinyinFirstLetters];
}

/**
 * Builds Chinese acronyms from the item label, segmenting by script type
 */
export function buildChineseAcronyms(itemLabel: string): { chineseAcronym: string; segmentAcronyms: string[] } {
	let chineseAcronym = '';
	const segmentAcronyms: string[] = [];

	const segments = segmentText(itemLabel);

	// Process each segment to build acronyms
	for (const segment of segments) {
		if (segment.type === 'chinese') {
			const segAcronym = pinyin(segment.text, { toneType: 'none', type: 'array' })
				.map(p => p[0]?.toLowerCase() || '')
				.join('');

			chineseAcronym += segAcronym;
			segmentAcronyms.push(segAcronym);
		} else if (segment.type === 'latin') {
			// For Latin segments, include them as-is for matching
			chineseAcronym += segment.text.toLowerCase();
			segmentAcronyms.push(segment.text.toLowerCase());
		}
	}

	return { chineseAcronym, segmentAcronyms };
}
