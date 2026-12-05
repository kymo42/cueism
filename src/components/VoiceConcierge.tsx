import React, { useCallback, useEffect, useRef, useState } from "react";
import { GoogleGenAI, Modality, type LiveServerMessage } from "@google/genai";

export interface VoiceConciergeProps {
	mode: "concierge" | "product";
	productSlug?: string;
	productTitle?: string;
}

type ConnectionState = "idle" | "connecting" | "connected" | "error";

interface TranscriptItem {
	id: number;
	role: "user" | "assistant";
	text: string;
}

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;

const PCM_WORKLET_SOURCE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this._buffer = [];
		this._ratio = sampleRate / ${INPUT_SAMPLE_RATE};
		this._cursor = 0;
	}
	process(inputs) {
		const input = inputs[0]?.[0];
		if (!input || input.length === 0) return true;
		while (this._cursor < input.length) {
			const idx = Math.floor(this._cursor);
			const sample = Math.max(-1, Math.min(1, input[idx]));
			this._buffer.push(sample < 0 ? sample * 0x8000 : sample * 0x7fff);
			this._cursor += this._ratio;
		}
		this._cursor -= input.length;

		if (this._buffer.length >= 1600) {
			const pcm = new Int16Array(this._buffer.splice(0, 1600));
			this.port.postMessage(pcm.buffer, [pcm.buffer]);
		}
		return true;
	}
}
registerProcessor("cueism-pcm-capture", PcmCaptureProcessor);
`;

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

function base64ToInt16(base64: string): Int16Array {
	const binary = atob(base64);
	const len = binary.length;
	const bytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

function formatTimer(seconds: number): string {
	const clamped = Math.max(0, seconds);
	const mins = Math.floor(clamped / 60);
	const secs = clamped % 60;
	return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export default function VoiceConcierge({
	mode,
	productSlug,
	productTitle,
}: VoiceConciergeProps) {
	const [isOpen, setIsOpen] = useState(false);
	const [status, setStatus] = useState<ConnectionState>("idle");
	const [isMuted, setIsMuted] = useState(false);
	const [isAssistantSpeaking, setIsAssistantSpeaking] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [secondsLeft, setSecondsLeft] = useState<number>(300);
	const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
	const [textInput, setTextInput] = useState("");

	const sessionRef = useRef<Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null>(null);
	const mediaStreamRef = useRef<MediaStream | null>(null);
	const captureCtxRef = useRef<AudioContext | null>(null);
	const workletNodeRef = useRef<AudioWorkletNode | null>(null);
	const workletUrlRef = useRef<string | null>(null);
	const playbackCtxRef = useRef<AudioContext | null>(null);
	const nextPlayTimeRef = useRef<number>(0);
	const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
	const isMutedRef = useRef<boolean>(false);
	const countdownTimerRef = useRef<number | null>(null);
	const transcriptEndRef = useRef<HTMLDivElement | null>(null);
	const nextTranscriptIdRef = useRef<number>(1);

	const clearPlaybackQueue = useCallback(() => {
		for (const source of activeSourcesRef.current) {
			try {
				source.stop();
				source.disconnect();
			} catch {
				// Ignore already-stopped nodes
			}
		}
		activeSourcesRef.current.clear();
		if (playbackCtxRef.current) {
			nextPlayTimeRef.current = playbackCtxRef.current.currentTime;
		} else {
			nextPlayTimeRef.current = 0;
		}
		setIsAssistantSpeaking(false);
	}, []);

	const schedulePcmPlayback = useCallback((base64Pcm: string) => {
		const ctx = playbackCtxRef.current;
		if (!ctx) return;

		if (ctx.state === "suspended") {
			void ctx.resume();
		}

		const int16 = base64ToInt16(base64Pcm);
		if (int16.length === 0) return;

		const float32 = new Float32Array(int16.length);
		for (let i = 0; i < int16.length; i++) {
			float32[i] = int16[i] / 0x8000;
		}

		const audioBuffer = ctx.createBuffer(1, float32.length, OUTPUT_SAMPLE_RATE);
		audioBuffer.getChannelData(0).set(float32);

		const source = ctx.createBufferSource();
		source.buffer = audioBuffer;
		source.connect(ctx.destination);

		const now = ctx.currentTime;
		const startAt = Math.max(now + 0.02, nextPlayTimeRef.current);
		nextPlayTimeRef.current = startAt + audioBuffer.duration;

		activeSourcesRef.current.add(source);
		setIsAssistantSpeaking(true);

		source.onended = () => {
			activeSourcesRef.current.delete(source);
			if (activeSourcesRef.current.size === 0) {
				setIsAssistantSpeaking(false);
			}
		};

		source.start(startAt);
	}, []);

	const appendTranscript = useCallback((role: "user" | "assistant", chunk: string) => {
		const trimmed = chunk;
		if (!trimmed) return;
		setTranscript((prev) => {
			const last = prev[prev.length - 1];
			if (last && last.role === role) {
				const updated = [...prev];
				updated[updated.length - 1] = {
					...last,
					text: `${last.text}${trimmed}`,
				};
				return updated;
			}
			return [
				...prev.slice(-24),
				{
					id: nextTranscriptIdRef.current++,
					role,
					text: trimmed.trimStart(),
				},
			];
		});
	}, []);

	const disconnect = useCallback(() => {
		if (countdownTimerRef.current !== null) {
			window.clearInterval(countdownTimerRef.current);
			countdownTimerRef.current = null;
		}

		clearPlaybackQueue();

		if (workletNodeRef.current) {
			try {
				workletNodeRef.current.disconnect();
			} catch {
				// ignore
			}
			workletNodeRef.current = null;
		}

		if (workletUrlRef.current) {
			URL.revokeObjectURL(workletUrlRef.current);
			workletUrlRef.current = null;
		}

		if (captureCtxRef.current) {
			void captureCtxRef.current.close().catch(() => {});
			captureCtxRef.current = null;
		}

		if (playbackCtxRef.current) {
			void playbackCtxRef.current.close().catch(() => {});
			playbackCtxRef.current = null;
		}

		if (mediaStreamRef.current) {
			for (const track of mediaStreamRef.current.getTracks()) {
				track.stop();
			}
			mediaStreamRef.current = null;
		}

		if (sessionRef.current) {
			try {
				sessionRef.current.close();
			} catch {
				// ignore
			}
			sessionRef.current = null;
		}

		isMutedRef.current = false;
		setIsMuted(false);
		setIsAssistantSpeaking(false);
		setStatus("idle");
	}, [clearPlaybackQueue]);

	const startSession = useCallback(async () => {
		if (status === "connecting" || status === "connected") return;

		setErrorMessage(null);
		setStatus("connecting");
		setTranscript([]);

		try {
			// 1. Request microphone first (must be inside user gesture for mobile Safari/Chrome)
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					echoCancellation: true,
					noiseSuppression: true,
					autoGainControl: true,
					channelCount: 1,
				},
			});
			mediaStreamRef.current = stream;

			// 2. Initialize playback AudioContext during user gesture
			const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
			const playbackCtx = new AudioCtx({ sampleRate: OUTPUT_SAMPLE_RATE });
			playbackCtxRef.current = playbackCtx;
			nextPlayTimeRef.current = playbackCtx.currentTime;

			// 3. Mint short-lived ephemeral token from our Worker endpoint
			const tokenRes = await fetch("/api/live-token", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					mode,
					productSlug: mode === "product" ? productSlug : undefined,
				}),
			});

			const tokenData = (await tokenRes.json().catch(() => ({}))) as {
				token?: string;
				model?: string;
				maxDurationSeconds?: number;
				error?: string;
			};

			if (!tokenRes.ok || !tokenData.token) {
				throw new Error(tokenData.error || "Unable to start voice session.");
			}

			const maxSeconds = tokenData.maxDurationSeconds ?? 300;
			setSecondsLeft(maxSeconds);

			// 4. Connect directly to Gemini Live API using the ephemeral token
			const ai = new GoogleGenAI({
				apiKey: tokenData.token,
				httpOptions: { apiVersion: "v1beta" },
			});

			const session = await ai.live.connect({
				model: tokenData.model || "gemini-3.8-live",
				config: {
					responseModalities: [Modality.AUDIO],
				},
				callbacks: {
					onopen: () => {
						setStatus("connected");
					},
					onmessage: (message: LiveServerMessage) => {
						const content = message.serverContent;
						if (!content) return;

						if (content.interrupted) {
							clearPlaybackQueue();
						}

						if (content.modelTurn?.parts) {
							for (const part of content.modelTurn.parts) {
								if (part.inlineData?.data) {
									schedulePcmPlayback(part.inlineData.data);
								}
							}
						}

						if (content.inputTranscription?.text) {
							appendTranscript("user", content.inputTranscription.text);
						}

						if (content.outputTranscription?.text) {
							appendTranscript("assistant", content.outputTranscription.text);
						}
					},
					onerror: (event: ErrorEvent) => {
						console.error("Gemini Live error:", event);
						setErrorMessage("Voice connection interrupted. Tap Start to reconnect.");
						disconnect();
						setStatus("error");
					},
					onclose: () => {
						disconnect();
					},
				},
			});

			sessionRef.current = session;

			// 5. Stream microphone audio as 16kHz PCM via AudioWorklet
			const captureCtx = new AudioCtx();
			captureCtxRef.current = captureCtx;

			const blob = new Blob([PCM_WORKLET_SOURCE], { type: "application/javascript" });
			const workletUrl = URL.createObjectURL(blob);
			workletUrlRef.current = workletUrl;
			await captureCtx.audioWorklet.addModule(workletUrl);

			const sourceNode = captureCtx.createMediaStreamSource(stream);
			const workletNode = new AudioWorkletNode(captureCtx, "cueism-pcm-capture");
			workletNodeRef.current = workletNode;

			workletNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
				if (isMutedRef.current || !sessionRef.current) return;
				const bytes = new Uint8Array(event.data);
				const base64 = bytesToBase64(bytes);
				try {
					sessionRef.current.sendRealtimeInput({
						audio: {
							data: base64,
							mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}`,
						},
					});
				} catch {
					// Socket may be closing
				}
			};

			sourceNode.connect(workletNode);
			// Connect to a silent gain node so the audio graph stays active without echo
			const silentGain = captureCtx.createGain();
			silentGain.gain.value = 0;
			workletNode.connect(silentGain);
			silentGain.connect(captureCtx.destination);

			// 6. Start 5-minute session countdown
			let remaining = maxSeconds;
			countdownTimerRef.current = window.setInterval(() => {
				remaining -= 1;
				setSecondsLeft(remaining);
				if (remaining <= 0) {
					disconnect();
				}
			}, 1000);
		} catch (err) {
			const message =
				err instanceof Error
					? err.name === "NotAllowedError"
						? "Microphone access was denied. Please allow mic access in your browser to talk."
						: err.message
					: "Could not start voice session.";
			disconnect();
			setErrorMessage(message);
			setStatus("error");
		}
	}, [appendTranscript, clearPlaybackQueue, disconnect, mode, productSlug, schedulePcmPlayback, status]);

	const toggleMute = useCallback(() => {
		const nextMuted = !isMutedRef.current;
		isMutedRef.current = nextMuted;
		setIsMuted(nextMuted);
		if (nextMuted && sessionRef.current) {
			try {
				sessionRef.current.sendRealtimeInput({ audioStreamEnd: true });
			} catch {
				// ignore
			}
		}
	}, []);

	const handleSendText = useCallback(
		(e: React.SyntheticEvent<HTMLFormElement>) => {
			e.preventDefault();
			const trimmed = textInput.trim();
			if (!trimmed || !sessionRef.current) return;
			appendTranscript("user", trimmed);
			try {
				sessionRef.current.sendRealtimeInput({ text: trimmed });
			} catch {
				// ignore
			}
			setTextInput("");
		},
		[appendTranscript, textInput],
	);

	// Auto-scroll transcript
	useEffect(() => {
		transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
	}, [transcript]);

	// Clean up on unmount or Astro view-transition navigation
	useEffect(() => {
		const handleBeforeSwap = () => disconnect();
		document.addEventListener("astro:before-swap", handleBeforeSwap);
		return () => {
			document.removeEventListener("astro:before-swap", handleBeforeSwap);
			disconnect();
		};
	}, [disconnect]);

	const triggerLabel =
		mode === "product" ? "Ask about this product" : "Cueism Voice Concierge";
	const headerTitle =
		mode === "product" && productTitle ? `Ask about ${productTitle}` : "Cueism Concierge";
	const headerSubtitle =
		mode === "product"
			? "Live voice Q&A — sizing, colours, NFC & shipping"
			: "Live voice guide — gear recommendations & shipping";

	return (
		<div className="vc-root" aria-live="polite">
			{isOpen && (
				<section
					className="vc-drawer"
					role="dialog"
					aria-label={headerTitle}
				>
					<header className="vc-header">
						<div className="vc-header-text">
							<div className="vc-title-row">
								<span
									className={`vc-dot ${
										status === "connected"
											? isAssistantSpeaking
												? "vc-dot-speaking"
												: "vc-dot-live"
											: status === "connecting"
												? "vc-dot-connecting"
												: ""
									}`}
									aria-hidden="true"
								/>
								<h2 className="vc-title">{headerTitle}</h2>
							</div>
							<p className="vc-subtitle">{headerSubtitle}</p>
						</div>
						<div className="vc-header-actions">
							{status === "connected" && (
								<span className="vc-timer" title="Remaining session time">
									{formatTimer(secondsLeft)}
								</span>
							)}
							<button
								type="button"
								className="vc-icon-btn"
								onClick={() => {
									disconnect();
									setIsOpen(false);
								}}
								aria-label="Close voice assistant"
							>
								<span className="material-symbols-outlined">close</span>
							</button>
						</div>
					</header>

					<div className="vc-body">
						{errorMessage && (
							<div className="vc-error" role="alert">
								{errorMessage}
							</div>
						)}

						{transcript.length === 0 ? (
							<div className="vc-empty">
								<div className="vc-orb-wrap">
									<div
										className={`vc-orb ${
											status === "connected"
												? isAssistantSpeaking
													? "vc-orb-speaking"
													: "vc-orb-listening"
												: ""
										}`}
									>
										<span className="material-symbols-outlined">
											{status === "connected"
												? isMuted
													? "mic_off"
													: "graphic_eq"
												: "mic"}
										</span>
									</div>
								</div>
								<p className="vc-empty-text">
									{status === "connecting"
										? "Connecting to Cueism Live…"
										: status === "connected"
											? isMuted
												? "Microphone muted. Unmute or type below."
												: "Listening — go ahead and ask a question."
											: mode === "product"
												? `Tap Start Voice to ask about ${productTitle || "this product"}, personalization, or shipping.`
												: "Tap Start Voice to ask for gear recommendations, custom NFC options, or shipping."}
								</p>
							</div>
						) : (
							<div className="vc-transcript">
								{transcript.map((item) => (
									<div
										key={item.id}
										className={`vc-bubble vc-bubble-${item.role}`}
									>
										<span className="vc-bubble-label">
											{item.role === "user" ? "You" : "Cueism"}
										</span>
										<p>{item.text}</p>
									</div>
								))}
								<div ref={transcriptEndRef} />
							</div>
						)}
					</div>

					<footer className="vc-footer">
						{status === "connected" ? (
							<>
								<form className="vc-text-form" onSubmit={handleSendText}>
									<input
										type="text"
										className="vc-text-input"
										placeholder="Or type a question…"
										value={textInput}
										onChange={(e) => setTextInput(e.target.value)}
										aria-label="Type a question"
									/>
									<button
										type="submit"
										className="vc-send-btn"
										disabled={!textInput.trim()}
										aria-label="Send text question"
									>
										<span className="material-symbols-outlined">send</span>
									</button>
								</form>
								<div className="vc-controls">
									<button
										type="button"
										className={`vc-ctrl-btn ${isMuted ? "vc-ctrl-muted" : ""}`}
										onClick={toggleMute}
									>
										<span className="material-symbols-outlined">
											{isMuted ? "mic_off" : "mic"}
										</span>
										<span>{isMuted ? "Unmute" : "Mute"}</span>
									</button>
									<button
										type="button"
										className="vc-ctrl-btn vc-ctrl-end"
										onClick={disconnect}
									>
										<span className="material-symbols-outlined">call_end</span>
										<span>End</span>
									</button>
								</div>
							</>
						) : (
							<button
								type="button"
								className="vc-start-btn"
								onClick={startSession}
								disabled={status === "connecting"}
							>
								<span className="material-symbols-outlined">mic</span>
								<span>
									{status === "connecting" ? "Connecting…" : "Start Voice Chat"}
								</span>
							</button>
						)}
					</footer>
				</section>
			)}

			<button
				type="button"
				className={`vc-fab ${status === "connected" ? "vc-fab-live" : ""}`}
				onClick={() => setIsOpen((prev) => !prev)}
				aria-expanded={isOpen}
				aria-label={triggerLabel}
			>
				<span className="material-symbols-outlined">
					{status === "connected" ? "graphic_eq" : "mic"}
				</span>
				<span className="vc-fab-label">{triggerLabel}</span>
			</button>

			<style>{`
				.vc-root {
					position: fixed;
					right: 1.25rem;
					bottom: 1.25rem;
					z-index: 950;
					display: flex;
					flex-direction: column;
					align-items: flex-end;
					gap: 0.75rem;
					font-family: var(--font-primary);
				}

				.vc-fab {
					display: inline-flex;
					align-items: center;
					gap: 0.5rem;
					padding: 0.75rem 1.15rem;
					border-radius: var(--radius-full);
					border: 1px solid rgba(26, 115, 232, 0.2);
					background: var(--color-accent);
					color: #ffffff;
					font-size: 0.875rem;
					font-weight: 500;
					cursor: pointer;
					box-shadow: var(--shadow-lg);
					transition: var(--transition-fast);
				}

				.vc-fab:hover {
					background: var(--color-accent-hover);
					transform: translateY(-1px);
				}

				.vc-fab-live {
					background: #137333;
					border-color: rgba(19, 115, 51, 0.3);
				}

				.vc-fab-live:hover {
					background: #0d652d;
				}

				.vc-fab .material-symbols-outlined {
					font-size: 1.2rem;
				}

				.vc-drawer {
					width: min(360px, calc(100vw - 2rem));
					max-height: min(520px, calc(100vh - 6.5rem));
					display: flex;
					flex-direction: column;
					background: var(--color-bg-base);
					border: 1px solid var(--color-border);
					border-radius: var(--radius-lg);
					box-shadow: 0 12px 32px rgba(32, 33, 36, 0.22);
					overflow: hidden;
				}

				.vc-header {
					display: flex;
					align-items: flex-start;
					justify-content: space-between;
					gap: 0.5rem;
					padding: 0.9rem 1rem;
					background: var(--color-bg-surface);
					border-bottom: 1px solid var(--color-border-light);
				}

				.vc-header-text {
					min-width: 0;
				}

				.vc-title-row {
					display: flex;
					align-items: center;
					gap: 0.45rem;
				}

				.vc-title {
					font-size: 0.95rem;
					font-weight: 600;
					margin: 0;
					color: var(--color-text-primary);
					white-space: nowrap;
					overflow: hidden;
					text-overflow: ellipsis;
				}

				.vc-subtitle {
					font-size: 0.75rem;
					color: var(--color-text-secondary);
					margin: 0.15rem 0 0;
				}

				.vc-dot {
					width: 8px;
					height: 8px;
					border-radius: 50%;
					background: var(--color-border);
					flex-shrink: 0;
				}

				.vc-dot-connecting {
					background: #f9ab00;
				}

				.vc-dot-live {
					background: #1e8e3e;
				}

				.vc-dot-speaking {
					background: var(--color-accent);
					box-shadow: 0 0 0 4px rgba(26, 115, 232, 0.2);
				}

				.vc-header-actions {
					display: flex;
					align-items: center;
					gap: 0.35rem;
					flex-shrink: 0;
				}

				.vc-timer {
					font-size: 0.75rem;
					font-variant-numeric: tabular-nums;
					color: var(--color-text-secondary);
					background: var(--color-bg-base);
					border: 1px solid var(--color-border-light);
					border-radius: var(--radius-full);
					padding: 0.15rem 0.5rem;
				}

				.vc-icon-btn {
					width: 28px;
					height: 28px;
					border: none;
					border-radius: 50%;
					background: transparent;
					color: var(--color-text-secondary);
					display: inline-flex;
					align-items: center;
					justify-content: center;
					cursor: pointer;
				}

				.vc-icon-btn:hover {
					background: var(--color-bg-hover);
					color: var(--color-text-primary);
				}

				.vc-icon-btn .material-symbols-outlined {
					font-size: 1.1rem;
				}

				.vc-body {
					flex: 1;
					min-height: 190px;
					max-height: 290px;
					overflow-y: auto;
					padding: 1rem;
					display: flex;
					flex-direction: column;
					gap: 0.75rem;
				}

				.vc-error {
					padding: 0.6rem 0.75rem;
					border-radius: var(--radius-md);
					background: #fce8e6;
					color: #a50e0e;
					font-size: 0.8rem;
					line-height: 1.4;
				}

				.vc-empty {
					flex: 1;
					display: flex;
					flex-direction: column;
					align-items: center;
					justify-content: center;
					text-align: center;
					gap: 0.85rem;
					padding: 0.5rem 0.75rem;
				}

				.vc-orb-wrap {
					display: flex;
					align-items: center;
					justify-content: center;
				}

				.vc-orb {
					width: 56px;
					height: 56px;
					border-radius: 50%;
					background: var(--color-bg-surface);
					border: 1px solid var(--color-border);
					color: var(--color-accent);
					display: flex;
					align-items: center;
					justify-content: center;
					transition: var(--transition-base);
				}

				.vc-orb .material-symbols-outlined {
					font-size: 1.65rem;
				}

				.vc-orb-listening {
					background: rgba(30, 142, 62, 0.1);
					border-color: #1e8e3e;
					color: #1e8e3e;
					animation: vc-pulse 1.8s ease-in-out infinite;
				}

				.vc-orb-speaking {
					background: rgba(26, 115, 232, 0.12);
					border-color: var(--color-accent);
					color: var(--color-accent);
					animation: vc-pulse 1s ease-in-out infinite;
				}

				@keyframes vc-pulse {
					0%, 100% { transform: scale(1); }
					50% { transform: scale(1.07); }
				}

				.vc-empty-text {
					font-size: 0.84rem;
					color: var(--color-text-secondary);
					margin: 0;
					max-width: 28ch;
				}

				.vc-transcript {
					display: flex;
					flex-direction: column;
					gap: 0.6rem;
				}

				.vc-bubble {
					padding: 0.55rem 0.75rem;
					border-radius: var(--radius-md);
					font-size: 0.84rem;
					line-height: 1.45;
				}

				.vc-bubble p {
					margin: 0.15rem 0 0;
					color: inherit;
				}

				.vc-bubble-label {
					display: block;
					font-size: 0.7rem;
					font-weight: 600;
					text-transform: uppercase;
					letter-spacing: 0.03em;
					opacity: 0.7;
				}

				.vc-bubble-user {
					align-self: flex-end;
					max-width: 85%;
					background: var(--color-accent);
					color: #ffffff;
				}

				.vc-bubble-assistant {
					align-self: flex-start;
					max-width: 90%;
					background: var(--color-bg-surface);
					color: var(--color-text-primary);
					border: 1px solid var(--color-border-light);
				}

				.vc-footer {
					padding: 0.75rem 1rem 0.9rem;
					border-top: 1px solid var(--color-border-light);
					background: var(--color-bg-base);
					display: flex;
					flex-direction: column;
					gap: 0.6rem;
				}

				.vc-start-btn {
					width: 100%;
					display: inline-flex;
					align-items: center;
					justify-content: center;
					gap: 0.45rem;
					padding: 0.65rem 1rem;
					border: none;
					border-radius: var(--radius-full);
					background: var(--color-accent);
					color: #ffffff;
					font-size: 0.88rem;
					font-weight: 500;
					cursor: pointer;
					transition: var(--transition-fast);
				}

				.vc-start-btn:hover:not(:disabled) {
					background: var(--color-accent-hover);
				}

				.vc-start-btn:disabled {
					opacity: 0.65;
					cursor: wait;
				}

				.vc-text-form {
					display: flex;
					gap: 0.4rem;
				}

				.vc-text-input {
					flex: 1;
					min-width: 0;
					padding: 0.45rem 0.75rem;
					border: 1px solid var(--color-border);
					border-radius: var(--radius-full);
					font-size: 0.82rem;
					font-family: inherit;
					color: var(--color-text-primary);
					background: var(--color-bg-surface);
				}

				.vc-text-input:focus {
					outline: 2px solid rgba(26, 115, 232, 0.25);
					border-color: var(--color-accent);
					background: var(--color-bg-base);
				}

				.vc-send-btn {
					width: 34px;
					height: 34px;
					border: none;
					border-radius: 50%;
					background: var(--color-accent);
					color: #ffffff;
					display: inline-flex;
					align-items: center;
					justify-content: center;
					cursor: pointer;
					flex-shrink: 0;
				}

				.vc-send-btn:disabled {
					opacity: 0.4;
					cursor: default;
				}

				.vc-send-btn .material-symbols-outlined {
					font-size: 1rem;
				}

				.vc-controls {
					display: grid;
					grid-template-columns: 1fr 1fr;
					gap: 0.5rem;
				}

				.vc-ctrl-btn {
					display: inline-flex;
					align-items: center;
					justify-content: center;
					gap: 0.35rem;
					padding: 0.5rem 0.75rem;
					border-radius: var(--radius-full);
					border: 1px solid var(--color-border);
					background: var(--color-bg-base);
					color: var(--color-text-primary);
					font-size: 0.82rem;
					font-weight: 500;
					cursor: pointer;
					transition: var(--transition-fast);
				}

				.vc-ctrl-btn:hover {
					background: var(--color-bg-hover);
				}

				.vc-ctrl-btn .material-symbols-outlined {
					font-size: 1.05rem;
				}

				.vc-ctrl-muted {
					background: #fef7e0;
					border-color: #f9ab00;
					color: #b06000;
				}

				.vc-ctrl-end {
					background: #fce8e6;
					border-color: #f28b82;
					color: #c5221f;
				}

				.vc-ctrl-end:hover {
					background: #fad2cf;
				}

				@media (max-width: 520px) {
					.vc-root {
						right: 0.85rem;
						bottom: 0.85rem;
					}
					.vc-fab-label {
						display: none;
					}
					.vc-fab {
						width: 52px;
						height: 52px;
						padding: 0;
						justify-content: center;
					}
				}
			`}</style>
		</div>
	);
}
