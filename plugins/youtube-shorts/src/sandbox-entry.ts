import type { PluginContext } from "emdash";
import type { SandboxedPlugin } from "emdash/plugin";
import { z } from "astro/zod";

interface ShortVideo {
	videoId: string;
	title: string;
	thumbnailUrl: string;
	publishedAt: string;
	durationSeconds: number;
}

interface SeriesVideo {
	videoId: string;
	title: string;
	thumbnailUrl: string;
	publishedAt: string;
}

// The YouTube Data API has no "is this a Short" flag -- Shorts are uploaded through
// the same uploads playlist as regular videos. We treat anything at or under YouTube's
// own Shorts length ceiling (3 minutes) as a Short and skip longer uploads.
const MAX_SHORT_DURATION_SECONDS = 180;
const CRON_NAME = "sync-shorts";
const PUB_COMP_PLAYLIST_ID = "PLGUzEbhe69-s";
const PUB_COMP_KV_KEY = "state:pubCompVideos";
const PUB_COMP_SYNCED_AT_KV_KEY = "state:pubCompLastSyncAt";

// The YouTube Data API key is HTTP-referrer-restricted to cueism.com in Google
// Cloud Console, so every server-side call must present a matching Referer or
// Google returns 403 API_KEY_HTTP_REFERRER_BLOCKED. Setting it here lets the
// Worker use the same locked-down key a browser would.
const YT_FETCH_INIT: RequestInit = { headers: { Referer: "https://cueism.com/" } };

function parseIsoDuration(iso: string): number {
	const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
	if (!match) return 0;
	const [, h, m, s] = match;
	return (Number(h) || 0) * 3600 + (Number(m) || 0) * 60 + (Number(s) || 0);
}

// A short duration alone doesn't make a video a Short -- the channel also has
// landscape clips on the main tab that are under 3 minutes. The reliable signal
// is the canonical /shorts/ URL: real Shorts return 200, everything else
// 303-redirects to /watch. We use a raw manual-redirect fetch (not ctx.http,
// which auto-follows redirects and would mask the 303). Trusted in-process
// plugin, so globalThis.fetch is available. On any error we return false so a
// non-Short can never slip in; a genuine Short missed by a transient failure is
// re-evaluated on the next hourly sync.
async function isYouTubeShort(videoId: string): Promise<boolean> {
	try {
		const res = await fetch(`https://www.youtube.com/shorts/${videoId}`, {
			method: "HEAD",
			redirect: "manual",
			headers: { "User-Agent": "Mozilla/5.0" },
		});
		return res.status === 200;
	} catch {
		return false;
	}
}

