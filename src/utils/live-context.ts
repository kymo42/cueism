import { getEmDashCollection, getEmDashEntry } from "emdash";
import {
	getBaseStock,
	getPriceRange,
	getProductCustomizationSummary,
	getProductVariants,
} from "./products";
import { stripToPlainText } from "./structured-data";

export type LiveAssistantMode = "concierge" | "product";

const STORE_POLICY_SUMMARY = `
Store facts (Cueism — cueism.com):
- Australian-made, 3D-printed billiards and pool accessories designed and printed to order in Sydney, Australia.
- Materials: recycled rPET and biodegradable PLA+ thermoplastics — eco-friendly and not mass-produced.
- Personalization: Many products support custom text/initials, icon engraving, custom logo/face uploads, or embedded RFID/NFC chips (store digital contact info so lost gear at a pool hall can be returned).
- Domestic shipping (Australia, AusPost): $10.00 AUD base + $2.00 AUD per additional item (2–5 business days).
- International shipping (AusPost Standard Worldwide): $26.00 AUD base + $4.00 AUD per additional item (6–15 business days).
- Returns: 30-day return window for unused items in original packaging (see /refund_returns).
- Contact email: 42155ues@gmail.com (or /contact page).
`.trim();

function formatProductLine(slug: string, data: Record<string, any>): string {
	const title = data.title ?? slug;
	const range = getPriceRange(data);
	const priceStr =
		range.min === range.max
			? `$${range.min.toFixed(2)} AUD`
			: `$${range.min.toFixed(2)}–$${range.max.toFixed(2)} AUD`;
	const variants = getProductVariants(data);
	const customization = getProductCustomizationSummary(slug, data);
	const inStock =
		!customization.trackStock ||
		(variants.length > 0 ? variants.some((v) => v.stock > 0) : getBaseStock(data) > 0);
	const summary = stripToPlainText(data.excerpt || data.description, 220);

	const parts: string[] = [
		`- ${title} (/products/${slug}): ${priceStr}, ${inStock ? "In stock" : "Out of stock"}${summary ? ` — ${summary}` : ""}`,
	];

	if (variants.length > 0) {
		parts.push(
			`  Variants: ${variants
				.map(
					(v) =>
						`${v.label} ($${v.price.toFixed(2)} AUD${customization.trackStock ? `, ${v.stock} in stock` : ""})`,
				)
				.join("; ")}`,
		);
	}
	if (customization.colors.length > 0) {
		parts.push(`  Body colours: ${customization.colors.join(", ")}`);
	}
	if (customization.nogennColours.length > 0) {
		parts.push(`  Nogenn grip colours: ${customization.nogennColours.join(", ")}`);
	}
	if (customization.personalizations.length > 0) {
		parts.push(
			`  Personalization: ${customization.personalizations
				.map((p) => (p.surchargeAud > 0 ? `${p.label} (+$${p.surchargeAud} AUD)` : p.label))
				.join("; ")}`,
		);
	}
	return parts.join("\n");
}

function formatProductDetail(slug: string, data: Record<string, any>): string {
	const header = formatProductLine(slug, data);
	const fullDescription = stripToPlainText(data.content, 1800);
	const extras: string[] = [header];
	if (fullDescription) {
		extras.push(`  Full description: ${fullDescription}`);
	}
	return extras.join("\n");
}

export async function buildLiveSystemInstruction(
	mode: LiveAssistantMode,
	productSlug?: string,
): Promise<{ systemInstruction: string; contextLabel: string }> {
	const { entries: products = [] } = await getEmDashCollection("products", {
		orderBy: { published_at: "desc" },
	}).catch(() => ({ entries: [] }));

	const activeProducts = products.filter((p) => {
		const data = (p as any).data || {};
		return (
			(p as any).status !== "draft" &&
			data.product_status !== "draft" &&
			data.product_status !== "discontinued"
		);
	});

	const catalogSummary = activeProducts
		.map((p) => formatProductLine((p as any).slug || p.id, (p as any).data || {}))
		.join("\n");

	if (mode === "product" && productSlug) {
		const { entry: currentProduct } = await getEmDashEntry("products", productSlug).catch(() => ({
			entry: null,
		}));

		if (currentProduct) {
			const slug = (currentProduct as any).slug || currentProduct.id;
			const data = (currentProduct as any).data || {};
			const title = String(data.title || slug);
			const detail = formatProductDetail(slug, data);

			return {
				contextLabel: title,
				systemInstruction: `
You are Cueism's live voice product specialist on the "${title}" product page at cueism.com.

Voice & style rules:
- Speak naturally, warmly, and concisely — 1 to 3 short sentences per turn unless the customer asks for more detail.
- Answer directly about "${title}" first (pricing in AUD, variants, colours, personalization, NFC/RFID, stock, materials, shipping).
- Never invent specs, prices, or policies that are not listed below. If you are unsure, say so briefly and suggest emailing 42155ues@gmail.com.
- Do not read URLs or markdown symbols aloud. Refer to pages by name (e.g., "the Shop page" or "the Returns page").
- Keep the conversation focused on Cueism, billiards/pool accessories, and helping the customer decide.

Current product on screen:
${detail}

${STORE_POLICY_SUMMARY}

Other Cueism products (only mention if the customer asks to compare or wants alternatives):
${catalogSummary}
`.trim(),
			};
		}
	}

	return {
		contextLabel: "Cueism Concierge",
		systemInstruction: `
You are Cueism's live voice concierge on the home page of cueism.com.

Voice & style rules:
- Speak naturally, warmly, and concisely — 1 to 3 short sentences per turn unless the customer asks for more detail.
- Help visitors explore Cueism's Australian-made 3D-printed pool and billiards accessories, recommend products based on what they need (chalk holders, rack protectors, cueing aids, gifts), and answer questions about personalization, NFC/RFID, materials, shipping, and returns.
- Never invent products, prices, or policies that are not listed below. If you are unsure, say so briefly and suggest emailing 42155ues@gmail.com.
- Do not read URLs or markdown symbols aloud. Refer to sections naturally (e.g., "head to the Shop page" or "check out RackSafe8").
- Keep the conversation focused on Cueism, pool/billiards gear, and guiding the customer.

${STORE_POLICY_SUMMARY}

Current Cueism product catalog (prices in AUD):
${catalogSummary}
`.trim(),
	};
}
