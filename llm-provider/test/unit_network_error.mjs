// Network-error classification tests (upstream absorption round 2).
//
// Pins `network_error.ts`: undici's bare `TypeError: fetch failed` carries
// the real cause code in `error.cause`; the classifier must extract it
// (including nested causes), map it to the right category, and stay silent
// for cancellation (which has dedicated UX upstream of this helper).
//
//     npm run compile && node test/unit_network_error.mjs
//
// Exits 0 on all-pass, 1 on any failure.

import process from "node:process";
import {
	describeNetworkError,
	extractNetworkErrorCode,
} from "../out/network_error.js";

const failures = [];

function check(label, got, expected) {
	if (got !== expected) {
		failures.push(`  ✗ ${label}\n      expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`);
	}
}

function checkOk(label, cond) {
	if (!cond) {
		failures.push(`  ✗ ${label}`);
	}
}

// Shape helpers — mirror what Node/undici actually throws.
function fetchFailed(code) {
	// TypeError { cause: Error { code } }
	const err = new TypeError("fetch failed");
	Object.defineProperty(err, "cause", {
		value: Object.assign(new Error("inner"), { code }),
		enumerable: false,
	});
	return err;
}
function sysError(code) {
	// Direct system error: code on the error itself.
	return Object.assign(new Error("sys"), { code });
}
function nestedFetchFailed(code) {
	// cause chain two levels deep.
	const err = new TypeError("fetch failed");
	Object.defineProperty(err, "cause", {
		value: fetchFailed(code),
		enumerable: false,
	});
	return err;
}

// === extractNetworkErrorCode ===
check("direct code extracted", extractNetworkErrorCode(sysError("ENOTFOUND")), "ENOTFOUND");
check("cause code extracted", extractNetworkErrorCode(fetchFailed("ECONNREFUSED")), "ECONNREFUSED");
check("nested cause extracted", extractNetworkErrorCode(nestedFetchFailed("ETIMEDOUT")), "ETIMEDOUT");
check("no code → undefined", extractNetworkErrorCode(new Error("plain")), undefined);
check("null → undefined", extractNetworkErrorCode(null), undefined);

// === describeNetworkError: category mapping ===
const dns = describeNetworkError(fetchFailed("ENOTFOUND"));
checkOk("ENOTFOUND is dns", dns !== undefined && dns.includes("DNS"));
checkOk("EAI_AGAIN is dns", describeNetworkError(fetchFailed("EAI_AGAIN"))?.includes("DNS") === true);

const refused = describeNetworkError(fetchFailed("ECONNREFUSED"));
checkOk("ECONNREFUSED mentions unreachable", refused !== undefined && refused.includes("unreachable"));
checkOk("ECONNRESET is unreachable", describeNetworkError(fetchFailed("ECONNRESET"))?.includes("unreachable") === true);
checkOk(
	"UND_ERR_SOCKET is unreachable",
	describeNetworkError(fetchFailed("UND_ERR_SOCKET"))?.includes("unreachable") === true,
);

checkOk("ETIMEDOUT is timeout", describeNetworkError(fetchFailed("ETIMEDOUT"))?.includes("timed out") === true);
checkOk(
	"UND_ERR_CONNECT_TIMEOUT is timeout",
	describeNetworkError(fetchFailed("UND_ERR_CONNECT_TIMEOUT"))?.includes("timed out") === true,
);

checkOk("ERR_TLS_ prefix is tls", describeNetworkError(fetchFailed("ERR_TLS_CERT_ALTNAME_INVALID"))?.includes("TLS") === true);
checkOk("CERT_ prefix is tls", describeNetworkError(fetchFailed("CERT_HAS_EXPIRED"))?.includes("TLS") === true);

// Prefix of the code itself must appear in the hint.
check("code included in hint", describeNetworkError(fetchFailed("ENOTFOUND")), "ENOTFOUND — DNS lookup failed — check the hostname / your network.");

// === silence rules ===
checkOk("ABORT_ERR silenced", describeNetworkError(fetchFailed("ABORT_ERR")) === undefined);
checkOk("plain error no hint", describeNetworkError(new TypeError("fetch failed")) === undefined);
checkOk("unknown undici code still hints", describeNetworkError(fetchFailed("UND_ERR_SOMETHING_NEW")) !== undefined);

if (failures.length > 0) {
	console.error(`unit_network_error: ${failures.length} check(s) failed:`);
	console.error(failures.join("\n"));
	process.exit(1);
}
console.log("unit_network_error: all 18 checks passed");