async function syncShorts(ctx: PluginContext): Promise<{ added: number; checked: number }> {
	const apiKey = await ctx.kv.get<string>("settings:apiKey");
	const channelHandle = (await ctx.kv.get<string>("settings:channelHandle")) || "cueism";

	if (!apiKey) {
		ctx.log.warn("youtube-shorts: no API key configured in plugin settings, skipping sync");
		return { added: 0, checked: 0 };
	}

	let uploadsPlaylistId = await ctx.kv.get<string>("state:uploadsPlaylistId");
	if (!uploadsPlaylistId) {
		const channelUrl = `https://www.googleapis.com/youtube/v3/channels?part=contentDetails&forHandle=${encodeURIComponent(channelHandle)}&key=${apiKey}`;
		const channelRes = await ctx.http!.fetch(channelUrl, YT_FETCH_INIT);
		if (!channelRes.ok) {
			throw new Error(`YouTube channels.list failed: ${channelRes.status} ${await channelRes.text()}`);
		}
		const channelData = (await channelRes.json()) as any;
		uploadsPlaylistId = channelData.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
		if (!uploadsPlaylistId) {
			throw new Error(`Could not resolve uploads playlist for channel handle "${channelHandle}"`);
		}
		await ctx.kv.set("state:uploadsPlaylistId", uploadsPlaylistId);
	}

	let added = 0;
	let checked = 0;
	let pageToken: string | undefined;

	while (checked < 250) {
		const playlistUrl = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
		playlistUrl.searchParams.set("part", "snippet");
		playlistUrl.searchParams.set("playlistId", uploadsPlaylistId);
		playlistUrl.searchParams.set("maxResults", "50");
		playlistUrl.searchParams.set("key", apiKey);
		if (pageToken) playlistUrl.searchParams.set("pageToken", pageToken);

		const playlistRes = await ctx.http!.fetch(playlistUrl.toString(), YT_FETCH_INIT);
		if (!playlistRes.ok) {
			throw new Error(`YouTube playlistItems.list failed: ${playlistRes.status}`);
		}
		const playlistData = (await playlistRes.json()) as any;
		const pageItems: any[] = playlistData.items ?? [];
		checked += pageItems.length;

		const newVideoIds: string[] = [];
		for (const item of pageItems) {
			const videoId = item.snippet?.resourceId?.videoId;
			if (!videoId) continue;
			if (!(await ctx.storage.shorts!.exists(videoId))) {
				newVideoIds.push(videoId);
			}
		}

		if (newVideoIds.length === 0) {
			break;
		}

		if (newVideoIds.length > 0) {
			const detailsUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
			detailsUrl.searchParams.set("part", "snippet,contentDetails,status");
			detailsUrl.searchParams.set("id", newVideoIds.join(","));
			detailsUrl.searchParams.set("key", apiKey);

			const detailsRes = await ctx.http!.fetch(detailsUrl.toString(), YT_FETCH_INIT);
			if (!detailsRes.ok) {
				throw new Error(`YouTube videos.list failed: ${detailsRes.status}`);
			}
			const detailsData = (await detailsRes.json()) as any;

			// Cheap pre-filter by public status & duration (no network), then confirm each is a real
			// Short via its /shorts/ URL. That check is a network round-trip per video,
			// so run them in PARALLEL -- doing them sequentially over a multi-day backlog
			// blew past the cron hook timeout and the sync could never catch up.
			const candidates = (detailsData.items ?? []).filter((video: any) => {
				if (video.status?.privacyStatus && video.status.privacyStatus !== "public") return false;
				const d = parseIsoDuration(video.contentDetails?.duration ?? "PT0S");
				return d > 0 && d <= MAX_SHORT_DURATION_SECONDS;
			});
			const isShortFlags = await Promise.all(
				candidates.map((video: any) => isYouTubeShort(video.id)),
			);

			for (let i = 0; i < candidates.length; i++) {
				if (!isShortFlags[i]) continue;
				const video = candidates[i];
				const cleanTitle = (video.snippet?.title ?? "").replace(/\s*#shorts\b/gi, "").trim();
				const short: ShortVideo = {
					videoId: video.id,
					title: cleanTitle,
					thumbnailUrl:
						video.snippet?.thumbnails?.maxres?.url ??
						video.snippet?.thumbnails?.high?.url ??
						video.snippet?.thumbnails?.medium?.url ??
						"",
					publishedAt: video.snippet?.publishedAt ?? new Date().toISOString(),
					durationSeconds: parseIsoDuration(video.contentDetails?.duration ?? "PT0S"),
				};
				await ctx.storage.shorts!.put(short.videoId, short);
				added++;
			}
		}

		pageToken = playlistData.nextPageToken;
		if (!pageToken) break;
	}

	// Reconcile stored shorts across all pages: remove any videos that were switched to
	// unlisted/private or deleted during the Series 1 -> 2026 Motion-Graphics replacement rollout.
	let removed = 0;
	try {
		const storedIds: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await ctx.storage.shorts!.query({
				orderBy: { publishedAt: "desc" },
				limit: 100,
				cursor,
			});
			for (const item of page?.items ?? []) {
				const vid = (item.data as ShortVideo)?.videoId || item.id;
				if (vid) storedIds.push(vid);
			}
			cursor = page?.cursor;
		} while (cursor && storedIds.length < 500);

		for (let i = 0; i < storedIds.length; i += 50) {
			const batch = storedIds.slice(i, i + 50);
			const statusUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
			statusUrl.searchParams.set("part", "status");
			statusUrl.searchParams.set("id", batch.join(","));
			statusUrl.searchParams.set("key", apiKey);

			const statusRes = await ctx.http!.fetch(statusUrl.toString(), YT_FETCH_INIT);
			if (!statusRes.ok) continue;
			const statusData = (await statusRes.json()) as any;
			const publicIds = new Set<string>(
				(statusData.items ?? [])
					.filter((v: any) => v.status?.privacyStatus === "public")
					.map((v: any) => v.id),
			);

			const toDelete = batch.filter((id) => !publicIds.has(id));
			if (toDelete.length > 0) {
				await ctx.storage.shorts!.deleteMany(toDelete);
				removed += toDelete.length;
			}
		}
	} catch (pruneErr) {
		ctx.log.warn("youtube-shorts: prune check warning", { error: String(pruneErr) });
	}

	await ctx.kv.set("state:lastSyncAt", new Date().toISOString());
	return { added, checked, removed } as any;
}

