export interface SeriesVideo {
	videoId: string;
	title: string;
	thumbnailUrl: string;
	publishedAt: string;
}

export const PUB_COMP_PLAYLIST_ID = "PLGUzEbhe69-s";
export const PUB_COMP_PLAYLIST_URL = `https://www.youtube.com/playlist?list=${PUB_COMP_PLAYLIST_ID}`;

function decodeXmlEntities(text: string): string {
	return text
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'");
}

function dedupeAndSort(items: SeriesVideo[]): SeriesVideo[] {
	const seen = new Set<string>();
	const sorted = [...items].sort((a, b) =>
		(b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""),
	);
	const result: SeriesVideo[] = [];
	for (const item of sorted) {
		if (!item?.videoId || seen.has(item.videoId)) continue;
		seen.add(item.videoId);
		result.push(item);
	}
	return result;
}

async function fetchPlaylistRssFallback(playlistId: string): Promise<SeriesVideo[]> {
	try {
		const res = await fetch(
			`https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`,
			{
				headers: { "User-Agent": "Mozilla/5.0" },
			},
		);
		if (!res.ok) return [];
		const xml = await res.text();
		const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
		const items: SeriesVideo[] = [];

		for (const entry of entries) {
			const videoId = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1]?.trim();
			const rawTitle = entry.match(/<title>([^<]+)<\/title>/)?.[1]?.trim();
			const publishedAt = entry.match(/<published>([^<]+)<\/published>/)?.[1]?.trim() ?? "";
			if (!videoId || !rawTitle) continue;

			items.push({
				videoId,
				title: decodeXmlEntities(rawTitle),
				thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
				publishedAt,
			});
		}

		return dedupeAndSort(items);
	} catch {
		return [];
	}
}

/**
 * Extract a clean card title and optional episode badge (e.g. "Ep. 4")
 * from YouTube series titles like:
 *   "Why Slow Players Make You Rush | The $100 Pub Comp (Ep. 4) — ..."
 */
export function formatSeriesTitle(rawTitle: string): { title: string; episode: string | null } {
	const epMatch = rawTitle.match(/\b(Ep\.?\s*\d+)\b/i);
	const episode = epMatch ? epMatch[1].replace(/\s+/g, " ") : null;

	const pipeIndex = rawTitle.indexOf("|");
	const cleanTitle = pipeIndex > 0 ? rawTitle.slice(0, pipeIndex).trim() : rawTitle.trim();

	return {
		title: cleanTitle || rawTitle.trim(),
		episode,
	};
}

/**
 * Fetch the latest public videos from "The $100 Pub Comp" YouTube playlist.
 *
 * Uses the youtube-shorts plugin's synced Data API cache first (supports
 * playlists of any length and hourly Cloudflare cron updates), and falls back
 * to YouTube's public playlist Atom feed if the plugin cache is empty.
 */
export async function getPubCompVideos(
	locals: unknown,
	limit = 4,
): Promise<{ items: SeriesVideo[]; playlistUrl: string }> {
	let playlistId = PUB_COMP_PLAYLIST_ID;
	try {
		const handler = (locals as { emdash?: { handlePublicPluginApiRoute?: unknown } })?.emdash
			?.handlePublicPluginApiRoute;
		if (typeof handler === "function") {
			const result = await (handler as Function)(
				"youtube-shorts",
				"GET",
				"/series",
				new Request("https://internal/series"),
			).catch(() => null);
			if (result?.success) {
				const data = result.data as { items?: SeriesVideo[]; playlistId?: string };
				if (data?.playlistId) playlistId = data.playlistId;
				const pluginItems = dedupeAndSort(data?.items ?? []);
				if (pluginItems.length > 0) {
					return {
						items: pluginItems.slice(0, limit),
						playlistUrl: `https://www.youtube.com/playlist?list=${playlistId}`,
					};
				}
			}
		}
	} catch {
		// Fall through to public RSS fallback
	}

	const fallbackItems = await fetchPlaylistRssFallback(playlistId);
	return {
		items: fallbackItems.slice(0, limit),
		playlistUrl: `https://www.youtube.com/playlist?list=${playlistId}`,
	};
}
