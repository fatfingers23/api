import { IdentityResolver, MissingPdsError } from "@colibri-social/identity";
import { PdsClient } from "@colibri-social/space";
import { type Deps, RefusedError } from "./commands.js";

export const DEFAULT_PLC_URL = "https://plc.directory";

const noPds = (did: string): RefusedError => {
	return new RefusedError(`${did} has no PDS in its DID document, so there is nowhere to sign in`);
};

/** The wiring the binary uses. */
export const realDeps = (options: {
	plcUrl: string;
	fetch: typeof fetch;
	out: (line: string) => void;
}): Deps => {
	const resolver = new IdentityResolver({
		plcUrl: options.plcUrl,
		staleSeconds: 60,
		maxSeconds: 600,
		fetch: options.fetch,
	});

	return {
		resolveDid: async (handleOrDid) => {
			return handleOrDid.startsWith("did:") ? handleOrDid : resolver.resolveHandle(handleOrDid);
		},
		pdsFor: async (did) => {
			const identity = await resolver.resolveDid(did).catch((error: unknown) => {
				throw error instanceof MissingPdsError ? noPds(did) : error;
			});

			if (!identity.pds) throw noPds(did);

			return new PdsClient({ service: identity.pds, fetch: options.fetch });
		},
		appviewEndpoint: async (did) => {
			const endpoint = await resolver.serviceEndpointFor(did, "colibri_appview");

			if (!endpoint) {
				throw new RefusedError(`${did} has no #colibri_appview service in its DID document`);
			}

			return endpoint;
		},
		appPasswords: async (pds, session) => {
			const answer = await session.run((auth) =>
				pds.xrpc.query<{ passwords: Array<{ name: string; createdAt: string }> }>(
					"com.atproto.server.listAppPasswords",
					{},
					auth,
				),
			);

			return answer.passwords.map(({ name, createdAt }) => ({ name, createdAt }));
		},
		fetch: options.fetch,
		out: options.out,
	};
};
