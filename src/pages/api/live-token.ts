import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { GoogleGenAI, Modality } from "@google/genai";
import {
	buildLiveSystemInstruction,
	type LiveAssistantMode,
} from "../../utils/live-context";

const LIVE_MODEL = "gemini-3.8-live";
const SESSION_DURATION_MS = 5 * 60 * 1000; // 5-minute session cap
const NEW_SESSION_WINDOW_MS = 60 * 1000; // 1 minute to open the WebSocket

function isAllowedOrigin(request: Request, url: URL): boolean {
	const origin = request.headers.get("origin");
	const referer = request.headers.get("referer");
	const expectedOrigin = url.origin;

	if (origin) {
		return origin === expectedOrigin;
	}
	if (referer) {
		try {
			return new URL(referer).origin === expectedOrigin;
		} catch {
			return false;
		}
	}
	// Reject requests with neither Origin nor Referer on POST in production
	return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

function getGeminiApiKey(): string | undefined {
	const cfEnv = env as Record<string, string | undefined> | undefined;
	const processEnv = (globalThis as any)?.process?.env;
	return (
		cfEnv?.GEMINI_API_KEY ||
		import.meta.env.GEMINI_API_KEY ||
		processEnv?.GEMINI_API_KEY
	);
}

export const POST: APIRoute = async ({ request, url }) => {
	if (!isAllowedOrigin(request, url)) {
		return new Response(
			JSON.stringify({ error: "Cross-origin requests are not allowed." }),
			{
				status: 403,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			},
		);
	}

	const apiKey = getGeminiApiKey();
	if (!apiKey) {
		return new Response(
			JSON.stringify({
				error:
					"Voice assistant is not configured yet. Set GEMINI_API_KEY in Cloudflare secrets or .env.",
			}),
			{
				status: 503,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			},
		);
	}

	let mode: LiveAssistantMode = "concierge";
	let productSlug: string | undefined;

	try {
		const body = (await request.json().catch(() => ({}))) as {
			mode?: unknown;
			productSlug?: unknown;
		};
		if (body.mode === "product") {
			mode = "product";
		}
		if (typeof body.productSlug === "string" && /^[a-z0-9-]+$/i.test(body.productSlug)) {
			productSlug = body.productSlug;
		}
	} catch {
		// Fall back to default concierge mode
	}

	try {
		const { systemInstruction, contextLabel } = await buildLiveSystemInstruction(
			mode,
			productSlug,
		);

		const now = Date.now();
		const expireTime = new Date(now + SESSION_DURATION_MS).toISOString();
		const newSessionExpireTime = new Date(now + NEW_SESSION_WINDOW_MS).toISOString();

		const client = new GoogleGenAI({
			apiKey,
			httpOptions: { apiVersion: "v1beta" },
		});

		const token = await client.authTokens.create({
			config: {
				uses: 1,
				expireTime,
				newSessionExpireTime,
				liveConnectConstraints: {
					model: LIVE_MODEL,
					config: {
						responseModalities: [Modality.AUDIO],
						systemInstruction: {
							parts: [{ text: systemInstruction }],
						},
						inputAudioTranscription: {},
						outputAudioTranscription: {},
						speechConfig: {
							voiceConfig: {
								prebuiltVoiceConfig: {
									voiceName: "Aoede",
								},
							},
						},
					},
				},
			},
		});

		if (!token?.name) {
			throw new Error("Gemini did not return an ephemeral token.");
		}

		return new Response(
			JSON.stringify({
				token: token.name,
				model: LIVE_MODEL,
				expiresAt: expireTime,
				maxDurationSeconds: Math.floor(SESSION_DURATION_MS / 1000),
				contextLabel,
			}),
			{
				status: 200,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			},
		);
	} catch (err) {
		console.error("Failed to create Gemini Live ephemeral token:", err);
		return new Response(
			JSON.stringify({
				error: "Could not start a voice session right now. Please try again in a moment.",
			}),
			{
				status: 500,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			},
		);
	}
};