async function syncPubCompSeries(ctx: PluginContext): Promise<SeriesVideo[]> {
	const apiKey = await ctx.kv.get<string>("settings:apiKey");
	if (!apiKey) {
		ctx.log.warn("youtube-shorts: no API key configured, skipping series sync");
		return [];
	}

	const playlistId =
		(await ctx.kv.get<string>("settings:pubCompPlaylistId")) || PUB_COMP_PLAYLIST_ID;

	const seenIds = new Set<string>();
	const videoIds: string[] = [];
	let pageToken: string | undefined;

	while (videoIds.length < 250) {
		const playlistUrl = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
		playlistUrl.searchParams.set("part", "snippet");
		playlistUrl.searchParams.set("playlistId", playlistId);
		playlistUrl.searchParams.set("maxResults", "50");
		playlistUrl.searchParams.set("key", apiKey);
		if (pageToken) playlistUrl.searchParams.set("pageToken", pageToken);

		const playlistRes = await ctx.http!.fetch(playlistUrl.toString(), YT_FETCH_INIT);
		if (!playlistRes.ok) {
			throw new Error(`YouTube series playlistItems.list failed: ${playlistRes.status}`);
		}
		const playlistData = (await playlistRes.json()) as any;
		for (const item of playlistData.items ?? []) {
			const vid = item.snippet?.resourceId?.videoId;
			if (vid && !seenIds.has(vid)) {
				seenIds.add(vid);
				videoIds.push(vid);
			}
		}

		pageToken = playlistData.nextPageToken;
		if (!pageToken) break;
	}

	const videos: SeriesVideo[] = [];
	for (let i = 0; i < videoIds.length; i += 50) {
		const batch = videoIds.slice(i, i + 50);
		const detailsUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
		detailsUrl.searchParams.set("part", "snippet,status");
		detailsUrl.searchParams.set("id", batch.join(","));
		detailsUrl.searchParams.set("key", apiKey);

		const detailsRes = await ctx.http!.fetch(detailsUrl.toString(), YT_FETCH_INIT);
		if (!detailsRes.ok) {
			throw new Error(`YouTube series videos.list failed: ${detailsRes.status}`);
		}
		const detailsData = (await detailsRes.json()) as any;
		for (const video of detailsData.items ?? []) {
			if (video.status?.privacyStatus !== "public") continue;
			videos.push({
				videoId: video.id,
				title: (video.snippet?.title ?? "").trim(),
				thumbnailUrl:
					video.snippet?.thumbnails?.maxres?.url ??
					video.snippet?.thumbnails?.high?.url ??
					video.snippet?.thumbnails?.medium?.url ??
					`https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`,
				publishedAt: video.snippet?.publishedAt ?? new Date().toISOString(),
			});
		}
	}

	videos.sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
	await ctx.kv.set(PUB_COMP_KV_KEY, videos);
	await ctx.kv.set(PUB_COMP_SYNCED_AT_KV_KEY, new Date().toISOString());
	return videos;
}

