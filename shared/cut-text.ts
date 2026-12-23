/** The first `max` characters, without half an emoji at the end: some models refuse a request that has one. */
export function cutText(text: string, max: number): string {
	return text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
}
