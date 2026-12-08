import { pinyin } from 'pinyin-pro';
import { hasChineseChar, segmentText } from './completions/chinese-pinyin';

/**
 * Creates filter strings for completion items
 *
 * This function generates multiple variations of the input text
 * to allow fuzzy searching with pinyin support for Chinese characters.
 *
 * @param text The text to create filter strings for
 * @param enablePinyin Whether to enable Chinese pinyin fuzzy filter
 * @returns Space-separated filter strings for the text
 */
/** Fast path for pure non-Chinese text: avoids invoking pinyin-pro altogether. */
function createAsciiFilterString(text: string, originalText: string): string {
	const segments = segmentText(text);
	const variations = new Set<string>([originalText]);
	const wordFirstLetters: string[] = [];
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i]!;
		if (segment.type === 'latin') {
			const { variations: latinVars, firstLetters } = processLatinSegment(segment.text);
			for (let j = 0; j < latinVars.length; j++) variations.add(latinVars[j]!);
			for (let j = 0; j < firstLetters.length; j++) wordFirstLetters.push(firstLetters[j]!);
		}
	}
	if (wordFirstLetters.length > 1) {
		variations.add(wordFirstLetters.join(''));
	}
	return Array.from(variations).join(' ');
}

/**
 * Adds short contiguous substrings (length 2..8) of `base` so partial mixed inputs
 * such as `"hxetf"` match `"华夏ETF联接"`.
 */
function addSubsequencePatterns(variations: Set<string>, base: string): void {
	const maxLen = Math.min(8, base.length);
	for (let i = 0; i < base.length; i++) {
		const maxEnd = Math.min(i + maxLen, base.length);
		for (let j = i + 2; j <= maxEnd; j++) {
			variations.add(base.substring(i, j));
		}
	}
}

export function createFilterString(text: string, enablePinyin: boolean = true): string {
	if (!text) return '';

	const originalText = text.toLowerCase();
	if (!enablePinyin) {
		return originalText;
	}

	if (!hasChineseChar(text)) {
		return createAsciiFilterString(text, originalText);
	}

	// Single-pass segmentation & pinyin conversion: compute pinyin() once per Chinese segment
	const segments = segmentText(text);
	const fullPinyinTokens: string[] = [];
	const processedSegments: string[] = [];
	const wordFirstLetters: string[] = [];
	let enhancedFirstLetters = '';

	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i]!;
		if (segment.type === 'chinese') {
			const pyArr = pinyin(segment.text, { toneType: 'none', type: 'array' });
			let segFull = '';
			let segInitials = '';
			for (let j = 0; j < pyArr.length; j++) {
				const p = pyArr[j]!.toLowerCase();
				if (p.length > 0) {
					fullPinyinTokens.push(p);
					segFull += p;
					const ch0 = p[0]!;
					segInitials += ch0;
					wordFirstLetters.push(ch0);
				}
			}
			if (segFull) processedSegments.push(segFull);
			if (segInitials) {
				processedSegments.push(segInitials);
				enhancedFirstLetters += segInitials;
			}
		} else if (segment.type === 'latin') {
			const { variations, firstLetters } = processLatinSegment(segment.text);
			for (let j = 0; j < variations.length; j++) processedSegments.push(variations[j]!);
			for (let j = 0; j < firstLetters.length; j++) wordFirstLetters.push(firstLetters[j]!);
			const lowerLatin = segment.text.toLowerCase();
			enhancedFirstLetters += lowerLatin;
			fullPinyinTokens.push(lowerLatin);
		} else if (segment.type === 'other' && segment.text.trim()) {
			enhancedFirstLetters += segment.text;
		}
	}

	const fullPinyin = fullPinyinTokens.join(' ');
	const combinedFirstLetters = wordFirstLetters.join('');

	const uniqueVariations = new Set<string>();
	uniqueVariations.add(originalText);
	if (enhancedFirstLetters) uniqueVariations.add(enhancedFirstLetters);
	if (fullPinyin) uniqueVariations.add(fullPinyin);
	if (combinedFirstLetters) uniqueVariations.add(combinedFirstLetters);
	for (let i = 0; i < processedSegments.length; i++) {
		uniqueVariations.add(processedSegments[i]!);
	}
	addSubsequencePatterns(uniqueVariations, enhancedFirstLetters);

	return Array.from(uniqueVariations).join(' ');
}

/**
 * Processes a Latin text segment to generate filter variations
 * Handles English/Latin text to support acronym-based filtering
 *
 * @param text The Latin text to process
 * @returns Object with filter strings and first letters of words
 */
export function processLatinSegment(text: string): { variations: string[]; firstLetters: string[] } {
	const variations: string[] = [];
	const firstLetters: string[] = [];

	// 1. Add the whole segment (all lowercase)
	const latinSegment = text.toLowerCase();
	variations.push(latinSegment);

	// 2. Split by word boundaries and get first letters
	const words = latinSegment.split(/[\s_-]+/).filter(w => w.length > 0);
	if (words.length > 1) {
		// If multiple words, add first letter of each (acronym)
		const acronym = words.map(w => w[0]!).join('');
		variations.push(acronym);
		firstLetters.push(...words.map(w => w[0]!));
	} else if (words.length === 1) {
		// If single word, just add first letter to firstLetters
		firstLetters.push(words[0]![0]!);
	}

	return { variations, firstLetters };
}

/**
 * Creates filter text for ASCII-only symbols (account names, etc.)
 * Handles suffix matching for account names with colons
 *
 * @param text The ASCII text to create filter text for
 * @returns Filter text string
 */
export function createAsciiFilterText(text: string): string {
	if (!text) return '';

	let filterText = text;
	const matches = text.match(/:[^:]+/g);
	if (matches && matches.length > 0) {
		// Make a copy to avoid modifying the original array
		let processedMatches = matches;
		if (processedMatches.length === 1) {
			// Make the suffix appear twice to boost the score when it is a one level account
			processedMatches = [processedMatches[0], processedMatches[0]];
		}
		// Boost the score of suffixes match
		processedMatches.forEach(suffix => {
			filterText = `${text[0]}${suffix} ${filterText}`;
		});
	}
	return filterText;
}