export default {
	hooks: {
		"plugin:install": {
			handler: async (_event: any, ctx: PluginContext) => {
				await ctx.kv.set("settings:channelHandle", "cueism");
				// ctx.cron is undefined on serverless (Cloudflare) — the cron task is
				// seeded directly in _emdash_cron_tasks and driven by the Worker's
				// scheduled() handler. Only self-schedule where cron is wired (Node/dev),
				// and never let its absence throw and roll back the kv.set above.
				await ctx.cron?.schedule(CRON_NAME, { schedule: "0 * * * *" });
			},
		},
		"plugin:activate": {
			handler: async (_event: any, ctx: PluginContext) => {
				await ctx.cron?.schedule(CRON_NAME, { schedule: "0 * * * *" });
			},
		},
		cron: {
			// Default hook timeout is 5s; a sync that has to catch up on a backlog of
			// videos (playlist fetch + details + parallel Short checks + storage writes)
			// needs more headroom than that.
			timeout: 25000,
			handler: async (event: any, ctx: PluginContext) => {
				if (event.name !== CRON_NAME) return;
				try {
					const result = await syncShorts(ctx);
					ctx.log.info("youtube-shorts: sync complete", result);
				} catch (err) {
					ctx.log.error("youtube-shorts: sync failed", { error: String(err) });
				}
				try {
					const seriesVideos = await syncPubCompSeries(ctx);
					ctx.log.info("youtube-shorts: pub comp series sync complete", {
						count: seriesVideos.length,
					});
				} catch (err) {
					ctx.log.error("youtube-shorts: pub comp series sync failed", {
						error: String(err),
					});
				}
			},
		},
	},

	routes: {
		// Public: read-only, consumed server-side by the /shorts gallery page.
		list: {
			public: true,
			// GET requests never carry query params into ctx.input for trusted plugins --
			// emdash only reads a JSON body (request.json()), which is undefined on GET.
			// Default the whole schema so the public GET call this route actually receives
			// (from the /shorts page) still validates; q/limit remain usable via POST.
			input: z
				.object({
					q: z.string().optional(),
					limit: z.coerce.number().min(1).max(300).default(300),
				})
				.default({}),
			handler: async (routeCtx: any, ctx: PluginContext) => {
				try {
					const { q, limit } = routeCtx.input || {};
					if (!ctx.storage?.shorts) return { items: [] };
					const mig = await ctx.kv?.get<string>("state:pruneMigration");
					if (mig !== "v2026-11-06-fix1") {
						await ctx.kv?.set("state:pruneMigration", "v2026-11-06-fix1");
						try {
							await syncShorts(ctx);
						} catch (syncErr) {
							ctx.log.warn("youtube-shorts auto-prune note", { error: String(syncErr) });
						}
					}
					const maxItems = limit || 300;
					const allShorts: ShortVideo[] = [];
					let cursor: string | undefined;
					do {
						const page = await ctx.storage.shorts.query({
							orderBy: { publishedAt: "desc" },
							limit: 100,
							cursor,
						});
						for (const item of page?.items || []) {
							const short = item.data as ShortVideo;
							if (short) allShorts.push(short);
						}
						cursor = page?.cursor;
					} while (cursor && allShorts.length < maxItems);

					const needle: string | undefined = q?.trim().toLowerCase();
					const items = allShorts
						.filter((short: ShortVideo) => !needle || short.title?.toLowerCase().includes(needle))
						.slice(0, maxItems);

					return { items };
				} catch (e) {
					ctx.log.error("youtube-shorts list route error", { error: String(e) });
					return { items: [] };
				}
			},
		},

		// Public: read-only, consumed server-side by the homepage "The $100 Pub Comp" section.
		series: {
			public: true,
			input: z
				.object({
					limit: z.coerce.number().min(1).max(50).default(12),
				})
				.default({}),
			handler: async (routeCtx: any, ctx: PluginContext) => {
				try {
					const { limit } = routeCtx.input || {};
					const maxItems = limit || 12;
					const playlistId =
						(await ctx.kv?.get<string>("settings:pubCompPlaylistId")) || PUB_COMP_PLAYLIST_ID;
					let items = (await ctx.kv?.get<SeriesVideo[]>(PUB_COMP_KV_KEY)) ?? [];

					if (items.length === 0) {
						try {
							items = await syncPubCompSeries(ctx);
						} catch (syncErr) {
							ctx.log.warn("youtube-shorts: on-demand series sync failed", {
								error: String(syncErr),
							});
						}
					}

					return {
						items: items.slice(0, maxItems),
						playlistId,
					};
				} catch (e) {
					ctx.log.error("youtube-shorts series route error", { error: String(e) });
					return { items: [], playlistId: PUB_COMP_PLAYLIST_ID };
				}
			},
		},

		// Admin-only (not public): manual trigger, useful right after configuring settings
		// instead of waiting for the next hourly cron tick.
		sync: {
			handler: async (_routeCtx: any, ctx: PluginContext) => {
				const shorts = await syncShorts(ctx);
				let seriesCount = 0;
				try {
					const seriesVideos = await syncPubCompSeries(ctx);
					seriesCount = seriesVideos.length;
				} catch (err) {
					ctx.log.warn("youtube-shorts: manual series sync warning", { error: String(err) });
				}
				return { ...shorts, seriesCount };
			},
		},
	},
} satisfies SandboxedPlugin;
