// Pure tests for the vision wire-shape helpers (`src/vision.ts`).
// Covers image value → data URL conversion, the Chat-Completions content
// part assembly, and the per-image token estimate constant.
//
//     npm test
//
// Exits 0 on all-pass, 1 on any failure.

import {
	IMAGE_TOKENS_PER_IMAGE,
	imageValueToDataUrl,
	imagePartToOpenAIContentPart,
	isImagePayload,
	imageBytes,
	MAX_IMAGE_BYTES,
	collectImagesFromContent,
	imageUserMessageParts,
} from "../out/vision.js";

let passed = 0;
let failed = 0;

function assertDeep(label, got, expected) {
	const ok = JSON.stringify(got) === JSON.stringify(expected);
	if (ok) {
		console.log(`  ✓ ${label}`);
		passed++;
	} else {
		console.log(`  ✗ ${label}`);
		console.log(`      expected=${JSON.stringify(expected)}`);
		console.log(`      got     =${JSON.stringify(got)}`);
		failed++;
	}
}

function assertOk(label, cond) {
	if (cond) {
		console.log(`  ✓ ${label}`);
		passed++;
	} else {
		console.log(`  ✗ ${label}`);
		failed++;
	}
}

// ---------------------------------------------------------------------------
console.log("Case 1: imageValueToDataUrl — data + mimeType (modern VS Code)");
// ---------------------------------------------------------------------------
{
	// PNG magic bytes — base64-encodes to iVBORw==
	const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	assertDeep(
		"bytes → data URL",
		imageValueToDataUrl({ data: bytes, mimeType: "image/png" }),
		"data:image/png;base64,iVBORw==",
	);
}

// ---------------------------------------------------------------------------
console.log("Case 2: imageValueToDataUrl — base64 passthrough (legacy VS Code)");
// ---------------------------------------------------------------------------
{
	assertDeep(
		"pre-encoded base64 passthrough",
		imageValueToDataUrl({ base64: "QUJD", mimeType: "image/jpeg" }),
		"data:image/jpeg;base64,QUJD",
	);
}

// ---------------------------------------------------------------------------
console.log("Case 3: imageValueToDataUrl — fallbacks");
// ---------------------------------------------------------------------------
{
	const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	assertDeep(
		"missing mimeType defaults to image/png",
		imageValueToDataUrl({ data: bytes }),
		"data:image/png;base64,iVBORw==",
	);
	assertDeep("empty value → bare data URL", imageValueToDataUrl({}), "data:image/png;base64,");
	// `data` wins over a stale `base64` when both are present.
	assertDeep(
		"data preferred over base64",
		imageValueToDataUrl({ data: bytes, base64: "QUJD", mimeType: "image/png" }),
		"data:image/png;base64,iVBORw==",
	);
}

// ---------------------------------------------------------------------------
console.log("Case 4: imagePartToOpenAIContentPart");
// ---------------------------------------------------------------------------
{
	assertDeep(
		"minimal image_url part",
		imagePartToOpenAIContentPart("data:image/png;base64,QUJD"),
		{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
	);
}

// ---------------------------------------------------------------------------
console.log("Case 5: IMAGE_TOKENS_PER_IMAGE constant");
// ---------------------------------------------------------------------------
{
	assertOk("positive integer", Number.isInteger(IMAGE_TOKENS_PER_IMAGE) && IMAGE_TOKENS_PER_IMAGE > 0);
	assertOk(
		"matches the documented 384-token cap (images resized to ~800×800)",
		IMAGE_TOKENS_PER_IMAGE <= 384,
	);
}

// ---------------------------------------------------------------------------
console.log("Case 6: isImagePayload — structural detection (no instanceof)");
// ---------------------------------------------------------------------------
{
	const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	// Plain-object shapes the host may deliver instead of real
	// LanguageModelDataPart instances (request content is typed
	// `LanguageModelInputPart | unknown`).
	assertOk("plain object with data + image mime", isImagePayload({ data: bytes, mimeType: "image/png" }));
	assertOk("plain object with base64 + image mime", isImagePayload({ base64: "QUJD", mimeType: "image/jpeg" }));
	assertOk("ArrayBuffer data accepted", isImagePayload({ data: bytes.buffer, mimeType: "image/gif" }));
	assertOk("DataPart-shaped object (Uint8Array + mime)", isImagePayload({ mimeType: "image/webp", data: bytes }));

	assertOk("non-image mime rejected", !isImagePayload({ data: bytes, mimeType: "application/json" }));
	assertOk("image mime without bytes rejected", !isImagePayload({ mimeType: "image/png" }));
	assertOk("data part without mime rejected", !isImagePayload({ data: bytes }));
	assertOk("null / number / string rejected", !isImagePayload(null) && !isImagePayload(42) && !isImagePayload("image/png"));
}

// ---------------------------------------------------------------------------
console.log("Case 7: imageValueToDataUrl — ArrayBuffer / typed-array input");
// ---------------------------------------------------------------------------
{
	const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	assertDeep(
		"ArrayBuffer → same data URL as Uint8Array",
		imageValueToDataUrl({ data: bytes.buffer, mimeType: "image/png" }),
		"data:image/png;base64,iVBORw==",
	);
	assertDeep(
		"ArrayBufferView (offset view) → data URL",
		imageValueToDataUrl({ data: new Uint8Array(bytes.buffer, 0, 4), mimeType: "image/png" }),
		"data:image/png;base64,iVBORw==",
	);
}

// ---------------------------------------------------------------------------
console.log("Case 8: collectImagesFromContent + imageUserMessageParts");
// ---------------------------------------------------------------------------
{
	const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	const content = [
		{ value: "tool text" }, // TextPart-like, not an image
		{ mimeType: "image/png", data: bytes },
		{ mimeType: "text/plain", data: new TextEncoder().encode("text data") },
		{ mimeType: "cache_control", data: bytes }, // sentinel must not match
	];
	const images = collectImagesFromContent(content);
	assertDeep("only image mime + byte-carrying parts collected", images.length, 1);
	assertDeep("mime preserved", images[0].mimeType, "image/png");

	const parts = imageUserMessageParts(images);
	assertDeep("lead-in text + one image_url part", parts, [
		{ type: "text", text: "Image output from the preceding tool call:" },
		{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
	]);
}

// ---------------------------------------------------------------------------
console.log("Case 9: imageBytes / MAX_IMAGE_BYTES");
// ---------------------------------------------------------------------------
{
	const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	assertDeep("byte length of Uint8Array data", imageBytes({ data: bytes, mimeType: "image/png" }), 4);
	assertDeep("byte length of ArrayBuffer data", imageBytes({ data: bytes.buffer, mimeType: "image/png" }), 4);
	assertDeep("byte length of base64 string", imageBytes({ base64: "QUJD", mimeType: "image/png" }), 4);
	assertDeep("no payload → 0", imageBytes({ mimeType: "image/png" }), 0);
	assertOk("cap is 20 MiB", MAX_IMAGE_BYTES === 20 * 1024 * 1024);
}

// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
