import { describe, expect, it } from "vitest";
import { RefusedError } from "./commands.js";
import { realDeps } from "./deps.js";

const DID = "did:plc:nopdsxxxxxxxxxxxxxxxxxxx";

const documentWithoutPds = {
	"@context": ["https://www.w3.org/ns/did/v1"],
	id: DID,
	alsoKnownAs: ["at://nopds.test"],
	verificationMethod: [
		{
			id: `${DID}#atproto`,
			type: "Multikey",
			controller: DID,
			publicKeyMultibase: "zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF",
		},
	],
	service: [],
};

const plcServing = (document: unknown): typeof fetch => {
	return async () => {
		return new Response(JSON.stringify(document), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
};

describe("realDeps.pdsFor", () => {
	it("refuses, naming the DID, when its document lists no PDS", async () => {
		const deps = realDeps({
			plcUrl: "https://plc.test",
			fetch: plcServing(documentWithoutPds),
			out: () => {},
		});

		const error = await deps.pdsFor(DID).catch((thrown: unknown) => thrown);

		expect(error).toBeInstanceOf(RefusedError);
		expect((error as Error).message).toContain(DID);
		expect((error as Error).message).toMatch(/no PDS/);
	});
});
